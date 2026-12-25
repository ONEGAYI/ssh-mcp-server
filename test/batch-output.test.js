import { it } from 'node:test';
import assert from 'node:assert/strict';
import { identityStateDirectory } from '../build/config/workspace.js';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { z } from 'zod';
import { registerWorkspaceToolset } from '../build/core/workspace-tools.js';
import { RemoteAgentError } from '../build/services/remote-agent-client.js';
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
    resolveContext: async (_, extra) => ({ origin, runtime, maintain() {},
      ...(typeof context === 'function' ? await context(extra) : context) }),
  });
  return tools;
}

function chunk(bytes, totalBytes = bytes.length) {
  return { startOffset: 0, nextOffset: bytes.length, totalBytes, hasMore: totalBytes > bytes.length,
    data: Buffer.from(bytes).toString('base64') };
}
const page = jobId => ({ jobId, state: 'exited', terminal: true, exitCode: 0, stdout: chunk('ok'), stderr: chunk('') });
const owned = { record: async () => owner, rejection: async () => undefined };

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
  const runtime = { tasks: owned, remote: {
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
  let signal;
  const output = tools(runtime, extra => {
    signal = extra.signal;
    return { onExchangeFailure: e => failures.push(e.code), release() { order.push('release'); } };
  }).get('remote_output');
  const { results } = await output.call({ jobIds: ids, binding: 'here' }, { signal: AbortSignal.timeout(5000) });
  assert.deepEqual(order, [...ids].reverse().concat('release'));
  assert.ok(signal instanceof AbortSignal && requests.every(r => r.signal === signal));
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

it('an owned local rejection supersedes prepared without SSH and can be acknowledged with a normal result', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'batch-output-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const calls = [];
  const remote = { async call(action, { command, jobId, jobIds }) {
    if (action === 'task_register') return { jobId: command };
    if (action === 'task_start') {
      if (jobId !== 'ok') throw new RemoteAgentError('INVALID_CWD', 'Missing cwd');
      return { jobId, state: 'running' };
    }
    calls.push([action, jobId ?? jobIds]);
    if (action === 'ack_batch') return jobIds.map(jobId => ({ jobId, task: { jobId, state: 'exited', completedAt: 1 } }));
    return jobId === 'ok' ? page(jobId)
      : { jobId, state: 'prepared', terminal: false, stdout: chunk(''), stderr: chunk('') };
  } };
  const tasks = new TaskService(remote, dir, 'binding');
  const workspace = tools({ tasks, remote });
  await tasks.start({ ...owner, command: 'ok', cwd: '/work' });
  for (const [command, sessionId] of [['bad', owner.sessionId], ['other', 'another']]) {
    await assert.rejects(tasks.start({ ...owner, sessionId, command, cwd: '/missing' }), { code: 'START_REJECTED' });
  }
  const lookup = t.mock.method(tasks, 'rejection');
  const { results } = await workspace.get('remote_output').call({ jobIds: ['bad', 'other', 'ok'] });
  assert.deepEqual(results[0], { index: 0, jobId: 'bad', state: 'interrupted', terminal: true,
    reason: 'START_REJECTED', errorCode: 'INVALID_CWD' });
  assert.equal(results[1].code, 'TASK_SCOPE_MISMATCH');
  assert.equal(results[2].stdout.text, 'ok');
  assert.deepEqual(lookup.mock.calls.map(c => c.arguments[0]).sort(), ['bad', 'ok']);
  const jobIds = ['ok', 'bad'];
  assert.deepEqual((await workspace.get('remote_ack').call({ jobIds })).acknowledged, jobIds);
  assert.deepEqual(calls, [['output', 'ok'], ['ack_batch', ['ok']]]);
});

it('corrupt local rejections cannot be reported, acknowledged or forwarded as prepared', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'batch-reject-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const remote = { async call(action) {
    if (action === 'task_register') return { jobId: 'bad' };
    if (action === 'task_start') throw new RemoteAgentError('INVALID_CWD', 'Missing cwd');
    assert.fail('must not contact SSH for a corrupt local rejection');
  } };
  const tasks = new TaskService(remote, dir, 'binding');
  const workspace = tools({ tasks, remote });
  await assert.rejects(tasks.start({ ...owner, command: 'pwd', cwd: '/missing' }), { code: 'START_REJECTED' });
  const path = join(identityStateDirectory(dir, 'binding'), 'tasks', 'bad', 'rejected.json');
  for (const data of [JSON.stringify({ jobId: 'bad', state: 'interrupted', reason: 'wrong',
    errorCode: 'INVALID_CWD', completedAt: 1 }), 'null', '{']) {
    await writeFile(path, data);
    const args = { jobIds: ['bad'] };
    assert.equal((await workspace.get('remote_output').call(args)).results[0].code, 'REGISTRY_CORRUPT');
    const ack = await workspace.get('remote_ack').call(args);
    assert.deepEqual(ack.acknowledged, []);
    assert.equal(ack.failed[0].code, 'REGISTRY_CORRUPT');
    assert.equal(await tasks.isAcknowledged('bad'), false);
  }
});

