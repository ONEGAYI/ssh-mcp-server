import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { identityStateDirectory, type WorkspaceConfig } from "../config/workspace.js";
import { FileService } from "./file-service.js";
import { createWorkspaceRuntime } from "./workspace-runtime.js";
import {
  TransferService,
  type TransferDriverRequest,
  type TransferDriverRequestInput,
} from "./transfer-service.js";
import { RemoteAgentError } from "./remote-agent-client.js";
import { WaitServiceError } from "./wait-service-common.js";
import { WaitServiceRuntimeCache } from "./wait-service-task-runtime.js";
import {
  createTransferServiceRegistration,
  parseTransferServiceRegistration,
  readTransferServiceRegistrations,
  removeTransferServiceRegistration,
  writeTransferServiceRegistration,
  type TransferServiceRegistration,
} from "./wait-service-transfer-registry.js";
import { writeTransferState } from "./transfer-state.js";
import { MaintenanceService } from "./maintenance.js";
import type { WaitServiceScope } from "./wait-service-protocol.js";

export interface TransferOperationRuntime {
  config: WorkspaceConfig;
  transfers: TransferService;
  close(): void;
  /** Optional hourly-maintenance seam restored for service-hosted CLI transfer commands. */
  maintain?(): Promise<unknown>;
}

export interface TransferRuntimeFactoryHelpers {
  driverRequest: TransferDriverRequest;
}

export type TransferRuntimeFactory = (
  profilePath: string,
  helpers: TransferRuntimeFactoryHelpers,
) => Promise<TransferOperationRuntime>;

export interface WaitServiceTransferSummary {
  transferId: string;
  workspaceId: string;
  binding: string;
  sessionId: string;
  direction: "upload" | "download";
  state?: string;
  confirmedOffset?: number;
  totalBytes?: number;
  driverRunning: boolean;
  managed: boolean;
  startedAt: string;
}

export interface TransferHostManagerOptions {
  stateDir: string;
  runtimeFactory?: TransferRuntimeFactory;
  onWorkChanged: () => void;
  ownerInfo: () => { serviceId: string; processStartTime: string };
  scanIntervalMs?: number;
}

export interface TransferEnsureInput {
  profilePath: string;
  sessionId: string;
  transferId: string;
  cancel?: boolean;
}

interface ActiveDriver {
  key: string;
  profilePath: string;
  workspaceId: string;
  binding: string;
  sessionId: string;
  transferId: string;
  direction: "upload" | "download";
  state?: string;
  token: string;
  controller: AbortController;
  startedAt: string;
  runtime: TransferOperationRuntime;
  promise?: Promise<void>;
}

const DEFAULT_TRANSFER_SCAN_INTERVAL_MS = 250;

function canonicalPath(path: string): string {
  return process.platform === "win32" ? path.toLowerCase() : path;
}

function driverKey(profilePath: string, transferId: string): string {
  return `${canonicalPath(profilePath)}\u0000${transferId}`;
}

async function defaultTransferRuntimeFactory(
  profilePath: string,
  helpers: TransferRuntimeFactoryHelpers,
): Promise<TransferOperationRuntime> {
  const runtime = await createWorkspaceRuntime(profilePath, { isolated: true });
  const files = new FileService(runtime.remote, runtime.config);
  const transfers = new TransferService(runtime.remote, runtime.config, files, {
    driverRequest: helpers.driverRequest,
  });
  return {
    config: runtime.config,
    transfers,
    close: () => runtime.close(),
    maintain: () => new MaintenanceService(runtime.config, runtime.remote).maybeMaintain().catch(() => undefined),
  };
}

/**
 * Hosts background transfer drivers inside the per-user shared wait service.
 * The durable ledger is the per-binding transfer record plus the service
 * registration file; a restarted service re-drives active background
 * transfers from the confirmed offset without spawning detached workers.
 */
export class WaitServiceTransferManager {
  private readonly stateDir: string;
  private readonly runtimeCache: WaitServiceRuntimeCache<TransferOperationRuntime>;
  private readonly onWorkChanged: () => void;
  private readonly ownerInfo: () => { serviceId: string; processStartTime: string };
  private readonly scanIntervalMs: number;
  private readonly drivers = new Map<string, ActiveDriver>();
  private readonly pendingStarts = new Map<string, Promise<boolean>>();
  private activeRequests = 0;
  private scanTimer?: NodeJS.Timeout;
  private scanning = false;
  private shuttingDown = false;
  private stopped = false;
  private lastErrorValue?: string;

