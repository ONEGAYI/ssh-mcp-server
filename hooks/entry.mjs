#!/usr/bin/env node
// Thin, tracked ZCode plugin hook wrapper. ZCode discovers hooks/hooks.json
// automatically and freezes the hook catalog for resident sessions, so this
// file must stay stable and dependency-free: it only validates the subcommand
// and dynamically imports the built handler. All behavior lives in
// ../build/cli/plugin-hook.js and ../build/cli/zcode-pretool.js so normal
// rebuilds take effect on the next invocation without a new session.
import { access } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const subcommand = process.argv[2] ?? "";
if (subcommand !== "pre-tool-use" && subcommand !== "stop" && subcommand !== "user-prompt-submit" && subcommand !== "session-start") {
  process.exit(0);
}

const builtEntry = new URL(subcommand === "pre-tool-use"
  ? "../build/cli/zcode-pretool.js" : "../build/cli/plugin-hook.js", import.meta.url);
try {
  await access(fileURLToPath(builtEntry));
  const module = await import(builtEntry.href);
  if (typeof module.runPluginHook === "function") await module.runPluginHook(subcommand);
} catch {
  // Hooks are best-effort: a fresh install without a build, or a transient
  // handler failure, must exit quietly instead of blocking the host turn.
}
process.exit(0);
