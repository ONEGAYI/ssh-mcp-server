import { link, lstat, mkdir, open, readdir, readFile, realpath, rename, rm, rmdir, stat, unlink } from "node:fs/promises";
import { randomUUID, createHash } from "node:crypto";
import { basename, dirname, isAbsolute, join, relative, resolve, sep, toNamespacedPath, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import { agyPluginNameForWorkspaceId, bindingNamePattern, identityStateDirectory, loadWorkspaceConfig, readProjectFile, profileSchema, serverNameForWorkspaceId, WorkspaceConfig } from "../config/workspace.js";
import { TaskService } from "./task-service.js";
import { TransferService } from "./transfer-service.js";
import { RemoteAgentError } from "./remote-agent-client.js";
import { WorkspaceClient } from "../config/workspace.js";
import { ownsProfile, workspaceProfileArg, type IntegrationWrite } from "./client-hooks.js";
import { planCodexIntegration, readCodexConfig } from "./codex-integration.js";
import { inspectAgyPluginRegistrations, planAgyIntegration } from "./agy-integration.js";

async function readOptional(path: string): Promise<string | undefined> {
  try { return await readFile(path, "utf8"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
}

export function revisionOf(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

/** Check each existing component in order without following a junction to inspect its children. */
export async function checkIntegrationPath(localRoot: string, path: string, directory = false) {
  const root = resolve(localRoot);
  const sub = relative(root, path);
  if (!sub || isAbsolute(sub) || sub === ".." || sub.startsWith(".." + sep)) {
    throw new RemoteAgentError("SETUP_INVALID_PATH", "Integration target must be inside the project root");
  }
  let current = root;
  const parts = sub.split(sep);
  for (let i = 0; i <= parts.length; i++) {
    try {
      const info = await lstat(current);
      const expectDirectory = i < parts.length || directory;
      if (info.isSymbolicLink() || !(expectDirectory ? info.isDirectory() : info.isFile())) {
        throw new RemoteAgentError("SETUP_INVALID_PATH", "Expected an unlinked integration path: " + current);
      }
    } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
    if (i < parts.length) current = join(current, parts[i]);
  }
}

export async function writeAtomic(path: string, content: string, expected?: string, localRoot = dirname(path),
  onCommitted?: () => void, tempDir = dirname(path)): Promise<void> {
  await checkIntegrationPath(localRoot, path);
  const before = await readOptional(path);
  if (before !== expected) throw new RemoteAgentError("SETUP_CONFLICT", "Configuration changed; inspect it and retry setup");
  if (before === content) return;
  const temporary = join(tempDir, `${basename(path)}.${randomUUID()}.tmp`);
  await checkIntegrationPath(localRoot, temporary);
  try {
    const stream = await open(temporary, "wx", 0o600);
    try { await stream.writeFile(content); await stream.sync(); } finally { await stream.close(); }
    await checkIntegrationPath(localRoot, path);
    if (await readOptional(path) !== before) throw new RemoteAgentError("SETUP_CONFLICT", "Configuration changed before saving; retry setup");
    if (before === undefined) {
      try { await link(temporary, path); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new RemoteAgentError("SETUP_CONFLICT", "Another setup created this file; retry after inspecting it");
        throw error;
      }
    } else await rename(temporary, path);
    // The destination has changed even if temporary-file cleanup fails below.
    onCommitted?.();
  } finally {
    await checkIntegrationPath(localRoot, temporary);
    await unlink(temporary).catch(error => { if (error.code !== "ENOENT") throw error; });
  }
}

async function deleteAtomic(localRoot: string, path: string, expected?: string): Promise<boolean> {
  const conflict = () => new RemoteAgentError("SETUP_CONFLICT", "Configuration changed before deleting; inspect it and retry setup");
  try {
    await checkIntegrationPath(localRoot, path);
    const file = await open(path, "r");
    try {
      // Compare the planned bytes on an open handle. Immediately before unlink,
      // recheck the parent chain and that the name still denotes the unchanged
      // file we read. Node has no atomic compare-and-unlink syscall.
      const before = await file.stat({ bigint: true });
      if (!before.isFile() || await file.readFile("utf8") !== expected) throw conflict();
      await checkIntegrationPath(localRoot, path);
      const current = await lstat(path, { bigint: true });
      if (current.dev !== before.dev || current.ino !== before.ino || current.size !== before.size ||
          current.mtimeNs !== before.mtimeNs || current.ctimeNs !== before.ctimeNs) throw conflict();
      await unlink(path);
    } finally { await file.close(); }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      if (expected !== undefined) throw conflict();
      return false;
    }
    throw error;
  }
  return true;
}

/** A host switch changes several files. Restore only writes still containing
 * our exact output; concurrent edits are reported rather than overwritten. */
async function applyIntegrationWrites(localRoot: string, writes: IntegrationWrite[]) {
  const saved: IntegrationWrite[] = [];
  const createdDirs: string[] = [];
  try {
    for (const write of writes) {
      if (write.content === undefined) {
        if (await deleteAtomic(localRoot, write.path, write.original)) saved.push(write);
      } else {
        await checkIntegrationPath(localRoot, write.path);
        const dir = dirname(write.path);
        const firstCreated = await mkdir(dir, { recursive: true });
        if (firstCreated !== undefined) {
          // On Windows mkdir returns a namespaced path; keep the project's spelling for rmdir.
          const first = toNamespacedPath(firstCreated);
          const branch: string[] = [];
          for (let current = dir; current !== dirname(current); current = dirname(current)) {
            branch.push(current);
            if (!relative(first, toNamespacedPath(current))) {
              createdDirs.push(...branch.reverse());
              break;
            }
          }
        }
        await writeAtomic(write.path, write.content, write.original, localRoot, () => { saved.push(write); }, write.tempDir);
      }
    }
  } catch (error) {
    const failures = [];
    for (const write of saved.reverse()) {
      try {
        if (write.content === undefined) {
          // Restore a deletion only while the slot is still absent (exclusive link on create).
          if (write.original !== undefined) await writeAtomic(write.path, write.original, undefined, localRoot, undefined, write.tempDir);
        } else if (write.original !== undefined) {
          await writeAtomic(write.path, write.original, write.content, localRoot, undefined, write.tempDir);
        } else {
          await deleteAtomic(localRoot, write.path, write.content);
        }
      } catch (rollbackError) {
        failures.push(`${write.path} (${(rollbackError as NodeJS.ErrnoException).code ?? "unknown"})`);
      }
    }
    await cleanupEmptyDirectories(localRoot, createdDirs.reverse());
    if (failures.length) throw new RemoteAgentError("SETUP_ROLLBACK_INCOMPLETE", `Integration save failed and rollback could not restore these files: ${failures.join(", ")}. Inspect the profile and client configurations before retrying; concurrent edits were not overwritten.`);
    throw error;
  }
}

async function cleanupEmptyDirectories(localRoot: string, dirs: string[]) {
  for (const dir of dirs) {
    // A busy or user-populated directory is safe to leave.
    try { await checkIntegrationPath(localRoot, dir, true); await rmdir(dir); } catch { /* keep directory */ }
  }
}

/** The profile fields integration needs; callers load or construct it, so checks can run before the profile file is written. */
export interface IntegrationProfile {
  localRoot: string;
  workspaceId: string;
  bindingName?: string;
  profilePath: string;
  clients?: WorkspaceClient[];
  previousClients?: WorkspaceClient[];
  codexIntegration?: WorkspaceConfig["codexIntegration"];
  preserveCodexProject?: boolean;
}

/** Reads and structurally validates the project ZCode config; setup merges into
 * it and remove unhooks from it, so both surfaces enforce the same shape. */
async function readZcodeConfig(configPath: string): Promise<{ original: string | undefined; config: Record<string, any> }> {
  await checkIntegrationPath(dirname(dirname(configPath)), configPath);
  const original = await readOptional(configPath);
  let config: Record<string, any>;
  try {
    config = original === undefined ? {} : JSON.parse(original);
    if (!config || typeof config !== "object" || Array.isArray(config)) throw new Error();
  } catch { throw new RemoteAgentError("SETUP_INVALID_CONFIG", "The existing project ZCode config is not a JSON object; it was not overwritten"); }
  for (const section of [config.mcp, config.mcp?.servers]) {
    if (section !== undefined && (!section || typeof section !== "object" || Array.isArray(section))) {
      throw new RemoteAgentError("SETUP_INVALID_CONFIG", "Existing ZCode MCP sections must be JSON objects");
    }
  }
  return { original, config };
}

async function readProjectConfig(configPath: string) {
  const { original, config } = await readZcodeConfig(configPath);
  for (const section of [config.hooks, config.hooks?.events]) {
    if (section !== undefined && (!section || typeof section !== "object" || Array.isArray(section))) {
      throw new RemoteAgentError("SETUP_INVALID_CONFIG", "Existing MCP and hook configuration sections must be JSON objects");
    }
  }
  for (const event of ["UserPromptSubmit", "SessionStart"]) {
    const existing = config.hooks?.events?.[event] ?? [];
    if (!Array.isArray(existing) || existing.some(group => !group || !Array.isArray(group.hooks))) {
      throw new RemoteAgentError("SETUP_INVALID_CONFIG", `Existing ${event} hooks must be valid hook groups`);
    }
  }
  return { original, config };
}

const registered = (servers: unknown) => Object.keys(servers ?? {}).some(name => name.startsWith("ssh-workspace-"));

// ---------------------------------------------------------------------------
// Issue #67: ZCode setup only prepares binding configuration now that the
// plugin provides global MCP tools and hooks. Legacy project `.zcode/config.json`
// entries are inspected read-only for hints and migrated only by an explicit,
// revision-guarded action.

const ZCODE_HOOK_EVENTS = ["UserPromptSubmit", "SessionStart"] as const;
type ZcodeHookEvent = typeof ZCODE_HOOK_EVENTS[number];

function isWorkspaceProfileFileName(name: string): boolean {
  if (name === ".ssh-mcp-workspace.json") return true;
  const match = /^\.ssh-mcp-workspace\.(.+)\.json$/.exec(name);
  return match !== null && bindingNamePattern.test(match[1]);
}

function foldPath(value: string): string {
  const resolved = resolve(value);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function pathInside(root: string, candidate: string): boolean {
  const rel = relative(foldPath(root), foldPath(candidate));
  return rel !== "" && !isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep);
}

async function workspaceProfileFiles(localRoot: string): Promise<string[]> {
  let entries;
  try { entries = await readdir(resolve(localRoot), { withFileTypes: true }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
  return entries
    .filter(entry => (entry.isFile() || entry.isSymbolicLink()) && isWorkspaceProfileFileName(entry.name))
    .map(entry => join(resolve(localRoot), entry.name));
}

// Plugin bindings have no project registration in either host's inventory.
async function profileUsesPlugin(file: string): Promise<boolean> {
  try {
    const raw = JSON.parse(await readFile(file, "utf8"));
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return true;
    const clients = (raw as Record<string, unknown>).clients;
    if (clients === undefined) return true;
    return Array.isArray(clients) && (clients.includes("zcode")
      || (clients.includes("codex") && raw.codexIntegration === "plugin"));
  } catch {
    // An unreadable profile cannot rule out a remaining plugin binding.
    return true;
  }
}

async function hasOtherWorkspaceProfile(localRoot: string, excludeProfilePath?: string): Promise<boolean> {
  const files = await workspaceProfileFiles(localRoot);
  const excluded = excludeProfilePath ? foldPath(excludeProfilePath) : undefined;
  for (const file of files) {
    if (excluded !== undefined && foldPath(file) === excluded) continue;
    if (await profileUsesPlugin(file)) return true;
  }
  return false;
}

async function findWorkspaceIdProfileConflict(localRoot: string, workspaceId: string, profilePath: string): Promise<string | undefined> {
  const files = await workspaceProfileFiles(localRoot);
  const own = foldPath(profilePath);
  for (const file of files) {
    if (foldPath(file) === own) continue;
    try {
      const raw = JSON.parse(await readFile(file, "utf8"));
      if (raw && typeof raw === "object" && !Array.isArray(raw) && (raw as Record<string, unknown>).workspaceId === workspaceId) return file;
    } catch { /* An unreadable sibling profile is handled by its own planner. */ }
  }
  return undefined;
}

interface ProfileTargetResult { ok: boolean; profilePath?: string; reason?: string; }

/** Confirm that a legacy entry's profile operand names an existing binding
 * profile file inside this project, resolving symlinks so traversal cannot
 * escape localRoot. */
async function projectProfileTarget(target: unknown, localRoot: string): Promise<ProfileTargetResult> {
  if (typeof target !== "string" || !target || target.includes("\0")) return { ok: false, reason: "profile path is missing or invalid" };
  if (!isAbsolute(target)) return { ok: false, reason: "profile path is not absolute" };
  const lexicalRoot = resolve(localRoot);
  const lexicalTarget = resolve(target);
  if (!pathInside(lexicalRoot, lexicalTarget)) return { ok: false, reason: "profile path is outside the project" };
  if (!isWorkspaceProfileFileName(basename(lexicalTarget))) {
    return { ok: false, reason: "profile filename does not match .ssh-mcp-workspace*.json" };
  }
  let rootReal: string;
  let targetReal: string;
  try {
    [rootReal, targetReal] = await Promise.all([realpath(lexicalRoot), realpath(lexicalTarget)]);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { ok: false, reason: "target profile file does not exist" };
    return { ok: false, reason: `target profile could not be resolved (${code ?? "unknown"})` };
  }
  if (!pathInside(rootReal, targetReal)) return { ok: false, reason: "profile path resolves outside the project (symlink escape)" };
  if (!isWorkspaceProfileFileName(basename(targetReal))) {
    return { ok: false, reason: "resolved profile filename does not match .ssh-mcp-workspace*.json" };
  }
  try {
    if (!(await stat(targetReal)).isFile()) return { ok: false, reason: "target profile is not a regular file" };
  } catch (error) {
    return { ok: false, reason: `target profile could not be read (${(error as NodeJS.ErrnoException).code ?? "unknown"})` };
  }
  return { ok: true, profilePath: targetReal };
}

function baseNames(value: string): string[] {
  return [...new Set([basename(value), win32.basename(value)].map(name => name.toLowerCase()))];
}

function isNodeExecutable(command: unknown): boolean {
  if (typeof command !== "string" || !command) return false;
  if (command === process.execPath) return true;
  return baseNames(command).some(name => name === "node" || name === "node.exe");
}

interface LegacyEntryCheck { owned: boolean; candidate: boolean; profilePath?: string; reason?: string; }

async function legacyMcpOwnership(entry: unknown, localRoot: string): Promise<LegacyEntryCheck> {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    return { owned: false, candidate: true, reason: "MCP server entry is not a JSON object; left untouched" };
  }
  const record = entry as Record<string, unknown>;
  if (!isNodeExecutable(record.command)) {
    return { owned: false, candidate: true, reason: "MCP server command is not the generated Node executable; left untouched" };
  }
  const workspace = workspaceProfileArg(record.args, ["index.js"]);
  if (workspace === undefined) {
    return { owned: false, candidate: true, reason: "MCP server args do not resolve to a single index.js --workspace profile; left untouched" };
  }
  const target = await projectProfileTarget(workspace, localRoot);
  if (!target.ok) return { owned: false, candidate: true, profilePath: workspace, reason: target.reason };
  return { owned: true, candidate: true, profilePath: target.profilePath };
}

function looksLikeLegacySshHook(entry: unknown): boolean {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
  const args = (entry as Record<string, unknown>).args;
  if (!Array.isArray(args)) return false;
  return args.some(arg => typeof arg === "string" && baseNames(arg).some(name => name === "recovery.js" || name === "session-start.js"));
}

function legacyHookProfileArg(entry: Record<string, unknown>): { profile?: string; reason?: string } {
  if (entry.type !== "process") return { reason: "hook is not a type:process entry; left untouched" };
  if (!isNodeExecutable(entry.command)) return { reason: "hook command is not the generated Node executable; left untouched" };
  const args = entry.args;
  if (!Array.isArray(args) || args.length === 0 || args.some(arg => typeof arg !== "string")) {
    return { reason: "hook args are not a valid string array; left untouched" };
  }
  const scriptNames = baseNames(args[0] as string);
  if (!scriptNames.some(name => name === "recovery.js" || name === "session-start.js")) {
    return { reason: "hook script is not an ssh-mcp workspace hook script; left untouched" };
  }
  let profile: string | undefined;
  let client: string | undefined;
  for (let i = 1; i < args.length; i++) {
    const arg = args[i] as string;
    if (arg === "--workspace") {
      if (profile !== undefined || i + 1 >= args.length || (args[i + 1] as string).startsWith("-")) {
        return { reason: "hook args do not contain a single --workspace profile; left untouched" };
      }
      profile = args[++i] as string;
    } else if (arg === "--client") {
      if (client !== undefined || i + 1 >= args.length) {
        return { reason: "hook args contain an invalid --client value; left untouched" };
      }
      client = args[++i] as string;
    } else {
      return { reason: "hook args contain unrecognized flags; left untouched" };
    }
  }
  if (profile === undefined) return { reason: "hook args do not contain --workspace profile; left untouched" };
  if (client !== undefined && client !== "zcode") return { reason: `hook --client is '${client}', not zcode; left untouched` };
  return { profile };
}

async function legacyHookOwnership(entry: unknown, localRoot: string): Promise<LegacyEntryCheck> {
  const candidate = looksLikeLegacySshHook(entry);
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    return { owned: false, candidate: false, reason: "malformed hook entry; left untouched" };
  }
  const parsed = legacyHookProfileArg(entry as Record<string, unknown>);
  if (parsed.profile === undefined) return { owned: false, candidate, reason: parsed.reason };
  const target = await projectProfileTarget(parsed.profile, localRoot);
  if (!target.ok) return { owned: false, candidate: true, profilePath: parsed.profile, reason: target.reason };
  return { owned: true, candidate: true, profilePath: target.profilePath };
}

export interface ZcodeMigrationRemoved {
  hooks: { UserPromptSubmit: number; SessionStart: number };
  mcpServers: Array<{ name: string; profilePath: string }>;
}

export interface ZcodeMigrationEntry {
  kind: "hook" | "mcp";
  event?: ZcodeHookEvent;
  groupIndex?: number;
  hookIndex?: number;
  serverName?: string;
  profilePath?: string;
  reason: string;
}

export interface ZcodeMigrationPlan {
  configPath: string;
  original: string | undefined;
  revision: string;
  changed: boolean;
  nextConfig: Record<string, any>;
  removed: ZcodeMigrationRemoved;
  conflicts: ZcodeMigrationEntry[];
  kept: ZcodeMigrationEntry[];
}

export interface ZcodeMigrationPreview {
  status: "migration_preview";
  configPath: string;
  revision: string;
  exists: boolean;
  wouldRemove: ZcodeMigrationRemoved;
  conflicts: ZcodeMigrationEntry[];
  kept: ZcodeMigrationEntry[];
  instructions: string;
}

function emptyZcodeMigrationRemoved(): ZcodeMigrationRemoved {
  return { hooks: { UserPromptSubmit: 0, SessionStart: 0 }, mcpServers: [] };
}

function zcodeMigrationRemovedTotal(removed: ZcodeMigrationRemoved): number {
  return removed.hooks.UserPromptSubmit + removed.hooks.SessionStart + removed.mcpServers.length;
}

/** Plan the removal of legacy setup-generated project ZCode entries. Hooks are
 * inspected and planned before MCP entries so the single atomic write applies
 * the hooks-then-MCP order. Only confirmed project-local profiles count as owned. */
async function buildZcodeMigrationPlan(localRoot: string, configPath: string, original: string | undefined, config: Record<string, any>): Promise<ZcodeMigrationPlan> {
  const removed = emptyZcodeMigrationRemoved();
  const conflicts: ZcodeMigrationEntry[] = [];
  const kept: ZcodeMigrationEntry[] = [];
  let changed = false;
  const nextConfig: Record<string, any> = { ...config };

  if (config.hooks && typeof config.hooks === "object" && !Array.isArray(config.hooks) &&
      config.hooks.events && typeof config.hooks.events === "object" && !Array.isArray(config.hooks.events)) {
    const events = config.hooks.events as Record<string, any>;
    const nextEvents: Record<string, any> = { ...events };
    let eventsChanged = false;
    for (const event of ZCODE_HOOK_EVENTS) {
      const groups = events[event];
      if (!Array.isArray(groups)) continue;
      const nextGroups: any[] = [];
      let eventChanged = false;
      for (let groupIndex = 0; groupIndex < groups.length; groupIndex++) {
        const group = groups[groupIndex] as Record<string, any>;
        const hooks = group.hooks as any[];
        const keptHooks: any[] = [];
        let groupChanged = false;
        for (let hookIndex = 0; hookIndex < hooks.length; hookIndex++) {
          const check = await legacyHookOwnership(hooks[hookIndex], localRoot);
          if (check.owned) {
            removed.hooks[event]++;
            groupChanged = true;
          } else {
            keptHooks.push(hooks[hookIndex]);
            const summary: ZcodeMigrationEntry = { kind: "hook", event, groupIndex, hookIndex,
              reason: check.reason ?? "not confirmed as legacy setup output; left untouched",
              ...(check.profilePath ? { profilePath: check.profilePath } : {}) };
            if (check.candidate) conflicts.push(summary); else kept.push(summary);
          }
        }
        if (groupChanged) {
          eventChanged = true;
          // Existing planUnhook convention: a matcher group emptied by removing
          // our hooks is dropped; groups keeping foreign hooks stay with their extra fields.
          if (keptHooks.length) nextGroups.push(keptHooks.length === hooks.length ? group : { ...group, hooks: keptHooks });
        } else nextGroups.push(group);
      }
      if (eventChanged) {
        nextEvents[event] = nextGroups;
        eventsChanged = true;
      }
    }
    if (eventsChanged) {
      nextConfig.hooks = { ...config.hooks, events: nextEvents };
      changed = true;
    }
  }

  if (config.mcp && typeof config.mcp === "object" && !Array.isArray(config.mcp) &&
      config.mcp.servers && typeof config.mcp.servers === "object" && !Array.isArray(config.mcp.servers)) {
    const servers = config.mcp.servers as Record<string, any>;
    const nextServers: Record<string, any> = { ...servers };
    let serversChanged = false;
    for (const [name, entry] of Object.entries(servers)) {
      if (!name.startsWith("ssh-workspace-")) {
        kept.push({ kind: "mcp", serverName: name, reason: "not an ssh-workspace server; left untouched" });
        continue;
      }
      const check = await legacyMcpOwnership(entry, localRoot);
      if (check.owned) {
        delete nextServers[name];
        removed.mcpServers.push({ name, profilePath: check.profilePath! });
        serversChanged = true;
      } else {
        conflicts.push({ kind: "mcp", serverName: name,
          reason: check.reason ?? "not confirmed as legacy setup output; left untouched",
          ...(check.profilePath ? { profilePath: check.profilePath } : {}) });
      }
    }
    if (serversChanged) {
      nextConfig.mcp = { ...config.mcp, servers: nextServers };
      changed = true;
    }
  }

  return { configPath, original, revision: revisionOf(original ?? ""), changed, nextConfig, removed, conflicts, kept };
}

function legacyMigrationInstructions(total: number): string {
  return total === 0
    ? "No legacy setup-generated ZCode hook or MCP entries were found; nothing would be removed. This preview wrote no files and made no SSH connection. Pass this revision back only if you want an explicit no-op check."
    : "Review wouldRemove, conflicts and kept entries. Nothing was written and no SSH connection was made. Confirm by calling remote_setup again with action='migrate_zcode', the same localRoot and this revision (the manual script uses --revision <rev> with --apply optional). Only owned legacy entries are removed, hooks first then MCP entries via one atomic write, with empty containers kept; conflicts, foreign entries, profiles, task/transfer state, SSH configuration and Codex/AGY files are left untouched.";
}

function buildZcodeMigrationPreview(plan: ZcodeMigrationPlan): ZcodeMigrationPreview {
  const total = zcodeMigrationRemovedTotal(plan.removed);
  return {
    status: "migration_preview",
    configPath: plan.configPath,
    revision: plan.revision,
    exists: plan.original !== undefined,
    wouldRemove: plan.removed,
    conflicts: plan.conflicts,
    kept: plan.kept,
    instructions: legacyMigrationInstructions(total),
  };
}

export interface ZcodeMigrationResult {
  status: "migrated" | "nothing_to_migrate";
  configPath: string;
  revision: string;
  removed: ZcodeMigrationRemoved;
  conflicts: ZcodeMigrationEntry[];
  kept: ZcodeMigrationEntry[];
  order?: ["hooks", "mcp"];
  instructions: string;
}

/** Preview or apply the explicit project-level migration of old setup-written
 * ZCode hooks/MCP entries. No revision only reads; a matching revision applies
 * hooks-then-MCP removals through one atomic write; stale revisions reject
 * without touching the file. No SSH connection is ever made here. */
export async function migrateZcodeProject(localRoot: string, revision?: string): Promise<ZcodeMigrationPreview | ZcodeMigrationResult> {
  if (!isAbsolute(localRoot)) throw new RemoteAgentError("SETUP_INVALID_PATH", "localRoot must be an absolute existing directory");
  let rootReal: string;
  try {
    if (!(await stat(localRoot)).isDirectory()) throw new RemoteAgentError("SETUP_INVALID_PATH", "localRoot must be an existing directory");
    rootReal = await realpath(localRoot);
  } catch (error) {
    if (error instanceof RemoteAgentError) throw error;
    throw new RemoteAgentError("SETUP_INVALID_PATH", "localRoot must be an absolute existing directory");
  }
  const configPath = join(rootReal, ".zcode", "config.json");
  const { original, config } = await readProjectConfig(configPath);
  const plan = await buildZcodeMigrationPlan(rootReal, configPath, original, config);
  if (revision === undefined) return buildZcodeMigrationPreview(plan);
  if (revision !== plan.revision) {
    throw new RemoteAgentError("SETUP_CONFLICT", "The project ZCode config changed since it was inspected (stale revision); preview again for the current revision and retry");
  }
  if (!plan.changed) {
    return {
      status: "nothing_to_migrate",
      configPath,
      revision: plan.revision,
      removed: emptyZcodeMigrationRemoved(),
      conflicts: plan.conflicts,
      kept: plan.kept,
      instructions: "No owned legacy setup-generated ZCode hook or MCP entries were found; nothing was removed, no file was written and no SSH connection was made.",
    };
  }
  // One atomic write applies the planned hook removals first and MCP removals
  // second (see buildZcodeMigrationPlan order), so a failure cannot leave a
  // half-migrated or non-JSON file behind.
  const nextContent = JSON.stringify(plan.nextConfig, null, 2) + "\n";
  await writeAtomic(configPath, nextContent, original, rootReal);
  return {
    status: "migrated",
    configPath,
    revision: revisionOf(nextContent),
    removed: plan.removed,
    conflicts: plan.conflicts,
    kept: plan.kept,
    order: ["hooks", "mcp"],
    instructions: "Removed only owned legacy ZCode hook/MCP entries in hooks-then-MCP order with one atomic write; empty containers, conflicts, foreign entries, profiles, task/transfer state, SSH configuration and Codex/AGY files were left untouched. No SSH connection was made.",
  };
}

/** Managed hosts supply their post-removal plans; inventory the other hosts read-only.
 * An unreadable inventory cannot authorize deletion of project-wide legacy docs. */
async function lastProjectBinding(root: string, projected: Partial<Record<WorkspaceClient, boolean>> = {}) {
  const free = await Promise.all([
    projected.zcode ?? (async () => {
      if (await hasOtherWorkspaceProfile(root)) return false;
      return readZcodeConfig(join(root, ".zcode", "config.json")).then(({ config }) => !registered(config.mcp?.servers)).catch(() => false);
    })(),
    projected.codex ?? readCodexConfig(join(root, ".codex", "config.toml")).then(({ parsed }) => !registered(parsed.mcp_servers)).catch(() => false),
    projected.agy ?? inspectAgyPluginRegistrations(root).then(found => !found),
  ]);
  return free.every(Boolean);
}

export async function setupWorkspaceIntegration(profile: IntegrationProfile, apply: boolean, profileWrite?: IntegrationWrite,
  connectionWrite?: IntegrationWrite) {
  const configPath = join(profile.localRoot, ".zcode", "config.json");
  const clients = profile.clients ?? ["zcode"];
  const selectZcode = clients.includes("zcode");
  const cleanupZcode = !selectZcode && Boolean(profile.previousClients?.includes("zcode"));
  const pluginCodex = profile.codexIntegration === "plugin";
  const codex = !pluginCodex && !profile.preserveCodexProject && (clients.includes("codex") || profile.previousClients?.includes("codex"))
    ? await planCodexIntegration(profile, clients.includes("codex")) : undefined;
  const installAgy = clients.includes("agy");
  const serverName = serverNameForWorkspaceId(profile.workspaceId);

  const conflictingProfile = await findWorkspaceIdProfileConflict(profile.localRoot, profile.workspaceId, profile.profilePath);
  if (conflictingProfile) {
    throw new RemoteAgentError("SETUP_CONFLICT", `Another binding profile in this project (${conflictingProfile}) already uses workspaceId '${profile.workspaceId}'; choose another workspaceId or binding`);
  }

  // Check AGY read-only before a host switch can try to edit damaged files.
  // When installing AGY, its planner checks the same inventory after validating the target.
  const [zcodeSlot, codexSlot, foreignAgy] = await Promise.all([
    selectZcode || cleanupZcode ? undefined : readZcodeConfig(configPath).then(({ config }) => config.mcp?.servers?.[serverName]).catch(() => undefined),
    codex ? undefined : readCodexConfig(join(profile.localRoot, ".codex", "config.toml"))
      .then(({ parsed }) => (parsed.mcp_servers as Record<string, unknown> | undefined)?.[serverName]).catch(() => undefined),
    installAgy ? false : inspectAgyPluginRegistrations(profile.localRoot, { sameId: profile }),
  ]);
  if (codex?.foreignMcpSlot || foreignAgy ||
      (zcodeSlot !== undefined && !await ownsProfile(zcodeSlot, profile.profilePath, "mcp")) ||
      (codexSlot !== undefined && !await ownsProfile(codexSlot, profile.profilePath, "mcp"))) {
    throw new RemoteAgentError("SETUP_CONFLICT", "Another host already uses this workspaceId for a different profile: " + serverName);
  }
  const agy = installAgy || profile.previousClients?.includes("agy")
    ? await planAgyIntegration(profile, installAgy) : undefined;

  let zcodeConfig: Record<string, any> = {};
  let zcodeConfigWrite: IntegrationWrite | undefined;
  let zcodeLegacyDetected = false;
  let zcodePreview: ZcodeMigrationPreview | undefined;
  let zcodeCleanupRemoved: ZcodeMigrationRemoved | undefined;
  let zcodeCleanupNote: string | undefined;
  if (selectZcode || cleanupZcode) {
    const { original, config } = await readProjectConfig(configPath);
    zcodeConfig = config;
    if (selectZcode) {
      // Issue #67: new ZCode setup writes no project hook/MCP entries; it only
      // prepares binding configuration and reports legacy entries read-only.
      const plan = await buildZcodeMigrationPlan(profile.localRoot, configPath, original, config);
      zcodeLegacyDetected = zcodeMigrationRemovedTotal(plan.removed) > 0 || plan.conflicts.length > 0;
      if (zcodeLegacyDetected) zcodePreview = buildZcodeMigrationPreview(plan);
    } else {
      // Switching away from zcode still removes this binding's legacy entries
      // written by older setup releases, following the same ownership rules.
      const unhook = await planUnhook(config, profile, profile.profilePath);
      zcodeCleanupRemoved = {
        hooks: { UserPromptSubmit: unhook.recoveryHooks, SessionStart: unhook.sessionStartHooks },
        mcpServers: unhook.mcpServerEntry ? [{ name: unhook.serverName, profilePath: profile.profilePath }] : [],
      };
      if ((unhook.mcpServerEntry || unhook.recoveryHooks || unhook.sessionStartHooks) && original !== undefined) {
        zcodeConfigWrite = { path: configPath, original, content: JSON.stringify(config, null, 2) + "\n" };
      }
      zcodeCleanupNote = unhook.note;
    }
  }

  let legacyDocs: LegacyDocCleanup | undefined;
  if (apply) {
    const writes: IntegrationWrite[] = [
      ...(zcodeConfigWrite ? [zcodeConfigWrite] : []),
      ...(codex?.writes ?? []),
      ...(agy?.writes ?? []),
      ...(connectionWrite ? [connectionWrite] : []),
      ...(profileWrite ? [profileWrite] : []),
    ];
    await applyIntegrationWrites(profile.localRoot, writes);
    await cleanupEmptyDirectories(profile.localRoot, agy?.cleanupDirs ?? []);
    if (!profile.previousClients) legacyDocs = await cleanupLegacyGeneratedDocs(profile.localRoot);
  }

  const legacyHint = zcodeLegacyDetected
    ? " Legacy project ZCode hook/MCP entries were detected in .zcode/config.json; call remote_setup with action='migrate_zcode' and localRoot to preview their safe removal, then retry with the preview revision."
    : "";
  const note = "Project binding integration is prepared." +
    (selectZcode ? " ZCode tooling and session recovery are provided by the ssh-mcp-server plugin's global MCP and hooks; setup wrote no project .zcode/config.json hook or MCP entries and ZCode needs no project hook trust." : "") +
    (pluginCodex ? " Codex uses the plugin MCP and hooks. Review the plugin hooks in Codex; setup does not write project .codex files or grant trust." : "") +
    (codex ? " Reopen the project and review the Codex project hooks (/hooks and project trust)." : "") +
    (agy ? " Reopen the project and review the AGY project hooks." : "") +
    legacyHint +
    (clients.includes("agy") ? ` AGY workspace MCP: ${agyPluginNameForWorkspaceId(profile.workspaceId)}_workspace.` : "") +
    " No global config was changed. Suggest adding .ssh-mcp-*.json and .agents/plugins/ssh-workspace-*/ to .gitignore; setup does not edit .gitignore.";

  return {
    applied: apply,
    configPath,
    config: zcodeConfig,
    serverName,
    clients,
    hooksInstalled: false,
    pluginManaged: selectZcode || pluginCodex,
    zcode: {
      pluginManaged: selectZcode,
      configPath,
      configWritten: Boolean(zcodeConfigWrite) && apply,
      legacyEntriesDetected: zcodeLegacyDetected,
      ...(zcodePreview ? { legacyPreview: zcodePreview } : {}),
      ...(cleanupZcode ? { cleanup: { removed: zcodeCleanupRemoved ?? emptyZcodeMigrationRemoved(), ...(zcodeCleanupNote ? { note: zcodeCleanupNote } : {}) } } : {}),
    },
    ...(codex ? { codex: { configPath: codex.configPath, hooksPath: codex.hooksPath } } : {}),
    ...(agy ? { agy: { pluginDir: agy.pluginDir, pluginManifestPath: agy.pluginManifestPath, mcpConfigPath: agy.mcpConfigPath, hooksPath: agy.hooksPath,
      ...(agy.note ? { note: agy.note } : {}) } } : {}),
    ...(legacyDocs ? { legacyDocs } : {}),
    note,
  };
}

/** Frozen history of every markdown generation configure ever wrote. Never extend
 * this list: new wording simply leaves unmatched files to the kept report. */
const V1_PREFIX = "# SSH 远端开发工作区\n\n本目录连接 Linux 工程 ";
const V1_SUFFIX = "。\n\n- 开始工作先调用 remote_workspace，再用 remote_read 读取远端适用的 AGENTS.md / CLAUDE.md。\n- 文件读写优先使用 remote_* 工具。凭据冲突时重新读取，不用 Shell 绕过工具报出的冲突。\n- 构建和测试通过恢复钩子提供的 job CLI run 入口运行，必须使用 ZCode 原生后台 Shell 的 run_in_background: true。\n- sessionId 使用恢复钩子提供的真实对话标识，不猜测、不借用其他对话的任务。\n- 继续对话时用 wait 挂接原任务，不再 run 原命令。\n- 后台通知后检查 task-result 和日志，按 eventId 去重，处理后使用 remote_ack 或 CLI ack。\n- 本机等待退出不是远端取消；显式 cancel 后核实状态，unknown 不自动重跑。\n";
const V2_TEXT = "# SSH 远端开发工作区\n\n本目录可配置一个或多个 SSH 远端绑定：每个绑定连接一台服务器的某个目录，对应一个 `ssh-workspace-*` MCP 服务和一个恢复钩子。绑定清单见 `.zcode/config.json` 的 `mcp.servers`；各绑定当前的远端目录与待恢复任务由恢复钩子注入的上下文说明。\n\n- 开始工作先按目标绑定调用 remote_workspace，再用 remote_read 读取远端适用的 AGENTS.md / CLAUDE.md。\n- 文件读写优先使用 remote_* 工具。凭据冲突时重新读取，不用 Shell 绕过工具报出的冲突。\n- 构建和测试通过恢复钩子提供的 job CLI run 入口运行，必须使用 ZCode 原生后台 Shell 的 run_in_background: true。\n- sessionId 使用恢复钩子提供的真实对话标识，不猜测、不借用其他对话的任务。\n- 继续对话时用 wait 挂接原任务，不再 run 原命令。\n- 后台通知后检查 task-result 和日志，按 eventId 去重，处理后使用 remote_ack 或 CLI ack。\n- 本机等待退出不是远端取消；显式 cancel 后核实状态，unknown 不自动重跑。\n";
const V3_TEXT = "# SSH 远端开发工作区\n\n本目录可配置一个或多个 SSH 远端绑定：每个绑定连接一台服务器的某个目录，对应一个 `ssh-workspace-*` MCP 服务和一个恢复钩子。绑定清单见 `.zcode/config.json` 的 `mcp.servers`；各绑定当前的远端目录与待恢复任务由恢复钩子注入的上下文说明。\n\n- 开始工作先按目标绑定调用 remote_workspace，再用 remote_read 读取远端适用的 AGENTS.md / CLAUDE.md。\n- 文件读写优先使用 remote_* 工具。凭据冲突时重新读取，不用 Shell 绕过工具报出的冲突。\n- 远端命令（构建、测试、目录管理等）通过恢复钩子提供的 job CLI run 入口运行，必须使用 ZCode 原生后台 Shell 的 run_in_background: true。\n- sessionId 使用恢复钩子提供的真实对话标识，不猜测、不借用其他对话的任务。\n- 继续对话时用 wait 挂接原任务，不再 run 原命令。\n- 后台通知后检查 task-result 和日志，按 eventId 去重，处理后使用 remote_ack 或 CLI ack。\n- 本机等待退出不是远端取消；显式 cancel 后核实状态，unknown 不自动重跑。\n";
const CLAUDE_IMPORT = "@AGENTS.md\n";

type Generation = "v1" | "v2" | "v3";

function matchGeneration(text: string): Generation | undefined {
  if (text === V3_TEXT) return "v3";
  if (text === V2_TEXT) return "v2";
  // v1 interpolated a single-line remoteRoot; anything multi-line is not ours.
  if (text.length > V1_PREFIX.length + V1_SUFFIX.length && text.startsWith(V1_PREFIX) && text.endsWith(V1_SUFFIX)) {
    const root = text.slice(V1_PREFIX.length, text.length - V1_SUFFIX.length);
    if (!root.includes("\n")) return "v1";
  }
  return undefined;
}

export interface LegacyDocCleanup {
  removed: Array<{ path: string; generation: Generation }>;
  kept: Array<{ path: string; reason: string }>;
}

/** Reclaims markdown files configure generated in earlier versions. A file is
 * deleted only when its content still matches a known generation verbatim;
 * user-edited files stay untouched and are reported for manual handling. */
export async function cleanupLegacyGeneratedDocs(localRoot: string): Promise<LegacyDocCleanup> {
  const removed: LegacyDocCleanup["removed"] = [];
  const kept: LegacyDocCleanup["kept"] = [];
  const readAt = async (name: string) => {
    const path = join(localRoot, name);
    const text = await readOptional(path);
    return text === undefined ? undefined : { path, text };
  };
  // ENOENT still counts as reclaimed: a concurrent configure (and later the
  // remove action reusing this cleanup) may have already taken the file, and
  // the reached end state — file gone — is what the report records. Any other
  // failure (EPERM/EBUSY under an editor lock, EACCES) also stays inside the
  // report: integration is already complete at this point, so a locked file
  // must fail the reclaim, not the configure — the path stays visible in kept.
  const reclaim = async (path: string, generation: Generation) => {
    try {
      await unlink(path);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") { removed.push({ path, generation }); return; }
      kept.push({ path, reason: `reclaim failed (${code ?? "unknown"}); file left in place for manual removal` });
      return;
    }
    removed.push({ path, generation });
  };
  const agents = await readAt("AGENTS.md");
  if (agents) {
    const generation = matchGeneration(agents.text);
    if (generation) {
      await reclaim(agents.path, generation);
      // The generated one-line import dies with the file it imported; a user
      // import of a surviving AGENTS.md keeps working and stays.
      const claude = await readAt("CLAUDE.md");
      if (claude) {
        if (claude.text === CLAUDE_IMPORT) await reclaim(claude.path, generation);
        else kept.push({ path: claude.path, reason: "AGENTS.md was reclaimed but this CLAUDE.md is not the generated one-line import; kept for manual review" });
      }
    } else kept.push({ path: agents.path, reason: "content differs from every known generated generation; kept for manual review" });
  }
  const guide = await readAt("SSH-WORKSPACE-GUIDE.md");
  if (guide) {
    const generation = matchGeneration(guide.text);
    if (generation) await reclaim(guide.path, generation);
    else kept.push({ path: guide.path, reason: "content differs from every known generated generation; kept for manual review" });
  }
  return { removed, kept };
}

// ---------------------------------------------------------------------------
// Issue #28: remove — the local-only decommission of one binding, shared by
// the remote_setup MCP tool and the manual CLI. Zero SSH connections: remote
// state is only reported, never touched.

export interface RemovalPending {
  tasks: string[];
  transfers: string[];
  registryIssues: Array<{ source: "tasks" | "transfers"; id: string; code: string }>;
}

const removalOffline = {
  async call(): Promise<never> { throw new Error("No remote calls during removal"); },
  async localPath(): Promise<never> { throw new Error("No remote calls during removal"); },
  async exchange(): Promise<never> { throw new Error("No remote calls during removal"); },
  async exchangeBinary(): Promise<never> { throw new Error("No remote calls during removal"); },
};

/** Binding-level (every session) unacknowledged work, read offline from the
 * local registries exactly like recovery discovery. */
export async function bindingPending(config: WorkspaceConfig) {
  const tasks = new TaskService(removalOffline, config.localStateDir, config.identity);
  const transfers = new TransferService(removalOffline, config, removalOffline);
  const pendingTasks = await tasks.pendingAcross();
  const pendingTransfers = await transfers.pendingAcross(true);
  return { tasks, transfers, pendingTasks, pendingTransfers };
}

async function removalPending(config: WorkspaceConfig): Promise<RemovalPending> {
  const { tasks, transfers, pendingTasks, pendingTransfers } = await bindingPending(config);
  return {
    tasks: pendingTasks.map(task => task.jobId),
    transfers: pendingTransfers.map(transfer => transfer.transferId),
    registryIssues: [
      ...tasks.registryIssues.map(issue => ({ source: "tasks" as const, id: issue.jobId, code: issue.code })),
      ...transfers.transferRegistryIssues.map(issue => ({ source: "transfers" as const, id: issue.transferId, code: issue.code })),
    ],
  };
}

/** Locates this binding's entries in the project config and returns the config
 * with them removed. Foreign entries and emptied nodes are left in place; the
 * caller decides whether to persist the result. */
async function planUnhook(projectConfig: Record<string, any>, config: { workspaceId: string }, profilePath: string) {
  const serverName = serverNameForWorkspaceId(config.workspaceId);
  let mcpServerEntry = false;
  let note: string | undefined;
  if (projectConfig.mcp?.servers?.[serverName] !== undefined) {
    if (await ownsProfile(projectConfig.mcp.servers[serverName], profilePath, "mcp")) {
      const servers = { ...projectConfig.mcp.servers };
      delete servers[serverName];
      projectConfig.mcp = { ...projectConfig.mcp, servers };
      mcpServerEntry = true;
    } else {
      // An entry squatted on our generated name but pointing elsewhere is not
      // ours: it stays, and the report says why the entry was not removed.
      note = `an entry uses the generated name ${serverName} but points at a different workspace; it was left untouched`;
    }
  }
  let recoveryHooks = 0;
  let sessionStartHooks = 0;
  for (const event of ["UserPromptSubmit", "SessionStart"]) {
  const groups = projectConfig.hooks?.events?.[event];
  if (Array.isArray(groups)) {
    const rebuilt: typeof groups = [];
    for (const group of groups) {
      const hooks: typeof group.hooks = [];
      for (const hook of group.hooks) {
        if (await ownsProfile(hook, profilePath, "hook")) { if (event === "UserPromptSubmit") recoveryHooks++; else sessionStartHooks++; }
        else hooks.push(hook);
      }
      // A group that still holds foreign hooks keeps them; emptied groups drop.
      if (hooks.length) rebuilt.push(hooks.length === group.hooks.length ? group : { ...group, hooks });
    }
    projectConfig.hooks.events[event] = rebuilt;
  }
  }
  const servers = projectConfig.mcp?.servers ?? {};
  const lastBinding = !Object.keys(servers).some(name => name.startsWith("ssh-workspace-"));
  return { serverName, mcpServerEntry, recoveryHooks, sessionStartHooks, lastBinding, ...(note ? { note } : {}) };
}

export interface RemovalPreview {
  status: "removal_preview";
  revision: string;
  profilePath: string;
  bindingName?: string;
  serverName: string;
  note?: string;
  blocked: boolean;
  pending: RemovalPending;
  wouldRemove: {
    mcpServerEntry: boolean;
    recoveryHooks: number;
    sessionStartHooks: number;
    codex?: { mcpServerEntry: boolean; recoveryHooks: number; sessionStartHooks: number };
    agy?: { mcpServerEntry: boolean; recoveryHooks: number; sessionStartHooks: number; note?: string };
    connectionFile: { path: string; generated: boolean };
    localStateDir: string;
    lastBinding: boolean;
  };
  instructions: string;
}

export interface RemoveOutcome {
  status: "removed";
  profilePath: string;
  bindingName?: string;
  serverName: string;
  unhooked: { mcpServerEntry: boolean; recoveryHooks: number; sessionStartHooks: number; note?: string;
    codex?: { mcpServerEntry: boolean; recoveryHooks: number; sessionStartHooks: number };
    agy?: { mcpServerEntry: boolean; recoveryHooks: number; sessionStartHooks: number; note?: string } };
  connectionFile: { path: string; removed: boolean; reason?: string };
  localStateDir: { path: string; removed: boolean; reason?: string };
  remoteStateDir: string;
  lastBinding: boolean;
  legacyDocs?: LegacyDocCleanup;
  legacyCleanupError?: string;
  registryIssues?: RemovalPending["registryIssues"];
  instructions: string;
}

/** Removes one binding's local integration. With a revision the removal runs;
 * without one nothing is touched and a preview with the current revision and
 * pending state is returned (the manual CLI's two-step flow). */
export async function removeWorkspaceBinding(profilePath: string, revision?: string, projectOnly = false): Promise<RemoveOutcome | RemovalPreview> {
  const absolute = resolve(profilePath);
  let content: string;
  try { content = projectOnly ? await readProjectFile(absolute) : await readFile(absolute, "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new RemoteAgentError("SETUP_PROFILE_NOT_FOUND", `No workspace profile at ${absolute}`);
    throw error;
  }
  let raw: unknown;
  try { raw = JSON.parse(content); }
  catch { throw new RemoteAgentError("SETUP_INVALID_CONFIG", "The existing profile is not valid JSON; it was left untouched"); }
  if (!profileSchema.safeParse(raw).success) {
    throw new RemoteAgentError("SETUP_INVALID_CONFIG", "The existing profile is invalid; it was left untouched");
  }
  if (revision !== undefined && revision !== revisionOf(content)) {
    throw new RemoteAgentError("SETUP_CONFLICT", "The profile changed since it was inspected (stale revision); inspect again for the current revision and retry");
  }
  let config: WorkspaceConfig;
  try { config = projectOnly ? await loadWorkspaceConfig(absolute, undefined, "setup", content) : await loadWorkspaceConfig(absolute); }
  catch (error) {
    if (error instanceof RemoteAgentError && ["WORKSPACE_MISMATCH", "SETUP_CONFLICT", "SETUP_INVALID_PATH"].includes(error.code)) throw error;
    const detail = error instanceof Error ? error.message : String(error);
    throw new RemoteAgentError("SETUP_INVALID_SSH_CONFIG", `Could not derive the binding identity (${detail}); the profile's referenced SSH config must stay readable until removal, and the profile was left untouched`);
  }
  const pending = await removalPending(config);
  const generatedConnection = join(config.localRoot, config.bindingName
    ? `.ssh-mcp-connection.${config.bindingName}.json` : ".ssh-mcp-connection.json");
  // Only the reserved local pathname can be ours. A link pointing from it to
  // an external library does not transfer ownership of that library to setup.
  const generated = foldPath(config.sshConfigFile) === foldPath(generatedConnection);
  if (generated) await checkIntegrationPath(config.localRoot, generatedConnection);
  const statePath = identityStateDirectory(config.localStateDir, config.identity);
  const configPath = join(config.localRoot, ".zcode", "config.json");
  const codex = config.clients.includes("codex") && config.codexIntegration !== "plugin"
    ? await planCodexIntegration(config, false) : undefined;
  const codexReport = codex ? { mcpServerEntry: codex.mcpServerEntry, recoveryHooks: codex.recoveryHooks,
    sessionStartHooks: codex.sessionStartHooks } : undefined;
  const agy = config.clients.includes("agy") ? await planAgyIntegration(config, false) : undefined;
  const agyReport = agy ? { mcpServerEntry: agy.mcpServerEntry, recoveryHooks: agy.recoveryHooks,
    sessionStartHooks: agy.sessionStartHooks, ...(agy.note ? { note: agy.note } : {}) } : undefined;

  const manageZcode = config.clients.includes("zcode");
  const { original, config: projectConfig } = manageZcode ? await readProjectConfig(configPath) : { original: undefined, config: {} };
  const plan = await planUnhook(projectConfig, config, absolute);
  const noOtherProfiles = !(await hasOtherWorkspaceProfile(config.localRoot, absolute));
  const zcodeLast = manageZcode
    ? plan.lastBinding && noOtherProfiles
    : !noOtherProfiles ? false
      : await readZcodeConfig(configPath).then(({ config: project }) => !registered(project.mcp?.servers)).catch(() => false);
  const projected = { zcode: zcodeLast, codex: codex?.lastBinding, agy: agy?.lastBinding };
  const notes = [plan.note, agy?.note].filter(Boolean);
  const combinedNote = notes.length ? notes.join("; ") : undefined;
  if (revision === undefined) {
    return {
      status: "removal_preview", revision: revisionOf(content), profilePath: absolute,
      ...(config.bindingName ? { bindingName: config.bindingName } : {}),
      serverName: plan.serverName,
      ...(combinedNote ? { note: combinedNote } : {}),
      blocked: pending.tasks.length + pending.transfers.length > 0,
      pending,
      wouldRemove: {
        mcpServerEntry: plan.mcpServerEntry, recoveryHooks: plan.recoveryHooks, sessionStartHooks: plan.sessionStartHooks,
        ...(codexReport ? { codex: codexReport } : {}),
        ...(agyReport ? { agy: agyReport } : {}),
        connectionFile: { path: config.sshConfigFile, generated },
        localStateDir: statePath, lastBinding: await lastProjectBinding(config.localRoot, projected),
      },
      instructions: "Pass this revision back to execute the removal. Blocked until every pending task and transfer is acknowledged; registryIssues list local registration defects worth checking first. Close other sessions and MCP servers still using this binding before removing — registrations they create during removal would be deleted or orphaned. No SSH connection is ever made.",
    };
  }

  if (pending.tasks.length || pending.transfers.length) {
    const parts: string[] = [];
    if (pending.tasks.length) parts.push(`${pending.tasks.length} unacknowledged task(s) [${pending.tasks.slice(0, 10).join(", ")}${pending.tasks.length > 10 ? ", …" : ""}]`);
    if (pending.transfers.length) parts.push(`${pending.transfers.length} unacknowledged transfer(s) [${pending.transfers.slice(0, 10).join(", ")}${pending.transfers.length > 10 ? ", …" : ""}]`);
    throw new RemoteAgentError("SETUP_PENDING_OPERATIONS", `This binding still has ${parts.join(" and ")} from its whole history, not just one conversation. Acknowledge or cancel each one first (job CLI / remote_ack for tasks, transfer acknowledgement); removal has no force option. Nothing was removed.`);
  }

  // Surgery order (issue #28): unhook first so the recovery hook never runs
  // against a deleted profile, then delete the profile, then the generated
  // connection file and the local identity state directory.
  // Close the inspect-to-delete window as far as cheaply possible (the same
  // before-check writeAtomic uses): a profile rewritten behind our back
  // aborts here, before any mutation has happened.
  const fresh = await readOptional(absolute);
  if (fresh !== undefined && revisionOf(fresh) !== revision) {
    throw new RemoteAgentError("SETUP_CONFLICT", "The profile changed since it was inspected (stale revision); inspect again for the current revision and retry");
  }
  const unhookWrites: IntegrationWrite[] = [
    ...((plan.mcpServerEntry || plan.recoveryHooks || plan.sessionStartHooks) && original !== undefined
      ? [{ path: configPath, content: JSON.stringify(projectConfig, null, 2) + "\n", original }] : []),
    ...(codex?.writes ?? []),
    ...(agy?.writes ?? []),
  ];
  await applyIntegrationWrites(config.localRoot, unhookWrites);
  try { await unlink(absolute); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") throw new RemoteAgentError("SETUP_REMOVE_PARTIAL",
      `The project integration was unhooked, but the profile could not be deleted (${code ?? "unknown"}): ${absolute}. Close whatever holds it and retry remove with the same revision; the generated connection file and local state directory were left in place.`);
  }
  await cleanupEmptyDirectories(config.localRoot, agy?.cleanupDirs ?? []);
  let connectionFile: RemoveOutcome["connectionFile"];
  if (!generated) {
    connectionFile = { path: config.sshConfigFile, removed: false,
      reason: "external SSH config file is never deleted; remove it yourself if nothing else uses it" };
  } else {
    try { await unlink(generatedConnection); connectionFile = { path: config.sshConfigFile, removed: true }; }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      connectionFile = code === "ENOENT" ? { path: config.sshConfigFile, removed: true }
        : { path: config.sshConfigFile, removed: false, reason: `delete failed (${code ?? "unknown"}); remove the generated file manually` };
    }
  }
  let localState: RemoveOutcome["localStateDir"] = { path: statePath, removed: true };
  try { await rm(statePath, { recursive: true, force: true }); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    localState = { path: statePath, removed: false, reason: `delete failed (${code ?? "unknown"}); remove the directory manually once nothing holds it` };
  }
  // A preview uses the intended writes; destructive project-wide reclaim uses the
  // live inventories after commit, including hosts this removal just wrote.
  const lastBinding = await lastProjectBinding(config.localRoot);
  let legacyDocs: LegacyDocCleanup | undefined;
  let legacyCleanupError: string | undefined;
  if (lastBinding) {
    // Everything binding-specific is already gone; a locked project root must
    // not cost the caller the removal report itself.
    try { legacyDocs = await cleanupLegacyGeneratedDocs(config.localRoot); }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      legacyCleanupError = `legacy document cleanup failed (${code ?? "unknown"}); check the project root manually`;
    }
  }
  return {
    status: "removed", profilePath: absolute,
    ...(config.bindingName ? { bindingName: config.bindingName } : {}),
    serverName: plan.serverName,
    unhooked: { mcpServerEntry: plan.mcpServerEntry, recoveryHooks: plan.recoveryHooks,
      sessionStartHooks: plan.sessionStartHooks, ...(codexReport ? { codex: codexReport } : {}),
      ...(agyReport ? { agy: agyReport } : {}), ...(combinedNote ? { note: combinedNote } : {}) },
    connectionFile, localStateDir: localState,
    remoteStateDir: config.remoteStateDir,
    lastBinding,
    ...(legacyDocs ? { legacyDocs } : {}),
    ...(legacyCleanupError ? { legacyCleanupError } : {}),
    ...(pending.registryIssues.length ? { registryIssues: pending.registryIssues } : {}),
    instructions: "No SSH connection was made. The remote state directory keeps its records until the workspace server's maintenance cycles reclaim them by retention; delete it manually over SSH if it must go now. Keep any remaining .ssh-mcp-*.json (other bindings, external SSH configs) in this project's .gitignore; if the deleted files were ever committed, commit the deletions yourself — remove never runs git commands. If a cleanup step failed or the process was interrupted after this point, finish by hand: delete the reported paths that still exist (a re-run cannot resume once the profile is gone).",
  };
}
