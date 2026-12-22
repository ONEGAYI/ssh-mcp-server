import { isTaskOrigin, type TaskOrigin } from "./task-origin.js";
import type { Socket } from "node:net";
import { isAbsolute } from "node:path";
import {
  WAIT_SERVICE_CLIENT_TYPES,
  WaitServiceError,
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
  type WakeProgress,
  type WakeWatch,
} from "./wait-service-events.js";
import type { TransferOutcome } from "./transfer-service.js";

export const WAIT_SERVICE_MAX_LINE_BYTES = 1024 * 1024;
export const WAIT_SERVICE_METHODS = [
  "status", "list", "stop", "registerTask", "promptCovered",
  "listDeliverableEvents", "beginDelivery", "reportDelivery", "wakeProgress",
  "startTask", "waitTask", "taskStatus", "taskCancel", "taskAck",
  "transferStart", "transferWait", "transferStatus", "transferResume",
  "transferCancel", "transferAck", "transferRegister",
] as const;
export const WAIT_SERVICE_DELIVERY_METHODS = [
  "listDeliverableEvents", "beginDelivery", "reportDelivery", "wakeProgress",
] as const;
export const WAIT_SERVICE_TASK_METHODS = [
  "startTask", "waitTask", "taskStatus", "taskCancel", "taskAck",
] as const;
export const WAIT_SERVICE_TRANSFER_METHODS = [
  "transferStart", "transferWait", "transferStatus", "transferResume",
  "transferCancel", "transferAck", "transferRegister",
] as const;
export const MCP_REGISTER_TASK_TIMEOUT_MS = 1500;
export const MAX_DELIVERY_EVENT_IDS = 50;
export const DEFAULT_TASK_INTENT = "CLI task";
export const MAX_TASK_DISPLAY_BYTES = 65536;
export type WaitServiceMethod = (typeof WAIT_SERVICE_METHODS)[number];
export type WaitServiceTaskMethod = (typeof WAIT_SERVICE_TASK_METHODS)[number];
export type WaitServiceTransferMethod = (typeof WAIT_SERVICE_TRANSFER_METHODS)[number];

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
  activeTransfers?: number;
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
  origin?: TaskOrigin;
  workspaceId?: string;
  binding?: string;
  sessionId?: string;
}

/** MCPs and hooks derive the trusted scope before IPC. Require it even when
 * falling back to the offline ledger; only administrative queries can omit it. */
export function assertListScope(clientType: WaitServiceClientType, scope: WaitServiceScope): void {
  if ((clientType === "mcp" || clientType === "hook") && (!scope.workspaceId || !scope.binding || !scope.sessionId)) {
    throw new WaitServiceError(
      "SERVICE_FORBIDDEN",
      "MCP and hook list requests require a complete workspaceId, binding and sessionId scope",
    );
  }
}

export interface WaitServiceStopParams {
  force?: boolean;
  drain?: boolean;
  timeoutMs?: number;
}

export interface WaitServiceIssueSummary {
  origin?: TaskOrigin;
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
  /** Optional, point-in-time eligibility only, never a delivery receipt. */
  codexWakeEligible?: boolean;
}

export interface WaitServiceStatus {
  codexHomeMatches?: boolean;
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
  activeTransfers?: number;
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
  transfers?: unknown[];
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
  delivery?: "queued" | "start_now";
  inputId?: string;
  commandId?: string;
  reason?: string;
}

