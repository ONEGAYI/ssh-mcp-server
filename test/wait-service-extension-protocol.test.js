import { it } from 'node:test';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, isAbsolute } from 'node:path';
import { WaitService } from '../build/services/wait-service-server.js';
import { connectWaitService } from '../build/services/wait-service-client.js';
import {
  createCompletionEvent,
  getCompletionEvent,
  markCompletionEventConfirmed,
  readCompletionEvents,
  writeCompletionEvent,
} from '../build/services/wait-service-events.js';
import { identityStateDirectory, loadWorkspaceConfig } from '../build/config/workspace.js';
import { writeProfile, writeSshConfig } from './fixtures/plugin-hooks.mjs';
import { MAX_DELIVERY_BATCH_EVENTS } from '../build/services/wait-service-delivery.js';

const BASE_TIME = Date.parse('2026-12-15T00:00:00.000Z');

class ManualClock {
  constructor(start = BASE_TIME) {
    this.nowMs = start;
    this.timers = new Map();
    this.nextId = 1;
  }

  now = () => this.nowMs;

  setTimeout = (callback, ms) => {
    const id = this.nextId++;
    this.timers.set(id, { callback, at: this.nowMs + Math.max(0, ms) });
    return id;
  };

  clearTimeout = id => {
    this.timers.delete(id);
  };

  async advance(ms) {
    this.nowMs += ms;
    for (;;) {
      const due = [...this.timers.entries()]
        .filter(([, timer]) => timer.at <= this.nowMs)
        .sort((left, right) => left[1].at - right[1].at);
      if (due.length === 0) break;
      for (const [id, timer] of due) {
        if (!this.timers.has(id)) continue;
        this.timers.delete(id);
        try { timer.callback(); } catch { /* timers must not crash the test */ }
      }
      await flushAsync();
    }
  }
}

async function flushAsync() {
  await Promise.resolve();
  await new Promise(resolve => setImmediate(resolve));
}

async function waitUntil(condition, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await condition()) return;
    if (Date.now() >= deadline) throw new Error('condition timed out');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

function iso(ms) {
  return new Date(ms).toISOString();
}

function eventIdFor(jobId) {
  return createHash('sha256').update(`event:${jobId}`).digest('hex');
}

function makeEvent(stateDir, jobId, options = {}) {
  const clock = options.clock;
  const now = options.now ?? clock.now();
  const completedAt = options.completedAt ?? iso(now - 1000);
  const event = createCompletionEvent({
    eventId: eventIdFor(jobId),
    jobId,
    workspaceId: options.workspaceId ?? 'ws-alpha',
    bindingName: options.bindingName ?? 'alpha',
    profilePath: options.profilePath ?? '/workspace/.ssh-mcp-workspace.alpha.json',
    sessionId: options.sessionId ?? 'sess-1',
    intent: options.intent ?? `run ${jobId}`,
    commandPreview: options.commandPreview ?? `echo ${jobId}`,
    state: options.state ?? 'exited',
    exitCode: options.exitCode ?? 0,
    createdAt: options.createdAt ?? iso(now - 2000),
    completedAt,
    ...(options.reason !== undefined ? { reason: options.reason } : {}),
    ...(options.delivery !== undefined ? { delivery: options.delivery } : {}),
  });
  return writeCompletionEvent(event, { stateDir, env: {} }).then(result => result.event);
}

async function withService(options, run) {
  const root = await mkdtemp(join(tmpdir(), 'ssh-mcp-ext-proto-'));
  const stateDir = join(root, 'state');
  const clock = options.clock ?? new ManualClock();
  const service = new WaitService({
    stateDir,
    processStartTime: 'test:1',
    idleTimeoutMs: 600000,
    heartbeatIntervalMs: 600000,
    deliveryWindowMs: 60000,
    maxDeliveryAttempts: options.maxDeliveryAttempts ?? 3,
    deliveryRetryBaseMs: options.deliveryRetryBaseMs ?? 1000,
    deliveryRetryMaxMs: options.deliveryRetryMaxMs ?? 4000,
    ...options.serviceOptions,
    clock,
  });
  try {
    await options.beforeStart?.({ stateDir, clock });
    await service.start();
    await run({ root, stateDir, clock, service });
  } finally {
    await service.stop({ force: true }).catch(() => {});
    const child = relative(tmpdir(), root);
    assert.ok(child && !isAbsolute(child) && !child.startsWith('..'));
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
  }
}

async function connect(stateDir, clientType = 'extension') {
  return connectWaitService({ stateDir, clientType, requestTimeoutMs: 3000 });
}

