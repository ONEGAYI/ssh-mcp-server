import { it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Exercise the manager with a live duplex mock: no exec EOF between exchanges.
async function channelFixture(t, overrides = {}) {
  const { EventEmitter } = await import('node:events');
  const { SSHConnectionManager } = await import('../build/services/ssh-connection-manager.js');
  const { RemoteAgentClient } = await import('../build/services/remote-agent-client.js');
  const manager = SSHConnectionManager.createIsolated();
  manager.setConfig({ lab: { name: 'lab', host: 'localhost', username: 'test', password: 'fixture', ...overrides } }, 'lab');
  const commands = [], frames = [], streams = [];
  const response = value => Buffer.from('SSH_MCP_V1 ' + Buffer.from(JSON.stringify(value)).toString('base64') + '\n');
  const client = { end() {}, exec(command, opts, done) {
    commands.push(command);
    const stream = Object.assign(new EventEmitter(), {
      stderr: new EventEmitter(), close() { this.closed = true; this.emit('close'); },
      end(data) {
        if (!data) return;
        this.emit('data', response({ ok: true, result: { oneShot: true } }));
        this.emit('close', 0);
      },
      write(data) {
        const [id, action, input] = JSON.parse(data.toString());
        frames.push([id, action]);
        if (input.mode === 'drop') return this.close();
        if (input.mode === 'stall') return;
        const buf = response({ id: input.mode === 'stale' ? id - 1 : id, ok: true, result: { action } });
        if (input.mode?.startsWith('assign')) {
          if (input.mode !== 'assign-extra') assert.equal(input.notifyAssignment, true);
          const notice = response({ id, assigned: input.mode === 'assign-unsafe' ? '../job' : 'job' });
          this.emit('data', notice.subarray(0, 2));
          this.emit('data', Buffer.concat([notice.subarray(2), ...(input.mode === 'assign-twice' ? [notice] : []), buf]));
          return;
        }
        if (['launched', 'wrong', 'double'].includes(input.mode)) {
          assert.equal(input.notifyLaunch, true);
          const launch = response({ id, launched: input.mode === 'wrong' ? 'foreign' : input.jobId });
          this.emit('data', launch.subarray(0, 4));
          this.emit('data', Buffer.concat([launch.subarray(4), ...(input.mode === 'double' ? [launch] : []), buf]));
          return;
        }
        this.emit('data', buf.subarray(0, 7));
        this.emit('data', buf.subarray(7));
      },
    });
    streams.push(stream);
    done(null, stream);
  }};
  manager.clients.set('lab', client);
  manager.connected.set('lab', true);
  t.after(() => manager.disconnect());
  const remote = new RemoteAgentClient(manager, { remoteStateDir: '/state', connectionName: 'lab' });
  remote.installation = Promise.resolve('/helper/agent.py');
  const call = (action, request = {}, options = {}) => remote.call(action, request, { taskSession: true, ...options });
  return { call, commands, streams, frames, manager };
}

it('hot task channel reuses one exec, preserves the dispatch gate and leaves legacy actions alone', async t => {
  const { call, commands, streams, frames, manager } = await channelFixture(t);
  const first = await call('task_register', { command: 'not-in-command-line' });
  assert.equal(first.action, 'task_register');
  await assert.rejects(call('task_start', {}, { beforeSend() { throw Error('cancelled'); } }), /cancelled/);
  assert.equal(frames.length, 1);
  assert.equal((await call('task_start')).action, 'task_start');
  assert.equal(commands.length, 1);
  assert.match(commands[0], /'task_channel'$/);
  assert.doesNotMatch(commands[0], /not-in-command-line/);
  assert.equal((await call('status')).oneShot, true);
  manager.disconnect();
  assert.equal(streams[0].closed, true);
});

it('hot task channel discards stale, disconnected and timed out frames without replay', async t => {
  const { call, commands, frames, streams } = await channelFixture(t);
  for (const mode of ['stale', 'drop', 'stall']) {
    const index = frames.length;
    let sends = 0;
    await assert.rejects(call('task_start', { mode }, { timeoutMs: 50, beforeSend: () => sends++ }),
      { code: mode === 'stall' ? 'COMMAND_TIMEOUT' : mode === 'drop' ? 'COMMAND_STATE_UNKNOWN' : 'INVALID_HELPER_RESPONSE' });
    assert.equal(sends, 1);
    assert.equal(frames.length, index + 1);
    assert.equal(commands.length, index + 1);
    assert.equal(streams.at(-1).closed, true);
  }
});

it('an assignment frame is opt-in, path-safe and delivered only once before the final reply', async t => {
  const { call } = await channelFixture(t);
  const ids = [];
  const options = { onAssigned: id => ids.push(id) };
  assert.deepEqual(await call('task_register', { mode: 'assign' }, options), { action: 'task_register' });
  assert.deepEqual(ids, ['job']);
  for (const mode of ['assign-extra', 'assign-unsafe', 'assign-twice']) {
    await assert.rejects(call('task_register', { mode }, mode === 'assign-extra' ? {} : options),
      { code: 'INVALID_HELPER_RESPONSE' });
  }
  assert.deepEqual(ids, ['job', 'job']);
});

it('a launch frame must match the in-flight job and cannot consume the final output frame', async t => {
  const { call, frames } = await channelFixture(t);
  let launched = 0;
  const options = { onLaunched: () => { launched++; } };
  const args = { jobId: 'job', quick: true, mode: 'launched' };
  assert.deepEqual(await call('task_start', args, options), { action: 'task_start' });
  assert.equal(launched, 1);
  await assert.rejects(call('task_start', { ...args, mode: 'wrong' }, options), { code: 'INVALID_HELPER_RESPONSE' });
  assert.equal(launched, 1);
  await assert.rejects(call('task_start', { ...args, mode: 'double' }, options), { code: 'INVALID_HELPER_RESPONSE' });
  assert.equal(launched, 2);
  assert.equal(frames.length, 3);
});

it('four concurrent tasks reuse independent channels; overflow and cold ack never open more', async t => {
  const { call, commands, streams, frames, manager } = await channelFixture(t);
  const first = await call('ack_batch', { jobIds: ['old'] });
  assert.equal(first.oneShot, true);
  const jobs = ['a','b','c','d'];
  const requests = jobs.map(jobId => call('task_start', { jobId, mode: 'stall' }, { timeoutMs: 3000 }));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await call('task_register')).oneShot, true);
  assert.equal((await call('ack_batch')).oneShot, true);
  for (let i = 4; i >= 1; --i) streams[i].emit('data', Buffer.from('SSH_MCP_V1 ' +
    Buffer.from(JSON.stringify({ id: 1, ok: true, result: { jobId: jobs[i-1] } })).toString('base64') + '\n'));
  const results = await Promise.all(requests);
  assert.deepEqual(results.map(x => x.jobId), jobs);
  assert.equal(commands.filter(c => c.endsWith("'task_channel'")).length, 4);
  assert.equal((await call('ack_batch')).action, 'ack_batch');
  assert.equal(frames.length, 5);
  manager.disconnect();
  assert.ok(streams.slice(1,5).every(s => s.closed));
});

