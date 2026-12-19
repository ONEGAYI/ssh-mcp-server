import { it } from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdtemp, readFile, readdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, isAbsolute } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { loadWorkspaceConfig } from '../build/config/workspace.js';
import { TaskService } from '../build/services/task-service.js';

it('workspace MCP advertises guarded file tools without the legacy unguarded upload', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'ssh-mcp-tools-'));
  const client = new Client({ name: 'contract-test', version: '1' });
  try {
    await writeFile(join(directory, 'ssh.json'), JSON.stringify({ offline: { host: '127.0.0.1', port: 1, username: 'test', password: 'must-not-leak' } }));
    await writeFile(join(directory, 'workspace.json'), JSON.stringify({ workspaceId: 'contract', connectionName: 'offline', sshConfigFile: './ssh.json', remoteRoot: '/work', remoteStateDir: '/state' }));
    await client.connect(new StdioClientTransport({ command: process.execPath,
      args: [fileURLToPath(new URL('../build/index.js', import.meta.url)), '--workspace', join(directory, 'workspace.json')], stderr: 'pipe' }));
    const tools = await client.listTools();
    // Always-loaded definitions stay compact; detailed workflows live in remote_help.
    const definitionBytes = Buffer.byteLength(JSON.stringify(tools.tools), 'utf8');
    t.diagnostic(`workspace tool definitions: ${definitionBytes} bytes (16 KiB budget)`);
    assert.ok(definitionBytes <= 16 * 1024, `workspace tool definitions exceed 16 KiB: ${definitionBytes}`);
    const fields = name => Object.keys(tools.tools.find(tool => tool.name === name).inputSchema.properties).sort();
    assert.deepEqual(fields('remote_list'), ['cursor', 'limit', 'path', 'pattern', 'sessionId']);
    assert.deepEqual(fields('remote_find'), ['cursor', 'includeHidden', 'limit', 'path', 'pattern', 'respectGitignore', 'sessionId']);
    assert.deepEqual(fields('remote_search'), ['cursor', 'filePattern', 'includeHidden', 'limit', 'path', 'pattern', 'respectGitignore', 'sessionId']);
    assert.deepEqual(fields('remote_ack'), ['jobId', 'jobIds', 'sessionId']);
    for (const name of ['remote_read', 'remote_edit', 'remote_write', 'remote_upload', 'remote_download', 'remote_pending', 'remote_wait']) {
      assert.ok(tools.tools.some(tool => tool.name === name), name);
    }
    assert.ok(!tools.tools.some(tool => tool.name === 'upload' || tool.name === 'execute_command'));
    // Issue #20 / ADR 0007: move/delete/mkdir/rmdir retired from the tool
    // list; directory management goes through remote shell commands instead.
    for (const retired of ['remote_move', 'remote_delete', 'remote_mkdir', 'remote_rmdir']) {
      assert.ok(!tools.tools.some(tool => tool.name === retired), retired + ' must no longer be advertised');
    }
    const read = tools.tools.find(tool => tool.name === 'remote_read');
    assert.ok(read.inputSchema.properties.metadataOnly, 'remote_read exposes metadataOnly');
    assert.ok(read.inputSchema.properties.expectedVersion, 'remote_read exposes expectedVersion');
    assert.ok(!/16 MiB/.test(read.description), 'remote_read no longer caps file size');
    const edit = tools.tools.find(tool => tool.name === 'remote_edit');
    assert.ok(!(edit.inputSchema.required ?? []).includes('readToken'), 'remote_edit permits implicit credentials');
    assert.match(edit.inputSchema.properties.readToken.description, /Omit.*latest.*file and session/);
    assert.match(edit.description, /Omit readToken.*latest/);
    // Issue #10: whole-file writes take an explicit overwrite bound to the
    // observed version instead of a read credential.
    const write = tools.tools.find(tool => tool.name === 'remote_write');
    assert.ok(write.inputSchema.properties.overwrite, 'remote_write exposes overwrite');
    assert.ok(write.inputSchema.properties.expectedVersion, 'remote_write exposes expectedVersion');
    assert.ok(!('readToken' in write.inputSchema.properties), 'remote_write no longer takes readToken');
    assert.match(write.description, /metadataOnly/);
    const upload = tools.tools.find(tool => tool.name === 'remote_upload');
    assert.ok(upload.inputSchema.properties.overwrite, 'remote_upload exposes overwrite');
    assert.ok(upload.inputSchema.properties.expectedVersion, 'remote_upload exposes expectedVersion');
    assert.ok(!('readToken' in upload.inputSchema.properties), 'remote_upload no longer takes readToken');
    const pending = await client.callTool({ name: 'remote_pending', arguments: { sessionId: 'new-session' } });
    assert.equal(pending.isError, undefined);
    assert.doesNotMatch(JSON.stringify(pending), /must-not-leak/);
  } finally {
    await client.close();
    const child = relative(tmpdir(), directory);
    assert.ok(child && !isAbsolute(child) && !child.startsWith('..'));
    await rm(directory, { recursive: true, force: true });
  }
});

