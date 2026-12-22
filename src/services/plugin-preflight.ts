import { discoverHookBindings, selectWorkspaceBinding } from "./plugin-bindings.js";
import { ensureWaitService } from "./wait-service-admin.js";
import type { TaskOrigin } from "./task-origin.js";

/** Both plugins warm the detached singleton outside the MCP's process job.
 * Only the MCP can dispatch a command; a successful ensure is not a task receipt. */
export async function prewarmForBinding(
  host: TaskOrigin["host"], cwd: string, binding: unknown,
  deps: { env?: NodeJS.ProcessEnv; ensureService?: typeof ensureWaitService } = {},
): Promise<"skipped" | "ready" | "unavailable"> {
  if (binding !== undefined && (typeof binding !== "string" || !binding.trim())) return "skipped";
  try {
    const { discovery } = await discoverHookBindings(cwd, host);
    selectWorkspaceBinding(discovery, binding);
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
