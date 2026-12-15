import { it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WaitService } from '../build/services/wait-service-server.js';
import { listWaitService } from '../build/services/wait-service-admin.js';
import {
  createTaskObservationRegistration,
  writeTaskObservationRegistration,
} from '../build/services/wait-service-inbox.js';
import {
  createCompletionEvent,
  getCompletionEvent,
  writeCompletionEvent,
} from '../build/services/wait-service-events.js';
import {
  fakeRemote,
  observationOptions,
  registrationFor,
  runtimeFactory,
  startLocalTask,
  waitUntil,
  withRoot,
  writeWorkspace,
} from './fixtures/wait-service-observation.mjs';
import { createHash } from 'node:crypto';

const jobCli = fileURLToPath(new URL('../build/cli/job.js', import.meta.url));
const repoRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));

function baseEnv(extra = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('ZCODE_') || key === 'SSH_MCP_SERVICE_STATE_DIR'
      || key === 'SSH_MCP_TEST_WORKSPACE' || key === 'SSH_MCP_SETUP_DEFAULTS') delete env[key];
  }
  return { ...env, ...extra };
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
    child.on('error', error => {
      clearTimeout(timer);
      rejectRun(error);
    });
    child.on('close', status => {
      clearTimeout(timer);
      resolveRun({ status, stdout, stderr });
    });
  });
}

function parseJson(run, label) {
  assert.equal(run.status, 0, `${label} exited ${run.status}\nstdout=${run.stdout}\nstderr=${run.stderr}`);
  return JSON.parse(run.stdout.trim().split('\n').at(-1));
}

