#!/usr/bin/env node
// Persists this machine's default SSH MCP JSON library path so remote_setup
// calls that omit sshConfigFile stop asking for it. The read side lives in
// the setup MCP (setup-server readDefaultConfig); this script is the writer.
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

// Empty counts as unset so both ends fall back to the home default together.
const defaultsPath = process.env.SSH_MCP_SETUP_DEFAULTS || join(homedir(), ".ssh-mcp-setup-defaults.json");
const args = process.argv.slice(2);
const say = value => { console.log(JSON.stringify(value)); };
const fail = message => { say({ ok: false, error: message }); process.exitCode = 1; };
const usage = "Usage: node set-default-config.mjs <absolute-ssh-config-path> | --show | --reset <observed-path>";

const main = async () => {
  const reset = args[0] === "--reset";
  if (reset ? args.length !== 2 : args.length !== 1) return fail(usage);
  let original, saved;
  try {
    original = await readFile(defaultsPath, "utf8");
    saved = JSON.parse(original);
    if (saved !== null && (typeof saved !== "object" || Array.isArray(saved) ||
        Object.keys(saved).some(key => key !== "sshConfigFile") ||
        (saved.sshConfigFile != null && (typeof saved.sshConfigFile !== "string" || !isAbsolute(saved.sshConfigFile))))) {
      return fail("Invalid defaults file. Check SSH_MCP_SETUP_DEFAULTS; do not point it at your connection library.");
    }
  } catch (error) {
    if (error.code !== "ENOENT") return fail("Cannot read saved defaults. Check the file locally.");
  }
  if (args[0] === "--show") {
    say({ ok: true, defaultsPath, sshConfigFile: saved?.sshConfigFile ?? null });
    return;
  }
  const library = args[reset ? 1 : 0];
  if (!isAbsolute(library)) return fail(usage);
  if (reset && saved?.sshConfigFile !== library) return fail("Saved path changed. Check --show again.");
  const target = resolve(defaultsPath);
  if (target === resolve(library)) return fail("Use separate files for defaults and the SSH library.");
  let CommandLineParser, writeAtomic;
  try {
    ({ writeAtomic } = await import(new URL("../../../build/services/workspace-setup.js", import.meta.url)));
    ({ CommandLineParser } = await import(new URL("../../../build/cli/command-line-parser.js", import.meta.url)));
  } catch (error) {
    return fail(`Plugin files are unavailable; reinstall the prebuilt plugin or build the developer checkout (${error.code ?? error.message})`);
  }
  try {
    if (reset) {
      await writeAtomic(target, "{}\n", original);
      say({ ok: true, defaultsPath, sshConfigFile: null });
      return;
    }
    // Same acceptance test as the setup MCP's connection listing, including
    // upstream's array library format, so what saves here is usable there.
    const configs = CommandLineParser.parseArgs(["--config-file", args[0]]).configs;
    const connections = Object.keys(configs ?? {});
    if (connections.length === 0) throw new Error("the file does not define any SSH MCP connection");
    const content = JSON.stringify({ sshConfigFile: args[0] }, null, 2) + "\n";
    await writeAtomic(target, content, original);
    say({ ok: true, defaultsPath, sshConfigFile: args[0], connections });
  } catch {
    fail("Could not save the default. Check the library format, path and defaults file permissions locally.");
  }
};
await main();
