import { it } from 'node:test';
import assert from 'node:assert/strict';
import { taskView } from '../build/core/task-view.js';

const jobId = 'bc081470-1054-4e72-ae30-f5acf8c0b6bf';
const internal = {
  schemaVersion: 1, requestHash: 'secret', workerIdentity: '123', workerPid: 424,
  pid: 9001, processIdentity: '345', createdAt: 123, startedAt: 124, completedAt: 125, eventId: 'private',
};
const bytes = value => Buffer.byteLength(JSON.stringify(value));

it('keeps terminal facts and cancellation outcomes without exposing process, request or ledger internals', () => {
  for (const details of [
    { state: 'exited', exitCode: 0 },
    { state: 'exited', exitCode: 1, outputTruncated: true, reason: 'TIMEOUT' },
    { state: 'interrupted', errorCode: 'INVALID_CWD', reason: 'START_REJECTED' },
    { state: 'interrupted', error: 'disk full', reason: 'EXECUTION_ERROR' },
    { state: 'cancelled', reason: 'CANCELLED_BEFORE_START', cancelRequested: false },
    { state: 'running', cancelRequested: true },
    { state: 'unknown', reason: 'WORKER_UNAVAILABLE' },
  ]) {
    const task = { jobId, ...details };
    for (const name of ['remote_status', 'remote_cancel']) {
      const result = taskView(name, Object.freeze({ ...internal, ...task }));
      assert.deepEqual(result, task);
      assert.ok(bytes(result) <= 200);
    }
    assert.deepEqual(taskView('remote_wait', { task: { ...internal, ...task }, timedOut: false,
      stdoutOffset: 20, stderrOffset: 0 }), { task, timedOut: false });
  }
});

it('timeout discourages polling without suggesting a repeat, promising a wake or losing the last state', () => {
  for (const state of ['running', 'unknown', 'exited']) {
    const task = { jobId, state };
    const result = taskView('remote_wait', { task: { ...internal, ...task }, timedOut: true, stdoutOffset: 10, stderrOffset: 5 });
    assert.deepEqual(result.task, task);
    assert.equal(result.timedOut, true);
    assert.match(result.nextAction, /do not poll/i);
    assert.match(result.nextAction, /sleep.*yield/i);
    assert.doesNotMatch(result.nextAction, /wake|notify|retry|repeat|remote_wait/i);
    assert.ok(bytes(result) <= 200);
  }
});

it('keeps pending recovery keys, pagination and scan issues, never implies an unobserved task is running', () => {
  const entry = { jobId, createdAt: '2026-12-21T09:20:10.120Z', cwd: '/work', commandPreview: 'npm test', state: 'exited', exitCode: 0 };
  const page = { tasks: [{ ...entry, deliveryStatus: 'pending', eventId: 'internal' }, { jobId: 'prepared' }], nextOffset: 50, registryIssueCount: 2 };
  const result = taskView('remote_pending', page);
  assert.deepEqual(result, { ...page, tasks: [entry, { jobId: 'prepared' }] });
  assert.ok(bytes(result.tasks[0]) <= 200);
  assert.deepEqual(taskView('remote_pending', { tasks: [], nextOffset: null, registryIssueCount: 0 }), { tasks: [] });
});

it('passes other tools, including ACK and its partial failures, through unchanged', () => {
  const batch = { acknowledged: ['ok'], failed: [{ jobId, code: 'FAILED' }], unattempted: ['later'] };
  for (const name of ['remote_ack', 'remote_output', 'remote_service']) assert.equal(taskView(name, batch), batch);
});
