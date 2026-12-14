import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadWorkspaceConfig } from '../../build/config/workspace.js';
import { TaskService } from '../../build/services/task-service.js';
import {
  createTaskObservationRegistration,
  writeTaskObservationRegistration,
} from '../../build/services/wait-service-inbox.js';
import {
  createCompletionEvent,
  writeCompletionEvent,
} from '../../build/services/wait-service-events.js';
import { stopWaitService } from '../../build/services/wait-service-admin.js';

export const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
export const hookEntry = join(repoRoot, 'hooks', 'entry.mjs');
export const packageJson = JSON.parse(
  await readFile(join(repoRoot, 'package.json'), 'utf8'),
);

let taskCounter = 0;

export function baseEnv(extra = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('ZCODE_') || key.startsWith('CLAUDE_') || key.startsWith('SSH_MCP_')) {
      delete env[key];
    }
  }
  return { ...env, ...extra };
}

export function homeEnv(root, extra = {}) {
  const home = join(root, 'home');
  return {
    env: baseEnv({ HOME: home, USERPROFILE: home, ...extra }),
    home,
    stateDir: join(home, '.ssh-mcp-agent', 'service'),
  };
}

export async function makeRoot(prefix) {
  return mkdtemp(join(tmpdir(), `ssh-mcp-${prefix}-`));
}

export async function removeRoot(root) {
  const child = relative(tmpdir(), root);
  if (!(child && !isAbsolute(child) && !child.startsWith('..'))) {
    throw new Error(`refusing to remove ${root}`);
  }
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

export async function exists(path) {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

export async function writeSshConfig(root, connections) {
  const ssh = connections ?? {
    conn: { host: '127.0.0.1', port: 1, username: 'tester', password: 'fixture-only' },
  };
  const path = join(root, 'ssh.json');
  await writeFile(path, JSON.stringify(ssh));
  return path;
}

export async function writeProfile(root, fileName = '.ssh-mcp-workspace.json', overrides = {}) {
  const named = /^\.ssh-mcp-workspace\.(.+)\.json$/.exec(fileName);
  const profile = {
    workspaceId: 'ws-main',
    connectionName: 'conn',
    sshConfigFile: './ssh.json',
    remoteRoot: '/work',
    remoteStateDir: '/state',
    localStateDir: './state',
    ...(named && !('bindingName' in overrides) ? { bindingName: named[1] } : {}),
    ...overrides,
  };
  const path = join(root, fileName);
  await writeFile(path, JSON.stringify(profile));
  return path;
}

export async function offlineTask(profilePath, options = {}) {
  const config = await loadWorkspaceConfig(profilePath);
  const jobId = options.jobId ?? `job-test-${++taskCounter}`;
  const tasks = new TaskService({
    async call(action, data) {
      if (action === 'task_register') return { jobId, state: 'prepared' };
      if (action === 'task_start') return { jobId: data.jobId, state: 'running' };
      throw new Error(`unexpected remote call in fixture: ${action}`);
    },
  }, config.localStateDir, config.identity);
  return tasks.start({
    sessionId: options.sessionId ?? 'session-own',
    command: options.command ?? 'npm test',
    cwd: options.cwd ?? '/work',
    ...(options.env ? { env: options.env } : {}),
  });
}

export async function writeInbox(stateDir, profilePath, options = {}) {
  const config = await loadWorkspaceConfig(profilePath);
  const bindingName = options.bindingName ?? config.bindingName;
  const registration = createTaskObservationRegistration({
    profilePath,
    workspaceId: options.workspaceId ?? config.workspaceId,
    ...(bindingName ? { bindingName } : {}),
    sessionId: options.sessionId ?? 'session-own',
    jobId: options.jobId ?? `job-inbox-${++taskCounter}`,
    intent: options.intent ?? 'remote build',
    createdAt: options.createdAt ?? new Date().toISOString(),
  });
  return writeTaskObservationRegistration(registration, { stateDir });
}

export async function writeEvent(stateDir, profilePath, options = {}) {
  const config = await loadWorkspaceConfig(profilePath);
  const jobId = options.jobId ?? `job-event-${++taskCounter}`;
  const state = options.state ?? 'exited';
  const completedAt = options.completedAt ?? new Date().toISOString();
  const createdAt = options.createdAt ?? new Date(Date.parse(completedAt) - 1000).toISOString();
  const eventId = options.eventId ?? createHash('sha256')
    .update(JSON.stringify([config.identity, jobId, state, completedAt]))
    .digest('hex');
  const bindingName = options.bindingName ?? config.bindingName;
  const event = createCompletionEvent({
    eventId,
    jobId,
    workspaceId: options.workspaceId ?? config.workspaceId,
    ...(bindingName ? { bindingName } : {}),
    profilePath,
    sessionId: options.sessionId ?? 'session-own',
    intent: options.intent ?? 'remote tests',
    commandPreview: options.commandPreview ?? 'npm test',
    state,
    ...(options.exitCode !== undefined ? { exitCode: options.exitCode } : {}),
    ...(options.reason !== undefined ? { reason: options.reason } : {}),
    createdAt,
    completedAt,
    ...(options.delivery ? { delivery: options.delivery } : {}),
  });
  const written = await writeCompletionEvent(event, { stateDir });
  return written.event;
}

export function runHook(subcommand, { input, rawInput, env, cwd, entry = hookEntry, timeoutMs = 20000 } = {}) {
  const started = Date.now();
  const run = spawnSync(process.execPath, [entry, subcommand], {
    cwd: cwd ?? repoRoot,
    input: rawInput ?? (input === undefined ? '' : JSON.stringify(input)),
    encoding: 'utf8',
    timeout: timeoutMs,
    env,
    windowsHide: true,
  });
  run.elapsedMs = Date.now() - started;
  return run;
}

export function parseHookOutput(run, label = 'hook') {
  assert.equal(run.status, 0, `${label}: status=${run.status}\nstdout=${run.stdout}\nstderr=${run.stderr}`);
  const text = run.stdout.trim();
  if (!text) return {};
  const line = text.split('\n').at(-1).trim();
  try {
    return JSON.parse(line);
  } catch (error) {
    throw new Error(`${label}: invalid JSON stdout: ${run.stdout}\n${error}`);
  }
}

export function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code !== 'ESRCH';
  }
}

