import { it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, mkdir, writeFile, readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';
import { TaskService } from '../build/services/task-service.js';
import { RemoteAgentError } from '../build/services/remote-agent-client.js';

/** Fake remote implementing the register-then-execute protocol for local-service tests. */
function fakeRemote(handlers = {}) {
  const calls = [];
  let sequence = 0;
  const remote = {
    calls,
    async call(action, request) {
      calls.push([action, request]);
      if (handlers[action]) return handlers[action](request, sequence++);
      if (action === 'task_register') return { jobId: 'job-' + (++sequence), state: 'prepared' };
      if (action === 'task_start') return { jobId: request.jobId, state: 'running' };
      if (action === 'status') return { jobId: request.jobId, state: 'exited', exitCode: 7, completedAt: 100 };
      if (action === 'ack') return { acknowledged: true, jobId: request.jobId };
      if (action === 'output') return { jobId: request.jobId, state: 'exited', terminal: true,
        stdout: { data: Buffer.from('result').toString('base64'), nextOffset: 6, hasMore: false },
        stderr: { data: '', nextOffset: 0, hasMore: false } };
      throw new Error('Unexpected action ' + action);
    },
  };
  return remote;
}

it('a cancelled launch cannot be started by a second runtime during or after delayed SSH setup', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ssh-mcp-aborted-'));
  const controller = new AbortController();
  const replay = fakeRemote();
  const second = new TaskService(replay, directory, 'workspace');
  let sent = false;
  try {
    const first = new TaskService({
      async call(action, request, options) {
        if (action === 'task_register') return { jobId: 'cancelled' };
        controller.abort();
        await second.reconcile(request.jobId);
        options?.beforeSend?.();
        sent = true;
      },
    }, directory, 'workspace');
    await assert.rejects(first.start({ sessionId: 's', cwd: '/work', command: 'true' },
      { signal: controller.signal }), { code: 'START_NOT_SENT' });
    await second.reconcile('cancelled');
    assert.equal(sent, false);
    assert.equal(replay.calls.length, 0);
    assert.equal((await second.status('cancelled')).state, 'interrupted');
  } finally { await rm(directory, { recursive: true, force: true }); }
});

it('only an ambiguous dispatched plugin start may be reconciled using the original id', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ssh-mcp-dispatch-'));
  try {
    for (const sent of [false, true]) {
      const jobId = sent ? 'sent' : 'not-sent';
      const service = new TaskService({
        async call(action, request, options) {
          if (action === 'task_register') return { jobId };
          if (sent) options.beforeSend();
          throw new Error('connection lost');
        },
      }, directory, 'workspace');
      await assert.rejects(service.start({ sessionId: 's', cwd: '/work', command: 'true' },
        { signal: new AbortController().signal }), { code: sent ? 'START_UNCONFIRMED' : 'START_NOT_SENT', jobId });
      const replay = fakeRemote();
      await new TaskService(replay, directory, 'workspace').reconcile(jobId);
      assert.deepEqual(replay.calls, sent ? [['task_start', {protocol: 2, jobId}]] : []);
    }
  } finally { await rm(directory, { recursive: true, force: true }); }
});

it('a new local service restores a task without restarting it and keeps the result pending until acknowledged', async () => {
  let Service;
  try { ({ TaskService: Service } = await import('../build/services/task-service.js')); }
  catch (error) { if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error; }
  assert.equal(typeof Service, 'function', 'Task service is not implemented');
  const directory = await mkdtemp(join(tmpdir(), 'ssh-mcp-tasks-'));
  const remote = fakeRemote();
  try {
    const first = new Service(remote, directory, 'workspace-one');
    const created = await first.start({ sessionId: 'session-one', cwd: '/work', command: 'build' });
    const restored = new Service(remote, directory, 'workspace-one');
    assert.equal((await restored.pending('session-one'))[0].jobId, created.jobId);
    assert.deepEqual(await restored.pending('different-session'), []);
    const chunks = [];
    const result = await restored.wait(created.jobId, { onOutput: (stream, data) => chunks.push([stream, data.toString()]) });
    assert.equal(result.task.exitCode, 7);
    assert.deepEqual(chunks, [['stdout', 'result']]);
    assert.equal(remote.calls.filter(([action]) => action === 'task_register').length, 1);
    assert.equal(remote.calls.filter(([action]) => action === 'task_start').length, 1);
    assert.equal((await restored.pending('session-one')).length, 1);
    await restored.acknowledge(created.jobId, 'session-one');
    assert.deepEqual(await new Service(remote, directory, 'workspace-one').pending('session-one'), []);
  } finally {
    const child = relative(tmpdir(), directory);
    assert.ok(child && !isAbsolute(child) && !child.startsWith('..'));
    await rm(directory, { recursive: true, force: true });
  }
});

