import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { createHash } from "node:crypto";
import { readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, posix, relative, resolve } from "node:path";
import { CommandLineParser } from "../cli/command-line-parser.js";
import { RemoteAgentError } from "../services/remote-agent-client.js";
import { DIRECTORY_SCOPE_HINT } from "../services/file-service.js";
import { codexWakeStatus } from "../services/codex-wake.js";
import { checkIntegrationPath, migrateZcodeProject, setupWorkspaceIntegration, removeWorkspaceBinding, revisionOf, writeAtomic } from "../services/workspace-setup.js";
import { checkProjectRoot, readProjectFile, bindingNamePattern, profileSchema, clientsSchema, sessionStartSchema, sessionStartDefaults } from "../config/workspace.js";
import { pluginPolicySectionSchema, policyPatchSchema, policySectionSchema, resolvePolicy, StoredPolicy } from "../config/policy.js";
import { categoryIds, settingsCatalog, canReset, storedOnlySettings } from "../config/settings-catalog.js";
import { globalPatchSchema } from "../config/inline-wait.js";
import { manageGlobalSettings } from "../services/global-settings.js";
import { SERVER_CONFIG } from "../config/server.js";
import { migrateCodexProject } from "../services/codex-migration.js";
import type { ToolRegistrar } from "./workspace-tools.js";

const optionalPath = z.string().min(1).optional();
const inputSchema = {
  clients: clientsSchema.optional().describe("Project clients: zcode, codex, agy, or a combination; creation defaults to zcode. Existing bindings use inspect/update."),
  sessionStart: sessionStartSchema.optional().describe("At next SessionStart, optionally inject AGENTS.md and .agents/skills metadata (plus .zcode/skills in ZCode). Defaults: disabled, timeoutMs=5000 for the whole read, maxBytes=8192; 0 removes the byte limit. Timeout skips all content; client limits still apply. Partial updates preserve siblings; disabling cannot retract prior context."),
  action: z.enum(["configure", "inspect", "update", "remove", "list_connections", "migrate_zcode"]).optional().describe("configure (default), inspect, update, remove, list_connections, or migrate_zcode; update/remove/migrate_zcode need revision; remove/migrate_zcode need explicit request."),
  revision: z.string().min(1).optional().describe("Revision for update/remove or migrate_zcode confirmation."),
  policy: policySectionSchema.optional().describe("Partial quota/retention/search/maintenance patch; omitted leaves preserve stored values/defaults. Applies next operation/maintenance; existing expiry timestamps stay unchanged."),
  bindingName: z.string().regex(bindingNamePattern).optional().describe("Unique lowercase project binding name; omit for the original unnamed binding."),
  localRoot: optionalPath.describe("Existing absolute local project directory; ask the user, never infer process cwd."),
  remoteRoot: optionalPath.describe("Existing absolute Linux project directory."),
  remoteStateDir: optionalPath.describe("Writable persistent absolute Linux helper/state directory."),
  sshConfigFile: optionalPath.describe("Existing SSH MCP JSON library path; credentials stay there."),
  connectionName: z.string().min(1).optional().describe("Name returned by list_connections; complete SSH identity from that JSON library."),
  host: z.string().min(1).optional().describe("SSH host for explicit settings without a JSON library."),
  port: z.number().int().min(1).max(65535).optional(),
  username: z.string().min(1).optional(),
  privateKey: optionalPath.describe("Absolute local private-key path, never key contents; encrypted keys use an agent/config."),
  sshAgent: z.string().min(1).optional().describe("SSH agent socket/pipe, or pageant on Windows."),
  workspaceId: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/).optional(),
  directoryScope: z.enum(["restricted", "unrestricted"]).optional().describe("Ask user: restricted confines guarded file tools to remoteRoot (default); unrestricted needs explicit consent. Read/edit/version and SSH allowedRemotePaths checks remain; remoteRoot stays default cwd."),
  pythonPath: optionalPath.describe("Absolute Linux Python >=3.6 executable; default /usr/bin/python3."),
  localStateDir: optionalPath.describe("Absolute local state directory; defaults to private user state."),
};
// The independent v4 --setup entry keeps its published schema.
export const pluginInputSchema = { ...inputSchema,
  policy: pluginPolicySectionSchema.optional(),
  action: z.enum([...inputSchema.action.unwrap().options, "migrate_codex", "catalog", "inspect_global", "update_global", "reset_global", "reset"]).optional(),
  category: z.enum(categoryIds).optional(),
  global: globalPatchSchema.optional(),
  setting: z.string().min(1).optional(),
  migration: z.enum(["apply", "rollback"]).optional(),
};
const setupSchema = z.object(pluginInputSchema);
type SetupInput = z.infer<typeof setupSchema>;
type PluginHost = "zcode" | "codex";

// Any explicit SSH field switches the whole call to explicit settings; the
// preset library is never field-merged with per-call credentials.
const hasExplicitSsh = (input: SetupInput) => Boolean(input.host || input.username || input.privateKey || input.sshAgent || input.port);

