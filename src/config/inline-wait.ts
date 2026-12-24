import { readProjectFile } from "./workspace.js";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { RemoteAgentError } from "../services/remote-agent-client.js";

export const DEFAULT_INLINE_WAIT_MS = 10_000;
export const MAX_INLINE_WAIT_MS = 20_000;
export const globalDefaults = { inlineWaitMs: DEFAULT_INLINE_WAIT_MS };
export const globalPatchSchema = z.object({
  inlineWaitMs: z.number().int().min(0).max(MAX_INLINE_WAIT_MS),
}).partial().strict();
const storedSettings = globalPatchSchema.strip();

export function globalSettingsPath() {
  return join(homedir(), ".ssh-mcp-settings.json");
}

// The same parser serves live command launches and setup. Keep unrecognised
// fields for a later write, but never send them to the model.
export function parseGlobalSettings(raw?: string) {
  let data: unknown;
  try { data = raw === undefined ? {} : JSON.parse(raw.replace(/^\uFEFF/, "")); }
  catch { /* Never put user data in diagnostics. */ }
  const parsed = storedSettings.safeParse(data);
  if (!parsed.success) throw new RemoteAgentError("INVALID_CONFIG",
    `Use a JSON object with integer inlineWaitMs (0–${MAX_INLINE_WAIT_MS}) in ~/.ssh-mcp-settings.json or use background=true.`);
  return { raw: data as Record<string, unknown>, config: { ...globalDefaults, ...parsed.data }, overrides: Object.keys(parsed.data) };
}

export async function readGlobalSettings() {
  const path = globalSettingsPath();
  let content: string | undefined;
  try { content = await readProjectFile(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return { path, content, ...parseGlobalSettings(content) };
}

export async function readInlineWaitMs(): Promise<number> {
  try { return (await readGlobalSettings()).config.inlineWaitMs; }
  catch (error) {
    if (error instanceof RemoteAgentError && error.code === "INVALID_CONFIG") throw error;
    throw new RemoteAgentError("INVALID_CONFIG", "Cannot read inlineWaitMs. Check ~/.ssh-mcp-settings.json is a readable, unlinked UTF-8 file or use background=true.");
  }
}
