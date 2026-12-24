// Shared, bounded IPC framing. A status-only client does not load server-side validators.
import type { Socket } from "node:net";

export const WAIT_SERVICE_MAX_LINE_BYTES = 1024 * 1024;

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export interface WaitServiceLineHandlers {
  onMessage(value: unknown): void;
  onProtocolError(message: string): void;
}

/** JSON-line framing with a bounded buffer; protocol errors close the connection. */
export function attachWaitServiceLineReader(socket: Socket, handlers: WaitServiceLineHandlers): void {
  let buffer = "";
  let stopped = false;
  socket.setEncoding("utf8");
  socket.on("data", (chunk: string) => {
    if (stopped) return;
    buffer += chunk;
    for (;;) {
      const at = buffer.indexOf("\n");
      const frame = at < 0 ? buffer : buffer.slice(0, at + 1);
      if (Buffer.byteLength(frame, "utf8") > WAIT_SERVICE_MAX_LINE_BYTES) {
        stopped = true;
        handlers.onProtocolError("Message exceeds the protocol line limit");
        return;
      }
      if (at < 0) break;
      const line = buffer.slice(0, at).replace(/\r$/, "");
      buffer = buffer.slice(at + 1);
      if (!line.trim()) {
        stopped = true;
        handlers.onProtocolError("Empty protocol line");
        return;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        stopped = true;
        handlers.onProtocolError("Malformed JSON message");
        return;
      }
      handlers.onMessage(parsed);
      if (stopped) return;
    }
  });
}

export function encodeWaitServiceLine(value: unknown): string {
  return JSON.stringify(value) + "\n";
}
