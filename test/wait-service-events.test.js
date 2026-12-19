import { it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';
import {
  COMPLETION_EVENT_DELIVERY_STATUSES,
  COMPLETION_EVENT_SCHEMA_VERSION,
  DEFAULT_COMPLETION_EVENT_DELIVERY_WINDOW_MS,
  MAX_COMMAND_PREVIEW_CHARS,
  boundedCommandPreview,
  createCompletionEvent,
  deferExpiredCompletionEvents,
  getCompletionEvent,
  isCompletionEventImmediate,
  listCompletionEvents,
  listImmediateCompletionEvents,
  markCompletionEventConfirmed,
  markCompletionEventDelivered,
  parseCompletionEvent,
  readCompletionEvents,
  readWakeLedger,
  summarizeCompletionEvent,
  updateCompletionEventDelivery,
  writeCompletionEvent,
} from '../build/services/wait-service-events.js';

function eventIdFor(workspaceId = 'ws-alpha', jobId = 'job-1', state = 'exited', completedAt = 1765756800) {
  return createHash('sha256').update(JSON.stringify([workspaceId, jobId, state, completedAt])).digest('hex');
}

function baseInput(overrides = {}) {
  const completedAt = overrides.completedAt ?? '2026-12-15T00:00:10.000Z';
  const workspaceId = overrides.workspaceId ?? 'ws-alpha';
  const jobId = overrides.jobId ?? 'job-1';
  const state = overrides.state ?? 'exited';
  return {
    eventId: overrides.eventId ?? eventIdFor(workspaceId, jobId, state, 1765756800),
    jobId,
    workspaceId,
    bindingName: 'alpha',
    profilePath: '/workspace/.ssh-mcp-workspace.alpha.json',
    sessionId: 'sess-1',
    intent: 'run tests',
    commandPreview: 'npm test',
    state,
    exitCode: 0,
    createdAt: '2026-12-15T00:00:00.000Z',
    completedAt,
    ...overrides,
  };
}

it('redacts credential-bearing command lines before truncation and when reading legacy events', () => {
  for (const value of [
    'export API_TOKEN=fixture-value; echo ok',
    'curl -H "Authorization: Bearer fixture-value" https://example.invalid',
    'tool --password "quoted fixture-value" --verbose',
    'test https://demo:fixture-value@example.invalid/',
    'curl -u demo:fixture-value example.invalid',
  ]) {
    assert.doesNotMatch(boundedCommandPreview(value), /fixture-value/);
    const event = createCompletionEvent(baseInput({ commandPreview: value }));
    assert.doesNotMatch(JSON.stringify(event), /fixture-value/);
    assert.doesNotMatch(parseCompletionEvent({ ...event, commandPreview: value }).commandPreview, /fixture-value/);
  }
  assert.equal(boundedCommandPreview('npm  test'), 'npm test');
});

async function withRoot(run) {
  const root = await mkdtemp(join(tmpdir(), 'ssh-mcp-events-'));
  try {
    await run({ root, stateDir: join(root, 'service') });
  } finally {
    const child = relative(tmpdir(), root);
    assert.ok(child && !isAbsolute(child) && !child.startsWith('..'));
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
  }
}

it('creates a strictly validated schemaVersion 1 completion event with a bounded command preview', () => {
  const input = baseInput({
    commandPreview: `SECRET_TOKEN=${'x'.repeat(400)}\nsecond line`,
    completedAt: '2026-12-15T00:00:02.500Z',
  });
  const event = createCompletionEvent(input);
  assert.equal(event.schemaVersion, COMPLETION_EVENT_SCHEMA_VERSION);
  assert.equal(event.schemaVersion, 1);
  assert.equal(event.eventId, input.eventId);
  assert.equal(event.jobId, 'job-1');
  assert.equal(event.workspaceId, 'ws-alpha');
  assert.equal(event.bindingName, 'alpha');
  assert.equal(event.profilePath, '/workspace/.ssh-mcp-workspace.alpha.json');
  assert.equal(event.sessionId, 'sess-1');
  assert.equal(event.intent, 'run tests');
  assert.equal(event.state, 'exited');
  assert.equal(event.exitCode, 0);
  assert.equal(event.createdAt, '2026-12-15T00:00:00.000Z');
  assert.equal(event.completedAt, '2026-12-15T00:00:02.500Z');
  assert.equal(event.durationMs, 2500);
  assert.ok(event.commandPreview.length <= MAX_COMMAND_PREVIEW_CHARS);
  assert.equal(event.commandPreview.includes('\n'), false);
  assert.ok(event.outputHint.length > 0 && event.outputHint.length <= 500);
  assert.deepEqual(event.nextAction, {
    readOutput: 'remote_output',
    checkStatus: 'remote_status',
    acknowledge: 'remote_ack',
  });
  assert.deepEqual(event.delivery, { status: 'pending', attempts: 0 });
  assert.equal('env' in event, false);
  assert.equal('stdout' in event, false);
  assert.equal('stderr' in event, false);
  assert.deepEqual(COMPLETION_EVENT_DELIVERY_STATUSES, ['pending', 'deferred', 'delivered', 'confirmed']);
  assert.equal(DEFAULT_COMPLETION_EVENT_DELIVERY_WINDOW_MS, 5 * 60 * 1000);
  assert.equal(MAX_COMMAND_PREVIEW_CHARS, 200);
  assert.equal(boundedCommandPreview('a'.repeat(250)).length, 200);
  assert.equal(boundedCommandPreview('line one\r\nline two'), 'line one line two');

  // Strict parsing rejects unknown fields, wrong schema/version shapes and overlong previews.
  assert.deepEqual(parseCompletionEvent(JSON.parse(JSON.stringify(event))), event);
  assert.equal(parseCompletionEvent({ ...event, unexpected: true }), undefined);
  assert.equal(parseCompletionEvent({ ...event, schemaVersion: 2 }), undefined);
  assert.equal(parseCompletionEvent({ ...event, eventId: 'not-a-hash' }), undefined);
  assert.equal(parseCompletionEvent({ ...event, commandPreview: 'x'.repeat(201) }), undefined);
  assert.equal(parseCompletionEvent({ ...event, state: 'running' }), undefined);
  assert.equal(parseCompletionEvent({ ...event, durationMs: -1 }), undefined);
  assert.equal(parseCompletionEvent({ ...event, delivery: { status: 'unknown', attempts: 0 } }), undefined);
  assert.equal(parseCompletionEvent({ ...event, delivery: { ...event.delivery, extra: 1 } }), undefined);
  assert.equal(parseCompletionEvent({ ...event, profilePath: 'relative.json' }), undefined);
  assert.equal(createCompletionEvent(baseInput({ state: 'cancelled', exitCode: undefined })).state, 'cancelled');
  assert.equal(createCompletionEvent(baseInput({ state: 'cancelled', exitCode: undefined })).exitCode, undefined);
});

it('writes events atomically and idempotently without clobbering delivery progress', async () => {
  await withRoot(async ({ stateDir }) => {
    const event = createCompletionEvent(baseInput());
    const target = join(stateDir, 'events', `${event.eventId}.json`);
    const first = await writeCompletionEvent(event, { stateDir, env: {} });
    assert.equal(first.created, true);
    assert.equal(first.path, target);
    assert.deepEqual(first.event, event);
    assert.deepEqual(await readFile(target, 'utf8'), JSON.stringify(event));
    if (process.platform !== 'win32') {
      assert.equal((await stat(target)).mode & 0o777, 0o600);
      assert.equal((await stat(join(stateDir, 'events'))).mode & 0o777, 0o700);
    }
    assert.equal((await readdir(join(stateDir, 'events'))).some(name => name.endsWith('.tmp')), false);

    const before = (await stat(target)).mtimeMs;
    const second = await writeCompletionEvent(event, { stateDir, env: {} });
    assert.equal(second.created, false);
    assert.deepEqual(second.event, event);
    assert.equal((await stat(target)).mtimeMs, before, 'identical re-write is a no-op');

    const updated = await updateCompletionEventDelivery(event.eventId, {
      status: 'delivered',
      attempts: 1,
      deliveredAt: '2026-12-15T00:00:03.000Z',
      inputId: 'input-1',
    }, { stateDir, env: {} });
    assert.equal(updated.delivery.status, 'delivered');
    assert.equal(updated.delivery.inputId, 'input-1');

    // Writing the same completion again keeps ledger delivery state and one file.
    const third = await writeCompletionEvent(event, { stateDir, env: {} });
    assert.equal(third.created, false);
    assert.equal(third.event.delivery.status, 'delivered');
    assert.equal(third.event.delivery.inputId, 'input-1');
    assert.deepEqual(await readdir(join(stateDir, 'events')), [`${event.eventId}.json`]);

    // Concurrent idempotent writes converge on one atomic file.
    const other = createCompletionEvent(baseInput({ jobId: 'job-2', eventId: eventIdFor('ws-alpha', 'job-2', 'exited', 1) }));
    await Promise.all(Array.from({ length: 8 }, () => writeCompletionEvent(other, { stateDir, env: {} })));
    assert.equal((await readdir(join(stateDir, 'events'))).filter(name => name === `${other.eventId}.json`).length, 1);
    assert.deepEqual(parseCompletionEvent(JSON.parse(await readFile(join(stateDir, 'events', `${other.eventId}.json`), 'utf8'))), other);

    // Updating a missing event is a structured, non-silent failure.
    await assert.rejects(
      updateCompletionEventDelivery('0'.repeat(64), { status: 'delivered' }, { stateDir, env: {} }),
      error => error.code === 'EVENT_NOT_FOUND',
    );
  });
});

it('never resets a damaged in-flight receipt to a fresh pending event on re-observation', async () => {
  await withRoot(async ({ stateDir }) => {
    const event = createCompletionEvent(baseInput());
    const { path } = await writeCompletionEvent(event, { stateDir });
    await writeFile(path, '{"delivery":{"wakePending":true');
    await assert.rejects(writeCompletionEvent(event, { stateDir }), { code: 'EVENT_INVALID' });
    await assert.rejects(readWakeLedger({ stateDir }), { code: 'INVALID_JSON' });
    assert.equal(await readFile(path, 'utf8'), '{"delivery":{"wakePending":true');
  });
});

it('Codex rows cannot acquire ZCode receipt fields or be downgraded into legacy rows', () => {
  const origin = { host: 'codex', environmentId: 'a'.repeat(64), bindingKey: 'b'.repeat(64) };
  const event = createCompletionEvent(baseInput({ origin, wakeEligible: false }));
  assert.equal(event.schemaVersion, 2);
  assert.deepEqual(event.origin, origin);
  for (const patch of [{ origin: undefined }, { schemaVersion: 1 }, { wakeEligible: true },
    { origin: { ...origin, host: 'other' } }, { origin: { ...origin, extra: true } },
    { delivery: { status: 'pending', attempts: 1, requestId: 'other', wakePending: true } }]) {
    assert.equal(parseCompletionEvent({ ...event, ...patch }), undefined);
  }
});

it('reports corrupt event files as issues without losing valid events', async () => {
  await withRoot(async ({ root, stateDir }) => {
    const valid = createCompletionEvent(baseInput());
    await writeCompletionEvent(valid, { stateDir, env: {} });
    await writeFile(join(stateDir, 'events', 'corrupt.json'), '{not json');
    await writeFile(join(stateDir, 'events', 'wrong-name.json'), JSON.stringify(valid));
    await writeFile(join(stateDir, 'events', 'ignored.tmp'), '{}');
    const read = await readCompletionEvents({ stateDir, env: {} });
    assert.deepEqual(read.events.map(event => event.eventId), [valid.eventId]);
    assert.deepEqual(read.issues.map(issue => [issue.file, issue.code]), [
      ['corrupt.json', 'INVALID_JSON'],
      ['wrong-name.json', 'INVALID_EVENT'],
    ]);

    // Reading a missing state directory is read-only and creates nothing.
    const missing = join(root, 'missing-service');
    const empty = await readCompletionEvents({ stateDir: missing, env: {} });
    assert.deepEqual(empty, { events: [], issues: [] });
    await assert.rejects(stat(missing), { code: 'ENOENT' });
  });
});

it('tracks delivery updates and moves pending events to deferred after the retry window', async () => {
  await withRoot(async ({ stateDir }) => {
    const completedAt = '2026-12-15T00:00:00.000Z';
    const base = Date.parse(completedAt);
    const pending = createCompletionEvent(baseInput({
      jobId: 'job-pending',
      eventId: eventIdFor('ws-alpha', 'job-pending'),
      completedAt,
    }));
    const deferred = createCompletionEvent(baseInput({
      jobId: 'job-deferred',
      eventId: eventIdFor('ws-alpha', 'job-deferred'),
      completedAt,
      delivery: { status: 'deferred', attempts: 3, lastError: 'extension unavailable' },
    }));
    const delivered = createCompletionEvent(baseInput({
      jobId: 'job-delivered',
      eventId: eventIdFor('ws-alpha', 'job-delivered'),
      completedAt,
      delivery: { status: 'delivered', attempts: 1, deliveredAt: completedAt, inputId: 'input-9' },
    }));
    for (const event of [pending, deferred, delivered]) await writeCompletionEvent(event, { stateDir, env: {} });

    assert.equal(isCompletionEventImmediate(pending, base + 1000, 5000), true);
    assert.equal(isCompletionEventImmediate(pending, base + 5000, 5000), false);
    assert.equal(isCompletionEventImmediate(deferred, base, 5000), false);
    assert.equal(isCompletionEventImmediate(delivered, base, 5000), false);

    // Before expiry both pending and deferred are ordered by completedAt/createdAt.
    const beforeExpiry = await listImmediateCompletionEvents({ stateDir, env: {}, now: base + 4999, deliveryWindowMs: 5000 });
    assert.deepEqual(beforeExpiry.map(event => event.jobId), ['job-pending']);

    const confirmed = await updateCompletionEventDelivery(delivered.eventId, {
      status: 'confirmed',
      lastAttemptAt: completedAt,
    }, { stateDir, env: {} });
    assert.equal(confirmed.delivery.status, 'confirmed');
    assert.equal(confirmed.delivery.inputId, 'input-9');

    const failed = await updateCompletionEventDelivery(pending.eventId, {
      attempts: 2,
      lastAttemptAt: completedAt,
      nextAttemptAt: '2026-12-15T00:00:04.000Z',
      lastError: 'host unavailable',
    }, { stateDir, env: {} });
    assert.equal(failed.delivery.attempts, 2);
    assert.equal(failed.delivery.status, 'pending');
    assert.equal(failed.delivery.lastError, 'host unavailable');

    const transferred = await deferExpiredCompletionEvents({
      stateDir, env: {}, now: base + 5000, deliveryWindowMs: 5000,
    });
    assert.deepEqual(transferred.map(event => event.jobId), ['job-pending']);
    const storedPending = await getCompletionEvent(pending.eventId, { stateDir, env: {} });
    assert.equal(storedPending.delivery.status, 'deferred');
    assert.equal(storedPending.delivery.attempts, 2);
    assert.equal(storedPending.delivery.lastError, 'host unavailable');
    assert.equal((await getCompletionEvent(deferred.eventId, { stateDir, env: {} })).delivery.status, 'deferred');
    assert.equal((await getCompletionEvent(delivered.eventId, { stateDir, env: {} })).delivery.status, 'confirmed');
    assert.deepEqual(await listImmediateCompletionEvents({ stateDir, env: {}, now: base + 5001, deliveryWindowMs: 5000 }), []);
  });
});

it('filters lists strictly by workspace, binding and session and summarizes without sensitive fields', async () => {
  await withRoot(async ({ stateDir }) => {
    const entries = [
      createCompletionEvent(baseInput({ workspaceId: 'ws-a', bindingName: 'alpha', sessionId: 'sess-1', jobId: 'job-a1', eventId: eventIdFor('ws-a', 'job-a1') })),
      createCompletionEvent(baseInput({ workspaceId: 'ws-a', bindingName: 'beta', sessionId: 'sess-1', jobId: 'job-a2', eventId: eventIdFor('ws-a', 'job-a2') })),
      createCompletionEvent(baseInput({ workspaceId: 'ws-a', bindingName: 'alpha', sessionId: 'sess-2', jobId: 'job-a3', eventId: eventIdFor('ws-a', 'job-a3') })),
      createCompletionEvent(baseInput({ workspaceId: 'ws-b', bindingName: 'alpha', sessionId: 'sess-1', jobId: 'job-b1', eventId: eventIdFor('ws-b', 'job-b1') })),
    ];
    for (const event of entries) await writeCompletionEvent(event, { stateDir, env: {} });

    const matching = await listCompletionEvents(
      { workspaceId: 'ws-a', binding: 'alpha', sessionId: 'sess-1' },
      { stateDir, env: {} },
    );
    assert.deepEqual(matching.map(event => event.jobId), ['job-a1']);
    assert.equal(matching[0].profilePath, '/workspace/.ssh-mcp-workspace.alpha.json');

    const byBinding = await listCompletionEvents({ binding: 'beta' }, { stateDir, env: {} });
    assert.deepEqual(byBinding.map(event => event.jobId), ['job-a2']);
    const bySession = await listCompletionEvents({ sessionId: 'sess-2' }, { stateDir, env: {} });
    assert.deepEqual(bySession.map(event => event.jobId), ['job-a3']);
    const all = await listCompletionEvents({}, { stateDir, env: {} });
    assert.equal(all.length, 4);

    const summary = summarizeCompletionEvent(matching[0]);
    assert.equal(summary.eventId, matching[0].eventId);
    assert.equal(summary.jobId, 'job-a1');
    assert.equal(summary.intent, 'run tests');
    assert.equal(summary.state, 'exited');
    assert.equal(summary.commandPreview, 'npm test');
    assert.equal(summary.binding, 'alpha');
    assert.equal(summary.delivery.status, 'pending');
    assert.equal('profilePath' in summary, false);
    assert.equal('env' in summary, false);
    assert.equal(JSON.stringify(summary).includes('SECRET'), false);
  });
});
