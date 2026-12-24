import { isTaskOrigin, type TaskOrigin } from "./task-origin.js";
import { createHash, randomUUID } from "node:crypto";
import { link, lstat, open, readFile, readdir, unlink } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import {
  chmodPrivateFile,
  ensureWaitServiceDirectories,
  isMissingError,
  resolveWaitServiceStateDir,
  unlinkIfExists,
  WaitServiceError,
  waitServicePaths,
  type WaitServicePaths,
  type WaitServiceStateDirOptions,
} from "./wait-service-common.js";

import type { WorkspaceConfig } from "../config/workspace.js";

/** Keep a lost start acknowledgement observable without issuing another registration. */
export async function observeUnconfirmedStart(
  error: unknown,
  config: WorkspaceConfig,
  sessionId: string,
  intent: string,
  options: WaitServiceStateDirOptions & { pluginReceipt?: boolean } = {},
  origin?: TaskOrigin,
): Promise<never> {
  const fault = error as { code?: string; jobId?: string };
  if (fault?.code !== "START_UNCONFIRMED" || !fault.jobId) throw error;
  try {
    const { workspaceId, bindingName, profilePath } = config;
    const registration = createTaskObservationRegistration({
      profilePath, workspaceId, bindingName, sessionId, origin, jobId: fault.jobId, intent,
    });
    await writeTaskObservationRegistration(registration, options);
  } catch {
    // Preserve the original error code and jobId even if the inbox is unavailable.
    if (error instanceof Error) error.message += options.pluginReceipt
      ? "; observation registration failed" : "; observation registration failed, use wait with the original jobId";
  }
  if (origin && !options.pluginReceipt && error instanceof Error) {
    error.message += ". Use remote_wait with the original jobId to reconcile, not another remote_bash.";
  }
  throw error;
}

export const TASK_OBSERVATION_SCHEMA_VERSION = 1 as const;
export const TASK_OBSERVATION_KIND = "task" as const;

/**
 * Completion-event contract shared with #64.
 *
 * The task completion eventId itself remains generated only by
 * TaskService.status() when a task reaches a terminal state:
 *   sha256(JSON.stringify([workspaceId, jobId, state, completedAt]))
 * The historical "workspaceId" label above denotes the binding-local identity
 * (WorkspaceConfig.identity), not the profile's workspaceId field: TaskService
 * is constructed with config.identity for local task ownership. This rule and
 * its string value stay unchanged for stored-registration compatibility; it
 * tells the wait service which derivation it must keep consuming, never
 * authorizes inventing a different eventId, and does not reserve one at
 * registration time.
 */
export const TASK_OBSERVATION_COMPLETION_EVENT_RULE = {
  version: 1,
  eventIdSource: "task_service_status_terminal",
  eventIdDerivation: "sha256(JSON.stringify([workspaceId, jobId, state, completedAt]))",
} as const;

export type TaskObservationCompletionEventRule = typeof TASK_OBSERVATION_COMPLETION_EVENT_RULE;

/**
 * One durable task-observation registration in `~/.ssh-mcp-agent/service/inbox/`.
 * Written by MCP/CLI producers before or independently of the shared wait
 * service; #64 consumes these files to attach remote task observation.
 */
export interface TaskObservationRegistration {
  schemaVersion: 1 | 2;
  kind: "task";
  /** Stable sha256(JSON.stringify([workspaceId, jobId])) identifier and filename stem. */
  registrationId: string;
  /** Absolute path of the binding profile the task belongs to. */
  profilePath: string;
  workspaceId: string;
  bindingName?: string;
  origin?: TaskOrigin;
  sessionId: string;
  jobId: string;
  intent: string;
  /** Local task record creation timestamp (ISO-8601). */
  createdAt: string;
  completionEventRule: TaskObservationCompletionEventRule;
}

export interface TaskObservationIssue {
  file: string;
  code: "INVALID_JSON" | "INVALID_REGISTRATION";
}

export interface TaskObservationReadResult {
  registrations: TaskObservationRegistration[];
  issues: TaskObservationIssue[];
}