it('prepares a private record but publishes only after the matching remote registration commits', async t => {
  const root = await mkdtemp(join(tmpdir(), 'ssh-mcp-stage-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, createHash('sha256').update('binding').digest('hex').slice(0, 24), 'tasks');
  const { readdir } = await import('node:fs/promises');
  const entries = () => readdir(dir).catch(e => { if (e.code === 'ENOENT') return []; throw e; });
  let scenario;
  let starts = 0;
  const controller = new AbortController();
  const service = new TaskService({ async call(action, request, options) {
    if (action === 'task_register') {
      options.onAssigned?.('assigned');
      for (let n = 0; n < 100 && !(await entries()).length; n++) await new Promise(r => setTimeout(r, 5));
      assert.ok((await entries()).some(name => name.endsWith('.tmp')), 'missing staged file');
      assert.deepEqual(await service.pending('owner'), []);
      if (scenario === 'lost') throw new Error('lost registration');
      if (scenario === 'abort') controller.abort();
      return { jobId: scenario === 'wrong' ? 'wrong' : 'assigned', state: scenario === 'wrong-state' ? 'running' : 'prepared' };
    }
    assert.equal(action, 'task_start');
    starts++;
    assert.equal((await service.record(request.jobId)).dispatchGuarded, true);
    options.beforeSend();
    return { jobId: request.jobId, state: 'starting' };
  } }, root, 'binding');
  const start = signal => service.start({ sessionId: 'owner', command: 'echo ok', cwd: '/work' },
    { signal, onQuickResult() {} });
  for (scenario of ['lost', 'wrong', 'wrong-state', 'abort']) {
    await assert.rejects(start(controller.signal), scenario === 'lost' ? /lost registration/ :
      { code: scenario === 'abort' ? 'START_NOT_SENT' : 'INVALID_HELPER_RESPONSE' });
    assert.deepEqual(await entries(), []);
    assert.equal(starts, 0);
  }
  scenario = 'ok';
  const record = await start(new AbortController().signal);
  assert.equal(record.jobId, 'assigned');
  assert.deepEqual(await entries(), ['assigned']);
  assert.equal(starts, 1);
});

it('registration precedes execution and the local record carries the remote-assigned id', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ssh-mcp-register-'));
  let assigned = 'job-remote-1';
  let recordAtStart;
  const remote = fakeRemote({
    task_register: () => ({ jobId: assigned, state: 'prepared', registeredAt: 1 }),
    task_start: async request => {
      recordAtStart = await readFile(join(directory, createHash('sha256').update('binding').digest('hex').slice(0, 24), 'tasks', request.jobId, 'record.json'), 'utf8');
      return { jobId: request.jobId, state: 'running' };
    },
  });
  try {
    const service = new TaskService(remote, directory, 'binding');
    const record = await service.start({ sessionId: 'owner', command: 'side-effect', cwd: '/work' });
    assert.equal(record.jobId, assigned);
    const stored = JSON.parse(recordAtStart);
    assert.equal(stored.jobId, assigned);
    assert.equal(stored.protocol, 2);
    const [, registerRequest] = remote.calls.find(([action]) => action === 'task_register');
    assert.equal(registerRequest.protocol, 2);
    assert.ok(!registerRequest.jobId, 'registration must not accept a caller-chosen id');
    const [startAction, startRequest] = remote.calls.find(([action]) => action === 'task_start');
    assert.equal(startAction, 'task_start');
    assert.deepEqual(Object.keys(startRequest).sort(), ['jobId', 'protocol']);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

it('a lost registration response leaves no local record and no retry anchor', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ssh-mcp-lost-register-'));
  const remote = fakeRemote({
    task_register: () => { throw Object.assign(new Error('register response lost'), { retriable: true }); },
  });
  try {
    const service = new TaskService(remote, directory, 'binding');
    await assert.rejects(service.start({ sessionId: 'owner', command: 'build', cwd: '/work' }),
      /register response lost/);
    assert.deepEqual(await service.pending('owner'), []);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

it('a registration-time rejection is surfaced without creating a pending task', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ssh-mcp-register-reject-'));
  const remote = fakeRemote({
    task_register: () => { throw new RemoteAgentError('INVALID_COMMAND', 'Command must be nonempty text without NUL'); },
  });
  try {
    const service = new TaskService(remote, directory, 'binding');
    await assert.rejects(service.start({ sessionId: 'owner', command: '', cwd: '/work' }), { code: 'INVALID_COMMAND' });
    assert.deepEqual(await service.pending('owner'), []);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

it('reconciles a lost startup receipt using the original id and surfaces unknown worker state', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ssh-mcp-reconcile-'));
  const starts = [];
  let first = true;
  const remote = fakeRemote({
    task_register: request => ({ jobId: 'job-retry', state: 'prepared' }),
    task_start: request => {
      starts.push(request.jobId);
      if (first) { first = false; throw Object.assign(new Error('receipt lost'), { retriable: true }); }
      return { jobId: request.jobId, state: 'running' };
    },
    output: request => ({ jobId: request.jobId, state: 'unknown', terminal: false,
      stdout: { data: '', nextOffset: 0, hasMore: false }, stderr: { data: '', nextOffset: 0, hasMore: false } }),
    status: request => ({ jobId: request.jobId, state: 'unknown', reason: 'WORKER_UNAVAILABLE' }),
  });
  try {
    const service = new TaskService(remote, directory, 'binding');
    await assert.rejects(service.start({ sessionId: 'owner', command: 'side-effect', cwd: '/work' }), { code: 'START_UNCONFIRMED' });
    const restored = new TaskService(remote, directory, 'binding');
    const [task] = await restored.pending('owner');
    const result = await restored.wait(task.jobId, { waitTimeoutMs: 100 });
    assert.equal(remote.calls.filter(([action]) => action === 'task_register').length, 1);
    assert.equal(starts.length, 2);
    assert.equal(starts[0], starts[1]);
    assert.equal(result.task.reason, 'WORKER_UNAVAILABLE');
    assert.equal(result.timedOut, false);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

it('a remotely deleted task record is rejected instead of restarted, and stays acknowledgeable', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ssh-mcp-expired-'));
  const remote = fakeRemote({
    task_register: () => ({ jobId: 'job-expired', state: 'prepared' }),
    task_start: () => { throw new RemoteAgentError('REQUEST_EXPIRED_OR_UNKNOWN', 'No registration for this task identifier'); },
    status: () => { throw new RemoteAgentError('REQUEST_EXPIRED_OR_UNKNOWN', 'Task record not found'); },
  });
  try {
    const service = new TaskService(remote, directory, 'binding');
    await assert.rejects(service.start({ sessionId: 'owner', command: 'side-effect', cwd: '/work' }), { code: 'START_REJECTED' });
    const restored = new TaskService(remote, directory, 'binding');
    const [task] = await restored.pending('owner');
    assert.equal(task.jobId, 'job-expired');
    const result = await restored.wait(task.jobId);
    assert.equal(result.task.reason, 'START_REJECTED');
    await restored.acknowledge(task.jobId, 'owner');
    assert.deepEqual(await restored.pending('owner'), []);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

it('legacy records without a protocol marker keep reconciling through the legacy replay entry', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ssh-mcp-legacy-record-'));
  const legacy = { schemaVersion: 1, jobId: 'job-legacy-1', workspaceId: 'binding',
    sessionId: 'owner', command: 'legacy-command', cwd: '/work', createdAt: '2026-09-01T00:00:00.000Z' };
  const seen = [];
  const remote = fakeRemote({
    start: request => { seen.push(request); return { jobId: request.jobId, state: 'running' }; },
    output: request => ({ jobId: request.jobId, state: 'exited', terminal: true,
      stdout: { data: '', nextOffset: 0, hasMore: false }, stderr: { data: '', nextOffset: 0, hasMore: false } }),
    status: () => ({ jobId: 'job-legacy-1', state: 'exited', exitCode: 0, completedAt: 5 }),
  });
  try {
    const tasksHome = join(directory, createHash('sha256').update('binding').digest('hex').slice(0, 24), 'tasks', legacy.jobId);
    await mkdir(tasksHome, { recursive: true });
    await writeFile(join(tasksHome, 'record.json'), JSON.stringify(legacy));
    const service = new TaskService(remote, directory, 'binding');
    await service.wait(legacy.jobId);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].command, 'legacy-command');
    assert.ok(!('protocol' in seen[0]), 'legacy replay must keep using the legacy entry shape');
    assert.equal(remote.calls.filter(([action]) => action === 'task_start').length, 0);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

it('short observation rechecks a fresh task early only once, retaining normal cadence afterwards', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'ssh-mcp-wait-first-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const states = ['starting', 'running', 'exited'];
  const remote = fakeRemote({
    wait_snapshot: ({ jobId }) => ({ task: { jobId, state: states.shift() }, stdoutOffset: 0, stderrOffset: 0 }),
  });
  const service = new TaskService(remote, directory, 'binding');
  const task = await service.start({ sessionId: 'owner', command: 'echo ok', cwd: '/work' });
  const delays = [];
  const original = setTimeout;
  t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => {
    if (ms === 500 || ms === 50) {
      delays.push(ms);
      return original(fn, 1, ...args);
    }
    return original(fn, ms, ...args);
  });
  const result = await service.wait(task.jobId, { snapshotOnly: true, waitTimeoutMs: 5000 });
  assert.equal(result.task.state, 'exited');
  assert.deepEqual(delays, [50, 500]);
});

it('early snapshot does not accelerate retryable transport failures', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ssh-mcp-backoff-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const states = ['starting', 'lost', 'lost', 'exited'];
  const service = new TaskService(fakeRemote({
    wait_snapshot: ({ jobId }) => {
      const state = states.shift();
      if (state === 'lost') throw Object.assign(new Error('offline'), { retriable: true });
      return { task: { jobId, state }, stdoutOffset: 0, stderrOffset: 0 };
    },
  }), dir, 'binding');
  const task = await service.start({ sessionId: 'owner', command: 'echo ok', cwd: '/work' });
  const delays = [], timer = setTimeout;
  t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => {
    delays.push(ms);
    return timer(fn, 1, ...args);
  });
  assert.equal((await service.wait(task.jobId, { snapshotOnly: true })).task.state, 'exited');
  assert.deepEqual(delays, [50, 1000, 2000]);
});

it('wait timeout bounds observation even when a remote query remains pending', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ssh-mcp-wait-'));
  const remote = fakeRemote({
    output: () => new Promise(resolve => setTimeout(() => resolve({ jobId: 'job-1', state: 'running',
      stdout: { data: '', nextOffset: 0, hasMore: false }, stderr: { data: '', nextOffset: 0, hasMore: false } }), 500)),
  });
  try {
    const service = new TaskService(remote, directory, 'binding');
    const task = await service.start({ sessionId: 'owner', command: 'sleep', cwd: '/work' });
    const before = Date.now();
    const result = await service.wait(task.jobId, { waitTimeoutMs: 30 });
    assert.equal(result.timedOut, true);
    assert.ok(Date.now() - before < 350);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

it('one interrupted registration cannot hide valid tasks and definite startup rejection can be acknowledged', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ssh-mcp-registry-'));
  const remote = fakeRemote({
    task_start: () => { throw new RemoteAgentError('INVALID_CWD', 'Working directory must exist when starting a new task'); },
  });
  try {
    const service = new TaskService(remote, directory, 'binding');
    await assert.rejects(service.start({ sessionId: 'owner', command: 'build', cwd: '/missing' }), { code: 'START_REJECTED' });
    await mkdir(join(directory, createHash('sha256').update('binding').digest('hex').slice(0, 24), 'tasks', 'interrupted-before-record'));
    const [task] = await service.pending('owner');
    assert.ok(task.jobId);
    assert.equal(service.registryIssues.length, 1);
    const result = await service.wait(task.jobId);
    assert.equal(result.task.reason, 'START_REJECTED');
    await service.acknowledge(task.jobId, 'owner');
    assert.deepEqual(await service.pending('owner'), []);
    await assert.rejects(service.start({ sessionId: 'owner', command: 'retry', cwd: '/missing' }), { code: 'START_REJECTED' });
    const [second] = await service.pending('owner');
    const resultBatch = await service.acknowledgeBatch([second.jobId], 'owner', new AbortController().signal);
    assert.deepEqual(resultBatch, { acknowledged: [second.jobId], failed: [], unattempted: [] });
    assert.deepEqual(await service.pending('owner'), []);
    assert.ok(remote.calls.every(([action]) => !action.startsWith('ack')));
  } finally { await rm(directory, { recursive: true, force: true }); }
});

it('batch ack isolates same-session origins before the shared SSH dispatch', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'ssh-mcp-origin-batch-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const remote = fakeRemote({
    ack_batch: ({ jobIds }) => jobIds.map(jobId => ({
      jobId, task: { jobId, state: 'exited', completedAt: 100 },
    })),
  });
  const service = new TaskService(remote, directory, 'binding');
  const origin = { host: 'codex', environmentId: 'a'.repeat(64), bindingKey: 'b'.repeat(64) };
  const request = { sessionId: 'owner', command: 'true', cwd: '/work' };
  const legacy = await service.start(request);
  const scoped = await service.start({ ...request, origin });
  const batch = async caller => service.acknowledgeBatch(
    [legacy.jobId, scoped.jobId], 'owner', new AbortController().signal, () => true, caller);
  const first = await batch(undefined);
  assert.deepEqual(first.acknowledged, [legacy.jobId]);
  assert.deepEqual(first.failed.map(f => [f.jobId, f.code]), [[scoped.jobId, 'TASK_SCOPE_MISMATCH']]);
  const foreign = await batch({ ...origin, environmentId: 'c'.repeat(64) });
  assert.deepEqual(foreign.failed.map(f => f.code), ['TASK_SCOPE_MISMATCH', 'TASK_SCOPE_MISMATCH']);
  const second = await batch(origin);
  assert.deepEqual(second.acknowledged, [scoped.jobId]);
  assert.deepEqual(remote.calls.filter(([action]) => action === 'ack_batch').map(([, r]) => r.jobIds),
    [[legacy.jobId], [scoped.jobId]]);
});

it('the drain gate rejection is surfaced without a local record', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ssh-mcp-drain-'));
  const remote = fakeRemote({
    task_register: () => { throw new RemoteAgentError('LEGACY_TASKS_PENDING', 'Legacy tasks still running: job-old'); },
  });
  try {
    const service = new TaskService(remote, directory, 'binding');
    await assert.rejects(service.start({ sessionId: 'owner', command: 'build', cwd: '/work' }), { code: 'LEGACY_TASKS_PENDING' });
    assert.deepEqual(await service.pending('owner'), []);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

it('pendingAcross lists unacknowledged work from every session for removal checks', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ssh-mcp-tasks-across-'));
  const remote = fakeRemote();
  try {
    const service = new TaskService(remote, directory, 'workspace-one');
    const mine = await service.start({ sessionId: 'session-one', cwd: '/work', command: 'build' });
    const theirs = await service.start({ sessionId: 'session-two', cwd: '/work', command: 'test' });
    assert.deepEqual((await service.pending('session-two')).map(record => record.jobId), [theirs.jobId]);
    const across = await service.pendingAcross();
    assert.deepEqual(across.map(record => record.jobId).sort(), [mine.jobId, theirs.jobId].sort(),
      'removal checks see every session, not just the current one');
    await service.acknowledge(mine.jobId, 'session-one');
    assert.deepEqual((await service.pendingAcross()).map(record => record.jobId), [theirs.jobId]);
    await service.acknowledge(theirs.jobId, 'session-two');
    assert.deepEqual(await service.pendingAcross(), []);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

it('terminal status carries a stable eventId bound to the completion identity', async () => {
  // contracts.md completion hand-off: results carry one stable event id and
  // consumers deduplicate by it. Pin the generating factors (workspaceId /
  // jobId / state / completedAt) and the terminal stability, so a unit or
  // serialization-order change cannot turn one completion into two events.
  const directory = await mkdtemp(join(tmpdir(), 'ssh-mcp-event-'));
  const remote = fakeRemote();
  try {
    const service = new TaskService(remote, directory, 'binding');
    const created = await service.start({ sessionId: 'session-one', cwd: '/work', command: 'build' });
    const first = await service.status(created.jobId);
    const second = await service.status(created.jobId);
    assert.equal(first.eventId, second.eventId, 'the same terminal task must yield one event id');
    assert.match(first.eventId, /^[a-f0-9]{64}$/);
    assert.equal(first.eventId, createHash('sha256')
      .update(JSON.stringify(['binding', created.jobId, 'exited', 100])).digest('hex'));
    await service.acknowledge(created.jobId, 'session-one');
    const completion = JSON.parse(await readFile(
      join(directory, createHash('sha256').update('binding').digest('hex').slice(0, 24),
        'tasks', created.jobId, 'completion.json'), 'utf8'));
    assert.equal(completion.eventId, first.eventId);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
