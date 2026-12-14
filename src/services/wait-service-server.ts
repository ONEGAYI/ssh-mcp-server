import { chmod, stat } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { randomUUID } from "node:crypto";
import { SERVER_CONFIG } from "../config/server.js";
import {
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
  type WaitServiceScope,
  type WaitServiceStatus,
  type WaitServiceStopParams,
} from "./wait-service-protocol.js";
import { writeTaskObservationRegistration } from "./wait-service-inbox.js";
import { TaskObservationEngine, type TaskObservationOptions } from "./wait-service-observation.js";
import {
  DEFAULT_COMPLETION_EVENT_DELIVERY_WINDOW_MS,
  CompletionEventStoreError,
  summarizeCompletionEvent,
} from "./wait-service-events.js";
import {
  DEFAULT_DELIVERY_RETRY_BASE_MS,
  DEFAULT_DELIVERY_RETRY_MAX_MS,
  DEFAULT_MAX_DELIVERY_ATTEMPTS,
  claimCompletionEventDeliveries,
  listDeliverableCompletionEvents,
  markCompletionEventAttemptsUnknown,
  reportCompletionEventDelivery,
  type DeliveryPolicyOptions,
} from "./wait-service-delivery.js";

export interface WaitServiceWorkload {
  observedTasks(): number;
  activeTasks(): number;
  pendingEvents(): number;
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
  /** #65 wake delivery policy (bounded retries before deferring for recovery). */
  maxDeliveryAttempts?: number;
  deliveryRetryBaseMs?: number;
  deliveryRetryMaxMs?: number;
  createRuntime?: TaskObservationOptions["createRuntime"];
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
  closed: boolean;
}

export class WaitService {
  readonly serviceId = randomUUID();
  readonly paths: WaitServicePaths;
  private readonly idleTimeoutMs: number;
  private readonly heartbeatIntervalMs: number;
  private readonly protocolVersion: number;
  private readonly buildVersion: string;
  private readonly clock: WaitServiceClock;
  private readonly observer: TaskObservationEngine;
  private readonly workload: WaitServiceWorkload;
  private readonly authorizeScope?: WaitServiceScopeAuthorizer;
  private readonly deliveryPolicy: {
    deliveryWindowMs: number;
    maxAttempts: number;
    retryBaseMs: number;
    retryMaxMs: number;
  };
  private readonly deliveryOwners = new Map<string, { connection: ConnectionSession; requestId: string }>();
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
  private inFlightWaiters: Array<() => void> = [];
  private shutdownPromise?: Promise<void>;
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
    this.protocolVersion = options.protocolVersion ?? 1;
    this.buildVersion = options.buildVersion ?? SERVER_CONFIG.version;
    this.clock = options.clock ?? realClock;
    this.authorizeScope = options.authorizeScope;
    this.observer = new TaskObservationEngine({
      ...(options.pollIntervalMs !== undefined ? { pollIntervalMs: options.pollIntervalMs } : {}),
      ...(options.inboxScanIntervalMs !== undefined ? { inboxScanIntervalMs: options.inboxScanIntervalMs } : {}),
      ...(options.retryBaseMs !== undefined ? { retryBaseMs: options.retryBaseMs } : {}),
      ...(options.retryMaxMs !== undefined ? { retryMaxMs: options.retryMaxMs } : {}),
      ...(options.deliveryWindowMs !== undefined ? { deliveryWindowMs: options.deliveryWindowMs } : {}),
      ...(options.createRuntime !== undefined ? { createRuntime: options.createRuntime } : {}),
      ...options.observation,
      stateDir: this.paths.stateDir,
      clock: this.clock,
      onWorkChanged: () => this.notifyWorkChanged(),
    });
    this.workload = options.workload ?? {
      observedTasks: () => this.observer.observedTasks(),
      activeTasks: () => this.observer.activeTasks(),
      pendingEvents: () => this.observer.pendingEvents(),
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
    return counts.observedTasks > 0 || counts.activeTasks > 0 || counts.pendingEvents > 0;
  }

