import { isTaskOrigin, type TaskOrigin } from "./task-origin.js";
import { isAbsolute, join, resolve } from "node:path";
import { readdir, readFile } from "node:fs/promises";
import {
  chmodPrivateFile,
  ensureWaitServiceDirectories,
  isMissingError,
  resolveWaitServiceStateDir,
  unlinkIfExists,
  waitServicePaths,
  type WaitServiceStateDirOptions,
} from "./wait-service-common.js";
import { writeTransferState } from "./transfer-state.js";

export const TRANSFER_SERVICE_REGISTRATION_SCHEMA_VERSION = 1 as const;
export const TRANSFER_SERVICE_REGISTRATION_KIND = "transfer" as const;

const TRANSFER_ID_PATTERN = /^[a-f0-9]{32}$/;
const IDENTITY_FIELD_PATTERN = /^[^\0-\x1f\x7f]{1,256}$/;
const BINDING_NAME_PATTERN = /^[^\0-\x1f\x7f]{1,64}$/;
const REGISTRATION_KEYS = new Set([
  "schemaVersion", "kind", "transferId", "profilePath", "workspaceId",
  "bindingName", "sessionId", "origin", "direction", "createdAt", "updatedAt", "transferDirectory",
]);

export interface TransferServiceRegistration {
  schemaVersion: 1;
  kind: "transfer";
  transferId: string;
  profilePath: string;
  workspaceId: string;
  bindingName?: string;
  sessionId: string;
  origin?: TaskOrigin;
  direction: "upload" | "download";
  createdAt: string;
  updatedAt: string;
  transferDirectory?: string;
}

export interface TransferServiceRegistrationIssue {
  file: string;
  code: "INVALID_JSON" | "INVALID_REGISTRATION";
}

