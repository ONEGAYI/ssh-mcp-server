import { isTaskOrigin, matchesTaskOrigin, sameOrigin, type LegacyZcodeCheck, type TaskOrigin } from "./task-origin.js";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, readdir, rename, unlink } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { identityStateDirectory } from "../config/workspace.js";
import { DEFAULT_INLINE_WAIT_MS } from "../config/inline-wait.js";
import { RemoteAgentError, type ExchangeOptions, type ExchangePhase } from "./remote-agent-client.js";
import { HookTaskIndex, mapStateFiles, StateFileIndex, version } from "./local-state-index.js";
import { launchWallTrace, traceStage, traceWorker } from "./performance-trace.js";
import { boundedCommandPreview } from "./wait-service-events.js";

interface RemoteCaller {
  call<T = Record<string, unknown>>(action: string, request: Record<string, unknown>,
    options?: ExchangeOptions): Promise<T>;
}

interface AckFailure {
  jobId: string;
  code: string;
  message: string;
  retriable: boolean;
}

interface AckRow {
  jobId: string;
  task?: RemoteTask;
  error?: { code: string; message: string };
}

export interface RemoteTask {
  jobId: string;
  state: "prepared" | "starting" | "running" | "exited" | "cancelled" | "interrupted" | "unknown";
  exitCode?: number;
  errorCode?: string;
  createdAt?: number;
  startedAt?: number;
  completedAt?: number;
  reason?: string;
  cancelRequested?: boolean;
  eventId?: string;
}

export interface TaskRequest {
  origin?: TaskOrigin;
  /** Local-only eligibility; never sent to the remote executor. */
  wakeEligible?: boolean;
  sessionId: string;
  command: string;
  cwd: string;
  env?: Record<string, string>;
  executionTimeoutMs?: number;
  maxOutputBytes?: number;
}

export type TaskStartStage = "ssh_connect" | "helper_install" | "task_register" | "task_record" | "task_start";

export interface TaskStartOptions {
  onStage?: (stage: TaskStartStage) => void;
  /** Notify the pool before any local recovery writes can stall. */
  onStartFailure?: (cause: unknown) => void;
  signal?: AbortSignal;
  /** Local ownership record has been published; this does not imply a send. */
  onRegistered?: (jobId: string) => void;
  onDispatch?: (jobId: string) => void;
  onConfirmed?: (record: TaskRecord) => void;
  /** Evaluate after registration and record sync, just before dispatch. */
  inlineWaitBudget?: () => number;
  /** Opt in to a bounded first page on the initial dispatch, never on replay. */
  onQuickResult?: (result: RemoteTask) => void;
}

export interface TaskRecord extends TaskRequest {
  /** A cancellable launch is not replayable until the original caller allows it. */
  dispatchGuarded?: boolean;
  schemaVersion: 1 | 2;
  /** Marker for tasks created through the register-then-execute protocol (v2). */
  protocol?: 2;
  jobId: string;
  workspaceId: string;
  createdAt: string;
}

type PendingSummary = Pick<TaskRecord, "jobId" | "createdAt" | "sessionId" | "wakeEligible" | "origin" | "cwd"> & {
  commandPreview: string;
};

interface OutputChunk {
  data: string;
  nextOffset: number;
  hasMore: boolean;
}

interface TaskOutput {
  jobId: string;
  state: RemoteTask["state"];
  terminal: boolean;
  stdout: OutputChunk;
  stderr: OutputChunk;
}

const TERMINAL = new Set(["exited", "cancelled", "interrupted"]);

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === "ENOENT";
}

async function syncJson(temporary: string, value: unknown): Promise<void> {
  const handle = await open(temporary, "wx", 0o600);
  try { await handle.writeFile(JSON.stringify(value)); await handle.sync(); }
  finally { await handle.close(); }
}

async function publishJson(temporary: string, path: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(temporary, path);
      return;
    } catch (error) {
      const fault = error as NodeJS.ErrnoException;
      if (process.platform !== "win32" || (fault.code !== "EPERM" && fault.code !== "EBUSY") || attempt === 4) throw error;
      await new Promise(resolveDelay => setTimeout(resolveDelay, 25 * 2 ** attempt));
    }
  }
}

