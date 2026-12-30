import type { CallToolResult, ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { traceStage } from "../services/performance-trace.js";
import { taskView } from "./task-view.js";
import { batchReply } from "./batch-reply.js";
import { payloadView, validFirstPage } from "./payload-view.js";
import { join, relative } from "node:path";
import { canWakeZcode, identityStateDirectory } from "../config/workspace.js";
import { DIRECTORY_SCOPE_HINT, FileService, pathDenialDetails } from "../services/file-service.js";
import { listCompletionEvents, type CompletionEvent } from "../services/wait-service-events.js";
import { StateFileIndex } from "../services/local-state-index.js";
import type { RemoteTask } from "../services/task-service.js";
import { listTaskObservationRegistrations } from "../services/wait-service-inbox.js";
import { readAckFile } from "../services/wait-service-observation.js";
import { MaintenanceService } from "../services/maintenance.js";
import { RemoteAgentError } from "../services/remote-agent-client.js";
import { buildStorageReport } from "../services/storage-report.js";
import { TransferService } from "../services/transfer-service.js";
import {
  createDurableTransferDriverRequest,
  tryServiceTransferResume,
} from "../services/transfer-service-client.js";
import {
  createTransferServiceRegistration,
  writeTransferServiceRegistration,
} from "../services/wait-service-transfer-registry.js";
import type { WorkspaceRuntime } from "../services/workspace-runtime.js";
import { matchesTaskOrigin, type LegacyZcodeCheck, type TaskOrigin } from "../services/task-origin.js";

export interface WorkspaceToolContext {
  /** Trusted host and binding scope. Never taken from model arguments. */
  origin?: TaskOrigin;
  runtime: WorkspaceRuntime;
  files: FileService;
  transfers: TransferService;
  maintain(): Promise<unknown>;
  /** Stop new leases without cancelling work still using this runtime. */
  retire?(): void;
  onExchangeFailure?(error: unknown): void;
  release?(error?: unknown, maintenance?: Promise<unknown>): void;
}

export interface WorkspaceToolRequestExtra {
  signal?: AbortSignal;
  _meta?: Record<string, unknown>;
  identity?: { workspaceRoot: string; sessionId: string };
}

/** The registration surface used by both the SDK and the host-scoped adapter. */
export interface ToolRegistrar {
  registerTool(name: string, config: {
    description: string;
    inputSchema: z.ZodRawShape | z.ZodObject<any>;
    annotations?: ToolAnnotations;
  }, handler: (input: Record<string, any>, extra: WorkspaceToolRequestExtra) => Promise<CallToolResult>): void;
}

export interface WorkspaceToolActionArgs {
  /** Parsed input with the resolved sessionId and without the plugin-only binding selector. */
  input: Record<string, any>;
  rawInput: Record<string, any>;
  sessionId: string;
  context: WorkspaceToolContext;
  signal: AbortSignal;
}

export interface WorkspaceToolsetOptions {
  /** Only the v5 plugins opt into the host-scoped wire format. */
  hostSession?: boolean;
  guide: string;
  /** Omitted for host-only identity; legacy callers keep their existing schema. */
  sessionIdSchema?: z.ZodTypeAny;
  /** Optional binding selector merged into every binding-aware tool schema. */
  bindingSchema?: z.ZodTypeAny;
  /** Select the binding/runtime for this call (legacy returns its fixed runtime). */
  resolveContext(input: Record<string, any>, extra: WorkspaceToolRequestExtra): Promise<WorkspaceToolContext>;
  /** Resolve the session identity after schema validation. */
  resolveSessionId(input: Record<string, any>, extra: WorkspaceToolRequestExtra): string;
  waitDescription: string;
  uploadDescription: string;
  downloadDescription: string;
  helpDescription?: string;
  registerHelp?: boolean;
}

export function toolSuccess(value: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value) }] };
}

