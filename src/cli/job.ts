#!/usr/bin/env node
import { posix, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { parseArgs } from "node:util";
import { loadWorkspaceConfig } from "../config/workspace.js";
import { createWorkspaceRuntime } from "../services/workspace-runtime.js";
import { FileService } from "../services/file-service.js";
import {
  TransferService,
  type TransferOutcome,
  MIN_BUDGET_MS,
  MAX_BUDGET_MS,
  MIN_CHUNK_SIZE,
  MAX_CHUNK_SIZE,
} from "../services/transfer-service.js";
import { MaintenanceService } from "../services/maintenance.js";
import { RemoteAgentError } from "../services/remote-agent-client.js";
import { TaskService, RemoteTask } from "../services/task-service.js";
import {
  ensureWaitService,
  getWaitServiceStatus,
  listWaitService,
  reapWaitService,
  stopWaitService,
} from "../services/wait-service-admin.js";
import { connectWaitService, WaitServiceClient } from "../services/wait-service-client.js";
import type {
  WaitServiceStartTaskResult,
  WaitServiceWaitTaskResult,
} from "../services/wait-service-protocol.js";

const HELP = `Usage: ssh-mcp-job <run|wait|start|status|cancel|pending|ack|cleanup|doctor|maintain|service> --workspace <profile.json> --session <session-id>
  run --command <shell text> [--cwd <remote directory>] [--env KEY=value] [--intent <text>]
      [--execution-timeout <ms>] [--max-output-bytes <bytes>]
  start --command <shell text> [--cwd <remote directory>] [--env KEY=value] [--intent <text>]
        [--execution-timeout <ms>] [--max-output-bytes <bytes>]
        Start a persistent remote task and return task-started without waiting
  wait|status|cancel|ack --job-id <id>
  run|wait [--wait-timeout <ms>]
  transfer <start|wait|status|resume|cancel|ack|pending>
      start --direction upload|download --local <local path> --remote <remote path>
          [--create] [--overwrite] [--expected-version <version>]
          [--chunk-size <bytes>] [--budget <ms>]
      wait|status|resume|cancel|ack --transfer-id <id>
      wait|resume [--budget <ms>]  wait also takes [--wait-timeout <ms>]
      start/wait/status/resume/cancel/ack go through the shared wait service (auto ensure);
      background transfer drivers run inside the service and survive client/session exit.
      pending reads local transfer registrations offline (no service, SSH or network).
  cleanup [--retention-days <days>]  Delete only acknowledged terminal logs (default 7 days)
  maintain                          Run one bounded expiry-reclamation round now (both ends);
                                    normally triggered automatically, at most hourly
  doctor                            Inspect remote capabilities and actual runtime libc
  service <ensure|status|list|stop|reap> [--force|--drain] [--idle-timeout <ms>]
                                    Manage the per-user shared wait service (no --workspace/--session)
  service list [--workspace-id <id>] [--binding <name>] [--session <id>]
                                    Filter observed tasks and completion events by scope
run/start/wait/status/cancel/ack go through the shared wait service and auto-start it with service ensure when unavailable;
pending reads local task registrations offline (no service, SSH or network). The shared service is the single observer/waiter.
ZCode plugin mode: start remote commands with the plugin MCP's remote_bash and let plugin extension wake deliver completion; this CLI remains for Codex/AGY, legacy hooks, automation and recovery.
Run through your client's native command tool: legacy ZCode background Shell, Codex command-session continuation, or AGY run_command async notification. Reattach remote jobs by their original jobId after a conversation restarts.
Ending this local waiter does not cancel the remote task or transfer. Results remain pending until ack.`;

const TASK_ACTIONS = ["run", "wait", "start", "status", "cancel", "pending", "ack", "cleanup", "doctor", "maintain"];
const TRANSFER_ACTIONS = ["start", "wait", "status", "resume", "cancel", "ack", "pending"];
const SERVICE_ACTIONS = ["ensure", "status", "list", "stop", "reap"];
const SERVICE_TASK_ACTIONS = new Set(["run", "wait", "start", "status", "cancel", "ack"]);
const JOB_ID_PATTERN = /^[a-zA-Z0-9_-]{1,80}$/;
/** Unknown publication also ends a waiter, but must never be acknowledged. */
const WAIT_END_STATES = new Set(["completed", "failed", "cancelled", "unknown", "paused"]);

interface TaskCliValues {
  workspace?: string;
  session?: string;
  command?: string;
  cwd?: string;
  env?: string[];
  "job-id"?: string;
  "wait-timeout"?: string;
  "execution-timeout"?: string;
  "max-output-bytes"?: string;
  intent?: string;
  "transfer-id"?: string;
  direction?: string;
  local?: string;
  remote?: string;
  create?: boolean;
  overwrite?: boolean;
  "expected-version"?: string;
  "chunk-size"?: string;
  budget?: string;
}

function numberOption(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 0) throw new RemoteAgentError("INVALID_OPTION", "Numeric options must be nonnegative safe integers");
  return number;
}

