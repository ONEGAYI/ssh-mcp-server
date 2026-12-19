import { once } from "node:events";
import { createServer } from "node:net";
import { z } from "zod";
import { codexMigrationStore } from "./codex-identity.js";
import { sameOrigin, taskOriginFor } from "./task-origin.js";
import { readFile, readdir, realpath, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { loadWorkspaceConfig, bindingNamePattern, profileSchema, serverNameForWorkspaceId } from "../config/workspace.js";
import { hookArgv, ownsProfile } from "./client-hooks.js";
import { generatedCodexBlock, inspectCodexBlock, parseCodexConfig, parseCodexHooks } from "./codex-integration.js";
import { RemoteAgentError } from "./remote-agent-client.js";
import { bindingPending, checkIntegrationPath, revisionOf, writeAtomic } from "./workspace-setup.js";

const events = ["UserPromptSubmit", "SessionStart"] as const;
type Event = typeof events[number];
type Entry = { kind: "mcp"; serverIndex?: number; reason: string }
  | { kind: "hook"; event: Event; groupIndex: number; reason: string };

async function readSnapshot(root: string, path: string) {
  await checkIntegrationPath(root, path);
  try {
    const bytes = await readFile(path);
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new RemoteAgentError("SETUP_INVALID_CONFIG", "Check that the project configuration is readable UTF-8");
  }
}

function parseProfile(content: string | undefined, bindingName?: string) {
  if (content === undefined) return;
  try {
    const profile = profileSchema.parse(JSON.parse(content));
    if (profile.bindingName !== undefined && profile.bindingName !== bindingName) throw new Error();
    return profile;
  } catch {
    throw new RemoteAgentError("SETUP_INVALID_CONFIG", "Invalid workspace profile or mismatched binding name");
  }
}

function isNode(command: unknown): command is string {
  return typeof command === "string" && isAbsolute(command) && /^node(?:\.exe)?$/i.test(basename(command));
}

/** The existing planner proves semantic isolation. Also require the exact emitted
 * block: semantic TOML comparison alone would discard comments or custom fields. */
async function ownedBlock(source: string, parsed: ReturnType<typeof parseCodexConfig>["parsed"],
  serverName: string, profilePath: string) {
  const slot = (parsed.mcp_servers as Record<string, any> | undefined)?.[serverName];
  if (!slot || !isNode(slot.command) || !Array.isArray(slot.args) || slot.args.length !== 3 ||
      typeof slot.args[0] !== "string" || !isAbsolute(slot.args[0]) || slot.args[1] !== "--workspace" ||
      slot.args[2] !== profilePath || slot.enabled !== true) return false;
  try {
    const { ownServer, beginAt, endAt, endLength } = await inspectCodexBlock(source, parsed, serverName, profilePath, false);
    const expected = generatedCodexBlock(serverName, { command: slot.command, args: slot.args, enabled: true });
    return ownServer && source.slice(beginAt, endAt + endLength).replaceAll("\r\n", "\n") === expected;
  } catch {
    return false; // Missing markers, ambiguous ownership or a non-isolated block.
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

async function classifyHook(hook: unknown, event: Event, profilePath: string) {
  if (!isRecord(hook)) {
    throw new RemoteAgentError("SETUP_INVALID_CONFIG", "Expected Codex hook objects");
  }
  const marked = typeof hook.command === "string" && hook.command.startsWith("# ssh-mcp-hook ");
  if (!marked || hook.type !== "command" || hook.args !== undefined) {
    const targetsBinding = typeof hook.command === "string" && hook.command.includes(basename(profilePath));
    return marked || targetsBinding || (Array.isArray(hook.args) && hook.args.includes(profilePath)) ? "conflict" : "other";
  }
  const argv = hookArgv(hook);
  if (!argv || argv.length !== 6 || !isNode(argv[0]) || !isAbsolute(argv[1]) ||
      basename(argv[1]) !== (event === "SessionStart" ? "session-start.js" : "recovery.js") ||
      argv[2] !== "--workspace" || argv[4] !== "--client" || argv[5] !== "codex") return "conflict";
  const target = argv[3];
  if (target !== profilePath) {
    // A different binding in this project is out of scope. Do not follow
    // arbitrary workspace operands into another project to prove ownership.
    if (!isAbsolute(target) || relative(dirname(profilePath), dirname(target)) || !relative(profilePath, target)) return "conflict";
    return "other";
  }
  if (Object.keys(hook).some(key => !["type", "command", "commandWindows", "timeout", "additionalContextLimit"].includes(key)) ||
      hook.timeout !== 65 || hook.additionalContextLimit !== 0) return "conflict";
  return await ownsProfile(hook, profilePath, "hook") ? "owned" : "conflict";
}

async function projectDirectory(localRoot: string, bindingName?: string) {
  if (bindingName !== undefined && !bindingNamePattern.test(bindingName)) {
    throw new RemoteAgentError("SETUP_INVALID_BINDING", "Invalid project binding name");
  }
  const root = isAbsolute(localRoot) && await realpath(localRoot).catch(() => undefined);
  if (!root || !(await stat(root)).isDirectory()) throw new RemoteAgentError("SETUP_INVALID_PATH", "Use an absolute existing project directory");
  return root;
}

/** Local inventory only. Do not load the referenced SSH library, user configuration or task state. */
async function inspectMigration(root: string, bindingName?: string) {
  const profilePath = join(root, bindingName ? `.ssh-mcp-workspace.${bindingName}.json` : ".ssh-mcp-workspace.json");
  const configPath = join(root, ".codex/config.toml");
  const hooksPath = join(root, ".codex/hooks.json");
  const [content, original, originalHooks] = await Promise.all(
    [profilePath, configPath, hooksPath].map(path => readSnapshot(root, path)));
  const profile = parseProfile(content, bindingName);
  if (profile?.localRoot) {
    const declared = await realpath(resolve(root, profile.localRoot)).catch(() => undefined);
    if (!declared || relative(root, declared)) throw new RemoteAgentError("WORKSPACE_MISMATCH", "The binding points to another project");
  }
  const currentMode = profile?.clients?.includes("codex") ? profile.codexIntegration ?? "project" : null;
  const modeChange = currentMode === "project" ? { from: "project", to: "plugin" } as const : null;
  const serverName = profile && serverNameForWorkspaceId(profile.workspaceId);
  const { parsed } = parseCodexConfig(original);
  const hooks = parseCodexHooks(originalHooks).hooks ?? {};
  const mcpServers: string[] = [];
  const hookGroupIndices: Record<Event, number[]> = { UserPromptSubmit: [], SessionStart: [] };
  const conflicts: Entry[] = [], kept: Entry[] = [];
  const servers = Object.keys(parsed.mcp_servers ?? {});
  for (const [serverIndex, name] of servers.entries()) {
    if (!modeChange || name !== serverName) {
      const entry = (parsed.mcp_servers as Record<string, unknown>)[name];
      if (modeChange && isRecord(entry) && Array.isArray(entry.args) &&
          (entry.args.includes(profilePath) || entry.args.includes(`--workspace=${profilePath}`))) {
        conflicts.push({ kind: "mcp", serverIndex, reason: "Another MCP slot targets this binding; check for duplicate registrations" });
      } else kept.push({ kind: "mcp", serverIndex, reason: "Not the selected project server" });
    }
  }
  if (modeChange && serverName) {
    const source = original ?? "";
    const markers = source.match(new RegExp(`^# ssh-mcp (?:begin|end) ${serverName}\\s*$`, "gm")) ?? [];
    const serverIndex = servers.indexOf(serverName);
    if (markers.length === 2 && await ownedBlock(source, parsed, serverName, profilePath)) {
      mcpServers.push(serverName);
    } else if (serverIndex >= 0 || markers.length) {
      conflicts.push({ kind: "mcp", ...(serverIndex >= 0 ? { serverIndex } : {}),
        reason: "Foreign server or edited generated block; inspect the selected MCP slot" });
    }
  }
  for (const event of events) {
    if (hooks[event] === null) throw new RemoteAgentError("SETUP_INVALID_CONFIG", "Expected Codex hook groups");
    for (const [groupIndex, group] of (hooks[event] ?? []).entries()) {
      const states = [];
      for (const hook of group.hooks) states.push(await classifyHook(hook, event, profilePath));
      if (!modeChange || states.every(state => state === "other")) {
        kept.push({ kind: "hook", event, groupIndex, reason: "Not a hook for the selected project binding" });
      } else if (states.length === 1 && states[0] === "owned" && Object.keys(group).length === 1) {
        hookGroupIndices[event].push(groupIndex);
      } else conflicts.push({ kind: "hook", event, groupIndex, reason: "Mixed or unverified hook group; keep the entire group" });
    }
  }
  // Array positions distinguish absent (null) files from empty files. Bind both
  // ends of the proposed switch, even for older profiles with no explicit mode.
  const revision = revisionOf(JSON.stringify(["migrate_codex", root, profilePath, currentMode, modeChange,
    content, configPath, original, hooksPath, originalHooks]));
  const preview = {
    status: "migration_preview" as const, localRoot: root, bindingName: bindingName ?? null, profilePath,
    exists: !!profile, currentMode, modeChange, configPath, hooksPath, revision,
    wouldRemove: { mcpServers, hooks: {
      UserPromptSubmit: hookGroupIndices.UserPromptSubmit.length, SessionStart: hookGroupIndices.SessionStart.length,
    } },
    hookGroupIndices, conflicts, kept,
    backup: "Before switching, original copies and missing-file markers are saved privately under CODEX_HOME/ssh-mcp-pretool-v1-*/ (recovery.backupFile).",
    rollback: "After switching or interruption, preview again and request migration=rollback (CLI --rollback) with the current revision to restore originals in the same CODEX_HOME. Later edits require manual review.",
    instructions: "Read-only preview; no SSH or file changes. Indices are zero-based. Resolve conflicts before switching. Check global manual registrations for duplicates yourself. Stop old project writers and settle unacknowledged work. Run plugin remote_bindings in this project. Only after approval pass migration=apply (CLI --apply) plus this revision within two minutes.",
  };
  return { preview, original, originalHooks, content };
}

/** Files are always addressed by the reviewed project, never by paths from
 * the backup. null means absent. No step creates a missing project file. */
const image = z.tuple([z.string().nullable(), z.string().nullable(), z.string()]);
type Image = z.infer<typeof image>;
const journal = z.object({
  version: z.literal(1), profilePath: z.string(), before: image, after: image,
  phase: z.enum(["prepared", "committed", "restoring", "restored"]),
}).strict();
type Journal = z.infer<typeof journal>;
type Plan = Awaited<ReturnType<typeof inspectMigration>>;

function conflict(message: string): never {
  throw new RemoteAgentError("SETUP_CONFLICT", message);
}

function manual(): never {
  return conflict("Configuration or backup changed. Stop all writers; manually compare the protected originals with the profile, config.toml and hooks.json before restoring. Never overwrite new edits.");
}

function preimage({ original, originalHooks, content }: Plan): Image {
  if (content === undefined) return manual();
  return [original ?? null, originalHooks ?? null, content];
}

async function postimage(plan: Plan): Promise<Image> {
  const { preview } = plan;
  const [server] = preview.wouldRemove.mcpServers;
  const [toml, raw, profile] = preimage(plan);
  const config = server ? (await inspectCodexBlock(toml!, parseCodexConfig(toml!).parsed,
    server, preview.profilePath, false)).base : toml;
  let hooks = raw;
  if (events.some(event => preview.hookGroupIndices[event].length)) {
    const data = parseCodexHooks(raw!);
    for (const event of events) {
      const selected = new Set(preview.hookGroupIndices[event]);
      if (selected.size) data.hooks[event] = data.hooks[event].filter((_: unknown, index: number) => !selected.has(index));
    }
    hooks = JSON.stringify(data, null, 2) + "\n";
  }
  return [config, hooks, JSON.stringify({ ...JSON.parse(profile), codexIntegration: "plugin" }, null, 2) + "\n"];
}

async function checkContinuity(profilePath: string) {
  const config = await loadWorkspaceConfig(profilePath);
  const { tasks, transfers, pendingTasks, pendingTransfers } = await bindingPending(config);
  // ZCode's scoped records still route to exactly the same host, binding
  // and session. Legacy Codex records have no trusted origin; never adopt
  // them, or strand plugin work by rolling back to the project entry.
  const unchanged = config.clients.includes("zcode") ? await taskOriginFor(config, "zcode") : undefined;
  if (tasks.registryIssues.length || transfers.transferRegistryIssues.length ||
      [...pendingTasks, ...pendingTransfers].some(item => !unchanged || !sameOrigin(item.origin, unchanged))) {
    throw new RemoteAgentError("SETUP_PENDING_OPERATIONS",
      "Cannot prove task or transfer continuity. Recover and acknowledge outstanding results in their original sessions, resolve damaged registrations, then retry.");
  }
}

// Kernel-owned names survive neither crashes nor process exit. Use the same
// project lock for every binding: both Codex files are shared.
async function lockProject(root: string) {
  const { dev, ino } = await stat(root, { bigint: true });
  if (!ino) return conflict("Project filesystem identity unavailable");
  const name = "ssh-mcp-codex-migrate-" + dev + "-" + ino;
  const endpoint = process.platform === "win32" ? "\\\\.\\pipe\\" + name : "\0" + name;
  const server = createServer(socket => socket.destroy());
  try {
    server.listen(endpoint);
    await once(server, "listening");
  } catch {
    return conflict("Cannot acquire the migration lock. Wait for other migrations to finish before retrying.");
  }
  return () => new Promise<void>(resolve => server.close(() => resolve()));
}

function parseJournal(raw: string, profilePath?: string) {
  try {
    const record = journal.parse(JSON.parse(raw));
    if (profilePath && record.profilePath !== profilePath) return manual();
    return record;
  } catch { return manual(); }
}

async function readBackup(preview: Plan["preview"], mode: "preview" | "apply" | "rollback") {
  const { dir, key } = await codexMigrationStore(preview.localRoot, mode);
  const backup = join(dir, key + "." + revisionOf(preview.profilePath) + ".migration.json");
  // A previous process may have died after only one shared file switched.
  // Do not invalidate its recovery images by switching a sibling binding.
  if (mode !== "preview") {
    for (const name of await readdir(dir)) {
      const sibling = join(dir, name);
      if (sibling === backup || !name.startsWith(key + ".") || !name.endsWith(".migration.json")) continue;
      const record = parseJournal(await readSnapshot(dir, sibling) ?? "");
      if (record.phase === "prepared" || record.phase === "restoring") {
        return conflict("Another binding has an interrupted migration. Preview that binding and request rollback before switching any other binding.");
      }
    }
  }
  const raw = await readSnapshot(dir, backup);
  const prior = raw === undefined ? undefined : parseJournal(raw, preview.profilePath);
  return { dir, backup, raw, prior };
}

function canRestore(actual: (string | null)[], record: Journal) {
  return actual.every((value, i) => value === record.after[i] ||
    (record.phase !== "committed" && value === record.before[i]));
}

async function changeFiles(plan: Plan, migration: "apply" | "rollback") {
  const { preview } = plan;
  const { localRoot: root, profilePath, configPath, hooksPath } = preview;
  if (migration === "apply" && (!preview.modeChange || preview.conflicts.length)) {
    return conflict("This binding cannot be switched: preview again and resolve ownership conflicts or check its current mode.");
  }
  const store = await readBackup(preview, migration);
  const { dir, backup, prior } = store;
  let raw = store.raw;
  const paths = [configPath, hooksPath, profilePath];
  async function save(record: Journal) {
    const next = JSON.stringify(record);
    await writeAtomic(backup, next, raw, dir);
    raw = next;
  }

  async function verify(expected: Image) {
    for (const [i, path] of paths.entries()) {
      if ((await readSnapshot(root, path) ?? null) !== expected[i]) return manual();
    }
  }

  // Always recheck the complete set before each replacement, in addition to
  // the per-file compare immediately before atomic rename. Mode switches last.
  async function replace(current: Image, target: Image) {
    const expected: Image = [...current];
    for (const [i, path] of paths.entries()) {
      if (expected[i] === target[i]) continue;
      if (target[i] === null || expected[i] === null) return manual();
      await verify(expected);
      await writeAtomic(path, target[i]!, expected[i]!, root);
      expected[i] = target[i]!;
    }
    await verify(target);
  }

  async function restore(record: Journal) {
    const actual = await Promise.all(paths.map(async path => await readSnapshot(root, path) ?? null));
    if (!canRestore(actual, record)) return manual();
    await save({ ...record, phase: "restoring" });
    await replace(image.parse(actual), record.before);
    await save({ ...record, phase: "restored" });
  }

  if (migration === "rollback") {
    if (!prior || prior.phase === "restored") return conflict("No active migration backup in this CODEX_HOME for the selected binding.");
    const current = preimage(plan);
    if (!canRestore(current, prior)) return manual();
    await checkContinuity(profilePath);
    await verify(current);
    await restore(prior);
    return { status: "migration_rolled_back", profilePath };
  }

  if (prior && prior.phase !== "restored") {
    return conflict("A migration backup is active. Preview again, then request rollback with its current revision before retrying.");
  }
  await checkContinuity(profilePath);
  const record: Journal = { version: 1, profilePath, phase: "prepared", before: preimage(plan), after: await postimage(plan) };
  await verify(record.before);
  await save(record);
  try {
    await replace(record.before, record.after);
    await checkContinuity(profilePath);
    const { preview: next } = await inspectMigration(root, preview.bindingName ?? undefined);
    await verify(record.after);
    await save({ ...record, phase: "committed" });
    return { status: "migration_applied", profilePath, rollbackRevision: next.revision,
      instructions: "Restart project sessions. To undo, preview again and request rollback with that revision in the same CODEX_HOME." };
  } catch (error) {
    try { await restore(record); }
    catch {
      throw new RemoteAgentError("SETUP_ROLLBACK_INCOMPLETE",
        "Migration interrupted. Stop other writers, preview again and request rollback with the current revision. Manually reconcile any later edits first.");
    }
    throw error;
  }
}

export async function previewCodexMigration(localRoot: string, bindingName?: string) {
  const plan = await inspectMigration(await projectDirectory(localRoot, bindingName), bindingName);
  const { preview } = plan;
  // A read-only preview still works if Codex is not installed. Only expose
  // recovery metadata, never even fragments of the protected originals.
  try {
    const { prior, backup } = await readBackup(preview, "preview");
    if (prior && prior.phase !== "restored") {
      return { ...preview, recovery: { phase: prior.phase, backupFile: basename(backup),
        manualReview: !preview.exists || !canRestore(preimage(plan), prior) } };
    }
  } catch {
    return { ...preview, recovery: { phase: "unavailable", manualReview: true } };
  }
  return preview;
}

export async function migrateCodexProject(localRoot: string, bindingName?: string, migration?: "apply" | "rollback", revision?: string) {
  if (migration === undefined && revision === undefined) return previewCodexMigration(localRoot, bindingName);
  if (migration !== "apply" && migration !== "rollback") return conflict("Explicit migration=apply or rollback required with revision");
  if (!revision) throw new RemoteAgentError("SETUP_REVISION_REQUIRED", "Preview again and confirm with the current revision");
  const root = await projectDirectory(localRoot, bindingName);
  const release = await lockProject(root);
  try {
    const plan = await inspectMigration(root, bindingName);
    if (plan.preview.revision !== revision) return conflict("Stale migration revision; preview again before applying or rolling back.");
    return await changeFiles(plan, migration);
  } finally {
    await release();
  }
}
