import { randomUUID } from "node:crypto";
import { open, readFile, readdir, rename, unlink } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import {
  chmodPrivateFile,
  ensureWaitServiceDirectories,
  isMissingError,
  resolveWaitServiceStateDir,
  waitServicePaths,
  type WaitServicePaths,
  type WaitServiceStateDirOptions,
} from "./wait-service-common.js";

/**
 * Wake ledger for command-task completion events (#64, consumed by #65).
 *
 * Files live in `~/.ssh-mcp-agent/service/events/<eventId>.json` (0600, atomic
 * temp-file + rename) and use a strict schemaVersion 1 shape. `eventId` is
 * always produced by TaskService.status() from
 * sha256(JSON.stringify([workspaceId, jobId, state, completedAt])) and is
 * written once; delivery progress is updated in place without changing the
 * completion identity. `commandPreview` is bounded and never contains env,
 * stdout or stderr.
 *
 * Delivery statuses:
 * - pending: immediately deliverable; still inside the retry window
 * - deferred: the retry window elapsed without delivery; recovery paths read it
 * - delivered: wake input was accepted (inputId identifies the accepted input)
 * - confirmed: the task result was acknowledged; never counted as pending
 */
export const COMPLETION_EVENT_SCHEMA_VERSION = 1 as const;
export const COMPLETION_EVENT_DELIVERY_STATUSES = ["pending", "deferred", "delivered", "confirmed"] as const;
export type CompletionEventDeliveryStatus = (typeof COMPLETION_EVENT_DELIVERY_STATUSES)[number];
export const COMPLETION_EVENT_STATES = ["exited", "cancelled", "interrupted"] as const;
export type CompletionEventState = (typeof COMPLETION_EVENT_STATES)[number];
export const MAX_COMMAND_PREVIEW_CHARS = 200;
/** How long a pending event stays immediately deliverable before becoming deferred (5 minutes). */
export const DEFAULT_COMPLETION_EVENT_DELIVERY_WINDOW_MS = 5 * 60 * 1000;
export const COMPLETION_EVENT_OUTPUT_HINT = "Read stdout/stderr with remote_output and verify state with remote_status; call remote_ack after handling the result.";
export const COMPLETION_EVENT_NEXT_ACTION = {
  readOutput: "remote_output",
  checkStatus: "remote_status",
  acknowledge: "remote_ack",
} as const;

export interface CompletionEventNextAction {
  readOutput: string;
  checkStatus: string;
  acknowledge: string;
}

export interface CompletionEventDelivery {
  status: CompletionEventDeliveryStatus;
  attempts: number;
  nextAttemptAt?: string;
  lastAttemptAt?: string;
  deliveredAt?: string;
  inputId?: string;
  lastError?: string;
}

export interface CompletionEvent {
  schemaVersion: 1;
  eventId: string;
  jobId: string;
  /** Profile workspaceId (the scope used by remote_service/service list). */
  workspaceId: string;
  bindingName?: string;
  /** Absolute profile path; kept for offline acknowledgement reconciliation, omitted from list summaries. */
  profilePath: string;
  sessionId: string;
  intent: string;
  commandPreview: string;
  state: CompletionEventState;
  exitCode?: number;
  reason?: string;
  /** Task creation/start timestamp (ISO-8601). */
  createdAt: string;
  /** Remote terminal timestamp (ISO-8601), converted from remote completedAt seconds. */
  completedAt: string;
  durationMs: number;
  outputHint: string;
  nextAction: CompletionEventNextAction;
  delivery: CompletionEventDelivery;
}

export interface CreateCompletionEventInput {
  eventId: string;
  jobId: string;
  workspaceId: string;
  bindingName?: string;
  profilePath: string;
  sessionId: string;
  intent: string;
  commandPreview: string;
  state: CompletionEventState;
  exitCode?: number;
  reason?: string;
  createdAt: string;
  completedAt: string;
  outputHint?: string;
  nextAction?: CompletionEventNextAction;
  delivery?: CompletionEventDelivery;
}

export interface CompletionEventIssue {
  file: string;
  code: "INVALID_JSON" | "INVALID_EVENT";
}

export interface CompletionEventReadResult {
  events: CompletionEvent[];
  issues: CompletionEventIssue[];
}

export interface CompletionEventFilter {
  workspaceId?: string;
  /** Effective binding name (bindingName when named, otherwise workspaceId). */
  binding?: string;
  sessionId?: string;
}

