import { spawn, type ChildProcess } from "node:child_process";
import { readdir, readFile, stat, unlink } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  acquireWaitServiceStartLock,
  cleanupStaleStartLock,
  isMissingError,
  isProcessAlive,
  probeWaitServiceEndpoint,
  queryProcessCommandLine,
  queryProcessStartTime,
  readWaitServiceRegistry,
  resolveWaitServiceStateDir,
  unlinkIfExists,
  waitServicePaths,
  WaitServiceError,
  WAIT_SERVICE_TEMP_MAX_AGE_MS,
  type ProcessCommandLineQuery,
  type ProcessStartTimeQuery,
  type WaitServiceClientType,
  type WaitServicePaths,
  type WaitServiceRegistry,
  type WaitServiceStateDirOptions,
} from "./wait-service-common.js";
import { loadWorkspaceConfig, identityStateDirectory } from "../config/workspace.js";
import { transferDriverRunning } from "./transfer-driver.js";
import { readTransferServiceRegistrations } from "./wait-service-transfer-registry.js";
import {
  connectWaitService,
  type WaitServiceClientOptions,
} from "./wait-service-client.js";
import type {
  WaitServiceIssueSummary,
  WaitServiceListResult,
  WaitServiceScope,
  WaitServiceStatus,
  WaitServiceStopParams,
} from "./wait-service-protocol.js";
import {
  completionEventMatchesScope,
  readCompletionEvents,
  summarizeCompletionEvent,
} from "./wait-service-events.js";
import { readTaskObservations } from "./wait-service-inbox.js";

export interface WaitServiceAdminOptions extends WaitServiceStateDirOptions {
  protocolVersion?: number;
  buildVersion?: string;
  connectTimeoutMs?: number;
  requestTimeoutMs?: number;
  processStartTimeQuery?: ProcessStartTimeQuery;
  /** Handshake client type for read-only status/list calls; management stays cli. */
  clientType?: WaitServiceClientType;
}

function clientOptions(options: WaitServiceAdminOptions, clientType: WaitServiceClientType): WaitServiceClientOptions {
  return {
    stateDir: options.stateDir,
    homeDir: options.homeDir,
    env: options.env,
    clientType,
    protocolVersion: options.protocolVersion,
    buildVersion: options.buildVersion,
    connectTimeoutMs: options.connectTimeoutMs,
    requestTimeoutMs: options.requestTimeoutMs,
  };
}

function adminPaths(options: WaitServiceAdminOptions): WaitServicePaths {
  return waitServicePaths(resolveWaitServiceStateDir(options));
}

function delay(ms: number): Promise<void> {
  return new Promise(resolveDelay => {
    setTimeout(resolveDelay, ms);
  });
}

function isUnavailable(error: unknown): boolean {
  return error instanceof WaitServiceError && error.code === "SERVICE_UNAVAILABLE";
}

function isTransientUnavailable(error: unknown): boolean {
  return error instanceof WaitServiceError
    && (error.code === "SERVICE_UNAVAILABLE" || error.code === "SERVICE_STOPPING" || error.code === "SERVICE_DISCONNECTED");
}

export interface WaitServiceStatusResult {
  running: boolean;
  service: WaitServiceStatus | null;
  staleRegistry?: boolean;
  registry?: WaitServiceRegistry;
}

export async function getWaitServiceStatus(options: WaitServiceAdminOptions = {}): Promise<WaitServiceStatusResult> {
  const paths = adminPaths(options);
  try {
    const client = await connectWaitService(clientOptions(options, options.clientType ?? "cli"));
    try {
      return { running: true, service: await client.status() };
    } finally {
      client.close();
    }
  } catch (error) {
    if (!isUnavailable(error)) throw error;
  }
  const read = await readWaitServiceRegistry(paths.registryPath);
  if (read.status === "valid") {
    return { running: false, service: null, staleRegistry: true, registry: read.registry };
  }
  if (read.status === "invalid") return { running: false, service: null, staleRegistry: true };
  return { running: false, service: null };
}