it('workspace search and find use the current profile budgets without adding MCP arguments', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ssh-mcp-discovery-budget-'));
  const client = new Client({ name: 'contract-test', version: '1' });
  try {
    const profile = { workspaceId: 'discovery-budget', connectionName: 'offline',
      sshConfigFile: './ssh.json', remoteRoot: '/work', remoteStateDir: '/state', localStateDir: './state' };
    const profilePath = join(directory, 'workspace.json');
    const sshPath = join(directory, 'ssh.json');
    const ssh = { offline: { host: '127.0.0.1', port: 1, username: 'fixture', password: 'fixture-only' } };
    await writeFile(sshPath, JSON.stringify(ssh));
    await writeFile(profilePath, JSON.stringify(profile));
    const preload = join(directory, 'preload.mjs');
    const remoteUrl = new URL('../build/services/remote-agent-client.js', import.meta.url).href;
    await writeFile(preload, `import { RemoteAgentClient } from ${JSON.stringify(remoteUrl)};
RemoteAgentClient.prototype.call = async (action, request, options) => ({ action, request, options });`);
    const connect = client => client.connect(new StdioClientTransport({ command: process.execPath,
      args: ['--import', pathToFileURL(preload).href, fileURLToPath(new URL('../build/index.js', import.meta.url)), '--workspace', profilePath], stderr: 'pipe' }));
    const call = (name, active = client) => active.callTool({ name, arguments: { sessionId: 'owner', pattern: 'needle' } });
    const read = result => {
      assert.equal(result.isError, undefined, result.content[0].text);
      return JSON.parse(result.content[0].text);
    };
    await connect(client);

    const defaults = read(await call('remote_search'));
    assert.equal(defaults.request.scanBudgetBytes, 536870912);
    assert.equal(defaults.request.scanBudgetMs, 10000);
    assert.equal(defaults.options, undefined);

    profile.policy = { search: { scanBudgetBytes: 1048576, timeBudgetMs: 32123 } };
    await writeFile(profilePath, JSON.stringify(profile));
    for (const [tool, action] of [['remote_search', 'file_search'], ['remote_find', 'file_find']]) {
      const result = read(await call(tool));
      assert.equal(result.action, action);
      assert.equal(result.request.scanBudgetBytes, 1048576);
      assert.equal(result.request.scanBudgetMs, 32123);
      assert.equal(result.options.timeoutMs, 47123);
    }
    const list = read(await call('remote_list'));
    assert.equal(list.request.scanBudgetMs, undefined);
    assert.equal(list.options, undefined);

    // An explicit SSH timeout stays an upper bound, even for a longer scan.
    ssh.offline.commandTimeoutMs = 30000;
    await writeFile(sshPath, JSON.stringify(ssh));
    const capped = new Client({ name: 'capped-contract-test', version: '1' });
    try {
      await connect(capped);
      const result = read(await call('remote_search', capped));
      assert.equal(result.request.scanBudgetMs, 32123);
      assert.equal(result.options, undefined);
    } finally { await capped.close(); }

    // Older profiles could store a positive value outside the helper range.
    // Report it on discovery rather than invalidating the whole binding.
    profile.policy.search.scanBudgetBytes = 1024;
    await writeFile(profilePath, JSON.stringify(profile));
    const invalidBytes = await call('remote_find');
    assert.equal(invalidBytes.isError, true);
    assert.match(invalidBytes.content[0].text, /INVALID_CONFIG.*policy\.search\.scanBudgetBytes/);
    profile.policy.search = { timeBudgetMs: 60001 };
    await writeFile(profilePath, JSON.stringify(profile));
    const invalidTime = await call('remote_search');
    assert.equal(invalidTime.isError, true);
    assert.match(invalidTime.content[0].text, /INVALID_CONFIG.*policy\.search\.timeBudgetMs/);
    assert.equal(read(await call('remote_list')).action, 'file_list');
  } finally {
    await client.close();
    const child = relative(tmpdir(), directory);
    assert.ok(child && !isAbsolute(child) && !child.startsWith('..'));
    await rm(directory, { recursive: true, force: true });
  }
});

