import { readFile, realpath, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { bindingNamePattern, profileSchema, serverNameForWorkspaceId } from "../config/workspace.js";
import { hookArgv, ownsProfile } from "./client-hooks.js";
import { generatedCodexBlock, inspectCodexBlock, parseCodexConfig, parseCodexHooks } from "./codex-integration.js";
import { RemoteAgentError } from "./remote-agent-client.js";
import { checkIntegrationPath, revisionOf } from "./workspace-setup.js";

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

/** Local inventory only. Do not load the referenced SSH library, user configuration or task state. */
export async function previewCodexMigration(localRoot: string, bindingName?: string) {
  if (bindingName !== undefined && !bindingNamePattern.test(bindingName)) {
    throw new RemoteAgentError("SETUP_INVALID_BINDING", "Invalid project binding name");
  }
  const root = isAbsolute(localRoot) && await realpath(localRoot).catch(() => undefined);
  if (!root || !(await stat(root)).isDirectory()) throw new RemoteAgentError("SETUP_INVALID_PATH", "Use an absolute existing project directory");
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
  return {
    status: "migration_preview" as const, localRoot: root, bindingName: bindingName ?? null, profilePath,
    exists: !!profile, currentMode, modeChange, configPath, hooksPath, revision,
    wouldRemove: { mcpServers, hooks: {
      UserPromptSubmit: hookGroupIndices.UserPromptSubmit.length, SessionStart: hookGroupIndices.SessionStart.length,
    } },
    hookGroupIndices, conflicts, kept,
    backup: "Before switching, protect original copies of the binding and affected project files, recording missing files.",
    rollback: "Recheck for subsequent edits before restoring. Restore originals and the previous mode; never overwrite user changes.",
    instructions: "Read-only preview; no SSH or file changes. Indices are zero-based. Resolve conflicts before switching. Check global manual registrations for duplicates yourself.",
  };
}
