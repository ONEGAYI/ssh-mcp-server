import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, unlink, writeFile } from "node:fs/promises";
import { homedir, hostname, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { loadWorkspaceConfig, profileSchema, type WorkspaceConfig } from "../config/workspace.js";
import { trustedCodexHome } from "./codex-identity.js";
import { codexEnvironmentId, sameOrigin, taskOriginFor, type TaskOrigin } from "./task-origin.js";
import { getWaitServiceStatus } from "./wait-service-admin.js";

const instructions = "仅限本机用户在离线包根目录手动运行 node build/cli/codex-wake.js status|enable|disable --profile <绑定文件绝对路径>，开启还需 --cli <可信 Codex 绝对路径>。绑定文件、连接库或 CLI 更新后需重新授权。已入队消息不能保证撤回。未收到通知时回原线程用 remote_pending、remote_status 和 remote_output 恢复。";
const run = promisify(execFile);
const windows = process.platform === "win32";
const absolute = (p: string) => isAbsolute(p) && (!windows || /^[a-z]:[\\/]/i.test(p));
const uuid = z.uuid();
const key = (...fields: string[]) => createHash("sha256").update(JSON.stringify(fields)).digest("hex");
const grant = z.object({
  version: z.literal(1), targetId: uuid, executable: z.string().refine(absolute),
  bindingKey: z.string().regex(/^[0-9a-f]{64}$/),
  pin: z.string().regex(/^[0-9a-f]{64}$/),
}).strict();

function wakeOff(reason: string) {
  return { enabled: false, reason, instructions };
}

export async function wakeFailure(reason: string, profile?: string) {
  // A rejected command must not imply that a pre-existing grant was revoked.
  const state = profile ? await codexWakeStatus(profile) : { enabled: null, instructions };
  return { ...state, reason };
}

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error("Codex wake target unavailable");
}

let sid: string | undefined;
async function owner() {
  if (!windows) return String(process.getuid!());
  if (!sid) {
    const { stdout } = await run(join(process.env.SystemRoot!, "System32", "whoami.exe"),
      ["/user", "/fo", "csv", "/nh"], { windowsHide: true, timeout: 3000 });
    sid = /"(S-[0-9-]+)"\s*$/.exec(stdout)?.[1];
    check(sid);
  }
  return sid;
}

async function scope(profile: string) {
  check(absolute(profile) && /^\.ssh-mcp-workspace(?:\.[a-z0-9][a-z0-9-]{0,63})?\.json$/.test(basename(profile)));
  const root = await realpath(dirname(profile));
  const profilePath = join(root, basename(profile));
  const codexHome = await trustedCodexHome();
  const home = await realpath(homedir());
  // Never consult the binding's localStateDir or the project's configuration for consent.
  const dir = join(home, ".ssh-mcp-codex-wake-v1");
  const id = key(hostname(), await owner(), home, codexHome, profilePath);
  return { dir, file: join(dir, id + ".json"), root, profilePath, codexHome };
}

type Scope = Awaited<ReturnType<typeof scope>>;

async function privateDirectory(dir: string, create = false) {
  if (create) await mkdir(dir, { mode: 0o700, recursive: true });
  const info = await lstat(dir);
  check(info.isDirectory() && !info.isSymbolicLink());
  if (!windows) check(info.uid === process.getuid!() && !(info.mode & 0o077));
  else if (create) {
    const system = join(process.env.SystemRoot!, "System32");
    const opts = { windowsHide: true, timeout: 3000 };
    await run(join(system, "icacls.exe"), [dir, "/inheritance:r", "/grant:r", "*" + await owner() + ":(OI)(CI)F"], opts);
  }
}

async function stamp(path: string, directory = false) {
  const info = await lstat(path, { bigint: true });
  check(info.ino && (directory ? info.isDirectory() : info.isFile()));
  const identity = [path, String(info.dev), String(info.ino), String(info.birthtimeNs)];
  if (!directory) identity.push(String(info.ctimeNs), String(info.mtimeNs), String(info.size));
  return key(...identity);
}

