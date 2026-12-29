import { randomUUID } from "node:crypto";
import { resolveWaitServiceStateDir } from "../services/wait-service-common.js";
import { connectWaitService } from "../services/wait-service-client.js";
import type { CompletionEventSummary, WakeWatch, WakeProgress } from "../services/wait-service-events.js";
import {
  MAX_QUEUED_EVENTS_PER_SESSION,
  resolveExtensionWakeOptions,
  type ExtensionWakeOptions,
  type ResolvedExtensionWakeOptions,
} from "./config.js";
import { WAKE_PROMPT } from "./summary.js";
import { classifySendError, classifySendResult, type DeliveryReceipt } from "./receipt.js";

/**
 * Extension-side wake engine (#65).
 *
 * The extension is a shared wait service CLIENT only: it connects/reconnects
 * (never ensures, starts or hosts the service), polls deliverable completion
 * events, merges same-session events inside a short window, persists a
 * delivery attempt via the service before calling
 * `ctx.sessions.sendToSession`, and reports the receipt back to the ledger.
 *
 * It never writes `events/` directly and never forwards an event to a session
 * other than the event's own `sessionId`.
 */
export interface ExtensionClock {
  now(): number;
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

const realClock: ExtensionClock = {
  now: () => Date.now(),
  setTimeout: (callback, ms) => {
    const timer = setTimeout(callback, ms);
    timer.unref?.();
    return timer;
  },
  clearTimeout: handle => clearTimeout(handle as NodeJS.Timeout),
};

export interface ExtensionLogger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

export interface ExtensionContextLike {
  extension?: { id?: string; version?: string; path?: string; dataPath?: string };
  log?: Partial<ExtensionLogger>;
  sessions?: {
    readSession(input: { sessionId: string; view: "summary" }): unknown | Promise<unknown>;
    waitSessions(input: { operations: unknown[]; mode: "all"; timeoutMs: number }): unknown | Promise<unknown>;
    sendToSession(input: { sessionId: string; prompt: string; requestId: string }): unknown | Promise<unknown>;
  };
  grants?: {
    request(): unknown | Promise<unknown>;
  };
}

export interface ExtensionServiceClient {
  listDeliverableEvents(): Promise<{ events: CompletionEventSummary[]; watches: WakeWatch[] }>;
  wakeProgress(input: WakeProgress): Promise<{ ok: true }>;
  beginDelivery(input: {
    sessionId: string;
    requestId: string;
    eventIds: string[];
    phase: "reserve" | "send";
  }): Promise<{ requestId: string; sessionId: string; eventIds: string[] }>;
  reportDelivery(input: DeliveryReceipt & {
    sessionId: string;
    requestId: string;
  }): Promise<{ requestId: string; sessionId: string; matched: number; updated: number }>;
  close(): void;
}

export type ExtensionServiceClientFactory = () => Promise<ExtensionServiceClient>;

export interface ExtensionWakeEngineOptions extends ExtensionWakeOptions {
  clock?: ExtensionClock;
  clientFactory?: ExtensionServiceClientFactory;
  randomUUID?: () => string;
}

interface PendingBatch {
  sessionId: string;
  eventIds: Set<string>;
  requestId: string;
  timer?: unknown;
}

const TRANSPORT_ERROR_CODES = new Set([
  "SERVICE_DISCONNECTED",
  "SERVICE_UNAVAILABLE",
  "SERVICE_REQUEST_TIMEOUT",
  "SERVICE_PROTOCOL_ERROR",
  "SERVICE_STOPPING",
  "SERVICE_VERSION_INCOMPATIBLE",
  "SERVICE_VERSION_BUSY",
  "SERVICE_TOKEN_UNAVAILABLE",
]);

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function isTransportError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" && TRANSPORT_ERROR_CODES.has(code);
}

function describeError(error: unknown): string {
  if (error && typeof error === "object") {
    const record = error as { code?: unknown; message?: unknown };
    const code = typeof record.code === "string" ? record.code : undefined;
    const message = typeof record.message === "string" ? record.message : "";
    const text = code && message ? `${code}: ${message}` : code ?? message ?? "unknown error";
    return text.replace(/\s+/g, " ").trim().slice(0, 240);
  }
  return String(error).replace(/\s+/g, " ").trim().slice(0, 240);
}

type ReceiptReport = Parameters<ExtensionServiceClient["reportDelivery"]>[0];

