import { readProjectFile } from "../config/workspace.js";
import { canReset } from "../config/settings-catalog.js";
import { globalDefaults, globalPatchSchema, globalSettingsPath, parseGlobalSettings } from "../config/inline-wait.js";
import { RemoteAgentError } from "./remote-agent-client.js";
import { revisionOf, writeAtomic } from "./workspace-setup.js";

type Action = "inspect_global" | "update_global" | "reset_global";

async function snapshot() {
  const path = globalSettingsPath();
  let content: string | undefined;
  try { content = await readProjectFile(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const { raw, config, overrides } = parseGlobalSettings(content);
  const revision = revisionOf(JSON.stringify(["global", path, content ?? null]));
  return { path, content, raw, view: { scope: "global", config, overrides, revision, defaults: globalDefaults } };
}

export async function manageGlobalSettings(action: Action, input: {
  revision?: string; global?: Partial<typeof globalDefaults>; setting?: string;
}) {
  const state = await snapshot();
  if (action === "inspect_global") return { status: "inspected", ...state.view };
  if (!input.revision) throw new RemoteAgentError("SETUP_REVISION_REQUIRED", "Call inspect_global before changing user settings.");
  if (input.revision !== state.view.revision) throw new RemoteAgentError("SETUP_CONFLICT", "Settings changed; inspect_global again.");
  const next = { ...state.raw };
  if (action === "reset_global") {
    if (!input.setting || !canReset(input.setting, "global")) throw new RemoteAgentError("SETUP_INVALID_SETTING", "Choose one resettable global key from catalog.");
    delete next[input.setting];
  } else {
    const patch = globalPatchSchema.safeParse(input.global);
    if (!patch.success || !Object.keys(patch.data).length) throw new RemoteAgentError("SETUP_INVALID_SETTING", "Specify the global settings to change.");
    Object.assign(next, patch.data);
  }
  const changed = Object.keys(globalDefaults).filter(key => next[key] !== state.raw[key]);
  if (!changed.length) return { status: "updated", changed, ...state.view };
  const text = JSON.stringify(next, null, 2) + "\n";
  await writeAtomic(state.path, text, state.content);
  const saved = await snapshot();
  if (saved.content !== text) throw new RemoteAgentError("SETUP_CONFLICT", "Settings changed during verification; inspect_global again.");
  return { status: "updated", changed, ...saved.view };
}
