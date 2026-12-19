import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  InitializeRequestSchema, CallToolRequestSchema, ListToolsRequestSchema,
  isJSONRPCRequest, isJSONRPCResultResponse, isJSONRPCErrorResponse,
  CancelledNotificationSchema, type JSONRPCMessage, type Implementation, type RequestId,
  type CallToolRequest, type CallToolResult,
} from "@modelcontextprotocol/sdk/types.js";

const VERSION = "2026-07-28";
const PROTOCOL = "io.modelcontextprotocol/protocolVersion";
const CAPABILITIES = "io.modelcontextprotocol/clientCapabilities";
const SERVER_INFO = "io.modelcontextprotocol/serverInfo";
const STATIC_CATALOG = { ttlMs: 0, cacheScope: "public" } as const;

/** Only the Codex entry speaks both eras. The SDK still owns tool dispatch and cancellation. */
export class CodexMcpTransport implements Transport {
  private legacy = false;
  private readonly pending = new Map<string, { id: RequestId; modern: boolean; method: string }>();
  onmessage?: Transport["onmessage"];
  onerror?: Transport["onerror"];
  onclose?: Transport["onclose"];

  constructor(
    private readonly wire: Transport,
    private readonly serverInfo: Implementation,
    private readonly toolNames: ReadonlySet<string>,
    private readonly authorize?: (
      params: CallToolRequest["params"], dispatch: () => void,
    ) => Promise<CallToolResult | void>,
  ) {}

  start() {
    this.wire.onerror = error => this.onerror?.(error);
    this.wire.onclose = () => {
      this.pending.clear();
      this.onclose?.();
    };
    this.wire.onmessage = message => this.receive(message);
    return this.wire.start();
  }

  close() { return this.wire.close(); }

  send(message: JSONRPCMessage) {
    if ((!isJSONRPCResultResponse(message) && !isJSONRPCErrorResponse(message)) || message.id === undefined) {
      return this.wire.send(message);
    }
    if (typeof message.id !== "string") return Promise.resolve();
    const request = this.pending.get(message.id);
    if (!request) return Promise.resolve(); // Already cancelled or closed.
    this.pending.delete(message.id);
    const { id, modern, method } = request;
    if ("error" in message) return this.wire.send({ ...message, id });
    const { result } = message;
    if (method === "initialize") {
      this.legacy = true;
      const note = "Legacy MCP: no connection sharing. Use 2026-07-28 server/discover with a compatible Codex client for sharing.";
      return this.wire.send({ ...message, id, result: {
        ...result, instructions: [result.instructions, note].filter(Boolean).join("\n"),
      } });
    }
    if (!modern) return this.wire.send({ ...message, id });
    return this.wire.send({ ...message, id, result: {
      ...result, resultType: "complete", ...(method === "tools/list" && STATIC_CATALOG),
      _meta: { ...result._meta, [SERVER_INFO]: this.serverInfo },
    } });
  }

  private receive(message: JSONRPCMessage) {
    if (!isJSONRPCRequest(message)) {
      const cancel = CancelledNotificationSchema.safeParse(message);
      if (cancel.success) {
        const requestId = JSON.stringify(cancel.data.params.requestId);
        if (requestId && this.pending.delete(requestId)) {
          this.onmessage?.({ jsonrpc: "2.0", method: "notifications/cancelled",
            params: { ...cancel.data.params, requestId } });
        }
        return;
      }
      this.onmessage?.(message);
      return;
    }
    const { method, params, id } = message;
    const reply = (response: JSONRPCMessage) => {
      void this.wire.send(response).catch(error => this.onerror?.(error));
    };
    const reject = (code: number, message: string, data?: unknown) =>
      reply({ jsonrpc: "2.0", id, error: { code, message, data } });
    // SDK 1.x ignores falsy cancellation IDs; encode both numbers and strings
    // so that 0, "0" and "" remain distinct and truthy at the SDK boundary.
    const internalId = JSON.stringify(id);
    if (this.pending.has(internalId)) return reject(-32600, "Duplicate pending request ID");
    const call = method === "tools/call" ? CallToolRequestSchema.safeParse(message) : undefined;
    const dispatch = (modern: boolean) => {
      const request = { id, modern, method };
      this.pending.set(internalId, request);
      const current = () => this.pending.get(internalId) === request;
      const forward = () => {
        if (current()) this.onmessage?.({ ...message, id: internalId });
      };
      // The SDK rejects bad tool arguments before calling the registered
      // handler. Spend the ticket first, even on that failure path.
      if (this.authorize && call?.success && this.toolNames.has(call.data.params.name)) {
        void this.authorize(call.data.params, forward).then(result => {
          if (result && current()) return this.send({ jsonrpc: "2.0", id: internalId, result });
        }).catch(error => {
          if (current()) {
            this.pending.delete(internalId);
            reject(-32603, "Authorization failed");
          }
          this.onerror?.(error);
        });
        return;
      }
      forward();
    };

    const version = params?._meta?.[PROTOCOL];
    if (method === "initialize" && version === undefined) {
      if (!InitializeRequestSchema.safeParse(message).success) return reject(-32602, "Invalid initialize request");
      return dispatch(false);
    }
    if (this.legacy && version === undefined && method !== "server/discover") {
      return dispatch(false);
    }
    const capabilities = params?._meta?.[CAPABILITIES];
    if (typeof version !== "string" || !capabilities || typeof capabilities !== "object" || Array.isArray(capabilities)) {
      return reject(-32602, "Per-request protocolVersion and clientCapabilities required; use initialize for legacy MCP without sharing.");
    }
    if (version !== VERSION) {
      return reject(-32022, "Unsupported protocol version", { supported: [VERSION], requested: version });
    }
    if (method === "server/discover") {
      return reply({ jsonrpc: "2.0", id, result: {
        resultType: "complete", supportedVersions: [VERSION], capabilities: { tools: {} }, ...STATIC_CATALOG,
        _meta: { [SERVER_INFO]: this.serverInfo },
      } });
    }
    if (method !== "tools/list" && method !== "tools/call" && method !== "ping") {
      return reject(-32601, "Method not found");
    }
    // SDK 1.x reports envelope parse failures as internal errors and unknown
    // tools as execution failures. Reject both before handler dispatch.
    if (call) {
      if (!call.success) return reject(-32602, "Invalid tools/call parameters");
      if (!this.toolNames.has(call.data.params.name)) return reject(-32602, "Unknown tool");
    }
    if (method === "tools/list" && !ListToolsRequestSchema.safeParse(message).success) {
      return reject(-32602, "Invalid tools/list parameters");
    }
    dispatch(true);
  }
}
