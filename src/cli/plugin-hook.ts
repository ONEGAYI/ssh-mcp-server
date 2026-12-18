/**
 * ZCode plugin-level hooks (Stop / UserPromptSubmit / SessionStart).
 *
 * ZCode freezes the plugin hook catalog for resident sessions, so this module
 * stays a thin, fast, best-effort entry point. Durable behavior (task
 * observation, completion events, wake delivery) lives in the shared wait
 * service and plugin MCP/extension artifacts, which can be updated and picked
 * up on their next invocation.
 */
import { isAbsolute, join, resolve } from "node:path";
import { canWakeZcode, loadWorkspaceConfig, identityStateDirectory, type WorkspaceConfig } from "../config/workspace.js";
import {
  discoverWorkspaceBindings,
  type WorkspaceBindingDiscovery,
  type WorkspaceBindingSummary,
} from "../services/plugin-bindings.js";
import { readAckFile } from "../services/wait-service-observation.js";
import { TaskService, type TaskRecord } from "../services/task-service.js";
import { TransferService, type PendingTransfer } from "../services/transfer-service.js";
import {
  createTransferServiceRegistration,
  writeTransferServiceRegistration,
} from "../services/wait-service-transfer-registry.js";
import {
  readTaskObservations,
  type TaskObservationIssue,
  type TaskObservationRegistration,
} from "../services/wait-service-inbox.js";
import {
  boundedCommandPreview,
  readCompletionEvents,
  type CompletionEvent,
  type CompletionEventIssue,
} from "../services/wait-service-events.js";
import {
  ensureWaitService,
  getWaitServiceStatus,
  type WaitServiceEnsureOptions,
  type WaitServiceEnsureResult,
} from "../services/wait-service-admin.js";
import { connectWaitService } from "../services/wait-service-client.js";
import {
  readWaitServiceRegistry,
  resolveWaitServiceStateDir,
  waitServicePaths,
  WAIT_SERVICE_PROTOCOL_VERSION,
  WaitServiceError,
  type WaitServiceStateDirOptions,
} from "../services/wait-service-common.js";
import { SERVER_CONFIG } from "../config/server.js";
import { formatSessionStartOutput, sessionStartContext } from "../services/session-context.js";
import { RemoteAgentError } from "../services/remote-agent-client.js";

export const PLUGIN_HOOK_SUBCOMMANDS = ["stop", "user-prompt-submit", "session-start"] as const;
export type PluginHookSubcommand = (typeof PLUGIN_HOOK_SUBCOMMANDS)[number];

export const MAX_HOOK_INPUT_BYTES = 1024 * 1024;
export const MAX_USER_PROMPT_CONTEXT_BYTES = 8192;
export const MAX_CONTEXT_ITEMS_PER_BINDING = 20;
export const MAX_CONTEXT_COMMAND_PREVIEW_CHARS = 200;
export const PLUGIN_SESSION_START_MAX_TOTAL_BYTES = 16384;
export type SessionContextOpen = NonNullable<Parameters<typeof sessionStartContext>[3]>;

type JsonRecord = Record<string, unknown>;

interface ParsedZcodeHookInput {
  eventName: string;
  sessionId: string;
  cwd: string;
  raw: JsonRecord;
}

export interface PluginHookDeps {
  env?: NodeJS.ProcessEnv;
  ensureService?: (options?: WaitServiceEnsureOptions) => Promise<WaitServiceEnsureResult>;
  getServiceStatus?: typeof getWaitServiceStatus;
  openRuntime?: SessionContextOpen;
}

interface DiscoveredBindingWork {
  binding: WorkspaceBindingSummary;
  config: WorkspaceConfig;
  pendingTasks: TaskRecord[];
  pendingTransfers: PendingTransfer[];
  registryIssues: Array<{ jobId: string; code: string }>;
  transferRegistryIssues: Array<{ transferId: string; code: string }>;
  registrations: TaskObservationRegistration[];
  events: CompletionEvent[];
}

interface BindingWorkScan {
  discovery: WorkspaceBindingDiscovery;
  bindings: DiscoveredBindingWork[];
  inboxIssues: TaskObservationIssue[];
  ledgerIssues: CompletionEventIssue[];
  workFound: boolean;
}