/** Changing any of these in place would rekey the binding identity or strand its recorded state. */
const IDENTITY_LOCKED: Record<string, string> = {
  sshConfigFile: "the referenced SSH config resolves the server connection",
  connectionName: "the selected connection identifies the server",
  host: "the server address is part of the binding identity",
  port: "the server port is part of the binding identity",
  username: "the login user is part of the binding identity",
  privateKey: "authentication must stay untouched by configuration updates",
  sshAgent: "authentication must stay untouched by configuration updates",
  remoteRoot: "the remote source root is part of the binding identity",
  remoteStateDir: "the remote state directory locates all remote task state",
  localStateDir: "the local state directory locates all local task registrations",
  workspaceId: "the workspace id is part of the binding identity",
};

function firstIssue(error: z.ZodError): string {
  const issue = error.issues[0];
  return issue ? `${issue.path.join(".")}: ${issue.message}` : "invalid value";
}

function parsePolicyPatch(value: StoredPolicy | undefined): StoredPolicy | undefined {
  if (value === undefined) return undefined;
  const candidate = policyPatchSchema.safeParse(value);
  if (!candidate.success) throw new RemoteAgentError("SETUP_INVALID_POLICY", `Invalid policy section: ${firstIssue(candidate.error)}`);
  return candidate.data;
}

const askLocalRoot = {
  status: "needs_input",
  questions: [{ fields: ["localRoot"], question: "要查看或调整哪个本机项目目录中的绑定？请提供本机绝对路径。" }],
  instructions: "Ask the user for the local project directory, then call remote_setup again with the same action and that directory. Nothing was read or written.",
};

/** Resolves the profile file an inspect/update/remove call addresses. */
async function resolveProfilePath(input: SetupInput): Promise<string> {
  if (!isAbsolute(input.localRoot!)) throw new RemoteAgentError("SETUP_INVALID_PATH", "Local directories must be absolute");
  const localRoot = await realpath(input.localRoot!);
  if (!await stat(localRoot).then(info => info.isDirectory())) throw new RemoteAgentError("SETUP_INVALID_PATH", "localRoot must be an existing directory");
  return join(localRoot, input.bindingName ? `.ssh-mcp-workspace.${input.bindingName}.json` : ".ssh-mcp-workspace.json");
}

/** Locates and validates the existing profile an inspect/update call addresses. */
async function loadProfileForAction(input: SetupInput, host?: PluginHost): Promise<{ profilePath: string; content: string; raw: Record<string, unknown> }> {
  const profilePath = await resolveProfilePath(input);
  let content: string;
  try { content = host ? await readProjectFile(profilePath) : await readFile(profilePath, "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new RemoteAgentError("SETUP_PROFILE_NOT_FOUND", `No workspace profile ${input.bindingName ? `for binding '${input.bindingName}' ` : "for this project "}at ${profilePath}; call remote_setup without an action to create it`);
    }
    throw error;
  }
  let raw: unknown;
  try { raw = JSON.parse(content); }
  catch { throw new RemoteAgentError("SETUP_INVALID_CONFIG", "The existing profile is not valid JSON; it was left untouched"); }
  const validated = profileSchema.safeParse(raw);
  if (!validated.success) throw new RemoteAgentError("SETUP_INVALID_CONFIG", `The existing profile is invalid (${firstIssue(validated.error)}); it was left untouched`);
  if (host && (!(validated.data.clients ?? ["zcode"]).includes(host)
    || (host === "codex" && validated.data.codexIntegration !== "plugin"))) {
    throw new RemoteAgentError("SETUP_PROFILE_NOT_FOUND", "No matching binding for this plugin; check remote_bindings");
  }
  if (host) await checkProjectRoot(dirname(profilePath), validated.data.localRoot);
  return { profilePath, content, raw: raw as Record<string, unknown> };
}

function checkBindingName(input: SetupInput) {
  if (input.bindingName !== undefined && !bindingNamePattern.test(input.bindingName)) {
    throw new RemoteAgentError("SETUP_INVALID_BINDING", "bindingName must be 1-64 lowercase letters, digits, or hyphens and start with a letter or digit; this keeps binding files unambiguous on case-insensitive systems");
  }
}

async function inspectFromTool(input: SetupInput, host?: PluginHost) {
  checkBindingName(input);
  if (!input.localRoot) return askLocalRoot;
  const { profilePath, content, raw } = await loadProfileForAction(input, host);
  const profile = profileSchema.parse(raw);
  return {
    status: "inspected", profilePath, revision: revisionOf(content),
    config: {
      workspaceId: profile.workspaceId,
      ...(profile.bindingName ? { bindingName: profile.bindingName } : {}),
      connectionName: profile.connectionName,
      sshConfigFile: profile.sshConfigFile,
      remoteRoot: profile.remoteRoot,
      remoteStateDir: profile.remoteStateDir,
      directoryScope: profile.directoryScope ?? "restricted",
      pythonPath: profile.pythonPath,
      ...(profile.localRoot ? { localRoot: profile.localRoot } : {}),
      ...(profile.localStateDir ? { localStateDir: profile.localStateDir } : {}),
      policy: resolvePolicy(profile.policy, host ? "plugin" : undefined),
      clients: profile.clients ?? ["zcode"],
      ...(profile.clients?.includes("codex") ? { codexIntegration: profile.codexIntegration ?? "project" } : {}),
      sessionStart: { ...sessionStartDefaults, ...profile.sessionStart },
    },
    ...(host ? storedOnlySettings() : {}),
    authentication: {
      source: resolve(dirname(profilePath), profile.sshConfigFile),
      connectionName: profile.connectionName,
      note: "Credentials stay inside the referenced SSH config file; inspect never reads, echoes, or rewrites passwords, passphrases, or private key contents",
    },
    updatable: ["policy", "directoryScope", "pythonPath", "clients", "sessionStart"],
    identityLocked: Object.keys(IDENTITY_LOCKED),
    instructions: "config shows profile values including defaults; storedOnly keys do not affect execution. Change updatable fields with action='update' plus this revision. identityLocked fields (server connection, directories, workspaceId) cannot change in place: configure a new binding with a new bindingName for a new target and keep this binding until its tasks and state are finished and cleaned up. No SSH connection was made.",
  };
}

