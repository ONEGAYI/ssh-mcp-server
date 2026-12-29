import { execFile } from "node:child_process";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { chmod, link, mkdir, open, readFile, rename, stat, unlink } from "node:fs/promises";
import { createConnection } from "node:net";
import { homedir, userInfo } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

declare const __SSH_MCP_NATIVE_HOOK__: boolean;

export const WAIT_SERVICE_PROTOCOL_VERSION = 2;
export const WAIT_SERVICE_STATE_DIR_ENV = "SSH_MCP_SERVICE_STATE_DIR";
export const DEFAULT_WAIT_SERVICE_IDLE_TIMEOUT_MS = 5 * 60 * 1000;
export const DEFAULT_WAIT_SERVICE_HEARTBEAT_INTERVAL_MS = 30 * 1000;
export const WAIT_SERVICE_CLIENT_TYPES = ["mcp", "hook", "cli", "extension"] as const;
export type WaitServiceClientType = (typeof WAIT_SERVICE_CLIENT_TYPES)[number];
export const WAIT_SERVICE_LOCK_STALE_MS = 10 * 1000;
export const WAIT_SERVICE_TEMP_MAX_AGE_MS = 60 * 60 * 1000;

export class WaitServiceError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "WaitServiceError";
  }
}

export interface WaitServicePaths {
  stateDir: string;
  registryPath: string;
  tokenPath: string;
  inboxDir: string;
  eventsDir: string;
  waitersDir: string;
  transfersDir: string;
  startLockPath: string;
  endpoint: string;
}

function serviceUserTag(): string {
  let name = "";
  try {
    name = userInfo().username ?? "";
  } catch {
    name = process.env.USERNAME ?? process.env.USER ?? "";
  }
  const safe = name.replace(/[^A-Za-z0-9_.-]/g, "_").replace(/^_+|_+$/g, "").slice(0, 32);
  return safe || "user";
}

export function waitServiceEndpoint(stateDir: string): string {
  const absolute = resolve(stateDir);
  if (process.platform !== "win32") return join(absolute, "service.sock");
  const key = createHash("sha256").update(absolute.toLowerCase()).digest("hex").slice(0, 16);
  return `\\\\.\\pipe\\ssh-mcp-service-${serviceUserTag()}-${key}`;
}

export function waitServicePaths(stateDir: string): WaitServicePaths {
  const absolute = resolve(stateDir);
  return {
    stateDir: absolute,
    registryPath: join(absolute, "service.json"),
    tokenPath: join(absolute, "token"),
    inboxDir: join(absolute, "inbox"),
    eventsDir: join(absolute, "events"),
    waitersDir: join(absolute, "waiters"),
    transfersDir: join(absolute, "transfers"),
    startLockPath: join(absolute, ".start.lock"),
    endpoint: waitServiceEndpoint(absolute),
  };
}

export interface WaitServiceStateDirOptions {
  homeDir?: string;
  stateDir?: string;
  env?: NodeJS.ProcessEnv;
}

function defaultHomeDir(env: NodeJS.ProcessEnv): string {
  if (process.platform === "win32") return env.USERPROFILE || env.HOME || homedir();
  return env.HOME || homedir();
}

/** Resolve the per-user service state root without depending on any plugin data directory. */
export function resolveWaitServiceStateDir(options: WaitServiceStateDirOptions = {}): string {
  const env = options.env ?? process.env;
  if (options.stateDir) return resolve(options.stateDir);
  const override = env[WAIT_SERVICE_STATE_DIR_ENV];
  if (override && override.trim()) return resolve(override);
  const home = options.homeDir ? resolve(options.homeDir) : defaultHomeDir(env);
  return join(home, ".ssh-mcp-agent", "service");
}

export function isMissingError(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
}

export async function unlinkIfExists(path: string): Promise<boolean> {
  try {
    await unlink(path);
    return true;
  } catch (error) {
    if (isMissingError(error)) return false;
    throw error;
  }
}

async function chmodPrivateDir(path: string): Promise<void> {
  if (process.platform === "win32") return;
  await chmod(path, 0o700).catch(() => undefined);
}

export async function chmodPrivateFile(path: string): Promise<void> {
  if (process.platform === "win32") return;
  await chmod(path, 0o600).catch(() => undefined);
}

export async function ensureWaitServiceDirectories(paths: WaitServicePaths): Promise<void> {
  await mkdir(paths.stateDir, { recursive: true, mode: 0o700 });
  await chmodPrivateDir(paths.stateDir);
  for (const directory of [paths.inboxDir, paths.eventsDir, paths.transfersDir]) {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await chmodPrivateDir(directory);
  }
}

const TOKEN_PATTERN = /^[A-Za-z0-9_-]{32,256}$/;

