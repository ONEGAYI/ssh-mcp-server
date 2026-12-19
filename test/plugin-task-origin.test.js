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
import { readCompletionEvents } from '../build/services/wait-service-events.js';
import { fakeRemote, observationOptions, parseToolResult, runtimeFactory, startLocalTask, taskFakePreload, waitUntil, withRoot, writeWorkspace }
  from './fixtures/wait-service-observation.mjs';

async function fixture(t, run) {
  await withRoot('plugin-task', async ({ root, clients }) => {
    const stateDir = join(root, 'service');
    const home = join(root, 'home');
    await mkdir(home);
    const previous = { CODEX_HOME: process.env.CODEX_HOME, SSH_MCP_SERVICE_STATE_DIR: process.env.SSH_MCP_SERVICE_STATE_DIR };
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
    t.mock.method(RemoteAgentClient.prototype, 'call', (...args) => remote.call(...args));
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

it('candidate remote_bash writes the trusted host to both task and inbox without sending it to SSH', async t => {
  await fixture(t, async ({ connect, record, remote, stateDir }) => {
    for (const host of ['codex', 'zcode']) {
      const call = await connect(host);
      const { jobId, registration, message } = await start(call);
      assert.equal(registration.status, 'recorded');
      assert.equal(registration.service.status, 'unavailable');
      assert.match(message, /remote_pending/);
      assert.doesNotMatch(message, /wakes/);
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
    assert.deepEqual(remote.calls.filter(x => x.action === 'ack_batch').map(x => x.request.jobIds), [[a, c]]);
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
    assert.match(error.message, /remote_wait/);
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
      assert.equal(task.eventId, event.eventId);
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
    assert.deepEqual(remote.calls.filter(x => x.action === 'ack_batch').map(x => x.request.jobIds), [[second, fresh]]);
    assert.deepEqual(ids(await zcode('remote_pending')), []);
  });
});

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
