import { codexEnvironmentId, originMatchesBinding, sameOrigin, type TaskOrigin } from "./task-origin.js";
import { trustedCodexHome } from "./codex-identity.js";
import { chmod, stat } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { randomUUID } from "node:crypto";
import { posix } from "node:path";
import { SERVER_CONFIG } from "../config/server.js";
import {
  WAIT_SERVICE_PROTOCOL_VERSION,
  acquireWaitServiceStartLock,
  DEFAULT_WAIT_SERVICE_HEARTBEAT_INTERVAL_MS,
  DEFAULT_WAIT_SERVICE_IDLE_TIMEOUT_MS,
  ensureWaitServiceDirectories,
  ensureWaitServiceToken,
  isMissingError,
  probeWaitServiceEndpoint,
  queryProcessStartTime,
  removeWaitServiceRegistryIfOwned,
  unlinkIfExists,
  waitServicePaths,
  writeWaitServiceRegistry,
  WaitServiceError,
  type ProcessStartTimeQuery,
  type WaitServicePaths,
  type WaitServiceRegistry,
} from "./wait-service-common.js";
import {
  WAIT_SERVICE_MAX_LINE_BYTES,
  assertListScope,
  attachWaitServiceLineReader,
  encodeWaitServiceLine,
  validateWaitServiceHello,
  validateWaitServiceParams,
  validateWaitServiceRequest,
  type WaitServiceHello,
  type WaitServiceHelloError,
  type WaitServiceHelloOk,
  type WaitServiceDeliverableEventsResult,
  type WaitServiceDeliveryClaimParams,
  type WaitServiceDeliveryClaimResult,
  type WaitServiceDeliveryReportParams,
  type WaitServiceDeliveryReportResult,
  type WaitServiceListResult,
  type WaitServiceRegisterTaskResult,
  MCP_REGISTER_TASK_TIMEOUT_MS,
  type WaitServiceRequestError,
  type WaitServiceScope,
  type WaitServiceStartTaskParams,
  type WaitServiceStartTaskResult,
  type WaitServiceStatus,
  type WaitServiceStopParams,
  type WaitServiceTaskAckResult,
  type WaitServiceTaskRefParams,
  type WaitServiceTransferMethod,
  type WaitServiceTransferRefParams,
  type WaitServiceTransferRegisterParams,
  type WaitServiceTransferRegisterResult,
  type WaitServiceTransferResumeParams,
  type WaitServiceTransferStartParams,
  type WaitServiceTransferWaitParams,
  type WaitServiceTransferWaitResult,
  type WaitServiceWaitTaskParams,
  type WaitServiceWaitTaskResult,
  type ParamsValidation,
  WAIT_SERVICE_TRANSFER_METHODS,
  DEFAULT_TASK_INTENT,
  MAX_TASK_DISPLAY_BYTES,
} from "./wait-service-protocol.js";
import {
  createTaskObservationRegistration,
  observeUnconfirmedStart,
  readTaskObservations,
  writeTaskObservationRegistration,
  type TaskObservationRegistration,
} from "./wait-service-inbox.js";
import { TaskObservationEngine, type TaskObservationOptions } from "./wait-service-observation.js";
import {
  DEFAULT_COMPLETION_EVENT_DELIVERY_WINDOW_MS,
  CompletionEventStoreError,
  readCompletionEvents,
  summarizeCompletionEvent,
  finishWake,
  coverPromptEvents,
} from "./wait-service-events.js";
import { RemoteAgentError } from "./remote-agent-client.js";
import { ToolError } from "../utils/tool-error.js";
import type { RemoteTask, TaskRecord, TaskRequest } from "./task-service.js";
import type { TransferOutcome, UploadRequest, DownloadRequest } from "./transfer-service.js";
import { driveTransfer } from "./transfer-wait.js";
import {
  WaitServiceTransferManager,
  type TransferOperationRuntime,
  type TransferRuntimeFactory,
} from "./wait-service-transfer-manager.js";
import {
  WaitServiceRuntimeCache,
  defaultTaskOperationRuntimeFactory,
  type TaskOperationRuntime,
  type TaskOperationRuntimeFactory,
} from "./wait-service-task-runtime.js";
import {
  DEFAULT_DELIVERY_RETRY_BASE_MS,
  DEFAULT_DELIVERY_RETRY_MAX_MS,
  DEFAULT_MAX_DELIVERY_ATTEMPTS,
  claimCompletionEventDeliveries,
  listWakeWork,
  markCompletionEventAttemptsUnknown,
  reportCompletionEventDelivery,
  type DeliveryPolicyOptions,
} from "./wait-service-delivery.js";

export interface WaitServiceWorkload {
  observedTasks(): number;
  activeTasks(): number;
  pendingEvents(): number;
  hasRunnableEvents?(): boolean;
}

export interface WaitServiceClock {
  now(): number;
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

const realClock: WaitServiceClock = {
  now: () => Date.now(),
  setTimeout: (callback, ms) => {
    const timer = setTimeout(callback, ms);
    timer.unref?.();
    return timer;
  },
  clearTimeout: handle => clearTimeout(handle as NodeJS.Timeout),
};

export interface WaitServiceScopeAuthorizer {
  (hello: WaitServiceHello, scope: WaitServiceScope, method: string): void | Promise<void>;
}

export interface WaitServiceOptions {
  stateDir: string;
  idleTimeoutMs?: number;
  heartbeatIntervalMs?: number;
  protocolVersion?: number;
  buildVersion?: string;
  processStartTime?: string;
  processStartTimeQuery?: ProcessStartTimeQuery;
  clock?: WaitServiceClock;
  workload?: WaitServiceWorkload;
  authorizeScope?: WaitServiceScopeAuthorizer;
  observation?: TaskObservationOptions;
  /** Convenience top-level aliases forwarded to the observation engine. */
  pollIntervalMs?: number;
  inboxScanIntervalMs?: number;
  retryBaseMs?: number;
  retryMaxMs?: number;
  deliveryWindowMs?: number;
  consumeTimeoutMs?: number;
  /** #65 wake delivery policy (bounded retries before deferring for recovery). */
  maxDeliveryAttempts?: number;
  deliveryRetryBaseMs?: number;
  deliveryRetryMaxMs?: number;
  createRuntime?: TaskObservationOptions["createRuntime"];
  /** #68 isolated task-operation runtime factory; defaults to createWorkspaceRuntime(profile, { isolated: true }). */
  taskRuntimeFactory?: TaskOperationRuntimeFactory;
  /** #69 isolated transfer runtime factory. */
  transferRuntimeFactory?: TransferRuntimeFactory;
  transferScanIntervalMs?: number;
}

type ServiceState = "idle" | "starting" | "running" | "stopping" | "stopped";

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value?: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value?: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = value => res(value as T | PromiseLike<T>);
    reject = rej;
  });
  return { promise, resolve, reject };
}

