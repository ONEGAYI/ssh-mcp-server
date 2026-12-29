import { it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { access, mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, isAbsolute } from 'node:path';
import { WaitService } from '../build/services/wait-service-server.js';
import { connectWaitService } from '../build/services/wait-service-client.js';
import {
  createCompletionEvent,
  getCompletionEvent,
  writeCompletionEvent,
} from '../build/services/wait-service-events.js';
import { ExtensionWakeEngine } from '../build/extension/engine.js';
import { activate as activateEntry, deactivate as deactivateEntry } from '../build/extension/main.js';

async function flushAsync() {
  for (let index = 0; index < 5; index++) await Promise.resolve();
  await new Promise(resolve => setImmediate(resolve));
}

async function waitUntil(condition, timeoutMs = 5000, intervalMs = 15) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await condition()) return;
    if (Date.now() >= deadline) throw new Error('condition timed out');
    await new Promise(resolve => setTimeout(resolve, intervalMs));
  }
}

function iso(ms) {
  return new Date(ms).toISOString();
}

function eventIdFor(jobId) {
  return createHash('sha256').update(`delivery:${jobId}`).digest('hex');
}

async function writeEvent(stateDir, jobId, options = {}) {
  const event = createCompletionEvent({
    eventId: eventIdFor(jobId),
    jobId,
    workspaceId: 'ws-alpha',
    bindingName: 'alpha',
    profilePath: '/workspace/.ssh-mcp-workspace.alpha.json',
    sessionId: options.sessionId ?? 'sess-1',
    intent: options.intent ?? `run ${jobId}`,
    commandPreview: options.commandPreview ?? `echo ${jobId}`,
    state: options.state ?? 'exited',
    exitCode: options.exitCode ?? 0,
    createdAt: options.createdAt ?? iso(Date.now() - 2000),
    completedAt: options.completedAt ?? iso(Date.now() - 1000),
    ...(options.delivery !== undefined ? { delivery: options.delivery } : {}),
  });
  return (await writeCompletionEvent(event, { stateDir, env: {} })).event;
}

function createHost(sendImpl) {
  const calls = { send: [], grants: [] };
  const logs = [];
  const ctx = {
    extension: { id: 'ssh-mcp-server@test', version: '3.0.0', dataPath: '/unused' },
    log: {
      info(message) { logs.push({ level: 'info', message }); },
      warn(message) { logs.push({ level: 'warn', message }); },
      error(message) { logs.push({ level: 'error', message }); },
    },
    grants: {
      async request() {
        calls.grants.push({});
        return { granted: ['sessions.write'] };
      },
    },
    sessions: {
      async readSession({ sessionId }) { return { view: 'summary', summary: { session: { sessionId }, status: 'idle' } }; },
      async waitSessions({ operations }) {
        return { status: 'timed_out', operations: operations.map(operation => ({ operation, status: 'queued' })) };
      },
      async sendToSession(input) {
        calls.send.push(input);
        return sendImpl(input, calls.send.length);
      },
    },
  };
  return { ctx, calls, logs };
}

function acceptedResult(input, commandId) {
  return {
    requestId: input.requestId,
    session: { sessionId: input.sessionId },
    operation: { session: { sessionId: input.sessionId }, sessionId: input.sessionId, commandId },
    admission: 'accepted',
    delivery: 'queued',
  };
}

function engineOptions(stateDir, overrides = {}) {
  return {
    stateDir,
    mergeWindowMs: 10,
    pollIntervalMs: 20,
    reconnectBaseMs: 30,
    reconnectMaxMs: 80,
    connectTimeoutMs: 500,
    requestTimeoutMs: 1000,
    ...overrides,
  };
}

async function withService(options, run) {
  const root = await mkdtemp(join(tmpdir(), 'ssh-mcp-ext-delivery-'));
  const stateDir = join(root, 'service');
  const service = new WaitService({
    stateDir,
    processStartTime: 'test:1',
    idleTimeoutMs: 600000,
    heartbeatIntervalMs: 600000,
    deliveryWindowMs: options.deliveryWindowMs ?? 5000,
    consumeTimeoutMs: options.consumeTimeoutMs,
    maxDeliveryAttempts: options.maxDeliveryAttempts ?? 3,
    deliveryRetryBaseMs: options.deliveryRetryBaseMs ?? 30,
    deliveryRetryMaxMs: options.deliveryRetryMaxMs ?? 60,
  });
  try {
    await run({ root, stateDir, service, prepare: async fn => { await fn(); await service.start(); } });
  } finally {
    await service.stop({ force: true }).catch(() => {});
    const child = relative(tmpdir(), root);
    assert.ok(child && !isAbsolute(child) && !child.startsWith('..'));
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
  }
}

