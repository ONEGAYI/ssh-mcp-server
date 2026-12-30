import { it } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, relative, isAbsolute } from 'node:path';
import { tmpdir } from 'node:os';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { registerPluginWorkspaceTools } from '../build/core/plugin-workspace-server.js';
import { discoverWorkspaceBindings } from '../build/services/plugin-bindings.js';
import { taskOriginFor } from '../build/services/task-origin.js';
import { SSHConnectionManager } from '../build/services/ssh-connection-manager.js';
import { MaintenanceService } from '../build/services/maintenance.js';
import { loadWorkspaceConfig } from '../build/config/workspace.js';

const profile = '.ssh-mcp-workspace.dev.json';
async function project(base, name, timeBudgetMs = 2000) {
  const root = join(base, name);
  await mkdir(root, { recursive: true });
  await writeFile(join(root, 'ssh.json'), JSON.stringify({
    same: { host: '127.0.0.1', port: 1, username: 'fixture', password: 'offline' },
  }));
  await writeFile(join(root, profile), JSON.stringify({
    workspaceId: 'same', connectionName: 'same', sshConfigFile: './ssh.json',
    remoteRoot: '/project', remoteStateDir: '/state', localStateDir: './state',
    clients: ['zcode', 'codex'], codexIntegration: 'plugin', policy: { search: { timeBudgetMs } },
  }));
  return root;
}

// Exercise real SDK dispatch, discovery, config and helper framing. Only the
// host's verified request and the SSH transport are provided by the fixture.
async function fixture(t, exchange = async (_action, request, manager) => ({ ...request, manager }), install) {
  const base = await mkdtemp(join(tmpdir(), 'plugin-files-'));
  const tools = [];
  const managers = new Map();
  const closed = new Set();
  const closeCounts = new Map();
  t.after(async () => {
    for (const handle of tools) await handle.close();
    const child = relative(tmpdir(), base);
    assert.ok(child && !isAbsolute(child) && !child.startsWith('..'));
    await rm(base, { recursive: true, force: true, maxRetries: 5 });
  });
  const disconnect = SSHConnectionManager.prototype.disconnect;
  t.mock.method(SSHConnectionManager.prototype, 'disconnect', function () {
    if (managers.has(this)) {
      const id = managers.get(this);
      closed.add(id);
      closeCounts.set(id, (closeCounts.get(id) ?? 0) + 1);
    }
    return disconnect.call(this);
  });
  t.mock.method(SSHConnectionManager.prototype, 'executeInputCommand', async function (cmd, input) {
    if (!managers.has(this)) managers.set(this, managers.size + 1);
    if (cmd.includes(' -c ')) {
      await install?.();
      return { exitCode: 0, stdout: 'installed' };
    }
    const action = /'([a-z_]+)'$/.exec(cmd)[1];
    const result = action === 'maintenance' ? {} : await exchange(action, JSON.parse(input), managers.get(this));
    if (result.stdout?.startsWith('SSH_MCP_V1 ')) return result;
    const stdout = 'SSH_MCP_V1 ' + Buffer.from(JSON.stringify({ ok: true, result })).toString('base64');
    return { exitCode: 0, stdout };
  });
  async function connect(host, home = base) {
    const server = new McpServer({ name: 'files', version: '1' });
    const client = new Client({ name: 'test', version: '1' });
    const [left, right] = InMemoryTransport.createLinkedPair();
    const registration = registerPluginWorkspaceTools(server, {
      hostSession: true,
      resolveSessionId: (_, extra) => extra._meta.session,
      discoverBindings: extra => discoverWorkspaceBindings(extra._meta.root, host),
      loadBindingConfig: binding => loadWorkspaceConfig(binding.profilePath, host, 'plugin'),
      resolveOrigin: config => taskOriginFor(config, host, home),
    });
    tools.push(client, server, registration);
    await server.connect(left);
    await client.connect(right);
    return async (root, name, args = {}, session = 'shared', options) => {
      const response = await client.callTool({ name, arguments: args, _meta: { root, session } }, undefined, options);
      return JSON.parse(response.content[0].text);
    };
  }
  return { base, connect, managers, closed, closeCounts };
}

