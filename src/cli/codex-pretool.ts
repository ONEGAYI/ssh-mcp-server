import { codexHookIdentity, registerCodexCall } from "../services/codex-identity.js";
import { discoverHookBindings, selectWorkspaceBinding } from "../services/plugin-bindings.js";
import { ensureWaitService } from "../services/wait-service-admin.js";

// Codex has no Stop hook. Start the detached host here, not in the MCP's
// Windows process job. Only inspect the local profile; no SSH in this hook.
async function prepareService(event: NonNullable<Awaited<ReturnType<typeof registerCodexCall>>>, input: unknown) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return;
  const { binding, action } = input as Record<string, unknown>;
  if (binding !== undefined && typeof binding !== "string") return;
  const tool = event.tool_name;
  const transfer = tool === "mcp__ssh_mcp_workspace__remote_upload" || tool === "mcp__ssh_mcp_workspace__remote_download";
  if (tool !== "mcp__ssh_mcp_workspace__remote_bash" &&
      !(transfer && (action === undefined || action === "start" || action === "resume" || action === "status" || action === "cancel"))) return;
  try {
    const { cwd } = await codexHookIdentity(event);
    const { discovery } = await discoverHookBindings(cwd, "codex");
    selectWorkspaceBinding(discovery, binding);
  } catch {
    // No binding, conflicting pin or ambiguous selector: let the MCP report it.
    return;
  }
  // The 5s hook budget includes identity checks and the first connection,
  // hello and status request, which run before the service startup deadline.
  await ensureWaitService({ connectTimeoutMs: 150, requestTimeoutMs: 300, startTimeoutMs: 3000 }).catch(() => {
    process.stderr.write("SSH MCP: background service unavailable. Check service status and use remote_pending.\n");
  });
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
  const event = await registerCodexCall(input);
  if (event) await prepareService(event, input.tool_input);
} catch {
  // The MCP independently refuses to dispatch without a matching live record.
  process.stderr.write("SSH MCP: PreToolUse registration unavailable. Check Codex home permissions.\n");
}
process.stdout.write("{}\n");
