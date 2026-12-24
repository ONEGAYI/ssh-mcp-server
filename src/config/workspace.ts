import { createHash } from "node:crypto";
import { lstat, open, readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, posix, relative, resolve } from "node:path";
import { z } from "zod";
import { CommandLineParser } from "../cli/command-line-parser.js";
import { SshConnectionConfigMap } from "../models/types.js";
import { RemoteAgentError } from "../services/remote-agent-client.js";
import { policySectionSchema, resolvePolicy, WorkspacePolicy } from "./policy.js";

const remotePath = z.string().min(1).refine(value => posix.isAbsolute(value) && !value.includes("\0"), "Expected an absolute POSIX path");
/** Shared so setup accepts exactly the names profile loading will later accept. */
export const bindingNamePattern = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const clientSchema = z.enum(["zcode", "codex", "agy"]);
export const clientsSchema = z.array(clientSchema).min(1).max(3).refine(value => new Set(value).size === value.length, "Clients must be unique");
export const sessionStartSchema = z.object({
  enabled: z.boolean().optional(),
  timeoutMs: z.number().int().min(100).max(60000).optional(),
  maxBytes: z.union([z.literal(0), z.number().int().min(1024).max(16384)]).optional(),
}).strict();
export const sessionStartDefaults = { enabled: false, timeoutMs: 5000, maxBytes: 8192 };
export type WorkspaceClient = z.infer<typeof clientSchema>;
export type SessionStartConfig = typeof sessionStartDefaults;
export const profileSchema = z.object({
  workspaceId: z.string().min(1).max(128),
  bindingName: z.string().regex(bindingNamePattern).optional(),
  connectionName: z.string().min(1),
  sshConfigFile: z.string().min(1),
  remoteRoot: remotePath,
  remoteStateDir: remotePath.refine(value => posix.normalize(value) !== "/", "State must not be stored at filesystem root"),
  // Absent means restricted; setup only writes the field for an explicit unrestricted choice.
  // The scope deliberately stays out of identity so flipping it never rekeys task ownership.
  directoryScope: z.enum(["restricted", "unrestricted"]).optional(),
  localStateDir: z.string().min(1).optional(),
  localRoot: z.string().min(1).optional(),
  pythonPath: remotePath.default("/usr/bin/python3"),
  // Absent leaves keep spec defaults; consumers resolve per operation via loadPolicy.
  // Ticket #8's quota reads limits.localWorkspaceBytes from this resolved policy.
  policy: policySectionSchema.optional(),
  clients: clientsSchema.optional(),
  codexIntegration: z.enum(["plugin", "project"]).optional(),
  sessionStart: sessionStartSchema.optional(),
}).strict().refine(profile => !profile.codexIntegration || profile.clients?.includes("codex"), {
  path: ["codexIntegration"], message: "codexIntegration requires the codex client",
});

/** The MCP server name shown to ZCode; setup integration and recovery must derive it identically. */
export function serverNameForWorkspaceId(workspaceId: string): string {
  return "ssh-workspace-" + workspaceId.replace(/[^a-zA-Z0-9_-]/g, "-");
}

/** Stable v3 storage directory and hook namespace, independent of the public tool prefix. */
export function agyStorageNameForWorkspaceId(workspaceId: string): string {
  const name = serverNameForWorkspaceId(workspaceId);
  if (/^[a-z0-9][a-z0-9-]*$/.test(name)) return name;
  const slug = name.toLowerCase().replace(/[^a-z0-9-]/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "");
  return slug + "-" + createHash("sha256").update(workspaceId).digest("hex").slice(0, 8);
}

/** AGY prefixes tools with mcp_<plugin>_workspace_. Reserve 32 of the
 * 64 characters for tool names, as required by agy plugin validate --strict. */
export function agyPluginNameForWorkspaceId(workspaceId: string): string {
  const storage = agyStorageNameForWorkspaceId(workspaceId);
  if (storage.length <= 17) return storage;
  return "ssh-" + createHash("sha256").update(workspaceId).digest("hex").slice(0, 13);
}

/** The per-binding local state directory both task and transfer registrations
 * live under; setup's remove action deletes exactly this directory. */
export function identityStateDirectory(localStateDir: string, identity: string): string {
  return join(localStateDir, createHash("sha256").update(identity).digest("hex").slice(0, 24));
}

export interface WorkspaceConfig {
  workspaceId: string;
  bindingName?: string;
  identity: string;
  profilePath: string;
  connectionName: string;
  sshConfigFile: string;
  sshConfigs: SshConnectionConfigMap;
  remoteRoot: string;
  remoteStateDir: string;
  directoryScope: "restricted" | "unrestricted";
  localStateDir: string;
  localRoot: string;
  pythonPath: string;
  policy: WorkspacePolicy;
  clients: WorkspaceClient[];
  codexIntegration?: "plugin" | "project";
  sessionStart: SessionStartConfig;
}