/** Discovery is strictly local: any accidental remote call fails loudly instead of opening SSH. */
const OFFLINE_REMOTE = {
  async call<T>(): Promise<T> {
    throw new Error("No remote calls from plugin hook discovery");
  },
  async exchange<T>(): Promise<T> {
    throw new Error("No remote calls from plugin hook discovery");
  },
  async exchangeBinary(): Promise<never> {
    throw new Error("No remote calls from plugin hook discovery");
  },
  async localPath(): Promise<string> {
    throw new Error("No remote calls from plugin hook discovery");
  },
};

export function isPluginHookSubcommand(value: string): value is PluginHookSubcommand {
  return (PLUGIN_HOOK_SUBCOMMANDS as readonly string[]).includes(value);
}

/** Flush the hook protocol line before the wrapper calls process.exit(0). */
export function writeStdout(text: string): Promise<void> {
  return new Promise(resolveWrite => {
    if (!text) {
      resolveWrite();
      return;
    }
    process.stdout.write(text, () => resolveWrite());
  });
}

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** ZCode sends both underscore and camelCase fields; snake_case wins when both exist. */
function pickHookString(record: JsonRecord, snake: string, camel: string): string | undefined {
  const direct = record[snake];
  if (typeof direct === "string" && direct.length > 0) return direct;
  const alias = record[camel];
  if (typeof alias === "string" && alias.length > 0) return alias;
  return undefined;
}

function parseZcodeHookInput(raw: unknown): ParsedZcodeHookInput | undefined {
  if (!isRecord(raw)) return undefined;
  const eventName = pickHookString(raw, "hook_event_name", "hookEventName");
  const sessionId = pickHookString(raw, "session_id", "sessionId");
  if (!eventName || !sessionId || sessionId.length > 256 || sessionId.includes("\0")) return undefined;
  if (typeof raw.cwd !== "string" || !isAbsolute(raw.cwd)) return undefined;
  return { eventName, sessionId, cwd: raw.cwd, raw };
}

function sameLocalPath(left: string, right: string): boolean {
  const a = resolve(left);
  const b = resolve(right);
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

async function readHookInputText(): Promise<string | undefined> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  try {
    for await (const chunk of process.stdin) {
      const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bytes += data.length;
      if (bytes > MAX_HOOK_INPUT_BYTES) return undefined;
      chunks.push(data);
    }
  } catch {
    return undefined;
  }
  return Buffer.concat(chunks).toString("utf8");
}

