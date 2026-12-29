import { createConnection, type Socket } from "node:net";
import { SERVER_CONFIG } from "../config/server.js";
import {
  WAIT_SERVICE_PROTOCOL_VERSION,
  WaitServiceError,
  readWaitServiceToken,
  resolveWaitServiceStateDir,
  waitServicePaths,
  type WaitServiceClientType,
} from "./wait-service-common.js";
import { attachWaitServiceLineReader, encodeWaitServiceLine, isPlainObject } from "./wait-service-wire.js";
import {
  type WaitServiceHello,
  type WaitServiceHelloOk,
  type WaitServiceDeliverableEventsResult,
  type WaitServiceDeliveryClaimParams,
  type WaitServiceDeliveryClaimResult,
  type WaitServiceDeliveryReportParams,
  type WaitServiceDeliveryReportResult,
  type WaitServiceListResult,
  type WaitServiceRegisterTaskResult,
  type WaitServiceScope,
  type WaitServiceStartTaskParams,
  type WaitServiceStartTaskResult,
  type WaitServiceStatus,
  type WaitServiceStopParams,
  type WaitServiceTaskAckResult,
  type WaitServiceTaskRefParams,
  type WaitServiceTransferRefParams,
  type WaitServiceTransferRegisterParams,
  type WaitServiceTransferRegisterResult,
  type WaitServiceTransferResumeParams,
  type WaitServiceTransferStartParams,
  type WaitServiceTransferWaitParams,
  type WaitServiceTransferWaitResult,
  type WaitServiceWaitTaskParams,
  type WaitServiceWaitTaskResult,
} from "./wait-service-protocol.js";
import type { WakeProgress } from "./wait-service-events.js";
import type { TaskOrigin } from "./task-origin.js";
import type { TransferOutcome } from "./transfer-service.js";
import type { TaskObservationRegistration } from "./wait-service-inbox.js";

export interface WaitServiceClientOptions {
  stateDir?: string;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  clientType?: WaitServiceClientType;
  protocolVersion?: number;
  buildVersion?: string;
  token?: string;
  connectTimeoutMs?: number;
  requestTimeoutMs?: number;
}

interface PendingRequest {
  method: string;
  pages?: WaitServiceListResult;
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
  timer?: NodeJS.Timeout;
}

function taskRefParams(input: WaitServiceTaskRefParams): Record<string, unknown> {
  return {
    profilePath: input.profilePath,
    sessionId: input.sessionId,
    origin: input.origin,
    jobId: input.jobId,
  };
}

function connectEndpoint(endpoint: string, timeoutMs: number): Promise<Socket> {
  return new Promise((resolveConnect, rejectConnect) => {
    const socket = createConnection(endpoint);
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      socket.destroy();
      rejectConnect(new WaitServiceError("SERVICE_UNAVAILABLE", "Timed out connecting to the shared wait service"));
    }, timeoutMs);
    timer.unref?.();
    const onError = (error: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      rejectConnect(error);
    };
    socket.once("error", onError);
    socket.once("connect", () => {
      if (settled) {
        socket.destroy();
        return;
      }
      settled = true;
      clearTimeout(timer);
      socket.off("error", onError);
      resolveConnect(socket);
    });
  });
}

function parseHelloOk(message: Record<string, unknown>): WaitServiceHelloOk | undefined {
  for (const key of ["serviceId", "processStartTime", "buildVersion", "startedAt", "lastHeartbeatAt"]) {
    if (typeof message[key] !== "string" || !message[key]) return undefined;
  }
  for (const key of ["pid", "protocolVersion", "idleTimeoutMs", "observedTasks", "activeTasks", "pendingEvents"]) {
    if (typeof message[key] !== "number" || !Number.isFinite(message[key])) return undefined;
  }
  return message as unknown as WaitServiceHelloOk;
}

