import {
  resolveWaitServiceStateDir,
  waitServicePaths,
} from "./wait-service-common.js";
import {
  COMPLETION_EVENT_DELIVERY_OUTCOMES,
  COMPLETION_EVENT_REQUEST_ID_PATTERN,
  DEFAULT_COMPLETION_EVENT_DELIVERY_WINDOW_MS,
  CompletionEventStoreError,
  assertCompletionOwner,
  completionEventPath,
  parseCompletionEvent,
  deliveryWindowStart,
  holdsWake,
  pausedWakeSessions,
  coverWakeBacklogLocked,
  wakeSnapshotFilter,
  type WakeWatch,
  isCompletionEventDeliveryUnresolved,
  refreshWaitingWindowsLocked,
  scanLedger,
  type LedgerOptions,
  readWakeLedger,
  withCompletionEventStoreLock,
  writeCompletionEventDocument,
  type CompletionEvent,
  type CompletionEventDelivery,
  type CompletionEventDeliveryOutcome,
} from "./wait-service-events.js";

/**
 * #65 wake-delivery state machine over the completion-event ledger.
 *
 * Single writer: the shared wait service applies these mutations under the
 * per-state-directory event store lock. The extension only asks the service
 * to claim attempts and reports outcomes; it never writes `events/` itself.
 *
 * State rules:
 * - Deliverable: pending events due for retry (attempts < maxAttempts and
 *   nextAttemptAt elapsed), plus deferred events that were never attempted
 *   (catch-up after extension/service downtime). Unresolved attempts and
 *   delivered/confirmed events are never deliverable.
 * - Claim persists attempts/requestId/attemptAt BEFORE the host call, so a
 *   crash after sending can never lead to a blind resend.
 * - Retryable outcomes (rejected/not-granted/forbidden/unavailable) stay
 *   pending with bounded exponential backoff until maxAttempts or the delivery
 *   window elapses, then become deferred for recovery without blocking idle
 *   exit.
 * - Unknown outcomes and unreported attempts become deferred with
 *   outcome "unknown"; they stay visible in summaries/lists and are never
 *   automatically re-delivered.
 */
export const DEFAULT_MAX_DELIVERY_ATTEMPTS = 5;
export const DEFAULT_DELIVERY_RETRY_BASE_MS = 1000;
export const DEFAULT_DELIVERY_RETRY_MAX_MS = 30000;
export const MAX_DELIVERY_BATCH_EVENTS = 50;
export const RETRYABLE_DELIVERY_OUTCOMES = ["rejected", "not-granted", "forbidden", "unavailable"] as const;
export type RetryableDeliveryOutcome = (typeof RETRYABLE_DELIVERY_OUTCOMES)[number];

const EVENT_ID_PATTERN = /^[0-9a-f]{64}$/;

export interface DeliveryPolicyOptions extends LedgerOptions {
  now?: number;
  deliveryWindowMs?: number;
  consumeTimeoutMs?: number;
  maxAttempts?: number;
  retryBaseMs?: number;
  retryMaxMs?: number;
}

interface ResolvedDeliveryPolicy {
  now: number;
  deliveryWindowMs: number;
  maxAttempts: number;
  retryBaseMs: number;
  retryMaxMs: number;
}

function resolvePolicy(options: DeliveryPolicyOptions = {}): ResolvedDeliveryPolicy {
  const policy = {
    now: options.now ?? Date.now(),
    deliveryWindowMs: options.deliveryWindowMs ?? DEFAULT_COMPLETION_EVENT_DELIVERY_WINDOW_MS,
    maxAttempts: options.maxAttempts ?? DEFAULT_MAX_DELIVERY_ATTEMPTS,
    retryBaseMs: options.retryBaseMs ?? DEFAULT_DELIVERY_RETRY_BASE_MS,
    retryMaxMs: options.retryMaxMs ?? DEFAULT_DELIVERY_RETRY_MAX_MS,
  };
  if (!Number.isFinite(policy.now)) throw deliveryError("DELIVERY_INVALID", "now must be a finite timestamp");
  for (const [name, value] of [
    ["deliveryWindowMs", policy.deliveryWindowMs],
    ["retryBaseMs", policy.retryBaseMs],
    ["retryMaxMs", policy.retryMaxMs],
  ] as const) {
    if (!Number.isFinite(value) || value < 0) throw deliveryError("DELIVERY_INVALID", `${name} must be nonnegative`);
  }
  if (!Number.isSafeInteger(policy.maxAttempts) || policy.maxAttempts < 1) {
    throw deliveryError("DELIVERY_INVALID", "maxAttempts must be a positive integer");
  }
  return policy;
}

