import { lstat, readdir, readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { SERVER_CONFIG } from "../config/server.js";
import { agyPluginNameForWorkspaceId } from "../config/workspace.js";
import { agyCommandHook, agyHookArgv, ownsProfile, ownsProfileArgv, workspaceProfileArg, type IntegrationWrite } from "./client-hooks.js";
import { RemoteAgentError } from "./remote-agent-client.js";

export { agyPluginNameForWorkspaceId };

function isPlainObject(value: unknown): value is Record<string, any> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

async function assertNotLinkedDirectory(path: string, message: string): Promise<boolean> {
  try {
    const info = await lstat(path);
    if (info.isSymbolicLink() || !info.isDirectory()) throw new RemoteAgentError("SETUP_INVALID_PATH", message);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function readPluginFile(path: string): Promise<string | undefined> {
  try {
    const info = await lstat(path);
    if (!info.isFile()) throw new RemoteAgentError("SETUP_INVALID_PATH", "AGY plugin files must be regular files, not links or directories");
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

function parseOptionalJsonObject(text: string | undefined, label: string): Record<string, any> {
  if (text === undefined) return {};
  let parsed: unknown;
  try { parsed = JSON.parse(text); }
  catch { throw new RemoteAgentError("SETUP_INVALID_CONFIG", `The existing AGY ${label} is not valid JSON; it was left untouched`); }
  if (!isPlainObject(parsed)) throw new RemoteAgentError("SETUP_INVALID_CONFIG", `AGY ${label} must be a JSON object`);
  return parsed;
}

const eventSpecs = [
  { event: "SessionStart", executor: "session-start.js", timeout: 65 },
  { event: "PreInvocation", executor: "recovery.js", timeout: 15 },
] as const;

function agyHookArgs(entry: unknown, executor: string): string[] | undefined {
  const argv = agyHookArgv(entry);
  if (!argv?.[1] || basename(argv[1]) !== executor) return undefined;
  // Inventory recognizes what the hook CLI can run. Ownership is stricter:
  // duplicate workspace flags can run, but the entry must stay foreign.
  try {
    const { values } = parseArgs({ args: argv.slice(2),
      options: { workspace: { type: "string" }, client: { type: "string" }, help: { type: "boolean" } } });
    if (values.client === "agy" && values.workspace && !values.help) return argv.slice(1);
  } catch { /* Not a runnable workspace hook. */ }
}

async function checkedPluginsDirectory(localRoot: string) {
  const agentsDir = join(localRoot, ".agents");
  const pluginsDir = join(agentsDir, "plugins");
  await assertNotLinkedDirectory(agentsDir, "The project's .agents directory must not be a symlink or junction");
  return await assertNotLinkedDirectory(pluginsDir, "The project's .agents/plugins directory must not be a symlink or junction")
    ? pluginsDir : undefined;
}

function mcpServers(config: Record<string, any>): Record<string, any> {
  if (config.mcpServers !== undefined && !isPlainObject(config.mcpServers)) {
    throw new RemoteAgentError("SETUP_INVALID_CONFIG", "AGY mcp_config.json mcpServers must be a JSON object");
  }
  return { ...config.mcpServers };
}

function hasWorkspaceMcp(servers: Record<string, any>) {
  return servers.workspace !== undefined ||
    Object.values(servers).some(entry => workspaceProfileArg(entry?.args, ["index.js"]) !== undefined);
}

async function readRegisteredPlugin(pluginsDir: string, name: string) {
  const dir = join(pluginsDir, name);
  if (!await assertNotLinkedDirectory(dir, "AGY plugin directories must not be links")) return undefined;
  const manifest = await readPluginFile(join(dir, "plugin.json"));
  if (manifest === undefined) return undefined; // Leftover user files do not register a binding.
  parseOptionalJsonObject(manifest, "plugin.json");
  return dir;
}

async function readPluginConfig(dir: string, file: "mcp_config.json" | "hooks.json") {
  return parseOptionalJsonObject(await readPluginFile(join(dir, file)), file);
}

function workspaceHookNamespace(config: Record<string, any>, name: string): Record<string, any> {
  const ns = config[name];
  if (ns !== undefined && !isPlainObject(ns)) throw new RemoteAgentError("SETUP_INVALID_CONFIG", "Invalid AGY hook namespace: " + name);
  return ns ?? {};
}

function hookList(namespace: Record<string, any>, event: string): any[] {
  const list = namespace[event];
  if (list !== undefined && !Array.isArray(list)) throw new RemoteAgentError("SETUP_INVALID_CONFIG", `AGY hooks.json ${event} must be a JSON array`);
  return list ?? [];
}

async function readWorkspaceHooks(dir: string, name: string) {
  const ns = workspaceHookNamespace(await readPluginConfig(dir, "hooks.json"), name);
  return eventSpecs.flatMap(({ event, executor }) => hookList(ns, event).flatMap(entry => {
    const argv = agyHookArgs(entry, executor);
    return argv ? [argv] : [];
  }));
}

export async function hasForeignAgyRegistration(profile: { localRoot: string; workspaceId: string; profilePath: string }) {
  const name = agyPluginNameForWorkspaceId(profile.workspaceId);
  const plugin = await checkedPluginsDirectory(profile.localRoot)
    .then(dir => dir && readRegisteredPlugin(dir, name)).catch(() => undefined);
  if (!plugin) return false;
  // An unrelated host need not be repaired; one bad file cannot hide a readable slot in the other.
  const [workspace, hooks] = await Promise.all([
    readPluginConfig(plugin, "mcp_config.json").then(config => mcpServers(config).workspace).catch(() => undefined),
    readWorkspaceHooks(plugin, name).catch(() => []),
  ]);
  if (workspace !== undefined && !await ownsProfile(workspace, profile.profilePath, "mcp")) return true;
  for (const argv of hooks) if (!await ownsProfileArgv(argv, profile.profilePath)) return true;
  return false;
}

export async function hasAgyWorkspaceBinding(localRoot: string, exceptName?: string): Promise<boolean> {
  const dir = await checkedPluginsDirectory(localRoot);
  if (!dir) return false;
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.name === exceptName || !entry.name.startsWith("ssh-workspace-") || entry.isFile()) continue;
    const plugin = await readRegisteredPlugin(dir, entry.name);
    if (!plugin) continue;
    // A partial binding can still invoke recovery even after someone removed its MCP.
    if (hasWorkspaceMcp(mcpServers(await readPluginConfig(plugin, "mcp_config.json"))) ||
        (await readWorkspaceHooks(plugin, entry.name)).length) return true;
  }
  return false;
}

export interface AgyIntegrationPlan {
  writes: IntegrationWrite[];
  cleanupDirs: string[];
  pluginDir: string;
  pluginManifestPath: string;
  mcpConfigPath: string;
  hooksPath: string;
  mcpServerEntry: boolean;
  recoveryHooks: number;
  sessionStartHooks: number;
  foreignRegistration: boolean;
  lastBinding: boolean;
  note?: string;
}

export async function planAgyIntegration(
  profile: { localRoot: string; workspaceId: string; bindingName?: string; profilePath: string },
  install: boolean,
): Promise<AgyIntegrationPlan> {
  const pluginName = agyPluginNameForWorkspaceId(profile.workspaceId);
  const pluginDir = join(profile.localRoot, ".agents", "plugins", pluginName);
  const pluginManifestPath = join(pluginDir, "plugin.json");
  const mcpConfigPath = join(pluginDir, "mcp_config.json");
  const hooksPath = join(pluginDir, "hooks.json");

  await checkedPluginsDirectory(profile.localRoot);
  const pluginDirExists = await assertNotLinkedDirectory(pluginDir, `The project's AGY plugin directory (${pluginName}) must not be a symlink or junction`);
  const entries = pluginDirExists ? await readdir(pluginDir) : [];
  const unchanged = { writes: [], cleanupDirs: [], pluginDir, pluginManifestPath, mcpConfigPath, hooksPath,
    mcpServerEntry: false, recoveryHooks: 0, sessionStartHooks: 0, foreignRegistration: false, lastBinding: false };
  if (entries.length && !entries.includes("plugin.json")) {
    const note = "User files occupy " + pluginDir + " without a plugin.json; move them out before enabling AGY";
    if (install) throw new RemoteAgentError("SETUP_CONFLICT", note);
    return { ...unchanged, note };
  }

  const [originalPlugin, originalMcp, originalHooks] = await Promise.all([
    readPluginFile(pluginManifestPath),
    readPluginFile(mcpConfigPath),
    readPluginFile(hooksPath),
  ]);

  const pluginConfig = parseOptionalJsonObject(originalPlugin, "plugin.json");
  const mcpConfig = parseOptionalJsonObject(originalMcp, "mcp_config.json");
  const hooksConfig = parseOptionalJsonObject(originalHooks, "hooks.json");

  const existingMcpServers = mcpServers(mcpConfig);
  const ownMcp = await ownsProfile(existingMcpServers.workspace, profile.profilePath, "mcp");
  const foreignMcpSlot = existingMcpServers.workspace !== undefined && !ownMcp;

  const hookNamespace = workspaceHookNamespace(hooksConfig, pluginName);
  const buildRoot = fileURLToPath(new URL("../", import.meta.url));

  let recoveryHooks = 0;
  let sessionStartHooks = 0;
  let foreignWorkspaceHook = false;
  const nextHookLists: Record<string, any[]> = {};

  for (const { event, executor, timeout } of eventSpecs) {
    const list = hookList(hookNamespace, event);
    const generated = {
      ...agyCommandHook([
        process.execPath,
        join(buildRoot, "cli", executor),
        "--workspace", profile.profilePath,
        "--client", "agy",
      ]),
      timeout,
    };
    const kept: any[] = [];
    let placed = false;
    for (const candidate of list) {
      const argv = agyHookArgs(candidate, executor);
      if (argv && await ownsProfileArgv(argv, profile.profilePath, [executor])) {
        if (event === "PreInvocation") recoveryHooks++;
        else sessionStartHooks++;
        if (install && !placed) {
          kept.push(generated);
          placed = true;
        }
      } else {
        if (argv) foreignWorkspaceHook = true;
        kept.push(candidate);
      }
    }
    if (install && !placed) kept.push(generated);
    if (hookNamespace[event] !== undefined || install) nextHookLists[event] = kept;
  }

  const label = profile.bindingName ?? profile.workspaceId;
  const manifestFields = { name: pluginName, displayName: `SSH Workspace (${label})`, version: SERVER_CONFIG.version,
    description: `Guarded SSH workspace binding (${label})` };
  // A generated manifest is still ours if both registration maps were emptied by hand.
  // A bare third-party manifest with nothing but a matching name isn't evidence of ownership.
  const knownManifest = pluginConfig.displayName === manifestFields.displayName && pluginConfig.description === manifestFields.description;
  const hasAnyOwn = ownMcp || recoveryHooks > 0 || sessionStartHooks > 0;
  const hasCustomConfig = Object.keys(existingMcpServers).length > 0 || Object.keys(mcpConfig).some(k => k !== "mcpServers")
    || Object.keys(hooksConfig).length > 0;
  const foreignPluginManifest = originalPlugin !== undefined &&
    (pluginConfig.name !== pluginName || (!hasAnyOwn && !hasCustomConfig && !knownManifest));
  const foreignRegistration = foreignMcpSlot || foreignWorkspaceHook;

  if (install) {
    if (foreignPluginManifest) {
      throw new RemoteAgentError("SETUP_CONFLICT", `A different AGY plugin already occupies ${pluginDir}`);
    }
    if (foreignMcpSlot) {
      throw new RemoteAgentError("SETUP_CONFLICT", `A different AGY MCP server already uses 'workspace' inside ${pluginName}`);
    }
    if (foreignWorkspaceHook ||
        (Object.values(hookNamespace).some(list => !Array.isArray(list) || list.length > 0) && !recoveryHooks && !sessionStartHooks)) {
      throw new RemoteAgentError("SETUP_CONFLICT", "A different AGY hook already occupies the " + pluginName + " namespace");
    }
    const nextPlugin = { ...pluginConfig, ...manifestFields };
    const nextPluginText = JSON.stringify(nextPlugin, null, 2) + "\n";
    const nextMcp = {
      ...mcpConfig,
      mcpServers: {
        ...existingMcpServers,
        workspace: {
          command: process.execPath,
          args: [join(buildRoot, "index.js"), "--workspace", profile.profilePath],
        },
      },
    };
    const nextMcpText = JSON.stringify(nextMcp, null, 2) + "\n";
    const nextNamespace = { ...hookNamespace, ...nextHookLists };
    const nextHooksText = JSON.stringify({ ...hooksConfig, [pluginName]: nextNamespace }, null, 2) + "\n";

    const writes: IntegrationWrite[] = [];
    if (nextPluginText !== originalPlugin) writes.push({ path: pluginManifestPath, original: originalPlugin, content: nextPluginText });
    if (nextMcpText !== originalMcp) writes.push({ path: mcpConfigPath, original: originalMcp, content: nextMcpText });
    if (nextHooksText !== originalHooks) writes.push({ path: hooksPath, original: originalHooks, content: nextHooksText });

    return {
      writes, cleanupDirs: [], pluginDir, pluginManifestPath, mcpConfigPath, hooksPath,
      mcpServerEntry: ownMcp, recoveryHooks, sessionStartHooks, foreignRegistration, lastBinding: false,
    };
  }

  if (foreignPluginManifest) {
    return { ...unchanged, foreignRegistration, note: `an unrelated AGY plugin exists at ${pluginDir}; it was left untouched` };
  }

  const writes: IntegrationWrite[] = [];
  const notes: string[] = [];
  const nextMcp = { ...mcpConfig };
  if (ownMcp) delete existingMcpServers.workspace;
  if (Object.keys(existingMcpServers).length) nextMcp.mcpServers = existingMcpServers;
  else delete nextMcp.mcpServers;
  if (foreignMcpSlot) notes.push(`an entry uses the generated name ${pluginName}/workspace but points at a different workspace; it was left untouched`);

  const nextNamespace = { ...hookNamespace };
  for (const [event, kept] of Object.entries(nextHookLists)) {
    if (kept.length) nextNamespace[event] = kept;
    else delete nextNamespace[event];
  }
  const nextHooks = { ...hooksConfig };
  if (Object.keys(nextNamespace).length) nextHooks[pluginName] = nextNamespace;
  else delete nextHooks[pluginName];

  // Don't reformat user-only files. Empty generated containers, including ones
  // the user already emptied, have no host registration and need no manifest.
  for (const [path, original, remaining, changed] of [
    [mcpConfigPath, originalMcp, nextMcp, ownMcp],
    [hooksPath, originalHooks, nextHooks, recoveryHooks + sessionStartHooks > 0],
  ] as const) {
    if (original === undefined) continue;
    if (!Object.keys(remaining).length) writes.push({ path, original, content: undefined });
    else if (changed) writes.push({ path, original, content: JSON.stringify(remaining, null, 2) + "\n" });
  }
  const cleanupDirs: string[] = [];
  const removeManifest = !Object.keys(nextMcp).length && !Object.keys(nextHooks).length;
  if (removeManifest) {
    if (originalPlugin !== undefined) writes.push({ path: pluginManifestPath, original: originalPlugin, content: undefined });
    if (pluginDirExists) cleanupDirs.push(pluginDir);
  }
  if (entries.some(name => !["plugin.json", "mcp_config.json", "hooks.json"].includes(name))) {
    notes.push(`User files were kept in ${pluginDir}` + (removeManifest ? "; move them out before re-enabling AGY" : ""));
  }
  return {
    writes, cleanupDirs, pluginDir, pluginManifestPath, mcpConfigPath, hooksPath,
    mcpServerEntry: ownMcp, recoveryHooks, sessionStartHooks, foreignRegistration,
    // The current plugin's retained registrations plus the live sibling inventory.
    lastBinding: !hasWorkspaceMcp(existingMcpServers) && !foreignWorkspaceHook &&
      !await hasAgyWorkspaceBinding(profile.localRoot, pluginName).catch(() => true),
    ...(notes.length ? { note: notes.join("; ") } : {}),
  };
}
