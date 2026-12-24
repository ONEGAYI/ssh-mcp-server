import { AsyncLocalStorage } from "node:async_hooks";
import { performance } from "node:perf_hooks";
import type { TaskStartStage } from "./task-service.js";

type Stage = TaskStartStage | "setup" | "handoff" | "snapshot" | "pause" | "result" | "operation";
interface Timing {
  last: number;
  stage: Stage;
  ms: Partial<Record<Stage, number>>;
  snapshots: number;
  recordSyncMs?: number;
  handoffWallMs?: number;
  workerStartupMs?: number;
  workerMs?: number;
  finished?: boolean;
}
const active = new AsyncLocalStorage<Timing>();
const tools = new Set(["remote_bash", "remote_wait", "remote_output", "remote_ack"]);
const round = (n: number) => Math.round(n * 100) / 100;

// Shared helper installation notifies all subscribers from the first caller's
// async context. Capture the subscriber's timer before it joins the installation.
export function launchTrace() {
  const row = active.getStore();
  return row && ((stage: Stage) => traceStage(stage, row));
}

// A reused SSH stream may invoke callbacks in a previous call's async
// context. Capture this call's clock here, before subscribing to the stream.
// Wall intervals may overlap the sequential stages; never add them to totalMs.
export function launchWallTrace() {
  const row = active.getStore();
  return <T>(field: "recordSyncMs" | "handoffWallMs", run: () => Promise<T>) => {
    if (!row || row.finished) return run();
    const start = performance.now();
    return run().finally(() => {
      if (!row.finished) row[field] = round(performance.now() - start);
    });
  };
}

// A timed-out launch can still receive a late receipt. Its old trace is closed.
export function traceStage(stage: Stage, row = active.getStore()) {
  if (!row || row.finished) return;
  const now = performance.now();
  row.ms[row.stage] = (row.ms[row.stage] ?? 0) + now - row.last;
  row.last = now;
  row.stage = stage;
  if (stage === "snapshot") row.snapshots++;
}

// Remote clock differences only: never subtract a remote timestamp from a local one.
export function traceWorker(task: { completedAt?: number }) {
  const row = active.getStore();
  if (!row || row.finished) return;
  const { createdAt, startedAt, completedAt } = task as { createdAt?: number; startedAt?: number; completedAt?: number };
  if (typeof startedAt !== "number" || !Number.isFinite(startedAt)) return;
  if (typeof createdAt === "number" && Number.isFinite(createdAt) && startedAt >= createdAt)
    row.workerStartupMs = round((startedAt - createdAt) * 1000);
  if (typeof completedAt === "number" && Number.isFinite(completedAt) && completedAt >= startedAt)
    row.workerMs = round((completedAt - startedAt) * 1000);
}

/** One opt-in stderr line per foreground call. No arguments, output, paths, IDs or exception text. */
export function traceTool<T>(host: "codex" | "zcode", tool: string, run: () => Promise<T>): Promise<T> {
  if (process.env.SSH_MCP_PERF_TRACE !== "1" || !tools.has(tool)) return run();
  const start = performance.now();
  const row: Timing = { stage: "setup", last: start, ms: {}, snapshots: 0 };
  return active.run(row, async () => {
    try {
      return await run();
    } finally {
      traceStage("result");
      row.finished = true;
      const ms = Object.fromEntries(Object.entries(row.ms).map(([k, v]) => [k, round(v)]));
      const data = { host, tool, totalMs: round(row.last - start), ms,
        recordSyncMs: row.recordSyncMs, handoffWallMs: row.handoffWallMs,
        snapshots: row.snapshots, workerStartupMs: row.workerStartupMs, workerMs: row.workerMs };
      process.stderr.write("SSH_MCP_PERF " + JSON.stringify(data) + "\n");
    }
  });
}