// Only the plugin exposes these actions. Reject mixed requests before any
// configure/update/remove dispatch; a typo must not create or change a binding.
const settingActions = {
  catalog: ["category"],
  inspect_global: [],
  update_global: ["revision", "global"],
  reset_global: ["revision", "setting"],
  reset: ["bindingName", "revision", "setting"],
} as const;

export function checkSettingsInput(input: SetupInput, host?: PluginHost) {
  const action = input.action ?? "configure";
  const fields = Object.keys(input);
  if (Object.hasOwn(settingActions, action)) {
    const allowed: readonly string[] = settingActions[action as keyof typeof settingActions];
    if (host && fields.every(k => k === "action" || k === "localRoot" || allowed.includes(k))) return;
  } else if (!fields.some(k => ["category", "global", "setting"].includes(k))) return;
  throw new RemoteAgentError("SETUP_INVALID_SETTING", "Do not mix global, catalog and binding operations. Inspect one scope at a time.");
}

// Remove only a known override, never user-supplied arbitrary JSON paths.
function resetPreference(profile: Record<string, unknown>, setting: string | undefined) {
  if (!setting || !canReset(setting, "binding")) {
    throw new RemoteAgentError("SETUP_INVALID_SETTING", "Choose one resettable binding key from catalog; clients needs an explicit full list.");
  }
  const parts = setting.split(".");
  function drop(parent: Record<string, unknown>, depth: number): boolean {
    const key = parts[depth];
    if (!Object.hasOwn(parent, key)) return false;
    if (depth + 1 === parts.length) delete parent[key];
    else {
      const child = { ...parent[key] as Record<string, unknown> };
      if (!drop(child, depth + 1)) return false;
      if (Object.keys(child).length) parent[key] = child;
      else delete parent[key];
    }
    return true;
  }
  return drop(profile, 0) ? [setting] : [];
}

