import type { TaskOrigin } from "./task-origin.js";
import type { WorkspaceConfig } from "../config/workspace.js";
import type { TransferOutcome, TransferDriverRequest } from "./transfer-service.js";
import { connectWaitService } from "./wait-service-client.js";
import { WaitServiceError } from "./wait-service-common.js";
import {
  createTransferServiceRegistration,
  writeTransferServiceRegistration,
} from "./wait-service-transfer-registry.js";
import { RemoteAgentError } from "./remote-agent-client.js";

const SERVICE_UNAVAILABLE_CODES = new Set([
  "SERVICE_UNAVAILABLE",
  "SERVICE_TOKEN_UNAVAILABLE",
  "SERVICE_DISCONNECTED",
  "SERVICE_STOPPING",
  "SERVICE_VERSION_BUSY",
  "SERVICE_VERSION_INCOMPATIBLE",
  "SERVICE_REQUEST_TIMEOUT",
  "SERVICE_START_TIMEOUT",
  "SERVICE_PROTOCOL_ERROR",
]);

/** Convert a shared-service error back into the transfer/MCP error shape. */
export function toTransferServiceError(error: WaitServiceError): Error {
  const details = error.details ?? {};
  const fault = new Error(error.message) as Error & {
    code?: string;
    transferId?: string;
    retriable?: boolean;
  };
  fault.code = error.code;
  if (typeof details.transferId === "string" && details.transferId) fault.transferId = details.transferId;
  if (typeof details.retriable === "boolean") fault.retriable = details.retriable;
  return fault;
}

/**
 * MCP-side driver request: persist a durable service registration first, then
 * notify a running service over IPC. MCP never starts the service and never
 * spawns a detached transfer worker; when the service is unreachable the
 * registration stays for the next plugin hook/CLI service ensure to pick up.
 */
export function createDurableTransferDriverRequest(config: WorkspaceConfig): TransferDriverRequest {
  return async input => {
    try {
      await writeTransferServiceRegistration(createTransferServiceRegistration({
        transferId: input.transferId,
        profilePath: input.profilePath,
        workspaceId: input.workspaceId,
        ...(input.bindingName ? { bindingName: input.bindingName } : {}),
        sessionId: input.sessionId,
        origin: input.origin,
        direction: input.direction,
        createdAt: input.createdAt,
        updatedAt: new Date().toISOString(),
        transferDirectory: input.transferDirectory,
      }));
    } catch (error) {
      throw new RemoteAgentError(
        "TRANSFER_DRIVER_START_FAILED",
        `Could not persist the durable transfer service registration: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    try {
      const client = await connectWaitService({
        clientType: "mcp",
        connectTimeoutMs: 200,
        requestTimeoutMs: 800,
      });
      try {
        const result = await client.transferRegister({
          profilePath: input.profilePath,
          sessionId: input.sessionId,
          origin: input.origin,
          transferId: input.transferId,
          ...(input.cancel ? { cancel: true } : {}),
        }, 800);
        return result.started === true;
      } finally {
        client.close();
      }
    } catch (error) {
      if (error instanceof WaitServiceError && error.code === "INVALID_CONFIG") throw toTransferServiceError(error);
      // Unreachable, busy or rejected: the durable registration remains for
      // service pickup and the caller gets resumeAttempted=false.
      return false;
    }
  };
}

/** Best-effort service delegation for legacy foreground resumes from MCP. */
export async function tryServiceTransferResume(
  config: WorkspaceConfig,
  sessionId: string,
  transferId: string,
  origin?: TaskOrigin,
): Promise<{ outcome?: TransferOutcome; unavailable: boolean }> {
  try {
    const client = await connectWaitService({
      clientType: "mcp",
      connectTimeoutMs: 250,
      requestTimeoutMs: 800,
    });
    try {
      const outcome = await client.transferResume({
        profilePath: config.profilePath,
        sessionId,
        origin,
        transferId,
      }, null);
      return { outcome, unavailable: false };
    } finally {
      client.close();
    }
  } catch (error) {
    if (error instanceof WaitServiceError) {
      if (SERVICE_UNAVAILABLE_CODES.has(error.code)) return { unavailable: true };
      throw toTransferServiceError(error);
    }
    throw error;
  }
}
