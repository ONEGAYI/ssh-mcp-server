import { it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { createServer } from 'node:net';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { WaitService } from '../build/services/wait-service-server.js';
import { connectWaitService } from '../build/services/wait-service-client.js';
import {
  ensureWaitService,
  getWaitServiceStatus,
  listWaitService,
  reapWaitService,
  stopWaitService,
} from '../build/services/wait-service-admin.js';
import {
  cleanupStaleStartLock,
  probeWaitServiceEndpoint,
  queryProcessStartTime,
  waitServicePaths,
} from '../build/services/wait-service-common.js';
import {
  createTaskObservationRegistration,
  readTaskObservations,
  writeTaskObservationRegistration,
} from '../build/services/wait-service-inbox.js';
import {
  createCompletionEvent,
  getCompletionEvent,
  readCompletionEvents,
  writeCompletionEvent,
} from '../build/services/wait-service-events.js';
import { loadWorkspaceConfig, identityStateDirectory } from '../build/config/workspace.js';
import { TaskService } from '../build/services/task-service.js';
import { RemoteAgentError } from '../build/services/remote-agent-client.js';
import { FileService } from '../build/services/file-service.js';
import { TransferService } from '../build/services/transfer-service.js';
import { MaintenanceService } from '../build/services/maintenance.js';
import {
  createTransferServiceRegistration,
  readTransferServiceRegistrations,
  writeTransferServiceRegistration,
} from '../build/services/wait-service-transfer-registry.js';
import { transferDriverEndpoint, transferDriverRunning } from '../build/services/transfer-driver.js';
import { ExtensionWakeEngine } from '../build/extension/engine.js';
import {
  createFakeTransferRemote,
  readRemoteAudit,
} from './fixtures/fake-transfer-remote.mjs';
import {
  fakeRemote,
  observationOptions,
  realDelay,
  registrationFor,
  runtimeFactory,
  startLocalTask,
  waitUntil,
  withRoot,
  writeWorkspace,
} from './fixtures/wait-service-observation.mjs';

const packageJson = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
const pluginEntry = fileURLToPath(new URL('../build/core/plugin-workspace-server.js', import.meta.url));
const jobCli = fileURLToPath(new URL('../build/cli/job.js', import.meta.url));
const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const windows = process.platform === 'win32';

function fakeClock(start = Date.parse('2026-12-15T00:00:00.000Z')) {
  let now = start;
  let nextId = 1;
  const timers = new Map();
  return {
    now: () => now,
    setTimeout(callback, ms) {
      const id = nextId++;
      timers.set(id, { at: now + Math.max(0, ms), callback });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    advance(ms) {
      now += ms;
      for (;;) {
        let due;
        for (const [id, timer] of timers) {
          if (timer.at <= now && (!due || timer.at < due.timer.at)) due = { id, timer };
        }
        if (!due) break;
        timers.delete(due.id);
        due.timer.callback();
      }
    },
    pending: () => timers.size,
  };
}

function baseEnv(extra = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('ZCODE_') || key.startsWith('CLAUDE_') || key.startsWith('SSH_MCP_')) delete env[key];
  }
  return { ...env, ...extra };
}

async function eventIdFor(jobId, state = 'exited', completedAt = '2026-12-15T00:00:00.000Z') {
  return createHash('sha256').update(JSON.stringify(['ws-obs', jobId, state, completedAt])).digest('hex');
}

function makeEvent(profilePath, jobId, overrides = {}) {
  return createCompletionEvent({
    eventId: overrides.eventId ?? createHash('sha256').update(JSON.stringify(['ws-obs', jobId, 'exited', '2026-12-15T00:00:00.000Z'])).digest('hex'),
    jobId,
    workspaceId: 'ws-obs',
    bindingName: 'alpha',
    profilePath,
    sessionId: 'sess-1',
    intent: 'fixture task',
    commandPreview: 'echo fixture',
    state: 'exited',
    exitCode: 0,
    createdAt: '2026-12-14T23:59:59.000Z',
    completedAt: '2026-12-15T00:00:00.000Z',
    ...overrides,
  });
}

function countServiceHosts(stateDir) {
  if (windows) {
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

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code !== 'ESRCH';
  }
}

function runJob(args, env, timeoutMs = 15000) {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, [jobCli, ...args], {
      cwd: repoRoot,
      env,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill();
      rejectRun(new Error(`job CLI timed out: ${args.join(' ')}\n${stdout}\n${stderr}`));
    }, timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', error => { clearTimeout(timer); rejectRun(error); });
    child.on('close', status => { clearTimeout(timer); resolveRun({ status, stdout, stderr }); });
  });
}

function parseJsonRun(run, label) {
  assert.equal(run.status, 0, `${label} exited ${run.status}\nstdout=${run.stdout}\nstderr=${run.stderr}`);
  return JSON.parse(run.stdout.trim().split('\n').at(-1));
}

// ---------------------------------------------------------------------------
// A. Read-only polling must not extend the idle lease.
// ---------------------------------------------------------------------------

it('A: keeps read-only status/list/extension polling from extending the idle lease and preserves the ledger', async () => {
  await withRoot('a-idle-poll', async ({ root }) => {
    const profilePath = join(root, '.ssh-mcp-workspace.alpha.json');
    const stateDir = join(root, 'service');
    const clock = fakeClock();
    const deferred = makeEvent(profilePath, 'job-deferred', {
      eventId: await eventIdFor('job-deferred'),
      completedAt: new Date(clock.now() - 60_000).toISOString(),
      createdAt: new Date(clock.now() - 61_000).toISOString(),
      delivery: { status: 'deferred', attempts: 2 },
    });
    await writeCompletionEvent(deferred, { stateDir, env: {} });

    const service = new WaitService({
      stateDir,
      clock,
      idleTimeoutMs: 1000,
      heartbeatIntervalMs: 60_000,
      processStartTime: 'test:a-idle-poll',
    });
    let polls = 0;
    let readOnlyCalls = 0;
    let closed = false;
    service.whenClosed.then(() => { closed = true; });
    const engine = new ExtensionWakeEngine({
      log: { info() {}, warn() {}, error() {} },
      sessions: { async sendToSession() { return { admission: 'accepted' }; } },
    }, {
      stateDir,
      mergeWindowMs: 5,
      pollIntervalMs: 5,
      reconnectBaseMs: 10,
      reconnectMaxMs: 20,
      connectTimeoutMs: 500,
      requestTimeoutMs: 1000,
      clientFactory: async () => {
        const client = await connectWaitService({ stateDir, clientType: 'extension', connectTimeoutMs: 500, requestTimeoutMs: 1000 });
        return {
          async listDeliverableEvents() {
            polls++;
            return client.listDeliverableEvents();
          },
          beginDelivery: input => client.beginDelivery(input),
          reportDelivery: input => client.reportDelivery(input),
          close: () => client.close(),
        };
      },
    });
    let cli;
    try {
      await service.start();
      cli = await connectWaitService({ stateDir, clientType: 'cli', connectTimeoutMs: 1000, requestTimeoutMs: 1000 });
      assert.equal((await cli.status()).pendingEvents, 0);
      await engine.start();
      for (let step = 0; step < 8 && !closed; step++) {
        clock.advance(200);
        await realDelay(35);
        try {
          await cli.status();
          await cli.list();
          readOnlyCalls += 2;
        } catch {
          // The service may finish exiting during the final step; the exit itself is asserted below.
        }
      }
      await Promise.race([
        service.whenClosed,
        realDelay(2000).then(() => { throw new Error('read-only polling kept the service alive past its idle window'); }),
      ]);
      assert.equal(closed, true);
      assert.ok(polls >= 3, `extension poll did not run (${polls})`);
      assert.ok(readOnlyCalls >= 2, `read-only IPC calls did not run (${readOnlyCalls})`);
    } finally {
      await engine.stop().catch(() => {});
      cli?.close();
      await service.stop({ force: true }).catch(() => {});
    }
    const preserved = (await readCompletionEvents({ stateDir, env: {} })).events;
    assert.equal(preserved.length, 1);
    assert.equal(preserved[0].eventId, deferred.eventId);
    assert.equal(preserved[0].delivery.status, 'deferred');
    await assert.rejects(stat(join(stateDir, 'service.json')), { code: 'ENOENT' });
  });
});

it('A: keeps pending events and active tasks blocking idle exit while read-only polls continue', async () => {
  await withRoot('a-pending-block', async ({ root }) => {
    const profilePath = join(root, '.ssh-mcp-workspace.alpha.json');
    const stateDir = join(root, 'service-pending');
    const clock = fakeClock();
    const completedAt = new Date(clock.now()).toISOString();
    const pending = makeEvent(profilePath, 'job-pending', {
      eventId: await eventIdFor('job-pending'),
      completedAt,
      createdAt: new Date(clock.now() - 1000).toISOString(),
    });
    await writeCompletionEvent(pending, { stateDir, env: {} });
    const service = new WaitService({
      stateDir,
      clock,
      idleTimeoutMs: 500,
      heartbeatIntervalMs: 60_000,
      deliveryWindowMs: 5000,
      processStartTime: 'test:a-pending-block',
    });
    let closed = false;
    service.whenClosed.then(() => { closed = true; });
    let client;
    try {
      await service.start();
      client = await connectWaitService({ stateDir, clientType: 'cli', connectTimeoutMs: 1000, requestTimeoutMs: 1000 });
      assert.equal((await client.status()).pendingEvents, 1);
      for (let step = 0; step < 3 && !closed; step++) {
        clock.advance(300);
        await realDelay(25);
        await client.status();
        await client.list();
      }
      assert.equal(closed, false, 'pending event must block idle exit past the idle window');
      clock.advance(5000);
      await waitUntil(async () => (await client.status()).pendingEvents === 0, 3000);
      await realDelay(30);
      assert.equal(closed, false, 'deferred event must not block its fresh idle window');
      clock.advance(501);
      await Promise.race([
        service.whenClosed,
        realDelay(2000).then(() => { throw new Error('service did not exit after pending event became deferred'); }),
      ]);
      assert.equal(closed, true);
    } finally {
      client?.close();
      await service.stop({ force: true }).catch(() => {});
    }
    const stored = await getCompletionEvent(pending.eventId, { stateDir, env: {} });
    assert.equal(stored.delivery.status, 'deferred');

    const activeDir = join(root, 'service-active');
    const activeClock = fakeClock();
    const workload = { observed: 1, active: 1, events: 0 };
    const activeService = new WaitService({
      stateDir: activeDir,
      clock: activeClock,
      idleTimeoutMs: 500,
      heartbeatIntervalMs: 60_000,
      processStartTime: 'test:a-active-block',
      workload: {
        observedTasks: () => workload.observed,
        activeTasks: () => workload.active,
        pendingEvents: () => workload.events,
      },
    });
    let activeClosed = false;
    activeService.whenClosed.then(() => { activeClosed = true; });
    let activeClient;
    try {
      await activeService.start();
      activeClient = await connectWaitService({ stateDir: activeDir, clientType: 'cli', connectTimeoutMs: 1000, requestTimeoutMs: 1000 });
      for (let step = 0; step < 4 && !activeClosed; step++) {
        activeClock.advance(250);
        await realDelay(20);
        await activeClient.status();
        await activeClient.list();
      }
      assert.equal(activeClosed, false, 'active observed work must block idle exit');
      workload.observed = 0;
      workload.active = 0;
      activeService.notifyWorkChanged();
      activeClock.advance(501);
      await Promise.race([
        activeService.whenClosed,
        realDelay(2000).then(() => { throw new Error('service did not idle-exit after active work finished'); }),
      ]);
      assert.equal(activeClosed, true);
    } finally {
      activeClient?.close();
      await activeService.stop({ force: true }).catch(() => {});
    }
  });
});