async function atomicJson(path: string, value: unknown): Promise<void> {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await syncJson(temporary, value);
    await publishJson(temporary, path);
  } catch (error) {
    // A successful rename consumed the temporary file. Do not open a second
    // cancellation window before the caller can record the published jobId.
    await unlink(temporary).catch(cleanup => { if (!isMissing(cleanup)) throw cleanup; });
    throw error;
  }
}

const WAIT_ELAPSED = Symbol("wait elapsed");
async function observedBefore<T>(operation: Promise<T>, deadline: number): Promise<T | typeof WAIT_ELAPSED> {
  if (!Number.isFinite(deadline)) return operation;
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([operation, new Promise<typeof WAIT_ELAPSED>(resolve => {
      timer = setTimeout(() => resolve(WAIT_ELAPSED), Math.max(0, deadline - Date.now()));
    })]);
  } finally { if (timer) clearTimeout(timer); }
}

function waitAbortReason(signal?: AbortSignal): unknown {
  if (!signal?.aborted) return undefined;
  return signal.reason !== undefined
    ? signal.reason
    : new RemoteAgentError("WAIT_ABORTED", "Task wait was aborted");
}

function throwIfWaitAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw waitAbortReason(signal);
}

function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  throwIfWaitAborted(signal);
  if (!signal) return new Promise(resolve => setTimeout(resolve, ms));
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(waitAbortReason(signal));
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/** Durable local ownership and result acknowledgement; remote execution remains authoritative. */
export class TaskService {
  private readonly directory: string;
  readonly registryIssues: Array<{ jobId: string; code: string }> = [];
  private readonly summaries = new StateFileIndex<PendingSummary>();

  constructor(private readonly remote: RemoteCaller, stateDirectory: string, private readonly workspaceId: string) {
    if (!isAbsolute(stateDirectory)) throw new RemoteAgentError("INVALID_CONFIG", "Local state directory must be absolute");
    this.directory = join(identityStateDirectory(stateDirectory, workspaceId), "tasks");
  }

  private taskPath(jobId: string): string {
    if (!/^[a-zA-Z0-9_-]{1,80}$/.test(jobId)) throw new RemoteAgentError("INVALID_JOB_ID", "Invalid jobId. Copy the original from remote_pending.");
    return join(this.directory, jobId);
  }

  async record(jobId: string): Promise<TaskRecord> {
    return TaskService.readRecord(this.taskPath(jobId), jobId, this.workspaceId);
  }

  static async readRecord(taskDirectory: string, jobId: string, workspaceId: string): Promise<TaskRecord> {
    let record: TaskRecord;
    try { record = JSON.parse(await readFile(join(taskDirectory, "record.json"), "utf8")); }
    catch (error) {
      if (isMissing(error)) throw new RemoteAgentError("JOB_NOT_FOUND", "No local task. Check binding and remote_pending; do not rerun.");
      throw new RemoteAgentError("REGISTRY_CORRUPT", "Cannot read task registration. Check local state access; do not rerun.");
    }
    if (!record || (record.origin === undefined ? record.schemaVersion !== 1
      : record.schemaVersion !== 2 || record.protocol !== 2 || !isTaskOrigin(record.origin))
      || record.jobId !== jobId || record.workspaceId !== workspaceId) {
      throw new RemoteAgentError("TASK_SCOPE_MISMATCH", "Task belongs to another workspace. Check the original binding and jobId.");
    }
    return record;
  }

