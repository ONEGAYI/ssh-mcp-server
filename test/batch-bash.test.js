import { it } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { writeFile } from 'node:fs/promises';
import { registerCandidatePluginTools } from '../build/core/plugin-candidate.js';
import { discoverWorkspaceBindings } from '../build/services/plugin-bindings.js';
import { RemoteAgentClient, RemoteAgentError } from '../build/services/remote-agent-client.js';
import { SSHConnectionManager } from '../build/services/ssh-connection-manager.js';
import { TaskService } from '../build/services/task-service.js';
import { readTaskObservations } from '../build/services/wait-service-inbox.js';
import { parseToolResult, waitUntil, withRoot, writeWorkspace } from './fixtures/wait-service-observation.mjs';

const cmd = command => ({ intent: 'run ' + command, command });
const commands = ['a', 'b', 'c', 'd'].map(cmd);
const exited = jobId => ({
  jobId, state: 'exited', exitCode: 7,
  output: { jobId, state: 'exited', terminal: true,
    stdout: { data: 'YWJj', startOffset: 0, nextOffset: 3, totalBytes: 5, hasMore: true },
    stderr: { data: '', startOffset: 0, nextOffset: 0, totalBytes: 0, hasMore: false } },
});

async function fixture(t, host, run) {
  await withRoot('batch', async ({ root }) => {
    const stateDir = join(root, 'service');
    const env = { HOME: root, USERPROFILE: root, CODEX_HOME: root, SSH_MCP_SERVICE_STATE_DIR: stateDir };
    const saved = { ...process.env };
    Object.assign(process.env, env);
    let tools;
    try {
      await writeWorkspace(root, { profile: { clients: ['zcode', 'codex'], codexIntegration: 'plugin' } });
      await writeFile(join(root, 'ssh.json'), JSON.stringify({
        conn: { host: '127.0.0.1', port: 1, username: 'tester', password: 'fixture', commandBlacklist: ['^blocked$'] },
      }));
      let schema, handle;
      const identity = t.mock.fn(async () => ({ workspaceRoot: root, sessionId: 's' }));
      tools = registerCandidatePluginTools({ registerTool(name, config, handler) {
        if (name === 'remote_bash') { schema = config.inputSchema; handle = handler; }
      } }, { host, resolveIdentity: identity, discoverBindings: dir => discoverWorkspaceBindings(dir, host) });
      const call = async (args, signal, error) => {
        const reply = await handle(schema.parse(args), { signal });
        assert.equal(!!reply.isError, !!error, reply.content[0].text);
        const body = parseToolResult(reply);
        if (error) assert.equal(body.code, error);
        return body;
      };
      const registrations = [], starts = [];
      const remote = {
        async register(jobId) { return { jobId, state: 'prepared' }; },
        async start({ jobId }) { return { jobId, state: 'starting' }; },
      };
      t.mock.method(RemoteAgentClient.prototype, 'call', async function(action, request, options) {
        if (action === 'task_start') remote.beforeDispatch?.();
        options.beforeSend();
        if (action === 'task_register') {
          const jobId = 'job-' + registrations.push(request);
          return remote.register(jobId, this);
        }
        assert.equal(action, 'task_start');
        starts.push(request);
        return remote.start(request, options);
      });
      const inbox = async () => (await readTaskObservations({ stateDir })).registrations;
      await run({ call, schema, identity, registrations, starts, remote, inbox, settings: join(root, '.ssh-mcp-settings.json') });
    } finally {
      await tools?.close();
      for (const key of Object.keys(env)) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
    }
  });
}

