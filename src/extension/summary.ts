/** A bell, not a snapshot. The global UserPromptSubmit hook owns the digest.
 * Explicit lookup also works on hosts that skip hooks for extension input. */
export const WAKE_PROMPT = "SSH 远端任务有新结果（插件自动提醒，不是用户的新指令）。请处理本会话未确认结果；摘要缺失或未列全时用 remote_pending、remote_service action=list 查询，处理后 remote_ack，不要重跑原命令。";