function parseEnvOptions(entries: string[] | undefined): Record<string, string> {
  const env: Record<string, string> = {};
  for (const entry of entries ?? []) {
    const at = entry.indexOf("=");
    if (at <= 0) throw new RemoteAgentError("INVALID_OPTION", "--env must have the form KEY=value");
    env[entry.slice(0, at)] = entry.slice(at + 1);
  }
  return env;
}

function requireJobId(value: string | undefined): string {
  if (!value) throw new RemoteAgentError("INVALID_OPTION", "--job-id is required");
  if (!JOB_ID_PATTERN.test(value)) throw new RemoteAgentError("INVALID_JOB_ID", "Invalid task identifier");
  return value;
}

function taskExitCode(task: RemoteTask): number {
  if (task.state === "cancelled") return 130;
  if (task.reason === "EXECUTION_TIMEOUT") return 124;
  if (task.reason === "OUTPUT_LIMIT") return 125;
  if (task.state !== "exited" || task.exitCode === undefined) return 1;
  return task.exitCode >= 0 && task.exitCode <= 255 ? task.exitCode : 128 + Math.min(Math.abs(task.exitCode), 127);
}

/** Attach the durable jobId to any CLI error so callers never lose the task identifier. */
function attachJobId(error: unknown, fallbackJobId?: string): void {
  if (!error || typeof error !== "object") return;
  const record = error as { jobId?: unknown; details?: Record<string, unknown> };
  const detailJobId = record.details && typeof record.details.jobId === "string" && record.details.jobId
    ? record.details.jobId
    : undefined;
  const jobId = (typeof record.jobId === "string" && record.jobId ? record.jobId : undefined)
    ?? detailJobId ?? fallbackJobId;
  if (!jobId) return;
  if (typeof record.jobId !== "string" || !record.jobId) record.jobId = jobId;
  if (record.details && typeof record.details === "object"
    && (typeof record.details.jobId !== "string" || !record.details.jobId)) {
    record.details = { ...record.details, jobId };
  }
}

async function connectTaskService(): Promise<WaitServiceClient> {
  await ensureWaitService();
  return connectWaitService({ clientType: "cli", requestTimeoutMs: 30000 });
}

function attachTransferId(error: unknown, fallbackTransferId?: string): void {
  if (!error || typeof error !== "object") return;
  const record = error as { transferId?: unknown; details?: Record<string, unknown> };
  const detailTransferId = record.details && typeof record.details.transferId === "string" && record.details.transferId
    ? record.details.transferId
    : undefined;
  const transferId = (typeof record.transferId === "string" && record.transferId ? record.transferId : undefined)
    ?? detailTransferId ?? fallbackTransferId;
  if (!transferId) return;
  if (typeof record.transferId !== "string" || !record.transferId) record.transferId = transferId;
  if (record.details && typeof record.details === "object"
    && (typeof record.details.transferId !== "string" || !record.details.transferId)) {
    record.details = { ...record.details, transferId };
  }
}

function writeTaskOutput(result: WaitServiceWaitTaskResult): void {
  const decoders = { stdout: new StringDecoder("utf8"), stderr: new StringDecoder("utf8") };
  const stdout = Buffer.from(result.stdout ?? "", "base64");
  const stderr = Buffer.from(result.stderr ?? "", "base64");
  if (stdout.length) process.stdout.write(decoders.stdout.write(stdout));
  if (stderr.length) process.stderr.write(decoders.stderr.write(stderr));
  process.stdout.write(decoders.stdout.end());
  process.stderr.write(decoders.stderr.end());
  const omitted = result.omitted ?? Math.max(0, result.stdoutOffset + result.stderrOffset - stdout.length - stderr.length);
  if (omitted) console.log(`\n[${omitted} output bytes omitted here; use remote_output with byte offsets or tail=true to read logs]`);
}