for (const host of ['codex', 'zcode']) {
  it(host + ' dispatches four independent jobs concurrently, preserves input order and single-call shape', async t => {
    await fixture(t, host, async ({ call, identity, remote, registrations, starts, inbox }) => {
      const gate = Promise.withResolvers();
      const done = Promise.withResolvers();
      remote.start = async ({ jobId }) => {
        if (starts.length === 4) gate.resolve();
        await gate.promise;
        if (jobId === 'job-4') { done.resolve(); return exited(jobId); }
        await done.promise;
        return { jobId, state: 'starting' };
      };
      const common = { env: { A: 'foo' }, executionTimeoutMs: 700, maxOutputBytes: 800 };
      const result = await call({ commands: [cmd('a'), cmd('a'), cmd('c'), cmd('d')], cwd: 'build', ...common });
      assert.equal(identity.mock.callCount(), 1);
      assert.equal(result.binding, 'alpha');
      assert.deepEqual(registrations, ['a', 'a', 'c', 'd'].map(command => ({
        protocol: 2, command, cwd: '/work/build', ...common,
      })));
      assert.equal(starts.length, 4);
      assert.deepEqual(result.results.map(r => [r.index, r.jobId, r.binding, r.state]),
        commands.map((_, i) => [i, 'job-' + (i + 1), undefined, i === 3 ? 'exited' : 'starting']));
      assert.deepEqual(result.results[3].stdout, { text: 'abc', hasMore: true, nextOffset: 3 });
      assert.equal(result.results[3].exitCode, 7);
      assert.ok(result.results[3].warning);
      assert.deepEqual((await inbox()).map(r => [r.jobId, r.intent]).sort(),
        [['job-1', 'run a'], ['job-2', 'run a'], ['job-3', 'run c'], ['job-4', 'run d']]);
      const single = await call(cmd('a'));
      assert.equal(single.jobId, 'job-5');
      assert.equal(single.binding, 'alpha');
      assert.equal(single.results, undefined);
    });
  });
}

it('validates the complete batch before any registration; background bypasses broken settings', async t => {
  await fixture(t, 'zcode', async ({ call, schema, settings, starts, registrations }) => {
    for (const invalid of [{}, { intent: 'alone' }, { command: 'alone' }, { commands: [] },
      { commands: [...commands, cmd('e')] }, { commands, ...cmd('x') }, { commands, command: 'extra' },
      { commands, intent: 'extra' }, { commands: [cmd('   ')] }, { commands: [{ ...cmd('a'), intent: ' ' }] },
      { commands: [{ ...cmd('a'), intent: 'x'.repeat(501) }] }, { commands: [{ ...cmd('a'), env: {} }] }]) {
      assert.equal(schema.safeParse(invalid).success, false, JSON.stringify(invalid));
    }
    const denied = await call({ commands: [cmd('a'), cmd('blocked')] }, undefined, 'COMMAND_VALIDATION_FAILED');
    assert.match(denied.message, /commands\[1\].*blacklist/);
    assert.match(denied.hint, /permitted command/);
    assert.doesNotMatch(denied.message, /blocked/);
    await call({ commands: [cmd('a'), cmd('bad\0command')] }, undefined, 'INVALID_COMMAND');
    await call({ commands, cwd: 'bad\0cwd' }, undefined, 'INVALID_CWD');
    await call({ commands, env: { 'bad-key': 'value' } }, undefined, 'INVALID_ENV');
    await call({ commands, env: { KEY: 'bad\0value' } }, undefined, 'INVALID_ENV');
    await writeFile(settings, '{');
    await call({ commands, background: false, quick: false }, undefined, 'INVALID_CONFIG');
    assert.deepEqual(registrations, []);
    for (const flags of [{ background: true, quick: true }, { quick: false }]) {
      const batch = await call({ commands: [cmd('a')], ...flags });
      assert.equal(batch.results.length, 1);
      assert.equal(batch.results[0].state, 'starting');
    }
    assert.deepEqual(starts.map(r => r.quick), [undefined, undefined]);
  });
});

it('shares one inline window starting at first dispatch, not discovery or each registration', async t => {
  await fixture(t, 'codex', async ({ call, remote, starts, settings }) => {
    let now = 0;
    t.mock.method(performance, 'now', () => now);
    await writeFile(settings, JSON.stringify({ inlineWaitMs: 1100 }));
    const gates = commands.map(() => Promise.withResolvers());
    gates[0].resolve();
    remote.register = async jobId => {
      const i = Number(jobId.slice(4)) - 1;
      await gates[i].promise;
      now = [4000, 4300, 5100, 5500][i];
      return { jobId, state: 'prepared' };
    };
    remote.start = async ({ jobId }) => {
      gates[starts.length]?.resolve();
      return { jobId, state: 'starting' };
    };
    await call({ commands, background: false, quick: false });
    assert.deepEqual(starts.map(r => r.inlineWaitMs), [1100, 800, undefined, undefined]);
  });
});

