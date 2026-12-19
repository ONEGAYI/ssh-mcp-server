import { it } from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { WaitService } from '../build/services/wait-service-server.js';

const pluginEntry = fileURLToPath(new URL('../build/core/plugin-workspace-server.js', import.meta.url));
const packageJson = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));

function baseEnv(extra = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('ZCODE_') || key.startsWith('CLAUDE_') || key.startsWith('SSH_MCP_')) {
      delete env[key];
    }
  }
  return { ...env, ...extra };
}

async function exists(path) {
  return access(path).then(() => true, () => false);
}

async function withFixture(name, fn) {
  const root = await mkdtemp(join(tmpdir(), `ssh-mcp-plugin-service-${name}-`));
  const clients = [];
  const connect = async ({ env = {} } = {}) => {
    const client = new Client({ name: 'plugin-service-contract-test', version: '1' });
    clients.push(client);
    await client.connect(new StdioClientTransport({
      command: process.execPath,
      args: [pluginEntry],
      cwd: root,
      stderr: 'pipe',
      env: baseEnv({
        HOME: join(root, 'home'),
        USERPROFILE: join(root, 'home'),
        SSH_MCP_SERVICE_STATE_DIR: join(root, 'service-state'),
        ...env,
      }),
    }));
    return client;
  };
  try {
    await fn({ root, connect });
  } finally {
    for (const client of clients.reverse()) await client.close().catch(() => {});
    const child = relative(tmpdir(), root);
    assert.ok(child && !isAbsolute(child) && !child.startsWith('..'));
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(() => {});
  }
}

async function writeWorkspace(root) {
  await writeFile(join(root, 'ssh.json'), JSON.stringify({
    conn: { host: '127.0.0.1', port: 1, username: 'tester', password: 'fixture-only' },
  }));
  await writeFile(join(root, '.ssh-mcp-workspace.alpha.json'), JSON.stringify({
    workspaceId: 'ws-alpha',
    bindingName: 'alpha',
    connectionName: 'conn',
    sshConfigFile: './ssh.json',
    remoteRoot: '/work',
    remoteStateDir: '/state',
    localStateDir: './state',
  }));
}

function parseResult(reply) {
  assert.ok(reply.content?.[0]?.text, 'tool result has text content');
  return JSON.parse(reply.content[0].text);
}

function expectError(reply, code) {
  assert.equal(reply.isError, true, reply.content?.[0]?.text);
  const body = parseResult(reply);
  if (code) assert.equal(body.code, code, JSON.stringify(body));
  return body;
}