// ---------------------------------------------------------------------------
// C. Server-side ownership validation, registerTask atomicity and scope checks.
// ---------------------------------------------------------------------------

async function connectPluginTool(root, stateDir) {
  const client = new Client({ name: 'review-fixes-plugin', version: '1' });
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [pluginEntry],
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

function parseToolReply(reply) {
  assert.ok(reply.content?.[0]?.text, 'tool result has text content');
  return JSON.parse(reply.content[0].text);
}

it('C: validates registerTask ownership/conflicts atomically and restores the original inbox after restart', async () => {
  await withRoot('c-register-atomic', async ({ root }) => {
    const profilePath = await writeWorkspace(root);
    const remote = fakeRemote();
    const { record } = await startLocalTask(profilePath, remote, {
      sessionId: 'sess-1',
      request: { command: 'sleep 60' },
    });
    remote.setTask(record.jobId, { state: 'running' });
    const stateDir = join(root, 'service');
    const { createRuntime } = runtimeFactory(remote);
    const service = new WaitService({
      stateDir,
      idleTimeoutMs: 60_000,
      heartbeatIntervalMs: 60_000,
      processStartTime: 'test:c-atomic-1',
      observation: observationOptions(createRuntime),
    });
    const registration = registrationFor(profilePath, record, { intent: 'original intent' });
    const inboxPath = join(stateDir, 'inbox', `${registration.registrationId}.json`);
    const clients = [];
    try {
      await service.start();
      const mcp = await connectWaitService({ stateDir, clientType: 'mcp', connectTimeoutMs: 1000, requestTimeoutMs: 2000 });
      clients.push(mcp);
      const accepted = await mcp.registerTask(registration);
      assert.equal(accepted.observing, true);
      assert.equal(JSON.parse(await readFile(inboxPath, 'utf8')).intent, 'original intent');

      // Same stable registration id with different content must be rejected
      // before touching the existing inbox registration.
      await assert.rejects(
        mcp.registerTask({ ...registration, intent: 'hijack intent' }),
        error => error.code === 'SERVICE_REGISTRATION_CONFLICT',
      );
      const afterConflict = JSON.parse(await readFile(inboxPath, 'utf8'));
      assert.equal(afterConflict.intent, 'original intent');
      assert.deepEqual(await readdir(join(stateDir, 'inbox')), [`${registration.registrationId}.json`]);
      const completeScope = { workspaceId: 'ws-obs', binding: 'alpha', sessionId: 'sess-1' };
      const listedAfterConflict = await mcp.list(completeScope);
      assert.equal(listedAfterConflict.tasks.length, 1);
      assert.equal(listedAfterConflict.tasks[0].intent, 'original intent');

      // Cross-session, wrong-binding, wrong-workspace, missing job and missing profile attempts all fail structurally without writing inbox.
      const mismatchCases = [
        [registrationFor(profilePath, record, { sessionId: 'sess-other', intent: 'cross session' }), 'TASK_SCOPE_MISMATCH'],
        [registrationFor(profilePath, record, { bindingName: 'beta', intent: 'wrong binding' }), 'TASK_SCOPE_MISMATCH'],
        [registrationFor(profilePath, record, { workspaceId: 'ws-other', intent: 'wrong workspace' }), 'TASK_SCOPE_MISMATCH'],
        [registrationFor(profilePath, { ...record, jobId: 'missing-job' }, { intent: 'missing job' }), 'JOB_NOT_FOUND'],
        [createTaskObservationRegistration({
          profilePath: join(root, 'missing-profile.json'), workspaceId: 'ws-obs', bindingName: 'alpha',
          sessionId: 'sess-1', jobId: 'job-missing-profile', intent: 'missing profile', createdAt: new Date().toISOString(),
        }), 'INVALID_CONFIG'],
      ];
      for (const [candidate, expectedCode] of mismatchCases) {
        await assert.rejects(mcp.registerTask(candidate), error => {
          assert.equal(error.code, expectedCode, `${candidate.intent}: ${error.code} ${error.message}`);
          return true;
        });
      }
      const inboxAfterRejects = (await readTaskObservations({ stateDir, env: {} }));
      assert.equal(inboxAfterRejects.registrations.length, 1);
      assert.equal(inboxAfterRejects.registrations[0].intent, 'original intent');
      assert.equal(JSON.parse(await readFile(inboxPath, 'utf8')).intent, 'original intent');
    } finally {
      for (const client of clients) client.close();
      await service.stop({ force: true }).catch(() => {});
    }

    // A conflicting attempt after a restart (before the observer rescans) must
    // still leave the durable registration alone; restart restores the original intent.
    const restarted = new WaitService({
      stateDir,
      idleTimeoutMs: 60_000,
      heartbeatIntervalMs: 60_000,
      processStartTime: 'test:c-atomic-2',
      observation: observationOptions(runtimeFactory(remote).createRuntime, { inboxScanIntervalMs: 1_000_000 }),
    });
    const restartClients = [];
    try {
      await restarted.start();
      const mcp = await connectWaitService({ stateDir, clientType: 'mcp', connectTimeoutMs: 1000, requestTimeoutMs: 2000 });
      restartClients.push(mcp);
      await assert.rejects(
        mcp.registerTask({ ...registration, intent: 'post-restart hijack' }),
        error => error.code === 'SERVICE_REGISTRATION_CONFLICT',
      );
      assert.equal(JSON.parse(await readFile(inboxPath, 'utf8')).intent, 'original intent');
      const cli = await connectWaitService({ stateDir, clientType: 'cli', connectTimeoutMs: 1000, requestTimeoutMs: 2000 });
      restartClients.push(cli);
      await waitUntil(async () => {
        const listed = await cli.list({ sessionId: 'sess-1' });
        return listed.tasks.some(task => task.jobId === record.jobId && task.intent === 'original intent');
      });
      const listed = await cli.list({ sessionId: 'sess-1' });
      assert.equal(listed.tasks.find(task => task.jobId === record.jobId).intent, 'original intent');
      assert.equal(JSON.stringify(listed).includes('hijack'), false);
    } finally {
      for (const client of restartClients) client.close();
      await restarted.stop({ force: true }).catch(() => {});
    }
  });
});

it('C: observer surfaces ownership-mismatched registrations as issues and emits no event', async () => {
  await withRoot('c-observer-ownership', async ({ root }) => {
    const profilePath = await writeWorkspace(root);
    const remote = fakeRemote();
    const first = await startLocalTask(profilePath, remote, { sessionId: 'sess-1', request: { command: 'echo first' } });
    const second = await startLocalTask(profilePath, remote, { sessionId: 'sess-1', request: { command: 'echo second' } });
    remote.complete(first.record.jobId, { completedAt: Date.parse(first.record.createdAt) / 1000 + 1 });
    remote.complete(second.record.jobId, { completedAt: Date.parse(second.record.createdAt) / 1000 + 1 });
    const stateDir = join(root, 'service');
    const sessionMismatch = createTaskObservationRegistration({
      profilePath, workspaceId: 'ws-obs', bindingName: 'alpha', sessionId: 'sess-other',
      jobId: first.record.jobId, intent: 'session mismatch', createdAt: first.record.createdAt,
    });
    const bindingMismatch = createTaskObservationRegistration({
      profilePath, workspaceId: 'ws-obs', bindingName: 'beta', sessionId: 'sess-1',
      jobId: second.record.jobId, intent: 'binding mismatch', createdAt: second.record.createdAt,
    });
    await writeTaskObservationRegistration(sessionMismatch, { stateDir, env: {} });
    await writeTaskObservationRegistration(bindingMismatch, { stateDir, env: {} });
    const callsBefore = remote.calls.length;
    const { createRuntime } = runtimeFactory(remote);
    const service = new WaitService({
      stateDir,
      idleTimeoutMs: 60_000,
      heartbeatIntervalMs: 60_000,
      processStartTime: 'test:c-observer-ownership',
      observation: observationOptions(createRuntime, { inboxScanIntervalMs: 10, retryBaseMs: 10, retryMaxMs: 30 }),
    });
    const clients = [];
    try {
      await service.start();
      const client = await connectWaitService({ stateDir, clientType: 'cli', connectTimeoutMs: 1000, requestTimeoutMs: 2000 });
      clients.push(client);
      await waitUntil(async () => {
        const status = await client.status();
        const codes = (status.issues ?? []).map(issue => issue.code);
        return codes.includes('TASK_SCOPE_MISMATCH') && codes.includes('REGISTRATION_SCOPE_MISMATCH');
      });
      const status = await client.status();
      assert.ok(status.issueCount >= 2);
      for (const clientType of ['mcp', 'hook']) {
        const limited = await connectWaitService({ stateDir, clientType });
        clients.push(limited);
        const summary = await limited.status();
        assert.ok(summary.issueCount >= 2);
        assert.equal(summary.issues, undefined);
        assert.doesNotMatch(JSON.stringify(summary), /sess-other|ws-obs/);
      }
      const listed = await client.list({ workspaceId: 'ws-obs', binding: 'alpha', sessionId: 'sess-1' });
      assert.deepEqual(listed.events, [], 'mismatched registrations never produce completion events');
      const allListed = await client.list();
      const mismatchedTask = allListed.tasks.find(task => task.jobId === second.record.jobId);
      assert.ok(mismatchedTask);
      assert.match(mismatchedTask.lastError, /binding|profile|registration/i);
      assert.ok(allListed.tasks.find(task => task.jobId === first.record.jobId)?.lastError);
      const newCalls = remote.calls.slice(callsBefore);
      assert.equal(newCalls.some(call => call.action === 'status'
        && (call.request?.jobId === first.record.jobId || call.request?.jobId === second.record.jobId)), false,
      'mismatched registrations must not poll remote task status');
      assert.equal((await readCompletionEvents({ stateDir, env: {} })).events.length, 0);
      assert.equal((await readdir(join(stateDir, 'inbox'))).length, 2);
    } finally {
      for (const client of clients) client.close();
      await service.stop({ force: true }).catch(() => {});
    }
  });
});

it('C: enforces delivery event/session ownership and rejects reports from another extension connection', async () => {
  await withRoot('c-delivery-ownership', async ({ root }) => {
    const profilePath = join(root, '.ssh-mcp-workspace.alpha.json');
    const stateDir = join(root, 'service');
    const clockStart = Date.now();
    const e1 = makeEvent(profilePath, 'job-e1', {
      eventId: await eventIdFor('job-e1'),
      sessionId: 'sess-1',
      completedAt: new Date(clockStart - 1000).toISOString(),
      createdAt: new Date(clockStart - 2000).toISOString(),
    });
    const e2 = makeEvent(profilePath, 'job-e2', {
      eventId: await eventIdFor('job-e2'),
      sessionId: 'sess-2',
      completedAt: new Date(clockStart - 1000).toISOString(),
      createdAt: new Date(clockStart - 2000).toISOString(),
    });
    await writeCompletionEvent(e1, { stateDir, env: {} });
    await writeCompletionEvent(e2, { stateDir, env: {} });
    const service = new WaitService({
      stateDir,
      idleTimeoutMs: 60_000,
      heartbeatIntervalMs: 60_000,
      processStartTime: 'test:c-delivery',
      deliveryWindowMs: 60_000,
      deliveryRetryBaseMs: 1000,
      deliveryRetryMaxMs: 4000,
    });
    const clients = [];
    try {
      await service.start();
      const a = await connectWaitService({ stateDir, clientType: 'extension', connectTimeoutMs: 1000, requestTimeoutMs: 2000 });
      const b = await connectWaitService({ stateDir, clientType: 'extension', connectTimeoutMs: 1000, requestTimeoutMs: 2000 });
      clients.push(a, b);
      await assert.rejects(
        a.beginDelivery({ sessionId: 'sess-1', requestId: 'req-cross', eventIds: [e2.eventId] }),
        error => error.code === 'EVENT_SESSION_MISMATCH',
      );
      const claimed = await a.beginDelivery({ sessionId: 'sess-1', requestId: 'req-own', eventIds: [e1.eventId] });
      assert.deepEqual(claimed.eventIds, [e1.eventId]);
      await assert.rejects(
        a.reportDelivery({ sessionId: 'sess-2', requestId: 'req-own', outcome: 'accepted' }),
        error => error.code === 'EVENT_SESSION_MISMATCH',
      );
      await assert.rejects(
        b.reportDelivery({ sessionId: 'sess-1', requestId: 'req-own', outcome: 'accepted' }),
        error => error.code === 'SERVICE_FORBIDDEN',
      );
      const reported = await a.reportDelivery({
        sessionId: 'sess-1', requestId: 'req-own', outcome: 'accepted', inputId: 'input-1',
      });
      assert.equal(reported.updated, 1);
      const stored = await getCompletionEvent(e1.eventId, { stateDir, env: {} });
      assert.equal(stored.delivery.status, 'delivered');
      assert.equal(stored.delivery.outcome, 'accepted');
    } finally {
      for (const client of clients) client.close();
      await service.stop({ force: true }).catch(() => {});
    }
  });
});

it('C: restricts mcp/hook list to complete scopes without leaking other scopes while CLI stays flexible', async () => {
  await withRoot('c-list-scope', async ({ root }) => {
    const profilePath = join(root, '.ssh-mcp-workspace.alpha.json');
    const stateDir = join(root, 'service');
    const completedAt = new Date(Date.now() + 60_000).toISOString();
    const events = [
      makeEvent(profilePath, 'job-a', {
        eventId: await eventIdFor('job-a'), workspaceId: 'ws-a', bindingName: 'alpha', sessionId: 'sess-a',
        completedAt, createdAt: new Date(Date.parse(completedAt) - 1000).toISOString(),
      }),
      makeEvent(profilePath, 'job-b', {
        eventId: await eventIdFor('job-b'), workspaceId: 'ws-a', bindingName: 'alpha', sessionId: 'sess-b',
        completedAt, createdAt: new Date(Date.parse(completedAt) - 1000).toISOString(),
      }),
      makeEvent(profilePath, 'job-c', {
        eventId: await eventIdFor('job-c'), workspaceId: 'ws-b', bindingName: 'beta', sessionId: 'sess-a',
        completedAt, createdAt: new Date(Date.parse(completedAt) - 1000).toISOString(),
      }),
    ];
    for (const event of events) await writeCompletionEvent(event, { stateDir, env: {} });
    const service = new WaitService({
      stateDir,
      idleTimeoutMs: 60_000,
      heartbeatIntervalMs: 60_000,
      processStartTime: 'test:c-list-scope',
      deliveryWindowMs: 600_000,
    });
    const clients = [];
    try {
      await service.start();
      const mcp = await connectWaitService({ stateDir, clientType: 'mcp', connectTimeoutMs: 1000, requestTimeoutMs: 2000 });
      const hook = await connectWaitService({ stateDir, clientType: 'hook', connectTimeoutMs: 1000, requestTimeoutMs: 2000 });
      const cli = await connectWaitService({ stateDir, clientType: 'cli', connectTimeoutMs: 1000, requestTimeoutMs: 2000 });
      clients.push(mcp, hook, cli);
      for (const [client, label] of [[mcp, 'mcp'], [hook, 'hook']]) {
        for (const scope of [{}, { sessionId: 'sess-a' }, { workspaceId: 'ws-a', binding: 'alpha' }, { workspaceId: 'ws-a', sessionId: 'sess-a' }]) {
          await assert.rejects(client.list(scope), error => error.code === 'SERVICE_FORBIDDEN',
            `${label} partial scope ${JSON.stringify(scope)} must be refused`);
        }
      }
      const exact = await mcp.list({ workspaceId: 'ws-a', binding: 'alpha', sessionId: 'sess-a' });
      assert.deepEqual(exact.events.map(event => event.jobId), ['job-a']);
      assert.deepEqual(exact.tasks, []);
      const otherBinding = await mcp.list({ workspaceId: 'ws-a', binding: 'beta', sessionId: 'sess-a' });
      assert.deepEqual(otherBinding.events, []);
      const otherSession = await mcp.list({ workspaceId: 'ws-a', binding: 'alpha', sessionId: 'sess-b' });
      assert.deepEqual(otherSession.events.map(event => event.jobId), ['job-b']);
      const admin = await cli.list({ sessionId: 'sess-a' });
      assert.deepEqual(admin.events.map(event => event.jobId).sort(), ['job-a', 'job-c']);
      assert.deepEqual((await cli.list()).events.map(event => event.jobId).sort(), ['job-a', 'job-b', 'job-c']);
    } finally {
      for (const client of clients) client.close();
      await service.stop({ force: true }).catch(() => {});
    }
  });
});

it('C: plugin remote_service rejects explicit sessionId overrides that conflict with request metadata', async () => {
  await withRoot('c-plugin-session-override', async ({ root }) => {
    await writeWorkspace(root, { profile: { workspaceId: 'ws-alpha' } });
    const stateDir = join(root, 'service');
    const service = new WaitService({
      stateDir,
      idleTimeoutMs: 60_000,
      heartbeatIntervalMs: 60_000,
      processStartTime: 'test:c-plugin-override',
    });
    let client;
    try {
      await service.start();
      client = await connectPluginTool(root, stateDir);
      const meta = { session_id: 'sess-meta', workspace_path: root };
      const conflicting = await client.callTool({
        name: 'remote_service',
        arguments: { action: 'list', binding: 'alpha', sessionId: 'sess-other' },
        _meta: meta,
      });
      assert.equal(conflicting.isError, true);
      assert.equal(parseToolReply(conflicting).code, 'SESSION_SCOPE_MISMATCH');
      const matching = await client.callTool({
        name: 'remote_service',
        arguments: { action: 'list', binding: 'alpha', sessionId: 'sess-meta' },
        _meta: meta,
      });
      assert.equal(matching.isError, undefined, matching.content?.[0]?.text);
      assert.equal(parseToolReply(matching).action, 'list');
      const nonZcode = await client.callTool({
        name: 'remote_service',
        arguments: { action: 'list', binding: 'alpha', sessionId: 'sess-non-zcode' },
      });
      assert.equal(nonZcode.isError, undefined, nonZcode.content?.[0]?.text);
      assert.equal(parseToolReply(nonZcode).action, 'list');
    } finally {
      await client?.close().catch(() => {});
      await service.stop({ force: true }).catch(() => {});
    }
  });
});

it('C: default ownership validation is active through the production service-host path', async () => {
  await withRoot('c-service-host', async ({ root }) => {
    const profilePath = await writeWorkspace(root, { profile: { workspaceId: 'ws-hosted' } });
    const remote = fakeRemote();
    const { record } = await startLocalTask(profilePath, remote, { sessionId: 'sess-owner', request: { command: 'sleep 60' } });
    remote.setTask(record.jobId, { state: 'running' });
    const stateDir = join(root, 'service');
    let client;
    try {
      const ensured = await ensureWaitService({ stateDir, idleTimeoutMs: 60_000 });
      assert.equal(ensured.running, true);
      assert.equal(ensured.started, true);
      client = await connectWaitService({ stateDir, clientType: 'mcp', connectTimeoutMs: 1000, requestTimeoutMs: 3000 });
      const forged = registrationFor(profilePath, record, { workspaceId: 'ws-hosted', sessionId: 'sess-intruder', intent: 'forged' });
      await assert.rejects(client.registerTask(forged), error => {
        assert.equal(error.code, 'TASK_SCOPE_MISMATCH', `${error.code}: ${error.message}`);
        return true;
      });
      assert.equal(await stat(join(stateDir, 'inbox', `${forged.registrationId}.json`)).then(() => true, () => false), false);
      const valid = registrationFor(profilePath, record, { workspaceId: 'ws-hosted', intent: 'valid owner' });
      const accepted = await client.registerTask(valid);
      assert.equal(accepted.observing, true);
      assert.equal(await stat(join(stateDir, 'inbox', `${valid.registrationId}.json`)).then(() => true, () => false), true);
    } finally {
      client?.close();
      const stopped = await stopWaitService({ stateDir, force: true, waitTimeoutMs: 3000 });
      assert.equal(stopped.stopped, true);
    }
    await waitUntil(async () => countServiceHosts(stateDir) === 0, 8000);
  });
});

// ---------------------------------------------------------------------------
// D. service list / remote_service list forward active transfer summaries.
// ---------------------------------------------------------------------------

it('D: forwards active transfer summaries through admin/CLI/remote_service while offline keeps its shape', async () => {
  await withRoot('d-transfers', async ({ root }) => {
    const profilePath = await writeWorkspace(root, {
      profile: { workspaceId: 'ws-d', bindingName: 'alpha', localStateDir: './state-d' },
    });
    const stateDir = join(root, 'service');
    const chunk = 64 * 1024;
    const remote = createFakeTransferRemote(root, { registerDelayMs: 0, blockDelayMs: 700 });
    const service = new WaitService({
      stateDir,
      idleTimeoutMs: 120_000,
      heartbeatIntervalMs: 60_000,
      processStartTime: 'test:d-transfers',
      transferScanIntervalMs: 15,
      transferRuntimeFactory: async (profile, helpers) => {
        const runtimeConfig = await loadWorkspaceConfig(profile);
        const files = new FileService(remote, runtimeConfig);
        const transfers = new TransferService(remote, runtimeConfig, files, { driverRequest: helpers.driverRequest });
        return { config: runtimeConfig, transfers, close() {} };
      },
    });
    const source = join(root, 'transfer-source.bin');
    await writeFile(source, Buffer.alloc(chunk * 2 + 9, 0x5a));
    let transferId;
    let plugin;
    try {
      await service.start();
      const starter = await connectWaitService({ stateDir, clientType: 'mcp', connectTimeoutMs: 1000, requestTimeoutMs: 3000 });
      try {
        const started = await starter.transferStart({
          profilePath, sessionId: 'sess-d', direction: 'upload', localPath: source,
          path: '/work/target.bin', chunkSize: chunk, background: true,
        });
        transferId = started.transferId;
      } finally {
        starter.close();
      }
      await waitUntil(async () => (await service.status).activeTransfers >= 1, 4000);

      const online = await listWaitService({
        stateDir,
        scope: { workspaceId: 'ws-d', binding: 'alpha', sessionId: 'sess-d' },
      });
      assert.equal(online.running, true);
      assert.ok(Array.isArray(online.tasks));
      assert.ok(Array.isArray(online.events));
      assert.ok(Array.isArray(online.transfers), 'online admin list must forward active transfers');
      const summary = online.transfers.find(entry => entry.transferId === transferId);
      assert.ok(summary, JSON.stringify(online.transfers));
      assert.equal(summary.workspaceId, 'ws-d');
      assert.equal(summary.binding, 'alpha');
      assert.equal(summary.sessionId, 'sess-d');
      assert.equal(summary.direction, 'upload');
      assert.equal(summary.driverRunning, true);
      assert.equal(summary.managed, true);

      const otherAdmin = await listWaitService({
        stateDir,
        scope: { workspaceId: 'ws-d', binding: 'alpha', sessionId: 'sess-other' },
      });
      assert.equal(otherAdmin.transfers, undefined, 'scoped admin list must not leak other-session transfers');

      const env = baseEnv({ SSH_MCP_SERVICE_STATE_DIR: stateDir });
      const cliList = parseJsonRun(await runJob(['service', 'list'], env), 'service list transfers');
      assert.equal(cliList.kind, 'service-list');
      assert.ok(Array.isArray(cliList.transfers));
      assert.ok(cliList.transfers.some(entry => entry.transferId === transferId));

      plugin = await connectPluginTool(root, stateDir);
      const meta = { session_id: 'sess-d', workspace_path: root };
      const pluginReply = await plugin.callTool({
        name: 'remote_service',
        arguments: { action: 'list', binding: 'alpha' },
        _meta: meta,
      });
      assert.equal(pluginReply.isError, undefined, pluginReply.content?.[0]?.text);
      const pluginList = parseToolReply(pluginReply);
      assert.equal(pluginList.action, 'list');
      assert.ok(Array.isArray(pluginList.tasks));
      assert.ok(Array.isArray(pluginList.events));
      assert.ok(Array.isArray(pluginList.transfers), 'remote_service list must expose active transfers');
      assert.ok(pluginList.transfers.some(entry => entry.transferId === transferId));
      const otherMeta = { session_id: 'sess-other', workspace_path: root };
      const otherReply = await plugin.callTool({
        name: 'remote_service',
        arguments: { action: 'list', binding: 'alpha' },
        _meta: otherMeta,
      });
      assert.equal(otherReply.isError, undefined, otherReply.content?.[0]?.text);
      assert.equal(parseToolReply(otherReply).transfers, undefined, 'remote_service list filters transfers by scope');

      const stopped = await stopWaitService({ stateDir, force: true, waitTimeoutMs: 4000 });
      assert.equal(stopped.stopped, true);
      const offline = await listWaitService({ stateDir });
      assert.equal(offline.running, false);
      assert.equal(offline.service, null);
      assert.deepEqual(offline.tasks, []);
      assert.deepEqual(offline.events, []);
      assert.equal(offline.transfers, undefined, 'offline list keeps its stable tasks/events shape');
      const offlineCli = parseJsonRun(await runJob(['service', 'list'], env), 'offline service list');
      assert.equal(offlineCli.running, false);
      assert.deepEqual(offlineCli.tasks, []);
      assert.deepEqual(offlineCli.events, []);
      assert.equal('transfers' in offlineCli, false);
    } finally {
      await plugin?.close().catch(() => {});
      await service.stop({ force: true }).catch(() => {});
    }
  });
});

// ---------------------------------------------------------------------------
// E. Observation reconciles unconfirmed task startup exactly once.
// ---------------------------------------------------------------------------

async function createUnconfirmedTaskRecord(profilePath, remote, options = {}) {
  const config = await loadWorkspaceConfig(profilePath);
  const tasks = new TaskService({ call: (action, request) => remote.call(action, request) },
    config.localStateDir, config.identity);
  let error;
  try {
    await tasks.start({
      sessionId: options.sessionId ?? 'sess-1',
      command: options.command ?? 'echo reconcile',
      cwd: '/work',
      env: {},
    });
  } catch (caught) {
    error = caught;
  }
  assert.ok(error, 'task start must fail to leave an unconfirmed startup record');
  const jobId = error.jobId;
  assert.ok(jobId, 'start failure carries jobId');
  const directory = join(identityStateDirectory(config.localStateDir, config.identity), 'tasks', jobId);
  const record = JSON.parse(await readFile(join(directory, 'record.json'), 'utf8'));
  return { config, tasks, record, directory, error };
}

it('E: observer replays task_start once for a lost startup confirmation and never re-registers or duplicates events', async () => {
  await withRoot('e-reconcile-once', async ({ root }) => {
    const profilePath = await writeWorkspace(root);
    const remote = fakeRemote();
    let failStart = true;
    let startAttempts = 0;
    const baseCall = remote.call.bind(remote);
    remote.call = async (action, request) => {
      if (action === 'task_start') {
        startAttempts++;
        if (failStart) {
          failStart = false;
          remote.calls.push({ action: 'task_start', request: JSON.parse(JSON.stringify(request)) });
          throw Object.assign(new Error('connection lost during start'), {
            code: 'SSH_CONNECTION_LOST', retriable: true,
          });
        }
      }
      return baseCall(action, request);
    };
    const { record, directory } = await createUnconfirmedTaskRecord(profilePath, remote);
    assert.equal(record.jobId, 'job-1');
    assert.equal(startAttempts, 1);
    await assert.rejects(readFile(join(directory, 'started.json'), 'utf8'), { code: 'ENOENT' });
    const stateDir = join(root, 'service');
    const registration = registrationFor(profilePath, record, { intent: 'reconcile once' });
    await writeTaskObservationRegistration(registration, { stateDir, env: {} });
    const { createRuntime } = runtimeFactory(remote);
    const service = new WaitService({
      stateDir,
      idleTimeoutMs: 60_000,
      heartbeatIntervalMs: 60_000,
      processStartTime: 'test:e-reconcile-once',
      observation: observationOptions(createRuntime, { pollIntervalMs: 10, inboxScanIntervalMs: 15, retryBaseMs: 15, retryMaxMs: 60 }),
    });
    try {
      await service.start();
      await waitUntil(async () => {
        const listed = await service.list();
        return listed.tasks.some(task => task.jobId === record.jobId && task.state === 'running');
      });
      assert.deepEqual(JSON.parse(await readFile(join(directory, 'started.json'), 'utf8')), { confirmed: true });
      assert.equal(remote.actions().filter(action => action === 'task_register').length, 1,
        'observation must never call task_register');
      assert.equal(remote.actions().filter(action => action === 'task_start').length, 2,
        'one failed original start plus one reconcile replay');
      await realDelay(80);
      assert.equal(remote.actions().filter(action => action === 'task_start').length, 2,
        'startup reconcile is not repeated after the receipt is confirmed');
      const completedAt = Date.parse(record.createdAt) / 1000 + 2;
      remote.complete(record.jobId, { exitCode: 0, completedAt });
      await waitUntil(async () => (await readCompletionEvents({ stateDir, env: {} })).events.length === 1);
      const events = (await readCompletionEvents({ stateDir, env: {} })).events;
      assert.equal(events.length, 1);
      assert.equal(events[0].jobId, record.jobId);
      assert.equal(events[0].intent, 'reconcile once');
      assert.deepEqual(await readdir(join(stateDir, 'inbox')), []);
      assert.equal(remote.actions().filter(action => action === 'task_register').length, 1);
    } finally {
      await service.stop({ force: true }).catch(() => {});
    }
  });
});

it('E: observer surfaces reconcile failure as an issue, retries, converges, and handles startup rejection without replay loops', async () => {
  await withRoot('e-reconcile-failure', async ({ root }) => {
    const profilePath = await writeWorkspace(root);
    const remote = fakeRemote();
    let rejectStart = true;
    let startAttempts = 0;
    const baseCall = remote.call.bind(remote);
    remote.call = async (action, request) => {
      if (action === 'task_start') {
        startAttempts++;
        if (rejectStart) {
          remote.calls.push({ action: 'task_start', request: JSON.parse(JSON.stringify(request)) });
          throw Object.assign(new Error('temporary connection failure'), {
            code: 'SSH_CONNECTION_FAILED', retriable: true,
          });
        }
      }
      return baseCall(action, request);
    };
    const { record } = await createUnconfirmedTaskRecord(profilePath, remote);
    const stateDir = join(root, 'service');
    const registration = registrationFor(profilePath, record, { intent: 'reconcile retry' });
    await writeTaskObservationRegistration(registration, { stateDir, env: {} });
    const { createRuntime } = runtimeFactory(remote);
    const service = new WaitService({
      stateDir,
      idleTimeoutMs: 60_000,
      heartbeatIntervalMs: 60_000,
      processStartTime: 'test:e-reconcile-failure',
      observation: observationOptions(createRuntime, { pollIntervalMs: 10, inboxScanIntervalMs: 15, retryBaseMs: 15, retryMaxMs: 60 }),
    });
    try {
      await service.start();
      await waitUntil(async () => {
        const status = await service.status;
        return (status.issues ?? []).some(issue => issue.code === 'START_RECONCILE_FAILED');
      });
      const status = await service.status;
      const issue = (status.issues ?? []).find(entry => entry.code === 'START_RECONCILE_FAILED');
      assert.ok(issue);
      assert.match(issue.message, /reconcile|SSH_CONNECTION_FAILED/i);
      const listed = await service.list();
      const task = listed.tasks.find(entry => entry.jobId === record.jobId);
      assert.ok(task);
      assert.match(task.lastError, /reconcile|SSH_CONNECTION_FAILED/i);
      assert.deepEqual((await readCompletionEvents({ stateDir, env: {} })).events, []);
      assert.ok(startAttempts >= 2, 'failed reconcile must be retried');
      rejectStart = false;
      await waitUntil(async () => {
        const current = await service.list();
        return current.tasks.some(entry => entry.jobId === record.jobId && entry.state === 'running')
          && !(current.issues ?? []).some(entry => entry.code === 'START_RECONCILE_FAILED');
      }, 4000);
      const completedAt = Date.parse(record.createdAt) / 1000 + 3;
      remote.complete(record.jobId, { exitCode: 0, completedAt });
      await waitUntil(async () => (await readCompletionEvents({ stateDir, env: {} })).events.length === 1);
      assert.equal(remote.actions().filter(action => action === 'task_register').length, 1);
    } finally {
      await service.stop({ force: true }).catch(() => {});
    }

    // Startup rejection: reconcile returns via the durable rejected receipt and
    // status converges to a terminal interrupted event without re-executing.
    const rejectedRoot = join(root, 'rejected');
    await mkdir(rejectedRoot, { recursive: true });
    const rejectedProfile = await writeWorkspace(rejectedRoot);
    const rejectedRemote = fakeRemote();
    let rejectedStarts = 0;
    const rejectedBase = rejectedRemote.call.bind(rejectedRemote);
    rejectedRemote.call = async (action, request) => {
      if (action === 'task_start') {
        rejectedStarts++;
        rejectedRemote.calls.push({ action: 'task_start', request: JSON.parse(JSON.stringify(request)) });
        throw new RemoteAgentError('INVALID_COMMAND', 'invalid command');
      }
      return rejectedBase(action, request);
    };
    const rejected = await createUnconfirmedTaskRecord(rejectedProfile, rejectedRemote);
    assert.equal(rejected.error.code, 'START_REJECTED');
    const rejectedStateDir = join(rejectedRoot, 'service');
    const rejectedRegistration = registrationFor(rejectedProfile, rejected.record, { intent: 'rejected startup' });
    await writeTaskObservationRegistration(rejectedRegistration, { stateDir: rejectedStateDir, env: {} });
    const rejectedRuntime = runtimeFactory(rejectedRemote);
    const rejectedService = new WaitService({
      stateDir: rejectedStateDir,
      idleTimeoutMs: 60_000,
      heartbeatIntervalMs: 60_000,
      processStartTime: 'test:e-rejected',
      observation: observationOptions(rejectedRuntime.createRuntime, { pollIntervalMs: 10, inboxScanIntervalMs: 15 }),
    });
    try {
      await rejectedService.start();
      await waitUntil(async () => (await readCompletionEvents({ stateDir: rejectedStateDir, env: {} })).events.length === 1);
      const events = (await readCompletionEvents({ stateDir: rejectedStateDir, env: {} })).events;
      assert.equal(events[0].state, 'interrupted');
      assert.equal(events[0].reason, 'START_REJECTED');
      assert.ok(rejectedStarts >= 1);
      assert.equal(rejectedRemote.actions().filter(action => action === 'task_register').length, 1);
      assert.equal(rejectedRemote.actions().filter(action => action === 'task_start').length, 1,
        'reconcile never replays a rejected startup');
    } finally {
      await rejectedService.stop({ force: true }).catch(() => {});
    }
  });
});

// ---------------------------------------------------------------------------
// F. Transfer start reports recoverable fields when no driver is running.
// ---------------------------------------------------------------------------

it('F: TransferService.start reports driverRunning=false and resumeRequired=true when the driver cannot start', async () => {
  await withRoot('f-transfer-unavailable', async ({ root }) => {
    const profilePath = await writeWorkspace(root, {
      profile: { workspaceId: 'ws-f', bindingName: 'alpha', localStateDir: './state-f' },
    });
    const config = await loadWorkspaceConfig(profilePath);
    const remote = createFakeTransferRemote(root, { registerDelayMs: 0, blockDelayMs: 10 });
    const files = new FileService(remote, config);
    const source = join(root, 'unavailable-source.bin');
    await writeFile(source, Buffer.alloc(1024, 0x33));
    const transfers = new TransferService(remote, config, files, {
      driverRequest: async () => false,
    });
    const outcome = await transfers.start('sess-f', 'upload', {
      localPath: source, path: '/work/target.bin', chunkSize: 64 * 1024, create: true,
    });
    assert.equal(outcome.state, 'preparing');
    assert.equal(outcome.driverRunning, false);
    assert.equal(outcome.resumeRequired, true);
    assert.equal(outcome.resumeAttempted, undefined);
    assert.match(outcome.message, /Durably registered locally/i);
    assert.equal(await transferDriverRunning(config.identity, outcome.transferId), false);
  });
});

// ---------------------------------------------------------------------------
// G. Reap legacy unregistered transfer drivers and preserve unverifiable identity.
// ---------------------------------------------------------------------------

it('G: reap cleans legacy unregistered transfer drivers discovered from service state while preserving live drivers and records', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ssh-mcp-review-reap-legacy-'));
  const children = [];
  let liveServer;
  try {
    await writeFile(join(root, 'ssh.json'), JSON.stringify({
      conn: { host: '127.0.0.1', port: 1, username: 'tester', password: 'fixture-only' },
    }));
    const profilePath = join(root, '.ssh-mcp-workspace.json');
    await writeFile(profilePath, JSON.stringify({
      workspaceId: 'ws-reap-legacy', bindingName: 'alpha', connectionName: 'conn',
      sshConfigFile: './ssh.json', remoteRoot: '/work', remoteStateDir: '/state', localStateDir: './state',
    }));
    const config = await loadWorkspaceConfig(profilePath);
    const stateDir = join(root, 'service');
    await mkdir(stateDir, { recursive: true });
    const discovery = createTaskObservationRegistration({
      profilePath, workspaceId: config.workspaceId, bindingName: 'alpha',
      sessionId: 'session-a', jobId: 'job-discovery', intent: 'discover legacy profile',
      createdAt: new Date().toISOString(),
    });
    await writeTaskObservationRegistration(discovery, { stateDir, env: {} });
    const transferDir = id => join(identityStateDirectory(config.localStateDir, config.identity), 'transfers', id);
    const seed = async (id, recordOverrides = {}, driver = undefined) => {
      const directory = transferDir(id);
      await mkdir(directory, { recursive: true });
      await writeFile(join(directory, 'record.json'), JSON.stringify({
        schemaVersion: 1, transferId: id, workspaceId: config.workspaceId, sessionId: 'session-a',
        direction: 'download', localPath: join(root, `${id}.bin`), remotePath: '/work/source.bin',
        totalBytes: 1024, totalSha256: 'a'.repeat(64), chunkSize: 65536,
        overwrite: false, create: false, expectedVersion: null,
        createdAt: new Date().toISOString(), expiresAt: Date.now() + 86400000,
        background: true, totalBytesKnown: true, state: 'transferring', confirmedOffset: 128,
        ...recordOverrides,
      }));
      if (driver !== undefined) await writeFile(join(directory, 'driver.json'), JSON.stringify(driver));
    };
    const deadPid = spawnSync(process.execPath, ['-e', '']).pid;
    const deadId = 'a'.repeat(32);
    await seed(deadId, { state: 'transferring' }, { pid: deadPid, token: 'legacy-dead' });
    const liveId = 'b'.repeat(32);
    liveServer = createServer(socket => socket.destroy());
    const endpoint = transferDriverEndpoint(config.identity, liveId);
    await new Promise((resolveListen, rejectListen) => {
      liveServer.once('error', rejectListen);
      liveServer.listen(endpoint, () => resolveListen());
    });
    await seed(liveId, { state: 'transferring' }, { pid: process.pid, token: 'legacy-live' });
    const sleeper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], {
      stdio: 'ignore', windowsHide: true,
    });
    children.push(sleeper);
    await once(sleeper, 'spawn');
    const reusedId = 'c'.repeat(32);
    await seed(reusedId, { state: 'transferring' }, {
      pid: sleeper.pid, token: 'legacy-reused', processStartTime: 'test:mismatch',
    });

    const result = await reapWaitService({ stateDir });
    assert.equal(result.running, false);
    assert.ok(result.removedTransferDrivers.includes(`${deadId}/driver.json`), JSON.stringify(result));
    assert.equal(result.removedTransferDrivers.includes(`${liveId}/driver.json`), false, JSON.stringify(result));
    assert.equal(await stat(join(transferDir(liveId), 'driver.json')).then(() => true, () => false), true,
      'a live legacy driver endpoint must be preserved');
    assert.equal(await transferDriverRunning(config.identity, liveId), true);
    assert.ok(result.transferPidReused.includes(sleeper.pid), JSON.stringify(result));
    assert.equal(result.terminatedTransferDriverPids.includes(sleeper.pid), false);
    assert.equal(isAlive(sleeper.pid), true, 'a reused PID must never be signalled');
    for (const id of [deadId, liveId, reusedId]) {
      assert.equal(await stat(join(transferDir(id), 'record.json')).then(() => true, () => false), true,
        `record ${id} must be preserved`);
    }
    assert.equal((await readTransferServiceRegistrations({ stateDir })).registrations.length, 0);
  } finally {
    if (liveServer) await new Promise(resolveClose => liveServer.close(resolveClose)).catch(() => {});
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) child.kill();
    }
    await Promise.all(children.map(child => once(child, 'exit').catch(() => undefined)));
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(() => {});
  }
});

