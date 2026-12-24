import type { Client, ClientChannel } from "ssh2";
import { ToolError } from "../utils/tool-error.js";

export interface TaskFrame {
  command: string;
  action: "task_register" | "task_start" | "ack_batch";
}

type Reply = { stdout: Buffer; stderr: string; exitCode: number };

/** A single outstanding request per exec stream. A busy stream is never
 * queued behind: the caller uses an independent one-shot exchange instead. */
export class TaskChannel {
  private stream?: ClientChannel;
  private id = 0;
  private timer?: NodeJS.Timeout;
  private pending?: { resolve: (reply: Reply) => void; reject: (error: Error) => void };
  private output = "";
  private bytes = 0;
  private closed = false;
  private expires = 0;

  constructor(readonly client: Client, readonly command: string, private limit: number,
    private release: () => void) {}

  get busy() { return !!this.pending; }
  get expired() { return !this.busy && this.expires <= Date.now(); }

  exchange(action: TaskFrame["action"], input: Buffer, timeout: number, beforeSend?: () => void): Promise<Reply> {
    const id = ++this.id;
    const line = JSON.stringify([id, action, JSON.parse(input.toString("utf8"))]) + "\n";
    return new Promise((resolve, reject) => {
      clearTimeout(this.timer);
      this.pending = { resolve, reject };
      this.timer = setTimeout(() => this.close(new ToolError("COMMAND_TIMEOUT",
        "Task channel timed out; its remote outcome may be unknown", true)), timeout);
      const write = () => {
        if (this.closed) return;
        try { beforeSend?.(); }
        catch (error) { this.idle(); reject(error); return; }
        try { this.stream!.write(line); }
        catch (error) { this.close(error as Error); }
      };
      if (this.stream) return write();
      try {
        this.client.exec(this.command, { pty: false }, (error, stream) => {
          if (error) return this.close(error);
          if (this.closed) { stream.close(); return; }
          this.stream = stream;
          stream.on("close", () => this.close());
          stream.on("end", () => this.close());
          stream.on("error", (err: Error) => this.close(err));
          stream.stderr.on("error", (err: Error) => this.close(err));
          stream.stderr.on("data", (chunk: Buffer) => this.receive(chunk, true));
          stream.on("data", (chunk: Buffer) => this.receive(chunk, false));
          write();
        });
      } catch (error) { this.close(error as Error); }
    });
  }

  private receive(chunk: Buffer, stderr: boolean) {
    if (this.closed) return;
    const pending = this.pending;
    if (!pending) return this.close();
    this.bytes += chunk.length;
    if (this.bytes > this.limit) {
      this.close(new ToolError("OUTPUT_LIMIT_EXCEEDED", "Task channel output limit exceeded", false));
      return;
    }
    if (stderr) return;
    this.output += chunk.toString("latin1");
    if (!this.output.includes("\n")) return;
    const match = /^SSH_MCP_V1 ([A-Za-z0-9+/]+={0,2})\n$/.exec(this.output);
    try {
      if (!match || JSON.parse(Buffer.from(match[1], "base64").toString("utf8")).id !== this.id) throw new Error();
    } catch {
      this.close(new ToolError("INVALID_HELPER_RESPONSE", "Unexpected task channel frame", false));
      return;
    }
    const stdout = Buffer.from(this.output, "latin1");
    this.idle();
    pending.resolve({ stdout, stderr: "", exitCode: 0 });
  }

  private idle() {
    clearTimeout(this.timer);
    this.pending = undefined;
    this.output = "";
    this.bytes = 0;
    // Retire locally well before the remote helper's 60s idle deadline.
    this.expires = Date.now() + 30_000;
    this.timer = setTimeout(() => this.close(), 30_000);
    this.timer.unref();
  }

  close(error?: Error) {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.timer);
    this.release();
    this.pending?.reject(error instanceof ToolError ? error : new ToolError(
      "COMMAND_STATE_UNKNOWN", "Task channel ended without a matching reply", true));
    this.pending = undefined;
    try { this.stream?.close(); } catch { /* already disconnected */ }
  }
}
