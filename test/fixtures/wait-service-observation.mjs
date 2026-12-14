import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { connectWaitService } from '../../build/services/wait-service-client.js';
import { createTaskObservationRegistration } from '../../build/services/wait-service-inbox.js';
import { loadWorkspaceConfig } from '../../build/config/workspace.js';
import { TaskService } from '../../build/services/task-service.js';

export const pluginEntry = fileURLToPath(new URL('../../build/core/plugin-workspace-server.js', import.meta.url));
const remoteClientUrl = new URL('../../build/services/remote-agent-client.js', import.meta.url).href;

export const realDelay = ms => new Promise(resolveDelay => setTimeout(resolveDelay, ms));

export async function waitUntil(check, timeoutMs = 4000, intervalMs = 10) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) return;
    if (Date.now() > deadline) throw new Error('waitUntil timed out');
    await realDelay(intervalMs);
  }
}

export async function withRoot(name, run) {
  const root = await mkdtemp(join(tmpdir(), `ssh-mcp-obs-${name}-`));
  const clients = [];
  try {
    await run({ root, clients });
  } finally {
    for (const client of clients.reverse()) await client.close().catch(() => {});
    const child = relative(tmpdir(), root);
    assert.ok(child && !isAbsolute(child) && !child.startsWith('..'));
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(() => {});
  }
}

export async function writeWorkspace(root, overrides = {}) {
  await writeFile(join(root, 'ssh.json'), JSON.stringify({
    conn: { host: '127.0.0.1', port: 1, username: 'tester', password: 'fixture-only' },
  }));
  const profilePath = join(root, overrides.fileName ?? '.ssh-mcp-workspace.alpha.json');
  const profile = {
    workspaceId: 'ws-obs',
    bindingName: 'alpha',
    connectionName: 'conn',
    sshConfigFile: './ssh.json',
    remoteRoot: '/work',
    remoteStateDir: '/state',
    localStateDir: './state',
    ...overrides.profile,
  };
  await writeFile(profilePath, JSON.stringify(profile));
  return profilePath;
}

export function fakeRemote() {
  const tasks = new Map();
  const calls = [];
  let nextJob = 1;
  const api = {
    tasks,
    calls,
    setTask(jobId, fields) {
      tasks.set(jobId, { ...(tasks.get(jobId) ?? {}), jobId, ...fields });
    },
    complete(jobId, fields = {}) {
      const task = tasks.get(jobId);
      task.state = fields.state ?? 'exited';
      if (fields.state !== 'cancelled' && !('exitCode' in fields)) task.exitCode = 0;
      task.completedAt = fields.completedAt ?? Date.now() / 1000;
      task.error = undefined;
      Object.assign(task, fields);
    },
    fail(jobId, error) {
      tasks.get(jobId).error = error;
    },
    clearError(jobId) {
      tasks.get(jobId).error = undefined;
    },
    actions() {
      return calls.map(call => call.action);
    },
    async call(action, request) {
      calls.push({ action, request: JSON.parse(JSON.stringify(request)) });
      if (action === 'maintenance') return {};
      if (action === 'task_register') {
        const jobId = 'job-' + (nextJob++);
        tasks.set(jobId, { jobId, state: 'prepared' });
        return { jobId, state: 'prepared' };
      }
      if (action === 'task_start') {
        const task = tasks.get(request.jobId);
        if (task) task.state = 'running';
        return { jobId: request.jobId, state: 'starting' };
      }
      if (action === 'status') {
        const task = tasks.get(request.jobId);
        if (!task) throw Object.assign(new Error('No local or remote registration'), { code: 'JOB_NOT_FOUND' });
        if (task.error) throw task.error;
        const { error: _error, ...rest } = task;
        return { jobId: request.jobId, ...rest };
      }
      if (action === 'ack') return { acknowledged: true, jobId: request.jobId };
      if (action === 'cancel') {
        const task = tasks.get(request.jobId);
        if (task) {
          task.state = 'cancelled';
          task.completedAt = Date.now() / 1000;
        }
        return { jobId: request.jobId, ...task };
      }
      throw new Error('Unexpected remote action: ' + action);
    },
  };
  return api;
}