export class ExtensionWakeEngine {
  private readonly ctx: ExtensionContextLike;
  private readonly options: ResolvedExtensionWakeOptions;
  private readonly clock: ExtensionClock;
  private readonly clientFactory: ExtensionServiceClientFactory;
  private readonly createRequestId: () => string;
  private readonly stateDir: string;
  private client: ExtensionServiceClient | null = null;
  private started = false;
  private stopped = false;
  private polling = false;
  private grantsRequested = false;
  private reconnectAttempt = 0;
  private pollTimer?: unknown;
  private reconnectTimer?: unknown;
  private readonly batches = new Map<string, PendingBatch>();
  private readonly preparing = new Map<string, string>();
  private readonly observing = new Set<string>();
  private readonly pendingWatches = new Map<string, WakeWatch>();
  private readonly operations = new Map<string, unknown>();
  private readonly receipts = new Map<string, ReceiptReport>();
  private readonly reporting = new Set<string>();
  private readonly cancelReads = new Set<() => void>();
  private generation = 0;

  constructor(ctx: ExtensionContextLike, options: ExtensionWakeEngineOptions = {}) {
    this.ctx = ctx ?? {};
    this.options = resolveExtensionWakeOptions(options);
    this.clock = options.clock ?? realClock;
    this.stateDir = resolveWaitServiceStateDir({ stateDir: this.options.stateDir });
    this.createRequestId = options.randomUUID ?? randomUUID;
    this.clientFactory = options.clientFactory ?? (() => connectWaitService({
      stateDir: this.stateDir,
      clientType: "extension",
      connectTimeoutMs: this.options.connectTimeoutMs,
      requestTimeoutMs: this.options.requestTimeoutMs,
      ...(this.options.buildVersion !== undefined ? { buildVersion: this.options.buildVersion } : {}),
    }));
  }

  get connected(): boolean {
    return this.client !== null;
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    this.stopped = false;
    this.requestGrantsOnce();
    const connected = await this.connectOnce();
    if (connected && !this.stopped) {
      try {
        await this.pollOnce();
      } catch (error) {
        this.log("error", `Initial wake poll failed: ${describeError(error)}`);
      }
    }
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    this.started = false;
    this.generation++;
    this.pendingWatches.clear();
    for (const cancel of this.cancelReads) cancel();
    this.preparing.clear();
    this.receipts.clear();
    this.operations.clear();
    this.clearPollTimer();
    this.clearReconnectTimer();
    this.clearBatches();
    const client = this.client;
    this.client = null;
    if (client) {
      try { client.close(); } catch { /* ignore close errors */ }
    }
  }

  private log(level: keyof ExtensionLogger, message: string): void {
    const logger = this.ctx.log;
    const fn = logger && typeof logger[level] === "function" ? logger[level] : undefined;
    if (fn) {
      try {
        fn.call(logger, `[ssh-mcp] ${message}`);
        return;
      } catch {
        // Logging must never break wake processing.
      }
    }
    try {
      if (level === "error") console.error(`[ssh-mcp] ${message}`);
      else if (level === "warn") console.warn(`[ssh-mcp] ${message}`);
      else console.info(`[ssh-mcp] ${message}`);
    } catch {
      // Ignore console failures.
    }
  }

  private requestGrantsOnce(): void {
    if (this.grantsRequested) return;
    this.grantsRequested = true;
    const grants = this.ctx.grants;
    if (!grants || typeof grants.request !== "function") return;
    try {
      const result = grants.request();
      if (result && typeof (result as PromiseLike<unknown>).then === "function") {
        (result as Promise<unknown>).then(
          value => {
            const granted = value && typeof value === "object" && Array.isArray((value as { granted?: unknown }).granted)
              ? (value as { granted: unknown[] }).granted.filter(item => typeof item === "string")
              : [];
            if (granted.includes("sessions.write") || granted.includes("sessions.fullAccess")) {
              this.log("info", "sessions.write grant is available");
            }
          },
          error => {
            this.log("warn", `Could not request sessions.write grant (${describeError(error)}); continuing without it`);
          },
        );
      }
    } catch (error) {
      this.log("warn", `Could not request sessions.write grant (${describeError(error)}); continuing without it`);
    }
  }

  private clearPollTimer(): void {
    if (this.pollTimer !== undefined) {
      this.clock.clearTimeout(this.pollTimer);
      this.pollTimer = undefined;
    }
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== undefined) {
      this.clock.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
  }

