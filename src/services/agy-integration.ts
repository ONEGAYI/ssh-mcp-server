import { lstat, readdir, readFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { SERVER_CONFIG } from "../config/server.js";
import { agyPluginNameForWorkspaceId, agyStorageNameForWorkspaceId } from "../config/workspace.js";
import { agyCommandHook, agyHookArgv, ownsProfile, ownsProfileArgv, sameWorkspaceProfile, workspaceProfileArg, type IntegrationWrite } from "./client-hooks.js";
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
const hookOptions = { workspace: { type: "string" }, client: { type: "string" }, help: { type: "boolean" } } as const;

function agyHookArgs(entry: unknown, executor: string): string[] | undefined {
  const argv = agyHookArgv(entry);
  if (!argv?.[1] || basename(argv[1]) !== executor) return undefined;
  // Inventory recognizes what the hook CLI can run. Ownership is stricter:
  // duplicate workspace flags can run, but the entry must stay foreign.
  try {
    const { values } = parseArgs({ args: argv.slice(2), options: hookOptions });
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

/** Before a v3 project has refreshed its registration, its manifest still
 * advertises the long name. Never interpolate arbitrary manifest data into a prompt. */
export async function installedAgyPluginName(localRoot: string, workspaceId: string): Promise<string> {
  const storage = agyStorageNameForWorkspaceId(workspaceId);
  const current = agyPluginNameForWorkspaceId(workspaceId);
  if (current === storage) return current;
  const plugins = await checkedPluginsDirectory(localRoot);
  if (!plugins) return current;
  const dir = join(plugins, storage);
  if (!await assertNotLinkedDirectory(dir, "AGY plugin directories must not be links")) return current;
  const manifest = parseOptionalJsonObject(await readPluginFile(join(dir, "plugin.json")), "plugin.json");
  return manifest.name === storage ? storage : current;
}

function mcpServers(config: Record<string, any>): Record<string, any> {
  if (config.mcpServers !== undefined && !isPlainObject(config.mcpServers)) {
    throw new RemoteAgentError("SETUP_INVALID_CONFIG", "AGY mcp_config.json mcpServers must be a JSON object");
  }
  return { ...config.mcpServers };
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

const hookScript = (arg: string | undefined) =>
  arg !== undefined && eventSpecs.some(({ executor }) => win32.basename(arg).toLowerCase() === executor);

// A target is only proven for a single literal invocation; never expand a shell
// expression or use the result of this probe to replace or unhook a command.
function literalCommandArgv(text: string, powershell = false): string[] | undefined {
  const source = text.trim().replace(powershell ? /^&[ \t]+/ : /^exec[ \t]+/, "");
  if (/[\r\n$`%!^*?\u2018-\u201f]/.test(source)) return undefined;
  const word = /(?:'([^']*)'|"([^"]*)"|([^\s"'&|;()<>]+))(?:[ \t]+|$)/gy;
  const argv: string[] = [];
  let end = 0;
  for (let match; (match = word.exec(source)); end = word.lastIndex) {
    const [, single, double, bare] = match;
    if (!powershell && (process.platform === "win32" ? single !== undefined : (double ?? bare)?.includes("\\"))) return undefined;
    if (bare && /[\[\]{}~#]/.test(bare)) return undefined;
    argv.push(single ?? double ?? bare);
  }
  return end === source.length && argv.length ? argv : undefined;
}

const psEncodedPattern = "[-/](?:ec|e(?:n(?:c(?:o(?:d(?:e(?:d(?:c(?:o(?:m(?:m(?:a(?:n(?:d)?)?)?)?)?)?)?)?)?)?)?)?)?)?";
const psEncodedFlag = new RegExp(`^${psEncodedPattern}$`, "i");
const psEncodedFlagMatch = new RegExp(`(?:^|\\s)${psEncodedPattern}[ \\t]+["'\\u2018-\\u201f]?([a-z0-9+/]+={0,2})(?=$|[\\s"'\\u2018-\\u201f;&|])`, "gi");
const hasWorkspaceHookScript = /(?:^|[\\/\s"'\u2018-\u201f(\[,])(?:recovery|session-start)\.js(?=$|[\s"'\u2018-\u201f)\].,;&|])/i;
const hasWorkspaceFlag = /(?:^|[\s"'\u2018-\u201f(\[,])--workspace(?=$|[=\s"'\u2018-\u201f)\].,;&|])/i;
const mayInvokeWorkspace = (text: string) => hasWorkspaceHookScript.test(text) && hasWorkspaceFlag.test(text);

/** Read-only probe for custom MCP entries (e.g. with leading Node flags or --require preloads).
 * undefined: not a workspace MCP; null: workspace MCP with uncertain target; string: proven single target.
 * Never used to claim write/delete ownership. */
function workspaceMcpTarget(server: unknown, baseDir: string): string | null | undefined {
  if (!isPlainObject(server) || !Array.isArray(server.args)) return undefined;
  const args = server.args;
  if (!args.every(arg => typeof arg === "string")) return null;
  const wsIndices: number[] = [];
  const wsSkip = new Set<number>();
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--workspace") { wsIndices.push(i); wsSkip.add(i); wsSkip.add(i + 1); }
    else if (args[i].startsWith("--workspace=")) { wsIndices.push(i); wsSkip.add(i); }
  }
  if (!wsIndices.length) return undefined;
  if (!args.some((arg, i) => !wsSkip.has(i) && win32.basename(arg).toLowerCase() === "index.js")) return undefined;
  const at = wsIndices[0];
  if (wsIndices.length === 1 && args[at] === "--workspace" && at + 1 < args.length && args[at + 1].length > 0) {
    return isAbsolute(args[at + 1]) ? args[at + 1] : resolve(baseDir, args[at + 1]);
  }
  return null;
}

/** undefined: no registration; null: a hook may invoke a workspace, but its target is uncertain. */
function workspaceHookTarget(entry: unknown): string | null | undefined {
  const targetFromArgs = (args: string[]) => {
    if (!args.some(arg => arg === "--workspace" || arg.startsWith("--workspace="))) return undefined;
    try {
      const { values, tokens } = parseArgs({ args, options: hookOptions, tokens: true });
      if (values.help || !values.workspace) return undefined;
      return tokens.filter(token => token.kind === "option" && token.name === "workspace").length === 1 &&
        isAbsolute(values.workspace) ? values.workspace : null;
    } catch { return null; }
  };
  const marked = agyHookArgv(entry);
  if (marked && hookScript(marked[1])) return targetFromArgs(marked.slice(2));
  if (!isPlainObject(entry) || typeof entry.command !== "string") return undefined;

  const command = entry.command;
  let source = command;
  let argv = literalCommandArgv(source);
  if (argv && /^(?:powershell|pwsh)(?:\.exe)?$/i.test(win32.basename(argv[0])) &&
      argv.length >= 3 && psEncodedFlag.test(argv.at(-2)!) && /^[a-z0-9+/]+={0,2}$/i.test(argv.at(-1)!)) {
    source = Buffer.from(argv.at(-1)!, "base64").toString("utf16le");
    argv = literalCommandArgv(source, true);
  }
  if (argv && /^node(?:\.exe)?$/i.test(win32.basename(argv[0]))) {
    if (hookScript(argv[1])) return targetFromArgs(argv.slice(2));
    if (argv[1] && !argv[1].startsWith("-")) return undefined; // A different script is the operand.
  }

  // Inline shell expressions, PowerShell arrays, or -enc wrappers can name the
  // hook and flag in any order without proving a single profile.
  if (mayInvokeWorkspace(source)) return null;
  if (source === command && /(?:^|[\\/\s"'])(?:powershell|pwsh)(?:\.exe)?(?=[\s"'])/i.test(command)) {
    for (const [, encoded] of command.matchAll(psEncodedFlagMatch)) {
      if (mayInvokeWorkspace(Buffer.from(encoded, "base64").toString("utf16le"))) return null;
    }
  }
}

/** Read-only inventory. With sameId, count another or uncertain profile in that
 * plugin only. With afterWrites, inspect the exact post-removal file contents. */
export async function inspectAgyPluginRegistrations(localRoot: string, options: {
  sameId?: { workspaceId: string; profilePath: string };
  installingName?: string;
  afterWrites?: readonly IntegrationWrite[];
} = {}): Promise<boolean> {
  const { sameId, afterWrites } = options;
  const pathKey = (path: string) => process.platform === "win32" ? path.toLowerCase() : path;
  const projected = new Map(afterWrites?.map(write => [pathKey(write.path), write.content]));
  const targetName = sameId && agyStorageNameForWorkspaceId(sameId.workspaceId);
  try {
    const pluginsDir = await checkedPluginsDirectory(localRoot);
    if (!pluginsDir) return false;
    for (const entry of await readdir(pluginsDir, { withFileTypes: true })) {
      const name = pathKey(entry.name);
      if (entry.isFile()) continue;
      const dir = join(pluginsDir, entry.name);
      if (targetName && name !== targetName) {
        // The directory need not match the public name. Reject aliases already
        // declared by another project plugin, without following directory links.
        if (options.installingName && entry.isDirectory() && !entry.isSymbolicLink()) {
          const raw = await readPluginFile(join(dir, "plugin.json")).catch(() => undefined);
          if (raw) {
            try { if (JSON.parse(raw)?.name === options.installingName) return true; }
            catch { /* An invalid unrelated manifest cannot declare a plugin. */ }
          }
        }
        continue;
      }
      if (!targetName && !name.startsWith("ssh-workspace-")) continue;
      if (!await assertNotLinkedDirectory(dir, "AGY plugin directories must not be links")) continue;
      const read = async (file: string) => {
        const path = join(dir, file), key = pathKey(path);
        const text = projected.has(key) ? projected.get(key) : await readPluginFile(path);
        return parseOptionalJsonObject(text, file);
      };
      const [manifest, mcp, hooks] = await Promise.allSettled([
        read("plugin.json"), read("mcp_config.json").then(mcpServers), read("hooks.json"),
      ]);
      // A missing manifest does not erase a surviving registration. When all
      // three files are absent (e.g. user notes only), the inventory is empty.
      let found = manifest.status === "rejected" || mcp.status === "rejected" || hooks.status === "rejected";
      if (mcp.status === "fulfilled") {
        for (const [slot, server] of Object.entries(mcp.value)) {
          if (slot === "workspace") {
            if (!sameId || !await ownsProfile(server, sameId.profilePath, "mcp")) found = true;
          } else {
            const target = workspaceMcpTarget(server, dir);
            if (target !== undefined && (!sameId || target === null || !await sameWorkspaceProfile(target, sameId.profilePath))) found = true;
          }
        }
      }
      if (hooks.status === "fulfilled") {
        for (const namespace of Object.values(hooks.value)) {
          if (!isPlainObject(namespace)) { found = true; continue; }
          for (const event of Object.values(namespace)) {
            if (!Array.isArray(event)) { found = true; continue; }
            for (const hook of event) {
              const target = workspaceHookTarget(hook);
              if (target !== undefined && (!sameId || target === null || !await sameWorkspaceProfile(target, sameId.profilePath))) found = true;
            }
          }
        }
      }
      if (found) return true;
    }
    return false;
  } catch {
    return true; // Can't rule out a binding without a readable, unlinked inventory.
  }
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
  lastBinding: boolean;
  note?: string;
}

export async function planAgyIntegration(
  profile: { localRoot: string; workspaceId: string; bindingName?: string; profilePath: string },
  install: boolean,
): Promise<AgyIntegrationPlan> {
  const pluginName = agyStorageNameForWorkspaceId(profile.workspaceId);
  const publicName = agyPluginNameForWorkspaceId(profile.workspaceId);
  const pluginDir = join(profile.localRoot, ".agents", "plugins", pluginName);
  // A denied unlink may strand a temporary file, but not inside the plugin that
  // must be empty to retry installation without a manifest.
  const tempDir = dirname(pluginDir);
  const pluginManifestPath = join(pluginDir, "plugin.json");
  const mcpConfigPath = join(pluginDir, "mcp_config.json");
  const hooksPath = join(pluginDir, "hooks.json");

  await checkedPluginsDirectory(profile.localRoot);
  const pluginDirExists = await assertNotLinkedDirectory(pluginDir, `The project's AGY plugin directory (${pluginName}) must not be a symlink or junction`);
  const entries = pluginDirExists ? await readdir(pluginDir) : [];
  const lastBinding = async (afterWrites?: IntegrationWrite[]) =>
    !await inspectAgyPluginRegistrations(profile.localRoot, { afterWrites });
  const unchanged = { writes: [], cleanupDirs: [], pluginDir, pluginManifestPath, mcpConfigPath, hooksPath,
    mcpServerEntry: false, recoveryHooks: 0, sessionStartHooks: 0 };
  if (entries.length && !entries.includes("plugin.json")) {
    const note = "User files occupy " + pluginDir + " without a plugin.json; move them out before enabling AGY";
    if (install) throw new RemoteAgentError("SETUP_CONFLICT", note);
    return { ...unchanged, lastBinding: await lastBinding(), note };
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
      } else kept.push(candidate);
    }
    if (install && !placed) kept.push(generated);
    if (hookNamespace[event] !== undefined || install) nextHookLists[event] = kept;
  }

  const label = profile.bindingName ?? profile.workspaceId;
  const manifestFields = { name: publicName, displayName: `SSH Workspace (${label})`, version: SERVER_CONFIG.version,
    description: `Guarded SSH workspace binding (${label})` };
  // A generated manifest is still ours if both registration maps were emptied by hand.
  // A bare third-party manifest with nothing but a matching name isn't evidence of ownership.
  const knownManifest = pluginConfig.displayName === manifestFields.displayName && pluginConfig.description === manifestFields.description;
  const hasAnyOwn = ownMcp || recoveryHooks > 0 || sessionStartHooks > 0;
  const hasCustomConfig = Object.keys(existingMcpServers).length > 0 || Object.keys(mcpConfig).some(k => k !== "mcpServers")
    || Object.keys(hooksConfig).length > 0;
  const legacyName = pluginConfig.name === pluginName && publicName !== pluginName;
  const foreignPluginManifest = originalPlugin !== undefined &&
    ((pluginConfig.name !== publicName && !legacyName) || (!hasAnyOwn && !knownManifest && (!hasCustomConfig || legacyName)));
  if (install) {
    if (foreignPluginManifest) {
      throw new RemoteAgentError("SETUP_CONFLICT", `A different AGY plugin already occupies ${pluginDir}`);
    }
    if (foreignMcpSlot) {
      throw new RemoteAgentError("SETUP_CONFLICT", `A different AGY MCP server already uses 'workspace' inside ${pluginName}`);
    }
    if (await inspectAgyPluginRegistrations(profile.localRoot, { sameId: profile, installingName: publicName })) {
      throw new RemoteAgentError("SETUP_CONFLICT", "A different AGY registration already uses " + pluginName);
    }
    if (Object.values(hookNamespace).some(list => !Array.isArray(list) || list.length > 0) && !recoveryHooks && !sessionStartHooks) {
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
    if (nextPluginText !== originalPlugin) writes.push({ path: pluginManifestPath, original: originalPlugin, content: nextPluginText, tempDir });
    if (nextMcpText !== originalMcp) writes.push({ path: mcpConfigPath, original: originalMcp, content: nextMcpText, tempDir });
    if (nextHooksText !== originalHooks) writes.push({ path: hooksPath, original: originalHooks, content: nextHooksText, tempDir });

    return {
      writes, cleanupDirs: [], pluginDir, pluginManifestPath, mcpConfigPath, hooksPath,
      mcpServerEntry: ownMcp, recoveryHooks, sessionStartHooks, lastBinding: false,
      ...(legacyName ? { note: "AGY workspace MCP renamed to " + publicName + "_workspace; reload the project and update any custom tool references." } : {}),
    };
  }

  if (foreignPluginManifest) {
    return { ...unchanged, lastBinding: await lastBinding(), note: `an unrelated AGY plugin exists at ${pluginDir}; it was left untouched` };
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
    if (!Object.keys(remaining).length) writes.push({ path, original, content: undefined, tempDir });
    else if (changed) writes.push({ path, original, content: JSON.stringify(remaining, null, 2) + "\n", tempDir });
  }
  const cleanupDirs: string[] = [];
  const removeManifest = !Object.keys(nextMcp).length && !Object.keys(nextHooks).length;
  if (removeManifest) {
    if (originalPlugin !== undefined) writes.push({ path: pluginManifestPath, original: originalPlugin, content: undefined, tempDir });
    if (pluginDirExists) cleanupDirs.push(pluginDir);
  }
  if (entries.some(name => !["plugin.json", "mcp_config.json", "hooks.json"].includes(name))) {
    notes.push(`User files were kept in ${pluginDir}` + (removeManifest ? "; move them out before re-enabling AGY" : ""));
  }
  return {
    writes, cleanupDirs, pluginDir, pluginManifestPath, mcpConfigPath, hooksPath,
    mcpServerEntry: ownMcp, recoveryHooks, sessionStartHooks, lastBinding: await lastBinding(writes),
    ...(notes.length ? { note: notes.join("; ") } : {}),
  };
}
