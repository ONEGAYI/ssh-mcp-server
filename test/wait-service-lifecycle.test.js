import { it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_WAIT_SERVICE_IDLE_TIMEOUT_MS,
  ensureWaitServiceToken,
  probeWaitServiceEndpoint,
  waitServicePaths,
} from '../build/services/wait-service-common.js';
import { WaitService } from '../build/services/wait-service-server.js';
import { connectWaitService } from '../build/services/wait-service-client.js';

const realDelay = ms => new Promise(resolve => setTimeout(resolve, ms));
const flush = (ms = 30) => realDelay(ms);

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

async function withService(options, run) {
  const root = await mkdtemp(join(tmpdir(), 'ssh-mcp-wait-life-'));
  const paths = waitServicePaths(join(root, 'state'));
  const service = new WaitService({
    stateDir: paths.stateDir,
    buildVersion: '3.0.0',
    processStartTime: 'test:lifecycle',
    ...options,
  });
  try {
    await run({ root, paths, service });
  } finally {
    await service.stop({ force: true }).catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
}

async function waitUntil(check, timeoutMs = 1500) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) return;
    if (Date.now() > deadline) throw new Error('waitUntil timed out');
    await realDelay(10);
  }
}

it('reuses the service inside the idle window and exits gracefully at expiry with an injected clock', async () => {
  const clock = fakeClock();
  await withService({ clock, idleTimeoutMs: 5 * 60 * 1000, heartbeatIntervalMs: 60 * 1000 }, async ({ paths, service }) => {
    await service.start();
    const client = await connectWaitService({ stateDir: paths.stateDir, clientType: 'cli' });

    clock.advance(4 * 60 * 1000);
    await flush();
    const status = await client.status();
    assert.equal(status.serviceId, service.serviceId);

    // A read-only status request inside the idle window reuses the instance
    // but must not move the original +5m idle deadline.
    clock.advance(30 * 1000); // +4m30s
    await flush();
    assert.equal(await probeWaitServiceEndpoint(paths.endpoint), true);
    assert.equal((await stat(paths.registryPath)).isFile(), true);

    clock.advance(30 * 1000 + 1); // +5m00.001s: original idle deadline passed
    await Promise.race([
      service.whenClosed,
      realDelay(1500).then(() => { throw new Error('service did not exit on idle expiry'); }),
    ]);
    client.close();
    await assert.rejects(stat(paths.registryPath), { code: 'ENOENT' });
    if (process.platform !== 'win32') {
      await assert.rejects(stat(paths.endpoint), { code: 'ENOENT' });
    }
    assert.equal(await probeWaitServiceEndpoint(paths.endpoint, 100), false);
    assert.equal(clock.pending(), 0, 'graceful shutdown clears idle and heartbeat timers');
  });
});

it('updates the heartbeat in the registry and status while idle timing stays independent', async () => {
  const clock = fakeClock();
  await withService({ clock, idleTimeoutMs: 60 * 60 * 1000, heartbeatIntervalMs: 1000 }, async ({ paths, service }) => {
    await service.start();
    const initial = JSON.parse(await readFile(paths.registryPath, 'utf8')).lastHeartbeatAt;
    clock.advance(1000);
    await flush();
    await waitUntil(async () => {
      const registry = JSON.parse(await readFile(paths.registryPath, 'utf8'));
      return registry.lastHeartbeatAt === new Date(clock.now()).toISOString();
    });
    const second = JSON.parse(await readFile(paths.registryPath, 'utf8')).lastHeartbeatAt;
    assert.notEqual(second, initial);
    assert.equal(second, new Date(clock.now()).toISOString());

    clock.advance(1000);
    await flush();
    await waitUntil(async () => {
      const registry = JSON.parse(await readFile(paths.registryPath, 'utf8'));
      return registry.lastHeartbeatAt === new Date(clock.now()).toISOString();
    });
    const client = await connectWaitService({ stateDir: paths.stateDir, clientType: 'cli' });
    try {
      const status = await client.status();
      assert.equal(status.lastHeartbeatAt, new Date(clock.now()).toISOString());
    } finally {
      client.close();
    }
  });
});

it('keeps the service alive while observed work is active and starts the idle window once work finishes', async () => {
  const clock = fakeClock();
  const workload = { observed: 1, active: 0, events: 0 };
  await withService({
    clock,
    idleTimeoutMs: 1000,
    heartbeatIntervalMs: 5000,
    workload: {
      observedTasks: () => workload.observed,
      activeTasks: () => workload.active,
      pendingEvents: () => workload.events,
    },
  }, async ({ paths, service }) => {
    await service.start();
    const status = await service.status;
    assert.equal(status.observedTasks, 1);

    clock.advance(10_000);
    await flush();
    assert.equal(await probeWaitServiceEndpoint(paths.endpoint, 100), true);
    assert.equal((await stat(paths.registryPath)).isFile(), true);

    workload.observed = 0;
    service.notifyWorkChanged();
    clock.advance(999);
    await flush();
    assert.equal(await probeWaitServiceEndpoint(paths.endpoint, 100), true);

    clock.advance(2);
    await Promise.race([
      service.whenClosed,
      realDelay(1500).then(() => { throw new Error('service did not exit after work finished'); }),
    ]);
    await assert.rejects(stat(paths.registryPath), { code: 'ENOENT' });
  });
});