for (const host of ['codex', 'zcode']) {
  it(host + ': file tool hints follow the actual path boundary, not the error code or message', async t => {
    const { base, connect } = await fixture(t, async (_, { path }) => {
      const pathBoundary = { '../other': 'remoteRoot', 'private/notes': 'allowedRemotePaths' }[path];
      const error = { code: 'PATH_NOT_ALLOWED', message: 'Denied', pathBoundary };
      const stdout = 'SSH_MCP_V1 ' + Buffer.from(JSON.stringify({ ok: false, error })).toString('base64');
      return { exitCode: 0, stdout };
    });
    const root = await project(base, host);
    const call = await connect(host);
    const denied = await call(root, 'remote_write', { path: '../other', text: 'x' });
    assert.equal(denied.code, 'PATH_NOT_ALLOWED');
    assert.equal(denied.retriable, false);
    assert.equal(denied.directoryScope, 'restricted');
    assert.match(denied.hint, /用户明确同意/);
    assert.match(denied.hint, /remote_setup.*directoryScope.*unrestricted/);
    assert.match(denied.hint, /不.*Shell.*绕过/i);
    assert.ok(denied.hint.length < 100);
    const blocked = await call(root, 'remote_read', { path: 'private/notes' });
    assert.match(blocked.hint, /allowedRemotePaths/);
    assert.doesNotMatch(blocked.hint, /unrestricted|remote_setup/);
    assert.equal(blocked.directoryScope, undefined);
    const git = await call(root, 'remote_find', { path: '.git', pattern: '*' });
    assert.deepEqual(git, { code: 'PATH_NOT_ALLOWED', message: 'Denied', retriable: false });
  });
}

it('workspace failures identify helper setup without exposing remote diagnostics', async t => {
  const { base, connect } = await fixture(t);
  const root = await project(base, 'install');
  t.mock.method(SSHConnectionManager.prototype, 'executeInputCommand', async () =>
    ({ exitCode: 1, stdout: '', stderr: 'untrusted diagnostic' }));
  for (const host of ['codex', 'zcode']) {
    const fault = await (await connect(host))(root, 'remote_workspace');
    assert.equal(fault.code, 'HELPER_INSTALL_FAILED');
    assert.match(fault.message, /pythonPath.*remoteStateDir/);
    assert.doesNotMatch(fault.message, /untrusted/);
  }
});

it('oversized helper replies require checking writes, not replaying them', async t => {
  const { base, connect } = await fixture(t, async () => {
    throw Object.assign(new Error('Output limit'), { code: 'OUTPUT_LIMIT_EXCEEDED', retriable: false });
  });
  const root = await project(base, 'overflow');
  for (const host of ['codex', 'zcode']) {
    const call = await connect(host);
    for (const [name, args] of [
      ['remote_write', { path: 'a', text: 'x' }],
      ['remote_edit', { path: 'a', edits: [{ oldText: 'a', newText: 'b' }] }],
    ]) {
      const error = await call(root, name, args);
      assert.equal(error.code, 'OUTPUT_LIMIT_EXCEEDED');
      assert.equal(error.retriable, false);
      assert.match(error.hint, /maxOutputBytes.*remote_read.*do not replay/i);
    }
    const read = await call(root, 'remote_read', { path: 'a' });
    assert.match(read.hint, /maxBytes/);
    assert.doesNotMatch(read.hint, /replay/);
  }
});

it('lost file replies distinguish mutations from reads and keep the transport code', async t => {
  const { base, connect } = await fixture(t, async () => {
    throw Object.assign(new Error('SSH exchange lost'), { code: 'SSH_CONNECTION_FAILED', retriable: true });
  });
  const root = await project(base, 'lost');
  for (const host of ['codex', 'zcode']) {
    const call = await connect(host);
    for (const [name, args] of [
      ['remote_write', { path: 'a', text: 'x' }],
      ['remote_edit', { path: 'a', edits: [{ oldText: 'a', newText: 'b' }] }],
    ]) {
      const response = await call(root, name, args);
      assert.equal(response.code, 'SSH_CONNECTION_FAILED');
      assert.match(response.hint, /remote_read.*do not replay/i);
    }
    const check = await call(root, 'remote_workspace');
    assert.match(check.hint, /binding.*SSH/i);
    assert.doesNotMatch(check.hint, /remote_read/);
  }
});