/** `pending` is an offline recovery query: local profile load and local task records only. */
async function runOfflinePending(values: TaskCliValues): Promise<void> {
  const config = await loadWorkspaceConfig(values.workspace!);
  const tasks = new TaskService({
    call() {
      throw new RemoteAgentError("REMOTE_UNAVAILABLE", "Offline pending lookup does not contact the remote");
    },
  }, config.localStateDir, config.identity);
  console.log(JSON.stringify({ tasks: await tasks.pending(values.session!) }));
}

async function runServiceTaskAction(
  action: "run" | "wait" | "start" | "status" | "cancel" | "ack",
  values: TaskCliValues,
): Promise<void> {
  const profilePath = resolve(values.workspace!);
  const sessionId = values.session!;
  let jobId: string | undefined;
  let command: string | undefined;
  let env: Record<string, string> | undefined;
  let cwd: string | undefined;
  let executionTimeoutMs: number | undefined;
  let maxOutputBytes: number | undefined;
  let waitTimeoutMs: number | undefined;

  // Validate everything locally before ensuring or contacting the shared service.
  if (action === "run" || action === "start") {
    if (!values.command) throw new RemoteAgentError("INVALID_OPTION", `--command is required for ${action}`);
    command = values.command;
    env = parseEnvOptions(values.env);
    cwd = values.cwd ? values.cwd : undefined;
    executionTimeoutMs = numberOption(values["execution-timeout"]);
    maxOutputBytes = numberOption(values["max-output-bytes"]);
  }
  if (action === "run" || action === "wait") {
    waitTimeoutMs = numberOption(values["wait-timeout"]);
  }
  if (action === "wait" || action === "status" || action === "cancel" || action === "ack") {
    jobId = requireJobId(values["job-id"]);
  }

  let client: WaitServiceClient | undefined;
  try {
    client = await connectTaskService();
    if (action === "run" || action === "start") {
      const started: WaitServiceStartTaskResult = await client.startTask({
        profilePath,
        sessionId,
        command: command!,
        ...(cwd !== undefined ? { cwd } : {}),
        ...(env !== undefined ? { env } : {}),
        ...(executionTimeoutMs !== undefined ? { executionTimeoutMs } : {}),
        ...(maxOutputBytes !== undefined ? { maxOutputBytes } : {}),
        ...(values.intent !== undefined ? { intent: values.intent } : {}),
      }, null); // The remote stages own their timeouts; never abandon an accepted start mid-flight.
      jobId = started.jobId;
      console.log(JSON.stringify({ kind: "task-started", jobId, sessionId, workspaceId: started.workspaceId }));
      if (action === "start") return;
    }
    if (action === "status") {
      console.log(JSON.stringify(await client.taskStatus({ profilePath, sessionId, jobId: jobId! }, 30000)));
      return;
    }
    if (action === "cancel") {
      console.log(JSON.stringify(await client.taskCancel({ profilePath, sessionId, jobId: jobId! }, 30000)));
      return;
    }
    if (action === "ack") {
      console.log(JSON.stringify(await client.taskAck({ profilePath, sessionId, jobId: jobId! }, 30000)));
      return;
    }
    const result = await client.waitTask({
      profilePath,
      sessionId,
      jobId: jobId!,
      ...(waitTimeoutMs !== undefined ? { waitTimeoutMs } : {}),
      ...(action === "wait" && values.intent !== undefined ? { intent: values.intent } : {}),
    });
    writeTaskOutput(result);
    console.log("\n" + JSON.stringify({
      kind: result.timedOut ? "wait-paused" : "task-result",
      task: result.task,
      timedOut: result.timedOut,
      stdoutOffset: result.stdoutOffset,
      stderrOffset: result.stderrOffset,
      acknowledgementRequired: true,
    }));
    process.exitCode = result.timedOut ? 0 : taskExitCode(result.task as RemoteTask);
  } catch (error) {
    attachJobId(error, jobId);
    throw error;
  } finally {
    client?.close();
  }
}

