import { resolve } from "node:path";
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
  acknowledge(jobId: string, sessionId: string, signal?: AbortSignal): Promise<void>;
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

/**
 * Per-profile isolated runtime cache shared between task operations and the
 * observation engine. Close is wrapped idempotently because both the engine's
 * shutdown and the service shutdown may release the same cached runtime.
 */
export class WaitServiceRuntimeCache<T extends { close(): void } = TaskOperationRuntime> {
  private readonly entries = new Map<string, Promise<T>>();

  constructor(private readonly factory: (profilePath: string) => Promise<T>) {}

  get(profilePath: string): Promise<T> {
    const key = taskRuntimeCacheKey(profilePath);
    let pending = this.entries.get(key);
    if (!pending) {
      pending = this.factory(profilePath).then(runtime => {
        const originalClose = runtime.close.bind(runtime);
        let closed = false;
        runtime.close = () => {
          if (closed) return;
          closed = true;
          originalClose();
        };
        return runtime;
      });
      this.entries.set(key, pending);
      pending.catch(() => {
        if (this.entries.get(key) === pending) this.entries.delete(key);
      });
    }
    return pending;
  }

  async closeAll(): Promise<void> {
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