const REGISTRATION_ID_PATTERN = /^[0-9a-f]{64}$/;
const JOB_ID_PATTERN = /^[A-Za-z0-9_-]{1,80}$/;
const REGISTRATION_KEYS = new Set([
  "schemaVersion", "kind", "registrationId", "profilePath", "workspaceId",
  "bindingName", "origin", "sessionId", "jobId", "intent", "createdAt", "completionEventRule",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown, max?: number): value is string {
  return typeof value === "string" && value.length > 0 && !value.includes("\0")
    && (max === undefined || value.length <= max);
}

/** Stable registration identity derived from workspaceId + jobId. */
export function taskObservationRegistrationId(workspaceId: string, jobId: string): string {
  return createHash("sha256").update(JSON.stringify([workspaceId, jobId])).digest("hex");
}

export interface CreateTaskObservationRegistrationInput {
  profilePath: string;
  workspaceId: string;
  bindingName?: string;
  origin?: TaskOrigin;
  sessionId: string;
  jobId: string;
  intent: string;
  createdAt?: string;
}

export function createTaskObservationRegistration(input: CreateTaskObservationRegistrationInput): TaskObservationRegistration {
  const createdAt = input.createdAt ?? new Date().toISOString();
  const registrationId = taskObservationRegistrationId(input.workspaceId, input.jobId);
  const registration: TaskObservationRegistration = {
    schemaVersion: input.origin ? 2 : TASK_OBSERVATION_SCHEMA_VERSION,
    ...(input.origin !== undefined ? { origin: input.origin } : {}),
    kind: TASK_OBSERVATION_KIND,
    registrationId,
    profilePath: resolve(input.profilePath),
    workspaceId: input.workspaceId,
    ...(input.bindingName ? { bindingName: input.bindingName } : {}),
    sessionId: input.sessionId,
    jobId: input.jobId,
    intent: input.intent,
    createdAt,
    completionEventRule: TASK_OBSERVATION_COMPLETION_EVENT_RULE,
  };
  const parsed = parseTaskObservationRegistration(registration);
  if (!parsed) throw new Error("Invalid task observation registration input");
  return parsed;
}

/** Validate a stored registration strictly; returns a normalized copy or undefined. */
export function parseTaskObservationRegistration(value: unknown): TaskObservationRegistration | undefined {
  if (!isRecord(value)) return undefined;
  for (const key of Object.keys(value)) {
    if (!REGISTRATION_KEYS.has(key)) return undefined;
  }
  if (value.kind !== TASK_OBSERVATION_KIND) return undefined;
  if (value.origin !== undefined && !isTaskOrigin(value.origin)) return undefined;
  if (value.schemaVersion !== (value.origin ? 2 : TASK_OBSERVATION_SCHEMA_VERSION)) return undefined;
  if (!nonEmptyString(value.profilePath) || !isAbsolute(value.profilePath)) return undefined;
  if (!nonEmptyString(value.workspaceId, 128)) return undefined;
  if (value.bindingName !== undefined && !nonEmptyString(value.bindingName, 64)) return undefined;
  if (!nonEmptyString(value.sessionId, 256)) return undefined;
  if (!nonEmptyString(value.jobId, 80) || !JOB_ID_PATTERN.test(value.jobId)) return undefined;
  if (typeof value.intent !== "string") return undefined;
  if (typeof value.createdAt !== "string" || Number.isNaN(Date.parse(value.createdAt))) return undefined;
  if (typeof value.registrationId !== "string" || !REGISTRATION_ID_PATTERN.test(value.registrationId)) return undefined;
  if (value.registrationId !== taskObservationRegistrationId(value.workspaceId, value.jobId)) return undefined;
  const rule = value.completionEventRule;
  if (!isRecord(rule) || rule.version !== TASK_OBSERVATION_COMPLETION_EVENT_RULE.version
    || rule.eventIdSource !== TASK_OBSERVATION_COMPLETION_EVENT_RULE.eventIdSource
    || rule.eventIdDerivation !== TASK_OBSERVATION_COMPLETION_EVENT_RULE.eventIdDerivation) return undefined;
  return {
    schemaVersion: value.origin ? 2 : 1,
    ...(value.origin ? { origin: value.origin } : {}),
    kind: "task",
    registrationId: value.registrationId,
    profilePath: value.profilePath,
    workspaceId: value.workspaceId,
    ...(value.bindingName !== undefined ? { bindingName: value.bindingName } : {}),
    sessionId: value.sessionId,
    jobId: value.jobId,
    intent: value.intent,
    createdAt: value.createdAt,
    completionEventRule: TASK_OBSERVATION_COMPLETION_EVENT_RULE,
  };
}

export function taskObservationInboxPaths(options: WaitServiceStateDirOptions = {}): WaitServicePaths {
  return waitServicePaths(resolveWaitServiceStateDir(options));
}

export function taskObservationPath(paths: Pick<WaitServicePaths, "inboxDir">, registrationId: string): string {
  if (!REGISTRATION_ID_PATTERN.test(registrationId)) {
    throw new Error("Invalid task observation registration identifier");
  }
  return join(paths.inboxDir, `${registrationId}.json`);
}

export interface WrittenTaskObservation {
  registration: TaskObservationRegistration;
  path: string;
}

/**
 * Publish the fully written inode without replacing a concurrent producer's
 * registration. A stable registration ID cannot change owner on replay.
 */
export async function writeTaskObservationRegistration(
  registration: TaskObservationRegistration,
  options: WaitServiceStateDirOptions = {},
): Promise<WrittenTaskObservation> {
  const validated = parseTaskObservationRegistration(registration);
  if (!validated) throw new Error("Invalid task observation registration");
  const paths = taskObservationInboxPaths(options);
  const target = taskObservationPath(paths, validated.registrationId);
  await ensureWaitServiceDirectories(paths);
  const serialized = JSON.stringify(validated);
  const checkExisting = async () => {
    if (!(await lstat(target)).isFile()) {
      throw new WaitServiceError("SERVICE_REGISTRATION_CONFLICT", "Registration must be a regular file");
    }
    const existing = parseTaskObservationRegistration(JSON.parse(await readFile(target, "utf8")));
    if (JSON.stringify(existing) !== serialized) {
      throw new WaitServiceError("SERVICE_REGISTRATION_CONFLICT", "Registration already exists for this task");
    }
  };
  // The MCP normally published this exact durable inode before calling IPC.
  // Compare the entire validated registration, not just the stable ID.
  try {
    await checkExisting();
    return { registration: validated, path: target };
  } catch (error) {
    if (!isMissingError(error)) throw error;
  }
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
        await link(temporary, target);
        break;
      } catch (error) {
        const fault = error as NodeJS.ErrnoException;
        if (fault.code === "EEXIST") {
          try {
            await checkExisting();
            break;
          } catch (readError) {
            if (isMissingError(readError) && attempt < 4) continue;
            throw readError;
          }
        }
        if (process.platform !== "win32" || (fault.code !== "EPERM" && fault.code !== "EBUSY")) throw error;
        if (attempt === 4) throw error;
        await new Promise(resolveDelay => setTimeout(resolveDelay, 25 * 2 ** attempt));
      }
    }
  } finally {
    await unlink(temporary).catch(() => undefined);
  }
  return { registration: validated, path: target };
}

