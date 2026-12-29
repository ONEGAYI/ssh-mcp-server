import { originMatchesBinding, sameOrigin, originInScope, type TaskOrigin } from "./task-origin.js";
import { createHash } from "node:crypto";
import { CodexWakeDriver, type CodexWakeOptions } from "./wait-service-codex.js";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { canWakeZcode, identityStateDirectory, loadWorkspaceConfig } from "../config/workspace.js";
import type { WorkspaceConfig } from "../config/workspace.js";
import { MAX_INLINE_WAIT_MS } from "../config/inline-wait.js";
import { createWorkspaceRuntime } from "./workspace-runtime.js";
import type { RemoteTask, TaskRecord } from "./task-service.js";
import {
  WaitServiceError,
  waitServicePaths,
  resolveWaitServiceStateDir,
  isMissingError,
  type WaitServicePaths,
} from "./wait-service-common.js";
import {
  parseTaskObservationRegistration,
  removeTaskObservationRegistration,
  readTaskObservations,
  type TaskObservationRegistration,
} from "./wait-service-inbox.js";
import {
  CompletionLedgerIndex,
  assertCompletionOwner,
  createCompletionEvent,
  getCompletionEvent,
  readAndDeferExpiredEvents,
  type CompletionEventReadResult,
  deliveryWindowStart,
  pausedWakeSessions,
  wakeSnapshotFilter,
  receiptDeadline,
  DEFAULT_CONSUME_TIMEOUT_MS,
  completionEventIssueMessage,
  readCompletionEvents,
  summarizeCompletionEvent,
  markCompletionEventConfirmed,
  writeCompletionEvent,
  completionEventMatchesScope,
  DEFAULT_COMPLETION_EVENT_DELIVERY_WINDOW_MS,
  type CompletionEvent,
  type CompletionEventState,
  type CompletionEventSummary,
} from "./wait-service-events.js";
import type {
  WaitServiceIssueSummary,
  WaitServiceListResult,
  WaitServiceRegisterTaskResult,
  WaitServiceScope,
} from "./wait-service-protocol.js";

export const DEFAULT_OBSERVATION_POLL_INTERVAL_MS = 1000;
export const DEFAULT_OBSERVATION_INBOX_SCAN_INTERVAL_MS = 1000;
export const DEFAULT_OBSERVATION_RETRY_BASE_MS = 500;
export const DEFAULT_OBSERVATION_RETRY_MAX_MS = 8000;

const TERMINAL_TASK_STATES = new Set(["exited", "cancelled", "interrupted"]);

/** The startup and list indexes must match the same owner as live admission. */
function observationKey({ workspaceId, jobId, sessionId, origin }: TaskObservationRegistration | CompletionEvent): string {
  return JSON.stringify([workspaceId, jobId, sessionId, origin?.host, origin?.environmentId, origin?.bindingKey]);
}

export interface ObservationClock {
  now(): number;
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface ObservationTaskService {
  status(jobId: string): Promise<RemoteTask>;
  record(jobId: string): Promise<TaskRecord>;
  /** Replay an unconfirmed register-then-execute startup once; real TaskService implements this. */
  reconcile?(jobId: string): Promise<void>;
}

export interface ObservationRuntime {
  config: WorkspaceConfig;
  tasks: ObservationTaskService;
  close(): void;
}

export type ObservationRuntimeFactory = (profilePath: string) => Promise<ObservationRuntime>;

export interface TaskObservationOptions {
  codexWake?: CodexWakeOptions;
  stateDir?: string;
  clock?: ObservationClock;
  pollIntervalMs?: number;
  inboxScanIntervalMs?: number;
  retryBaseMs?: number;
  retryMaxMs?: number;
  deliveryWindowMs?: number;
  consumeTimeoutMs?: number;
  createRuntime?: ObservationRuntimeFactory;
  /** When provided, the host alone owns caching and runtime disposal. */
  sharedRuntime?: ObservationRuntimeFactory;
  onWorkChanged?: () => void;
}

export interface ObservationTaskSummary {
  origin?: TaskOrigin;
  registrationId: string;
  jobId: string;
  workspaceId: string;
  binding: string;
  sessionId: string;
  intent: string;
  state: string;
  createdAt: string;
  lastContactAt: string | null;
  connection: "unknown" | "available" | "unavailable";
  eventId: string | null;
  deliveryStatus: string | null;
  lastError?: string;
}

interface EntryIssue {
  code: string;
  message: string;
}

interface ObservationEntry {
  registration: TaskObservationRegistration;
  taskState?: string;
  lastContactAt?: string;
  connection: "unknown" | "available" | "unavailable";
  lastError?: string;
  issue?: EntryIssue;
  ackIssue?: EntryIssue;
  eventId?: string;
  terminal: boolean;
  reconciled?: boolean;
  firstPage?: { launchedAt: number; waitMs: number };
  suspended?: boolean;
  retryDelayMs: number;
  inFlight: boolean;
  timer?: NodeJS.Timeout;
}

const realObservationClock: ObservationClock = {
  now: () => Date.now(),
  setTimeout: (callback, ms) => {
    const timer = setTimeout(callback, ms);
    timer.unref?.();
    return timer;
  },
  clearTimeout: handle => clearTimeout(handle as NodeJS.Timeout),
};

function canonicalPath(path: string): string {
  const absolute = resolve(path);
  return process.platform === "win32" ? absolute.toLowerCase() : absolute;
}

function boundedMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/\s+/g, " ").trim().slice(0, 500);
}

function errorCode(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | undefined)?.code;
  return typeof code === "string" && code.length > 0 ? code : undefined;
}

function issueForEntry(entry: ObservationEntry, issue: EntryIssue): WaitServiceIssueSummary {
  return {
    source: "observation",
    code: issue.code,
    message: issue.message,
    registrationId: entry.registration.registrationId,
    jobId: entry.registration.jobId,
    workspaceId: entry.registration.workspaceId,
    binding: entry.registration.bindingName ?? entry.registration.workspaceId,
    sessionId: entry.registration.sessionId,
    ...(entry.registration.origin && { origin: entry.registration.origin }),
  };
}

