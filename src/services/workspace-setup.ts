import { link, lstat, mkdir, open, readFile, realpath, rename, rm, rmdir, unlink } from "node:fs/promises";
import { randomUUID, createHash } from "node:crypto";
import { basename, dirname, isAbsolute, join, relative, resolve, sep, toNamespacedPath } from "node:path";
import { fileURLToPath } from "node:url";
import { agyPluginNameForWorkspaceId, identityStateDirectory, loadWorkspaceConfig, profileSchema, serverNameForWorkspaceId, WorkspaceConfig } from "../config/workspace.js";
import { TaskService } from "./task-service.js";
import { TransferService } from "./transfer-service.js";
import { RemoteAgentError } from "./remote-agent-client.js";
import { WorkspaceClient } from "../config/workspace.js";
import { ownsProfile, type IntegrationWrite } from "./client-hooks.js";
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
async function checkIntegrationPath(localRoot: string, path: string, directory = false) {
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

/** Managed hosts supply their post-removal plans; inventory the other hosts read-only.
 * An unreadable inventory cannot authorize deletion of project-wide legacy docs. */
async function lastProjectBinding(root: string, projected: Partial<Record<WorkspaceClient, boolean>> = {}) {
  const free = await Promise.all([
    projected.zcode ?? readZcodeConfig(join(root, ".zcode", "config.json")).then(({ config }) => !registered(config.mcp?.servers)).catch(() => false),
    projected.codex ?? readCodexConfig(join(root, ".codex", "config.toml")).then(({ parsed }) => !registered(parsed.mcp_servers)).catch(() => false),
    projected.agy ?? inspectAgyPluginRegistrations(root).then(found => !found),
  ]);
  return free.every(Boolean);
}

export async function setupWorkspaceIntegration(profile: IntegrationProfile, apply: boolean, profileWrite?: IntegrationWrite) {
  const buildRoot = fileURLToPath(new URL("../", import.meta.url));
  const configPath = join(profile.localRoot, ".zcode", "config.json");
  const clients = profile.clients ?? ["zcode"];
  const manageZcode = clients.includes("zcode") || profile.previousClients?.includes("zcode");
  const { original, config } = manageZcode ? await readProjectConfig(configPath) : { original: undefined, config: {} };
  const codex = clients.includes("codex") || profile.previousClients?.includes("codex")
    ? await planCodexIntegration(profile, clients.includes("codex")) : undefined;
  const installAgy = clients.includes("agy");
  const serverName = serverNameForWorkspaceId(profile.workspaceId);
  // Check AGY read-only before a host switch can try to edit damaged files.
  // When installing AGY, its planner checks the same inventory after validating the target.
  const [zcodeSlot, codexSlot, foreignAgy] = await Promise.all([
    manageZcode ? undefined : readZcodeConfig(configPath).then(({ config }) => config.mcp?.servers?.[serverName]).catch(() => undefined),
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
  const events = config.hooks?.events ?? {};
  for (const event of ["UserPromptSubmit", "SessionStart"]) {
    const hook = { type: "process", command: process.execPath,
      args: [join(buildRoot, "cli", event === "SessionStart" ? "session-start.js" : "recovery.js"), "--workspace", profile.profilePath, "--client", "zcode"],
      ...(event === "SessionStart" ? { timeoutMs: 65000 } : {}) };
    const groups = [];
    let placed = false;
    for (const group of events[event] ?? []) {
      const kept = [];
      for (const candidate of group.hooks) {
        if (await ownsProfile(candidate, profile.profilePath, "hook")) {
          if (clients.includes("zcode") && !placed) { kept.push(hook); placed = true; }
        } else kept.push(candidate);
      }
      if (kept.length) groups.push({ ...group, hooks: kept });
    }
    if (clients.includes("zcode") && !placed) groups.push({ hooks: [hook] });
    if (manageZcode) events[event] = groups;
  }
  const mcpServer = { command: process.execPath, args: [join(buildRoot, "index.js"), "--workspace", profile.profilePath] };
  const previous = config.mcp?.servers?.[serverName];
  if (previous !== undefined && !await ownsProfile(previous, profile.profilePath, "mcp")) {
    throw new RemoteAgentError("SETUP_CONFLICT", "A different MCP server already uses the generated name; choose another workspaceId");
  }
  const servers = { ...config.mcp?.servers };
  if (clients.includes("zcode")) servers[serverName] = { ...mcpServer, enable: true };
  else delete servers[serverName];
  const updated = { ...config,
    mcp: { ...config.mcp, servers },
    hooks: { ...config.hooks, ...(clients.includes("zcode") ? { enabled: true } : {}), events },
  };
  // Issue #31: configure no longer writes project markdown — remote_help is
  // the single guidance source. The one-time migration below reclaims files
  // whose content still matches a known generated generation.
  let legacyDocs: LegacyDocCleanup | undefined;
  if (apply) {
    const writes: IntegrationWrite[] = [
      ...(manageZcode ? [{ path: configPath, content: JSON.stringify(updated, null, 2) + "\n", original }] : []),
      ...(codex?.writes ?? []),
      ...(agy?.writes ?? []),
      ...(profileWrite ? [profileWrite] : []),
    ];
    await applyIntegrationWrites(profile.localRoot, writes);
    await cleanupEmptyDirectories(profile.localRoot, agy?.cleanupDirs ?? []);
    if (!profileWrite) legacyDocs = await cleanupLegacyGeneratedDocs(profile.localRoot);
  }
  return { applied: apply, configPath, config: updated, serverName, mcpServer,
    clients, ...(codex ? { codex: { configPath: codex.configPath, hooksPath: codex.hooksPath } } : {}),
    ...(agy ? { agy: { pluginDir: agy.pluginDir, pluginManifestPath: agy.pluginManifestPath, mcpConfigPath: agy.mcpConfigPath, hooksPath: agy.hooksPath,
      ...(agy.note ? { note: agy.note } : {}) } } : {}),
    ...(legacyDocs ? { legacyDocs } : {}),
    note: "Project integration is prepared. Reopen or reload the project to load new MCP and hooks. Review and trust hooks in each selected client (Codex: /hooks and project trust). ZCode integration targets the user's verified 3.14.x project-hook support; versions ignoring project hooks need another supported registration source." +
      (clients.includes("agy") ? ` AGY workspace MCP: ${agyPluginNameForWorkspaceId(profile.workspaceId)}_workspace.` : "") +
      " No global config was changed. Suggest adding .ssh-mcp-*.json and .agents/plugins/ssh-workspace-*/ to .gitignore; setup does not edit .gitignore." };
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

/** True when both strings name the same file on disk: the exact text configure
 * wrote, or any spelling that still resolves to it (case on Windows, a link). */
async function samePath(candidate: string, target: string): Promise<boolean> {
  if (candidate === target) return true;
  try { return await realpath(candidate) === await realpath(target); }
  catch { return false; }
}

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
async function removalPending(config: WorkspaceConfig): Promise<RemovalPending> {
  const tasks = new TaskService(removalOffline, config.localStateDir, config.identity);
  const transfers = new TransferService(removalOffline, config, removalOffline);
  const pendingTasks = await tasks.pendingAcross();
  const pendingTransfers = await transfers.pendingAcross();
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
async function planUnhook(projectConfig: Record<string, any>, config: WorkspaceConfig, profilePath: string) {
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
export async function removeWorkspaceBinding(profilePath: string, revision?: string): Promise<RemoveOutcome | RemovalPreview> {
  const absolute = resolve(profilePath);
  let content: string;
  try { content = await readFile(absolute, "utf8"); }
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
  try { config = await loadWorkspaceConfig(absolute); }
  catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new RemoteAgentError("SETUP_INVALID_SSH_CONFIG", `Could not derive the binding identity (${detail}); the profile's referenced SSH config must stay readable until removal, and the profile was left untouched`);
  }
  const pending = await removalPending(config);
  const generatedConnection = join(config.localRoot, config.bindingName
    ? `.ssh-mcp-connection.${config.bindingName}.json` : ".ssh-mcp-connection.json");
  const generated = await samePath(config.sshConfigFile, generatedConnection);
  const statePath = identityStateDirectory(config.localStateDir, config.identity);
  const configPath = join(config.localRoot, ".zcode", "config.json");
  const codex = config.clients.includes("codex") ? await planCodexIntegration(config, false) : undefined;
  const codexReport = codex ? { mcpServerEntry: codex.mcpServerEntry, recoveryHooks: codex.recoveryHooks,
    sessionStartHooks: codex.sessionStartHooks } : undefined;
  const agy = config.clients.includes("agy") ? await planAgyIntegration(config, false) : undefined;
  const agyReport = agy ? { mcpServerEntry: agy.mcpServerEntry, recoveryHooks: agy.recoveryHooks,
    sessionStartHooks: agy.sessionStartHooks, ...(agy.note ? { note: agy.note } : {}) } : undefined;

  const manageZcode = config.clients.includes("zcode");
  const { original, config: projectConfig } = manageZcode ? await readProjectConfig(configPath) : { original: undefined, config: {} };
  const plan = await planUnhook(projectConfig, config, absolute);
  const projected = { zcode: manageZcode ? plan.lastBinding : undefined, codex: codex?.lastBinding, agy: agy?.lastBinding };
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
    try { await unlink(config.sshConfigFile); connectionFile = { path: config.sshConfigFile, removed: true }; }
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