it('delivers an accepted wake end-to-end, persists the attempt before send and stops cleanly', async () => {
  await withService({}, async ({ stateDir, prepare }) => {
    const event = await writeEvent(stateDir, 'job-happy');
    await prepare(() => {});
    const { ctx, calls } = createHost(input => acceptedResult(input, 'cmd-happy'));
    const engine = new ExtensionWakeEngine(ctx, engineOptions(stateDir));
    try {
      await engine.start();
      await waitUntil(async () => {
        const stored = await getCompletionEvent(event.eventId, { stateDir, env: {} });
        return stored.delivery.status === 'delivered';
      });
      const stored = await getCompletionEvent(event.eventId, { stateDir, env: {} });
      assert.equal(stored.delivery.status, 'delivered');
      assert.equal(stored.delivery.outcome, 'accepted');
      assert.equal(stored.delivery.queuedAt, stored.delivery.deliveredAt);
      assert.equal(stored.delivery.startedAt, undefined);
      assert.equal(stored.delivery.commandId, 'cmd-happy');
      assert.equal(stored.delivery.inputId, 'cmd-happy');
      assert.equal(stored.delivery.attempts, 1);
      assert.equal(stored.delivery.requestId, calls.send[0].requestId);
      assert.equal(calls.send.length, 1);
      assert.equal(calls.grants.length, 1);
      assert.equal(calls.send[0].sessionId, 'sess-1');
      assert.equal(calls.send[0].prompt.includes('job-happy'), false);
      assert.equal(calls.send[0].prompt.includes('不是用户的新指令'), true);
      const client = await connectWaitService({ stateDir, clientType: 'cli' });
      try {
        const status = await client.status();
        assert.equal(status.pendingEvents, 0);
        const listed = await client.list();
        const summary = listed.events.find(item => item.eventId === event.eventId);
        assert.equal(summary.delivery.status, 'delivered');
        assert.equal(summary.delivery.outcome, 'accepted');
        assert.equal(summary.delivery.queuedAt, stored.delivery.deliveredAt);
      } finally {
        client.close();
      }
      // A second poll cycle must not resend an already delivered event.
      await new Promise(resolve => setTimeout(resolve, 80));
      assert.equal(calls.send.length, 1);
    } finally {
      await engine.stop();
    }
  });
});

it('rings for a new result after a lost host response without restarting the extension', async () => {
  await withService({ consumeTimeoutMs: 250 }, async ({ stateDir, prepare }) => {
    const first = await writeEvent(stateDir, 'no-response');
    await prepare(() => {});
    let release;
    const hung = new Promise(resolve => { release = resolve; });
    const { ctx, calls } = createHost((input, n) => n === 1 ? hung : acceptedResult(input, 'cmd-new'));
    const engine = new ExtensionWakeEngine(ctx, engineOptions(stateDir));
    const delivery = async event => (await getCompletionEvent(event.eventId, { stateDir })).delivery;
    try {
      await engine.start();
      await waitUntil(() => calls.send.length === 1);
      const next = await writeEvent(stateDir, 'during-loss');
      await waitUntil(async () => (await delivery(first)).outcome === 'unknown');
      await waitUntil(async () => (await delivery(next)).commandId === 'cmd-new');
      release(acceptedResult(calls.send[0], 'cmd-late'));
      await waitUntil(async () => (await delivery(first)).commandId === 'cmd-late');
      assert.equal((await delivery(next)).commandId, 'cmd-new');
      assert.equal((await delivery(next)).requestId, calls.send[1].requestId);
      assert.notEqual(calls.send[0].requestId, calls.send[1].requestId);
      assert.equal(calls.send.length, 2);
    } finally {
      release({});
      await engine.stop();
    }
  });
});

