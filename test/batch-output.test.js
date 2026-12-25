import { it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { registerWorkspaceToolset } from '../build/core/workspace-tools.js';
import { TaskService } from '../build/services/task-service.js';

const origin = { host: 'codex', bindingKey: 'a'.repeat(64), environmentId: 'b'.repeat(64) };
const owner = { sessionId: 'session', origin };
function tools(runtime, context = {}, hostSession = true) {
  const tools = new Map();
  registerWorkspaceToolset({ registerTool(name, { inputSchema, annotations }, handler) {
    const schema = inputSchema instanceof z.ZodObject ? inputSchema : z.object(inputSchema);
    tools.set(name, { schema, annotations, async call(args, extra = {}) {
      const reply = await handler(schema.parse(args), extra);
      assert.ok(!reply.isError, reply.content[0].text);
      return JSON.parse(reply.content[0].text);
    } });
  } }, { hostSession, bindingSchema: z.string().optional(),
    resolveSessionId: () => owner.sessionId,
    resolveContext: async () => ({ origin, runtime, maintain() {}, ...context }),
  });
  return tools;
}

function chunk(bytes, totalBytes = bytes.length) {
  return { startOffset: 0, nextOffset: bytes.length, totalBytes, hasMore: totalBytes > bytes.length,
    data: Buffer.from(bytes).toString('base64') };
}
const page = jobId => ({ jobId, state: 'exited', terminal: true, exitCode: 0, stdout: chunk('ok'), stderr: chunk('') });

it('v5 accepts unique jobIds only for first pages, keeping legacy output and single limits', async () => {
  const legacy = tools({}, {}, false);
  const v5 = tools({});
  const read = ['remote_read', 'remote_list', 'remote_find', 'remote_search', 'remote_output', 'remote_pending'];
  for (const [name, tool] of v5) {
    const previous = legacy.get(name).annotations;
    if (read.includes(name)) assert.equal(previous, undefined);
    assert.deepEqual(tool.annotations, read.includes(name) ? { readOnlyHint: true, destructiveHint: false } : previous, name);
  }
  const old = legacy.get('remote_output').schema;
  const { schema } = v5.get('remote_output');
  assert.equal(old.safeParse({ jobIds: ['a'] }).success, false);
  for (const args of [{ jobId: 'a' }, { jobId: 'a', tail: true }, { jobId: 'a', stdoutOffset: 2, maxBytes: 1 }]) {
    assert.deepEqual(schema.parse(args), old.parse(args));
  }
  assert.equal(schema.parse({ jobId: 'a' }).maxBytes, 16000);
  const batch = { jobIds: ['a'], format: 'auto', binding: 'here' };
  assert.deepEqual(schema.parse(batch), batch);
  for (const args of [{}, { jobId: 'a', maxBytes: 16001 }, { jobIds: [] }, { jobIds: ['a', 'a'] },
    { jobIds: ['a', 'b', 'c', 'd', 'e'] }, { jobIds: ['a', '../b'] }, { jobIds: [''] },
    ...[{ jobId: 'b' }, { maxBytes: 16000 }, { stdoutOffset: 0 }, { stderrOffset: 0 },
      { tail: false }, { sessionId: 'x' }, { format: 'text' }].map(extra => ({ ...batch, ...extra }))]) {
    assert.equal(schema.safeParse(args).success, false, JSON.stringify(args));
  }
});

it('four snapshots overlap, settle out of order, and keep independent byte cursors and errors', async () => {
  const ids = ['late', 'running', 'split', 'timeout'];
  const requests = [], failures = [], order = [];
  const gates = new Map();
  const runtime = { tasks: { record: async () => owner }, remote: {
    async call(action, request, options) {
      requests.push({ action, request, signal: options?.signal });
      const { jobId } = request;
      await new Promise(resolve => {
        gates.set(jobId, resolve);
        if (gates.size === ids.length) queueMicrotask(() => {
          for (const id of [...ids].reverse()) gates.get(id)();
        });
      });
      order.push(jobId);
      if (jobId === 'timeout') throw Object.assign(new Error('deadline'), { code: 'COMMAND_TIMEOUT', retriable: true });
      if (jobId === 'running') return { jobId, state: 'running', terminal: false, stdout: chunk(''), stderr: chunk('err', 9) };
      if (jobId === 'split') return { ...page(jobId), stdout: chunk([0xe4], 3) };
      return { ...page(jobId), exitCode: -15, reason: 'OUTPUT_LIMIT', outputTruncated: true, stdout: chunk('x'.repeat(4096), 5000) };
    },
  } };
  const output = tools(runtime, { onExchangeFailure: e => failures.push(e.code),
    release() { order.push('release'); } }).get('remote_output');
  const signal = AbortSignal.timeout(5000);
  const { results } = await output.call({ jobIds: ids, binding: 'here' }, { signal });
  assert.deepEqual(order, [...ids].reverse().concat('release'));
  assert.deepEqual(requests, ids.map(jobId => ({ action: 'output', request: { jobId, maxBytes: 4096, includeOutcome: true }, signal })));
  assert.deepEqual(results.map(x => [x.index, x.jobId]), ids.map((id, i) => [i, id]));
  assert.deepEqual(results[0], { index: 0, jobId: 'late', state: 'exited', terminal: true, exitCode: -15,
    outputTruncated: true, reason: 'OUTPUT_LIMIT', stdout: { text: 'x'.repeat(4096), startOffset: 0,
      nextOffset: 4096, totalBytes: 5000, hasMore: true } });
  assert.deepEqual(results[1], { index: 1, jobId: 'running', state: 'running', terminal: false,
    stderr: { text: 'err', startOffset: 0, nextOffset: 3, totalBytes: 9, hasMore: true } });
  assert.deepEqual(results[2].stdout, chunk([0xe4], 3));
  assert.deepEqual(results[3], { index: 3, jobId: 'timeout', code: 'COMMAND_TIMEOUT', message: 'deadline', retriable: true });
  assert.deepEqual(failures, ['COMMAND_TIMEOUT']);
});

it('batch reads and subsequent batch ack use the same durable host, binding and session ownership', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'batch-output-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const calls = [];
  const remote = { async call(action, request, options) {
    options?.beforeSend?.();
    if (action === 'task_register') return { jobId: request.command };
    if (action === 'task_start') return { jobId: request.jobId, state: 'running' };
    calls.push([action, request]);
    if (action === 'ack_batch') return request.jobIds.map(jobId => ({ jobId, task: { jobId, state: 'exited', completedAt: 1 } }));
    return page(request.jobId);
  } };
  const tasks = new TaskService(remote, dir, 'binding');
  const workspace = tools({ tasks, remote });
  for (const [command, overrides] of [['a', {}], ['b', {}], ['other', { sessionId: 'other' }],
    ['host', { origin: { ...origin, host: 'zcode', environmentId: 'zcode-user' } }],
    ['binding', { origin: { ...origin, bindingKey: 'c'.repeat(64) } }]]) {
    await tasks.start({ ...owner, ...overrides, command, cwd: '/work' });
  }
  const output = workspace.get('remote_output');
  const { results } = await output.call({ jobIds: ['other', 'host', 'a', 'binding'] });
  assert.deepEqual(results.map(x => x.code ?? x.stdout.text), ['TASK_SCOPE_MISMATCH', 'TASK_SCOPE_MISMATCH', 'ok', 'TASK_SCOPE_MISMATCH']);
  assert.deepEqual(await output.call({ jobIds: ['b'], format: 'base64' }), { results: [{ index: 0, ...page('b') }] });
  const jobIds = ['a', 'b'];
  assert.deepEqual((await workspace.get('remote_ack').call({ jobIds })).acknowledged, jobIds);
  assert.deepEqual(calls, [...jobIds.map(jobId => ['output', { jobId, maxBytes: 4096, includeOutcome: true }]),
    ['ack_batch', { jobIds }]]);
});

