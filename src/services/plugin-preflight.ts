import { discoverHookBindings, selectWorkspaceBinding } from "./plugin-bindings.js";
import { ensureWaitService } from "./wait-service-admin.js";
import { pinZcodeProject, zcodeProject } from "./zcode-identity.js";

type PreflightContext =
  | { host: "codex"; cwd: string }
  | { host: "zcode"; cwd: string; sessionId: string };

/** Both plugins warm the detached singleton outside the MCP's process job.
 * Only the MCP can dispatch a command; a successful ensure is not a task receipt. */
export async function prewarmForBinding(
  context: PreflightContext, binding: unknown,
  deps: { env?: NodeJS.ProcessEnv; ensureService?: typeof ensureWaitService } = {},
): Promise<"skipped" | "ready" | "unavailable"> {
  if (binding !== undefined && (typeof binding !== "string" || !binding.trim())) return "skipped";
  try {
    const { discovery } = await discoverHookBindings(context.cwd, context.host);
    selectWorkspaceBinding(discovery, binding);
    if (context.host === "zcode") {
      // parseHookInput checks existing pins before discovery. Atomically claim
      // an eligible first call here, before a competing root can start the service.
      await pinZcodeProject(context.sessionId, await zcodeProject(discovery.workspaceRoot), deps.env);
    }
  } catch {
    // Let MCP report invalid/missing bindings without starting a service.
    return "skipped";
  }
  try {
    // Leave headroom for identity, discovery and the initial status handshake
    // within the hosts' five-second hook budget.
    await (deps.ensureService ?? ensureWaitService)({
      ...(deps.env && { env: deps.env }), connectTimeoutMs: 150, requestTimeoutMs: 300, startTimeoutMs: 3000,
    });
    return "ready";
  } catch {
    return "unavailable";
  }
}