export async function startLocalTask(profilePath, remote, overrides = {}) {
  const config = await loadWorkspaceConfig(profilePath);
  const tasks = new TaskService({ call: (action, request) => remote.call(action, request) },
    config.localStateDir, config.identity);
  const record = await tasks.start({
    sessionId: overrides.sessionId ?? 'sess-1',
    command: overrides.command ?? 'npm test',
    cwd: '/work',
    env: overrides.env ?? { SECRET_ENV: 'must-not-leak' },
    ...overrides.request,
  });
  return { config, tasks, record };
}

export function runtimeFactory(remote) {
  const tracker = { created: [], closed: 0 };
  const createRuntime = async profilePath => {
    tracker.created.push(profilePath);
    const config = await loadWorkspaceConfig(profilePath);
    const tasks = new TaskService({ call: (action, request) => remote.call(action, request) },
      config.localStateDir, config.identity);
    return { config, tasks, close() { tracker.closed++; } };
  };
  return { createRuntime, tracker };
}

export function observationOptions(createRuntime, overrides = {}) {
  return {
    pollIntervalMs: 10,
    inboxScanIntervalMs: 15,
    retryBaseMs: 15,
    retryMaxMs: 60,
    deliveryWindowMs: 60_000,
    createRuntime,
    ...overrides,
  };
}

export function registrationFor(profilePath, record, overrides = {}) {
  return createTaskObservationRegistration({
    profilePath,
    workspaceId: overrides.workspaceId ?? 'ws-obs',
    bindingName: overrides.bindingName === undefined ? 'alpha' : overrides.bindingName,
    sessionId: overrides.sessionId ?? record.sessionId,
    jobId: record.jobId,
    intent: overrides.intent ?? 'run tests',
    createdAt: record.createdAt,
  });
}

export function connectClient(stateDir, options = {}) {
  return connectWaitService({ stateDir, clientType: 'cli', connectTimeoutMs: 1000, requestTimeoutMs: 2000, ...options });
}

export function baseEnv(extra = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('ZCODE_') || key.startsWith('CLAUDE_') || key.startsWith('SSH_MCP_')) delete env[key];
  }
  return { ...env, ...extra };
}

export function taskFakePreload({ logFile } = {}) {
  return `import { appendFile } from 'node:fs/promises';
import { RemoteAgentClient } from ${JSON.stringify(remoteClientUrl)};
let nextJob = 1;
RemoteAgentClient.prototype.call = async function (action, request) {
  ${logFile ? `if (action !== 'maintenance') await appendFile(${JSON.stringify(logFile)}, JSON.stringify({ action, request }) + '\\n');` : ''}
  if (action === 'maintenance') return {};
  if (action === 'task_register') return { jobId: 'job-' + (nextJob++), state: 'prepared' };
  if (action === 'task_start') return { jobId: request.jobId, state: 'starting' };
  if (action === 'status') return { jobId: request.jobId, state: 'running' };
  if (action === 'output') return { jobId: request.jobId, state: 'running', terminal: false,
    stdout: { data: '', nextOffset: 0, hasMore: false }, stderr: { data: '', nextOffset: 0, hasMore: false } };
  if (action === 'ack') return { jobId: request.jobId, acknowledged: true };
  if (action === 'cancel') return { jobId: request.jobId, state: 'cancelled' };
  throw new Error('Unexpected remote action: ' + action);
};`;
}

export async function connectPluginClient(root, stateDir, preload, clients) {
  const client = new Client({ name: 'obs-contract-test', version: '1' });
  clients.push(client);
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: ['--import', pathToFileURL(preload).href, pluginEntry],
    cwd: root,
    stderr: 'pipe',
    env: baseEnv({
      HOME: join(root, 'home'),
      USERPROFILE: join(root, 'home'),
      SSH_MCP_SERVICE_STATE_DIR: stateDir,
    }),
  }));
  return client;
}

export function parseToolResult(reply) {
  assert.ok(reply.content?.[0]?.text, 'tool result has text content');
  return JSON.parse(reply.content[0].text);
}