it('file grants and cursors partition identical targets by project, binding, host, home and session', async t => {
  const { base, connect } = await fixture(t);
  const a = await project(base, 'a');
  const b = await project(base, 'b', 4000);
  const codex = await connect('codex');
  const zcode = await connect('zcode');
  const secondHome = await connect('codex', b);
  const read = (call, root, session) => call(root, 'remote_read', { path: 'same.txt' }, session);
  const first = await read(codex, a);
  const [other, again, child, z, home] = await Promise.all([
    read(codex, b), read(codex, a), read(codex, a, 'child'), read(zcode, a), read(secondHome, a),
  ]);
  assert.equal(first.sessionId, again.sessionId);
  assert.notEqual(first.manager, other.manager);
  assert.equal(new Set([first, other, child, z, home].map(r => r.sessionId)).size, 5);
  const file = { path: 'same.txt' };
  const calls = await Promise.all([
    codex(a, 'remote_edit', { ...file, readToken: 'wrong', edits: [{ oldText: 'a', newText: 'b', replace_all: true }] }),
    codex(a, 'remote_edit', { ...file, edits: [{ oldText: 'c', newText: 'd' }] }),
    codex(a, 'remote_write', { ...file, text: 'text', overwrite: true, expectedVersion: 'version' }),
    codex(a, 'remote_list'), codex(a, 'remote_find', { pattern: '*' }),
    codex(a, 'remote_search', { pattern: 'needle' }),
  ]);
  assert.ok(calls.every(r => r.sessionId === first.sessionId && r.directoryScope === 'restricted'));
  assert.equal(calls[0].readToken, 'wrong');
  assert.equal(calls[0].edits[0].replace_all, true);
  assert.equal('readToken' in calls[1], false);
  assert.equal(calls[2].expectedVersion, 'version');
  assert.equal(calls[5].scanBudgetMs, 2000);
  assert.equal((await codex(b, 'remote_search', { pattern: 'needle' })).scanBudgetMs, 4000);
  assert.equal((await codex(a, 'remote_workspace')).sessionId, 'shared');
  const restart = await connect('codex');
  assert.equal((await read(restart, a)).sessionId, first.sessionId);
  await copyFile(join(a, profile), join(a, '.ssh-mcp-workspace.second.json'));
  const sibling = await codex(a, 'remote_read', { ...file, binding: 'second' });
  assert.ok(sibling.sessionId);
  assert.notEqual(sibling.sessionId, first.sessionId);
});

it('retires a refreshed generation as soon as its last call finishes, independently of other active projects', async t => {
  // Keep this idle-cache test independent of background maintenance I/O.
  t.mock.method(MaintenanceService.prototype, 'maybeMaintain', async () => ({}));
  const slow = new Map(['holdA', 'holdB'].map(key => [key, { start: Promise.withResolvers(), finish: Promise.withResolvers() }]));
  const { base, connect, closed } = await fixture(t, async (action, request, manager) => {
    const gate = slow.get(request.path);
    if (gate) {
      gate.start.resolve(manager);
      await gate.finish.promise;
    }
    if (request.path === 'offline') throw Object.assign(new Error('offline'), { code: 'SSH_CONNECTION_FAILED' });
    return { manager, budget: request.scanBudgetMs };
  });
  const a = await project(base, 'a'), b = await project(base, 'b');
  const call = await connect('codex');
  const search = (root, path) => call(root, 'remote_search', { path, pattern: 'x' });
  const old = search(a, 'holdA'), other = search(b, 'holdB');
  const [oldId, otherId] = await Promise.all([...slow.values()].map(g => g.start.promise));
  try {
    await project(base, 'a', 5000);
    const fresh = await search(a, '.');
    assert.equal(fresh.budget, 5000);
    assert.notEqual(fresh.manager, oldId);
    assert.ok(!closed.has(oldId));
    slow.get('holdA').finish.resolve();
    assert.deepEqual(await old, { manager: oldId, budget: 2000 });
    assert.ok(closed.has(oldId), 'B must not pin a retired A');
    assert.ok(!closed.has(otherId));
    assert.equal((await search(a, 'offline')).code, 'SSH_CONNECTION_FAILED');
    assert.ok(closed.has(fresh.manager));
    const recovered = await search(a, '.');
    assert.notEqual(recovered.manager, fresh.manager);
    await rm(join(a, profile));
    assert.equal((await search(a, '.')).code, 'WORKSPACE_NOT_CONFIGURED');
    assert.ok(closed.has(recovered.manager));
    await project(base, 'a', 5000);
    assert.notEqual((await search(a, '.')).manager, recovered.manager);
  } finally {
    for (const gate of slow.values()) gate.finish.resolve();
    assert.deepEqual(await other, { manager: otherId, budget: 2000 });
  }
});

it('retains at most eight idle SSH managers and evicts the least recently used project', async t => {
  t.mock.method(MaintenanceService.prototype, 'maybeMaintain', async () => ({}));
  const { base, connect, managers, closed } = await fixture(t);
  const call = await connect('zcode');
  const ids = [];
  for (let i = 0; i < 8; i++) ids.push((await call(await project(base, String(i)), 'remote_workspace')).manager);
  assert.equal((await call(join(base, '0'), 'remote_workspace')).manager, ids[0]);
  await call(await project(base, '8'), 'remote_workspace');
  assert.equal(managers.size - closed.size, 8);
  assert.deepEqual([...closed], [ids[1]]);
});

