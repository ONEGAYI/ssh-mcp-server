import { quoteShell } from "./remote-agent-client.js";

const POWERSHELL_ENCODED_PREFIX = "powershell.exe -NoProfile -NonInteractive -EncodedCommand ";

function hookMarker(argv: string[]): string {
  return "# ssh-mcp-hook " + Buffer.from(JSON.stringify(argv)).toString("base64");
}

function powershellInvocation(argv: string[]): string {
  return "& " + argv.map(value => "'" + value.replaceAll("'", "''") + "'").join(" ");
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
  return entry.command === expected.command && entry.commandWindows === expected.commandWindows ? argv : undefined;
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