it('mismatched helper identities and malformed pages cannot replace another result', async () => {
  const output = tools({ tasks: { record: async () => owner }, remote: {
    async call(_, { jobId }) {
      if (jobId === 'wrong') return page('good');
      if (jobId === 'big') return { ...page(jobId), stdout: chunk('x'.repeat(4097)) };
      return page(jobId);
    },
  } }).get('remote_output');
  const { results } = await output.call({ jobIds: ['wrong', 'big', 'good'] });
  assert.deepEqual(results.map(row => [row.jobId, row.code ?? row.stdout.text]),
    [['wrong', 'TASK_SCOPE_MISMATCH'], ['big', 'INVALID_HELPER_RESPONSE'], ['good', 'ok']]);
});

it('cancellation during ownership checks stops unsent reads but retains a dispatched result', async () => {
  const controller = new AbortController();
  const sent = [];
  const cancelled = new Promise(resolve => controller.signal.addEventListener('abort', resolve, { once: true }));
  const output = tools({
    tasks: { async record(jobId) {
      if (jobId === 'slow') await cancelled;
      return owner;
    } },
    remote: { async call(_, { jobId }) {
      sent.push(jobId);
      controller.abort();
      return page(jobId);
    } },
  }).get('remote_output');
  const { results } = await output.call({ jobIds: ['slow', 'sent'] }, { signal: controller.signal });
  assert.deepEqual(sent, ['sent']);
  assert.equal(results[0].code, 'REQUEST_CANCELLED');
  assert.equal(results[1].stdout.text, 'ok');
});