it('does not reuse a failed generation while its maintenance lease is still held', async t => {
  const finish = Promise.withResolvers();
  const maintenance = t.mock.method(MaintenanceService.prototype, 'maybeMaintain', () => finish.promise);
  const { base, connect, closed, closeCounts } = await fixture(t, async (_, request, manager) => {
    if (request.path === 'offline') throw Object.assign(new Error('offline'), { code: 'SSH_CONNECTION_FAILED' });
    return { manager };
  });
  const a = await project(base, 'refresh');
  const call = await connect('codex');
  const read = path => call(a, 'remote_read', { path });
  const first = await read('before');
  try {
    assert.equal(maintenance.mock.callCount(), 1);
    assert.equal((await read('offline')).code, 'SSH_CONNECTION_FAILED');
    assert.notEqual((await read('after')).manager, first.manager);
    assert.ok(!closed.has(first.manager), 'maintenance still pins the retired generation');
  } finally { finish.resolve(); }
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(closeCounts.get(first.manager), 1);
});

it('cancelling one SDK call during shared installation never dispatches its write or disconnects its peer', async t => {
  t.mock.method(MaintenanceService.prototype, 'maybeMaintain', async () => ({}));
  const started = Promise.withResolvers(), resume = Promise.withResolvers();
  const dispatched = [];
  const { base, connect, closed } = await fixture(t, async (action, request, manager) => {
    dispatched.push(action);
    return { path: request.path, manager };
  }, () => {
    started.resolve();
    return resume.promise;
  });
  const a = await project(base, 'cancel');
  const call = await connect('codex');
  const controller = new AbortController();
  const write = call(a, 'remote_write', { path: 'must-not-write', text: 'a' }, 'A', { signal: controller.signal });
  await started.promise;
  const read = call(a, 'remote_read', { path: 'peer' }, 'B');
  controller.abort();
  await assert.rejects(write, /abort|cancel/i);
  resume.resolve();
  const peer = await read;
  assert.equal(peer.path, 'peer');
  assert.ok(!closed.has(peer.manager));
  assert.deepEqual(dispatched, ['file_read']);
});

// Use the real POSIX executor with a private Linux temp directory, never SSH.
// Windows opt-in: SSH_MCP_TEST_WSL_FILES=1 node --test test/plugin-files.test.js
const windows = process.platform === 'win32';
function linux(command, args, input = '') {
  return new Promise((resolve, reject) => {
    const proc = execFile(windows ? 'wsl.exe' : command, windows ? ['--exec', command, ...args] : args,
      { cwd: fileURLToPath(new URL('..', import.meta.url)), windowsHide: true, timeout: 20000 },
      (err, stdout) => err ? reject(err) : resolve(stdout.trim()));
    proc.stdin.end(input);
  });
}