export interface WaitServiceListAdminOptions extends WaitServiceAdminOptions {
  /** Scope forwarded to the service list method (workspaceId/binding/sessionId). */
  scope?: WaitServiceScope;
}

export interface WaitServiceListAdminResult extends WaitServiceListResult {
  running: boolean;
  service: WaitServiceStatus | null;
}

export async function listWaitService(options: WaitServiceListAdminOptions = {}): Promise<WaitServiceListAdminResult> {
  const scope = options.scope ?? {};
  try {
    const client = await connectWaitService(clientOptions(options, options.clientType ?? "cli"));
    try {
      const service = await client.status();
      const list = await client.list(scope);
      return {
        running: true,
        service,
        tasks: list.tasks,
        events: list.events,
        ...(list.issues ? { issues: list.issues } : {}),
      };
    } finally {
      client.close();
    }
  } catch (error) {
    if (!isUnavailable(error)) throw error;
  }
  // Offline fallback reads the persisted event ledger and inbox without creating
  // any state directory; filters are applied with the same strict scope rules.
  const ledger = await readCompletionEvents(options);
  const inbox = await readTaskObservations(options);
  const eventsByJob = new Map<string, (typeof ledger.events)[number]>();
  for (const event of ledger.events) eventsByJob.set(`${event.workspaceId}\u0000${event.jobId}`, event);
  const scopeFiltered = scope.workspaceId !== undefined || scope.binding !== undefined || scope.sessionId !== undefined;
  const events = ledger.events.filter(event => completionEventMatchesScope(event, scope)).map(summarizeCompletionEvent);
  const tasks = inbox.registrations.filter(registration => {
    if (scope.workspaceId !== undefined && registration.workspaceId !== scope.workspaceId) return false;
    if (scope.binding !== undefined && (registration.bindingName ?? registration.workspaceId) !== scope.binding) return false;
    if (scope.sessionId !== undefined && registration.sessionId !== scope.sessionId) return false;
    return true;
  }).map(registration => {
    const event = eventsByJob.get(`${registration.workspaceId}\u0000${registration.jobId}`);
    return {
      registrationId: registration.registrationId,
      jobId: registration.jobId,
      workspaceId: registration.workspaceId,
      binding: registration.bindingName ?? registration.workspaceId,
      sessionId: registration.sessionId,
      intent: registration.intent,
      state: "recorded",
      createdAt: registration.createdAt,
      lastContactAt: null,
      connection: "unknown",
      eventId: event?.eventId ?? null,
      deliveryStatus: event?.delivery.status ?? null,
    };
  });
  const issues: WaitServiceIssueSummary[] = [];
  if (!scopeFiltered) {
    for (const issue of inbox.issues) {
      issues.push({
        source: "inbox",
        code: issue.code,
        file: issue.file,
        message: issue.code === "INVALID_JSON" ? "Task observation inbox file is not valid JSON" : "Task observation inbox file is invalid",
      });
    }
    for (const issue of ledger.issues) {
      issues.push({
        source: "ledger",
        code: issue.code,
        file: issue.file,
        message: issue.code === "INVALID_JSON" ? "Completion event file is not valid JSON" : "Completion event file is invalid",
      });
    }
  }
  return {
    running: false,
    service: null,
    tasks,
    events,
    ...(issues.length > 0 ? { issues } : {}),
  };
}

export interface WaitServiceEnsureOptions extends WaitServiceAdminOptions {
  idleTimeoutMs?: number;
  startTimeoutMs?: number;
  /** Optional override for the spawned service process (tests/version switch). */
  serviceProtocolVersion?: number;
  serviceBuildVersion?: string;
}

export interface WaitServiceEnsureResult {
  running: true;
  started: boolean;
  service: WaitServiceStatus;
}

function hostEntrypoint(): string {
  return fileURLToPath(new URL("../cli/service-host.js", import.meta.url));
}