  async start(request: TaskRequest, options: TaskStartOptions = {}): Promise<TaskRecord> {
    if (request.origin !== undefined && (!isTaskOrigin(request.origin)
      || (request.origin.host === "codex" && request.wakeEligible === true))) {
      throw new RemoteAgentError("TASK_SCOPE_MISMATCH", "Invalid task origin");
    }
    if (!request.sessionId || request.sessionId.includes("\0")) throw new RemoteAgentError("INVALID_SESSION", "A real owner session identifier is required");
    const { signal, onStage } = options;
    const measure = launchWallTrace();
    const progress = (action: "task_register" | "task_start") => {
      onStage?.(action);
      return onStage && ((phase: ExchangePhase) => onStage(phase === "exchange" ? action : phase));
    };
    const checkStart = () => {
      if (signal?.aborted) throw new RemoteAgentError("START_NOT_SENT", "Request ended before task_start; no execution was requested");
    };
    checkStart();
    // Assignment is a hint, not a durable registration. Only the matching
    // prepared reply can publish a record and authorize the later send gate.
    // Readers only open job directories, never these private staging files.
    let stage: { record: TaskRecord; temporary: string; ready: Promise<void> } | undefined;
    const makeRecord = (jobId: string): TaskRecord => ({ ...request, env: request.env ?? {},
      schemaVersion: request.origin ? 2 : 1, protocol: 2, jobId, workspaceId: this.workspaceId,
      createdAt: new Date().toISOString() });
    const prepare = (jobId: string) => {
      this.taskPath(jobId); // Reject unsafe identifiers before any local I/O.
      const temporary = join(this.directory, `.register-${randomUUID()}.tmp`);
      const record = makeRecord(jobId);
      const ready = measure("recordSyncMs", async () => {
        await mkdir(this.directory, { recursive: true, mode: 0o700 });
        await syncJson(temporary, { ...record, dispatchGuarded: true });
      });
      void ready.catch(() => {}); // Joined before publishing or discarding.
      stage = { record, temporary, ready };
    };
    let record: TaskRecord;
    try {
      const registration = await this.remote.call<{ jobId: string; state: string }>("task_register", {
        protocol: 2, command: request.command, cwd: request.cwd, env: request.env ?? {},
        executionTimeoutMs: request.executionTimeoutMs, maxOutputBytes: request.maxOutputBytes,
      }, { beforeSend: checkStart, onPhase: progress("task_register"), taskSession: !!options.onQuickResult,
        onAssigned: signal && options.onQuickResult ? prepare : undefined });
      checkStart();
      if (!registration?.jobId || typeof registration.jobId !== "string" ||
          (stage && (stage.record.jobId !== registration.jobId || registration.state !== "prepared"))) {
        throw new RemoteAgentError("INVALID_HELPER_RESPONSE", "Missing or mismatched task registration");
      }
      onStage?.("task_record");
      record = stage?.record ?? makeRecord(registration.jobId);
      const dir = this.taskPath(record.jobId);
      if (stage) {
        await stage.ready;
        checkStart();
        await mkdir(dir, { mode: 0o700 });
        await publishJson(stage.temporary, join(dir, "record.json"));
        stage = undefined;
      } else {
        await measure("recordSyncMs", async () => {
          await mkdir(dir, { recursive: true, mode: 0o700 });
          await atomicJson(join(dir, "record.json"), signal ? { ...record, dispatchGuarded: true } : record);
        });
      }
    } finally {
      if (stage) {
        await stage.ready.catch(() => {});
        await unlink(stage.temporary).catch(error => { if (!isMissing(error)) throw error; });
      }
    }
    options.onRegistered?.(record.jobId);
    const directory = this.taskPath(record.jobId);
    const recordPath = join(directory, "record.json");
    let dispatched = false;
    const inlineWaitMs = options.onQuickResult ? options.inlineWaitBudget?.() ?? DEFAULT_INLINE_WAIT_MS : 0;
    let confirmation: Promise<void> | undefined;
    const confirm = (quickLaunchedAt?: number) => confirmation ??= atomicJson(
      join(directory, "started.json"), { confirmed: true,
        ...(quickLaunchedAt !== undefined && { quickLaunchedAt, inlineWaitMs }) },
    ).then(() => options.onConfirmed?.(record));
    try {
      checkStart();
      const started = await this.remote.call<RemoteTask>("task_start", {
        protocol: 2, jobId: record.jobId, ...(inlineWaitMs > 0 && { quick: true, inlineWaitMs }),
      }, {
        onPhase: progress("task_start"), taskSession: inlineWaitMs > 0,
        onLaunched: options.onConfirmed && inlineWaitMs > 0 ? () => {
          if (dispatched) void confirm(Date.now()).catch(() => {}); // Joined below, including disk errors.
        } : undefined,
        beforeSend: () => {
          checkStart();
          dispatched = true;
          options.onDispatch?.(record.jobId);
        },
      }).catch(error => {
        if (!confirmation) throw error;
        // Only the optional result page was lost. Keep the durable dispatch
        // guard, retire the transport and use the original job's handoff.
        options.onStartFailure?.(error);
        return undefined;
      });
      await confirm();
      if (inlineWaitMs > 0 && options.onQuickResult && started?.jobId === record.jobId && started.state === "exited") {
        traceWorker(started);
        options.onQuickResult(started);
      }
    } catch (cause) {
      options.onStartFailure?.(cause);
      // Before the transport writes stdin, neither cancellation nor a failed
      // SSH connection authorizes a future observer to start the command.
      if (signal && !dispatched) {
        const stopped = new RemoteAgentError("START_NOT_SENT", signal.aborted
          ? "Launch cancelled before sending task_start"
          : "Could not send task_start.");
        try { await this.saveRejection(record.jobId, stopped); }
        catch { stopped.message += " Could not persist local rejection; replay remains blocked."; }
        throw Object.assign(stopped, { jobId: record.jobId, cause });
      }
      const rejected = await this.saveRejection(record.jobId, cause);
      const error = new RemoteAgentError(rejected ? "START_REJECTED" : "START_UNCONFIRMED", rejected
        ? `Task ${record.jobId} was rejected before execution: ${(cause as Error).message}`
        : `Task ${record.jobId} was registered, but its remote startup must be reconciled`);
      // Only an ambiguous send authorizes the existing idempotent replay.
      // A local write fault must not hide the original jobId from the caller.
      if (!rejected && signal) {
        try { await atomicJson(recordPath, record); }
        catch { error.message += "; automatic replay blocked by local write failure, check remote_status"; }
      }
      Object.assign(error, { jobId: record.jobId, cause });
      throw error;
    }
    return record;
  }

