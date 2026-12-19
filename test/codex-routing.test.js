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
  return { a, b, home, register, connect };
}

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
    assert.equal(list.workspaceRoot, event.cwd);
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

test('canonical paths, not directory spellings or a parent thread, determine scope', async t => {
  const { a, b, home, register, connect } = await fixture(t);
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
