import { realpath, stat } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { RemoteAgentError } from "../services/remote-agent-client.js";
import { registerCandidatePluginTools } from "./plugin-candidate.js";
import { runPluginWorkspaceServer } from "./plugin-workspace-server.js";

const session = z.string().min(1).max(256).refine(id => !!id.trim() && !id.includes("\0"));
const request = z.object({
  session_id: session,
  workspace_path: z.string().refine(path => isAbsolute(path) && !path.includes("\0")
    && (process.platform !== "win32" || /^(?:[a-z]:[\\/]|[\\/]{2})/i.test(path))),
  runtime_scope: z.string().min(1).optional(),
  root_session_id: session.nullish(),
});
const metadata = request.extend({ "com.zcode/request-context": request });

async function directory(path: string) {
  try {
    const root = await realpath(path);
    const info = await stat(root, { bigint: true });
    if (info.isDirectory()) return { root, key: `${info.dev}:${info.ino}:${info.birthtimeNs}` };
  } catch { /* Never surface an untrusted path in an identity error. */ }
  throw new RemoteAgentError("WORKSPACE_UNREADABLE", "Reopen the local project in ZCode and retry");
}

export function runZcodePluginServer(): Promise<void> {
  // Never use this association to supply missing metadata on a later call.
  const roots = new Map<string, string>();
  return runPluginWorkspaceServer(server => registerCandidatePluginTools(server, {
    host: "zcode",
    async resolveIdentity(_, extra) {
      const parsed = metadata.safeParse(extra._meta);
      if (!parsed.success) {
        throw new RemoteAgentError("IDENTITY_REQUIRED",
          "Missing ZCode session_id or workspace_path in request metadata/context. Update ZCode or use legacy setup.");
      }
      const top = parsed.data;
      const nested = top["com.zcode/request-context"];
      const conflict = () => new RemoteAgentError("IDENTITY_CONFLICT",
        "Conflicting ZCode request identity. Open a new conversation in the target project.");
      if (top.session_id !== nested.session_id
          || (top.runtime_scope && nested.runtime_scope && top.runtime_scope !== nested.runtime_scope)
          || (top.root_session_id && nested.root_session_id && top.root_session_id !== nested.root_session_id)
          || ((top.runtime_scope ?? nested.runtime_scope) === "subagent"
              && top.session_id === (top.root_session_id ?? nested.root_session_id))) throw conflict();
      const project = await directory(top.workspace_path);
      if (top.workspace_path !== nested.workspace_path && project.key !== (await directory(nested.workspace_path)).key) {
        throw conflict();
      }
      const previous = roots.get(top.session_id);
      if (previous && previous !== project.key) {
        throw new RemoteAgentError("WORKSPACE_MISMATCH", "This session changed projects. Open a new conversation in the target project.");
      }
      roots.set(top.session_id, project.key);
      return { workspaceRoot: project.root, sessionId: top.session_id };
    },
  }));
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  runZcodePluginServer().catch(error => {
    process.stderr.write(String(error) + "\n");
    process.exitCode = 1;
  });
}