// Include the actual profile instance, not just a reproducible workspaceId.
// inspect can invalidate a changed library without ever opening its credentials.
async function fingerprint(s: Scope, executable: string) {
  check(absolute(executable) && basename(executable) === (windows ? "codex.exe" : "codex"));
  const outside = (path: string) => {
    const rel = relative(s.root, path);
    return isAbsolute(rel) || rel === ".." || rel.startsWith(".." + sep);
  };
  check(outside(executable) && outside(s.dir) && !relative(executable, await realpath(executable)));
  await access(executable, constants.X_OK);
  const profileId = await stamp(s.profilePath);
  const profile = profileSchema.parse(JSON.parse(await readFile(s.profilePath, "utf8")));
  check(profile.codexIntegration === "plugin");
  if (profile.bindingName) check(basename(s.profilePath) === ".ssh-mcp-workspace." + profile.bindingName + ".json");
  if (profile.localRoot) check(!relative(s.root, await realpath(resolve(s.root, profile.localRoot))));
  const library = await realpath(resolve(s.root, profile.sshConfigFile));
  return key(s.file, await stamp(s.root, true), await stamp(s.codexHome, true), profileId,
    await stamp(library), await stamp(executable));
}

async function currentGrant(s: Scope, origin?: TaskOrigin) {
  await privateDirectory(s.dir);
  const file = await lstat(s.file);
  check(file.isFile() && file.size <= 16384);
  const before = await stamp(s.file);
  const value = grant.parse(JSON.parse(await readFile(s.file, "utf8")));
  check(!origin || origin.bindingKey === value.bindingKey);
  check(value.pin === await fingerprint(s, value.executable));
  check(before === await stamp(s.file));
  return { targetId: value.targetId, executable: value.executable, codexHome: s.codexHome };
}

export async function codexWakeStatus(profilePath: string, sessionId?: string) {
  try {
    if (sessionId !== undefined && !uuid.safeParse(sessionId).success) return wakeOff("THREAD_UNAVAILABLE");
    const local = await scope(profilePath);
    await currentGrant(local);
    const status = await getWaitServiceStatus({
      clientType: "mcp", codexEnvironmentId: await codexEnvironmentId(local.codexHome),
      connectTimeoutMs: 400, requestTimeoutMs: 1000,
    }).catch(() => undefined);
    if (!status || status.staleRegistry || (status.running && !status.service?.codexHomeMatches)) {
      const mismatch = status?.service?.codexHomeMatches === false;
      return {
        enabled: false, reason: mismatch ? "SERVICE_CODEX_HOME_MISMATCH" : "SERVICE_HOME_UNVERIFIED",
        instructions: "本机授权已保存，" + (mismatch ? "共享等待服务使用其他 CODEX_HOME" : "无法核实共享等待服务的 CODEX_HOME")
          + "。当前仅支持被动恢复，请用 remote_pending 查看。等现有任务结束并在服务退出后，从当前 Codex 再启动任务。",
      };
    }
    return { enabled: true, instructions };
  } catch {
    return wakeOff("NO_VALID_LOCAL_GRANT");
  }
}

/** Service only. Missing consent is different from being unable to read it.
 * Never expose a target or a filesystem error in public diagnostics. */
export async function probeCodexWakeTarget(config: WorkspaceConfig, origin: TaskOrigin | undefined, sessionId: string) {
  if (origin?.host !== "codex" || config.codexIntegration !== "plugin" || !uuid.safeParse(sessionId).success) return;
  const s = await scope(config.profilePath);
  const current = await loadWorkspaceConfig(s.profilePath, "codex", "plugin");
  if (!current || current.identity !== config.identity ||
      !sameOrigin(origin, await taskOriginFor(current, "codex", s.codexHome))) return;
  try {
    return await currentGrant(s, origin);
  } catch (error) {
    const fault = error as NodeJS.ErrnoException;
    if (fault.code === "ENOENT" && (fault.path === s.dir || fault.path === s.file)) return;
    throw error;
  }
}

