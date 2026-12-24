import { SERVER_CONFIG } from "../config/server.js";
import { connectWaitService } from "./wait-service-client.js";
import { readWaitServiceRegistry, resolveWaitServiceStateDir, waitServicePaths,
  WAIT_SERVICE_PROTOCOL_VERSION } from "./wait-service-common.js";

/** Only call after verifying an existing project pin. A stale registry or
 * unresponsive endpoint must fall through to full discovery and ensure. */
export async function serviceAlreadyWarm(env?: NodeJS.ProcessEnv): Promise<boolean> {
  const paths = waitServicePaths(resolveWaitServiceStateDir({ env }));
  const saved = await readWaitServiceRegistry(paths.registryPath);
  if (saved.status !== "valid" || saved.registry.protocolVersion !== WAIT_SERVICE_PROTOCOL_VERSION ||
      saved.registry.buildVersion !== SERVER_CONFIG.version || saved.registry.endpoint !== paths.endpoint) return false;
  try {
    const client = await connectWaitService({ env, clientType: "hook", connectTimeoutMs: 80, requestTimeoutMs: 100 });
    try {
      const status = await client.status();
      return status.serviceId === saved.registry.serviceId && status.draining === false;
    } finally { client.close(); }
  } catch { return false; }
}
