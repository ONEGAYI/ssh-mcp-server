import { it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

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
  const client = new Client({ name: 'zcode-candidate-test', version: '1' });
  t.after(async () => {
    await client.close();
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
  const transport = new StdioClientTransport({ command: process.execPath, args: ['--import', pathToFileURL(preload).href, entry],
    cwd: a, stderr: 'pipe', env: { HOME: home, USERPROFILE: home, ZCODE_PROJECT_DIR: a, CLAUDE_PROJECT_DIR: a,
      SSH_MCP_SETUP_DEFAULTS: defaults, SSH_MCP_SERVICE_STATE_DIR: join(home, 'service') } });
  await client.connect(transport);
  const call = (name, _meta, args = {}) => client.callTool({ name, arguments: args, _meta });
  return { client, call, log, a, b, bind, transport };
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
  const bytes = Buffer.byteLength(JSON.stringify(tools));
  t.diagnostic(`ZCode tools/list: ${tools.length} tools, ${bytes} UTF-8 bytes`);
  assert.equal(new Set(tools.map(tool => tool.name)).size, 21);
  assert.ok(bytes <= 20480);
  const question = body(await call('remote_setup'));
  assert.equal(question.status, 'needs_input');
  assert.ok(question.questions.length && question.questions.every(q => !q.fields.includes('localRoot')));
  assert.doesNotMatch(JSON.stringify(question), /hiddenLibraryName/);
  assert.match(body(await call('remote_help')).guide, /ZCode/);
  const child = meta(a, 'child', { runtime_scope: 'subagent', root_session_id: 'parent' });
  const other = meta(b, 'other');
  assert.deepEqual(body(await call('remote_bindings', other)).bindings, []);
  body(await call('remote_workspace', other), 'WORKSPACE_NOT_CONFIGURED');
  const visible = body(await call('remote_bindings', child));
  assert.equal(visible.defaultBinding, 'alpha');
  assert.deepEqual(visible.bindings.map(item => item.binding), ['alpha']);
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