function deliveryError(code: string, message: string): CompletionEventStoreError {
  return new CompletionEventStoreError(code, message);
}

function boundedReason(value: string, fallback: string): string {
  const normalized = value.replace(/\s+/g, " ").trim().slice(0, 500);
  return normalized || fallback;
}

function validOptionalText(value: unknown, max: number): value is string | undefined {
  return value === undefined || (typeof value === "string" && value.length > 0 && value.length <= max && !value.includes("\0"));
}

export function isRetryableDeliveryOutcome(outcome: CompletionEventDeliveryOutcome): boolean {
  return (RETRYABLE_DELIVERY_OUTCOMES as readonly string[]).includes(outcome);
}

export { isCompletionEventDeliveryUnresolved };

/** Pure deliverability check for extension wake delivery. */
export function isCompletionEventDeliverable(
  event: CompletionEvent,
  options: DeliveryPolicyOptions = {},
): boolean {
  const policy = resolvePolicy(options);
  const delivery = event.delivery;
  if (delivery.coveredAt || event.wakeEligible === false || delivery.status === "delivered" || delivery.status === "confirmed") return false;
  if (isCompletionEventDeliveryUnresolved(event)) return false;
  if (delivery.status === "pending") {
    if (delivery.outcome !== undefined && !isRetryableDeliveryOutcome(delivery.outcome)) return false;
    if (delivery.attempts >= policy.maxAttempts) return false;
    if (delivery.nextAttemptAt !== undefined) {
      const next = Date.parse(delivery.nextAttemptAt);
      if (Number.isFinite(next) && policy.now < next) return false;
    }
    return true;
  }
  if (delivery.status === "deferred") {
    // Only never-attempted deferred events (extension offline during the window) are catch-up deliverable.
    return delivery.attempts === 0
      && delivery.requestId === undefined
      && delivery.outcome === undefined;
  }
  return false;
}

/** Old untrackable attempts reserve only their claim-time snapshot, including
 * overflow that never acquired its own requestId. Use the same decision under
 * the claim lock as during discovery; prompt coverage is not a host receipt. */
function wakeOccupancy(events: CompletionEvent[]) {
  const held = pausedWakeSessions(events);
  const suppressed = wakeSnapshotFilter(events);
  const watches = new Map<string, WakeWatch>();
  for (const event of events) {
    if (!holdsWake(event)) continue;
    const { sessionId, delivery: { requestId, commandId } } = event;
    if (requestId && commandId) watches.set(requestId, { sessionId, requestId, commandId });
  }
  return {
    watches: [...watches.values()],
    blocks: (event: CompletionEvent) => held.has(event.sessionId) || holdsWake(event) || suppressed(event),
  };
}

/** Poll once from one ledger snapshot, including watches recovered after restart. */
export async function listWakeWork(options: DeliveryPolicyOptions = {}): Promise<{
  events: CompletionEvent[];
  watches: WakeWatch[];
}> {
  const policy = resolvePolicy(options);
  const { events } = await readWakeLedger(options, "poll");
  const occupancy = wakeOccupancy(events);
  return {
    events: events.filter(e => !occupancy.blocks(e) && isCompletionEventDeliverable(e, policy)),
    watches: occupancy.watches,
  };
}

export async function listDeliverableCompletionEvents(options: DeliveryPolicyOptions = {}): Promise<CompletionEvent[]> {
  return (await listWakeWork(options)).events;
}

export interface ClaimDeliveryInput {
  sessionId: string;
  requestId: string;
  eventIds: string[];
}

export interface ReportDeliveryInput {
  sessionId: string;
  requestId: string;
  outcome: CompletionEventDeliveryOutcome;
  delivery?: "queued" | "start_now";
  inputId?: string;
  commandId?: string;
  reason?: string;
}

export interface ReportDeliveryResult {
  matched: number;
  updated: number;
  eventIds: string[];
}