async function updateFromTool(input: SetupInput, host?: PluginHost) {
  checkBindingName(input);
  if (!input.localRoot) return askLocalRoot;
  if (!input.revision) throw new RemoteAgentError("SETUP_REVISION_REQUIRED", "Update requires the revision returned by a previous inspect of this binding; inspect first, then retry with that revision");
  const { profilePath, content, raw } = await loadProfileForAction(input, host);
  if (revisionOf(content) !== input.revision) {
    throw new RemoteAgentError("SETUP_CONFLICT", "The profile changed since it was inspected (stale revision); inspect again for the current revision and retry");
  }
  const locked = Object.keys(IDENTITY_LOCKED).find(field => (input as unknown as Record<string, unknown>)[field] !== undefined);
  if (locked) {
    throw new RemoteAgentError("SETUP_IDENTITY_LOCKED", `'${locked}' cannot be updated in place: ${IDENTITY_LOCKED[locked]}. Changing it would strand this binding's tasks, read credentials, and transfer records. Configure a new binding (a new bindingName via remote_setup) for the new target and keep this binding until its old state is finished and cleaned up`);
  }
  if (input.directoryScope !== undefined && input.directoryScope !== "restricted" && input.directoryScope !== "unrestricted") {
    throw new RemoteAgentError("SETUP_INVALID_SCOPE", "directoryScope must be 'restricted' or 'unrestricted'; an unrestricted scope requires the user's explicit decision, never a default");
  }
  if (input.pythonPath !== undefined && (!posix.isAbsolute(input.pythonPath) || input.pythonPath.includes("\0"))) {
    throw new RemoteAgentError("SETUP_INVALID_PATH", "pythonPath must be an absolute POSIX path without NUL");
  }
  const patch = parsePolicyPatch(input.policy);
  const updated: Record<string, unknown> = { ...raw };
  const changed = input.action === "reset" ? resetPreference(updated, input.setting) : [];
  const previous = profileSchema.parse(raw);
  const previousClients = previous.clients ?? ["zcode" as const];
  if (input.clients !== undefined) {
    const clients = clientsSchema.parse(input.clients);
    if (!clients.includes("codex")) {
      if (host && previousClients.includes("codex") && previous.codexIntegration !== "plugin") {
        throw new RemoteAgentError("SETUP_CONFLICT", "Use a reviewed migration for project Codex entries; plugin update cannot remove and re-add them");
      }
      delete updated.codexIntegration;
    } else if (host && !previousClients.includes("codex")) {
      updated.codexIntegration = "plugin";
    }
    updated.clients = clients;
    if (JSON.stringify(clients) !== JSON.stringify(previousClients)) changed.push("clients");
  }
  if (input.sessionStart !== undefined) {
    const patch = sessionStartSchema.parse(input.sessionStart);
    const before = { ...sessionStartDefaults, ...(raw.sessionStart as object) };
    updated.sessionStart = { ...(raw.sessionStart as object), ...patch };
    for (const key of Object.keys(patch) as Array<keyof typeof patch>) {
      if (patch[key] !== before[key]) changed.push(`sessionStart.${key}`);
    }
  }
  if (input.directoryScope !== undefined) {
    const before = (updated.directoryScope as string | undefined) ?? "restricted";
    if (input.directoryScope === "unrestricted") updated.directoryScope = "unrestricted";
    else delete updated.directoryScope;
    if (((updated.directoryScope as string | undefined) ?? "restricted") !== before) changed.push("directoryScope");
  }
  if (input.pythonPath !== undefined && updated.pythonPath !== input.pythonPath) {
    updated.pythonPath = input.pythonPath;
    changed.push("pythonPath");
  }
  if (patch) {
    const stored = updated.policy && typeof updated.policy === "object" && !Array.isArray(updated.policy)
      ? updated.policy as Record<string, unknown> : {};
    const merged: Record<string, Record<string, unknown>> = {};
    const incoming = patch as unknown as Record<string, unknown>;
    for (const group of new Set([...Object.keys(stored), ...Object.keys(incoming)])) {
      const existing = stored[group];
      if (incoming[group] === undefined) {
        if (existing !== undefined) merged[group] = { ...(existing as Record<string, unknown>) };
        continue;
      }
      const base = existing && typeof existing === "object" && !Array.isArray(existing) ? existing as Record<string, unknown> : {};
      merged[group] = { ...base, ...(incoming[group] as Record<string, unknown>) };
    }
    for (const [group, leaves] of Object.entries(incoming)) {
      if (!leaves || typeof leaves !== "object") continue;
      const previous = stored[group] && typeof stored[group] === "object" && !Array.isArray(stored[group])
        ? stored[group] as Record<string, unknown> : {};
      for (const leaf of Object.keys(leaves as Record<string, unknown>)) {
        if (previous[leaf] !== merged[group][leaf]) changed.push(`policy.${group}.${leaf}`);
      }
    }
    if (Object.keys(merged).length) updated.policy = merged;
    else delete updated.policy;
  }
  const finalCheck = profileSchema.safeParse(updated);
  if (!finalCheck.success) {
    throw new RemoteAgentError("SETUP_INVALID_POLICY", `The update would produce an invalid profile (${firstIssue(finalCheck.error)}); nothing was written`);
  }
  const policy = resolvePolicy(finalCheck.data.policy, host ? "plugin" : undefined);
  // Both maintenance engines compare old records against today's policy.
  // Reject the entire edit before touching the profile or any host integration.
  if (host && changed.some(key => key.startsWith("policy.retention."))) {
    const before = resolvePolicy(previous.policy, "plugin").retention;
    for (const key of Object.keys(before) as Array<keyof typeof before>) {
      if (key !== "readTokenMs" && policy.retention[key] < before[key]) {
        throw new RemoteAgentError("SETUP_RETENTION_SHORTENING",
          `Shortening ${key} could purge existing records on the next maintenance cycle. Keep or extend it; no changes were written.`);
      }
    }
  }
  const next = input.action === "reset" && !changed.length ? content : JSON.stringify(updated, null, 2) + "\n";
  const integrationProfile = { ...finalCheck.data, localRoot: dirname(profilePath), profilePath, previousClients,
    // Only an explicit standalone clients update manages project-level Codex entries.
    preserveCodexProject: Boolean(host) || !input.clients || previous.codexIntegration === "plugin" };
  let note: string | undefined;
  let integrationReport: Awaited<ReturnType<typeof setupWorkspaceIntegration>> | undefined;
  if (input.clients !== undefined || (!host && input.sessionStart !== undefined)) {
    integrationReport = await setupWorkspaceIntegration(integrationProfile, true, { path: profilePath, content: next, original: content });
    const notes: string[] = [];
    if (integrationReport.agy?.note) notes.push(integrationReport.agy.note);
    const cleanup = integrationReport.zcode.cleanup;
    if (cleanup) {
      const removedCount = cleanup.removed.hooks.UserPromptSubmit + cleanup.removed.hooks.SessionStart + cleanup.removed.mcpServers.length;
      if (removedCount > 0) notes.push(`removed ${removedCount} legacy ZCode project entry/entries while switching away from zcode`);
      if (cleanup.note) notes.push(cleanup.note);
    }
    if (integrationReport.zcode.legacyEntriesDetected && (input.clients === undefined || input.clients.includes("zcode"))) {
      notes.push("legacy project ZCode hook/MCP entries were detected; call remote_setup action='migrate_zcode' for a preview");
    }
    note = notes.length ? notes.join("; ") : undefined;
  } else await writeAtomic(profilePath, next, content);
  const zcodeIntegrationText = integrationReport?.zcode.pluginManaged
    ? " ZCode tools are provided by the plugin's global MCP and hooks; project .zcode/config.json is not written by setup." +
      (integrationReport.zcode.legacyEntriesDetected ? " Legacy project ZCode hook/MCP entries were detected; run action='migrate_zcode' for a preview and confirm with its revision." : "")
    : "";
  return {
    status: "updated", profilePath, revision: revisionOf(next), changed, ...(note ? { note } : {}),
    ...(integrationReport ? { zcode: integrationReport.zcode } : {}),
    policy, ...(host ? storedOnlySettings(changed) : {}),
    effective: "Runtime policy changes apply from the next operation or maintenance cycle; storedOnly keys have no runtime effect. Running operations keep their snapshot. Stored expiresAt values are never recalculated; age-based maintenance uses current retention even for existing records. directoryScope changes apply on the next plugin file call. Fixed-profile workspace servers read directoryScope and pythonPath at startup.",
    instructions: "Only the listed fields changed; authentication was neither read nor rewritten. Verify with action='inspect'. Identity and authentication fields stay locked — configure a new binding for a new server or directory target." + zcodeIntegrationText +
      (finalCheck.data.codexIntegration === "plugin" ? " Codex uses plugin hooks; review them in Codex." : ""),
  };
}