  constructor(options: TransferHostManagerOptions) {
    this.stateDir = options.stateDir;
    this.onWorkChanged = options.onWorkChanged;
    this.ownerInfo = options.ownerInfo;
    this.scanIntervalMs = options.scanIntervalMs ?? DEFAULT_TRANSFER_SCAN_INTERVAL_MS;
    const factory = options.runtimeFactory ?? defaultTransferRuntimeFactory;
    this.runtimeCache = new WaitServiceRuntimeCache<TransferOperationRuntime>(profilePath =>
      factory(profilePath, {
        driverRequest: input => this.handleDriverRequest(input),
      }));
  }

  get lastError(): string | undefined {
    return this.lastErrorValue;
  }

  activeDriverCount(): number {
    return this.drivers.size;
  }

  activeCount(): number {
    return this.drivers.size + this.activeRequests;
  }

  beginRequest(): void {
    this.activeRequests += 1;
    this.notifyWork();
  }

  endRequest(): void {
    this.activeRequests = Math.max(0, this.activeRequests - 1);
    this.notifyWork();
  }

  private notifyWork(): void {
    try {
      this.onWorkChanged();
    } catch {
      // A listener failure must never break transfer driving.
    }
  }

  async runtimeFor(profilePath: string): Promise<TransferOperationRuntime> {
    try {
      return await this.runtimeCache.get(profilePath);
    } catch (error) {
      if (error instanceof WaitServiceError) throw error;
      if (error instanceof RemoteAgentError && error.code === "INVALID_CONFIG") throw error;
      const message = error instanceof Error ? error.message : String(error);
      throw new WaitServiceError("INVALID_CONFIG", `Could not load binding profile: ${message}`);
    }
  }

  private async writeRegistration(input: {
    profilePath: string;
    workspaceId: string;
    bindingName?: string;
    sessionId: string;
    transferId: string;
    direction: "upload" | "download";
    createdAt: string;
    transferDirectory?: string;
  }): Promise<void> {
    const registration = createTransferServiceRegistration({
      transferId: input.transferId,
      profilePath: input.profilePath,
      workspaceId: input.workspaceId,
      ...(input.bindingName ? { bindingName: input.bindingName } : {}),
      sessionId: input.sessionId,
      direction: input.direction,
      createdAt: input.createdAt,
      updatedAt: new Date().toISOString(),
      ...(input.transferDirectory ? { transferDirectory: input.transferDirectory } : {}),
    });
    await writeTransferServiceRegistration(registration, { stateDir: this.stateDir });
  }

  /** Best-effort durable registration from an existing local record. */
  async registerRecord(runtime: TransferOperationRuntime, sessionId: string, transferId: string): Promise<void> {
    try {
      const summary = await runtime.transfers.recordSummary(sessionId, transferId);
      await this.writeRegistration({
        profilePath: runtime.config.profilePath,
        workspaceId: runtime.config.workspaceId,
        ...(runtime.config.bindingName ? { bindingName: runtime.config.bindingName } : {}),
        sessionId,
        transferId,
        direction: summary.direction,
        createdAt: summary.createdAt,
        transferDirectory: join(identityStateDirectory(runtime.config.localStateDir, runtime.config.identity),
          "transfers", transferId),
      });
    } catch (error) {
      if (error instanceof RemoteAgentError
        && ["TRANSFER_NOT_FOUND", "TRANSFER_SCOPE_MISMATCH", "REGISTRY_CORRUPT"].includes(error.code)) {
        return;
      }
      if (error instanceof WaitServiceError) return;
      this.lastErrorValue = error instanceof Error ? error.message : String(error);
    }
  }

  /** Persist a durable failure for a registered record whose runtime/profile
   * could not be loaded, keeping the old worker-init visibility semantics. */
  private async markRegistrationRecordFailed(
    registration: TransferServiceRegistration,
    code: string,
    message: string,
  ): Promise<void> {
    const directory = registration.transferDirectory;
    if (!directory) return;
    const recordPath = join(directory, "record.json");
    let record: Record<string, unknown>;
    try {
      const parsed = JSON.parse(await readFile(recordPath, "utf8"));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
      record = parsed as Record<string, unknown>;
    } catch {
      return;
    }
    const state = typeof record.state === "string" ? record.state : undefined;
    if (state === "unknown" || (state !== undefined
      && ["completed", "failed", "cancelled", "interrupted"].includes(state))) return;
    record.state = "failed";
    record.error = { code, message };
    record.completedAt = Date.now();
    await writeTransferState(recordPath, record).catch(() => undefined);
  }