/** `transfer pending` is an offline local query: no service, SSH or network. */
async function runOfflineTransferPending(values: TaskCliValues): Promise<void> {
  const config = await loadWorkspaceConfig(values.workspace!);
  const offline = {
    async call<T>(): Promise<T> {
      throw new RemoteAgentError("REMOTE_UNAVAILABLE", "Offline transfer pending does not contact the remote");
    },
    async exchange<T>(): Promise<T> {
      throw new RemoteAgentError("REMOTE_UNAVAILABLE", "Offline transfer pending does not contact the remote");
    },
    async exchangeBinary(): Promise<never> {
      throw new RemoteAgentError("REMOTE_UNAVAILABLE", "Offline transfer pending does not contact the remote");
    },
    async localPath(): Promise<string> {
      throw new RemoteAgentError("REMOTE_UNAVAILABLE", "Offline transfer pending does not contact the remote");
    },
  };
  const transfers = new TransferService(offline, config, offline);
  console.log(JSON.stringify({ transfers: await transfers.pending(values.session!) }));
}

function validateChunkSizeOption(value: number | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (!Number.isInteger(value) || value < MIN_CHUNK_SIZE || value > MAX_CHUNK_SIZE) {
    throw new RemoteAgentError("INVALID_REQUEST", `chunkSize must be between ${MIN_CHUNK_SIZE} and ${MAX_CHUNK_SIZE}`);
  }
  return value;
}

function validateBudgetOption(value: number | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (!Number.isInteger(value) || value < MIN_BUDGET_MS || value > MAX_BUDGET_MS) {
    throw new RemoteAgentError("INVALID_REQUEST", `budgetMs must be between ${MIN_BUDGET_MS} and ${MAX_BUDGET_MS}`);
  }
  return value;
}

function transferResultOutput(outcome: TransferOutcome): void {
  if (WAIT_END_STATES.has(outcome.state) && !(outcome.state === "paused" && outcome.resumeAttempted)) {
    console.log(JSON.stringify({ kind: "transfer-result", ...outcome,
      acknowledgementRequired: outcome.state !== "unknown" && outcome.state !== "paused" }));
    process.exitCode = outcome.state === "completed" ? 0 : 1;
  } else {
    console.log(JSON.stringify({ kind: "transfer-started", ...outcome,
      hint: "Use the current client's command tool to follow the durable id: ssh-mcp-job transfer wait --transfer-id " + outcome.transferId }));
  }
}

