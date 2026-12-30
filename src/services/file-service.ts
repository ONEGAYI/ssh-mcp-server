import { lstat, realpath } from "node:fs/promises";
import { createHash } from "node:crypto";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { WorkspaceConfig } from "../config/workspace.js";
import { loadPolicy, searchScanBudgetSchema } from "../config/policy.js";
import { RemoteAgentClient, RemoteAgentError } from "./remote-agent-client.js";
import type { TaskOrigin } from "./task-origin.js";

const PLUGIN_DISCOVERY_TIMEOUT_MS = 25_000;

export const DIRECTORY_SCOPE_HINT = "文件工具限于 remoteRoot。经用户明确同意，可用 remote_setup 将本绑定的 directoryScope 改为 unrestricted。白名单和读写保护仍有效。";

// Use the helper's resolved boundary, never the supplied path or error prose.
// Local transfer paths and .git exclusions also use PATH_NOT_ALLOWED.
export function pathDenialDetails(error: unknown) {
  if (!(error instanceof RemoteAgentError) || error.code !== "PATH_NOT_ALLOWED") return;
  if (error.pathBoundary === "remoteRoot") {
    return { directoryScope: "restricted", hint: "经用户明确同意，可用 remote_setup 将本绑定的 directoryScope 改为 unrestricted。不要用 Shell 绕过。" };
  }
  if (error.pathBoundary === "allowedRemotePaths") {
    return { hint: "请改用 allowedRemotePaths 内的路径。调整 directoryScope 无效，不要用 Shell 绕过。" };
  }
}

export class FileService {
  constructor(private readonly remote: Pick<RemoteAgentClient, "call">, private readonly config: WorkspaceConfig,
    private readonly origin?: TaskOrigin, private readonly signal?: AbortSignal) {}

  async call(action: string, sessionId: string, request: Record<string, unknown> = {}, pluginSignal?: AbortSignal) {
    this.signal?.throwIfAborted();
    if (!sessionId || sessionId.length > 256 || sessionId.includes("\0")) throw new RemoteAgentError("INVALID_SESSION", "Use the actual session identifier supplied by the recovery hook");
    // The helper indexes read ranges, edit history and query cursors by session.
    // Scope only file operations; the capability probe issues no grants or cursors.
    if (this.origin && action !== "file_workspace") {
      const { host, environmentId, bindingKey } = this.origin;
      sessionId = "files:" + createHash("sha256").update(JSON.stringify([
        host, environmentId, bindingKey, this.config.bindingName ?? null, sessionId,
      ])).digest("hex");
    }
    const connection = this.config.sshConfigs[this.config.connectionName];
    const scoped = { ...request, workspaceRoot: this.config.remoteRoot, sessionId,
      directoryScope: this.config.directoryScope,
      allowedRemotePaths: connection.allowedRemotePaths ?? [] };
    const options = this.signal ? { signal: this.signal } : undefined;
    if (action !== "file_find" && action !== "file_search") return this.remote.call(action, scoped, options);

    if (!pluginSignal) return this.discover(action, scoped);
    // The plugin host stops waiting at 30 s. Include policy I/O, cold helper
    // installation and connection setup, not just the SSH channel lifetime.
    const signal = AbortSignal.any([pluginSignal, AbortSignal.timeout(PLUGIN_DISCOVERY_TIMEOUT_MS)]);
    const expired = () => new RemoteAgentError("SCAN_TIME_LIMIT",
      "Discovery interrupted before a page was received; narrow the search directory.");
    if (signal.aborted) throw expired();
    let stop!: () => void;
    const stopped = new Promise<never>((_, reject) => { stop = () => reject(expired()); });
    signal.addEventListener("abort", stop, { once: true });
    try { return await Promise.race([this.discover(action, scoped, signal), stopped]); }
    finally { signal.removeEventListener("abort", stop); }
  }

  private async discover(action: string, scoped: Record<string, unknown>, signal?: AbortSignal) {
    const connection = this.config.sshConfigs[this.config.connectionName];
    // Older profiles stored positive integers without the discovery helper's
    // bounds. Reject unsupported values for discovery, not for the binding.
    // A plugin request already owns a freshly loaded snapshot. Only fixed-profile
    // servers need a separate reload for per-call policy changes.
    const policy = this.origin ? this.config.policy : await loadPolicy(this.config.profilePath);
    const budget = searchScanBudgetSchema.safeParse(policy.search);
    if (!budget.success) {
      const [issue] = budget.error.issues;
      throw new RemoteAgentError("INVALID_CONFIG", `policy.search.${issue.path.join(".")}: ${issue.message}`);
    }
    const { scanBudgetBytes, timeBudgetMs } = budget.data;
    // Only v5 requests carry an origin. Older ZCode also supplies a signal,
    // but like fixed profiles it keeps the remote helper's filter defaults.
    if (this.origin) {
      scoped.respectGitignore ??= policy.search.respectGitignore;
      scoped.includeHidden ??= policy.search.includeHidden;
    }
    if (signal) {
      signal.throwIfAborted();
      const timeoutMs = Math.min(connection.commandTimeoutMs ?? PLUGIN_DISCOVERY_TIMEOUT_MS, PLUGIN_DISCOVERY_TIMEOUT_MS);
      // Preserve the configured scan budget in the cursor. Reserve time for
      // process exit, lazy cleanup and the response on the plugin path only.
      return this.remote.call(action, { ...scoped, scanBudgetBytes, scanBudgetMs: timeBudgetMs,
        hostBudgetMs: 20_000 }, { timeoutMs, signal });
    }
    // Legacy callers retain the existing SSH timeout and explicit overrides.
    const timeoutMs = timeBudgetMs + 15_000;
    const options = this.signal ? { signal: this.signal } : undefined;
    const scanOptions = connection.commandTimeoutMs === undefined && timeoutMs > 30_000 ? { ...options, timeoutMs } : options;
    return this.remote.call(action, { ...scoped, scanBudgetBytes, scanBudgetMs: timeBudgetMs }, scanOptions);
  }

  /** Resolve and boundary-check a local transfer path (shared with the
   * transfer driver since issue #13; the old buffered upload path is gone,
   * and since issue #14 downloads are transactional transfers too). */
  async localPath(value: string, writing: boolean): Promise<string> {
    const absolute = resolve(this.config.localRoot, value);
    const parent = dirname(absolute);
    let canonical: string;
    try { canonical = await realpath(absolute); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      if (!writing) throw new RemoteAgentError("ENOENT", "Local upload source missing. Check localPath.");
      const base = await realpath(parent).catch(cause => {
        if (cause.code !== "ENOENT") throw cause;
        throw new RemoteAgentError("ENOENT", "Download parent missing. Set localPath to a file in an existing directory.");
      });
      canonical = join(base, relative(parent, absolute));
    }
    const roots = [this.config.localRoot, ...(this.config.sshConfigs[this.config.connectionName].allowedLocalPaths ?? [])];
    for (const root of roots) {
      const base = await realpath(resolve(root));
      const child = relative(base, canonical);
      if (!isAbsolute(child) && child !== ".." && !child.startsWith(".." + sep)) {
        if (writing) {
          try { if ((await lstat(absolute)).isSymbolicLink()) throw new RemoteAgentError("UNSUPPORTED_LINK", "Download target is a symlink. Choose a non-link localPath."); }
          catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
        }
        return canonical;
      }
    }
    const role = writing ? "Download target" : "Upload source";
    throw new RemoteAgentError("PATH_NOT_ALLOWED",
      `${role} outside allowed roots. Choose localPath under ${this.config.localRoot} or an allowedLocalPaths root.`);
  }
}