function validateClaimInput(input: ClaimDeliveryInput): void {
  if (typeof input.sessionId !== "string" || input.sessionId.length === 0 || input.sessionId.length > 256
    || input.sessionId.includes("\0")) {
    throw deliveryError("DELIVERY_INVALID", "Invalid delivery sessionId");
  }
  if (typeof input.requestId !== "string" || !COMPLETION_EVENT_REQUEST_ID_PATTERN.test(input.requestId)) {
    throw deliveryError("DELIVERY_INVALID", "Invalid delivery requestId");
  }
  if (!Array.isArray(input.eventIds) || input.eventIds.length === 0 || input.eventIds.length > MAX_DELIVERY_BATCH_EVENTS) {
    throw deliveryError("DELIVERY_INVALID", "Invalid delivery eventIds batch");
  }
  const seen = new Set<string>();
  for (const eventId of input.eventIds) {
    if (typeof eventId !== "string" || !EVENT_ID_PATTERN.test(eventId) || seen.has(eventId)) {
      throw deliveryError("DELIVERY_INVALID", "Invalid or duplicate delivery eventId");
    }
    seen.add(eventId);
  }
}

function validateReportInput(input: ReportDeliveryInput): void {
  if (typeof input.sessionId !== "string" || input.sessionId.length === 0 || input.sessionId.length > 256
    || input.sessionId.includes("\0")) {
    throw deliveryError("DELIVERY_INVALID", "Invalid delivery sessionId");
  }
  if (typeof input.requestId !== "string" || !COMPLETION_EVENT_REQUEST_ID_PATTERN.test(input.requestId)) {
    throw deliveryError("DELIVERY_INVALID", "Invalid delivery requestId");
  }
  if (typeof input.outcome !== "string"
    || !(COMPLETION_EVENT_DELIVERY_OUTCOMES as readonly string[]).includes(input.outcome)) {
    throw deliveryError("DELIVERY_INVALID", "Invalid delivery outcome");
  }
  if (input.delivery !== undefined && (input.outcome !== "accepted" || !["queued", "start_now"].includes(input.delivery))) {
    throw deliveryError("DELIVERY_INVALID", "Invalid host delivery mode");
  }
  if (!validOptionalText(input.inputId, 256)) throw deliveryError("DELIVERY_INVALID", "Invalid delivery inputId");
  if (!validOptionalText(input.commandId, 256)) throw deliveryError("DELIVERY_INVALID", "Invalid delivery commandId");
  if (!validOptionalText(input.reason, 500)) throw deliveryError("DELIVERY_INVALID", "Invalid delivery reason");
}

/**
 * Atomically persist delivery attempts for a batch of same-session events.
 * Fails without partial writes if any event is missing, belongs to another
 * session, or is no longer deliverable (including concurrent claims).
 */