async function ackFixture(t, jobs, { foreign = [], preloadSetup = '', beforeExchange = '' } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'ssh-mcp-ack-'));
  const client = new Client({ name: 'contract-test', version: '1' });
  t.after(async () => {
    await client.close();
    const child = relative(tmpdir(), directory);
    assert.ok(child && !isAbsolute(child) && !child.startsWith('..'));
    await rm(directory, { recursive: true, force: true });
  });
  const profile = join(directory, 'workspace.json');
  await writeFile(join(directory, 'ssh.json'), JSON.stringify({ offline: { host: '127.0.0.1', port: 1, username: 'test', password: 'fixture-only' } }));
  await writeFile(profile, JSON.stringify({ workspaceId: 'ack-contract', connectionName: 'offline',
    sshConfigFile: './ssh.json', remoteRoot: '/work', remoteStateDir: '/state', localStateDir: './state' }));
  const config = await loadWorkspaceConfig(profile);
  const tasks = new TaskService({
    async call(action, request) {
      if (action === 'task_register') return { jobId: request.command };
      assert.equal(action, 'task_start');
    },
  }, config.localStateDir, config.identity);
  for (const id of jobs) await tasks.start({ sessionId: 'owner', command: id, cwd: '/work' });
  for (const id of foreign) await tasks.start({ sessionId: 'other', command: id, cwd: '/work' });

  const preload = join(directory, 'preload.mjs');
  const remoteUrl = new URL('../build/services/remote-agent-client.js', import.meta.url).href;
  await writeFile(preload, `import { RemoteAgentClient } from ${JSON.stringify(remoteUrl)};
const directory = ${JSON.stringify(directory)};
${preloadSetup}
RemoteAgentClient.prototype.call = async function (action, { jobId, jobIds }, options) {
  options?.beforeSend?.();
  ${beforeExchange}
  if (action === 'ack_batch') return jobIds.map(id => id === 'running'
    ? { jobId: id, error: { code: 'TASK_NOT_FINISHED', message: 'Not terminal' } }
    : { jobId: id, task: { jobId: id, state: 'exited', completedAt: 123 } });
  if (action === 'maintenance') return {};
  if (action === 'status') return { jobId, state: jobId === 'running' ? 'running' : 'exited', completedAt: Date.now() / 1000 };
  if (action === 'ack') return { jobId, acknowledged: true };
  throw new Error('Unexpected SSH action: ' + action);
};`);
  await client.connect(new StdioClientTransport({ command: process.execPath,
    args: ['--import', pathToFileURL(preload).href, fileURLToPath(new URL('../build/index.js', import.meta.url)), '--workspace', profile], stderr: 'pipe' }));

  const call = (name, args, sessionId = 'owner', options) =>
    client.callTool({ name, arguments: { sessionId, ...args } }, undefined, options);
  const read = result => JSON.parse(result.content[0].text);
  const pending = async (sessionId) =>
    read(await call('remote_pending', {}, sessionId)).tasks.map(task => task.jobId).sort();
  return { directory, client, call, read, pending };
}