it('G: reap preserves service.json when a live process identity cannot be verified', async () => {
  const cases = [
    { label: 'recorded unavailable', recorded: 'unavailable', query: undefined },
    { label: 'query unavailable', recorded: 'test:expected-start', query: async () => undefined },
  ];
  for (const testCase of cases) {
    const root = await mkdtemp(join(tmpdir(), 'ssh-mcp-review-reap-identity-'));
    const paths = waitServicePaths(join(root, 'service'));
    try {
      await mkdir(paths.stateDir, { recursive: true });
      const now = new Date().toISOString();
      await writeFile(paths.registryPath, JSON.stringify({
        schemaVersion: 1,
        serviceId: `identity-${testCase.label}`,
        pid: process.pid,
        processStartTime: testCase.recorded,
        protocolVersion: 1,
        buildVersion: '3.0.0',
        endpoint: paths.endpoint,
        tokenPath: paths.tokenPath,
        startedAt: now,
        lastHeartbeatAt: now,
        observedTasks: 0,
      }));
      const result = await reapWaitService({
        stateDir: paths.stateDir,
        ...(testCase.query ? { processStartTimeQuery: testCase.query } : {}),
      });
      assert.equal(result.running, false, testCase.label);
      assert.equal(result.removedRegistry, false, testCase.label);
      assert.deepEqual(result.terminatedServicePids, [], testCase.label);
      assert.ok(result.skipped.includes(`service-identity-unavailable:${process.pid}`),
        `${testCase.label}: ${JSON.stringify(result.skipped)}`);
      assert.equal(await readFile(paths.registryPath, 'utf8').then(() => true, () => false), true,
        `${testCase.label}: unverifiable registry must be preserved`);
      assert.equal(isAlive(process.pid), true);
    } finally {
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(() => {});
    }
  }
});