export class WaitServiceClient {
  hello!: WaitServiceHelloOk;
  readonly clientType: WaitServiceClientType;
  private readonly socket: Socket;
  private readonly requestTimeoutMs: number;
  private readonly pending = new Map<string | number, PendingRequest>();
  private nextId = 1;
  private closed = false;
  private closeMessage = "The shared wait service connection closed";
  private awaitingHello = true;
  private helloTimer?: NodeJS.Timeout;
  private helloResolve?: (value: WaitServiceHelloOk) => void;
  private helloReject?: (error: Error) => void;

  private constructor(socket: Socket, requestTimeoutMs: number, clientType: WaitServiceClientType) {
    this.socket = socket;
    this.requestTimeoutMs = requestTimeoutMs;
    this.clientType = clientType;
    socket.on("error", error => {
      this.failConnection(new WaitServiceError("SERVICE_DISCONNECTED", `Shared wait service connection error: ${error.message}`));
    });
    socket.on("close", () => {
      this.failConnection(new WaitServiceError(
        this.awaitingHello ? "SERVICE_UNAVAILABLE" : "SERVICE_DISCONNECTED",
        this.closeMessage,
      ));
    });
    attachWaitServiceLineReader(socket, {
      onMessage: value => this.handleMessage(value),
      onProtocolError: message => this.failConnection(new WaitServiceError("SERVICE_PROTOCOL_ERROR", message)),
    });
  }