  /** Called by the service IPC layer when runtime creation failed for a
   * registered transfer; only configuration failures converge the record. */
  async recordRuntimeFailure(transferId: string, error: unknown): Promise<void> {
    const code = error instanceof WaitServiceError
      ? error.code
      : error instanceof RemoteAgentError ? error.code : undefined;
    if (code !== "INVALID_CONFIG") return;
    let registration: TransferServiceRegistration | undefined;
    try {
      registration = parseTransferServiceRegistration(
        JSON.parse(await readFile(join(this.stateDir, "transfers", `${transferId}.json`), "utf8")),
      );
    } catch {
      return;
    }
    if (registration) {
      await this.markRegistrationRecordFailed(registration, code, error instanceof Error ? error.message : String(error));
    }
  }

  async clearRegistration(transferId: string): Promise<void> {
    await removeTransferServiceRegistration(transferId, { stateDir: this.stateDir }).catch(error => {
      this.lastErrorValue = error instanceof Error ? error.message : String(error);
    });
  }

  /** Called from a service runtime TransferService to request a managed driver. */
  async handleDriverRequest(input: TransferDriverRequestInput): Promise<boolean> {
    try {
      await this.writeRegistration({
        profilePath: input.profilePath,
        workspaceId: input.workspaceId,
        ...(input.bindingName ? { bindingName: input.bindingName } : {}),
        sessionId: input.sessionId,
        transferId: input.transferId,
        direction: input.direction,
        createdAt: input.createdAt,
        transferDirectory: input.transferDirectory,
      });
    } catch (error) {
      this.lastErrorValue = error instanceof Error ? error.message : String(error);
    }
    return this.ensureDriver({
      profilePath: input.profilePath,
      sessionId: input.sessionId,
      transferId: input.transferId,
      cancel: input.cancel,
    });
  }

