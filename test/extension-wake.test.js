import { it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  DEFAULT_EXTENSION_MERGE_WINDOW_MS,
  resolveExtensionWakeOptions,
} from '../build/extension/config.js';
import { classifySendError, classifySendResult } from '../build/extension/receipt.js';
import { ExtensionWakeEngine } from '../build/extension/engine.js';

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

  setNow(ms) {
    this.nowMs = ms;
  }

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
  for (let index = 0; index < 5; index++) await Promise.resolve();
  await new Promise(resolve => setImmediate(resolve));
}

function iso(ms) {
  return new Date(ms).toISOString();
}

function summaryEvent(jobId, overrides = {}) {
  const eventId = overrides.eventId ?? createHash('sha256').update(`summary:${jobId}`).digest('hex');
  return {
    eventId,
    jobId,
    workspaceId: 'ws-alpha',
    binding: 'alpha',
    sessionId: 'sess-1',
    intent: `intent for ${jobId}`,
    commandPreview: `npm test -- ${jobId}`,
    state: 'exited',
    exitCode: 0,
    createdAt: iso(BASE_TIME - 2000),
    completedAt: iso(BASE_TIME),
    durationMs: 2500,
    outputHint: 'Read stdout/stderr with remote_output and verify state with remote_status; call remote_ack after handling the result.',
    nextAction: { readOutput: 'remote_output', checkStatus: 'remote_status', acknowledge: 'remote_ack' },
    delivery: { status: 'pending', attempts: 0 },
    ...overrides,
  };
}

function createFakeService(timeline = []) {
  const state = {
    visible: [],
    claimed: [],
    reports: [],
    calls: [],
    timeline,
    closed: 0,
    beginError: null,
    reportError: null,
  };
  const client = {
    async listDeliverableEvents() {
      state.calls.push({ method: 'listDeliverableEvents' });
      return { watches: [], events: state.visible.map(event => JSON.parse(JSON.stringify(event))) };
    },
    async wakeProgress(input) { state.calls.push({ method: 'wakeProgress', ...input }); },
    async beginDelivery(input) {
      state.calls.push({ method: 'beginDelivery', ...input });
      if (input.phase === 'reserve') {
        timeline.push(`reserve:${input.requestId}`);
        return input;
      }
      timeline.push(`begin:${input.requestId}`);
      if (state.beginError) throw state.beginError;
      state.claimed.push({ sessionId: input.sessionId, requestId: input.requestId, eventIds: [...input.eventIds] });
      state.visible = state.visible.filter(event => !input.eventIds.includes(event.eventId));
      return { requestId: input.requestId, sessionId: input.sessionId, eventIds: [...input.eventIds] };
    },
    async reportDelivery(input) {
      state.calls.push({ method: 'reportDelivery', ...input });
      timeline.push(`report:${input.requestId}:${input.outcome}`);
      if (state.reportError) throw state.reportError;
      state.reports.push(input);
      return { requestId: input.requestId, sessionId: input.sessionId, matched: 1, updated: 1 };
    },
    close() {
      state.closed++;
      state.calls.push({ method: 'close' });
    },
  };
  return { state, client, timeline };
}

function createFakeContext(timeline, options = {}) {
  const calls = { sendToSession: [], grants: [] };
  const logs = [];
  const ctx = {
    extension: { id: 'ssh-mcp-server@test', version: '3.0.0', dataPath: '/unused/data' },
    log: {
      info(message) { logs.push({ level: 'info', message }); },
      warn(message) { logs.push({ level: 'warn', message }); },
      error(message) { logs.push({ level: 'error', message }); },
    },
    grants: {
      async request() {
        calls.grants.push({ at: Date.now() });
        if (options.grantsError) throw options.grantsError;
        return options.granted ?? { granted: ['sessions.write'] };
      },
    },
    sessions: {
      async readSession({sessionId}) {
        return { view: 'summary', summary: { session: { sessionId }, status: 'idle' } };
      },
      async waitSessions() { return {status: 'unknown', operations: []}; },
      async sendToSession(input) {
        calls.sendToSession.push(input);
        timeline.push(`send:${input.sessionId}:${input.requestId}`);
        if (options.sendImpl) return options.sendImpl(input, calls.sendToSession.length);
        return {
          requestId: input.requestId,
          session: { sessionId: input.sessionId },
          operation: { session: { sessionId: input.sessionId }, sessionId: input.sessionId, commandId: `cmd-${calls.sendToSession.length}` },
          admission: 'accepted',
          delivery: 'queued',
        };
      },
    },
  };
  return { ctx, calls, logs };
}