/** Wait until an exiting incompatible service releases its endpoint and registry. */
async function waitForEndpointRelease(paths: WaitServicePaths, timeoutMs: number): Promise<boolean> {
  const before = await readWaitServiceRegistry(paths.registryPath);
  const oldServiceId = before.status === "valid" ? before.registry.serviceId : undefined;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const reachable = await probeWaitServiceEndpoint(paths.endpoint, 100);
    if (!reachable) {
      const after = await readWaitServiceRegistry(paths.registryPath);
      const stillOld = after.status === "valid" && oldServiceId !== undefined
        && after.registry.serviceId === oldServiceId;
      if (!stillOld) return true;
    }
    if (Date.now() >= deadline) return false;
    await delay(25);
  }
}

export async function ensureWaitService(options: WaitServiceEnsureOptions = {}): Promise<WaitServiceEnsureResult> {
  const stateDir = resolveWaitServiceStateDir(options);
  const paths = waitServicePaths(stateDir);
  const connectOptions = { ...options, stateDir };
  const tryAttach = async (): Promise<WaitServiceEnsureResult | undefined> => {
    const client = await connectWaitService(clientOptions(connectOptions, "cli"));
    try {
      return { running: true, started: false, service: await client.status() };
    } finally {
      client.close();
    }
  };
  try {
    const attached = await tryAttach();
    if (attached) return attached;
  } catch (error) {
    if (error instanceof WaitServiceError && error.code === "SERVICE_VERSION_INCOMPATIBLE") {
      if (error.details?.exiting === true) {
        const released = await waitForEndpointRelease(paths, options.startTimeoutMs ?? 5000);
        if (!released) {
          throw new WaitServiceError(
            "SERVICE_STOP_TIMEOUT",
            "Timed out waiting for the incompatible shared wait service to release its endpoint",
            { stateDir: paths.stateDir, ...(error.details ?? {}) },
          );
        }
        // A concurrent ensure may already have started the compatible service.
        try {
          const attached = await tryAttach();
          if (attached) return attached;
        } catch (retryError) {
          if (!isTransientUnavailable(retryError)) throw retryError;
        }
      } else {
        throw error;
      }
    } else if (error instanceof WaitServiceError && error.code === "SERVICE_VERSION_BUSY") {
      throw error;
    } else if (!isTransientUnavailable(error)) {
      throw error;
    }
  }

  const startTimeoutMs = options.startTimeoutMs ?? 5000;
  const deadline = Date.now() + startTimeoutMs;
  const env: NodeJS.ProcessEnv = { ...process.env, ...(options.env ?? {}), SSH_MCP_SERVICE_STATE_DIR: paths.stateDir };
  let child: ChildProcess | undefined;
  let spawnCount = 0;
  let lastSpawnAt = 0;
  let childExitCode: number | null | undefined;
  // A contender spawned by this ensure call must never outlive the call after
  // another instance won; otherwise it could bind later once the winner stops.
  const stopContender = (winnerPid?: number) => {
    if (!child || (winnerPid !== undefined && child.pid === winnerPid)) return;
    const pid = child.pid;
    try { child.kill(); } catch { /* already exited */ }
    if (pid !== undefined) {
      try { process.kill(pid); } catch { /* already exited */ }
    }
  };
  const spawnHost = () => {
    const args = [...process.execArgv, hostEntrypoint(), "--state-dir", paths.stateDir];
    if (options.idleTimeoutMs !== undefined) args.push("--idle-timeout", String(options.idleTimeoutMs));
    const serviceProtocolVersion = options.serviceProtocolVersion ?? options.protocolVersion;
    const serviceBuildVersion = options.serviceBuildVersion ?? options.buildVersion;
    if (serviceProtocolVersion !== undefined) {
      args.push("--protocol-version", String(serviceProtocolVersion));
    }
    if (serviceBuildVersion !== undefined) {
      args.push("--build-version", serviceBuildVersion);
    }
    const spawned = spawn(process.execPath, args, {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      env,
    });
    spawned.once("error", () => undefined);
    spawned.once("exit", code => {
      if (child === spawned) childExitCode = code;
    });
    spawned.unref();
    child = spawned;
    childExitCode = undefined;
    spawnCount++;
    lastSpawnAt = Date.now();
  };
  spawnHost();

  while (Date.now() < deadline) {
    try {
      const client = await connectWaitService({ ...clientOptions(connectOptions, "cli"), connectTimeoutMs: 300 });
      let status: WaitServiceStatus;
      try {
        status = await client.status();
      } finally {
        client.close();
      }
      const started = child?.pid === status.pid;
      if (!started) stopContender(status.pid);
      return { running: true, started, service: status };
    } catch (error) {
      if (!isTransientUnavailable(error)) throw error;
    }
    const exited = childExitCode !== undefined;
    if ((!child || exited) && spawnCount < 4) {
      const waitAfterExit = exited && childExitCode === 0 ? 250 : 0;
      if (Date.now() - lastSpawnAt >= waitAfterExit
        && !(await probeWaitServiceEndpoint(paths.endpoint, 100))) spawnHost();
    }
    await delay(Math.max(1, Math.min(25, deadline - Date.now())));
  }
  stopContender();
  throw new WaitServiceError("SERVICE_START_TIMEOUT", "Timed out waiting for the shared wait service to start", {
    stateDir: paths.stateDir,
    spawnedPid: child?.pid,
  });
}