// A lost exchange does not imply a rolled-back mutation. Launch and ACK have
// their own dispatch-aware recovery and must not inherit a generic retry.
function exchangeHint(tool: string, code?: string) {
  if (code === "OUTPUT_LIMIT_EXCEEDED") {
    if (tool === "remote_edit" || tool === "remote_write") {
      return "Check SSH maxOutputBytes, then verify with remote_read; do not replay.";
    }
    if (tool === "remote_output") return "Use a single jobId with smaller maxBytes or check SSH maxOutputBytes.";
    if (tool === "remote_read") return "Check SSH maxOutputBytes or use smaller maxBytes for content reads.";
    return "Check the SSH connection's maxOutputBytes before continuing.";
  }
  if (!code || !/^(SSH_CONNECTION_(FAILED|TIMEOUT)|COMMAND_(TIMEOUT|EXECUTION_ERROR|STATE_UNKNOWN)|HELPER_EXECUTION_FAILED|INVALID_HELPER_RESPONSE)$/.test(code)) return;
  switch (tool) {
    case "remote_edit":
    case "remote_write": return "Verify the target with remote_read; do not replay blindly.";
    case "remote_wait":
    case "remote_status":
    case "remote_cancel": return "Check remote_status later with the original jobId; do not rerun.";
    case "remote_output": return "Retry remote_output with this jobId, not the command.";
    case "remote_upload":
    case "remote_download": return "Check remote_transfer_pending before any new transfer.";
    case "remote_ack": return "Check remote_pending before retrying ack.";
    default: return "Verify the binding and SSH connection.";
  }
}

export function serializeToolError(error: unknown, input: Record<string, any> = {}, tool?: string): Record<string, unknown> {
  const fault = error as {
    code?: string;
    message?: string;
    retriable?: boolean;
    transferId?: string;
    jobId?: string;
    bindings?: unknown;
  } | undefined;
  const payload: Record<string, unknown> = {
    code: fault?.code ?? "WORKSPACE_ERROR",
    message: fault?.message ?? "Operation failed",
    retriable: fault?.retriable ?? false,
    ...pathDenialDetails(error),
    transferId: fault?.transferId ?? input.transferId,
  };
  const hint = tool && exchangeHint(tool, fault?.code);
  if (hint) payload.hint = hint;
  const jobId = fault?.jobId ?? input.jobId;
  if (jobId !== undefined) payload.jobId = jobId;
  if (Array.isArray(fault?.bindings)) payload.bindings = fault.bindings;
  return payload;
}

export function toolFailure(error: unknown, input: Record<string, any> = {}, tool?: string) {
  return { isError: true as const, content: [{ type: "text" as const, text: JSON.stringify(serializeToolError(error, input, tool)) }] };
}