export function waitServiceTokenMatches(expected: string, actual: string): boolean {
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(actual, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

async function writeNewPrivateFile(path: string, content: string): Promise<void> {
  const handle = await open(path, "wx", 0o600);
  try {
    await handle.writeFile(content);
    await handle.sync();
  } finally {
    await handle.close();
  }
  await chmodPrivateFile(path);
}

/** Publish a complete token file atomically; concurrent starters reuse the winner. */
async function createTokenAtomically(paths: WaitServicePaths): Promise<string> {
  const token = randomBytes(32).toString("hex");
  const temporary = `${paths.tokenPath}.${randomUUID()}.tmp`;
  await writeNewPrivateFile(temporary, token);
  try {
    try {
      await link(temporary, paths.tokenPath);
      return token;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const existing = (await readFile(paths.tokenPath, "utf8")).trim();
      if (TOKEN_PATTERN.test(existing)) {
        await chmodPrivateFile(paths.tokenPath);
        return existing;
      }
      // Corrupt pre-existing file: remove it and let the caller retry the race.
      await unlinkIfExists(paths.tokenPath);
      return "";
    }
  } finally {
    await unlinkIfExists(temporary).catch(() => undefined);
  }
}

/** Create the per-user token once; concurrent starters reuse the winner's token. */
export async function ensureWaitServiceToken(paths: WaitServicePaths): Promise<string> {
  await ensureWaitServiceDirectories(paths);
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const existing = (await readFile(paths.tokenPath, "utf8")).trim();
      if (TOKEN_PATTERN.test(existing)) {
        await chmodPrivateFile(paths.tokenPath);
        return existing;
      }
      await unlinkIfExists(paths.tokenPath);
    } catch (error) {
      if (!isMissingError(error)) throw error;
    }
    const token = await createTokenAtomically(paths);
    if (token) return token;
  }
  throw new WaitServiceError("SERVICE_TOKEN_UNAVAILABLE", "Could not create or read the shared wait service token");
}

export async function readWaitServiceToken(paths: WaitServicePaths): Promise<string> {
  let value: string;
  try {
    value = (await readFile(paths.tokenPath, "utf8")).trim();
  } catch (error) {
    if (isMissingError(error)) throw new WaitServiceError("SERVICE_TOKEN_UNAVAILABLE", "Shared wait service token file is missing");
    throw error;
  }
  if (!TOKEN_PATTERN.test(value)) throw new WaitServiceError("SERVICE_TOKEN_UNAVAILABLE", "Shared wait service token file is invalid");
  return value;
}

export interface WaitServiceRegistry {
  schemaVersion: 1;
  serviceId: string;
  pid: number;
  processStartTime: string;
  protocolVersion: number;
  buildVersion: string;
  endpoint: string;
  tokenPath: string;
  startedAt: string;
  lastHeartbeatAt: string;
  observedTasks: number;
}

const REGISTRY_KEYS = [
  "schemaVersion", "serviceId", "pid", "processStartTime", "protocolVersion", "buildVersion",
  "endpoint", "tokenPath", "startedAt", "lastHeartbeatAt", "observedTasks",
] as const;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseWaitServiceRegistry(value: unknown): WaitServiceRegistry | undefined {
  if (!isPlainObject(value)) return undefined;
  for (const key of Object.keys(value)) {
    if (!(REGISTRY_KEYS as readonly string[]).includes(key)) return undefined;
  }
  if (value.schemaVersion !== 1) return undefined;
  if (typeof value.serviceId !== "string" || !value.serviceId) return undefined;
  if (typeof value.pid !== "number" || !Number.isSafeInteger(value.pid) || value.pid <= 0) return undefined;
  if (typeof value.processStartTime !== "string" || !value.processStartTime) return undefined;
  if (typeof value.protocolVersion !== "number" || !Number.isSafeInteger(value.protocolVersion) || value.protocolVersion < 1) return undefined;
  if (typeof value.buildVersion !== "string" || !value.buildVersion) return undefined;
  if (typeof value.endpoint !== "string" || !value.endpoint) return undefined;
  if (typeof value.tokenPath !== "string" || !value.tokenPath) return undefined;
  if (typeof value.startedAt !== "string" || Number.isNaN(Date.parse(value.startedAt))) return undefined;
  if (typeof value.lastHeartbeatAt !== "string" || Number.isNaN(Date.parse(value.lastHeartbeatAt))) return undefined;
  if (typeof value.observedTasks !== "number" || !Number.isSafeInteger(value.observedTasks) || value.observedTasks < 0) return undefined;
  return {
    schemaVersion: 1,
    serviceId: value.serviceId,
    pid: value.pid,
    processStartTime: value.processStartTime,
    protocolVersion: value.protocolVersion,
    buildVersion: value.buildVersion,
    endpoint: value.endpoint,
    tokenPath: value.tokenPath,
    startedAt: value.startedAt,
    lastHeartbeatAt: value.lastHeartbeatAt,
    observedTasks: value.observedTasks,
  };
}