async function exists(path) {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

function eventIdFor(workspaceId, jobId, completedAt) {
  return createHash('sha256').update(JSON.stringify([workspaceId, jobId, 'exited', completedAt])).digest('hex');
}

it('CLI service status/list expose real observed tasks, ledger events, scope filters and preserve offline shape', async () => {
  await withRoot('cli-list', async ({ root }) => {
    const stateDir = join(root, 'service');
    const env = baseEnv({ SSH_MCP_SERVICE_STATE_DIR: stateDir });
    const profileA = await writeWorkspace(root, {
      fileName: '.ssh-mcp-workspace.alpha.json',
      profile: { workspaceId: 'ws-a', bindingName: 'alpha', localStateDir: './state-a' },
    });
    const profileB = await writeWorkspace(root, {
      fileName: '.ssh-mcp-workspace.beta.json',
      profile: { workspaceId: 'ws-b', bindingName: 'beta', localStateDir: './state-b' },
    });
    // writeWorkspace overwrites ssh.json each time with the same fixture connection.
    const remote = fakeRemote();
    const taskA = await startLocalTask(profileA, remote, { sessionId: 'sess-a', request: { command: 'echo a' } });
    const taskB = await startLocalTask(profileB, remote, { sessionId: 'sess-b', request: { command: 'echo b' } });
    remote.setTask(taskA.record.jobId, { state: 'running' });
    remote.setTask(taskB.record.jobId, { state: 'running' });
    const regA = registrationFor(profileA, taskA.record, { workspaceId: 'ws-a', intent: 'task a', sessionId: 'sess-a' });
    const regB = registrationFor(profileB, taskB.record, { workspaceId: 'ws-b', bindingName: 'beta', sessionId: 'sess-b', intent: 'task b' });
    await writeTaskObservationRegistration(regA, { stateDir, env: {} });
    await writeTaskObservationRegistration(regB, { stateDir, env: {} });

    const completedAt = new Date(Date.now() + 120_000).toISOString();
    const eventA = createCompletionEvent({
      eventId: eventIdFor('ws-a', 'done-a', 1),
      jobId: 'done-a',
      workspaceId: 'ws-a',
      bindingName: 'alpha',
      profilePath: profileA,
      sessionId: 'sess-a',
      intent: 'finished a',
      commandPreview: 'echo done-a',
      state: 'exited',
      exitCode: 0,
      createdAt: new Date(Date.parse(completedAt) - 1000).toISOString(),
      completedAt,
      delivery: { status: 'pending', attempts: 0 },
    });
    const eventB = createCompletionEvent({
      eventId: eventIdFor('ws-b', 'done-b', 2),
      jobId: 'done-b',
      workspaceId: 'ws-b',
      bindingName: 'beta',
      profilePath: profileB,
      sessionId: 'sess-b',
      intent: 'finished b',
      commandPreview: 'echo done-b',
      state: 'exited',
      exitCode: 1,
      createdAt: new Date(Date.parse(completedAt) - 2000).toISOString(),
      completedAt,
      delivery: { status: 'deferred', attempts: 2, lastError: 'extension offline' },
    });
    await writeCompletionEvent(eventA, { stateDir, env: {} });
    await writeCompletionEvent(eventB, { stateDir, env: {} });
    await writeFile(join(stateDir, 'inbox', 'corrupt.json'), '{bad inbox');

    const { createRuntime } = runtimeFactory(remote);
    const service = new WaitService({
      stateDir,
      idleTimeoutMs: 60_000,
      heartbeatIntervalMs: 60_000,
      processStartTime: 'test:cli-list',
      observation: observationOptions(createRuntime, { pollIntervalMs: 10, inboxScanIntervalMs: 20 }),
    });
    try {
      await service.start();
      await waitUntil(async () => {
        const listed = await service.list();
        return listed.tasks.length === 2 && listed.tasks.every(task => task.state === 'running');
      });

      const status = parseJson(await runJob(['service', 'status'], env), 'service status');
      assert.equal(status.kind, 'service-status');
      assert.equal(status.running, true);
      assert.equal(status.service.observedTasks, 2);
      assert.equal(status.service.activeTasks, 2);
      assert.equal(status.service.pendingEvents, 1);
      assert.equal(status.service.issueCount, 1);
      assert.equal(status.service.issues[0].source, 'inbox');
      assert.equal(status.service.issues[0].code, 'INVALID_JSON');
      assert.equal(status.service.draining, false);
      assert.equal(status.service.incompatibleSeen, false);

      const all = parseJson(await runJob(['service', 'list'], env), 'service list');
      assert.equal(all.kind, 'service-list');
      assert.equal(all.running, true);
      assert.equal(all.service.serviceId, service.serviceId);
      assert.equal(all.tasks.length, 2);
      assert.deepEqual(all.tasks.map(task => task.jobId).sort(), [taskA.record.jobId, taskB.record.jobId].sort());
      assert.equal(all.events.length, 2);
      assert.deepEqual(Object.fromEntries(all.events.map(event => [event.jobId, event.delivery.status])), {
        'done-a': 'pending',
        'done-b': 'deferred',
      });
      assert.equal(all.issues.length, 1);
      assert.equal(JSON.stringify(all).includes('fixture-only'), false);

      const scopedA = parseJson(await runJob([
        'service', 'list', '--workspace-id', 'ws-a', '--binding', 'alpha', '--session', 'sess-a',
      ], env), 'service list scoped a');
      assert.deepEqual(scopedA.tasks.map(task => task.jobId), [taskA.record.jobId]);
      assert.deepEqual(scopedA.events.map(event => event.jobId), ['done-a']);
      assert.equal(scopedA.issues, undefined, 'unscoped corrupt inbox issue is not leaked into a scoped list');
      assert.equal(scopedA.service.observedTasks, 2, 'service status counts remain global');

      const scopedB = parseJson(await runJob(['service', 'list', '--binding', 'beta', '--session', 'sess-b'], env), 'service list scoped b');
      assert.deepEqual(scopedB.tasks.map(task => task.jobId), [taskB.record.jobId]);
      assert.deepEqual(scopedB.events.map(event => event.jobId), ['done-b']);
      assert.equal(scopedB.events[0].delivery.status, 'deferred');
      assert.equal(scopedB.events[0].delivery.attempts, 2);

      const wire = await listWaitService({
        stateDir,
        scope: { workspaceId: 'ws-b', binding: 'beta', sessionId: 'sess-b' },
      });
      assert.equal(wire.running, true);
      assert.deepEqual(wire.tasks.map(task => task.jobId), [taskB.record.jobId]);
      assert.deepEqual(wire.events.map(event => event.jobId), ['done-b']);

      const rejectedStatusScope = await runJob(['service', 'status', '--binding', 'alpha'], env);
      assert.notEqual(rejectedStatusScope.status, 0);
      const rejectedError = JSON.parse(rejectedStatusScope.stderr.trim().split('\n').at(-1));
      assert.equal(rejectedError.code, 'INVALID_OPTION');
      const rejectedEmpty = await runJob(['service', 'list', '--workspace-id', ''], env);
      assert.notEqual(rejectedEmpty.status, 0);

      // CLI force stop preserves inbox and event ledger.
      const stopped = parseJson(await runJob(['service', 'stop', '--force'], env), 'service stop force');
      assert.equal(stopped.kind, 'service-stop');
      assert.equal(stopped.stopped, true);
      await waitUntil(async () => !(await exists(join(stateDir, 'service.json'))), 3000);
    } finally {
      await service.stop({ force: true }).catch(() => {});
    }

    // Offline list reads the persisted ledger and inbox read-only with a stable shape.
    const offline = parseJson(await runJob(['service', 'list'], env), 'offline service list');
    assert.equal(offline.kind, 'service-list');
    assert.equal(offline.running, false);
    assert.equal(offline.service, null);
    assert.deepEqual(offline.tasks.map(task => task.jobId).sort(), [taskA.record.jobId, taskB.record.jobId].sort());
    assert.deepEqual(offline.events.map(event => event.jobId).sort(), ['done-a', 'done-b'].sort());
    assert.equal(offline.tasks.find(task => task.jobId === taskA.record.jobId).sessionId, 'sess-a');
    const offlineScoped = parseJson(await runJob([
      'service', 'list', '--workspace-id', 'ws-a', '--binding', 'alpha', '--session', 'sess-a',
    ], env), 'offline scoped list');
    assert.deepEqual(offlineScoped.tasks.map(task => task.jobId), [taskA.record.jobId]);
    assert.deepEqual(offlineScoped.events.map(event => event.jobId), ['done-a']);
    assert.equal(offlineScoped.issues, undefined);

    assert.equal((await getCompletionEvent(eventA.eventId, { stateDir, env: {} })).delivery.status, 'pending');
    assert.equal((await getCompletionEvent(eventB.eventId, { stateDir, env: {} })).delivery.status, 'deferred');

    // Offline list against a missing state directory does not create state.
    const missingRoot = await mkdtemp(join(tmpdir(), 'ssh-mcp-cli-list-missing-'));
    try {
      const missingStateDir = join(missingRoot, 'never-created');
      const missingEnv = baseEnv({ SSH_MCP_SERVICE_STATE_DIR: missingStateDir });
      const empty = parseJson(await runJob(['service', 'list'], missingEnv), 'missing offline list');
      assert.equal(empty.running, false);
      assert.deepEqual(empty.tasks, []);
      assert.deepEqual(empty.events, []);
      assert.equal(await exists(missingStateDir), false);
      const missingStatus = parseJson(await runJob(['service', 'status'], missingEnv), 'missing offline status');
      assert.equal(missingStatus.running, false);
      assert.equal(missingStatus.service, null);
      assert.equal(await exists(missingStateDir), false);
    } finally {
      await rm(missingRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
    }
  });
});