/** Read every valid registration in the service inbox, reporting corrupt files separately. */
export async function readTaskObservations(options: WaitServiceStateDirOptions = {}): Promise<TaskObservationReadResult> {
  const paths = taskObservationInboxPaths(options);
  let entries;
  try {
    entries = await readdir(paths.inboxDir, { withFileTypes: true });
  } catch (error) {
    if (isMissingError(error)) return { registrations: [], issues: [] };
    throw error;
  }
  const registrations: TaskObservationRegistration[] = [];
  const issues: TaskObservationIssue[] = [];
  const files = entries
    .filter(entry => entry.isFile() && entry.name.endsWith(".json"))
    .map(entry => entry.name)
    .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
  for (const file of files) {
    let raw: unknown;
    try {
      raw = JSON.parse(await readFile(join(paths.inboxDir, file), "utf8"));
    } catch {
      issues.push({ file, code: "INVALID_JSON" });
      continue;
    }
    const parsed = parseTaskObservationRegistration(raw);
    if (!parsed || file !== `${parsed.registrationId}.json`) {
      issues.push({ file, code: "INVALID_REGISTRATION" });
      continue;
    }
    registrations.push(parsed);
  }
  registrations.sort((left, right) => left.createdAt.localeCompare(right.createdAt) || left.jobId.localeCompare(right.jobId));
  return { registrations, issues };
}

export async function listTaskObservationRegistrations(
  options: WaitServiceStateDirOptions = {},
): Promise<TaskObservationRegistration[]> {
  return (await readTaskObservations(options)).registrations;
}

export async function removeTaskObservationRegistration(
  registrationId: string,
  options: WaitServiceStateDirOptions = {},
): Promise<boolean> {
  const paths = taskObservationInboxPaths(options);
  return unlinkIfExists(taskObservationPath(paths, registrationId));
}