it('remote_service is read-only, validated and never starts or creates service state offline', async () => {
  await withFixture('offline', async ({ root, connect }) => {
    await writeWorkspace(root);
    const stateDir = join(root, 'service-state');
    const client = await connect();

    const tools = await client.listTools();
    const service = tools.tools.find(tool => tool.name === 'remote_service');
    assert.ok(service);
    assert.deepEqual(Object.keys(service.inputSchema.properties), ['action', 'binding', 'sessionId']);
    assert.deepEqual(service.inputSchema.required, ['action']);
    assert.deepEqual(service.inputSchema.properties.action.enum, ['status', 'list']);
    assert.equal(service.annotations.readOnlyHint, true);
    assert.equal(service.annotations.destructiveHint, false);
    for (const forbidden of ['stop', 'reap', 'ensure', 'force', 'drain']) {
      assert.equal(forbidden in service.inputSchema.properties, false, `remote_service must not expose ${forbidden}`);
    }

    const statusReply = await client.callTool({ name: 'remote_service', arguments: { action: 'status' } });
    assert.equal(statusReply.isError, undefined, statusReply.content?.[0]?.text);
    const status = parseResult(statusReply);
    assert.equal(status.action, 'status');
    assert.equal(status.running, false);
    assert.equal(status.service, null);
    assert.equal(status.staleRegistry, false);
    assert.equal(await exists(stateDir), false, 'status must not create service state');
    assert.equal(await exists(join(root, 'home', '.ssh-mcp-agent')), false, 'status must not create default home state');

    const listReply = await client.callTool({ name: 'remote_service', arguments: { action: 'list' },
      _meta: { session_id: 'sess-offline', workspace_path: root } });
    assert.equal(listReply.isError, undefined, listReply.content?.[0]?.text);
    const list = parseResult(listReply);
    assert.equal(list.action, 'list');
    assert.equal(list.running, false);
    assert.equal(list.service, null);
    assert.deepEqual(list.tasks, []);
    assert.deepEqual(list.events, []);
    assert.equal(await exists(stateDir), false, 'list must not create service state');

    const missingSession = await client.callTool({ name: 'remote_service', arguments: { action: 'list' } });
    expectError(missingSession, 'SESSION_ID_REQUIRED');

    for (const args of [
      { action: 'stop' },
      { action: 'reap' },
      { action: 'ensure' },
      { action: 'status', force: true },
      { action: 'list', drain: true },
    ]) {
      const reply = await client.callTool({ name: 'remote_service', arguments: args });
      assert.equal(reply.isError, true, JSON.stringify(args));
      assert.match(reply.content?.[0]?.text ?? '', /validation error|invalid/i);
    }

    // A stale registry is reported read-only without spawning or removing anything.
    await mkdir(stateDir, { recursive: true });
    const now = new Date().toISOString();
    await writeFile(join(stateDir, 'service.json'), JSON.stringify({
      schemaVersion: 1,
      serviceId: 'stale-plugin-service',
      pid: process.pid,
      processStartTime: 'win:1',
      protocolVersion: 1,
      buildVersion: packageJson.version,
      endpoint: join(stateDir, 'service.sock'),
      tokenPath: join(stateDir, 'token'),
      startedAt: now,
      lastHeartbeatAt: now,
      observedTasks: 0,
    }));
    const staleReply = await client.callTool({ name: 'remote_service', arguments: { action: 'status' } });
    assert.equal(staleReply.isError, undefined, staleReply.content?.[0]?.text);
    const stale = parseResult(staleReply);
    assert.equal(stale.running, false);
    assert.equal(stale.service, null);
    assert.equal(stale.staleRegistry, true);
    assert.equal(stale.registry.serviceId, 'stale-plugin-service');
    assert.equal(await exists(join(stateDir, 'token')), false);
    assert.equal(await exists(join(stateDir, 'inbox')), false);
  });
});

