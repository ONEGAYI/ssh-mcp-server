import type { registerCodexCall } from "../services/codex-identity.js";
import { windowsSid } from "../services/windows-sid.js";
import { serviceAlreadyWarm } from "../services/warm-preflight.js";
import { canWarmBash, prewarmForBinding } from "../services/plugin-preflight.js";

// Codex has no Stop hook. Start the detached host here, not in the MCP's
// Windows process job. Only inspect the local profile; no SSH in this hook.
async function prepareService(event: NonNullable<Awaited<ReturnType<typeof registerCodexCall>>>, input: unknown) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return;
  const args = input as Record<string, unknown>;
  const { binding, action } = args;
  if (binding !== undefined && typeof binding !== "string") return;
  const tool = event.tool_name;
  const transfer = tool === "mcp__ssh_mcp_workspace__remote_upload" || tool === "mcp__ssh_mcp_workspace__remote_download";
  if (tool === "mcp__ssh_mcp_workspace__remote_bash") {
    if (!canWarmBash("codex", args)) return;
  } else if (!(transfer && (action === undefined || action === "start" || action === "resume" || action === "status" || action === "cancel"))) return;
  const { codexHookIdentity } = await import("../services/codex-identity.js");
  const identity = await codexHookIdentity(event).catch(() => undefined);
  if (!identity || (identity.pinned && await serviceAlreadyWarm())) return;
  if (await prewarmForBinding({ host: "codex", cwd: identity.cwd }, binding) === "unavailable") {
    process.stderr.write("SSH MCP: background service unavailable. Use the tool receipt; resume on the next prompt, do not poll.\n");
  }
}

// Never echo hook input: it may contain a command, file text or connection settings.
try {
  let data = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) {
    data += chunk;
    if (data.length > 8 * 1024 * 1024) throw new Error();
  }
  const input = JSON.parse(data);
  // Overlap the process-token query with loading the validators. The
  // registration still checks every ID, pin and ACL before business I/O.
  const [identity] = await Promise.all([
    import("../services/codex-identity.js"),
    process.platform === "win32" && input?.hook_event_name === "PreToolUse" ? windowsSid() : undefined,
  ]);
  const event = await identity.registerCodexCall(input);
  if (event) await prepareService(event, input.tool_input);
} catch {
  // The MCP independently refuses to dispatch without a matching live record.
  process.stderr.write("SSH MCP: PreToolUse registration unavailable. Check Codex home permissions.\n");
}
process.stdout.write("{}\n");