  getStatus(): WaitServiceStatus {
    const counts = this.counts();
    const issues = this.observer.issues();
    const recent = this.observer.recentError();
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
      issueCount: this.observer.issueCount(),
      connectionUnavailable: this.observer.connectionUnavailableCount(),
      draining: this.draining || this.versionDrainRequested,
      incompatibleSeen: this.incompatibleSeen,
      ...(issues.length > 0 ? { issues } : {}),
      ...recent,
    };
  }

  async list(scope: WaitServiceScope = {}): Promise<WaitServiceListResult> {
    const result = await this.observer.list(scope);
    this.notifyWorkChanged();
    return result;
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
    };
  }

  private async handleConnection(socket: Socket): Promise<void> {
    const session: ConnectionSession = { socket, authenticated: false, closed: false };
    this.sockets.add(socket);
    socket.on("close", () => {
      session.closed = true;
      this.sockets.delete(socket);
      this.clearHandshakeTimer(session);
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
    if (this.state !== "running" || socket.destroyed) {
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
      if (this.state === "running") this.touchActivity();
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
    if (this.state === "stopping" || this.state === "stopped") {
      await this.writeErrorResponse(session.socket, envelope.request.id, {
        code: "SERVICE_STOPPING",
        message: "The shared wait service is stopping",
      });
      return;
    }
    const params = validateWaitServiceParams(envelope.request.method, envelope.request.params);
    if (!params.ok) {
      await this.writeErrorResponse(session.socket, envelope.request.id, params.error);
      return;
    }
    if (envelope.request.method === "stop") {
      await this.handleStopRequest(session, envelope.request.id, params.stop ?? {});
      return;
    }
    this.touchActivity();
    this.inFlight++;
    try {
      let result: unknown;
      if (envelope.request.method === "status") {
        result = this.getStatus();
      } else if (envelope.request.method === "registerTask") {
        if (this.versionDrainRequested || this.draining) {
          const counts = this.counts();
          throw new WaitServiceError(
            "SERVICE_VERSION_BUSY",
            "The shared wait service is draining for a version switch and is not accepting new task registrations",
            {
              ...(this.incompatibleReason ? { reason: this.incompatibleReason } : {}),
              serviceProtocolVersion: this.protocolVersion,
              serviceBuildVersion: this.buildVersion,
              observedTasks: counts.observedTasks,
              activeTasks: counts.activeTasks,
              pendingEvents: counts.pendingEvents,
              draining: true,
            },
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
        try {
          await writeTaskObservationRegistration(registration, { stateDir: this.paths.stateDir });
        } catch (error) {
          throw new WaitServiceError(
            "SERVICE_INBOX_WRITE_FAILED",
            `Could not write task observation registration: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
        result = await this.observer.registerObservation(registration);
        this.notifyWorkChanged();
      } else if (envelope.request.method === "listDeliverableEvents"
        || envelope.request.method === "beginDelivery"
        || envelope.request.method === "reportDelivery") {
        if (session.hello?.clientType !== "extension") {
          throw new WaitServiceError("SERVICE_FORBIDDEN", "Only extension clients may use wake delivery methods");
        }
        if (envelope.request.method === "listDeliverableEvents") {
          result = await this.handleListDeliverableEvents();
        } else if (envelope.request.method === "beginDelivery") {
          result = await this.handleBeginDelivery(session, params.deliveryClaim!);
        } else {
          result = await this.handleReportDelivery(session, params.deliveryReport!);
        }
      } else {
        const scope = params.scope ?? {};
        try {
          if (this.authorizeScope) await this.authorizeScope(session.hello!, scope, envelope.request.method);
        } catch (error) {
          await this.writeErrorResponse(session.socket, envelope.request.id, {
            code: error instanceof WaitServiceError ? error.code : "SERVICE_FORBIDDEN",
            message: error instanceof Error ? error.message : "Request scope is not authorized",
          });
          return;
        }
        result = await this.list(scope);
      }
      await this.writeMessage(session.socket, {
        type: "response",
        id: envelope.request.id,
        ok: true,
        result,
      });
    } catch (error) {
      const details = error instanceof WaitServiceError ? error.details : undefined;
      const code = error instanceof WaitServiceError
        ? error.code
        : error instanceof CompletionEventStoreError
          ? error.code
          : "SERVICE_INTERNAL_ERROR";
      await this.writeErrorResponse(session.socket, envelope.request.id, {
        code,
        message: error instanceof Error ? error.message : "Unexpected service error",
        ...(details && Object.keys(details).length > 0 ? { details } : {}),
      });
    } finally {
      this.inFlight--;
      this.notifyInFlight();
    }
  }

  private deliveryOptions(now: number = this.clock.now()): DeliveryPolicyOptions {
    return {
      stateDir: this.paths.stateDir,
      now,
      deliveryWindowMs: this.deliveryPolicy.deliveryWindowMs,
      maxAttempts: this.deliveryPolicy.maxAttempts,
      retryBaseMs: this.deliveryPolicy.retryBaseMs,
      retryMaxMs: this.deliveryPolicy.retryMaxMs,
    };
  }

  private async handleListDeliverableEvents(): Promise<WaitServiceDeliverableEventsResult> {
    const events = await listDeliverableCompletionEvents(this.deliveryOptions());
    return { events: events.map(summarizeCompletionEvent) };
  }

  private async handleBeginDelivery(
    session: ConnectionSession,
    claim: WaitServiceDeliveryClaimParams,
  ): Promise<WaitServiceDeliveryClaimResult> {
    const claimed = await claimCompletionEventDeliveries(claim, this.deliveryOptions());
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
    const result = await reportCompletionEventDelivery(report, this.deliveryOptions());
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
    if (this.state !== "running") {
      await this.writeErrorResponse(session.socket, id, {
        code: "SERVICE_STOPPING",
        message: "The shared wait service is not running",
      });
      return;
    }
    this.state = "stopping";
    const force = params.force === true;
    const drain = params.drain === true;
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
    while (this.hasActiveWork()) {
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
    if (this.shutdownPromise) return this.shutdownPromise;
    this.state = "stopping";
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

  private async runShutdown(options: { force: boolean; drain?: boolean; timeoutMs?: number }): Promise<void> {
    const force = options.force;
    let releaseLock: (() => Promise<void>) | undefined;
    try {
      releaseLock = await acquireWaitServiceStartLock(this.paths, { timeoutMs: force ? 500 : 2000 }).catch(() => undefined);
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

    if (!force) {
      await this.waitForInFlight();
      if (options.drain) await this.waitForWorkloadIdle(options.timeoutMs);
      await this.observer.stop({ force: false, timeoutMs: 500 }).catch(() => undefined);
      for (const socket of this.sockets) socket.end();
      await this.awaitServerClosed(2000, true);
    } else {
      await this.observer.stop({ force: true }).catch(() => undefined);
      for (const socket of this.sockets) socket.destroy();
      await this.awaitServerClosed(500, false);
    }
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