export interface WaitServiceStopOptions extends WaitServiceAdminOptions {
  force?: boolean;
  drain?: boolean;
  timeoutMs?: number;
  waitTimeoutMs?: number;
}

export interface WaitServiceStopResult {
  running: false;
  stopped: boolean;
  serviceId?: string;
  forced?: boolean;
  drained?: boolean;
}

export async function stopWaitService(options: WaitServiceStopOptions = {}): Promise<WaitServiceStopResult> {
  const paths = adminPaths(options);
  const force = options.force === true;
  const drain = options.drain === true;
  let client;
  try {
    client = await connectWaitService(clientOptions(options, "cli"));
  } catch (error) {
    if (isUnavailable(error)) {
      return { running: false, stopped: false, forced: force, drained: drain };
    }
    throw error;
  }
  const serviceId = client.hello.serviceId;
  const pid = client.hello.pid;
  try {
    const params: WaitServiceStopParams = {};
    if (force) params.force = true;
    if (drain) params.drain = true;
    if (options.timeoutMs !== undefined) params.timeoutMs = options.timeoutMs;
    try {
      await client.stop(params);
    } catch (error) {
      // A forced stop may close the connection before its acknowledgement arrives.
      const tolerated = error instanceof WaitServiceError
        && (error.code === "SERVICE_DISCONNECTED" || error.code === "SERVICE_REQUEST_TIMEOUT");
      if (!(force && tolerated)) throw error;
    }
  } finally {
    client.close();
  }

  const waitTimeoutMs = options.waitTimeoutMs ?? 5000;
  const deadline = Date.now() + waitTimeoutMs;
  while (Date.now() < deadline) {
    const reachable = await probeWaitServiceEndpoint(paths.endpoint, 150);
    const read = await readWaitServiceRegistry(paths.registryPath);
    const stillRegistered = read.status === "valid" && read.registry.serviceId === serviceId;
    if (!reachable && !stillRegistered) {
      return { running: false, stopped: true, serviceId, forced: force, drained: drain };
    }
    await delay(25);
  }

  if (force) {
    // Verify service identity (start time + serviceId) before any kill fallback;
    // never signal a PID that may have been reused by an unrelated process.
    const read = await readWaitServiceRegistry(paths.registryPath);
    const registry = read.status === "valid" ? read.registry : undefined;
    if (registry && registry.serviceId === serviceId && registry.pid === pid) {
      const liveStart = await (options.processStartTimeQuery ?? queryProcessStartTime)(registry.pid).catch(() => undefined);
      if (liveStart && registry.processStartTime !== "unavailable" && liveStart === registry.processStartTime) {
        try {
          process.kill(registry.pid);
        } catch {
          // ESRCH or refused: wait for the normal exit check below.
        }
        const killDeadline = Date.now() + 1000;
        while (Date.now() < killDeadline) {
          if (!isProcessAlive(registry.pid)) {
            await unlinkIfExists(paths.registryPath).catch(() => undefined);
            return { running: false, stopped: true, serviceId, forced: true, drained: drain };
          }
          await delay(25);
        }
      }
    }
  }
  throw new WaitServiceError("SERVICE_STOP_TIMEOUT", "The shared wait service did not stop in time", {
    serviceId,
    pid,
  });
}