async function failEventWrite(t, stateDir, event, action) {
  const rename = fs.rename;
  let failed = false;
  const mocked = t.mock.method(fs, 'rename', async (from, to) => {
    if (!failed && to === join(stateDir, 'events', event.eventId + '.json')) {
      failed = true;
      throw Object.assign(new Error('fixture ledger write failure'), { code: 'EIO' });
    }
    return rename(from, to);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(action());
    assert.ok(failed);
  } finally {
    mocked.mock.restore();
    syncBuiltinESMExports();
  }
}

it('finishes a partially persisted batch after disconnect only with the exact surviving receipt', async t => {
  await withService({}, async ({ stateDir, clock }) => {
    let client = await connect(stateDir);
    try {
      const first = await makeEvent(stateDir, 'batch-a', { clock });
      const second = await makeEvent(stateDir, 'batch-b', { clock });
      const batch = { sessionId: first.sessionId, requestId: 'partial-receipt' };
      const wake = { ...batch, commandId: 'host-accepted' };
      await client.beginDelivery({ ...batch, eventIds: [first.eventId, second.eventId] });
      const later = await makeEvent(stateDir, 'after-batch', { clock });
      await failEventWrite(t, stateDir, second, () => client.reportDelivery({ ...wake, outcome: 'accepted' }));
      client.close();
      await waitUntil(async () => (await getCompletionEvent(second.eventId, { stateDir })).delivery.outcome !== undefined);
      client = await connect(stateDir);
      assert.deepEqual((await client.listDeliverableEvents()).watches, [wake]);
      await client.wakeProgress({ ...wake, commandId: 'wrong', status: 'completed' });
      assert.deepEqual((await client.listDeliverableEvents()).events, []);
      await failEventWrite(t, stateDir, second, () => client.wakeProgress({ ...wake, status: 'completed' }));
      assert.deepEqual((await client.listDeliverableEvents()).watches, [wake]);
      await client.wakeProgress({ ...wake, status: 'completed' });
      assert.deepEqual((await client.listDeliverableEvents()).events.map(e => e.jobId), [later.jobId]);
      const recovered = await getCompletionEvent(second.eventId, { stateDir });
      assert.equal(recovered.delivery.wakeResult, 'completed');
    } finally { client.close(); }
  });
});

it('rolls back a partial batch claim when the second persistence fails before delivery', async t => {
  await withService({ serviceOptions: { observation: { inboxScanIntervalMs: 60000 } } }, async ({ stateDir, clock }) => {
    const a = await makeEvent(stateDir, 'first-event', { clock });
    const b = await makeEvent(stateDir, 'second-event', { clock });
    const client = await connect(stateDir);
    try {
      const claim = { sessionId: a.sessionId, eventIds: [a.eventId, b.eventId], requestId: 'failed-batch' };
      await failEventWrite(t, stateDir, b, () => client.beginDelivery(claim));
      const after = await client.listDeliverableEvents();
      assert.equal(after.events.length, 2);
      assert.ok(after.events.every(e => e.delivery.attempts === 0));
      await client.beginDelivery({ ...claim, requestId: 'retry-batch' });
    } finally {
      client.close();
    }
  });
});

it('review: reattaches a late unknown operation after timeout, including acknowledged rows', async () => {
  await withService({ serviceOptions: { consumeTimeoutMs: 100 } }, async ({ stateDir, clock, service }) => {
    const a = await makeEvent(stateDir, 'late-1', { clock });
    const b = await makeEvent(stateDir, 'late-2', { clock });
    const client = await connect(stateDir);
    const batch = { sessionId: a.sessionId, requestId: 'late' };
    const watch = { ...batch, commandId: 'queued' };
    try {
      await client.beginDelivery({ ...batch, eventIds: [a.eventId, b.eventId] });
      clock.nowMs += 101;
      await service.list();
      await markCompletionEventConfirmed(b.eventId, {}, { stateDir });
      const receipt = { ...watch, outcome: 'unknown' };
      assert.equal((await client.reportDelivery(receipt)).updated, 2);
      assert.equal((await client.reportDelivery(receipt)).updated, 0);
      const later = await makeEvent(stateDir, 'later', { clock });
      assert.deepEqual(await client.listDeliverableEvents(), { events: [], watches: [watch] });
      assert.equal((await getCompletionEvent(b.eventId, { stateDir })).delivery.status, 'confirmed');
      await client.wakeProgress({ ...watch, status: 'completed' });
      assert.equal((await client.reportDelivery(receipt)).updated, 0);
      assert.deepEqual((await client.listDeliverableEvents()).events.map(e => e.jobId), [later.jobId]);
    } finally { client.close(); }
  });
});

it('review: a legacy confirmed host operation is still watchable without wakePending', async () => {
  await withService({}, async ({ stateDir, clock }) => {
    const watch = { sessionId: 'sess-1', requestId: 'old', commandId: 'op' };
    const { requestId, commandId } = watch;
    await makeEvent(stateDir, 'old', { clock, delivery: { status: 'confirmed', outcome: 'accepted',
      attempts: 1, requestId, commandId, queuedAt: iso(clock.now()) } });
    await makeEvent(stateDir, 'new', { clock });
    const client = await connect(stateDir);
    try {
      assert.deepEqual(await client.listDeliverableEvents(), { events: [], watches: [watch] });
      await client.wakeProgress({ ...watch, status: 'completed' });
      assert.deepEqual((await client.listDeliverableEvents()).events.map(e => e.jobId), ['new']);
    } finally { client.close(); }
  });
});

async function unreadableOnce(t, stateDir, event, run) {
  const stat = fs.stat;
  let failed = false;
  const mock = t.mock.method(fs, 'stat', async (path, ...args) => {
    if (!failed && path === join(stateDir, 'events', event.eventId + '.json')) {
      failed = true;
      throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    }
    return stat(path, ...args);
  });
  syncBuiltinESMExports();
  try { await run(); assert.ok(failed); }
  finally { mock.mock.restore(); syncBuiltinESMExports(); }
}

it('review: a transiently unreadable claim cannot discard its only queued receipt', async t => {
  await withService({}, async ({ stateDir, clock }) => {
    const first = await makeEvent(stateDir, 'a', { clock });
    const client = await connect(stateDir);
    const batch = { sessionId: first.sessionId, requestId: 'busy' };
    const watch = { ...batch, commandId: 'op' };
    const report = { ...watch, outcome: 'accepted' };
    try {
      await client.beginDelivery({ ...batch, eventIds: [first.eventId] });
      await unreadableOnce(t, stateDir, first, () => assert.rejects(client.reportDelivery(report), { code: 'EVENT_UNREADABLE' }));
      await makeEvent(stateDir, 'b', { clock });
      await client.reportDelivery(report);
      assert.deepEqual(await client.listDeliverableEvents(), { events: [], watches: [watch] });
    } finally { client.close(); }
  });
});

for (const mode of ['input-only', 'timeout-write-fault', 'missing-anchor', 'missing-retry']) {
  it('review: preserves independent retry across ' + mode, async t => {
    await withService({ serviceOptions: { consumeTimeoutMs: 90000 } }, async ({ stateDir, clock, service }) => {
      const first = await makeEvent(stateDir, 'first', { clock });
      const waiting = await makeEvent(stateDir, 'waiting', { clock, delivery: {
        status: 'pending', attempts: 1, outcome: 'rejected', nextAttemptAt: iso(clock.now() + 1000),
      } });
      const client = await connect(stateDir);
      const batch = { sessionId: first.sessionId, requestId: 'slow' };
      try {
        await client.beginDelivery({ ...batch, eventIds: [first.eventId] });
        if (mode === 'input-only') {
          clock.nowMs += 61000;
          await client.reportDelivery({ ...batch, outcome: 'accepted', inputId: 'input' });
        } else if (mode.startsWith('missing')) {
          clock.nowMs += 90000;
          await unreadableOnce(t, stateDir, mode === 'missing-anchor' ? first : waiting, () => service.list());
        } else {
          clock.nowMs += 90000;
          await failEventWrite(t, stateDir, waiting, () => service.list());
        }
        await service.list();
        assert.deepEqual((await client.listDeliverableEvents()).events.map(e => e.jobId), ['waiting']);
      } finally { client.close(); }
    });
  });
}

it('review: lost overflow does not pin drain or get rewritten when a later bell finishes', async () => {
  await withService({}, async ({ stateDir, clock, service }) => {
    const first = await makeEvent(stateDir, 'first', { clock });
    const old = await makeEvent(stateDir, 'old-overflow', { clock });
    const client = await connect(stateDir);
    const batch = { sessionId: first.sessionId, requestId: 'old' };
    const now = { sessionId: first.sessionId, requestId: 'now' };
    try {
      await client.beginDelivery({ ...batch, eventIds: [first.eventId] });
      await client.reportDelivery({ ...batch, outcome: 'unknown' });
      assert.equal(service.status.pendingEvents, 0);
      const fresh = await makeEvent(stateDir, 'new', { clock });
      await client.beginDelivery({ ...now, eventIds: [fresh.eventId] });
      await client.reportDelivery({ ...now, outcome: 'accepted', commandId: 'op' });
      await client.wakeProgress({ ...now, commandId: 'op', status: 'completed' });
      assert.equal((await getCompletionEvent(old.eventId, { stateDir })).delivery.windowStartedAt, undefined);
      assert.deepEqual((await client.listDeliverableEvents()).events, []);
    } finally { client.close(); }
  });
});

it('review: retains the snapshot while a temporarily damaged overflow file is missing from a receipt scan', async () => {
  await withService({}, async ({ stateDir, clock }) => {
    const first = await makeEvent(stateDir, 'first', { clock });
    const old = await makeEvent(stateDir, 'old-overflow', { clock });
    const path = join(stateDir, 'events', old.eventId + '.json');
    const client = await connect(stateDir);
    const batch = { sessionId: first.sessionId, requestId: 'old' };
    try {
      await client.beginDelivery({ ...batch, eventIds: [first.eventId] });
      await fs.writeFile(path, '{');
      await client.reportDelivery({ ...batch, outcome: 'accepted', commandId: 'op' });
      await fs.writeFile(path, JSON.stringify(old));
      await client.wakeProgress({ ...batch, commandId: 'op', status: 'completed' });
      assert.deepEqual((await client.listDeliverableEvents()).events, []);
      assert.ok((await getCompletionEvent(old.eventId, { stateDir })).delivery.coveredAt);
    } finally { client.close(); }
  });
});

it('review: a disconnect during persistence before authorization restores the unsent claim', async t => {
  await withService({}, async ({ stateDir, clock }) => {
    const first = await makeEvent(stateDir, 'first', { clock });
    const a = await connect(stateDir);
    const b = await connect(stateDir);
    const claim = { sessionId: first.sessionId, requestId: 'cut', eventIds: [first.eventId] };
    await a.beginDelivery({ ...claim, phase: 'reserve' });
    const rename = fs.rename;
    let cut = false, finished = false;
    const mock = t.mock.method(fs, 'rename', async (from, to) => {
      if (!cut && to === join(stateDir, 'events', first.eventId + '.json')) {
        cut = true;
        a.close();
        await new Promise(resolve => setTimeout(resolve, 30));
        await rename(from, to);
        finished = true;
        return;
      }
      return rename(from, to);
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(a.beginDelivery({ ...claim, phase: 'send' }));
      await waitUntil(() => finished);
      await b.beginDelivery({ ...claim, requestId: 'safe' });
      assert.equal((await getCompletionEvent(first.eventId, { stateDir })).delivery.attempts, 1);
    } finally {
      mock.mock.restore(); syncBuiltinESMExports();
      a.close(); b.close();
    }
  });
});

it('polls an active wake index and rechecks locked claims without rereading cold history', async t => {
  const count = Number(process.env.SSH_MCP_TEST_WAKE_HISTORY ?? 96);
  assert.ok(Number.isSafeInteger(count) && count > 0 && count <= 20000);
  const start = performance.now();
  await withService({
    serviceOptions: { inboxScanIntervalMs: 60000 },
    beforeStart: async ({ stateDir, clock }) => {
      const template = await makeEvent(stateDir, 'done', { clock, delivery: { status: 'confirmed', attempts: 0 } });
      for (let i = 0; i < count - 1; i += 16) {
        const writes = [];
        for (let n = i; n < Math.min(count - 1, i + 16); n++) {
          const eventId = eventIdFor('history-' + n);
          const delivery = n % 3 ? template.delivery : { status: 'deferred', attempts: 0, coveredAt: iso(clock.now()) };
          writes.push(fs.writeFile(join(stateDir, 'events', eventId + '.json'),
            JSON.stringify({ ...template, jobId: 'history-' + n, eventId, delivery })));
        }
        await Promise.all(writes);
      }
    },
  }, async ({ stateDir, clock }) => {
    const client = await connect(stateDir);
    const dir = join(stateDir, 'events');
    const counts = { readFile: 0, stat: 0, readdir: 0 };
    const mocks = Object.keys(counts).map(key => {
      const original = fs[key];
      return t.mock.method(fs, key, async (path, ...args) => {
        if (typeof path === 'string' && (key === 'readdir' ? path === dir : path.startsWith(dir) && path.endsWith('.json'))) counts[key]++;
        return original(path, ...args);
      });
    });
    syncBuiltinESMExports();
    const sample = (label, since) => {
      const result = { ...counts };
      t.diagnostic(JSON.stringify({ label, count, ms: Math.round(performance.now() - since), ...result }));
      counts.readFile = counts.stat = counts.readdir = 0;
      return result;
    };
    try {
      t.diagnostic(JSON.stringify({ label: 'fixture + startup', count, ms: Math.round(performance.now() - start) }));
      const first = performance.now();
      assert.deepEqual((await client.listDeliverableEvents()).events, []);
      sample('first poll', first);
      const idle = performance.now();
      for (let n = 0; n < 3; n++) assert.deepEqual((await client.listDeliverableEvents()).events, []);
      assert.deepEqual(sample('3 idle polls', idle), { readFile: 0, stat: 0, readdir: 0 });
      const event = await makeEvent(stateDir, 'new-event', { clock });
      const { sessionId, eventId } = event;
      const active = performance.now();
      assert.deepEqual((await client.listDeliverableEvents()).events.map(e => e.jobId), ['new-event']);
      const request = { sessionId, requestId: 'active' };
      const claim = { ...request, eventIds: [eventId] };
      await client.beginDelivery({ ...claim, phase: 'reserve' });
      await client.beginDelivery({ ...claim, phase: 'send' });
      assert.ok(sample('discover + reserve + send', active).readFile < 10);
      const report = performance.now();
      await client.reportDelivery({ ...request, outcome: 'accepted', commandId: 'host' });
      assert.deepEqual((await client.listDeliverableEvents()).watches, [{ ...request, commandId: 'host' }]);
      await client.wakeProgress({ ...request, commandId: 'host', status: 'completed' });
      assert.ok(sample('receipt + finish', report).readFile < 10);
      const next = await makeEvent(stateDir, 'next', { clock });
      const race = { sessionId, requestId: 'race', eventIds: [next.eventId] };
      await client.beginDelivery({ ...race, phase: 'reserve' });
      const path = join(dir, eventIdFor('history-0') + '.json');
      const previous = JSON.parse(await fs.readFile(path, 'utf8'));
      await fs.writeFile(path + '.tmp', JSON.stringify({ ...previous, delivery: {
        status: 'delivered', attempts: 1, commandId: 'external', requestId: 'outside', outcome: 'accepted',
      } }));
      await fs.rename(path + '.tmp', path);
      await assert.rejects(client.beginDelivery({ ...race, phase: 'send' }), { code: 'EVENT_NOT_DELIVERABLE' });
      assert.equal((await client.listDeliverableEvents()).watches[0].commandId, 'external');
    } finally {
      for (const mock of mocks) mock.mock.restore();
      syncBuiltinESMExports();
      client.close();
    }
  });
});

it('pre-send reservations expire or disconnect without recording a send; only their owner can commit', async () => {
  await withService({}, async ({ stateDir, clock }) => {
    const event = await makeEvent(stateDir, 'preflight', { clock });
    const a = await connect(stateDir);
    const b = await connect(stateDir);
    const claim = { sessionId: event.sessionId, requestId: 'reserve-1', eventIds: [event.eventId] };
    try {
      await a.beginDelivery({ ...claim, phase: 'reserve' });
      assert.equal((await getCompletionEvent(event.eventId, { stateDir })).delivery.attempts, 0);
      await assert.rejects(b.beginDelivery({ ...claim, phase: 'send' }), { code: 'EVENT_NOT_DELIVERABLE' });
      await assert.rejects(b.beginDelivery({ ...claim, requestId: 'race' }), { code: 'EVENT_NOT_DELIVERABLE' });
      await clock.advance(15000);
      await assert.rejects(a.beginDelivery({ ...claim, phase: 'send' }), { code: 'EVENT_NOT_DELIVERABLE' });
      await a.beginDelivery({ ...claim, phase: 'reserve' });
      a.close();
      await waitUntil(async () => (await b.listDeliverableEvents()).events.some(e => e.eventId === event.eventId));
      const next = { ...claim, requestId: 'reserve-2' };
      await b.beginDelivery({ ...next, phase: 'reserve' });
      await assert.rejects(b.beginDelivery({ ...next, eventIds: [eventIdFor('other')], phase: 'send' }),
        { code: 'EVENT_NOT_DELIVERABLE' });
      await b.beginDelivery({ ...next, phase: 'send' });
      assert.equal((await getCompletionEvent(event.eventId, { stateDir })).delivery.attempts, 1);
      await assert.rejects(b.beginDelivery({ ...next, phase: 'send' }), { code: 'EVENT_NOT_DELIVERABLE' });
      await assert.rejects(b.request('beginDelivery', { ...next, phase: 'wrong' }), { code: 'SERVICE_INVALID_PARAMS' });
    } finally { a.close(); b.close(); }
  });
});

it('recovers new wakes after restart without replaying an old untrackable batch or its overflow', async () => {
  await withService({}, async ({ stateDir, clock, service }) => {
    const old = [];
    for (let i = 0; i < 48; i++) old.push(await makeEvent(stateDir, 'old-' + i, { clock }));
    const overflow = await makeEvent(stateDir, 'old-overflow', { clock });
    const a = await connect(stateDir);
    const sessionId = old[0].sessionId;
    await a.beginDelivery({ sessionId, requestId: 'lost', eventIds: old.map(e => e.eventId) });
    a.close();
    await waitUntil(async () => (await getCompletionEvent(old.at(-1).eventId, { stateDir })).delivery.outcome === 'unknown');
    const hook = await connect(stateDir, 'hook');
    try { await hook.promptCovered(sessionId, old.slice(0, 46).map(e => e.eventId)); }
    finally { hook.close(); }
    await markCompletionEventConfirmed(old[46].eventId, {}, { stateDir });
    await service.stop({ force: true });
    clock.nowMs += 86400000;
    const next = await makeEvent(stateDir, 'new-day', { clock });
    const restarted = new WaitService({ stateDir, clock, processStartTime: 'test:2' });
    await restarted.start();
    try {
      const b = await connect(stateDir);
      try {
        const { events, watches } = await b.listDeliverableEvents();
        assert.deepEqual(watches, []);
        assert.deepEqual(events.map(e => e.jobId), [next.jobId]);
        await assert.rejects(b.beginDelivery({ sessionId, requestId: 'stale', eventIds: [overflow.eventId] }),
          { code: 'EVENT_NOT_DELIVERABLE' });
        await b.beginDelivery({ sessionId, requestId: 'today', eventIds: [next.eventId] });
        const history = (await readCompletionEvents({ stateDir })).events.filter(e => e.jobId.startsWith('old-') && e.jobId !== 'old-overflow');
        assert.equal(history.length, 48);
        assert.ok(history.every(e => e.delivery.outcome === 'unknown' && !e.delivery.consumedAt && e.delivery.attempts === 1));
        assert.equal(history.filter(e => e.delivery.status === 'confirmed').length, 1);
        assert.equal(history.filter(e => e.delivery.coveredAt).length, 46);
      } finally { b.close(); }
    } finally { await restarted.stop({ force: true }); }
  });
});

it('keeps a catch-up send exclusive even when its original window expires before the receipt', async () => {
  await withService({}, async ({ stateDir, clock, service }) => {
    const first = await makeEvent(stateDir, 'offline-first', { clock, now: BASE_TIME - 120000 });
    const next = await makeEvent(stateDir, 'offline-next', { clock, now: BASE_TIME - 120000 });
    await service.list(); // both are now unattempted deferred events
    const a = await connect(stateDir);
    const b = await connect(stateDir);
    const sessionId = first.sessionId;
    const claim = { sessionId, requestId: 'catch-up-1', eventIds: [first.eventId] };
    const another = { sessionId, requestId: 'catch-up-2', eventIds: [next.eventId] };
    try {
      await a.beginDelivery(claim);
      await service.list(); // expiry scan races the still outstanding send
      assert.deepEqual((await b.listDeliverableEvents()).events.map(e => e.jobId), []);
      await assert.rejects(b.beginDelivery(another), { code: 'EVENT_NOT_DELIVERABLE' });
      a.close();
      await waitUntil(async () => (await getCompletionEvent(first.eventId, { stateDir })).delivery.outcome === 'unknown');
      // The host may have accepted this input. Disconnect alone cannot release it.
      assert.deepEqual((await b.listDeliverableEvents()).events, []);
      await assert.rejects(b.beginDelivery(another), { code: 'EVENT_NOT_DELIVERABLE' });
    } finally { a.close(); b.close(); }
  });
});

it('a lost receipt restores the retry window of work not in its snapshot without resending the old batch', async () => {
  await withService({ serviceOptions: { consumeTimeoutMs: 90000 } }, async ({ stateDir, clock, service }) => {
    const first = await makeEvent(stateDir, 'slow-send', { clock });
    const waiting = await makeEvent(stateDir, 'retry-after-send', { clock, delivery: {
      status: 'pending', attempts: 1, requestId: 'old-retry', outcome: 'rejected', nextAttemptAt: iso(BASE_TIME + 1000),
    } });
    const extension = await connect(stateDir);
    const hook = await connect(stateDir, 'hook');
    const batch = { sessionId: first.sessionId, requestId: 'slow' };
    try {
      await extension.beginDelivery({ ...batch, eventIds: [first.eventId] });
      await clock.advance(61000);
      await assert.rejects(hook.request('sessionStopped', { sessionId: first.sessionId }), { code: 'SERVICE_UNKNOWN_METHOD' });
      await service.list();
      assert.equal((await getCompletionEvent(waiting.eventId, { stateDir })).delivery.status, 'pending');
      assert.deepEqual((await extension.listDeliverableEvents()).events, []);
      await clock.advance(29000);
      await service.list();
      const timedOut = (await getCompletionEvent(first.eventId, { stateDir })).delivery;
      assert.equal(timedOut.outcome, 'unknown');
      assert.equal(timedOut.status, 'deferred');
      const { events } = await extension.listDeliverableEvents();
      assert.deepEqual(events.map(e => e.jobId), [waiting.jobId]);
      assert.equal((await getCompletionEvent(waiting.eventId, { stateDir })).delivery.windowStartedAt, iso(clock.now()));
      assert.equal(timedOut.wakePending, true);
      await extension.reportDelivery({ ...batch, outcome: 'rejected' });
      assert.equal((await getCompletionEvent(first.eventId, { stateDir })).delivery.outcome, 'unknown');
    } finally { extension.close(); hook.close(); }
  });
});

it('restores waiting retries when a slow send fails or its extension disconnects', async () => {
  await withService({}, async ({ stateDir, clock, service }) => {
    for (const mode of ['rejected', 'disconnect']) {
      const sessionId = 'session-' + mode;
      const first = await makeEvent(stateDir, mode, { clock, sessionId });
      const retry = await makeEvent(stateDir, 'retry-' + mode, { clock, sessionId, delivery: {
        status: 'pending', attempts: 1, requestId: 'old-' + mode, outcome: 'rejected',
      } });
      // The already due retry is in the claim snapshot; this one is not.
      const independent = await makeEvent(stateDir, 'independent-' + mode, { clock, sessionId, delivery: {
        status: 'pending', attempts: 1, requestId: 'backoff-' + mode, outcome: 'rejected',
        nextAttemptAt: iso(clock.now() + 1000),
      } });
      const client = await connect(stateDir);
      try {
        await client.beginDelivery({ sessionId, requestId: mode, eventIds: [first.eventId] });
        await clock.advance(61000);
        if (mode === 'disconnect') {
          client.close();
          await waitUntil(async () => (await getCompletionEvent(first.eventId, { stateDir })).delivery.outcome === 'unknown');
        } else {
          await client.reportDelivery({ sessionId, requestId: mode, outcome: 'rejected' });
        }
        await service.list();
        const stored = (await getCompletionEvent(retry.eventId, { stateDir })).delivery;
        assert.equal(stored.status, 'pending', mode);
        assert.equal(stored.windowStartedAt, mode === 'disconnect' ? undefined : iso(clock.now()), mode);
        const other = (await getCompletionEvent(independent.eventId, { stateDir })).delivery;
        assert.equal(other.windowStartedAt, iso(clock.now()), mode);
        const observer = await connect(stateDir);
        try {
          const ids = (await observer.listDeliverableEvents()).events.filter(e => e.sessionId === sessionId).map(e => e.eventId);
          assert.ok(ids.includes(independent.eventId));
          assert.equal(ids.includes(retry.eventId), mode === 'rejected');
        } finally { observer.close(); }
        assert.equal(stored.attempts, 1);
      } finally { client.close(); }
    }
  });
});

it('pauses polling and claims while the ledger cannot rule out a queued input', async t => {
  await withService({}, async ({ stateDir, clock }) => {
    const held = await makeEvent(stateDir, 'busy-file', { clock, delivery: {
      status: 'delivered', attempts: 1, outcome: 'accepted', requestId: 'held', commandId: 'queued',
    } });
    const later = await makeEvent(stateDir, 'stale-poll', { clock });
    const client = await connect(stateDir);
    const original = fs.readFile;
    const mocked = t.mock.method(fs, 'readFile', async (path, ...args) => {
      if (path === join(stateDir, 'events', held.eventId + '.json')) {
        throw Object.assign(new Error('locked by another reader'), { code: 'EBUSY' });
      }
      return original(path, ...args);
    });
    syncBuiltinESMExports();
    try {
      try {
        const claim = { sessionId: held.sessionId, eventIds: [later.eventId], requestId: 'stale-claim' };
        await assert.rejects(client.listDeliverableEvents(), { code: 'EVENT_UNREADABLE' });
        await assert.rejects(client.beginDelivery(claim), { code: 'EVENT_UNREADABLE' });
        const partial = await readCompletionEvents({ stateDir });
        assert.deepEqual(partial.events.map(e => e.jobId), [later.jobId]);
        assert.equal(partial.issues[0].code, 'EVENT_UNREADABLE');
      } finally {
        mocked.mock.restore();
        syncBuiltinESMExports();
      }
      assert.equal((await getCompletionEvent(later.eventId, { stateDir })).delivery.attempts, 0);
      assert.equal((await client.listDeliverableEvents()).watches[0].commandId, 'queued');
    } finally { client.close(); }
  });
});

it('does not write another session’s expired receipt while claiming a healthy batch', async t => {
  await withService({ serviceOptions: { inboxScanIntervalMs: 60000 } }, async ({ stateDir, clock }) => {
    const stale = await makeEvent(stateDir, 'locked-receipt', { clock, delivery: {
      status: 'delivered', attempts: 1, deliveredAt: iso(BASE_TIME - 301000),
    } });
    const healthy = await makeEvent(stateDir, 'healthy', { clock, sessionId: 'sess-2' });
    const client = await connect(stateDir);
    const rename = fs.rename;
    const mocked = t.mock.method(fs, 'rename', async (from, to) => {
      if (to === join(stateDir, 'events', stale.eventId + '.json')) {
        throw Object.assign(new Error('unwritable unrelated receipt'), { code: 'EIO' });
      }
      return rename(from, to);
    });
    syncBuiltinESMExports();
    try {
      const batch = { sessionId: healthy.sessionId, requestId: 'healthy-batch', eventIds: [healthy.eventId] };
      assert.deepEqual(await client.beginDelivery(batch), batch);
      assert.equal((await getCompletionEvent(stale.eventId, { stateDir })).delivery.consumedAt, undefined);
    } finally {
      mocked.mock.restore();
      syncBuiltinESMExports();
      client.close();
    }
  });
});

it('manual drain allows the extension to deliver outstanding work', async () => {
  await withService({}, async ({ stateDir, clock, service }) => {
    const event = await makeEvent(stateDir, 'during-drain', { clock });
    await service.list();
    const extension = await connect(stateDir);
    const drain = service.stop({ drain: true, timeoutMs: 1500 });
    try {
      const { events } = await extension.listDeliverableEvents();
      assert.deepEqual(events.map(e => e.eventId), [event.eventId]);
      const claim = { sessionId: event.sessionId, requestId: 'draining-id' };
      await extension.beginDelivery({ ...claim, eventIds: [event.eventId] });
      await extension.reportDelivery({ ...claim, outcome: 'accepted', inputId: 'id' });
      await drain;
      assert.equal((await readCompletionEvents({ stateDir })).events[0].delivery.status, 'delivered');
    } finally { extension.close(); await service.stop({ force: true }); }
  });
});

it('pages a UTF-8 wake backlog across polls without dropping or claiming events', async () => {
  await withService({ serviceOptions: { observation: { inboxScanIntervalMs: 60000 } } }, async ({ stateDir, clock }) => {
    const jobs = new Set();
    for (let batch = 0; batch < 20; ++batch) {
      await Promise.all(Array.from({ length: 10 }, async (_, i) => {
        const id = 'backlog-' + (10 * batch + i);
        jobs.add(id);
        await makeEvent(stateDir, id, { clock, sessionId: id, intent: '\u0001'.repeat(500),
          reason: '测'.repeat(500), commandPreview: '条'.repeat(200) });
      }));
    }
    const client = await connect(stateDir);
    try {
      const cli = await connect(stateDir, 'cli');
      try {
        const listed = await cli.list();
        assert.equal(listed.events.length, jobs.size);
        assert.deepEqual(new Set(listed.events.map(event => event.jobId)), jobs);
        assert.equal((await cli.status()).serviceId.length > 0, true);
      } finally { cli.close(); }
      for (let poll = 0; poll < 4 && jobs.size; poll++) {
        const { events } = await client.listDeliverableEvents();
        assert.ok(events.length && events.length < 200);
        for (const event of events) {
          assert.equal(event.delivery.attempts, 0);
          jobs.delete(event.jobId);
        }
      }
      assert.equal(jobs.size, 0);
    } finally { client.close(); }
  });
});

it('lists deliverable events across sessions for extension clients only and validates strict params', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ssh-mcp-ext-proto-list-'));
  const stateDir = join(root, 'state');
  const clock = new ManualClock();
  const now = clock.now();
  try {
    const pending = await makeEvent(stateDir, 'job-pending', { clock });
    const due = await makeEvent(stateDir, 'job-due', {
      clock,
      delivery: {
        status: 'pending', attempts: 1, outcome: 'rejected', requestId: 'req-old',
        attemptAt: iso(now - 5000), lastAttemptAt: iso(now - 5000),
        nextAttemptAt: iso(now - 1000), lastError: 'busy',
      },
    });
    const backoff = await makeEvent(stateDir, 'job-backoff', {
      clock,
      delivery: {
        status: 'pending', attempts: 1, outcome: 'rejected', requestId: 'req-wait',
        attemptAt: iso(now - 500), lastAttemptAt: iso(now - 500),
        nextAttemptAt: iso(now + 5000), lastError: 'busy',
      },
    });
    const offline = await makeEvent(stateDir, 'job-offline', {
      clock, sessionId: 'sess-2',
      delivery: { status: 'deferred', attempts: 0 },
    });
    const deferredFailed = await makeEvent(stateDir, 'job-deferred-failed', {
      clock,
      delivery: {
        status: 'deferred', attempts: 1, outcome: 'not-granted', requestId: 'req-deferred',
        attemptAt: iso(now - 6000), lastAttemptAt: iso(now - 6000), lastError: 'not granted',
      },
    });
    const delivered = await makeEvent(stateDir, 'job-delivered', {
      clock, sessionId: 'already-delivered',
      delivery: {
        status: 'delivered', attempts: 1, outcome: 'accepted', requestId: 'req-done',
        attemptAt: iso(now - 5000), lastAttemptAt: iso(now - 5000),
        deliveredAt: iso(now - 4000), inputId: 'input-done',
      },
    });
    const confirmed = await makeEvent(stateDir, 'job-confirmed', {
      clock, sessionId: 'sess-2',
      delivery: {
        status: 'confirmed', attempts: 1, outcome: 'accepted', requestId: 'req-confirmed',
        attemptAt: iso(now - 5000), lastAttemptAt: iso(now - 5000),
        deliveredAt: iso(now - 4000), inputId: 'input-confirmed',
      },
    });
    const unresolved = await makeEvent(stateDir, 'job-unresolved', {
      clock, sessionId: 'unresolved-session',
      delivery: {
        status: 'pending', attempts: 1, requestId: 'req-unresolved',
        attemptAt: iso(now - 500), lastAttemptAt: iso(now - 500),
      },
    });

    const service = new WaitService({
      stateDir,
      processStartTime: 'test:1',
      idleTimeoutMs: 600000,
      heartbeatIntervalMs: 600000,
      deliveryWindowMs: 60000,
      clock,
    });
    await service.start();
    try {
      const extension = await connect(stateDir);
      try {
        const listed = await extension.listDeliverableEvents();
        assert.deepEqual(
          listed.events.map(event => event.jobId).sort(),
          ['job-due', 'job-offline', 'job-pending'],
        );
        const byJob = Object.fromEntries(listed.events.map(event => [event.jobId, event]));
        assert.equal(byJob['job-pending'].sessionId, 'sess-1');
        assert.equal(byJob['job-offline'].sessionId, 'sess-2');
        assert.equal(byJob['job-pending'].eventId, pending.eventId);
        assert.equal(byJob['job-due'].eventId, due.eventId);
        assert.equal(byJob['job-offline'].eventId, offline.eventId);
        assert.equal('profilePath' in byJob['job-pending'], false);
        assert.equal(byJob['job-due'].delivery.requestId, 'req-old');
        assert.equal(listed.events.some(event => event.jobId === 'job-backoff'), false);
        assert.equal(listed.events.some(event => event.jobId === 'job-deferred-failed'), false);
        assert.equal(listed.events.some(event => event.jobId === 'job-delivered'), false);
        assert.equal(listed.events.some(event => event.jobId === 'job-confirmed'), false);
        assert.equal(listed.events.some(event => event.jobId === 'job-unresolved'), false);

        await assert.rejects(
          extension.request('listDeliverableEvents', { extra: true }),
          error => error.code === 'SERVICE_INVALID_PARAMS',
        );
        const badBegin = [
          [{ sessionId: 'sess-1', requestId: 'req-1', eventIds: [pending.eventId], extra: 1 }, 'unknown field'],
          [{ sessionId: 'sess-1', requestId: 'req-1', eventIds: [] }, 'empty eventIds'],
          [{ sessionId: 'sess-1', requestId: 'req-1', eventIds: [pending.eventId, pending.eventId] }, 'duplicate eventIds'],
          [{ sessionId: 'sess-1', requestId: 'req-1', eventIds: ['not-a-hash'] }, 'bad eventId'],
          [{
            sessionId: 'sess-1', requestId: 'req-1',
            eventIds: Array.from({ length: MAX_DELIVERY_BATCH_EVENTS + 1 }, (_, index) => createHash('sha256').update(`x${index}`).digest('hex')),
          }, 'too many eventIds'],
          [{ sessionId: 'sess-1', requestId: 'bad id!', eventIds: [pending.eventId] }, 'bad requestId'],
          [{ sessionId: '', requestId: 'req-1', eventIds: [pending.eventId] }, 'empty sessionId'],
          [{ sessionId: 'sess-1', requestId: 'req-1' }, 'missing eventIds'],
        ];
        for (const [params, label] of badBegin) {
          await assert.rejects(
            extension.request('beginDelivery', params),
            error => error.code === 'SERVICE_INVALID_PARAMS',
            label,
          );
        }
        const badReport = [
          [{ sessionId: 'sess-1', requestId: 'req-1', outcome: 'accepted', delivery: 'later' }, 'invalid delivery'],
          [{ sessionId: 'sess-1', requestId: 'req-1', outcome: 'unknown', delivery: 'queued' }, 'inconsistent delivery'],
          [{ sessionId: 'sess-1', requestId: 'req-1', outcome: 'accepted', extra: 1 }, 'unknown field'],
          [{ sessionId: 'sess-1', requestId: 'req-1' }, 'missing outcome'],
          [{ sessionId: 'sess-1', requestId: 'req-1', outcome: 'delivered' }, 'invalid outcome'],
          [{ sessionId: 'sess-1', requestId: 'bad id!', outcome: 'accepted' }, 'bad requestId'],
          [{ sessionId: 'sess-1', requestId: 'req-1', outcome: 'accepted', inputId: '' }, 'empty inputId'],
          [{ sessionId: 'sess-1', requestId: 'req-1', outcome: 'accepted', reason: 'x'.repeat(501) }, 'overlong reason'],
        ];
        for (const [params, label] of badReport) {
          await assert.rejects(
            extension.request('reportDelivery', params),
            error => error.code === 'SERVICE_INVALID_PARAMS',
            label,
          );
        }
      } finally {
        extension.close();
      }

      for (const clientType of ['mcp', 'cli']) {
        const denied = await connect(stateDir, clientType);
        try {
          await assert.rejects(
            denied.listDeliverableEvents(),
            error => error.code === 'SERVICE_FORBIDDEN',
            `${clientType} listDeliverableEvents`,
          );
          await assert.rejects(
            denied.beginDelivery({ sessionId: 'sess-1', requestId: 'req-x', eventIds: [pending.eventId] }),
            error => error.code === 'SERVICE_FORBIDDEN',
            `${clientType} beginDelivery`,
          );
          await assert.rejects(
            denied.reportDelivery({ sessionId: 'sess-1', requestId: 'req-x', outcome: 'accepted' }),
            error => error.code === 'SERVICE_FORBIDDEN',
            `${clientType} reportDelivery`,
          );
        } finally {
          denied.close();
        }
      }

      const extensionClient = await connect(stateDir);
      try {
        await assert.rejects(
          extensionClient.registerTask({
            schemaVersion: 1,
            kind: 'task',
            registrationId: createHash('sha256').update(JSON.stringify(['ws-alpha', 'job-x'])).digest('hex'),
            profilePath: '/workspace/.ssh-mcp-workspace.alpha.json',
            workspaceId: 'ws-alpha',
            sessionId: 'sess-1',
            jobId: 'job-x',
            intent: 'x',
            createdAt: iso(now),
            completionEventRule: {
              version: 1,
              eventIdSource: 'task_service_status_terminal',
              eventIdDerivation: 'sha256(JSON.stringify([workspaceId, jobId, state, completedAt]))',
            },
          }),
          error => error.code === 'SERVICE_FORBIDDEN',
        );
      } finally {
        extensionClient.close();
      }
    } finally {
      await service.stop({ force: true });
    }
  } finally {
    await rm(root, { recursive: true, force: true }).catch(() => {});
  }
});

for (const recovery of ['retry', 'restart', 'unknown']) {
  it('replays only the original wake backlog after ' + recovery, async t => {
    await withService({}, async ({ stateDir, clock, service }) => {
      const trigger = await makeEvent(stateDir, 'bell', { clock });
      const waiting = await makeEvent(stateDir, 'waiting-at-claim', { clock });
      const batch = { sessionId: trigger.sessionId, requestId: 'snapshot' };
      const wake = { ...batch, commandId: 'op' };
      const receipt = { ...wake, outcome: 'accepted' };
      let client = await connect(stateDir);
      let restarted;
      try {
        await client.beginDelivery({ ...batch, eventIds: [trigger.eventId] });
        const later = await makeEvent(stateDir, 'later', { clock });
        if (recovery === 'unknown') {
          await client.reportDelivery({ ...wake, outcome: 'unknown' });
        } else {
          await failEventWrite(t, stateDir, waiting, () => client.reportDelivery(receipt));
        }
        if (recovery === 'retry') {
          assert.equal((await client.reportDelivery(receipt)).updated, 0);
          assert.ok((await getCompletionEvent(waiting.eventId, { stateDir })).delivery.coveredAt);
        } else {
          client.close();
          await service.stop({ force: true });
          restarted = new WaitService({ stateDir, processStartTime: 'test:2', clock });
          await restarted.start();
          client = await connect(stateDir);
        }
        assert.deepEqual((await client.listDeliverableEvents()).watches, [wake]);
        await client.wakeProgress({ ...wake, status: 'completed' });
        assert.deepEqual((await client.listDeliverableEvents()).events.map(e => e.jobId), [later.jobId]);
        assert.ok((await getCompletionEvent(waiting.eventId, { stateDir })).delivery.coveredAt);
      } finally {
        client.close();
        await restarted?.stop({ force: true });
      }
    });
  });
}

it('one accepted bell covers the accumulated backlog beyond a single IPC batch, not future events', async () => {
  await withService({}, async ({ stateDir, clock }) => {
    const trigger = await makeEvent(stateDir, 'trigger', { clock });
    const backlog = [];
    for (let i = 0; i < 55; i++) backlog.push(await makeEvent(stateDir, 'bulk-' + i, { clock }));
    const client = await connect(stateDir);
    try {
      const batch = { sessionId: trigger.sessionId, requestId: 'bulk' };
      const receipt = { ...batch, commandId: 'cmd-bulk', outcome: 'accepted', delivery: 'start_now' };
      await client.beginDelivery({ ...batch, eventIds: [trigger.eventId] });
      const next = await makeEvent(stateDir, 'after-snapshot', { clock });
      await client.reportDelivery(receipt);
      await client.reportDelivery(receipt);
      await client.wakeProgress({ ...batch, commandId: receipt.commandId, status: 'completed' });
      assert.deepEqual((await client.listDeliverableEvents()).events.map(e => e.jobId), [next.jobId]);
      const last = await getCompletionEvent(backlog.at(-1).eventId, { stateDir });
      assert.ok(last.delivery.coveredAt);
      assert.equal(last.delivery.attempts, 0);
      assert.notEqual(last.delivery.status, 'confirmed');
    } finally { client.close(); }
  });
});

it('a failed or interrupted operation does not cover events outside its original snapshot', async () => {
  await withService({}, async ({ stateDir, clock }) => {
    const client = await connect(stateDir);
    try {
      for (const status of ['interrupted', 'failed']) {
        const sessionId = 'session-' + status;
        const trigger = await makeEvent(stateDir, 'trigger-' + status, { sessionId, clock });
        const batch = { sessionId, requestId: 'bell-' + status };
        const wake = { ...batch, commandId: 'cmd-' + status };
        await client.beginDelivery({ ...batch, eventIds: [trigger.eventId] });
        await client.reportDelivery({ ...wake, outcome: 'accepted' });
        const later = await makeEvent(stateDir, 'waiting-' + status, { sessionId, clock });
        await client.wakeProgress({ ...wake, status });
        const backlog = await getCompletionEvent(later.eventId, { stateDir });
        assert.equal(backlog.delivery.coveredAt, undefined);
        assert.notEqual(backlog.delivery.status, 'confirmed');
        const fresh = await makeEvent(stateDir, 'fresh-' + status, { sessionId, clock });
        const { events } = await client.listDeliverableEvents();
        assert.deepEqual(events.filter(e => e.sessionId === sessionId).map(e => e.jobId).sort(), [fresh.jobId, later.jobId]);
      }
    } finally { client.close(); }
  });
});

it('an unknown receipt resolved by the exact operation cannot be reopened by a delayed report', async () => {
  await withService({}, async ({ stateDir, clock }) => {
    const client = await connect(stateDir);
    const job = await makeEvent(stateDir, 'uncertain', { clock });
    const ref = { sessionId: job.sessionId, requestId: 'uncertain', commandId: 'uncertain-op' };
    try {
      await client.beginDelivery({ sessionId: ref.sessionId, requestId: ref.requestId, eventIds: [job.eventId] });
      await client.reportDelivery({ ...ref, outcome: 'unknown' });
      await client.wakeProgress({ ...ref, status: 'completed' });
      const next = await makeEvent(stateDir, 'next-confirmed', { clock });
      await client.reportDelivery({ ...ref, outcome: 'accepted' });
      assert.deepEqual((await client.listDeliverableEvents()).events.map(e => e.eventId), [next.eventId]);
    } finally { client.close(); }
  });
});

it('atomically persists delivery attempts before send and rejects concurrent or cross-session claims', async () => {
  await withService({}, async ({ stateDir, clock, service }) => {
    const now = clock.now();
    const e1 = await makeEvent(stateDir, 'job-c1', { clock });
    const e2 = await makeEvent(stateDir, 'job-c2', { clock });
    const e3 = await makeEvent(stateDir, 'job-c3', { clock, sessionId: 'sess-2' });
    const due = await makeEvent(stateDir, 'job-c-due', {
      clock,
      delivery: {
        status: 'pending', attempts: 1, outcome: 'rejected', requestId: 'req-prev',
        attemptAt: iso(now - 5000), lastAttemptAt: iso(now - 5000),
        nextAttemptAt: iso(now - 100), lastError: 'busy',
      },
    });
    const a = await connect(stateDir);
    const b = await connect(stateDir);
    try {
      const claimed = await a.beginDelivery({
        sessionId: 'sess-1', requestId: 'req-claim-1', eventIds: [e1.eventId, e2.eventId],
      });
      assert.deepEqual(claimed, {
        requestId: 'req-claim-1', sessionId: 'sess-1', eventIds: [e1.eventId, e2.eventId],
      });
      for (const jobId of ['job-c1', 'job-c2']) {
        const stored = await getCompletionEvent(eventIdFor(jobId), { stateDir, env: {} });
        assert.equal(stored.delivery.status, 'pending');
        assert.equal(stored.delivery.attempts, 1);
        assert.equal(stored.delivery.requestId, 'req-claim-1');
        assert.equal(stored.delivery.attemptAt, iso(now));
        assert.equal(stored.delivery.lastAttemptAt, iso(now));
        assert.equal('outcome' in stored.delivery, false);
        assert.equal('nextAttemptAt' in stored.delivery, false);
        assert.equal('lastError' in stored.delivery, false);
      }
      const untouched = await getCompletionEvent(e3.eventId, { stateDir, env: {} });
      assert.deepEqual(untouched.delivery, { status: 'pending', attempts: 0 });

      const remaining = await a.listDeliverableEvents();
      assert.deepEqual(remaining.events.map(event => event.jobId).sort(), ['job-c3']);

      // A second client cannot claim an event whose attempt is already persisted.
      await assert.rejects(
        b.beginDelivery({ sessionId: 'sess-1', requestId: 'req-claim-2', eventIds: [e1.eventId] }),
        error => error.code === 'EVENT_NOT_DELIVERABLE',
      );
      const stillOneAttempt = await getCompletionEvent(e1.eventId, { stateDir, env: {} });
      assert.equal(stillOneAttempt.delivery.attempts, 1);
      assert.equal(stillOneAttempt.delivery.requestId, 'req-claim-1');

      // A session filter that does not match the event session is refused.
      await assert.rejects(
        b.beginDelivery({ sessionId: 'sess-1', requestId: 'req-cross', eventIds: [e3.eventId] }),
        error => error.code === 'EVENT_SESSION_MISMATCH',
      );
      await assert.rejects(
        b.beginDelivery({ sessionId: 'sess-1', requestId: 'req-missing', eventIds: [createHash('sha256').update('missing').digest('hex')] }),
        error => error.code === 'EVENT_NOT_FOUND',
      );

      // Receipts are still outstanding: even another batch for this session is blocked.
      await assert.rejects(
        b.beginDelivery({ sessionId: 'sess-1', requestId: 'req-disjoint', eventIds: [due.eventId] }),
        { code: 'EVENT_NOT_DELIVERABLE' },
      );
      await a.reportDelivery({ sessionId: 'sess-1', requestId: 'req-claim-1', outcome: 'rejected' });
      // Concurrent claims across two connections serialize: exactly one wins and one attempt is recorded.
      const outcomes = await Promise.allSettled([
        a.beginDelivery({ sessionId: 'sess-1', requestId: 'req-race-a', eventIds: [due.eventId] }),
        b.beginDelivery({ sessionId: 'sess-1', requestId: 'req-race-b', eventIds: [due.eventId] }),
      ]);
      const fulfilled = outcomes.filter(item => item.status === 'fulfilled');
      const rejected = outcomes.filter(item => item.status === 'rejected');
      assert.equal(fulfilled.length, 1);
      assert.equal(rejected.length, 1);
      assert.equal(rejected[0].reason.code, 'EVENT_NOT_DELIVERABLE');
      const raced = await getCompletionEvent(due.eventId, { stateDir, env: {} });
      assert.equal(raced.delivery.attempts, 2);
      assert.equal(raced.delivery.requestId, fulfilled[0].value.requestId);
      assert.equal('outcome' in raced.delivery, false);

      // Extension-approved other-session claims remain isolated to that session.
      const other = await b.beginDelivery({ sessionId: 'sess-2', requestId: 'req-s2', eventIds: [e3.eventId] });
      assert.equal(other.sessionId, 'sess-2');
      const listed = await service.list(); // sanity: service observation still reads the ledger
      assert.ok(Array.isArray(listed.events));
    } finally {
      a.close();
      b.close();
    }
  });
});

it('requires the exact host operation to finish a wake, even after timeout or reconnect', async () => {
  await withService({ serviceOptions: { consumeTimeoutMs: 5000 } }, async ({ stateDir, clock }) => {
    const sessionId = 'sess-1';
    const client = await connect(stateDir);
    const hook = await connect(stateDir, 'hook');
    const first = await makeEvent(stateDir, 'queued', { clock });
    const wake = { sessionId, requestId: 'queued', commandId: 'host-1' };
    let resumed;
    try {
      await client.beginDelivery({ sessionId, requestId: wake.requestId, eventIds: [first.eventId] });
      await client.reportDelivery({ ...wake, outcome: 'accepted', delivery: 'queued' });
      const next = await makeEvent(stateDir, 'later', { clock });
      client.close();
      resumed = await connect(stateDir);
      await clock.advance(6000);
      assert.deepEqual((await resumed.listDeliverableEvents()).events.map(e => e.jobId), []);
      assert.deepEqual((await resumed.listDeliverableEvents()).watches, [wake]);
      await assert.rejects(resumed.beginDelivery({ sessionId, requestId: 'busy', eventIds: [next.eventId] }),
        { code: 'EVENT_NOT_DELIVERABLE' });
      const finish = { ...wake, status: 'completed' };
      await assert.rejects(hook.request('wakeProgress', finish), { code: 'SERVICE_FORBIDDEN' });
      for (const invalid of [{ ...finish, status: 'timed_out' }, { ...finish, extra: 1 }, { ...finish, commandId: '' }]) {
        await assert.rejects(resumed.request('wakeProgress', invalid), { code: 'SERVICE_INVALID_PARAMS' });
      }
      for (const patch of [{sessionId: 'sess-2'}, {commandId: 'other'}, {requestId: 'old'}]) {
        await resumed.wakeProgress({ ...finish, ...patch });
      }
      assert.deepEqual((await resumed.listDeliverableEvents()).events, []);
      await resumed.wakeProgress(finish);
      await resumed.reportDelivery({ ...wake, outcome: 'accepted', inputId: 'enriched' });
      assert.equal((await getCompletionEvent(first.eventId, { stateDir })).delivery.consumedAt, iso(clock.now()));
      const released = (await resumed.listDeliverableEvents()).events;
      assert.deepEqual(released.map(e => e.jobId), ['later']);
      assert.equal(released[0].delivery.windowStartedAt, iso(clock.now()));
      await resumed.beginDelivery({ sessionId, requestId: 'new', eventIds: [next.eventId] });
      await resumed.reportDelivery({ sessionId, requestId: 'new', commandId: 'host-2', outcome: 'accepted', delivery: 'start_now' });
      await resumed.wakeProgress(finish);
      assert.equal((await resumed.listDeliverableEvents()).watches[0].commandId, 'host-2');
    } finally { client.close(); resumed?.close(); hook.close(); }
  });
});

it('keeps the host operation independent of partial and full job acknowledgement', async () => {
  await withService({}, async ({ root, stateDir, clock, service }) => {
    await writeSshConfig(root);
    const profilePath = await writeProfile(root);
    const config = await loadWorkspaceConfig(profilePath);
    const tasks = join(identityStateDirectory(config.localStateDir, config.identity), 'tasks');
    const ack = async jobId => {
      await fs.mkdir(join(tasks, jobId), { recursive: true });
      await fs.writeFile(join(tasks, jobId, 'ack.json'), JSON.stringify({ jobId, acknowledgedAt: iso(clock.now()) }));
      await service.list(); // observation syncs the MCP's local acknowledgements
    };
    const client = await connect(stateDir);
    try {
      const [a, b] = await Promise.all(['a', 'b'].map(id => makeEvent(stateDir, id, { clock, profilePath })));
      const batch = { sessionId: a.sessionId, requestId: 'batch' };
      await client.beginDelivery({ ...batch, eventIds: [a.eventId, b.eventId] });
      await client.reportDelivery({ ...batch, outcome: 'accepted', delivery: 'start_now', commandId: 'ack-cmd' });
      const c = await makeEvent(stateDir, 'c', { clock, profilePath });
      await clock.advance(70000);
      await ack(a.jobId);
      assert.deepEqual((await client.listDeliverableEvents()).events, []);
      await clock.advance(100);
      await ack(b.jobId);
      assert.deepEqual((await client.listDeliverableEvents()).events, []);
      await client.wakeProgress({ ...batch, commandId: 'ack-cmd', status: 'completed' });
      assert.equal((await getCompletionEvent(b.eventId, { stateDir })).delivery.status, 'confirmed');
      const released = (await client.listDeliverableEvents()).events;
      assert.deepEqual(released.map(e => e.jobId), [c.jobId]);
      assert.equal(released[0].delivery.windowStartedAt, iso(clock.now()));
      await clock.advance(60000);
      await waitUntil(async () => service.status.pendingEvents === 0);
    } finally { client.close(); }
  });
});

it('preserves a queued legacy operation when ACK upgrades its delivery state', async () => {
  await withService({}, async ({ stateDir, clock }) => {
    const wake = { sessionId: 'sess-1', requestId: 'old-request', commandId: 'still-queued' };
    const legacy = await makeEvent(stateDir, 'legacy-queued', { clock, delivery: {
      status: 'delivered', attempts: 1, outcome: 'accepted', queuedAt: iso(clock.now()),
      requestId: wake.requestId, commandId: wake.commandId,
    } });
    const next = await makeEvent(stateDir, 'next-after-ack', { clock });
    const client = await connect(stateDir);
    try {
      await markCompletionEventConfirmed(legacy.eventId, {}, { stateDir });
      const work = await client.listDeliverableEvents();
      assert.deepEqual(work.watches, [wake]);
      assert.deepEqual(work.events, []);
      await client.wakeProgress({ ...wake, status: 'completed' });
      const ack = await markCompletionEventConfirmed(legacy.eventId, {}, { stateDir });
      assert.equal(ack.delivery.status, 'confirmed');
      assert.deepEqual((await client.listDeliverableEvents()).events.map(e => e.jobId), [next.jobId]);
    } finally { client.close(); }
  });
});

it('does not blindly resend for untrackable legacy receipts and can still exit', async () => {
  await withService({ serviceOptions: { idleTimeoutMs: 1000, inboxScanIntervalMs: 60000 } }, async ({ stateDir, clock, service }) => {
    const legacy = await makeEvent(stateDir, 'legacy', {
      clock, delivery: { status: 'delivered', attempts: 1, deliveredAt: iso(clock.now()), outcome: 'accepted' },
    });
    const waiting = await makeEvent(stateDir, 'waiting', { clock });
    const extension = await connect(stateDir);
    try {
      await service.list();
      assert.deepEqual((await extension.listDeliverableEvents()).events.map(e => e.jobId), [waiting.jobId]);
    } finally { extension.close(); }
    await clock.advance(300000);
    await waitUntil(async () => service.status.pendingEvents === 0);
    assert.equal((await getCompletionEvent(legacy.eventId, { stateDir })).delivery.consumedAt, undefined);
    assert.equal((await getCompletionEvent(waiting.eventId, { stateDir })).delivery.status, 'deferred');
    await clock.advance(1001);
    let closed = false;
    service.whenClosed.then(() => { closed = true; });
    await waitUntil(async () => closed);
  });
});

it('holds a queue for two hours without spending the next retry window', async () => {
  await withService({}, async ({ stateDir, clock, service }) => {
    const client = await connect(stateDir);
    const first = await makeEvent(stateDir, 'busy', { clock });
    const other = await makeEvent(stateDir, 'independent', { clock, sessionId: 'sess-2' });
    const batch = { sessionId: first.sessionId, requestId: 'busy-request' };
    const later = { sessionId: first.sessionId, requestId: 'next-request' };
    try {
      await client.beginDelivery({ ...batch, eventIds: [first.eventId] });
      await client.reportDelivery({ ...batch, outcome: 'accepted', delivery: 'queued', commandId: 'long-queue' });
      const next = await makeEvent(stateDir, 'next', { clock });
      await service.list();
      await clock.advance(299999);
      const listed = await service.list();
      assert.equal(listed.events.find(e => e.jobId === 'next').delivery.status, 'pending');
      assert.deepEqual((await client.listDeliverableEvents()).events.map(e => e.eventId), [other.eventId]);
      await assert.rejects(client.beginDelivery({ ...later, eventIds: [next.eventId] }), { code: 'EVENT_NOT_DELIVERABLE' });
      await clock.advance(1);
      for (let i = 0; i < 23; i++) {
        await client.wakeProgress({ sessionId: first.sessionId, status: 'busy' });
        await clock.advance(300000);
      }
      await assert.rejects(client.beginDelivery({ ...later, eventIds: [next.eventId] }), { code: 'EVENT_NOT_DELIVERABLE' });
      await client.wakeProgress({ ...batch, commandId: 'long-queue', status: 'completed' });
      await client.beginDelivery({ ...later, eventIds: [next.eventId] });
      await client.reportDelivery({ ...later, outcome: 'rejected' });
      const stored = await getCompletionEvent(next.eventId, { stateDir });
      assert.equal(stored.delivery.windowStartedAt, iso(BASE_TIME + 7200000));
      assert.equal(stored.completedAt, next.completedAt);
      assert.equal(stored.delivery.status, 'pending');
      assert.equal((await getCompletionEvent(first.eventId, { stateDir })).delivery.consumedAt, iso(clock.now()));
      await clock.advance(1000);
      assert.ok((await client.listDeliverableEvents()).events.some(e => e.jobId === 'next'));
      await clock.advance(59000);
      await waitUntil(async () => service.status.pendingEvents === 0);
      assert.equal((await getCompletionEvent(next.eventId, { stateDir })).delivery.status, 'deferred');
    } finally { client.close(); }
  });
});

it('reports accepted delivery receipts idempotently and clears pending workload when idle', async () => {
  const clock = new ManualClock();
  await withService({ clock, maxDeliveryAttempts: 3 }, async ({ stateDir, service }) => {
    // Events written after start still count once the service reloads the ledger on claim/report.
    const e1 = await makeEvent(stateDir, 'job-acc-1', { clock });
    const e2 = await makeEvent(stateDir, 'job-acc-2', { clock });
    const client = await connect(stateDir);
    try {
      const claimed = await client.beginDelivery({
        sessionId: 'sess-1', requestId: 'req-accepted', eventIds: [e1.eventId, e2.eventId],
      });
      assert.deepEqual(claimed.eventIds, [e1.eventId, e2.eventId]);
      const first = await client.reportDelivery({
        sessionId: 'sess-1', requestId: 'req-accepted', outcome: 'accepted',
        inputId: 'input-abc', commandId: 'cmd-9',
      });
      assert.deepEqual(first, { requestId: 'req-accepted', sessionId: 'sess-1', matched: 2, updated: 2 });
      for (const jobId of ['job-acc-1', 'job-acc-2']) {
        const stored = await getCompletionEvent(eventIdFor(jobId), { stateDir, env: {} });
        assert.equal(stored.delivery.status, 'delivered');
        assert.equal(stored.delivery.outcome, 'accepted');
        assert.equal(stored.delivery.inputId, 'input-abc');
        assert.equal(stored.delivery.commandId, 'cmd-9');
        assert.equal(stored.delivery.deliveredAt, iso(clock.now()));
        assert.equal(stored.delivery.startedAt, iso(clock.now())); // old extension receipt
        assert.equal(stored.delivery.requestId, 'req-accepted');
        assert.equal(stored.delivery.attempts, 1);
        assert.equal('nextAttemptAt' in stored.delivery, false);
        assert.equal('lastError' in stored.delivery, false);
      }
      await clock.advance(500);
      const second = await client.reportDelivery({
        sessionId: 'sess-1', requestId: 'req-accepted', outcome: 'accepted',
        inputId: 'input-abc', commandId: 'cmd-9',
      });
      assert.equal(second.matched, 2);
      assert.equal(second.updated, 0);
      const again = await getCompletionEvent(e1.eventId, { stateDir, env: {} });
      assert.equal(again.delivery.deliveredAt, iso(BASE_TIME));

      const list = await service.list();
      const delivered = list.events.filter(event => event.delivery.status === 'delivered');
      assert.equal(delivered.length, 2);
      assert.equal(delivered[0].delivery.outcome, 'accepted');
      assert.equal(delivered[0].delivery.inputId, 'input-abc');
      assert.equal(delivered[0].delivery.commandId, 'cmd-9');
      assert.equal((await client.listDeliverableEvents()).events.length, 0);
      await waitUntil(async () => (await service.status).pendingEvents === 0);

      // With no pending work, moving the clock past the idle window leaves the service cleanly.
      await clock.advance(600000 + 1);
      await Promise.race([
        service.whenClosed,
        new Promise((_, reject) => setTimeout(() => reject(new Error('service did not idle-exit')), 3000)),
      ]);
    } finally {
      client.close();
    }
  });
});

it('retries rejected/not-granted outcomes with bounded backoff and defers after budget or window expiry', async () => {
  const clock = new ManualClock();
  await withService({
    clock, maxDeliveryAttempts: 2, deliveryRetryBaseMs: 1000, deliveryRetryMaxMs: 4000, deliveryWindowMs: 60000,
  }, async ({ stateDir }) => {
    const e1 = await makeEvent(stateDir, 'job-retry-1', { clock });
    const client = await connect(stateDir);
    try {
      await client.beginDelivery({ sessionId: 'sess-1', requestId: 'req-r1', eventIds: [e1.eventId] });
      const first = await client.reportDelivery({
        sessionId: 'sess-1', requestId: 'req-r1', outcome: 'rejected', reason: 'Session is busy',
      });
      assert.equal(first.updated, 1);
      let stored = await getCompletionEvent(e1.eventId, { stateDir, env: {} });
      assert.equal(stored.delivery.status, 'pending');
      assert.equal(stored.delivery.outcome, 'rejected');
      assert.equal(stored.delivery.attempts, 1);
      assert.equal(stored.delivery.nextAttemptAt, iso(clock.now() + 1000));
      assert.equal(stored.delivery.lastError, 'Session is busy');
      assert.equal(stored.delivery.requestId, 'req-r1');
      assert.equal((await client.listDeliverableEvents()).events.length, 0);

      // Repeating the same report is idempotent even after the clock advances.
      await clock.advance(500);
      const repeated = await client.reportDelivery({
        sessionId: 'sess-1', requestId: 'req-r1', outcome: 'rejected', reason: 'Session is busy',
      });
      assert.equal(repeated.updated, 0);
      stored = await getCompletionEvent(e1.eventId, { stateDir, env: {} });
      assert.equal(stored.delivery.nextAttemptAt, iso(BASE_TIME + 1000));

      await clock.advance(499);
      assert.equal((await client.listDeliverableEvents()).events.length, 0);
      await clock.advance(1);
      const due = await client.listDeliverableEvents();
      assert.deepEqual(due.events.map(event => event.eventId), [e1.eventId]);

      // Second attempt consumes maxDeliveryAttempts -> deferred and never auto-delivered again.
      await client.beginDelivery({ sessionId: 'sess-1', requestId: 'req-r2', eventIds: [e1.eventId] });
      const second = await client.reportDelivery({
        sessionId: 'sess-1', requestId: 'req-r2', outcome: 'not-granted', reason: 'sessions.write not granted',
      });
      assert.equal(second.updated, 1);
      stored = await getCompletionEvent(e1.eventId, { stateDir, env: {} });
      assert.equal(stored.delivery.status, 'deferred');
      assert.equal(stored.delivery.outcome, 'not-granted');
      assert.equal(stored.delivery.attempts, 2);
      assert.equal(stored.delivery.lastError, 'sessions.write not granted');
      assert.equal('nextAttemptAt' in stored.delivery, false);
      await clock.advance(300000);
      assert.equal((await client.listDeliverableEvents()).events.length, 0);
      const listed = await client.list();
      const summary = listed.events.find(event => event.eventId === e1.eventId);
      assert.equal(summary.delivery.status, 'deferred');
      assert.equal(summary.delivery.outcome, 'not-granted');

      // A pending event whose retry window elapsed becomes deferred instead of retrying forever.
      const e2 = await makeEvent(stateDir, 'job-retry-window', { clock });
      await client.beginDelivery({ sessionId: 'sess-1', requestId: 'req-w1', eventIds: [e2.eventId] });
      await clock.advance(60001);
      await client.reportDelivery({
        sessionId: 'sess-1', requestId: 'req-w1', outcome: 'forbidden', reason: 'Target session was deleted',
      });
      const expired = await getCompletionEvent(e2.eventId, { stateDir, env: {} });
      assert.equal(expired.delivery.status, 'deferred');
      assert.equal(expired.delivery.outcome, 'forbidden');
      assert.equal(expired.delivery.lastError, 'Target session was deleted');
      assert.equal('nextAttemptAt' in expired.delivery, false);
    } finally {
      client.close();
    }
  });
});

it('defers unknown outcomes and unreported attempts for recovery without automatic resend across disconnects or restarts', async () => {
  const clock = new ManualClock();
  const root = await mkdtemp(join(tmpdir(), 'ssh-mcp-ext-proto-unknown-'));
  const stateDir = join(root, 'state');
  try {
    const eUnknown = await makeEvent(stateDir, 'job-unknown', { clock });
    const eCrash = await makeEvent(stateDir, 'job-crash', { clock, sessionId: 'crash-session' });
    const eFresh = await makeEvent(stateDir, 'job-fresh', { clock, sessionId: 'sess-2' });
    const eRestart = await makeEvent(stateDir, 'job-restart', {
      clock, sessionId: 'restart-session',
      delivery: {
        status: 'pending', attempts: 1, requestId: 'req-before-restart',
        attemptAt: iso(clock.now() - 1000), lastAttemptAt: iso(clock.now() - 1000),
      },
    });
    const service = new WaitService({
      stateDir,
      processStartTime: 'test:1',
      idleTimeoutMs: 600000,
      heartbeatIntervalMs: 600000,
      deliveryWindowMs: 60000,
      maxDeliveryAttempts: 3,
      clock,
    });
    await service.start();
    try {
      // Service startup reconciles a persisted unresolved attempt (previous process crash) as deferred.
      const restarted = await getCompletionEvent(eRestart.eventId, { stateDir, env: {} });
      assert.equal(restarted.delivery.status, 'deferred');
      assert.equal(restarted.delivery.outcome, 'unknown');
      assert.equal(restarted.delivery.attempts, 1);
      assert.equal(restarted.delivery.requestId, 'req-before-restart');
      assert.match(restarted.delivery.lastError, /restart/i);

      const client = await connect(stateDir);
      try {
        // Explicit unknown admission: deferred, visible, and not retried.
        await client.beginDelivery({ sessionId: 'sess-1', requestId: 'req-unknown', eventIds: [eUnknown.eventId] });
        const reported = await client.reportDelivery({
          sessionId: 'sess-1', requestId: 'req-unknown', outcome: 'unknown', reason: 'Admission result unavailable',
        });
        assert.equal(reported.updated, 1);
        const unknown = await getCompletionEvent(eUnknown.eventId, { stateDir, env: {} });
        assert.equal(unknown.delivery.status, 'deferred');
        assert.equal(unknown.delivery.outcome, 'unknown');
        assert.equal(unknown.delivery.lastError, 'Admission result unavailable');
        assert.equal(unknown.delivery.attempts, 1);
        assert.equal('nextAttemptAt' in unknown.delivery, false);
        const repeat = await client.reportDelivery({
          sessionId: 'sess-1', requestId: 'req-unknown', outcome: 'unknown', reason: 'Admission result unavailable',
        });
        assert.equal(repeat.updated, 0);
        assert.deepEqual(
          (await client.listDeliverableEvents()).events.map(event => event.jobId).sort(),
          ['job-crash', 'job-fresh'],
        );
        const summaries = (await client.list()).events;
        const unknownSummary = summaries.find(event => event.eventId === eUnknown.eventId);
        assert.equal(unknownSummary.delivery.status, 'deferred');
        assert.equal(unknownSummary.delivery.outcome, 'unknown');

        // Attempt persisted, then the extension connection dies before reporting: never deliverable again.
        await client.beginDelivery({ sessionId: eCrash.sessionId, requestId: 'req-crash', eventIds: [eCrash.eventId] });
        client.close();
        await waitUntil(async () => {
          const stored = await getCompletionEvent(eCrash.eventId, { stateDir, env: {} });
          return stored.delivery.status === 'deferred' && stored.delivery.outcome === 'unknown';
        });
        const crashed = await getCompletionEvent(eCrash.eventId, { stateDir, env: {} });
        assert.equal(crashed.delivery.attempts, 1);
        assert.equal(crashed.delivery.requestId, 'req-crash');
        assert.match(crashed.delivery.lastError, /connection closed/i);

        const reconnected = await connect(stateDir);
        try {
          const deliverable = await reconnected.listDeliverableEvents();
          assert.deepEqual(deliverable.events.map(event => event.jobId), ['job-fresh']);
          // Cross-session isolation: the fresh event belongs only to its own session.
          await assert.rejects(
            reconnected.beginDelivery({ sessionId: 'sess-1', requestId: 'req-cross-fresh', eventIds: [eFresh.eventId] }),
            error => error.code === 'EVENT_SESSION_MISMATCH',
          );
          // Never-attempted deferred events are catch-up deliverable.
          const offline = await makeEvent(stateDir, 'job-offline-catchup', {
            clock, sessionId: 'sess-2', delivery: { status: 'deferred', attempts: 0 },
          });
          const catchup = await reconnected.listDeliverableEvents();
          assert.deepEqual(catchup.events.map(event => event.jobId).sort(), ['job-fresh', 'job-offline-catchup']);
          const claimed = await reconnected.beginDelivery({
            sessionId: 'sess-2', requestId: 'req-catchup', eventIds: [offline.eventId],
          });
          assert.deepEqual(claimed.eventIds, [offline.eventId]);
          const persisted = await getCompletionEvent(offline.eventId, { stateDir, env: {} });
          assert.equal(persisted.delivery.status, 'pending');
          assert.equal(persisted.delivery.attempts, 1);
          await reconnected.reportDelivery({
            sessionId: 'sess-2', requestId: 'req-catchup', outcome: 'accepted', inputId: 'input-catchup',
          });
          const delivered = await getCompletionEvent(offline.eventId, { stateDir, env: {} });
          assert.equal(delivered.delivery.status, 'delivered');
          assert.equal(delivered.delivery.outcome, 'accepted');
          assert.equal(delivered.delivery.inputId, 'input-catchup');
        } finally {
          reconnected.close();
        }
      } finally {
        client.close();
      }
    } finally {
      await service.stop({ force: true });
    }
  } finally {
    await rm(root, { recursive: true, force: true }).catch(() => {});
  }
});
