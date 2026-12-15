import { randomUUID } from "node:crypto";
import { SERVER_CONFIG } from "../config/server.js";
import { resolveWaitServiceStateDir } from "../services/wait-service-common.js";
import { connectWaitService } from "../services/wait-service-client.js";
import type { CompletionEventSummary, CompletionEventDeliveryOutcome } from "../services/wait-service-events.js";
import {
  MAX_QUEUED_EVENTS_PER_SESSION,
  resolveExtensionWakeOptions,
  type ExtensionWakeOptions,
  type ResolvedExtensionWakeOptions,
} from "./config.js";
import { buildWakePrompt } from "./summary.js";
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
    sendToSession(input: { sessionId: string; prompt: string; requestId: string }): unknown | Promise<unknown>;
  };
  grants?: {
    request(): unknown | Promise<unknown>;
  };
}

export interface ExtensionServiceClient {
  listDeliverableEvents(): Promise<{ events: CompletionEventSummary[] }>;
  beginDelivery(input: {
    sessionId: string;
    requestId: string;
    eventIds: string[];
  }): Promise<{ requestId: string; sessionId: string; eventIds: string[] }>;
  reportDelivery(input: {
    sessionId: string;
    requestId: string;
    outcome: CompletionEventDeliveryOutcome;
    inputId?: string;
    commandId?: string;
    reason?: string;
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
  events: Map<string, CompletionEventSummary>;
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
  private readonly inFlightEventIds = new Set<string>();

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
      let result: { events: CompletionEventSummary[] };
      try {
        result = await client.listDeliverableEvents();
      } catch (error) {
        if (this.stopped) return;
        this.log("warn", `Could not list deliverable events (${describeError(error)})`);
        if (this.client === client) this.handleConnectionLost(error);
        return;
      }
      if (this.stopped || this.client !== client) return;
      if (!result || !Array.isArray(result.events)) {
        this.handleConnectionLost(new Error("Invalid deliverable events response"));
        return;
      }
      this.enqueueEvents(result.events);
      this.schedulePoll();
    } finally {
      this.polling = false;
    }
  }

  private enqueueEvents(events: CompletionEventSummary[]): void {
    const queued = new Set<string>();
    for (const batch of this.batches.values()) {
      for (const eventId of batch.events.keys()) queued.add(eventId);
    }
    for (const event of events) {
      if (!event || typeof event !== "object") continue;
      if (typeof event.eventId !== "string" || typeof event.sessionId !== "string" || !event.sessionId) continue;
      if (this.inFlightEventIds.has(event.eventId) || queued.has(event.eventId)) continue;
      let batch = this.batches.get(event.sessionId);
      if (!batch) {
        batch = {
          sessionId: event.sessionId,
          events: new Map(),
          requestId: this.createRequestId(),
        };
        this.batches.set(event.sessionId, batch);
        queued.add(event.eventId);
        batch.events.set(event.eventId, event);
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
      } else if (batch.events.size < MAX_QUEUED_EVENTS_PER_SESSION) {
        batch.events.set(event.eventId, event);
        queued.add(event.eventId);
      }
    }
  }

  private async flushBatch(batch: PendingBatch): Promise<void> {
    if (this.stopped) return;
    const events = [...batch.events.values()];
    if (events.length === 0) return;
    const built = buildWakePrompt(events, {
      maxEventsPerBatch: this.options.maxEventsPerBatch,
      maxPromptChars: this.options.maxPromptChars,
    });
    if (built.includedEventIds.length === 0) {
      this.log("warn", `Wake summary for session ${batch.sessionId} listed no events; deferring to a later batch`);
      return;
    }
    const client = this.client;
    if (!client) {
      // Leave events deliverable in the service ledger; a later poll after reconnect picks them up.
      return;
    }
    const included = new Set(built.includedEventIds);
    for (const eventId of included) this.inFlightEventIds.add(eventId);
    try {
      try {
        await client.beginDelivery({
          sessionId: batch.sessionId,
          requestId: batch.requestId,
          eventIds: [...built.includedEventIds],
        });
      } catch (error) {
        this.log("warn", `Could not persist delivery attempt for session ${batch.sessionId}: ${describeError(error)}`);
        if (this.client === client && isTransportError(error)) this.handleConnectionLost(error);
        return;
      }
      let receipt: DeliveryReceipt;
      const sessions = this.ctx.sessions;
      const send = sessions && typeof sessions.sendToSession === "function" ? sessions.sendToSession : undefined;
      if (!send) {
        receipt = { outcome: "unknown", reason: "sessions.sendToSession is unavailable" };
      } else {
        try {
          const result = await send.call(sessions, {
            sessionId: batch.sessionId,
            prompt: built.prompt,
            requestId: batch.requestId,
          });
          receipt = classifySendResult(result);
        } catch (error) {
          receipt = classifySendError(error);
        }
      }
      if (receipt.outcome === "accepted") {
        this.log("info", `Wake delivered to session ${batch.sessionId} (${built.includedEventIds.length} task(s))`);
      } else {
        this.log(
          "warn",
          `Wake delivery for session ${batch.sessionId} was not accepted: ${receipt.outcome}${receipt.reason ? ` (${receipt.reason})` : ""}`,
        );
      }
      if (this.client !== client) return;
      try {
        await client.reportDelivery({
          sessionId: batch.sessionId,
          requestId: batch.requestId,
          outcome: receipt.outcome,
          ...(receipt.inputId !== undefined ? { inputId: receipt.inputId } : {}),
          ...(receipt.commandId !== undefined ? { commandId: receipt.commandId } : {}),
          ...(receipt.reason !== undefined ? { reason: receipt.reason } : {}),
        });
      } catch (error) {
        this.log("warn", `Could not report delivery result for session ${batch.sessionId}: ${describeError(error)}`);
        // Close the connection so the service reconciles the persisted attempt as unknown;
        // the event is never blindly re-sent.
        if (this.client === client) this.handleConnectionLost(error);
      }
    } finally {
      for (const eventId of included) this.inFlightEventIds.delete(eventId);
    }
  }
}