// ---------------------------------------------------------------------------
// H. Offline status reports ledger counts/issues read-only.
// ---------------------------------------------------------------------------

it('H: offline status reports ledger/inbox counts and issues without creating state', async () => {
  await withRoot('h-offline-ledger', async ({ root }) => {
    const profilePath = join(root, '.ssh-mcp-workspace.alpha.json');
    const stateDir = join(root, 'service');
    const completedAt = new Date(Date.now() + 60_000).toISOString();
    const pending = makeEvent(profilePath, 'job-h-pending', {
      eventId: await eventIdFor('job-h-pending'),
      completedAt, createdAt: new Date(Date.parse(completedAt) - 1000).toISOString(),
    });
    const deferred = makeEvent(profilePath, 'job-h-deferred', {
      eventId: await eventIdFor('job-h-deferred'),
      completedAt, createdAt: new Date(Date.parse(completedAt) - 1000).toISOString(),
      delivery: { status: 'deferred', attempts: 2, lastError: 'extension offline' },
    });
    await writeCompletionEvent(pending, { stateDir, env: {} });
    await writeCompletionEvent(deferred, { stateDir, env: {} });
    const registration = createTaskObservationRegistration({
      profilePath, workspaceId: 'ws-obs', bindingName: 'alpha', sessionId: 'sess-1',
      jobId: 'job-h-observe', intent: 'offline count', createdAt: new Date().toISOString(),
    });
    await writeTaskObservationRegistration(registration, { stateDir, env: {} });
    await writeFile(join(stateDir, 'events', 'corrupt.json'), '{bad event');

    const status = await getWaitServiceStatus({ stateDir });
    assert.equal(status.running, false);
    assert.equal(status.service, null);
    assert.equal(status.staleRegistry, undefined);
    assert.ok(status.ledger, 'offline status must include a ledger summary');
    assert.equal(status.ledger.hasLedger, true);
    assert.equal(status.ledger.observedTasks, 1);
    assert.equal(status.ledger.pendingEvents, 1);
    assert.equal(status.ledger.deferredEvents, 1);
    assert.equal(status.ledger.totalEvents, 2);
    assert.equal(status.ledger.issues, 1);
    assert.match(status.ledger.lastError, /invalid|corrupt/i);
    assert.equal(await stat(join(stateDir, 'service.json')).then(() => true, () => false), false);
    assert.equal(await stat(join(stateDir, 'token')).then(() => true, () => false), false);

    const env = baseEnv({ SSH_MCP_SERVICE_STATE_DIR: stateDir });
    const cliStatus = parseJsonRun(await runJob(['service', 'status'], env), 'offline service status');
    assert.equal(cliStatus.running, false);
    assert.equal(cliStatus.ledger.observedTasks, 1);
    assert.equal(cliStatus.ledger.pendingEvents, 1);
    assert.equal(cliStatus.ledger.deferredEvents, 1);

    // A stale registry keeps its existing staleRegistry/registry fields and
    // still carries the read-only ledger summary.
    const now = new Date().toISOString();
    await writeFile(join(stateDir, 'service.json'), JSON.stringify({
      schemaVersion: 1, serviceId: 'h-stale', pid: process.pid, processStartTime: 'test:stale',
      protocolVersion: 1, buildVersion: packageJson.version, endpoint: join(stateDir, 'service.sock'),
      tokenPath: join(stateDir, 'token'), startedAt: now, lastHeartbeatAt: now, observedTasks: 0,
    }));
    const stale = await getWaitServiceStatus({ stateDir });
    assert.equal(stale.running, false);
    assert.equal(stale.staleRegistry, true);
    assert.equal(stale.registry.serviceId, 'h-stale');
    assert.equal(stale.ledger.pendingEvents, 1);

    // Plugin remote_service status forwards the offline ledger summary too.
    const pluginRoot = join(root, 'plugin');
    await mkdir(pluginRoot, { recursive: true });
    await writeWorkspace(pluginRoot, { profile: { workspaceId: 'ws-plugin-h' } });
    const pluginStateDir = join(root, 'plugin-service');
    await writeCompletionEvent(makeEvent(join(pluginRoot, '.ssh-mcp-workspace.alpha.json'), 'job-plugin-h', {
      eventId: await eventIdFor('job-plugin-h'),
      completedAt, createdAt: new Date(Date.parse(completedAt) - 1000).toISOString(),
    }), { stateDir: pluginStateDir, env: {} });
    let plugin;
    try {
      plugin = await connectPluginTool(pluginRoot, pluginStateDir);
      const reply = await plugin.callTool({ name: 'remote_service', arguments: { action: 'status' } });
      assert.equal(reply.isError, undefined, reply.content?.[0]?.text);
      const body = parseToolReply(reply);
      assert.equal(body.running, false);
      assert.equal(body.service, null);
      assert.equal(body.ledger.observedTasks, 0);
      assert.equal(body.ledger.pendingEvents, 1);
      assert.equal(body.ledger.totalEvents, 1);
      assert.equal(await stat(join(pluginStateDir, 'service.json')).then(() => true, () => false), false);
      assert.equal(await stat(join(pluginStateDir, 'token')).then(() => true, () => false), false);
    } finally {
      await plugin?.close().catch(() => {});
    }

    // Missing state directory stays read-only and reports zero counts.
    const missingDir = join(root, 'never-created');
    const missing = await getWaitServiceStatus({ stateDir: missingDir });
    assert.equal(missing.running, false);
    assert.equal(missing.service, null);
    assert.deepEqual({
      hasLedger: missing.ledger.hasLedger,
      observedTasks: missing.ledger.observedTasks,
      pendingEvents: missing.ledger.pendingEvents,
      deferredEvents: missing.ledger.deferredEvents,
      totalEvents: missing.ledger.totalEvents,
      issues: missing.ledger.issues,
    }, { hasLedger: false, observedTasks: 0, pendingEvents: 0, deferredEvents: 0, totalEvents: 0, issues: 0 });
    assert.equal('lastError' in missing.ledger, false);
    assert.equal(await stat(missingDir).then(() => true, () => false), false);
  });
});

