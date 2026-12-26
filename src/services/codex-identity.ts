import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { appendFile, lstat, mkdir, readFile, realpath, rename, rmdir, stat, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { z } from "zod/mini";
import { RemoteAgentError } from "./remote-agent-client.js";
import { pinnedWorkspace } from "./pinned-workspace.js";
import { windowsSid } from "./windows-sid.js";
import { tryAcquireWindowsStateLock } from "./windows-state-lock.js";

const TTL = 120_000;
const MAX_PENDING = 512;
const identifier = z.string().check(z.minLength(1), z.maxLength(256), z.regex(/^[^\s\x00-\x1f]+$/));
const absolute = (value: string) => isAbsolute(value)
  && (process.platform !== "win32" || /^(?:[a-z]:[\\/]|[\\/]{2})/i.test(value));
const fields = {
  hook_event_name: z.literal("PreToolUse"),
  session_id: identifier, turn_id: identifier, tool_use_id: identifier,
  tool_name: z.string().check(z.maxLength(128), z.regex(/^mcp__ssh_mcp_workspace__remote_[a-z_]+$/)),
  cwd: z.string().check(z.refine(absolute)),
};
const hook = z.object(fields);
const metadata = z.object({
  threadId: identifier, callId: identifier,
  "x-codex-turn-metadata": z.object({ turn_id: identifier, thread_id: z.optional(identifier), session_id: z.optional(identifier) }),
});
const pending = z.array(z.strictObject({
  ...fields, root: fields.cwd, directory: z.string(), issued: z.int(),
})).check(z.maxLength(MAX_PENDING));

function digest(...parts: string[]): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

function conflict() {
  return new RemoteAgentError("CODEX_WORKSPACE_CONFLICT", "Cannot verify the original workspace here. Return to its root, or open a new Codex thread for a different project.");
}

function unavailable() {
  return new RemoteAgentError("CODEX_IDENTITY_UNAVAILABLE", "Check your private Codex home permissions and retry in a new turn.");
}

export async function trustedCodexHome(env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const home = env.CODEX_HOME ?? join(homedir(), ".codex");
  if (!absolute(home)) throw unavailable();
  return realpath(home);
}

async function directory(path: string) {
  const root = await realpath(path);
  const info = await stat(root, { bigint: true });
  const { dev, ino } = info;
  if (!ino || !info.isDirectory()) throw conflict();
  return { root, id: String(dev) + ":" + String(ino) };
}

async function privateDir(home: string, create = true) {
  let owner = String(process.getuid?.());
  const run = promisify(execFile);
  const opts = { windowsHide: true, timeout: 1500 };
  const system = process.platform === "win32" ? join(process.env.SystemRoot!, "System32") : "";
  if (system) {
    // Use the process token, not USERNAME or a project path. Partition users
    // even if a custom CODEX_HOME is shared.
    owner = await windowsSid();
  }
  const dir = join(home, "ssh-mcp-pretool-v1-" + owner);
  if (create) await mkdir(dir, { recursive: true, mode: 0o700 });
  const info = await lstat(dir).catch(error => {
    if (!create && error.code === "ENOENT") return undefined;
    throw error;
  });
  if (!info) return dir;
  if (!info.isDirectory() || info.isSymbolicLink()) throw unavailable();
  if (system) {
    if (!create) return dir;
    // chmod does not protect Windows files. Remove inherited access before writing.
    await run(join(system, "icacls.exe"), [dir, "/inheritance:r", "/grant:r", "*" + owner + ":(OI)(CI)F"], opts);
  } else if (info.uid !== process.getuid!() || (info.mode & 0o077)) {
    throw unavailable();
  }
  return dir;
}

async function lock(dir: string) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (process.platform === "win32") {
      const release = await tryAcquireWindowsStateLock(dir, "ledger");
      if (release) return release;
    } else {
      const path = join(dir, "lock");
      try {
        await mkdir(path, { mode: 0o700 });
        return () => rmdir(path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
    }
    await delay(15);
  }
  throw unavailable();
}

async function read(path: string) {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return undefined;
  }
}

