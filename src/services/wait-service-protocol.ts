import type { Socket } from "node:net";
import {
  WAIT_SERVICE_CLIENT_TYPES,
  WaitServiceClientType,
  waitServiceTokenMatches,
} from "./wait-service-common.js";
import {
  parseTaskObservationRegistration,
  type TaskObservationRegistration,
} from "./wait-service-inbox.js";
import {
  COMPLETION_EVENT_DELIVERY_OUTCOMES,
  COMPLETION_EVENT_REQUEST_ID_PATTERN,
  type CompletionEventDeliveryOutcome,
  type CompletionEventSummary,
} from "./wait-service-events.js";

export const WAIT_SERVICE_MAX_LINE_BYTES = 1024 * 1024;
export const WAIT_SERVICE_METHODS = [
  "status", "list", "stop", "registerTask",
  "listDeliverableEvents", "beginDelivery", "reportDelivery",
] as const;
export const WAIT_SERVICE_DELIVERY_METHODS = [
  "listDeliverableEvents", "beginDelivery", "reportDelivery",
] as const;
export const MAX_DELIVERY_EVENT_IDS = 50;
export type WaitServiceMethod = (typeof WAIT_SERVICE_METHODS)[number];

export interface WaitServiceHello {
  type: "hello";
  token: string;
  protocolVersion: number;
  buildVersion: string;
  clientType: WaitServiceClientType;
}

export interface WaitServiceHelloOk {
  type: "hello-ok";
  serviceId: string;
  pid: number;
  processStartTime: string;
  protocolVersion: number;
  buildVersion: string;
  startedAt: string;
  lastHeartbeatAt: string;
  idleTimeoutMs: number;
  observedTasks: number;
  activeTasks: number;
  pendingEvents: number;
}

export interface WaitServiceHelloError {
  type: "hello-error";
  code: string;
  message: string;
  reason?: string;
  serviceProtocolVersion?: number;
  serviceBuildVersion?: string;
  observedTasks?: number;
  activeTasks?: number;
  pendingEvents?: number;
  draining?: boolean;
  exiting?: boolean;
}

export interface WaitServiceScope {
  workspaceId?: string;
  binding?: string;
  sessionId?: string;
}

export interface WaitServiceStopParams {
  force?: boolean;
  drain?: boolean;
  timeoutMs?: number;
}

export interface WaitServiceIssueSummary {
  source: "inbox" | "ledger" | "observation";
  code: string;
  message?: string;
  file?: string;
  registrationId?: string;
  jobId?: string;
  workspaceId?: string;
  binding?: string;
  sessionId?: string;
}

export interface WaitServiceRegisterTaskResult {
  registered: true;
  registrationId: string;
  jobId: string;
  workspaceId: string;
  binding: string;
  sessionId: string;
  status: "observing" | "already-observing" | "existing-event" | "acknowledged";
  observing: boolean;
}

export interface WaitServiceStatus {
  serviceId: string;
  pid: number;
  processStartTime: string;
  protocolVersion: number;
  buildVersion: string;
  endpoint: string;
  tokenPath: string;
  stateDir: string;
  startedAt: string;
  lastHeartbeatAt: string;
  idleTimeoutMs: number;
  observedTasks: number;
  activeTasks: number;
  pendingEvents: number;
  issueCount?: number;
  connectionUnavailable?: number;
  draining?: boolean;
  incompatibleSeen?: boolean;
  issues?: WaitServiceIssueSummary[];
  lastError?: string;
  lastErrorAt?: string;
}

export interface WaitServiceListResult {
  tasks: unknown[];
  events: unknown[];
  issues?: WaitServiceIssueSummary[];
}

export interface WaitServiceDeliveryClaimParams {
  sessionId: string;
  requestId: string;
  eventIds: string[];
}

export interface WaitServiceDeliveryReportParams {
  sessionId: string;
  requestId: string;
  outcome: CompletionEventDeliveryOutcome;
  inputId?: string;
  commandId?: string;
  reason?: string;
}

export interface WaitServiceDeliverableEventsResult {
  events: CompletionEventSummary[];
}

export interface WaitServiceDeliveryClaimResult {
  requestId: string;
  sessionId: string;
  eventIds: string[];
}

export interface WaitServiceDeliveryReportResult {
  requestId: string;
  sessionId: string;
  matched: number;
  updated: number;
}