export type WaitServiceRegistryRead =
  | { status: "missing" }
  | { status: "invalid" }
  | { status: "valid"; registry: WaitServiceRegistry };

export async function readWaitServiceRegistry(registryPath: string): Promise<WaitServiceRegistryRead> {
  let text: string;
  try {
    text = await readFile(registryPath, "utf8");
  } catch (error) {
    return isMissingError(error) ? { status: "missing" } : { status: "invalid" };
  }
  try {
    const registry = parseWaitServiceRegistry(JSON.parse(text));
    return registry ? { status: "valid", registry } : { status: "invalid" };
  } catch {
    return { status: "invalid" };
  }
}

export async function writeWaitServiceRegistry(registryPath: string, registry: WaitServiceRegistry): Promise<void> {
  const temporary = `${registryPath}.${randomUUID()}.tmp`;
  try {
    const handle = await open(temporary, "wx", 0o600);
    try {
      await handle.writeFile(JSON.stringify(registry));
      await handle.sync();
    } finally {
      await handle.close();
    }
    await chmodPrivateFile(temporary);
    for (let attempt = 0; ; attempt++) {
      try {
        await rename(temporary, registryPath);
        break;
      } catch (error) {
        const fault = error as NodeJS.ErrnoException;
        if (process.platform !== "win32" || (fault.code !== "EPERM" && fault.code !== "EBUSY")) throw error;
        if (attempt === 4) throw error;
        await new Promise(resolveDelay => setTimeout(resolveDelay, 25 * 2 ** attempt));
      }
    }
    await chmodPrivateFile(registryPath);
  } finally {
    await unlink(temporary).catch(() => undefined);
  }
}

export async function removeWaitServiceRegistryIfOwned(registryPath: string, serviceId: string): Promise<boolean> {
  const read = await readWaitServiceRegistry(registryPath);
  if (read.status !== "valid" || read.registry.serviceId !== serviceId) return false;
  return unlinkIfExists(registryPath);
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

function runCommand(file: string, args: string[], timeoutMs: number): Promise<{ stdout: string; code: number | null }> {
  return new Promise(resolveCommand => {
    execFile(file, args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 256 * 1024 }, (error, stdout) => {
      if (error) {
        const rawCode = (error as { code?: unknown }).code;
        resolveCommand({ stdout: typeof stdout === "string" ? stdout : "", code: typeof rawCode === "number" ? rawCode : null });
      } else {
        resolveCommand({ stdout: typeof stdout === "string" ? stdout : "", code: 0 });
      }
    });
  });
}

async function linuxProcessStartTime(pid: number): Promise<string | undefined> {
  try {
    const statText = await readFile(`/proc/${pid}/stat`, "utf8");
    const closeIndex = statText.lastIndexOf(")");
    if (closeIndex < 0) return undefined;
    const fields = statText.slice(closeIndex + 1).trim().split(/\s+/);
    // After the command name, fields[0] is field 3 (state); starttime is field 22.
    const starttime = fields[19];
    if (!starttime || !/^\d+$/.test(starttime)) return undefined;
    return `linux:${starttime}`;
  } catch {
    return undefined;
  }
}