export interface WaitServiceReapOptions extends WaitServiceAdminOptions {
  tempMaxAgeMs?: number;
  lockTimeoutMs?: number;
  processCommandLineQuery?: ProcessCommandLineQuery;
}

export interface WaitServiceReapResult {
  running: boolean;
  serviceId?: string;
  removedRegistry: boolean;
  removedEndpoint: boolean;
  terminatedServicePids: number[];
  pidReused: number[];
  removedWaiters: string[];
  terminatedWaiterPids: number[];
  removedTempFiles: string[];
  removedStaleLock: boolean;
  removedTransferRegistrations: string[];
  removedTransferDrivers: string[];
  terminatedTransferDriverPids: number[];
  transferPidReused: number[];
  skipped: string[];
}

/** Legacy per-task waiter records (pre-service versions) live in waiters/*.json.
 * Reap clears the records and terminates only processes whose recorded start
 * identity still matches the live process, never a PID reused by someone else. */
async function reapLegacyWaiters(
  paths: WaitServicePaths,
  queryStart: ProcessStartTimeQuery,
  result: WaitServiceReapResult,
): Promise<void> {
  let entries: string[];
  try {
    entries = await readdir(paths.waitersDir);
  } catch (error) {
    if (isMissingError(error)) return;
    throw error;
  }
  for (const name of entries.filter(entry => entry.endsWith(".json")).sort()) {
    const file = join(paths.waitersDir, name);
    let record: { pid?: unknown; processStartTime?: unknown } | undefined;
    try {
      record = JSON.parse(await readFile(file, "utf8")) as { pid?: unknown; processStartTime?: unknown };
    } catch {
      record = undefined;
    }
    const pid = typeof record?.pid === "number" && Number.isSafeInteger(record.pid) && record.pid > 0
      ? record.pid
      : undefined;
    const recorded = typeof record?.processStartTime === "string" ? record.processStartTime : undefined;
    if (pid !== undefined && recorded && recorded !== "unavailable" && isProcessAlive(pid)) {
      const liveStart = await queryStart(pid).catch(() => undefined);
      if (liveStart !== undefined && liveStart === recorded) {
        try {
          process.kill(pid);
          result.terminatedWaiterPids.push(pid);
        } catch (error) {
          if ((error as NodeJS.ErrnoException | undefined)?.code !== "ESRCH") {
            result.skipped.push(`waiter-kill-failed:${pid}`);
          }
        }
      } else if (liveStart !== undefined && liveStart !== recorded) {
        result.pidReused.push(pid);
      } else if (liveStart === undefined) {
        result.skipped.push(`waiter-identity-unavailable:${pid}`);
      }
    }
    await unlinkIfExists(file).catch(() => undefined);
    result.removedWaiters.push(name);
  }
}

async function cleanupTempFiles(paths: WaitServicePaths, maxAgeMs: number): Promise<string[]> {
  const removed: string[] = [];
  const now = Date.now();
  const scan = async (directory: string, prefix: string) => {
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch (error) {
      if (isMissingError(error)) return;
      throw error;
    }
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".tmp")) continue;
      const file = join(directory, entry.name);
      try {
        const info = await stat(file);
        if (now - info.mtimeMs <= maxAgeMs) continue;
        await unlink(file);
        removed.push(prefix + entry.name);
      } catch (error) {
        if (!isMissingError(error)) throw error;
      }
    }
  };
  await scan(paths.stateDir, "");
  await scan(paths.inboxDir, "inbox/");
  await scan(paths.eventsDir, "events/");
  await scan(paths.transfersDir, "transfers/");
  return removed;
}

const REAP_TERMINAL_TRANSFER_STATES = new Set(["completed", "failed", "cancelled", "interrupted"]);

