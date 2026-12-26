import { it } from 'node:test';
import assert from 'node:assert/strict';
import { assertPluginDirectory } from './fixtures/plugin-directory.mjs';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

import { parseHookOutput, runHook, writeInbox } from './fixtures/plugin-hooks.mjs';
import { CommandLineParser } from '../build/cli/command-line-parser.js';
import { runPreToolUseInput, runPluginSessionStartInput, runStopHookInput, runUserPromptSubmitInput } from '../build/cli/plugin-hook.js';

const entry = fileURLToPath(new URL('../build/core/plugin-zcode.js', import.meta.url));
const namespace = 'com.zcode/request-context';
function meta(workspace_path, session_id, more = {}) {
  const fields = { workspace_path, session_id, ...more };
  return { ...fields, [namespace]: fields };
}
function body(reply, code) {
  assert.equal(!!reply.isError, !!code, reply.content[0].text);
  const value = JSON.parse(reply.content[0].text);
  if (code) assert.equal(value.code, code, reply.content[0].text);
  return value;
}

async function fixture(t) {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'ssh-mcp-v5-zcode-')));
  const clients = [];
  t.after(async () => {
    await Promise.all(clients.map(client => client.close()));
    await rm(home, { recursive: true, force: true, maxRetries: 5 });
  });
  const a = join(home, 'A'), b = join(home, 'B');
  await mkdir(a);
  await mkdir(b);
  const library = join(home, 'library.json');
  const defaults = join(home, 'defaults.json');
  await writeFile(library, JSON.stringify({ hiddenLibraryName: { host: '127.0.0.1', port: 1, username: 'test', password: 'fixture' } }));
  await writeFile(defaults, JSON.stringify({ sshConfigFile: library }));
  const bind = (root, name, clients) => writeFile(join(root, '.ssh-mcp-workspace.' + name + '.json'), JSON.stringify({
    workspaceId: 'ws-' + name, connectionName: 'hiddenLibraryName', sshConfigFile: library, clients,
    remoteRoot: '/project/' + name, remoteStateDir: '/state', localStateDir: './state',
  }));
  await bind(a, 'alpha');
  await bind(a, 'private', ['codex']);
  const preload = join(home, 'remote.mjs');
  const log = join(home, 'calls.log');
  await writeFile(log, '');
  await writeFile(preload, `
    import { appendFile } from 'node:fs/promises';
    import { RemoteAgentClient } from ${JSON.stringify(new URL('../build/services/remote-agent-client.js', import.meta.url).href)};
    RemoteAgentClient.prototype.call = async function(action, request) {
      await appendFile(${JSON.stringify(log)}, action + '\\n');
      return { action, request };
    };`);
  const env = { HOME: home, USERPROFILE: home, ZCODE_PROJECT_DIR: a, CLAUDE_PROJECT_DIR: a,
    SSH_MCP_SETUP_DEFAULTS: defaults, SSH_MCP_SERVICE_STATE_DIR: join(home, 'service') };
  async function connect(overrides = {}) {
    const client = new Client({ name: 'zcode-candidate-test', version: '1' });
    clients.push(client);
    const transport = new StdioClientTransport({ command: process.execPath, args: ['--import', pathToFileURL(preload).href, entry],
      cwd: a, stderr: 'pipe', env: { ...env, ...overrides } });
    await client.connect(transport);
    const call = (name, _meta, args = {}) => client.callTool({ name, arguments: args, _meta });
    return { client, call, transport };
  }
  function prompt(cwd, session_id) {
    return parseHookOutput(runHook('user-prompt-submit', {
      input: { hook_event_name: 'UserPromptSubmit', session_id, cwd }, env: { ...process.env, ...env },
    }));
  }
  return { ...await connect(), log, a, b, bind, env, prompt, connect, home };
}

