import type { CompletionEventSummary } from "../services/wait-service-events.js";
import {
  DEFAULT_EXTENSION_MAX_EVENTS_PER_BATCH,
  DEFAULT_EXTENSION_MAX_PROMPT_CHARS,
} from "./config.js";

/**
 * Pure wake-prompt construction. The input only carries ledger summaries (no
 * stdout/stderr/log/env); every field is single-line bounded and the total
 * prompt is capped, with an explicit truncation notice when events are omitted.
 */
export const WAKE_AUTO_NOTICE = "这是来自 ssh-mcp 插件/共享服务的自动完成通知，不是用户的新指令。";
export const WAKE_GUIDANCE = [
  "处理指引：",
  "- 用 remote_output 读取任务日志、remote_status 查看任务状态。",
  "- 处理完成后调用 remote_ack 确认结果；多项可使用 jobIds 批量确认。",
  "- 这些任务仍归属原会话与任务记录，不要改变任务归属或转发给其他会话。",
].join("\n");

const INTENT_MAX_CHARS = 160;
const COMMAND_PREVIEW_MAX_CHARS = 200;
const REASON_MAX_CHARS = 200;
const SESSION_ID_MAX_CHARS = 256;

export interface WakePromptOptions {
  maxEventsPerBatch?: number;
  maxPromptChars?: number;
}

export interface WakePromptResult {
  prompt: string;
  includedEventIds: string[];
  omittedCount: number;
  truncated: boolean;
}

function inlineText(value: unknown, maxChars: number): string {
  const normalized = String(value ?? "").replace(/\s+/g, " ").trim();
  if (normalized.length <= maxChars) return normalized;
  if (maxChars <= 1) return normalized.slice(0, Math.max(0, maxChars));
  return `${normalized.slice(0, maxChars - 1)}…`;
}

function formatExit(event: CompletionEventSummary): string {
  if (event.exitCode !== undefined) return `exitCode=${event.exitCode}`;
  return "exitCode=n/a";
}

function formatEventBlock(event: CompletionEventSummary, index: number): string {
  const intent = inlineText(event.intent, INTENT_MAX_CHARS) || "(未提供意图)";
  const preview = inlineText(event.commandPreview, COMMAND_PREVIEW_MAX_CHARS) || "(无可显示命令)";
  const reason = event.reason !== undefined ? inlineText(event.reason, REASON_MAX_CHARS) : "无";
  const durationMs = Number.isFinite(event.durationMs) ? Math.max(0, Math.trunc(event.durationMs)) : 0;
  return [
    `[${index + 1}] jobId=${event.jobId} | eventId=${event.eventId} | state=${event.state} | ${formatExit(event)} | durationMs=${durationMs}`,
    `    intent: ${intent}`,
    `    commandPreview: ${preview}`,
    `    error: ${reason}`,
    `    completedAt: ${event.completedAt}`,
  ].join("\n");
}

export function buildWakePrompt(
  events: CompletionEventSummary[],
  options: WakePromptOptions = {},
): WakePromptResult {
  const maxEvents = options.maxEventsPerBatch ?? DEFAULT_EXTENSION_MAX_EVENTS_PER_BATCH;
  const maxChars = options.maxPromptChars ?? DEFAULT_EXTENSION_MAX_PROMPT_CHARS;
  if (!Number.isSafeInteger(maxEvents) || maxEvents < 1) throw new RangeError("maxEventsPerBatch must be a positive integer");
  if (!Number.isSafeInteger(maxChars) || maxChars < 1) throw new RangeError("maxPromptChars must be a positive integer");

  const sessionIds = new Set(events.map(event => event.sessionId));
  if (sessionIds.size > 1) {
    throw new RangeError("Wake prompt cannot mix sessions");
  }
  const sessionId = events[0]?.sessionId ?? "unknown";
  const candidates = events.slice(0, maxEvents);
  const blocks = candidates.map((event, index) => formatEventBlock(event, index));

  const lead = [
    WAKE_AUTO_NOTICE,
    `sessionId=${inlineText(sessionId, SESSION_ID_MAX_CHARS)}`,
  ];
  const guidance = WAKE_GUIDANCE;

  const assemble = (includedCount: number): string => {
    const omittedCount = events.length - includedCount;
    const truncated = omittedCount > 0;
    const lines = [
      ...lead,
      `本批完成事件: 共 ${events.length} 个，已列出 ${includedCount} 个。`,
      ...blocks.slice(0, includedCount),
    ];
    if (truncated) {
      lines.push(
        `注意：本批共有 ${events.length} 个完成事件，仅列出 ${includedCount} 个，另有 ${omittedCount} 个未列出（已截断）；其余事件稍后会另行通知，也可用 remote_pending 查看。`,
      );
    }
    lines.push(guidance);
    return lines.join("\n");
  };

  let includedCount = blocks.length;
  let prompt = assemble(includedCount);
  while (includedCount > 0 && prompt.length > maxChars) {
    includedCount--;
    prompt = assemble(includedCount);
  }
  if (includedCount === 0 && prompt.length > maxChars) {
    prompt = prompt.slice(0, maxChars);
  }
  const includedEventIds = candidates.slice(0, includedCount).map(event => event.eventId);
  const omittedCount = events.length - includedCount;
  return {
    prompt,
    includedEventIds,
    omittedCount,
    truncated: omittedCount > 0,
  };
}
