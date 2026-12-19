import { resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { loadWorkspaceConfig, type WorkspaceConfig } from "../config/workspace.js";
import type { RemoteTask, TaskRecord, TaskRequest } from "./task-service.js";
import type { ObservationRuntime, ObservationTaskService } from "./wait-service-observation.js";
import { createWorkspaceRuntime } from "./workspace-runtime.js";
import { MaintenanceService } from "./maintenance.js";

/**
 * Task-operation runtime contract for CLI task commands (#68).
 *
 * The shared wait service is the only long-lived owner of these runtimes. They
 * are always isolated (`SSHConnectionManager.createIsolated()`) so the service
 * never shares the global singleton manager with an embedding process.
 */
export interface TaskOperationTaskService extends ObservationTaskService {
  start(request: TaskRequest): Promise<TaskRecord>;
  status(jobId: string): Promise<RemoteTask>;
  record(jobId: string): Promise<TaskRecord>;
  cancel(jobId: string): Promise<RemoteTask>;
  acknowledge(jobId: string, sessionId: string, signal?: AbortSignal, origin?: TaskRequest["origin"]): Promise<void>;
  wait(
    jobId: string,
    options?: {
      waitTimeoutMs?: number;
      onOutput?: (stream: "stdout" | "stderr", data: Buffer) => void;
      displayBytes?: number;
      signal?: AbortSignal;
    },
  ): Promise<{ task: RemoteTask; timedOut: boolean; stdoutOffset: number; stderrOffset: number }>;
}

export interface TaskOperationRuntime extends ObservationRuntime {
  tasks: TaskOperationTaskService;
  /** Policy/whitelist wrapper exposed by createWorkspaceRuntime; preferred over tasks.start. */
  start?(request: TaskRequest): Promise<TaskRecord>;
  /** Optional hourly-maintenance seam restored for service-hosted CLI task commands. */
  maintain?(): Promise<unknown>;
}

export type TaskOperationRuntimeFactory = (profilePath: string) => Promise<TaskOperationRuntime>;

export function defaultTaskOperationRuntimeFactory(): TaskOperationRuntimeFactory {
  return async profilePath => {
    const runtime = await createWorkspaceRuntime(profilePath, { isolated: true });
    return {
      ...runtime,
      maintain: () => new MaintenanceService(runtime.config, runtime.remote).maybeMaintain().catch(() => undefined),
    };
  };
}

export function taskRuntimeCacheKey(profilePath: string): string {
  const absolute = resolve(profilePath);
  return process.platform === "win32" ? absolute.toLowerCase() : absolute;
}

/** One active generation per profile, with deferred close for in-flight callers. */
export class WaitServiceRuntimeCache<T extends { config: WorkspaceConfig; close(): void } = TaskOperationRuntime> {
  private readonly retired = new Set<T>();
  private readonly entries = new Map<string, Promise<T>>();

  constructor(private readonly factory: (profilePath: string, snapshot?: WorkspaceConfig) => Promise<T>) {}

  async get(profilePath: string, snapshot?: WorkspaceConfig): Promise<T> {
    const key = taskRuntimeCacheKey(profilePath);
    const current = this.entries.get(key);
    if (current) {
      // A path is a slot, not an identity. Re-read the referenced SSH library
      // too: credentials and command/path restrictions may change independently.
      const previous = await current;
      const config = snapshot ?? await loadWorkspaceConfig(profilePath);
      if (current !== this.entries.get(key)) return this.get(profilePath, snapshot);
      if (isDeepStrictEqual(previous.config, config)) return previous;
      this.retired.add(previous);
      this.entries.delete(key);
    }
    const pending = this.factory(profilePath, snapshot);
    this.entries.set(key, pending);
    try {
      return await pending;
    } catch (error) {
      if (this.entries.get(key) === pending) this.entries.delete(key);
      throw error;
    }
  }

  /** The owner calls this at a quiescent point, never mid-command or mid-transfer. */
  releaseRetired(): void {
    for (const runtime of this.retired) runtime.close();
    this.retired.clear();
  }

  async closeAll(): Promise<void> {
    this.releaseRetired();
    const pending = [...this.entries.values()];
    this.entries.clear();
    await Promise.allSettled(pending.map(async promise => {
      try {
        (await promise).close();
      } catch {
        // Failed runtime creation has nothing to close.
      }
    }));
  }
}