it('elects one service on concurrent starts and rejects the contender as already running', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ssh-mcp-wait-single-'));
  const stateDir = join(root, 'state');
  const paths = waitServicePaths(stateDir);
  const options = {
    stateDir,
    buildVersion: '3.0.0',
    idleTimeoutMs: 60000,
    heartbeatIntervalMs: 60000,
  };
  const first = new WaitService({ ...options, processStartTime: 'test:single-1' });
  const second = new WaitService({ ...options, processStartTime: 'test:single-2' });
  try {
    const results = await Promise.allSettled([first.start(), second.start()]);
    const fulfilled = results.filter(result => result.status === 'fulfilled');
    const rejected = results.filter(result => result.status === 'rejected');
    assert.equal(fulfilled.length, 1);
    assert.equal(rejected.length, 1);
    assert.equal(rejected[0].reason.code, 'SERVICE_ALREADY_RUNNING');
    const winner = results[0].status === 'fulfilled' ? first : second;
    const registry = JSON.parse(await readFile(paths.registryPath, 'utf8'));
    assert.equal(registry.serviceId, winner.serviceId);
    const client = await connectWaitService({ stateDir, clientType: 'cli' });
    try {
      assert.equal((await client.status()).serviceId, winner.serviceId);
    } finally {
      client.close();
    }
    if (process.platform !== 'win32') {
      assert.equal((await stat(paths.endpoint)).mode & 0o777, 0o600);
    }
  } finally {
    await Promise.allSettled([first.stop({ force: true }), second.stop({ force: true })]);
    await rm(root, { recursive: true, force: true });
  }
});

it('stops gracefully for the CLI, waits for drained work when asked and honors force stop', async () => {
  const workload = { observed: 0, active: 0, events: 0 };
  await withService({
    idleTimeoutMs: 60000,
    heartbeatIntervalMs: 60000,
    workload: {
      observedTasks: () => workload.observed,
      activeTasks: () => workload.active,
      pendingEvents: () => workload.events,
    },
  }, async ({ paths, service }) => {
    await service.start();
    const client = await connectWaitService({ stateDir: paths.stateDir, clientType: 'cli' });
    const reply = await client.stop();
    assert.equal(reply.stopped, true);
    client.close();
    await Promise.race([
      service.whenClosed,
      realDelay(1500).then(() => { throw new Error('graceful stop did not finish'); }),
    ]);
    await assert.rejects(stat(paths.registryPath), { code: 'ENOENT' });
    assert.equal(await probeWaitServiceEndpoint(paths.endpoint, 100), false);
  });

  await withService({
    idleTimeoutMs: 60000,
    heartbeatIntervalMs: 60000,
    workload: {
      observedTasks: () => workload.observed,
      activeTasks: () => workload.active,
      pendingEvents: () => workload.events,
    },
  }, async ({ paths, service }) => {
    workload.observed = 1;
    await service.start();
    const stopping = service.stop({ drain: true, timeoutMs: 2000 });
    const outcome = await Promise.race([
      stopping.then(() => 'stopped'),
      realDelay(60).then(() => 'waiting'),
    ]);
    assert.equal(outcome, 'waiting');
    workload.observed = 0;
    service.notifyWorkChanged();
    await Promise.race([
      stopping,
      realDelay(1500).then(() => { throw new Error('drain stop did not finish'); }),
    ]);
    await assert.rejects(stat(paths.registryPath), { code: 'ENOENT' });
  });

  await withService({ idleTimeoutMs: 60000, heartbeatIntervalMs: 60000 }, async ({ paths, service }) => {
    await service.start();
    await service.stop({ force: true });
    await assert.rejects(stat(paths.registryPath), { code: 'ENOENT' });
    assert.equal(await probeWaitServiceEndpoint(paths.endpoint, 100), false);
  });
});

it('defaults to a five minute idle window', () => {
  assert.equal(DEFAULT_WAIT_SERVICE_IDLE_TIMEOUT_MS, 5 * 60 * 1000);
  const service = new WaitService({ stateDir: join(tmpdir(), 'ssh-mcp-wait-default-idle') });
  assert.equal(service.status.idleTimeoutMs, 5 * 60 * 1000);
});

it('publishes exactly one token when concurrent starters race to create it', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ssh-mcp-wait-token-race-'));
  const paths = waitServicePaths(join(root, 'state'));
  try {
    for (let round = 0; round < 3; round++) {
      await rm(paths.stateDir, { recursive: true, force: true });
      const tokens = await Promise.all(Array.from({ length: 12 }, () => ensureWaitServiceToken(paths)));
      assert.equal(new Set(tokens).size, 1);
      assert.equal(tokens[0], (await readFile(paths.tokenPath, 'utf8')).trim());
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