export interface WaitServiceDeliverableEventsResult {
  watches: WakeWatch[];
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

export interface WaitServiceStartTaskParams {
  origin?: TaskOrigin;
  profilePath: string;
  sessionId: string;
  command: string;
  cwd?: string;
  env?: Record<string, string>;
  executionTimeoutMs?: number;
  maxOutputBytes?: number;
  intent?: string;
}

export interface WaitServiceWaitTaskParams {
  origin?: TaskOrigin;
  profilePath: string;
  sessionId: string;
  jobId: string;
  waitTimeoutMs?: number;
  intent?: string;
}

export interface WaitServiceTaskRefParams {
  origin?: TaskOrigin;
  profilePath: string;
  sessionId: string;
  jobId: string;
}

export interface WaitServiceStartTaskResult {
  jobId: string;
  workspaceId: string;
  binding: string;
  sessionId: string;
  createdAt: string;
  intent: string;
  observation: WaitServiceRegisterTaskResult;
}

export interface WaitServiceWaitTaskResult {
  task: {
    jobId: string;
    state: string;
    exitCode?: number;
    completedAt?: number;
    reason?: string;
    cancelRequested?: boolean;
    eventId?: string;
  };
  timedOut: boolean;
  stdoutOffset: number;
  stderrOffset: number;
  /** Base64 of the displayed stdout bytes (shared display cap across both streams). */
  stdout: string;
  /** Base64 of the displayed stderr bytes (shared display cap across both streams). */
  stderr: string;
  omitted: number;
  displayedBytes: number;
  maxDisplayBytes: number;
}

export interface WaitServiceTaskAckResult {
  acknowledged: true;
  jobId: string;
}

export interface WaitServiceTransferStartParams {
  origin?: TaskOrigin;
  profilePath: string;
  sessionId: string;
  direction: "upload" | "download";
  localPath: string;
  path: string;
  create?: boolean;
  overwrite?: boolean;
  expectedVersion?: string;
  chunkSize?: number;
  budgetMs?: number;
  background?: boolean;
}

export interface WaitServiceTransferRefParams {
  origin?: TaskOrigin;
  profilePath: string;
  sessionId: string;
  transferId: string;
}

export interface WaitServiceTransferWaitParams extends WaitServiceTransferRefParams {
  budgetMs?: number;
  waitTimeoutMs?: number;
}

export interface WaitServiceTransferResumeParams extends WaitServiceTransferRefParams {
  budgetMs?: number;
}

export interface WaitServiceTransferRegisterParams extends WaitServiceTransferRefParams {
  cancel?: boolean;
}

export interface WaitServiceTransferWaitResult {
  timedOut: boolean;
  outcome?: TransferOutcome;
}

export interface WaitServiceTransferRegisterResult {
  registered: true;
  transferId: string;
  started: boolean;
  driverRunning: boolean;
  state?: string;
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
    codexEnvironmentId?: string;
    stop?: WaitServiceStopParams;
    promptCovered?: { sessionId: string; eventIds: string[]; origin?: TaskOrigin };
    wakeProgress?: WakeProgress;
    registration?: TaskObservationRegistration;
    deliveryClaim?: WaitServiceDeliveryClaimParams;
    deliveryReport?: WaitServiceDeliveryReportParams;
    startTask?: WaitServiceStartTaskParams;
    waitTask?: WaitServiceWaitTaskParams;
    taskRef?: WaitServiceTaskRefParams;
    transferStart?: WaitServiceTransferStartParams;
    transferWait?: WaitServiceTransferWaitParams;
    transferRef?: WaitServiceTransferRefParams;
    transferResume?: WaitServiceTransferResumeParams;
    transferRegister?: WaitServiceTransferRegisterParams;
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

const TASK_JOB_ID_PATTERN = /^[A-Za-z0-9_-]{1,80}$/;
const MAX_PROFILE_PATH_LENGTH = 32768;
const MAX_COMMAND_LENGTH = 262144;
const MAX_INTENT_LENGTH = 500;
const MAX_ENV_ENTRIES = 256;
const MAX_ENV_KEY_LENGTH = 1024;
const MAX_ENV_VALUE_LENGTH = 32768;

function parseTaskProfilePath(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_PROFILE_PATH_LENGTH) return undefined;
  if (value.includes("\0") || !isAbsolute(value)) return undefined;
  return value;
}

function parseTaskIdentity(value: unknown): string | undefined {
  if (typeof value !== "string" || !IDENTITY_FIELD_PATTERN.test(value)) return undefined;
  return value;
}

function parseTaskJobId(value: unknown): string | undefined {
  if (typeof value !== "string" || !TASK_JOB_ID_PATTERN.test(value)) return undefined;
  return value;
}

function parseOptionalNonnegativeInteger(value: unknown, name: string): number | string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    return `Invalid ${name}`;
  }
  return value;
}

function parseOptionalIntent(value: unknown): string | undefined | null {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_INTENT_LENGTH
    || value.includes("\0") || value.trim().length === 0) return null;
  return value;
}

