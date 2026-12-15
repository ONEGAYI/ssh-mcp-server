/**
 * Extension wake configuration defaults and validation.
 *
 * The extension host environment whitelist does not include `ZCODE_PLUGIN_*`
 * or `SSH_MCP_*`, so the service state directory is resolved through
 * `resolveWaitServiceStateDir()`'s home-based default (`~/.ssh-mcp-agent/service`).
 * Tests inject `stateDir` / timings explicitly.
 */
export const DEFAULT_EXTENSION_MERGE_WINDOW_MS = 2000;
export const DEFAULT_EXTENSION_POLL_INTERVAL_MS = 1000;
export const DEFAULT_EXTENSION_RECONNECT_BASE_MS = 1000;
export const DEFAULT_EXTENSION_RECONNECT_MAX_MS = 30000;
export const DEFAULT_EXTENSION_MAX_EVENTS_PER_BATCH = 10;
export const DEFAULT_EXTENSION_MAX_PROMPT_CHARS = 4000;
export const DEFAULT_EXTENSION_CONNECT_TIMEOUT_MS = 2000;
export const DEFAULT_EXTENSION_REQUEST_TIMEOUT_MS = 3000;
/** Upper bound for events queued locally per session before the next window flush. */
export const MAX_QUEUED_EVENTS_PER_SESSION = 50;

export interface ExtensionWakeOptions {
  stateDir?: string;
  mergeWindowMs?: number;
  pollIntervalMs?: number;
  reconnectBaseMs?: number;
  reconnectMaxMs?: number;
  maxEventsPerBatch?: number;
  maxPromptChars?: number;
  connectTimeoutMs?: number;
  requestTimeoutMs?: number;
  buildVersion?: string;
}

export interface ResolvedExtensionWakeOptions {
  stateDir?: string;
  mergeWindowMs: number;
  pollIntervalMs: number;
  reconnectBaseMs: number;
  reconnectMaxMs: number;
  maxEventsPerBatch: number;
  maxPromptChars: number;
  connectTimeoutMs: number;
  requestTimeoutMs: number;
  buildVersion?: string;
}

function positiveInteger(name: string, value: number | undefined, fallback: number, allowZero = false): number {
  const resolved = value ?? fallback;
  if (!Number.isSafeInteger(resolved) || (allowZero ? resolved < 0 : resolved < 1)) {
    throw new RangeError(`${name} must be ${allowZero ? "nonnegative" : "positive"} integer`);
  }
  return resolved;
}

export function resolveExtensionWakeOptions(options: ExtensionWakeOptions = {}): ResolvedExtensionWakeOptions {
  const mergeWindowMs = positiveInteger("mergeWindowMs", options.mergeWindowMs, DEFAULT_EXTENSION_MERGE_WINDOW_MS, true);
  const pollIntervalMs = positiveInteger("pollIntervalMs", options.pollIntervalMs, DEFAULT_EXTENSION_POLL_INTERVAL_MS);
  const reconnectBaseMs = positiveInteger("reconnectBaseMs", options.reconnectBaseMs, DEFAULT_EXTENSION_RECONNECT_BASE_MS);
  const reconnectMaxMs = positiveInteger("reconnectMaxMs", options.reconnectMaxMs, DEFAULT_EXTENSION_RECONNECT_MAX_MS);
  if (reconnectMaxMs < reconnectBaseMs) {
    throw new RangeError("reconnectMaxMs must be at least reconnectBaseMs");
  }
  const maxEventsPerBatch = positiveInteger(
    "maxEventsPerBatch",
    options.maxEventsPerBatch,
    DEFAULT_EXTENSION_MAX_EVENTS_PER_BATCH,
  );
  const maxPromptChars = positiveInteger("maxPromptChars", options.maxPromptChars, DEFAULT_EXTENSION_MAX_PROMPT_CHARS);
  const connectTimeoutMs = positiveInteger(
    "connectTimeoutMs",
    options.connectTimeoutMs,
    DEFAULT_EXTENSION_CONNECT_TIMEOUT_MS,
  );
  const requestTimeoutMs = positiveInteger(
    "requestTimeoutMs",
    options.requestTimeoutMs,
    DEFAULT_EXTENSION_REQUEST_TIMEOUT_MS,
  );
  return {
    ...(options.stateDir !== undefined ? { stateDir: options.stateDir } : {}),
    mergeWindowMs,
    pollIntervalMs,
    reconnectBaseMs,
    reconnectMaxMs,
    maxEventsPerBatch,
    maxPromptChars,
    connectTimeoutMs,
    requestTimeoutMs,
    ...(options.buildVersion !== undefined ? { buildVersion: options.buildVersion } : {}),
  };
}