it('remote_wait observes a completed task with large logs in one metadata request', async t => {
  const { directory, call, read } = await ackFixture(t, ['done'], {
    preloadSetup: `
import { appendFile } from 'node:fs/promises';
import { join } from 'node:path';
`,
    beforeExchange: `
if (action !== 'maintenance') await appendFile(join(directory, 'calls'), action + '\\n');
const task = { jobId, state: 'exited', exitCode: 7, completedAt: 123 };
if (action === 'wait_snapshot') return { task, stdoutOffset: 1048576, stderrOffset: 6 };
if (action === 'status') return task;
if (action === 'output') {
  const { stdoutOffset, stderrOffset, maxBytes, tail } = arguments[1];
  const chunk = (offset, size) => {
    const start = tail ? Math.max(0, size - maxBytes) : offset;
    const nextOffset = Math.min(size, start + maxBytes);
    return { nextOffset, hasMore: nextOffset < size, data: Buffer.alloc(nextOffset - start).toString('base64') };
  };
  return { jobId, state: 'exited', terminal: true, stdout: chunk(stdoutOffset, 1048576), stderr: chunk(stderrOffset, 6) };
}
`,
  });
  const result = read(await call('remote_wait', { jobId: 'done' }));
  assert.equal(result.timedOut, false);
  assert.equal(result.task.exitCode, 7);
  assert.ok(result.task.eventId);
  assert.equal(result.stdoutOffset, 1048576);
  assert.equal(result.stderrOffset, 6);
  assert.equal(await readFile(join(directory, 'calls'), 'utf8'), 'wait_snapshot\n');
});

it('remote_wait keeps the last observed offsets on timeout and distinguishes unknown workers', async t => {
  const { call, read } = await ackFixture(t, ['running', 'unknown'], {
    beforeExchange: `
if (action === 'wait_snapshot') return {
  task: { jobId, state: jobId, reason: jobId === 'unknown' ? 'WORKER_UNAVAILABLE' : undefined },
  stdoutOffset: 1048576, stderrOffset: 5,
};
`,
  });
  const running = read(await call('remote_wait', { jobId: 'running', waitTimeoutMs: 200 }));
  assert.equal(running.timedOut, true);
  assert.equal(running.task.state, 'running');
  assert.deepEqual([running.stdoutOffset, running.stderrOffset], [1048576, 5]);
  const unknown = read(await call('remote_wait', { jobId: 'unknown' }));
  assert.equal(unknown.timedOut, false);
  assert.equal(unknown.task.reason, 'WORKER_UNAVAILABLE');
});

it('remote_wait cancellation interrupts a blocked poll without cancelling the task', async t => {
  const taskUrl = new URL('../build/services/task-service.js', import.meta.url).href;
  const { directory, call, pending } = await ackFixture(t, ['running'], {
    preloadSetup: `
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { TaskService } from ${JSON.stringify(taskUrl)};
const wait = TaskService.prototype.wait;
TaskService.prototype.wait = async function (...args) {
  try { return await wait.apply(this, args); }
  finally { await writeFile(join(directory, 'wait-finished'), ''); }
};
`,
    beforeExchange: `
if (action === 'wait_snapshot' || action === 'output') {
  await writeFile(join(directory, 'poll-started'), '');
  await new Promise(() => {});
}
if (action === 'cancel') await writeFile(join(directory, 'cancelled-task'), '');
`,
  });
  const exists = name => access(join(directory, name)).then(() => true, () => false);
  const controller = new AbortController();
  const cancelled = assert.rejects(call('remote_wait', { jobId: 'running', waitTimeoutMs: 10000 },
    'owner', { signal: controller.signal, timeout: 5000 }), /stop observation/);
  await waitForAckTest(() => exists('poll-started'));
  controller.abort(new Error('stop observation'));
  await cancelled;
  await waitForAckTest(() => exists('wait-finished'));
  assert.equal(await exists('cancelled-task'), false);
  assert.deepEqual(await pending(), ['running']);
});

it('remote_ack confirms a batch independently without changing the single-task contract', async t => {
  const { call, read, pending } = await ackFixture(t, ['done-a', 'running', 'done-b', 'single'], { foreign: ['foreign'] });
  const acknowledgement = await call('remote_ack', { jobIds: ['done-a', 'running', 'foreign', 'done-b', 'done-a'] });
  assert.equal(acknowledgement.isError, undefined, acknowledgement.content[0].text);
  const { acknowledged, failed, unattempted } = read(acknowledgement);
  assert.deepEqual(acknowledged, ['done-a', 'done-b']);
  assert.deepEqual(failed.map(({ jobId, code }) => [jobId, code]),
    [['running', 'TASK_NOT_FINISHED'], ['foreign', 'TASK_SCOPE_MISMATCH']]);
  assert.deepEqual(unattempted, []);

  for (const args of [{}, { jobId: 'single', jobIds: ['single'] }, { jobIds: [] }, { jobIds: Array(51).fill('single') }]) {
    const invalid = await call('remote_ack', args);
    assert.equal(invalid.isError, true, invalid.content[0].text);
    assert.match(invalid.content[0].text, /Input validation error/);
  }
  assert.deepEqual(await pending(), ['running', 'single']);
  assert.deepEqual(await pending('other'), ['foreign']);
  assert.deepEqual(read(await call('remote_ack', { jobId: 'single' })), { acknowledged: true, jobId: 'single' });
  assert.deepEqual(await pending(), ['running']);
});