function parseJsonRecord(text: string | undefined): JsonRecord | undefined {
  if (text === undefined) return undefined;
  try {
    const value = JSON.parse(text);
    return isRecord(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Offline per-session work scan: local unacknowledged task records, inbox
 * observation registrations and unconfirmed completion events belonging to the
 * current session and binding. Never connects to SSH and never creates state.
 */
async function collectBindingWork(
  cwd: string,
  sessionId: string,
  stateOptions: WaitServiceStateDirOptions,
): Promise<BindingWorkScan> {
  const discovery = await discoverWorkspaceBindings(cwd);
  if (discovery.bindings.length === 0) {
    return { discovery, bindings: [], inboxIssues: [], ledgerIssues: [], workFound: false };
  }
  const inbox = await readTaskObservations(stateOptions);
  const ledger = await readCompletionEvents(stateOptions);
  const bindings: DiscoveredBindingWork[] = [];
  for (const binding of discovery.bindings) {
    let config: WorkspaceConfig;
    try {
      const selected = await loadWorkspaceConfig(binding.profilePath, "zcode");
      if (!selected) continue;
      config = selected;
    } catch {
      // Discovery validated the profile; a concurrent edit may still remove it.
      continue;
    }
    const tasks = new TaskService(OFFLINE_REMOTE, config.localStateDir, config.identity);
    let pendingTasks: TaskRecord[] = [];
    try {
      pendingTasks = await tasks.pending(sessionId);
    } catch {
      pendingTasks = [];
    }
    const transfers = new TransferService(OFFLINE_REMOTE, config, OFFLINE_REMOTE);
    let pendingTransfers: PendingTransfer[] = [];
    try {
      pendingTransfers = await transfers.pending(sessionId);
    } catch {
      pendingTransfers = [];
    }
    const matchesScope = (subject: { sessionId: string; workspaceId: string; profilePath: string }): boolean =>
      subject.sessionId === sessionId
      && subject.workspaceId === config.workspaceId
      && sameLocalPath(subject.profilePath, config.profilePath);
    const owned = new Set(pendingTasks.filter(task => canWakeZcode(config, task)).map(task => task.jobId));
    const scoped = inbox.registrations.filter(item => matchesScope(item)
      && (config.clients.length === 1 || owned.has(item.jobId)));
    const unconfirmed = ledger.events.filter(event =>
      matchesScope(event) && canWakeZcode(config, event) && event.delivery.status !== "confirmed");
    const hidden = new Set(pendingTasks.filter(task => !owned.has(task.jobId)).map(task => task.jobId));
    const directory = join(identityStateDirectory(config.localStateDir, config.identity), "tasks");
    // The ledger can lag a direct MCP ack while the service is stopped.
    for (const id of new Set([...scoped, ...unconfirmed].map(row => row.jobId))) {
      if (!hidden.has(id) && (await readAckFile(join(directory, id), id)).state === "valid") hidden.add(id);
    }
    pendingTasks = pendingTasks.filter(task => !hidden.has(task.jobId));
    const registrations = scoped.filter(item => !hidden.has(item.jobId));
    const events = unconfirmed.filter(item => !hidden.has(item.jobId));
    bindings.push({
      binding,
      config,
      pendingTasks,
      pendingTransfers,
      registryIssues: [...tasks.registryIssues],
      transferRegistryIssues: [...transfers.transferRegistryIssues],
      registrations,
      events,
    });
  }
  const workFound = bindings.some(entry =>
    entry.pendingTasks.length > 0 || entry.pendingTransfers.length > 0
    || entry.registrations.length > 0 || entry.events.length > 0);
  return { discovery, bindings, inboxIssues: inbox.issues, ledgerIssues: ledger.issues, workFound };
}

/** Persist durable service transfer registrations for offline-discovered
 * pending transfers so the ensured service can take over their drivers. */
async function registerPendingTransfers(
  bindings: DiscoveredBindingWork[],
  sessionId: string,
  stateOptions: WaitServiceStateDirOptions,
): Promise<void> {
  for (const entry of bindings) {
    for (const transfer of entry.pendingTransfers) {
      try {
        const registration = createTransferServiceRegistration({
          transferId: transfer.transferId,
          profilePath: entry.config.profilePath,
          workspaceId: entry.config.workspaceId,
          ...(entry.config.bindingName ? { bindingName: entry.config.bindingName } : {}),
          sessionId,
          direction: transfer.direction,
          createdAt: transfer.createdAt,
          updatedAt: new Date().toISOString(),
          transferDirectory: join(identityStateDirectory(entry.config.localStateDir, entry.config.identity),
            "transfers", transfer.transferId),
        });
        await writeTransferServiceRegistration(registration, stateOptions);
      } catch {
        // Best-effort: the local record stays the durable source of truth.
      }
    }
  }
}

export interface StopHookResult {
  workFound: boolean;
  ensured: boolean;
  service?: WaitServiceEnsureResult;
}

/** Connect only. A missing/old service must not prevent offline takeover. */
async function signalTurnEnd(sessionId: string, options: WaitServiceStateDirOptions): Promise<void> {
  try {
    // A mismatched hello asks the old service to drain. Only ensure may do that.
    const paths = waitServicePaths(resolveWaitServiceStateDir(options));
    const entry = await readWaitServiceRegistry(paths.registryPath);
    if (entry.status !== "valid" || entry.registry.protocolVersion !== WAIT_SERVICE_PROTOCOL_VERSION
      || entry.registry.buildVersion !== SERVER_CONFIG.version) return;
    const client = await connectWaitService({
      ...options, clientType: "hook", connectTimeoutMs: 150, requestTimeoutMs: 350,
    });
    try {
      await client.sessionStopped(sessionId);
    } finally {
      client.close();
    }
  } catch {
    // Best effort: acknowledgement and timeout still release the batch.
  }
}

/**
 * Stop is a thin ensure gate: when the current session has offline work that
 * the shared wait service must take over, start/attach the per-user singleton
 * and exit. It never waits on a task and never emits a blocking decision.
 */
export async function runStopHookInput(input: JsonRecord, deps: PluginHookDeps = {}): Promise<StopHookResult> {
  const parsed = parseZcodeHookInput(input);
  if (!parsed || parsed.eventName !== "Stop") return { workFound: false, ensured: false };
  const stateOptions: WaitServiceStateDirOptions = deps.env ? { env: deps.env } : {};
  const [, scan] = await Promise.all([
    signalTurnEnd(parsed.sessionId, stateOptions),
    collectBindingWork(parsed.cwd, parsed.sessionId, stateOptions),
  ]);
  if (!scan.workFound) return { workFound: false, ensured: false };
  await registerPendingTransfers(scan.bindings, parsed.sessionId, stateOptions);
  const ensure = deps.ensureService ?? ensureWaitService;
  const service = await ensure(deps.env ? { env: deps.env } : {});
  return { workFound: true, ensured: true, service };
}

function previewText(value: string, maxChars = MAX_CONTEXT_COMMAND_PREVIEW_CHARS): string {
  return value.length > maxChars ? value.slice(0, maxChars) : value;
}

/** Cut a string to a UTF-8 byte budget without splitting a code point or surrogate pair. */
function sliceUtf8(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (Buffer.byteLength(text.slice(0, mid), "utf8") <= maxBytes) low = mid;
    else high = mid - 1;
  }
  let cut = low;
  if (cut > 0 && cut < text.length) {
    const code = text.charCodeAt(cut - 1);
    if (code >= 0xd800 && code <= 0xdbff) cut--;
  }
  return text.slice(0, cut);
}

function fitUtf8(text: string, maxBytes: number, suffix: string): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  const suffixBytes = Buffer.byteLength(suffix, "utf8");
  if (suffixBytes >= maxBytes) return sliceUtf8(suffix, maxBytes);
  return sliceUtf8(text, maxBytes - suffixBytes) + suffix;
}

interface ServiceStatusSnapshot {
  running: boolean;
  started?: boolean;
  serviceId?: string;
  pid?: number;
  buildVersion?: string;
  observedTasks?: number;
  activeTasks?: number;
  pendingEvents?: number;
  activeTransfers?: number;
  staleRegistry?: boolean;
  errorCode?: string;
}

async function lookupServiceStatus(
  deps: PluginHookDeps,
  stateOptions: WaitServiceStateDirOptions,
): Promise<ServiceStatusSnapshot> {
  const getStatus = deps.getServiceStatus ?? getWaitServiceStatus;
  try {
    const result = await getStatus({ ...stateOptions, clientType: "hook" });
    if (result.running && result.service) {
      return {
        running: true,
        serviceId: result.service.serviceId,
        pid: result.service.pid,
        buildVersion: result.service.buildVersion,
        observedTasks: result.service.observedTasks,
        activeTasks: result.service.activeTasks,
        pendingEvents: result.service.pendingEvents,
        ...(typeof result.service.activeTransfers === "number" ? { activeTransfers: result.service.activeTransfers } : {}),
      };
    }
    return { running: false, staleRegistry: result.staleRegistry === true };
  } catch (error) {
    return {
      running: false,
      errorCode: error instanceof WaitServiceError ? error.code : "SERVICE_STATUS_FAILED",
    };
  }
}

/**
 * Recovery prompts only start the shared service when there is work that needs
 * takeover; with no work they only read the registry/IPC status and never
 * create service state.
 */
async function ensureAndInspectService(
  workFound: boolean,
  deps: PluginHookDeps,
  stateOptions: WaitServiceStateDirOptions,
): Promise<ServiceStatusSnapshot> {
  if (!workFound) return lookupServiceStatus(deps, stateOptions);
  const ensure = deps.ensureService ?? ensureWaitService;
  let errorCode: string | undefined;
  try {
    const result = await ensure(stateOptions);
    if (result.running && result.service) {
      return {
        running: true,
        started: result.started === true,
        serviceId: result.service.serviceId,
        pid: result.service.pid,
        buildVersion: result.service.buildVersion,
        observedTasks: result.service.observedTasks,
        activeTasks: result.service.activeTasks,
        pendingEvents: result.service.pendingEvents,
        ...(typeof result.service.activeTransfers === "number" ? { activeTransfers: result.service.activeTransfers } : {}),
      };
    }
  } catch (error) {
    errorCode = error instanceof WaitServiceError ? error.code : "SERVICE_ENSURE_FAILED";
  }
  const fallback = await lookupServiceStatus(deps, stateOptions);
  return errorCode && !fallback.running ? { ...fallback, errorCode } : fallback;
}

function formatServiceStatusLine(status: ServiceStatusSnapshot, workFound: boolean): string {
  if (status.running) {
    const details = [
      status.pid !== undefined ? `pid ${status.pid}` : undefined,
      status.serviceId ? `serviceId ${status.serviceId}` : undefined,
      status.buildVersion ? `构建 ${status.buildVersion}` : undefined,
      status.observedTasks !== undefined ? `观察任务 ${status.observedTasks}` : undefined,
      status.activeTasks !== undefined ? `活跃 ${status.activeTasks}` : undefined,
      status.pendingEvents !== undefined ? `待投递事件 ${status.pendingEvents}` : undefined,
      status.activeTransfers !== undefined && status.activeTransfers > 0 ? `活跃传输 ${status.activeTransfers}` : undefined,
    ].filter((value): value is string => value !== undefined).join("，");
    const lifecycle = status.started === true ? "本次已启动" : status.started === false ? "复用已有实例" : "";
    return `共享等待服务：运行中（${details}${lifecycle ? `，${lifecycle}` : ""}）。`;
  }
  if (status.errorCode) {
    return `共享等待服务：未运行或未能启动（${status.errorCode}）；恢复信息仍来自本机离线登记，可用 ssh-mcp-job service status 查看或 ensure 重试。`;
  }
  if (status.staleRegistry) {
    return "共享等待服务：未运行（检测到过期服务注册信息，可用 ssh-mcp-job service reap 清理）。";
  }
  if (workFound) {
    return "共享等待服务：未运行（当前有待处理工作但未能确认服务启动；可用 ssh-mcp-job service ensure 重试）。";
  }
  return "共享等待服务：未运行（当前没有待处理工作，未自动启动）。";
}

function bindingSummary(binding: WorkspaceBindingSummary) {
  return {
    binding: binding.binding,
    bindingName: binding.bindingName,
    workspaceId: binding.workspaceId,
    connectionName: binding.connectionName,
    remoteRoot: binding.remoteRoot,
    profilePath: binding.profilePath,
    isDefault: binding.isDefault,
  };
}

function buildUserPromptContext(
  sessionId: string,
  scan: BindingWorkScan,
  serviceStatus: ServiceStatusSnapshot,
): string {
  const bindings = scan.bindings.map(entry => entry.binding);
  const lines: string[] = [];
  lines.push("SSH 远端工作区恢复提示（ZCode 插件，离线读取，未连接 SSH）。");
  lines.push(`当前真实会话标识：${sessionId}。任务归属与恢复都使用这个会话标识，不要猜测或借用其他会话。`);
  lines.push(`当前工作区绑定（${bindings.length} 个）：`);
  lines.push(JSON.stringify(bindings.map(bindingSummary)));
  const invalid = scan.discovery.invalid;
  if (invalid.length > 0) {
    lines.push(`另有 ${invalid.length} 个无效绑定配置已忽略：${JSON.stringify(invalid.map(item => ({
      binding: item.binding,
      profileFileName: item.profileFileName,
      code: item.error.code,
    })))}`);
  }
  lines.push("处理指引：");
  lines.push("- 发起远端命令统一使用 remote_bash（第一参数 intent，第二参数 command）；它登记并启动持久任务后立即返回 jobId，完成由共享等待服务观察并唤醒。");
  lines.push("- 短时间观察使用 remote_wait（最多 10 秒）；结果通过 remote_output 或 remote_status 读取。");
  lines.push("- 处理终态结果后调用 remote_ack 确认；多项可用 jobIds 批量确认。未确认前任务仍属于待处理，不要重复执行原命令。");
  lines.push("- 已有未确认任务或完成事件时先核对状态并读取输出，按原 jobId 继续处理，不要重新发起相同命令；可用 remote_pending 列出本会话未确认任务。");
  lines.push("- 单绑定可省略 binding；存在多个绑定时必须显式传 binding（绑定名或 workspaceId），不确定时先调用 remote_bindings。");
  lines.push("- 服务管理使用 ssh-mcp-job service status/list/stop（也可用 ensure/reap）；MCP 工具 remote_service 只读，支持 action=status 或 action=list。");
  lines.push("- 大文件传输：待处理的 transferId 通过 ssh-mcp-job transfer wait/status/resume/ack 或对应 remote_upload/remote_download 的 action=status/resume/ack 跟进（后台驱动由共享服务托管）；不要对同一目标重新 start。");
  lines.push(formatServiceStatusLine(serviceStatus, scan.workFound));
  if (!scan.workFound) {
    lines.push("当前没有未确认任务、未完成观察登记或待恢复完成事件。");
  } else {
    for (const entry of scan.bindings) {
      if (entry.pendingTasks.length === 0 && entry.pendingTransfers.length === 0
        && entry.registrations.length === 0 && entry.events.length === 0
        && entry.registryIssues.length === 0 && entry.transferRegistryIssues.length === 0) continue;
      lines.push(`绑定 ${entry.binding.binding}（workspaceId=${entry.config.workspaceId}；连接=${entry.config.connectionName}；远端根=${entry.config.remoteRoot}）：`);
      if (entry.pendingTasks.length > 0) {
        const listed = entry.pendingTasks.slice(0, MAX_CONTEXT_ITEMS_PER_BINDING).map(task => ({
          jobId: task.jobId,
          createdAt: task.createdAt,
          commandPreview: boundedCommandPreview(task.command, MAX_CONTEXT_COMMAND_PREVIEW_CHARS),
          cwd: task.cwd,
        }));
        lines.push(`未确认任务（${entry.pendingTasks.length} 个）：`);
        lines.push(JSON.stringify(listed));
        if (entry.pendingTasks.length > MAX_CONTEXT_ITEMS_PER_BINDING) {
          lines.push(`其余 ${entry.pendingTasks.length - MAX_CONTEXT_ITEMS_PER_BINDING} 个未确认任务未展开；还有更多，请用 remote_pending 或 ssh-mcp-job pending 查询，不要把截断理解为没有其他任务。`);
        }
      }
      if (entry.registryIssues.length > 0) {
        lines.push(`另有 ${entry.registryIssues.length} 条不完整或损坏的任务登记/确认记录需要检查；不能把损坏记录当成已完成。`);
      }
      if (entry.pendingTransfers.length > 0) {
        const listed = entry.pendingTransfers.slice(0, MAX_CONTEXT_ITEMS_PER_BINDING).map(transfer => ({
          transferId: transfer.transferId,
          direction: transfer.direction,
          state: transfer.state,
          path: transfer.path,
          localPath: transfer.localPath,
          confirmedOffset: transfer.confirmedOffset,
          totalBytes: transfer.totalBytes,
          totalBytesKnown: transfer.totalBytesKnown,
          createdAt: transfer.createdAt,
        }));
        lines.push(`待处理大文件传输（${entry.pendingTransfers.length} 个，均未确认）：`);
        lines.push(JSON.stringify(listed));
        if (entry.pendingTransfers.length > MAX_CONTEXT_ITEMS_PER_BINDING) {
          lines.push(`其余 ${entry.pendingTransfers.length - MAX_CONTEXT_ITEMS_PER_BINDING} 个传输未展开；还有更多，请用 ssh-mcp-job transfer pending 或 remote_transfer_pending 查询，不要把截断理解为没有其他传输。`);
        }
        lines.push("传输恢复：未完成的用 ssh-mcp-job transfer wait --transfer-id <编号> 或对应 remote_upload/remote_download action=resume 接续原编号（只续传未确认数据）；终态结果处理后再 ack（action=ack）；不要对同一目标重新 start。");
      }
      if (entry.transferRegistryIssues.length > 0) {
        lines.push(`另有 ${entry.transferRegistryIssues.length} 条不完整或损坏的传输登记/确认记录需要检查；不能把损坏记录当成已完成。`);
      }
      if (entry.registrations.length > 0) {
        const listed = entry.registrations.slice(0, MAX_CONTEXT_ITEMS_PER_BINDING).map(registration => ({
          jobId: registration.jobId,
          intent: previewText(registration.intent, MAX_CONTEXT_COMMAND_PREVIEW_CHARS),
          createdAt: registration.createdAt,
        }));
        lines.push(`未完成观察登记（${entry.registrations.length} 个）：`);
        lines.push(JSON.stringify(listed));
        if (entry.registrations.length > MAX_CONTEXT_ITEMS_PER_BINDING) {
          lines.push(`其余 ${entry.registrations.length - MAX_CONTEXT_ITEMS_PER_BINDING} 个观察登记未展开；还有更多，请用 remote_service action=list 或 ssh-mcp-job service list 查询。`);
        }
      }
      if (entry.events.length > 0) {
        const listed = entry.events.slice(0, MAX_CONTEXT_ITEMS_PER_BINDING).map(event => ({
          eventId: event.eventId,
          jobId: event.jobId,
          intent: previewText(event.intent, MAX_CONTEXT_COMMAND_PREVIEW_CHARS),
          commandPreview: event.commandPreview,
          state: event.state,
          ...(event.exitCode !== undefined ? { exitCode: event.exitCode } : {}),
          ...(event.reason !== undefined ? { reason: event.reason } : {}),
          completedAt: event.completedAt,
          durationMs: event.durationMs,
          delivery: {
            status: event.delivery.status,
            attempts: event.delivery.attempts,
          },
        }));
        lines.push(`待处理完成事件（${entry.events.length} 个，均未确认）：`);
        lines.push(JSON.stringify(listed));
        if (entry.events.length > MAX_CONTEXT_ITEMS_PER_BINDING) {
          lines.push(`其余 ${entry.events.length - MAX_CONTEXT_ITEMS_PER_BINDING} 个完成事件未展开；还有更多，请用 remote_service action=list 或 ssh-mcp-job service list 查询。`);
        }
      }
    }
  }
  if (scan.inboxIssues.length > 0) lines.push(`另有 ${scan.inboxIssues.length} 条损坏的观察登记文件需要检查。`);
  if (scan.ledgerIssues.length > 0) lines.push(`另有 ${scan.ledgerIssues.length} 条损坏的完成事件账本文件需要检查。`);
  const suffix = "\n[恢复提示超过大小上限，已截断其余内容；请用 remote_bindings / remote_pending / remote_service 查询完整信息。]";
  return fitUtf8(lines.join("\n"), MAX_USER_PROMPT_CONTEXT_BYTES, suffix);
}

export async function runUserPromptSubmitInput(
  input: JsonRecord,
  deps: PluginHookDeps = {},
): Promise<Record<string, unknown>> {
  const parsed = parseZcodeHookInput(input);
  if (!parsed || parsed.eventName !== "UserPromptSubmit") return {};
  const stateOptions: WaitServiceStateDirOptions = deps.env ? { env: deps.env } : {};
  const scan = await collectBindingWork(parsed.cwd, parsed.sessionId, stateOptions);
  if (scan.bindings.length === 0) return {};
  if (scan.workFound) await registerPendingTransfers(scan.bindings, parsed.sessionId, stateOptions);
  const serviceStatus = await ensureAndInspectService(scan.workFound, deps, stateOptions);
  const context = buildUserPromptContext(parsed.sessionId, scan, serviceStatus);
  return { hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: context } };
}