it('rings only on idle and waits for the exact operation across reconnects without sending task details', async () => {
  await withService({}, async ({ stateDir, prepare }) => {
    const first = await writeEvent(stateDir, 'job-first');
    await prepare(() => {});
    let idle = false;
    let status = 'queued';
    let waits = 0;
    let reads = 0;
    let operation;
    const { ctx, calls } = createHost((input, n) => {
      const result = acceptedResult(input, 'watch-' + n);
      operation = result.operation;
      return result;
    });
    const targets = [];
    ctx.sessions.readSession = async ({ sessionId, view }) => {
      assert.equal(view, 'summary');
      reads++;
      return { view, summary: { session: { sessionId }, status: idle ? 'idle' : 'running' } };
    };
    ctx.sessions.waitSessions = async ({operations}) => {
      targets.push(operations[0]);
      waits++;
      const target = status === 'different' ? { ...operation, commandId: 'wrong' } : operation;
      return { status: 'completed', operations: [{ operation: target, status: status === 'different' ? 'completed' : status }] };
    };
    let engine = new ExtensionWakeEngine(ctx, engineOptions(stateDir));
    try {
      await engine.start();
      await waitUntil(() => reads >= 2);
      assert.equal(calls.send.length, 0);
      assert.equal((await getCompletionEvent(first.eventId, { stateDir })).delivery.attempts, 0);
      idle = true;
      await waitUntil(() => waits > 0);
      assert.deepEqual(targets[0], operation);
      assert.match(calls.send[0].prompt, /remote_pending/);
      assert.doesNotMatch(calls.send[0].prompt, /job-first|eventId|commandPreview/);
      await writeEvent(stateDir, 'new-result');
      await engine.stop();
      engine = new ExtensionWakeEngine(ctx, engineOptions(stateDir));
      await engine.start();
      for (const state of ['queued','accepted','running','needs_attention','unknown','different']) {
        const prev = waits;
        status = state;
        await waitUntil(() => waits > prev);
        assert.equal(calls.send.length, 1);
      }
      assert.equal(targets.at(-1).commandId, 'watch-1');
      assert.equal(targets.at(-1).sessionId, first.sessionId);
      status = 'completed';
      await waitUntil(() => calls.send.length === 2);
      assert.equal((await getCompletionEvent(first.eventId, { stateDir })).delivery.wakeResult, 'completed');
    } finally { await engine.stop(); }
  });
});

it('retries rejected events with bounded backoff, defers them, and keeps sessions isolated', async () => {
  await withService({ maxDeliveryAttempts: 2, deliveryRetryBaseMs: 40, deliveryRetryMaxMs: 80, deliveryWindowMs: 5000 }, async ({ stateDir, prepare }) => {
    const rejected = await writeEvent(stateDir, 'job-rejected', { sessionId: 'sess-1' });
    const ok = await writeEvent(stateDir, 'job-ok', { sessionId: 'sess-2' });
    await prepare(() => {});
    const { ctx, calls } = createHost((input, count) => {
      if (input.sessionId === 'sess-2') return acceptedResult(input, 'cmd-s2');
      return {
        requestId: input.requestId,
        session: { sessionId: input.sessionId },
        operation: { session: { sessionId: input.sessionId }, sessionId: input.sessionId, commandId: 'cmd-s1' },
        admission: 'rejected',
        delivery: 'none',
        reason: 'owner busy',
      };
    });
    const engine = new ExtensionWakeEngine(ctx, engineOptions(stateDir));
    try {
      await engine.start();
      await waitUntil(async () => {
        const stored = await getCompletionEvent(rejected.eventId, { stateDir, env: {} });
        return stored.delivery.status === 'deferred';
      });
      const stored = await getCompletionEvent(rejected.eventId, { stateDir, env: {} });
      assert.equal(stored.delivery.status, 'deferred');
      assert.equal(stored.delivery.outcome, 'rejected');
      assert.equal(stored.delivery.attempts, 2);
      assert.equal(stored.delivery.lastError, 'owner busy');
      assert.equal('nextAttemptAt' in stored.delivery, false);
      const storedOk = await getCompletionEvent(ok.eventId, { stateDir, env: {} });
      assert.equal(storedOk.delivery.status, 'delivered');
      assert.equal(storedOk.delivery.outcome, 'accepted');
      const sendsForS1 = calls.send.filter(input => input.sessionId === 'sess-1');
      const sendsForS2 = calls.send.filter(input => input.sessionId === 'sess-2');
      assert.equal(sendsForS1.length, 2);
      assert.equal(sendsForS2.length, 1);
      assert.equal(sendsForS2[0].prompt.includes('job-ok'), false);
      assert.equal(sendsForS2[0].prompt.includes('job-rejected'), false);
      assert.equal(sendsForS1.every(input => !input.prompt.includes('job-rejected') && !input.prompt.includes('job-ok')), true);
      await new Promise(resolve => setTimeout(resolve, 150));
      assert.equal(calls.send.filter(input => input.sessionId === 'sess-1').length, 2, 'no hot retry loop after deferral');
      const client = await connectWaitService({ stateDir, clientType: 'cli' });
      try {
        const listed = await client.list();
        const summary = listed.events.find(item => item.eventId === rejected.eventId);
        assert.equal(summary.delivery.status, 'deferred');
        assert.equal(summary.delivery.outcome, 'rejected');
        for (const item of listed.events) assert.ok(item.sessionId);
      } finally {
        client.close();
      }
    } finally {
      await engine.stop();
    }
  });
});

