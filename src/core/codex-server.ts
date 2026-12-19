import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { SERVER_CONFIG } from "../config/server.js";
import { CodexMcpTransport } from "../services/codex-mcp-transport.js";
import { claimCodexCall } from "../services/codex-identity.js";
import { discoverWorkspaceBindings } from "../services/plugin-bindings.js";
import { loadWorkspaceConfig } from "../config/workspace.js";
import { toolFailure } from "./workspace-tools.js";

async function run() {
  // Keep the shared registration code in its own chunk: its legacy CLI guard
  // must not mistake this entry's import.meta.url for a direct invocation.
  const { registerCandidatePluginTools } = await import("./plugin-candidate.js");
  const info = { ...SERVER_CONFIG, name: "ssh-mcp-workspace" };
  const server = new McpServer(info);
  const scope = new AsyncLocalStorage<Awaited<ReturnType<typeof claimCodexCall>>>();
  const tools = registerCandidatePluginTools(server, {
    host: "codex",
    async resolveIdentity() {
      const identity = scope.getStore();
      if (!identity) throw new Error("Codex call outside authorized scope");
      return identity;
    },
    discoverBindings: root => discoverWorkspaceBindings(root, "codex"),
    loadBindingConfig: binding => loadWorkspaceConfig(binding.profilePath, "codex", "plugin"),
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
  await server.connect(new CodexMcpTransport(new StdioServerTransport(), info, tools.toolNames,
    async ({ name, _meta, arguments: input }, dispatch) => {
      if (name === "remote_help" || (name === "remote_setup" && !Object.keys(input ?? {}).length)) return dispatch();
      try {
        const identity = await claimCodexCall(name, _meta);
        scope.run(identity, dispatch);
      } catch (error) {
        return toolFailure(error);
      }
    }));
}

run().catch(error => {
  process.stderr.write(`Codex MCP startup failed: ${error.message}\n`);
  process.exitCode = 1;
});
