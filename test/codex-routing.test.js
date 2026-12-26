import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { buildCodexCandidate } from '../scripts/build-codex-plugin.mjs';

const prefix = 'mcp__ssh_mcp_workspace__';
const hook = (cwd, session_id = 'threadA', turn_id = 'turn1', tool = 'remote_bindings') => ({
  hook_event_name: 'PreToolUse', tool_name: prefix + tool, tool_use_id: 'same',
  cwd, session_id, turn_id, tool_input: { command: 'secret-not-stored' },
});
const metadata = ({ session_id, turn_id, tool_use_id }) => ({
  threadId: session_id, callId: tool_use_id,
  'x-codex-turn-metadata': { turn_id, thread_id: session_id },
});

async function profile(root, name = 'same', overrides = {}) {
  await writeFile(join(root, 'ssh.json'), JSON.stringify({
    conn: { host: '127.0.0.1', port: 1, username: 'tester', password: 'secret-not-stored' },
  }));
  await writeFile(join(root, '.ssh-mcp-workspace.' + name + '.json'), JSON.stringify({
    workspaceId: 'ws-' + name, connectionName: 'conn', sshConfigFile: 'ssh.json',
    clients: ['codex'], codexIntegration: 'plugin', remoteRoot: '/remote/' + root.at(-1),
    remoteStateDir: '/state', ...overrides,
  }));
}

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'codex routing ')));
  const clients = [];
  t.after(async () => {
    for (const c of clients) await c.close();
    await rm(root, { recursive: true, force: true });
  });
  const [home, a, b, plugin] = ['home', 'A', 'B', 'plugin'].map(key => join(root, key));
  for (const dir of [home, a, b]) await mkdir(dir);
  await buildCodexCandidate(plugin);
  const config = JSON.parse(await readFile(join(plugin, 'hooks/hooks.json'), 'utf8'));
  const [{ matcher, hooks: [{ command }] }] = config.hooks.PreToolUse;
  assert.match(prefix + 'remote_bindings', new RegExp(matcher));
  assert.doesNotMatch('mcp__evil__remote_bindings', new RegExp(matcher));
  assert.equal(command, 'node "${PLUGIN_ROOT}/build/cli/codex-pretool.js"');
  const env = { CODEX_HOME: home, HOME: root, USERPROFILE: root };
  const register = event => {
    const result = spawnSync(process.execPath, [join(plugin, 'build/cli/codex-pretool.js')], {
      env: { ...process.env, ...env }, cwd: a, input: JSON.stringify(event), encoding: 'utf8', timeout: 8000,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), '{}');
  };
  const connect = async (codexHome = home) => {
    const wire = new StdioClientTransport({ command: process.execPath, args: ['build/core/codex-server.js'], cwd: plugin,
      env: { ...env, CODEX_HOME: codexHome } });
    const client = new Client({ name: 'test', version: '1' });
    clients.push(client);
    await client.connect(wire);
    return async (event, name = 'remote_bindings', args = {}, meta = metadata(event)) => {
      const result = await client.callTool({ name, arguments: args, _meta: meta });
      try { return JSON.parse(result.content[0].text); }
      catch { assert.equal(result.isError, true); return { invalid: true }; }
    };
  };
  return { a, b, home, plugin, env, register, connect };
}