export interface TransferServiceRegistrationReadResult {
  registrations: TransferServiceRegistration[];
  issues: TransferServiceRegistrationIssue[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown, max?: number): value is string {
  return typeof value === "string" && value.length > 0 && !value.includes("\0")
    && (max === undefined || value.length <= max);
}

export function parseTransferServiceRegistration(value: unknown): TransferServiceRegistration | undefined {
  if (!isRecord(value)) return undefined;
  for (const key of Object.keys(value)) {
    if (!REGISTRATION_KEYS.has(key)) return undefined;
  }
  if (value.schemaVersion !== TRANSFER_SERVICE_REGISTRATION_SCHEMA_VERSION || value.kind !== TRANSFER_SERVICE_REGISTRATION_KIND) {
    return undefined;
  }
  if (typeof value.transferId !== "string" || !TRANSFER_ID_PATTERN.test(value.transferId)) return undefined;
  if (!nonEmptyString(value.profilePath, 32768) || value.profilePath.includes("\0") || !isAbsolute(value.profilePath)) {
    return undefined;
  }
  if (!nonEmptyString(value.workspaceId, 128) || !IDENTITY_FIELD_PATTERN.test(value.workspaceId)) return undefined;
  if (value.bindingName !== undefined
    && (typeof value.bindingName !== "string" || !BINDING_NAME_PATTERN.test(value.bindingName))) return undefined;
  if (value.origin !== undefined && !isTaskOrigin(value.origin)) return undefined;
  if (typeof value.sessionId !== "string" || !IDENTITY_FIELD_PATTERN.test(value.sessionId)) return undefined;
  if (value.direction !== "upload" && value.direction !== "download") return undefined;
  if (typeof value.createdAt !== "string" || Number.isNaN(Date.parse(value.createdAt))) return undefined;
  if (typeof value.updatedAt !== "string" || Number.isNaN(Date.parse(value.updatedAt))) return undefined;
  if (value.transferDirectory !== undefined
    && (typeof value.transferDirectory !== "string" || value.transferDirectory.length === 0
      || value.transferDirectory.length > 32768 || value.transferDirectory.includes("\0")
      || !isAbsolute(value.transferDirectory))) return undefined;
  return {
    schemaVersion: 1,
    kind: "transfer",
    transferId: value.transferId,
    profilePath: value.profilePath,
    workspaceId: value.workspaceId,
    ...(value.bindingName !== undefined ? { bindingName: value.bindingName } : {}),
    sessionId: value.sessionId,
    ...(value.origin && { origin: value.origin }),
    direction: value.direction,
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
    ...(value.transferDirectory !== undefined ? { transferDirectory: value.transferDirectory } : {}),
  };
}

export interface CreateTransferServiceRegistrationInput {
  transferId: string;
  profilePath: string;
  workspaceId: string;
  bindingName?: string;
  sessionId: string;
  origin?: TaskOrigin;
  direction: "upload" | "download";
  createdAt?: string;
  updatedAt?: string;
  transferDirectory?: string;
}

export function createTransferServiceRegistration(
  input: CreateTransferServiceRegistrationInput,
): TransferServiceRegistration {
  const now = new Date().toISOString();
  const registration: TransferServiceRegistration = {
    schemaVersion: 1,
    kind: "transfer",
    transferId: input.transferId,
    profilePath: resolve(input.profilePath),
    workspaceId: input.workspaceId,
    ...(input.bindingName ? { bindingName: input.bindingName } : {}),
    sessionId: input.sessionId,
    origin: input.origin,
    direction: input.direction,
    createdAt: input.createdAt ?? now,
    updatedAt: input.updatedAt ?? now,
    ...(input.transferDirectory ? { transferDirectory: input.transferDirectory } : {}),
  };
  const parsed = parseTransferServiceRegistration(registration);
  if (!parsed) throw new Error("Invalid transfer service registration input");
  return parsed;
}

export function transferServiceRegistrationPath(
  paths: { transfersDir: string },
  transferId: string,
): string {
  if (!TRANSFER_ID_PATTERN.test(transferId)) {
    throw new Error("Invalid transfer identifier for service registration");
  }
  return join(paths.transfersDir, `${transferId}.json`);
}

export interface WrittenTransferServiceRegistration {
  registration: TransferServiceRegistration;
  path: string;
}

/** Persist one transfer registration atomically; safe before the service runs. */
export async function writeTransferServiceRegistration(
  registration: TransferServiceRegistration,
  options: WaitServiceStateDirOptions = {},
): Promise<WrittenTransferServiceRegistration> {
  const validated = parseTransferServiceRegistration(registration);
  if (!validated) throw new Error("Invalid transfer service registration");
  const paths = waitServicePaths(resolveWaitServiceStateDir(options));
  await ensureWaitServiceDirectories(paths);
  const target = transferServiceRegistrationPath(paths, validated.transferId);
  await writeTransferState(target, validated);
  await chmodPrivateFile(target);
  return { registration: validated, path: target };
}

export async function readTransferServiceRegistrations(
  options: WaitServiceStateDirOptions = {},
): Promise<TransferServiceRegistrationReadResult> {
  const paths = waitServicePaths(resolveWaitServiceStateDir(options));
  let entries;
  try {
    entries = await readdir(paths.transfersDir, { withFileTypes: true });
  } catch (error) {
    if (isMissingError(error)) return { registrations: [], issues: [] };
    throw error;
  }
  const registrations: TransferServiceRegistration[] = [];
  const issues: TransferServiceRegistrationIssue[] = [];
  const files = entries
    .filter(entry => entry.isFile() && entry.name.endsWith(".json"))
    .map(entry => entry.name)
    .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
  for (const file of files) {
    let raw: unknown;
    try {
      raw = JSON.parse(await readFile(join(paths.transfersDir, file), "utf8"));
    } catch {
      issues.push({ file, code: "INVALID_JSON" });
      continue;
    }
    const parsed = parseTransferServiceRegistration(raw);
    if (!parsed || file !== `${parsed.transferId}.json`) {
      issues.push({ file, code: "INVALID_REGISTRATION" });
      continue;
    }
    registrations.push(parsed);
  }
  registrations.sort((left, right) =>
    left.createdAt.localeCompare(right.createdAt) || left.transferId.localeCompare(right.transferId));
  return { registrations, issues };
}

export async function removeTransferServiceRegistration(
  transferId: string,
  options: WaitServiceStateDirOptions = {},
): Promise<boolean> {
  const paths = waitServicePaths(resolveWaitServiceStateDir(options));
  if (!TRANSFER_ID_PATTERN.test(transferId)) return false;
  return unlinkIfExists(join(paths.transfersDir, `${transferId}.json`));
}