  /** Ensure a managed background driver for one transfer (deduplicated). */
  async ensureDriver(input: TransferEnsureInput): Promise<boolean> {
    if (this.shuttingDown || this.stopped) return false;
    const key = driverKey(input.profilePath, input.transferId);
    if (this.drivers.has(key) || this.pendingStarts.has(key)) return false;
    const task = (async (): Promise<boolean> => {
      let runtime: TransferOperationRuntime;
      try {
        runtime = await this.runtimeFor(input.profilePath);
      } catch (error) {
        await this.recordRuntimeFailure(input.transferId, error);
        throw error;
      }
      const plan = await runtime.transfers.driverPlan(input.sessionId, input.transferId);
      if (plan.terminal || plan.unknown || plan.running) return false;
      if (!input.cancel && (plan.retryAfter ?? 0) > Date.now()) return false;
      if (this.drivers.has(key)) return false;
      if (this.shuttingDown || this.stopped) return false;
      const binding = runtime.config.bindingName ?? runtime.config.workspaceId;
      const token = randomUUID();
      const controller = new AbortController();
      const owner = this.ownerInfo();
      const entry: ActiveDriver = {
        key,
        profilePath: input.profilePath,
        workspaceId: runtime.config.workspaceId,
        binding,
        sessionId: input.sessionId,
        transferId: input.transferId,
        direction: plan.direction,
        ...(plan.state !== undefined ? { state: plan.state } : {}),
        token,
        controller,
        startedAt: new Date().toISOString(),
        runtime,
      };
      let settleReady!: (started: boolean) => void;
      const ready = new Promise<boolean>(resolve => { settleReady = resolve; });
      let readySettled = false;
      const notifyReady = (started: boolean) => {
        if (readySettled) return;
        readySettled = true;
        settleReady(started);
      };
      this.drivers.set(key, entry);
      this.notifyWork();
      const loop = (async () => {
        try {
          await runtime.transfers.runBackground(input.sessionId, input.transferId, token, {
            signal: controller.signal,
            owner: {
              managedBy: "service",
              serviceId: owner.serviceId,
              processStartTime: owner.processStartTime,
            },
            onReady: notifyReady,
          });
        } catch (error) {
          notifyReady(false);
          this.lastErrorValue = error instanceof Error ? error.message : String(error);
        } finally {
          if (this.drivers.get(key) === entry) this.drivers.delete(key);
          this.notifyWork();
        }
      })();
      entry.promise = loop;
      const started = await new Promise<boolean>(resolve => {
        let settled = false;
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          resolve(true);
        }, 2000);
        timer.unref?.();
        ready.then(value => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(value);
        });
      });
      return started;
    })();
    this.pendingStarts.set(key, task);
    try {
      return await task;
    } finally {
      if (this.pendingStarts.get(key) === task) this.pendingStarts.delete(key);
    }
  }

  start(): void {
    this.stopped = false;
    this.shuttingDown = false;
    void this.scanOnce();
    this.scheduleScan();
  }

  stopScanning(): void {
    if (this.scanTimer) {
      clearTimeout(this.scanTimer);
      this.scanTimer = undefined;
    }
    this.shuttingDown = true;
  }

  private scheduleScan(): void {
    if (this.stopped || this.shuttingDown) return;
    if (this.scanTimer) clearTimeout(this.scanTimer);
    this.scanTimer = setTimeout(() => {
      this.scanTimer = undefined;
      void this.scanOnce().finally(() => this.scheduleScan());
    }, Math.max(1, this.scanIntervalMs));
    this.scanTimer.unref?.();
  }

  private async scanOnce(): Promise<void> {
    if (this.scanning || this.stopped || this.shuttingDown) return;
    this.scanning = true;
    try {
      const read = await readTransferServiceRegistrations({ stateDir: this.stateDir });
      for (const registration of read.registrations) {
        if (this.stopped || this.shuttingDown) break;
        try {
          const runtime = await this.runtimeFor(registration.profilePath);
          if (runtime.config.workspaceId !== registration.workspaceId) continue;
          const plan = await runtime.transfers.driverPlan(registration.sessionId, registration.transferId);
          if (!plan.background) continue;
          if (plan.terminal || plan.unknown || plan.running) continue;
          const key = driverKey(registration.profilePath, registration.transferId);
          if (this.drivers.has(key) || this.pendingStarts.has(key)) continue;
          if (plan.cancelRequested) {
            await this.ensureDriver({
              profilePath: registration.profilePath,
              sessionId: registration.sessionId,
              transferId: registration.transferId,
              cancel: true,
            });
            continue;
          }
          if (plan.paused) continue;
          if ((plan.retryAfter ?? 0) > Date.now()) continue;
          await this.ensureDriver({
            profilePath: registration.profilePath,
            sessionId: registration.sessionId,
            transferId: registration.transferId,
          });
        } catch (error) {
          if (error instanceof RemoteAgentError
            && ["TRANSFER_NOT_FOUND", "TRANSFER_SCOPE_MISMATCH", "REGISTRY_CORRUPT"].includes(error.code)) {
            continue;
          }
          if ((error instanceof WaitServiceError || error instanceof RemoteAgentError)
            && error.code === "INVALID_CONFIG") {
            await this.markRegistrationRecordFailed(registration, error.code, error.message);
            continue;
          }
          this.lastErrorValue = error instanceof Error ? error.message : String(error);
        }
      }
    } catch (error) {
      this.lastErrorValue = error instanceof Error ? error.message : String(error);
    } finally {
      this.scanning = false;
    }
  }

  async listActive(scope: WaitServiceScope = {}): Promise<WaitServiceTransferSummary[]> {
    const summaries: WaitServiceTransferSummary[] = [];
    for (const entry of [...this.drivers.values()]) {
      if (scope.workspaceId !== undefined && entry.workspaceId !== scope.workspaceId) continue;
      if (scope.binding !== undefined && entry.binding !== scope.binding) continue;
      if (scope.sessionId !== undefined && entry.sessionId !== scope.sessionId) continue;
      let summary: Awaited<ReturnType<TransferService["recordSummary"]>> | undefined;
      try { summary = await entry.runtime.transfers.recordSummary(entry.sessionId, entry.transferId); }
      catch { summary = undefined; }
      summaries.push({
        transferId: entry.transferId,
        workspaceId: entry.workspaceId,
        binding: entry.binding,
        sessionId: entry.sessionId,
        direction: entry.direction,
        ...(summary?.state !== undefined ? { state: summary.state } : entry.state !== undefined ? { state: entry.state } : {}),
        ...(summary ? { confirmedOffset: summary.confirmedOffset, totalBytes: summary.totalBytes } : {}),
        driverRunning: true,
        managed: true,
        startedAt: entry.startedAt,
      });
    }
    return summaries.sort((left, right) =>
      left.startedAt.localeCompare(right.startedAt) || left.transferId.localeCompare(right.transferId));
  }

  async abortDrivers(reason: Error, timeoutMs = 1500): Promise<void> {
    const entries = [...this.drivers.values()];
    if (entries.length === 0) return;
    for (const entry of entries) {
      if (!entry.controller.signal.aborted) entry.controller.abort(reason);
    }
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      Promise.allSettled(entries.map(entry => entry.promise ?? Promise.resolve())),
      new Promise<void>(resolve => {
        timer = setTimeout(resolve, timeoutMs);
        timer.unref?.();
      }),
    ]);
    if (timer) clearTimeout(timer);
  }

  async close(): Promise<void> {
    this.stopScanning();
    this.stopped = true;
    const pending = [...this.pendingStarts.values()];
    await Promise.allSettled(pending).catch(() => undefined);
    await this.runtimeCache.closeAll().catch(() => undefined);
    this.drivers.clear();
    this.notifyWork();
  }
}