  private async saveRejection(jobId: string, error: unknown): Promise<boolean> {
    // These codes are emitted before any new remote execution exists.
    if (!(error instanceof RemoteAgentError) || !["INVALID_COMMAND", "INVALID_CWD", "INVALID_ENV",
      "START_NOT_SENT", "INVALID_TIMEOUT", "INVALID_LIMIT", "REQUEST_EXPIRED_OR_UNKNOWN"].includes(error.code)) return false;
    await atomicJson(join(this.taskPath(jobId), "rejected.json"), { jobId, state: "interrupted", reason: "START_REJECTED", errorCode: error.code, completedAt: Date.now() / 1000 });
    return true;
  }

  /** Read only after checking ownership. A local rejection supersedes remote prepared. */
  async rejection(jobId: string): Promise<RemoteTask | undefined> {
    let task: RemoteTask;
    const path = join(this.taskPath(jobId), "rejected.json");
    try { task = JSON.parse(await readFile(path, "utf8")); }
    catch (error) {
      if (isMissing(error)) return undefined;
      throw new RemoteAgentError("REGISTRY_CORRUPT", "Cannot read local rejection");
    }
    if (task?.jobId !== jobId || task.state !== "interrupted" || task.reason !== "START_REJECTED"
        || typeof task.errorCode !== "string" || !task.errorCode || !Number.isFinite(task.completedAt)) {
      throw new RemoteAgentError("REGISTRY_CORRUPT", "Invalid local rejection");
    }
    return task;
  }

  /** Replay only an already registered request with the same ID. The remote claim
   * reconciles ambiguity and never starts a second copy of an existing task.
   * Protocol-v2 records replay through task_start; legacy records keep the
   * legacy full-request replay entry. */
  async reconcile(jobId: string, signal?: AbortSignal): Promise<void> {
    const record = await this.record(jobId);
    if (record.dispatchGuarded || await this.rejection(jobId)) return;
    try {
      const receipt = JSON.parse(await readFile(join(this.taskPath(jobId), "started.json"), "utf8"));
      if (receipt.confirmed === true) return;
      throw new RemoteAgentError("REGISTRY_CORRUPT", "Invalid startup receipt");
    } catch (error) { if (!isMissing(error)) throw error; }
    throwIfWaitAborted(signal);
    try {
      if (record.protocol === 2) await this.remote.call("task_start", { protocol: 2, jobId }, { signal });
      else await this.remote.call("start", record as unknown as Record<string, unknown>, { signal });
    } catch (error) { if (await this.saveRejection(jobId, error)) return; throw error; }
    await atomicJson(join(this.taskPath(jobId), "started.json"), { confirmed: true });
  }

  async status(jobId: string): Promise<RemoteTask> {
    await this.record(jobId);
    const task = await this.rejection(jobId) ?? await this.remote.call<RemoteTask>("status", { jobId });
    return this.saveCompletion(jobId, task);
  }