export interface WaitServiceRequest {
  type: "request";
  id: string | number;
  method: WaitServiceMethod;
  params: Record<string, unknown>;
}

export interface WaitServiceRequestError {
  code: string;
  message: string;
  details?: Record<string, unknown>;
}

export type WaitServiceResponse =
  | { type: "response"; id: string | number; ok: true; result: unknown }
  | { type: "response"; id: string | number; ok: false; error: WaitServiceRequestError };

export type HelloValidation =
  | { ok: true; hello: WaitServiceHello }
  | { ok: false; error: WaitServiceHelloError };

export type RequestEnvelopeValidation =
  | { ok: true; request: WaitServiceRequest }
  | { ok: false; id?: string | number; error: WaitServiceRequestError };

export type ParamsValidation =
  | {
    ok: true;
    scope?: WaitServiceScope;
    stop?: WaitServiceStopParams;
    registration?: TaskObservationRegistration;
    deliveryClaim?: WaitServiceDeliveryClaimParams;
    deliveryReport?: WaitServiceDeliveryReportParams;
  }
  | { ok: false; error: WaitServiceRequestError };

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function helloError(
  code: string,
  message: string,
  expected: { protocolVersion: number; buildVersion: string },
  extra: Record<string, unknown> = {},
): HelloValidation {
  return {
    ok: false,
    error: {
      type: "hello-error",
      code,
      message,
      serviceProtocolVersion: expected.protocolVersion,
      serviceBuildVersion: expected.buildVersion,
      ...extra,
    },
  };
}

const HELLO_KEYS = ["type", "token", "protocolVersion", "buildVersion", "clientType"] as const;
const BUILD_VERSION_PATTERN = /^[0-9A-Za-z][0-9A-Za-z._+-]{0,63}$/;
const IDENTITY_FIELD_PATTERN = /^[^\0-\x1f\x7f]{1,256}$/;

export function validateWaitServiceHello(
  message: unknown,
  expected: { token: string; protocolVersion: number; buildVersion: string },
): HelloValidation {
  if (!isPlainObject(message)) return helloError("SERVICE_INVALID_REQUEST", "Handshake must be a JSON object", expected);
  if (message.type !== "hello") return helloError("SERVICE_INVALID_REQUEST", "First message must be a hello handshake", expected);
  for (const key of Object.keys(message)) {
    if (!(HELLO_KEYS as readonly string[]).includes(key)) {
      return helloError("SERVICE_INVALID_REQUEST", `Unknown handshake field: ${key}`, expected);
    }
  }
  if (typeof message.token !== "string" || !message.token) {
    return helloError("SERVICE_INVALID_REQUEST", "Missing handshake token", expected);
  }
  if (typeof message.protocolVersion !== "number" || !Number.isSafeInteger(message.protocolVersion)) {
    return helloError("SERVICE_INVALID_REQUEST", "Handshake protocolVersion must be an integer", expected);
  }
  if (typeof message.buildVersion !== "string" || !BUILD_VERSION_PATTERN.test(message.buildVersion)) {
    return helloError("SERVICE_INVALID_REQUEST", "Handshake buildVersion is invalid", expected);
  }
  if (typeof message.clientType !== "string" || !(WAIT_SERVICE_CLIENT_TYPES as readonly string[]).includes(message.clientType)) {
    return helloError("SERVICE_INVALID_REQUEST", "Unknown client type", expected);
  }
  if (!waitServiceTokenMatches(expected.token, message.token)) {
    return helloError("SERVICE_INVALID_TOKEN", "Invalid service token", expected);
  }
  if (message.protocolVersion !== expected.protocolVersion) {
    return helloError(
      "SERVICE_VERSION_INCOMPATIBLE",
      `Protocol version ${message.protocolVersion} is not supported`,
      expected,
      { reason: "protocol" },
    );
  }
  if (message.buildVersion !== expected.buildVersion) {
    return helloError(
      "SERVICE_VERSION_INCOMPATIBLE",
      `Build version ${message.buildVersion} is not compatible with service ${expected.buildVersion}`,
      expected,
      { reason: "build" },
    );
  }
  return {
    ok: true,
    hello: {
      type: "hello",
      token: message.token,
      protocolVersion: message.protocolVersion,
      buildVersion: message.buildVersion,
      clientType: message.clientType as WaitServiceClientType,
    },
  };
}