export async function claimCompletionEventDeliveries(
  input: ClaimDeliveryInput,
  options: DeliveryPolicyOptions = {},
  connected: () => boolean = () => true,
): Promise<CompletionEvent[]> {
  validateClaimInput(input);
  const policy = resolvePolicy(options);
  const paths = waitServicePaths(resolveWaitServiceStateDir(options));
  return withCompletionEventStoreLock(options, async () => {
    const read = await readWakeLedger(options, new Set(input.eventIds));
    const occupancy = wakeOccupancy(read.events);
    if (read.events.some(e => e.delivery.requestId === input.requestId)) {
      throw deliveryError("EVENT_NOT_DELIVERABLE", "Delivery request already exists");
    }
    const eventsById = new Map(read.events.map(event => [event.eventId, event]));
    const invalidFiles = new Set(read.issues.map(issue => issue.file));
    const selected: CompletionEvent[] = [];
    for (const eventId of input.eventIds) {
      const event = eventsById.get(eventId);
      if (!event) {
        if (invalidFiles.has(`${eventId}.json`)) {
          throw deliveryError("EVENT_INVALID", `Completion event ${eventId} is invalid`);
        }
        throw deliveryError("EVENT_NOT_FOUND", `Completion event ${eventId} was not found`);
      }
      if (event.sessionId !== input.sessionId) {
        throw deliveryError("EVENT_SESSION_MISMATCH", `Completion event ${eventId} belongs to a different session`);
      }
      if (occupancy.blocks(event) || !isCompletionEventDeliverable(event, policy)) {
        throw deliveryError("EVENT_NOT_DELIVERABLE", `Completion event ${eventId} is not deliverable`);
      }
      await assertCompletionOwner(event);
      selected.push(event);
    }
    if (!connected()) throw deliveryError("SERVICE_DISCONNECTED", "Extension closed before claim");
    // Persist overflow once, in the same write as the first claim. A receipt
    // may arrive after disconnect and must not absorb events added meanwhile.
    const ids = new Set(input.eventIds);
    const backlog = read.events.filter(e => e.sessionId === input.sessionId && !ids.has(e.eventId)
      && !occupancy.blocks(e) && isCompletionEventDeliverable(e, policy)).map(e => e.eventId);
    const attemptIso = new Date(policy.now).toISOString();
    const claimed: CompletionEvent[] = [];
    for (const event of selected) {
      const delivery: CompletionEventDelivery = {
        status: "pending",
        attempts: event.delivery.attempts + 1,
        wakePending: true,
        windowStartedAt: event.delivery.windowStartedAt,
        requestId: input.requestId,
        attemptAt: attemptIso,
        lastAttemptAt: attemptIso,
      };
      const updated = parseCompletionEvent({
        ...event, delivery, wakeBacklog: !claimed.length && backlog.length ? backlog : undefined,
      });
      if (!updated) throw deliveryError("EVENT_INVALID", "Updated completion event is invalid");
      try {
        await writeCompletionEventDocument(completionEventPath(paths, event.eventId), updated);
        if (!connected()) throw deliveryError("SERVICE_DISCONNECTED", "Extension closed before authorization");
      } catch (error) {
        // No send can have occurred before the entire claim returns. Restore
        // even the failing file if its rename succeeded before chmod failed.
        const persisted = await scanLedger(options, new Set(input.eventIds));
        const written = new Set(persisted.events.filter(row => row.delivery.requestId === input.requestId
          && row.delivery.attemptAt === attemptIso).map(row => row.eventId));
        const restores = selected.filter(row => written.has(row.eventId)).map(original =>
          writeCompletionEventDocument(completionEventPath(paths, original.eventId), original));
        const outcomes = await Promise.allSettled(restores);
        if (outcomes.some(result => result.status === "rejected")) {
          throw deliveryError("EVENT_ROLLBACK_FAILED", "Failed to restore a partial delivery claim; check the recovery ledger");
        }
        throw error;
      }
      claimed.push(updated);
    }
    return claimed;
  });
}