async function handleUserPromptSubmit(): Promise<string> {
  const record = parseJsonRecord(await readHookInputText());
  if (!record) return "{}\n";
  try {
    const output = await runUserPromptSubmitInput(record);
    return JSON.stringify(output) + "\n";
  } catch {
    // Safe degradation: never expose configuration contents, credentials or logs.
    return JSON.stringify({
      hookSpecificOutput: {
        hookEventName: "UserPromptSubmit",
        additionalContext: "SSH 工作区恢复提示读取失败，不能据此认定没有未完成任务。请检查工作区绑定配置和本机任务登记后继续。",
      },
    }) + "\n";
  }
}

interface SessionStartSection {
  binding: WorkspaceBindingSummary;
  text: string;
}

function extractSessionContextText(result: unknown): string | undefined {
  if (!isRecord(result)) return undefined;
  const hookOutput = result.hookSpecificOutput;
  if (!isRecord(hookOutput)) return undefined;
  return typeof hookOutput.additionalContext === "string" && hookOutput.additionalContext.length > 0
    ? hookOutput.additionalContext
    : undefined;
}

function mergeSessionStartSections(sections: SessionStartSection[]): string {
  const separator = "\n\n---\n\n";
  const suffix = "\n\n[SessionStart 远端规则与技能输出超过总预算，已截断其余内容；请用对应绑定的 remote_read/remote_list 读取完整规则与技能。]";
  let merged = "";
  let added = 0;
  for (const section of sections) {
    const label = section.binding.bindingName ?? section.binding.workspaceId;
    const header = `【SSH 绑定：${label}（工作区 ${section.binding.workspaceId}；远端根 ${section.binding.remoteRoot}；配置 ${section.binding.profileFileName}）】`;
    const block = `${header}\n${section.text}`;
    const joiner = added > 0 ? separator : "";
    const candidate = merged + joiner + block;
    if (Buffer.byteLength(candidate, "utf8") <= PLUGIN_SESSION_START_MAX_TOTAL_BYTES) {
      merged = candidate;
      added++;
      continue;
    }
    const usedBytes = Buffer.byteLength(merged, "utf8") + Buffer.byteLength(joiner, "utf8");
    const markerBytes = Buffer.byteLength(suffix, "utf8");
    const remaining = PLUGIN_SESSION_START_MAX_TOTAL_BYTES - usedBytes - markerBytes;
    if (remaining > 0) {
      merged = merged + joiner + sliceUtf8(block, remaining) + suffix;
    } else if (Buffer.byteLength(merged, "utf8") + markerBytes <= PLUGIN_SESSION_START_MAX_TOTAL_BYTES) {
      merged = merged + suffix;
    }
    return merged;
  }
  return merged;
}