it('one ZCode stdio configures shared plugin bindings with its saved library and removes them offline', async t => {
  const { call, log, b } = await fixture(t);
  const ctx = meta(b, 'user');
  const setup = async args => body(await call('remote_setup', ctx, args));
  const bindings = async () => body(await call('remote_bindings', ctx)).bindings;
  assert.deepEqual((await setup({ action: 'list_connections' })).connections, ['hiddenLibraryName']);
  const result = await setup({ remoteRoot: '/work', remoteStateDir: '/state', clients: ['zcode', 'codex'] });
  assert.equal(result.status, 'configured');
  assert.equal((await bindings()).length, 1);
  const { config, revision } = await setup({ action: 'inspect' });
  assert.equal(config.codexIntegration, 'plugin');
  const updated = await setup({ action: 'update', revision, pythonPath: '/bin/python3' });
  assert.equal((await setup({ action: 'remove', revision: updated.revision })).status, 'removed');
  assert.deepEqual(await bindings(), []);
  assert.equal(await readFile(log, 'utf8'), '');
});

it('one ZCode stdio serves static setup, project-specific discovery and work without borrowing the parent session', async t => {
  const { client, call, log, a, b, bind, transport } = await fixture(t);
  assert.equal(client.getServerVersion().name, 'ssh-mcp-workspace');
  const pid = transport.pid;
  assert.ok(pid);
  const { tools } = await client.listTools();
  const question = body(await call('remote_setup'));
  assert.equal(question.status, 'needs_input');
  assert.ok(question.questions.length && question.questions.every(q => !q.fields.includes('localRoot')));
  assert.doesNotMatch(JSON.stringify(question), /hiddenLibraryName/);
  const { guide } = body(await call('remote_help'));
  assert.match(guide, /ZCode/);
  assert.match(guide, /远端命令：.*同一绑定.*独立命令.*默认.*一次 commands.*并行/);
  assert.doesNotMatch(guide, /第一参数 intent/);
  assertPluginDirectory(tools, t, 'ZCode tools/list');
  const child = meta(a, 'child', { runtime_scope: 'subagent', root_session_id: 'parent' });
  const other = meta(b, 'other');
  assert.deepEqual(body(await call('remote_bindings', other)).bindings, []);
  body(await call('remote_workspace', other), 'WORKSPACE_NOT_CONFIGURED');
  body(await call('remote_setup', undefined, { action: 'inspect_global' }), 'IDENTITY_REQUIRED');
  const visible = body(await call('remote_bindings', child));
  assert.equal(visible.defaultBinding, 'alpha');
  assert.deepEqual(visible.bindings.map(item => item.binding), ['alpha']);
  assert.equal('profilePath' in visible.bindings[0], false);
  body(await call('remote_workspace', child, { binding: 'private' }), 'BINDING_NOT_FOUND');
  for (const action of ['inspect', 'update', 'remove']) {
    body(await call('remote_setup', child, { action, bindingName: 'private', revision: 'guess' }), 'SETUP_PROFILE_NOT_FOUND');
  }
  assert.equal(await readFile(log, 'utf8'), '');
  const workspace = body(await call('remote_workspace', child));
  assert.equal(workspace.request.sessionId, 'child');
  assert.equal(workspace.request.workspaceRoot, '/project/alpha');
  const inspected = body(await call('remote_setup', child, { action: 'inspect', bindingName: 'alpha' }));
  assert.equal(inspected.config.workspaceId, 'ws-alpha');
  await bind(a, 'second', ['zcode', 'codex']);
  body(await call('remote_workspace', child), 'BINDING_REQUIRED');
  assert.equal(body(await call('remote_workspace', child, { binding: 'second' })).request.workspaceRoot, '/project/second');
  assert.equal(transport.pid, pid);
});

