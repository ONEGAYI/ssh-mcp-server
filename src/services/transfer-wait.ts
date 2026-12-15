import type { TransferOutcome, TransferService } from "./transfer-service.js";

/** Unknown publication also ends a waiter, but must never be acknowledged. */
export const TRANSFER_WAIT_END_STATES = new Set(["completed", "failed", "cancelled", "unknown", "paused"]);

export interface DriveTransferOptions {
  budgetMs?: number;
  waitTimeoutMs?: number;
  /** A draining service cannot start another driver; return control to the caller. */
  handoffError?: () => Error | undefined;
  signal?: AbortSignal;
}

function abortReason(signal?: AbortSignal): unknown {
  if (!signal?.aborted) return undefined;
  return signal.reason instanceof Error
    ? signal.reason
    : Object.assign(new Error("The transfer wait was aborted"), { code: "TRANSFER_WAIT_ABORTED" });
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(abortReason(signal));
    };
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** Drive one transfer to a terminal outcome with bounded backoff on transport
 * breaks. Deliberately quiet: no per-block progress is printed -- the waiter
 * reports only on completion, failure or a pause (spec 6.3). */
export async function driveTransfer(
  transfers: Pick<TransferService, "resume">,
  sessionId: string,
  transferId: string,
  options: DriveTransferOptions = {},
): Promise<{ outcome?: TransferOutcome; timedOut: boolean }> {
  const deadline = options.waitTimeoutMs === undefined ? Infinity : Date.now() + options.waitTimeoutMs;
  let retryDelay = 500;
  for (;;) {
    const aborted = abortReason(options.signal);
    if (aborted) throw aborted;
    try {
      const outcome = await transfers.resume(sessionId, transferId, options.budgetMs, false, { signal: options.signal });
      if (TRANSFER_WAIT_END_STATES.has(outcome.state) && !(outcome.state === "paused" && outcome.resumeAttempted)) {
        return { outcome, timedOut: false };
      }
      if (outcome.resumeRequired && !outcome.driverRunning) {
        const handoff = options.handoffError?.();
        if (handoff) throw handoff;
      }
      retryDelay = 500; // progress happened; keep driving without backoff
    } catch (error) {
      if (options.signal?.aborted) throw abortReason(options.signal);
      if ((error as { retriable?: boolean })?.retriable !== true) {
        // A semantic refusal is the result of the wait; never a silent success.
        if (error instanceof Error && !("transferId" in error)) Object.assign(error, { transferId });
        throw error;
      }
      const handoff = options.handoffError?.();
      if (handoff) throw Object.assign(handoff, { transferId });
      // Connection trouble: bounded backoff; the pause is observable, not fatal.
      if (Date.now() >= deadline) return { timedOut: true };
      await delay(Math.min(retryDelay, Math.max(0, deadline - Date.now())), options.signal);
      retryDelay = Math.min(retryDelay * 2, 8000);
      continue;
    }
    if (Date.now() >= deadline) return { timedOut: true };
    await delay(50, options.signal);
  }
}
