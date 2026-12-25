import type { ensureWaitService } from "./wait-service-admin.js";

type PreflightContext =
  | { host: "codex"; cwd: string }
  | { host: "zcode"; cwd: string; sessionId: string };

function commandFields({ intent, command }: Record<string, unknown>): boolean {
  return typeof intent === "string" && intent.length <= 500 && !!intent.trim()
    && typeof command === "string" && !!command.trim();
}

// Lightweight routing check only. Preserve Codex's argument-independent
// scalar hook; the MCP validates the full request and every command policy.
export function canWarmBash(host: PreflightContext["host"], args: Record<string, unknown>): boolean {
  if (!("commands" in args)) return host === "codex" || commandFields(args);
  const { commands } = args;
  return !("intent" in args || "command" in args)
    && Array.isArray(commands) && commands.length >= 1 && commands.length <= 4
    && commands.every(item => item && typeof item === "object" && !Array.isArray(item)
      && Object.keys(item).length === 2 && commandFields(item));
}

/** Both plugins warm the detached singleton outside the MCP's process job.
 * Only the MCP can dispatch a command; a successful ensure is not a task receipt. */
export async function prewarmForBinding(
  context: PreflightContext, binding: unknown,
  deps: { env?: NodeJS.ProcessEnv; ensureService?: typeof ensureWaitService } = {},
): Promise<"skipped" | "ready" | "unavailable"> {
  if (binding !== undefined && (typeof binding !== "string" || !binding.trim())) return "skipped";
  try {
    // Keep discovery and service startup off both pinned hot paths.
    const { discoverHookBindings, selectWorkspaceBinding } = await import("./plugin-bindings.js");
    const { discovery } = await discoverHookBindings(context.cwd, context.host);
    selectWorkspaceBinding(discovery, binding);
    if (context.host === "zcode") {
      const { pinZcodeProject, zcodeProject } = await import("./zcode-identity.js");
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
    const ensure = deps.ensureService ?? (await import("./wait-service-admin.js")).ensureWaitService;
    await ensure({
      ...(deps.env && { env: deps.env }), connectTimeoutMs: 150, requestTimeoutMs: 300, startTimeoutMs: 3000,
    });
    return "ready";
  } catch {
    return "unavailable";
  }
}