function listenServer(server: Server, endpoint: string): Promise<void> {
  return new Promise((resolveListen, rejectListen) => {
    const onError = (error: Error) => {
      server.off("listening", onListening);
      rejectListen(error);
    };
    const onListening = () => {
      server.off("error", onError);
      resolveListen();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(endpoint);
  });
}

function delay(ms: number): Promise<void> {
  return new Promise(resolveDelay => {
    setTimeout(resolveDelay, ms);
  });
}

interface ConnectionSession {
  socket: Socket;
  authenticated: boolean;
  hello?: WaitServiceHello;
  handshakeTimer?: NodeJS.Timeout;
  nextDeliveryId?: string;
  watchOffset?: number;
  closed: boolean;
}

type ValidWaitServiceParams = Extract<ParamsValidation, { ok: true }>;

interface WaitTaskWaiter {
  session: ConnectionSession;
  controller: AbortController;
  completion: Promise<void>;
  kind?: "task" | "transfer";
}

export class WaitService {
  readonly serviceId = randomUUID();
  readonly paths: WaitServicePaths;
  private readonly idleTimeoutMs: number;
  private readonly heartbeatIntervalMs: number;
  private readonly protocolVersion: number;
  private readonly buildVersion: string;
  private readonly clock: WaitServiceClock;
  private readonly runtimeCache: WaitServiceRuntimeCache;
  private readonly observer: TaskObservationEngine;
  private readonly transferManager: WaitServiceTransferManager;
  private readonly waiters = new Set<WaitTaskWaiter>();
  private readonly workload: WaitServiceWorkload;
  private readonly authorizeScope?: WaitServiceScopeAuthorizer;
  private readonly deliveryPolicy: {
    deliveryWindowMs: number;
    maxAttempts: number;
    retryBaseMs: number;
    retryMaxMs: number;
  };
  private readonly deliveryOwners = new Map<string, { connection: ConnectionSession; requestId: string }>();
  private readonly wakeReservations = new Map<string, {
    connection: ConnectionSession; claim: WaitServiceDeliveryClaimParams; expires: number;
  }>();
  private readonly processStartTimeOverride?: string;
  private readonly processStartTimeQuery: ProcessStartTimeQuery;
  private readonly server: Server;
  private readonly sockets = new Set<Socket>();
  private readonly closed = deferred<void>();
  private readonly ready = deferred<void>();
  private state: ServiceState = "idle";
  private token = "";
  private processStartTime = "";
  private startedAt = "";
  private lastHeartbeatAt = "";
  private lastActivityAt = 0;
  private idleSince?: number;
  private idleTimer?: unknown;
  private heartbeatTimer?: unknown;
  private inFlight = 0;
  private acceptingTasks = 0;
  private inFlightWaiters: Array<() => void> = [];
  private shutdownPromise?: Promise<void>;
  private forceRequested = false;
  private readonly forced = deferred<void>();
  private serverClosePromise?: Promise<void>;
  private writeQueue: Promise<void> = Promise.resolve();
  private lastError?: string;
  private bound = false;
  private incompatibleSeen = false;
  private draining = false;
  private versionDrainRequested = false;
  private versionExitScheduled = false;
  private incompatibleReason?: string;

  constructor(options: WaitServiceOptions) {
    this.paths = waitServicePaths(options.stateDir);
    this.idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_WAIT_SERVICE_IDLE_TIMEOUT_MS;
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_WAIT_SERVICE_HEARTBEAT_INTERVAL_MS;
    this.protocolVersion = options.protocolVersion ?? WAIT_SERVICE_PROTOCOL_VERSION;
    this.buildVersion = options.buildVersion ?? SERVER_CONFIG.version;
    this.clock = options.clock ?? realClock;
    this.authorizeScope = options.authorizeScope;
    const observationFactory = options.observation?.createRuntime;
    const baseRuntimeFactory: TaskOperationRuntimeFactory = options.taskRuntimeFactory
      ?? (observationFactory
        ? profilePath => observationFactory(profilePath) as unknown as Promise<TaskOperationRuntime>
        : options.createRuntime
          ? profilePath => options.createRuntime!(profilePath) as unknown as Promise<TaskOperationRuntime>
          : defaultTaskOperationRuntimeFactory());
    this.runtimeCache = new WaitServiceRuntimeCache(baseRuntimeFactory);
    this.observer = new TaskObservationEngine({
      ...(options.pollIntervalMs !== undefined ? { pollIntervalMs: options.pollIntervalMs } : {}),
      ...(options.inboxScanIntervalMs !== undefined ? { inboxScanIntervalMs: options.inboxScanIntervalMs } : {}),
      ...(options.retryBaseMs !== undefined ? { retryBaseMs: options.retryBaseMs } : {}),
      ...(options.retryMaxMs !== undefined ? { retryMaxMs: options.retryMaxMs } : {}),
      ...(options.deliveryWindowMs !== undefined ? { deliveryWindowMs: options.deliveryWindowMs } : {}),
      ...(options.consumeTimeoutMs !== undefined ? { consumeTimeoutMs: options.consumeTimeoutMs } : {}),
      ...options.observation,
      sharedRuntime: profilePath => this.runtimeCache.get(profilePath),
      stateDir: this.paths.stateDir,
      clock: this.clock,
      onWorkChanged: () => this.notifyWorkChanged(),
    });
    this.transferManager = new WaitServiceTransferManager({
      stateDir: this.paths.stateDir,
      ...(options.transferRuntimeFactory ? { runtimeFactory: options.transferRuntimeFactory } : {}),
      ...(options.transferScanIntervalMs !== undefined ? { scanIntervalMs: options.transferScanIntervalMs } : {}),
      onWorkChanged: () => this.notifyWorkChanged(),
      ownerInfo: () => ({ serviceId: this.serviceId, processStartTime: this.processStartTime }),
    });
    this.workload = options.workload ?? {
      observedTasks: () => this.observer.observedTasks(),
      activeTasks: () => this.observer.activeTasks(),
      pendingEvents: () => this.observer.pendingEvents(),
      hasRunnableEvents: () => this.observer.hasRunnableEvents(),
    };
    this.deliveryPolicy = {
      deliveryWindowMs: options.deliveryWindowMs ?? DEFAULT_COMPLETION_EVENT_DELIVERY_WINDOW_MS,
      maxAttempts: options.maxDeliveryAttempts ?? DEFAULT_MAX_DELIVERY_ATTEMPTS,
      retryBaseMs: options.deliveryRetryBaseMs ?? DEFAULT_DELIVERY_RETRY_BASE_MS,
      retryMaxMs: options.deliveryRetryMaxMs ?? DEFAULT_DELIVERY_RETRY_MAX_MS,
    };
    if (!Number.isSafeInteger(this.deliveryPolicy.maxAttempts) || this.deliveryPolicy.maxAttempts < 1) {
      throw new WaitServiceError("SERVICE_INVALID_OPTION", "maxDeliveryAttempts must be a positive integer");
    }
    if (!Number.isFinite(this.deliveryPolicy.deliveryWindowMs) || this.deliveryPolicy.deliveryWindowMs < 0) {
      throw new WaitServiceError("SERVICE_INVALID_OPTION", "deliveryWindowMs must be nonnegative");
    }
    if (!Number.isFinite(this.deliveryPolicy.retryBaseMs) || this.deliveryPolicy.retryBaseMs < 0) {
      throw new WaitServiceError("SERVICE_INVALID_OPTION", "deliveryRetryBaseMs must be nonnegative");
    }
    if (!Number.isFinite(this.deliveryPolicy.retryMaxMs) || this.deliveryPolicy.retryMaxMs < this.deliveryPolicy.retryBaseMs) {
      throw new WaitServiceError("SERVICE_INVALID_OPTION", "deliveryRetryMaxMs must be at least deliveryRetryBaseMs");
    }
    this.processStartTimeOverride = options.processStartTime;
    this.processStartTimeQuery = options.processStartTimeQuery ?? queryProcessStartTime;
    if (!Number.isSafeInteger(this.idleTimeoutMs) || this.idleTimeoutMs < 0) {
      throw new WaitServiceError("SERVICE_INVALID_OPTION", "idleTimeoutMs must be a nonnegative integer");
    }
    if (!Number.isSafeInteger(this.heartbeatIntervalMs) || this.heartbeatIntervalMs <= 0) {
      throw new WaitServiceError("SERVICE_INVALID_OPTION", "heartbeatIntervalMs must be a positive integer");
    }
    if (!Number.isSafeInteger(this.protocolVersion) || this.protocolVersion < 1) {
      throw new WaitServiceError("SERVICE_INVALID_OPTION", "protocolVersion must be a positive integer");
    }
    if (!this.buildVersion) throw new WaitServiceError("SERVICE_INVALID_OPTION", "buildVersion is required");
    this.server = createServer(socket => {
      void this.handleConnection(socket);
    });
  }

  get whenClosed(): Promise<void> {
    return this.closed.promise;
  }

  get endpoint(): string {
    return this.paths.endpoint;
  }

  get status(): WaitServiceStatus {
    return this.getStatus();
  }

  async start(): Promise<WaitServiceStatus> {
    if (this.state !== "idle") {
      throw new WaitServiceError("SERVICE_INVALID_STATE", "The shared wait service has already been started");
    }
    this.state = "starting";
    try {
      await ensureWaitServiceDirectories(this.paths);
      this.token = await ensureWaitServiceToken(this.paths);
      this.startedAt = new Date(this.clock.now()).toISOString();
      this.lastHeartbeatAt = this.startedAt;

      const release = await acquireWaitServiceStartLock(this.paths, { timeoutMs: 5000 });
      try {
        await this.listenWithinLock();
        // Query process identity only after winning the endpoint to keep loser startups fast.
        this.processStartTime = this.processStartTimeOverride
          ?? await this.processStartTimeQuery(process.pid)
          ?? "unavailable";
        const registry = this.registrySnapshot();
        await this.writeRegistry(registry);
      } catch (error) {
        await this.closeServerQuietly();
        throw error;
      } finally {
        await release().catch(() => undefined);
      }

      await this.observer.start();
      this.transferManager.start();
      try {
        const reconciled = await markCompletionEventAttemptsUnknown(
          undefined,
          "Shared wait service restarted before the delivery result was reported; recovery required",
          this.deliveryOptions(),
        );
        if (reconciled.updated > 0) await this.observer.reloadLedger();
      } catch (error) {
        this.lastError = error instanceof Error ? error.message : String(error);
      }
      this.state = "running";
      this.lastActivityAt = this.clock.now();
      this.idleSince = this.hasActiveWork() ? undefined : this.lastActivityAt;
      await this.persistRegistry().catch(error => {
        this.lastError = error instanceof Error ? error.message : String(error);
      });
      this.ready.resolve();
      this.scheduleHeartbeat();
      this.scheduleIdleTimer();
      this.notifyWorkChanged();
      return this.getStatus();
    } catch (error) {
      this.state = "stopped";
      await this.observer.stop({ force: true }).catch(() => undefined);
      await this.transferManager.close().catch(() => undefined);
      await this.runtimeCache.closeAll().catch(() => undefined);
      this.ready.reject(error);
      this.ready.promise.catch(() => undefined);
      this.closed.resolve();
      throw error;
    }
  }

  private async listenWithinLock(): Promise<void> {
    if (process.platform !== "win32") {
      let exists = true;
      try {
        const info = await stat(this.paths.endpoint);
        if (!info.isSocket()) {
          throw new WaitServiceError("SERVICE_ENDPOINT_BLOCKED", `Endpoint path is not a socket: ${this.paths.endpoint}`);
        }
      } catch (error) {
        if (isMissingError(error)) exists = false;
        else throw error;
      }
      if (exists) {
        if (await probeWaitServiceEndpoint(this.paths.endpoint, 300)) {
          throw new WaitServiceError("SERVICE_ALREADY_RUNNING", "A shared wait service is already listening");
        }
        await unlinkIfExists(this.paths.endpoint).catch(() => undefined);
      }
    }
    try {
      await listenServer(this.server, this.paths.endpoint);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EADDRINUSE") {
        throw new WaitServiceError("SERVICE_ALREADY_RUNNING", "A shared wait service is already listening");
      }
      throw error;
    }
    this.bound = true;
    if (process.platform !== "win32") {
      await chmod(this.paths.endpoint, 0o600).catch(() => undefined);
    }
    this.server.on("error", error => {
      this.lastError = error.message;
    });
  }

  private async closeServerQuietly(): Promise<void> {
    try {
      await new Promise<void>(resolveClose => {
        try {
          this.server.close(() => resolveClose());
        } catch {
          resolveClose();
        }
      });
    } catch {
      // Ignore cleanup failures while reporting the original startup error.
    }
    if (this.bound && process.platform !== "win32") {
      await unlinkIfExists(this.paths.endpoint).catch(() => undefined);
    }
    this.bound = false;
  }

  private async writeRegistry(registry: WaitServiceRegistry): Promise<void> {
    await writeWaitServiceRegistry(this.paths.registryPath, registry);
  }

  private registrySnapshot(): WaitServiceRegistry {
    const counts = this.counts();
    return {
      schemaVersion: 1,
      serviceId: this.serviceId,
      pid: process.pid,
      processStartTime: this.processStartTime,
      protocolVersion: this.protocolVersion,
      buildVersion: this.buildVersion,
      endpoint: this.paths.endpoint,
      tokenPath: this.paths.tokenPath,
      startedAt: this.startedAt,
      lastHeartbeatAt: this.lastHeartbeatAt,
      observedTasks: counts.observedTasks,
    };
  }

  private persistRegistry(): Promise<void> {
    const snapshot = this.registrySnapshot();
    const run = this.writeQueue.then(() => this.writeRegistry(snapshot));
    this.writeQueue = run.then(() => undefined, () => undefined);
    return run;
  }

  private counts(): { observedTasks: number; activeTasks: number; pendingEvents: number } {
    const safeCount = (read: () => number): number => {
      try {
        const value = read();
        return Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0;
      } catch {
        return 0;
      }
    };
    return {
      observedTasks: safeCount(() => this.workload.observedTasks()),
      activeTasks: safeCount(() => this.workload.activeTasks()),
      pendingEvents: safeCount(() => this.workload.pendingEvents()),
    };
  }

  private hasActiveWork(): boolean {
    const counts = this.counts();
    return this.acceptingTasks > 0 || counts.observedTasks > 0 || counts.activeTasks > 0
      || (counts.pendingEvents > 0 && (this.workload.hasRunnableEvents?.() ?? true))
      || this.waiters.size > 0 || this.transferManager.activeCount() > 0;
  }

  getStatus(clientType?: WaitServiceHello["clientType"]): WaitServiceStatus {
    const counts = this.counts();
    // Non-admin clients share one service: diagnostic details can identify unrelated sessions.
    const detailed = clientType === undefined || clientType === "cli";
    const allIssues = this.observer.issues();
    // status is also used by ensure. Keep that single frame small even if
    // thousands of diagnostics accumulate; list pages carry the full set.
    let budget = 64 * 1024;
    let count = 0;
    if (detailed) {
      for (const issue of allIssues) {
        budget -= Buffer.byteLength(JSON.stringify(issue)) + 1;
        if (budget < 0) break;
        count++;
      }
    }
    const issues = allIssues.slice(0, count);
    const recent = detailed ? this.observer.recentError() : {};
    return {
      serviceId: this.serviceId,
      pid: process.pid,
      processStartTime: this.processStartTime,
      protocolVersion: this.protocolVersion,
      buildVersion: this.buildVersion,
      endpoint: this.paths.endpoint,
      tokenPath: this.paths.tokenPath,
      stateDir: this.paths.stateDir,
      startedAt: this.startedAt,
      lastHeartbeatAt: this.lastHeartbeatAt,
      idleTimeoutMs: this.idleTimeoutMs,
      observedTasks: counts.observedTasks,
      activeTasks: counts.activeTasks,
      pendingEvents: counts.pendingEvents,
      activeTransfers: this.transferManager.activeCount(),
      issueCount: allIssues.length,
      connectionUnavailable: this.observer.connectionUnavailableCount(),
      draining: this.draining || this.versionDrainRequested,
      incompatibleSeen: this.incompatibleSeen,
      ...(issues.length > 0 ? { issues } : {}),
      ...recent,
    };
  }

  async list(scope: WaitServiceScope = {}): Promise<WaitServiceListResult> {
    const result = await this.observer.list(scope);
    const transfers = await this.transferManager.listActive(scope);
    this.notifyWorkChanged();
    return transfers.length > 0 ? { ...result, transfers } : result;
  }

  notifyWorkChanged(): void {
    if (this.state !== "running") return;
    if (this.versionDrainRequested) {
      this.clearIdleTimer();
      this.idleSince = undefined;
      if (!this.hasActiveWork()) {
        void this.beginShutdown({ force: false });
      }
      return;
    }
    if (this.hasActiveWork()) {
      this.clearIdleTimer();
      this.idleSince = undefined;
      return;
    }
    if (this.inFlight === 0) this.runtimeCache.releaseRetired();
    if (this.idleSince === undefined) this.idleSince = this.clock.now();
    this.scheduleIdleTimer();
  }

  private touchActivity(): void {
    this.lastActivityAt = this.clock.now();
    if (!this.hasActiveWork()) {
      this.idleSince = this.lastActivityAt;
      this.scheduleIdleTimer();
    }
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== undefined) {
      this.clock.clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
  }

  private scheduleIdleTimer(): void {
    if (this.state !== "running") return;
    this.clearIdleTimer();
    if (this.hasActiveWork()) {
      this.idleSince = undefined;
      return;
    }
    if (this.idleSince === undefined) this.idleSince = this.clock.now();
    const remaining = Math.max(0, this.idleSince + this.idleTimeoutMs - this.clock.now());
    this.idleTimer = this.clock.setTimeout(() => {
      this.idleTimer = undefined;
      this.onIdleTimer();
    }, remaining);
  }

  private onIdleTimer(): void {
    if (this.state !== "running") return;
    if (this.hasActiveWork()) {
      this.idleSince = undefined;
      return;
    }
    const now = this.clock.now();
    if (this.idleSince === undefined) this.idleSince = now;
    if (now >= this.idleSince + this.idleTimeoutMs) {
      void this.beginShutdown({ force: false });
      return;
    }
    this.scheduleIdleTimer();
  }

  private scheduleHeartbeat(): void {
    if (this.state !== "running") return;
    this.heartbeatTimer = this.clock.setTimeout(() => {
      this.heartbeatTimer = undefined;
      void this.onHeartbeat();
    }, this.heartbeatIntervalMs);
  }

  private async onHeartbeat(): Promise<void> {
    if (this.state !== "running") return;
    this.lastHeartbeatAt = new Date(this.clock.now()).toISOString();
    try {
      await this.persistRegistry();
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : String(error);
    }
    if (this.state === "running") this.scheduleHeartbeat();
  }

  private helloOkMessage(): WaitServiceHelloOk {
    const status = this.getStatus();
    return {
      type: "hello-ok",
      serviceId: status.serviceId,
      pid: status.pid,
      processStartTime: status.processStartTime,
      protocolVersion: status.protocolVersion,
      buildVersion: status.buildVersion,
      startedAt: status.startedAt,
      lastHeartbeatAt: status.lastHeartbeatAt,
      idleTimeoutMs: status.idleTimeoutMs,
      observedTasks: status.observedTasks,
      activeTasks: status.activeTasks,
      pendingEvents: status.pendingEvents,
      activeTransfers: status.activeTransfers,
    };
  }

  private async handleConnection(socket: Socket): Promise<void> {
    const session: ConnectionSession = { socket, authenticated: false, closed: false };
    this.sockets.add(socket);
    socket.on("close", () => {
      session.closed = true;
      this.sockets.delete(socket);
      this.clearHandshakeTimer(session);
      this.abortWaitersForSession(
        session,
        new WaitServiceError("SERVICE_DISCONNECTED", "The client connection closed while waiting for the task or transfer"),
      );
      void this.releaseDeliveryOwners(session);
    });
    socket.on("error", () => {
      socket.destroy();
    });
    try {
      await this.ready.promise;
    } catch {
      socket.destroy();
      return;
    }
    if ((this.state !== "running" && this.state !== "stopping") || socket.destroyed) {
      socket.destroy();
      return;
    }
    const timer = setTimeout(() => {
      if (!session.authenticated && !session.closed && !socket.destroyed) {
        this.clearHandshakeTimer(session);
        void this.writeAndEnd(socket, this.helloError({
          code: "SERVICE_HANDSHAKE_TIMEOUT",
          message: "Handshake timed out",
          serviceProtocolVersion: this.protocolVersion,
          serviceBuildVersion: this.buildVersion,
        }));
      }
    }, 5000);
    timer.unref?.();
    session.handshakeTimer = timer;

    let queue = Promise.resolve();
    attachWaitServiceLineReader(socket, {
      onMessage: value => {
        queue = queue.then(async () => {
          if (session.closed || socket.destroyed) return;
          await this.handleIncomingMessage(session, value);
        }).catch(() => {
          socket.destroy();
        });
      },
      onProtocolError: message => {
        this.clearHandshakeTimer(session);
        if (!session.authenticated) {
          void this.writeAndEnd(socket, this.helloError({
            code: "SERVICE_PROTOCOL_ERROR",
            message,
            serviceProtocolVersion: this.protocolVersion,
            serviceBuildVersion: this.buildVersion,
          }));
        } else {
          socket.destroy();
        }
      },
    });
  }

  private clearHandshakeTimer(session: ConnectionSession): void {
    if (session.handshakeTimer) {
      clearTimeout(session.handshakeTimer);
      session.handshakeTimer = undefined;
    }
  }

  private helloError(error: Omit<WaitServiceHelloError, "type">): WaitServiceHelloError {
    return { type: "hello-error", ...error };
  }

  private scheduleIncompatibleExit(): void {
    if (this.versionExitScheduled) return;
    this.versionExitScheduled = true;
    setImmediate(() => {
      void this.beginShutdown({ force: false });
    });
  }

  private async handleIncompatibleHello(session: ConnectionSession, error: WaitServiceHelloError): Promise<void> {
    if (this.hasActiveWork()) {
      const counts = this.counts();
      this.incompatibleSeen = true;
      this.draining = true;
      this.versionDrainRequested = true;
      this.incompatibleReason = error.reason ?? this.incompatibleReason;
      this.transferManager.stopScanning();
      this.observer.stopAcceptingInbox();
      this.clearIdleTimer();
      this.idleSince = undefined;
      await this.writeAndEnd(session.socket, this.helloError({
        code: "SERVICE_VERSION_BUSY",
        message: `The shared wait service is busy with observed work (${counts.activeTasks} active tasks, ${counts.pendingEvents} pending events); it will exit after draining`,
        reason: error.reason,
        serviceProtocolVersion: this.protocolVersion,
        serviceBuildVersion: this.buildVersion,
        observedTasks: counts.observedTasks,
        activeTasks: counts.activeTasks,
        pendingEvents: counts.pendingEvents,
        draining: true,
        exiting: false,
      }));
      return;
    }
    this.incompatibleSeen = true;
    await this.writeAndEnd(session.socket, {
      ...error,
      observedTasks: 0,
      activeTasks: 0,
      pendingEvents: 0,
      draining: false,
      exiting: true,
    });
    this.scheduleIncompatibleExit();
  }

  private async handleIncomingMessage(session: ConnectionSession, value: unknown): Promise<void> {
    if (!session.authenticated) {
      const validation = validateWaitServiceHello(value, {
        token: this.token,
        protocolVersion: this.protocolVersion,
        buildVersion: this.buildVersion,
      });
      if (!validation.ok) {
        this.clearHandshakeTimer(session);
        if (validation.error.code === "SERVICE_VERSION_INCOMPATIBLE") {
          await this.handleIncompatibleHello(session, validation.error);
          return;
        }
        await this.writeAndEnd(session.socket, validation.error);
        return;
      }
      this.clearHandshakeTimer(session);
      session.authenticated = true;
      session.hello = validation.hello;
      await this.writeMessage(session.socket, this.helloOkMessage());
      return;
    }

    const envelope = validateWaitServiceRequest(value);
    if (!envelope.ok) {
      if (envelope.id !== undefined) {
        await this.writeErrorResponse(session.socket, envelope.id, envelope.error);
      } else {
        session.socket.destroy();
      }
      return;
    }
    const params = validateWaitServiceParams(envelope.request.method, envelope.request.params);
    if (!params.ok) {
      await this.writeErrorResponse(session.socket, envelope.request.id, params.error);
      return;
    }
    const delivering = session.hello?.clientType === "extension" && (
      envelope.request.method === "listDeliverableEvents" || envelope.request.method === "beginDelivery"
      || envelope.request.method === "reportDelivery" || envelope.request.method === "wakeProgress");
    if (this.state === "stopped" || (this.state === "stopping" &&
        !(this.draining && !this.forceRequested && delivering))) {
      if (this.state === "stopping" && envelope.request.method === "stop" && params.stop?.force) {
        await this.handleStopRequest(session, envelope.request.id, params.stop);
        return;
      }
      if (this.state === "stopping" && envelope.request.method === "status") {
        // Ensure/status probes must observe the draining state without
        // starting a second service instance.
        await this.writeMessage(session.socket, {
          type: "response",
          id: envelope.request.id,
          ok: true,
          result: this.getStatus(session.hello!.clientType),
        });
        return;
      }
      await this.writeErrorResponse(session.socket, envelope.request.id, {
        code: "SERVICE_STOPPING",
        message: "The shared wait service is stopping",
        details: { draining: this.draining || this.versionDrainRequested },
      });
      return;
    }
    if (envelope.request.method === "stop") {
      await this.handleStopRequest(session, envelope.request.id, params.stop ?? {});
      return;
    }
    if (this.isTransferMethod(envelope.request.method)) {
      const permissionError = this.transferPermissionError(session.hello, envelope.request.method, params);
      if (permissionError) {
        await this.writeErrorResponse(session.socket, envelope.request.id, permissionError);
        return;
      }
      // Transfer requests are tracked as active waiters/requests and hosted
      // drivers; they hold the lease through workload rather than read-only
      // activity timestamps.
      this.startTransferRequest(session, envelope.request.id, envelope.request.method, params);
      return;
    }
    if (envelope.request.method === "waitTask") {
      if (session.hello?.clientType !== "cli") {
        await this.writeErrorResponse(session.socket, envelope.request.id, {
          code: "SERVICE_FORBIDDEN",
          message: "Only CLI clients may use task operations",
        });
        return;
      }
      this.startWaitTaskRequest(session, envelope.request.id, params.waitTask!);
      return;
    }
    const accepting = envelope.request.method === "startTask" || envelope.request.method === "registerTask";
    if (accepting) {
      this.acceptingTasks++;
      this.notifyWorkChanged();
    }
    this.inFlight++;
    try {
      let result: unknown;
      if (envelope.request.method === "status") {
        const status = this.getStatus(session.hello!.clientType);
        if (params.codexEnvironmentId) {
          // Compare only against our own home, never open a caller-supplied path.
          const local = await trustedCodexHome().then(codexEnvironmentId).catch(() => undefined);
          status.codexHomeMatches = local === params.codexEnvironmentId;
        }
        result = status;
      } else if (envelope.request.method === "registerTask") {
        const receiptDeadline = this.clock.now() + MCP_REGISTER_TASK_TIMEOUT_MS;
        if (this.versionDrainRequested || this.draining) {
          throw this.versionBusyError(
            "The shared wait service is draining for a version switch and is not accepting new task registrations",
          );
        }
        const clientType = session.hello?.clientType;
        if (clientType !== "mcp" && clientType !== "cli") {
          throw new WaitServiceError("SERVICE_FORBIDDEN", "Only MCP and CLI clients may register observed tasks");
        }
        const registration = params.registration!;
        const scope: WaitServiceScope = {
          workspaceId: registration.workspaceId,
          binding: registration.bindingName ?? registration.workspaceId,
          sessionId: registration.sessionId,
          ...(registration.origin && { origin: registration.origin }),
        };
        if (this.authorizeScope) {
          try {
            await this.authorizeScope(session.hello!, scope, "registerTask");
          } catch (error) {
            throw new WaitServiceError(
              error instanceof WaitServiceError ? error.code : "SERVICE_FORBIDDEN",
              error instanceof Error ? error.message : "Request scope is not authorized",
            );
          }
        }
        // Production requests have no external authorizer: validate ownership
        // against the binding profile, task record and existing registration
        // before any inbox/observer state is touched.
        const runtime = await this.validateRegistrationOwnership(registration);
        this.observer.assertRegistrationCompatible(registration);
        try {
          await writeTaskObservationRegistration(registration, { stateDir: this.paths.stateDir });
        } catch (error) {
          if (error instanceof WaitServiceError && error.code === "SERVICE_REGISTRATION_CONFLICT") throw error;
          throw new WaitServiceError(
            "SERVICE_INBOX_WRITE_FAILED",
            `Could not write task observation registration: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
        const handoff = await this.observer.registerObservation(registration);
        if (clientType === "mcp" && registration.origin?.host === "codex" && handoff.observing) {
          handoff.codexWakeEligible = await this.observer.codexWakeEligible(runtime.config, registration, receiptDeadline);
        }
        result = handoff;
        this.touchActivity();
        this.notifyWorkChanged();
      } else if (envelope.request.method === "startTask") {
        this.assertCliClient(session);
        if (this.versionDrainRequested || this.draining) {
          throw this.versionBusyError(
            "The shared wait service is draining for a version switch and is not accepting new task starts",
          );
        }
        result = await this.startTaskOperation(session, params.startTask!);
        this.touchActivity();
      } else if (envelope.request.method === "taskStatus"
        || envelope.request.method === "taskCancel"
        || envelope.request.method === "taskAck") {
        this.assertCliClient(session);
        result = await this.taskOperation(session, envelope.request.method, params.taskRef!);
        if (envelope.request.method !== "taskStatus") this.touchActivity();
      } else if (envelope.request.method === "promptCovered") {
        if (session.hello?.clientType !== "hook") throw new WaitServiceError("SERVICE_FORBIDDEN", "Only hooks may report prompt coverage");
        const { sessionId, eventIds, origin } = params.promptCovered!;
        if (await coverPromptEvents(sessionId, eventIds, this.deliveryOptions(), origin)) await this.observer.reloadLedger();
        result = { ok: true };
      } else if (envelope.request.method === "wakeProgress") {
        if (!delivering) throw new WaitServiceError("SERVICE_FORBIDDEN", "Only extensions may report wake progress");
        const progress = params.wakeProgress!;
        if (progress.status === "busy") {
          // Positive host activity while waiting to ring is not an idle list poll.
          this.touchActivity();
        } else if (await finishWake(progress, this.deliveryOptions())) {
          await this.observer.reloadLedger();
        }
        result = { ok: true };
      } else if (envelope.request.method === "listDeliverableEvents"
        || envelope.request.method === "beginDelivery"
        || envelope.request.method === "reportDelivery") {
        if (session.hello?.clientType !== "extension") {
          throw new WaitServiceError("SERVICE_FORBIDDEN", "Only extension clients may use wake delivery methods");
        }
        if (envelope.request.method === "listDeliverableEvents") {
          result = await this.handleListDeliverableEvents(session);
        } else if (envelope.request.method === "beginDelivery") {
          result = await this.handleBeginDelivery(session, params.deliveryClaim!);
        } else {
          result = await this.handleReportDelivery(session, params.deliveryReport!);
        }
      } else {
        const scope = params.scope ?? {};
        assertListScope(session.hello!.clientType, scope);
        try {
          if (this.authorizeScope) await this.authorizeScope(session.hello!, scope, envelope.request.method);
        } catch (error) {
          await this.writeErrorResponse(session.socket, envelope.request.id, {
            code: error instanceof WaitServiceError ? error.code : "SERVICE_FORBIDDEN",
            message: error instanceof Error ? error.message : "Request scope is not authorized",
          });
          return;
        }
        await this.writeList(session.socket, envelope.request.id, await this.list(scope));
        return;
      }
      await this.writeMessage(session.socket, {
        type: "response",
        id: envelope.request.id,
        ok: true,
        result,
      });
    } catch (error) {
      await this.writeErrorResponse(session.socket, envelope.request.id, this.serializeServiceError(error));
    } finally {
      this.inFlight--;
      this.notifyInFlight();
      if (accepting) {
        this.acceptingTasks--;
        this.notifyWorkChanged();
      }
    }
  }

  private versionBusyError(message: string): WaitServiceError {
    const counts = this.counts();
    return new WaitServiceError("SERVICE_VERSION_BUSY", message, {
      ...(this.incompatibleReason ? { reason: this.incompatibleReason } : {}),
      serviceProtocolVersion: this.protocolVersion,
      serviceBuildVersion: this.buildVersion,
      observedTasks: counts.observedTasks,
      activeTasks: counts.activeTasks,
      pendingEvents: counts.pendingEvents,
      draining: true,
    });
  }

  private assertCliClient(session: ConnectionSession): void {
    if (session.hello?.clientType !== "cli") {
      throw new WaitServiceError("SERVICE_FORBIDDEN", "Only CLI clients may use task operations");
    }
  }

  private serializeServiceError(error: unknown): WaitServiceRequestError {
    if (error instanceof WaitServiceError) {
      return {
        code: error.code,
        message: error.message,
        ...(error.details && Object.keys(error.details).length > 0 ? { details: error.details } : {}),
      };
    }
    if (error instanceof CompletionEventStoreError) {
      return { code: error.code, message: error.message };
    }
    if (error instanceof Error && (error as { name?: string }).name === "TransferStateWriteError") {
      const fault = error as Error & { code?: string; toJSON?: () => Record<string, unknown> };
      const json = typeof fault.toJSON === "function" ? fault.toJSON() : {};
      return {
        code: fault.code ?? "TRANSFER_STATE_WRITE_FAILED",
        message: fault.message,
        details: { ...json, retriable: true, phase: "transfer-state" },
      };
    }
    if (error instanceof RemoteAgentError || error instanceof ToolError) {
      const details: Record<string, unknown> = {};
      if (error instanceof RemoteAgentError) {
        const withJob = error as RemoteAgentError & { jobId?: unknown; transferId?: unknown; retriable?: unknown; cause?: unknown };
        if (typeof withJob.jobId === "string" && withJob.jobId) details.jobId = withJob.jobId;
        if (typeof withJob.transferId === "string" && withJob.transferId) details.transferId = withJob.transferId;
        if (withJob.retriable === true) details.retriable = true;
        const causeCode = (withJob.cause as { code?: unknown } | undefined)?.code;
        if (typeof causeCode === "string" && causeCode) details.causeCode = causeCode;
        const causeMessage = (withJob.cause as { message?: unknown } | undefined)?.message;
        if (typeof causeMessage === "string" && causeMessage) details.causeMessage = causeMessage.slice(0, 500);
      }
      return {
        code: error.code,
        message: error.message,
        ...(Object.keys(details).length > 0 ? { details } : {}),
      };
    }
    if (error instanceof Error) {
      const fault = error as Error & { code?: unknown; transferId?: unknown; retriable?: unknown };
      const details: Record<string, unknown> = {};
      if (typeof fault.transferId === "string" && fault.transferId) details.transferId = fault.transferId;
      if (fault.retriable === true) details.retriable = true;
      if (typeof fault.code === "string" && fault.code) {
        return {
          code: fault.code,
          message: fault.message,
          ...(Object.keys(details).length > 0 ? { details } : {}),
        };
      }
      return {
        code: "SERVICE_INTERNAL_ERROR",
        message: fault.message || "Unexpected service error",
        ...(Object.keys(details).length > 0 ? { details } : {}),
      };
    }
    return {
      code: "SERVICE_INTERNAL_ERROR",
      message: "Unexpected service error",
    };
  }

  private async authorizeTaskScope(
    session: ConnectionSession,
    scope: WaitServiceScope,
    method: string,
  ): Promise<void> {
    if (!this.authorizeScope) return;
    try {
      await this.authorizeScope(session.hello!, scope, method);
    } catch (error) {
      throw new WaitServiceError(
        error instanceof WaitServiceError ? error.code : "SERVICE_FORBIDDEN",
        error instanceof Error ? error.message : "Request scope is not authorized",
      );
    }
  }

  private async validateRegistrationOwnership(registration: TaskObservationRegistration): Promise<TaskOperationRuntime> {
    const runtime = await this.runtimeForTask(registration.profilePath);
    const config = runtime.config;
    const profileBinding = config.bindingName ?? config.workspaceId;
    const registrationBinding = registration.bindingName ?? registration.workspaceId;
    if (config.workspaceId !== registration.workspaceId || profileBinding !== registrationBinding) {
      throw new WaitServiceError(
        "TASK_SCOPE_MISMATCH",
        "Task observation registration does not match the binding profile scope",
      );
    }
    let record: TaskRecord;
    try {
      record = await runtime.tasks.record(registration.jobId);
    } catch (error) {
      if (error instanceof WaitServiceError || error instanceof RemoteAgentError) throw error;
      const message = error instanceof Error ? error.message : String(error);
      throw new WaitServiceError(
        "SERVICE_OBSERVATION_FAILED",
        `Could not read the task record for ownership validation: ${message}`,
      );
    }
    // TaskService records the binding identity (WorkspaceConfig.identity) as
    // their local workspace ownership key, not the profile workspaceId.
    if (record.workspaceId !== runtime.config.identity || record.sessionId !== registration.sessionId
      || !sameOrigin(record.origin, registration.origin) || !await originMatchesBinding(record.origin, config)) {
      throw new WaitServiceError(
        "TASK_SCOPE_MISMATCH",
        "Task observation registration does not match the task record owner",
      );
    }
    return runtime;
  }

  /** Hourly maintenance rides along with service-hosted CLI operations; it
   * must never block or fail the requested task/transfer action. */
  private async runMaintenance(runtime: { maintain?(): Promise<unknown> }): Promise<void> {
    if (typeof runtime.maintain !== "function") return;
    try {
      await runtime.maintain();
    } catch {
      // A maintenance failure is already recorded by MaintenanceService when
      // applicable; the requested operation continues regardless.
    }
  }

  private async maintainForCli(
    session: ConnectionSession,
    runtime: { maintain?(): Promise<unknown> },
  ): Promise<void> {
    if (session.hello?.clientType !== "cli") return;
    await this.runMaintenance(runtime);
  }

  private async runtimeForTask(profilePath: string): Promise<TaskOperationRuntime> {
    try {
      return await this.runtimeCache.get(profilePath);
    } catch (error) {
      if (error instanceof WaitServiceError) throw error;
      if (error instanceof RemoteAgentError && error.code === "INVALID_CONFIG") throw error;
      const message = error instanceof Error ? error.message : String(error);
      throw new WaitServiceError("INVALID_CONFIG", `Could not load binding profile: ${message}`);
    }
  }

  private async loadTaskRecord(
    runtime: TaskOperationRuntime,
    sessionId: string,
    jobId: string,
    origin?: TaskOrigin,
  ): Promise<TaskRecord> {
    const record = await runtime.tasks.record(jobId);
    if (record.sessionId !== sessionId || !sameOrigin(record.origin, origin)
      || !await originMatchesBinding(origin, runtime.config)) {
      throw new RemoteAgentError("TASK_SCOPE_MISMATCH", "Task belongs to another session");
    }
    return record;
  }

  private async writeAndObserveRegistration(
    runtime: TaskOperationRuntime,
    profilePath: string,
    record: TaskRecord,
    sessionId: string,
    intent: string,
  ): Promise<WaitServiceRegisterTaskResult> {
    const registration = createTaskObservationRegistration({
      profilePath,
      workspaceId: runtime.config.workspaceId,
      ...(runtime.config.bindingName !== undefined ? { bindingName: runtime.config.bindingName } : {}),
      sessionId,
      origin: record.origin,
      jobId: record.jobId,
      intent,
      createdAt: record.createdAt,
    });
    this.observer.assertRegistrationCompatible(registration);
    try {
      await writeTaskObservationRegistration(registration, { stateDir: this.paths.stateDir });
    } catch (error) {
      if (error instanceof WaitServiceError && error.code === "SERVICE_REGISTRATION_CONFLICT") throw error;
      throw new WaitServiceError(
        "SERVICE_INBOX_WRITE_FAILED",
        `Could not write task observation registration: ${error instanceof Error ? error.message : String(error)}`,
        { jobId: record.jobId },
      );
    }
    try {
      return await this.observer.registerObservation(registration);
    } catch (error) {
      if (error instanceof WaitServiceError) {
        throw new WaitServiceError(error.code, error.message, { ...(error.details ?? {}), jobId: record.jobId });
      }
      throw new WaitServiceError(
        "SERVICE_OBSERVATION_FAILED",
        `Could not register task observation: ${error instanceof Error ? error.message : String(error)}`,
        { jobId: record.jobId },
      );
    }
  }

  /**
   * Ensure a task selected by CLI wait is observed. Existing registrations are
   * reused unchanged so an MCP-started task keeps its original intent; existing
   * completion events mean observation already completed.
   */
  private async ensureTaskObservation(
    runtime: TaskOperationRuntime,
    profilePath: string,
    record: TaskRecord,
    sessionId: string,
    intent: string,
  ): Promise<WaitServiceRegisterTaskResult | undefined> {
    const workspaceId = runtime.config.workspaceId;
    const inbox = await readTaskObservations({ stateDir: this.paths.stateDir });
    const existing = inbox.registrations.find(registration => (
      registration.workspaceId === workspaceId && registration.jobId === record.jobId
    ));
    if (existing) {
      if (existing.sessionId !== sessionId || !sameOrigin(existing.origin, record.origin)) {
        throw new RemoteAgentError("TASK_SCOPE_MISMATCH", "Task observation belongs to another session");
      }
      try {
        return await this.observer.registerObservation(existing);
      } catch (error) {
        if (error instanceof WaitServiceError) {
          throw new WaitServiceError(error.code, error.message, { ...(error.details ?? {}), jobId: record.jobId });
        }
        throw new WaitServiceError(
          "SERVICE_OBSERVATION_FAILED",
          `Could not register task observation: ${error instanceof Error ? error.message : String(error)}`,
          { jobId: record.jobId },
        );
      }
    }
    const ledger = await readCompletionEvents({ stateDir: this.paths.stateDir });
    const existingEvent = ledger.events.find(event => (
      event.workspaceId === workspaceId && event.jobId === record.jobId && event.sessionId === sessionId && sameOrigin(event.origin, record.origin)
    ));
    if (existingEvent) return undefined;
    return this.writeAndObserveRegistration(runtime, profilePath, record, sessionId, intent);
  }

  private async startTaskOperation(
    session: ConnectionSession,
    params: WaitServiceStartTaskParams,
  ): Promise<WaitServiceStartTaskResult> {
    const runtime = await this.runtimeForTask(params.profilePath);
    const profilePath = runtime.config.profilePath;
    const binding = runtime.config.bindingName ?? runtime.config.workspaceId;
    if (!await originMatchesBinding(params.origin, runtime.config)) {
      throw new RemoteAgentError("TASK_SCOPE_MISMATCH", "Task origin does not match the binding");
    }
    await this.authorizeTaskScope(session, {
      workspaceId: runtime.config.workspaceId,
      binding,
      sessionId: params.sessionId,
      ...(params.origin && { origin: params.origin }),
    }, "startTask");
    const request: TaskRequest = {
      // A CLI task on a mixed-host profile has no authenticated ZCode origin.
      ...(params.origin ? { origin: params.origin, wakeEligible: params.origin.host === "zcode" }
        : runtime.config.clients.some(client => client !== "zcode") ? { wakeEligible: false } : {}),
      sessionId: params.sessionId,
      command: params.command,
      cwd: params.cwd !== undefined
        ? posix.resolve(runtime.config.remoteRoot, params.cwd)
        : runtime.config.remoteRoot,
      env: params.env ?? {},
      ...(params.executionTimeoutMs !== undefined ? { executionTimeoutMs: params.executionTimeoutMs } : {}),
      ...(params.maxOutputBytes !== undefined ? { maxOutputBytes: params.maxOutputBytes } : {}),
    };
    const record = await (runtime.start ? runtime.start(request) : runtime.tasks.start(request))
      .catch(error => observeUnconfirmedStart(error, runtime.config, params.sessionId,
        params.intent ?? DEFAULT_TASK_INTENT, { stateDir: this.paths.stateDir }, params.origin));
    const intent = params.intent ?? DEFAULT_TASK_INTENT;
    const observation = await this.writeAndObserveRegistration(runtime, profilePath, record, params.sessionId, intent);
    // A maintenance pass may take longer than the entire CLI response budget.
    // Track its lifetime for graceful shutdown, without holding the jobId back.
    this.inFlight++;
    void this.runMaintenance(runtime).finally(() => {
      this.inFlight--;
      this.notifyInFlight();
    });
    this.notifyWorkChanged();
    return {
      jobId: record.jobId,
      workspaceId: runtime.config.workspaceId,
      binding,
      sessionId: params.sessionId,
      createdAt: record.createdAt,
      intent,
      observation,
    };
  }

  private async taskOperation(
    session: ConnectionSession,
    method: "taskStatus" | "taskCancel" | "taskAck",
    ref: WaitServiceTaskRefParams,
  ): Promise<RemoteTask | WaitServiceTaskAckResult> {
    const runtime = await this.runtimeForTask(ref.profilePath);
    const record = await this.loadTaskRecord(runtime, ref.sessionId, ref.jobId, ref.origin);
    await this.authorizeTaskScope(session, {
      workspaceId: runtime.config.workspaceId,
      binding: runtime.config.bindingName ?? runtime.config.workspaceId,
      sessionId: record.sessionId,
      ...(record.origin && { origin: record.origin }),
    }, method);
    await this.runMaintenance(runtime);
    if (method === "taskStatus") return runtime.tasks.status(ref.jobId);
    if (method === "taskCancel") return runtime.tasks.cancel(ref.jobId);
    await runtime.tasks.acknowledge(ref.jobId, ref.sessionId, undefined, ref.origin);
    try {
      await this.observer.reconcileTaskAcknowledgement(runtime.config.workspaceId, ref.jobId, ref.sessionId, ref.origin);
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : String(error);
    }
    return { acknowledged: true, jobId: ref.jobId };
  }

  private async waitTaskOperation(
    session: ConnectionSession,
    params: WaitServiceWaitTaskParams,
    signal: AbortSignal,
  ): Promise<WaitServiceWaitTaskResult> {
    const abortIfNeeded = () => {
      if (signal.aborted) throw signal.reason instanceof Error
        ? signal.reason
        : new WaitServiceError("SERVICE_STOPPING", "Task wait was aborted");
    };
    abortIfNeeded();
    const runtime = await this.runtimeForTask(params.profilePath);
    abortIfNeeded();
    const profilePath = runtime.config.profilePath;
    const record = await this.loadTaskRecord(runtime, params.sessionId, params.jobId, params.origin);
    abortIfNeeded();
    await this.authorizeTaskScope(session, {
      workspaceId: runtime.config.workspaceId,
      binding: runtime.config.bindingName ?? runtime.config.workspaceId,
      sessionId: record.sessionId,
      ...(record.origin && { origin: record.origin }),
    }, "waitTask");
    await this.runMaintenance(runtime);
    const intent = params.intent ?? DEFAULT_TASK_INTENT;
    await this.ensureTaskObservation(runtime, profilePath, record, params.sessionId, intent);
    abortIfNeeded();
    const stdoutParts: Buffer[] = [];
    const stderrParts: Buffer[] = [];
    let displayed = 0;
    const result = await runtime.tasks.wait(params.jobId, {
      ...(params.waitTimeoutMs !== undefined ? { waitTimeoutMs: params.waitTimeoutMs } : {}),
      displayBytes: MAX_TASK_DISPLAY_BYTES,
      signal,
      onOutput(stream, data) {
        const allowed = data.subarray(0, Math.max(0, MAX_TASK_DISPLAY_BYTES - displayed));
        displayed += allowed.length;
        if (allowed.length === 0) return;
        (stream === "stdout" ? stdoutParts : stderrParts).push(Buffer.from(allowed));
      },
    });
    const omitted = Math.max(0, result.stdoutOffset + result.stderrOffset - displayed);
    return {
      task: result.task,
      timedOut: result.timedOut,
      stdoutOffset: result.stdoutOffset,
      stderrOffset: result.stderrOffset,
      stdout: Buffer.concat(stdoutParts).toString("base64"),
      stderr: Buffer.concat(stderrParts).toString("base64"),
      omitted,
      displayedBytes: displayed,
      maxDisplayBytes: MAX_TASK_DISPLAY_BYTES,
    };
  }

  private isTransferMethod(method: string): method is WaitServiceTransferMethod {
    return (WAIT_SERVICE_TRANSFER_METHODS as readonly string[]).includes(method);
  }

  private transferPermissionError(
    hello: WaitServiceHello | undefined,
    method: WaitServiceTransferMethod,
    params: ValidWaitServiceParams,
  ): WaitServiceRequestError | null {
    const clientType = hello?.clientType;
    if (clientType !== "cli" && clientType !== "mcp") {
      return { code: "SERVICE_FORBIDDEN", message: "Only CLI and MCP clients may use transfer operations" };
    }
    if (clientType === "mcp") {
      if (method === "transferWait") {
        return { code: "SERVICE_FORBIDDEN", message: "Only CLI clients may wait for transfer completion" };
      }
      if (method === "transferStart" && params.transferStart?.background === false) {
        return { code: "SERVICE_FORBIDDEN", message: "MCP clients may only start background transfers" };
      }
    }
    return null;
  }

  private async transferRuntime(
    session: ConnectionSession,
    params: WaitServiceTransferStartParams | WaitServiceTransferRefParams,
    method: WaitServiceTransferMethod,
  ): Promise<TransferOperationRuntime> {
    const { profilePath, sessionId, origin } = params;
    const runtime = await this.transferManager.runtimeFor(profilePath, origin);
    await this.authorizeTaskScope(session, {
      workspaceId: runtime.config.workspaceId,
      binding: runtime.config.bindingName ?? runtime.config.workspaceId,
      sessionId,
      ...(origin && { origin }),
    }, method);
    return runtime;
  }

  private transferRequest(
    params: WaitServiceTransferStartParams,
  ): UploadRequest & DownloadRequest {
    return {
      localPath: params.localPath,
      path: params.path,
      ...(params.create !== undefined ? { create: params.create } : {}),
      ...(params.overwrite !== undefined ? { overwrite: params.overwrite } : {}),
      ...(params.expectedVersion !== undefined ? { expectedVersion: params.expectedVersion } : {}),
      ...(params.chunkSize !== undefined ? { chunkSize: params.chunkSize } : {}),
      ...(params.budgetMs !== undefined ? { budgetMs: params.budgetMs } : {}),
    };
  }

  private async transferStartOperation(
    session: ConnectionSession,
    params: WaitServiceTransferStartParams,
    signal: AbortSignal,
  ): Promise<TransferOutcome> {
    if (this.versionDrainRequested || this.draining) {
      throw this.versionBusyError(
        "The shared wait service is draining for a version switch and is not accepting new transfer starts",
      );
    }
    const runtime = await this.transferRuntime(session, params, "transferStart");
    await this.maintainForCli(session, runtime);
    const background = params.background ?? session.hello?.clientType === "mcp";
    const request = this.transferRequest(params);
    let outcome: TransferOutcome;
    if (background) {
      outcome = await runtime.transfers.start(params.sessionId, params.direction, request);
      await this.transferManager.registerRecord(runtime, params.sessionId, outcome.transferId);
    } else {
      try {
        outcome = params.direction === "upload"
          ? await runtime.transfers.upload(params.sessionId, request, undefined, { signal })
          : await runtime.transfers.download(params.sessionId, request, undefined, { signal });
      } catch (error) {
        const transferId = (error as { transferId?: unknown } | undefined)?.transferId;
        if (typeof transferId === "string" && transferId) {
          await this.transferManager.registerRecord(runtime, params.sessionId, transferId);
        }
        throw error;
      }
      await this.transferManager.registerRecord(runtime, params.sessionId, outcome.transferId);
    }
    this.notifyWorkChanged();
    return outcome;
  }

  private async transferWaitOperation(
    session: ConnectionSession,
    params: WaitServiceTransferWaitParams,
    signal: AbortSignal,
  ): Promise<WaitServiceTransferWaitResult> {
    const runtime = await this.transferRuntime(session, params, "transferWait");
    await this.maintainForCli(session, runtime);
    await this.transferManager.registerRecord(runtime, params.sessionId, params.transferId);
    const waited = await driveTransfer(runtime.transfers, params.sessionId, params.transferId, {
      handoffError: () => this.versionDrainRequested
        ? this.versionBusyError("Service draining; resume the same transferId on the replacement service")
        : undefined,
      ...(params.budgetMs !== undefined ? { budgetMs: params.budgetMs } : {}),
      ...(params.waitTimeoutMs !== undefined ? { waitTimeoutMs: params.waitTimeoutMs } : {}),
      signal,
    });
    return {
      timedOut: waited.timedOut,
      ...(waited.outcome ? { outcome: waited.outcome } : {}),
    };
  }

  private async transferStatusOperation(
    session: ConnectionSession,
    params: WaitServiceTransferRefParams,
  ): Promise<Record<string, unknown> & TransferOutcome> {
    const runtime = await this.transferRuntime(session, params, "transferStatus");
    await this.maintainForCli(session, runtime);
    await this.transferManager.registerRecord(runtime, params.sessionId, params.transferId);
    return runtime.transfers.status(params.sessionId, params.transferId);
  }

  private async transferResumeOperation(
    session: ConnectionSession,
    params: WaitServiceTransferResumeParams,
    signal: AbortSignal,
  ): Promise<TransferOutcome> {
    const runtime = await this.transferRuntime(session, params, "transferResume");
    await this.maintainForCli(session, runtime);
    await this.transferManager.registerRecord(runtime, params.sessionId, params.transferId);
    const outcome = await runtime.transfers.resume(
      params.sessionId,
      params.transferId,
      params.budgetMs,
      false,
      { signal },
    );
    this.notifyWorkChanged();
    return outcome;
  }

  private async transferCancelOperation(
    session: ConnectionSession,
    params: WaitServiceTransferRefParams,
  ): Promise<TransferOutcome> {
    const runtime = await this.transferRuntime(session, params, "transferCancel");
    await this.maintainForCli(session, runtime);
    await this.transferManager.registerRecord(runtime, params.sessionId, params.transferId);
    const outcome = await runtime.transfers.cancel(params.sessionId, params.transferId);
    this.notifyWorkChanged();
    return outcome;
  }

  private async transferAckOperation(
    session: ConnectionSession,
    params: WaitServiceTransferRefParams,
  ): Promise<{ acknowledged: boolean; transferId: string; state: string }> {
    const runtime = await this.transferRuntime(session, params, "transferAck");
    await this.maintainForCli(session, runtime);
    const result = await runtime.transfers.acknowledge(params.sessionId, params.transferId);
    await this.transferManager.clearRegistration(params.transferId);
    this.notifyWorkChanged();
    return result;
  }

  private async transferRegisterOperation(
    session: ConnectionSession,
    params: WaitServiceTransferRegisterParams,
  ): Promise<WaitServiceTransferRegisterResult> {
    if (this.versionDrainRequested || this.draining) {
      throw this.versionBusyError(
        "The shared wait service is draining for a version switch and is not accepting new transfer drivers",
      );
    }
    const runtime = await this.transferRuntime(session, params, "transferRegister");
    // Check ownership even if another driver already owns the execution slot.
    await runtime.transfers.recordSummary(params.sessionId, params.transferId);
    await this.transferManager.registerRecord(runtime, params.sessionId, params.transferId);
    const started = await this.transferManager.ensureDriver({
      profilePath: runtime.config.profilePath,
      sessionId: params.sessionId,
      origin: params.origin,
      transferId: params.transferId,
      ...(params.cancel !== undefined ? { cancel: params.cancel } : {}),
    });
    let state: string | undefined;
    let driverRunning = false;
    try {
      const summary = await runtime.transfers.recordSummary(params.sessionId, params.transferId);
      state = summary.state;
      const plan = await runtime.transfers.driverPlan(params.sessionId, params.transferId);
      driverRunning = plan.running;
    } catch {
      // Best-effort observation for the response; the transfer itself was handled above.
    }
    return {
      registered: true,
      transferId: params.transferId,
      started,
      driverRunning,
      ...(state !== undefined ? { state } : {}),
    };
  }

  private async runTransferOperation(
    session: ConnectionSession,
    method: WaitServiceTransferMethod,
    params: ValidWaitServiceParams,
    signal: AbortSignal,
  ): Promise<unknown> {
    if (method === "transferStart") return this.transferStartOperation(session, params.transferStart!, signal);
    if (method === "transferWait") return this.transferWaitOperation(session, params.transferWait!, signal);
    if (method === "transferStatus") return this.transferStatusOperation(session, params.transferRef!);
    if (method === "transferResume") return this.transferResumeOperation(session, params.transferResume!, signal);
    if (method === "transferCancel") return this.transferCancelOperation(session, params.transferRef!);
    if (method === "transferAck") return this.transferAckOperation(session, params.transferRef!);
    return this.transferRegisterOperation(session, params.transferRegister!);
  }

  private startTransferRequest(
    session: ConnectionSession,
    id: string | number,
    method: WaitServiceTransferMethod,
    params: ValidWaitServiceParams,
  ): void {
    const controller = new AbortController();
    let resolveCompletion!: () => void;
    const completion = new Promise<void>(resolve => { resolveCompletion = resolve; });
    const waiter: WaitTaskWaiter = { session, controller, completion, kind: "transfer" };
    this.waiters.add(waiter);
    this.transferManager.beginRequest();
    this.notifyWorkChanged();
    void (async () => {
      try {
        const result = await this.runTransferOperation(session, method, params, controller.signal);
        if (!session.closed && !session.socket.destroyed) {
          await this.writeMessage(session.socket, { type: "response", id, ok: true, result });
        }
      } catch (error) {
        if (session.closed || session.socket.destroyed) return;
        const effective = controller.signal.aborted && controller.signal.reason instanceof WaitServiceError
          ? controller.signal.reason
          : error;
        const responseError = this.serializeServiceError(effective);
        const transferId = typeof (effective as { transferId?: unknown } | undefined)?.transferId === "string"
          ? (effective as { transferId: string }).transferId
          : undefined;
        const details = {
          ...(responseError.details ?? {}),
          ...(transferId && !responseError.details?.transferId ? { transferId } : {}),
        };
        await this.writeErrorResponse(session.socket, id, {
          ...responseError,
          ...(Object.keys(details).length > 0 ? { details } : {}),
        });
      } finally {
        this.waiters.delete(waiter);
        resolveCompletion();
        this.transferManager.endRequest();
        this.notifyWorkChanged();
      }
    })();
  }

  private startWaitTaskRequest(
    session: ConnectionSession,
    id: string | number,
    params: WaitServiceWaitTaskParams,
  ): void {
    const controller = new AbortController();
    let resolveCompletion!: () => void;
    const completion = new Promise<void>(resolve => { resolveCompletion = resolve; });
    const waiter: WaitTaskWaiter = { session, controller, completion };
    this.waiters.add(waiter);
    this.notifyWorkChanged();
    void (async () => {
      try {
        const result = await this.waitTaskOperation(session, params, controller.signal);
        if (!session.closed && !session.socket.destroyed) {
          await this.writeMessage(session.socket, { type: "response", id, ok: true, result });
        }
      } catch (error) {
        if (session.closed || session.socket.destroyed) return;
        const effective = controller.signal.aborted && controller.signal.reason instanceof WaitServiceError
          ? controller.signal.reason
          : error;
        const responseError = this.serializeServiceError(effective);
        const jobId = typeof (effective as { jobId?: unknown } | undefined)?.jobId === "string"
          ? (effective as { jobId: string }).jobId
          : undefined;
        const details = { ...(responseError.details ?? {}), ...(jobId && !responseError.details?.jobId ? { jobId } : {}) };
        await this.writeErrorResponse(session.socket, id, {
          ...responseError,
          ...(Object.keys(details).length > 0 ? { details } : {}),
        });
      } finally {
        this.waiters.delete(waiter);
        resolveCompletion();
        this.notifyWorkChanged();
      }
    })();
  }

  private abortWaitersForSession(session: ConnectionSession, reason: WaitServiceError): void {
    for (const waiter of this.waiters) {
      if (waiter.session === session && !waiter.controller.signal.aborted) {
        waiter.controller.abort(reason);
      }
    }
  }

  private async abortAllWaiters(reason: WaitServiceError, timeoutMs = 1000): Promise<void> {
    const waiters = [...this.waiters];
    if (waiters.length === 0) return;
    for (const waiter of waiters) {
      if (!waiter.controller.signal.aborted) waiter.controller.abort(reason);
    }
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      Promise.allSettled(waiters.map(waiter => waiter.completion)),
      new Promise<void>(resolve => {
        timer = setTimeout(resolve, timeoutMs);
        timer.unref?.();
      }),
    ]);
    if (timer) clearTimeout(timer);
  }

  private deliveryOptions(now: number = this.clock.now()): DeliveryPolicyOptions {
    return {
      stateDir: this.paths.stateDir,
      ledgerIndex: this.observer.ledgerIndex,
      now,
      deliveryWindowMs: this.deliveryPolicy.deliveryWindowMs,
      consumeTimeoutMs: this.observer.consumeTimeoutMs,
      maxAttempts: this.deliveryPolicy.maxAttempts,
      retryBaseMs: this.deliveryPolicy.retryBaseMs,
      retryMaxMs: this.deliveryPolicy.retryMaxMs,
    };
  }

  private expireReservations(): void {
    const now = this.clock.now();
    for (const [id, reservation] of this.wakeReservations) {
      if (reservation.connection.closed || reservation.expires <= now) this.wakeReservations.delete(id);
    }
  }

  private async handleListDeliverableEvents(session: ConnectionSession): Promise<WaitServiceDeliverableEventsResult> {
    const { events: pending, watches: all } = await listWakeWork(this.deliveryOptions());
    this.expireReservations();
    const startWatch = session.watchOffset ?? 0;
    const watches = Array.from({ length: Math.min(4, all.length) }, (_, i) => all[(startWatch + i) % all.length]);
    session.watchOffset = all.length ? (startWatch + watches.length) % all.length : 0;
    const start = session.nextDeliveryId ? Math.max(0, pending.findIndex(e => e.eventId === session.nextDeliveryId)) : 0;
    session.nextDeliveryId = undefined;
    const events: WaitServiceDeliverableEventsResult["events"] = [];
    // Leave room for the JSON envelope and a fully escaped 128-character request ID.
    let remaining = WAIT_SERVICE_MAX_LINE_BYTES - 1024 - Buffer.byteLength(JSON.stringify(watches));
    for (let i = 0; i < pending.length; i++) {
      const event = pending[(start + i) % pending.length];
      if (this.wakeReservations.has(event.sessionId)) continue;
      const summary = summarizeCompletionEvent(event);
      const bytes = Buffer.byteLength(JSON.stringify(summary)) + 1;
      if (bytes > remaining) {
        session.nextDeliveryId = event.eventId;
        break;
      }
      events.push(summary);
      remaining -= bytes;
    }
    return { events, watches };
  }

  private async handleBeginDelivery(
    session: ConnectionSession,
    claim: WaitServiceDeliveryClaimParams,
  ): Promise<WaitServiceDeliveryClaimResult> {
    this.expireReservations();
    const { sessionId, requestId, eventIds: ids, phase } = claim;
    const current = this.wakeReservations.get(sessionId);
    if (phase === "send") {
      if (!current || current.connection !== session || current.claim.requestId !== requestId
        || ids.length !== current.claim.eventIds.length || ids.some((id, i) => current.claim.eventIds[i] !== id)) {
        throw new WaitServiceError("EVENT_NOT_DELIVERABLE", "Wake reservation expired or mismatched");
      }
      this.wakeReservations.delete(sessionId);
    } else if (current) {
      throw new WaitServiceError("EVENT_NOT_DELIVERABLE", "Wake already reserved");
    }
    if (phase === "reserve") {
      // No attempt is durable yet. A slow preflight, disconnect or service
      // restart can safely abandon it. Final authorization rechecks the store.
      const { events } = await listWakeWork(this.deliveryOptions());
      const available = new Set(events.filter(e => e.sessionId === sessionId).map(e => e.eventId));
      this.expireReservations();
      if (session.closed || session.socket.destroyed || this.wakeReservations.has(sessionId)
        || ids.some(id => !available.has(id))) {
        throw new WaitServiceError("EVENT_NOT_DELIVERABLE", "Wake no longer available");
      }
      this.wakeReservations.set(sessionId, { connection: session, claim, expires: this.clock.now() + 10000 });
      return { requestId, sessionId, eventIds: ids };
    }
    await this.observer.syncClaimAcknowledgements(claim.sessionId, claim.eventIds);
    const claimed = await claimCompletionEventDeliveries(claim, this.deliveryOptions());
    this.touchActivity();
    const eventIds = claimed.map(event => event.eventId);
    if (session.closed || session.socket.destroyed) {
      // The connection dropped while the attempt was being persisted; reconcile immediately
      // so the ledger records an unreported attempt instead of an invisible in-flight claim.
      await this.reconcileDeliveryAttempts(
        eventIds,
        "Extension connection closed before the delivery result was reported; recovery required",
      );
    } else {
      for (const eventId of eventIds) {
        this.deliveryOwners.set(eventId, { connection: session, requestId: claim.requestId });
      }
    }
    await this.observer.reloadLedger();
    this.notifyWorkChanged();
    return { requestId: claim.requestId, sessionId: claim.sessionId, eventIds };
  }

  private async handleReportDelivery(
    session: ConnectionSession,
    report: WaitServiceDeliveryReportParams,
  ): Promise<WaitServiceDeliveryReportResult> {
    for (const owner of this.deliveryOwners.values()) {
      if (owner.requestId !== report.requestId) continue;
      if (owner.connection !== session) {
        throw new WaitServiceError(
          "SERVICE_FORBIDDEN",
          "A delivery report may only be sent by the extension connection that claimed the attempt",
        );
      }
    }
    const result = await reportCompletionEventDelivery(report, this.deliveryOptions());
    this.touchActivity();
    for (const eventId of result.eventIds) {
      const owner = this.deliveryOwners.get(eventId);
      if (owner && owner.requestId === report.requestId) this.deliveryOwners.delete(eventId);
    }
    await this.observer.reloadLedger();
    this.notifyWorkChanged();
    return {
      requestId: report.requestId,
      sessionId: report.sessionId,
      matched: result.matched,
      updated: result.updated,
    };
  }

  private async reconcileDeliveryAttempts(eventIds: string[] | undefined, reason: string): Promise<void> {
    const reconciled = await markCompletionEventAttemptsUnknown(eventIds, reason, this.deliveryOptions());
    if (reconciled.updated > 0) await this.observer.reloadLedger();
    this.notifyWorkChanged();
  }

  private async releaseDeliveryOwners(session: ConnectionSession): Promise<void> {
    this.expireReservations();
    const eventIds: string[] = [];
    for (const [eventId, owner] of this.deliveryOwners) {
      if (owner.connection === session) {
        eventIds.push(eventId);
        this.deliveryOwners.delete(eventId);
      }
    }
    if (eventIds.length === 0) return;
    try {
      await this.reconcileDeliveryAttempts(
        eventIds,
        "Extension connection closed before the delivery result was reported; recovery required",
      );
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : String(error);
    }
  }

  private async handleStopRequest(session: ConnectionSession, id: string | number, params: WaitServiceStopParams): Promise<void> {
    if (session.hello?.clientType !== "cli") {
      await this.writeErrorResponse(session.socket, id, {
        code: "SERVICE_FORBIDDEN",
        message: "Only CLI clients may stop the shared wait service",
      });
      return;
    }
    if (this.state !== "running" && !(this.state === "stopping" && params.force)) {
      await this.writeErrorResponse(session.socket, id, {
        code: "SERVICE_STOPPING",
        message: "The shared wait service is not running",
      });
      return;
    }
    this.state = "stopping";
    const force = params.force === true;
    const drain = params.drain === true;
    if (drain && !force) this.draining = true;
    await this.writeMessage(session.socket, {
      type: "response",
      id,
      ok: true,
      result: { stopped: true, force, drain },
    });
    setImmediate(() => {
      void this.beginShutdown({ force, drain, timeoutMs: params.timeoutMs });
    });
  }

  private notifyInFlight(): void {
    if (this.inFlight > 0) return;
    const waiters = this.inFlightWaiters.splice(0);
    for (const waiter of waiters) waiter();
  }

  private waitForInFlight(): Promise<void> {
    if (this.inFlight === 0) return Promise.resolve();
    return new Promise(resolveWait => this.inFlightWaiters.push(resolveWait));
  }

  private async waitForWorkloadIdle(timeoutMs?: number): Promise<void> {
    if (!this.hasActiveWork()) return;
    const deadline = timeoutMs === undefined ? Infinity : Date.now() + timeoutMs;
    while (!this.forceRequested && this.hasActiveWork()) {
      if (Date.now() >= deadline) return;
      await delay(25);
    }
  }

  async stop(options: { force?: boolean; drain?: boolean; timeoutMs?: number } = {}): Promise<void> {
    if (this.state === "idle") {
      this.state = "stopped";
      this.ready.reject(new WaitServiceError("SERVICE_INVALID_STATE", "The shared wait service was stopped before starting"));
      this.ready.promise.catch(() => undefined);
      this.closed.resolve();
      return this.closed.promise;
    }
    if (this.state === "stopped") return this.closed.promise;
    await this.beginShutdown({
      force: options.force === true,
      drain: options.drain === true,
      timeoutMs: options.timeoutMs,
    });
    return this.closed.promise;
  }

  private beginShutdown(options: { force: boolean; drain?: boolean; timeoutMs?: number }): Promise<void> {
    if (options.force) {
      this.forceRequested = true;
      this.forced.resolve();
    }
    if (this.shutdownPromise) return this.shutdownPromise;
    this.state = "stopping";
    if (options.drain && !options.force) this.draining = true;
    this.clearIdleTimer();
    this.clearHeartbeatTimer();
    this.shutdownPromise = this.runShutdown(options)
      .catch(error => {
        this.lastError = error instanceof Error ? error.message : String(error);
      })
      .finally(() => {
        this.state = "stopped";
        this.ready.promise.catch(() => undefined);
        this.closed.resolve();
      });
    return this.shutdownPromise;
  }

  private clearHeartbeatTimer(): void {
    if (this.heartbeatTimer !== undefined) {
      this.clock.clearTimeout(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
  }

  private async closeEndpointAndRegistry(fast: boolean): Promise<void> {
    let releaseLock: (() => Promise<void>) | undefined;
    try {
      releaseLock = await acquireWaitServiceStartLock(this.paths, { timeoutMs: fast ? 500 : 2000 }).catch(() => undefined);
      this.serverClosePromise = new Promise<void>(resolveClose => {
        try {
          this.server.close(() => resolveClose());
        } catch {
          resolveClose();
        }
      });
      if (this.bound && process.platform !== "win32") {
        await unlinkIfExists(this.paths.endpoint).catch(() => undefined);
      }
      this.bound = false;
      await this.writeQueue.catch(() => undefined);
      await removeWaitServiceRegistryIfOwned(this.paths.registryPath, this.serviceId).catch(() => undefined);
    } finally {
      if (releaseLock) await releaseLock().catch(() => undefined);
    }
  }

  private async runShutdown(options: { force: boolean; drain?: boolean; timeoutMs?: number }): Promise<void> {
    const force = options.force;
    const drain = options.drain === true && !force;
    const stopReason = new WaitServiceError("SERVICE_STOPPING", "The shared wait service is stopping");
    this.transferManager.stopScanning();
    this.observer.stopAcceptingInbox();
    const stopDriversEarly = !drain
      ? this.transferManager.abortDrivers(stopReason, force ? 500 : 1500)
      : Promise.resolve();
    await Promise.all([
      this.abortAllWaiters(stopReason, force ? 500 : 1500),
      stopDriversEarly,
    ]);

    if (!this.forceRequested) {
      await Promise.race([this.waitForInFlight(), this.forced.promise]);
      if (drain) {
        await this.waitForWorkloadIdle(options.timeoutMs);
        this.draining = false;
        await Promise.race([this.waitForInFlight(), this.forced.promise]);
      }
    }
    if (this.forceRequested) {
      if (drain) await this.transferManager.abortDrivers(stopReason, 500);
      await this.closeEndpointAndRegistry(true);
      await this.observer.stop({ force: true }).catch(() => undefined);
      await this.runtimeCache.closeAll().catch(() => undefined);
      await this.transferManager.close().catch(() => undefined);
      for (const socket of this.sockets) socket.destroy();
      await this.awaitServerClosed(500, false);
      return;
    }

    // Graceful/drain shutdown: keep the listener and registry alive while
    // in-flight requests and (for --drain) observed workload settle; the
    // stopping state guard rejects new tasks. Only then release the endpoint
    // and registry so ensure cannot start a concurrent second instance.
    if (drain) await this.transferManager.abortDrivers(stopReason, 1500);
    await this.observer.stop({ force: false, timeoutMs: 500 }).catch(() => undefined);
    await this.runtimeCache.closeAll().catch(() => undefined);
    await this.transferManager.close().catch(() => undefined);
    await this.closeEndpointAndRegistry(false);
    for (const socket of this.sockets) socket.end();
    await this.awaitServerClosed(2000, true);
  }

  private async awaitServerClosed(timeoutMs: number, destroyOnTimeout: boolean): Promise<void> {
    const closePromise = this.serverClosePromise;
    if (!closePromise) return;
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<void>(resolveTimeout => {
      timer = setTimeout(resolveTimeout, timeoutMs);
    });
    await Promise.race([closePromise, timeout]);
    if (timer) clearTimeout(timer);
    if (destroyOnTimeout && this.sockets.size > 0) {
      for (const socket of this.sockets) socket.destroy();
      await Promise.race([closePromise, delay(500)]);
    }
  }

  private errorResponse(id: string | number, error: { code: string; message: string; details?: Record<string, unknown> }) {
    return { type: "response" as const, id, ok: false as const, error };
  }

  private async writeErrorResponse(
    socket: Socket,
    id: string | number,
    error: { code: string; message: string; details?: Record<string, unknown> },
  ): Promise<void> {
    await this.writeMessage(socket, this.errorResponse(id, error));
  }

  /** Frame a single snapshot; subsequent pages never rescan a moving ledger. */
  private async writeList(socket: Socket, id: string | number, result: WaitServiceListResult): Promise<void> {
    const limit = WAIT_SERVICE_MAX_LINE_BYTES / 2;
    let page: WaitServiceListResult = { tasks: [], events: [] };
    let size = 0;
    for (const field of ["tasks", "events", "transfers", "issues"] as const) {
      for (const item of result[field] ?? []) {
        const bytes = Buffer.byteLength(JSON.stringify(item)) + 1;
        if (bytes > limit) throw new WaitServiceError("SERVICE_RESULT_TOO_LARGE", "A service list row exceeds the page limit");
        if (size + bytes > limit) {
          await this.writeMessage(socket, { type: "response", id, ok: true, more: true, result: page });
          page = { tasks: [], events: [] };
          size = 0;
        }
        const rows: unknown[] = page[field] ??= [];
        rows.push(item);
        size += bytes;
      }
    }
    await this.writeMessage(socket, { type: "response", id, ok: true, result: page });
  }

  private writeMessage(socket: Socket, message: unknown): Promise<void> {
    if (socket.destroyed || !socket.writable) return Promise.resolve();
    return new Promise(resolveWrite => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        socket.off("close", done);
        resolveWrite();
      };
      socket.once("close", done);
      try {
        socket.write(encodeWaitServiceLine(message), () => done());
      } catch {
        done();
      }
    });
  }

  private writeAndEnd(socket: Socket, message: unknown): Promise<void> {
    if (socket.destroyed) return Promise.resolve();
    return new Promise(resolveWrite => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        resolveWrite();
      };
      try {
        socket.end(encodeWaitServiceLine(message), () => done());
      } catch {
        done();
      }
    });
  }
}