it('interleaved SDK tools enforce real Python read ranges, conflicts, cursors and disjoint edit replay', {
  skip: process.platform !== 'linux' && !(windows && process.env.SSH_MCP_TEST_WSL_FILES === '1'),
}, async t => {
  const root = await linux('mktemp', ['-d', '/tmp/ssh-mcp-files-XXXXXXXX']);
  assert.match(root, /^\/tmp\/ssh-mcp-files-[a-zA-Z0-9]{8}$/);
  t.after(() => linux('rm', ['-rf', '--', root]));
  const work = root + '/project';
  await linux('mkdir', [work]);
  const { base, connect } = await fixture(t, async (action, request) => {
    const stdout = await linux('python3', ['-B', 'remote/agent.py', '--root', root + '/state', action],
      JSON.stringify({ ...request, workspaceRoot: root + request.workspaceRoot }));
    return { exitCode: 0, stdout };
  });
  const a = await project(base, 'a'), b = await project(base, 'b');
  const call = await connect('codex'), zcode = await connect('zcode');
  assert.equal((await call(a, 'remote_workspace')).remoteRoot, work);
  const file = { path: 'same.txt' };
  const text = 'alpha needle\nbeta needle\ngamma\n';
  await call(a, 'remote_write', { ...file, create: true, text });
  await call(b, 'remote_write', { path: 'second.txt', create: true, text: 'second' });
  const [first, other] = await Promise.all([
    call(a, 'remote_read', { ...file, fromLine: 1, toLine: 1 }),
    call(b, 'remote_read', { ...file, fromLine: 2, toLine: 2 }),
  ]);
  assert.equal(first.text, 'alpha needle\n');
  assert.equal(other.text, 'beta needle\n');
  assert.notEqual(first.readToken, other.readToken);
  const edit = { ...file, edits: [{ oldText: 'needle', newText: 'X', replace_all: true }] };
  assert.equal((await call(a, 'remote_edit', { ...edit, readToken: 'bad' })).code, 'READ_REQUIRED');
  assert.equal((await call(b, 'remote_edit', { ...edit, readToken: first.readToken })).code, 'READ_SCOPE_MISMATCH');
  assert.equal((await zcode(a, 'remote_edit', { ...edit, readToken: first.readToken })).code, 'READ_SCOPE_MISMATCH');
  assert.equal((await call(a, 'remote_edit', edit, 'child')).code, 'READ_REQUIRED');
  assert.equal((await call(a, 'remote_read', { path: '../outside' })).code, 'PATH_NOT_ALLOWED');
  for (const invoke of [call, zcode]) {
    const denied = await invoke(a, 'remote_write', { path: root + '/outside.txt', text: 'x' });
    assert.equal(denied.code, 'PATH_NOT_ALLOWED');
    assert.equal(denied.directoryScope, 'restricted');
    assert.match(denied.hint, /remote_setup.*unrestricted/);
    for (const [tool, args, code, action] of [
      ['remote_read', { path: '.' }, 'UNSUPPORTED_FILE', /remote_list/],
      ['remote_edit', { ...edit, readToken: 'bad' }, 'READ_REQUIRED', /remote_read/],
      ['remote_write', { ...file, text: 'must not replace' }, 'FILE_CONFLICT', /metadataOnly.*expectedVersion/],
      ...['remote_list', 'remote_find', 'remote_search'].map(name =>
        [name, { pattern: 'needle', cursor: 'invalid' }, 'STALE_CURSOR', /without cursor/]),
    ]) {
      const fault = await invoke(a, tool, args);
      assert.equal(fault.code, code, tool);
      assert.match(fault.message, action);
      assert.ok(fault.message.length <= 125);
    }
  }
  for (const [tool, pattern] of [['remote_list', '*'], ['remote_find', '*.txt'], ['remote_search', 'needle']]) {
    const args = { pattern, limit: 1 };
    const page = await call(a, tool, args);
    assert.ok(page.nextCursor, JSON.stringify(page));
    if (tool !== 'remote_list') assert.equal(page.reason, 'RESULT_LIMIT');
    const next = { ...args, cursor: page.nextCursor };
    assert.equal((await call(b, tool, next)).code, 'STALE_CURSOR');
    const continued = await call(a, tool, next);
    assert.equal((continued.matches ?? continued.entries)?.length, 1, `${tool} continuation: ${JSON.stringify(continued)}`);
  }
  assert.equal((await call(a, 'remote_edit', edit)).editsApplied, 1);
  assert.equal((await call(b, 'remote_read', { ...file, offset: 1, expectedVersion: other.version })).code, 'FILE_CONFLICT');
  const read = await call(a, 'remote_read', file);
  assert.equal(read.text, 'alpha X\nbeta needle\ngamma\n');
  const results = await Promise.all(['alpha', 'gamma'].map(oldText => call(a, 'remote_edit', {
    ...file, readToken: read.readToken, edits: [{ oldText, newText: oldText.toUpperCase() }],
  })));
  assert.deepEqual(results.map(result => result.rebased).sort(), [false, true]);
  assert.equal((await call(a, 'remote_read', file)).text, 'ALPHA X\nbeta needle\nGAMMA\n');

  // The same SDK-to-helper path should find dependency matches only on request.
  await linux('mkdir', [work + '/node_modules']);
  await call(a, 'remote_write', { path: '.gitignore', create: true, text: 'node_modules/\n' });
  await call(a, 'remote_write', { path: 'node_modules/vendor.js', create: true, text: 'vendorNeedle' });
  for (const [tool, pattern, field] of [['remote_find', 'vendor.js', 'entries'], ['remote_search', 'vendorNeedle', 'matches']]) {
    const filtered = await call(a, tool, { pattern });
    assert.deepEqual(filtered[field], [], JSON.stringify(filtered));
    assert.deepEqual((await zcode(a, tool, { pattern }))[field], []);
    const full = await zcode(a, tool, { pattern, respectGitignore: false });
    assert.equal(full[field]?.length, 1, JSON.stringify(full));
    assert.match(full[field][0].path, /node_modules\/vendor\.js$/);
  }
});
