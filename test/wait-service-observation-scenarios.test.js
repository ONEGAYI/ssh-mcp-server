import { it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { WaitService } from '../build/services/wait-service-server.js';
import {
  createTaskObservationRegistration,
  writeTaskObservationRegistration,
} from '../build/services/wait-service-inbox.js';
import {
  createCompletionEvent,
  readCompletionEvents,
  writeCompletionEvent,
} from '../build/services/wait-service-events.js';
import {
  connectClient,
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

it('a confirmed first page gets one bounded head start; ack avoids SSH and a missing ack resumes the same job', async () => {
  await withRoot('first-page', async ({ root }) => {
    const { TaskObservationEngine } = await import('../build/services/wait-service-observation.js');
    const { TaskService } = await import('../build/services/task-service.js');
    const { identityStateDirectory, loadWorkspaceConfig } = await import('../build/config/workspace.js');
    const profile = await writeWorkspace(root);
    const config = await loadWorkspaceConfig(profile);
    const remote = fakeRemote();
    const tasks = new TaskService({ async call(action, args, options) {
      options.beforeSend?.();
      const result = await remote.call(action, args);
      if (action === 'task_start') options.onLaunched();
      return result;
    } }, config.localStateDir, config.identity);
    const record = await tasks.start({ sessionId: 'sess-1', command: 'echo ok', cwd: '/work' },
      { signal: new AbortController().signal, onConfirmed() {}, onQuickResult() {} });
    const dir = join(identityStateDirectory(config.localStateDir, config.identity), 'tasks', record.jobId);
    const receipt = JSON.parse(await readFile(join(dir, 'started.json'), 'utf8'));
    assert.ok(Number.isSafeInteger(receipt.quickLaunchedAt));
    assert.equal(receipt.inlineWaitMs, 10000);
    const registration = registrationFor(profile, record);
    const entry = () => ({ registration, connection: 'unknown', retryDelayMs: 0 });
    let now = receipt.quickLaunchedAt + 40;
    const observer = new TaskObservationEngine({ stateDir: join(root, 'service'),
      createRuntime: runtimeFactory(remote).createRuntime, clock: { now: () => now, setTimeout, clearTimeout } });
    try {
      const live = entry();
      // Local ack should retire a task promptly, without polling SSH during the window.
      assert.deepEqual(await observer.observeOnce(live), { nextDelayMs: 1000 });
      now = receipt.quickLaunchedAt + 1040;
      assert.deepEqual(await observer.observeOnce(live), { nextDelayMs: 1000 });
      now = receipt.quickLaunchedAt + 9800;
      assert.deepEqual(await observer.observeOnce(live), { nextDelayMs: 200 });
      assert.deepEqual(await observer.observeOnce(entry()), { nextDelayMs: 200 }); // restart keeps the deadline
      assert.deepEqual(remote.actions(), ['task_register', 'task_start']);
      now = receipt.quickLaunchedAt + 10000;
      await observer.observeOnce(live);
      await observer.observeOnce(entry()); // expired after restart
      now = receipt.quickLaunchedAt - 1;
      await observer.observeOnce(entry()); // clock moved backwards
      assert.deepEqual(remote.actions().slice(2), ['status', 'status', 'status']);
      now = receipt.quickLaunchedAt + 50;
      const startedPath = join(dir, 'started.json');
      await writeFile(startedPath, JSON.stringify({ ...receipt, inlineWaitMs: undefined }));
      assert.deepEqual(await observer.observeOnce(entry()), { nextDelayMs: 150 }); // v5.1.4 receipt
      await writeFile(startedPath, JSON.stringify({ ...receipt, inlineWaitMs: 750 }));
      const handled = entry();
      assert.deepEqual(await observer.observeOnce(handled), { nextDelayMs: 700 });
      await writeFile(join(dir, 'ack.json'), JSON.stringify({ jobId: record.jobId, acknowledgedAt: new Date().toISOString() }));
      assert.equal(await observer.observeOnce(handled), 'done');
      assert.equal(remote.actions().length, 5);
    } finally { await observer.stop(); }
  });
});

it('fresh running tasks get one early recheck, never a faster recurring poll', async () => {
  await withRoot('quick-check', async ({ root }) => {
    const { TaskObservationEngine } = await import('../build/services/wait-service-observation.js');
    const profile = await writeWorkspace(root);
    const remote = fakeRemote();
    const { record } = await startLocalTask(profile, remote);
    const registration = registrationFor(profile, record);
    const now = Date.parse(record.createdAt) + 20;
    const observer = new TaskObservationEngine({ stateDir: join(root, 'service'),
      createRuntime: runtimeFactory(remote).createRuntime, clock: { now: () => now, setTimeout, clearTimeout } });
    const entry = () => ({ registration, connection: 'unknown', retryDelayMs: 0 });
    try {
      const fresh = entry();
      assert.equal((await observer.observeOnce(fresh)).nextDelayMs, 100);
      assert.equal((await observer.observeOnce(fresh)).nextDelayMs, 1000);
      assert.equal((await observer.observeOnce({ ...entry(), connection: 'unavailable' })).nextDelayMs, 1000);
      const old = { ...registration, createdAt: new Date(now - 20000).toISOString() };
      assert.equal((await observer.observeOnce({ ...entry(), registration: old })).nextDelayMs, 1000);
      remote.setTask(record.jobId, { state: 'unknown' });
      assert.equal((await observer.observeOnce(entry())).nextDelayMs, 1000);
    } finally { await observer.stop(); }
  });
});

it('emits cancelled terminal events and keeps malformed inbox, invalid profiles and missing task records visible without crashing', async () => {
  await withRoot('issues', async ({ root }) => {
    const profilePath = await writeWorkspace(root);
    const remote = fakeRemote();
    const cancelled = await startLocalTask(profilePath, remote, { request: { command: 'sleep 60' } });
    remote.setTask(cancelled.record.jobId, { state: 'running' });
    const completedAt = Date.parse(cancelled.record.createdAt) / 1000 + 1;
    remote.complete(cancelled.record.jobId, { state: 'cancelled', completedAt });

    const stateDir = join(root, 'service');
    const cancelRegistration = registrationFor(profilePath, cancelled.record, { intent: 'cancel me' });
    const badProfileRegistration = createTaskObservationRegistration({
      profilePath: join(root, 'missing-profile.json'),
      workspaceId: 'ws-bad',
      bindingName: 'bad',
      sessionId: 'sess-bad',
      jobId: 'job-bad',
      intent: 'bad profile',
      createdAt: new Date().toISOString(),
    });
    const missingJobRegistration = createTaskObservationRegistration({
      profilePath,
      workspaceId: 'ws-obs',
      bindingName: 'alpha',
      sessionId: 'sess-missing',
      jobId: 'job-missing',
      intent: 'missing record',
      createdAt: new Date().toISOString(),
    });
    await writeTaskObservationRegistration(cancelRegistration, { stateDir, env: {} });
    await writeTaskObservationRegistration(badProfileRegistration, { stateDir, env: {} });
    await writeTaskObservationRegistration(missingJobRegistration, { stateDir, env: {} });
    await writeFile(join(stateDir, 'inbox', 'corrupt.json'), '{not json');

    const { createRuntime, tracker } = runtimeFactory(remote);
    const service = new WaitService({
      stateDir,
      idleTimeoutMs: 60000,
      heartbeatIntervalMs: 60000,
      processStartTime: 'test:obs-issues',
      observation: observationOptions(createRuntime, { inboxScanIntervalMs: 20, retryBaseMs: 15, retryMaxMs: 40 }),
    });
    const clients = [];
    try {
      await service.start();
      const client = await connectClient(stateDir);
      clients.push(client);
      await waitUntil(async () => (await readCompletionEvents({ stateDir, env: {} })).events.length === 1);
      const event = (await readCompletionEvents({ stateDir, env: {} })).events[0];
      assert.equal(event.jobId, cancelled.record.jobId);
      assert.equal(event.state, 'cancelled');
      assert.equal(event.exitCode, undefined);
      assert.deepEqual((await readdir(join(stateDir, 'inbox'))).sort(), [
        `${badProfileRegistration.registrationId}.json`,
        `${missingJobRegistration.registrationId}.json`,
        'corrupt.json',
      ].sort());

      await waitUntil(async () => {
        const status = await client.status();
        return (status.issues ?? []).some(issue => issue.code === 'PROFILE_LOAD_FAILED')
          && (status.issues ?? []).some(issue => issue.code === 'TASK_RECORD_MISSING');
      });
      const status = await client.status();
      assert.ok(status.issueCount >= 3, `issueCount=${status.issueCount}`);
      assert.equal(status.issueCount, status.issues.length);
      const codes = status.issues.map(issue => `${issue.source}:${issue.code}`);
      assert.ok(codes.includes('inbox:INVALID_JSON'));
      assert.ok(codes.includes('observation:PROFILE_LOAD_FAILED'));
      assert.ok(codes.includes('observation:TASK_RECORD_MISSING'));
      assert.equal(typeof status.lastError, 'string');
      assert.equal(status.connectionUnavailable, 0);

      const unscoped = await client.list();
      assert.equal(unscoped.events.length, 1);
      assert.equal(unscoped.events[0].jobId, cancelled.record.jobId);
      assert.ok((unscoped.issues ?? []).length >= 3);

      const missingScope = await client.list({ workspaceId: 'ws-obs', binding: 'alpha', sessionId: 'sess-missing' });
      assert.deepEqual(missingScope.tasks.map(task => task.jobId), ['job-missing']);
      assert.equal(missingScope.tasks[0].connection, 'unknown');
      assert.match(missingScope.tasks[0].lastError, /missing|invalid/i);
      assert.deepEqual((missingScope.issues ?? []).map(issue => issue.code), ['TASK_RECORD_MISSING']);
      assert.deepEqual(missingScope.events, []);

      const badScope = await client.list({ sessionId: 'sess-bad' });
      assert.deepEqual(badScope.tasks.map(task => task.jobId), ['job-bad']);
      assert.deepEqual((badScope.issues ?? []).map(issue => issue.code), ['PROFILE_LOAD_FAILED']);

      const otherScope = await client.list({ sessionId: 'sess-other' });
      assert.deepEqual(otherScope.tasks, []);
      assert.deepEqual(otherScope.events, []);
      assert.equal(otherScope.issues, undefined);
      assert.equal(JSON.stringify(unscoped).includes('must-not-leak'), false);

      const attemptsBefore = tracker.created.filter(path => path.includes('missing-profile')).length;
      await realDelay(100);
      const attemptsAfter = tracker.created.filter(path => path.includes('missing-profile')).length;
      assert.ok(attemptsBefore >= 1);
      assert.ok(attemptsAfter - attemptsBefore <= 6, `profile retry spun: ${attemptsAfter - attemptsBefore}`);
      assert.equal((await client.status()).running, undefined);
    } finally {
      await service.stop({ force: true }).catch(() => {});
    }
  });
});

it('backs off and recovers after connection failures while exposing connectionUnavailable and lastContactAt', async () => {
  await withRoot('disconnect', async ({ root }) => {
    const profilePath = await writeWorkspace(root);
    const remote = fakeRemote();
    const { record } = await startLocalTask(profilePath, remote);
    remote.setTask(record.jobId, { state: 'running' });
    const stateDir = join(root, 'service');
    const registration = registrationFor(profilePath, record, { intent: 'flaky connection' });
    await writeTaskObservationRegistration(registration, { stateDir, env: {} });
    const { createRuntime } = runtimeFactory(remote);
    const service = new WaitService({
      stateDir,
      idleTimeoutMs: 60000,
      heartbeatIntervalMs: 60000,
      processStartTime: 'test:obs-disconnect',
      observation: observationOptions(createRuntime, {
        pollIntervalMs: 5,
        inboxScanIntervalMs: 200,
        retryBaseMs: 15,
        retryMaxMs: 60,
      }),
    });
    const clients = [];
    try {
      await service.start();
      const client = await connectClient(stateDir);
      clients.push(client);
      await waitUntil(async () => {
        const task = (await client.list()).tasks[0];
        return task?.state === 'running' && task.connection === 'available' && typeof task.lastContactAt === 'string';
      });
      const healthy = (await client.list()).tasks[0];
      assert.equal((await client.status()).issueCount, 0);

      remote.fail(record.jobId, Object.assign(new Error('SSH connection failed'), {
        code: 'SSH_CONNECTION_FAILED',
        retriable: true,
      }));
      await waitUntil(async () => {
        const task = (await client.list()).tasks[0];
        return task?.connection === 'unavailable' && typeof task.lastError === 'string';
      });
      const degraded = (await client.list()).tasks[0];
      assert.ok(Date.parse(degraded.lastContactAt) >= Date.parse(healthy.lastContactAt));
      assert.match(degraded.lastError, /SSH connection failed|SSH_CONNECTION_FAILED/);
      const degradedStatus = await client.status();
      assert.ok(degradedStatus.issueCount >= 1);
      assert.equal(degradedStatus.connectionUnavailable, 1);
      assert.match(degradedStatus.lastError, /SSH connection failed|SSH_CONNECTION_FAILED/);
      const callsAtStart = remote.calls.filter(call => call.action === 'status').length;
      await realDelay(130);
      const callsAtEnd = remote.calls.filter(call => call.action === 'status').length;
      assert.ok(callsAtEnd - callsAtStart <= 12, `retry loop hammered the remote: ${callsAtEnd - callsAtStart}`);
      const stillDegraded = (await client.list()).tasks[0];
      assert.equal(stillDegraded.connection, 'unavailable');
      assert.equal(stillDegraded.lastContactAt, degraded.lastContactAt, 'outage never advances lastContactAt');

      const completedAt = Date.parse(record.createdAt) / 1000 + 4;
      remote.complete(record.jobId, { completedAt });
      await waitUntil(async () => (await readCompletionEvents({ stateDir, env: {} })).events.length === 1);
      await waitUntil(async () => {
        const status = await client.status();
        return status.observedTasks === 0 && status.activeTasks === 0 && status.pendingEvents === 1;
      });
      const recovered = await client.status();
      assert.equal(recovered.issueCount, 0);
      assert.equal(recovered.connectionUnavailable, 0);
      assert.deepEqual((await client.list()).events.map(event => event.jobId), [record.jobId]);
      assert.equal(remote.actions().filter(action => action === 'task_register').length, 1);
      assert.equal(remote.actions().filter(action => action === 'task_start').length, 1);
    } finally {
      await service.stop({ force: true }).catch(() => {});
    }
  });
});

it('restarts from inbox and ledger without re-registering or re-executing tasks and never duplicates events', async () => {
  await withRoot('restart', async ({ root }) => {
    const profilePath = await writeWorkspace(root);
    const remote = fakeRemote();
    const { record } = await startLocalTask(profilePath, remote);
    remote.setTask(record.jobId, { state: 'running' });
    const stateDir = join(root, 'service');
    const registration = registrationFor(profilePath, record, { intent: 'crash recovery' });
    await writeTaskObservationRegistration(registration, { stateDir, env: {} });
    const first = runtimeFactory(remote);
    const service1 = new WaitService({
      stateDir,
      idleTimeoutMs: 60000,
      heartbeatIntervalMs: 60000,
      processStartTime: 'test:obs-restart-1',
      observation: observationOptions(first.createRuntime),
    });
    try {
      await service1.start();
      await waitUntil(async () => {
        const listed = await service1.list();
        return listed.tasks[0]?.state === 'running';
      });
      await service1.stop({ force: true });
    } catch (error) {
      await service1.stop({ force: true }).catch(() => {});
      throw error;
    }
    assert.equal(first.tracker.closed, 1);
    assert.deepEqual(await readdir(join(stateDir, 'inbox')), [`${registration.registrationId}.json`]);
    assert.deepEqual((await readCompletionEvents({ stateDir, env: {} })).events, []);
    assert.equal(remote.actions().filter(action => action === 'task_register').length, 1);
    assert.equal(remote.actions().filter(action => action === 'task_start').length, 1);

    const completedAt = Date.parse(record.createdAt) / 1000 + 6;
    remote.complete(record.jobId, { completedAt });
    const second = runtimeFactory(remote);
    const service2 = new WaitService({
      stateDir,
      idleTimeoutMs: 60000,
      heartbeatIntervalMs: 60000,
      processStartTime: 'test:obs-restart-2',
      observation: observationOptions(second.createRuntime),
    });
    try {
      await service2.start();
      await waitUntil(async () => (await readCompletionEvents({ stateDir, env: {} })).events.length === 1);
      assert.deepEqual(await readdir(join(stateDir, 'inbox')), []);
      assert.equal(remote.actions().filter(action => action === 'task_register').length, 1);
      assert.equal(remote.actions().filter(action => action === 'task_start').length, 1);
      await service2.stop({ force: true });
    } catch (error) {
      await service2.stop({ force: true }).catch(() => {});
      throw error;
    }
    assert.equal(second.tracker.closed, 1);

    // Crash window: event already exists but inbox cleanup did not finish.
    const existingCompletedAt = new Date().toISOString();
    const existingEventId = createHash('sha256')
      .update(JSON.stringify(['ws-existing', 'job-existing', 'exited', 1])).digest('hex');
    const existingEvent = createCompletionEvent({
      eventId: existingEventId,
      jobId: 'job-existing',
      workspaceId: 'ws-existing',
      bindingName: 'alpha',
      profilePath,
      sessionId: 'sess-existing',
      intent: 'existing event',
      commandPreview: 'echo existing',
      state: 'exited',
      exitCode: 0,
      createdAt: new Date(Date.parse(existingCompletedAt) - 1000).toISOString(),
      completedAt: existingCompletedAt,
    });
    await writeCompletionEvent(existingEvent, { stateDir, env: {} });
    const existingRegistration = createTaskObservationRegistration({
      profilePath,
      workspaceId: 'ws-existing',
      bindingName: 'alpha',
      sessionId: 'sess-existing',
      jobId: 'job-existing',
      intent: 'existing event',
      createdAt: existingEvent.createdAt,
    });
    await writeTaskObservationRegistration(existingRegistration, { stateDir, env: {} });
    const callsBefore = remote.calls.length;
    const third = runtimeFactory(remote);
    const service3 = new WaitService({
      stateDir,
      idleTimeoutMs: 60000,
      heartbeatIntervalMs: 60000,
      processStartTime: 'test:obs-restart-3',
      observation: observationOptions(third.createRuntime),
    });
    try {
      await service3.start();
      await waitUntil(async () => (await readdir(join(stateDir, 'inbox'))).length === 0);
      const events = (await readCompletionEvents({ stateDir, env: {} })).events;
      assert.equal(events.length, 2);
      assert.equal(events.filter(event => event.jobId === 'job-existing').length, 1);
      assert.equal(remote.calls.slice(callsBefore).filter(call => call.request?.jobId === 'job-existing').length, 0);
      assert.equal(third.tracker.created.length, 0, 'existing event cleanup does not load a runtime');
      const status = await service3.status;
      assert.equal(status.issueCount, 0);
    } finally {
      await service3.stop({ force: true }).catch(() => {});
    }
  });
});
