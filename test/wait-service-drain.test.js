import { it } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { WaitService } from '../build/services/wait-service-server.js';
import { connectWaitService } from '../build/services/wait-service-client.js';
import {
  probeWaitServiceEndpoint,
  waitServicePaths,
} from '../build/services/wait-service-common.js';
import {
  ensureWaitService,
  stopWaitService,
} from '../build/services/wait-service-admin.js';
import { writeTaskObservationRegistration } from '../build/services/wait-service-inbox.js';
import { identityStateDirectory } from '../build/config/workspace.js';
import {
  createCompletionEvent,
  getCompletionEvent,
  readCompletionEvents,
  writeCompletionEvent,
} from '../build/services/wait-service-events.js';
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
  connectClient,
} from './fixtures/wait-service-observation.mjs';

const packageJson = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));

function fakeClock(start = Date.now()) {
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

const flush = (ms = 40) => realDelay(ms);

it('uses active tasks and immediate events to hold the idle lease, then exits after events become deferred and keeps the ledger', async () => {
  await withRoot('idle', async ({ root }) => {
    const profilePath = await writeWorkspace(root);
    const remote = fakeRemote();
    const { config, record } = await startLocalTask(profilePath, remote);
    remote.setTask(record.jobId, { state: 'running' });
    const stateDir = join(root, 'service');
    const registration = registrationFor(profilePath, record, { intent: 'idle lease' });
    await writeTaskObservationRegistration(registration, { stateDir, env: {} });
    const clock = fakeClock();
    const first = runtimeFactory(remote);
    const service = new WaitService({
      stateDir,
      clock,
      idleTimeoutMs: 1000,
      heartbeatIntervalMs: 60_000,
      processStartTime: 'test:idle-1',
      observation: observationOptions(first.createRuntime, {
        deliveryWindowMs: 5000,
        inboxScanIntervalMs: 50,
      }),
    });
    const paths = waitServicePaths(stateDir);
    try {
      await service.start();
      const client = await connectClient(stateDir);
      try {
        await waitUntil(async () => {
          const listed = await client.list();
          return listed.tasks[0]?.state === 'running';
        });
        const running = await client.status();
        assert.equal(running.observedTasks, 1);
        assert.equal(running.activeTasks, 1);
        assert.equal(running.pendingEvents, 0);

        // An active observation prevents idle exit far beyond the idle window.
        clock.advance(10_000);
        await flush();
        assert.equal(await probeWaitServiceEndpoint(paths.endpoint, 200), true);
        assert.equal((await client.status()).observedTasks, 1);

        // Terminal task writes a pending event; inside the retry window it also blocks idle exit.
        const completedAt = clock.now() / 1000 + 1;
        remote.complete(record.jobId, { completedAt });
        await waitUntil(async () => (await readCompletionEvents({ stateDir, env: {} })).events.length === 1);
        await waitUntil(async () => {
          const status = await client.status();
          return status.observedTasks === 0 && status.activeTasks === 0 && status.pendingEvents === 1;
        });
        assert.deepEqual(await readdir(join(stateDir, 'inbox')), []);
        const event = (await readCompletionEvents({ stateDir, env: {} })).events[0];
        assert.equal(event.delivery.status, 'pending');

        // 1.5s past completion is still inside the 5s window; idleTimeout=1s must not exit.
        clock.advance(1500);
        await flush();
        assert.equal(await probeWaitServiceEndpoint(paths.endpoint, 200), true);
        assert.equal((await getCompletionEvent(event.eventId, { stateDir, env: {} })).delivery.status, 'pending');

        // Past the delivery window the event becomes deferred; the idle window then starts.
        clock.advance(5000);
        await waitUntil(async () => (await getCompletionEvent(event.eventId, { stateDir, env: {} })).delivery.status === 'deferred');
        await waitUntil(async () => (await client.status()).pendingEvents === 0);
        assert.equal(await probeWaitServiceEndpoint(paths.endpoint, 200), true);
        assert.equal(first.tracker.closed, 0);

        clock.advance(1001);
        await Promise.race([
          service.whenClosed,
          realDelay(2000).then(() => { throw new Error('service did not exit after idle window'); }),
        ]);
      } finally {
        client.close();
      }
    } finally {
      await service.stop({ force: true }).catch(() => {});
    }
    assert.equal(first.tracker.closed, 1, 'idle shutdown closes cached isolated runtimes');
    assert.equal(await probeWaitServiceEndpoint(paths.endpoint, 100), false);
    assert.equal(clock.pending(), 0, 'idle shutdown clears observer and service clock timers');
    const preserved = (await readCompletionEvents({ stateDir, env: {} })).events;
    assert.equal(preserved.length, 1);
    assert.equal(preserved[0].delivery.status, 'deferred');
    const preservedRecord = JSON.parse(await readFile(
      join(identityStateDirectory(config.localStateDir, config.identity), 'tasks', record.jobId, 'record.json'), 'utf8'));
    assert.equal(preservedRecord.jobId, record.jobId);
    await assert.rejects(readFile(join(root, 'service', 'service.json')), { code: 'ENOENT' });

    // A fresh service treats deferred events as non-blocking and preserves them through another idle exit.
    const clock2 = fakeClock(Date.now());
    const second = runtimeFactory(remote);
    const restarted = new WaitService({
      stateDir,
      clock: clock2,
      idleTimeoutMs: 1000,
      heartbeatIntervalMs: 60_000,
      processStartTime: 'test:idle-2',
      observation: observationOptions(second.createRuntime, { deliveryWindowMs: 5000 }),
    });
    try {
      await restarted.start();
      const status = await restarted.status;
      assert.equal(status.pendingEvents, 0);
      assert.equal(status.observedTasks, 0);
      const listed = await restarted.list();
      assert.equal(listed.events.length, 1);
      assert.equal(listed.events[0].delivery.status, 'deferred');
      clock2.advance(1001);
      await Promise.race([
        restarted.whenClosed,
        realDelay(2000).then(() => { throw new Error('restarted service did not idle-exit on deferred ledger'); }),
      ]);
    } finally {
      await restarted.stop({ force: true }).catch(() => {});
    }
    assert.equal((await readCompletionEvents({ stateDir, env: {} })).events[0].delivery.status, 'deferred');
  });
});

it('reuses a running service for new registrations inside the idle window', async () => {
  await withRoot('idle-reuse', async ({ root }) => {
    const profilePath = await writeWorkspace(root);
    const remote = fakeRemote();
    const { record } = await startLocalTask(profilePath, remote);
    remote.setTask(record.jobId, { state: 'running' });
    const stateDir = join(root, 'service');
    const clock = fakeClock();
    const { createRuntime } = runtimeFactory(remote);
    const service = new WaitService({
      stateDir,
      clock,
      idleTimeoutMs: 2000,
      heartbeatIntervalMs: 60_000,
      processStartTime: 'test:idle-reuse',
      observation: observationOptions(createRuntime, { inboxScanIntervalMs: 15, pollIntervalMs: 10 }),
    });
    const clients = [];
    try {
      await service.start();
      const initial = await connectClient(stateDir);
      clients.push(initial);
      const serviceId = (await initial.status()).serviceId;
      clock.advance(1500);
      await flush();
      assert.equal(await probeWaitServiceEndpoint(waitServicePaths(stateDir).endpoint, 200), true);

      const registration = registrationFor(profilePath, record, { intent: 'late registration' });
      await writeTaskObservationRegistration(registration, { stateDir, env: {} });
      await waitUntil(async () => (await initial.list()).tasks.length === 1);
      const status = await initial.status();
      assert.equal(status.serviceId, serviceId);
      assert.equal(status.observedTasks, 1);
      assert.equal(status.activeTasks, 1);
      clock.advance(10_000);
      await flush();
      assert.equal(await probeWaitServiceEndpoint(waitServicePaths(stateDir).endpoint, 200), true);
      const still = await connectClient(stateDir);
      clients.push(still);
      assert.equal((await still.status()).serviceId, serviceId);
    } finally {
      for (const client of clients) client.close();
      await service.stop({ force: true }).catch(() => {});
    }
  });
});

it('drain waits for observed work to finish while force keeps inbox and ledger intact without cancelling remote tasks', async () => {
  await withRoot('stop', async ({ root }) => {
    const profilePath = await writeWorkspace(root);
    const remote = fakeRemote();
    const { record } = await startLocalTask(profilePath, remote);
    remote.setTask(record.jobId, { state: 'running' });
    const stateDir = join(root, 'service');
    const registration = registrationFor(profilePath, record, { intent: 'drain target' });
    await writeTaskObservationRegistration(registration, { stateDir, env: {} });
    const { createRuntime, tracker } = runtimeFactory(remote);
    const service = new WaitService({
      stateDir,
      idleTimeoutMs: 60_000,
      heartbeatIntervalMs: 60_000,
      processStartTime: 'test:stop-drain',
      observation: observationOptions(createRuntime, { pollIntervalMs: 10, inboxScanIntervalMs: 20, deliveryWindowMs: 0 }),
    });
    try {
      await service.start();
      await waitUntil(async () => (await service.status).activeTasks === 1);
      const stopping = service.stop({ drain: true, timeoutMs: 3000 });
      let settled = false;
      stopping.then(() => { settled = true; });
      await realDelay(50);
      assert.equal(settled, false, 'drain waits while an observed task is active');

      remote.complete(record.jobId, { completedAt: Date.now() / 1000 });
      await Promise.race([
        stopping,
        realDelay(3000).then(() => { throw new Error('drain did not finish after work completed'); }),
      ]);
      assert.equal(settled, true);
    } finally {
      await service.stop({ force: true }).catch(() => {});
    }
    assert.equal(tracker.closed, 1);
    const events = (await readCompletionEvents({ stateDir, env: {} })).events;
    assert.equal(events.length, 1);
    assert.equal(events[0].jobId, record.jobId);
    assert.deepEqual(await readdir(join(stateDir, 'inbox')), []);
    assert.equal(remote.actions().includes('cancel'), false, 'stopping the service never cancels remote tasks');
    assert.equal(remote.actions().filter(action => action === 'task_register').length, 1);
    assert.equal(remote.actions().filter(action => action === 'task_start').length, 1);
    await assert.rejects(readFile(join(stateDir, 'service.json')), { code: 'ENOENT' });
  });

  await withRoot('stop-force', async ({ root }) => {
    const profilePath = await writeWorkspace(root);
    const remote = fakeRemote();
    const { record } = await startLocalTask(profilePath, remote);
    remote.setTask(record.jobId, { state: 'running' });
    const stateDir = join(root, 'service');
    const registration = registrationFor(profilePath, record, { intent: 'force target' });
    await writeTaskObservationRegistration(registration, { stateDir, env: {} });
    const { createRuntime, tracker } = runtimeFactory(remote);
    const service = new WaitService({
      stateDir,
      idleTimeoutMs: 60_000,
      heartbeatIntervalMs: 60_000,
      processStartTime: 'test:stop-force',
      observation: observationOptions(createRuntime, { pollIntervalMs: 10, inboxScanIntervalMs: 20 }),
    });
    try {
      await service.start();
      await waitUntil(async () => (await service.status).activeTasks === 1 && tracker.created.length === 1);
      await waitUntil(async () => (await service.list()).tasks[0]?.state === 'running');
      const started = Date.now();
      await service.stop({ force: true });
      assert.ok(Date.now() - started < 1500);
    } finally {
      await service.stop({ force: true }).catch(() => {});
    }
    assert.equal(tracker.closed, 1);
    assert.deepEqual(await readdir(join(stateDir, 'inbox')), [`${registration.registrationId}.json`]);
    assert.deepEqual((await readCompletionEvents({ stateDir, env: {} })).events, []);
    assert.equal(remote.actions().includes('cancel'), false);
    await assert.rejects(readFile(join(stateDir, 'service.json')), { code: 'ENOENT' });
  });
});

it('reuses a compatible service and switches an idle incompatible service via ensure after it releases the endpoint', async () => {
  await withRoot('compatible', async ({ root }) => {
    const stateDir = join(root, 'service');
    const service = new WaitService({
      stateDir,
      buildVersion: packageJson.version,
      protocolVersion: 1,
      idleTimeoutMs: 60_000,
      heartbeatIntervalMs: 60_000,
      processStartTime: 'test:compat',
    });
    try {
      await service.start();
      const ensured = await ensureWaitService({ stateDir, buildVersion: packageJson.version, protocolVersion: 1 });
      assert.equal(ensured.running, true);
      assert.equal(ensured.started, false);
      assert.equal(ensured.service.serviceId, service.serviceId);
      assert.equal(ensured.service.buildVersion, packageJson.version);
    } finally {
      await service.stop({ force: true }).catch(() => {});
    }
  });

  await withRoot('switch-idle', async ({ root }) => {
    const stateDir = join(root, 'service');
    const paths = waitServicePaths(stateDir);
    const deferredCompletedAt = new Date().toISOString();
    const oldEvent = createCompletionEvent({
      eventId: 'a'.repeat(64),
      jobId: 'job-old',
      workspaceId: 'ws-old',
      bindingName: 'alpha',
      profilePath: join(root, '.ssh-mcp-workspace.alpha.json'),
      sessionId: 'sess-old',
      intent: 'legacy event',
      commandPreview: 'echo old',
      state: 'exited',
      exitCode: 0,
      createdAt: new Date(Date.parse(deferredCompletedAt) - 1000).toISOString(),
      completedAt: deferredCompletedAt,
      delivery: { status: 'deferred', attempts: 2 },
    });
    await writeCompletionEvent(oldEvent, { stateDir, env: {} });
    const oldService = new WaitService({
      stateDir,
      buildVersion: '9.9.9',
      protocolVersion: 1,
      idleTimeoutMs: 60_000,
      heartbeatIntervalMs: 60_000,
      processStartTime: 'test:old-idle',
    });
    try {
      await oldService.start();
      assert.equal(oldService.status.pendingEvents, 0);
      const ensured = await ensureWaitService({ stateDir });
      assert.equal(ensured.running, true);
      assert.equal(ensured.started, true);
      assert.equal(ensured.service.buildVersion, packageJson.version);
      assert.equal(ensured.service.protocolVersion, 2);
      assert.notEqual(ensured.service.serviceId, oldService.serviceId);
      await oldService.whenClosed;
      const registry = JSON.parse(await readFile(paths.registryPath, 'utf8'));
      assert.equal(registry.serviceId, ensured.service.serviceId);
      const client = await connectWaitService({ stateDir, clientType: 'cli' });
      try {
        assert.equal((await client.status()).serviceId, ensured.service.serviceId);
        const listed = await client.list();
        assert.equal(listed.events.length, 1);
        assert.equal(listed.events[0].jobId, 'job-old');
        assert.equal(listed.events[0].delivery.status, 'deferred');
      } finally {
        client.close();
      }
      const stopped = await stopWaitService({ stateDir, force: true });
      assert.equal(stopped.stopped, true);
      await waitUntil(async () => !(await probeWaitServiceEndpoint(paths.endpoint, 100)), 3000);
    } finally {
      await oldService.stop({ force: true }).catch(() => {});
      await stopWaitService({ stateDir, force: true, waitTimeoutMs: 1000 }).catch(() => {});
    }
  });
});

it('an accepted start keeps its lease across the idle deadline until observation takes over', async () => {
  await withRoot('start-lease', async ({ root }) => {
    const profilePath = await writeWorkspace(root);
    const remote = fakeRemote();
    const { createRuntime } = runtimeFactory(remote);
    const stateDir = join(root, 'service');
    const clock = fakeClock();
    let release, entered;
    const blocked = new Promise(resolve => { release = resolve; });
    const starting = new Promise(resolve => { entered = resolve; });
    const service = new WaitService({
      stateDir, clock, idleTimeoutMs: 100, processStartTime: 'test:starting',
      taskRuntimeFactory: async path => {
        const runtime = await createRuntime(path);
        return { ...runtime, async start(request) { entered(); await blocked; return runtime.tasks.start(request); } };
      },
    });
    await service.start();
    const client = await connectWaitService({ stateDir, clientType: 'cli' });
    try {
      const result = client.startTask({ profilePath, sessionId: 'sess-1', command: 'echo ok' });
      await starting;
      clock.advance(101);
      await assert.rejects(connectWaitService({ stateDir, clientType: 'cli', buildVersion: 'replacement' }),
        { code: 'SERVICE_VERSION_BUSY' });
      release();
      assert.equal((await result).jobId, 'job-1');
      assert.equal((await client.status()).observedTasks, 1);
    } finally { release(); client.close(); await service.stop({ force: true }); }
  });
});

it('drain exits when inbox maintenance expires the last event before the window timer runs', async () => {
  await withRoot('drain-expiry', async ({ root }) => {
    const profilePath = await writeWorkspace(root);
    const remote = fakeRemote();
    const { record } = await startLocalTask(profilePath, remote);
    const stateDir = join(root, 'service');
    const clock = fakeClock();
    let elapsed = 0;
    const service = new WaitService({
      stateDir, buildVersion: 'prior', processStartTime: 'test:drain-expiry',
      clock: { ...clock, now: () => clock.now() + elapsed },
      observation: observationOptions(runtimeFactory(remote).createRuntime, { deliveryWindowMs: 2000 }),
    });
    await writeTaskObservationRegistration(registrationFor(profilePath, record), { stateDir });
    try {
      await service.start();
      await assert.rejects(ensureWaitService({ stateDir }), { code: 'SERVICE_VERSION_BUSY' });
      remote.complete(record.jobId, { completedAt: clock.now() / 1000 });
      await waitUntil(() => service.status.observedTasks === 0 && service.status.pendingEvents === 1);
      elapsed = 3000; // Advance wall time without firing the clock's timeout callback.
      await waitUntil(async () => (await readCompletionEvents({ stateDir })).events[0]?.delivery.status === 'deferred');
      await waitUntil(async () => !(await probeWaitServiceEndpoint(service.paths.endpoint, 100)), 1500);
    } finally { await service.stop({ force: true }); }
  });
});

for (const inFlight of [false, true]) {
  it('review: damaged history preserves pending data but bounds the drain lease, inFlight=' + inFlight, async () => {
    await withRoot('damaged-drain', async ({ root }) => {
      const stateDir = join(root, 'service');
      const clock = fakeClock();
      let elapsed = 0;
      const at = new Date(clock.now()).toISOString();
      const delivery = inFlight
        ? { status: 'pending', attempts: 1, requestId: 'attempt', wakePending: true, attemptAt: at }
        : { status: 'pending', attempts: 0 };
      const { path } = await writeCompletionEvent(createCompletionEvent({
        eventId: 'a'.repeat(64), jobId: 'pending', workspaceId: 'alpha', sessionId: 'session',
        profilePath: await writeWorkspace(root), commandPreview: 'echo', intent: 'test', state: 'exited',
        createdAt: at, completedAt: at, delivery,
      }), { stateDir });
      const original = await readFile(path);
      const corrupt = join(stateDir, 'events', 'b'.repeat(64) + '.json');
      await writeFile(corrupt, '{');
      const service = new WaitService({
        stateDir, buildVersion: 'prior', processStartTime: 'test:damaged',
        clock: { ...clock, now: () => clock.now() + elapsed },
        observation: { inboxScanIntervalMs: 20 }, deliveryWindowMs: 2000, consumeTimeoutMs: 4000,
      });
      try {
        await service.start();
        await assert.rejects(ensureWaitService({ stateDir }), { code: 'SERVICE_VERSION_BUSY' });
        elapsed = inFlight ? 3000 : 1000;
        await realDelay(80);
        assert.ok(await probeWaitServiceEndpoint(service.paths.endpoint, 100));
        elapsed += 1500;
        await waitUntil(async () => !(await probeWaitServiceEndpoint(service.paths.endpoint, 100)), 1500);
        assert.deepEqual(await readFile(path), original);
        assert.equal(await readFile(corrupt, 'utf8'), '{');
      } finally { await service.stop({ force: true }); }
    });
  });
}

it('a draining version leaves late inbox registrations for the replacement service', async () => {
  await withRoot('version-handoff', async ({ root }) => {
    const profilePath = await writeWorkspace(root);
    const remote = fakeRemote();
    const first = await startLocalTask(profilePath, remote);
    const late = await startLocalTask(profilePath, remote);
    const stateDir = join(root, 'service');
    const { createRuntime } = runtimeFactory(remote);
    const service = new WaitService({ stateDir, buildVersion: 'prior', processStartTime: 'test:prior',
      observation: observationOptions(createRuntime, { inboxScanIntervalMs: 10, deliveryWindowMs: 80 }) });
    await writeTaskObservationRegistration(registrationFor(profilePath, first.record), { stateDir });
    try {
      await service.start();
      await assert.rejects(ensureWaitService({ stateDir }), { code: 'SERVICE_VERSION_BUSY' });
      await writeTaskObservationRegistration(registrationFor(profilePath, late.record), { stateDir });
      remote.complete(first.record.jobId);
      await waitUntil(async () => (await readCompletionEvents({ stateDir })).events[0]?.delivery.status === 'deferred');
      assert.equal(service.status.observedTasks, 0);
      assert.equal((await readdir(join(stateDir, 'inbox'))).length, 1);
    } finally { await service.stop({ force: true }); }
    const next = new WaitService({ stateDir, processStartTime: 'test:next', observation: observationOptions(createRuntime) });
    try {
      await next.start();
      await waitUntil(async () => (await next.list()).tasks.some(t => t.jobId === late.record.jobId));
    } finally { await next.stop({ force: true }); }
  });
});

it('keeps a busy incompatible service alive, returns SERVICE_VERSION_BUSY, drains after immediate events and hands off to the new version', async () => {
  await withRoot('drain-busy', async ({ root }) => {
    const profilePath = await writeWorkspace(root, { profile: { workspaceId: 'ws-busy' } });
    const remote = fakeRemote();
    const first = await startLocalTask(profilePath, remote, { request: { command: 'sleep 60' } });
    remote.setTask(first.record.jobId, { state: 'running' });
    const second = await startLocalTask(profilePath, remote, { request: { command: 'echo next' } });
    remote.setTask(second.record.jobId, { state: 'running' });
    const stateDir = join(root, 'service');
    const paths = waitServicePaths(stateDir);
    const registration = registrationFor(profilePath, first.record, {
      workspaceId: 'ws-busy',
      intent: 'busy task',
    });
    await writeTaskObservationRegistration(registration, { stateDir, env: {} });
    const { createRuntime, tracker } = runtimeFactory(remote);
    const oldService = new WaitService({
      stateDir,
      buildVersion: '9.9.9',
      protocolVersion: 1,
      idleTimeoutMs: 60_000,
      heartbeatIntervalMs: 60_000,
      processStartTime: 'test:old-busy',
      observation: observationOptions(createRuntime, {
        pollIntervalMs: 10,
        inboxScanIntervalMs: 20,
        deliveryWindowMs: 250,
      }),
    });
    try {
      await oldService.start();
      await waitUntil(async () => {
        const status = await oldService.status;
        return status.observedTasks === 1 && status.activeTasks === 1
          && (await oldService.list()).tasks[0]?.state === 'running';
      });
      await assert.rejects(
        ensureWaitService({ stateDir }),
        error => {
          assert.equal(error.code, 'SERVICE_VERSION_BUSY');
          assert.equal(error.details?.serviceProtocolVersion, 1);
          assert.equal(error.details?.serviceBuildVersion, '9.9.9');
          assert.equal(error.details?.activeTasks, 1);
          assert.equal(error.details?.observedTasks, 1);
          assert.equal(error.details?.pendingEvents, 0);
          assert.equal(error.details?.draining, true);
          return true;
        },
      );
      assert.equal(await probeWaitServiceEndpoint(paths.endpoint, 200), true);
      const drainingStatus = oldService.status;
      assert.equal(drainingStatus.draining, true);
      assert.equal(drainingStatus.incompatibleSeen, true);
      assert.equal(drainingStatus.observedTasks, 1);
      assert.equal(drainingStatus.activeTasks, 1);

      const oldClient = await connectWaitService({
        stateDir,
        clientType: 'mcp',
        buildVersion: '9.9.9',
        protocolVersion: 1,
      });
      try {
        const listed = await oldClient.list({
          workspaceId: 'ws-busy', binding: 'alpha', sessionId: first.record.sessionId,
        });
        assert.deepEqual(listed.tasks.map(task => task.jobId), [first.record.jobId]);
        assert.equal(listed.tasks[0].state, 'running');
        await assert.rejects(oldClient.registerTask(registration), error => {
          assert.equal(error.code, 'SERVICE_VERSION_BUSY');
          assert.equal(error.details?.draining, true);
          return true;
        });
      } finally {
        oldClient.close();
      }

      remote.complete(first.record.jobId, { completedAt: Date.now() / 1000 });
      await waitUntil(async () => (await readCompletionEvents({ stateDir, env: {} })).events.length === 1);
      assert.equal(await probeWaitServiceEndpoint(paths.endpoint, 200), true, 'immediate pending event keeps the old service alive');
      await waitUntil(async () => {
        const events = (await readCompletionEvents({ stateDir, env: {} })).events;
        return events[0]?.delivery.status === 'deferred';
      }, 8000);
      await Promise.race([
        oldService.whenClosed,
        realDelay(5000).then(() => { throw new Error('busy old service did not exit promptly after draining'); }),
      ]);
      assert.deepEqual(await readdir(join(stateDir, 'inbox')), []);
      assert.equal(tracker.closed, 1);
      assert.equal(await probeWaitServiceEndpoint(paths.endpoint, 100), false);
      const preservedEvents = (await readCompletionEvents({ stateDir, env: {} })).events;
      assert.equal(preservedEvents.length, 1);
      assert.equal(preservedEvents[0].delivery.status, 'deferred');

      // A new-version ensure starts after the old service released its endpoint and reads the old ledger.
      const ensured = await ensureWaitService({ stateDir });
      assert.equal(ensured.running, true);
      assert.equal(ensured.started, true);
      assert.equal(ensured.service.buildVersion, packageJson.version);
      assert.notEqual(ensured.service.serviceId, oldService.serviceId);
      const newClient = await connectWaitService({ stateDir, clientType: 'cli' });
      try {
        const beforeCompletion = await newClient.list();
        assert.equal(beforeCompletion.events.length, 1);
        assert.equal(beforeCompletion.events[0].jobId, first.record.jobId);
        assert.equal(beforeCompletion.events[0].delivery.status, 'deferred');
      } finally {
        newClient.close();
      }
      let stopped = await stopWaitService({ stateDir, force: true });
      assert.equal(stopped.stopped, true);
      await waitUntil(async () => !(await probeWaitServiceEndpoint(paths.endpoint, 100)), 3000);

      // A new-version in-process service reads the old task record from the inbox and observes it.
      const nextRegistration = registrationFor(profilePath, second.record, {
        workspaceId: 'ws-busy',
        intent: 'next task',
      });
      await writeTaskObservationRegistration(nextRegistration, { stateDir, env: {} });
      const nextRuntime = runtimeFactory(remote);
      const nextService = new WaitService({
        stateDir,
        buildVersion: packageJson.version,
        protocolVersion: 2,
        idleTimeoutMs: 60_000,
        heartbeatIntervalMs: 60_000,
        processStartTime: 'test:new-version',
        observation: observationOptions(nextRuntime.createRuntime, { pollIntervalMs: 10, inboxScanIntervalMs: 20 }),
      });
      try {
        await nextService.start();
        const nextClient = await connectWaitService({ stateDir, clientType: 'cli' });
        try {
          await waitUntil(async () => {
            const listed = await nextClient.list();
            return listed.tasks.some(task => task.jobId === second.record.jobId && task.state === 'running');
          });
          const listedBefore = await nextClient.list();
          assert.equal(listedBefore.events.length, 1);
          assert.equal(listedBefore.events[0].jobId, first.record.jobId);
          remote.complete(second.record.jobId, { completedAt: Date.now() / 1000 });
          await waitUntil(async () => (await readCompletionEvents({ stateDir, env: {} })).events.length === 2);
          const both = (await readCompletionEvents({ stateDir, env: {} })).events;
          assert.deepEqual(both.map(event => event.jobId).sort(), [first.record.jobId, second.record.jobId].sort());
          assert.equal(remote.actions().filter(action => action === 'task_register').length, 2);
          assert.equal(remote.actions().filter(action => action === 'task_start').length, 2);
        } finally {
          nextClient.close();
        }
      } finally {
        await nextService.stop({ force: true }).catch(() => {});
      }
      stopped = await stopWaitService({ stateDir, force: true });
      assert.equal(stopped.stopped, false);
      await waitUntil(async () => !(await probeWaitServiceEndpoint(paths.endpoint, 100)), 3000);
    } finally {
      await oldService.stop({ force: true }).catch(() => {});
      await stopWaitService({ stateDir, force: true, waitTimeoutMs: 1000 }).catch(() => {});
    }
  });
});

it('concurrent ensure calls share one new instance during an idle version switch', async () => {
  await withRoot('switch-concurrent', async ({ root }) => {
    const stateDir = join(root, 'service');
    const paths = waitServicePaths(stateDir);
    const oldService = new WaitService({
      stateDir,
      buildVersion: '9.9.9',
      protocolVersion: 1,
      idleTimeoutMs: 60_000,
      heartbeatIntervalMs: 60_000,
      processStartTime: 'test:old-concurrent',
    });
    try {
      await oldService.start();
      const results = await Promise.all([
        ensureWaitService({ stateDir, startTimeoutMs: 8000 }),
        ensureWaitService({ stateDir, startTimeoutMs: 8000 }),
      ]);
      for (const result of results) {
        assert.equal(result.running, true);
        assert.equal(result.service.serviceId, results[0].service.serviceId);
        assert.equal(result.service.buildVersion, packageJson.version);
        assert.notEqual(result.service.serviceId, oldService.serviceId);
      }
      assert.ok(results.filter(result => result.started).length <= 1);
      const registry = JSON.parse(await readFile(paths.registryPath, 'utf8'));
      assert.equal(registry.serviceId, results[0].service.serviceId);
      await oldService.whenClosed;
      await stopWaitService({ stateDir, force: true });
      await waitUntil(async () => !(await probeWaitServiceEndpoint(paths.endpoint, 100)), 3000);
    } finally {
      await oldService.stop({ force: true }).catch(() => {});
      await stopWaitService({ stateDir, force: true, waitTimeoutMs: 1000 }).catch(() => {});
    }
  });
});