function makeEngine(ctx, service, clock, overrides = {}) {
  return new ExtensionWakeEngine(ctx, {
    clock,
    stateDir: '/unused/service',
    clientFactory: async () => service.client,
    mergeWindowMs: 2000,
    pollIntervalMs: 60000,
    reconnectBaseMs: 1000,
    reconnectMaxMs: 4000,
    ...overrides,
  });
}

it('uses a 2 second default merge window and validates injectable wake options', () => {
  assert.equal(DEFAULT_EXTENSION_MERGE_WINDOW_MS, 2000);
  const defaults = resolveExtensionWakeOptions();
  assert.equal(defaults.mergeWindowMs, 2000);
  assert.equal(defaults.pollIntervalMs, 1000);
  assert.equal(defaults.reconnectBaseMs > 0, true);
  assert.equal(defaults.reconnectMaxMs >= defaults.reconnectBaseMs, true);
  const custom = resolveExtensionWakeOptions({ mergeWindowMs: 0 });
  assert.equal(custom.mergeWindowMs, 0);
  assert.throws(() => resolveExtensionWakeOptions({ mergeWindowMs: -1 }));
  assert.throws(() => resolveExtensionWakeOptions({ reconnectMaxMs: 10, reconnectBaseMs: 20 }));
});

it('never sends when session is busy, archived, unreadable, ambiguous or missing wait support', async () => {
  const clock = new ManualClock();
  const service = createFakeService();
  service.state.visible = [summaryEvent('job-1')];
  const { ctx, calls } = createFakeContext([]);
  const engine = makeEngine(ctx, service, clock);
  const check = async () => { await engine.pollOnce(); await clock.advance(2000); };
  try {
    for (const summary of [{status:'running'}, {status:'needs_attention'}, {status:'unknown'},
      {status:'idle', archived:true}, {status:'idle', executionId:'active'}, {status:'idle',session:{sessionId:'elsewhere'}}]) {
      ctx.sessions.readSession = async ({ sessionId }) => ({ view:'summary', summary: {session:{sessionId}, ...summary} });
      await check();
    }
    ctx.sessions.readSession = async () => { throw Error('access denied'); };
    await check();
    ctx.sessions.waitSessions = undefined;
    ctx.sessions.readSession = async ({sessionId}) => ({ view:'summary', summary:{session:{sessionId},status:'idle'} });
    await check();
    assert.equal(calls.sendToSession.length, 0);
    assert.equal(service.state.claimed.length, 0);
    assert.equal(service.state.calls.filter(c => c.method === 'wakeProgress').length, 2);
  } finally { await engine.stop(); }
});

for (const failure of ['disconnect', 'write-fault']) {
  it('review: replays only the receipt on ' + failure, async () => {
    const clock = new ManualClock();
    const first = createFakeService();
    const second = createFakeService();
    let resolveHost;
    const { ctx, calls } = createFakeContext([], { sendImpl: () => new Promise(resolve => { resolveHost = resolve; }) });
    first.state.visible = [summaryEvent('one')];
    let current = first;
    const engine = makeEngine(ctx, first, clock, { clientFactory: async () => current.client });
    try {
      await engine.start();
      await clock.advance(2000);
      if (failure === 'disconnect') {
        first.client.listDeliverableEvents = async () => { throw Object.assign(new Error('lost'), { code: 'SERVICE_DISCONNECTED' }); };
        current = second;
        await engine.pollOnce();
      } else first.state.reportError = new Error('temporary EIO');
      const { sessionId, requestId } = calls.sendToSession[0];
      resolveHost({ admission: 'accepted', requestId, delivery: 'queued', operation: { sessionId, commandId: 'op' } });
      await flushAsync();
      first.state.reportError = null;
      if (failure === 'disconnect') await clock.advance(1000);
      await engine.pollOnce();
      await flushAsync();
      assert.equal(current.state.reports.length, 1);
      assert.equal(current.state.reports[0].requestId, requestId);
      assert.equal(current.state.reports[0].commandId, 'op');
      assert.equal(calls.sendToSession.length, 1);
    } finally { await engine.stop(); }
  });
}