it('retries transient host-unavailable failures and delivers once the host recovers', async () => {
  await withService({ maxDeliveryAttempts: 3, deliveryRetryBaseMs: 30, deliveryRetryMaxMs: 60, deliveryWindowMs: 5000 }, async ({ stateDir, prepare }) => {
    const event = await writeEvent(stateDir, 'job-host-retry');
    await prepare(() => {});
    const { ctx, calls, logs } = createHost((input, count) => {
      if (count === 1) {
        throw Object.assign(new Error('Window Host is unavailable'), { code: 'host-unavailable' });
      }
      return acceptedResult(input, 'cmd-recovered');
    });
    const engine = new ExtensionWakeEngine(ctx, engineOptions(stateDir));
    try {
      await engine.start();
      await waitUntil(async () => {
        const stored = await getCompletionEvent(event.eventId, { stateDir, env: {} });
        return stored.delivery.status === 'delivered' && stored.delivery.outcome === 'accepted';
      });
      const stored = await getCompletionEvent(event.eventId, { stateDir, env: {} });
      assert.equal(stored.delivery.attempts, 2);
      assert.equal(stored.delivery.commandId, 'cmd-recovered');
      assert.equal(calls.send.length, 2);
      assert.equal(logs.some(entry => entry.level === 'warn' && /unavailable/i.test(entry.message)), true);
    } finally {
      await engine.stop();
    }
  });
});

it('keeps events in the ledger and does not crash when sessions.write is not granted', async () => {
  await withService({ maxDeliveryAttempts: 2, deliveryRetryBaseMs: 30, deliveryRetryMaxMs: 60, deliveryWindowMs: 5000 }, async ({ stateDir, prepare }) => {
    const event = await writeEvent(stateDir, 'job-not-granted');
    await prepare(() => {});
    const { ctx, calls, logs } = createHost(() => {
      throw Object.assign(new Error('sessions.write is not granted'), { code: 'not-granted' });
    });
    ctx.grants = {
      async request() {
        calls.grants.push({});
        throw new Error('grant dialog dismissed');
      },
    };
    const engine = new ExtensionWakeEngine(ctx, engineOptions(stateDir));
    try {
      await engine.start();
      await waitUntil(async () => {
        const stored = await getCompletionEvent(event.eventId, { stateDir, env: {} });
        return stored.delivery.status === 'deferred';
      });
      const stored = await getCompletionEvent(event.eventId, { stateDir, env: {} });
      assert.equal(stored.delivery.status, 'deferred');
      assert.equal(stored.delivery.outcome, 'not-granted');
      assert.equal(stored.delivery.attempts, 2);
      assert.match(stored.delivery.lastError, /not granted/);
      assert.equal(calls.grants.length, 1);
      assert.equal(calls.send.length, 2);
      assert.equal(engine.connected, true);
      assert.ok(logs.some(entry => entry.level === 'warn' && /grant/i.test(entry.message)));
      const summaryList = await (async () => {
        const client = await connectWaitService({ stateDir, clientType: 'cli' });
        try { return (await client.list()).events; } finally { client.close(); }
      })();
      const summary = summaryList.find(item => item.eventId === event.eventId);
      assert.equal(summary.delivery.status, 'deferred');
      assert.equal(summary.delivery.outcome, 'not-granted');
    } finally {
      await engine.stop();
    }
  });
});