  private clearBatches(): void {
    for (const batch of this.batches.values()) {
      if (batch.timer !== undefined) {
        this.clock.clearTimeout(batch.timer);
        batch.timer = undefined;
      }
    }
    this.batches.clear();
  }

  private async connectOnce(): Promise<boolean> {
    if (this.client) return true;
    if (this.stopped) return false;
    try {
      const client = await this.clientFactory();
      if (this.stopped) {
        try { client.close(); } catch { /* ignore */ }
        return false;
      }
      this.client = client;
      this.reconnectAttempt = 0;
      this.log("info", "Connected to shared wait service");
      return true;
    } catch (error) {
      this.log("warn", `Shared wait service unavailable (${describeError(error)}); will retry`);
      this.scheduleReconnect();
      return false;
    }
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer !== undefined) return;
    const exponent = Math.min(this.reconnectAttempt, 30);
    const delay = Math.min(
      this.options.reconnectMaxMs,
      this.options.reconnectBaseMs * 2 ** exponent,
    );
    this.reconnectAttempt++;
    this.reconnectTimer = this.clock.setTimeout(() => {
      this.reconnectTimer = undefined;
      if (this.stopped) return;
      void (async () => {
        const connected = await this.connectOnce();
        if (connected && !this.stopped) await this.pollOnce();
      })().catch(error => {
        this.log("error", `Reconnect failed: ${describeError(error)}`);
        this.scheduleReconnect();
      });
    }, delay);
  }

  private handleConnectionLost(error: unknown): void {
    const client = this.client;
    this.client = null;
    if (client) {
      try { client.close(); } catch { /* ignore */ }
    }
    this.clearPollTimer();
    this.clearBatches();
    this.preparing.clear();
    this.pendingWatches.clear();
    for (const cancel of this.cancelReads) cancel();
    if (!this.stopped) {
      this.log("warn", `Lost connection to shared wait service (${describeError(error)}); reconnecting`);
      this.scheduleReconnect();
    }
  }

  private schedulePoll(): void {
    if (this.stopped || !this.client || this.pollTimer !== undefined) return;
    this.pollTimer = this.clock.setTimeout(() => {
      this.pollTimer = undefined;
      void this.pollOnce().catch(error => {
        this.log("error", `Wake poll failed: ${describeError(error)}`);
      });
    }, this.options.pollIntervalMs);
  }

  /** Perform one connection/poll cycle (also exposed for deterministic tests). */
  async pollOnce(): Promise<void> {
    if (this.stopped || this.polling) return;
    if (!this.client) {
      const connected = await this.connectOnce();
      if (!connected) return;
    }
    const client = this.client;
    if (!client) return;
    this.polling = true;
    this.clearPollTimer();
    try {
      // Restore known operations before asking for new work. The IPC
      // connection is ordered; never retry the host call itself.
      for (const report of this.receipts.values()) {
        void this.reportReceipt(client, report);
      }
      let result: { events: CompletionEventSummary[]; watches: WakeWatch[] };
      try {
        result = await client.listDeliverableEvents();
      } catch (error) {
        if (this.stopped) return;
        // A request deadline does not close the IPC stream. Closing here
        // would discard host receipts still in flight on this connection.
        if (record(error) && (error.code === "EVENT_UNREADABLE" || error.code === "SERVICE_REQUEST_TIMEOUT")) {
          this.schedulePoll();
          return;
        }
        this.log("warn", `Could not list deliverable events (${describeError(error)})`);
        if (this.client === client) this.handleConnectionLost(error);
        return;
      }
      if (this.stopped || this.client !== client) return;
      if (!result || !Array.isArray(result.events) || !Array.isArray(result.watches)) {
        this.handleConnectionLost(new Error("Invalid deliverable events response"));
        return;
      }
      for (const watch of result.watches) {
        if (!this.observing.has(watch.requestId)) this.pendingWatches.set(watch.requestId, watch);
      }
      this.drainWatches(client);
      this.enqueueEvents(result.events);
      this.schedulePoll();
    } finally {
      this.polling = false;
    }
  }

  private hasUnrecordedOperation(sessionId: string): boolean {
    for (const report of this.receipts.values()) if (report.sessionId === sessionId) return true;
    return false;
  }

  private async reportReceipt(client: ExtensionServiceClient, report: ReceiptReport): Promise<void> {
    const id = report.requestId;
    if (this.reporting.has(id)) return;
    this.receipts.set(id, report);
    this.reporting.add(id);
    try {
      await client.reportDelivery(report);
      this.receipts.delete(id);
    } catch (error) {
      this.log("warn", `Could not report wake receipt: ${describeError(error)}`);
      if (record(error) && ["EVENT_SESSION_MISMATCH", "DELIVERY_NOT_FOUND", "SERVICE_INVALID_PARAMS"].includes(String(error.code))) {
        this.receipts.delete(id);
        this.operations.delete(id);
      }
      if (this.client === client && isTransportError(error)
        && !(record(error) && error.code === "SERVICE_REQUEST_TIMEOUT")) this.handleConnectionLost(error);
    } finally {
      this.reporting.delete(id);
    }
  }

  /** Only host reads have a local deadline. An expired observation never
   * authorizes sending or reports a terminal state. Late responses are ignored. */
  private async hostRead(value: unknown): Promise<unknown> {
    let cancel!: () => void;
    const expired = new Promise<undefined>(resolve => { cancel = () => resolve(undefined); });
    this.cancelReads.add(cancel);
    const timer = this.clock.setTimeout(cancel, this.options.requestTimeoutMs);
    try {
      return await Promise.race([value, expired]);
    } finally {
      this.clock.clearTimeout(timer);
      this.cancelReads.delete(cancel);
    }
  }

  private enqueueEvents(events: CompletionEventSummary[]): void {
    for (const event of events) {
      if (!event || typeof event !== "object") continue;
      if (typeof event.eventId !== "string" || typeof event.sessionId !== "string" || !event.sessionId) continue;
      if (this.preparing.has(event.sessionId) || this.hasUnrecordedOperation(event.sessionId)) continue;
      let batch = this.batches.get(event.sessionId);
      if (!batch) {
        batch = {
          sessionId: event.sessionId,
          eventIds: new Set(),
          requestId: this.createRequestId(),
        };
        this.batches.set(event.sessionId, batch);
        batch.eventIds.add(event.eventId);
        const targetBatch = batch;
        batch.timer = this.clock.setTimeout(() => {
          targetBatch.timer = undefined;
          if (this.batches.get(targetBatch.sessionId) === targetBatch) {
            this.batches.delete(targetBatch.sessionId);
          }
          void this.flushBatch(targetBatch).catch(error => {
            this.log("error", `Wake batch failed: ${describeError(error)}`);
          });
        }, this.options.mergeWindowMs);
      } else if (batch.eventIds.size < MAX_QUEUED_EVENTS_PER_SESSION) {
        batch.eventIds.add(event.eventId);
      }
    }
  }

  /** The server rotates pages independently of our four host slots. Keep
   * skipped targets in insertion order, even across successive poll cycles. */
  private drainWatches(client: ExtensionServiceClient): void {
    if (this.stopped || this.client !== client) return;
    for (const [id, watch] of this.pendingWatches) {
      if (this.observing.size >= 4) break;
      this.pendingWatches.delete(id);
      void this.observeWake(client, watch);
    }
  }

  // Poll exact host operations, not whole-session transitions. One bad target
  // must not block the other sessions or the service poll loop.
  private async observeWake(client: ExtensionServiceClient, watch: WakeWatch): Promise<void> {
    const sessions = this.ctx.sessions;
    if (!sessions?.waitSessions || this.observing.size >= 4 || this.observing.has(watch.requestId)) return;
    this.observing.add(watch.requestId);
    try {
      // Prefer the original opaque operation. After restart the host also
      // accepts the persisted (sessionId, commandId) target.
      const original = this.operations.get(watch.requestId);
      const target = original ?? { sessionId: watch.sessionId, commandId: watch.commandId };
      const result = await this.hostRead(sessions.waitSessions({ operations: [target], mode: "all", timeoutMs: 0 }));
      if (this.stopped || this.client !== client || !record(result) || !Array.isArray(result.operations)) return;
      const snapshot = result.operations.find(item => record(item) && this.matchesOperation(item.operation, watch));
      const status = snapshot?.status;
      // The outer "completed" can also mean a question or approval is pending.
      if (status === "queued" || status === "running" || status === "needs_attention" || status === "accepted") {
        await client.wakeProgress({ sessionId: watch.sessionId, status: "busy" });
      } else if (result.status === "completed" && (status === "completed" || status === "interrupted" || status === "failed")) {
        await client.wakeProgress({ ...watch, status });
        this.operations.delete(watch.requestId);
      }
    } catch {
      // Missing permission, unavailable host, or observation loss: no new
      // input. The next poll retries observation; Prompt recovery still works.
    } finally {
      this.observing.delete(watch.requestId);
      this.drainWatches(client);
    }
  }

  private matchesOperation(operation: unknown, watch: Pick<WakeWatch, "sessionId" | "commandId">): boolean {
    return record(operation) && operation.sessionId === watch.sessionId && operation.commandId === watch.commandId
      && (operation.session === undefined || (record(operation.session) && operation.session.sessionId === watch.sessionId));
  }

  private async flushBatch(batch: PendingBatch): Promise<void> {
    const client = this.client;
    const sessions = this.ctx.sessions;
    const { sessionId, requestId } = batch;
    if (this.stopped || !client || !sessions?.readSession || !sessions.waitSessions || !sessions.sendToSession
      || this.preparing.has(sessionId) || this.hasUnrecordedOperation(sessionId)) return;
    this.preparing.set(sessionId, requestId);
    try {
      let summary;
      try {
        const result = await this.hostRead(sessions.readSession({ sessionId, view: "summary" }));
        if (!record(result) || result.view !== "summary" || !record(result.summary)) return;
        summary = result.summary;
      } catch {
        return; // Never infer idle from an error.
      }
      if (this.stopped || this.client !== client || !record(summary.session)
        || summary.session.sessionId !== sessionId || summary.archived === true) return;
      if (summary.status !== "idle" || summary.executionId) {
        if (summary.status === "running" || summary.status === "needs_attention") {
          await client.wakeProgress({ sessionId, status: "busy" });
        }
        return;
      }
      if (this.hasUnrecordedOperation(sessionId)) return;
      const claim = { sessionId, requestId, eventIds: [...batch.eventIds] };
      let reserved = false;
      try {
        await client.beginDelivery({ ...claim, phase: "reserve" });
        if (this.stopped || this.client !== client) return;
        reserved = true;
        await client.beginDelivery({ ...claim, phase: "send" });
      } catch (error) {
        if (this.client !== client) return;
        if (record(error) && error.code === "SERVICE_REQUEST_TIMEOUT") {
          // The host call below has definitely not run. Requests on this
          // connection are ordered, so this follows even a late commit.
          if (reserved) {
            await this.reportReceipt(client, {
              sessionId, requestId, outcome: "unavailable", reason: "Claim timed out before host send",
            });
          }
        } else if (isTransportError(error)) this.handleConnectionLost(error);
        return;
      }
      if (this.stopped || this.client !== client) return;
      if (this.hasUnrecordedOperation(sessionId)) {
        await this.reportReceipt(client, { sessionId, requestId, outcome: "unavailable", reason: "Earlier host receipt pending" });
        return;
      }
    } finally {
      // From here the durable request owns exclusion. A host promise may
      // outlive its receipt deadline and must not veto newer service offers.
      if (this.preparing.get(sessionId) === requestId) this.preparing.delete(sessionId);
    }
    const generation = this.generation;
    let receipt: DeliveryReceipt;
    try {
      const result = await sessions.sendToSession({ sessionId, requestId, prompt: WAKE_PROMPT });
      receipt = classifySendResult(result);
      if (this.stopped || generation !== this.generation) return;
      if (record(result) && receipt.commandId && (receipt.outcome === "accepted" || receipt.outcome === "unknown")) {
        if (this.matchesOperation(result.operation, { sessionId, commandId: receipt.commandId })
          && (result.requestId === undefined || result.requestId === requestId)) {
          this.operations.set(requestId, result.operation);
        } else {
          receipt = { outcome: "unknown", reason: "Mismatched wake operation" };
        }
      }
    } catch (error) {
      receipt = classifySendError(error);
    }
    if (this.stopped || generation !== this.generation) return;
    if (receipt.outcome !== "accepted") {
      this.log("warn", `Wake for ${sessionId}: ${receipt.outcome} ${receipt.reason ?? ""}`);
    }
    const report = { sessionId, requestId, ...receipt };
    if (receipt.commandId && (receipt.outcome === "accepted" || receipt.outcome === "unknown")) {
      this.receipts.set(requestId, report);
    }
    const active = this.client;
    if (active && (active === client || this.receipts.has(requestId))) await this.reportReceipt(active, report);
  }
}