const REQUEST_KEYS = ["type", "id", "method", "params"] as const;

export function validateWaitServiceRequest(message: unknown): RequestEnvelopeValidation {
  if (!isPlainObject(message) || message.type !== "request") {
    return { ok: false, error: { code: "SERVICE_INVALID_REQUEST", message: "Request envelope must have type request" } };
  }
  const id = message.id;
  const validId = (typeof id === "string" && id.length >= 1 && id.length <= 128)
    || (typeof id === "number" && Number.isSafeInteger(id));
  if (!validId) {
    return { ok: false, error: { code: "SERVICE_INVALID_REQUEST", message: "Request id must be a string or integer" } };
  }
  for (const key of Object.keys(message)) {
    if (!(REQUEST_KEYS as readonly string[]).includes(key)) {
      return {
        ok: false,
        id: id as string | number,
        error: { code: "SERVICE_INVALID_REQUEST", message: `Unknown request field: ${key}` },
      };
    }
  }
  if (typeof message.method !== "string" || !(WAIT_SERVICE_METHODS as readonly string[]).includes(message.method)) {
    return {
      ok: false,
      id: id as string | number,
      error: { code: "SERVICE_UNKNOWN_METHOD", message: "Unknown service method" },
    };
  }
  if (message.params !== undefined && !isPlainObject(message.params)) {
    return {
      ok: false,
      id: id as string | number,
      error: { code: "SERVICE_INVALID_PARAMS", message: "Request params must be an object" },
    };
  }
  return {
    ok: true,
    request: {
      type: "request",
      id: id as string | number,
      method: message.method as WaitServiceMethod,
      params: (message.params ?? {}) as Record<string, unknown>,
    },
  };
}

function invalidParams(message: string): ParamsValidation {
  return { ok: false, error: { code: "SERVICE_INVALID_PARAMS", message } };
}

