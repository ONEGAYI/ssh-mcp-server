import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { SERVER_CONFIG } from "../config/server.js";
import { CodexMcpTransport } from "../services/codex-mcp-transport.js";
import { RemoteAgentError } from "../services/remote-agent-client.js";

async function run() {
  // Keep the shared registration code in its own chunk: its legacy CLI guard
  // must not mistake this entry's import.meta.url for a direct invocation.
  const { registerCandidatePluginTools } = await import("./plugin-candidate.js");
  const info = { ...SERVER_CONFIG, name: "ssh-mcp-workspace" };
  const server = new McpServer(info);
  const tools = registerCandidatePluginTools(server, {
    host: "codex",
    async resolveIdentity() {
      throw new RemoteAgentError("CODEX_IDENTITY_REQUIRED",
        "Codex call identity unavailable. Review plugin PreToolUse trust, update Codex, or use legacy project integration.");
    },
  });
  const close = async () => {
    process.off("SIGINT", close);
    process.off("SIGTERM", close);
    process.stdin.off("end", close);
    try { await server.close(); } finally { await tools.close(); }
  };
  process.once("SIGINT", close);
  process.once("SIGTERM", close);
  process.stdin.once("end", close);
  await server.connect(new CodexMcpTransport(new StdioServerTransport(), info, tools.toolNames));
}

run().catch(error => {
  process.stderr.write(`Codex MCP startup failed: ${error.message}\n`);
  process.exitCode = 1;
});