function nextDeliveryForReport(
  event: CompletionEvent,
  input: ReportDeliveryInput,
  policy: ResolvedDeliveryPolicy,
): CompletionEventDelivery | undefined {
  const current = event.delivery;
  const attempts = Math.max(1, current.attempts);
  const receiptIso = new Date(policy.now).toISOString();
  // A late host identifier is new evidence, even for an acknowledged job.
  // Never replace an existing operation or reopen a consumed one.
  if (input.commandId && !current.commandId && holdsWake(event)
    && (input.outcome === "unknown" || input.outcome === "accepted")
    && (current.outcome === "accepted" || (current.outcome === "unknown" && input.outcome === "unknown"))) {
    return { ...current, commandId: input.commandId };
  }
  if (input.outcome === "accepted") {
    if (current.consumedAt && current.status !== "delivered") return undefined;
    if (current.status === "confirmed" && (!current.wakePending || current.outcome === "accepted")) return undefined;
    if (current.status === "delivered" && current.outcome === "accepted"
      && (input.inputId === undefined || input.inputId === current.inputId)
      && (input.commandId === undefined || input.commandId === current.commandId)) {
      return undefined;
    }
    if (current.status === "delivered") {
      // A late receipt can enrich identifiers, but must never restart the notification.
      return { ...current, inputId: current.inputId ?? input.inputId, commandId: current.commandId ?? input.commandId };
    }
    const inputId = input.inputId ?? current.inputId;
    const commandId = current.commandId ?? input.commandId;
    return {
      status: current.status === "confirmed" ? "confirmed" : "delivered",
      wakePending: true,
      attempts,
      coveredAt: current.coveredAt,
      ...(current.requestId !== undefined ? { requestId: current.requestId } : {}),
      ...(current.attemptAt !== undefined ? { attemptAt: current.attemptAt } : {}),
      ...(current.lastAttemptAt !== undefined ? { lastAttemptAt: current.lastAttemptAt } : {}),
      windowStartedAt: current.windowStartedAt,
      deliveredAt: receiptIso,
      ...(input.delivery === "queued" ? { queuedAt: receiptIso } : { startedAt: receiptIso }),
      ...(inputId !== undefined ? { inputId } : {}),
      ...(commandId !== undefined ? { commandId } : {}),
      outcome: "accepted",
    };
  }
  // Never downgrade a delivered/confirmed event with a late failure/unknown receipt.
  if (current.status === "delivered") return undefined;
  if (current.status === "confirmed") {
    if (!isCompletionEventDeliveryUnresolved(event)) return undefined;
    return { ...current, outcome: input.outcome, wakePending: input.outcome === "unknown" ? true : undefined,
      commandId: input.commandId ?? current.commandId };
  }
  // A repeated report for the same persisted attempt is idempotent (claim clears outcome).
  if (current.outcome === "unknown" || current.outcome === input.outcome) return undefined;

  const fallbackReason = input.outcome === "unknown"
    ? "Delivery outcome is unknown; recovery required"
    : `Delivery ${input.outcome}`;
  const lastError = boundedReason(input.reason ?? fallbackReason, fallbackReason);
  const base = {
    attempts,
    coveredAt: current.coveredAt,
    windowStartedAt: current.windowStartedAt,
    ...(current.requestId !== undefined ? { requestId: current.requestId } : {}),
    ...(current.attemptAt !== undefined ? { attemptAt: current.attemptAt } : {}),
    ...(current.lastAttemptAt !== undefined ? { lastAttemptAt: current.lastAttemptAt } : {}),
    ...(input.commandId !== undefined || current.commandId !== undefined
      ? { commandId: input.commandId ?? current.commandId }
      : {}),
    outcome: input.outcome,
    lastError,
  };
  if (input.outcome === "unknown") {
    return { status: "deferred", wakePending: true, ...base };
  }
  const deadlineBase = deliveryWindowStart(event);
  const exhausted = !!current.coveredAt || attempts >= policy.maxAttempts
    || (Number.isFinite(deadlineBase) && policy.now >= deadlineBase + policy.deliveryWindowMs);
  if (exhausted) {
    return { status: "deferred", ...base };
  }
  const backoff = Math.min(policy.retryMaxMs, policy.retryBaseMs * 2 ** Math.max(0, attempts - 1));
  const nextAttemptAt = new Date(policy.now + Math.max(0, backoff)).toISOString();
  return { status: "pending", ...base, nextAttemptAt };
}

/**
 * Apply a host sendToSession receipt to all events claimed under requestId.
 * Idempotent: repeating the same receipt returns updated = 0 without changing
 * timestamps. Confirmed/delivered events are never downgraded.
 */