/**
 * Optional plugin SessionStart injection: reuses the existing per-binding
 * sessionStart profile semantics (disabled by default), runs only enabled
 * bindings and merges their bounded AGENTS/skill context into one payload.
 */
export async function runPluginSessionStartInput(
  input: JsonRecord,
  deps: PluginHookDeps = {},
): Promise<Record<string, unknown>> {
  const parsed = parseZcodeHookInput(input);
  if (!parsed || parsed.eventName !== "SessionStart") return {};
  const discovery = await discoverWorkspaceBindings(parsed.cwd);
  if (discovery.bindings.length === 0) return {};
  const normalized = {
    ...parsed.raw,
    hook_event_name: "SessionStart",
    session_id: parsed.sessionId,
    cwd: parsed.cwd,
  };
  const outcomes = await Promise.all(discovery.bindings.map(async binding => {
    try {
      // Parallel multi-binding reads must never reconfigure or disconnect the
      // process-wide SSH singleton; each profile gets its own isolated runtime.
      const result = await sessionStartContext(
        binding.profilePath, "zcode", normalized, deps.openRuntime, { isolated: true },
      );
      const text = extractSessionContextText(result);
      return text ? { binding, text } : undefined;
    } catch (error) {
      const code = error instanceof RemoteAgentError ? error.code : "CONTEXT_READ_FAILED";
      return {
        binding,
        text: `远端绑定 ${binding.bindingName ?? binding.workspaceId} 的规则与技能上下文未完整加载：${code}。本次未注入文件内容。请检查 sessionStart 配置，或用该绑定的 remote_read/remote_list 手工读取 AGENTS.md 和技能。`,
      };
    }
  }));
  const sections = outcomes.filter((outcome): outcome is SessionStartSection => outcome !== undefined);
  if (sections.length === 0) return {};
  const merged = mergeSessionStartSections(sections);
  const formatted = formatSessionStartOutput("zcode", merged);
  return isRecord(formatted) ? formatted : {};
}

async function handleSessionStart(): Promise<string> {
  const record = parseJsonRecord(await readHookInputText());
  if (!record) return "{}\n";
  try {
    const output = await runPluginSessionStartInput(record);
    return JSON.stringify(output) + "\n";
  } catch {
    return JSON.stringify({
      hookSpecificOutput: {
        hookEventName: "SessionStart",
        additionalContext: "SSH SessionStart 配置或输入读取失败。远端 AGENTS.md 与技能尚未注入，请核实工作区绑定配置。",
      },
    }) + "\n";
  }
}

async function handleStop(): Promise<string> {
  const input = parseJsonRecord(await readHookInputText());
  if (!input) return "{}\n";
  try {
    await runStopHookInput(input);
  } catch {
    // A failed hook must never block the host turn or alter Stop semantics.
  }
  return "{}\n";
}

export async function runPluginHook(subcommand: string): Promise<void> {
  if (!isPluginHookSubcommand(subcommand)) return;
  let output = "{}\n";
  if (subcommand === "stop") output = await handleStop();
  else if (subcommand === "user-prompt-submit") output = await handleUserPromptSubmit();
  else if (subcommand === "session-start") output = await handleSessionStart();
  await writeStdout(output);
}