test('Codex reuses only the Windows process SID, not the project pin or directory ACL', {
  skip: process.platform !== 'win32',
}, async t => {
  const { ChildProcess } = await import('node:child_process');
  const { registerCodexCall, codexHookIdentity, claimCodexCall } = await import('../build/services/codex-identity.js');
  const root = await realpath(await mkdtemp(join(tmpdir(), 'codex-sid-')));
  const prev = process.env.CODEX_HOME;
  process.env.CODEX_HOME = root;
  t.after(async () => {
    if (prev === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prev;
    await rm(root, { recursive: true, force: true });
  });
  const spawn = t.mock.method(ChildProcess.prototype, 'spawn');
  const event = hook(root);
  const initial = await Promise.all([codexHookIdentity(event), codexHookIdentity(event)]);
  assert.ok(initial.every(i => !i.pinned));
  await registerCodexCall(event);
  assert.equal((await codexHookIdentity(event)).pinned, false);
  await claimCodexCall('remote_bindings', metadata(event));
  assert.equal((await codexHookIdentity(event)).pinned, true);
  await assert.rejects(codexHookIdentity({ ...event, cwd: tmpdir() }), { code: 'CODEX_WORKSPACE_CONFLICT' });
  const commands = spawn.mock.calls.map(c => c.arguments[0].file.toLowerCase());
  assert.equal(commands.filter(p => p.endsWith('whoami.exe')).length, 1);
  assert.equal(commands.filter(p => p.endsWith('icacls.exe')).length, 2);
});

test('Codex PreToolUse still returns within its hook budget if the service accepts but never answers hello', async t => {
  const { a, env, plugin } = await fixture(t);
  const { createServer } = await import('node:net');
  const { execFile } = await import('node:child_process');
  const { once } = await import('node:events');
  const { ensureWaitServiceToken, waitServicePaths } = await import('../build/services/wait-service-common.js');
  const { hooks } = JSON.parse(await readFile(join(plugin, 'hooks/hooks.json'), 'utf8'));
  const timeout = hooks.PreToolUse[0].hooks[0].timeout * 1000;
  assert.equal(timeout, 5000);
  await profile(a);
  env.SSH_MCP_SERVICE_STATE_DIR = join(env.HOME, 'service');
  const paths = waitServicePaths(env.SSH_MCP_SERVICE_STATE_DIR);
  await ensureWaitServiceToken(paths);
  let sawHello = false;
  const endpoint = createServer(socket => {
    socket.on('error', () => {});
    socket.on('data', () => { sawHello = true; });
  });
  endpoint.listen(paths.endpoint);
  await once(endpoint, 'listening');
  try {
    const event = hook(a, 'cold', 'turn', 'remote_bash');
    const result = await new Promise((resolve, reject) => {
      const child = execFile(process.execPath, [join(plugin, 'build/cli/codex-pretool.js')], {
        env: { ...process.env, ...env }, cwd: a, timeout, windowsHide: true,
      }, (err, stdout, stderr) => err ? reject(err) : resolve({ stdout, stderr }));
      child.stdin.end(JSON.stringify(event));
    });
    assert.equal(sawHello, true);
    assert.equal(result.stdout.trim(), '{}');
    assert.match(result.stderr, /background service unavailable/);
  } finally {
    await new Promise(resolve => endpoint.close(resolve));
  }
});

test('bundled Codex PreToolUse ensures a cold service only for eligible work under the pinned project', async t => {
  const { a, b, env, register, connect } = await fixture(t);
  const { getWaitServiceStatus, stopWaitService } = await import('../build/services/wait-service-admin.js');
  const stateDir = env.SSH_MCP_SERVICE_STATE_DIR = join(env.HOME, 'service');
  const status = () => getWaitServiceStatus({ stateDir });
  let n = 0;
  const submit = (dir, name, input, thread = 'first') =>
    register({ ...hook(dir, thread, 'cold-' + n++, name), tool_input: input });
  const bash = { command: 'true', intent: 'cold' };
  try {
    submit(a, 'remote_bash', bash);
    await profile(a, 'legacy', { codexIntegration: 'project' });
    submit(a, 'remote_bash', bash);
    await profile(a, 'wrong', { localRoot: b });
    submit(a, 'remote_bash', bash);
    await unlink(join(a, '.ssh-mcp-workspace.wrong.json'));
    await profile(a);
    await profile(b);
    const pin = hook(a, 'first', 'pin');
    register(pin);
    const call = await connect();
    assert.equal((await call(pin)).bindings.length, 1);
    submit(b, 'remote_bash', bash);
    submit(a, 'remote_bash', { ...bash, binding: 'missing' });
    submit(a, 'remote_upload', { action: 'ack', transferId: 'done' });
    submit(a, 'remote_read', { path: 'x' });
    assert.equal((await status()).running, false);
    for (const [tool, args] of [
      ['remote_bash', bash],
      ['remote_upload', { localPath: 'upload.bin', path: 'target' }],
      ['remote_download', { action: 'resume', transferId: 'resume' }],
    ]) {
      submit(a, tool, args);
      const active = await status();
      assert.equal(active.running, true, tool);
      assert.equal(active.service.observedTasks, 0);
      submit(a, tool, args);
      assert.equal((await status()).service.serviceId, active.service.serviceId);
      await stopWaitService({ stateDir, force: true });
      assert.equal((await status()).running, false);
    }
  } finally {
    await stopWaitService({ stateDir, force: true });
  }
});

test('first Codex upload completes after the MCP exits without another turn or a prestarted service', async () => {
  const { fileURLToPath, pathToFileURL } = await import('node:url');
  const { getWaitServiceStatus, stopWaitService } = await import('../build/services/wait-service-admin.js');
  const { waitUntil } = await import('./fixtures/wait-service-observation.mjs');
  const root = await realpath(await mkdtemp(join(tmpdir(), 'codex-upload-')));
  const home = join(root, 'home'), stateDir = join(root, 'service'), cwd = join(root, 'project');
  const env = { CODEX_HOME: home, HOME: root, USERPROFILE: root, SSH_MCP_SERVICE_STATE_DIR: stateDir };
  const client = new Client({ name: 'cold-upload', version: '1' });
  try {
    await mkdir(home);
    await mkdir(cwd);
    await profile(cwd);
    const data = Buffer.alloc(1024 * 1024 + 17, 19);
    await writeFile(join(cwd, 'source.bin'), data);
    const mock = join(root, 'mock.mjs');
    const fixture = new URL('./fixtures/fake-transfer-remote.mjs', import.meta.url).href;
    await writeFile(mock, `import { installTransferFixturePreload } from ${JSON.stringify(fixture)};
      await installTransferFixturePreload(${JSON.stringify(root)});`);
    const args = ['--import', pathToFileURL(mock).href];
    const entry = path => fileURLToPath(new URL('../build/' + path, import.meta.url));
    await client.connect(new StdioClientTransport({ command: process.execPath, cwd, env,
      args: [...args, entry('core/codex-server.js')] }));
    const event = { ...hook(cwd, 'cold', 'turn', 'remote_upload'), tool_input: { localPath: 'source.bin', path: 'target.bin' } };
    assert.equal((await getWaitServiceStatus({ stateDir })).running, false);
    const result = spawnSync(process.execPath, [...args, entry('cli/codex-pretool.js')], {
      cwd, env: { ...process.env, ...env }, input: JSON.stringify(event), encoding: 'utf8', windowsHide: true, timeout: 8000,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal((await getWaitServiceStatus({ stateDir })).running, true);
    const reply = await client.callTool({ name: 'remote_upload', arguments: event.tool_input, _meta: metadata(event) });
    assert.ok(!reply.isError, reply.content[0]?.text);
    assert.equal(JSON.parse(reply.content[0].text).state, 'preparing');
    await client.close();
    const target = join(root, 'remote-target.bin');
    await waitUntil(async () => (await readdir(root)).includes('remote-target.bin'), 8000);
    assert.deepEqual(await readFile(target), data);
  } finally {
    await client.close();
    await stopWaitService({ stateDir, force: true });
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  }
});

test('bundled Codex setup skill, local scripts and one stdio connection share the same defaults', async t => {
  const { a, home, plugin, env, register, connect } = await fixture(t);
  const manifest = JSON.parse(await readFile(join(plugin, '.codex-plugin/plugin.json')));
  assert.equal(manifest.skills, './skills/');
  const skill = join(plugin, manifest.skills, 'setup');
  const guide = await readFile(join(skill, 'SKILL.md'), 'utf8');
  assert.match(guide, /PreToolUse/);
  assert.match(guide, /list_connections/);
  for (const [, path] of guide.matchAll(/\]\((references\/[^)]+\.md)\)/g)) await readFile(join(skill, path));
  const file = join(home, '连接库.json');
  const run = (script, ...args) => {
    const result = spawnSync(process.execPath, [join(skill, 'scripts', script + '.mjs'), ...args], {
      cwd: a, env: { ...env, SSH_MCP_SETUP_DEFAULTS: join(env.HOME, '.ssh-mcp-setup-defaults.json') },
      encoding: 'utf8', timeout: 8000,
    });
    assert.equal(result.status, 0, result.stderr + result.stdout);
    return JSON.parse(result.stdout);
  };
  const args = ['add', file, '--name', 'lab', '--host', '127.0.0.1', '--username', 'test', '--agent', 'pageant'];
  const plan = run('manage-connections', ...args);
  assert.equal(run('manage-connections', ...args, '--apply', plan.revision).status, 'saved');
  assert.equal(run('set-default-config', file).ok, true);
  const call = await connect();
  let seq = 0;
  const invoke = (args, name = 'remote_setup') => {
    const event = hook(a, 'setup', 'turn-' + ++seq, name);
    register(event);
    return call(event, name, args);
  };
  assert.deepEqual((await invoke({ action: 'list_connections' })).connections, ['lab']);
  assert.equal((await invoke({ remoteRoot: '/work', remoteStateDir: '/state' })).status, 'configured');
  assert.equal((await invoke({}, 'remote_bindings')).bindings.length, 1);
  const { config, revision } = await invoke({ action: 'inspect' });
  assert.equal(config.codexIntegration, 'plugin');
  const updated = await invoke({ action: 'update', revision, clients: ['codex', 'zcode'] });
  assert.equal(updated.status, 'updated');
  assert.equal((await invoke({ action: 'remove', revision: updated.revision })).status, 'removed');
  assert.deepEqual(await readdir(a), []);
});

test('installed Codex PreToolUse locates only the current project and plugin-enabled bindings', async t => {
  const { a, b, register, connect } = await fixture(t);
  const call = await connect();
  const empty = hook(a);
  assert.equal((await call(empty)).code, 'CODEX_HOOK_REQUIRED');
  register(empty);
  assert.deepEqual(await call(empty), { workspaceRoot: a, bindings: [], defaultBinding: null });
  assert.deepEqual(await readdir(a), []);
  await profile(a);
  await profile(a, 'old', { codexIntegration: undefined });
  await profile(a, 'project', { codexIntegration: 'project' });
  await profile(a, 'other', { clients: ['zcode'], codexIntegration: undefined });
  await profile(b);
  const events = [hook(a, 'threadA', 'second'), hook(b, 'threadB', 'second'), hook(a, 'fork', 'second')];
  for (const event of events) register(event);
  const lists = await Promise.all(events.map(event => call(event)));
  for (const [i, event] of events.entries()) {
    const list = lists[i];
    assert.equal(list.workspaceRoot, event.cwd, list.code);
    assert.equal(list.defaultBinding, 'same');
    assert.deepEqual(list.bindings.map(b => b.remoteRoot), ['/remote/' + event.cwd.at(-1)]);
  }
  await profile(a, 'also');
  for (const [args, code] of [[{}, 'BINDING_REQUIRED'], [{ binding: 'old' }, 'BINDING_NOT_FOUND']]) {
    const e = hook(a, 'threadA', code, 'remote_workspace');
    register(e);
    assert.equal((await call(e, 'remote_workspace', args)).code, code);
  }
});

test('only an exact PreToolUse pair is consumed, once even for invalid calls', async t => {
  const { a, b, home, register, connect } = await fixture(t);
  const call = await connect();
  const event = hook(a);
  for (const wrong of [{ hook_event_name: 'SessionStart' }, { hook_event_name: 'UserPromptSubmit' },
    { tool_name: 'mcp__evil__remote_bindings' }, { tool_name: 'mcp__ssh-mcp-workspace__remote_bindings' },
    { cwd: '.' }, { turn_id: '' }]) {
    register({ ...event, ...wrong });
    assert.equal((await call(event)).code, 'CODEX_HOOK_REQUIRED');
  }
  register(event);
  const elsewhere = join(home, 'other');
  await mkdir(elsewhere);
  assert.equal((await (await connect(elsewhere))(event)).code, 'CODEX_HOOK_REQUIRED');
  assert.equal((await call({ ...event, session_id: '' })).code, 'CODEX_IDENTITY_REQUIRED');
  assert.equal((await call({ ...event, session_id: 'child' })).code, 'CODEX_HOOK_REQUIRED');
  assert.equal((await call({ ...event, turn_id: 'wrong' })).code, 'CODEX_HOOK_REQUIRED');
  assert.equal((await call({ ...event, tool_use_id: 'different' })).code, 'CODEX_HOOK_REQUIRED');
  const innerConflict = metadata(event);
  innerConflict['x-codex-turn-metadata'].thread_id = 'other';
  assert.equal((await call(event, 'remote_bindings', {}, innerConflict)).code, 'CODEX_IDENTITY_CONFLICT');
  assert.equal((await call(event)).code, 'CODEX_CALL_SPENT');
  const wrongTool = hook(a, 'thread', 'wrongTool');
  register(wrongTool);
  assert.equal((await call(wrongTool, 'remote_workspace')).code, 'CODEX_IDENTITY_CONFLICT');
  assert.equal((await call(wrongTool)).code, 'CODEX_CALL_SPENT');
  const path = hook(a, 'thread', 'setup', 'remote_setup');
  register(path);
  assert.equal((await call(path, 'remote_setup', { localRoot: b })).code, 'WORKSPACE_MISMATCH');
  assert.equal((await call(path, 'remote_setup', { localRoot: a })).code, 'CODEX_CALL_SPENT');
  const bad = hook(a, 'thread', 'badInput');
  register(bad);
  assert.equal((await call(bad, 'remote_bindings', { sessionId: 'other' })).invalid, true);
  assert.equal((await call(bad)).code, 'CODEX_CALL_SPENT');
});

test('two MCPs racing on one record, duplicate hooks and stale registrations cannot replay', async t => {
  const { a, home, register, connect } = await fixture(t);
  const [one, two] = await Promise.all([connect(), connect()]);
  const event = hook(a);
  register(event);
  const dirs = (await readdir(home)).filter(name => name.startsWith('ssh-mcp-pretool-v1'));
  assert.equal(dirs.length, 1);
  const state = join(home, dirs[0]);
  const ledger = join(state, 'calls.json');
  const pending = await readFile(ledger, 'utf8');
  assert.doesNotMatch(pending, /secret-not-stored|command|tool_input/);
  const result = await Promise.all([one(event), two(event)]);
  assert.deepEqual(result.map(r => r.code ?? 'OK').sort(), ['CODEX_CALL_SPENT', 'OK']);
  register(event);
  assert.equal((await one(event)).code, 'CODEX_CALL_SPENT');
  const late = hook(a, 'threadA', 'late');
  register(late);
  const [record] = JSON.parse(await readFile(ledger, 'utf8'));
  await writeFile(ledger, JSON.stringify([{ ...record, issued: Date.now() - 120000 }]));
  assert.equal((await two(late)).code, 'CODEX_CALL_SPENT');
  assert.deepEqual(JSON.parse(await readFile(ledger, 'utf8')), []);
  register(late);
  assert.equal((await one(late)).code, 'CODEX_CALL_SPENT');
});

test('Codex follows cd inside the pinned workspace for hooks and MCP, retaining raw call checks', async t => {
  const { a, b, env, register, connect } = await fixture(t);
  const { runUserPromptSubmitInput } = await import('../build/cli/plugin-hook.js');
  const parent = join(a, '验收 runs');
  const child = join(parent, 'run_1');
  await mkdir(child, { recursive: true });
  await profile(a);
  const id = 'cd-within';
  const call = await connect();
  function record(cwd, turn, session = id) {
    const event = hook(cwd, session, turn);
    register(event);
    return event;
  }
  assert.deepEqual((await call(record(child, 'fresh', 'other'))).bindings, []);
  assert.equal((await call(record(a, 'pin'))).defaultBinding, 'same');
  const next = await connect();
  const event = record(child, 'child');
  const list = await next(event);
  assert.equal(list.workspaceRoot, a, list.code);
  assert.equal(list.defaultBinding, 'same');
  assert.equal((await call(event)).code, 'CODEX_CALL_SPENT');
  const prompt = () => runUserPromptSubmitInput({
    hook_event_name: 'UserPromptSubmit', session_id: id, cwd: child,
  }, { host: 'codex', env, getServiceStatus: async () => ({ running: false }) });
  assert.match((await prompt()).hookSpecificOutput.additionalContext, /ws-same/);
  const replaced = record(child, 'replaced');
  await rename(child, child + '-old');
  await mkdir(child);
  assert.equal((await call(replaced)).code, 'CODEX_WORKSPACE_CONFLICT');
  assert.equal((await call(replaced)).code, 'CODEX_CALL_SPENT');
  await symlink(b, join(a, 'outside'), 'junction');
  assert.equal((await call(record(join(a, 'outside'), 'escape'))).code, 'CODEX_WORKSPACE_CONFLICT');
  const pending = record(child, 'before-nested');
  await profile(parent);
  assert.equal((await next(pending)).code, 'CODEX_WORKSPACE_CONFLICT');
  assert.equal((await next(record(child, 'nested'))).code, 'CODEX_WORKSPACE_CONFLICT');
  assert.deepEqual(await prompt(), {});
  assert.equal((await next(record(a, 'back'))).defaultBinding, 'same');
});

test('canonical paths, not directory spellings or a parent thread, determine scope', async t => {
  const { a, b, home, register, connect, plugin, env } = await fixture(t);
  const call = await connect();
  const alias = join(home, 'alias');
  await symlink(a, alias, 'junction');
  const first = hook(alias);
  register(first);
  assert.equal((await call(first)).workspaceRoot, a);
  const same = hook(a, 'threadA', 'same');
  register(same);
  assert.equal((await call(same)).workspaceRoot, a);
  const redirected = hook(alias, 'threadA', 'redirected');
  register(redirected);
  await unlink(alias);
  await symlink(b, alias, 'junction');
  assert.equal((await call(redirected)).code, 'CODEX_WORKSPACE_CONFLICT');
  const second = await connect();
  await profile(b);
  const prompt = spawnSync(process.execPath, [join(plugin, 'build/cli/codex-hook.js'), 'user-prompt-submit'], {
    env: { ...process.env, ...env, SSH_MCP_SERVICE_STATE_DIR: join(home, 'service') },
    input: JSON.stringify({ hook_event_name: 'UserPromptSubmit', session_id: 'threadA', cwd: b }),
    encoding: 'utf8', timeout: 8000,
  });
  assert.equal(prompt.status, 0, prompt.stderr);
  assert.deepEqual(JSON.parse(prompt.stdout), {});
  const switched = hook(b, 'threadA', 'switched');
  register(switched);
  assert.equal((await second(switched)).code, 'CODEX_WORKSPACE_CONFLICT');
  const fork = hook(b, 'fork');
  register(fork);
  assert.equal((await second(fork)).workspaceRoot, b);
  const replaced = hook(a, 'threadA', 'replaced');
  register(replaced);
  await rename(a, a + '-moved');
  await mkdir(a);
  assert.equal((await second(replaced)).code, 'CODEX_WORKSPACE_CONFLICT');
});
