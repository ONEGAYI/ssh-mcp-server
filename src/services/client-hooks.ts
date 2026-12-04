import { realpath } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { quoteShell } from "./remote-agent-client.js";
import { clientSchema, type WorkspaceClient } from "../config/workspace.js";

export interface IntegrationWrite { path: string; original?: string; content: string | undefined; tempDir?: string }

const POWERSHELL_ENCODED_PREFIX = "powershell.exe -NoProfile -NonInteractive -EncodedCommand ";

function hookMarker(argv: string[]): string {
  return "# ssh-mcp-hook " + Buffer.from(JSON.stringify(argv)).toString("base64");
}

function powershellInvocation(argv: string[], quotePattern = /['\u2018-\u201b]/g): string {
  // Windows PowerShell 5.1 treats smart single quotes as delimiters too.
  return "& " + argv.map(value => "'" + value.replace(quotePattern, "$&$&") + "'").join(" ");
}

/** Choose the error envelope even if strict CLI parsing subsequently fails. */
export function detectCliClient(argv: string[]): WorkspaceClient {
  let client: WorkspaceClient = "zcode";
  for (let i = 0; i < argv.length && argv[i] !== "--"; i++) {
    const arg = argv[i];
    if (arg !== "--client" && !arg.startsWith("--client=")) continue;
    const parsed = clientSchema.safeParse(arg === "--client" ? argv[++i] : arg.slice("--client=".length));
    if (parsed.success) client = parsed.data;
  }
  return client;
}

function encodePowershellScript(script: string): string {
  return POWERSHELL_ENCODED_PREFIX + Buffer.from(script, "utf16le").toString("base64");
}

function parseMarkerArgv(text: string): string[] | undefined {
  const match = /^# ssh-mcp-hook ([A-Za-z0-9+/=]+)\n/.exec(text);
  if (!match) return undefined;
  let argv: unknown;
  try { argv = JSON.parse(Buffer.from(match[1], "base64").toString("utf8")); }
  catch { return undefined; } // An unrecognized external command stays foreign.
  if (!Array.isArray(argv) || argv.some(value => typeof value !== "string")) return undefined;
  return argv;
}

/** The marker carries argv for exact ownership checks; the executable text must
 * also match, so a foreign command cannot borrow the marker to claim ownership. */
export function commandHook(argv: string[]) {
  const command = hookMarker(argv) + "\nexec " + argv.map(quoteShell).join(" ");
  return { type: "command", command,
    commandWindows: encodePowershellScript(powershellInvocation(argv)) };
}

export function hookArgv(entry: any): string[] | undefined {
  if (Array.isArray(entry?.args)) return entry.args.every((value: unknown) => typeof value === "string") ? entry.args : undefined;
  if (typeof entry?.command !== "string") return undefined;
  const argv = parseMarkerArgv(entry.command);
  if (!argv) return undefined;
  const expected = commandHook(argv);
  if (entry.command !== expected.command) return undefined;
  // Recognize the exact pre-upgrade Codex command for replacement/removal only.
  return entry.commandWindows === expected.commandWindows ||
    entry.commandWindows === encodePowershellScript(powershellInvocation(argv, /'/g)) ? argv : undefined;
}

/** Script-first argv: claim only a single, unambiguous workspace operand. */
export function workspaceProfileArg(argv: unknown, executors: readonly string[]): string | undefined {
  if (!Array.isArray(argv) || !argv.length || !argv.every(value => typeof value === "string") ||
      !executors.includes(basename(argv[0]))) return undefined;
  let workspace: string | undefined;
  let occurrences = 0;
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") return i === argv.length - 1 ? workspace : undefined;
    if (arg !== "--workspace" && !arg.startsWith("--workspace=")) continue;
    // Hooks can run with inline flags, but index.js and generated entries use the split form.
    if (++occurrences > 1) return undefined;
    if (arg !== "--workspace") continue;
    const value = argv[i + 1];
    if (!value || (value.length > 1 && value.startsWith("-"))) return undefined;
    workspace = value;
  }
  return workspace;
}

async function canonicalPath(path: string) {
  const resolved = resolve(path);
  try { return await realpath(resolved); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return resolved; throw error; }
}

export async function sameWorkspaceProfile(candidate: string, profilePath: string): Promise<boolean> {
  try {
    const [left, right] = await Promise.all([canonicalPath(candidate), canonicalPath(profilePath)]);
    return process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
  } catch {
    // An inaccessible path cannot establish ownership. Preserve the foreign entry.
    return false;
  }
}

/** The Node executable, when present in a hook, is removed by the caller. */
export async function ownsProfileArgv(argv: string[] | undefined, profilePath: string,
  executors: readonly string[] = ["index.js", "recovery.js", "session-start.js"]) {
  const workspace = workspaceProfileArg(argv, executors);
  return workspace !== undefined && await sameWorkspaceProfile(workspace, profilePath);
}

export async function ownsProfile(entry: any, profilePath: string, kind?: "mcp" | "hook") {
  if (kind === "mcp") return ownsProfileArgv(entry?.args, profilePath, ["index.js"]);
  // Standalone callers may have only the historic script-first args, without a type.
  // Host planners know the slot and always pass "mcp" or "hook" for a stricter check.
  if (kind === undefined && entry?.type === undefined && Array.isArray(entry?.args)) {
    return ownsProfileArgv(entry.args, profilePath);
  }
  const args = entry?.type === "command"
    ? (!Array.isArray(entry.args) ? hookArgv(entry)?.slice(1) : undefined)
    : entry?.args; // ZCode process hook: args[0] is already the script.
  return ownsProfileArgv(args, profilePath, ["recovery.js", "session-start.js"]);
}

/** AGY runs `command` directly via `cmd /c` on Windows without `commandWindows`,
 * so Windows wraps both the ownership marker and `& '...'` call inside UTF-16LE `-EncodedCommand`. */
export function agyCommandHook(argv: string[], platform: NodeJS.Platform = process.platform) {
  const marker = hookMarker(argv);
  if (platform === "win32") {
    return { type: "command" as const, command: encodePowershellScript(marker + "\n" + powershellInvocation(argv)) };
  }
  return { type: "command" as const, command: marker + "\nexec " + argv.map(quoteShell).join(" ") };
}

export function agyHookArgv(entry: any): string[] | undefined {
  if (!entry || entry.type !== "command" || typeof entry.command !== "string") return undefined;
  if (entry.command.startsWith(POWERSHELL_ENCODED_PREFIX)) {
    const encoded = entry.command.slice(POWERSHELL_ENCODED_PREFIX.length);
    const script = Buffer.from(encoded, "base64").toString("utf16le");
    const argv = parseMarkerArgv(script);
    if (!argv) return undefined;
    return entry.command === agyCommandHook(argv, "win32").command ? argv : undefined;
  }
  const argv = parseMarkerArgv(entry.command);
  if (!argv) return undefined;
  return entry.command === agyCommandHook(argv, "linux").command ? argv : undefined;
}
