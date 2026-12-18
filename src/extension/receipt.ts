import type { CompletionEventDeliveryOutcome } from "../services/wait-service-events.js";

/**
 * Map ZCode `sessions.sendToSession` results and thrown errors to ledger
 * delivery outcomes. Only pre-send failures (rejected/not-granted/forbidden/
 * unavailable) are retryable; unknown results and unexpected errors must be
 * deferred for recovery and never automatically re-sent.
 */
export interface DeliveryReceipt {
  outcome: CompletionEventDeliveryOutcome;
  delivery?: "queued" | "start_now";
  inputId?: string;
  commandId?: string;
  reason?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function boundedText(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.replace(/\s+/g, " ").trim();
  if (!normalized) return undefined;
  return normalized.length <= max ? normalized : `${normalized.slice(0, max - 1)}…`;
}

function classifyRejectionReason(reason: string | undefined): CompletionEventDeliveryOutcome {
  if (!reason) return "rejected";
  if (/not[\s_-]*grant|grants?/i.test(reason)) return "not-granted";
  if (/forbidden|not[\s_-]*found|deleted|archived|outside/i.test(reason)) return "forbidden";
  if (/unavailable|offline|disconnected|host[\s_-]*unavailable/i.test(reason)) return "unavailable";
  return "rejected";
}

export function classifySendResult(result: unknown): DeliveryReceipt {
  if (!isRecord(result)) {
    return { outcome: "unknown", reason: "Invalid sendToSession result" };
  }
  const operation = isRecord(result.operation) ? result.operation : undefined;
  const commandId = boundedText(operation?.commandId, 256);
  const inputRecord = isRecord(result.input) ? result.input : undefined;
  // ZCode 4.2.0 sendToSession results carry operation.commandId (no inputId); accept an
  // explicit inputId if a host version provides it, otherwise use commandId as the receipt id.
  const explicitInputId = boundedText(result.inputId, 256) ?? boundedText(inputRecord?.id, 256);
  const reason = boundedText(result.reason, 500);
  if (result.admission === "accepted") {
    const inputId = explicitInputId ?? commandId;
    return {
      outcome: "accepted",
      ...(result.delivery === "queued" || result.delivery === "start_now" ? { delivery: result.delivery } : {}),
      ...(inputId !== undefined ? { inputId } : {}),
      ...(commandId !== undefined ? { commandId } : {}),
    };
  }
  if (result.admission === "rejected") {
    return {
      outcome: classifyRejectionReason(reason),
      ...(commandId !== undefined ? { commandId } : {}),
      ...(reason !== undefined ? { reason } : {}),
    };
  }
  return {
    outcome: "unknown",
    ...(commandId !== undefined ? { commandId } : {}),
    reason: reason ?? "Send result admission is unknown",
  };
}

export function classifySendError(error: unknown): DeliveryReceipt {
  const record = isRecord(error) ? error : {};
  const code = typeof record.code === "string" ? record.code : undefined;
  const message = typeof record.message === "string" && record.message.trim()
    ? record.message
    : typeof error === "string" && error.trim()
      ? error
      : "sendToSession failed";
  const combined = code && !message.includes(code) ? `${code}: ${message}` : message;
  const reason = boundedText(combined, 500) ?? "sendToSession failed";
  if (code === "not-granted") return { outcome: "not-granted", reason };
  if (code === "forbidden") return { outcome: "forbidden", reason };
  if (code === "unavailable" || code === "host-unavailable") return { outcome: "unavailable", reason };
  return { outcome: "unknown", reason };
}
