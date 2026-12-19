import { registerCodexCall } from "../services/codex-identity.js";

// Never echo hook input: it may contain a command, file text or connection settings.
try {
  let data = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) {
    data += chunk;
    if (data.length > 8 * 1024 * 1024) throw new Error();
  }
  await registerCodexCall(JSON.parse(data));
} catch {
  // The MCP independently refuses to dispatch without a matching live record.
  process.stderr.write("SSH MCP: PreToolUse registration unavailable. Check Codex home permissions.\n");
}
process.stdout.write("{}\n");