/** Previews or applies the project-level migration of old setup-written ZCode
 * hook/MCP entries. Without a revision nothing is written. */
async function migrateZcodeFromTool(input: SetupInput) {
  if (!input.localRoot) return {
    status: "needs_input",
    questions: [{ fields: ["localRoot"], question: "要迁移哪个本机项目目录中的旧 ZCode hook/MCP 条目？请提供本机绝对路径。" }],
    instructions: "Ask the user for the local project directory, then call remote_setup again with action='migrate_zcode' and that directory. Nothing was read or written.",
  };
  return migrateZcodeProject(input.localRoot, input.revision);
}

/** Decommissions one binding (issue #28). The core owns validation; this
 * wrapper only resolves the addressed profile and enforces the revision. */
async function removeFromTool(input: SetupInput, host?: PluginHost) {
  checkBindingName(input);
  if (!input.localRoot) return askLocalRoot;
  if (!input.revision) throw new RemoteAgentError("SETUP_REVISION_REQUIRED", "Remove requires the revision returned by a previous inspect of this binding; inspect first, then retry with that revision");
  const profilePath = host ? (await loadProfileForAction(input, host)).profilePath : await resolveProfilePath(input);
  return removeWorkspaceBinding(profilePath, input.revision, !!host);
}

/** One library entry as setup may reveal it: the connection name plus the
 * optional purpose text its entry carries. Authentication never leaves the file. */
interface ConnectionEntry { name: string; description?: string }

/** Read only named SSH MCP JSON connections; never return authentication. */
function connectionEntries(sshConfigFile: string): Promise<ConnectionEntry[]> {
  if (!isAbsolute(sshConfigFile)) throw new RemoteAgentError("SETUP_INVALID_PATH", "sshConfigFile must be an absolute local path");
  return readFile(sshConfigFile, "utf8").then(text => {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && Object.keys(parsed).length === 0) {
      throw new RemoteAgentError("SETUP_INVALID_SSH_CONFIG", "The SSH config file contains no connections; fix the file or provide host/username fields instead of a config path");
    }
    return Object.entries(CommandLineParser.parseArgs(["--config-file", sshConfigFile]).configs)
      .map(([name, { description }]) => ({ name, ...(description ? { description } : {}) }));
  }).catch(error => {
    if (error instanceof RemoteAgentError) throw error;
    throw new RemoteAgentError("SETUP_INVALID_SSH_CONFIG", "Could not load the SSH config; check the file path and config format without sharing its credentials");
  });
}

/** Only the described entries, keyed by connection name; an undescribed library yields {}. */
const descriptionsOf = (entries: ConnectionEntry[]): Record<string, string> => Object.fromEntries(
  entries.flatMap((entry): [string, string][] => entry.description ? [[entry.name, entry.description]] : []));
const connectionLabel = (entry: ConnectionEntry) => entry.description ? `${entry.name}（${entry.description}）` : entry.name;

/** Machine-level default library path; kept outside the maintained
 * ~/.ssh-mcp-agent state directory so retention cycles never touch it.
 * The setup skill's set-default-config script is the writing entry;
 * SSH_MCP_SETUP_DEFAULTS keeps both ends on the same file (empty counts as unset). */
const setupDefaultsPath = () => process.env.SSH_MCP_SETUP_DEFAULTS || join(homedir(), ".ssh-mcp-setup-defaults.json");

