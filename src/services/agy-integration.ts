import { lstat, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { SERVER_CONFIG } from "../config/server.js";
import { serverNameForWorkspaceId } from "../config/workspace.js";
import { agyCommandHook, agyHookArgv } from "./client-hooks.js";
import { IntegrationWrite, ownsProfileArgv } from "./codex-integration.js";
import { RemoteAgentError } from "./remote-agent-client.js";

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
    if (info.isSymbolicLink() || info.isDirectory()) throw new RemoteAgentError("SETUP_INVALID_PATH", "AGY plugin files must not be symlinks or directories");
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

async function ownsAgyMcp(entry: unknown, profilePath: string): Promise<boolean> {
  if (!isPlainObject(entry) || !Array.isArray(entry.args) || entry.args.some(value => typeof value !== "string")) return false;
  return ownsProfileArgv(entry.args, profilePath, ["index.js"]);
}

async function ownsAgyHook(entry: unknown, profilePath: string, executor: "session-start.js" | "recovery.js"): Promise<boolean> {
  const argv = agyHookArgv(entry);
  if (!argv) return false;
  const clientAt = argv.indexOf("--client");
  if (clientAt < 0 || argv[clientAt + 1] !== "agy") return false;
  return ownsProfileArgv(argv, profilePath, [executor]);
}

async function hasSiblingWorkspacePlugin(pluginsDir: string, currentServerName: string): Promise<boolean> {
  try {
    const entries = await readdir(pluginsDir, { withFileTypes: true });
    return entries.some(entry => entry.name !== currentServerName && entry.name.startsWith("ssh-workspace-")
      && (entry.isDirectory() || entry.isSymbolicLink()));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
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
  const serverName = serverNameForWorkspaceId(profile.workspaceId);
  const agentsDir = join(profile.localRoot, ".agents");
  const pluginsDir = join(agentsDir, "plugins");
  const pluginDir = join(pluginsDir, serverName);
  const pluginManifestPath = join(pluginDir, "plugin.json");
  const mcpConfigPath = join(pluginDir, "mcp_config.json");
  const hooksPath = join(pluginDir, "hooks.json");

  await assertNotLinkedDirectory(agentsDir, "The project's .agents directory must not be a symlink or junction");
  await assertNotLinkedDirectory(pluginsDir, "The project's .agents/plugins directory must not be a symlink or junction");
  const pluginDirExists = await assertNotLinkedDirectory(pluginDir, `The project's AGY plugin directory (${serverName}) must not be a symlink or junction`);

  const [originalPlugin, originalMcp, originalHooks] = await Promise.all([
    readPluginFile(pluginManifestPath),
    readPluginFile(mcpConfigPath),
    readPluginFile(hooksPath),
  ]);

  const pluginConfig = parseOptionalJsonObject(originalPlugin, "plugin.json");
  const mcpConfig = parseOptionalJsonObject(originalMcp, "mcp_config.json");
  const hooksConfig = parseOptionalJsonObject(originalHooks, "hooks.json");

  if (mcpConfig.mcpServers !== undefined && !isPlainObject(mcpConfig.mcpServers)) {
    throw new RemoteAgentError("SETUP_INVALID_CONFIG", "AGY mcp_config.json mcpServers must be a JSON object");
  }
  const existingMcpServers = isPlainObject(mcpConfig.mcpServers) ? { ...mcpConfig.mcpServers } : {};
  const ownMcp = await ownsAgyMcp(existingMcpServers.workspace, profile.profilePath);
  const foreignMcpSlot = existingMcpServers.workspace !== undefined && !ownMcp;

  const rawHookNamespace = hooksConfig[serverName];
  if (rawHookNamespace !== undefined && !isPlainObject(rawHookNamespace)) {
    throw new RemoteAgentError("SETUP_INVALID_CONFIG", `AGY hooks.json entry for ${serverName} must be a JSON object`);
  }
  const hookNamespace: Record<string, any> = isPlainObject(rawHookNamespace) ? { ...rawHookNamespace } : {};
  const buildRoot = fileURLToPath(new URL("../", import.meta.url));

  const eventSpecs = [
    { event: "SessionStart", executor: "session-start.js" as const, timeout: 65 },
    { event: "PreInvocation", executor: "recovery.js" as const, timeout: 15 },
  ] as const;

  let recoveryHooks = 0;
  let sessionStartHooks = 0;
  const nextHookLists: Record<string, any[]> = {};

  for (const { event, executor, timeout } of eventSpecs) {
    const existing = hookNamespace[event];
    if (existing !== undefined && !Array.isArray(existing)) {
      throw new RemoteAgentError("SETUP_INVALID_CONFIG", `AGY hooks.json ${event} must be a JSON array`);
    }
    const list = existing ?? [];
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
      if (await ownsAgyHook(candidate, profile.profilePath, executor)) {
        if (event === "PreInvocation") recoveryHooks++;
        else sessionStartHooks++;
        if (install && !placed) {
          kept.push(generated);
          placed = true;
        }
      } else {
        kept.push(candidate);
      }
    }
    if (install && !placed) kept.push(generated);
    if (existing !== undefined || install) nextHookLists[event] = kept;
  }

  const hasAnyOwn = ownMcp || recoveryHooks > 0 || sessionStartHooks > 0;
  const foreignPluginManifest = originalPlugin !== undefined && (pluginConfig.name !== serverName || !hasAnyOwn);
  const siblingExists = await hasSiblingWorkspacePlugin(pluginsDir, serverName);

  if (install) {
    if (foreignPluginManifest) {
      throw new RemoteAgentError("SETUP_CONFLICT", `A different AGY plugin already occupies ${pluginDir}`);
    }
    if (foreignMcpSlot) {
      throw new RemoteAgentError("SETUP_CONFLICT", `A different AGY MCP server already uses 'workspace' inside ${serverName}`);
    }
    const nextPlugin = {
      name: serverName,
      displayName: profile.bindingName ? `SSH Workspace (${profile.bindingName})` : `SSH Workspace (${profile.workspaceId})`,
      version: SERVER_CONFIG.version,
      description: `Guarded SSH workspace binding (${profile.bindingName ?? profile.workspaceId})`,
    };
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
    const nextHooksText = JSON.stringify({ ...hooksConfig, [serverName]: nextNamespace }, null, 2) + "\n";

    const writes: IntegrationWrite[] = [];
    if (nextPluginText !== originalPlugin) writes.push({ path: pluginManifestPath, original: originalPlugin, content: nextPluginText });
    if (nextMcpText !== originalMcp) writes.push({ path: mcpConfigPath, original: originalMcp, content: nextMcpText });
    if (nextHooksText !== originalHooks) writes.push({ path: hooksPath, original: originalHooks, content: nextHooksText });

    return {
      writes, cleanupDirs: [], pluginDir, pluginManifestPath, mcpConfigPath, hooksPath,
      mcpServerEntry: ownMcp, recoveryHooks, sessionStartHooks, lastBinding: false,
    };
  }

  // Uninstall / unhook path (`install === false`).
  if (foreignPluginManifest) {
    return {
      writes: [], cleanupDirs: [], pluginDir, pluginManifestPath, mcpConfigPath, hooksPath,
      mcpServerEntry: false, recoveryHooks: 0, sessionStartHooks: 0,
      lastBinding: false,
      note: `an unrelated AGY plugin exists at ${pluginDir}; it was left untouched`,
    };
  }

  const writes: IntegrationWrite[] = [];
  let note: string | undefined;

  let mcpWillBeGone = originalMcp === undefined;
  if (ownMcp) {
    delete existingMcpServers.workspace;
    const hasOtherMcpKeys = Object.keys(existingMcpServers).length > 0;
    const hasOtherRootKeys = Object.keys(mcpConfig).some(key => key !== "mcpServers");
    if (!hasOtherMcpKeys && !hasOtherRootKeys) {
      writes.push({ path: mcpConfigPath, original: originalMcp, content: undefined });
      mcpWillBeGone = true;
    } else {
      const nextMcp: Record<string, any> = { ...mcpConfig };
      if (hasOtherMcpKeys) nextMcp.mcpServers = existingMcpServers;
      else delete nextMcp.mcpServers;
      const nextMcpText = JSON.stringify(nextMcp, null, 2) + "\n";
      if (nextMcpText !== originalMcp) writes.push({ path: mcpConfigPath, original: originalMcp, content: nextMcpText });
    }
  } else if (foreignMcpSlot) {
    note = `an entry uses the generated name ${serverName}/workspace but points at a different workspace; it was left untouched`;
  }

  let hooksWillBeGone = originalHooks === undefined;
  if (recoveryHooks > 0 || sessionStartHooks > 0) {
    const nextNamespace = { ...hookNamespace };
    for (const { event } of eventSpecs) {
      const kept = nextHookLists[event];
      if (!kept) continue;
      if (kept.length) nextNamespace[event] = kept;
      else delete nextNamespace[event];
    }
    const nextHooks = { ...hooksConfig };
    if (Object.keys(nextNamespace).length) nextHooks[serverName] = nextNamespace;
    else delete nextHooks[serverName];
    if (Object.keys(nextHooks).length === 0) {
      writes.push({ path: hooksPath, original: originalHooks, content: undefined });
      hooksWillBeGone = true;
    } else {
      const nextHooksText = JSON.stringify(nextHooks, null, 2) + "\n";
      if (nextHooksText !== originalHooks) writes.push({ path: hooksPath, original: originalHooks, content: nextHooksText });
    }
  }

  let hasExtraEntries = false;
  if (pluginDirExists) {
    const dirEntries = await readdir(pluginDir);
    hasExtraEntries = dirEntries.some(name => name !== "plugin.json" && name !== "mcp_config.json" && name !== "hooks.json");
  }

  const cleanupDirs: string[] = [];
  if (mcpWillBeGone && hooksWillBeGone && !hasExtraEntries) {
    if (originalPlugin !== undefined && pluginConfig.name === serverName && hasAnyOwn) {
      writes.push({ path: pluginManifestPath, original: originalPlugin, content: undefined });
      cleanupDirs.push(pluginDir);
    } else if (originalPlugin === undefined && pluginDirExists) {
      cleanupDirs.push(pluginDir);
    }
  }

  return {
    writes, cleanupDirs, pluginDir, pluginManifestPath, mcpConfigPath, hooksPath,
    mcpServerEntry: ownMcp, recoveryHooks, sessionStartHooks,
    lastBinding: !siblingExists && !foreignMcpSlot,
    ...(note ? { note } : {}),
  };
}