it('review: four slow watches cannot starve later pages', async () => {
  const clock = new ManualClock();
  const service = createFakeService();
  const { ctx } = createFakeContext([]);
  const targets = ['a','b','c','d','e','f'].map(id => ({ sessionId: id, requestId: id, commandId: id }));
  let offset = 0;
  service.client.listDeliverableEvents = async () => {
    const watches = Array.from({ length: 4 }, (_, i) => targets[(offset + i) % 6]);
    offset += 4;
    return { events: [], watches };
  };
  ctx.sessions.waitSessions = ({ operations: [operation] }) => new Promise(resolve => {
    const done = ['e','f'].includes(operation.sessionId);
    const finish = () => resolve({ status: 'completed', operations: [{ operation, status: done ? 'completed' : 'queued' }] });
    if (done) finish(); else clock.setTimeout(finish, 2500);
  });
  const engine = makeEngine(ctx, service, clock, { pollIntervalMs: 1000 });
  try {
    await engine.start();
    for (let n = 0; n < 6; n++) await clock.advance(500);
    const completed = service.state.calls.filter(c => c.status === 'completed').map(c => c.sessionId);
    assert.deepEqual(completed, ['e', 'f']);
  } finally { await engine.stop(); }
});

it('review: a transient failure persisting a known-unsent compensation retries only the report', async () => {
  const clock = new ManualClock(), service = createFakeService();
  const { ctx, calls } = createFakeContext([]);
  const engine = makeEngine(ctx, service, clock);
  try {
    service.state.visible = [summaryEvent('unsent')];
    service.state.beginError = Object.assign(new Error('late'), { code: 'SERVICE_REQUEST_TIMEOUT' });
    service.state.reportError = new Error('store busy');
    await engine.start();
    await clock.advance(2000);
    service.state.reportError = null;
    await engine.pollOnce();
    await flushAsync();
    assert.equal(service.state.reports[0]?.outcome, 'unavailable');
    assert.equal(calls.sendToSession.length, 0);
  } finally { await engine.stop(); }
});

it('review: a hung summary or four hung watches cannot consume future read slots', async () => {
  const clock = new ManualClock();
  const service = createFakeService();
  const { ctx, calls } = createFakeContext([]);
  const read = ctx.sessions.readSession;
  let late;
  ctx.sessions.readSession = () => new Promise(resolve => { late = resolve; });
  let watches = 0;
  ctx.sessions.waitSessions = () => { watches++; return new Promise(() => {}); };
  service.client.listDeliverableEvents = async () => ({ events: [summaryEvent('one')],
    watches: [1,2,3,4].map(n => ({ sessionId: 's'+n, requestId:'r'+n, commandId:'c'+n })) });
  const engine = makeEngine(ctx, service, clock, { requestTimeoutMs: 100 });
  try {
    await engine.start();
    await clock.advance(2000);
    await clock.advance(101);
    ctx.sessions.readSession = read;
    await engine.pollOnce();
    await clock.advance(2000);
    late(await read({ sessionId: 'sess-1' }));
    await flushAsync();
    assert.equal(calls.sendToSession.length, 1);
    assert.equal(watches, 8);
    assert.ok(!service.state.calls.some(c => c.method === 'wakeProgress'));
  } finally { await engine.stop(); }
});

for (const code of ['EVENT_UNREADABLE', 'SERVICE_REQUEST_TIMEOUT']) {
  it('keeps a slow host receipt reportable when a poll fails with ' + code, async () => {
    const clock = new ManualClock();
    const service = createFakeService();
    service.state.visible = [summaryEvent('sending')];
    let accept;
    const { ctx, calls } = createFakeContext([], {
      sendImpl: () => new Promise(resolve => { accept = resolve; }),
    });
    const engine = makeEngine(ctx, service, clock);
    try {
      await engine.start();
      await clock.advance(2000);
      assert.equal(calls.sendToSession.length, 1);
      const poll = service.client.listDeliverableEvents;
      service.client.listDeliverableEvents = async () => {
        throw Object.assign(new Error('ledger busy'), { code });
      };
      await engine.pollOnce();
      service.client.listDeliverableEvents = poll;
      accept({ admission: 'accepted', delivery: 'queued', operation: { sessionId: 'sess-1', commandId: 'slow' } });
      await flushAsync();
      assert.equal(service.state.reports[0]?.commandId, 'slow');
      assert.equal(service.state.closed, 0);
      await clock.advance(60000);
      assert.equal(service.state.calls.filter(c => c.method === 'listDeliverableEvents').length, 2);
    } finally { await engine.stop(); }
  });
}