/** Reads the saved default SSH MCP JSON library path; ENOENT means none. */
async function readDefaultConfig(defaultsPath: string): Promise<string | undefined> {
  let text: string;
  try { text = await readFile(defaultsPath, "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new RemoteAgentError("SETUP_INVALID_CONFIG", `Could not read the default SSH config file ${defaultsPath} (${(error as NodeJS.ErrnoException).code ?? error}); fix the file access or delete that file`);
  }
  try {
    const value = (JSON.parse(text) as { sshConfigFile?: unknown })?.sshConfigFile;
    if (value === undefined) return undefined;
    if (typeof value !== "string" || !isAbsolute(value)) {
      throw new RemoteAgentError("SETUP_INVALID_CONFIG", `The saved default sshConfigFile in ${defaultsPath} is not an absolute path; fix or delete that file`);
    }
    return value;
  } catch (error) {
    if (error instanceof RemoteAgentError) throw error;
    throw new RemoteAgentError("SETUP_INVALID_CONFIG", `The default SSH config file ${defaultsPath} is not valid JSON; fix or delete that file`);
  }
}

async function listConnectionsFromTool(input: SetupInput, defaultSshConfigFile?: string, defaultsPath?: string) {
  const sshConfigFile = input.sshConfigFile ?? (defaultsPath ? await readDefaultConfig(defaultsPath) : undefined) ?? defaultSshConfigFile;
  if (!sshConfigFile) return {
    status: "needs_input", connections: [], descriptions: {},
    questions: [{ fields: ["sshConfigFile"], question: "请提供已登记服务器的 SSH MCP JSON 配置文件绝对路径；或用 setup 技能的 set-default-config 脚本持久化默认路径，此后不再重复提供。" }],
    instructions: "Ask only for the SSH MCP JSON configuration path, then call remote_setup action='list_connections' again with sshConfigFile. Do not search ~/.ssh or infer an OpenSSH config path: that is a different configuration format. No files were written and no SSH connection was made.",
  };
  const entries = await connectionEntries(sshConfigFile);
  return {
    status: "connections_listed", connections: entries.map(entry => entry.name), descriptions: descriptionsOf(entries),
    instructions: "These names are complete connection choices from the SSH MCP JSON library; authentication stays in that file. descriptions maps a connection name to the purpose text its library entry carries; names it omits have none. Ask the user to choose a connectionName (descriptions may help identify it), then call remote_setup to configure the binding with that choice and the workspace directories. Reuse the same sshConfigFile when this call explicitly supplied one. Do not search ~/.ssh for host or authentication details. No files were written and no SSH connection was made.",
  };
}
/** Single entry the MCP tool calls; dispatches on the optional action field. */
export async function setupFromTool(input: SetupInput, defaultSshConfigFile?: string, defaultsPath: string = setupDefaultsPath(), host?: PluginHost) {
  const action = input.action ?? "configure";
  checkSettingsInput(input, host);
  if (action === "catalog" && host) return settingsCatalog(host, input.category);
  if (action === "inspect_global" || action === "update_global" || action === "reset_global") return manageGlobalSettings(action, input);
  if (input.migration && action !== "migrate_codex") throw new RemoteAgentError("SETUP_CONFLICT", "migration requires migrate_codex");
  if (action === "list_connections") return listConnectionsFromTool(input, defaultSshConfigFile, defaultsPath);
  if (action === "inspect") return inspectFromTool(input, host);
  if (action === "update" || action === "reset") return updateFromTool(input, host);
  if (action === "remove") return removeFromTool(input, host);
  if (action === "migrate_zcode") return migrateZcodeFromTool(input);
  if (action === "migrate_codex") {
    if (!input.localRoot) return askLocalRoot;
    return migrateCodexProject(input.localRoot, input.bindingName, input.migration, input.revision);
  }
  return configureFromTool(input, defaultSshConfigFile, defaultsPath, host);
}

export async function configureFromTool(input: SetupInput, defaultSshConfigFile?: string, defaultsPath?: string, host?: PluginHost) {
  // Explicit per-call SSH settings win; then the saved machine default; the
  // setup service's startup library is only the last fallback.
  if (!input.sshConfigFile && !hasExplicitSsh(input)) {
    const fallback = (defaultsPath ? await readDefaultConfig(defaultsPath) : undefined) ?? defaultSshConfigFile;
    if (fallback) input = { ...input, sshConfigFile: fallback };
  }
  const questions: Array<{ fields: string[]; question: string }> = [];
  checkBindingName(input);
  if (input.directoryScope !== undefined && input.directoryScope !== "restricted" && input.directoryScope !== "unrestricted") {
    throw new RemoteAgentError("SETUP_INVALID_SCOPE", "directoryScope must be 'restricted' or 'unrestricted'; an unrestricted scope requires the user's explicit decision, never a default");
  }
  const initialPolicy = parsePolicyPatch(input.policy);
  if (!input.localRoot) questions.push({ fields: ["localRoot"], question: "用哪个本机绝对路径作为工作区？请选择独立项目目录。" });
  if (!input.remoteRoot || !input.remoteStateDir) questions.push({ fields: ["remoteRoot", "remoteStateDir"], question: input.directoryScope === "unrestricted"
    ? "无边界绑定的远端默认执行目录（建议远端 home，如 /home/user）和可写的持久状态目录分别是什么？均需绝对路径。"
    : "远端 Linux 的源码目录和可写的持久状态目录分别是什么？均需绝对路径。" });
  if (input.sshConfigFile && hasExplicitSsh(input)) {
    throw new RemoteAgentError("SETUP_CONFLICT", "Choose either an existing SSH config or host/auth fields, not both");
  }
  if (!input.sshConfigFile) {
    if (!input.host || !input.username) questions.push({ fields: ["sshConfigFile", "host", "username", "port"], question: "提供 SSH 地址、用户名、端口（默认 22），或已有原版 SSH MCP JSON 配置文件路径。" });
    if (!input.privateKey && !input.sshAgent) questions.push({ fields: ["privateKey", "sshAgent", "sshConfigFile"], question: "使用哪个本机私钥文件或 SSH agent？若用密码/密钥口令，请在本机已有 SSH 配置中填写，再提供该配置路径；不要把密码、口令或私钥内容发到对话。" });
  }
  let connectionName = input.connectionName;
  let connections: string[] = [];
  let descriptions: Record<string, string> = {};
  if (input.sshConfigFile) {
    const entries = await connectionEntries(input.sshConfigFile);
    const names = entries.map(entry => entry.name);
    if (!connectionName && names.length === 1) connectionName = names[0];
    connections = names;
    descriptions = descriptionsOf(entries);
    if (!connectionName) questions.push({ fields: ["connectionName"], question: `选择连接名：${entries.slice(0, 20).map(connectionLabel).join("、")}（选定即完成连接配置，主机与认证细节都在预存库内，无需另行查证）` });
    else if (!names.includes(connectionName)) throw new RemoteAgentError("SETUP_INVALID_CONNECTION", "The selected connection does not exist in the SSH config");
  }
  if (questions.length) return { status: "needs_input", questions, connections, descriptions,
    instructions: "Ask the user for these missing values, reuse already confirmed information, then call remote_setup again with the complete fields. A connection name from the preset library is the complete connection choice — host and credentials stay inside it, so there is nothing to look up or verify. Remote directories and connection choices come only from the user — not from local SSH configs, not from guessing, and no address probing: setup never connects, so a probe proves nothing. Never ask for passwords or private-key contents in chat. Nothing was written and no SSH connection was made." };
  if (!isAbsolute(input.localRoot!) || (input.localStateDir && !isAbsolute(input.localStateDir))) throw new RemoteAgentError("SETUP_INVALID_PATH", "Local directories must be absolute");
  for (const value of [input.remoteRoot!, input.remoteStateDir!, input.pythonPath ?? "/usr/bin/python3"]) {
    if (!posix.isAbsolute(value) || value.includes("\0")) throw new RemoteAgentError("SETUP_INVALID_PATH", "Linux paths must be absolute POSIX paths without NUL");
  }
  if (posix.normalize(input.remoteStateDir!) === "/") throw new RemoteAgentError("SETUP_INVALID_PATH", "Do not use the Linux filesystem root for task state");
  const localRoot = await realpath(input.localRoot!);
  if (!await stat(localRoot).then(info => info.isDirectory())) throw new RemoteAgentError("SETUP_INVALID_PATH", "localRoot must be an existing directory");
  if (input.privateKey && (!isAbsolute(input.privateKey) || !await stat(input.privateKey).then(info => info.isFile()))) {
    throw new RemoteAgentError("SETUP_INVALID_PATH", "privateKey must be the absolute path of an existing local file");
  }
  // Legacy unnamed bindings keep their original workspaceId and file names so existing task ownership survives.
  const localKey = process.platform === "win32" ? localRoot.toLowerCase() : localRoot;
  const binding = input.bindingName;
  const workspaceId = input.workspaceId ?? (binding
    ? `remote-${binding}-` + createHash("sha256").update(localKey + "\0" + binding).digest("hex").slice(0, 12)
    : "remote-" + createHash("sha256").update(localKey).digest("hex").slice(0, 12));
  const profilePath = join(localRoot, binding ? `.ssh-mcp-workspace.${binding}.json` : ".ssh-mcp-workspace.json");
  const generatedPath = join(localRoot, binding ? `.ssh-mcp-connection.${binding}.json` : ".ssh-mcp-connection.json");
  const sshConfigFile = input.sshConfigFile ? resolve(input.sshConfigFile) : generatedPath;
  if (host && input.sshConfigFile && !relative(generatedPath, sshConfigFile)) {
    throw new RemoteAgentError("SETUP_CONFLICT", "The supplied library uses this binding's reserved connection path. Choose a different bindingName or a private library outside the project");
  }
  connectionName = connectionName ?? "remote";
  const clients = input.clients ? clientsSchema.parse(input.clients) : host ? [host] : undefined;
  const profile = { workspaceId, ...(binding ? { bindingName: binding } : {}), connectionName, sshConfigFile, localRoot,
    remoteRoot: input.remoteRoot, remoteStateDir: input.remoteStateDir, pythonPath: input.pythonPath ?? "/usr/bin/python3",
    ...(input.directoryScope === "unrestricted" ? { directoryScope: "unrestricted" as const } : {}),
    ...(input.localStateDir ? { localStateDir: input.localStateDir } : {}),
    ...(clients ? { clients } : {}),
    ...(host && clients?.includes("codex") ? { codexIntegration: "plugin" as const } : {}),
    ...(input.sessionStart ? { sessionStart: sessionStartSchema.parse(input.sessionStart) } : {}),
    ...(initialPolicy && Object.keys(initialPolicy).length ? { policy: initialPolicy } : {}) };
  const content = JSON.stringify(profile, null, 2) + "\n";
  await checkIntegrationPath(localRoot, profilePath);
  let old: string | undefined;
  try { old = host ? await readProjectFile(profilePath) : await readFile(profilePath, "utf8"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  if (old !== undefined && old !== content) throw new RemoteAgentError("SETUP_CONFLICT", "This project already has a different workspace profile. Use remote_setup action='inspect'/'update' for this binding's adjustable fields, or choose an empty local project for a new target");
  let connectionWrite;
  if (!input.sshConfigFile) {
    await checkIntegrationPath(localRoot, sshConfigFile);
    const auth = JSON.stringify({ [connectionName]: { host: input.host, port: input.port ?? 22, username: input.username,
      ...(input.privateKey ? { privateKey: resolve(input.privateKey) } : {}), ...(input.sshAgent ? { agent: input.sshAgent } : {}) } }, null, 2) + "\n";
    let previous: string | undefined;
    try { previous = await readFile(sshConfigFile, "utf8"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    if (previous !== undefined && previous !== auth) throw new RemoteAgentError("SETUP_CONFLICT", "Generated SSH connection settings differ; inspect the existing file before changing authentication");
    connectionWrite = { path: sshConfigFile, content: auth, original: previous };
  }
  // Plan every host before committing; publish the profile last in the same rollback group.
  const integration = await setupWorkspaceIntegration({ ...profile, localRoot, profilePath }, true,
    { path: profilePath, content, original: old }, connectionWrite);
  return { status: "configured", localRoot, profilePath, serverName: integration.serverName,
    directoryScope: input.directoryScope === "unrestricted" ? "unrestricted" : "restricted",
    ...(input.directoryScope !== "unrestricted" && { directoryScopeHint: DIRECTORY_SCOPE_HINT }),
    hooksInstalled: integration.hooksInstalled, pluginManaged: integration.pluginManaged, sshVerified: false,
    ...(host ? { clients, codexIntegration: profile.codexIntegration, ...storedOnlySettings(
      Object.entries(initialPolicy ?? {}).flatMap(([group, values]) => Object.keys(values).map(key => `policy.${group}.${key}`)),
    ) } : {}),
    zcode: integration.zcode,
    ...(integration.legacyDocs ? { legacyDocs: integration.legacyDocs } : {}),
    instructions: integration.note + (host
      ? " Check remote_bindings in each selected plugin. No SSH connection was made. Ask before verifying with remote_workspace."
      : " Guidance lives in the plugin workspace MCP's remote_help tool; legacy markdown files configure used to write are reclaimed and reported in legacyDocs when they still match known generated text. ZCode tools and session recovery are provided by the plugin's global MCP and hooks; after the plugin is installed, use remote_bash/remote_workspace and remote_help. Call remote_setup again with a new bindingName whenever the user wants another remote target in this project.") };
}

export interface SetupToolOptions {
  host?: PluginHost;
  defaultSshConfigFile?: string;
  defaultsPath?: string;
}

/** The embedding entry point owns the server, transport and shutdown handlers. */
export function registerSetupTool(server: ToolRegistrar, { defaultSshConfigFile, defaultsPath, host }: SetupToolOptions = {}): void {
  server.registerTool("remote_setup", { description: "Configure/manage a project SSH binding without SSH. ZCode tools are plugin-provided: setup writes binding/connection config, no project .zcode/config.json hooks/MCP. Missing fields return questions; ask the user, never guess credentials or paths. list_connections lists JSON-library names and descriptions. inspect returns sanitized config and revision for update/remove. update accepts only policy, directoryScope, pythonPath, clients, sessionStart. remove needs explicit user request and no unacknowledged tasks/transfers. migrate_zcode previews and, with its revision, removes old setup-written project ZCode entries; no SSH. A new target needs a new bindingName.",
    inputSchema: host ? pluginInputSchema : inputSchema,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false } }, async (input, extra) => {
    try {
      const result = await setupFromTool(input, defaultSshConfigFile, defaultsPath, host);
      const report = host === "codex" && "profilePath" in result && ["configured", "inspected", "updated"].includes(result.status)
        ? { ...result, codexWake: await codexWakeStatus(result.profilePath, extra.identity?.sessionId ?? "") } : result;
      return { content: [{ type: "text" as const, text: JSON.stringify(report) }] };
    }
    catch (error) {
      const known = error instanceof RemoteAgentError;
      return { isError: true, content: [{ type: "text" as const, text: JSON.stringify({ code: known ? error.code : "SETUP_FAILED",
        message: known ? error.message : "Could not prepare project integration. Check directory access and existing configuration. Retry after resolving the error.", retriable: false }) }] };
    }
  });
}

export async function runSetupServer(defaultSshConfigFile?: string): Promise<void> {
  const server = new McpServer({ ...SERVER_CONFIG, name: "ssh-mcp-setup" }, {
    instructions: "Use remote_setup for binding configuration, not remote commands. Call without arguments to discover missing inputs; ask the user and reuse confirmed values. list_connections reads JSON connection names from sshConfigFile, the saved machine default, or --config-file; never search ~/.ssh or request passwords/private-key contents. inspect precedes update/remove; remove requires explicit user request. ZCode tools and session recovery come from the plugin global MCP and hooks: setup writes only binding/connection config and no project .zcode/config.json hook/MCP entries, so no project hook trust is needed. migrate_zcode with localRoot previews old setup-written project ZCode entries; pass its revision back to confirm removal (no SSH).",
  });
  registerSetupTool(server, { defaultSshConfigFile });
  let closing = false;
  const close = async () => { if (closing) return; closing = true; await server.close(); };
  process.once("SIGINT", () => void close()); process.once("SIGTERM", () => void close()); process.stdin.once("end", () => void close());
  await server.connect(new StdioServerTransport());
}
