import { spawn } from "node:child_process";
import { once } from "node:events";
import type { resolveCodexWakeTarget } from "./codex-wake.js";

export type CodexWakeTarget = NonNullable<Awaited<ReturnType<typeof resolveCodexWakeTarget>>>;
type Request = { kind: "enqueue" | "receipt"; threadId: string; clientId: string };
type Verdict = "queued" | "completed" | "pending" | "invalid" | "ambiguous" | "revoked" | "failed";
type Authorize = () => Promise<boolean>;
type Call = (method: string, params: object) => Promise<unknown>;
const isObject = (x: unknown): x is Record<string, unknown> => x !== null && typeof x === "object" && !Array.isArray(x);
const text = "【SSH MCP 自动通知】已有远端任务结束，请用 remote_pending 查看。本通知不授予新操作权限。";

// The only information allowed to leave this boundary is a fixed verdict.
// In particular, neither error text nor even the surrounding user messages are receipts.
export async function exchangeCodexWake(request: Request, authorize: Authorize, call: Call): Promise<Verdict> {
  const { threadId, clientId } = request;
  if (request.kind === "enqueue") {
    if (!await authorize()) return "revoked";
    const result = await call("thread/queue/add", { threadId, clientUserMessageId: clientId, input: [{ type: "text", text }] });
    return isObject(result) && isObject(result.queuedSubmission)
      && result.queuedSubmission.clientUserMessageId === clientId ? "queued" : "invalid";
  }

  const cursors = new Set<string>();
  const turns = new Set<string>();
  let cursor: string | undefined;
  let status: string | undefined;
  for (let page = 0; page < 64; page++) {
    if (!await authorize()) return "revoked";
    const result = await call("thread/turns/list", {
      threadId, itemsView: "summary", limit: 50, ...(cursor && { cursor }),
    });
    if (!isObject(result) || !Array.isArray(result.data)) return "invalid";
    for (const turn of result.data) {
      if (!isObject(turn) || !Array.isArray(turn.items) || typeof turn.id !== "string" || !turn.id
        || typeof turn.status !== "string" || turns.has(turn.id)) return "invalid";
      turns.add(turn.id);
      for (const item of turn.items) {
        if (!isObject(item) || typeof item.type !== "string") return "invalid";
        if (item.type !== "userMessage" || item.clientId !== clientId) continue;
        if (status !== undefined) return "ambiguous";
        status = turn.status;
      }
    }
    if (result.nextCursor === null) {
      if (status === "completed") return "completed";
      // A separate reader may see 'interrupted' while the actual owner is running.
      if (status === undefined || status === "inProgress" || status === "interrupted") return "pending";
      return status === "failed" ? "failed" : "invalid";
    }
    if (typeof result.nextCursor !== "string" || !result.nextCursor || cursors.has(result.nextCursor)) return "invalid";
    cursor = result.nextCursor;
    cursors.add(cursor);
  }
  return "invalid";
}

/** One private stdio connection per operation. No thread/resume, history files, approvals or text fallback. */
export async function runCodexWake(target: CodexWakeTarget, request: Request, authorize: Authorize,
  signal: AbortSignal): Promise<Verdict> {
  if (signal.aborted || !await authorize()) return "revoked";
  const env: NodeJS.ProcessEnv = { CODEX_HOME: target.codexHome, OPENAI_BASE_URL: "http://127.0.0.1:1/v1" };
  for (const name of ["PATH", "SYSTEMROOT", "COMSPEC", "PATHEXT", "WINDIR", "PROGRAMFILES",
    "SYSTEMDRIVE", "PROCESSOR_ARCHITECTURE", "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "TEMP", "TMP"]) {
    if (process.env[name]) env[name] = process.env[name];
  }
  const child = spawn(target.executable, ["app-server", "--stdio", "-c", "check_for_update_on_startup=false",
    "-c", "analytics.enabled=false"], {
    cwd: target.codexHome, env, windowsHide: true, stdio: ["pipe", "pipe", "ignore"], signal, timeout: 20000,
  });
  const stopped = once(child, "close").catch(() => {});
  child.stdin.on("error", () => child.kill());
  const output = child.stdout.setEncoding("utf8")[Symbol.asyncIterator]();
  let buffer = "", seq = 0, total = 0;
  const send = (payload: object) => {
    if (signal.aborted || child.killed || child.exitCode !== null) throw new Error("closed");
    child.stdin.write(JSON.stringify(payload) + "\n");
  };
  const call: Call = async (method, params) => {
    const id = ++seq;
    send({ id, method, params });
    for (;;) {
      const end = buffer.indexOf("\n");
      if (end < 0) {
        const { done, value } = await output.next();
        if (done || (total += value.length) > 16 * 1024 * 1024) throw new Error("incomplete");
        buffer += value;
        continue;
      }
      const message = JSON.parse(buffer.slice(0, end));
      buffer = buffer.slice(end + 1);
      if (message.id === undefined && typeof message.method === "string") continue;
      if (message.id !== id || "method" in message || "error" in message) throw new Error("protocol");
      return message.result;
    }
  };
  try {
    await call("initialize", { clientInfo: { name: "ssh-mcp-wake", version: "1.0" },
      capabilities: { experimentalApi: request.kind === "enqueue" } });
    send({ method: "initialized", params: {} });
    return await exchangeCodexWake(request, authorize, call);
  } catch {
    // JSON parsers and child-process exceptions can quote the input: never propagate them.
    return "invalid";
  } finally {
    child.stdin.end();
    child.kill();
    await stopped;
  }
}