function issueMatchesScope(issue: WaitServiceIssueSummary, scope: WaitServiceScope): boolean {
  if (!Object.values(scope).some(value => value !== undefined)) return true;
  return issue.workspaceId !== undefined && originInScope(issue.origin, scope)
    && (scope.workspaceId === undefined || scope.workspaceId === issue.workspaceId)
    && (scope.binding === undefined || scope.binding === issue.binding)
    && (scope.sessionId === undefined || scope.sessionId === issue.sessionId);
}

interface AckFileState {
  state: "missing" | "valid" | "invalid";
  message?: string;
}

export async function readAckFile(taskDirectory: string, jobId: string): Promise<AckFileState> {
  try {
    const raw = JSON.parse(await readFile(join(taskDirectory, "ack.json"), "utf8")) as Record<string, unknown>;
    if (!raw || typeof raw !== "object" || Array.isArray(raw) || raw.jobId !== jobId
      || typeof raw.acknowledgedAt !== "string") {
      return { state: "invalid", message: "Invalid result acknowledgement file" };
    }
    return { state: "valid" };
  } catch (error) {
    if (isMissingError(error)) return { state: "missing" };
    if (error instanceof SyntaxError) return { state: "invalid", message: "Invalid result acknowledgement JSON" };
    return { state: "invalid", message: boundedMessage(error) };
  }
}

// Only a confirmed early channel launch competes with the foreground
// result page. Unreadable, old or future receipts never defer observation.
async function readFirstPageWindow(directory: string): Promise<ObservationEntry["firstPage"]> {
  try {
    const receipt = JSON.parse(await readFile(join(directory, "started.json"), "utf8"));
    if (receipt?.confirmed !== true || !Number.isSafeInteger(receipt.quickLaunchedAt)) return;
    // v5.1.4 receipts used a fixed 200 ms without this field.
    const waitMs = receipt.inlineWaitMs === undefined ? 200 : receipt.inlineWaitMs;
    if (!Number.isSafeInteger(waitMs) || waitMs <= 0 || waitMs > MAX_INLINE_WAIT_MS) return;
    return { launchedAt: receipt.quickLaunchedAt, waitMs };
  } catch {
    return undefined;
  }
}

function taskDirectoryFor(config: WorkspaceConfig, jobId: string): string {
  return join(identityStateDirectory(config.localStateDir, config.identity), "tasks", jobId);
}

function remoteDurationMs(task: RemoteTask): number | undefined {
  const end = task.completedAt;
  if (typeof end !== "number" || !Number.isFinite(end)) return undefined;
  for (const start of [task.createdAt, task.startedAt]) {
    if (typeof start !== "number" || start <= 0 || start > end) continue;
    const elapsed = Math.round((end - start) * 1000);
    if (Number.isSafeInteger(elapsed)) return elapsed;
  }
  return undefined;
}

function completedAtIso(task: RemoteTask, nowMs: number): string {
  const completed = task.completedAt;
  if (typeof completed === "number" && Number.isFinite(completed)) {
    const ms = completed * 1000;
    if (Number.isFinite(ms)) return new Date(ms).toISOString();
  }
  if (typeof completed === "string" && Number.isFinite(Date.parse(completed))) {
    return new Date(Date.parse(completed)).toISOString();
  }
  return new Date(nowMs).toISOString();
}

/** `workspaceIdentity` is WorkspaceConfig.identity (the binding-local task
 * ownership identity), not the profile workspaceId field. */
function taskEventIdFor(workspaceIdentity: string, task: RemoteTask): string {
  if (typeof task.eventId === "string" && /^[0-9a-f]{64}$/.test(task.eventId)) return task.eventId;
  return createHash("sha256")
    .update(JSON.stringify([workspaceIdentity, task.jobId, task.state, task.completedAt]))
    .digest("hex");
}

/** Observes registered remote tasks, writes completion events and tracks wake-ledger workload. */
export class TaskObservationEngine {
  readonly paths: WaitServicePaths;
  private readonly clock: ObservationClock;
  private readonly pollIntervalMs: number;
  private readonly inboxScanIntervalMs: number;
  private readonly retryBaseMs: number;
  private readonly retryMaxMs: number;
  private readonly deliveryWindowMs: number;
  readonly consumeTimeoutMs: number;
  private readonly createRuntime: ObservationRuntimeFactory;
  private readonly sharedRuntime?: ObservationRuntimeFactory;
  private readonly onWorkChanged?: () => void;
  private readonly entries = new Map<string, ObservationEntry>();
  private readonly runtimes = new Map<string, Promise<ObservationRuntime>>();
  private readonly ackConfigs = new Map<string, WorkspaceConfig>();
  readonly ledgerIndex = new CompletionLedgerIndex();
  private ledgerEvents: CompletionEvent[] = [];
  private ledgerIssues: WaitServiceIssueSummary[] = [];
  private inboxIssues: WaitServiceIssueSummary[] = [];
  private syncIssues = new Map<string, WaitServiceIssueSummary>();
  private inboxTimer?: NodeJS.Timeout;
  private windowTimer?: unknown;
  private nextWindowAt?: number;
  private lastError?: string;
  private lastErrorAt?: string;
  private running = false;
  private stopping = false;
  private maintenanceInFlight = false;
  private nextFullAckCheck = 0;
  private readonly codexWake: CodexWakeDriver;

  constructor(options: TaskObservationOptions = {}) {
    this.paths = waitServicePaths(resolveWaitServiceStateDir({ stateDir: options.stateDir }));
    this.clock = options.clock ?? realObservationClock;
    this.codexWake = new CodexWakeDriver(this.paths.stateDir, options.codexWake);
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_OBSERVATION_POLL_INTERVAL_MS;
    this.inboxScanIntervalMs = options.inboxScanIntervalMs ?? DEFAULT_OBSERVATION_INBOX_SCAN_INTERVAL_MS;
    this.retryBaseMs = options.retryBaseMs ?? DEFAULT_OBSERVATION_RETRY_BASE_MS;
    this.retryMaxMs = options.retryMaxMs ?? DEFAULT_OBSERVATION_RETRY_MAX_MS;
    this.deliveryWindowMs = options.deliveryWindowMs ?? DEFAULT_COMPLETION_EVENT_DELIVERY_WINDOW_MS;
    this.consumeTimeoutMs = options.consumeTimeoutMs ?? DEFAULT_CONSUME_TIMEOUT_MS;
    this.sharedRuntime = options.sharedRuntime;
    this.createRuntime = options.createRuntime ?? (profilePath => createWorkspaceRuntime(profilePath, { isolated: true }));
    this.onWorkChanged = options.onWorkChanged;
    for (const [name, value] of [
      ["pollIntervalMs", this.pollIntervalMs],
      ["inboxScanIntervalMs", this.inboxScanIntervalMs],
      ["retryBaseMs", this.retryBaseMs],
      ["retryMaxMs", this.retryMaxMs],
      ["deliveryWindowMs", this.deliveryWindowMs],
      ["consumeTimeoutMs", this.consumeTimeoutMs],
    ] as const) {
      if (!Number.isFinite(value) || value < 0) throw new WaitServiceError("SERVICE_INVALID_OPTION", `${name} must be nonnegative`);
    }
  }