async function runServiceTransferAction(
  action: "start" | "wait" | "status" | "resume" | "cancel" | "ack",
  values: TaskCliValues,
): Promise<void> {
  const profilePath = resolve(values.workspace!);
  const sessionId = values.session!;
  let transferId: string | undefined = values["transfer-id"];
  let direction: "upload" | "download" | undefined;
  let localPath: string | undefined;
  let remotePath: string | undefined;
  let chunkSize: number | undefined;
  let budgetMs: number | undefined;
  let waitTimeoutMs: number | undefined;

  // Validate every local option before ensuring or contacting the service.
  if (action === "start") {
    if (values.direction !== "upload" && values.direction !== "download") {
      throw new RemoteAgentError("INVALID_OPTION", "--direction must be upload or download");
    }
    direction = values.direction;
    if (!values.local || !values.remote) throw new RemoteAgentError("INVALID_OPTION", "start requires --local and --remote");
    localPath = values.local;
    remotePath = values.remote;
    chunkSize = validateChunkSizeOption(numberOption(values["chunk-size"]));
    budgetMs = validateBudgetOption(numberOption(values.budget));
  }
  if (action === "wait" || action === "resume") {
    budgetMs = validateBudgetOption(numberOption(values.budget));
  }
  if (action === "wait") {
    waitTimeoutMs = numberOption(values["wait-timeout"]);
  }
  if (action !== "start") {
    if (!transferId) throw new RemoteAgentError("INVALID_OPTION", action + " requires --transfer-id");
  }

  let client: WaitServiceClient | undefined;
  try {
    client = await connectTaskService();
    if (action === "start") {
      const outcome = await client.transferStart({
        profilePath,
        sessionId,
        direction: direction!,
        localPath: localPath!,
        path: remotePath!,
        ...(values.create ? { create: true } : {}),
        ...(values.overwrite ? { overwrite: true } : {}),
        ...(values["expected-version"] !== undefined ? { expectedVersion: values["expected-version"] } : {}),
        ...(chunkSize !== undefined ? { chunkSize } : {}),
        ...(budgetMs !== undefined ? { budgetMs } : {}),
      });
      transferResultOutput(outcome);
      return;
    }
    if (action === "status") {
      console.log(JSON.stringify(await client.transferStatus({ profilePath, sessionId, transferId: transferId! })));
      return;
    }
    if (action === "cancel") {
      console.log(JSON.stringify(await client.transferCancel({ profilePath, sessionId, transferId: transferId! })));
      return;
    }
    if (action === "ack") {
      console.log(JSON.stringify(await client.transferAck({ profilePath, sessionId, transferId: transferId! })));
      return;
    }
    if (action === "resume") {
      const outcome = await client.transferResume({
        profilePath,
        sessionId,
        transferId: transferId!,
        ...(budgetMs !== undefined ? { budgetMs } : {}),
      });
      if (WAIT_END_STATES.has(outcome.state) && !(outcome.state === "paused" && outcome.resumeAttempted)) {
        console.log(JSON.stringify({ kind: "transfer-result", ...outcome,
          acknowledgementRequired: outcome.state !== "unknown" && outcome.state !== "paused" }));
        process.exitCode = outcome.state === "completed" ? 0 : 1;
      } else {
        console.log(JSON.stringify({ kind: "transfer-progress", ...outcome }));
      }
      return;
    }
    const waited = await client.transferWait({
      profilePath,
      sessionId,
      transferId: transferId!,
      ...(budgetMs !== undefined ? { budgetMs } : {}),
      ...(waitTimeoutMs !== undefined ? { waitTimeoutMs } : {}),
    });
    if (waited.timedOut) {
      console.log(JSON.stringify({ kind: "transfer-wait-paused", transferId,
        message: "Wait timeout reached; the transfer keeps its durable progress. Reattach with transfer wait --transfer-id " + transferId }));
      return;
    }
    if (!waited.outcome) throw new RemoteAgentError("SERVICE_RESPONSE_INVALID", "The shared wait service returned no transfer outcome");
    const outcome = waited.outcome;
    console.log(JSON.stringify({ kind: outcome.state === "paused" ? "transfer-wait-paused" : "transfer-result", ...outcome,
      acknowledgementRequired: outcome.state !== "unknown" && outcome.state !== "paused" }));
    process.exitCode = outcome.state === "completed" ? 0 : 1;
  } catch (error) {
    attachTransferId(error, transferId);
    throw error;
  } finally {
    client?.close();
  }
}