/** Legacy tasks can be attributed to ZCode only on a single-host ZCode binding. */
export function canWakeZcode(config: WorkspaceConfig, item: { wakeEligible?: boolean; origin?: { host: string } }): boolean {
  if (item.origin) return item.origin.host === "zcode" && config.clients.includes("zcode") && item.wakeEligible !== false;
  return config.clients.includes("zcode") && (item.wakeEligible ?? config.clients.length === 1);
}

/** Plugin configuration must use plain, single-link files in the canonical project.
 * Check the opened object, not just the name observed by discovery. */
export async function readProjectFile(path: string): Promise<string> {
  const denied = () => new RemoteAgentError("SETUP_INVALID_PATH", "Expected a regular, single-link configuration file at its canonical path");
  const root = dirname(path);
  if (relative(root, await realpath(root))) throw denied();
  const before = await lstat(path, { bigint: true });
  if (!before.isFile() || before.nlink !== 1n) throw denied();
  const file = await open(path, "r");
  try {
    const current = await file.stat({ bigint: true });
    if (!current.isFile() || current.nlink !== 1n || before.dev !== current.dev || before.ino !== current.ino ||
        relative(path, await realpath(path))) throw denied();
    const bytes = await file.readFile();
    try { return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); }
    catch { throw new RemoteAgentError("SETUP_INVALID_CONFIG", "Check that the configuration file is readable UTF-8"); }
  } finally { await file.close(); }
}

export async function checkProjectRoot(root: string, localRoot?: string) {
  if (!localRoot) return;
  const declared = await realpath(resolve(root, localRoot)).catch(() => undefined);
  if (!declared || relative(root, declared)) {
    throw new RemoteAgentError("WORKSPACE_MISMATCH", "This profile belongs to another workspace; check the selected project");
  }
}

export async function loadWorkspaceConfig(profilePath: string): Promise<WorkspaceConfig>;
export async function loadWorkspaceConfig(profilePath: string, client: WorkspaceClient): Promise<WorkspaceConfig | undefined>;
export async function loadWorkspaceConfig(profilePath: string, client: "codex" | "zcode", mode: "plugin"): Promise<WorkspaceConfig | undefined>;
/** Removal and migration must also verify the project, including old project-mode profiles. */
export async function loadWorkspaceConfig(profilePath: string, client: undefined, mode: "setup", expected: string): Promise<WorkspaceConfig>;
export async function loadWorkspaceConfig(profilePath: string, client?: WorkspaceClient, mode?: "plugin" | "setup", expected?: string): Promise<WorkspaceConfig | undefined> {
  const absolute = resolve(profilePath);
  const content = mode ? await readProjectFile(absolute) : await readFile(absolute, "utf8");
  if (expected !== undefined && content !== expected) throw new RemoteAgentError("SETUP_CONFLICT", "Profile changed; inspect it again");
  const profile = profileSchema.parse(JSON.parse(content));
  // Legacy named profiles may rely solely on the file name. IPC, hooks and
  // background observers must resolve the same binding as plugin discovery.
  const suffix = /^\.ssh-mcp-workspace\.(.+)\.json$/.exec(basename(absolute))?.[1];
  if (suffix && bindingNamePattern.test(suffix) && !profile.bindingName) profile.bindingName = suffix;
  const clients = profile.clients ?? ["zcode"];
  if (client && !clients.includes(client)) return undefined;
  if (mode === "plugin" && client === "codex" && profile.codexIntegration !== mode) return undefined;
  if (mode) {
    // Validate the same bytes we will use for connection lookup. Never keep a
    // mutable alias as the local base for subsequent transfers.
    await checkProjectRoot(dirname(absolute), profile.localRoot);
    profile.localRoot = dirname(absolute);
  }
  const sshConfigFile = resolve(dirname(absolute), profile.sshConfigFile);
  const { configs } = CommandLineParser.parseArgs(["--config-file", sshConfigFile]);
  const connection = configs[profile.connectionName];
  if (!connection) throw new RemoteAgentError("INVALID_CONFIG", "The selected SSH connection is not configured");
  const root = posix.normalize(profile.remoteRoot);
  const identity = createHash("sha256").update(JSON.stringify({
    workspaceId: profile.workspaceId, host: connection.host, port: connection.port,
    username: connection.username, root, stateRoot: posix.normalize(profile.remoteStateDir),
  })).digest("hex");
  return { ...profile, identity, profilePath: absolute, sshConfigFile, sshConfigs: configs,
    remoteRoot: root, remoteStateDir: posix.join(profile.remoteStateDir, "workspaces", identity.slice(0, 24)),
    directoryScope: profile.directoryScope ?? "restricted",
    localStateDir: profile.localStateDir ? resolve(dirname(absolute), profile.localStateDir) : join(homedir(), ".ssh-mcp-agent"),
    localRoot: profile.localRoot ? resolve(dirname(absolute), profile.localRoot) : dirname(absolute),
    policy: resolvePolicy(profile.policy, mode === "plugin" ? mode : undefined),
    clients,
    sessionStart: { ...sessionStartDefaults, ...profile.sessionStart },
  };
}