it('rejects missing, mismatched or model-supplied identity before resource access, even with a bound cwd and env', async t => {
  const { call, a, b, log } = await fixture(t);
  const valid = meta(a, 'current');
  for (const invalid of [undefined, {}, meta(a), meta(undefined, 'current'), meta('.', 'current'),
    meta(a, '  '), meta(a, undefined, { root_session_id: 'root-only' }),
    { session_id: 'current', workspace_path: a }, { [namespace]: valid[namespace] }]) {
    body(await call('remote_workspace', invalid), 'IDENTITY_REQUIRED');
  }
  for (const invalid of [{ ...valid, workspace_path: b }, { ...valid, session_id: 'foreign' },
    { ...valid, runtime_scope: 'main', [namespace]: { ...valid[namespace], runtime_scope: 'subagent' } },
    meta(a, 'parent', { runtime_scope: 'subagent', root_session_id: 'parent' })]) {
    body(await call('remote_bindings', invalid), 'IDENTITY_CONFLICT');
  }
  for (const name of ['remote_bindings', 'remote_workspace', 'remote_setup', 'remote_help']) {
    const reply = await call(name, valid, { sessionId: 'current' });
    assert.equal(reply.isError, true, name);
    assert.match(reply.content[0].text, /sessionId/);
  }
  body(await call('remote_service', undefined, { action: 'status' }), 'IDENTITY_REQUIRED');
  body(await call('remote_setup', undefined, { action: 'list_connections' }), 'IDENTITY_REQUIRED');
  body(await call('remote_setup', valid, { action: 'inspect', localRoot: b }), 'WORKSPACE_MISMATCH');
  body(await call('remote_bindings', meta(b, 'current')), 'WORKSPACE_MISMATCH');
  body(await call('remote_bindings', meta(b, 'fresh')));
  assert.equal(await readFile(log, 'utf8'), '');
});

it('ZCode rejects a changed workspace after restarting stdio, but accepts the original directory via an alias', async t => {
  const { client, call, log, a, b, bind, connect, home } = await fixture(t);
  await bind(b, 'beta', ['zcode']);
  const id = 'cross-process';
  body(await call('remote_bindings', meta(a, id)));
  await client.close();
  const second = await connect();
  body(await second.call('remote_workspace', meta(b, id)), 'WORKSPACE_MISMATCH');
  assert.equal(await readFile(log, 'utf8'), '');
  const alias = join(home, 'alias');
  await symlink(a, alias, 'junction');
  assert.equal(body(await second.call('remote_bindings', meta(alias, id))).defaultBinding, 'alpha');
  assert.equal(body(await second.call('remote_bindings', meta(b, 'different'))).defaultBinding, 'beta');
  const isolated = await connect({ SSH_MCP_SERVICE_STATE_DIR: join(home, 'another-service') });
  assert.equal(body(await isolated.call('remote_bindings', meta(b, id))).defaultBinding, 'beta');
});

it('ZCode follows cd inside the pinned workspace across hooks and MCP restarts, never into another project', async t => {
  const { a, b, bind, call, prompt, connect, env, log } = await fixture(t);
  const id = 'cd-within';
  const parent = join(a, '验收 runs');
  const child = join(parent, 'run_1');
  await mkdir(child, { recursive: true });
  // A fresh session without a trusted root must not acquire an ancestor's credentials.
  assert.deepEqual(body(await call('remote_bindings', meta(child, 'fresh'))).bindings, []);
  assert.match(prompt(a, id).hookSpecificOutput.additionalContext, /alpha/);
  const next = await connect();
  const list = dir => next.call('remote_bindings', meta(dir, id));
  const result = body(await list(child));
  assert.equal(result.workspaceRoot, a);
  assert.equal(result.defaultBinding, 'alpha');
  assert.equal(body(await next.call('remote_workspace', meta(child, id))).request.sessionId, id);
  const inspect = { action: 'inspect', bindingName: 'alpha' };
  assert.equal(body(await next.call('remote_setup', meta(child, id), inspect)).config.workspaceId, 'ws-alpha');
  body(await next.call('remote_setup', meta(child, id), { ...inspect, localRoot: child }), 'WORKSPACE_MISMATCH');
  assert.match(prompt(child, id).hookSpecificOutput.additionalContext, /alpha/);
  let warmed = 0;
  const warm = () => runPreToolUseInput({
    cwd: child, session_id: id, hook_event_name: 'PreToolUse',
    tool_name: 'mcp__plugin_ssh-mcp-server_ssh-mcp-workspace__remote_bash',
    tool_input: { binding: 'alpha', command: 'pwd', intent: 'check' },
  }, { env, ensureService: async () => { warmed++; } });
  await warm();
  assert.equal(warmed, 1);
  const before = await readFile(log, 'utf8');
  await symlink(b, join(a, 'outside'), 'junction');
  body(await list(join(a, 'outside')), 'WORKSPACE_MISMATCH');
  await bind(parent, 'alpha', ['zcode']);
  body(await list(child), 'WORKSPACE_MISMATCH');
  assert.deepEqual(prompt(child, id), {});
  await warm();
  assert.equal(warmed, 1);
  assert.equal(body(await list(a)).defaultBinding, 'alpha');
  assert.equal(await readFile(log, 'utf8'), before);
});