  static async connect(options: WaitServiceClientOptions = {}): Promise<WaitServiceClient> {
    const stateDir = resolveWaitServiceStateDir({
      stateDir: options.stateDir,
      homeDir: options.homeDir,
      env: options.env,
    });
    const paths = waitServicePaths(stateDir);
    let socket: Socket;
    try {
      socket = await connectEndpoint(paths.endpoint, options.connectTimeoutMs ?? 2000);
    } catch (error) {
      if (error instanceof WaitServiceError) throw error;
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ECONNREFUSED" || code === "ECONNRESET" || code === "EPIPE" || code === "EACCES") {
        throw new WaitServiceError("SERVICE_UNAVAILABLE", "The shared wait service is not running", code ? { cause: code } : undefined);
      }
      throw new WaitServiceError("SERVICE_UNAVAILABLE", `Could not connect to the shared wait service: ${(error as Error).message}`);
    }
    let token: string;
    try {
      token = options.token ?? await readWaitServiceToken(paths);
    } catch (error) {
      socket.destroy();
      throw error;
    }
    if (!token) {
      socket.destroy();
      throw new WaitServiceError("SERVICE_TOKEN_UNAVAILABLE", "Shared wait service token is empty");
    }
    const clientType = options.clientType ?? "cli";
    const client = new WaitServiceClient(socket, options.requestTimeoutMs ?? 5000, clientType);
    const hello: WaitServiceHello = {
      type: "hello",
      token,
      protocolVersion: options.protocolVersion ?? WAIT_SERVICE_PROTOCOL_VERSION,
      buildVersion: options.buildVersion ?? SERVER_CONFIG.version,
      clientType,
    };
    client.hello = await client.handshake(hello);
    return client;
  }

  private handshake(hello: WaitServiceHello): Promise<WaitServiceHelloOk> {
    return new Promise((resolveHello, rejectHello) => {
      this.helloResolve = resolveHello;
      this.helloReject = rejectHello;
      this.helloTimer = setTimeout(() => {
        this.failConnection(new WaitServiceError("SERVICE_UNAVAILABLE", "Timed out waiting for the shared wait service handshake"));
      }, this.requestTimeoutMs);
      this.helloTimer.unref?.();
      this.writeRaw(hello).catch(error => {
        this.failConnection(error instanceof WaitServiceError
          ? error
          : new WaitServiceError("SERVICE_UNAVAILABLE", (error as Error).message));
      });
    });
  }

  private rejectHello(error: WaitServiceError): void {
    if (this.helloTimer) {
      clearTimeout(this.helloTimer);
      this.helloTimer = undefined;
    }
    this.awaitingHello = false;
    const reject = this.helloReject;
    this.helloResolve = undefined;
    this.helloReject = undefined;
    reject?.(error);
  }

  private failConnection(error: WaitServiceError): void {
    this.closed = true;
    if (this.awaitingHello) {
      this.rejectHello(error);
    }
    for (const [id, entry] of this.pending) {
      if (entry.timer) clearTimeout(entry.timer);
      this.pending.delete(id);
      entry.reject(error);
    }
    this.socket.destroy();
  }

  private handleMessage(message: unknown): void {
    if (this.awaitingHello) {
      if (!isPlainObject(message)) {
        this.failConnection(new WaitServiceError("SERVICE_PROTOCOL_ERROR", "Handshake response must be a JSON object"));
        return;
      }
      if (message.type === "hello-error") {
        const details: Record<string, unknown> = {};
        for (const key of ["reason", "serviceBuildVersion", "inputId"] as const) {
          if (typeof message[key] === "string") details[key] = message[key];
        }
        for (const key of ["serviceProtocolVersion", "observedTasks", "activeTasks", "pendingEvents"] as const) {
          if (typeof message[key] === "number") details[key] = message[key];
        }
        for (const key of ["draining", "exiting"] as const) {
          if (typeof message[key] === "boolean") details[key] = message[key];
        }
        const code = typeof message.code === "string" ? message.code : "SERVICE_PROTOCOL_ERROR";
        const text = typeof message.message === "string" ? message.message : "Shared wait service handshake failed";
        this.rejectHello(new WaitServiceError(code, text, Object.keys(details).length ? details : undefined));
        this.socket.destroy();
        return;
      }
      if (message.type !== "hello-ok") {
        this.failConnection(new WaitServiceError("SERVICE_PROTOCOL_ERROR", "Unexpected handshake response"));
        return;
      }
      const helloOk = parseHelloOk(message);
      if (!helloOk) {
        this.failConnection(new WaitServiceError("SERVICE_PROTOCOL_ERROR", "Invalid hello-ok response"));
        return;
      }
      if (this.helloTimer) {
        clearTimeout(this.helloTimer);
        this.helloTimer = undefined;
      }
      this.awaitingHello = false;
      const resolve = this.helloResolve;
      this.helloResolve = undefined;
      this.helloReject = undefined;
      resolve?.(helloOk);
      return;
    }
    if (!isPlainObject(message) || message.type !== "response") {
      this.failConnection(new WaitServiceError("SERVICE_PROTOCOL_ERROR", "Unexpected service response"));
      return;
    }
    const id = message.id;
    if (typeof id !== "string" && typeof id !== "number") {
      this.failConnection(new WaitServiceError("SERVICE_PROTOCOL_ERROR", "Service response is missing its id"));
      return;
    }
    const entry = this.pending.get(id);
    if (!entry) return;
    if (message.ok === true && entry.method === "list" && (message.more === true || entry.pages)) {
      const page = message.result;
      if (!isPlainObject(page) || !Array.isArray(page.tasks) || !Array.isArray(page.events)
          || (page.transfers !== undefined && !Array.isArray(page.transfers))
          || (page.issues !== undefined && !Array.isArray(page.issues))) {
        this.failConnection(new WaitServiceError("SERVICE_PROTOCOL_ERROR", "Invalid list page"));
        return;
      }
      const all: WaitServiceListResult = entry.pages ??= { tasks: [], events: [] };
      for (const field of ["tasks", "events", "transfers", "issues"] as const) {
        const rows = page[field];
        if (!Array.isArray(rows)) continue;
        const target: unknown[] = all[field] ??= [];
        for (const row of rows) target.push(row);
      }
      if (message.more === true) return;
    }
    if (entry.timer) clearTimeout(entry.timer);
    this.pending.delete(id);
    if (message.ok === true) {
      entry.resolve(entry.pages ?? message.result);
      return;
    }
    if (message.ok === false && isPlainObject(message.error) && typeof message.error.code === "string") {
      const text = typeof message.error.message === "string" ? message.error.message : "Shared wait service request failed";
      const details = isPlainObject(message.error.details) ? message.error.details : undefined;
      entry.reject(new WaitServiceError(message.error.code, text, details));
      return;
    }
    entry.reject(new WaitServiceError("SERVICE_PROTOCOL_ERROR", "Invalid service response"));
  }

  private writeRaw(message: unknown): Promise<void> {
    if (this.socket.destroyed || !this.socket.writable) {
      return Promise.reject(new WaitServiceError("SERVICE_DISCONNECTED", this.closeMessage));
    }
    return new Promise((resolveWrite, rejectWrite) => {
      try {
        this.socket.write(encodeWaitServiceLine(message), error => {
          if (error) rejectWrite(new WaitServiceError("SERVICE_DISCONNECTED", error.message));
          else resolveWrite();
        });
      } catch (error) {
        rejectWrite(new WaitServiceError("SERVICE_DISCONNECTED", (error as Error).message));
      }
    });
  }

  request<T = unknown>(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs: number | null = this.requestTimeoutMs,
  ): Promise<T> {
    if (this.closed) {
      return Promise.reject(new WaitServiceError("SERVICE_DISCONNECTED", this.closeMessage));
    }
    const id = this.nextId++;
    return new Promise<T>((resolveRequest, rejectRequest) => {
      let timer: NodeJS.Timeout | undefined;
      if (timeoutMs !== null) {
        timer = setTimeout(() => {
          this.pending.delete(id);
          rejectRequest(new WaitServiceError("SERVICE_REQUEST_TIMEOUT", `Shared wait service request ${method} timed out`));
        }, timeoutMs);
        timer.unref?.();
      }
      this.pending.set(id, {
        method,
        resolve: value => resolveRequest(value as T),
        reject: rejectRequest,
        timer,
      });
      this.writeRaw({ type: "request", id, method, params }).catch(error => {
        const entry = this.pending.get(id);
        if (!entry) return;
        if (entry.timer) clearTimeout(entry.timer);
        this.pending.delete(id);
        entry.reject(error);
      });
    });
  }

  status(codexEnvironmentId?: string): Promise<WaitServiceStatus> {
    return this.request<WaitServiceStatus>("status", codexEnvironmentId ? { codexEnvironmentId } : {});
  }

  list(scope: WaitServiceScope = {}): Promise<WaitServiceListResult> {
    return this.request<WaitServiceListResult>("list", { ...scope });
  }

  stop(options: WaitServiceStopParams = {}): Promise<{ stopped: boolean; force: boolean; drain: boolean }> {
    const params: Record<string, unknown> = {};
    if (options.force !== undefined) params.force = options.force;
    if (options.drain !== undefined) params.drain = options.drain;
    if (options.timeoutMs !== undefined) params.timeoutMs = options.timeoutMs;
    return this.request("stop", params);
  }

  registerTask(registration: TaskObservationRegistration, timeoutMs?: number): Promise<WaitServiceRegisterTaskResult> {
    return this.request<WaitServiceRegisterTaskResult>(
      "registerTask",
      registration as unknown as Record<string, unknown>,
      timeoutMs,
    );
  }

  /** CLI-only: register and start a remote task, then hand it to the observation engine. */
  startTask(input: WaitServiceStartTaskParams, timeoutMs?: number | null): Promise<WaitServiceStartTaskResult> {
    const params: Record<string, unknown> = {
      profilePath: input.profilePath,
      sessionId: input.sessionId,
      origin: input.origin,
      command: input.command,
    };
    if (input.cwd !== undefined) params.cwd = input.cwd;
    if (input.env !== undefined) params.env = { ...input.env };
    if (input.executionTimeoutMs !== undefined) params.executionTimeoutMs = input.executionTimeoutMs;
    if (input.maxOutputBytes !== undefined) params.maxOutputBytes = input.maxOutputBytes;
    if (input.intent !== undefined) params.intent = input.intent;
    return this.request<WaitServiceStartTaskResult>("startTask", params, timeoutMs);
  }

  /** CLI-only: wait for a task to reach a terminal state (or the optional wait timeout). */
  waitTask(input: WaitServiceWaitTaskParams, timeoutMs?: number | null): Promise<WaitServiceWaitTaskResult> {
    const params: Record<string, unknown> = {
      profilePath: input.profilePath,
      sessionId: input.sessionId,
      origin: input.origin,
      jobId: input.jobId,
    };
    if (input.waitTimeoutMs !== undefined) params.waitTimeoutMs = input.waitTimeoutMs;
    if (input.intent !== undefined) params.intent = input.intent;
    const effectiveTimeout = timeoutMs !== undefined
      ? timeoutMs
      : (input.waitTimeoutMs === undefined
        ? null
        : input.waitTimeoutMs + this.requestTimeoutMs + 2000);
    return this.request<WaitServiceWaitTaskResult>("waitTask", params, effectiveTimeout);
  }

  /** CLI-only: observe the current task state without waiting. */
  taskStatus(input: WaitServiceTaskRefParams, timeoutMs?: number): Promise<Record<string, unknown>> {
    return this.request("taskStatus", taskRefParams(input), timeoutMs);
  }

  /** CLI-only: request cancellation of a remote task and return the observed state. */
  taskCancel(input: WaitServiceTaskRefParams, timeoutMs?: number): Promise<Record<string, unknown>> {
    return this.request("taskCancel", taskRefParams(input), timeoutMs);
  }

  /** CLI-only: acknowledge a finished task and reconcile its completion event. */
  taskAck(input: WaitServiceTaskRefParams, timeoutMs?: number): Promise<WaitServiceTaskAckResult> {
    return this.request<WaitServiceTaskAckResult>("taskAck", taskRefParams(input), timeoutMs);
  }

  /** Extension-only: list completion events currently deliverable to a wake client. */
  listDeliverableEvents(timeoutMs?: number): Promise<WaitServiceDeliverableEventsResult> {
    return this.request<WaitServiceDeliverableEventsResult>("listDeliverableEvents", {}, timeoutMs);
  }

  /** Extension-only: atomically persist a delivery attempt batch before calling sendToSession. */
  beginDelivery(input: WaitServiceDeliveryClaimParams, timeoutMs?: number): Promise<WaitServiceDeliveryClaimResult> {
    return this.request<WaitServiceDeliveryClaimResult>(
      "beginDelivery",
      {
        sessionId: input.sessionId,
        requestId: input.requestId,
        ...(input.phase !== undefined && { phase: input.phase }),
        eventIds: [...input.eventIds],
      },
      timeoutMs,
    );
  }

  promptCovered(sessionId: string, eventIds: string[], origin?: TaskOrigin): Promise<{ ok: true }> {
    return this.request("promptCovered", { sessionId, eventIds, origin });
  }

  wakeProgress(input: WakeProgress): Promise<{ ok: true }> {
    return this.request("wakeProgress", { ...input });
  }

  /** Extension-only: report the host sendToSession receipt for a persisted attempt. */
  reportDelivery(input: WaitServiceDeliveryReportParams, timeoutMs?: number): Promise<WaitServiceDeliveryReportResult> {
    const params: Record<string, unknown> = {
      sessionId: input.sessionId,
      requestId: input.requestId,
      outcome: input.outcome,
    };
    if (input.delivery !== undefined) params.delivery = input.delivery;
    if (input.inputId !== undefined) params.inputId = input.inputId;
    if (input.commandId !== undefined) params.commandId = input.commandId;
    if (input.reason !== undefined) params.reason = input.reason;
    return this.request<WaitServiceDeliveryReportResult>("reportDelivery", params, timeoutMs);
  }

  private transferRefParams(input: WaitServiceTransferRefParams): Record<string, unknown> {
    return {
      profilePath: input.profilePath,
      sessionId: input.sessionId,
      ...(input.origin && { origin: input.origin }),
      transferId: input.transferId,
    };
  }

  /** CLI/MCP: start a transfer (CLI synchronous bounded drive, MCP background). */
  transferStart(input: WaitServiceTransferStartParams, timeoutMs: number | null = null): Promise<TransferOutcome> {
    const params: Record<string, unknown> = {
      profilePath: input.profilePath,
      sessionId: input.sessionId,
      origin: input.origin,
      direction: input.direction,
      localPath: input.localPath,
      path: input.path,
    };
    if (input.create !== undefined) params.create = input.create;
    if (input.overwrite !== undefined) params.overwrite = input.overwrite;
    if (input.expectedVersion !== undefined) params.expectedVersion = input.expectedVersion;
    if (input.chunkSize !== undefined) params.chunkSize = input.chunkSize;
    if (input.budgetMs !== undefined) params.budgetMs = input.budgetMs;
    if (input.background !== undefined) params.background = input.background;
    return this.request<TransferOutcome>("transferStart", params, timeoutMs);
  }

  /** CLI-only: drive and wait for a transfer terminal/paused/unknown outcome. */
  transferWait(input: WaitServiceTransferWaitParams, timeoutMs: number | null = null): Promise<WaitServiceTransferWaitResult> {
    const params = this.transferRefParams(input);
    if (input.budgetMs !== undefined) params.budgetMs = input.budgetMs;
    if (input.waitTimeoutMs !== undefined) params.waitTimeoutMs = input.waitTimeoutMs;
    return this.request<WaitServiceTransferWaitResult>("transferWait", params, timeoutMs);
  }

  /** CLI/MCP: observe a transfer. */
  transferStatus(input: WaitServiceTransferRefParams, timeoutMs?: number): Promise<Record<string, unknown> & TransferOutcome> {
    return this.request("transferStatus", this.transferRefParams(input), timeoutMs);
  }

  /** CLI/MCP: resume an existing transfer through the shared service. */
  transferResume(input: WaitServiceTransferResumeParams, timeoutMs?: number | null): Promise<TransferOutcome> {
    const params = this.transferRefParams(input);
    if (input.budgetMs !== undefined) params.budgetMs = input.budgetMs;
    const effectiveTimeout = timeoutMs === undefined
      ? (input.budgetMs === undefined ? null : input.budgetMs + 120000)
      : timeoutMs;
    return this.request<TransferOutcome>("transferResume", params, effectiveTimeout);
  }

  /** CLI/MCP: request cancellation and return the observed outcome. */
  transferCancel(input: WaitServiceTransferRefParams, timeoutMs?: number): Promise<TransferOutcome> {
    return this.request<TransferOutcome>("transferCancel", this.transferRefParams(input), timeoutMs);
  }

  /** CLI/MCP: acknowledge a terminal transfer result. */
  transferAck(input: WaitServiceTransferRefParams, timeoutMs?: number): Promise<{ acknowledged: boolean; transferId: string; state: string }> {
    return this.request("transferAck", this.transferRefParams(input), timeoutMs);
  }

  /** MCP/CLI: durably activate a background driver for an existing record. */
  transferRegister(
    input: WaitServiceTransferRegisterParams,
    timeoutMs?: number,
  ): Promise<WaitServiceTransferRegisterResult> {
    const params = this.transferRefParams(input);
    if (input.cancel !== undefined) params.cancel = input.cancel;
    return this.request<WaitServiceTransferRegisterResult>("transferRegister", params, timeoutMs);
  }

  close(): void {
    this.socket.destroy();
  }
}

/** Connect and complete the authenticated handshake with the shared wait service. */
export function connectWaitService(options: WaitServiceClientOptions = {}): Promise<WaitServiceClient> {
  return WaitServiceClient.connect(options);
}
