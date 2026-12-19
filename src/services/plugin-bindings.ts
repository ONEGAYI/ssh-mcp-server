import type { Dirent } from "node:fs";
import { readFile, readdir, realpath } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { ZodError } from "zod";
import { bindingNamePattern, loadWorkspaceConfig, profileSchema, type WorkspaceConfig } from "../config/workspace.js";
import { RemoteAgentError } from "./remote-agent-client.js";

const UNNAMED_PROFILE_FILE = ".ssh-mcp-workspace.json";
const NAMED_PROFILE_PATTERN = /^\.ssh-mcp-workspace\.(.+)\.json$/;

/** Identity fields extracted from ZCode MCP request metadata (`extra._meta`). */
export interface WorkspaceRequestMeta {
  workspacePath?: string;
  sessionId?: string;
  runtimeScope?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Read workspace/session identity from ZCode MCP request metadata. The host
 * sends the fields both at the top level and under `com.zcode/request-context`;
 * top-level wins when both are present. `root_session_id` is intentionally not
 * consulted: the plugin MCP's owner is the request `session_id`, including for
 * subagent calls (`runtime_scope: "subagent"`).
 */
export function readWorkspaceRequestMeta(raw: unknown): WorkspaceRequestMeta {
  if (!isRecord(raw)) return {};
  const nested = isRecord(raw["com.zcode/request-context"]) ? raw["com.zcode/request-context"] : undefined;
  const pick = (key: string): string | undefined => {
    const direct = raw[key];
    if (typeof direct === "string" && direct.length > 0) return direct;
    const inner = nested?.[key];
    if (typeof inner === "string" && inner.length > 0) return inner;
    return undefined;
  };
  return {
    workspacePath: pick("workspace_path"),
    sessionId: pick("session_id"),
    runtimeScope: pick("runtime_scope"),
  };
}

export interface WorkspaceRootOptions {
  env?: NodeJS.ProcessEnv;
  cwd?: string;
}

/** Resolve the workspace root: request metadata wins over env, then process cwd. */
export function resolveWorkspaceRoot(rawMeta: unknown, options: WorkspaceRootOptions = {}): string {
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const meta = readWorkspaceRequestMeta(rawMeta);
  const fromEnv = (name: string): string | undefined => {
    const value = env[name];
    return typeof value === "string" && value.trim().length > 0 ? value : undefined;
  };
  const candidate = meta.workspacePath
    ?? fromEnv("ZCODE_PROJECT_DIR")
    ?? fromEnv("CLAUDE_PROJECT_DIR")
    ?? cwd;
  return resolve(candidate);
}

/** A host session is authoritative. Other clients can supply a fallback. */
export function resolvePluginSessionId(explicit: unknown, rawMeta: unknown): string {
  const inferred = readWorkspaceRequestMeta(rawMeta).sessionId;
  if (typeof explicit === "string" && explicit.length > 0) {
    if (inferred && explicit !== inferred) {
      throw new RemoteAgentError("SESSION_SCOPE_MISMATCH", "Explicit sessionId must match the request metadata session");
    }
    if (explicit.length <= 256 && !explicit.includes("\0")) return explicit;
    throw new RemoteAgentError("INVALID_SESSION", "Invalid session identifier");
  }
  if (typeof inferred === "string" && inferred.length > 0 && inferred.length <= 256 && !inferred.includes("\0")) {
    return inferred;
  }
  throw new RemoteAgentError(
    "SESSION_ID_REQUIRED",
    "No session identity: pass sessionId explicitly or call through a host that supplies request metadata session_id",
  );
}

export interface WorkspaceBindingSummary {
  /** Selector identifier: bindingName when named, otherwise workspaceId. */
  binding: string;
  bindingName: string | null;
  workspaceId: string;
  connectionName: string;
  remoteRoot: string;
  profilePath: string;
  profileFileName: string;
  valid: true;
  isDefault: boolean;
}

export interface InvalidWorkspaceBindingSummary {
  /** Filename-derived binding name when the file was named; null for the unnamed profile. */
  binding: string | null;
  bindingName: string | null;
  profilePath: string;
  profileFileName: string;
  valid: false;
  isDefault: false;
  error: { code: string; message: string };
}

export type WorkspaceBindingEntrySummary = WorkspaceBindingSummary | InvalidWorkspaceBindingSummary;

export interface WorkspaceBindingDiscovery {
  workspaceRoot: string;
  /** Number of matching `.ssh-mcp-workspace*.json` profile files found. */
  profileFiles: number;
  /** Valid, selectable bindings in filename order. */
  bindings: WorkspaceBindingSummary[];
  /** Invalid profile summaries in filename order. */
  invalid: InvalidWorkspaceBindingSummary[];
  /** Every discovered binding summary (valid and invalid) in filename order. */
  summaries: WorkspaceBindingEntrySummary[];
  /** Set only when exactly one valid binding exists, matching the auto-selection rule. */
  defaultBinding: string | null;
  summary(): { workspaceRoot: string; bindings: WorkspaceBindingEntrySummary[]; defaultBinding: string | null };
}

interface ValidBase {
  binding: string;
  bindingName: string | null;
  workspaceId: string;
  connectionName: string;
  remoteRoot: string;
  profilePath: string;
  profileFileName: string;
}

interface InvalidBase {
  binding: string | null;
  bindingName: string | null;
  profilePath: string;
  profileFileName: string;
  error: { code: string; message: string };
}

function matchProfileFile(name: string): { named: boolean; suffix?: string } | undefined {
  if (name === UNNAMED_PROFILE_FILE) return { named: false };
  const match = NAMED_PROFILE_PATTERN.exec(name);
  if (!match || !bindingNamePattern.test(match[1])) return undefined;
  return { named: true, suffix: match[1] };
}

/** Summarize profile load failures without echoing profile contents or SSH secrets. */
function profileLoadError(error: unknown): { code: string; message: string } {
  if (error instanceof ZodError) {
    const [issue] = error.issues;
    const path = issue?.path?.length ? issue.path.join(".") : "profile";
    return { code: "BINDING_PROFILE_INVALID", message: `Invalid binding profile (${path}: ${issue?.message ?? "invalid value"})` };
  }
  if (error instanceof RemoteAgentError) {
    return { code: "BINDING_PROFILE_INVALID", message: error.message };
  }
  if (error instanceof SyntaxError) {
    return { code: "BINDING_PROFILE_INVALID", message: "Binding profile is not valid JSON" };
  }
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (code === "ENOENT") {
    return { code: "BINDING_PROFILE_INVALID", message: "Binding profile or its SSH configuration file is missing" };
  }
  return { code: "BINDING_PROFILE_INVALID", message: "Could not load the binding profile or its SSH connection settings" };
}

async function inspectProfileFile(
  workspaceRoot: string,
  fileName: string,
  suffix: string | undefined,
  host: "zcode" | "codex",
  hookConfigs?: Map<string, WorkspaceConfig>,
): Promise<{ kind: "valid"; base: ValidBase } | { kind: "invalid"; base: InvalidBase } | undefined> {
  const profilePath = join(workspaceRoot, fileName);
  let config;
  try {
    // Automatic hooks must check a declared project root before following
    // even an otherwise valid pointer to its SSH connection library.
    if (hookConfigs) {
      const { localRoot, clients, codexIntegration } = profileSchema.parse(JSON.parse(await readFile(profilePath, "utf8")));
      if (!(clients ?? ["zcode"]).includes(host) || (host === "codex" && codexIntegration !== "plugin")) return;
      if (localRoot && relative(workspaceRoot, await realpath(resolve(workspaceRoot, localRoot)))) return;
    }
    config = host === "codex"
      ? await loadWorkspaceConfig(profilePath, "codex", "plugin")
      : await loadWorkspaceConfig(profilePath, "zcode");
    if (!config) return undefined;
    if (hookConfigs) {
      if (relative(workspaceRoot, await realpath(config.localRoot))) return;
      hookConfigs.set(profilePath, config);
    }
  } catch (error) {
    return {
      kind: "invalid",
      base: {
        binding: suffix ?? null,
        bindingName: suffix ?? null,
        profilePath,
        profileFileName: fileName,
        error: profileLoadError(error),
      },
    };
  }
  if (suffix !== undefined) {
    // A named profile file is authoritative for its binding name. A profile
    // whose declared bindingName disagrees is a config conflict, not a rename.
    if (config.bindingName !== undefined && config.bindingName !== suffix) {
      return {
        kind: "invalid",
        base: {
          binding: suffix,
          bindingName: suffix,
          profilePath,
          profileFileName: fileName,
          error: {
            code: "BINDING_NAME_CONFLICT",
            message: `Binding profile declares bindingName '${config.bindingName}' but file name selects binding '${suffix}'`,
          },
        },
      };
    }
    return {
      kind: "valid",
      base: {
        binding: suffix,
        bindingName: suffix,
        workspaceId: config.workspaceId,
        connectionName: config.connectionName,
        remoteRoot: config.remoteRoot,
        profilePath,
        profileFileName: fileName,
      },
    };
  }
  const effectiveName = config.bindingName ?? null;
  return {
    kind: "valid",
    base: {
      binding: effectiveName ?? config.workspaceId,
      bindingName: effectiveName,
      workspaceId: config.workspaceId,
      connectionName: config.connectionName,
      remoteRoot: config.remoteRoot,
      profilePath,
      profileFileName: fileName,
    },
  };
}

/** Discover `.ssh-mcp-workspace.json` and `.ssh-mcp-workspace.<name>.json` profiles locally. */
export function discoverWorkspaceBindings(workspaceRoot: string, host: "zcode" | "codex" = "zcode") {
  return discover(workspaceRoot, host);
}

/** Keep a single per-invocation snapshot, never expose connection settings in
 * the serializable MCP discovery result. */
export async function discoverHookBindings(workspaceRoot: string, host: "zcode" | "codex") {
  const configs = new Map<string, WorkspaceConfig>();
  const discovery = await discover(workspaceRoot, host, configs);
  const bindings = discovery.bindings.map(binding => ({ binding, config: configs.get(binding.profilePath)! }));
  return { discovery, bindings };
}

async function discover(workspaceRoot: string, host: "zcode" | "codex",
  hookConfigs?: Map<string, WorkspaceConfig>): Promise<WorkspaceBindingDiscovery> {
  const root = hookConfigs ? await realpath(workspaceRoot) : resolve(workspaceRoot);
  let entries: Dirent[];
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") entries = [];
    else throw new RemoteAgentError("WORKSPACE_UNREADABLE", "Could not read the workspace directory");
  }
  const profileFiles = entries
    .filter(entry => entry.isFile() || (!hookConfigs && entry.isSymbolicLink()))
    .map(entry => ({ name: entry.name, match: matchProfileFile(entry.name) }))
    .filter((entry): entry is { name: string; match: { named: boolean; suffix?: string } } => entry.match !== undefined)
    .sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));

  const items: Array<{ kind: "valid"; base: ValidBase } | { kind: "invalid"; base: InvalidBase }> = [];
  for (const entry of profileFiles) {
    const item = await inspectProfileFile(root, entry.name, entry.match.named ? entry.match.suffix : undefined, host, hookConfigs);
    if (item) items.push(item);
  }

  const validBases = items.filter((item): item is { kind: "valid"; base: ValidBase } => item.kind === "valid").map(item => item.base);
  const defaultBinding = validBases.length === 1 ? validBases[0].binding : null;
  const bindings: WorkspaceBindingSummary[] = [];
  const invalid: InvalidWorkspaceBindingSummary[] = [];
  const summaries: WorkspaceBindingEntrySummary[] = [];
  for (const item of items) {
    if (item.kind === "valid") {
      const summary: WorkspaceBindingSummary = {
        ...item.base,
        valid: true,
        isDefault: item.base.binding === defaultBinding,
      };
      bindings.push(summary);
      summaries.push(summary);
    } else {
      const summary: InvalidWorkspaceBindingSummary = { ...item.base, valid: false, isDefault: false };
      invalid.push(summary);
      summaries.push(summary);
    }
  }
  return {
    workspaceRoot: root,
    profileFiles: items.length,
    bindings,
    invalid,
    summaries,
    defaultBinding,
    summary() {
      return { workspaceRoot: root, bindings: summaries, defaultBinding };
    },
  };
}