it('remote_service reports a running service status and scopes list calls by binding and session', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ssh-mcp-plugin-service-running-'));
  const stateDir = join(root, 'service');
  const observed = [];
  const service = new WaitService({
    stateDir,
    idleTimeoutMs: 60000,
    heartbeatIntervalMs: 60000,
    processStartTime: 'test:plugin-service',
    authorizeScope: (hello, scope, method) => {
      observed.push({ clientType: hello.clientType, scope, method });
    },
  });
  const clients = [];
  try {
    await writeWorkspace(root);
    await service.start();
    const connect = async () => {
      const client = new Client({ name: 'plugin-service-running-test', version: '1' });
      clients.push(client);
      await client.connect(new StdioClientTransport({
        command: process.execPath,
        args: [pluginEntry],
        cwd: root,
        stderr: 'pipe',
        env: baseEnv({
          HOME: join(root, 'home'),
          USERPROFILE: join(root, 'home'),
          SSH_MCP_SERVICE_STATE_DIR: stateDir,
        }),
      }));
      return client;
    };
    const client = await connect();

    const statusReply = await client.callTool({ name: 'remote_service', arguments: { action: 'status' } });
    assert.equal(statusReply.isError, undefined, statusReply.content?.[0]?.text);
    const status = parseResult(statusReply);
    assert.equal(status.action, 'status');
    assert.equal(status.running, true);
    assert.equal(status.staleRegistry, false);
    assert.equal(status.service.serviceId, service.serviceId);
    assert.equal(status.service.pid, process.pid);
    assert.equal(status.service.buildVersion, packageJson.version);
    assert.equal(status.service.protocolVersion, 2);
    assert.equal(status.service.startedAt, service.status.startedAt);
    assert.equal(status.service.observedTasks, 0);
    assert.equal(status.service.activeTasks, 0);
    assert.equal(status.service.pendingEvents, 0);
    assert.equal('lastError' in status.service, false, 'no fabricated recent error field');
    assert.equal(observed.length, 0, 'status is not scope-filtered');

    const rootMeta = { session_id: 'sess-scope', workspace_path: root };
    const listReply = await client.callTool({ name: 'remote_service', arguments: { action: 'list' }, _meta: rootMeta });
    assert.equal(listReply.isError, undefined, listReply.content?.[0]?.text);
    const list = parseResult(listReply);
    assert.equal(list.action, 'list');
    assert.equal(list.running, true);
    assert.equal(list.service.serviceId, service.serviceId);
    assert.deepEqual(list.tasks, []);
    assert.deepEqual(list.events, []);
    assert.deepEqual(observed, [{
      clientType: 'mcp',
      method: 'list',
      scope: { workspaceId: 'ws-alpha', binding: 'alpha', sessionId: 'sess-scope' },
    }]);

    // Explicit binding (workspaceId) and a matching sessionId are accepted,
    // while a conflicting sessionId cannot read another session through list.
    const overrideReply = await client.callTool({
      name: 'remote_service',
      arguments: { action: 'list', binding: 'ws-alpha', sessionId: 'sess-scope' },
      _meta: rootMeta,
    });
    assert.equal(overrideReply.isError, undefined, overrideReply.content?.[0]?.text);
    assert.deepEqual(observed[1], {
      clientType: 'mcp',
      method: 'list',
      scope: { workspaceId: 'ws-alpha', binding: 'alpha', sessionId: 'sess-scope' },
    });
    const conflictReply = await client.callTool({
      name: 'remote_service',
      arguments: { action: 'list', binding: 'ws-alpha', sessionId: 'sess-explicit' },
      _meta: rootMeta,
    });
    expectError(conflictReply, 'SESSION_SCOPE_MISMATCH');
    assert.equal(observed.length, 2, 'conflicting session overrides never reach the service');

    const unknownReply = await client.callTool({ name: 'remote_service',
      arguments: { action: 'list', binding: 'unknown' }, _meta: rootMeta });
    const unknown = expectError(unknownReply, 'BINDING_NOT_FOUND');
    assert.ok(unknown.bindings.some(binding => binding.bindingName === 'alpha'));
    assert.equal(observed.length, 2, 'binding errors never reach the service');

    // Adding another binding turns an unscoped list into an explicit ambiguity error.
    await writeFile(join(root, '.ssh-mcp-workspace.beta.json'), JSON.stringify({
      workspaceId: 'ws-beta',
      bindingName: 'beta',
      connectionName: 'conn',
      sshConfigFile: './ssh.json',
      remoteRoot: '/beta',
      remoteStateDir: '/state',
      localStateDir: './state-beta',
    }));
    const ambiguousReply = await client.callTool({ name: 'remote_service', arguments: { action: 'list' }, _meta: rootMeta });
    const ambiguous = expectError(ambiguousReply, 'BINDING_REQUIRED');
    assert.deepEqual(ambiguous.bindings.map(binding => binding.bindingName).sort(), ['alpha', 'beta']);
    assert.equal(observed.length, 2);

    const scopedReply = await client.callTool({ name: 'remote_service',
      arguments: { action: 'list', binding: 'alpha' }, _meta: rootMeta });
    assert.equal(scopedReply.isError, undefined, scopedReply.content?.[0]?.text);
    assert.deepEqual(observed[2], {
      clientType: 'mcp',
      method: 'list',
      scope: { workspaceId: 'ws-alpha', binding: 'alpha', sessionId: 'sess-scope' },
    });
  } finally {
    for (const client of clients.reverse()) await client.close().catch(() => {});
    await service.stop({ force: true }).catch(() => {});
    const child = relative(tmpdir(), root);
    assert.ok(child && !isAbsolute(child) && !child.startsWith('..'));
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(() => {});
  }
});