it('mismatched helper identities and malformed pages cannot replace another result', async () => {
  const output = tools({ tasks: owned, remote: {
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
    tasks: { ...owned, async record(jobId) {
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

it('the batch deadline includes discovery and releases a late context without reading', async t => {
  const stop = new AbortController();
  const timeout = t.mock.method(AbortSignal, 'timeout', () => stop.signal);
  const gate = Promise.withResolvers();
  const events = [];
  const output = tools({ tasks: { ...owned, record: () => events.push('record') } }, async extra => {
    events.push([timeout.mock.calls[0]?.arguments[0], extra.signal]);
    await gate.promise;
    return { release() { events.push('release'); } };
  }).get('remote_output');
  const result = output.call({ jobIds: ['a'] });
  try {
    await nextTurn();
    stop.abort();
    const reply = await Promise.race([result, nextTurn()]);
    assert.equal(reply?.results[0].code, 'COMMAND_TIMEOUT');
    assert.equal(events[0][0], 25000);
    assert.equal(events[0][1].aborted, true);
  } finally { gate.resolve(); }
  await nextTurn();
  assert.deepEqual(events.slice(1), ['release']);
});

for (const timedOut of [true, false]) {
  it((timedOut ? 'deadline' : 'host abort') + ' keeps ready pages, blocking neither on SSH nor on local checks', async t => {
    const deadline = new AbortController(), host = new AbortController();
    t.mock.method(AbortSignal, 'timeout', () => deadline.signal);
    const ssh = Promise.withResolvers(), local = Promise.withResolvers();
    const requests = [], events = [];
    const output = tools({ tasks: { ...owned, async rejection(id) {
      if (id === 'local') await local.promise;
    } }, remote: { async call(_, { jobId }, options) {
      requests.push({ jobId, options });
      if (jobId === 'slow') await ssh.promise;
      return page(jobId);
    } } }, {
      retire() { events.push('retire'); },
      onExchangeFailure(e) { events.push(e.code); },
      release() { events.push('release'); },
    }).get('remote_output');
    const jobIds = ['slow', 'ok', 'local'];
    const result = output.call({ jobIds }, { signal: host.signal });
    try {
      await nextTurn();
      const stop = timedOut ? deadline : host;
      stop.abort();
      const reply = await Promise.race([result, nextTurn()]);
      assert.ok(reply, 'must return before the pending reads finish');
      const code = timedOut ? 'COMMAND_TIMEOUT' : 'REQUEST_CANCELLED';
      assert.deepEqual(reply.results.map(r => [r.index, r.jobId, r.code ?? r.stdout.text, r.retriable]),
        [[0, 'slow', code, timedOut], [1, 'ok', 'ok', undefined], [2, 'local', code, timedOut]]);
      for (const { options } of requests) {
        assert.equal(options.signal.reason, stop.signal.reason);
        assert.ok(options.timeoutMs > 0 && options.timeoutMs <= 25000);
      }
      assert.deepEqual(events, timedOut ? ['retire'] : []);
      local.resolve();
      await nextTurn();
      assert.deepEqual(requests.map(r => r.jobId), ['slow', 'ok']);
      assert.ok(!events.includes('release'));
    } finally {
      local.resolve();
      ssh.reject(Object.assign(Error('late failure'), { code: 'COMMAND_TIMEOUT' }));
    }
    await nextTurn();
    assert.deepEqual(events.slice(-2), ['COMMAND_TIMEOUT', 'release']);
  });
}