function legacyWorkerMatchesCommandLine(commandLine: string, transferId: string, profilePath: string): boolean {
  return commandLine.includes("transfer-worker.js")
    && commandLine.includes("--transfer-id")
    && commandLine.includes(transferId)
    && commandLine.includes(profilePath);
}

async function cleanupTransferTempFiles(
  directory: string,
  maxAgeMs: number,
  transferId: string,
  result: WaitServiceReapResult,
): Promise<void> {
  let entries;
  try { entries = await readdir(directory, { withFileTypes: true }); }
  catch (error) { if (isMissingError(error)) return; throw error; }
  const now = Date.now();
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".tmp")) continue;
    const file = join(directory, entry.name);
    try {
      const info = await stat(file);
      if (now - info.mtimeMs <= maxAgeMs) continue;
      await unlink(file);
      result.removedTempFiles.push(`transfer:${transferId}/${entry.name}`);
    } catch (error) {
      if (!isMissingError(error)) throw error;
    }
  }
}

/** Clean stale transfer driver metadata/processes and terminal/expired service
 * registrations discovered through durable transfer registrations. Records
 * themselves stay readable/resumable; paused metadata is preserved. */
async function reapTransfers(
  paths: WaitServicePaths,
  options: WaitServiceReapOptions,
  queryStart: ProcessStartTimeQuery,
  queryCommandLine: ProcessCommandLineQuery,
  liveService: { serviceId?: string; pid?: number },
  result: WaitServiceReapResult,
): Promise<void> {
  const read = await readTransferServiceRegistrations({ stateDir: paths.stateDir });
  for (const issue of read.issues) result.skipped.push(`transfer-registration-invalid:${issue.file}`);
  const now = Date.now();
  const maxAgeMs = options.tempMaxAgeMs ?? WAIT_SERVICE_TEMP_MAX_AGE_MS;
  for (const registration of read.registrations) {
    const transferId = registration.transferId;
    const registrationFile = `${transferId}.json`;
    let config;
    try { config = await loadWorkspaceConfig(registration.profilePath); }
    catch {
      result.skipped.push(`transfer-profile-unavailable:${transferId}`);
      continue;
    }
    if (config.workspaceId !== registration.workspaceId) {
      result.skipped.push(`transfer-workspace-mismatch:${transferId}`);
      continue;
    }
    const base = join(identityStateDirectory(config.localStateDir, config.identity), "transfers", transferId);
    let record: Record<string, unknown> | null = null;
    let recordReadable = false;
    try {
      const parsed = JSON.parse(await readFile(join(base, "record.json"), "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        record = parsed as Record<string, unknown>;
        recordReadable = true;
      }
    } catch (error) {
      if (!isMissingError(error)) record = null;
    }
    const state = typeof record?.state === "string" ? record.state : undefined;
    const terminal = state !== undefined && REAP_TERMINAL_TRANSFER_STATES.has(state);
    const unknown = state === "unknown";
    const expired = typeof record?.expiresAt === "number" && record.expiresAt <= now;
    let driver: Record<string, unknown> | null = null;
    try {
      const parsed = JSON.parse(await readFile(join(base, "driver.json"), "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) driver = parsed as Record<string, unknown>;
    } catch (error) {
      if (!isMissingError(error)) driver = null;
    }
    const driverError = driver?.error as { phase?: unknown } | undefined;
    const paused = driver !== null && recordReadable && !terminal && !unknown && !expired
      && driverError?.phase === "transfer-state";
    let endpointLive = false;
    try { endpointLive = await transferDriverRunning(config.identity, transferId); }
    catch { endpointLive = false; }
    if (endpointLive) {
      // A live driver endpoint (service-managed or legacy) is never killed or deleted.
      await cleanupTransferTempFiles(base, maxAgeMs, transferId, result);
      continue;
    }
    if (driver !== null) {
      const driverPid = typeof driver.pid === "number" && Number.isSafeInteger(driver.pid) && driver.pid > 0
        ? driver.pid
        : undefined;
      const liveServicePid = liveService.pid;
      if (liveServicePid !== undefined && driverPid === liveServicePid) {
        // Never signal the live service process or delete its managed driver metadata.
        await cleanupTransferTempFiles(base, maxAgeMs, transferId, result);
        continue;
      }
      if (paused) {
        // Paused metadata carries retryAfter/diagnosticLog for an explicit resume.
      } else {
        if (driverPid !== undefined && isProcessAlive(driverPid)) {
          const recordedStart = typeof driver.processStartTime === "string" && driver.processStartTime !== "unavailable"
            ? driver.processStartTime
            : undefined;
          if (recordedStart) {
            const liveStart = await queryStart(driverPid).catch(() => undefined);
            if (liveStart !== undefined && liveStart === recordedStart) {
              try {
                process.kill(driverPid);
                result.terminatedTransferDriverPids.push(driverPid);
              } catch (error) {
                if ((error as NodeJS.ErrnoException | undefined)?.code !== "ESRCH") {
                  result.skipped.push(`transfer-driver-kill-failed:${driverPid}`);
                }
              }
            } else if (liveStart !== undefined) {
              result.transferPidReused.push(driverPid);
            } else {
              result.skipped.push(`transfer-driver-identity-unavailable:${driverPid}`);
            }
          } else {
            const commandLine = await queryCommandLine(driverPid).catch(() => undefined);
            if (commandLine === undefined) {
              result.skipped.push(`transfer-driver-identity-unavailable:${driverPid}`);
            } else if (legacyWorkerMatchesCommandLine(commandLine, transferId, registration.profilePath)) {
              try {
                process.kill(driverPid);
                result.terminatedTransferDriverPids.push(driverPid);
              } catch (error) {
                if ((error as NodeJS.ErrnoException | undefined)?.code !== "ESRCH") {
                  result.skipped.push(`transfer-driver-kill-failed:${driverPid}`);
                }
              }
            } else {
              result.transferPidReused.push(driverPid);
            }
          }
        }
        if (await unlinkIfExists(join(base, "driver.json")).catch(() => false)) {
          result.removedTransferDrivers.push(`${transferId}/driver.json`);
        }
      }
    }
    await cleanupTransferTempFiles(base, maxAgeMs, transferId, result);
    if (!recordReadable || terminal || unknown || expired) {
      if (await unlinkIfExists(join(paths.transfersDir, registrationFile)).catch(() => false)) {
        result.removedTransferRegistrations.push(registrationFile);
      }
    }
  }
}

export async function reapWaitService(options: WaitServiceReapOptions = {}): Promise<WaitServiceReapResult> {
  const stateDir = resolveWaitServiceStateDir(options);
  const paths = waitServicePaths(stateDir);
  const queryStart = options.processStartTimeQuery ?? queryProcessStartTime;
  const queryCommandLine = options.processCommandLineQuery ?? queryProcessCommandLine;
  const result: WaitServiceReapResult = {
    running: false,
    removedRegistry: false,
    removedEndpoint: false,
    terminatedServicePids: [],
    pidReused: [],
    removedWaiters: [],
    terminatedWaiterPids: [],
    removedTempFiles: [],
    removedStaleLock: false,
    removedTransferRegistrations: [],
    removedTransferDrivers: [],
    terminatedTransferDriverPids: [],
    transferPidReused: [],
    skipped: [],
  };

  let live = false;
  let liveServiceId: string | undefined;
  let liveServicePid: number | undefined;
  try {
    // Probe with the live service's recorded versions first so a read-only reap
    // check never triggers an idle incompatible version exit by itself.
    const registryRead = await readWaitServiceRegistry(paths.registryPath);
    if (registryRead.status === "valid") {
      liveServiceId = registryRead.registry.serviceId;
      liveServicePid = registryRead.registry.pid;
    }
    const probeOptions = registryRead.status === "valid"
      ? {
        ...clientOptions({ ...options, stateDir }, "cli"),
        protocolVersion: registryRead.registry.protocolVersion,
        buildVersion: registryRead.registry.buildVersion,
      }
      : clientOptions({ ...options, stateDir }, "cli");
    const client = await connectWaitService({ ...probeOptions, connectTimeoutMs: 500 });
    live = true;
    result.running = true;
    result.serviceId = client.hello.serviceId;
    liveServiceId = client.hello.serviceId;
    liveServicePid = client.hello.pid;
    client.close();
  } catch (error) {
    if (error instanceof WaitServiceError) {
      if (error.code === "SERVICE_UNAVAILABLE") {
        live = await probeWaitServiceEndpoint(paths.endpoint, 400);
      } else if (error.code === "SERVICE_VERSION_INCOMPATIBLE") {
        // The endpoint is owned by a live (older or newer) service; leave it alone.
        live = true;
        result.running = true;
      } else if (error.code === "SERVICE_INVALID_TOKEN" || error.code === "SERVICE_TOKEN_UNAVAILABLE"
        || error.code === "SERVICE_DISCONNECTED" || error.code === "SERVICE_PROTOCOL_ERROR") {
        live = await probeWaitServiceEndpoint(paths.endpoint, 400);
        if (live) result.running = true;
      } else {
        throw error;
      }
    } else {
      throw error;
    }
  }
  if (!live && await probeWaitServiceEndpoint(paths.endpoint, 400)) {
    live = true;
    result.running = true;
  }

  let stateDirPresent = false;
  try {
    stateDirPresent = (await stat(paths.stateDir)).isDirectory();
  } catch {
    stateDirPresent = false;
  }
  if (!live && stateDirPresent) {
    if (await cleanupStaleStartLock(paths.startLockPath).catch(() => false)) {
      result.removedStaleLock = true;
    }
    let lock: (() => Promise<void>) | undefined;
    try {
      lock = await acquireWaitServiceStartLock(paths, { timeoutMs: options.lockTimeoutMs ?? 1500 });
    } catch (error) {
      result.skipped.push("start-lock-busy");
    }
    try {
      if (lock) {
        const read = await readWaitServiceRegistry(paths.registryPath);
        if (read.status === "valid") {
          const registry = read.registry;
          const alive = isProcessAlive(registry.pid);
          const liveStart = alive ? await queryStart(registry.pid).catch(() => undefined) : undefined;
          const verified = alive && liveStart !== undefined
            && registry.processStartTime !== "unavailable"
            && liveStart === registry.processStartTime;
          if (verified) {
            try {
              process.kill(registry.pid);
              result.terminatedServicePids.push(registry.pid);
            } catch (error) {
              if ((error as NodeJS.ErrnoException | undefined)?.code !== "ESRCH") {
                result.skipped.push(`service-kill-failed:${registry.pid}`);
              }
            }
          } else if (alive && liveStart !== undefined && liveStart !== registry.processStartTime) {
            result.pidReused.push(registry.pid);
          } else if (alive && liveStart === undefined) {
            result.skipped.push(`service-identity-unavailable:${registry.pid}`);
          }
          const removed = await unlinkIfExists(paths.registryPath).catch(() => false);
          result.removedRegistry = removed;
        } else if (read.status === "invalid") {
          const removed = await unlinkIfExists(paths.registryPath).catch(() => false);
          result.removedRegistry = removed;
        }

        if (process.platform !== "win32") {
          try {
            const info = await stat(paths.endpoint);
            if (info.isSocket() && !(await probeWaitServiceEndpoint(paths.endpoint, 200))) {
              if (await unlinkIfExists(paths.endpoint)) result.removedEndpoint = true;
            }
          } catch (error) {
            if (!isMissingError(error)) result.skipped.push("endpoint-cleanup-failed");
          }
        }
      }
    } finally {
      if (lock) await lock().catch(() => undefined);
    }
  }

  await reapLegacyWaiters(paths, queryStart, result);
  await reapTransfers(paths, options, queryStart, queryCommandLine,
    { ...(liveServiceId ? { serviceId: liveServiceId } : {}), ...(liveServicePid !== undefined ? { pid: liveServicePid } : {}) },
    result);
  result.removedTempFiles = await cleanupTempFiles(paths, options.tempMaxAgeMs ?? WAIT_SERVICE_TEMP_MAX_AGE_MS);
  return result;
}