it('remote_ack sends one exchange each for 10 and 50 tasks despite 79 pending, without maintenance', async t => {
  const ids = Array.from({ length: 79 }, (_, i) => 'job-' + i);
  const { directory, call, read, pending } = await ackFixture(t, ids, {
    preloadSetup: `
import { appendFile } from 'node:fs/promises';
import { join } from 'node:path';
`,
    beforeExchange: `
await appendFile(join(directory, 'actions'), JSON.stringify({ action, jobIds }) + '\\n');
`,
  });
  const batches = [ids.slice(0, 10), ids.slice(10, 60)];
  for (const jobIds of batches) {
    const response = await call('remote_ack', { jobIds: jobIds.length === 10 ? [...jobIds, jobIds[0]] : jobIds });
    assert.deepEqual(read(response), { acknowledged: jobIds, failed: [], unattempted: [] });
  }
  assert.deepEqual((await readFile(join(directory, 'actions'), 'utf8')).trim().split('\n').map(JSON.parse),
    batches.map(jobIds => ({ action: 'ack_batch', jobIds })));
  assert.deepEqual(await pending(), ids.slice(60));
});

it('remote_ack does not confirm mismatched receipts or non-terminal states', async t => {
  const { call, read, pending } = await ackFixture(t, ['bad', 'busy', 'done'], {
    beforeExchange: `
if (action === 'ack_batch') return [
  { jobId: 'bad', task: {jobId: 'other', state: 'exited', completedAt: 123} },
  { jobId: 'busy', task: {jobId: 'busy', state: 'running'} },
  { jobId: 'done', task: {jobId: 'done', state: 'exited', completedAt: 123} },
];
`,
  });
  const result = read(await call('remote_ack', { jobIds: ['bad', 'busy', 'done'] }));
  assert.deepEqual(result.acknowledged, ['done']);
  assert.deepEqual(result.failed.map(f => f.jobId), ['bad', 'busy']);
  assert.deepEqual(await pending(), ['bad', 'busy']);
});

// Trigger the production 25-second deadline deterministically.
const ackDeadlineSetup = `
const deadline = new AbortController();
const realTimeout = AbortSignal.timeout;
AbortSignal.timeout = ms => ms === 25_000 ? deadline.signal : realTimeout(ms);
`;

it('remote_ack deadline keeps scope failures and marks only the dispatched batch unknown', async t => {
  const { call, read, pending } = await ackFixture(t, ['one', 'two'], {
    foreign: ['foreign'], preloadSetup: ackDeadlineSetup,
    beforeExchange: `
if (action === 'ack_batch' && jobIds.join(',') === 'one,two') {
  deadline.abort();
  await new Promise(() => {});
}
`,
  });
  const response = await call('remote_ack', { jobIds: ['one', 'foreign', 'two'] }, 'owner', { timeout: 2000 });
  assert.equal(response.isError, undefined, response.content[0].text);
  const { acknowledged, failed, unattempted } = read(response);
  assert.deepEqual(acknowledged, []);
  assert.deepEqual(failed.map(({ jobId, code }) => [jobId, code]), [
    ['one', 'ACK_OUTCOME_UNKNOWN'], ['foreign', 'TASK_SCOPE_MISMATCH'], ['two', 'ACK_OUTCOME_UNKNOWN'],
  ]);
  assert.deepEqual(unattempted, []);
  assert.deepEqual(await pending(), ['one', 'two']);
});

