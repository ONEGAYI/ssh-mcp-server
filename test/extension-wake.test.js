import { it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  DEFAULT_EXTENSION_MERGE_WINDOW_MS,
  DEFAULT_EXTENSION_MAX_PROMPT_CHARS,
  resolveExtensionWakeOptions,
} from '../build/extension/config.js';
import { buildWakePrompt } from '../build/extension/summary.js';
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
      return { events: state.visible.map(event => JSON.parse(JSON.stringify(event))) };
    },
    async beginDelivery(input) {
      state.calls.push({ method: 'beginDelivery', ...input });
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
    maxEventsPerBatch: 10,
    maxPromptChars: 4000,
    ...overrides,
  });
}

it('uses a 2 second default merge window and validates injectable wake options', () => {
  assert.equal(DEFAULT_EXTENSION_MERGE_WINDOW_MS, 2000);
  assert.equal(DEFAULT_EXTENSION_MAX_PROMPT_CHARS, 4000);
  const defaults = resolveExtensionWakeOptions();
  assert.equal(defaults.mergeWindowMs, 2000);
  assert.equal(defaults.pollIntervalMs, 1000);
  assert.equal(defaults.maxEventsPerBatch, 10);
  assert.equal(defaults.maxPromptChars, 4000);
  assert.equal(defaults.reconnectBaseMs > 0, true);
  assert.equal(defaults.reconnectMaxMs >= defaults.reconnectBaseMs, true);
  const custom = resolveExtensionWakeOptions({ mergeWindowMs: 0, maxEventsPerBatch: 2, maxPromptChars: 900 });
  assert.equal(custom.mergeWindowMs, 0);
  assert.equal(custom.maxEventsPerBatch, 2);
  assert.equal(custom.maxPromptChars, 900);
  assert.throws(() => resolveExtensionWakeOptions({ mergeWindowMs: -1 }));
  assert.throws(() => resolveExtensionWakeOptions({ maxEventsPerBatch: 0 }));
  assert.throws(() => resolveExtensionWakeOptions({ reconnectMaxMs: 10, reconnectBaseMs: 20 }));
});

it('builds a bounded wake prompt with required task fields, guidance and no logs or env', () => {
  const event = summaryEvent('job-alpha', {
    intent: 'run the acceptance suite',
    commandPreview: 'npm test -- --grep acceptance',
    state: 'exited',
    exitCode: 0,
    durationMs: 3456,
    stdout: 'SECRET_STDOUT_SHOULD_NOT_APPEAR',
    stderr: 'SECRET_STDERR_SHOULD_NOT_APPEAR',
    env: { SECRET_TOKEN: 'do-not-leak' },
    logTail: 'SECRET_LOG_TAIL',
  });
  const built = buildWakePrompt([event], { maxEventsPerBatch: 10, maxPromptChars: 4000 });
  assert.equal(built.truncated, false);
  assert.equal(built.omittedCount, 0);
  assert.deepEqual(built.includedEventIds, [event.eventId]);
  const prompt = built.prompt;
  assert.ok(prompt.length <= 4000);
  assert.equal(prompt.includes('不是用户的新指令'), true);
  assert.equal(prompt.includes('ssh-mcp'), true);
  assert.equal(prompt.includes('job-alpha'), true);
  assert.equal(prompt.includes(event.eventId), true);
  assert.equal(prompt.includes('sess-1'), true);
  assert.equal(prompt.includes('run the acceptance suite'), true);
  assert.equal(prompt.includes('npm test -- --grep acceptance'), true);
  assert.equal(prompt.includes('exited'), true);
  assert.equal(prompt.includes('0'), true);
  assert.equal(prompt.includes('3456'), true);
  assert.equal(prompt.includes('remote_output'), true);
  assert.equal(prompt.includes('remote_status'), true);
  assert.equal(prompt.includes('remote_ack'), true);
  assert.equal(prompt.includes('jobIds'), true);
  assert.equal(prompt.includes('SECRET'), false);
  assert.equal(prompt.includes('do-not-leak'), false);

  const failed = summaryEvent('job-beta', {
    state: 'cancelled', exitCode: undefined, reason: 'cancelled by user', durationMs: 12,
  });
  delete failed.exitCode;
  const failedPrompt = buildWakePrompt([failed]).prompt;
  assert.equal(failedPrompt.includes('cancelled'), true);
  assert.equal(failedPrompt.includes('cancelled by user'), true);
});