it('does not send after a claim timeout; reports a known unsent attempt and recovers on the same connection', async () => {
  const clock = new ManualClock();
  const service = createFakeService();
  const { ctx, calls } = createFakeContext([]);
  const engine = makeEngine(ctx, service, clock);
  try {
    service.state.visible = [summaryEvent('never-sent')];
    service.state.beginError = Object.assign(new Error('begin timeout'), { code: 'SERVICE_REQUEST_TIMEOUT' });
    await engine.start();
    for (let n = 1; n <= 3; n++) {
      await clock.advance(2000);
      assert.equal(calls.sendToSession.length, 0);
      assert.equal(service.state.closed, 0);
      const attempt = service.state.calls.filter(c => c.phase === 'send').at(-1);
      assert.equal(service.state.reports.length, n);
      assert.equal(service.state.reports.at(-1).outcome, 'unavailable');
      assert.equal(service.state.reports.at(-1).requestId, attempt.requestId);
      if (n < 3) await engine.pollOnce();
    }
    service.state.beginError = null;
    service.state.visible = [summaryEvent('new-job')];
    await engine.pollOnce();
    await clock.advance(2000);
    assert.equal(calls.sendToSession.length, 1);
  } finally { await engine.stop(); }
});

it('refuses active sends with an old service that cannot return durable watches', async () => {
  const clock = new ManualClock();
  const service = createFakeService();
  service.client.listDeliverableEvents = async () => ({ events: [summaryEvent('unsafe')] });
  const { ctx, calls } = createFakeContext([]);
  const engine = makeEngine(ctx, service, clock);
  try {
    await engine.start();
    await clock.advance(2000);
    assert.equal(calls.sendToSession.length, 0);
  } finally { await engine.stop(); }
});

it('classifies sendToSession results and thrown errors into delivery outcomes', () => {
  assert.deepEqual(
    classifySendResult({
      requestId: 'req-1',
      session: { sessionId: 'sess-1' },
      operation: { session: { sessionId: 'sess-1' }, sessionId: 'sess-1', commandId: 'cmd-1' },
      admission: 'accepted',
      delivery: 'queued',
    }),
    { outcome: 'accepted', delivery: 'queued', inputId: 'cmd-1', commandId: 'cmd-1' },
  );
  assert.deepEqual(
    classifySendResult({
      requestId: 'req-1',
      session: { sessionId: 'sess-1' },
      operation: { session: { sessionId: 'sess-1' }, sessionId: 'sess-1', commandId: 'cmd-1' },
      admission: 'accepted',
      delivery: 'start_now',
      inputId: 'input-explicit',
    }),
    { outcome: 'accepted', delivery: 'start_now', inputId: 'input-explicit', commandId: 'cmd-1' },
  );
  assert.equal(classifySendResult({
    admission: 'rejected', delivery: 'none', reason: 'sessions.write not-granted',
    operation: { commandId: 'cmd-2' },
  }).outcome, 'not-granted');
  assert.equal(classifySendResult({
    admission: 'rejected', delivery: 'none', reason: 'Target session forbidden',
  }).outcome, 'forbidden');
  assert.equal(classifySendResult({
    admission: 'rejected', delivery: 'none', reason: 'Target session unavailable',
  }).outcome, 'unavailable');
  assert.equal(classifySendResult({
    admission: 'rejected', delivery: 'none', reason: 'owner busy',
  }).outcome, 'rejected');
  const unknownResult = classifySendResult({ admission: 'unknown', delivery: 'unknown', reason: 'Admission result unavailable' });
  assert.equal(unknownResult.outcome, 'unknown');
  assert.equal(unknownResult.reason, 'Admission result unavailable');
  assert.equal(classifySendResult(null).outcome, 'unknown');

  assert.equal(classifySendError({ code: 'not-granted', message: 'missing grant' }).outcome, 'not-granted');
  assert.match(classifySendError({ code: 'not-granted', message: 'missing grant' }).reason, /not-granted/);
  assert.equal(classifySendError({ code: 'forbidden', message: 'gone' }).outcome, 'forbidden');
  assert.equal(classifySendError({ code: 'unavailable', message: 'offline' }).outcome, 'unavailable');
  assert.equal(classifySendError({ code: 'host-unavailable', message: 'window host gone' }).outcome, 'unavailable');
  const generic = classifySendError(new Error('socket hang up'));
  assert.equal(generic.outcome, 'unknown');
  assert.match(generic.reason, /socket hang up/);
  assert.equal(classifySendError({ code: 'internal', message: 'boom' }).outcome, 'unknown');
});