it('remote_ack stops before dispatch if the budget expires during local ownership checks', async t => {
  const taskUrl = new URL('../build/services/task-service.js', import.meta.url).href;
  const { call, read, pending } = await ackFixture(t, ['later'], {
    preloadSetup: ackDeadlineSetup + `
import { TaskService } from ${JSON.stringify(taskUrl)};
const record = TaskService.prototype.record;
TaskService.prototype.record = async function (id) {
  const result = await record.call(this, id);
  deadline.abort();
  return result;
};
`,
  });
  const response = await call('remote_ack', { jobIds: ['later'] }, 'owner', { timeout: 2000 });
  assert.equal(response.isError, undefined, response.content[0].text);
  assert.deepEqual(read(response), { acknowledged: [], failed: [], unattempted: ['later'] });
  assert.deepEqual(await pending(), ['later']);
});

async function waitForAckTest(check) {
  for (let i = 0; i < 200; ++i) {
    if (await check()) return;
    await delay(10);
  }
  assert.fail('Timed out waiting for the acknowledgement fixture');
}

it('remote_ack cancellation returns promptly and persists late receipts for the dispatched batch', async t => {
  const mcpUrl = import.meta.resolve('@modelcontextprotocol/sdk/server/mcp.js');
  const { directory, client, call, pending } = await ackFixture(t, ['slow', 'later'], {
    preloadSetup: `
import { access, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { McpServer } from ${JSON.stringify(mcpUrl)};
const registerTool = McpServer.prototype.registerTool;
McpServer.prototype.registerTool = function (name, config, handler) {
  return registerTool.call(this, name, config, name !== 'remote_ack' ? handler : async (...args) => {
    try { return await handler(...args); }
    finally { await writeFile(join(directory, 'handler-finished'), ''); }
  });
};
`,
    beforeExchange: `
if (action === 'ack_batch') {
  await writeFile(join(directory, 'ack-started'), '');
  while (!await access(join(directory, 'release')).then(() => true, () => false)) await delay(5);
}
`,
  });
  const exists = name => access(join(directory, name)).then(() => true, () => false);
  const controller = new AbortController();
  const cancelled = assert.rejects(call('remote_ack', { jobIds: ['slow', 'later'] },
    'owner', { signal: controller.signal, timeout: 5000 }), /cancel batch on purpose/);
  await waitForAckTest(() => exists('ack-started'));
  controller.abort(new Error('cancel batch on purpose'));
  await cancelled;
  await client.ping(); // The server has received the preceding cancellation notification.
  await waitForAckTest(() => exists('handler-finished'));
  await writeFile(join(directory, 'release'), '');
  await waitForAckTest(async () => (await pending()).length === 0);
});

it('workspace MCP storage report keeps the local end and marks an unreachable remote unknown (issue #19)', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ssh-mcp-storage-'));
  const client = new Client({ name: 'contract-test', version: '1' });
  try {
    // port 1 on loopback: connection refused, a real unreachable remote end.
    await writeFile(join(directory, 'ssh.json'), JSON.stringify({ offline: { host: '127.0.0.1', port: 1, username: 'test', password: 'must-not-leak' } }));
    await writeFile(join(directory, 'workspace.json'), JSON.stringify({ workspaceId: 'storage-contract', connectionName: 'offline', sshConfigFile: './ssh.json', remoteRoot: '/work', remoteStateDir: '/state', localStateDir: './state' }));
    await client.connect(new StdioClientTransport({ command: process.execPath,
      args: [fileURLToPath(new URL('../build/index.js', import.meta.url)), '--workspace', join(directory, 'workspace.json')], stderr: 'pipe' }));
    const tools = await client.listTools();
    const workspace = tools.tools.find(tool => tool.name === 'remote_workspace');
    assert.ok(workspace.inputSchema.properties.includeStorage, 'remote_workspace exposes includeStorage');
    const report = await client.callTool({ name: 'remote_workspace', arguments: { sessionId: 'contract-session', includeStorage: true } });
    assert.equal(report.isError, undefined, report.content?.[0]?.text);
    const data = JSON.parse(report.content[0].text);
    assert.equal(typeof data.storage.local.usedBytes, 'number');
    assert.equal(typeof data.storage.local.limitBytes, 'number');
    assert.equal(data.storage.local.usedBytes,
      data.storage.local.stateBytes + data.storage.local.tempBytes + data.storage.local.reservedBytes);
    assert.equal(data.storage.remote.status, 'unknown');
    for (const field of ['usedBytes', 'limitBytes', 'stateBytes', 'tempBytes', 'reservedBytes']) {
      assert.equal(field in data.storage.remote, false, `${field} must not appear on an unknown end`);
    }
    assert.ok(!JSON.stringify(data).includes('must-not-leak'));
    assert.ok(Buffer.byteLength(JSON.stringify(data), 'utf8') <= 4096, 'the report stays within the 4 KiB budget');
  } finally {
    await client.close();
    const child = relative(tmpdir(), directory);
    assert.ok(child && !isAbsolute(child) && !child.startsWith('..'));
    await rm(directory, { recursive: true, force: true });
  }
});