export function validateWaitServiceParams(method: WaitServiceMethod, params: Record<string, unknown>): ParamsValidation {
  if (method === "status") {
    const keys = Object.keys(params);
    if (keys.length > 0) return invalidParams(`Unknown status parameter: ${keys[0]}`);
    return { ok: true };
  }
  if (method === "list") {
    const scope: WaitServiceScope = {};
    for (const key of Object.keys(params)) {
      if (key !== "workspaceId" && key !== "binding" && key !== "sessionId") {
        return invalidParams(`Unknown list parameter: ${key}`);
      }
      const value = params[key];
      if (typeof value !== "string" || !IDENTITY_FIELD_PATTERN.test(value)) {
        return invalidParams(`Invalid ${key} filter`);
      }
      scope[key] = value;
    }
    return { ok: true, scope };
  }
  if (method === "registerTask") {
    const registration = parseTaskObservationRegistration(params);
    if (!registration) return invalidParams("Invalid task observation registration");
    return { ok: true, registration };
  }
  if (method === "listDeliverableEvents") {
    const keys = Object.keys(params);
    if (keys.length > 0) return invalidParams(`Unknown listDeliverableEvents parameter: ${keys[0]}`);
    return { ok: true };
  }
  if (method === "beginDelivery") {
    for (const key of Object.keys(params)) {
      if (key !== "sessionId" && key !== "requestId" && key !== "eventIds") {
        return invalidParams(`Unknown beginDelivery parameter: ${key}`);
      }
    }
    if (typeof params.sessionId !== "string" || !IDENTITY_FIELD_PATTERN.test(params.sessionId)) {
      return invalidParams("Invalid beginDelivery sessionId");
    }
    if (typeof params.requestId !== "string" || !COMPLETION_EVENT_REQUEST_ID_PATTERN.test(params.requestId)) {
      return invalidParams("Invalid beginDelivery requestId");
    }
    if (!Array.isArray(params.eventIds) || params.eventIds.length === 0 || params.eventIds.length > MAX_DELIVERY_EVENT_IDS) {
      return invalidParams("beginDelivery eventIds must be a non-empty bounded array");
    }
    const seen = new Set<string>();
    for (const eventId of params.eventIds) {
      if (typeof eventId !== "string" || !/^[0-9a-f]{64}$/.test(eventId) || seen.has(eventId)) {
        return invalidParams("Invalid or duplicate beginDelivery eventId");
      }
      seen.add(eventId);
    }
    return {
      ok: true,
      deliveryClaim: {
        sessionId: params.sessionId,
        requestId: params.requestId,
        eventIds: [...params.eventIds] as string[],
      },
    };
  }
  if (method === "reportDelivery") {
    const allowed = ["sessionId", "requestId", "outcome", "inputId", "commandId", "reason"];
    for (const key of Object.keys(params)) {
      if (!allowed.includes(key)) return invalidParams(`Unknown reportDelivery parameter: ${key}`);
    }
    if (typeof params.sessionId !== "string" || !IDENTITY_FIELD_PATTERN.test(params.sessionId)) {
      return invalidParams("Invalid reportDelivery sessionId");
    }
    if (typeof params.requestId !== "string" || !COMPLETION_EVENT_REQUEST_ID_PATTERN.test(params.requestId)) {
      return invalidParams("Invalid reportDelivery requestId");
    }
    if (typeof params.outcome !== "string"
      || !(COMPLETION_EVENT_DELIVERY_OUTCOMES as readonly string[]).includes(params.outcome)) {
      return invalidParams("Invalid reportDelivery outcome");
    }
    const optional = (name: string, max: number): string | undefined | null => {
      const value = params[name];
      if (value === undefined) return undefined;
      if (typeof value !== "string" || value.length === 0 || value.length > max || value.includes("\0")) return null;
      return value;
    };
    const inputId = optional("inputId", 256);
    if (inputId === null) return invalidParams("Invalid reportDelivery inputId");
    const commandId = optional("commandId", 256);
    if (commandId === null) return invalidParams("Invalid reportDelivery commandId");
    const reason = optional("reason", 500);
    if (reason === null) return invalidParams("Invalid reportDelivery reason");
    return {
      ok: true,
      deliveryReport: {
        sessionId: params.sessionId,
        requestId: params.requestId,
        outcome: params.outcome as CompletionEventDeliveryOutcome,
        ...(inputId !== undefined ? { inputId } : {}),
        ...(commandId !== undefined ? { commandId } : {}),
        ...(reason !== undefined ? { reason } : {}),
      },
    };
  }
  if (method === "stop") {
    const stop: WaitServiceStopParams = {};
    for (const key of Object.keys(params)) {
      if (key !== "force" && key !== "drain" && key !== "timeoutMs") {
        return invalidParams(`Unknown stop parameter: ${key}`);
      }
      const value = params[key];
      if (key === "timeoutMs") {
        if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
          return invalidParams("timeoutMs must be a nonnegative integer");
        }
        stop.timeoutMs = value;
      } else {
        if (typeof value !== "boolean") return invalidParams(`${key} must be a boolean`);
        stop[key] = value;
      }
    }
    if (stop.force && stop.drain) return invalidParams("force and drain cannot be combined");
    return { ok: true, stop };
  }
  return invalidParams("Unknown service method");
}

export interface WaitServiceLineHandlers {
  onMessage(value: unknown): void;
  onProtocolError(message: string): void;
}

/** JSON-line framing with a bounded buffer; protocol errors close the connection. */
export function attachWaitServiceLineReader(socket: Socket, handlers: WaitServiceLineHandlers): void {
  let buffer = "";
  let stopped = false;
  socket.setEncoding("utf8");
  socket.on("data", (chunk: string) => {
    if (stopped) return;
    buffer += chunk;
    if (Buffer.byteLength(buffer, "utf8") > WAIT_SERVICE_MAX_LINE_BYTES) {
      stopped = true;
      handlers.onProtocolError("Message exceeds the protocol line limit");
      return;
    }
    for (;;) {
      const at = buffer.indexOf("\n");
      if (at < 0) break;
      const line = buffer.slice(0, at).replace(/\r$/, "");
      buffer = buffer.slice(at + 1);
      if (!line.trim()) {
        stopped = true;
        handlers.onProtocolError("Empty protocol line");
        return;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        stopped = true;
        handlers.onProtocolError("Malformed JSON message");
        return;
      }
      handlers.onMessage(parsed);
      if (stopped) return;
    }
  });
}

export function encodeWaitServiceLine(value: unknown): string {
  return JSON.stringify(value) + "\n";
}