it('one failed channel cannot replay its sibling or close a healthy lane', async t => {
  const { call, frames, streams } = await channelFixture(t);
  const first = call('task_register', { mode: 'stall' }, { timeoutMs: 100 });
  const failure = assert.rejects(first, { code: 'COMMAND_TIMEOUT' });
  const second = await call('task_register');
  await failure;
  assert.equal(second.action, 'task_register');
  assert.equal((await call('task_start')).action, 'task_start');
  assert.equal(streams.length, 2);
  assert.deepEqual(frames, [[1,'task_register'],[1,'task_register'],[2,'task_start']]);
  assert.equal(streams[0].closed, true);
});
it('hot task channel never bypasses command policies, templates or output limits', async t => {
  for (const config of [{ commandTemplate: 'exec {command}' }, { commandBlacklist: ['task_channel'] }]) {
    const { call, commands } = await channelFixture(t, config);
    assert.equal((await call('task_register')).oneShot, true);
    assert.doesNotMatch(commands[0], /task_channel/);
  }
  const { call } = await channelFixture(t, { maxOutputBytes: 10 });
  await assert.rejects(call('task_register'), { code: 'OUTPUT_LIMIT_EXCEEDED' });
});

it('exchanges structured helper requests over stdin and surfaces remote errors', async () => {
  let Client;
  try { ({ RemoteAgentClient: Client } = await import('../build/services/remote-agent-client.js')); }
  catch (error) { if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error; }
  assert.equal(typeof Client, 'function', 'The remote helper client is not implemented');
  const directory = await mkdtemp(join(tmpdir(), 'ssh-mcp-client-'));
  try {
    const source = join(directory, 'agent.py');
    await writeFile(source, '# fixture helper\n');
    const requests = [];
    const transport = { async executeInputCommand(command, input) {
      requests.push({ command, input });
      if (command.includes(' -c ')) return { stdout: 'installed\n', stderr: '', exitCode: 0 };
      const request = JSON.parse(input.toString('utf8'));
      const response = request.jobId === 'missing'
        ? { ok: false, error: { code: 'JOB_NOT_FOUND', message: 'Task not found' } }
        : { ok: true, result: { jobId: request.jobId, state: 'running' } };
      return { stdout: 'SSH_MCP_V1 ' + Buffer.from(JSON.stringify(response)).toString('base64') + '\n', stderr: '', exitCode: 0 };
    } };
    const client = new Client(transport, { remoteStateDir: '/tmp/space and quote\' root', pythonPath: '/usr/bin/python3', helperSourcePath: source });
    assert.deepEqual(await client.call('status', { jobId: 'job-one' }), { jobId: 'job-one', state: 'running' });
    assert.ok(requests[0].input.toString().startsWith('{'), 'Helper installation must carry a complete module image');
    assert.equal(Buffer.from(JSON.parse(requests[0].input.toString()).files['agent.py'], 'base64').toString(), '# fixture helper\n');
    assert.equal(JSON.parse(requests[1].input.toString()).jobId, 'job-one');
    assert.ok(!requests[1].command.includes('job-one'), 'Request content belongs in stdin, not the shell');
    await assert.rejects(client.call('status', { jobId: 'missing' }), error => error.code === 'JOB_NOT_FOUND');
    assert.equal(requests.filter(request => request.command.includes(' -c ')).length, 1);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