export async function reportCompletionEventDelivery(
  input: ReportDeliveryInput,
  options: DeliveryPolicyOptions = {},
): Promise<ReportDeliveryResult> {
  validateReportInput(input);
  const policy = resolvePolicy(options);
  const paths = waitServicePaths(resolveWaitServiceStateDir(options));
  return withCompletionEventStoreLock(options, async () => {
    const read = await scanLedger(options);
    const matching = read.events.filter(event => event.delivery.requestId === input.requestId);
    // On a partial scan preserve any visible watchable receipt, but do
    // not infer absence or release a session from an incomplete waiting set.
    if (read.issues.length && (!matching.length || !input.commandId || isRetryableDeliveryOutcome(input.outcome))) {
      throw deliveryError("EVENT_UNREADABLE", "Incomplete ledger; retry this receipt");
    }
    if (matching.length === 0) {
      throw deliveryError("DELIVERY_NOT_FOUND", `No delivery attempt matches request ${input.requestId}`);
    }
    for (const event of matching) {
      if (event.sessionId !== input.sessionId) {
        throw deliveryError("EVENT_SESSION_MISMATCH", `Delivery request ${input.requestId} belongs to a different session`);
      }
    }
    const rejected = isRetryableDeliveryOutcome(input.outcome);
    if ((rejected || !input.commandId) && matching.some(isCompletionEventDeliveryUnresolved)
      && !matching.some(e => e.delivery.commandId)) {
      await refreshWaitingWindowsLocked(read.events, new Set([input.sessionId]), { ...options, now: policy.now },
        rejected ? input.requestId : undefined);
    }
    let updated = 0;
    for (const event of matching) {
      const nextDelivery = nextDeliveryForReport(event, input, policy);
      if (!nextDelivery) continue;
      const updatedEvent = parseCompletionEvent({
        ...event, delivery: nextDelivery, wakeBacklog: nextDelivery.wakePending ? event.wakeBacklog : undefined,
      });
      if (!updatedEvent) throw deliveryError("EVENT_INVALID", "Updated completion event is invalid");
      if (JSON.stringify(updatedEvent) === JSON.stringify(event)) continue;
      await writeCompletionEventDocument(completionEventPath(paths, event.eventId), updatedEvent);
      event.delivery = updatedEvent.delivery;
      updated++;
    }
    // Preserve available receipts during a partial scan. The terminal
    // operation can replay the snapshot once all files are readable.
    if (input.outcome === "accepted" && !read.issues.length) {
      await coverWakeBacklogLocked(read.events, matching, options);
    }
    return { matched: matching.length, updated, eventIds: matching.map(event => event.eventId) };
  });
}

/**
 * Mark persisted unresolved attempts as deferred/unknown for recovery (used
 * when an extension connection closes before reporting or when the service
 * starts after a crash). Never automatically re-delivered afterwards.
 */
export async function markCompletionEventAttemptsUnknown(
  eventIds: string[] | undefined,
  reason: string,
  options: DeliveryPolicyOptions = {},
): Promise<{ updated: number; eventIds: string[] }> {
  if (eventIds !== undefined) {
    if (!Array.isArray(eventIds)) throw deliveryError("DELIVERY_INVALID", "eventIds must be an array");
    for (const eventId of eventIds) {
      if (typeof eventId !== "string" || !EVENT_ID_PATTERN.test(eventId)) {
        throw deliveryError("DELIVERY_INVALID", "Invalid eventId");
      }
    }
  }
  const policy = resolvePolicy(options);
  const paths = waitServicePaths(resolveWaitServiceStateDir(options));
  const lastError = boundedReason(
    reason,
    "Delivery attempt outcome is unknown; recovery required",
  );
  const filter = eventIds !== undefined ? new Set(eventIds) : undefined;
  return withCompletionEventStoreLock(options, async () => {
    const read = await scanLedger(options);
    // Preserve the claim for a later complete scan and the receipt deadline.
    if (read.issues.length) return { updated: 0, eventIds: [] };
    const unresolved = read.events.filter(event =>
      (!filter || filter.has(event.eventId)) && isCompletionEventDeliveryUnresolved(event));
    const releasing = new Set(unresolved.map(event => event.sessionId));
    await refreshWaitingWindowsLocked(read.events, releasing, { ...options, now: policy.now });
    const updatedIds: string[] = [];
    for (const event of unresolved) {
      const current = event.delivery;
      const nextDelivery: CompletionEventDelivery = {
        status: current.status === "confirmed" ? "confirmed" : "deferred",
        wakePending: true,
        coveredAt: current.coveredAt,
        attempts: current.attempts,
        ...(current.requestId !== undefined ? { requestId: current.requestId } : {}),
        ...(current.attemptAt !== undefined ? { attemptAt: current.attemptAt } : {}),
        ...(current.lastAttemptAt !== undefined ? { lastAttemptAt: current.lastAttemptAt } : {}),
        ...(current.commandId !== undefined ? { commandId: current.commandId } : {}),
        outcome: "unknown",
        lastError,
      };
      const updatedEvent = parseCompletionEvent({ ...event, delivery: nextDelivery });
      if (!updatedEvent) throw deliveryError("EVENT_INVALID", "Updated completion event is invalid");
      if (JSON.stringify(updatedEvent) === JSON.stringify(event)) continue;
      await writeCompletionEventDocument(completionEventPath(paths, event.eventId), updatedEvent);
      updatedIds.push(event.eventId);
    }
    return { updated: updatedIds.length, eventIds: updatedIds };
  });
}