it('ZCode stops cd at a nested worktree or malformed binding and never widens a pin upwards', async t => {
  const { a, call } = await fixture(t);
  const list = (cwd, id = 'outer') => call('remote_bindings', meta(cwd, id));
  const child = join(a, 'nested');
  await mkdir(child);
  body(await list(a));
  body(await list(child, 'inner'));
  body(await list(a, 'inner'), 'WORKSPACE_MISMATCH');
  await writeFile(join(child, '.git'), 'gitdir: ../elsewhere');
  body(await list(child), 'WORKSPACE_MISMATCH');
  const other = join(a, 'bad');
  await mkdir(other);
  await writeFile(join(other, '.ssh-mcp-workspace.json'), '{');
  body(await list(other), 'WORKSPACE_MISMATCH');
});

it('ZCode checks the MCP root before reading SessionStart rules, prompting or registering Stop work', async t => {
  const { call, a, b, bind, env, prompt } = await fixture(t);
  const session_id = 'pin-mcp';
  await bind(b, 'beta', ['zcode']);
  const profile = join(b, '.ssh-mcp-workspace.beta.json');
  await writeFile(profile, JSON.stringify({ ...JSON.parse(await readFile(profile)), sessionStart: { enabled: true } }));
  body(await call('remote_bindings', meta(a, session_id)));
  let opened = 0;
  const event = { session_id, cwd: b };
  await runPreToolUseInput({ ...event, hook_event_name: 'PreToolUse',
    tool_name: 'mcp__plugin_ssh-mcp-server_ssh-mcp-workspace__remote_bash', tool_input: { intent: 'x', command: 'true' } },
    { env, ensureService: async () => { opened++; throw new Error('foreign work'); } });
  assert.equal(opened, 0);
  const output = await runPluginSessionStartInput({ ...event, hook_event_name: 'SessionStart', source: 'startup' },
    { env, openRuntime: async () => { opened++; throw new Error('foreign rules'); } });
  assert.equal(opened, 0);
  assert.deepEqual(output, {});
  assert.deepEqual(prompt(b, session_id), {});
  assert.match(prompt(a, session_id).hookSpecificOutput.additionalContext, /alpha/);
  await writeInbox(env.SSH_MCP_SERVICE_STATE_DIR, profile, { sessionId: session_id });
  const stop = await runStopHookInput({ ...event, hook_event_name: 'Stop' },
    { env, ensureService: async () => { throw new Error('foreign work'); } });
  assert.deepEqual(stop, { workFound: false, ensured: false });
});

it('a bound ZCode hook can establish ownership before MCP; empty projects are skipped', async t => {
  const { home, call, a, b, bind, prompt } = await fixture(t);
  const prior = await readdir(home);
  assert.deepEqual(prompt(b, 'hook-first'), {});
  assert.deepEqual(await readdir(home), prior);
  const project = await readdir(a);
  assert.match(prompt(a, 'hook-first').hookSpecificOutput.additionalContext, /alpha/);
  assert.deepEqual(await readdir(a), project);
  await bind(b, 'beta', ['zcode']);
  body(await call('remote_bindings', meta(b, 'hook-first')), 'WORKSPACE_MISMATCH');
  body(await call('remote_bindings', meta(a, 'hook-first')));
});