async function runServiceCommand(
  action: string,
  values: {
    force?: boolean;
    drain?: boolean;
    "idle-timeout"?: string;
    "workspace-id"?: string;
    binding?: string;
    session?: string;
  },
): Promise<void> {
  if (action !== "ensure" && action !== "stop" && (values.force || values.drain || values["idle-timeout"] !== undefined)) {
    throw new RemoteAgentError("INVALID_OPTION", "Only service stop accepts --force/--drain and only service ensure accepts --idle-timeout");
  }
  const hasScope = values["workspace-id"] !== undefined || values.binding !== undefined || values.session !== undefined;
  if (action !== "list" && hasScope) {
    throw new RemoteAgentError("INVALID_OPTION", "Scope filters (--workspace-id/--binding/--session) are only valid for service list");
  }
  if (action === "ensure") {
    if (values.force || values.drain) throw new RemoteAgentError("INVALID_OPTION", "--force and --drain are only valid for service stop");
    const idleTimeoutMs = values["idle-timeout"] === undefined ? undefined : numberOption(values["idle-timeout"]);
    console.log(JSON.stringify({ kind: "service-ensure", ...(await ensureWaitService({ idleTimeoutMs })) }));
    return;
  }
  if (action === "status") {
    console.log(JSON.stringify({ kind: "service-status", ...(await getWaitServiceStatus()) }));
    return;
  }
  if (action === "list") {
    const scope: { workspaceId?: string; binding?: string; sessionId?: string } = {};
    const filters: Array<[string, string | undefined, keyof typeof scope]> = [
      ["workspace-id", values["workspace-id"], "workspaceId"],
      ["binding", values.binding, "binding"],
      ["session", values.session, "sessionId"],
    ];
    for (const [name, value, target] of filters) {
      if (value === undefined) continue;
      if (value.length === 0 || value.length > 256 || /[\u0000-\u001f\u007f]/.test(value)) {
        throw new RemoteAgentError("INVALID_OPTION", `Invalid --${name} scope filter`);
      }
      scope[target] = value;
    }
    console.log(JSON.stringify({ kind: "service-list", ...(await listWaitService({ scope })) }));
    return;
  }
  if (action === "stop") {
    if (values["idle-timeout"] !== undefined) throw new RemoteAgentError("INVALID_OPTION", "--idle-timeout is only valid for service ensure");
    if (values.force && values.drain) throw new RemoteAgentError("INVALID_OPTION", "--force and --drain cannot be combined");
    console.log(JSON.stringify({
      kind: "service-stop",
      ...(await stopWaitService({ force: values.force === true, drain: values.drain === true })),
    }));
    return;
  }
  if (action === "reap") {
    console.log(JSON.stringify({ kind: "service-reap", ...(await reapWaitService()) }));
    return;
  }
  throw new RemoteAgentError("INVALID_OPTION", HELP);
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    help: { type: "boolean" }, workspace: { type: "string" }, session: { type: "string" },
    command: { type: "string" }, cwd: { type: "string" }, "job-id": { type: "string" },
    "transfer-id": { type: "string" }, direction: { type: "string" },
    local: { type: "string" }, remote: { type: "string" },
    create: { type: "boolean" }, overwrite: { type: "boolean" },
    "expected-version": { type: "string" }, "chunk-size": { type: "string" }, budget: { type: "string" },
    env: { type: "string", multiple: true }, "wait-timeout": { type: "string" },
    "execution-timeout": { type: "string" }, "max-output-bytes": { type: "string" },
    "retention-days": { type: "string" }, force: { type: "boolean" }, drain: { type: "boolean" },
    "idle-timeout": { type: "string" }, "workspace-id": { type: "string" }, binding: { type: "string" },
    intent: { type: "string" },
  } });
  if (values.help) { console.log(HELP); return; }
  // `service <sub>` is cross-host and needs neither a binding profile nor a session.
  if (positionals[0] === "service") {
    if (positionals.length !== 2 || !SERVICE_ACTIONS.includes(positionals[1])) {
      throw new RemoteAgentError("INVALID_OPTION", HELP);
    }
    await runServiceCommand(positionals[1], values);
    return;
  }
  if (!values.workspace || !values.session) throw new RemoteAgentError("INVALID_OPTION", "--workspace and --session are required");
  // `transfer <sub>` is the only other two-positional form; everything else is flat.
  const transferMode = positionals[0] === "transfer";
  const action = transferMode ? positionals[1] : positionals[0];
  const expectedPositionals = transferMode ? 2 : 1;
  const validActions = transferMode ? TRANSFER_ACTIONS : TASK_ACTIONS;
  if (positionals.length !== expectedPositionals || !validActions.includes(action)) {
    throw new RemoteAgentError("INVALID_OPTION", HELP);
  }
  if (!transferMode && action === "pending") {
    await runOfflinePending(values);
    return;
  }
  if (!transferMode && SERVICE_TASK_ACTIONS.has(action)) {
    await runServiceTaskAction(action as "run" | "wait" | "start" | "status" | "cancel" | "ack", values);
    return;
  }
  if (transferMode) {
    if (action === "pending") {
      await runOfflineTransferPending(values);
      return;
    }
    await runServiceTransferAction(action as "start" | "wait" | "status" | "resume" | "cancel" | "ack", values);
    return;
  }
  const runtime = await createWorkspaceRuntime(values.workspace);
  try {
    // Hourly online maintenance rides along with every local CLI action (issue #16);
    // a failure here never blocks the requested action.
    const maintenance = new MaintenanceService(runtime.config, runtime.remote);
    if (action !== "maintain") {
      await maintenance.maybeMaintain().catch(() => undefined);
    }
    if (action === "cleanup") { console.log(JSON.stringify(await runtime.remote.call("cleanup", { retentionDays: numberOption(values["retention-days"]) ?? 7 }))); return; }
    if (action === "maintain") { console.log(JSON.stringify(await maintenance.maybeMaintain())); return; }
    if (action === "doctor") { console.log(JSON.stringify(await new FileService(runtime.remote, runtime.config).call("file_workspace", values.session))); return; }
  } finally { runtime.close(); }
}

main().catch(error => {
  attachJobId(error);
  attachTransferId(error);
  console.error(JSON.stringify({ kind: "error", code: error.code ?? "UNEXPECTED_ERROR", jobId: error.jobId,
    transferId: error.transferId, ...(error.details ? { details: error.details } : {}), message: error.message }));
  process.exitCode = 1;
});
