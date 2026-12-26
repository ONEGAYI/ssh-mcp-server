import { it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { registerCandidatePluginTools } from '../build/core/plugin-candidate.js';
import { registerPluginWorkspaceTools } from '../build/core/plugin-workspace-server.js';
import { discoverWorkspaceBindings } from '../build/services/plugin-bindings.js';
import { RemoteAgentClient } from '../build/services/remote-agent-client.js';
import { readTaskObservations } from '../build/services/wait-service-inbox.js';
import { identityStateDirectory, loadWorkspaceConfig } from '../build/config/workspace.js';
import { WaitService } from '../build/services/wait-service-server.js';
import { WaitServiceClient } from '../build/services/wait-service-client.js';
import { readCompletionEvents } from '../build/services/wait-service-events.js';
import { fakeRemote, observationOptions, parseToolResult, runtimeFactory, startLocalTask, taskFakePreload, waitUntil, withRoot, writeWorkspace }
  from './fixtures/wait-service-observation.mjs';

async function fixture(t, run, { useClient = false } = {}) {
  await withRoot('plugin-task', async ({ root, clients }) => {
    const stateDir = join(root, 'service');
    const home = join(root, 'home');
    await mkdir(home);
    const previous = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE,
      CODEX_HOME: process.env.CODEX_HOME, SSH_MCP_SERVICE_STATE_DIR: process.env.SSH_MCP_SERVICE_STATE_DIR };
    process.env.HOME = process.env.USERPROFILE = home;
    process.env.CODEX_HOME = home;
    process.env.SSH_MCP_SERVICE_STATE_DIR = stateDir;
    const remote = fakeRemote();
    const send = remote.call;
    remote.call = async (action, request, options) => {
      options?.beforeSend?.();
      if (action === 'ack_batch') {
        remote.calls.push({ action, request });
        return request.jobIds.map(jobId => ({ jobId, task: remote.tasks.get(jobId) }));
      }
      if (action === 'wait_snapshot') {
        remote.calls.push({ action, request });
        return { task: remote.tasks.get(request.jobId), stdoutOffset: 0, stderrOffset: 0 };
      }
      if (action === 'output') {
        remote.calls.push({ action, request });
        const chunk = { data: '', nextOffset: 0, hasMore: false };
        return { ...remote.tasks.get(request.jobId), stdout: chunk, stderr: chunk, terminal: true };
      }
      return send(action, request);
    };
    if (!useClient) t.mock.method(RemoteAgentClient.prototype, 'call', (...args) => remote.call(...args));
    const profile = { clients: ['zcode', 'codex'], codexIntegration: 'plugin', localStateDir: join(root, 'state') };
    const connect = async (host, sessionId = 'shared', workspaceRoot = root) => {
      const client = new Client({ name: 'test', version: '1' });
      const server = new McpServer({ name: 'test', version: '1' });
      const [left, right] = InMemoryTransport.createLinkedPair();
      const registration = host === 'legacy' ? registerPluginWorkspaceTools(server, {
        discoverBindings: () => discoverWorkspaceBindings(workspaceRoot),
      }) : registerCandidatePluginTools(server, {
        host,
        resolveIdentity: async () => ({ workspaceRoot, sessionId }),
        discoverBindings: dir => discoverWorkspaceBindings(dir, host),
      });
      const close = async () => { await client.close(); await server.close(); await registration.close(); };
      clients.push({ close });
      await server.connect(left);
      await client.connect(right);
      const call = async (name, args = {}, error) => {
        const reply = await client.callTool({ name, arguments: host === 'legacy' ? { ...args, sessionId } : args });
        assert.equal(!!reply.isError, !!error, reply.content[0].text);
        const body = parseToolResult(reply);
        if (error) assert.equal(body.code, error, reply.content[0].text);
        return body;
      };
      return Object.assign(call, { close, client });
    };
    try {
      const config = await loadWorkspaceConfig(await writeWorkspace(root, { profile }));
      const record = async job => JSON.parse(await readFile(join(identityStateDirectory(config.localStateDir,
        config.identity), 'tasks', job, 'record.json'), 'utf8'));
      await run({ connect, root, profile, home, remote, stateDir, record, profilePath: config.profilePath });
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });
}

const start = (call, command = 'sleep 60') => call('remote_bash', { intent: 'run', command });
const ids = ({ tasks }) => tasks.map(task => task.jobId).sort();

it('a slow relay cannot hold back the jobId or shutdown and a late lease is cleaned up', {
  skip: process.platform !== 'win32',
}, async t => {
  const fs = (await import('node:fs/promises')).default;
  const { syncBuiltinESMExports } = await import('node:module');
  const pending = Promise.withResolvers(), resume = Promise.withResolvers();
  const write = fs.writeFile;
  const block = t.mock.method(fs, 'writeFile', async (file, ...args) => {
    if (String(file).endsWith('lease.json') && String(file).includes('.ssh-mcp-hook-v1-')) {
      pending.resolve(file);
      await resume.promise;
    }
    return write(file, ...args);
  });
  syncBuiltinESMExports();
  globalThis.__SSH_MCP_NATIVE_HOOK__ = true;
  try {
    await fixture(t, async ({ connect }) => {
      const call = await connect('codex');
      const operation = start(call);
      const within = (promise, label) => {
        let timer;
        return Promise.race([promise, new Promise((_, reject) => {
          timer = setTimeout(() => reject(Error(label)), 2500);
        })]).finally(() => clearTimeout(timer));
      };
      let file;
      try {
        file = await within(pending.promise, 'relay did not start');
        assert.ok((await within(operation, 'jobId blocked on lease')).jobId);
        await within(call.close(), 'shutdown blocked on lease');
      } catch (error) {
        file = undefined;
        throw error;
      } finally {
        resume.resolve();
        await operation;
        if (file) await waitUntil(async () => {
          try { await fs.stat(join(file, '..')); return false; }
          catch (error) { return error.code === 'ENOENT'; }
        });
      }
    });
  } finally {
    delete globalThis.__SSH_MCP_NATIVE_HOOK__;
    block.mock.restore();
    syncBuiltinESMExports();
  }
});

it('v5 chooses the inline window by default and background wins over the legacy quick hint', async t => {
  await fixture(t, async ({ connect, remote }) => {
    for (const host of ['codex', 'zcode', 'legacy']) {
      const call = await connect(host);
      const schema = (await call.client.listTools()).tools.find(tool => tool.name === 'remote_bash').inputSchema;
      assert.equal('background' in schema.properties, host !== 'legacy');
      const modes = host === 'legacy' ? [[{}, false]] : [
        [{}, true], [{ background: true }, false], [{ background: false }, true],
        [{ quick: true }, true], [{ quick: false }, false],
        [{ background: true, quick: true }, false], [{ background: false, quick: false }, true],
      ];
      for (const [mode, inline] of modes) {
        const offset = remote.calls.length;
        const receipt = await call('remote_bash', { intent: 'run', command: 'sleep 60', executionTimeoutMs: 90000, ...mode });
        const sent = remote.calls.slice(offset).filter(c => c.action !== 'maintenance');
        assert.deepEqual(sent.map(c => c.action), ['task_register', 'task_start']);
        assert.equal(sent[0].request.executionTimeoutMs, 90000);
        assert.equal(sent[0].request.background, undefined);
        assert.deepEqual(sent[1].request, { protocol: 2, jobId: receipt.jobId, ...(inline && { quick: true, inlineWaitMs: 10000 }) });
        assert.equal(receipt.state, 'starting');
      }
    }
  });
});

it('global inline wait follows the user across both plugins and reloads without changing task identity', async t => {
  await fixture(t, async ({ connect, home, remote, record }) => {
    const settings = join(home, '.ssh-mcp-settings.json');
    const hosts = [await connect('codex'), await connect('zcode')];
    for (const ms of [350, 20000, 0, undefined]) {
      await writeFile(settings, '\uFEFF' + JSON.stringify({ inlineWaitMs: ms }));
      for (const call of hosts) {
        const before = remote.calls.length;
        const result = await start(call);
        const [register, launch] = remote.calls.slice(before);
        assert.equal(register.request.inlineWaitMs, undefined);
        assert.equal(launch.request.inlineWaitMs, ms === 0 ? undefined : ms ?? 10000);
        assert.equal(launch.request.quick, ms === 0 ? undefined : true);
        assert.equal(result.inlineWaitMs, undefined);
        assert.equal((await record(result.jobId)).inlineWaitMs, undefined);
      }
    }
  });
});

it('invalid global inline wait rejects before registration and never blocks explicit background or legacy calls', async t => {
  await fixture(t, async ({ connect, home, remote }) => {
    const call = await connect('codex');
    const args = { command: 'true', intent: 'test' };
    for (const raw of ['{', '[]', 'null', Buffer.concat([
      Buffer.from('{"inlineWaitMs":1,"x":"'), Buffer.from([255]), Buffer.from('"}'),
    ]), ...[-1, 20001, true, 1.1, '300', null].map(inlineWaitMs => JSON.stringify({ inlineWaitMs }))]) {
      await writeFile(join(home, '.ssh-mcp-settings.json'), raw);
      const error = await call('remote_bash', args, 'INVALID_CONFIG');
      assert.match(error.message, /inlineWaitMs/);
      assert.deepEqual(remote.actions(), []);
    }
    assert.ok((await call('remote_bash', { ...args, background: true })).jobId);
    assert.ok((await start(await connect('legacy'))).jobId);
    assert.deepEqual(remote.calls.filter(c => c.action === 'task_start').map(c => c.request.quick), [undefined, undefined]);
  });
});

it('slow registration leaves only the remaining foreground budget for a result page', async t => {
  await fixture(t, async ({ connect, remote }) => {
    const call = await connect('codex');
    const send = remote.call;
    let elapsed = 0, cost = 19000;
    t.mock.method(performance, 'now', () => elapsed);
    remote.call = async (...args) => {
      const response = await send(...args);
      if (args[0] === 'task_register') elapsed += cost;
      return response;
    };
    const first = await start(call);
    assert.equal(remote.calls[1].request.jobId, first.jobId);
    assert.ok(remote.calls[1].request.inlineWaitMs > 0 && remote.calls[1].request.inlineWaitMs < 6000);
    cost = 24500;
    const second = await start(call);
    assert.deepEqual(remote.calls[3].request, { protocol: 2, jobId: second.jobId });
  });
});

it('global inline wait respects a shorter SSH exchange timeout without changing the execution timeout', async t => {
  await fixture(t, async ({ connect, root, remote }) => {
    const file = join(root, 'ssh.json');
    const config = JSON.parse(await readFile(file, 'utf8'));
    config.conn.commandTimeoutMs = 4000;
    await writeFile(file, JSON.stringify(config));
    const call = await connect('zcode');
    await call('remote_bash', { intent: 'test', command: 'sleep 60', executionTimeoutMs: 90000 });
    assert.equal(remote.calls[0].request.executionTimeoutMs, 90000);
    assert.ok(remote.calls[1].request.inlineWaitMs > 0 && remote.calls[1].request.inlineWaitMs < 4000);
  });
});

it('automatic v5 commands return the first output page without extra SSH calls or implicit ack', async t => {
  await fixture(t, async ({ connect, remote, record }) => {
    const send = remote.call;
    const chunk = (data, totalBytes) => {
      const bytes = Buffer.from(data);
      return { data: bytes.toString('base64'), startOffset: 0, nextOffset: bytes.length,
        totalBytes: totalBytes ?? bytes.length, hasMore: bytes.length < totalBytes };
    };
    remote.call = async (action, request, options) => {
      const result = await send(action, request, options);
      if (action !== 'task_start' || !request.quick) return result;
      const { jobId } = request;
      remote.complete(jobId, { exitCode: 7 });
      return { ...remote.tasks.get(jobId), requestHash: 'private', workerPid: 123, outputTruncated: true,
        reason: 'OUTPUT_LIMIT', output: { jobId, state: 'exited', terminal: true,
          stdout: chunk('结果'), stderr: chunk([0xff], 2) } };
    };
    for (const host of ['codex', 'zcode']) {
      const call = await connect(host);
      const index = remote.calls.length;
      const result = await call('remote_bash', { intent: 'run', command: 'exit 7' });
      const { jobId } = result;
      assert.match(result.warning, /handoff unconfirmed.*remote_ack/);
      assert.deepEqual(result, { jobId, state: 'exited', exitCode: 7, binding: 'alpha', warning: result.warning,
        reason: 'OUTPUT_LIMIT', outputTruncated: true, stdout: { text: '结果' },
        stderr: { data: '/w==', nextOffset: 1, hasMore: true } });
      // A previous pending call may have scheduled independent workspace maintenance.
      const calls = remote.calls.slice(index).filter(c => c.action !== 'maintenance');
      assert.deepEqual(calls.map(c => c.action), ['task_register', 'task_start']);
      assert.equal(calls[0].request.quick, undefined);
      assert.deepEqual(calls[1].request, { protocol: 2, jobId, quick: true, inlineWaitMs: 10000 });
      const saved = await record(jobId);
      assert.equal(saved.quick, undefined);
      assert.equal(saved.output, undefined);
      assert.deepEqual(ids(await call('remote_pending')), [jobId]);
      assert.equal((await call('remote_ack', { jobId })).acknowledged, true);
      assert.deepEqual(ids(await call('remote_pending')), []);
    }
  });
});

it('v5 single ack validates the terminal result in one remote exchange and refuses a wrong receipt', async t => {
  await fixture(t, async ({ connect, remote }) => {
    const call = await connect('codex');
    const { jobId } = await start(call);
    const original = remote.call;
    const offset = remote.calls.length;
    remote.complete(jobId);
    remote.call = async (...args) => {
      const result = await original(...args);
      if (args[0] === 'ack_batch') result[0].jobId = 'wrong-id';
      return result;
    };
    await call('remote_ack', { jobId }, 'INVALID_HELPER_RESPONSE');
    assert.deepEqual(ids(await call('remote_pending')), [jobId]);
    remote.call = original;
    assert.deepEqual(await call('remote_ack', { jobId }), { jobId, acknowledged: true });
    assert.deepEqual(remote.actions().slice(offset).filter(a => a !== 'maintenance'), ['ack_batch', 'ack_batch']);
  });
});

it('a matching launch hands off before the quick result and survives loss of the result frame', async t => {
  await fixture(t, async ({ connect, remote, stateDir, record }) => {
    const call = await connect('codex');
    let release, notify;
    const waiting = new Promise(resolve => { release = resolve; });
    const confirmed = new Promise(resolve => { notify = resolve; });
    const send = remote.call;
    remote.call = async (action, args, options) => {
      const result = await send(action, args, options);
      if (action !== 'task_start') return result;
      assert.equal((await record(args.jobId)).dispatchGuarded, true);
      assert.equal((await readTaskObservations({ stateDir })).registrations.length, 0);
      options.onLaunched?.();
      notify(args.jobId);
      await waiting;
      throw Object.assign(new Error('lost final page'), { code: 'COMMAND_STATE_UNKNOWN' });
    };
    const response = call('remote_bash', { command: 'echo ok', intent: 'once', quick: true });
    const jobId = await Promise.race([confirmed, response.then(() => assert.fail('returned before launch'))]);
    try {
      await waitUntil(async () => (await readTaskObservations({ stateDir })).registrations.length === 1, 1500);
    } finally {
      release();
    }
    assert.equal((await response).jobId, jobId);
    assert.equal((await record(jobId)).dispatchGuarded, true);
    assert.deepEqual(remote.actions(), ['task_register', 'task_start']);
  });
});

it('a late first page does not redeliver a result already handled in the same session', async t => {
  await fixture(t, async ({ connect, remote, stateDir }) => {
    const service = new WaitService({ stateDir, processStartTime: 'test:late-page',
      observation: observationOptions(runtimeFactory(remote).createRuntime) });
    const call = await connect('codex');
    const send = remote.call;
    const handoff = Promise.withResolvers();
    t.mock.method(WaitServiceClient.prototype, 'registerTask', async () => {
      handoff.resolve();
      return { observing: true, status: 'observing' };
    });
    remote.call = async (action, args, options) => {
      const reply = await send(action, args, options);
      if (action !== 'task_start') return reply;
      options.onLaunched();
      await handoff.promise;
      const { jobId } = args;
      remote.complete(jobId);
      assert.equal((await call('remote_ack', { jobId })).acknowledged, true);
      const stdout = { data: 'b2s=', startOffset: 0, nextOffset: 2, totalBytes: 2, hasMore: false };
      const stderr = { data: '', startOffset: 0, nextOffset: 0, totalBytes: 0, hasMore: false };
      return { ...remote.tasks.get(jobId), output: { jobId, state: 'exited', terminal: true, stdout, stderr } };
    };
    try {
      await service.start();
      const result = await start(call, 'echo ok');
      assert.equal(result.nextAction, 'already_handled');
      assert.equal(result.stdout, undefined);
      assert.equal(result.observing, false);
      assert.equal(remote.actions().filter(action => action === 'task_start').length, 1);
    } finally { await service.stop({ force: true }); }
  });
});

it('quick receipts keep recovery failures, suppress handled output and reject broken cursors', async t => {
  await fixture(t, async ({ connect, remote, stateDir }) => {
    const call = await connect('codex');
    const send = remote.call;
    const run = () => call('remote_bash', { command: 'echo ok', intent: 'test', quick: true });
    let cursor = {};
    remote.call = async (...args) => {
      const reply = await send(...args);
      if (args[0] !== 'task_start') return reply;
      const stdout = { data: 'b2s=', startOffset: 0, nextOffset: 2, totalBytes: 2, hasMore: false, ...cursor };
      const stderr = { data: '', startOffset: 0, nextOffset: 0, totalBytes: 0, hasMore: false };
      return { ...reply, state: 'exited', exitCode: 0, output: {
        jobId: reply.jobId, state: 'exited', terminal: true, stdout, stderr } };
    };
    const offline = await run();
    assert.equal(offline.stdout.text, 'ok');
    assert.match(offline.warning, /ack/i);
    const live = t.mock.method(WaitServiceClient.prototype, 'registerTask', async () => ({
      observing: false, status: 'acknowledged' }));
    const service = new WaitService({ stateDir, processStartTime: 'test:quick-review',
      observation: observationOptions(runtimeFactory(remote).createRuntime) });
    try {
      await service.start();
      const handled = await run();
      assert.equal(handled.nextAction, 'already_handled');
      assert.equal(handled.stdout, undefined);
      live.mock.mockImplementation(async () => ({ observing: true, status: 'observing' }));
      const ok = await run();
      assert.equal(ok.warning, undefined);
      assert.deepEqual(ok.stdout, { text: 'ok' });
      for (cursor of [{ nextOffset: -1 }, { nextOffset: 1 }, { hasMore: true },
        { nextOffset: undefined, hasMore: true }, { totalBytes: 3 }, { data: '%%%' }]) {
        assert.equal((await run()).state, 'starting');
      }
    } finally { await service.stop({ force: true }); }
  });
});

it('acknowledgement timeout retires the failed connection but reports an unknown outcome', async t => {
  await fixture(t, async ({ connect, remote }) => {
    const clients = [];
    const call = await connect('zcode');
    t.mock.method(RemoteAgentClient.prototype, 'call', function (action, request, options) {
      if (action === 'task_register') clients.push(this);
      if (action === 'ack_batch') {
        options.beforeSend();
        throw Object.assign(new Error('internal'), { code: 'COMMAND_TIMEOUT' });
      }
      return remote.call(action, request, options);
    });
    const { jobId } = await start(call);
    const fault = await call('remote_ack', { jobId }, 'ACK_OUTCOME_UNKNOWN');
    assert.doesNotMatch(JSON.stringify(fault), /internal/);
    await start(call);
    assert.notEqual(clients[0], clients[1]);
    assert.ok(ids(await call('remote_pending')).includes(jobId));
  }, { useClient: true });
});

it('quick misses keep the ordinary handoff, including a mismatched output and a slow command', async t => {
  await fixture(t, async ({ connect, remote }) => {
    const call = await connect('codex');
    const args = { intent: 'run', command: 'sleep 60' };
    const plain = await call('remote_bash', { ...args, background: true });
    assert.equal('quick' in remote.calls[1].request, false);
    const slow = await call('remote_bash', args);
    assert.deepEqual(slow, { ...plain, jobId: slow.jobId });
    const send = remote.call;
    remote.call = async (...args) => {
      const result = await send(...args);
      if (args[0] !== 'task_start') return result;
      const empty = { data: '', startOffset: 0, nextOffset: 0, totalBytes: 0, hasMore: false };
      return { ...result, state: 'exited', exitCode: 0, output: {
        jobId: 'another-job', terminal: true, state: 'exited', stdout: empty, stderr: empty } };
    };
    const stale = await call('remote_bash', args);
    assert.deepEqual(stale, { ...plain, jobId: stale.jobId });
    assert.deepEqual(remote.actions(), Array(3).fill(['task_register', 'task_start']).flat());
  });
});

// Exercise the v5 MCP handlers with the real task protocol and no SSH credentials.
// Advance only the plugin's foreground timer, not the SDK or the service.
for (const host of ['zcode', 'codex']) {
  it(host + ' launch: retire timed-out leases before late replies without replay', async t => {
    await fixture(t, async ({ connect, remote }) => {
      const call = await connect(host);
      const clients = [];
      let deadline;
      const timeout = AbortSignal.timeout;
      t.mock.method(AbortSignal, 'timeout', ms => ms === 25000
        ? (deadline = new AbortController()).signal : timeout(ms));
      const gate = Promise.withResolvers();
      const send = remote.call;
      t.mock.method(RemoteAgentClient.prototype, 'call', async function(action, request, options) {
        if (action === 'task_register') {
          clients.push(this);
          if (clients.length === 1) {
            deadline.abort();
            await gate.promise;
          }
        }
        return send(action, request, options);
      });
      try {
        const fault = await call('remote_bash', { command: 'pwd', intent: 'probe' }, 'START_NOT_SENT');
        assert.equal(fault.reason, 'timeout');
        assert.equal(fault.stage, 'task_register');
        assert.equal(fault.nextAction, 'retry_once');
        assert.equal(fault.retriable, true);
        assert.equal(fault.jobId, undefined);
        const result = await start(call, 'pwd');
        assert.ok(result.jobId);
        assert.notEqual(clients[0], clients[1], 'fresh client before first request finishes');
      } finally { gate.resolve(); }
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(remote.actions().filter(a => a === 'task_start').length, 1);
    }, { useClient: true });
  });

  it(host + ' launch: raw and wrapped transport errors retire only the affected client', async t => {
    await fixture(t, async ({ connect, remote }) => {
      const call = await connect(host);
      const clients = [];
      let failAt;
      const send = remote.call;
      t.mock.method(RemoteAgentClient.prototype, 'call', async function(action, request, options) {
        if (action === 'task_register') clients.push(this);
        if (action === failAt) throw Object.assign(new Error('test'), { code: 'COMMAND_TIMEOUT' });
        return send(action, request, options);
      });
      const args = { intent: 'probe', command: 'true' };
      for (failAt of ['task_register', 'task_start']) {
        const e = await call('remote_bash', args, 'START_NOT_SENT');
        assert.equal(e.transportCode, 'COMMAND_TIMEOUT');
        assert.equal(e.stage, failAt);
        assert.equal(e.reason, 'timeout');
        assert.equal(e.nextAction, 'retry_once');
        assert.equal(e.retriable, true);
      }
      failAt = undefined;
      await start(call);
      await start(call);
      assert.equal(new Set(clients).size, 3);
      assert.equal(clients[2], clients[3]);
    }, { useClient: true });
  });

  it(host + ' launch: after dispatch always inspect the original job on timeout', async t => {
    await fixture(t, async ({ connect, remote, stateDir }) => {
      const call = await connect(host);
      const timeout = AbortSignal.timeout;
      let deadline;
      t.mock.method(AbortSignal, 'timeout', ms => ms === 25000
        ? (deadline = new AbortController()).signal : timeout(ms));
      const send = remote.call;
      remote.call = async (action, request, options) => {
        const answer = await send(action, request, options);
        if (action === 'task_start') deadline.abort();
        return answer;
      };
      const e = await call('remote_bash', { command: 'pwd', intent: 'probe' }, 'START_UNCONFIRMED');
      await waitUntil(async () => (await readTaskObservations({ stateDir })).registrations.length === 1);
      assert.ok(e.jobId);
      assert.equal(e.retriable, false);
      assert.equal(e.stage, 'task_start');
      assert.equal(e.reason, 'timeout');
      assert.equal(e.nextAction, 'check_status');
      assert.match(e.message, /remote_status.*do not rerun/i);
      assert.deepEqual(remote.actions(), ['task_register', 'task_start']);
    });
  });
}

it('launch: host cancellation is not a timeout or an invitation to retry', async t => {
  await fixture(t, async ({ root, remote }) => {
    const controller = new AbortController();
    let run;
    const tools = registerPluginWorkspaceTools({ registerTool(name, _, handler) {
      if (name === 'remote_bash') run = handler;
    } }, { hostSession: true, discoverBindings: () => discoverWorkspaceBindings(root), resolveSessionId: () => 's' });
    try {
      remote.call = async () => { controller.abort(new DOMException('host', 'TimeoutError')); };
      const e = parseToolResult(await run({ command: 'pwd', intent: 'probe' }, { signal: controller.signal }));
      assert.equal(e.code, 'START_NOT_SENT');
      assert.equal(e.reason, 'cancelled');
      assert.equal(e.stage, 'task_register');
      assert.equal(e.nextAction, 'stop');
      assert.equal(e.retriable, false);
    } finally { await tools.close(); }
  });
});

it('launch: distinguish SSH setup from helper deployment inside the same 25s budget', async t => {
  await fixture(t, async ({ connect }) => {
    const { SSHConnectionManager } = await import('../build/services/ssh-connection-manager.js');
    const timeout = AbortSignal.timeout;
    let deadline, stage;
    t.mock.method(AbortSignal, 'timeout', ms => ms === 25000
      ? (deadline = new AbortController()).signal : timeout(ms));
    t.mock.method(SSHConnectionManager.prototype, 'ensureConnected', async () => {
      if (stage === 'ssh_connect') {
        deadline.abort();
        throw new Error('mock connect');
      }
      return { exec(cmd, opts, cb) {
        deadline.abort();
        cb(new Error('mock install'));
      } };
    });
    for (const host of ['zcode', 'codex']) {
      const call = await connect(host);
      for (stage of ['ssh_connect', 'helper_install']) {
        const fault = await call('remote_bash', { command: 'pwd', intent: 'probe' }, 'START_NOT_SENT');
        assert.equal(fault.stage, stage);
        assert.equal(fault.reason, 'timeout');
        assert.equal(fault.nextAction, 'retry_once');
      }
    }
  }, { useClient: true });
});

it('launch review: retire failed SSH immediately even while a late rejection is being persisted', async t => {
  const { TaskService } = await import('../build/services/task-service.js');
  const inside = Promise.withResolvers(), resume = Promise.withResolvers();
  const save = TaskService.prototype.saveRejection;
  t.mock.method(TaskService.prototype, 'saveRejection', async function(...args) {
    inside.resolve();
    await resume.promise;
    return save.apply(this, args);
  });
  await fixture(t, async ({ connect, remote }) => {
    const clients = [];
    t.mock.method(RemoteAgentClient.prototype, 'call', async function(action, request, opts) {
      if (action === 'task_register') clients.push(this);
      if (action === 'task_start' && clients.length === 1) {
        opts.beforeSend();
        throw Object.assign(new Error('lost after dispatch'), { code: 'COMMAND_TIMEOUT' });
      }
      return remote.call(action, request, opts);
    });
    const call = await connect('codex');
    const first = call('remote_bash', { command: 'true', intent: 'first' }, 'START_UNCONFIRMED');
    try {
      await inside.promise;
      await start(call);
      assert.notEqual(clients[0], clients[1]);
    } finally {
      resume.resolve();
      await first;
    }
  }, { useClient: true });
});

it('launch review: permanent SSH failures are not retryable, including wrapped failures', async t => {
  await fixture(t, async ({ connect, remote }) => {
    const call = await connect('zcode');
    const send = remote.call;
    for (const phase of ['task_register', 'task_start']) {
      remote.call = async (action, request, opts) => {
        if (action === phase) throw Object.assign(new Error('bad proxy'), { code: 'SSH_CONNECTION_FAILED', retriable: false });
        return send(action, request, opts);
      };
      const e = await call('remote_bash', { intent: 'test', command: 'true' },
        phase === 'task_start' ? 'START_NOT_SENT' : 'SSH_CONNECTION_FAILED');
      assert.equal(e.retriable, false);
      assert.equal(e.nextAction, 'check_connection');
    }
  });
});

it('launch review: authentication rejection requires checking the connection, not retrying', async t => {
  const { SSHConnectionManager } = await import('../build/services/ssh-connection-manager.js');
  const { EventEmitter } = await import('node:events');
  t.mock.method(SSHConnectionManager.prototype, 'createClient', () => Object.assign(new EventEmitter(), {
    connect() { this.emit('error', Object.assign(new Error('auth'), { level: 'client-authentication' })); },
  }));
  await fixture(t, async ({ connect }) => {
    const call = await connect('codex');
    const e = await call('remote_bash', { intent: 'test', command: 'pwd' }, 'SSH_CONNECTION_FAILED');
    assert.equal(e.stage, 'ssh_connect');
    assert.equal(e.nextAction, 'check_connection');
    assert.equal(e.retriable, false);
  }, { useClient: true });
});

it('a shared helper reports connection phases to the requesting call, not its first installer', async t => {
  const { traceTool, launchTrace } = await import('../build/services/performance-trace.js');
  const lines = [];
  const original = process.env.SSH_MCP_PERF_TRACE;
  process.env.SSH_MCP_PERF_TRACE = '1';
  t.after(() => {
    if (original === undefined) delete process.env.SSH_MCP_PERF_TRACE;
    else process.env.SSH_MCP_PERF_TRACE = original;
  });
  const write = process.stderr.write.bind(process.stderr);
  t.mock.method(process.stderr, 'write', (chunk, ...rest) => {
    if (!String(chunk).startsWith('SSH_MCP_PERF ')) return write(chunk, ...rest);
    lines.push(JSON.parse(String(chunk).slice('SSH_MCP_PERF '.length)));
    return true;
  });
  let notify;
  const gate = Promise.withResolvers();
  const second = traceTool('codex', 'remote_bash', async () => {
    notify = launchTrace();
    await gate.promise;
  });
  try {
    await traceTool('zcode', 'remote_bash', async () => notify('ssh_connect'));
  } finally {
    gate.resolve();
    await second;
  }
  assert.equal(lines[0].ms.ssh_connect, undefined);
  assert.ok(lines[1].ms.ssh_connect >= 0);
});

it('opt-in latency tracing preserves the plugin wire view and never collects user data', async t => {
  const prev = process.env.SSH_MCP_PERF_TRACE;
  t.after(() => {
    if (prev === undefined) delete process.env.SSH_MCP_PERF_TRACE;
    else process.env.SSH_MCP_PERF_TRACE = prev;
  });
  const lines = [];
  const write = process.stderr.write.bind(process.stderr);
  t.mock.method(process.stderr, 'write', (chunk, ...rest) => {
    if (!String(chunk).startsWith('SSH_MCP_PERF ')) return write(chunk, ...rest);
    lines.push(JSON.parse(String(chunk).slice('SSH_MCP_PERF '.length)));
    return true;
  });
  await fixture(t, async ({ connect, remote, root }) => {
    for (const host of ['codex', 'zcode']) {
      const call = await connect(host, 'private-session');
      delete process.env.SSH_MCP_PERF_TRACE;
      const plain = await start(call, 'echo private-command');
      const now = Math.floor(Date.now() / 1000);
      remote.complete(plain.jobId, { createdAt: now - 1, startedAt: now - .5, completedAt: now - .25 });
      const args = { jobId: plain.jobId, waitTimeoutMs: 1000 };
      const expected = await call('remote_wait', args);
      const out = await call('remote_output', { jobId: plain.jobId });
      assert.deepEqual(lines, []);
      process.env.SSH_MCP_PERF_TRACE = '1';
      const traced = await start(call, 'echo private-command');
      assert.deepEqual({ ...traced, jobId: plain.jobId }, plain);
      assert.deepEqual(await call('remote_wait', args), expected);
      assert.deepEqual(await call('remote_output', { jobId: plain.jobId }), out);
      await call('remote_ack', { jobId: plain.jobId });
      assert.deepEqual(lines.map(row => row.tool), ['remote_bash', 'remote_wait', 'remote_output', 'remote_ack']);
      assert.ok(lines.every(row => row.host === host && row.totalMs >= 0));
      assert.ok(lines[0].ms.task_register >= 0 && lines[0].ms.task_start >= 0 && lines[0].ms.handoff >= 0);
      for (const key of ['recordSyncMs', 'handoffWallMs']) {
        assert.ok(lines[0][key] > 0 && lines[0][key] <= lines[0].totalMs, key);
      }
      assert.equal(lines[1].workerMs, 250);
      assert.equal(lines[1].workerStartupMs, 500);
      assert.equal(lines[1].snapshots, 1);
      for (const secret of [plain.jobId, traced.jobId, 'private-command', 'private-session', 'fixture-only', root, 'alpha']) {
        assert.ok(!JSON.stringify(lines).includes(secret));
      }
      lines.length = 0;
    }
  });
});

it('both v5 directories discourage habitual waits and help distinguishes host wake availability', async t => {
  await fixture(t, async ({ connect }) => {
    for (const host of ['codex', 'zcode']) {
      const call = await connect(host);
      const { tools } = await call.client.listTools();
      const description = name => tools.find(tool => tool.name === name).description;
      assert.match(description('remote_wait'), /once.*blocking.*start.*10s/i);
      assert.match(description('remote_wait'), /never poll/i);
      assert.match(description('remote_bash'), /10 ?s.*background=true.*remote_ack/i);
      assert.doesNotMatch(description('remote_bash'), /quick=true/);
      assert.doesNotMatch(description('remote_bash'), /remote_wait/);
      assert.match(description('remote_bash'), /yield.*sleep/i);
      assert.match(description('remote_bash'), host === 'codex' ? /passive/i : /idle/i);
      if (host === 'codex') {
        assert.doesNotMatch(description('remote_bash'), /only opted_in may notify/i);
        assert.match(description('remote_bash'), /opted_in.*at (handoff|registration)/i);
      }
      const { guide } = await call('remote_help');
      assert.match(guide, /10 秒.*background=true/);
      assert.doesNotMatch(guide, /quick=true|默认登记并启动持久远端任务后立即返回/);
      assert.match(guide, /remote_wait.*一次.*10 秒/);
      assert.match(guide, /不.*轮询/);
      assert.match(guide, /retry_once.*一次.*check_status.*remote_status/);
      assert.match(guide, host === 'codex' ? /默认.*被动/ : /授权.*空闲/);
    }
  });
});

it('v5 starts report observation, not a wake promise, and legacy keeps the full registration', async t => {
  await fixture(t, async ({ connect, remote, stateDir }) => {
    const service = new WaitService({ stateDir, processStartTime: 'test:lean-start',
      observation: observationOptions(runtimeFactory(remote).createRuntime) });
    try {
      await service.start();
      for (const host of ['codex', 'zcode']) {
        const result = await start(await connect(host));
        assert.deepEqual(result, { jobId: result.jobId, state: 'starting', binding: 'alpha', observing: true,
          wake: host === 'codex' ? 'passive' : 'if_granted_idle', nextAction: 'work_or_yield' });
        assert.ok(Buffer.byteLength(JSON.stringify({ ...result, jobId: 'x'.repeat(36) })) <= 160);
      }
      const legacy = await start(await connect('legacy'));
      assert.ok(legacy.registration.path);
      assert.equal(legacy.sessionId, 'shared');
      assert.equal(legacy.intent, 'run');
      const call = await connect('codex');
      const live = t.mock.method(WaitServiceClient.prototype, 'registerTask', async () => ({
        observing: false, status: 'existing-event',
      }));
      const done = await start(call);
      assert.equal(done.observing, false);
      assert.equal(done.registration.service.status, 'existing-event');
      assert.match(done.warning, /remote_output/);
      assert.equal(done.nextAction, 'inspect_result');
      live.mock.mockImplementation(async () => ({ observing: false, status: 'acknowledged' }));
      assert.equal((await start(call)).nextAction, 'already_handled');
      live.mock.mockImplementation(async () => { throw Object.assign(new Error('declined'), { code: 'REJECTED' }); });
      const rejected = await start(call);
      assert.equal(rejected.observing, false);
      assert.deepEqual(rejected.registration.service, { status: 'error', code: 'REJECTED', message: 'declined' });
      assert.match(rejected.warning, /remote_status.*do not restart/i);
    } finally { await service.stop({ force: true }); }
  });
});

it('Codex eligibility is scoped, time bounded, never a delivery promise or a leaked grant', async t => {
  await fixture(t, async ({ connect, remote, stateDir }) => {
    const calls = [];
    const service = new WaitService({ stateDir, processStartTime: 'test:early-wake',
      observation: observationOptions(runtimeFactory(remote).createRuntime, { codexWake: {
        async resolve(config, origin, thread) {
          calls.push([config.bindingName, origin.host, thread]);
          if (thread === 'slow') return new Promise(() => {});
          if (thread === 'error') throw new Error('private');
          return thread === 'authorized' ? { executable: 'private', targetId: 'private', codexHome: 'private' } : undefined;
        },
      } }) });
    try {
      await service.start();
      for (const [thread, expected] of [['authorized', 'opted_in'], ['other', 'passive'], ['error', 'unconfirmed'], ['slow', 'unconfirmed']]) {
        const result = await start(await connect('codex', thread));
        assert.equal(result.observing, true);
        assert.equal(result.wake, expected);
        assert.equal(result.nextAction, 'work_or_yield');
        assert.doesNotMatch(JSON.stringify(result), /private/);
      }
      await start(await connect('zcode'));
      assert.deepEqual(calls, ['authorized', 'other', 'error', 'slow'].map(id => ['alpha', 'codex', id]));
    } finally { await service.stop({ force: true }); }
  });
});

it('slow registration skips optional Codex eligibility rather than spending the task receipt deadline', async t => {
  await fixture(t, async ({ connect, remote, stateDir }) => {
    let elapsed = 0, probes = 0;
    const service = new WaitService({ stateDir, processStartTime: 'test:slow-registration',
      clock: { now: () => Date.now() + elapsed, setTimeout, clearTimeout },
      authorizeScope: () => { elapsed += 1330; }, // 170 ms left of the MCP's 1500 ms budget
      observation: observationOptions(runtimeFactory(remote).createRuntime, { codexWake: {
        async resolve() { probes++; return new Promise(() => {}); },
      } }) });
    try {
      await service.start();
      const result = await start(await connect('codex'));
      assert.equal(result.observing, true);
      assert.equal(result.wake, 'unconfirmed');
      assert.equal(probes, 0);
    } finally { await service.stop({ force: true }); }
  });
});

it('v5 inbox failure preserves the original task and recovery action', async t => {
  await fixture(t, async ({ connect, stateDir, record }) => {
    await writeFile(stateDir, 'not a directory');
    const result = await start(await connect('zcode'));
    assert.equal(result.observing, false);
    assert.equal(result.registration.code, 'INBOX_WRITE_FAILED');
    assert.equal(result.registration.status, 'failed');
    assert.ok(result.registration.message);
    assert.match(result.warning, /remote_status.*do not restart/i);
    assert.equal((await record(result.jobId)).origin.host, 'zcode');
  });
});

it('candidate remote_bash writes the trusted host to both task and inbox without sending it to SSH', async t => {
  await fixture(t, async ({ connect, record, remote, stateDir }) => {
    for (const host of ['codex', 'zcode']) {
      const call = await connect(host);
      const { jobId, registration, observing, warning, wake, nextAction } = await start(call);
      assert.equal(wake, 'unconfirmed');
      assert.equal(nextAction, 'work_or_yield');
      assert.match(warning, host === 'zcode' ? /Stop.*handoff/ : /next prompt/);
      assert.match(warning, /do not poll/i);
      assert.equal(observing, false);
      assert.equal(registration.status, 'recorded');
      assert.equal(registration.service.status, 'unavailable');
      assert.ok(registration.service.code);
      assert.equal(registration.path, undefined);
      assert.equal(registration.registrationId, undefined);
      assert.match(warning, /later.*remote_status.*do not restart/i);
      assert.doesNotMatch(warning, /wake|remote_wait/);
      const task = await record(jobId);
      assert.equal(task.origin?.host, host);
      assert.equal(task.sessionId, 'shared');
      assert.equal(task.wakeEligible, host === 'zcode');
      const inbox = (await readTaskObservations({ stateDir })).registrations.find(row => row.jobId === jobId);
      assert.deepEqual(inbox.origin, task.origin);
    }
    assert.deepEqual(remote.actions(), ['task_register', 'task_start', 'task_register', 'task_start']);
    assert.equal(remote.calls.some(({ request }) => 'origin' in request || 'sessionId' in request), false);
  });
});

it('same session and binding names cannot share tasks across hosts, projects, homes or legacy entry points', async t => {
  await fixture(t, async ({ connect, root, profile, home, remote }) => {
    const codex = await connect('codex');
    const zcode = await connect('zcode');
    const legacy = await connect('legacy');
    const { jobId: a } = await start(codex);
    const { jobId: b } = await start(zcode);
    const { jobId: c } = await start(codex);
    const another = join(root, 'another');
    await mkdir(another);
    // Even the same workspaceId, state directory and target do not authorize a different project.
    await writeWorkspace(another, { profile });
    const moved = await connect('codex', 'shared', another);
    const other = await connect('codex', 'other');
    for (const [call, expected, foreign] of [[codex, [a, c], b], [zcode, [b], a], [legacy, [], b],
      [other, [], a], [moved, [], a]]) {
      assert.deepEqual(ids(await call('remote_pending')), expected);
      assert.deepEqual(ids(await call('remote_service', { action: 'list' })), expected);
      for (const name of ['remote_status', 'remote_output', 'remote_wait', 'remote_cancel', 'remote_ack']) {
        await call(name, { jobId: foreign }, 'TASK_SCOPE_MISMATCH');
      }
    }
    process.env.CODEX_HOME = another;
    assert.deepEqual(ids(await codex('remote_pending')), []);
    await codex('remote_status', { jobId: a }, 'TASK_SCOPE_MISMATCH');
    process.env.CODEX_HOME = home;
    assert.deepEqual(remote.actions(),
      ['task_register', 'task_start', 'task_register', 'task_start', 'task_register', 'task_start']);
    assert.equal((await zcode('remote_cancel', { jobId: b })).state, 'cancelled');
    assert.equal((await zcode('remote_status', { jobId: b })).state, 'cancelled');
    await zcode('remote_ack', { jobId: b });
    remote.complete(a);
    remote.complete(c);
    assert.equal((await codex('remote_output', { jobId: a })).jobId, a);
    assert.equal((await codex('remote_wait', { jobId: c })).task.state, 'exited');
    const batch = await codex('remote_ack', { jobIds: [a, b, c, a] });
    assert.deepEqual(batch.acknowledged, [a, c]);
    assert.deepEqual(batch.failed.map(row => [row.jobId, row.code]), [[b, 'TASK_SCOPE_MISMATCH']]);
    assert.deepEqual(remote.calls.filter(x => x.action === 'ack_batch').map(x => x.request.jobIds), [[b], [a, c]]);
    assert.deepEqual(ids(await codex('remote_pending')), []);
    assert.deepEqual(ids(await zcode('remote_pending')), []);
  });
});

it('lost start receipt survives plugin exit; a late service reconciles the same job and the owner confirms it', async t => {
  await fixture(t, async ({ connect, record, remote, stateDir }) => {
    const first = await connect('codex');
    const send = remote.call;
    let executions = 0;
    remote.call = async (action, request, options) => {
      if (action !== 'task_start') return send(action, request, options);
      if (remote.tasks.get(request.jobId)?.state === 'prepared') {
        await send(action, request, options);
        executions++;
        remote.complete(request.jobId);
        throw new Error('Lost startup reply');
      }
      remote.calls.push({ action, request });
      return remote.tasks.get(request.jobId);
    };
    const error = await first('remote_bash', { intent: 'once', command: 'echo once' }, 'START_UNCONFIRMED');
    await first.close();
    const { jobId } = error;
    const [inbox] = (await readTaskObservations({ stateDir })).registrations;
    assert.deepEqual(inbox.origin, (await record(jobId)).origin);
    assert.doesNotMatch(error.message, /remote_wait/);
    assert.match(error.message, /remote_status.*do not rerun/i);
    assert.equal(error.nextAction, 'check_status');
    assert.equal(error.retriable, false);
    const service = new WaitService({ stateDir, processStartTime: 'test:plugin-start',
      observation: observationOptions(runtimeFactory(remote).createRuntime) });
    try {
      await service.start();
      await waitUntil(async () => (await readCompletionEvents({ stateDir })).events.length === 1);
      const again = await connect('codex');
      const other = await connect('zcode');
      const [event] = (await again('remote_service', { action: 'list' })).events;
      assert.equal(event.jobId, jobId);
      assert.deepEqual((await other('remote_service', { action: 'list' })).events, []);
      assert.deepEqual(ids(await other('remote_pending')), []);
      const [task] = (await again('remote_pending')).tasks;
      assert.equal(task.jobId, event.jobId);
      assert.equal(task.eventId, undefined);
      assert.equal(task.deliveryStatus, undefined);
      assert.equal(task.state, 'exited');
      await again('remote_ack', { jobId });
      assert.deepEqual(ids(await again('remote_pending')), []);
      assert.equal(executions, 1);
      assert.equal(remote.actions().filter(x => x === 'task_register').length, 1);
      assert.deepEqual(remote.calls.filter(x => x.action === 'task_start').map(x => x.request.jobId), [jobId, jobId]);
    } finally { await service.stop({ force: true }); }
  });
});

it('only known ZCode legacy tasks can be recovered and mixed with new results on a shared profile', async t => {
  await fixture(t, async ({ connect, profilePath, remote, root, profile }) => {
    const zcode = await connect('zcode');
    const codex = await connect('codex');
    const legacy = await connect('legacy');
    const { jobId: first } = await start(legacy);
    const { jobId: second } = await start(legacy);
    const { jobId: fresh } = await start(zcode);
    const { record: unknown } = await startLocalTask(profilePath, remote, { sessionId: 'shared' });
    const clone = join(root, 'clone');
    await mkdir(clone);
    await writeWorkspace(clone, { profile });
    const foreign = await connect('zcode', 'shared', clone);
    assert.deepEqual(ids(await foreign('remote_pending')), []);
    await foreign('remote_status', { jobId: first }, 'TASK_SCOPE_MISMATCH');
    assert.deepEqual((await foreign('remote_ack', { jobIds: [first, second] })).acknowledged, []);
    for (const jobId of [first, second, fresh, unknown.jobId]) remote.complete(jobId);
    assert.deepEqual(ids(await zcode('remote_pending')), [first, second, fresh]);
    assert.deepEqual(ids(await codex('remote_pending')), []);
    await codex('remote_status', { jobId: first }, 'TASK_SCOPE_MISMATCH');
    await zcode('remote_status', { jobId: unknown.jobId }, 'TASK_SCOPE_MISMATCH');
    await zcode('remote_ack', { jobId: first });
    const batch = await zcode('remote_ack', { jobIds: [second, fresh, unknown.jobId] });
    assert.deepEqual(batch.acknowledged, [second, fresh]);
    assert.deepEqual(batch.failed.map(x => x.jobId), [unknown.jobId]);
    assert.deepEqual(remote.calls.filter(x => x.action === 'ack_batch').map(x => x.request.jobIds), [[first], [second, fresh]]);
    assert.deepEqual(ids(await zcode('remote_pending')), []);
  });
});

for (const host of ['zcode', 'codex']) {
  it(host + ' keeps remote_bash cwd and task ownership independent of local cd', async t => {
    await fixture(t, async ({ root, home, record, stateDir }) => {
      const { registerCodexCall } = await import('../build/services/codex-identity.js');
      const sub = join(root, '本机目录', 'run');
      const preload = join(root, 'preload.mjs');
      const entry = host === 'zcode' ? 'plugin-zcode' : 'codex-server';
      await mkdir(sub, { recursive: true });
      await writeFile(preload, taskFakePreload());
      const client = new Client({ name: 'cd', version: '1' });
      const session_id = 'original';
      const invoke = async (name, cwd, args = {}) => {
        const context = { session_id, workspace_path: cwd };
        const meta = host === 'zcode'
          ? { ...context, 'com.zcode/request-context': context }
          : { threadId: session_id, callId: name, 'x-codex-turn-metadata': { turn_id: 'turn' } };
        if (host === 'codex') await registerCodexCall({
          session_id, cwd, turn_id: 'turn', tool_use_id: name, hook_event_name: 'PreToolUse',
          tool_name: 'mcp__ssh_mcp_workspace__' + name, tool_input: args,
        });
        const reply = await client.callTool({ name, arguments: args, _meta: meta });
        assert.ok(!reply.isError, reply.content[0].text);
        return parseToolResult(reply);
      };
      try {
        await client.connect(new StdioClientTransport({
          command: process.execPath, cwd: root, stderr: 'pipe',
          args: ['--import', pathToFileURL(preload).href, fileURLToPath(new URL('../build/core/' + entry + '.js', import.meta.url))],
          env: { HOME: home, USERPROFILE: home, CODEX_HOME: home, SSH_MCP_SERVICE_STATE_DIR: stateDir },
        }));
        assert.equal((await invoke('remote_bindings', root)).defaultBinding, 'alpha');
        const { jobId } = await invoke('remote_bash', sub, {
          binding: 'alpha', intent: 'check', command: 'pwd', cwd: 'remote-only', background: true,
        });
        const job = await record(jobId);
        assert.equal(job.cwd, '/work/remote-only');
        assert.equal(job.sessionId, session_id);
        assert.deepEqual(ids(await invoke('remote_pending', root)), [jobId]);
      } finally { await client.close(); }
    }, { useClient: true });
  });
}

it('legacy --workspace cannot use an explicit sessionId to read or operate a candidate plugin task', async t => {
  await fixture(t, async ({ connect, root, profilePath }) => {
    const { jobId } = await start(await connect('zcode'));
    const preload = join(root, 'preload.mjs');
    await writeFile(preload, taskFakePreload());
    const client = new Client({ name: 'legacy', version: '1' });
    try {
      await client.connect(new StdioClientTransport({
        command: process.execPath,
        args: ['--import', pathToFileURL(preload).href, fileURLToPath(new URL('../build/index.js', import.meta.url)),
          '--workspace', profilePath],
        cwd: root, env: { HOME: root, USERPROFILE: root }, stderr: 'pipe',
      }));
      for (const name of ['remote_status', 'remote_output', 'remote_wait', 'remote_cancel', 'remote_ack']) {
        const reply = await client.callTool({ name, arguments: { jobId, sessionId: 'shared' } });
        assert.equal(parseToolResult(reply).code, 'TASK_SCOPE_MISMATCH');
      }
    } finally { await client.close(); }
  });
});

it('candidate cancellation before the SSH send leaves the whole batch pending', async t => {
  await fixture(t, async ({ connect, remote }) => {
    const call = await connect('codex');
    const jobIds = [(await start(call)).jobId, (await start(call)).jobId];
    for (const id of jobIds) remote.complete(id);
    const send = remote.call;
    let ready, release, finished;
    const waiting = new Promise(resolve => { ready = resolve; });
    const gate = new Promise(resolve => { release = resolve; });
    const done = new Promise(resolve => { finished = resolve; });
    remote.call = async (...args) => {
      if (args[0] !== 'ack_batch') return send(...args);
      ready();
      await gate;
      try { return await send(...args); } finally { finished(); }
    };
    const controller = new AbortController();
    const pending = call.client.callTool({ name: 'remote_ack', arguments: { jobIds } },
      undefined, { signal: controller.signal, timeout: 5000 });
    await Promise.race([waiting, pending.then(() => assert.fail('batch finished without reaching SSH'))]);
    controller.abort(new Error('stop before send'));
    await assert.rejects(pending, /stop before send/);
    await call.client.ping();
    release();
    await done;
    assert.equal(remote.actions().includes('ack_batch'), false);
    assert.deepEqual(ids(await call('remote_pending')), jobIds);
  });
});

it('short waits never pay for SSH maintenance and output stays bound to the requested job', async t => {
  await fixture(t, async ({ connect, remote }) => {
    const call = await connect('codex');
    const { jobId } = await start(call);
    remote.complete(jobId);
    const invalid = await call.client.callTool({ name: 'remote_wait', arguments: { jobId, waitTimeoutMs: 10001 } });
    assert.equal(invalid.isError, true);
    assert.equal((await call('remote_wait', { jobId, waitTimeoutMs: 10000 })).task.jobId, jobId);
    assert.equal(remote.actions().at(-1), 'wait_snapshot');
    assert.equal(remote.actions().includes('maintenance'), false);
    await call('remote_output', { jobId });
    assert.equal('sessionId' in remote.calls.at(-1).request, false);
    const send = remote.call;
    remote.call = (action, ...args) => action === 'output'
      ? { jobId: 'other', stdout: 'private result' } : send(action, ...args);
    await call('remote_output', { jobId }, 'TASK_SCOPE_MISMATCH');
  });
});
