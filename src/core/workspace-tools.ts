import type { CallToolResult, ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { join, relative } from "node:path";
import { canWakeZcode, identityStateDirectory } from "../config/workspace.js";
import { FileService } from "../services/file-service.js";
import { boundedCommandPreview, listCompletionEvents } from "../services/wait-service-events.js";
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
import type { TaskOrigin } from "../services/task-origin.js";

export interface WorkspaceToolContext {
  runtime: WorkspaceRuntime;
  origin?: TaskOrigin;
  files: FileService;
  transfers: TransferService;
  maintain(): Promise<unknown>;
  release?(error?: unknown): void;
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

export function serializeToolError(error: unknown, input: Record<string, any> = {}): Record<string, unknown> {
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
    transferId: fault?.transferId ?? input.transferId,
  };
  if (fault?.jobId !== undefined) payload.jobId = fault.jobId;
  if (Array.isArray(fault?.bindings)) payload.bindings = fault.bindings;
  return payload;
}

export function toolFailure(error: unknown, input: Record<string, any> = {}) {
  return { isError: true as const, content: [{ type: "text" as const, text: JSON.stringify(serializeToolError(error, input)) }] };
}

/** Shared workspace tool wiring for the legacy single-profile server and the plugin-global server. */
export function registerWorkspaceToolset(server: ToolRegistrar, options: WorkspaceToolsetOptions): void {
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

  const register = (name: string, description: string, schema: z.ZodRawShape | z.ZodObject<any>,
    action: (args: WorkspaceToolActionArgs) => Promise<unknown>, online = true) => {
    server.registerTool(name, { description, inputSchema: schema }, async (rawInput: Record<string, any>, extra: WorkspaceToolRequestExtra) => {
      let context: WorkspaceToolContext | undefined;
      let failure: unknown;
      try {
        context = await options.resolveContext(rawInput, extra);
        const session = options.resolveSessionId(rawInput, extra);
        const input: Record<string, any> = { ...rawInput, sessionId: session };
        delete input.binding;
        if (online) await context.maintain();
        const signal = extra?.signal ?? new AbortController().signal;
        let result = await action({ input, rawInput, sessionId: session, context, signal });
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
        return toolSuccess(result);
      }
      catch (error) {
        failure = error;
        return toolFailure(error, rawInput);
      } finally {
        context?.release?.(failure);
      }
    });
  };

  register("remote_workspace", "Inspect remote runtime, file boundaries and rule locations; read applicable rules before development. includeStorage returns a bounded two-end space summary instead; unreachable remote usage is unknown.",
    scope({ includeStorage: z.boolean().optional().describe("Opt in to the bounded two-end storage summary; defaults to false with zero extra work") }),
    async ({ input, sessionId: owner, context }) => {
      if (input.includeStorage) return buildStorageReport(context.runtime.config, context.files, owner);
      return context.files.call("file_workspace", owner);
    });
  register("remote_read", "Read paged UTF-8 lines/bytes or base64. Only delivered ranges authorize edits. metadataOnly returns version/existence without edit coverage. Follow continuation fields; pass expectedVersion to reject changed files. Details: remote_help.",
    scope({ path, fromLine: z.number().int().positive().optional(), toLine: z.number().int().positive().optional(), offset: z.number().int().nonnegative().optional(), maxBytes: z.number().int().min(1).max(1048576).optional(), encoding: z.enum(["utf8", "base64"]).optional(), metadataOnly: z.boolean().optional(), expectedVersion: z.string().optional().describe("Version the cursor was issued under; refuse with FILE_CONFLICT if the file changed since") }),
    async ({ input, sessionId: owner, context }) => context.files.call("file_read", owner, input));
  for (const [name, action, description] of [
    ["remote_list", "file_list", "List immediate entries with stable query-scoped pagination."],
    ["remote_find", "file_find", "Recursive path glob against basename or relative path. Defaults: hidden included, gitignore ignored, .git excluded. Budget-stopped pages give a reason and nextCursor; no edit coverage. Details: remote_help."],
    ["remote_search", "file_search", "Literal case-sensitive UTF-8 content search. Defaults: hidden included, gitignore ignored, .git excluded. Partial pages give a reason and nextCursor; binary/undecodable files count as skippedFiles. No edit coverage. Details: remote_help."],
  ]) register(name, description, scope({ path: path.optional(), pattern: z.string().optional(),
    ...(name === "remote_search" ? { filePattern: z.string().optional() } : {}), limit: count, cursor: z.string().optional(),
    ...(name !== "remote_list" ? { includeHidden: z.boolean().optional(), respectGitignore: z.boolean().optional() } : {}) }),
    ({ input, sessionId: owner, context }) => context.files.call(action, owner, input));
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
  register("remote_upload", options.uploadDescription,
    z.strictObject(scope({
      action: z.enum(["start", "status", "resume", "cancel", "ack"]).default("start").describe("Transfer operation; start also registers, resume continues an existing transferId"),
      transferId: z.string().optional().describe("Durable transfer identifier returned by a previous start"),
      localPath: z.string().optional().describe("Local source file (start only)"),
      path: path.optional().describe("Remote target path (start only)"),
      create: z.boolean().optional(), overwrite: z.boolean().optional().describe("Explicit whole-file replacement intent; must pair with expectedVersion"),
      expectedVersion: z.string().optional().describe("Version from a metadataOnly read; required with overwrite"),
    }), { error: issue => issue.code === "unrecognized_keys"
      ? `Unsupported MCP transfer arguments: ${issue.keys.join(", ")}; use CLI --chunk-size/--budget for advanced tuning.` : undefined }), async ({ input, sessionId: owner, context }) => {
      if (input.action === "cancel" || input.action === "ack") {
        if (!input.transferId) throw new RemoteAgentError("INVALID_REQUEST", input.action + " requires the transferId returned by start");
        return input.action === "cancel"
          ? context.transfers.cancel(owner, input.transferId)
          : context.transfers.acknowledge(owner, input.transferId);
      }
      if (input.action === "start") {
        if (!input.localPath || !input.path) throw new RemoteAgentError("INVALID_REQUEST", "start requires localPath and path");
        return context.transfers.start(owner, "upload", input as { localPath: string; path: string;
          create?: boolean; overwrite?: boolean; expectedVersion?: string });
      }
      if (!input.transferId) throw new RemoteAgentError("INVALID_REQUEST", input.action + " requires the transferId returned by start");
      if (input.action === "status") return context.transfers.status(owner, input.transferId);
      return resumeWorkspaceTransfer(context, owner, input.transferId);
    }, false);
  register("remote_download", options.downloadDescription,
    z.strictObject(scope({
      action: z.enum(["start", "status", "resume", "cancel", "ack"]).default("start").describe("Transfer operation; start also registers, resume continues an existing transferId"),
      transferId: z.string().optional().describe("Durable transfer identifier returned by a previous start"),
      path: path.optional().describe("Remote source path (start only)"),
      localPath: z.string().optional().describe("Local destination inside the workspace or allowed roots (start only)"),
      create: z.boolean().optional(), overwrite: z.boolean().optional().describe("Explicit whole-file replacement intent for the local target; must pair with expectedVersion"),
      expectedVersion: z.string().optional().describe("Version reported for the existing local target; required with overwrite"),
    }), { error: issue => issue.code === "unrecognized_keys"
      ? `Unsupported MCP transfer arguments: ${issue.keys.join(", ")}; use CLI --chunk-size/--budget for advanced tuning.` : undefined }), async ({ input, sessionId: owner, context }) => {
      if (input.action === "cancel" || input.action === "ack") {
        if (!input.transferId) throw new RemoteAgentError("INVALID_REQUEST", input.action + " requires the transferId returned by start");
        return input.action === "cancel"
          ? context.transfers.cancel(owner, input.transferId)
          : context.transfers.acknowledge(owner, input.transferId);
      }
      if (input.action === "start") {
        if (!input.path || !input.localPath) throw new RemoteAgentError("INVALID_REQUEST", "start requires path and localPath");
        return context.transfers.start(owner, "download", input as { path: string; localPath: string;
          create?: boolean; overwrite?: boolean; expectedVersion?: string });
      }
      if (!input.transferId) throw new RemoteAgentError("INVALID_REQUEST", input.action + " requires the transferId returned by start");
      if (input.action === "status") return context.transfers.status(owner, input.transferId);
      return resumeWorkspaceTransfer(context, owner, input.transferId);
    }, false);
  register("remote_transfer_pending", "List this session's unacknowledged transfers offline; recover lost transferId here. Entries are registration snapshots, not remote progress. Use nextOffset to continue.",
    scope({ offset: z.number().int().nonnegative().default(0) }), async ({ input, sessionId: owner, context }) => {
      const pending = await context.transfers.pending(owner);
      return { transfers: pending.slice(input.offset, input.offset + 50),
        nextOffset: pending.length > input.offset + 50 ? input.offset + 50 : null,
        registryIssueCount: context.transfers.transferRegistryIssues.length };
    }, false);
  // Issue #20 / ADR 0007: remote_move/delete/mkdir/rmdir are retired. Moving,
  // deleting and directory management go through remote shell commands
  // (execute tasks); those shell paths never had the file tools' readToken
  // protection, and retiring the tools does not authorize future deletions.
  const jobId = z.string().min(1).max(80);
  const job = (): z.ZodRawShape => scope({ jobId });
  const own = async (context: WorkspaceToolContext, owner: string, job: string) => {
    const record = await context.runtime.tasks.record(job);
    if (record.sessionId !== owner || (options.bindingSchema && !canWakeZcode(context.runtime.config, record))) {
      throw new RemoteAgentError("TASK_SCOPE_MISMATCH", "Task belongs to another conversation or host");
    }
  };
  register("remote_pending", "List this conversation's registered tasks whose results have not been acknowledged. No SSH required. Query nextOffset for more.",
    scope({ offset: z.number().int().nonnegative().default(0) }), async ({ input, sessionId: owner, context }) => {
      const { config, tasks } = context.runtime;
      const rows = new Map<string, Record<string, unknown>>();
      for (const record of await tasks.pending(owner)) {
        if (options.bindingSchema && !canWakeZcode(config, record)) continue;
        const { jobId, createdAt, command, cwd } = record;
        rows.set(jobId, { jobId, createdAt, commandPreview: boundedCommandPreview(command), cwd });
      }
      if (options.bindingSchema) {
        const events = await listCompletionEvents({ sessionId: owner, workspaceId: config.workspaceId,
          binding: config.bindingName ?? config.workspaceId });
        const base = identityStateDirectory(config.localStateDir, config.identity);
        for (const event of events) {
          if (relative(config.profilePath, event.profilePath) || !canWakeZcode(config, event)) continue;
          if (event.delivery.status === "confirmed" ||
              (await readAckFile(join(base, "tasks", event.jobId), event.jobId)).state === "valid") {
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
        nextOffset: pending.length > input.offset + 50 ? input.offset + 50 : null, registryIssueCount: context.runtime.tasks.registryIssues.length };
    }, false);
  register("remote_status", "Observe an owned task without restarting it.", job(), async ({ input, sessionId: owner, context }) => {
    await own(context, owner, input.jobId);
    return context.runtime.tasks.status(input.jobId);
  });
  register("remote_output", "Read task stdout/stderr as separate base64 chunks with byte cursors, or tail=true for the end of each log.",
    { ...job(), stdoutOffset: z.number().int().nonnegative().optional(), stderrOffset: z.number().int().nonnegative().optional(), tail: z.boolean().optional(), maxBytes: z.number().int().min(1).max(16000).default(16000) },
    async ({ input, sessionId: owner, context }) => {
      await own(context, owner, input.jobId);
      return context.runtime.remote.call("output", input);
    });
  register("remote_wait", options.waitDescription,
    { ...job(), waitTimeoutMs: z.number().int().min(0).max(10000).default(1000) },
    async ({ input, sessionId: owner, context }) => {
      await own(context, owner, input.jobId);
      return context.runtime.tasks.wait(input.jobId, { waitTimeoutMs: input.waitTimeoutMs });
    });
  register("remote_cancel", "Request command-task cancellation by jobId; verify state. Transfers use upload/download action=cancel with transferId. ack never cancels.", job(), async ({ input, sessionId: owner, context }) => {
    await own(context, owner, input.jobId);
    return context.runtime.tasks.cancel(input.jobId);
  });
  register("remote_ack", "Acknowledge terminal results only after handling them. Use either jobId or jobIds. Batches return acknowledged, failed and unattempted jobs.",
    z.object(scope({ jobId: jobId.optional(), jobIds: z.array(jobId).min(1).max(50).optional() }))
      .refine(input => (input.jobId === undefined) !== (input.jobIds === undefined), "Supply exactly one of jobId or jobIds"),
    async ({ input, sessionId: owner, context, signal: requestSignal }) => {
      if (input.jobId !== undefined) {
        await context.maintain();
        await own(context, owner, input.jobId);
        await context.runtime.tasks.acknowledge(input.jobId, owner);
        return { acknowledged: true, jobId: input.jobId };
      }
      const ids = [...new Set<string>(input.jobIds)];
      const acknowledged: string[] = [];
      const failed: Array<{ jobId: string; code: string; message: string; retriable: boolean }> = [];
      if (requestSignal.aborted) return { acknowledged, failed, unattempted: ids };

      const controller = new AbortController();
      const { signal } = controller;
      const abort = () => controller.abort();
      const stopped = new Promise<false>(resolve => signal.addEventListener("abort", () => resolve(false), { once: true }));
      requestSignal.addEventListener("abort", abort, { signal });
      // Include maintenance in the budget and leave room for the reply before
      // the MCP SDK's default 60-second request timeout.
      AbortSignal.timeout(45_000).addEventListener("abort", abort, { signal });
      let attempted = 0;
      try {
        await Promise.race([context.maintain(), stopped]);
        while (attempted < ids.length && !signal.aborted) {
          const id = ids[attempted++];
          try {
            if (options.bindingSchema) await own(context, owner, id);
            if (signal.aborted) { attempted--; break; }
            const confirmed = await Promise.race([
              context.runtime.tasks.acknowledge(id, owner, signal).then(() => true), stopped,
            ]);
            if (!confirmed) {
              failed.push({ jobId: id, code: "ACK_OUTCOME_UNKNOWN", message: "Confirmation was interrupted; check remote_pending before retrying.", retriable: true });
              break;
            }
            acknowledged.push(id);
          } catch (error) {
            const fault = error as { code?: string; message?: string; retriable?: boolean };
            failed.push({ jobId: id, code: fault.code ?? "WORKSPACE_ERROR", message: fault.message ?? "Operation failed", retriable: fault.retriable ?? false });
          }
        }
      } finally {
        abort(); // Detach both listeners when a batch finishes before the deadline.
      }
      return { acknowledged, failed, unattempted: ids.slice(attempted) };
    }, false);
}

async function resumeWorkspaceTransfer(
  context: WorkspaceToolContext,
  sessionId: string,
  transferId: string,
): Promise<unknown> {
  const summary = await context.transfers.recordSummary(sessionId, transferId).catch(() => undefined);
  if (summary?.background) {
    // Local record + durable service registration; the service hosts the driver.
    return context.transfers.resume(sessionId, transferId);
  }
  const delegated = await tryServiceTransferResume(context.runtime.config, sessionId, transferId);
  if (delegated.outcome) return delegated.outcome;
  if (summary) {
    // Foreground/legacy record with the service unreachable: persist the
    // durable takeover registration and return recoverable information
    // instead of running a long transfer drive inside the MCP process.
    await writeTransferServiceRegistration(createTransferServiceRegistration({
      transferId,
      profilePath: context.runtime.config.profilePath,
      workspaceId: context.runtime.config.workspaceId,
      ...(context.runtime.config.bindingName ? { bindingName: context.runtime.config.bindingName } : {}),
      sessionId,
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
  return context.transfers.resume(sessionId, transferId);
}

export function createWorkspaceContext(runtime: WorkspaceRuntime): WorkspaceToolContext & { maintenance: MaintenanceService } {
  const files = new FileService(runtime.remote, runtime.config);
  const transfers = new TransferService(runtime.remote, runtime.config, files, {
    driverRequest: createDurableTransferDriverRequest(runtime.config),
  });
  const maintenance = new MaintenanceService(runtime.config, runtime.remote);
  return {
    runtime,
    files,
    transfers,
    maintenance,
    maintain: () => maintenance.maybeMaintain().catch(() => undefined),
  };
}