// ---------------------------------------------------------------------------
// I. Read-only status/list probes use the recorded service version and never
// evict an idle older service; ensure still performs the version switch.
// ---------------------------------------------------------------------------

it('I: read-only status/list/hook/remote_service probes keep an idle old service alive while ensure still switches versions', async () => {
  await withRoot('i-readonly-version', async ({ root }) => {
    await writeWorkspace(root, { profile: { workspaceId: 'ws-i' } });
    const stateDir = join(root, 'service');
    const paths = waitServicePaths(stateDir);
    const oldService = new WaitService({
      stateDir,
      buildVersion: '9.9.9',
      protocolVersion: 1,
      idleTimeoutMs: 60_000,
      heartbeatIntervalMs: 60_000,
      processStartTime: 'test:i-old',
    });
    let closed = false;
    oldService.whenClosed.then(() => { closed = true; });
    let plugin;
    try {
      await oldService.start();
      const oldId = oldService.serviceId;
      const assertStillAlive = async label => {
        await realDelay(40);
        assert.equal(closed, false, `${label} must not exit the idle old service`);
        assert.equal(await probeWaitServiceEndpoint(paths.endpoint, 200), true, label);
        const registry = JSON.parse(await readFile(paths.registryPath, 'utf8'));
        assert.equal(registry.serviceId, oldId, label);
      };

      const status = await getWaitServiceStatus({ stateDir });
      assert.equal(status.running, true);
      assert.equal(status.service.serviceId, oldId);
      assert.equal(status.service.buildVersion, '9.9.9');
      await assertStillAlive('getWaitServiceStatus');

      const listed = await listWaitService({ stateDir });
      assert.equal(listed.running, true);
      assert.equal(listed.service.serviceId, oldId);
      assert.equal(listed.service.buildVersion, '9.9.9');
      await assertStillAlive('listWaitService');

      const env = baseEnv({
        SSH_MCP_SERVICE_STATE_DIR: stateDir,
        HOME: join(root, 'home'),
        USERPROFILE: join(root, 'home'),
      });
      const cliStatus = parseJsonRun(await runJob(['service', 'status'], env), 'CLI old status');
      assert.equal(cliStatus.running, true);
      assert.equal(cliStatus.service.buildVersion, '9.9.9');
      const cliList = parseJsonRun(await runJob(['service', 'list'], env), 'CLI old list');
      assert.equal(cliList.running, true);
      assert.equal(cliList.service.buildVersion, '9.9.9');
      await assertStillAlive('CLI service status/list');

      const { runStopHookInput } = await import('../build/cli/plugin-hook.js');
      const stop = await runStopHookInput({ hook_event_name: 'Stop', cwd: root, session_id: 'idle' }, { env });
      assert.equal(stop.ensured, false);
      await assertStillAlive('idle Stop signal');

      plugin = await connectPluginTool(root, stateDir);
      const pluginStatusReply = await plugin.callTool({ name: 'remote_service', arguments: { action: 'status' } });
      assert.equal(pluginStatusReply.isError, undefined, pluginStatusReply.content?.[0]?.text);
      const pluginStatus = parseToolReply(pluginStatusReply);
      assert.equal(pluginStatus.running, true);
      assert.equal(pluginStatus.service.buildVersion, '9.9.9');
      await assertStillAlive('remote_service status');

      // Run the hook asynchronously: the old service lives in this process,
      // so a blocking spawnSync would stall its event loop during the probe.
      const hook = await new Promise((resolveHook, rejectHook) => {
        const child = spawn(process.execPath, [join(repoRoot, 'hooks', 'entry.mjs'), 'user-prompt-submit'], {
          cwd: root, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
        });
        let stdout = '';
        let stderr = '';
        const timer = setTimeout(() => {
          child.kill();
          rejectHook(new Error(`hook timed out\n${stdout}\n${stderr}`));
        }, 12000);
        child.stdout.setEncoding('utf8');
        child.stderr.setEncoding('utf8');
        child.stdout.on('data', chunk => { stdout += chunk; });
        child.stderr.on('data', chunk => { stderr += chunk; });
        child.on('error', error => { clearTimeout(timer); rejectHook(error); });
        child.on('close', status => { clearTimeout(timer); resolveHook({ status, stdout, stderr }); });
        child.stdin.end(JSON.stringify({
          hook_event_name: 'UserPromptSubmit',
          session_id: 'sess-i-hook',
          cwd: root,
          prompt: 'status only, no work',
        }));
      });
      assert.equal(hook.status, 0, `${hook.stdout}\n${hook.stderr}`);
      const hookOutput = JSON.parse(hook.stdout.trim().split('\n').at(-1));
      const context = hookOutput?.hookSpecificOutput?.additionalContext ?? '';
      assert.match(context, /共享等待服务：运行中/);
      assert.ok(context.includes('9.9.9'), context);
      await assertStillAlive('UserPromptSubmit hook status');

      // ensure still performs the documented idle version switch.
      const ensured = await ensureWaitService({ stateDir, startTimeoutMs: 8000 });
      assert.equal(ensured.running, true);
      assert.equal(ensured.started, true);
      assert.equal(ensured.service.buildVersion, packageJson.version);
      assert.notEqual(ensured.service.serviceId, oldId);
      await Promise.race([
        oldService.whenClosed,
        realDelay(3000).then(() => { throw new Error('old service did not exit after ensure version switch'); }),
      ]);
      const registry = JSON.parse(await readFile(paths.registryPath, 'utf8'));
      assert.equal(registry.serviceId, ensured.service.serviceId);
    } finally {
      await plugin?.close().catch(() => {});
      await oldService.stop({ force: true }).catch(() => {});
      await stopWaitService({ stateDir, force: true, waitTimeoutMs: 3000 }).catch(() => {});
    }
    await waitUntil(async () => countServiceHosts(stateDir) === 0, 8000);
  });
});