it('merges same-session events inside the 2s window, splits at 2.1s, and isolates sessions', async () => {
  const clock = new ManualClock(1_000_000);
  const timeline = [];
  const service = createFakeService(timeline);
  const eventA = summaryEvent('job-A');
  const eventB = summaryEvent('job-B');
  const eventC = summaryEvent('job-C');
  service.state.visible = [eventA];
  const { ctx, calls } = createFakeContext(timeline);
  const engine = makeEngine(ctx, service, clock);
  try {
    await engine.start();
    assert.equal(calls.grants.length, 1);
    assert.equal(calls.sendToSession.length, 0);
    assert.ok([...clock.timers.values()].some(timer => timer.at === clock.nowMs + 2000));

    // 1s later a second event arrives for the same session: still inside the window.
    clock.setNow(clock.now() + 1000);
    service.state.visible.push(eventB);
    await engine.pollOnce();
    assert.equal(calls.sendToSession.length, 0);

    // Window fires at 2s: one merged prompt, one claim persisted before send, one receipt report.
    await clock.advance(1000);
    assert.equal(calls.sendToSession.length, 1);
    const firstSend = calls.sendToSession[0];
    assert.equal(firstSend.sessionId, 'sess-1');
    assert.doesNotMatch(firstSend.prompt, /job-[ABC]/);
    const firstClaim = service.state.claimed[0];
    assert.deepEqual(firstClaim.eventIds, [eventA.eventId, eventB.eventId]);
    assert.equal(firstClaim.requestId, firstSend.requestId);
    assert.equal(service.state.reports.length, 1);
    assert.equal(service.state.reports[0].requestId, firstSend.requestId);
    assert.equal(service.state.reports[0].sessionId, 'sess-1');
    assert.equal(service.state.reports[0].outcome, 'accepted');
    assert.equal(service.state.reports[0].inputId, 'cmd-1');
    assert.equal(service.state.reports[0].commandId, 'cmd-1');
    assert.deepEqual(
      timeline.filter(entry => entry.includes(firstSend.requestId)).map(entry => entry.split(':')[0]),
      ['reserve', 'begin', 'send', 'report'],
    );

    // 2.1s: a new event starts a new batch/window and is sent separately.
    clock.setNow(clock.now() + 100);
    service.state.visible.push(eventC);
    await engine.pollOnce();
    assert.equal(calls.sendToSession.length, 1);
    await clock.advance(2000);
    assert.equal(calls.sendToSession.length, 2);
    const secondSend = calls.sendToSession[1];
    assert.equal(secondSend.sessionId, 'sess-1');
    assert.equal(firstSend.prompt, secondSend.prompt);
    assert.deepEqual(service.state.claimed[1].eventIds, [eventC.eventId]);
    assert.notEqual(secondSend.requestId, firstSend.requestId);
  } finally {
    await engine.stop();
  }
  assert.equal(service.state.closed, 1);
  assert.equal(clock.timers.size, 0);
});

it('keeps different sessions in independent windows and never merges or cross-sends them', async () => {
  const clock = new ManualClock(1_000_000);
  const timeline = [];
  const service = createFakeService(timeline);
  const s1Event = summaryEvent('job-s1', { sessionId: 'sess-1' });
  const s2Event = summaryEvent('job-s2', { sessionId: 'sess-2' });
  service.state.visible = [s1Event, s2Event];
  const { ctx, calls } = createFakeContext(timeline);
  const engine = makeEngine(ctx, service, clock);
  try {
    await engine.start();
    await clock.advance(2000);
    assert.equal(calls.sendToSession.length, 2);
    const bySession = Object.fromEntries(calls.sendToSession.map(input => [input.sessionId, input]));
    assert.deepEqual(Object.keys(bySession).sort(), ['sess-1', 'sess-2']);
    assert.equal(bySession['sess-1'].prompt, bySession['sess-2'].prompt);
    assert.doesNotMatch(bySession['sess-1'].prompt, /job-s1|job-s2/);
    assert.deepEqual(service.state.claimed.map(claim => [claim.sessionId, claim.eventIds]), [
      ['sess-1', [s1Event.eventId]],
      ['sess-2', [s2Event.eventId]],
    ]);
  } finally {
    await engine.stop();
  }
});