export async function waitUntil(check, timeoutMs = 5000, delayMs = 50) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) return;
    if (Date.now() > deadline) throw new Error('waitUntil timed out');
    await new Promise(resolve => setTimeout(resolve, delayMs));
  }
}

export async function stopService(stateDir) {
  try {
    await stopWaitService({ stateDir, force: true, waitTimeoutMs: 5000 });
  } catch {
    // Tests clean up best-effort; the final process check reports leftovers.
  }
}

export function countServiceHosts(stateDir) {
  if (process.platform === 'win32') {
    const script = "@(Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -and $_.CommandLine.Contains($env:SSH_MCP_SERVICE_HOST_MATCH) }).Count";
    const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      env: { ...process.env, SSH_MCP_SERVICE_HOST_MATCH: stateDir },
      encoding: 'utf8',
      timeout: 10000,
      windowsHide: true,
    });
    if (result.status !== 0) throw new Error(`powershell failed: ${result.stdout}\n${result.stderr}`);
    return Number(result.stdout.trim());
  }
  const result = spawnSync('ps', ['-eo', 'args='], { encoding: 'utf8', timeout: 5000 });
  if (result.status !== 0) return -1;
  return result.stdout.split('\n').filter(line => line.includes('service-host.js') && line.includes(stateDir)).length;
}

export async function waitNoServiceHosts(stateDir, timeoutMs = 5000) {
  await waitUntil(() => countServiceHosts(stateDir) === 0, timeoutMs);
}
