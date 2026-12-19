import { lstat, realpath } from "node:fs/promises";
import { createHash } from "node:crypto";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { WorkspaceConfig } from "../config/workspace.js";
import { loadPolicy, searchScanBudgetSchema } from "../config/policy.js";
import { RemoteAgentClient, RemoteAgentError } from "./remote-agent-client.js";
import type { TaskOrigin } from "./task-origin.js";

export class FileService {
  constructor(private readonly remote: Pick<RemoteAgentClient, "call">, private readonly config: WorkspaceConfig,
    private readonly origin?: TaskOrigin, private readonly signal?: AbortSignal) {}

  async call(action: string, sessionId: string, request: Record<string, unknown> = {}) {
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
    // Leave room for the helper's up-to-10 s backend drain and 2 s process
    // wait. An explicit connection cap still takes priority.
    const timeoutMs = timeBudgetMs + 15_000;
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
      if (!writing || (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      canonical = join(await realpath(parent), relative(parent, absolute));
    }
    const roots = [this.config.localRoot, ...(this.config.sshConfigs[this.config.connectionName].allowedLocalPaths ?? [])];
    for (const root of roots) {
      const base = await realpath(resolve(root));
      const child = relative(base, canonical);
      if (!isAbsolute(child) && child !== ".." && !child.startsWith(".." + sep)) {
        if (writing) {
          try { if ((await lstat(absolute)).isSymbolicLink()) throw new RemoteAgentError("UNSUPPORTED_LINK", "Download destination must not be a symlink"); }
          catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
        }
        return canonical;
      }
    }
    throw new RemoteAgentError("PATH_NOT_ALLOWED", `Local transfer path ${canonical} is outside the allowed roots: ${roots.join(", ")}. Place the source in the local workspace (${this.config.localRoot}), or configure a specific allowedLocalPaths root; temporary directories are not allowed automatically`);
  }
}