  observedTasks(): number {
    let count = 0;
    for (const entry of this.entries.values()) if (!entry.suspended) count++;
    return count;
  }

  activeTasks(): number {
    let count = 0;
    for (const entry of this.entries.values()) if (!entry.terminal && !entry.suspended) count++;
    return count;
  }

  pendingEvents(): number {
    const suppressed = wakeSnapshotFilter(this.ledgerEvents);
    return this.ledgerEvents.filter(e => e.delivery.status === "pending" && !suppressed(e)).length;
  }

  /** A detached extension must not indefinitely pin the shared daemon. */
  hasRunnableEvents(): boolean {
    const paused = pausedWakeSessions(this.ledgerEvents);
    const suppressed = wakeSnapshotFilter(this.ledgerEvents);
    const now = this.clock.now();
    return this.ledgerEvents.some(e => {
      if (e.delivery.status !== "pending" || suppressed(e)) return false;
      const receipt = receiptDeadline(e, this.consumeTimeoutMs);
      if (receipt === undefined && paused.has(e.sessionId)) return false;
      // A partial scan freezes disk transitions, not the daemon lease.
      // Keep an outstanding send alive to its own deadline, not the job's.
      return !this.ledgerIssues.length || now < (receipt ?? (deliveryWindowStart(e) + this.deliveryWindowMs));
    });
  }

  connectionUnavailableCount(): number {
    let count = 0;
    for (const entry of this.entries.values()) if (entry.connection === "unavailable") count++;
    return count;
  }

  issueCount(): number {
    return this.issues().length;
  }

  issues(): WaitServiceIssueSummary[] {
    const issues: WaitServiceIssueSummary[] = [...this.inboxIssues, ...this.ledgerIssues, ...this.syncIssues.values()];
    for (const entry of this.entries.values()) {
      if (entry.issue) issues.push(issueForEntry(entry, entry.issue));
      if (entry.ackIssue) issues.push(issueForEntry(entry, entry.ackIssue));
    }
    return issues;
  }

  recentError(): { lastError?: string; lastErrorAt?: string } {
    return {
      ...(this.lastError !== undefined ? { lastError: this.lastError } : {}),
      ...(this.lastErrorAt !== undefined ? { lastErrorAt: this.lastErrorAt } : {}),
    };
  }

  private recordError(error: unknown, code?: string): void {
    const message = boundedMessage(error);
    this.lastError = code ? `${code}: ${message}` : message;
    this.lastErrorAt = new Date(this.clock.now()).toISOString();
  }

  private notifyWorkChanged(): void {
    try {
      this.onWorkChanged?.();
    } catch {
      // A listener failure must not break observation.
    }
  }