async function windowsProcessStartTime(pid: number): Promise<string | undefined> {
  // Only a packaged service asking about itself may use the parent probe.
  // Existing process inspection and non-native builds retain the old path.
  if (pid === process.pid && typeof __SSH_MCP_NATIVE_HOOK__ !== "undefined" && __SSH_MCP_NATIVE_HOOK__) {
    const launcher = fileURLToPath(new URL("../cli/hook-windows.exe", import.meta.url));
    const native = await runCommand(launcher, ["parent-start"], 500);
    if (native.code === 0 && /^[1-9]\d{15,18}$/.test(native.stdout)) return `win:${native.stdout}`;
  }
  const script = `try { $p = Get-Process -Id ${pid} -ErrorAction Stop; [Console]::Out.Write($p.StartTime.ToFileTimeUtc()) } catch { exit 3 }`;
  const result = await runCommand("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], 5000);
  if (result.code !== 0) return undefined;
  const ticks = result.stdout.trim();
  if (!/^\d+$/.test(ticks)) return undefined;
  return `win:${ticks}`;
}

async function posixProcessStartTime(pid: number): Promise<string | undefined> {
  const result = await runCommand("ps", ["-p", String(pid), "-o", "lstart="], 3000);
  if (result.code !== 0) return undefined;
  const value = result.stdout.trim().replace(/\s+/g, " ");
  return value ? `ps:${value}` : undefined;
}

/** Opaque, comparable process creation identity used to protect against PID reuse. */
export type ProcessStartTimeQuery = (pid: number) => Promise<string | undefined>;
export type ProcessCommandLineQuery = (pid: number) => Promise<string | undefined>;

export async function queryProcessStartTime(pid: number): Promise<string | undefined> {
  if (!Number.isSafeInteger(pid) || pid <= 0) return undefined;
  if (process.platform === "linux") return linuxProcessStartTime(pid);
  if (process.platform === "win32") return windowsProcessStartTime(pid);
  return posixProcessStartTime(pid);
}

/** Best-effort process command line, used only to verify legacy transfer
 * workers before cleanup (PID reuse protection when no start identity exists). */
export async function queryProcessCommandLine(pid: number): Promise<string | undefined> {
  if (!Number.isSafeInteger(pid) || pid <= 0) return undefined;
  if (process.platform === "linux") {
    try {
      const raw = await readFile(`/proc/${pid}/cmdline`, "utf8");
      const value = raw.replace(/\0/g, " ").trim();
      return value || undefined;
    } catch {
      return undefined;
    }
  }
  if (process.platform === "win32") {
    const script = `try { $p = Get-CimInstance Win32_Process -Filter "ProcessId=${pid}" -ErrorAction Stop; if ($p.CommandLine) { [Console]::Out.Write($p.CommandLine) } else { exit 3 } } catch { exit 3 }`;
    const result = await runCommand("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], 5000);
    if (result.code !== 0) return undefined;
    const value = result.stdout.trim();
    return value || undefined;
  }
  const result = await runCommand("ps", ["-p", String(pid), "-ww", "-o", "args="], 3000);
  if (result.code !== 0) return undefined;
  const value = result.stdout.trim();
  return value || undefined;
}

export function probeWaitServiceEndpoint(endpoint: string, timeoutMs = 500): Promise<boolean> {
  return new Promise(resolveProbe => {
    let settled = false;
    const socket = createConnection(endpoint);
    const finish = (value: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolveProbe(value);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    timer.unref?.();
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

export interface WaitServiceLockOptions {
  timeoutMs?: number;
  staleMs?: number;
}

/** Serializes endpoint bind/registry transitions across starter/shutdown/reap processes. */
export async function acquireWaitServiceStartLock(
  paths: WaitServicePaths,
  options: WaitServiceLockOptions = {},
): Promise<() => Promise<void>> {
  const timeoutMs = options.timeoutMs ?? 5000;
  const staleMs = options.staleMs ?? WAIT_SERVICE_LOCK_STALE_MS;
  const deadline = Date.now() + timeoutMs;
  const nonce = randomUUID();
  const content = JSON.stringify({ pid: process.pid, acquiredAt: Date.now(), nonce });
  for (;;) {
    try {
      const handle = await open(paths.startLockPath, "wx", 0o600);
      try {
        await handle.writeFile(content);
      } finally {
        await handle.close();
      }
      return async () => {
        try {
          const current = JSON.parse(await readFile(paths.startLockPath, "utf8")) as { nonce?: unknown };
          if (current?.nonce === nonce) await unlinkIfExists(paths.startLockPath);
        } catch {
          // The lock may already be gone or stale-broken.
        }
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (await cleanupStaleStartLock(paths.startLockPath, staleMs)) continue;
      if (Date.now() >= deadline) {
        throw new WaitServiceError("SERVICE_BUSY", "Timed out waiting for the shared wait service state lock");
      }
      await new Promise(resolveDelay => setTimeout(resolveDelay, 20));
    }
  }
}

export async function cleanupStaleStartLock(lockPath: string, staleMs = WAIT_SERVICE_LOCK_STALE_MS): Promise<boolean> {
  let lockStat;
  try {
    lockStat = await stat(lockPath);
  } catch (error) {
    return false;
  }
  let stale = false;
  try {
    const parsed = JSON.parse(await readFile(lockPath, "utf8")) as { pid?: unknown };
    if (typeof parsed?.pid === "number" && Number.isSafeInteger(parsed.pid) && parsed.pid > 0) {
      // A live holder protects its lock regardless of file age; only a dead
      // owner is stale. Missing/unreadable lock metadata falls back to age.
      stale = !isProcessAlive(parsed.pid);
    } else {
      stale = Date.now() - lockStat.mtimeMs > staleMs;
    }
  } catch {
    // An unreadable lock is judged by age only.
    stale = Date.now() - lockStat.mtimeMs > staleMs;
  }
  if (!stale) return false;
  try {
    await unlink(lockPath);
    return true;
  } catch (error) {
    return isMissingError(error);
  }
}