// ---------------------------------------------------------------------------
// J. Drain keeps the endpoint/registry, rejects new work, and releases only
// after observed workload completes.
// ---------------------------------------------------------------------------

it('an explicit force stop reaches a busy older build on the same protocol', async () => {
  await withRoot('old-force', async ({ root }) => {
    const stateDir = join(root, 'service');
    const service = new WaitService({ stateDir, buildVersion: 'old-build', processStartTime: 'test:old-force',
      workload: { observedTasks: () => 1, activeTasks: () => 1, pendingEvents: () => 0 } });
    try {
      await service.start();
      await assert.rejects(ensureWaitService({ stateDir }), { code: 'SERVICE_VERSION_BUSY' });
      const result = await stopWaitService({ stateDir, force: true, processStartTimeQuery: async () => undefined });
      assert.equal(result.stopped, true);
      assert.equal(result.serviceId, service.serviceId);
    } finally { await service.stop({ force: true }); }
  });
});

it('a CLI force stop interrupts a drain without waiting for stuck work', async () => {
  await withRoot('force-drain', async ({ root }) => {
    let active = 1;
    const stateDir = join(root, 'service');
    const service = new WaitService({ stateDir, processStartTime: 'test:drain-force',
      workload: { observedTasks: () => active, activeTasks: () => active, pendingEvents: () => 0 } });
    await service.start();
    const draining = service.stop({ drain: true });
    try {
      await waitUntil(async () => (await getWaitServiceStatus({ stateDir })).service?.draining === true);
      const result = await stopWaitService({ stateDir, force: true, waitTimeoutMs: 2000, processStartTimeQuery: async () => undefined });
      assert.equal(result.stopped, true);
      assert.equal(result.forced, true);
    } finally {
      active = 0;
      await draining;
    }
  });
});