it('transport failure retires the runtime without closing active siblings or retrying the batch', async t => {
  await fixture(t, 'zcode', async ({ call, remote, starts }) => {
    const managers = [], closed = [];
    const create = SSHConnectionManager.createIsolated;
    t.mock.method(SSHConnectionManager, 'createIsolated', () => {
      const ssh = create();
      managers.push(ssh);
      t.mock.method(ssh, 'disconnect', () => { if (starts.length) closed.push(ssh); });
      return ssh;
    });
    remote.register = async jobId => {
      if (jobId === 'job-2') throw Object.assign(Error('timeout'), { code: 'COMMAND_TIMEOUT' });
      return { jobId, state: 'prepared' };
    };
    const gate = Promise.withResolvers();
    remote.start = async ({ jobId }) => {
      if (jobId === 'job-1') await gate.promise;
      if (jobId === 'job-3') throw new RemoteAgentError('INVALID_ENV', 'rejected');
      if (jobId === 'job-4') throw Object.assign(Error('lost'), { code: 'COMMAND_TIMEOUT' });
      return { jobId, state: 'starting' };
    };
    const batch = call({ commands });
    try {
      await waitUntil(() => starts.length === 3);
      await call(cmd('new'));
      assert.equal(managers.length, 2);
      assert.ok(!closed.includes(managers[0]));
    } finally { gate.resolve(); }
    const { results } = await batch;
    assert.ok(closed.includes(managers[0]));
    assert.deepEqual(starts.map(r => r.jobId).sort(), ['job-1', 'job-3', 'job-4', 'job-5']);
    assert.equal(results[0].jobId, 'job-1');
    assert.equal(results[1].jobId, undefined);
    assert.equal(results[1].nextAction, 'retry_once');
    assert.equal(results[1].code, 'START_NOT_SENT');
    assert.equal(results[2].code, 'START_REJECTED');
    assert.equal(results[2].jobId, 'job-3');
    assert.equal(results[3].code, 'START_UNCONFIRMED');
    assert.equal(results[3].jobId, 'job-4');
    assert.equal(results[3].nextAction, 'check_status');
  });
});

it('keeps the dispatched id if local recovery bookkeeping fails', async t => {
  await fixture(t, 'zcode', async ({ call, remote, starts }) => {
    t.mock.method(TaskService.prototype, 'saveRejection', async () => {
      throw Object.assign(Error('disk full'), { code: 'ENOSPC' });
    });
    remote.start = async () => { throw new RemoteAgentError('INVALID_CWD', 'rejected'); };
    const { results: [row] } = await call({ commands: [cmd('a')] });
    assert.equal(starts.length, 1);
    assert.equal(row.jobId, 'job-1');
    assert.equal(row.retriable, false);
    assert.equal(row.code, 'START_UNCONFIRMED');
    assert.equal(row.nextAction, 'check_status');
  });
});

it('keeps the published background id if cancellation interrupts temporary-file cleanup', async t => {
  const fs = (await import('node:fs/promises')).default;
  const { syncBuiltinESMExports } = await import('node:module');
  const stop = new AbortController(), saved = Promise.withResolvers();
  const unlink = fs.unlink, save = TaskService.prototype.saveRejection;
  const cleanup = t.mock.method(fs, 'unlink', async (path, ...args) => {
    if (String(path).includes('record.json.')) stop.abort();
    return unlink(path, ...args);
  });
  t.mock.method(TaskService.prototype, 'saveRejection', async function(...args) {
    const ok = await save.apply(this, args);
    saved.resolve(ok);
    return ok;
  });
  syncBuiltinESMExports();
  try {
    await fixture(t, 'zcode', async ({ call, remote, starts }) => {
      // If publishing no longer needs a cleanup, cancel at the next possible gate.
      remote.beforeDispatch = () => stop.abort();
      const { results: [row] } = await call({ background: true, commands: [cmd('pwd')] }, stop.signal);
      assert.ok(await saved.promise);
      assert.equal(row.code, 'START_NOT_SENT');
      assert.equal(row.jobId, 'job-1');
      assert.equal(starts.length, 0);
    });
  } finally {
    cleanup.mock.restore();
    syncBuiltinESMExports();
  }
});