export interface CompletionEventSummary {
  eventId: string;
  jobId: string;
  workspaceId: string;
  binding: string;
  sessionId: string;
  intent: string;
  commandPreview: string;
  state: CompletionEventState;
  exitCode?: number;
  reason?: string;
  createdAt: string;
  completedAt: string;
  durationMs: number;
  outputHint: string;
  nextAction: CompletionEventNextAction;
  delivery: CompletionEventDelivery;
}

export class CompletionEventStoreError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
    this.name = "CompletionEventStoreError";
  }
}

const EVENT_ID_PATTERN = /^[0-9a-f]{64}$/;
const JOB_ID_PATTERN = /^[A-Za-z0-9_-]{1,80}$/;
const EVENT_KEYS = new Set([
  "schemaVersion", "eventId", "jobId", "workspaceId", "bindingName", "profilePath",
  "sessionId", "intent", "commandPreview", "state", "exitCode", "reason",
  "createdAt", "completedAt", "durationMs", "outputHint", "nextAction", "delivery",
]);
const DELIVERY_KEYS = new Set([
  "status", "attempts", "nextAttemptAt", "lastAttemptAt", "deliveredAt", "inputId", "lastError",
]);
const NEXT_ACTION_KEYS = new Set(["readOutput", "checkStatus", "acknowledge"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown, max?: number): value is string {
  return typeof value === "string" && value.length > 0 && !value.includes("\0")
    && (max === undefined || value.length <= max);
}

function validTimestamp(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && Number.isFinite(Date.parse(value));
}

function validOptionalTimestamp(value: unknown): boolean {
  return value === undefined || validTimestamp(value);
}

/** Normalize a command into a single-line bounded preview; never includes env or logs. */
export function boundedCommandPreview(command: string, maxChars = MAX_COMMAND_PREVIEW_CHARS): string {
  const singleLine = String(command).replace(/\s+/g, " ").trim();
  return singleLine.slice(0, maxChars);
}

function parseNextAction(value: unknown): CompletionEventNextAction | undefined {
  if (!isRecord(value)) return undefined;
  for (const key of Object.keys(value)) {
    if (!NEXT_ACTION_KEYS.has(key)) return undefined;
  }
  if (!nonEmptyString(value.readOutput, 80) || !nonEmptyString(value.checkStatus, 80)
    || !nonEmptyString(value.acknowledge, 80)) return undefined;
  return {
    readOutput: value.readOutput,
    checkStatus: value.checkStatus,
    acknowledge: value.acknowledge,
  };
}

function parseDelivery(value: unknown): CompletionEventDelivery | undefined {
  if (!isRecord(value)) return undefined;
  for (const key of Object.keys(value)) {
    if (!DELIVERY_KEYS.has(key)) return undefined;
  }
  if (typeof value.status !== "string"
    || !(COMPLETION_EVENT_DELIVERY_STATUSES as readonly string[]).includes(value.status)) return undefined;
  if (typeof value.attempts !== "number" || !Number.isSafeInteger(value.attempts) || value.attempts < 0) return undefined;
  if (!validOptionalTimestamp(value.nextAttemptAt) || !validOptionalTimestamp(value.lastAttemptAt)
    || !validOptionalTimestamp(value.deliveredAt)) return undefined;
  if (value.inputId !== undefined && !nonEmptyString(value.inputId, 256)) return undefined;
  if (value.lastError !== undefined && !nonEmptyString(value.lastError, 500)) return undefined;
  return {
    status: value.status as CompletionEventDeliveryStatus,
    attempts: value.attempts,
    ...(value.nextAttemptAt !== undefined ? { nextAttemptAt: value.nextAttemptAt as string } : {}),
    ...(value.lastAttemptAt !== undefined ? { lastAttemptAt: value.lastAttemptAt as string } : {}),
    ...(value.deliveredAt !== undefined ? { deliveredAt: value.deliveredAt as string } : {}),
    ...(value.inputId !== undefined ? { inputId: value.inputId as string } : {}),
    ...(value.lastError !== undefined ? { lastError: value.lastError as string } : {}),
  };
}

/** Strictly validate a stored completion event; returns a normalized copy or undefined. */
export function parseCompletionEvent(value: unknown): CompletionEvent | undefined {
  if (!isRecord(value)) return undefined;
  for (const key of Object.keys(value)) {
    if (!EVENT_KEYS.has(key)) return undefined;
  }
  if (value.schemaVersion !== COMPLETION_EVENT_SCHEMA_VERSION) return undefined;
  if (typeof value.eventId !== "string" || !EVENT_ID_PATTERN.test(value.eventId)) return undefined;
  if (typeof value.jobId !== "string" || !JOB_ID_PATTERN.test(value.jobId)) return undefined;
  if (!nonEmptyString(value.workspaceId, 128)) return undefined;
  if (value.bindingName !== undefined && !nonEmptyString(value.bindingName, 64)) return undefined;
  if (!nonEmptyString(value.profilePath) || !isAbsolute(value.profilePath)) return undefined;
  if (!nonEmptyString(value.sessionId, 256)) return undefined;
  if (typeof value.intent !== "string" || value.intent.includes("\0")) return undefined;
  if (typeof value.commandPreview !== "string" || value.commandPreview.length > MAX_COMMAND_PREVIEW_CHARS
    || value.commandPreview.includes("\0")) return undefined;
  if (typeof value.state !== "string"
    || !(COMPLETION_EVENT_STATES as readonly string[]).includes(value.state)) return undefined;
  if (value.exitCode !== undefined
    && (typeof value.exitCode !== "number" || !Number.isSafeInteger(value.exitCode))) return undefined;
  if (value.reason !== undefined && !nonEmptyString(value.reason, 500)) return undefined;
  if (!validTimestamp(value.createdAt) || !validTimestamp(value.completedAt)) return undefined;
  if (typeof value.durationMs !== "number" || !Number.isSafeInteger(value.durationMs) || value.durationMs < 0) return undefined;
  if (!nonEmptyString(value.outputHint, 500)) return undefined;
  const nextAction = parseNextAction(value.nextAction);
  if (!nextAction) return undefined;
  const delivery = parseDelivery(value.delivery);
  if (!delivery) return undefined;
  return {
    schemaVersion: 1,
    eventId: value.eventId,
    jobId: value.jobId,
    workspaceId: value.workspaceId,
    ...(value.bindingName !== undefined ? { bindingName: value.bindingName as string } : {}),
    profilePath: value.profilePath,
    sessionId: value.sessionId,
    intent: value.intent,
    commandPreview: value.commandPreview,
    state: value.state as CompletionEventState,
    ...(value.exitCode !== undefined ? { exitCode: value.exitCode as number } : {}),
    ...(value.reason !== undefined ? { reason: value.reason as string } : {}),
    createdAt: value.createdAt,
    completedAt: value.completedAt,
    durationMs: value.durationMs,
    outputHint: value.outputHint,
    nextAction,
    delivery,
  };
}

export function createCompletionEvent(input: CreateCompletionEventInput): CompletionEvent {
  const created = Date.parse(input.createdAt);
  const completed = Date.parse(input.completedAt);
  const durationMs = Number.isFinite(created) && Number.isFinite(completed)
    ? Math.max(0, Math.round(completed - created))
    : NaN;
  const event: CompletionEvent = {
    schemaVersion: 1,
    eventId: input.eventId,
    jobId: input.jobId,
    workspaceId: input.workspaceId,
    ...(input.bindingName !== undefined ? { bindingName: input.bindingName } : {}),
    profilePath: input.profilePath,
    sessionId: input.sessionId,
    intent: input.intent,
    commandPreview: boundedCommandPreview(input.commandPreview),
    state: input.state,
    ...(input.exitCode !== undefined ? { exitCode: input.exitCode } : {}),
    ...(input.reason !== undefined ? { reason: input.reason } : {}),
    createdAt: input.createdAt,
    completedAt: input.completedAt,
    durationMs,
    outputHint: input.outputHint ?? COMPLETION_EVENT_OUTPUT_HINT,
    nextAction: input.nextAction ?? { ...COMPLETION_EVENT_NEXT_ACTION },
    delivery: input.delivery ?? { status: "pending", attempts: 0 },
  };
  const parsed = parseCompletionEvent(event);
  if (!parsed) throw new Error("Invalid completion event input");
  return parsed;
}

function documentPaths(options: WaitServiceStateDirOptions): WaitServicePaths {
  return waitServicePaths(resolveWaitServiceStateDir(options));
}

export function completionEventPath(paths: Pick<WaitServicePaths, "eventsDir">, eventId: string): string {
  if (!EVENT_ID_PATTERN.test(eventId)) throw new Error("Invalid completion event identifier");
  return join(paths.eventsDir, `${eventId}.json`);
}

export interface WriteCompletionEventResult {
  event: CompletionEvent;
  path: string;
  created: boolean;
}

// Serialize mutations per state directory within this process so concurrent
// idempotent writes/updates cannot interleave read-modify-write cycles.
const eventQueues = new Map<string, Promise<void>>();

async function withEventQueue<T>(key: string, operation: () => Promise<T>): Promise<T> {
  const previous = eventQueues.get(key) ?? Promise.resolve();
  const result = previous.then(operation, operation);
  const tail = result.then(() => undefined, () => undefined);
  eventQueues.set(key, tail);
  try {
    return await result;
  } finally {
    if (eventQueues.get(key) === tail) eventQueues.delete(key);
  }
}

async function writeEventFile(target: string, serialized: string): Promise<void> {
  const temporary = `${target}.${randomUUID()}.tmp`;
  try {
    const handle = await open(temporary, "wx", 0o600);
    try {
      await handle.writeFile(serialized);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await chmodPrivateFile(temporary);
    for (let attempt = 0; ; attempt++) {
      try {
        await rename(temporary, target);
        break;
      } catch (error) {
        const fault = error as NodeJS.ErrnoException;
        if (process.platform !== "win32" || (fault.code !== "EPERM" && fault.code !== "EBUSY")) throw error;
        if (attempt === 4) throw error;
        await new Promise(resolveDelay => setTimeout(resolveDelay, 25 * 2 ** attempt));
      }
    }
    await chmodPrivateFile(target);
  } finally {
    await unlink(temporary).catch(() => undefined);
  }
}

/** Atomically and idempotently write a completion event (0600 file, temp file + rename). */
export async function writeCompletionEvent(
  eventInput: CompletionEvent,
  options: WaitServiceStateDirOptions = {},
): Promise<WriteCompletionEventResult> {
  const event = parseCompletionEvent(eventInput);
  if (!event) throw new CompletionEventStoreError("EVENT_INVALID", "Invalid completion event");
  const paths = documentPaths(options);
  await ensureWaitServiceDirectories(paths);
  const target = completionEventPath(paths, event.eventId);
  return withEventQueue(paths.stateDir, async () => {
    try {
      const existingText = await readFile(target, "utf8");
      let existing: CompletionEvent | undefined;
      try {
        existing = parseCompletionEvent(JSON.parse(existingText));
      } catch {
        existing = undefined;
      }
      if (existing) {
        await chmodPrivateFile(target);
        return { event: existing, path: target, created: false };
      }
    } catch (error) {
      if (!isMissingError(error)) throw error;
    }
    await writeEventFile(target, JSON.stringify(event));
    return { event, path: target, created: true };
  });
}

/** Read every valid event in the ledger; corrupt files are reported separately. Read-only. */
export async function readCompletionEvents(
  options: WaitServiceStateDirOptions = {},
): Promise<CompletionEventReadResult> {
  const paths = documentPaths(options);
  let entries;
  try {
    entries = await readdir(paths.eventsDir, { withFileTypes: true });
  } catch (error) {
    if (isMissingError(error)) return { events: [], issues: [] };
    throw error;
  }
  const events: CompletionEvent[] = [];
  const issues: CompletionEventIssue[] = [];
  const files = entries
    .filter(entry => entry.isFile() && entry.name.endsWith(".json"))
    .map(entry => entry.name)
    .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
  for (const file of files) {
    let raw: unknown;
    try {
      raw = JSON.parse(await readFile(join(paths.eventsDir, file), "utf8"));
    } catch {
      issues.push({ file, code: "INVALID_JSON" });
      continue;
    }
    const parsed = parseCompletionEvent(raw);
    if (!parsed || file !== `${parsed.eventId}.json`) {
      issues.push({ file, code: "INVALID_EVENT" });
      continue;
    }
    events.push(parsed);
  }
  events.sort((left, right) => left.completedAt.localeCompare(right.completedAt)
    || left.createdAt.localeCompare(right.createdAt)
    || left.jobId.localeCompare(right.jobId)
    || left.eventId.localeCompare(right.eventId));
  return { events, issues };
}

export async function getCompletionEvent(
  eventId: string,
  options: WaitServiceStateDirOptions = {},
): Promise<CompletionEvent | undefined> {
  if (!EVENT_ID_PATTERN.test(eventId)) return undefined;
  const paths = documentPaths(options);
  try {
    return parseCompletionEvent(JSON.parse(await readFile(completionEventPath(paths, eventId), "utf8")));
  } catch (error) {
    if (isMissingError(error)) return undefined;
    return undefined;
  }
}

export type CompletionEventDeliveryPatch = Partial<CompletionEventDelivery>;
export type CompletionEventDeliveryUpdater =
  | CompletionEventDeliveryPatch
  | ((delivery: CompletionEventDelivery) => CompletionEventDeliveryPatch);

function isDeliveryPatchKey(key: string): key is keyof CompletionEventDelivery {
  return DELIVERY_KEYS.has(key);
}

function applyDeliveryPatch(
  existing: CompletionEventDelivery,
  update: CompletionEventDeliveryUpdater,
): CompletionEventDelivery {
  const patch = typeof update === "function" ? update({ ...existing }) : update;
  if (!isRecord(patch)) throw new CompletionEventStoreError("EVENT_INVALID", "Invalid delivery update");
  const next: Record<string, unknown> = { ...existing };
  for (const [key, value] of Object.entries(patch)) {
    if (!isDeliveryPatchKey(key)) throw new CompletionEventStoreError("EVENT_INVALID", `Unknown delivery field: ${key}`);
    if (value === undefined) delete next[key];
    else next[key] = value;
  }
  return next as unknown as CompletionEventDelivery;
}

async function updateEventDeliveryFile(
  eventId: string,
  update: CompletionEventDeliveryUpdater,
  paths: WaitServicePaths,
): Promise<{ event: CompletionEvent; changed: boolean }> {
  if (!EVENT_ID_PATTERN.test(eventId)) throw new CompletionEventStoreError("EVENT_NOT_FOUND", "Completion event not found");
  const target = completionEventPath(paths, eventId);
  let existing: CompletionEvent;
  try {
    const parsed = parseCompletionEvent(JSON.parse(await readFile(target, "utf8")));
    if (!parsed) throw new CompletionEventStoreError("EVENT_INVALID", "Stored completion event is invalid");
    existing = parsed;
  } catch (error) {
    if (error instanceof CompletionEventStoreError) throw error;
    if (isMissingError(error)) throw new CompletionEventStoreError("EVENT_NOT_FOUND", "Completion event not found");
    throw error;
  }
  const delivery = applyDeliveryPatch(existing.delivery, update);
  const parsed = parseCompletionEvent({ ...existing, delivery });
  if (!parsed) throw new CompletionEventStoreError("EVENT_INVALID", "Updated completion event is invalid");
  if (JSON.stringify(parsed) === JSON.stringify(existing)) return { event: existing, changed: false };
  await writeEventFile(target, JSON.stringify(parsed));
  return { event: parsed, changed: true };
}

/** Atomically update an event's delivery block; missing events raise EVENT_NOT_FOUND. */
export async function updateCompletionEventDelivery(
  eventId: string,
  update: CompletionEventDeliveryUpdater,
  options: WaitServiceStateDirOptions = {},
): Promise<CompletionEvent> {
  const paths = documentPaths(options);
  return withEventQueue(paths.stateDir, async () => {
    const result = await updateEventDeliveryFile(eventId, update, paths);
    return result.event;
  });
}

export interface CompletionEventWindowOptions extends WaitServiceStateDirOptions {
  now?: number;
  deliveryWindowMs?: number;
}

function eventCompletedMs(event: CompletionEvent): number {
  const parsed = Date.parse(event.completedAt);
  return Number.isFinite(parsed) ? parsed : Date.parse(event.createdAt);
}

export function isCompletionEventImmediate(
  event: CompletionEvent,
  nowMs: number = Date.now(),
  deliveryWindowMs: number = DEFAULT_COMPLETION_EVENT_DELIVERY_WINDOW_MS,
): boolean {
  if (event.delivery.status !== "pending") return false;
  return nowMs < eventCompletedMs(event) + Math.max(0, deliveryWindowMs);
}

/** Persist pending -> deferred for events whose retry window elapsed. */
export async function deferExpiredCompletionEvents(
  options: CompletionEventWindowOptions = {},
): Promise<CompletionEvent[]> {
  const nowMs = options.now ?? Date.now();
  const windowMs = options.deliveryWindowMs ?? DEFAULT_COMPLETION_EVENT_DELIVERY_WINDOW_MS;
  const paths = documentPaths(options);
  const read = await readCompletionEvents(options);
  const transferred: CompletionEvent[] = [];
  for (const event of read.events) {
    if (event.delivery.status !== "pending") continue;
    if (isCompletionEventImmediate(event, nowMs, windowMs)) continue;
    const result = await withEventQueue(paths.stateDir, async () => {
      const updated = await updateEventDeliveryFile(event.eventId, current => (
        current.status === "pending" ? { status: "deferred" } : {}
      ), paths);
      return updated;
    });
    if (result.changed) transferred.push(result.event);
  }
  return transferred;
}

export interface MarkCompletionEventDeliveredInput {
  inputId?: string;
  deliveredAt?: string;
  at?: string;
  attempts?: number;
}

/** #65 helper: record that the wake input was accepted by the host. */
export async function markCompletionEventDelivered(
  eventId: string,
  input: MarkCompletionEventDeliveredInput = {},
  options: WaitServiceStateDirOptions = {},
): Promise<CompletionEvent> {
  const at = input.deliveredAt ?? input.at ?? new Date().toISOString();
  return updateCompletionEventDelivery(eventId, {
    status: "delivered",
    ...(input.attempts !== undefined ? { attempts: input.attempts } : {}),
    ...(input.at !== undefined ? { lastAttemptAt: input.at } : {}),
    deliveredAt: at,
    ...(input.inputId !== undefined ? { inputId: input.inputId } : {}),
    nextAttemptAt: undefined,
    lastError: undefined,
  }, options);
}

/** #65 helper: mark an event confirmed after the task result was acknowledged. */
export async function markCompletionEventConfirmed(
  eventId: string,
  input: { at?: string } = {},
  options: WaitServiceStateDirOptions = {},
): Promise<CompletionEvent> {
  return updateCompletionEventDelivery(eventId, {
    status: "confirmed",
    ...(input.at !== undefined ? { lastAttemptAt: input.at } : {}),
    nextAttemptAt: undefined,
  }, options);
}

export function completionEventMatchesScope(event: CompletionEvent, filter: CompletionEventFilter = {}): boolean {
  if (filter.workspaceId !== undefined && event.workspaceId !== filter.workspaceId) return false;
  if (filter.binding !== undefined && (event.bindingName ?? event.workspaceId) !== filter.binding) return false;
  if (filter.sessionId !== undefined && event.sessionId !== filter.sessionId) return false;
  return true;
}

export async function listCompletionEvents(
  filter: CompletionEventFilter = {},
  options: WaitServiceStateDirOptions = {},
): Promise<CompletionEvent[]> {
  const read = await readCompletionEvents(options);
  return read.events.filter(event => completionEventMatchesScope(event, filter));
}

/** Events still in the immediate delivery window (read-only; does not persist transitions). */
export async function listImmediateCompletionEvents(
  options: CompletionEventWindowOptions = {},
): Promise<CompletionEvent[]> {
  const nowMs = options.now ?? Date.now();
  const windowMs = options.deliveryWindowMs ?? DEFAULT_COMPLETION_EVENT_DELIVERY_WINDOW_MS;
  const read = await readCompletionEvents(options);
  return read.events.filter(event => isCompletionEventImmediate(event, nowMs, windowMs));
}

/** List-safe summary: omits profilePath and any non-event data (no env or logs exist in the schema). */
export function summarizeCompletionEvent(event: CompletionEvent): CompletionEventSummary {
  return {
    eventId: event.eventId,
    jobId: event.jobId,
    workspaceId: event.workspaceId,
    binding: event.bindingName ?? event.workspaceId,
    sessionId: event.sessionId,
    intent: event.intent,
    commandPreview: event.commandPreview,
    state: event.state,
    ...(event.exitCode !== undefined ? { exitCode: event.exitCode } : {}),
    ...(event.reason !== undefined ? { reason: event.reason } : {}),
    createdAt: event.createdAt,
    completedAt: event.completedAt,
    durationMs: event.durationMs,
    outputHint: event.outputHint,
    nextAction: { ...event.nextAction },
    delivery: { ...event.delivery },
  };
}