  private async saveCompletion(jobId: string, task: RemoteTask): Promise<RemoteTask> {
    if (task.jobId !== jobId) throw new RemoteAgentError("TASK_SCOPE_MISMATCH", "Mismatched remote jobId. Stop and verify the binding and task record.");
    if (TERMINAL.has(task.state)) {
      task.eventId = createHash("sha256").update(JSON.stringify([this.workspaceId, jobId, task.state, task.completedAt])).digest("hex");
      await atomicJson(join(this.taskPath(jobId), "completion.json"), task);
    }
    return task;
  }

  async pending(sessionId: string, origin?: TaskOrigin): Promise<TaskRecord[]> {
    return this.unacknowledged(record => record.sessionId === sessionId && sameOrigin(record.origin, origin), id => this.record(id));
  }

  /** Legacy ZCode callers additionally include unscoped registrations. */
  async pendingForZcode(sessionId: string, origin: TaskOrigin): Promise<TaskRecord[]> {
    return this.unacknowledged(record => record.sessionId === sessionId && origin.host === "zcode"
      && (!record.origin || sameOrigin(record.origin, origin)), id => this.record(id));
  }

  /** Negative history hints are reserved for short-lived, offline hooks. */
  async pendingForHook(sessionId: string, origin: TaskOrigin): Promise<TaskRecord[]> {
    return this.unacknowledged(record => record.sessionId === sessionId &&
      (sameOrigin(record.origin, origin) || (origin.host === "zcode" && !record.origin)),
      id => this.record(id), this.registryIssues, undefined, sessionId);
  }

  /** Binding-level (every session) unacknowledged registrations. The remove
   * action uses this so another conversation's unfinished work blocks removal. */
  async pendingAcross(): Promise<TaskRecord[]> {
    return this.unacknowledged(null, id => this.record(id));
  }

  /** Only cache the display projection; never retain credentials, env or full commands. */
  async pendingSummaries(sessionId: string, origin?: TaskOrigin, legacyZcode?: LegacyZcodeCheck) {
    const acknowledgements = new Map<string, boolean>();
    const issues: typeof this.registryIssues = [];
    const records = await this.unacknowledged<PendingSummary>(record =>
      record.sessionId === sessionId && matchesTaskOrigin(record, origin, legacyZcode), jobId => {
      const path = join(this.taskPath(jobId), "record.json");
      return this.summaries.read(path, async () => {
        const { createdAt, sessionId, wakeEligible, origin, command, cwd } = await this.record(jobId);
        return { jobId, createdAt, sessionId, wakeEligible, origin, cwd, commandPreview: boundedCommandPreview(command) };
      });
    }, issues, acknowledgements);
    return { records, acknowledgements, registryIssueCount: issues.length };
  }

