import { it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import * as setup from '../build/core/setup-server.js';
import * as plugin from '../build/core/plugin-workspace-server.js';
import { discoverWorkspaceBindings } from '../build/services/plugin-bindings.js';

// Full tools/list arrays from the four unmodified v4.0.2 stdio entries, one tool per line.
const baseline = JSON.parse(await readFile(new URL('./fixtures/registration-v4.json', import.meta.url), 'utf8'));
const { version } = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
const index = fileURLToPath(new URL('../build/index.js', import.meta.url));
const pluginEntry = fileURLToPath(new URL('../build/core/plugin-workspace-server.js', import.meta.url));
const bytes = tools => Buffer.byteLength(JSON.stringify(tools), 'utf8');
const call = (client, name, args = {}, _meta) => client.callTool({ name, arguments: args, _meta });
function body(result, error = false) {
  assert.equal(!!result.isError, error, result.content[0].text);
  return JSON.parse(result.content[0].text);
}

async function fixture(t, workspaceId = 'contract') {
  const root = await mkdtemp(join(tmpdir(), 'ssh-mcp-registration-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const library = join(root, 'ssh.json');
  const profile = join(root, '.ssh-mcp-workspace.json');
  await writeFile(library, JSON.stringify({ offline: { host: '127.0.0.1', port: 1, username: 'test', password: 'fixture' } }));
  await writeFile(profile, JSON.stringify({ workspaceId, connectionName: 'offline', sshConfigFile: './ssh.json',
    remoteRoot: '/work', remoteStateDir: '/state', localStateDir: './state' }));
  return { root, library, profile, defaultsPath: join(root, 'missing.json') };
}

it('preserves the four v4 stdio handshakes, complete tool definitions and offline calls', async t => {
  const { root, library, profile, defaultsPath } = await fixture(t);
  const entries = {
    setup: ['ssh-mcp-setup', [index, '--setup']],
    plugin: ['ssh-mcp-workspace', [pluginEntry]],
    workspace: ['ssh-mcp-workspace', [index, '--workspace', profile]],
    original: ['ssh-mcp-server', [index, '--config-file', library]],
  };
  for (const [mode, [name, args]] of Object.entries(entries)) {
    const client = new Client({ name: 'registration-test', version: '1' });
    try {
      await client.connect(new StdioClientTransport({ command: process.execPath, args, cwd: root, stderr: 'pipe',
        env: { HOME: root, USERPROFILE: root, SSH_MCP_SETUP_DEFAULTS: defaultsPath, SSH_MCP_SERVICE_STATE_DIR: join(root, 'service') } }));
      assert.deepEqual(client.getServerVersion(), { name, version });
      const { tools } = await client.listTools();
      t.diagnostic(`${mode}: ${tools.length} tools, ${bytes(tools)} UTF-8 bytes`);
      assert.deepEqual(tools, baseline[mode], mode);
      if (mode === 'setup') {
        assert.equal(body(await call(client, 'remote_setup')).status, 'needs_input');
        const inspected = body(await call(client, 'remote_setup', { action: 'inspect', localRoot: root }));
        assert.deepEqual(inspected.config.clients, ['zcode']);
        const conflict = await call(client, 'remote_setup', { host: 'test', sshConfigFile: library });
        assert.equal(body(conflict, true).code, 'SETUP_CONFLICT');
      } else if (mode === 'plugin') {
        assert.equal(body(await call(client, 'remote_bindings')).defaultBinding, 'contract');
        assert.match(body(await call(client, 'remote_help')).guide, /ZCode/);
        body(await call(client, 'remote_pending', { sessionId: 'explicit' }));
        const mismatch = await call(client, 'remote_pending', { sessionId: 'explicit' }, { session_id: 'other' });
        assert.equal(body(mismatch, true).code, 'SESSION_SCOPE_MISMATCH');
      } else if (mode === 'workspace') {
        assert.equal((await call(client, 'remote_pending')).isError, true);
        body(await call(client, 'remote_pending', { sessionId: 'explicit' }));
      } else {
        const result = await call(client, 'list-servers');
        assert.match(result.content[0].text, /\[disconnected\] offline/);
        assert.doesNotMatch(result.content[0].text, /fixture/);
      }
    } finally {
      await client.close();
    }
  }
});

it('registers both v4 surfaces on one caller-owned MCP without process hooks or shared project state', async t => {
  const a = await fixture(t, 'alpha');
  const b = await fixture(t, 'beta');
  const server = new McpServer({ name: 'registration-fixture', version });
  const client = new Client({ name: 'registration-test', version: '1' });
  const [toClient, toServer] = InMemoryTransport.createLinkedPair();
  const hooks = () => [process.listeners('SIGINT'), process.listeners('SIGTERM'), process.stdin.listeners('end')];
  const before = hooks();
  setup.registerSetupTool(server, { defaultsPath: a.defaultsPath });
  const workspace = plugin.registerPluginWorkspaceTools(server);
  try {
    assert.deepEqual(hooks(), before);
    await server.connect(toClient);
    await client.connect(toServer);
    const { tools } = await client.listTools();
    // This is the uncompressed union, not the v5 plugin or a change to its 20 KiB budget.
    t.diagnostic(`v4 direct union: ${tools.length} tools, ${bytes(tools)} UTF-8 bytes`);
    // In-memory transport retains optional undefined fields that stdio omits.
    assert.deepEqual(JSON.parse(JSON.stringify(tools)), [...baseline.setup, ...baseline.plugin]);
    for (const [root, id] of [[a.root, 'alpha'], [b.root, 'beta'], [a.root, 'alpha']]) {
      assert.equal(body(await call(client, 'remote_setup')).status, 'needs_input');
      const bindings = body(await call(client, 'remote_bindings', {}, { workspace_path: root }));
      assert.equal(bindings.defaultBinding, id);
      assert.match(body(await call(client, 'remote_help')).guide, /remote_bash/);
    }
  } finally {
    await workspace.close();
    await client.close();
    await server.close();
  }
});

it('keeps embedding host discovery and help local to a registration', async t => {
  const { root } = await fixture(t);
  const server = new McpServer({ name: 'custom-host', version });
  const client = new Client({ name: 'registration-test', version: '1' });
  const [toClient, toServer] = InMemoryTransport.createLinkedPair();
  const workspace = plugin.registerPluginWorkspaceTools(server, {
    guide: 'custom guide',
    discoverBindings: extra => discoverWorkspaceBindings(extra._meta.project),
    resolveSessionId() { throw Object.assign(new Error('Host identity unavailable'), { code: 'HOST_ID_REQUIRED' }); },
    loadBindingConfig: async () => undefined,
  });
  try {
    await server.connect(toClient);
    await client.connect(toServer);
    const meta = { project: root };
    const bindings = body(await call(client, 'remote_bindings', {}, meta));
    assert.equal(bindings.defaultBinding, 'contract');
    const unavailable = await call(client, 'remote_workspace', { sessionId: 'explicit' }, meta);
    assert.equal(body(unavailable, true).code, 'BINDING_CHANGED');
    const missing = await call(client, 'remote_service', { action: 'list' }, meta);
    assert.equal(body(missing, true).code, 'HOST_ID_REQUIRED');
    assert.equal(body(await call(client, 'remote_help')).guide, 'custom guide');
  } finally {
    await workspace.close();
    await client.close();
    await server.close();
  }
});