/** Shared workspace tool wiring for the legacy single-profile server and the plugin-global server. */
export function registerWorkspaceToolset(server: ToolRegistrar, options: WorkspaceToolsetOptions): void {
  const plugin = options.hostSession === true;
  if (options.registerHelp !== false) {
    server.registerTool("remote_help", {
      description: options.helpDescription ?? "Binding usage guide: files, command tasks, transfers and recovery. Read when workflow rules are unclear. Local-only, including while SSH is down.",
      inputSchema: {},
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    }, async () => toolSuccess({ guide: options.guide }));
  }

  const path = z.string().min(1).describe("Remote POSIX path, relative to remoteRoot; outside-root access requires unrestricted scope.");
  const readToken = z.string().optional().describe("Omit for the latest credential for this file and session; copy explicit tokens verbatim. Invalid explicit credentials never fall back.");
  const count = z.number().int().min(1).max(1000).optional();
  const scope = (shape: z.ZodRawShape): z.ZodRawShape => ({
    ...(options.sessionIdSchema && { sessionId: options.sessionIdSchema }),
    ...shape,
    ...(options.bindingSchema && { binding: options.bindingSchema }),
  });

  const parallelReads = new Set(["remote_read", "remote_list", "remote_find", "remote_search", "remote_output", "remote_pending"]);
  const register = (name: string, description: string, schema: z.ZodRawShape | z.ZodObject<any>,
    action: (args: WorkspaceToolActionArgs) => Promise<unknown>, online = true) => {
    const config = { description, inputSchema: schema,
      ...(plugin && parallelReads.has(name) && { annotations: { readOnlyHint: true, destructiveHint: false } }) };
    server.registerTool(name, config, async (rawInput: Record<string, any>, extra: WorkspaceToolRequestExtra) => {
      let context: WorkspaceToolContext | undefined;
      let maintain = false;
      let failure: unknown;
      try {
        if (plugin && (name === "remote_output" || name === "remote_wait") && rawInput.jobIds) {
          return await observeBatch(name, rawInput, extra);
        }
        context = await options.resolveContext(rawInput, extra);
        const session = options.resolveSessionId(rawInput, extra);
        const input: Record<string, any> = { ...rawInput, sessionId: session };
        delete input.binding;
        maintain = online;
        const signal = extra?.signal ?? new AbortController().signal;
        if (name === "remote_output" || name === "remote_ack") traceStage("operation");
        let result = await action({ input, rawInput, sessionId: session, context, signal });
        // Task ownership is checked inside the handler. Never initiate SSH
        // maintenance on a scope rejection, short wait or batch acknowledgement.
        if (input.jobId !== undefined && name !== "remote_wait") maintain = true;
        if (name === "remote_upload" || name === "remote_download") {
          const transfer = result as Record<string, unknown>;
          const acknowledgementRequired = transfer.acknowledged !== true
            && ["completed", "failed", "cancelled", "interrupted"].includes(transfer.state as string);
          result = { ...transfer, acknowledgementRequired,
            nextAction: acknowledgementRequired ? { tool: name, arguments: {
              action: "ack", ...(options.sessionIdSchema && { sessionId: session }), transferId: transfer.transferId ?? input.transferId,
              ...(rawInput.binding !== undefined ? { binding: rawInput.binding } : {}),
            } } : undefined };
        }
        const view = plugin ? payloadView(name, taskView(name, result), rawInput) : result;
        return toolSuccess(view);
      }
      catch (error) {
        failure = error;
        return toolFailure(error, rawInput, name);
      } finally {
        // Start routine work only after the foreground operation; keep its
        // binding alive in case the profile is replaced while maintenance runs.
        const maintenance = maintain ? context?.maintain() : undefined;
        context?.release?.(failure, maintenance);
      }
    });
  };

  register("remote_workspace", plugin
    ? "Inspect remote root, scope and rules before editing. verbose=true adds capabilities; includeStorage returns space usage instead."
    : "Inspect remote runtime, file boundaries and rule locations; read applicable rules before development. includeStorage returns a bounded two-end space summary instead; unreachable remote usage is unknown.",
    scope({ ...(plugin && { verbose: z.boolean().optional() }), includeStorage: z.boolean().optional().describe("Opt in to the bounded two-end storage summary; defaults to false with zero extra work") }),
    async ({ input, sessionId: owner, context }) => {
      if (input.includeStorage) return buildStorageReport(context.runtime.config, context.files, owner);
      const workspace = await context.files.call("file_workspace", owner);
      return workspace.directoryScope === "restricted" ? { ...workspace, directoryScopeHint: DIRECTORY_SCOPE_HINT } : workspace;
    });
  register("remote_read", "Read paged UTF-8 lines/bytes or base64. Only delivered ranges authorize edits. metadataOnly returns version/existence without edit coverage. Follow continuation fields; pass expectedVersion to reject changed files. Details: remote_help.",
    scope({ path, fromLine: z.number().int().positive().optional(), toLine: z.number().int().positive().optional(), offset: z.number().int().nonnegative().optional(), maxBytes: z.number().int().min(1).max(1048576).optional(), encoding: z.enum(["utf8", "base64"]).optional(), metadataOnly: z.boolean().optional(), expectedVersion: z.string().optional().describe("Version the cursor was issued under; refuse with FILE_CONFLICT if the file changed since") }),
    async ({ input, sessionId: owner, context }) => context.files.call("file_read", owner, input));
  const searchScope = "Honors .gitignore by default (binding may override); respectGitignore=false scans all except .git. Hidden included. Continue with nextCursor; no edit coverage.";
  for (const [name, action, description] of [
    ["remote_list", "file_list", "List immediate entries with stable query-scoped pagination."],
    ["remote_find", "file_find", plugin ? `Recursive basename or relative path glob. ${searchScope}` : "Recursive path glob against basename or relative path. Defaults: hidden included, gitignore ignored, .git excluded. Budget-stopped pages give a reason and nextCursor; no edit coverage. Details: remote_help."],
    ["remote_search", "file_search", plugin ? `Literal case-sensitive UTF-8; binary/undecodable files count as skippedFiles. ${searchScope}` : "Literal case-sensitive UTF-8 content search. Defaults: hidden included, gitignore ignored, .git excluded. Partial pages give a reason and nextCursor; binary/undecodable files count as skippedFiles. No edit coverage. Details: remote_help."],
  ]) register(name, description, scope({ path: path.optional(), pattern: z.string().optional(),
    ...(name === "remote_search" ? { filePattern: z.string().optional() } : {}), limit: count, cursor: z.string().optional(),
    ...(name !== "remote_list" ? { includeHidden: z.boolean().optional(), respectGitignore: z.boolean().optional() } : {}) }),
    ({ input, sessionId: owner, context, signal }) =>
      context.files.call(action, owner, input, options.bindingSchema ? signal : undefined));
  register("remote_edit", "Apply atomic exact replacements. Omit readToken for the latest file/session credential; invalid explicit tokens never fall back. Default requires a unique whole-file match; replace_all affects only non-overlapping token-covered matches. Same-session disjoint edits may rebase; conflicts require rereading. rereadRequired=true means committed: reread, do not replay. Details: remote_help.",
    scope({ path, readToken, edits: z.array(z.object({ oldText: z.string().min(1), newText: z.string(),
      replace_all: z.boolean().default(false).describe("Replace all non-overlapping matches wholly within this token's read ranges; false requires a unique whole-file match") })).min(1).max(100) }),
    ({ input, sessionId: owner, context }) => context.files.call("file_edit", owner, input));
  register("remote_write", "Create an absent file, or replace with overwrite=true and metadataOnly expectedVersion; readToken is not accepted. Supply exactly one of UTF-8 text or base64 data. Inline content is request-bounded; use uploads for large content.",
    scope({ path, create: z.boolean().optional(), overwrite: z.boolean().optional().describe("Explicit whole-file replacement intent; must pair with expectedVersion"), expectedVersion: z.string().optional().describe("Version from a metadataOnly read of the current target; required with overwrite"),
      // Coarse schema-level guard (character count) so oversized strings are
      // rejected before entering the request pipeline; the exact 16 MiB byte
      // gate stays with the remote helper (remote/files.py) as the authority.
      text: z.string().max(64 * 1024 * 1024).optional(), data: z.string().max(64 * 1024 * 1024).optional() }),
    ({ input, sessionId: owner, context }) => context.files.call("file_write", owner, input));
  const transferInputError: z.core.$ZodErrorMap = issue => {
    if (issue.code !== "unrecognized_keys") return;
    const tuning = issue.keys.some(key => key === "chunkSize" || key === "budgetMs");
    return `Remove unsupported fields: ${issue.keys.join(", ")}.` + (tuning ? " For tuning use CLI --chunk-size/--budget." : "");
  };
  const transfer = (direction: "upload" | "download") =>
    async ({ input, sessionId: owner, context, signal }: WorkspaceToolActionArgs) => {
      if (input.action === "start") {
        if (!input.localPath || !input.path) {
          throw new RemoteAgentError("INVALID_REQUEST", direction === "upload"
            ? "Upload needs localPath (source file) and path (remote target)."
            : "Download needs path (remote source) and localPath (target file).");
        }
        return context.transfers.start(owner, direction, input as { localPath: string; path: string });
      }
      const { action, transferId } = input;
      if (!transferId) throw new RemoteAgentError("INVALID_REQUEST",
        action + " needs transferId. Recover it with remote_transfer_pending.");
      if (action === "cancel") return context.transfers.cancel(owner, transferId);
      if (action === "ack") return context.transfers.acknowledge(owner, transferId, signal);
      if (action === "status") return context.transfers.status(owner, transferId);
      return resumeWorkspaceTransfer(context, owner, transferId);
    };
  register("remote_upload", options.uploadDescription,
    z.strictObject(scope({
      action: z.enum(["start", "status", "resume", "cancel", "ack"]).default("start").describe("Transfer operation; start also registers, resume continues an existing transferId"),
      transferId: z.string().optional().describe("Durable transfer identifier returned by a previous start"),
      localPath: z.string().optional().describe("Local source file (start only)"),
      path: path.optional().describe("Remote target path (start only)"),
      create: z.boolean().optional(), overwrite: z.boolean().optional().describe("Explicit whole-file replacement intent; must pair with expectedVersion"),
      expectedVersion: z.string().optional().describe("Version from a metadataOnly read; required with overwrite"),
    }), { error: transferInputError }), transfer("upload"), false);
  register("remote_download", options.downloadDescription,
    z.strictObject(scope({
      action: z.enum(["start", "status", "resume", "cancel", "ack"]).default("start").describe("Transfer operation; start also registers, resume continues an existing transferId"),
      transferId: z.string().optional().describe("Durable transfer identifier returned by a previous start"),
      path: path.optional().describe("Remote source path (start only)"),
      localPath: z.string().optional().describe("Local destination inside the workspace or allowed roots (start only)"),
      create: z.boolean().optional(), overwrite: z.boolean().optional().describe("Explicit whole-file replacement intent for the local target; must pair with expectedVersion"),
      expectedVersion: z.string().optional().describe("Version reported for the existing local target; required with overwrite"),
    }), { error: transferInputError }), transfer("download"), false);
  register("remote_transfer_pending", "List this session's unacknowledged transfers offline; recover lost transferId here. Entries are registration snapshots, not remote progress. Use nextOffset to continue.",
    scope({ offset: z.number().int().nonnegative().default(0) }), async ({ input, sessionId: owner, context }) => {
      const pending = await context.transfers.pending(owner);
      const registryIssueCount = context.transfers.transferRegistryIssues.length;
      return { transfers: pending.slice(input.offset, input.offset + 50),
        nextOffset: pending.length > input.offset + 50 ? input.offset + 50 : null, registryIssueCount,
        ...(plugin && registryIssueCount > 0 && { hint: "List may be incomplete. Use action=status with the original transferId; do not restart." }) };
    }, false);
  // Issue #20 / ADR 0007: remote_move/delete/mkdir/rmdir are retired. Moving,
  // deleting and directory management go through remote shell commands
  // (execute tasks); those shell paths never had the file tools' readToken
  // protection, and retiring the tools does not authorize future deletions.
  const jobId = z.string().min(1).max(80);
  const job = (): z.ZodRawShape => scope({ jobId });
  // V4 records have target identity, but no project directory. For a V5
  // ZCode caller also require evidence from the original inbox or ledger.
  // Load once per call, only when a legacy row actually needs checking.
  const legacyZcode = (context: WorkspaceToolContext, owner: string, events?: CompletionEvent[]): LegacyZcodeCheck | undefined => {
    if (!options.bindingSchema || context.origin?.host === "codex") return;
    const { config } = context.runtime;
    let proof: Promise<Set<string>> | undefined;
    const collect = async () => {
      const inbox = await listTaskObservationRegistrations();
      const ledger = events ?? await listCompletionEvents({ workspaceId: config.workspaceId, sessionId: owner });
      return new Set([...inbox, ...ledger].filter(row => !row.origin && row.sessionId === owner
        && row.workspaceId === config.workspaceId && !relative(config.profilePath, row.profilePath)
        && row.bindingName === config.bindingName).map(row => row.jobId));
    };
    return async item => canWakeZcode(config, item)
      && (!context.origin || (await (proof ??= collect())).has(item.jobId));
  };
  const own = async (context: WorkspaceToolContext, owner: string, job: string, legacy = legacyZcode(context, owner)) => {
    const record = await context.runtime.tasks.record(job);
    if (record.sessionId !== owner || !await matchesTaskOrigin(record, context.origin, legacy)) {
      throw new RemoteAgentError("TASK_SCOPE_MISMATCH", "Use the original host, binding and conversation for this jobId.");
    }
    return record;
  };
  // Only after own(): a rejected launch has no remote logs and may still look prepared.
  const rejectedOutput = async (context: WorkspaceToolContext, jobId: string, format?: string) => {
    const rejected = await context.runtime.tasks.rejection(jobId);
    if (!rejected) return;
    const { state, reason, errorCode } = rejected;
    const empty = { data: "", startOffset: 0, nextOffset: 0, totalBytes: 0, hasMore: false };
    return { jobId, state, terminal: true, reason, errorCode,
      ...(format === "base64" && { stdout: empty, stderr: empty }) };
  };
  const observeBatch = async (name: "remote_wait" | "remote_output", input: Record<string, any>,
    extra: WorkspaceToolRequestExtra) => {
    // Include discovery, ownership and cold SSH setup in one foreground window.
    const waiting = name === "remote_wait";
    const budget = waiting ? input.waitTimeoutMs : 25_000;
    const end = performance.now() + budget;
    const deadline = AbortSignal.timeout(budget);
    const signal = extra?.signal ? AbortSignal.any([extra.signal, deadline]) : deadline;
    const jobIds: string[] = input.jobIds;
    const rows: Record<string, unknown>[] = [];
    const snapshots: RemoteTask[] = [];
    let active: WorkspaceToolContext | undefined;
    const read = async () => {
      const context = await options.resolveContext(input, { ...extra, signal });
      active = context;
      try {
        if (signal.aborted) return;
        const owner = options.resolveSessionId(input, extra);
        const legacy = legacyZcode(context, owner);
        const { tasks, remote, config } = context.runtime;
        const sshTimeout = config?.sshConfigs[config.connectionName].commandTimeoutMs;
        traceStage("operation");
        await Promise.all(jobIds.map(async (jobId, index) => {
          try {
            await own(context, owner, jobId, legacy);
            if (signal.aborted) return;
            if (waiting) {
              const remaining = Math.ceil(end - performance.now());
              if (remaining <= 0) return;
              const row = await tasks.wait(jobId, {
                waitTimeoutMs: remaining, snapshotOnly: true, signal,
                onSnapshot: task => { snapshots[index] = task; },
              });
              if (row.task.jobId !== jobId) throw new RemoteAgentError("TASK_SCOPE_MISMATCH", "Mismatched wait jobId. Verify the original task with remote_status.");
              rows[index] = { index, jobId, ...taskView(name, row) as object };
              return;
            }
            const rejected = await rejectedOutput(context, jobId, input.format);
            if (signal.aborted) return;
            if (rejected) {
              rows[index] = { index, ...rejected };
              return;
            }
            const remaining = Math.ceil(end - performance.now());
            if (remaining <= 0) return;
            const page = await remote.call("output", { jobId, maxBytes: 4096, includeOutcome: true },
              { signal, timeoutMs: Math.min(remaining, sshTimeout ?? budget) });
            if (page?.jobId !== jobId) throw new RemoteAgentError("TASK_SCOPE_MISMATCH", "Mismatched output jobId. Discard the page and verify the task.");
            if (typeof page.state !== "string" || typeof page.terminal !== "boolean" || !validFirstPage(page)) {
              throw new RemoteAgentError("INVALID_HELPER_RESPONSE", "Invalid first output page.");
            }
            rows[index] = { ...page, index };
          } catch (error) {
            if (signal.aborted && error === signal.reason) return;
            context.onExchangeFailure?.(error);
            rows[index] = { ...serializeToolError(error, input, name), index, jobId };
          }
        }));
      } finally {
        // A late ownership check still owns the lease until it sees cancellation.
        active = undefined;
        context.release?.();
      }
    };
    if (!signal.aborted) {
      let stop!: () => void;
      const interrupted = new Promise<void>(resolve => { stop = resolve; });
      signal.addEventListener("abort", stop, { once: true });
      try { await Promise.race([read(), interrupted]); }
      finally { signal.removeEventListener("abort", stop); }
    }
    if (!waiting && deadline.aborted) active?.retire?.();
    const cancelled = signal.aborted && !deadline.aborted;
    const results = jobIds.map((jobId, index) => {
      if (rows[index]) return rows[index];
      if (cancelled) return { index, jobId, code: "REQUEST_CANCELLED",
        message: waiting ? "Wait cancelled; keep the jobId." : "Output read cancelled; keep the jobId.", retriable: false };
      if (waiting) {
        const task = snapshots[index] ?? { jobId, state: "unknown" };
        return { index, jobId, ...taskView(name, { task, timedOut: true }) as object };
      }
      return { index, jobId, code: "COMMAND_TIMEOUT", message: "Output timed out. Retry remote_output with this jobId.", retriable: true };
    });
    return batchReply(waiting ? { results } : payloadView(name, { results }, input) as { results: Record<string, unknown>[] });
  };
  const pendingEvents = new StateFileIndex<CompletionEvent>();
  register("remote_pending", "List this conversation's registered tasks whose results have not been acknowledged. No SSH required. Query nextOffset for more.",
    scope({ offset: z.number().int().nonnegative().default(0) }), async ({ input, sessionId: owner, context }) => {
      const { config, tasks } = context.runtime;
      const rows = new Map<string, Record<string, unknown>>();
      const events = options.bindingSchema ? await listCompletionEvents({
        sessionId: owner, workspaceId: config.workspaceId,
        binding: config.bindingName ?? config.workspaceId, origin: context.origin,
      }, {}, pendingEvents, { includeLegacyZcode: true }) : [];
      const legacy = legacyZcode(context, owner, events);
      const { records, acknowledgements, registryIssueCount } = await tasks.pendingSummaries(owner, context.origin, legacy);
      for (const { jobId, createdAt, commandPreview, cwd } of records) {
        rows.set(jobId, { jobId, createdAt, commandPreview, cwd });
      }
      if (events.length) {
        const base = identityStateDirectory(config.localStateDir, config.identity);
        for (const event of events) {
          if (event.sessionId !== owner || relative(config.profilePath, event.profilePath)
            || !await matchesTaskOrigin(event, context.origin, legacy)) continue;
          if (event.delivery.status === "confirmed" ||
              (acknowledgements.get(event.jobId) ??
                (await readAckFile(join(base, "tasks", event.jobId), event.jobId)).state === "valid")) {
            rows.delete(event.jobId);
            continue;
          }
          const { jobId, createdAt, commandPreview, state, eventId, exitCode } = event;
          rows.set(jobId, { jobId, createdAt, commandPreview, ...rows.get(jobId), state, exitCode,
            eventId, deliveryStatus: event.delivery.status });
        }
      }
      const pending = [...rows.values()];
      return { tasks: pending.slice(input.offset, input.offset + 50),
        nextOffset: pending.length > input.offset + 50 ? input.offset + 50 : null, registryIssueCount,
        ...(plugin && registryIssueCount > 0 && { hint: "List may be incomplete. Use remote_status with the original jobId; do not rerun." }) };
    }, false);
  register("remote_status", "Observe an owned task without restarting it.", job(), async ({ input, sessionId: owner, context }) => {
    await own(context, owner, input.jobId);
    return context.runtime.tasks.status(input.jobId);
  }, false);
  const offsets = { stdoutOffset: z.number().int().nonnegative().optional(),
    stderrOffset: z.number().int().nonnegative().optional(), tail: z.boolean().optional() };
  const maxBytes = z.number().int().min(1).max(16000);
  const batchJobs = {
    jobId: jobId.optional(), jobIds: z.array(jobId.regex(/^[A-Za-z0-9_-]+$/)).min(1).max(4)
      .refine(ids => new Set(ids).size === ids.length, "Send each jobId only once").optional().meta({ uniqueItems: true }),
  };
  const outputSchema = plugin ? z.strictObject(scope({
    ...batchJobs,
    format: z.enum(["auto", "base64"]).optional(), ...offsets, maxBytes: maxBytes.optional(),
  })).refine(input => (input.jobId === undefined) !== (input.jobIds === undefined), "Supply exactly one of jobId or jobIds")
    .refine(input => !input.jobIds || [input.stdoutOffset, input.stderrOffset, input.tail, input.maxBytes].every(x => x === undefined),
      "Offsets, tail and maxBytes require a single jobId")
    // Apply the single-page default only after rejecting explicit batch overrides.
    .overwrite(input => input.jobId && input.maxBytes === undefined ? { ...input, maxBytes: 16000 } : input)
    .meta({ if: { required: ["jobIds"] },
      then: { properties: { jobId: false, stdoutOffset: false, stderrOffset: false, tail: false, maxBytes: false } },
      else: { required: ["jobId"] } })
    : { ...job(), ...offsets, maxBytes: maxBytes.default(16000) };
  register("remote_output", plugin
    ? "jobIds: first pages only (unique IDs). Use jobId for byte offsets, tail or maxBytes. UTF-8 text or base64 data; format=base64 forces raw chunks."
    : "Read task stdout/stderr as separate base64 chunks with byte cursors, or tail=true for the end of each log.",
    outputSchema, async ({ input, sessionId: owner, context }) => {
      await own(context, owner, input.jobId);
      if (plugin) {
        const rejected = await rejectedOutput(context, input.jobId, input.format);
        if (rejected) return rejected;
      }
      const { sessionId: _owner, format: _format, ...request } = input;
      const result = await context.runtime.remote.call("output", request);
      if (result?.jobId !== input.jobId) throw new RemoteAgentError("TASK_SCOPE_MISMATCH", "Mismatched output jobId. Discard the page and verify the task.");
      return result;
    }, false);
  const waitTimeoutMs = z.number().int().min(0).max(10000).default(1000);
  const waitSchema = plugin ? z.strictObject(scope({ ...batchJobs, waitTimeoutMs }))
    .refine(input => (input.jobId === undefined) !== (input.jobIds === undefined), "Supply exactly one of jobId or jobIds")
    .meta({ if: { required: ["jobIds"] }, then: { properties: { jobId: false } }, else: { required: ["jobId"] } })
    : { ...job(), waitTimeoutMs };
  register("remote_wait", options.waitDescription, waitSchema,
    async ({ input, sessionId: owner, context, signal }) => {
      await own(context, owner, input.jobId);
      return context.runtime.tasks.wait(input.jobId, { waitTimeoutMs: input.waitTimeoutMs, snapshotOnly: true, signal });
    }, false);
  register("remote_cancel", "Request command-task cancellation by jobId; verify state. Transfers use upload/download action=cancel with transferId. ack never cancels.", job(), async ({ input, sessionId: owner, context }) => {
    await own(context, owner, input.jobId);
    return context.runtime.tasks.cancel(input.jobId);
  }, false);
  register("remote_ack", "Acknowledge terminal results only after handling them. Use either jobId or jobIds. Batches return acknowledged, failed and unattempted jobs.",
    z.object(scope({ jobId: jobId.optional(), jobIds: z.array(jobId).min(1).max(50).optional() }))
      .refine(input => (input.jobId === undefined) !== (input.jobIds === undefined), "Supply exactly one of jobId or jobIds"),
    async ({ input, sessionId: owner, context, signal: requestSignal }) => {
      if (!plugin && input.jobId !== undefined) {
        const record = await own(context, owner, input.jobId);
        await context.runtime.tasks.acknowledge(input.jobId, owner, requestSignal, record.origin);
        return { acknowledged: true, jobId: input.jobId };
      }
      // Leave five seconds for the reply under a 30s host deadline. Batch
      // confirmation never waits for routine maintenance or per-job status.
      const signal = AbortSignal.any([requestSignal, AbortSignal.timeout(25_000)]);
      // The batch protocol checks ownership locally and returns the validated
      // terminal state with the remote receipt. No separate status round trip.
      const result = await context.runtime.tasks.acknowledgeBatch(input.jobIds ?? [input.jobId],
        owner, signal, undefined, context.origin, legacyZcode(context, owner), context.onExchangeFailure);
      if (input.jobId === undefined) return result;
      if (result.failed.length) throw result.failed[0];
      if (result.acknowledged[0] !== input.jobId) {
        signal.throwIfAborted();
        throw new RemoteAgentError("INVALID_HELPER_RESPONSE", "Missing acknowledgement");
      }
      return { acknowledged: true, jobId: input.jobId };
    }, false);
}

