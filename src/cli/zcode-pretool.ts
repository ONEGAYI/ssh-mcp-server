// Hot ZCode entry: no workspace, transfer, recovery or SSH modules until
// the service needs starting or a project needs its first verified pin.
import { isAbsolute } from "node:path";
import { pinZcodeProject, zcodeProject } from "../services/zcode-identity.js";
import { serviceAlreadyWarm } from "../services/warm-preflight.js";
import type { PluginHookDeps } from "./plugin-hook.js";

type JsonRecord = Record<string, unknown>;
export const MAX_HOOK_INPUT_BYTES = 1024 * 1024;

/** Flush the hook protocol line before the wrapper calls process.exit(0). */
export function writeStdout(text: string): Promise<void> {
  return new Promise(resolveWrite => {
    if (!text) {
      resolveWrite();
      return;
    }
    process.stdout.write(text, () => resolveWrite());
  });
}

export function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** ZCode sends both underscore and camelCase fields; snake_case wins when both exist. */
function pickHookString(record: JsonRecord, snake: string, camel: string): string | undefined {
  const direct = record[snake];
  if (typeof direct === "string" && direct.length > 0) return direct;
  const alias = record[camel];
  if (typeof alias === "string" && alias.length > 0) return alias;
  return undefined;
}

export async function readHookInputText(): Promise<string | undefined> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  try {
    for await (const chunk of process.stdin) {
      const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bytes += data.length;
      if (bytes > MAX_HOOK_INPUT_BYTES) return undefined;
      chunks.push(data);
    }
  } catch {
    return undefined;
  }
  return Buffer.concat(chunks).toString("utf8");
}

export function parseJsonRecord(text: string | undefined): JsonRecord | undefined {
  if (text === undefined) return undefined;
  try {
    const value = JSON.parse(text);
    return isRecord(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

export async function parseZcodeInput(raw: JsonRecord, expected: string, deps: PluginHookDeps) {
  const eventName = pickHookString(raw, "hook_event_name", "hookEventName");
  const sessionId = pickHookString(raw, "session_id", "sessionId");
  if (eventName !== expected || !sessionId?.trim() || sessionId.length > 256 || sessionId.includes("\0")) return undefined;
  if (typeof raw.cwd !== "string" || !isAbsolute(raw.cwd)) return undefined;
  try {
    // Even local discovery reads profiles and connection libraries. Check
    // existing ownership first without creating pins for unbound projects.
    const project = await zcodeProject(raw.cwd);
    const pinned = await pinZcodeProject(sessionId, project, deps.env, "check");
    return { host: "zcode" as const, pinned, sessionId, cwd: project.root, raw };
  } catch {
    return undefined;
  }
}

/** ZCode plugin MCP name observed on the host's PreToolUse wire. The
 * manifest matcher is a filter, not a substitute for checking the event. */
export async function runPreToolUseInput(raw: JsonRecord, deps: PluginHookDeps = {}): Promise<void> {
  if (deps.host === "codex" || !isRecord(raw)
      || pickHookString(raw, "tool_name", "toolName") !== "mcp__plugin_ssh-mcp-server_ssh-mcp-workspace__remote_bash") return;
  const args = raw.tool_input ?? raw.toolInput;
  if (!isRecord(args) || typeof args.intent !== "string" || !args.intent.trim() || args.intent.length > 500
      || typeof args.command !== "string" || !args.command.trim()) return;
  const input = await parseZcodeInput(raw, "PreToolUse", deps);
  if (input) {
    if (input.pinned && await serviceAlreadyWarm(deps.env)) return;
    const { prewarmForBinding } = await import("../services/plugin-preflight.js");
    await prewarmForBinding({ host: "zcode", cwd: input.cwd, sessionId: input.sessionId }, args.binding, deps);
  }
}

export async function runPluginHook(subcommand: string) {
  if (subcommand !== "pre-tool-use") return;
  const input = parseJsonRecord(await readHookInputText());
  if (input) await runPreToolUseInput(input);
  await writeStdout("{}\n");
}