function parseTaskEnv(value: unknown): Record<string, string> | undefined | null {
  if (value === undefined) return undefined;
  if (!isPlainObject(value)) return null;
  const entries = Object.entries(value);
  if (entries.length > MAX_ENV_ENTRIES) return null;
  const pairs: Array<[string, string]> = [];
  for (const [key, item] of entries) {
    if (key.length === 0 || key.length > MAX_ENV_KEY_LENGTH || key.includes("\0") || key.includes("=")) return null;
    if (typeof item !== "string" || item.length > MAX_ENV_VALUE_LENGTH || item.includes("\0")) return null;
    pairs.push([key, item]);
  }
  return Object.fromEntries(pairs);
}

function validateTaskRef(
  method: string,
  params: Record<string, unknown>,
  allowed: readonly string[],
): { ok: true; profilePath: string; sessionId: string; origin?: TaskOrigin; jobId: string } | { ok: false; error: WaitServiceRequestError } {
  for (const key of Object.keys(params)) {
    if (key !== "origin" && !allowed.includes(key)) {
      return { ok: false, error: { code: "SERVICE_INVALID_PARAMS", message: `Unknown ${method} parameter: ${key}` } };
    }
  }
  const profilePath = parseTaskProfilePath(params.profilePath);
  if (!profilePath) return { ok: false, error: { code: "SERVICE_INVALID_PARAMS", message: `Invalid ${method} profilePath` } };
  const sessionId = parseTaskIdentity(params.sessionId);
  if (!sessionId) return { ok: false, error: { code: "SERVICE_INVALID_PARAMS", message: `Invalid ${method} sessionId` } };
  const jobId = parseTaskJobId(params.jobId);
  if (!jobId) return { ok: false, error: { code: "SERVICE_INVALID_PARAMS", message: `Invalid ${method} jobId` } };
  if (params.origin !== undefined && !isTaskOrigin(params.origin)) {
    return { ok: false, error: { code: "SERVICE_INVALID_PARAMS", message: "Invalid task origin" } };
  }
  return { ok: true, profilePath, sessionId, origin: params.origin, jobId };
}

const TRANSFER_ID_FIELD_PATTERN = /^[A-Za-z0-9_-]{1,80}$/;
const MAX_TRANSFER_PATH_LENGTH = 32768;
const MAX_TRANSFER_VERSION_LENGTH = 1024;

function parseTransferPathValue(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_TRANSFER_PATH_LENGTH) return undefined;
  if (value.includes("\0")) return undefined;
  return value;
}

function parseTransferTransferId(value: unknown): string | undefined {
  if (typeof value !== "string" || !TRANSFER_ID_FIELD_PATTERN.test(value)) return undefined;
  return value;
}

function parseOptionalTransferString(
  value: unknown,
  max: number,
): { ok: true; value?: string } | { ok: false } {
  if (value === undefined) return { ok: true };
  if (typeof value !== "string" || value.length > max || value.includes("\0")) return { ok: false };
  return { ok: true, value };
}

function parseOptionalTransferBoolean(
  value: unknown,
): { ok: true; value?: boolean } | { ok: false } {
  if (value === undefined) return { ok: true };
  if (typeof value !== "boolean") return { ok: false };
  return { ok: true, value };
}

function validateTransferRef(
  method: string,
  params: Record<string, unknown>,
  allowed: readonly string[],
): { ok: true; profilePath: string; sessionId: string; origin?: TaskOrigin; transferId: string }
  | { ok: false; error: WaitServiceRequestError } {
  const reject = (message: string): { ok: false; error: WaitServiceRequestError } => ({
    ok: false,
    error: { code: "SERVICE_INVALID_PARAMS", message },
  });
  for (const key of Object.keys(params)) {
    if (key !== "origin" && !allowed.includes(key)) return reject(`Unknown ${method} parameter: ${key}`);
  }
  const profilePath = parseTaskProfilePath(params.profilePath);
  if (!profilePath) return reject(`Invalid ${method} profilePath`);
  const sessionId = parseTaskIdentity(params.sessionId);
  if (!sessionId) return reject(`Invalid ${method} sessionId`);
  const transferId = parseTransferTransferId(params.transferId);
  if (!transferId) return reject(`Invalid ${method} transferId`);
  if (params.origin !== undefined && !isTaskOrigin(params.origin)) return reject(`Invalid ${method} origin`);
  return { ok: true, profilePath, sessionId, transferId, origin: params.origin };
}