async function replace(path: string, records: z.infer<typeof pending> | { root: string; id: string; issued: number; pid: number }) {
  const temp = path + "." + randomUUID();
  try {
    await writeFile(temp, JSON.stringify(records), { flag: "wx", mode: 0o600 });
    await rename(temp, path);
  } finally {
    await unlink(temp).catch(() => {});
  }
}

type Key = Pick<z.infer<typeof hook>, "session_id" | "turn_id" | "tool_use_id">;

function callKey(key: Key) {
  return digest(key.session_id, key.turn_id, key.tool_use_id);
}

/** Pending calls are short-lived and bounded. Keep only one root pin and
 * opaque non-reusable call IDs per thread across restarts and expiry sweeps. */
async function transact<T>(key: Key, action: (args: {
  records: z.infer<typeof pending>; id: string; pin: string; seen: boolean;
  save: () => Promise<void>; remember: () => Promise<void>;
}) => Promise<T>) {
  try {
    const dir = await privateDir(await trustedCodexHome());
    const release = await lock(dir);
    try {
      const path = join(dir, "calls.json");
      const all = pending.parse(JSON.parse((await read(path)) ?? "[]"));
      const now = Date.now();
      const records = all.filter(r => r.issued <= now && now - r.issued < TTL);
      const save = () => replace(path, records);
      if (all.length !== records.length) await save();
      const id = callKey(key);
      const thread = join(dir, digest(key.session_id));
      const history = thread + ".seen";
      const seen = (await read(history))?.includes(id) ?? false;
      return await action({
        records, id, pin: thread + ".root", seen, save,
        remember: () => appendFile(history, id + "\n", { mode: 0o600 }),
      });
    } finally {
      await release();
    }
  } catch (error) {
    if (error instanceof RemoteAgentError) throw error;
    throw unavailable();
  }
}

const rootPin = z.object({ root: fields.cwd, directory: z.string() });

async function readPin(path: string) {
  const raw = await read(path);
  if (raw !== undefined) return rootPin.parse(JSON.parse(raw));
}

async function pinnedDirectory(original: z.infer<typeof rootPin> | undefined, current: Awaited<ReturnType<typeof directory>>) {
  if (original === undefined) return current;
  const pinned = await pinnedWorkspace(current, directory,
    candidate => original.directory === candidate.id && !relative(original.root, candidate.root));
  if (!pinned) throw conflict();
  return pinned;
}

/** SessionStart and Prompt may check an existing pin, but cannot establish
 * one or register/consume a tool call. No writes for unbound projects. */
export async function codexHookIdentity(input: unknown, env?: NodeJS.ProcessEnv) {
  const event = z.pick(hook, { session_id: true, cwd: true }).parse(input);
  const home = await trustedCodexHome(env);
  const current = await directory(event.cwd);
  const pin = join(await privateDir(home, false), digest(event.session_id) + ".root");
  const prior = await readPin(pin);
  const workspace = await pinnedDirectory(prior, current);
  return { cwd: workspace.root, home, pinned: prior !== undefined };
}

export async function registerCodexCall(input: unknown) {
  const parsed = hook.safeParse(input);
  if (!parsed.success) return;
  const event = parsed.data;
  if (event.tool_name === "mcp__ssh_mcp_workspace__remote_help") return;
  if (event.tool_name === "mcp__ssh_mcp_workspace__remote_setup") {
    const args = (input as Record<string, unknown>).tool_input;
    if (!args || typeof args !== "object" || !Object.keys(args).length) return;
  }
  const { root, id: directoryId } = await directory(event.cwd);
  return transact(event, async ({ records, id, seen, remember, save }) => {
    if (seen) {
      const index = records.findIndex(r => callKey(r) === id);
      if (index >= 0) {
        records.splice(index, 1);
        await save();
      }
      return;
    }
    if (records.length >= MAX_PENDING) throw unavailable();
    await remember();
    records.push({ ...event, root, directory: directoryId, issued: Date.now() });
    await save();
    return event;
  });
}