async function resumeWorkspaceTransfer(
  context: WorkspaceToolContext,
  sessionId: string,
  transferId: string,
): Promise<unknown> {
  // Never delegate a failed ownership check as an unscoped legacy request.
  const summary = await context.transfers.recordSummary(sessionId, transferId);
  if (summary.background) {
    // Local record + durable service registration; the service hosts the driver.
    return context.transfers.resume(sessionId, transferId);
  }
  const delegated = await tryServiceTransferResume(context.runtime.config, sessionId, transferId, summary.origin);
  if (delegated.outcome) return delegated.outcome;
  // Foreground/legacy record with the service unreachable: persist the
  // durable takeover registration and return recoverable information
  // instead of running a long transfer drive inside the MCP process.
  await writeTransferServiceRegistration(createTransferServiceRegistration({
    transferId,
    profilePath: context.runtime.config.profilePath,
    workspaceId: context.runtime.config.workspaceId,
    ...(context.runtime.config.bindingName ? { bindingName: context.runtime.config.bindingName } : {}),
    sessionId,
    origin: summary.origin,
    direction: summary.direction,
    createdAt: summary.createdAt,
    updatedAt: new Date().toISOString(),
    transferDirectory: join(identityStateDirectory(context.runtime.config.localStateDir,
      context.runtime.config.identity), "transfers", transferId),
  })).catch(() => undefined);
  return {
    transferId,
    direction: summary.direction,
    state: summary.state ?? "transferring",
    path: summary.path,
    localPath: summary.localPath,
    totalBytes: summary.totalBytes,
    confirmedOffset: summary.confirmedOffset,
    resumeAttempted: false,
    resumeRequired: true,
    driverRunning: false,
    message: "The shared wait service is unavailable; the durable transfer registration was saved. Ensure the service (plugin hook or ssh-mcp-job service ensure) and wait/resume this transferId.",
  };
}

export function createWorkspaceContext(runtime: WorkspaceRuntime, origin?: TaskOrigin): WorkspaceToolContext & { maintenance: MaintenanceService; close(): void } {
  const files = new FileService(runtime.remote, runtime.config);
  const transfers = new TransferService(runtime.remote, runtime.config, files, {
    origin,
    driverRequest: createDurableTransferDriverRequest(runtime.config),
  });
  let closed = false;
  let inFlight: Promise<unknown> | undefined;
  const maintenance = new MaintenanceService(runtime.config, {
    call<T>(action: string, request: Record<string, unknown>, options?: { timeoutMs?: number }) {
      if (closed) throw new Error("Workspace closed");
      return runtime.remote.call<T>(action, request, options);
    },
  });
  return {
    origin,
    runtime,
    files,
    transfers,
    maintenance,
    maintain() {
      if (closed) return Promise.resolve();
      return inFlight ??= maintenance.maybeMaintain().catch(() => undefined).finally(() => {
        inFlight = undefined;
        // Connection setup can finish after stdin closed.
        if (closed) runtime.close();
      });
    },
    close() {
      closed = true;
      runtime.close();
    },
  };
}