it('defers unknown outcomes and unreported attempts, and never resends after crash or restart', async () => {
  await withService({ maxDeliveryAttempts: 3, deliveryRetryBaseMs: 30, deliveryRetryMaxMs: 60, deliveryWindowMs: 5000 }, async ({ stateDir, prepare }) => {
    const unknownEvent = await writeEvent(stateDir, 'job-unknown-result', { sessionId: 'sess-1' });
    const thrownEvent = await writeEvent(stateDir, 'job-thrown-error', { sessionId: 'sess-2' });
    const crashEvent = await writeEvent(stateDir, 'job-crash-after-claim', { sessionId: 'sess-3' });
    await prepare(() => {});

    let resolveHungSend;
    const hung = new Promise(resolve => { resolveHungSend = resolve; });
    const firstHost = createHost(input => {
      if (input.sessionId === 'sess-1') {
        return { admission: 'unknown', delivery: 'unknown', reason: 'Admission result unavailable' };
      }
      if (input.sessionId === 'sess-2') throw new Error('socket hang up');
      return hung;
    });
    const engine = new ExtensionWakeEngine(firstHost.ctx, engineOptions(stateDir));
    try {
      await engine.start();
      await waitUntil(async () => {
        const unknown = await getCompletionEvent(unknownEvent.eventId, { stateDir, env: {} });
        const thrown = await getCompletionEvent(thrownEvent.eventId, { stateDir, env: {} });
        const crash = await getCompletionEvent(crashEvent.eventId, { stateDir, env: {} });
        return unknown.delivery.status === 'deferred'
          && thrown.delivery.status === 'deferred'
          && crash.delivery.status === 'pending'
          && crash.delivery.attempts === 1
          && crash.delivery.outcome === undefined;
      });
      const unknown = await getCompletionEvent(unknownEvent.eventId, { stateDir, env: {} });
      assert.equal(unknown.delivery.outcome, 'unknown');
      assert.equal(unknown.delivery.attempts, 1);
      assert.equal(unknown.delivery.lastError, 'Admission result unavailable');
      const thrown = await getCompletionEvent(thrownEvent.eventId, { stateDir, env: {} });
      assert.equal(thrown.delivery.outcome, 'unknown');
      assert.equal(thrown.delivery.attempts, 1);
      assert.match(thrown.delivery.lastError, /socket hang up/);
      // The hung send has persisted its attempt before sending.
      assert.equal(firstHost.calls.send.some(input => input.sessionId === 'sess-1'), true);
      assert.equal(firstHost.calls.send.some(input => input.sessionId === 'sess-2'), true);
      assert.equal(firstHost.calls.send.some(input => input.sessionId === 'sess-3'), true);

      // Crash/stop while the third send is unreported: the service reconciles the attempt as unknown.
      await engine.stop();
      resolveHungSend(acceptedResult({ sessionId: 'sess-3', requestId: 'ignored' }, 'late-ignored'));
      await flushAsync();
      await waitUntil(async () => {
        const crash = await getCompletionEvent(crashEvent.eventId, { stateDir, env: {} });
        return crash.delivery.status === 'deferred' && crash.delivery.outcome === 'unknown';
      });
      const crash = await getCompletionEvent(crashEvent.eventId, { stateDir, env: {} });
      assert.equal(crash.delivery.attempts, 1);
      assert.equal(crash.delivery.requestId !== undefined, true);
      assert.match(crash.delivery.lastError, /connection closed/i);
    } finally {
      await engine.stop();
    }

    // Restart a fresh extension against the same service/ledger: nothing is auto-resent.
    const secondHost = createHost(input => acceptedResult(input, 'cmd-unexpected'));
    const secondEngine = new ExtensionWakeEngine(secondHost.ctx, engineOptions(stateDir));
    try {
      await secondEngine.start();
      await new Promise(resolve => setTimeout(resolve, 120));
      assert.equal(secondHost.calls.send.length, 0);
      for (const event of [unknownEvent, thrownEvent, crashEvent]) {
        const stored = await getCompletionEvent(event.eventId, { stateDir, env: {} });
        assert.equal(stored.delivery.status, 'deferred');
        assert.equal(stored.delivery.outcome, 'unknown');
        assert.equal(stored.delivery.attempts, 1);
      }
    } finally {
      await secondEngine.stop();
    }
  });
});