/** Delivery always revalidates and fails closed, even after a positive preview. */
export function resolveCodexWakeTarget(...args: Parameters<typeof probeCodexWakeTarget>) {
  return probeCodexWakeTarget(...args).catch(() => undefined);
}

export async function disableCodexWake(profilePath: string) {
  const s = await scope(profilePath);
  try {
    await privateDirectory(s.dir);
    await unlink(s.file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return wakeOff("DISABLED");
}

// Generate schemas offline in a fresh home. Never touch a real thread, prompt,
// trust database, account, or project during the capability check.
async function checkCapabilities(executable: string) {
  const temp = await mkdtemp(join(tmpdir(), "ssh-mcp-schema-"));
  try {
    const out = join(temp, "schemas");
    await run(executable, ["app-server", "generate-json-schema", "--experimental", "--out", out], {
      cwd: temp, windowsHide: true, timeout: 15000,
      env: { SystemRoot: process.env.SystemRoot, CODEX_HOME: temp, HOME: temp, USERPROFILE: temp,
        TEMP: temp, TMP: temp, APPDATA: temp, LOCALAPPDATA: temp },
    });
    const request = JSON.parse(await readFile(join(out, "ClientRequest.json"), "utf8"));
    const response = JSON.parse(await readFile(join(out, "v2", "ThreadTurnsListResponse.json"), "utf8"));
    const methods = request.oneOf.map((entry: any) => entry.properties.method.enum[0]);
    check(methods.includes("thread/queue/add") && methods.includes("thread/turns/list"));
    check(request.definitions.ThreadQueueAddParams.properties.clientUserMessageId.type === "string");
    check(request.definitions.TurnItemsView.oneOf.some((item: any) => item.enum.includes("summary")));
    check(response.definitions.ThreadItem.oneOf.some((item: any) =>
      item.properties.type.enum.includes("userMessage") && item.properties.clientId));
    check(response.definitions.TurnStatus.enum.includes("completed"));
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

const notice = "实验性自动通知会向原线程排入用户角色消息，可能消耗模型额度，也可能延迟到下次打开后才执行；关闭后不能保证撤回。仅限受信本机客户端。为核对回合完成状态，将在本机读取原线程的回合摘要，可能接触同页其他消息正文；不保存、记录或外发正文。通知不授予任何操作权限。请逐项核对绑定、Codex 家目录和可信 CLI，确认后会先运行该 CLI 检查实验接口。";

/** Invoked only by the local interactive command, never by the MCP. */
export async function enableCodexWake(profilePath: string, cli: string,
  confirm: (message: string, challenge: string) => Promise<string>) {
  try {
    check(absolute(cli));
    const s = await scope(profilePath);
    const executable = await realpath(cli);
    const pin = await fingerprint(s, executable);
    const config = await loadWorkspaceConfig(s.profilePath, "codex", "plugin");
    check(config);
    const { bindingKey } = await taskOriginFor(config, "codex", s.codexHome);
    const endpoint = config.sshConfigs[config.connectionName];
    const target = { profile: s.profilePath, host: endpoint.host, port: endpoint.port, username: endpoint.username,
      remoteRoot: config.remoteRoot, codexHome: s.codexHome, executable };
    const challenge = randomUUID().slice(0, 8);
    if (await confirm(notice + "\n" + JSON.stringify(target), challenge) !== challenge) return wakeFailure("DECLINED", profilePath);
    check(pin === await fingerprint(s, executable));
    await checkCapabilities(executable);
    check(pin === await fingerprint(await scope(profilePath), executable));
    await privateDirectory(s.dir, true);
    const value = { version: 1, targetId: randomUUID(), executable, pin, bindingKey };
    const temp = s.file + "." + randomUUID();
    try {
      await writeFile(temp, JSON.stringify(value), { mode: 0o600, flag: "wx" });
      await rename(temp, s.file);
    } finally {
      await unlink(temp).catch(() => {});
    }
    return codexWakeStatus(profilePath);
  } catch {
    return wakeFailure("CHECK_BINDING_CODEX_HOME_AND_EXPERIMENTAL_CLI", profilePath);
  }
}