it('J: drain holds endpoint and registry, rejects new tasks, attaches ensure as draining without a second instance, then releases', async () => {
  await withRoot('j-drain', async ({ root }) => {
    const stateDir = join(root, 'service');
    const paths = waitServicePaths(stateDir);
    const workload = { observed: 1, active: 1, events: 0 };
    const service = new WaitService({
      stateDir,
      idleTimeoutMs: 60_000,
      heartbeatIntervalMs: 60_000,
      processStartTime: 'test:j-drain',
      workload: {
        observedTasks: () => workload.observed,
        activeTasks: () => workload.active,
        pendingEvents: () => workload.events,
      },
    });
    let stopSettled = false;
    let stopResult;
    let client;
    try {
      await service.start();
      const serviceId = service.serviceId;
      const stopPromise = stopWaitService({ stateDir, drain: true }).then(result => {
        stopSettled = true;
        stopResult = result;
        return result;
      });

      await waitUntil(async () => {
        const status = await getWaitServiceStatus({ stateDir });
        return status.running === true && status.service?.draining === true;
      }, 3000);
      assert.equal(stopSettled, false, 'drain must wait for active workload');
      assert.equal(await probeWaitServiceEndpoint(paths.endpoint, 200), true, 'endpoint stays alive while draining');
      const registry = JSON.parse(await readFile(paths.registryPath, 'utf8'));
      assert.equal(registry.serviceId, serviceId, 'registry stays alive while draining');

      // New tasks are rejected with an explicit draining stopping response.
      client = await connectWaitService({ stateDir, clientType: 'cli', connectTimeoutMs: 1000, requestTimeoutMs: 3000 });
      await assert.rejects(
        client.startTask({
          profilePath: join(root, '.ssh-mcp-workspace.alpha.json'),
          sessionId: 'sess-drain', command: 'echo should-not-start', intent: 'drain reject',
        }),
        error => {
          assert.equal(error.code, 'SERVICE_STOPPING');
          assert.equal(error.details?.draining, true);
          return true;
        },
      );

      // ensure attaches to the draining instance and never starts a second one.
      const ensured = await ensureWaitService({ stateDir, startTimeoutMs: 2000 });
      assert.equal(ensured.running, true);
      assert.equal(ensured.started, false);
      assert.equal(ensured.service.serviceId, serviceId);
      assert.equal(ensured.service.draining, true);
      assert.equal(stopSettled, false, 'ensure during drain must not finish or replace the draining service');
      assert.equal(await probeWaitServiceEndpoint(paths.endpoint, 200), true);

      workload.observed = 0;
      workload.active = 0;
      service.notifyWorkChanged();
      const result = await Promise.race([
        stopPromise,
        realDelay(3000).then(() => { throw new Error('drain did not finish after workload became idle'); }),
      ]);
      assert.equal(result.stopped, true);
      assert.equal(result.drained, true);
      assert.equal(stopSettled, true);
      assert.equal(await probeWaitServiceEndpoint(paths.endpoint, 100), false);
      await assert.rejects(stat(paths.registryPath), { code: 'ENOENT' });
      const after = await getWaitServiceStatus({ stateDir });
      assert.equal(after.running, false);
    } finally {
      client?.close();
      workload.observed = 0;
      workload.active = 0;
      service.notifyWorkChanged();
      await service.stop({ force: true }).catch(() => {});
      await stopWaitService({ stateDir, force: true, waitTimeoutMs: 1500 }).catch(() => {});
    }
  });
});

