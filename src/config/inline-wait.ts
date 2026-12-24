import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { RemoteAgentError } from "../services/remote-agent-client.js";

export const DEFAULT_INLINE_WAIT_MS = 10_000;
export const MAX_INLINE_WAIT_MS = 20_000;

// This is a user preference, not a binding, an SSH library or task state.
// Read once per automatic launch so both hosts see edits without a restart.
export async function readInlineWaitMs(): Promise<number> {
  let raw: string;
  try {
    raw = await readFile(join(homedir(), ".ssh-mcp-settings.json"), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return DEFAULT_INLINE_WAIT_MS;
    throw new RemoteAgentError("INVALID_CONFIG", "Cannot read ~/.ssh-mcp-settings.json. Check access or use background=true.");
  }
  let settings;
  try { settings = JSON.parse(raw.replace(/^\uFEFF/, "")); }
  catch { /* Report the setting, never the contents of a malformed file. */ }
  if (settings && typeof settings === "object" && !Array.isArray(settings)) {
    const ms = settings.inlineWaitMs;
    if (ms === undefined) return DEFAULT_INLINE_WAIT_MS;
    if (Number.isSafeInteger(ms) && ms >= 0 && ms <= MAX_INLINE_WAIT_MS) return ms;
  }
  throw new RemoteAgentError("INVALID_CONFIG",
    `Use a JSON object with integer inlineWaitMs (0–${MAX_INLINE_WAIT_MS}) in ~/.ssh-mcp-settings.json or use background=true.`);
}