it('truncates fields, caps batch size and total prompt length with an explicit truncation notice', () => {
  const longIntent = `INTENT-${'A'.repeat(800)}`;
  const longCommand = `COMMAND-${'B'.repeat(800)}`;
  const single = summaryEvent('job-long', { intent: longIntent, commandPreview: longCommand, reason: 'R'.repeat(800) });
  const singlePrompt = buildWakePrompt([single], { maxPromptChars: 4000 }).prompt;
  assert.ok(singlePrompt.length <= 4000);
  assert.equal(singlePrompt.includes('A'.repeat(300)), false);
  assert.equal(singlePrompt.includes('B'.repeat(300)), false);
  assert.equal(singlePrompt.includes('R'.repeat(300)), false);
  assert.equal(singlePrompt.includes('…'), true);

  const many = Array.from({ length: 12 }, (_, index) => summaryEvent(`job-${index}`));
  const capped = buildWakePrompt(many, { maxEventsPerBatch: 10, maxPromptChars: 4000 });
  assert.equal(capped.truncated, true);
  assert.equal(capped.includedEventIds.length, 10);
  assert.equal(capped.omittedCount, 2);
  assert.equal(capped.prompt.includes('已截断'), true);
  assert.equal(capped.prompt.includes('另有 2 个未列出'), true);
  assert.ok(capped.prompt.length <= 4000);
  assert.equal(capped.prompt.includes(many[10].eventId), false);

  const budgeted = buildWakePrompt(
    Array.from({ length: 8 }, (_, index) => summaryEvent(`job-budget-${index}`)),
    { maxEventsPerBatch: 10, maxPromptChars: 1200 },
  );
  assert.ok(budgeted.prompt.length <= 1200);
  assert.equal(budgeted.truncated, true);
  assert.ok(budgeted.includedEventIds.length < 8);
  assert.ok(budgeted.omittedCount > 0);
  assert.equal(budgeted.prompt.includes('已截断'), true);
  for (const eventId of budgeted.includedEventIds) {
    assert.equal(budgeted.prompt.includes(eventId), true);
  }

  assert.throws(
    () => buildWakePrompt([summaryEvent('job-a', { sessionId: 'sess-1' }), summaryEvent('job-b', { sessionId: 'sess-2' })]),
    /session/i,
  );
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
    assert.equal(firstSend.prompt.includes('job-A'), true);
    assert.equal(firstSend.prompt.includes('job-B'), true);
    assert.equal(firstSend.prompt.includes('job-C'), false);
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
      ['begin', 'send', 'report'],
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
    assert.equal(secondSend.prompt.includes('job-C'), true);
    assert.equal(secondSend.prompt.includes('job-A'), false);
    assert.equal(secondSend.prompt.includes('job-B'), false);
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
    assert.equal(bySession['sess-1'].prompt.includes('job-s1'), true);
    assert.equal(bySession['sess-1'].prompt.includes('job-s2'), false);
    assert.equal(bySession['sess-2'].prompt.includes('job-s2'), true);
    assert.equal(bySession['sess-2'].prompt.includes('job-s1'), false);
    assert.equal(bySession['sess-1'].prompt.includes('sess-1'), true);
    assert.equal(bySession['sess-2'].prompt.includes('sess-2'), true);
    assert.deepEqual(service.state.claimed.map(claim => [claim.sessionId, claim.eventIds]), [
      ['sess-1', [s1Event.eventId]],
      ['sess-2', [s2Event.eventId]],
    ]);
  } finally {
    await engine.stop();
  }
});

it('caps a batch, reports truncation and delivers omitted events in a follow-up batch', async () => {
  const clock = new ManualClock(1_000_000);
  const timeline = [];
  const service = createFakeService(timeline);
  const events = [summaryEvent('job-t1'), summaryEvent('job-t2'), summaryEvent('job-t3')];
  service.state.visible = [...events];
  const { ctx, calls } = createFakeContext(timeline);
  const engine = makeEngine(ctx, service, clock, { maxEventsPerBatch: 2 });
  try {
    await engine.start();
    await clock.advance(2000);
    assert.equal(calls.sendToSession.length, 1);
    const firstPrompt = calls.sendToSession[0].prompt;
    assert.equal(firstPrompt.includes('job-t1'), true);
    assert.equal(firstPrompt.includes('job-t2'), true);
    assert.equal(firstPrompt.includes('job-t3'), false);
    assert.equal(firstPrompt.includes('已截断'), true);
    assert.equal(firstPrompt.includes('另有 1 个未列出'), true);
    assert.deepEqual(service.state.claimed[0].eventIds, [events[0].eventId, events[1].eventId]);
    assert.deepEqual(service.state.visible.map(event => event.jobId), ['job-t3']);

    clock.setNow(clock.now() + 1000);
    await engine.pollOnce();
    await clock.advance(2000);
    assert.equal(calls.sendToSession.length, 2);
    assert.equal(calls.sendToSession[1].prompt.includes('job-t3'), true);
    assert.equal(calls.sendToSession[1].prompt.includes('job-t1'), false);
    assert.deepEqual(service.state.claimed[1].eventIds, [events[2].eventId]);
  } finally {
    await engine.stop();
  }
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
