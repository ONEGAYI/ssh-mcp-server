// Optional Windows hook relay in the existing plugin MCP. The wait service
// token is deliberately not sufficient to issue a Codex tool registration.
import { execFile } from "node:child_process";
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { lstat, mkdir, realpath, rmdir, unlink, writeFile } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { SERVER_CONFIG } from "../config/server.js";
import { codexHookIdentity, registerCodexCall, trustedCodexHome } from "./codex-identity.js";
import { windowsSid } from "./windows-sid.js";
import { pinZcodeProject, zcodeProject } from "./zcode-identity.js";
import { resolveWaitServiceStateDir } from "./wait-service-common.js";
import { serviceAlreadyWarm } from "./warm-preflight.js";

type Host = "codex" | "zcode";
type Event = Record<string, string>;

const allowed = new Set(["session_id", "turn_id", "tool_use_id", "tool_name", "cwd", "hook_event_name"]);

// A cold reply is safe only before entering the registration transaction.
// Both the original claim path and the project pin remain authoritative.
async function warm(host: Host, event: Event): Promise<boolean> {
  if (!event || typeof event !== "object" || Object.keys(event).some(k => !allowed.has(k) || typeof event[k] !== "string")
      || event.hook_event_name !== "PreToolUse" || !event.session_id?.trim()
      || event.session_id.length > 256 || event.session_id.includes("\0")) return false;
  if (host === "codex") {
    if (!/^mcp__ssh_mcp_workspace__remote_(?:bash|ack)$/.test(event.tool_name)) return false;
    if (!(await codexHookIdentity(event)).pinned) return false;
  } else {
    if (event.tool_name !== "mcp__plugin_ssh-mcp-server_ssh-mcp-workspace__remote_bash") return false;
    const project = await zcodeProject(event.cwd);
    if (!await pinZcodeProject(event.session_id, project, process.env, "check")) return false;
  }
  return serviceAlreadyWarm();
}

function consume(socket: Socket, key: Buffer, host: Host) {
  const challenge = randomBytes(32);
  socket.on("error", () => socket.destroy());
  const timeout = setTimeout(() => socket.destroy(), 1500);
  socket.once("close", () => clearTimeout(timeout));
  socket.write(challenge);
  let frame = Buffer.alloc(0);
  socket.on("data", function receive(data: Buffer) {
    if (frame.length + data.length > 32768) return socket.destroy();
    frame = Buffer.concat([frame, data]);
    if (!frame.includes(10)) return;
    socket.off("data", receive);
    socket.pause();
    if (frame[64] !== 32 || frame.indexOf(10) !== frame.length - 1) return socket.destroy();
    const body = frame.subarray(65, -1);
    const mac = createHmac("sha256", key).update(challenge).update(body).digest("hex");
    if (!timingSafeEqual(Buffer.from(mac), frame.subarray(0, 64))) return socket.destroy();
    let event: Event;
    try { event = JSON.parse(body.toString("utf8")); }
    catch { return socket.destroy(); }
    void warm(host, event).catch(() => false).then(async ready => {
      if (!ready) { socket.end("0", () => socket.destroy()); return; }
      if (socket.destroyed) return;
      if (host === "codex") await registerCodexCall(event);
      socket.end("1", () => socket.destroy());
    }).catch(() => socket.destroy());
  });
}

/** Every process gets a fresh directory and an ephemeral capability under
 * its own host home. Do not adopt a pre-existing file or share a capability
 * with another MCP instance, plugin installation or service environment. */
export async function startResidentHook(host: Host) {
  const sid = await windowsSid();
  const home = host === "codex" ? await trustedCodexHome()
    : await realpath(process.env.USERPROFILE || process.env.HOME || homedir());
  const base = join(home, ".ssh-mcp-hook-v1-" + sid);
  await mkdir(base, { recursive: true });
  const info = await lstat(base);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("Private hook root unavailable");
  const dir = join(base, host + "-" + randomUUID());
  await mkdir(dir);
  const original = await lstat(dir, { bigint: true });
  const sameDirectory = async () => {
    const current = await lstat(dir, { bigint: true }).catch(() => undefined);
    return current && current.isDirectory() && !current.isSymbolicLink() && current.ino !== 0n &&
      current.dev === original.dev && current.ino === original.ino && current.birthtimeNs === original.birthtimeNs;
  };
  const lease = join(dir, "lease.json");
  const endpoint = "\\\\.\\pipe\\ssh-mcp-hook-" + randomUUID();
  const key = randomBytes(32);
  const sockets = new Set<Socket>();
  let closing = false;
  const server = createServer(socket => {
    if (closing) { socket.destroy(); return; }
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    consume(socket, key, host);
  });
  server.maxConnections = 32;
  const close = async () => {
    closing = true;
    if (server.listening) server.close();
    for (const socket of sockets) socket.destroy();
    key.fill(0);
    if (!await sameDirectory()) return;
    await unlink(lease).catch(() => {});
    await rmdir(dir).catch(() => {});
  };
  try {
    if (!original.isDirectory() || original.isSymbolicLink()) throw new Error("Invalid hook directory");
    // Fresh directory: remove all inherited ACEs before creating the key.
    await promisify(execFile)(join(process.env.SystemRoot!, "System32", "icacls.exe"),
      [dir, "/inheritance:r", "/grant:r", "*" + sid + ":(OI)(CI)F"], { windowsHide: true, timeout: 1500 });
    await new Promise<void>((resolve, reject) => {
      server.on("error", reject);
      server.listen(endpoint, () => resolve());
    });
    server.unref();
    if (!await sameDirectory()) throw new Error("Hook directory changed");
    await writeFile(lease, JSON.stringify({ host, pid: process.pid, endpoint, key: key.toString("hex"),
      version: SERVER_CONFIG.version, home, stateDir: resolveWaitServiceStateDir(),
      exe: fileURLToPath(new URL("../cli/hook-windows.exe", import.meta.url)) }), { flag: "wx" });
    return close;
  } catch (error) {
    await close();
    throw error;
  }
}
