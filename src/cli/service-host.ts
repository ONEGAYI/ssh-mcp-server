#!/usr/bin/env node
import { parseArgs } from "node:util";
import {
  DEFAULT_WAIT_SERVICE_IDLE_TIMEOUT_MS,
  resolveWaitServiceStateDir,
  WaitServiceError,
} from "../services/wait-service-common.js";
import { WaitService } from "../services/wait-service-server.js";

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      "state-dir": { type: "string" },
      "idle-timeout": { type: "string" },
    },
  });
  const stateDir = values["state-dir"] ?? resolveWaitServiceStateDir();
  let idleTimeoutMs = DEFAULT_WAIT_SERVICE_IDLE_TIMEOUT_MS;
  if (values["idle-timeout"] !== undefined) {
    idleTimeoutMs = Number(values["idle-timeout"]);
    if (!Number.isSafeInteger(idleTimeoutMs) || idleTimeoutMs < 0) {
      throw new WaitServiceError("INVALID_OPTION", "--idle-timeout must be a nonnegative integer");
    }
  }
  const service = new WaitService({ stateDir, idleTimeoutMs });
  try {
    await service.start();
  } catch (error) {
    if (error instanceof WaitServiceError && error.code === "SERVICE_ALREADY_RUNNING") {
      process.exitCode = 0;
      return;
    }
    throw error;
  }
  const graceful = () => {
    void service.stop({ force: false }).catch(() => undefined);
  };
  process.once("SIGTERM", graceful);
  process.once("SIGINT", graceful);
  await service.whenClosed;
  process.exitCode = 0;
}

main().catch(() => {
  process.exitCode = 1;
});