for (const interrupt of [false, true]) {
  it('suppresses an acknowledged page while another command is ' + (interrupt ? 'cancelled' : 'finishing'), async t => {
    await fixture(t, 'codex', async ({ call, remote, inbox }) => {
      const stop = new AbortController(), gate = Promise.withResolvers();
      let acknowledged = false;
      t.mock.method(TaskService.prototype, 'isAcknowledged', async id => id === 'job-1' && acknowledged);
      remote.start = async ({ jobId }) => {
        if (jobId === 'job-2') await gate.promise;
        return exited(jobId);
      };
      const reply = call({ commands: [cmd('fast'), cmd('slow')] }, stop.signal);
      try {
        await waitUntil(async () => (await inbox()).length === 1);
        acknowledged = true;
        if (interrupt) stop.abort();
        else gate.resolve();
        const { results } = await reply;
        assert.equal(results[0].jobId, 'job-1');
        assert.equal(results[0].stdout, undefined);
        assert.equal(results[0].warning, undefined);
        assert.equal(results[0].nextAction, 'already_handled');
        if (!interrupt) assert.equal(results[1].stdout.text, 'abc');
      } finally {
        gate.resolve();
        await waitUntil(async () => (await inbox()).length === 2);
      }
    });
  });
}

it('returns the durable id without claiming dispatch when cancelled at the send gate', async t => {
  await fixture(t, 'codex', async ({ call, remote, starts }) => {
    const stop = new AbortController();
    const saved = Promise.withResolvers();
    const save = TaskService.prototype.saveRejection;
    t.mock.method(TaskService.prototype, 'saveRejection', async function(jobId, error) {
      const ok = await save.call(this, jobId, error);
      saved.resolve(await this.rejection(jobId));
      return ok;
    });
    remote.beforeDispatch = () => stop.abort();
    const { results: [row] } = await call({ commands: [cmd('a')] }, stop.signal);
    const rejection = await saved.promise;
    assert.equal(rejection.jobId, 'job-1');
    assert.equal(rejection.errorCode, 'START_NOT_SENT');
    assert.equal(row.jobId, rejection.jobId);
    assert.equal(row.code, 'START_NOT_SENT');
    assert.equal(row.nextAction, 'stop');
    assert.equal(row.retriable, false);
    assert.equal(starts.length, 0);
  });
});

for (const reason of ['timeout', 'cancelled']) {
  it(reason + ' keeps completed rows and sent ids, blocks later sends and lets late handoff finish', async t => {
    await fixture(t, 'codex', async ({ call, remote, starts, inbox }) => {
      const stop = new AbortController();
      const timeout = AbortSignal.timeout;
      if (reason === 'timeout') t.mock.method(AbortSignal, 'timeout', ms => ms === 25000 ? stop.signal : timeout(ms));
      const gate = Promise.withResolvers();
      remote.register = async jobId => {
        if (jobId === 'job-3') await gate.promise;
        return { jobId, state: 'prepared' };
      };
      remote.start = async ({ jobId }) => {
        if (jobId === 'job-2') await gate.promise;
        return exited(jobId);
      };
      const batch = call({ commands: commands.slice(0, 3) }, reason === 'timeout' ? undefined : stop.signal);
      try {
        await waitUntil(async () => starts.length === 2 && (await inbox()).length === 1);
        stop.abort();
        const { results } = await batch;
        assert.equal(results[0].exitCode, 7);
        assert.equal(results[1].jobId, 'job-2');
        assert.equal(results[1].code, 'START_UNCONFIRMED');
        assert.equal(results[1].nextAction, 'check_status');
        assert.equal(results[2].code, 'START_NOT_SENT');
        assert.equal(results[2].jobId, undefined);
        assert.equal(results[2].reason, reason);
        assert.equal(results[2].nextAction, reason === 'timeout' ? 'retry_once' : 'stop');
      } finally { gate.resolve(); }
      await waitUntil(async () => (await inbox()).length === 2);
      assert.deepEqual(starts.map(r => r.jobId).sort(), ['job-1', 'job-2']);
    });
  });
}