it('rings once for more than ten results without copying task data into the input queue', async () => {
  const clock = new ManualClock();
  const service = createFakeService();
  const events = Array.from({ length: 25 }, (_, n) => summaryEvent('private-' + n, {reason:'private-error'}));
  service.state.visible = [...events];
  const { ctx, calls } = createFakeContext([]);
  const engine = makeEngine(ctx, service, clock);
  try {
    await engine.start();
    await clock.advance(2000);
    assert.equal(calls.sendToSession.length, 1);
    assert.deepEqual(service.state.claimed[0].eventIds, events.map(e => e.eventId));
    const { prompt } = calls.sendToSession[0];
    assert.ok(prompt.length < 200);
    assert.match(prompt, /不是用户的新指令/);
    assert.match(prompt, /remote_pending/);
    assert.doesNotMatch(prompt, /private-|jobId|eventId|commandPreview|intent/);
    assert.equal(service.state.visible.length, 0);
  } finally { await engine.stop(); }
});

it('reports not-granted and unknown send failures without crashing and keeps timers alive', async () => {
  const clock = new ManualClock(1_000_000);
  const timeline = [];
  const service = createFakeService(timeline);
  service.state.visible = [summaryEvent('job-denied')];
  const { ctx, calls, logs } = createFakeContext(timeline, {
    sendImpl: () => {
      throw Object.assign(new Error('sessions.write is not granted'), { code: 'not-granted' });
    },
  });
  const engine = makeEngine(ctx, service, clock);
  try {
    await engine.start();
    await clock.advance(2000);
    assert.equal(calls.sendToSession.length, 1);
    assert.equal(service.state.reports.length, 1);
    assert.equal(service.state.reports[0].outcome, 'not-granted');
    assert.match(service.state.reports[0].reason, /not granted|not-granted/);
    assert.ok(logs.some(entry => entry.level === 'warn'));
    assert.ok(clock.timers.size > 0, 'engine keeps polling after a host rejection');
  } finally {
    await engine.stop();
  }

  const unknownClock = new ManualClock(1_000_000);
  const unknownTimeline = [];
  const unknownService = createFakeService(unknownTimeline);
  unknownService.state.visible = [summaryEvent('job-unknown')];
  const { ctx: unknownCtx, calls: unknownCalls } = createFakeContext(unknownTimeline, {
    sendImpl: () => ({ admission: 'unknown', delivery: 'unknown', reason: 'Admission result unavailable' }),
  });
  const unknownEngine = makeEngine(unknownCtx, unknownService, unknownClock);
  try {
    await unknownEngine.start();
    await unknownClock.advance(2000);
    assert.equal(unknownCalls.sendToSession.length, 1);
    assert.equal(unknownService.state.reports.length, 1);
    assert.equal(unknownService.state.reports[0].outcome, 'unknown');
    assert.equal(unknownService.state.reports[0].reason, 'Admission result unavailable');
  } finally {
    await unknownEngine.stop();
  }
});

it('requests grants once, tolerates rejection, reconnects with backoff and stops idempotently', async () => {
  const clock = new ManualClock(1_000_000);
  const timeline = [];
  const service = createFakeService(timeline);
  const { ctx, calls, logs } = createFakeContext(timeline, { grantsError: new Error('window host unavailable') });
  let factoryCalls = 0;
  const engine = new ExtensionWakeEngine(ctx, {
    clock,
    stateDir: '/unused/service',
    clientFactory: async () => {
      factoryCalls++;
      if (factoryCalls === 1) {
        throw Object.assign(new Error('service not running'), { code: 'SERVICE_UNAVAILABLE' });
      }
      return service.client;
    },
    mergeWindowMs: 2000,
    pollIntervalMs: 60000,
    reconnectBaseMs: 500,
    reconnectMaxMs: 1000,
  });
  await engine.start();
  assert.equal(calls.grants.length, 1);
  assert.equal(factoryCalls, 1);
  assert.equal(service.state.closed, 0);
  assert.ok(logs.some(entry => entry.level === 'warn'));
  assert.equal(clock.timers.size, 1);

  await clock.advance(500);
  assert.equal(factoryCalls, 2);
  assert.equal(service.state.calls.some(call => call.method === 'listDeliverableEvents'), true);
  assert.equal(clock.timers.size > 0, true);

  await engine.stop();
  await engine.stop();
  assert.equal(service.state.closed, 1);
  assert.equal(clock.timers.size, 0);
});