  private clearEntryTimer(entry: ObservationEntry): void {
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = undefined;
    }
  }

  private clearInboxTimer(): void {
    if (this.inboxTimer) {
      clearTimeout(this.inboxTimer);
      this.inboxTimer = undefined;
    }
  }

  private clearWindowTimer(): void {
    if (this.windowTimer !== undefined) {
      this.clock.clearTimeout(this.windowTimer);
      this.windowTimer = undefined;
    }
  }

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    this.stopping = false;
    try {
      await this.scanInbox();
      await this.syncAcknowledgedEvents();
      this.scheduleWindowTimer();
    } catch (error) {
      this.recordError(error, "OBSERVATION_START_FAILED");
    }
    this.scheduleInboxScan();
  }

  async stop(options: { force?: boolean; timeoutMs?: number } = {}): Promise<void> {
    this.stopping = true;
    this.running = false;
    this.clearInboxTimer();
    this.clearWindowTimer();
    for (const entry of this.entries.values()) this.clearEntryTimer(entry);
    await this.codexWake.stop();
    if (!options.force && this.inFlightCount() > 0) {
      const timeoutMs = options.timeoutMs ?? 1000;
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([
        Promise.allSettled([...this.activeOperations]),
        new Promise<void>(resolveTimeout => { timer = setTimeout(resolveTimeout, timeoutMs); timer.unref?.(); }),
      ]);
      if (timer) clearTimeout(timer);
    }
    const pending = [...this.runtimes.values()];
    this.runtimes.clear();
    await Promise.allSettled(pending.map(async promise => {
      try {
        const runtime = await promise;
        runtime.close();
      } catch {
        // Failed runtime creation has nothing to close.
      }
    }));
    this.entries.clear();
  }

  private readonly activeOperations = new Set<Promise<void>>();

  private inFlightCount(): number {
    return this.activeOperations.size;
  }

  private scheduleInboxScan(): void {
    if (!this.running || this.stopping) return;
    this.clearInboxTimer();
    this.inboxTimer = setTimeout(() => {
      this.inboxTimer = undefined;
      void this.onInboxScanTimer();
    }, Math.max(1, this.inboxScanIntervalMs));
    this.inboxTimer.unref?.();
  }

  private async onInboxScanTimer(): Promise<void> {
    if (!this.running || this.stopping) return;
    try {
      if (!this.maintenanceInFlight) {
        this.maintenanceInFlight = true;
        try {
          const pendingBefore = this.pendingEvents();
          const incomplete = this.ledgerIssues.length > 0;
          const expired = await this.scanInbox(true);
          if (expired.length > 0) {
            this.recordError(`Deferred ${expired.length} expired completion event(s)`, "DELIVERY_WINDOW_EXPIRED");
          }
          await this.syncAcknowledgedEvents(true);
          if (this.acceptingInbox && !this.ledgerIssues.length) {
            void this.codexWake.tick(this.ledgerEvents).catch(() =>
              this.recordError("Cannot verify local notification ledger", "CODEX_WAKE_UNAVAILABLE"));
          }
          this.scheduleWindowTimer();
          if (incomplete || this.ledgerIssues.length || expired.length || this.pendingEvents() !== pendingBefore) {
            this.notifyWorkChanged();
          }
        } finally {
          this.maintenanceInFlight = false;
        }
      }
    } catch (error) {
      this.recordError(error, "INBOX_SCAN_FAILED");
    }
    this.scheduleInboxScan();
  }

  private setInboxIssues(issues: Array<{ file: string; code: string }>): void {
    this.inboxIssues = issues.map(issue => ({
      source: "inbox" as const,
      code: issue.code,
      file: issue.file,
      message: issue.code === "INVALID_JSON" ? "Task observation inbox file is not valid JSON" : "Task observation inbox file is invalid",
    }));
  }

  private async refreshLedger(): Promise<void> {
    this.setLedger(await this.ledgerIndex.scan({ stateDir: this.paths.stateDir }));
  }

  private setLedger(read: CompletionEventReadResult): void {
    this.ledgerEvents = read.events;
    this.ledgerIssues = read.issues.map(issue => ({
      source: "ledger" as const,
      code: issue.code,
      file: issue.file,
      message: completionEventIssueMessage(issue),
    }));
  }

  /** Re-read the ledger after external (delivery) mutations so workload and timers stay accurate. */
  async reloadLedger(): Promise<void> {
    await this.refreshLedger();
    this.scheduleWindowTimer();
    this.notifyWorkChanged();
  }

  private acceptingInbox = true;

  /** Drain existing observers and delivery windows, but leave new work on disk. */
  stopAcceptingInbox(): void {
    this.acceptingInbox = false;
  }

  /** One fresh snapshot for a whole inbox burst, including delivery expiry. */
  private async scanInbox(background = false): Promise<CompletionEvent[]> {
    const read = this.acceptingInbox ? await readTaskObservations({ stateDir: this.paths.stateDir }) : undefined;
    // A clock jump or delayed timer can make work due without changing
    // any files. Maintenance must still expire it, including during drain.
    if (background && (this.nextWindowAt === undefined || this.clock.now() < this.nextWindowAt)
      && await this.ledgerIndex.current(this.paths.eventsDir, this.ledgerEvents)
      && !read?.registrations.some(row => JSON.stringify(this.entries.get(row.registrationId)?.registration) !== JSON.stringify(row))) {
      if (read) this.setInboxIssues(read.issues);
      return [];
    }
    const expired = await this.expireEvents();
    if (!read) return expired;
    this.setInboxIssues(read.issues);
    if (!read.registrations.length) return expired;
    const completed = new Map<string, CompletionEvent>();
    for (const event of this.ledgerEvents) {
      const key = observationKey(event);
      if (!completed.has(key)) completed.set(key, event);
    }
    for (const registration of read.registrations) {
      if (!this.acceptingInbox) break;
      if (this.entries.has(registration.registrationId)) {
        const existing = this.entries.get(registration.registrationId)!;
        if (JSON.stringify(existing.registration) !== JSON.stringify(registration)) {
          existing.issue = { code: "REGISTRATION_CONFLICT", message: "A different registration exists for this task identifier" };
        }
        continue;
      }
      await this.addRegistration(registration, { fromInbox: true, existing: completed.get(observationKey(registration)) });
    }
    return expired;
  }

  private async findEventForRegistration(registration: TaskObservationRegistration): Promise<CompletionEvent | undefined> {
    const read = await readCompletionEvents({ stateDir: this.paths.stateDir }, this.ledgerIndex, registration.jobId);
    return read.events.find(event => event.workspaceId === registration.workspaceId
      && event.jobId === registration.jobId && event.sessionId === registration.sessionId && sameOrigin(event.origin, registration.origin));
  }

  private async addRegistration(
    registration: TaskObservationRegistration,
    options: { fromInbox: true; existing: CompletionEvent | undefined } | { fromInbox: false },
  ): Promise<WaitServiceRegisterTaskResult> {
    const result = (status: WaitServiceRegisterTaskResult["status"], observing: boolean): WaitServiceRegisterTaskResult => ({
      registered: true,
      registrationId: registration.registrationId,
      jobId: registration.jobId,
      workspaceId: registration.workspaceId,
      binding: registration.bindingName ?? registration.workspaceId,
      sessionId: registration.sessionId,
      status,
      observing,
    });
    const existingEvent = options.fromInbox ? options.existing : await this.findEventForRegistration(registration);
    if (existingEvent) {
      // The acknowledgement pass follows inbox discovery; direct admissions check immediately.
      const acknowledged = !options.fromInbox && await this.syncSingleEventAcknowledgement(existingEvent);
      await removeTaskObservationRegistration(registration.registrationId, { stateDir: this.paths.stateDir })
        .catch(error => this.recordError(error, "INBOX_CLEANUP_FAILED"));
      return result(acknowledged ? "acknowledged" : "existing-event", false);
    }
    // Requests already admitted by the server must finish handing off even
    // when a version change has frozen discovery of new on-disk work.
    if (options.fromInbox && !this.acceptingInbox) {
      throw new WaitServiceError("SERVICE_STOPPING", "Registration remains in the inbox for the next service");
    }
    const entry: ObservationEntry = {
      registration,
      connection: "unknown",
      terminal: false,
      retryDelayMs: 0,
      inFlight: false,
    };
    this.entries.set(registration.registrationId, entry);
    this.scheduleEntry(entry, 0);
    this.notifyWorkChanged();
    return result("observing", true);
  }

  /** Reject a different payload for an already observed stable registration id
   * before the caller writes inbox state. */
  assertRegistrationCompatible(registrationInput: TaskObservationRegistration): void {
    const registration = parseTaskObservationRegistration(registrationInput);
    if (!registration) throw new WaitServiceError("SERVICE_INVALID_PARAMS", "Invalid task observation registration");
    const existing = this.entries.get(registration.registrationId);
    if (existing && JSON.stringify(existing.registration) !== JSON.stringify(registration)) {
      existing.issue = { code: "REGISTRATION_CONFLICT", message: "A different registration exists for this task identifier" };
      throw new WaitServiceError("SERVICE_REGISTRATION_CONFLICT", "A different registration already watches this task");
    }
  }

  /** The service (not the calling MCP) owns the delivery home. Never expose
   * the grant or reuse this snapshot when actually sending a notification. */
  async codexWakeEligible(config: WorkspaceConfig, registration: TaskObservationRegistration,
    receiptDeadline: number): Promise<boolean | undefined> {
    // Never spend the final IPC margin on an optional preview. Slow ownership
    // checks, inbox writes and observer admission all count against the deadline.
    const previewMs = 200;
    if (receiptDeadline - this.clock.now() <= previewMs + 100) return undefined;
    let timer: unknown;
    try {
      return await Promise.race([
        this.codexWake.probe(config, registration.origin, registration.sessionId).then(target => target !== undefined),
        new Promise<undefined>(done => { timer = this.clock.setTimeout(() => done(undefined), previewMs); }),
      ]);
    } catch {
      return undefined;
    } finally {
      if (timer !== undefined) this.clock.clearTimeout(timer);
    }
  }

  async registerObservation(registrationInput: TaskObservationRegistration): Promise<WaitServiceRegisterTaskResult> {
    const registration = parseTaskObservationRegistration(registrationInput);
    if (!registration) throw new WaitServiceError("SERVICE_INVALID_PARAMS", "Invalid task observation registration");
    this.assertRegistrationCompatible(registration);
    const existing = this.entries.get(registration.registrationId);
    if (existing) {
      return {
        registered: true,
        registrationId: registration.registrationId,
        jobId: registration.jobId,
        workspaceId: registration.workspaceId,
        binding: registration.bindingName ?? registration.workspaceId,
        sessionId: registration.sessionId,
        status: "already-observing",
        observing: true,
      };
    }
    return this.addRegistration(registration, { fromInbox: false });
  }

  private scheduleEntry(entry: ObservationEntry, delayMs: number): void {
    if (!this.running || this.stopping) return;
    this.clearEntryTimer(entry);
    entry.timer = setTimeout(() => {
      entry.timer = undefined;
      void this.runEntry(entry);
    }, Math.max(0, delayMs));
    entry.timer.unref?.();
  }

  private async runEntry(entry: ObservationEntry): Promise<void> {
    if (!this.running || this.stopping || this.entries.get(entry.registration.registrationId) !== entry || entry.inFlight) return;
    entry.inFlight = true;
    let nextDelayMs = this.pollIntervalMs;
    const operation = (async () => {
      try {
        const outcome = await this.observeOnce(entry);
        if (outcome === "done") return;
        nextDelayMs = outcome.nextDelayMs;
      } catch (error) {
        const delay = this.nextFailureDelay(entry);
        entry.issue = { code: "OBSERVATION_ERROR", message: boundedMessage(error) };
        this.recordError(error, "OBSERVATION_ERROR");
        nextDelayMs = delay;
      } finally {
        entry.inFlight = false;
      }
    })();
    this.activeOperations.add(operation);
    try {
      await operation;
    } finally {
      this.activeOperations.delete(operation);
      if (!this.stopping && this.entries.get(entry.registration.registrationId) === entry) {
        // Keep the durable registration and retry for repairs, but do not pin
        // an idle worker to a missing/replaced local profile or task forever.
        const code = entry.issue?.code;
        const suspended = code === "TASK_RECORD_MISSING" || code === "REGISTRATION_SCOPE_MISMATCH"
          || code === "PROFILE_LOAD_FAILED" || code === "TASK_SCOPE_MISMATCH";
        if (suspended !== Boolean(entry.suspended)) {
          entry.suspended = suspended;
          this.notifyWorkChanged();
        }
        this.scheduleEntry(entry, nextDelayMs);
      }
    }
  }

  private nextFailureDelay(entry: ObservationEntry): number {
    entry.retryDelayMs = entry.retryDelayMs <= 0
      ? this.retryBaseMs
      : Math.min(entry.retryDelayMs * 2, this.retryMaxMs);
    return entry.retryDelayMs;
  }

  private async getRuntime(profilePath: string): Promise<ObservationRuntime> {
    if (this.sharedRuntime) return this.sharedRuntime(profilePath);
    const key = canonicalPath(profilePath);
    let pending = this.runtimes.get(key);
    if (!pending) {
      pending = this.createRuntime(profilePath).then(runtime => {
        if (this.stopping) {
          try { runtime.close(); } catch { /* ignore */ }
        }
        return runtime;
      });
      this.runtimes.set(key, pending);
      pending.catch(() => {
        if (this.runtimes.get(key) === pending) this.runtimes.delete(key);
      });
    }
    return pending;
  }

  private async observeOnce(entry: ObservationEntry): Promise<"done" | { nextDelayMs: number }> {
    if (this.stopping) return { nextDelayMs: this.pollIntervalMs };
    const registration = entry.registration;
    let runtime: ObservationRuntime;
    try {
      runtime = await this.getRuntime(registration.profilePath);
    } catch (error) {
      const code = errorCode(error);
      entry.issue = {
        code: "PROFILE_LOAD_FAILED",
        message: `Could not load observation binding profile (${code ?? "PROFILE_INVALID"}): ${boundedMessage(error)}`,
      };
      entry.lastError = entry.issue.message;
      this.recordError(error, "PROFILE_LOAD_FAILED");
      return { nextDelayMs: this.nextFailureDelay(entry) };
    }
    if (this.stopping) return { nextDelayMs: this.pollIntervalMs };

    const profileBinding = runtime.config.bindingName ?? runtime.config.workspaceId;
    const registrationBinding = registration.bindingName ?? registration.workspaceId;
    if (runtime.config.workspaceId !== registration.workspaceId || profileBinding !== registrationBinding) {
      const message = `Registration scope (${registration.workspaceId}/${registrationBinding}) does not match the binding profile (${runtime.config.workspaceId}/${profileBinding})`;
      entry.issue = { code: "REGISTRATION_SCOPE_MISMATCH", message };
      entry.lastError = message;
      this.recordError(new WaitServiceError("REGISTRATION_SCOPE_MISMATCH", message), "REGISTRATION_SCOPE_MISMATCH");
      return { nextDelayMs: this.nextFailureDelay(entry) };
    }
    let record: TaskRecord;
    try {
      record = await runtime.tasks.record(registration.jobId);
    } catch (error) {
      const code = errorCode(error);
      if (code === "TASK_SCOPE_MISMATCH") {
        const message = `Task record does not match this binding workspace: ${boundedMessage(error)}`;
        entry.issue = { code: "TASK_SCOPE_MISMATCH", message };
        entry.lastError = message;
        this.recordError(error, "TASK_SCOPE_MISMATCH");
      } else {
        entry.issue = {
          code: "TASK_RECORD_MISSING",
          message: `Task record is missing or invalid (${code ?? "TASK_RECORD_MISSING"}): ${boundedMessage(error)}`,
        };
        entry.lastError = entry.issue.message;
        this.recordError(error, "TASK_RECORD_MISSING");
      }
      return { nextDelayMs: this.nextFailureDelay(entry) };
    }
    if (record.workspaceId !== runtime.config.identity || record.sessionId !== registration.sessionId
      || !sameOrigin(record.origin, registration.origin) || !await originMatchesBinding(record.origin, runtime.config)) {
      const message = "Task record belongs to a different workspace or session than the observation registration";
      entry.issue = { code: "TASK_SCOPE_MISMATCH", message };
      entry.lastError = message;
      this.recordError(new WaitServiceError("TASK_SCOPE_MISMATCH", message), "TASK_SCOPE_MISMATCH");
      return { nextDelayMs: this.nextFailureDelay(entry) };
    }
    if (this.stopping) return { nextDelayMs: this.pollIntervalMs };

    const taskDirectory = taskDirectoryFor(runtime.config, registration.jobId);
    const ack = await readAckFile(taskDirectory, registration.jobId);
    if (ack.state === "invalid") {
      entry.ackIssue = { code: "INVALID_ACKNOWLEDGEMENT", message: ack.message ?? "Invalid result acknowledgement" };
    } else {
      entry.ackIssue = undefined;
    }
    if (ack.state === "valid") {
      const existingEvent = await this.findEventForRegistration(registration);
      if (existingEvent) await this.syncSingleEventAcknowledgement(existingEvent);
      await removeTaskObservationRegistration(registration.registrationId, { stateDir: this.paths.stateDir });
      this.finishEntry(entry);
      return "done";
    }
    if (this.stopping) return { nextDelayMs: this.pollIntervalMs };

    if (!entry.reconciled) {
      const reconcile = runtime.tasks.reconcile;
      if (typeof reconcile === "function") {
        try {
          await reconcile.call(runtime.tasks, registration.jobId);
          entry.reconciled = true;
        } catch (error) {
          const code = errorCode(error);
          const message = `Task startup reconcile failed (${code ?? "START_RECONCILE_FAILED"}): ${boundedMessage(error)}`;
          entry.issue = { code: "START_RECONCILE_FAILED", message };
          entry.lastError = message;
          this.recordError(error, "START_RECONCILE_FAILED");
          return { nextDelayMs: this.nextFailureDelay(entry) };
        }
      } else {
        entry.reconciled = true;
      }
      if (record.dispatchGuarded && ack.state === "missing") {
        entry.firstPage = await readFirstPageWindow(taskDirectory);
      }
    }
    // Only the first SSH query yields to the foreground. Keep accepting
    // local ack files at the normal cadence, not just at the end of a long window.
    if (entry.firstPage) {
      const elapsed = this.clock.now() - entry.firstPage.launchedAt;
      const remaining = entry.firstPage.waitMs - elapsed;
      if (elapsed >= 0 && remaining > 0) {
        return { nextDelayMs: Math.min(remaining, DEFAULT_OBSERVATION_POLL_INTERVAL_MS) };
      }
      entry.firstPage = undefined;
    }
    if (this.stopping) return { nextDelayMs: this.pollIntervalMs };

    let task: RemoteTask;
    try {
      task = await runtime.tasks.status(registration.jobId);
    } catch (error) {
      const code = errorCode(error);
      if (code === "JOB_NOT_FOUND" || code === "REGISTRY_CORRUPT") {
        entry.issue = {
          code: "TASK_RECORD_MISSING",
          message: `Task record is missing or invalid (${code}): ${boundedMessage(error)}`,
        };
        entry.lastError = entry.issue.message;
        this.recordError(error, "TASK_RECORD_MISSING");
      } else {
        entry.connection = "unavailable";
        entry.lastError = boundedMessage(error);
        entry.issue = {
          code: "CONNECTION_UNAVAILABLE",
          message: `${code ?? "CONNECTION_UNAVAILABLE"}: ${boundedMessage(error)}`,
        };
        this.recordError(error, code ?? "CONNECTION_UNAVAILABLE");
      }
      return { nextDelayMs: this.nextFailureDelay(entry) };
    }
    if (this.stopping) return { nextDelayMs: this.pollIntervalMs };

    const previousState = entry.taskState;
    const previousConnection = entry.connection;
    entry.connection = "available";
    entry.lastContactAt = new Date(this.clock.now()).toISOString();
    entry.taskState = task.state;
    entry.lastError = undefined;
    entry.issue = undefined;
    entry.retryDelayMs = 0;

    if (!TERMINAL_TASK_STATES.has(task.state)) {
      entry.terminal = false;
      if (previousState !== entry.taskState || previousConnection !== entry.connection) this.notifyWorkChanged();
      // A warm SSH session can beat the worker's final state write by milliseconds.
      // Only the very first successful contact with a new job earns an early recheck.
      const age = this.clock.now() - Date.parse(registration.createdAt);
      const early = previousState === undefined && previousConnection === "unknown"
        && (task.state === "starting" || task.state === "running")
        && this.pollIntervalMs === DEFAULT_OBSERVATION_POLL_INTERVAL_MS && age >= 0 && age < this.pollIntervalMs;
      return { nextDelayMs: early ? 100 : this.pollIntervalMs };
    }

    entry.terminal = true;
    // Re-check acknowledgement right before creating the event so an ack that
    // raced with the status response suppresses a wake event.
    const terminalAck = await readAckFile(taskDirectory, registration.jobId);
    if (terminalAck.state === "valid") {
      const existingEvent = await this.findEventForRegistration(registration);
      if (existingEvent) await this.syncSingleEventAcknowledgement(existingEvent);
      await removeTaskObservationRegistration(registration.registrationId, { stateDir: this.paths.stateDir });
      this.finishEntry(entry);
      return "done";
    }
    if (this.stopping) return { nextDelayMs: this.pollIntervalMs };

    try {
      const completedAt = completedAtIso(task, this.clock.now());
      const eventId = taskEventIdFor(runtime.config.identity, task);
      const state = task.state as CompletionEventState;
      const target = record.origin?.host === "codex" && runtime.config.codexIntegration === "plugin"
        ? await this.codexWake.resolve(runtime.config, record.origin, registration.sessionId) : undefined;
      const event = createCompletionEvent({
        ...(target && { codexWake: { state: "waiting", targetId: target.targetId, observedAt: new Date().toISOString() } }),
        eventId,
        origin: record.origin,
        wakeEligible: canWakeZcode(runtime.config, record),
        jobId: registration.jobId,
        workspaceId: registration.workspaceId,
        ...(registration.bindingName !== undefined ? { bindingName: registration.bindingName } : {}),
        profilePath: registration.profilePath,
        sessionId: registration.sessionId,
        intent: registration.intent,
        commandPreview: typeof record.command === "string" ? record.command : "",
        state,
        ...(typeof task.exitCode === "number" && Number.isFinite(task.exitCode) ? { exitCode: Math.trunc(task.exitCode) } : {}),
        ...(typeof task.reason === "string" && task.reason.length > 0 ? { reason: task.reason.slice(0, 500) } : {}),
        createdAt: Number.isFinite(Date.parse(record.createdAt)) ? record.createdAt : registration.createdAt,
        remoteDurationMs: remoteDurationMs(task),
        completedAt,
      });
      const written = await writeCompletionEvent(event, { stateDir: this.paths.stateDir });
      entry.eventId = written.event.eventId;
      // Close the race where taskAck wrote ack.json after the pre-write check:
      // never leave a pending wake event for an already-acknowledged task.
      const lateAck = await readAckFile(taskDirectory, registration.jobId);
      if (lateAck.state === "valid") {
        const recorded = await getCompletionEvent(written.event.eventId, { stateDir: this.paths.stateDir });
        if (recorded) await this.syncSingleEventAcknowledgement(recorded);
      }
      await removeTaskObservationRegistration(registration.registrationId, { stateDir: this.paths.stateDir });
      await this.refreshLedger();
      this.scheduleWindowTimer();
      this.finishEntry(entry);
      return "done";
    } catch (error) {
      const code = errorCode(error);
      entry.issue = {
        code: code === "JOB_NOT_FOUND" || code === "REGISTRY_CORRUPT" ? "TASK_RECORD_MISSING" : "EVENT_WRITE_FAILED",
        message: `Could not finalize completion event: ${boundedMessage(error)}`,
      };
      entry.lastError = entry.issue.message;
      this.recordError(error, entry.issue.code);
      return { nextDelayMs: this.nextFailureDelay(entry) };
    }
  }

  private finishEntry(entry: ObservationEntry): void {
    this.clearEntryTimer(entry);
    this.entries.delete(entry.registration.registrationId);
    this.notifyWorkChanged();
  }

  private async loadAckConfig(profilePath: string): Promise<WorkspaceConfig> {
    const key = canonicalPath(profilePath);
    const cached = this.ackConfigs.get(key);
    if (cached) return cached;
    const config = await loadWorkspaceConfig(profilePath);
    this.ackConfigs.set(key, config);
    return config;
  }

  /** Confirm an event when its task already has a valid local ack.json. */
  private async syncSingleEventAcknowledgement(event: CompletionEvent): Promise<boolean> {
    if (event.delivery.status === "confirmed") {
      this.syncIssues.delete(`ack:${event.eventId}`);
      return true;
    }
    try {
      const config = await this.loadAckConfig(event.profilePath);
      await assertCompletionOwner(event, config);
      const ack = await readAckFile(taskDirectoryFor(config, event.jobId), event.jobId);
      if (ack.state === "invalid") {
        this.syncIssues.set(`ack:${event.eventId}`, {
          source: "observation",
          code: "INVALID_ACKNOWLEDGEMENT",
          message: ack.message ?? "Invalid result acknowledgement",
          jobId: event.jobId,
          workspaceId: event.workspaceId,
          binding: event.bindingName ?? event.workspaceId,
          sessionId: event.sessionId,
          ...(event.origin && { origin: event.origin }),
        });
        return false;
      }
      if (ack.state === "missing") {
        this.syncIssues.delete(`ack:${event.eventId}`);
        return false;
      }
      this.syncIssues.delete(`ack:${event.eventId}`);
      const updated = await markCompletionEventConfirmed(event.eventId, {}, {
        stateDir: this.paths.stateDir, now: this.clock.now(), consumeTimeoutMs: this.consumeTimeoutMs,
      });
      this.replaceLedgerEvent(updated);
      this.notifyWorkChanged();
      return true;
    } catch (error) {
      this.syncIssues.set(`ack:${event.eventId}`, {
        source: "observation",
        code: errorCode(error) === "EVENT_SCOPE_MISMATCH" ? "EVENT_SCOPE_MISMATCH" : "PROFILE_LOAD_FAILED",
        message: `Could not check acknowledgement for ${event.jobId}: ${boundedMessage(error)}`,
        jobId: event.jobId,
        workspaceId: event.workspaceId,
        binding: event.bindingName ?? event.workspaceId,
        sessionId: event.sessionId,
        ...(event.origin && { origin: event.origin }),
      });
      return false;
    }
  }

  private replaceLedgerEvent(updated: CompletionEvent): void {
    const index = this.ledgerEvents.findIndex(event => event.eventId === updated.eventId);
    if (index >= 0) this.ledgerEvents[index] = updated;
    else this.ledgerEvents.push(updated);
  }

  /** Install the already durable claim synchronously before the server replies. */
  recordClaim(events: CompletionEvent[]): void {
    for (const event of events) this.replaceLedgerEvent(event);
    this.scheduleWindowTimer();
  }

  /** An MCP may have written ack.json after the extension's last poll. */
  async syncClaimAcknowledgements(sessionId: string, eventIds: string[]): Promise<void> {
    this.ackConfigs.clear();
    for (const eventId of eventIds) {
      const event = await getCompletionEvent(eventId, { stateDir: this.paths.stateDir });
      if (event?.sessionId === sessionId && event.wakeEligible !== false) await this.syncSingleEventAcknowledgement(event);
    }
  }

  async syncAcknowledgedEvents(background = false): Promise<void> {
    this.ackConfigs.clear();
    const now = this.clock.now();
    const activeOnly = background && now < this.nextFullAckCheck;
    if (!activeOnly) this.nextFullAckCheck = now + 15000;
    let changed = false;
    const suppressed = wakeSnapshotFilter(this.ledgerEvents);
    for (const event of [...this.ledgerEvents]) {
      if (event.delivery.status === "confirmed") continue;
      // Dormant history has no immediate delivery work. Explicit queries,
      // taskAck, startup and claim-time checks never take this shortcut.
      const d = event.delivery;
      if (activeOnly && (suppressed(event) || d.coveredAt || d.consumedAt
        || (d.status === "deferred" && d.attempts > 0))) continue;
      const wasConfirmed = await this.syncSingleEventAcknowledgement(event);
      if (wasConfirmed) changed = true;
    }
    if (changed) {
      this.scheduleWindowTimer();
      this.notifyWorkChanged();
    }
  }

  /**
   * Reconcile an explicit `taskAck`: confirm any existing completion event for
   * the acknowledged task and stop observing it (the ack file suppresses any
   * completion event that has not been written yet).
   */
  async reconcileTaskAcknowledgement(workspaceId: string, jobId: string, sessionId: string, origin?: TaskOrigin): Promise<void> {
    if (this.stopping) return;
    for (const entry of [...this.entries.values()]) {
      const registration = entry.registration;
      if (registration.workspaceId !== workspaceId || registration.jobId !== jobId
        || registration.sessionId !== sessionId || !sameOrigin(registration.origin, origin)) continue;
      try {
        const runtime = await this.getRuntime(registration.profilePath);
        const ack = await readAckFile(taskDirectoryFor(runtime.config, jobId), jobId);
        if (ack.state !== "valid") continue;
        const existingEvent = await this.findEventForRegistration(registration);
        if (existingEvent) await this.syncSingleEventAcknowledgement(existingEvent);
        await removeTaskObservationRegistration(registration.registrationId, { stateDir: this.paths.stateDir });
        this.finishEntry(entry);
      } catch (error) {
        this.recordError(error, "ACK_RECONCILE_FAILED");
      }
    }
    await this.syncAcknowledgedEvents();
    this.notifyWorkChanged();
  }

  private async expireEvents(): Promise<CompletionEvent[]> {
    const read = await readAndDeferExpiredEvents({
      stateDir: this.paths.stateDir,
      now: this.clock.now(),
      deliveryWindowMs: this.deliveryWindowMs,
      consumeTimeoutMs: this.consumeTimeoutMs,
    }, this.ledgerIndex);
    this.setLedger(read);
    return read.transferred;
  }

  private scheduleWindowTimer(): void {
    if (!this.running || this.stopping) return;
    this.clearWindowTimer();
    const now = this.clock.now();
    let earliest: number | undefined;
    const paused = pausedWakeSessions(this.ledgerEvents);
    const suppressed = wakeSnapshotFilter(this.ledgerEvents);
    for (const event of this.ledgerEvents) {
      if (suppressed(event)) continue;
      const receipt = receiptDeadline(event, this.consumeTimeoutMs);
      if (receipt === undefined && (event.delivery.status !== "pending" || paused.has(event.sessionId))) continue;
      const deadline = receipt ?? (deliveryWindowStart(event) + this.deliveryWindowMs);
      if (earliest === undefined || deadline < earliest) earliest = deadline;
    }
    this.nextWindowAt = earliest;
    if (earliest === undefined) return;
    this.windowTimer = this.clock.setTimeout(() => {
      this.windowTimer = undefined;
      void this.runWindowTick();
    }, Math.max(this.ledgerIssues.length ? 1000 : 0, earliest - now));
  }

  private async runWindowTick(): Promise<void> {
    if (this.stopping) return;
    try {
      await this.expireEvents();
      this.notifyWorkChanged();
    } catch (error) {
      this.recordError(error, "LEDGER_TRANSITION_FAILED");
    }
    this.scheduleWindowTimer();
  }

  async list(scope: WaitServiceScope = {}): Promise<WaitServiceListResult> {
    await this.expireEvents();
    await this.syncAcknowledgedEvents();
    const events = this.ledgerEvents.filter(event => completionEventMatchesScope(event, scope));
    const eventsByJob = new Map(events.map(event => [observationKey(event), event]));
    const tasks: ObservationTaskSummary[] = [];
    for (const entry of this.entries.values()) {
      const registration = entry.registration;
      if (!completionEventMatchesScope(registration, scope)) continue;
      const event = eventsByJob.get(observationKey(registration));
      tasks.push({
        registrationId: registration.registrationId,
        jobId: registration.jobId,
        workspaceId: registration.workspaceId,
        binding: registration.bindingName ?? registration.workspaceId,
        sessionId: registration.sessionId,
        ...(registration.origin && { origin: registration.origin }),
        intent: registration.intent,
        state: entry.suspended ? "suspended" : entry.taskState ?? "observing",
        createdAt: registration.createdAt,
        lastContactAt: entry.lastContactAt ?? null,
        connection: entry.connection,
        eventId: event?.eventId ?? null,
        deliveryStatus: event?.delivery.status ?? null,
        ...(entry.lastError !== undefined ? { lastError: entry.lastError } : {}),
      });
    }
    const filteredEvents: CompletionEventSummary[] = events.map(summarizeCompletionEvent);
    const issues = this.issues().filter(issue => issueMatchesScope(issue, scope));
    this.scheduleWindowTimer();
    return {
      tasks,
      events: filteredEvents,
      ...(issues.length > 0 ? { issues } : {}),
    };
  }
}