  private async unacknowledged<T extends Pick<TaskRecord, "sessionId" | "createdAt">>(
    matches: ((record: T) => boolean | Promise<boolean>) | null, load: (id: string) => Promise<T>,
    issues = this.registryIssues, acknowledgements?: Map<string, boolean>, hookSession?: string,
  ): Promise<T[]> {
    issues.length = 0;
    let entries;
    try { entries = await readdir(this.directory, { withFileTypes: true }); }
    catch (error) { if (isMissing(error)) return []; throw error; }
    const names = entries.filter(entry => entry.isDirectory()).map(entry => entry.name);
    if (acknowledgements) this.summaries.retain(names.map(id => join(this.directory, id, "record.json")));
    const history = hookSession ? await HookTaskIndex.open(this.directory, this.workspaceId, names) : undefined;
    const records = await mapStateFiles(names, async jobId => {
      const path = join(this.directory, jobId);
      const probe = await history?.probe(jobId, path, hookSession!);
      if (probe?.skip) return;
      let record: T;
      try { record = await load(jobId); }
      catch (error) {
        // A registration directory can be visible before its atomic record appears.
        const code = isMissing(error) ? "JOB_NOT_FOUND" : (error as RemoteAgentError).code ?? "REGISTRY_CORRUPT";
        issues.push({ jobId, code });
        return;
      }
      if (matches && !await matches(record)) {
        if (history && record.sessionId !== hookSession) await history.remember(jobId, path, probe?.stamp, record.sessionId);
        return;
      }
      try {
        const ack = history && await version(join(path, "ack.json")).catch(() => undefined);
        const handled = await this.isAcknowledged(jobId);
        acknowledgements?.set(jobId, handled);
        if (handled && ack) await history?.remember(jobId, path, probe?.stamp, record.sessionId, ack);
        if (!handled) return record;
      } catch {
        issues.push({ jobId, code: "INVALID_ACKNOWLEDGEMENT" });
        acknowledgements?.set(jobId, false);
        return record;
      }
    });
    const snapshot = history?.snapshot();
    if (history && snapshot) await atomicJson(history.path, snapshot).catch(() => undefined);
    return records.filter((record): record is T => record !== undefined)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  async isAcknowledged(jobId: string): Promise<boolean> {
    try {
      const ack = JSON.parse(await readFile(join(this.taskPath(jobId), "ack.json"), "utf8"));
      if (ack?.jobId !== jobId || typeof ack.acknowledgedAt !== "string") {
        throw new RemoteAgentError("REGISTRY_CORRUPT", "Invalid result acknowledgement");
      }
      return true;
    } catch (error) {
      if (isMissing(error)) return false;
      throw error;
    }
  }

  async acknowledge(jobId: string, sessionId: string, signal?: AbortSignal, origin?: TaskOrigin): Promise<void> {
    const record = await this.record(jobId);
    if (record.sessionId !== sessionId || !sameOrigin(record.origin, origin)) {
      throw new RemoteAgentError("TASK_SCOPE_MISMATCH", "Use the original conversation for this jobId.");
    }
    signal?.throwIfAborted();
    const task = await this.status(jobId);
    if (!TERMINAL.has(task.state)) throw new RemoteAgentError("TASK_NOT_FINISHED", `Task is ${task.state}. Use remote_ack only after handling the terminal result.`);
    const rejected = await this.rejection(jobId);
    signal?.throwIfAborted();
    if (!rejected) await this.remote.call("ack", { jobId });
    // Once the remote ack is sent, persist its receipt even if the caller stops waiting.
    await this.writeReceipt(jobId, task);
  }

  private async writeReceipt(jobId: string, task: RemoteTask): Promise<void> {
    await atomicJson(join(this.taskPath(jobId), "ack.json"), { jobId, eventId: task.eventId, completedAt: task.completedAt, acknowledgedAt: new Date().toISOString() });
  }

  /** One SSH dispatch. Only validated, owned registrations may leave the client. */
  async acknowledgeBatch(jobIds: string[], sessionId: string, signal: AbortSignal,
    eligible?: (record: TaskRecord) => boolean, origin?: TaskOrigin, legacyZcode?: LegacyZcodeCheck,
    onExchangeFailure?: (error: unknown) => void) {
    const ids = [...new Set(jobIds)];
    // Absent = not yet dispatched. Unknown = sent but no durable local receipt.
    const outcomes = new Map<string, true | AckFailure>();
    const markSent = (jobId: string) => outcomes.set(jobId, {
      jobId, code: "ACK_OUTCOME_UNKNOWN", retriable: true,
      message: "Confirmation not verified; check remote_pending before retrying.",
    });
    const fail = (jobId: string, error: unknown) => {
      const fault = error as { code?: string; message?: string; retriable?: boolean };
      outcomes.set(jobId, { jobId, code: fault?.code ?? "WORKSPACE_ERROR",
        message: fault?.message ?? "Operation failed", retriable: fault?.retriable ?? false });
    };
    const persist = async (jobId: string, task: RemoteTask) => {
      try {
        if (task.jobId !== jobId || !TERMINAL.has(task.state)) {
          throw new RemoteAgentError("INVALID_HELPER_RESPONSE", "Expected matching terminal task");
        }
        await this.saveCompletion(jobId, task);
        await this.writeReceipt(jobId, task);
        outcomes.set(jobId, true);
      } catch (error) { fail(jobId, error); }
    };

    const run = async () => {
      const candidates = await Promise.all(ids.map(async jobId => {
        try {
          const record = await this.record(jobId);
          if (record.sessionId !== sessionId || !await matchesTaskOrigin(record, origin, legacyZcode) || (eligible && !eligible(record))) {
            throw new RemoteAgentError("TASK_SCOPE_MISMATCH", "Use the original host, binding and conversation for this jobId.");
          }
          const rejected = await this.rejection(jobId);
          if (!rejected) return jobId;
          // Definitive launch rejections exist only locally.
          if (!signal.aborted) {
            markSent(jobId);
            await persist(jobId, rejected);
          }
        } catch (error) { fail(jobId, error); }
      }));
      const remoteIds = candidates.filter((id): id is string => id !== undefined);
      if (signal.aborted || !remoteIds.length) return;

      let rows: AckRow[];
      try {
        rows = await this.remote.call<AckRow[]>("ack_batch", { jobIds: remoteIds }, {
          taskSession: !!origin && remoteIds.length === 1,
          beforeSend: () => {
            signal.throwIfAborted();
            remoteIds.forEach(markSent);
          },
        });
      } catch (error) {
        onExchangeFailure?.(error);
        // A lost response after stdin was sent cannot prove failure.
        for (const id of remoteIds) if (!outcomes.has(id) && !signal.aborted) fail(id, error);
        return;
      }
      // Finish recording late receipts even if the caller has stopped waiting.
      await Promise.all(remoteIds.map(async (id, i) => {
        const row = Array.isArray(rows) && rows[i];
        if (!row || row.jobId !== id || !!row.error === !!row.task) {
          fail(id, new RemoteAgentError("INVALID_HELPER_RESPONSE", "Missing or mismatched acknowledgement"));
        } else if (row.error) {
          fail(id, row.error);
        } else if (row.task) {
          await persist(id, row.task);
        }
      }));
    };

    if (!signal.aborted) {
      let stop!: () => void;
      const stopped = new Promise<void>(resolve => { stop = resolve; });
      signal.addEventListener("abort", stop, { once: true });
      try { await Promise.race([run(), stopped]); }
      finally { signal.removeEventListener("abort", stop); }
    }

    const acknowledged: string[] = [], failed: AckFailure[] = [], unattempted: string[] = [];
    for (const id of ids) {
      const outcome = outcomes.get(id);
      if (outcome === true) acknowledged.push(id);
      else if (outcome) failed.push(outcome);
      else unattempted.push(id);
    }
    return { acknowledged, failed, unattempted };
  }

  async cancel(jobId: string): Promise<RemoteTask> {
    await this.record(jobId);
    return this.remote.call<RemoteTask>("cancel", { jobId });
  }

  async wait(jobId: string, options: {
    waitTimeoutMs?: number;
    /** MCP observes sizes only; CLI output streaming keeps its original path. */
    snapshotOnly?: boolean;
    /** Preserve observed progress if the outer batch deadline wins the race. */
    onSnapshot?: (task: RemoteTask) => void;
    onOutput?: (stream: "stdout" | "stderr", data: Buffer) => void;
    displayBytes?: number;
    signal?: AbortSignal;
  } = {}): Promise<{ task: RemoteTask; timedOut: boolean; stdoutOffset: number; stderrOffset: number }> {
    throwIfWaitAborted(options.signal);
    const record = await this.record(jobId);
    if (options.waitTimeoutMs !== undefined && (!Number.isSafeInteger(options.waitTimeoutMs) || options.waitTimeoutMs < 0)) {
      throw new RemoteAgentError("INVALID_TIMEOUT", "Wait timeout must be a nonnegative integer");
    }
    const deadline = options.waitTimeoutMs === undefined ? Infinity : Date.now() + options.waitTimeoutMs;
    let stdoutOffset = 0, stderrOffset = 0;
    let last: RemoteTask = { jobId, state: "unknown" };
    let retryDelay = 500;
    let firstSnapshot = options.snapshotOnly === true;
    let reconciled = false;
    let delivered = 0;
    const displayBytes = options.displayBytes ?? 65536;
    const signal = options.signal;
    let removeAbort: (() => void) | undefined;
    const abortPromise = signal ? new Promise<never>((_, reject) => {
      const onAbort = () => reject(waitAbortReason(signal));
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
      removeAbort = () => signal.removeEventListener("abort", onAbort);
    }) : undefined;
    abortPromise?.catch(() => undefined);
    const guarded = <T>(operation: Promise<T>): Promise<T> => (
      abortPromise ? Promise.race([operation, abortPromise]) : operation
    );
    try {
      for (;;) {
        throwIfWaitAborted(signal);
        try {
          if (!reconciled) {
            if (await guarded(observedBefore(this.reconcile(jobId, signal), deadline)) === WAIT_ELAPSED) return { task: last, timedOut: true, stdoutOffset, stderrOffset };
            reconciled = true;
            if (await guarded(this.rejection(jobId))) return { task: await guarded(this.status(jobId)), timedOut: false, stdoutOffset, stderrOffset };
          }
          let moreOutput = false;
          if (options.snapshotOnly) {
            traceStage("snapshot");
            const snapshot = await guarded(observedBefore(this.remote.call<{
              task: RemoteTask; stdoutOffset: number; stderrOffset: number;
            }>("wait_snapshot", { jobId }, { signal }), deadline));
            traceStage("result");
            if (snapshot === WAIT_ELAPSED) return { task: last, timedOut: true, stdoutOffset, stderrOffset };
            if (!snapshot?.task || ![snapshot.stdoutOffset, snapshot.stderrOffset].every(n => Number.isSafeInteger(n) && n >= 0)) {
              throw new RemoteAgentError("INVALID_HELPER_RESPONSE", "Invalid wait snapshot");
            }
            if (snapshot.task.jobId !== jobId) throw new RemoteAgentError("TASK_SCOPE_MISMATCH", "Mismatched remote jobId. Stop and verify the binding and task record.");
            traceWorker(snapshot.task);
            ({ stdoutOffset, stderrOffset } = snapshot);
            last = { jobId, state: snapshot.task.state };
            options.onSnapshot?.(last);
            if (TERMINAL.has(last.state) || last.state === "unknown") {
              const task = await guarded(observedBefore(this.saveCompletion(jobId, snapshot.task), deadline));
              return { task: task === WAIT_ELAPSED ? last : task, timedOut: task === WAIT_ELAPSED, stdoutOffset, stderrOffset };
            }
          } else {
            // Once the displayed prefix is exhausted, read only a tiny tail to obtain
            // current sizes/state. Do not transfer hundreds of MiB just to discard them.
            const skipping = delivered >= displayBytes;
            const output = await guarded(observedBefore(this.remote.call<TaskOutput>("output", { jobId, stdoutOffset, stderrOffset,
              maxBytes: skipping ? 1 : 32768, ...(skipping ? { tail: true } : {}) }), deadline));
            if (output === WAIT_ELAPSED) return { task: last, timedOut: true, stdoutOffset, stderrOffset };
            if (output.jobId !== jobId) throw new RemoteAgentError("TASK_SCOPE_MISMATCH", "Mismatched output jobId. Discard the page and verify the task.");
            last = { jobId, state: output.state };
            for (const name of ["stdout", "stderr"] as const) {
              const chunk = Buffer.from(output[name].data, "base64");
              const shown = chunk.subarray(0, Math.max(0, displayBytes - delivered));
              delivered += shown.length;
              if (shown.length) options.onOutput?.(name, shown);
            }
            stdoutOffset = output.stdout.nextOffset;
            stderrOffset = output.stderr.nextOffset;
            if ((output.terminal && !output.stdout.hasMore && !output.stderr.hasMore) || output.state === "unknown") {
              const task = await guarded(observedBefore(this.status(jobId), deadline));
              return { task: task === WAIT_ELAPSED ? last : task, timedOut: task === WAIT_ELAPSED, stdoutOffset, stderrOffset };
            }
            moreOutput = output.stdout.hasMore || output.stderr.hasMore;
          }
          if (Date.now() >= deadline) return { task: last, timedOut: true, stdoutOffset, stderrOffset };
          if (moreOutput) continue;
          // A warm snapshot can narrowly precede the final state write. Do not
          // shorten subsequent checks, CLI streaming, or transport backoff.
          const age = firstSnapshot ? Date.now() - Date.parse(record.createdAt) : Infinity;
          retryDelay = age >= 0 && age < 1000 && (last.state === "running" || last.state === "starting") ? 50 : 500;
          firstSnapshot = false;
        } catch (error) {
          firstSnapshot = false;
          if (!(error as { retriable?: boolean })?.retriable) throw error;
          last = { jobId, state: "unknown", reason: "CONNECTION_UNAVAILABLE" };
          options.onSnapshot?.(last);
          if (Date.now() >= deadline) return { task: last, timedOut: true, stdoutOffset, stderrOffset };
          retryDelay = Math.min(Math.max(500, retryDelay) * 2, 8000);
        }
        if (options.snapshotOnly) traceStage("pause");
        await abortableDelay(Math.min(retryDelay, Math.max(0, deadline - Date.now())), signal);
      }
    } finally {
      removeAbort?.();
    }
  }
}