export async function claimCodexCall(tool: string, meta: unknown) {
  const parsed = metadata.safeParse(meta);
  if (!parsed.success) {
    throw new RemoteAgentError("CODEX_IDENTITY_REQUIRED", "Call from a Codex model turn with PreToolUse. Update Codex or use legacy project integration.");
  }
  const { threadId, callId, "x-codex-turn-metadata": inner } = parsed.data;
  const key = { session_id: threadId, turn_id: inner.turn_id, tool_use_id: callId };
  const { current, prior, pin } = await transact(key, async ({ records, id, pin, seen, save }) => {
    const index = records.findIndex(r => callKey(r) === id);
    if (index < 0) {
      if (seen) throw new RemoteAgentError("CODEX_CALL_SPENT", "Call already used or expired. Start a new tool call.");
      throw new RemoteAgentError("CODEX_HOOK_REQUIRED", "No matching PreToolUse. Review and trust the SSH MCP plugin hook, then retry from Codex.");
    }
    const [record] = records.splice(index, 1);
    // Commit consumption before any validation that can fail or any business I/O.
    await save();
    if (!seen || record.tool_name !== "mcp__ssh_mcp_workspace__" + tool ||
        (inner.thread_id !== undefined && inner.thread_id !== threadId) ||
        (inner.session_id !== undefined && inner.session_id !== threadId)) {
      throw new RemoteAgentError("CODEX_IDENTITY_CONFLICT", "Conflicting Codex tool or thread identity. Retry in a new turn.");
    }
    const current = await directory(record.cwd).catch(() => { throw conflict(); });
    if (record.directory !== current.id || relative(record.root, current.root)) throw conflict();
    const prior = await readPin(pin);
    if (prior === undefined) {
      const pinValue = JSON.stringify({ root: current.root, directory: current.id });
      await writeFile(pin, pinValue, { flag: "wx", mode: 0o600 });
    }
    return { current, prior, pin };
  });
  // The call has been consumed and the thread pin is immutable. Do not hold
  // the cross-thread ledger lock while enumerating a project's directories.
  const workspace = await pinnedDirectory(prior, current);
  // Only a successful binding listing may issue proof for the separate CLI.
  const confirmBindings = tool === "remote_bindings" ? async () => {
    await replace(join(dirname(pin), digest(workspace.id) + ".probe"),
      { ...workspace, issued: Date.now(), pid: process.pid }).catch(() => { throw unavailable(); });
  } : undefined;
  return { workspaceRoot: workspace.root, sessionId: threadId, confirmBindings };
}

export async function codexMigrationStore(root: string, mode: "preview" | "apply" | "rollback") {
  const current = await directory(root);
  try {
    const home = await trustedCodexHome();
    const sub = relative(current.root, home);
    if (!isAbsolute(sub) && sub !== ".." && !sub.startsWith(".." + sep)) throw unavailable();
    const dir = await privateDir(home, false);
    const key = digest(current.id);
    if (mode === "preview") return { dir, key };
    if (mode === "apply") {
      const path = join(dir, key + ".probe");
      if (!(await lstat(path)).isFile()) throw unavailable();
      const probe = JSON.parse((await read(path)) ?? "null");
      const age = Date.now() - probe.issued;
      if (probe.id !== current.id || probe.root !== current.root ||
          !Number.isSafeInteger(probe.issued) || age < 0 || age >= TTL ||
          !Number.isSafeInteger(probe.pid) || probe.pid < 1) throw unavailable();
      process.kill(probe.pid, 0);
    }
    // Reapply the private ACL before storing any originals.
    return { dir: await privateDir(home), key };
  } catch {
    if (mode !== "apply") throw unavailable();
    throw new RemoteAgentError("CODEX_PLUGIN_REQUIRED",
      "Run the Codex plugin remote_bindings in this project and retry within two minutes with the same CODEX_HOME and plugin process running.");
  }
}