export function validateWaitServiceParams(method: WaitServiceMethod, params: Record<string, unknown>): ParamsValidation {
  if (method === "status") {
    const keys = Object.keys(params);
    if (keys.length === 1 && keys[0] === "codexEnvironmentId") {
      const id = params.codexEnvironmentId;
      return typeof id === "string" && /^[0-9a-f]{64}$/.test(id)
        ? { ok: true, codexEnvironmentId: id } : invalidParams("Invalid Codex environment identifier");
    }
    if (keys.length > 0) return invalidParams(`Unknown status parameter: ${keys[0]}`);
    return { ok: true };
  }
  if (method === "list") {
    const scope: WaitServiceScope = {};
    for (const key of Object.keys(params)) {
      if (key === "origin") {
        if (!isTaskOrigin(params.origin)) return invalidParams("Invalid origin filter");
        scope.origin = params.origin;
        continue;
      }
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
  if (method === "promptCovered") {
    const { sessionId, eventIds, origin } = params;
    if (Object.keys(params).length !== (origin === undefined ? 2 : 3)
      || (origin !== undefined && !isTaskOrigin(origin))
      || typeof sessionId !== "string" || !IDENTITY_FIELD_PATTERN.test(sessionId)
      || !Array.isArray(eventIds) || !eventIds.length || eventIds.length > 1024
      || !eventIds.every(id => typeof id === "string" && /^[0-9a-f]{64}$/.test(id))) return invalidParams("Invalid prompt snapshot");
    return { ok: true, promptCovered: { sessionId, eventIds, origin } };
  }
  if (method === "wakeProgress") {
    const { sessionId, requestId, commandId, status } = params;
    if (typeof sessionId !== "string" || !IDENTITY_FIELD_PATTERN.test(sessionId)) return invalidParams("Invalid wake sessionId");
    if (status === "busy" && Object.keys(params).length === 2) return { ok: true, wakeProgress: { sessionId, status } };
    if (Object.keys(params).length !== 4 || typeof requestId !== "string" || !COMPLETION_EVENT_REQUEST_ID_PATTERN.test(requestId)
      || typeof commandId !== "string" || !IDENTITY_FIELD_PATTERN.test(commandId)
      || (status !== "completed" && status !== "failed" && status !== "interrupted")) return invalidParams("Invalid wake progress");
    return { ok: true, wakeProgress: { sessionId, requestId, commandId, status } };
  }
  if (method === "reportDelivery") {
    const allowed = ["sessionId", "requestId", "outcome", "delivery", "inputId", "commandId", "reason"];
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
    const delivery = params.delivery;
    if (delivery !== undefined && (params.outcome !== "accepted" || (delivery !== "queued" && delivery !== "start_now"))) {
      return invalidParams("Invalid reportDelivery delivery");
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
        ...(delivery !== undefined ? { delivery } : {}),
        ...(inputId !== undefined ? { inputId } : {}),
        ...(commandId !== undefined ? { commandId } : {}),
        ...(reason !== undefined ? { reason } : {}),
      },
    };
  }
  if (method === "startTask") {
    const allowed = [
      "profilePath", "sessionId", "origin", "command", "cwd", "env",
      "executionTimeoutMs", "maxOutputBytes", "intent",
    ];
    for (const key of Object.keys(params)) {
      if (!allowed.includes(key)) return invalidParams(`Unknown startTask parameter: ${key}`);
    }
    const profilePath = parseTaskProfilePath(params.profilePath);
    if (!profilePath) return invalidParams("Invalid startTask profilePath");
    const sessionId = parseTaskIdentity(params.sessionId);
    if (!sessionId) return invalidParams("Invalid startTask sessionId");
    if (params.origin !== undefined && !isTaskOrigin(params.origin)) return invalidParams("Invalid startTask origin");
    if (typeof params.command !== "string" || params.command.length === 0
      || params.command.length > MAX_COMMAND_LENGTH || params.command.includes("\0")) {
      return invalidParams("Invalid startTask command");
    }
    let cwd: string | undefined;
    if (params.cwd !== undefined) {
      if (typeof params.cwd !== "string" || params.cwd.length === 0
        || params.cwd.length > MAX_PROFILE_PATH_LENGTH || params.cwd.includes("\0")) {
        return invalidParams("Invalid startTask cwd");
      }
      cwd = params.cwd;
    }
    const env = parseTaskEnv(params.env);
    if (env === null) return invalidParams("Invalid startTask env");
    const executionTimeoutMs = parseOptionalNonnegativeInteger(params.executionTimeoutMs, "startTask executionTimeoutMs");
    if (typeof executionTimeoutMs === "string") return invalidParams(executionTimeoutMs);
    const maxOutputBytes = parseOptionalNonnegativeInteger(params.maxOutputBytes, "startTask maxOutputBytes");
    if (typeof maxOutputBytes === "string") return invalidParams(maxOutputBytes);
    const intent = parseOptionalIntent(params.intent);
    if (intent === null) return invalidParams("Invalid startTask intent");
    return {
      ok: true,
      startTask: {
        profilePath,
        sessionId,
        ...(params.origin ? { origin: params.origin } : {}),
        command: params.command,
        ...(cwd !== undefined ? { cwd } : {}),
        ...(env !== undefined ? { env } : {}),
        ...(executionTimeoutMs !== undefined ? { executionTimeoutMs } : {}),
        ...(maxOutputBytes !== undefined ? { maxOutputBytes } : {}),
        ...(intent !== undefined ? { intent } : {}),
      },
    };
  }
  if (method === "waitTask") {
    const parsed = validateTaskRef("waitTask", params, [
      "profilePath", "sessionId", "jobId", "waitTimeoutMs", "intent",
    ]);
    if (!parsed.ok) return parsed;
    const waitTimeoutMs = parseOptionalNonnegativeInteger(params.waitTimeoutMs, "waitTask waitTimeoutMs");
    if (typeof waitTimeoutMs === "string") return invalidParams(waitTimeoutMs);
    const intent = parseOptionalIntent(params.intent);
    if (intent === null) return invalidParams("Invalid waitTask intent");
    return {
      ok: true,
      waitTask: {
        profilePath: parsed.profilePath,
        sessionId: parsed.sessionId,
        ...(parsed.origin ? { origin: parsed.origin } : {}),
        jobId: parsed.jobId,
        ...(waitTimeoutMs !== undefined ? { waitTimeoutMs } : {}),
        ...(intent !== undefined ? { intent } : {}),
      },
    };
  }
  if (method === "taskStatus" || method === "taskCancel" || method === "taskAck") {
    const parsed = validateTaskRef(method, params, ["profilePath", "sessionId", "jobId"]);
    if (!parsed.ok) return parsed;
    return {
      ok: true,
      taskRef: {
        profilePath: parsed.profilePath,
        sessionId: parsed.sessionId,
        ...(parsed.origin ? { origin: parsed.origin } : {}),
        jobId: parsed.jobId,
      },
    };
  }
  if (method === "transferStart") {
    const allowed = [
      "profilePath", "sessionId", "origin", "direction", "localPath", "path",
      "create", "overwrite", "expectedVersion", "chunkSize", "budgetMs", "background",
    ];
    for (const key of Object.keys(params)) {
      if (!allowed.includes(key)) return invalidParams(`Unknown transferStart parameter: ${key}`);
    }
    const profilePath = parseTaskProfilePath(params.profilePath);
    if (!profilePath) return invalidParams("Invalid transferStart profilePath");
    const sessionId = parseTaskIdentity(params.sessionId);
    if (!sessionId) return invalidParams("Invalid transferStart sessionId");
    if (params.origin !== undefined && !isTaskOrigin(params.origin)) return invalidParams("Invalid transferStart origin");
    if (params.direction !== "upload" && params.direction !== "download") {
      return invalidParams("Invalid transferStart direction");
    }
    const localPath = parseTransferPathValue(params.localPath);
    if (!localPath) return invalidParams("Invalid transferStart localPath");
    const remotePath = parseTransferPathValue(params.path);
    if (!remotePath) return invalidParams("Invalid transferStart path");
    const create = parseOptionalTransferBoolean(params.create);
    if (!create.ok) return invalidParams("Invalid transferStart create");
    const overwrite = parseOptionalTransferBoolean(params.overwrite);
    if (!overwrite.ok) return invalidParams("Invalid transferStart overwrite");
    const expectedVersion = parseOptionalTransferString(params.expectedVersion, MAX_TRANSFER_VERSION_LENGTH);
    if (!expectedVersion.ok) return invalidParams("Invalid transferStart expectedVersion");
    const chunkSize = parseOptionalNonnegativeInteger(params.chunkSize, "transferStart chunkSize");
    if (typeof chunkSize === "string") return invalidParams(chunkSize);
    const budgetMs = parseOptionalNonnegativeInteger(params.budgetMs, "transferStart budgetMs");
    if (typeof budgetMs === "string") return invalidParams(budgetMs);
    const background = parseOptionalTransferBoolean(params.background);
    if (!background.ok) return invalidParams("Invalid transferStart background");
    return {
      ok: true,
      transferStart: {
        profilePath,
        sessionId,
        ...(params.origin && { origin: params.origin }),
        direction: params.direction,
        localPath,
        path: remotePath,
        ...(create.value !== undefined ? { create: create.value } : {}),
        ...(overwrite.value !== undefined ? { overwrite: overwrite.value } : {}),
        ...(expectedVersion.value !== undefined ? { expectedVersion: expectedVersion.value } : {}),
        ...(chunkSize !== undefined ? { chunkSize } : {}),
        ...(budgetMs !== undefined ? { budgetMs } : {}),
        ...(background.value !== undefined ? { background: background.value } : {}),
      },
    };
  }
  if (method === "transferWait") {
    const parsed = validateTransferRef("transferWait", params, [
      "profilePath", "sessionId", "transferId", "budgetMs", "waitTimeoutMs",
    ]);
    if (!parsed.ok) return parsed;
    const budgetMs = parseOptionalNonnegativeInteger(params.budgetMs, "transferWait budgetMs");
    if (typeof budgetMs === "string") return invalidParams(budgetMs);
    const waitTimeoutMs = parseOptionalNonnegativeInteger(params.waitTimeoutMs, "transferWait waitTimeoutMs");
    if (typeof waitTimeoutMs === "string") return invalidParams(waitTimeoutMs);
    return {
      ok: true,
      transferWait: {
        profilePath: parsed.profilePath,
        sessionId: parsed.sessionId,
        transferId: parsed.transferId,
        ...(parsed.origin && { origin: parsed.origin }),
        ...(budgetMs !== undefined ? { budgetMs } : {}),
        ...(waitTimeoutMs !== undefined ? { waitTimeoutMs } : {}),
      },
    };
  }
  if (method === "transferResume") {
    const parsed = validateTransferRef("transferResume", params, [
      "profilePath", "sessionId", "transferId", "budgetMs",
    ]);
    if (!parsed.ok) return parsed;
    const budgetMs = parseOptionalNonnegativeInteger(params.budgetMs, "transferResume budgetMs");
    if (typeof budgetMs === "string") return invalidParams(budgetMs);
    return {
      ok: true,
      transferResume: {
        profilePath: parsed.profilePath,
        sessionId: parsed.sessionId,
        transferId: parsed.transferId,
        ...(parsed.origin && { origin: parsed.origin }),
        ...(budgetMs !== undefined ? { budgetMs } : {}),
      },
    };
  }
  if (method === "transferStatus" || method === "transferCancel" || method === "transferAck") {
    const parsed = validateTransferRef(method, params, ["profilePath", "sessionId", "transferId"]);
    if (!parsed.ok) return parsed;
    return {
      ok: true,
      transferRef: {
        profilePath: parsed.profilePath,
        sessionId: parsed.sessionId,
        transferId: parsed.transferId,
        ...(parsed.origin && { origin: parsed.origin }),
      },
    };
  }
  if (method === "transferRegister") {
    const parsed = validateTransferRef("transferRegister", params, [
      "profilePath", "sessionId", "transferId", "cancel",
    ]);
    if (!parsed.ok) return parsed;
    const cancel = parseOptionalTransferBoolean(params.cancel);
    if (!cancel.ok) return invalidParams("Invalid transferRegister cancel");
    return {
      ok: true,
      transferRegister: {
        profilePath: parsed.profilePath,
        sessionId: parsed.sessionId,
        transferId: parsed.transferId,
        ...(parsed.origin && { origin: parsed.origin }),
        ...(cancel.value !== undefined ? { cancel: cancel.value } : {}),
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
    for (;;) {
      const at = buffer.indexOf("\n");
      const frame = at < 0 ? buffer : buffer.slice(0, at + 1);
      if (Buffer.byteLength(frame, "utf8") > WAIT_SERVICE_MAX_LINE_BYTES) {
        stopped = true;
        handlers.onProtocolError("Message exceeds the protocol line limit");
        return;
      }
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