it('ZCode preflight claims only a selected project and concurrent hooks cannot warm two roots', async t => {
  const { call, a, b, bind, env } = await fixture(t);
  await bind(b, 'beta', ['zcode']);
  const warmed = [];
  const preflight = (cwd, session_id, binding) => runPreToolUseInput({
    cwd, session_id, hook_event_name: 'PreToolUse',
    tool_name: 'mcp__plugin_ssh-mcp-server_ssh-mcp-workspace__remote_bash',
    tool_input: { binding, intent: 'probe', command: 'true' },
  }, { env, ensureService: async () => { warmed.push(cwd); } });

  await preflight(a, 'not-selected', 'missing');
  body(await call('remote_bindings', meta(b, 'not-selected')));
  assert.deepEqual(warmed, []);
  await preflight(a, 'preflight-first', 'alpha');
  assert.deepEqual(warmed, [a]);
  body(await call('remote_bindings', meta(b, 'preflight-first')), 'WORKSPACE_MISMATCH');
  body(await call('remote_bindings', meta(a, 'preflight-first')));

  warmed.length = 0;
  await Promise.all([preflight(a, 'hook-race'), preflight(b, 'hook-race')]);
  assert.equal(warmed.length, 1);
  body(await call('remote_bindings', meta(warmed[0], 'hook-race')));
  body(await call('remote_bindings', meta(warmed[0] === a ? b : a, 'hook-race')), 'WORKSPACE_MISMATCH');
});

it('concurrent first use of a ZCode session cannot pin both directories', async t => {
  const { call, a, b, bind, connect } = await fixture(t);
  await bind(b, 'beta', ['zcode']);
  const second = await connect();
  const replies = await Promise.all([
    call('remote_bindings', meta(a, 'race')), second.call('remote_bindings', meta(b, 'race')),
  ]);
  assert.equal(replies.filter(reply => !reply.isError).length, 1);
  body(replies.find(reply => reply.isError), 'WORKSPACE_MISMATCH');
});

it('a ZCode pin is opaque, is shared by concurrent same-root callers and fails closed if damaged', async t => {
  const { a, call, connect, home, prompt, log } = await fixture(t);
  const second = await connect();
  const ctx = meta(a, 'same/opaque..session');
  for (const reply of await Promise.all([call('remote_bindings', ctx), second.call('remote_bindings', ctx)])) {
    assert.equal(body(reply).defaultBinding, 'alpha');
  }
  const dir = join(home, '.ssh-mcp-zcode-v1');
  const files = await readdir(dir);
  assert.equal(files.length, 1);
  assert.match(files[0], /^[0-9a-f]{64}$/);
  const pin = join(dir, files[0]);
  assert.match(await readFile(pin, 'utf8'), /^[0-9a-f]{64}$/);
  await writeFile(pin, 'broken');
  body(await call('remote_workspace', ctx), 'IDENTITY_UNAVAILABLE');
  assert.deepEqual(prompt(a, ctx.session_id), {});
  assert.equal(await readFile(pin, 'utf8'), 'broken');
  assert.equal(await readFile(log, 'utf8'), '');
});

it('ZCode rejects mismatched or damaged pins before any hook reads a connection library', async t => {
  const { call, home, a, b, bind, env } = await fixture(t);
  const session_id = 'preflight';
  await bind(b, 'beta', ['zcode']);
  body(await call('remote_bindings', meta(a, session_id)));
  const parse = t.mock.method(CommandLineParser, 'parseArgs');
  const deps = { env, getServiceStatus: async () => ({ running: false }) };
  const rejectBeforeDiscovery = async cwd => {
    const event = { session_id, cwd };
    assert.deepEqual(await runPluginSessionStartInput({ ...event, hook_event_name: 'SessionStart' }, deps), {});
    assert.deepEqual(await runUserPromptSubmitInput({ ...event, hook_event_name: 'UserPromptSubmit' }, deps), {});
    assert.deepEqual(await runStopHookInput({ ...event, hook_event_name: 'Stop' }, deps), { workFound: false, ensured: false });
    assert.equal(parse.mock.callCount(), 0);
  };
  await rejectBeforeDiscovery(b);
  const good = await runUserPromptSubmitInput({ session_id, cwd: a, hook_event_name: 'UserPromptSubmit' }, deps);
  assert.match(good.hookSpecificOutput.additionalContext, /alpha/);
  assert.ok(parse.mock.callCount() > 0, 'positive control: valid root reads its connection library');
  parse.mock.resetCalls();
  const dir = join(home, '.ssh-mcp-zcode-v1');
  const [file] = await readdir(dir);
  await writeFile(join(dir, file), 'damaged');
  await rejectBeforeDiscovery(a);
});
