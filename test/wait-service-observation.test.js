import { it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { WaitService } from '../build/services/wait-service-server.js';
import { connectWaitService } from '../build/services/wait-service-client.js';
import { WaitServiceError } from '../build/services/wait-service-common.js';
import {
  createTaskObservationRegistration,
  taskObservationRegistrationId,
  writeTaskObservationRegistration,
  readTaskObservations,
} from '../build/services/wait-service-inbox.js';
import {
  createCompletionEvent,
  getCompletionEvent,
  readCompletionEvents,
  writeCompletionEvent,
} from '../build/services/wait-service-events.js';
import { loadWorkspaceConfig, identityStateDirectory } from '../build/config/workspace.js';
import { TaskService } from '../build/services/task-service.js';

const pluginEntry = fileURLToPath(new URL('../build/core/plugin-workspace-server.js', import.meta.url));
const remoteClientUrl = new URL('../build/services/remote-agent-client.js', import.meta.url).href;

const realDelay = ms => new Promise(resolveDelay => setTimeout(resolveDelay, ms));

async function waitUntil(check, timeoutMs = 4000, intervalMs = 10) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) return;
    if (Date.now() > deadline) throw new Error('waitUntil timed out');
    await realDelay(intervalMs);
  }
}

async function withRoot(name, run) {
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

async function writeWorkspace(root, overrides = {}) {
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

function fakeRemote() {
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
      if (action === 'ack') {
        return { acknowledged: true, jobId: request.jobId };
      }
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

async function startLocalTask(profilePath, remote, overrides = {}) {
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

function runtimeFactory(remote) {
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

function observationOptions(createRuntime, overrides = {}) {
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

function registrationFor(profilePath, record, overrides = {}) {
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

async function connectClient(stateDir, options = {}) {
  return connectWaitService({ stateDir, clientType: 'cli', connectTimeoutMs: 1000, requestTimeoutMs: 2000, ...options });
}

it('observes an inbox registration to a terminal state, writes one completion event and clears the inbox', async () => {
  await withRoot('terminal', async ({ root }) => {
    const profilePath = await writeWorkspace(root);
    const remote = fakeRemote();
    const { tasks, record, config } = await startLocalTask(profilePath, remote, { request: { command: 'npm test -- --runInBand' } });
    const completedAtSeconds = Date.parse(record.createdAt) / 1000 + 5;
    remote.setTask(record.jobId, { state: 'running' });
    const registration = registrationFor(profilePath, record, { intent: 'run unit tests' });
    const stateDir = join(root, 'service');
    await writeTaskObservationRegistration(registration, { stateDir, env: {} });
    const { createRuntime, tracker } = runtimeFactory(remote);
    const service = new WaitService({
      stateDir,
      idleTimeoutMs: 60000,
      heartbeatIntervalMs: 60000,
      processStartTime: 'test:obs',
      observation: observationOptions(createRuntime),
    });
    const clients = [];
    try {
      await service.start();
      const client = await connectClient(stateDir);
      clients.push(client);
      await waitUntil(async () => {
        const listed = await client.list();
        return listed.tasks.length === 1 && listed.tasks[0].state === 'running';
      });
      const runningTask = (await client.list()).tasks[0];
      assert.equal(runningTask.jobId, record.jobId);
      assert.equal(runningTask.workspaceId, 'ws-obs');
      assert.equal(runningTask.binding, 'alpha');
      assert.equal(runningTask.sessionId, 'sess-1');
      assert.equal(runningTask.intent, 'run unit tests');
      assert.equal(runningTask.connection, 'available');
      assert.equal(typeof runningTask.lastContactAt, 'string');
      assert.equal(runningTask.createdAt, record.createdAt);
      assert.equal(runningTask.eventId, null);
      assert.equal(runningTask.deliveryStatus, null);
      const runningStatus = await client.status();
      assert.equal(runningStatus.observedTasks, 1);
      assert.equal(runningStatus.activeTasks, 1);
      assert.equal(runningStatus.pendingEvents, 0);
      assert.equal(runningStatus.issueCount, 0);
      assert.equal(runningStatus.connectionUnavailable, 0);
      assert.equal(runningStatus.draining, false);
      assert.equal('lastError' in runningStatus, false);
      assert.equal(JSON.stringify(runningStatus).includes('SECRET_ENV'), false);

      // The remote clock is 1.63 s behind the local task record.
      remote.complete(record.jobId, { state: 'exited', exitCode: 0,
        createdAt: completedAtSeconds - 6.63, startedAt: completedAtSeconds - 6, completedAt: completedAtSeconds });
      const expectedEventId = createHash('sha256')
        .update(JSON.stringify([config.identity, record.jobId, 'exited', completedAtSeconds]))
        .digest('hex');
      await waitUntil(async () => (await readCompletionEvents({ stateDir, env: {} })).events.length === 1);
      assert.deepEqual(await readdir(join(stateDir, 'inbox')), []);
      const stored = await getCompletionEvent(expectedEventId, { stateDir, env: {} });
      assert.ok(stored, 'eventId follows TaskService.status derivation with the binding identity');
      assert.equal(stored.workspaceId, 'ws-obs');
      assert.equal(stored.bindingName, 'alpha');
      assert.equal(stored.sessionId, 'sess-1');
      assert.equal(stored.intent, 'run unit tests');
      assert.equal(stored.commandPreview, 'npm test -- --runInBand');
      assert.equal(stored.profilePath, profilePath);
      assert.equal(stored.state, 'exited');
      assert.equal(stored.exitCode, 0);
      assert.equal(stored.durationMs, 6630);
      assert.equal(stored.createdAt, record.createdAt);
      assert.equal(stored.completedAt, new Date(completedAtSeconds * 1000).toISOString());
      assert.deepEqual(stored.delivery, { status: 'pending', attempts: 0 });
      assert.equal(JSON.stringify(stored).includes('SECRET_ENV'), false);
      assert.equal(JSON.stringify(stored).includes('must-not-leak'), false);
      const completion = JSON.parse(await readFile(
        join(identityStateDirectory(config.localStateDir, config.identity), 'tasks', record.jobId, 'completion.json'), 'utf8'));
      assert.equal(completion.eventId, expectedEventId);

      await waitUntil(async () => {
        const status = await client.status();
        return status.observedTasks === 0 && status.activeTasks === 0 && status.pendingEvents === 1;
      });
      const finalStatus = await client.status();
      assert.equal(finalStatus.issueCount, 0);
      const scoped = await client.list({ workspaceId: 'ws-obs', binding: 'alpha', sessionId: 'sess-1' });
      assert.deepEqual(scoped.tasks, []);
      assert.equal(scoped.events.length, 1);
      assert.equal(scoped.events[0].eventId, expectedEventId);
      assert.equal(scoped.events[0].jobId, record.jobId);
      assert.equal(scoped.events[0].intent, 'run unit tests');
      assert.equal(scoped.events[0].binding, 'alpha');
      assert.equal(scoped.events[0].delivery.status, 'pending');
      assert.equal(scoped.events[0].profilePath, undefined);
      assert.deepEqual((await client.list({ sessionId: 'sess-other' })).events, []);
      assert.deepEqual((await client.list({ workspaceId: 'ws-other' })).events, []);
      assert.deepEqual((await client.list({ binding: 'other' })).events, []);
      assert.deepEqual(await tasks.pending('sess-1').then(list => list.map(item => item.jobId)), [record.jobId]);
    } finally {
      await service.stop({ force: true }).catch(() => {});
    }
    assert.equal(tracker.closed, 1, 'cached isolated runtime closes when the service stops');
  });
});

it('accepts validated, authorized and idempotent IPC registerTask calls and starts observation', async () => {
  await withRoot('ipc', async ({ root }) => {
    const profilePath = await writeWorkspace(root);
    const remote = fakeRemote();
    const { record } = await startLocalTask(profilePath, remote);
    remote.setTask(record.jobId, { state: 'running' });
    const second = await startLocalTask(profilePath, remote, { request: { command: 'echo two' } });
    remote.setTask(second.record.jobId, { state: 'running' });
    const stateDir = join(root, 'service');
    const { createRuntime } = runtimeFactory(remote);
    const authorized = [];
    const service = new WaitService({
      stateDir,
      idleTimeoutMs: 60000,
      heartbeatIntervalMs: 60000,
      processStartTime: 'test:obs-ipc',
      authorizeScope: (hello, scope, method) => {
        authorized.push({ clientType: hello.clientType, scope, method });
        if (scope.sessionId === 'sess-denied') throw new WaitServiceError('SERVICE_FORBIDDEN', 'scope denied');
      },
      observation: observationOptions(createRuntime),
    });
    const clients = [];
    try {
      await service.start();
      const mcp = await connectClient(stateDir, { clientType: 'mcp' });
      clients.push(mcp);
      const registration = registrationFor(profilePath, record, { intent: 'ipc task' });
      const first = await mcp.registerTask(registration);
      assert.equal(first.registered, true);
      assert.equal(first.registrationId, registration.registrationId);
      assert.equal(first.jobId, record.jobId);
      assert.equal(first.workspaceId, 'ws-obs');
      assert.equal(first.binding, 'alpha');
      assert.equal(first.sessionId, 'sess-1');
      assert.equal(first.status, 'observing');
      assert.equal(first.observing, true);
      assert.deepEqual(await readdir(join(stateDir, 'inbox')), [`${registration.registrationId}.json`]);
      const mcpScope = { workspaceId: 'ws-obs', binding: 'alpha', sessionId: 'sess-1' };
      await waitUntil(async () => (await mcp.list(mcpScope)).tasks.some(task => task.jobId === record.jobId && task.state === 'running'));

      const duplicate = await mcp.registerTask(registration);
      assert.equal(duplicate.registered, true);
      assert.equal(duplicate.status, 'already-observing');
      assert.equal(duplicate.observing, true);
      assert.deepEqual(await readdir(join(stateDir, 'inbox')), [`${registration.registrationId}.json`]);
      assert.equal((await mcp.list(mcpScope)).tasks.filter(task => task.jobId === record.jobId).length, 1);

      await assert.rejects(
        mcp.request('registerTask', { ...registration, unexpected: true }),
        error => error.code === 'SERVICE_INVALID_PARAMS',
      );
      await assert.rejects(
        mcp.request('registerTask', { ...registration, registrationId: '0'.repeat(64) }),
        error => error.code === 'SERVICE_INVALID_PARAMS',
      );
      await assert.rejects(
        mcp.request('registerTask', { ...registration, profilePath: 'relative.json' }),
        error => error.code === 'SERVICE_INVALID_PARAMS',
      );
      const denied = registrationFor(profilePath, second.record, { sessionId: 'sess-denied', intent: 'denied' });
      await assert.rejects(mcp.registerTask(denied), error => error.code === 'SERVICE_FORBIDDEN');

      const extension = await connectClient(stateDir, { clientType: 'extension' });
      clients.push(extension);
      await assert.rejects(extension.registerTask(registration), error => error.code === 'SERVICE_FORBIDDEN');

      const cli = await connectClient(stateDir, { clientType: 'cli' });
      clients.push(cli);
      const viaCli = await cli.registerTask(registrationFor(profilePath, second.record, { intent: 'cli task' }));
      assert.equal(viaCli.registered, true);
      assert.equal(viaCli.status, 'observing');
      assert.ok(authorized.some(entry => entry.method === 'registerTask' && entry.clientType === 'mcp'));
      assert.ok(authorized.some(entry => entry.method === 'registerTask' && entry.clientType === 'cli'));

      const completedA = Date.parse(record.createdAt) / 1000 + 2;
      const completedB = Date.parse(second.record.createdAt) / 1000 + 2;
      remote.complete(record.jobId, { completedAt: completedA });
      remote.complete(second.record.jobId, { completedAt: completedB });
      await waitUntil(async () => (await readCompletionEvents({ stateDir, env: {} })).events.length === 2);
      assert.deepEqual(await readdir(join(stateDir, 'inbox')), []);
      const events = (await readCompletionEvents({ stateDir, env: {} })).events;
      assert.equal(events.filter(event => event.jobId === record.jobId).length, 1);
      const single = await mcp.registerTask(registration);
      assert.equal(single.registered, true);
      assert.equal(single.observing, false);
      assert.ok(['existing-event', 'acknowledged'].includes(single.status), single.status);
      await waitUntil(async () => (await readdir(join(stateDir, 'inbox'))).length === 0);
      assert.equal((await readCompletionEvents({ stateDir, env: {} })).events.length, 2);
      assert.equal(taskObservationRegistrationId('ws-obs', record.jobId), registration.registrationId);
    } finally {
      await service.stop({ force: true }).catch(() => {});
    }
  });
});

it('suppresses wake events when a task was already acknowledged and confirms events after a later ack', async () => {
  await withRoot('ack', async ({ root }) => {
    const profilePath = await writeWorkspace(root);
    const remote = fakeRemote();
    const first = await startLocalTask(profilePath, remote);
    const completedFirst = Date.parse(first.record.createdAt) / 1000 + 2;
    remote.complete(first.record.jobId, { completedAt: completedFirst });
    await first.tasks.acknowledge(first.record.jobId, 'sess-1');
    const callsBeforeStart = remote.calls.length;

    const second = await startLocalTask(profilePath, remote, { request: { command: 'echo second' } });
    remote.setTask(second.record.jobId, { state: 'running' });

    const stateDir = join(root, 'service');
    const firstRegistration = registrationFor(profilePath, first.record, { intent: 'already acked' });
    const secondRegistration = registrationFor(profilePath, second.record, { intent: 'later acked' });
    await writeTaskObservationRegistration(firstRegistration, { stateDir, env: {} });
    await writeTaskObservationRegistration(secondRegistration, { stateDir, env: {} });
    const { createRuntime } = runtimeFactory(remote);
    const service = new WaitService({
      stateDir,
      idleTimeoutMs: 60000,
      heartbeatIntervalMs: 60000,
      processStartTime: 'test:obs-ack',
      observation: observationOptions(createRuntime),
    });
    const clients = [];
    try {
      await service.start();
      const client = await connectClient(stateDir);
      clients.push(client);
      await waitUntil(async () => {
        const inbox = await readdir(join(stateDir, 'inbox'));
        const events = await readCompletionEvents({ stateDir, env: {} });
        return inbox.length === 1 && inbox[0] === `${secondRegistration.registrationId}.json` && events.events.length === 0;
      });
      const afterStartCalls = remote.calls.slice(callsBeforeStart)
        .filter(call => call.request?.jobId === first.record.jobId);
      assert.deepEqual(afterStartCalls, [], 'pre-acked task needs no remote status polling');
      await waitUntil(async () => (await client.list()).tasks.some(task => task.jobId === second.record.jobId && task.state === 'running'));

      const completedSecond = Date.parse(second.record.createdAt) / 1000 + 3;
      remote.complete(second.record.jobId, { completedAt: completedSecond });
      await waitUntil(async () => (await readCompletionEvents({ stateDir, env: {} })).events.length === 1);
      assert.deepEqual(await readdir(join(stateDir, 'inbox')), []);
      await waitUntil(async () => (await client.status()).pendingEvents === 1);
      const pendingStatus = await client.status();
      assert.equal(pendingStatus.pendingEvents, 1);
      const pendingList = await client.list({ sessionId: 'sess-1' });
      assert.equal(pendingList.events.length, 1);
      assert.equal(pendingList.events[0].delivery.status, 'pending');

      await second.tasks.acknowledge(second.record.jobId, 'sess-1');
      const confirmedList = await client.list({ sessionId: 'sess-1' });
      assert.equal(confirmedList.events.length, 1);
      assert.equal(confirmedList.events[0].delivery.status, 'confirmed');
      const confirmedEvent = await getCompletionEvent(confirmedList.events[0].eventId, { stateDir, env: {} });
      assert.equal(confirmedEvent.delivery.status, 'confirmed');
      await waitUntil(async () => (await client.status()).pendingEvents === 0);
      const confirmedStatus = await client.status();
      assert.equal(confirmedStatus.observedTasks, 0);
      assert.equal(confirmedStatus.activeTasks, 0);
      assert.equal(confirmedStatus.pendingEvents, 0);
      assert.deepEqual((await client.list({ sessionId: 'sess-other' })).events, []);
    } finally {
      await service.stop({ force: true }).catch(() => {});
    }
  });
});