it('workspace MCP serves the full usage guide through remote_help with zero remote interaction (issue #30)', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ssh-mcp-help-'));
  const client = new Client({ name: 'contract-test', version: '1' });
  try {
    // port 1 on loopback: connection refused; the guide must still be served.
    await writeFile(join(directory, 'ssh.json'), JSON.stringify({ offline: { host: '127.0.0.1', port: 1, username: 'test', password: 'must-not-leak' } }));
    await writeFile(join(directory, 'workspace.json'), JSON.stringify({ workspaceId: 'help-contract', connectionName: 'offline', sshConfigFile: './ssh.json', remoteRoot: '/work', remoteStateDir: '/state', localStateDir: './state' }));
    await client.connect(new StdioClientTransport({ command: process.execPath,
      args: [fileURLToPath(new URL('../build/index.js', import.meta.url)), '--workspace', join(directory, 'workspace.json')], stderr: 'pipe' }));
    assert.match(client.getInstructions(), /remote_help/, 'server instructions point agents to remote_help');
    const tools = await client.listTools();
    const help = tools.tools.find(tool => tool.name === 'remote_help');
    assert.ok(help, 'remote_help is advertised');
    assert.deepEqual(Object.keys(help.inputSchema.properties ?? {}), [], 'remote_help takes no parameters');
    assert.deepEqual(help.inputSchema.required ?? [], [], 'remote_help requires nothing');
    const result = await client.callTool({ name: 'remote_help', arguments: {} });
    assert.equal(result.isError, undefined, result.content?.[0]?.text);
    const data = JSON.parse(result.content[0].text);
    assert.equal(typeof data.guide, 'string');
    assert.match(data.guide, /省略 readToken.*当前会话.*文件.*最新/);
    assert.match(data.guide, /Codex/, 'shared guide covers the Codex host workflow');
    assert.match(data.guide, /remote_bash/, 'legacy guide defers to plugin remote_bash when available');
    assert.match(data.guide, /共享等待服务/, 'legacy guide explains the shared wait service');
    for (const name of ['remote_upload', 'remote_download']) {
      assert.match(tools.tools.find(tool => tool.name === name).description, /Codex/, `${name} describes the current-host waiting workflow`);
    }
    assert.ok(data.guide.length > 200, 'the full guide is served, not a stub');
    for (const keyword of ['remote_workspace', 'remote_read', 'sessionId', '后台', 'wait', 'remote_ack', 'jobIds']) {
      assert.ok(data.guide.includes(keyword), `guide covers ${keyword}`);
    }
    assert.ok(data.guide.includes('你正在通过 SSH 远端绑定'), 'the guide addresses the agent directly');
    assert.ok(!data.guide.includes('本目录可配置'), 'the guide does not speak about the directory in document voice');
    assert.ok(!JSON.stringify(data).includes('must-not-leak'));
    assert.ok(!('storage' in data) && !('status' in data), 'the guide carries no remote-end state');
    // A real maintenance round writes maintenance.json before anything can fail
    // (review R3), so its absence proves remote_help triggered no round.
    const stateRoot = join(directory, 'state');
    const identities = await readdir(stateRoot, { withFileTypes: true }).catch(() => []);
    for (const entry of identities) {
      if (!entry.isDirectory()) continue;
      const stamped = await access(join(stateRoot, entry.name, 'maintenance.json')).then(() => true, () => false);
      assert.equal(stamped, false, 'remote_help must not trigger a maintenance round');
    }
  } finally {
    await client.close();
    const child = relative(tmpdir(), directory);
    assert.ok(child && !isAbsolute(child) && !child.startsWith('..'));
    await rm(directory, { recursive: true, force: true });
  }
});