/** Structured binding selection/configuration error carrying the visible bindings. */
export class WorkspaceBindingError extends RemoteAgentError {
  readonly bindings?: WorkspaceBindingEntrySummary[];
  constructor(code: string, message: string, bindings?: WorkspaceBindingEntrySummary[]) {
    super(code, message);
    this.name = "WorkspaceBindingError";
    this.bindings = bindings;
  }
}

/**
 * Select one binding: a single valid binding is automatic; multiple valid
 * bindings require an explicit selector and never silently pick one. Selectors
 * match the effective binding name (file suffix or profile bindingName) or the
 * profile workspaceId; an ambiguous selector is rejected.
 */
export function selectWorkspaceBinding(
  discovery: WorkspaceBindingDiscovery,
  selector?: string,
): WorkspaceBindingSummary {
  if (discovery.profileFiles === 0) {
    throw new WorkspaceBindingError(
      "WORKSPACE_NOT_CONFIGURED",
      `No SSH binding profile (.ssh-mcp-workspace*.json) found in ${discovery.workspaceRoot}`,
      [],
    );
  }
  const valid = discovery.bindings;
  if (valid.length === 0) {
    throw new WorkspaceBindingError(
      "BINDING_CONFIG_INVALID",
      `No valid SSH binding could be loaded from ${discovery.workspaceRoot}`,
      discovery.summaries,
    );
  }
  if (selector === undefined) {
    if (valid.length === 1) return valid[0];
    throw new WorkspaceBindingError(
      "BINDING_REQUIRED",
      `Multiple SSH bindings are configured; pass binding (binding name or workspaceId): ${valid.map(binding => binding.binding).join(", ")}`,
      valid,
    );
  }
  const matches = valid.filter(binding => binding.bindingName === selector || binding.workspaceId === selector);
  if (matches.length === 0) {
    throw new WorkspaceBindingError(
      "BINDING_NOT_FOUND",
      `Unknown SSH binding '${selector}'; available: ${valid.map(binding => binding.binding).join(", ")}`,
      valid,
    );
  }
  if (matches.length > 1) {
    throw new WorkspaceBindingError(
      "BINDING_AMBIGUOUS",
      `Binding selector '${selector}' matches multiple SSH bindings`,
      valid,
    );
  }
  return matches[0];
}