// ---------------------------------------------------------------------------
// K. Service-hosted task/transfer operations restore hourly maintenance.
// ---------------------------------------------------------------------------

it('a slow maintenance round cannot hide a started task or delay its inbox registration', async () => {
  await withRoot('slow-maintenance', async ({ root }) => {
    const profilePath = await writeWorkspace(root);
    const stateDir = join(root, 'service');
    const remote = fakeRemote();
    const { createRuntime } = runtimeFactory(remote);
    let release;
    const blocked = new Promise(resolve => { release = resolve; });
    const service = new WaitService({ stateDir, processStartTime: 'test:slow-maintenance',
      taskRuntimeFactory: async path => ({ ...await createRuntime(path), maintain: () => blocked }) });
    await service.start();
    const cli = await connectWaitService({ stateDir, clientType: 'cli' });
    try {
      const result = await cli.startTask({ profilePath, sessionId: 'maintenance', command: 'echo hi' }, 1200);
      assert.equal(result.jobId, 'job-1');
      const inbox = await readTaskObservations({ stateDir });
      assert.equal(inbox.registrations[0].jobId, result.jobId);
    } finally {
      release();
      cli.close();
      await service.stop({ force: true });
    }
  });
});

it('K: service task/transfer operations trigger throttled maintenance without blocking or firing on rejected paths', async () => {
  await withRoot('k-maintenance', async ({ root }) => {
    const profilePath = await writeWorkspace(root, {
      profile: { workspaceId: 'ws-k', bindingName: 'alpha', localStateDir: './state-k' },
    });
    const config = await loadWorkspaceConfig(profilePath);
    const stateDir = join(root, 'service');
    const taskRemote = fakeRemote();
    taskRemote.setTask('job-1', { jobId: 'job-1', state: 'prepared' });
    const transferRemote = createFakeTransferRemote(root, { registerDelayMs: 0, blockDelayMs: 10 });
    let taskMaintenanceCalls = 0;
    let taskMaintenanceFailures = 0;
    let transferMaintenanceCalls = 0;
    let taskRemoteMaintenanceCalls = 0;
    let transferRemoteMaintenanceCalls = 0;
    let failTaskMaintenance = false;
    const maintenanceRemote = (remote, onMaintenance) => ({
      async call(action, request, options) {
        if (action === 'maintenance') onMaintenance();
        return remote.call(action, request, options);
      },
    });
    const service = new WaitService({
      stateDir,
      idleTimeoutMs: 120_000,
      heartbeatIntervalMs: 60_000,
      processStartTime: 'test:k-maintenance',
      authorizeScope: (_hello, scope) => {
        if (scope.sessionId === 'sess-denied') throw new Error('scope denied');
      },
      observation: observationOptions(undefined, {
        pollIntervalMs: 20,
        inboxScanIntervalMs: 20,
        deliveryWindowMs: 60_000,
      }),
      taskRuntimeFactory: async targetProfile => {
        const runtimeConfig = await loadWorkspaceConfig(targetProfile);
        const tasks = new TaskService({ call: (action, request) => taskRemote.call(action, request) },
          runtimeConfig.localStateDir, runtimeConfig.identity);
        return {
          config: runtimeConfig,
          tasks,
          start(request) { return tasks.start(request); },
          close() {},
          async maintain() {
            taskMaintenanceCalls++;
            if (failTaskMaintenance) {
              taskMaintenanceFailures++;
              throw new Error('maintenance failure must not block');
            }
            return new MaintenanceService(runtimeConfig, maintenanceRemote(taskRemote, () => {
              taskRemoteMaintenanceCalls++;
            })).maybeMaintain();
          },
        };
      },
      transferRuntimeFactory: async (targetProfile, helpers) => {
        const runtimeConfig = await loadWorkspaceConfig(targetProfile);
        const files = new FileService(transferRemote, runtimeConfig);
        const transfers = new TransferService(transferRemote, runtimeConfig, files, {
          driverRequest: helpers.driverRequest,
        });
        return {
          config: runtimeConfig,
          transfers,
          close() {},
          async maintain() {
            transferMaintenanceCalls++;
            return new MaintenanceService(runtimeConfig, maintenanceRemote(transferRemote, () => {
              transferRemoteMaintenanceCalls++;
            })).maybeMaintain();
          },
        };
      },
    });
    let client;
    try {
      await service.start();
      client = await connectWaitService({ stateDir, clientType: 'cli', connectTimeoutMs: 1000, requestTimeoutMs: 4000 });
      const started = await client.startTask({
        profilePath, sessionId: 'sess-k', command: 'sleep 60', intent: 'maintenance task',
      });
      assert.equal(taskMaintenanceCalls, 1, 'startTask triggers maintenance once');
      await waitUntil(() => taskRemoteMaintenanceCalls > 0);
      assert.equal(taskRemoteMaintenanceCalls, 1, 'first maintenance round reaches the remote');
      const status = await client.taskStatus({ profilePath, sessionId: 'sess-k', jobId: started.jobId });
      assert.equal(status.jobId, started.jobId);
      assert.equal(taskMaintenanceCalls, 2, 'taskStatus triggers maintenance once');
      assert.equal(taskRemoteMaintenanceCalls, 1, 'the hourly interval throttles the repeated remote round');

      failTaskMaintenance = true;
      const duringFailure = await client.taskStatus({ profilePath, sessionId: 'sess-k', jobId: started.jobId });
      assert.equal(duringFailure.jobId, started.jobId);
      assert.equal(taskMaintenanceCalls, 3, 'a maintenance failure is surfaced through the seam');
      assert.equal(taskMaintenanceFailures, 1);
      assert.equal(taskRemoteMaintenanceCalls, 1);
      failTaskMaintenance = false;

      // Error paths before the operation never trigger maintenance.
      const beforeErrors = taskMaintenanceCalls;
      await assert.rejects(
        client.startTask({
          profilePath: join(root, 'missing-profile.json'), sessionId: 'sess-k', command: 'echo no', intent: 'missing',
        }),
        error => error.code === 'INVALID_CONFIG',
      );
      await assert.rejects(
        client.startTask({ profilePath, sessionId: 'sess-denied', command: 'echo no', intent: 'denied' }),
        error => error.code === 'SERVICE_FORBIDDEN',
      );
      service.draining = true;
      service.versionDrainRequested = true;
      await assert.rejects(
        client.startTask({ profilePath, sessionId: 'sess-k', command: 'echo no', intent: 'busy' }),
        error => error.code === 'SERVICE_VERSION_BUSY',
      );
      service.draining = false;
      service.versionDrainRequested = false;
      assert.equal(taskMaintenanceCalls, beforeErrors, 'rejected/error paths must not trigger maintenance');

      // Foreground transfer operations restore the same maintenance contract.
      await rm(join(identityStateDirectory(config.localStateDir, config.identity), 'maintenance.json'), { force: true });
      const source = join(root, 'k-source.bin');
      await writeFile(source, Buffer.alloc(4096, 0x61));
      const transferStarted = await client.transferStart({
        profilePath, sessionId: 'sess-k', direction: 'upload', localPath: source,
        path: '/work/target.bin', chunkSize: 64 * 1024,
      });
      assert.equal(transferStarted.state, 'completed');
      assert.equal(transferMaintenanceCalls, 1, 'transferStart triggers maintenance once');
      assert.equal(transferRemoteMaintenanceCalls, 1, 'first transfer maintenance round reaches the remote');
      const transferStatus = await client.transferStatus({
        profilePath, sessionId: 'sess-k', transferId: transferStarted.transferId,
      });
      assert.equal(transferStatus.transferId, transferStarted.transferId);
      assert.equal(transferMaintenanceCalls, 2, 'transferStatus triggers maintenance once');
      assert.equal(transferRemoteMaintenanceCalls, 1, 'repeated transfer maintenance is throttled');
    } finally {
      client?.close();
      await service.stop({ force: true }).catch(() => {});
    }
  });
});

// ---------------------------------------------------------------------------
// L. Stale start-lock protection keeps live holders even when the lock is old.
// ---------------------------------------------------------------------------

it('L: stale start-lock cleanup protects live holders by PID while clearing dead, expired and unreadable locks', async () => {
  await withRoot('l-start-lock', async ({ root }) => {
    const lockPath = join(root, '.start.lock');
    const old = new Date(Date.now() - 60 * 60 * 1000);
    await writeFile(lockPath, JSON.stringify({ pid: process.pid, acquiredAt: old.getTime(), nonce: 'live' }));
    await utimes(lockPath, old, old);
    assert.equal(await cleanupStaleStartLock(lockPath, 10), false,
      'an old lock held by a live PID must not be preempted by age alone');
    assert.equal(await stat(lockPath).then(() => true, () => false), true);

    const deadPid = spawnSync(process.execPath, ['-e', '']).pid;
    await writeFile(lockPath, JSON.stringify({ pid: deadPid, acquiredAt: Date.now(), nonce: 'dead' }));
    assert.equal(await cleanupStaleStartLock(lockPath, 10), true, 'a dead holder is stale even when fresh');
    assert.equal(await stat(lockPath).then(() => true, () => false), false);

    await writeFile(lockPath, 'not-json');
    await utimes(lockPath, old, old);
    assert.equal(await cleanupStaleStartLock(lockPath, 10), true, 'an old unreadable lock falls back to age');
    await writeFile(lockPath, 'not-json');
    assert.equal(await cleanupStaleStartLock(lockPath, 10), false, 'a fresh unreadable lock is kept');
  });
});
