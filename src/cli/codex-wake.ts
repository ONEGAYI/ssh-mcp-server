#!/usr/bin/env node
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { codexWakeStatus, disableCodexWake, enableCodexWake, wakeFailure } from "../services/codex-wake.js";

async function main() {
  const { values, positionals } = parseArgs({
    options: { profile: { type: "string" }, cli: { type: "string" } }, allowPositionals: true,
  });
  const action = positionals[0];
  if (positionals.length !== 1 || !values.profile || (action !== "enable" && values.cli !== undefined)) {
    throw new Error();
  }
  if (action === "status") return codexWakeStatus(values.profile);
  if (action === "disable") return disableCodexWake(values.profile);
  if (action !== "enable" || !values.cli) throw new Error();
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    process.exitCode = 1;
    return wakeFailure("INTERACTIVE_TERMINAL_REQUIRED", values.profile);
  }
  const result = await enableCodexWake(values.profile, values.cli, async (message, challenge) => {
    const tty = createInterface({ input: process.stdin, output: process.stdout });
    try {
      return await tty.question(message + "\n仅同意以上绑定时输入 " + challenge + "（其他输入取消）：");
    } finally {
      tty.close();
    }
  });
  if (!result.enabled || "reason" in result) process.exitCode = 1;
  return result;
}

main().then(result => console.log(JSON.stringify(result))).catch(async () => {
  process.exitCode = 1;
  console.log(JSON.stringify(await wakeFailure("CHECK_ARGUMENTS_HOME_AND_PERMISSIONS")));
});
