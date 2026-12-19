import { runPluginHook } from "./plugin-hook.js";

// Trust is granted per command by Codex. Never handle Stop or infer a host
// from the payload. Exit after stdout drains even if an SSH handshake lingers.
const event = process.argv[2];
if (event === "session-start" || event === "user-prompt-submit") {
  await runPluginHook(event, "codex");
}
process.exit(0);