it('does not start or create the service state directory when unavailable, then reconnects and delivers catch-up events', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ssh-mcp-ext-reconnect-'));
  const stateDir = join(root, 'missing-service');
  const service = new WaitService({
    stateDir,
    processStartTime: 'test:1',
    idleTimeoutMs: 600000,
    heartbeatIntervalMs: 600000,
    deliveryWindowMs: 5000,
    maxDeliveryAttempts: 2,
    deliveryRetryBaseMs: 30,
    deliveryRetryMaxMs: 60,
  });
  try {
    const { ctx, calls, logs } = createHost(input => acceptedResult(input, 'cmd-catchup'));
    const engine = new ExtensionWakeEngine(ctx, engineOptions(stateDir, { reconnectBaseMs: 30, reconnectMaxMs: 60 }));
    try {
      await engine.start();
      await new Promise(resolve => setTimeout(resolve, 80));
      await assert.rejects(access(stateDir), error => error.code === 'ENOENT');
      assert.equal(calls.send.length, 0);
      assert.equal(engine.connected, false);
      assert.ok(logs.some(entry => entry.level === 'warn' && /unavailable/i.test(entry.message)));

      // Extension downtime caused an old never-attempted event to become deferred; it must catch up on reconnect.
      const deferred = await writeEvent(stateDir, 'job-catchup', {
        delivery: { status: 'deferred', attempts: 0 },
      });
      await service.start();
      await waitUntil(async () => {
        const stored = await getCompletionEvent(deferred.eventId, { stateDir, env: {} });
        return stored.delivery.status === 'delivered';
      }, 6000);
      const stored = await getCompletionEvent(deferred.eventId, { stateDir, env: {} });
      assert.equal(stored.delivery.status, 'delivered');
      assert.equal(stored.delivery.outcome, 'accepted');
      assert.equal(calls.send.length, 1);
      assert.equal(calls.send[0].sessionId, 'sess-1');
      assert.equal(calls.send[0].prompt.includes('job-catchup'), false);
    } finally {
      await engine.stop();
    }
  } finally {
    await service.stop({ force: true }).catch(() => {});
    await rm(root, { recursive: true, force: true }).catch(() => {});
  }
});

it('activate/deactivate entry exposes idempotent lifecycle and stops polling after deactivate', async () => {
  await withService({}, async ({ stateDir, prepare }) => {
    const first = await writeEvent(stateDir, 'job-entry-1');
    await prepare(() => {});
    const { ctx, calls } = createHost(input => acceptedResult(input, 'cmd-entry'));
    try {
      await activateEntry(ctx, engineOptions(stateDir));
      await waitUntil(async () => {
        const stored = await getCompletionEvent(first.eventId, { stateDir, env: {} });
        return stored.delivery.status === 'delivered';
      });
      assert.equal(calls.send.filter(input => input.sessionId === 'sess-1').length, 1);
      assert.equal(calls.grants.length, 1);
      await deactivateEntry();
      await deactivateEntry();

      const second = await writeEvent(stateDir, 'job-entry-2');
      await new Promise(resolve => setTimeout(resolve, 120));
      assert.equal(calls.send.length, 1);
      const stored = await getCompletionEvent(second.eventId, { stateDir, env: {} });
      assert.equal(stored.delivery.status, 'pending');
      assert.equal(stored.delivery.attempts, 0);
    } finally {
      await deactivateEntry();
    }
  });
});

it('activate resolves when the shared service is unavailable without creating state or rejecting', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ssh-mcp-ext-entry-missing-'));
  const stateDir = join(root, 'absent');
  const { ctx, calls } = createHost(input => acceptedResult(input, 'cmd-never'));
  try {
    await activateEntry(ctx, engineOptions(stateDir));
    await new Promise(resolve => setTimeout(resolve, 60));
    await assert.rejects(access(stateDir), error => error.code === 'ENOENT');
    assert.equal(calls.send.length, 0);
    assert.equal(calls.grants.length, 1);
    await deactivateEntry();
    await deactivateEntry();
  } finally {
    await deactivateEntry();
    await rm(root, { recursive: true, force: true }).catch(() => {});
  }
});
