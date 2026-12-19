import { it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { access, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, isAbsolute, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { identityStateDirectory, loadWorkspaceConfig } from '../build/config/workspace.js';

const pluginEntry = fileURLToPath(new URL('../build/core/plugin-workspace-server.js', import.meta.url));
const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const remoteClientUrl = new URL('../build/services/remote-agent-client.js', import.meta.url).href;
const sshManagerUrl = new URL('../build/services/ssh-connection-manager.js', import.meta.url).href;
const fixturePassword = 'must-not-leak';

function baseEnv(extra = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('ZCODE_') || key.startsWith('CLAUDE_') || key.startsWith('SSH_MCP_')) {
      delete env[key];
    }
  }
  return { ...env, ...extra };
}

function profile(overrides = {}) {
  return {
    workspaceId: 'ws-default',
    connectionName: 'conn',
    sshConfigFile: './ssh.json',
    remoteRoot: '/work',
    remoteStateDir: '/state',
    localStateDir: './state',
    ...overrides,
  };
}

async function writeSsh(root, connections = undefined) {
  const ssh = connections ?? {
    conn: { host: '127.0.0.1', port: 1, username: 'tester', password: fixturePassword },
  };
  await writeFile(join(root, 'ssh.json'), JSON.stringify(ssh));
}

async function writeProfile(root, fileName, value) {
  await writeFile(join(root, fileName), JSON.stringify(value));
}

async function writePreload(root, source) {
  const file = join(root, 'preload.mjs');
  await writeFile(file, source);
  return file;
}

async function withFixture(name, fn) {
  const root = await mkdtemp(join(tmpdir(), `ssh-mcp-plugin-${name}-`));
  const clients = [];
  const connect = async ({ cwd = root, env = {}, preload } = {}) => {
    const client = new Client({ name: 'plugin-contract-test', version: '1' });
    clients.push(client);
    const args = [];
    if (preload) args.push('--import', pathToFileURL(preload).href);
    args.push(pluginEntry);
    await client.connect(new StdioClientTransport({
      command: process.execPath,
      args,
      cwd,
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

function assertValidationError(reply) {
  assert.equal(reply.isError, true);
  assert.match(reply.content?.[0]?.text ?? '', /validation error|invalid/i);
}

async function readLog(file) {
  try {
    const text = await readFile(file, 'utf8');
    return text.trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

function genericCallPreload({ logFile } = {}) {
  return `import { appendFile } from 'node:fs/promises';
import { RemoteAgentClient } from ${JSON.stringify(remoteClientUrl)};
RemoteAgentClient.prototype.call = async function (action, request, options) {
  ${logFile ? `await appendFile(${JSON.stringify(logFile)}, JSON.stringify({ action, request }) + '\\n');` : ''}
  if (action === 'maintenance') return {};
  return { action, request, options };
};`;
}

it('plugin discovery keeps cursor policy and caps both search and find before host timeout', async () => {
  await withFixture('search-budget', async ({ root, connect }) => {
    await writeSsh(root);
    await writeProfile(root, '.ssh-mcp-workspace.json', profile({
      policy: { search: { timeBudgetMs: 60000 } },
    }));
    const preload = await writePreload(root, genericCallPreload() + `
const timeout = AbortSignal.timeout;
let deadline;
AbortSignal.timeout = ms => ms === 25000 ? (deadline = new AbortController()).signal : timeout(ms);
const call = RemoteAgentClient.prototype.call;
RemoteAgentClient.prototype.call = async function(action, request, options) {
  if (request.pattern === 'hang') {
    deadline.abort();
    return new Promise(() => {});
  }
  return call.call(this, action, request, options);
};`);
    const client = await connect({ preload });
    const query = (name, pattern) => client.callTool({
      name, arguments: { pattern }, _meta: { session_id: 'session', workspace_path: root },
    }, undefined, { timeout: 2000 });
    for (const tool of ['remote_search', 'remote_find']) {
      const result = parseResult(await query(tool, 'ordinary'));
      assert.equal(result.request.scanBudgetMs, 60000);
      assert.equal(result.request.hostBudgetMs, 20000);
      assert.equal(result.options.timeoutMs, 25000);
      expectError(await query(tool, 'hang'), 'SCAN_TIME_LIMIT');
    }
  });
});

function taskFakePreload({ logFile, failTaskStart = false } = {}) {
  return `import { appendFile } from 'node:fs/promises';
import { RemoteAgentClient } from ${JSON.stringify(remoteClientUrl)};
let nextJob = 1;
RemoteAgentClient.prototype.call = async function (action, request, options) {
  options?.beforeSend?.();
  ${logFile
    ? `if (action !== 'maintenance') await appendFile(${JSON.stringify(logFile)}, JSON.stringify({ action, request }) + '\\n');`
    : ''}
  if (action === 'maintenance') return {};
  if (action === 'task_register') return { jobId: 'job-' + (nextJob++), state: 'prepared' };
  if (action === 'task_start') {
    ${failTaskStart
      ? `throw Object.assign(new Error('task_start response was lost'), { code: 'COMMAND_TIMEOUT' });`
      : `return { jobId: request.jobId, state: 'starting' };`}
  }
  if (action === 'status') return { jobId: request.jobId, state: 'running' };
  if (action === 'output') return { jobId: request.jobId, state: 'running', terminal: false,
    stdout: { data: '', nextOffset: 0, hasMore: false }, stderr: { data: '', nextOffset: 0, hasMore: false } };
  if (action === 'ack') return { jobId: request.jobId, acknowledged: true };
  if (action === 'cancel') return { jobId: request.jobId, state: 'cancelled' };
  throw new Error('Unexpected remote action: ' + action);
};`;
}

it('registers the plugin-global workspace MCP in .mcp.json next to setup and ships the build entry', async () => {
  const mcp = JSON.parse(await readFile(join(repoRoot, '.mcp.json'), 'utf8'));
  assert.deepEqual(mcp.mcpServers['ssh-mcp-setup'], {
    type: 'stdio',
    command: 'node',
    args: ['${ZCODE_PLUGIN_ROOT}/build/index.js', '--setup'],
  });
  const workspace = mcp.mcpServers['ssh-mcp-workspace'];
  assert.ok(workspace, 'ssh-mcp-workspace must be registered');
  assert.equal(workspace.type, 'stdio');
  assert.equal(workspace.command, 'node');
  assert.deepEqual(workspace.args, ['${ZCODE_PLUGIN_ROOT}/build/core/plugin-workspace-server.js']);
  await access(join(repoRoot, 'build/core/plugin-workspace-server.js'));
});

it('advertises the plugin tool surface with strict remote_bash schema, annotations and plugin guidance', async () => {
  await withFixture('tools', async ({ root, connect }) => {
    await writeSsh(root);
    await writeProfile(root, '.ssh-mcp-workspace.json', profile({ workspaceId: 'ws-tools' }));
    const logFile = join(root, 'remote.log');
    const preload = await writePreload(root, taskFakePreload({ logFile }));
    const client = await connect({ preload });

    const tools = await client.listTools();
    const definitionBytes = Buffer.byteLength(JSON.stringify(tools.tools), 'utf8');
    assert.ok(definitionBytes <= 20 * 1024, `plugin tool definitions exceed 20 KiB: ${definitionBytes}`);
    const names = new Set(tools.tools.map(tool => tool.name));
    for (const name of ['remote_bash', 'remote_bindings', 'remote_service', 'remote_help', 'remote_workspace',
      'remote_read', 'remote_edit', 'remote_write', 'remote_list', 'remote_find', 'remote_search',
      'remote_upload', 'remote_download', 'remote_wait', 'remote_output', 'remote_status',
      'remote_cancel', 'remote_ack', 'remote_pending', 'remote_transfer_pending']) {
      assert.ok(names.has(name), `missing tool ${name}`);
    }

    const bash = tools.tools.find(tool => tool.name === 'remote_bash');
    assert.deepEqual(Object.keys(bash.inputSchema.properties),
      ['intent', 'command', 'binding', 'cwd', 'env', 'executionTimeoutMs', 'maxOutputBytes', 'sessionId']);
    assert.deepEqual([...bash.inputSchema.required].sort(), ['command', 'intent']);
    assert.equal(bash.inputSchema.properties.intent.maxLength, 500);
    assert.equal(bash.annotations.readOnlyHint, false);
    assert.equal(bash.annotations.destructiveHint, true);
    assert.equal(bash.annotations.idempotentHint, false);

    const bindings = tools.tools.find(tool => tool.name === 'remote_bindings');
    assert.equal(bindings.annotations.readOnlyHint, true);
    assert.equal(bindings.annotations.destructiveHint, false);
    const service = tools.tools.find(tool => tool.name === 'remote_service');
    assert.equal(service.annotations.readOnlyHint, true);
    assert.equal(service.annotations.destructiveHint, false);

    for (const name of ['remote_workspace', 'remote_read', 'remote_list', 'remote_find', 'remote_search',
      'remote_edit', 'remote_write', 'remote_upload', 'remote_download', 'remote_transfer_pending',
      'remote_pending', 'remote_status', 'remote_output', 'remote_wait', 'remote_cancel', 'remote_ack']) {
      const tool = tools.tools.find(entry => entry.name === name);
      assert.ok(tool.inputSchema.properties.binding, `${name} exposes optional binding`);
      const required = tool.inputSchema.required ?? [];
      assert.equal(required.includes('binding'), false, `${name} does not require binding`);
      assert.equal(required.includes('sessionId'), false, `${name} does not require sessionId`);
    }
    assert.equal((bash.inputSchema.required ?? []).includes('sessionId'), false);
    assert.deepEqual(tools.tools.find(tool => tool.name === 'remote_help').inputSchema.required ?? [], []);
    assert.deepEqual(tools.tools.find(tool => tool.name === 'remote_bindings').inputSchema.required ?? [], []);

    for (const args of [
      { intent: '', command: 'echo ok' },
      { intent: '   ', command: 'echo ok' },
      { intent: 'purpose', command: '' },
      { intent: 'purpose', command: '   ' },
      { intent: 'purpose' },
      { command: 'echo ok' },
      { intent: 'x'.repeat(501), command: 'echo ok' },
      { intent: 'purpose', command: 'echo ok', binding: '' },
      { intent: 'purpose', command: 'echo ok', executionTimeoutMs: 0 },
      { intent: 'purpose', command: 'echo ok', maxOutputBytes: -1 },
    ]) {
      const reply = await client.callTool({ name: 'remote_bash', arguments: args,
        _meta: { session_id: 'sess-validation', workspace_path: root } });
      assertValidationError(reply);
    }
    assert.deepEqual(await readLog(logFile), [], 'rejected remote_bash calls never reach the remote');

    const helpReply = await client.callTool({ name: 'remote_help', arguments: {} });
    assert.equal(helpReply.isError, undefined, helpReply.content?.[0]?.text);
    const { guide } = parseResult(helpReply);
    for (const keyword of ['remote_bash', 'remote_bindings', 'remote_service', 'remote_wait',
      'remote_output', 'remote_status', 'remote_ack', 'binding', '10']) {
      assert.ok(guide.includes(keyword), `plugin guide covers ${keyword}`);
    }
    assert.match(guide, /共享等待服务|shared wait service/);
    assert.match(guide, /唤醒|wake/);
    assert.match(guide, /UserPromptSubmit.*10 条/);
    assert.match(guide, /remote_pending/);
    assert.match(guide, /ssh-mcp-job service/);
    assert.match(guide, /传输[^\n]*共享等待服务|共享等待服务[^\n]*传输/);
    assert.doesNotMatch(guide, /run_in_background/);
    assert.doesNotMatch(guide, /ssh-mcp-job run/);
    assert.doesNotMatch(guide, /原生后台\s*Shell/i);

    const wait = tools.tools.find(tool => tool.name === 'remote_wait');
    assert.match(wait.description, /short|短观察/i);
    assert.match(wait.description, /wake|唤醒/i);
    assert.doesNotMatch(wait.description, /native background Shell|run_in_background/i);
  });
});

it('discovers bindings, rejects ambiguity, selects by name or workspaceId and surfaces invalid profiles safely', async () => {
  await withFixture('bindings', async ({ root, connect }) => {
    await writeSsh(root);
    await writeProfile(root, '.ssh-mcp-workspace.alpha.json',
      profile({ workspaceId: 'ws-alpha', bindingName: 'alpha', remoteRoot: '/alpha-root', localStateDir: './state-alpha' }));
    await writeProfile(root, '.ssh-mcp-workspace.beta.json',
      profile({ workspaceId: 'ws-beta', bindingName: 'beta', remoteRoot: '/beta-root', localStateDir: './state-beta' }));
    const preload = await writePreload(root, genericCallPreload());
    const client = await connect({ preload });
    const meta = { session_id: 'sess-bindings', workspace_path: root };
    const workspaceCall = async (args = {}, extra = meta) => {
      const reply = await client.callTool({ name: 'remote_workspace', arguments: args, _meta: extra });
      assert.equal(reply.isError, undefined, reply.content?.[0]?.text);
      return parseResult(reply);
    };

    const ambiguous = await client.callTool({ name: 'remote_workspace', arguments: {}, _meta: meta });
    const ambiguousBody = expectError(ambiguous, 'BINDING_REQUIRED');
    assert.equal(ambiguousBody.bindings.length, 2);
    assert.deepEqual(ambiguousBody.bindings.map(binding => binding.bindingName).sort(), ['alpha', 'beta']);
    for (const summary of ambiguousBody.bindings) {
      assert.equal(summary.valid, true);
      assert.equal(summary.isDefault, false);
      assert.equal(summary.connectionName, 'conn');
      assert.ok(isAbsolute(summary.profilePath));
      assert.equal(typeof summary.workspaceId, 'string');
      assert.equal(typeof summary.remoteRoot, 'string');
    }
    assert.ok(!JSON.stringify(ambiguous).includes(fixturePassword));

    const listedReply = await client.callTool({ name: 'remote_bindings', arguments: {} });
    assert.equal(listedReply.isError, undefined, listedReply.content?.[0]?.text);
    const listed = parseResult(listedReply);
    assert.equal(listed.workspaceRoot, resolve(root));
    assert.equal(listed.defaultBinding, null);
    assert.equal(listed.bindings.length, 2);
    assert.ok(listed.bindings.every(binding => binding.valid === true && binding.isDefault === false));

    const alpha = await workspaceCall({ binding: 'alpha' });
    assert.equal(alpha.request.workspaceRoot, '/alpha-root');
    const betaById = await workspaceCall({ binding: 'ws-beta' });
    assert.equal(betaById.request.workspaceRoot, '/beta-root');

    const unknown = await client.callTool({ name: 'remote_workspace', arguments: { binding: 'missing' }, _meta: meta });
    const unknownBody = expectError(unknown, 'BINDING_NOT_FOUND');
    assert.deepEqual(unknownBody.bindings.map(binding => binding.bindingName).sort(), ['alpha', 'beta']);
  });

  await withFixture('single-unnamed', async ({ root, connect }) => {
    await writeSsh(root);
    await writeProfile(root, '.ssh-mcp-workspace.json', profile({ workspaceId: 'ws-unnamed', remoteRoot: '/unnamed-root' }));
    const preload = await writePreload(root, genericCallPreload());
    const client = await connect({ preload });
    const meta = { session_id: 'sess-single', workspace_path: root };

    const listedReply = await client.callTool({ name: 'remote_bindings', arguments: {} });
    const listed = parseResult(listedReply);
    assert.equal(listed.defaultBinding, 'ws-unnamed');
    assert.equal(listed.bindings.length, 1);
    assert.equal(listed.bindings[0].bindingName, null);
    assert.equal(listed.bindings[0].workspaceId, 'ws-unnamed');
    assert.equal(listed.bindings[0].isDefault, true);
    assert.equal(listed.bindings[0].valid, true);
    assert.equal(listed.bindings[0].profilePath, join(root, '.ssh-mcp-workspace.json'));

    const workspaceReply = await client.callTool({ name: 'remote_workspace', arguments: {}, _meta: meta });
    assert.equal(workspaceReply.isError, undefined, workspaceReply.content?.[0]?.text);
    assert.equal(parseResult(workspaceReply).request.workspaceRoot, '/unnamed-root');
  });

  await withFixture('single-named', async ({ root, connect }) => {
    await writeSsh(root);
    // The filename suffix defines the binding name even when the profile omits bindingName.
    await writeProfile(root, '.ssh-mcp-workspace.alpha.json',
      profile({ workspaceId: 'ws-alpha', remoteRoot: '/named-root' }));
    const preload = await writePreload(root, genericCallPreload());
    const client = await connect({ preload });
    const listed = parseResult(await client.callTool({ name: 'remote_bindings', arguments: {} }));
    assert.equal(listed.defaultBinding, 'alpha');
    assert.equal(listed.bindings.length, 1);
    assert.equal(listed.bindings[0].bindingName, 'alpha');
    assert.equal(listed.bindings[0].workspaceId, 'ws-alpha');
    assert.equal(listed.bindings[0].isDefault, true);
    const reply = await client.callTool({ name: 'remote_workspace', arguments: {},
      _meta: { session_id: 'sess-named', workspace_path: root } });
    assert.equal(reply.isError, undefined, reply.content?.[0]?.text);
    assert.equal(parseResult(reply).request.workspaceRoot, '/named-root');
  });

  await withFixture('no-profile', async ({ root, connect }) => {
    const preload = await writePreload(root, genericCallPreload());
    const client = await connect({ preload });
    const listed = parseResult(await client.callTool({ name: 'remote_bindings', arguments: {} }));
    assert.deepEqual(listed, { workspaceRoot: resolve(root), bindings: [], defaultBinding: null });
    const help = await client.callTool({ name: 'remote_help', arguments: {} });
    assert.equal(help.isError, undefined, help.content?.[0]?.text);
    assert.match(parseResult(help).guide, /remote_bash/);
    const reply = await client.callTool({ name: 'remote_workspace', arguments: {},
      _meta: { session_id: 'sess-none', workspace_path: root } });
    const body = expectError(reply, 'WORKSPACE_NOT_CONFIGURED');
    assert.deepEqual(body.bindings, []);
  });

  await withFixture('invalid-profile', async ({ root, connect }) => {
    await writeSsh(root);
    await writeFile(join(root, '.ssh-mcp-workspace.broken.json'),
      `{"workspaceId":"broken","password":"${fixturePassword}"`);
    await writeProfile(root, '.ssh-mcp-workspace.conflict.json',
      profile({ workspaceId: 'ws-conflict', bindingName: 'other' }));
    const preload = await writePreload(root, genericCallPreload());
    const client = await connect({ preload });

    const listedReply = await client.callTool({ name: 'remote_bindings', arguments: {} });
    assert.equal(listedReply.isError, undefined, listedReply.content?.[0]?.text);
    const listed = parseResult(listedReply);
    assert.equal(listed.defaultBinding, null);
    assert.equal(listed.bindings.length, 2);
    const byFile = Object.fromEntries(listed.bindings.map(binding => [binding.profileFileName, binding]));
    assert.equal(byFile['.ssh-mcp-workspace.broken.json'].valid, false);
    assert.equal(byFile['.ssh-mcp-workspace.broken.json'].error.code, 'BINDING_PROFILE_INVALID');
    assert.equal(byFile['.ssh-mcp-workspace.conflict.json'].valid, false);
    assert.equal(byFile['.ssh-mcp-workspace.conflict.json'].error.code, 'BINDING_NAME_CONFLICT');
    assert.ok(!JSON.stringify(listed).includes(fixturePassword));

    const reply = await client.callTool({ name: 'remote_workspace', arguments: {},
      _meta: { session_id: 'sess-invalid', workspace_path: root } });
    const body = expectError(reply, 'BINDING_CONFIG_INVALID');
    assert.equal(body.bindings.length, 2);
    assert.ok(!JSON.stringify(reply).includes(fixturePassword));
  });
});

it('resolves the workspace root from request metadata before environment then cwd', async () => {
  await withFixture('workspace-root', async ({ root, connect }) => {
    const dirA = join(root, 'dir-a');
    const dirB = join(root, 'dir-b');
    const dirC = join(root, 'dir-c');
    for (const [dir, id] of [[dirA, 'ws-a'], [dirB, 'ws-b'], [dirC, 'ws-c']]) {
      await mkdir(dir, { recursive: true });
      await writeSsh(dir);
      await writeProfile(dir, '.ssh-mcp-workspace.json', profile({ workspaceId: id }));
    }
    const client = await connect({
      cwd: dirC,
      env: { ZCODE_PROJECT_DIR: dirA, CLAUDE_PROJECT_DIR: dirB },
    });
    const workspaceRoot = async extra => {
      const reply = await client.callTool({ name: 'remote_bindings', arguments: {}, ...(extra ? { _meta: extra } : {}) });
      assert.equal(reply.isError, undefined, reply.content?.[0]?.text);
      return parseResult(reply).workspaceRoot;
    };
    assert.equal(await workspaceRoot(), resolve(dirA));
    assert.equal(await workspaceRoot({ workspace_path: dirB }), resolve(dirB));
    assert.equal(await workspaceRoot({ 'com.zcode/request-context': { workspace_path: dirA } }), resolve(dirA));
    assert.equal(await workspaceRoot({ workspace_path: dirB, 'com.zcode/request-context': { workspace_path: dirA } }), resolve(dirB));

    const cwdClient = await connect({ cwd: dirB });
    const cwdReply = await cwdClient.callTool({ name: 'remote_bindings', arguments: {} });
    assert.equal(cwdReply.isError, undefined, cwdReply.content?.[0]?.text);
    assert.equal(parseResult(cwdReply).workspaceRoot, resolve(dirB));
  });
});

it('infers session identity from request metadata and only permits a matching or fallback explicit ID', async () => {
  await withFixture('session', async ({ root, connect }) => {
    await writeSsh(root);
    const profilePath = join(root, '.ssh-mcp-workspace.json');
    await writeProfile(root, '.ssh-mcp-workspace.json', profile({ workspaceId: 'ws-session' }));
    const logFile = join(root, 'remote.log');
    const preload = await writePreload(root, taskFakePreload({ logFile }));
    const client = await connect({ preload });
    const meta = { session_id: 'sess-meta', workspace_path: root };

    // No sessionId argument: inferred from _meta.session_id; subagent runtime_scope still uses session_id.
    const started = await client.callTool({ name: 'remote_bash', arguments: { intent: 'first', command: 'echo one' },
      _meta: { ...meta, runtime_scope: 'subagent' } });
    assert.equal(started.isError, undefined, started.content?.[0]?.text);
    const first = parseResult(started);
    assert.equal(first.sessionId, 'sess-meta');
    assert.equal(first.jobId, 'job-1');

    const conflict = await client.callTool({ name: 'remote_bash',
      arguments: { intent: 'blocked', command: 'echo blocked', sessionId: 'sess-explicit' }, _meta: meta });
    expectError(conflict, 'SESSION_SCOPE_MISMATCH');
    const explicit = await client.callTool({ name: 'remote_bash',
      arguments: { intent: 'second', command: 'echo two', sessionId: 'sess-explicit' } });
    assert.equal(explicit.isError, undefined, explicit.content?.[0]?.text);
    const second = parseResult(explicit);
    assert.equal(second.sessionId, 'sess-explicit');
    assert.equal(second.jobId, 'job-2');

    // Nested request-context session_id is accepted too.
    const nested = await client.callTool({ name: 'remote_bash', arguments: { intent: 'third', command: 'echo three' },
      _meta: { 'com.zcode/request-context': { session_id: 'sess-nested', workspace_path: root } } });
    assert.equal(nested.isError, undefined, nested.content?.[0]?.text);
    assert.equal(parseResult(nested).sessionId, 'sess-nested');

    // Missing session identity is a structured error; root_session_id is not a substitute.
    const missing = await client.callTool({ name: 'remote_pending', arguments: {},
      _meta: { workspace_path: root, root_session_id: 'root-only' } });
    expectError(missing, 'SESSION_ID_REQUIRED');
    const missingDirect = await client.callTool({ name: 'remote_bash', arguments: { intent: 'x', command: 'echo x' } });
    expectError(missingDirect, 'SESSION_ID_REQUIRED');

    const pendingOwn = parseResult(await client.callTool({ name: 'remote_pending', arguments: {}, _meta: meta }));
    assert.deepEqual(pendingOwn.tasks.map(task => task.jobId), ['job-1']);
    const pendingOther = parseResult(await client.callTool({ name: 'remote_pending', arguments: {},
      _meta: { session_id: 'sess-other', workspace_path: root } }));
    assert.deepEqual(pendingOther.tasks, []);
    const transfersOffline = await client.callTool({ name: 'remote_transfer_pending', arguments: {}, _meta: meta });
    assert.equal(transfersOffline.isError, undefined, transfersOffline.content?.[0]?.text);
    assert.deepEqual(parseResult(transfersOffline).transfers, []);

    const otherMeta = { session_id: 'sess-other', workspace_path: root };
    for (const [tool, extraArgs] of [
      ['remote_status', {}],
      ['remote_output', {}],
      ['remote_wait', { waitTimeoutMs: 0 }],
      ['remote_cancel', {}],
      ['remote_ack', {}],
    ]) {
      const reply = await client.callTool({ name: tool, arguments: { jobId: 'job-1', ...extraArgs }, _meta: otherMeta });
      expectError(reply, 'TASK_SCOPE_MISMATCH');
    }

    for (const name of ['remote_status', 'remote_output', 'remote_cancel', 'remote_ack']) {
      const reply = await client.callTool({ name, arguments: { jobId: 'job-1', sessionId: 'sess-meta' }, _meta: otherMeta });
      expectError(reply, 'SESSION_SCOPE_MISMATCH');
    }
  });
});

it('remote_bash stops before task_start when the registration outlives the 25s request budget', async () => {
  await withFixture('start-budget', async ({ root, connect }) => {
    await writeSsh(root);
    await writeProfile(root, '.ssh-mcp-workspace.json', profile());
    const log = join(root, 'actions');
    const preload = await writePreload(root, `
import { appendFile } from 'node:fs/promises';
import { RemoteAgentClient } from ${JSON.stringify(remoteClientUrl)};
const deadline = new AbortController(), original = AbortSignal.timeout;
AbortSignal.timeout = ms => ms === 25000 ? deadline.signal : original(ms);
RemoteAgentClient.prototype.call = async (action, request, options) => {
  options?.beforeSend?.();
  await appendFile(${JSON.stringify(log)}, action + '\\n');
  if (action === 'task_register') deadline.abort();
  return { jobId: 'never-start' };
};`);
    const client = await connect({ preload });
    const meta = { session_id: 'user', workspace_path: root };
    const result = await client.callTool({ name: 'remote_bash', arguments: { intent: 'probe', command: 'true' }, _meta: meta });
    expectError(result, 'START_NOT_SENT');
    const pending = parseResult(await client.callTool({ name: 'remote_pending', arguments: {}, _meta: meta }));
    assert.deepEqual(pending.tasks, []);
    assert.equal((await readFile(log, 'utf8')).trim(), 'task_register');
  });
});

it('remote_bash returns jobId on deadline after SSH dispatch, then persists the late receipt and inbox', async () => {
  await withFixture('start-late', async ({ root, connect }) => {
    await writeSsh(root);
    const path = join(root, '.ssh-mcp-workspace.json');
    await writeProfile(root, '.ssh-mcp-workspace.json', profile());
    const preload = await writePreload(root, `
import { RemoteAgentClient } from ${JSON.stringify(remoteClientUrl)};
import { setTimeout as delay } from 'node:timers/promises';
const deadline = new AbortController(), original = AbortSignal.timeout;
AbortSignal.timeout = ms => ms === 25000 ? deadline.signal : original(ms);
RemoteAgentClient.prototype.call = async (action, request, options) => {
  options?.beforeSend?.();
  if (action === 'task_start') {
    deadline.abort();
    await delay(150);
  }
  return { jobId: 'late' };
};`);
    const client = await connect({ preload });
    const result = await client.callTool({ name: 'remote_bash', arguments: { intent: 'probe', command: 'true' },
      _meta: { session_id: 'user', workspace_path: root } });
    assert.equal(expectError(result, 'START_UNCONFIRMED').jobId, 'late');
    const config = await loadWorkspaceConfig(path);
    const dir = join(identityStateDirectory(config.localStateDir, config.identity), 'tasks', 'late');
    const inbox = join(root, 'service-state', 'inbox');
    for (let n = 0; n < 100 && !(await readdir(inbox).catch(() => [])).length; ++n) {
      await new Promise(done => setTimeout(done, 20));
    }
    assert.equal((await readdir(inbox)).length, 1);
    assert.deepEqual(JSON.parse(await readFile(join(dir, 'started.json'), 'utf8')), { confirmed: true });
  });
});

it('online tools finish before maintenance and coalesce it across calls', async () => {
  await withFixture('background-maintenance', async ({ root, connect }) => {
    await writeSsh(root);
    await writeProfile(root, '.ssh-mcp-workspace.json', profile());
    const log = join(root, 'runs');
    const release = join(root, 'release');
    const url = new URL('../build/services/maintenance.js', import.meta.url).href;
    const preload = await writePreload(root, `
import { access as exists, appendFile as log } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { MaintenanceService } from ${JSON.stringify(url)};
MaintenanceService.prototype.maybeMaintain = async function () {
  await log(${JSON.stringify(log)}, 'start\\n');
  while (!await exists(${JSON.stringify(release)}).then(() => true, () => false)) await delay(10);
  throw new Error('ignored maintenance failure');
};
${genericCallPreload()}`);
    const client = await connect({ preload });
    try {
      for (let n = 0; n < 2; n++) {
        const reply = await client.callTool({ name: 'remote_workspace', arguments: {},
          _meta: { workspace_path: root, session_id: 'user' } }, undefined, { timeout: 2000 });
        assert.equal(reply.isError, undefined);
      }
      for (let n = 0; n < 100 && !(await readFile(log, 'utf8').catch(() => '')); ++n) {
        await new Promise(done => setTimeout(done, 10));
      }
      assert.equal(await readFile(log, 'utf8'), 'start\n');
    } finally { await writeFile(release, ''); }
  });
});

it('remote_bash registers then starts a durable task, returns immediately and writes an idempotent inbox record', async () => {
  await withFixture('remote-bash', async ({ root, connect }) => {
    await writeSsh(root);
    const profilePath = join(root, '.ssh-mcp-workspace.alpha.json');
    await writeProfile(root, '.ssh-mcp-workspace.alpha.json',
      profile({ workspaceId: 'ws-alpha', bindingName: 'alpha', remoteRoot: '/srv/project', localStateDir: './state-alpha' }));
    const logFile = join(root, 'remote.log');
    const preload = await writePreload(root, taskFakePreload({ logFile }));
    const client = await connect({ preload });
    const meta = { session_id: 'sess-bash', workspace_path: root };

    const startedAt = Date.now();
    const reply = await client.callTool({ name: 'remote_bash', arguments: {
      intent: 'run tests',
      command: 'npm test',
      cwd: 'sub/dir',
      env: { FOO: 'bar' },
      executionTimeoutMs: 12345,
      maxOutputBytes: 54321,
    }, _meta: meta });
    assert.equal(reply.isError, undefined, reply.content?.[0]?.text);
    assert.ok(Date.now() - startedAt < 5000, 'remote_bash returns without waiting for completion');
    const body = parseResult(reply);
    assert.equal(body.jobId, 'job-1');
    assert.equal(body.state, 'starting');
    assert.equal(body.binding, 'alpha');
    assert.equal(body.workspaceId, 'ws-alpha');
    assert.equal(body.sessionId, 'sess-bash');
    assert.equal(body.intent, 'run tests');
    assert.match(body.message, /shared wait service|共享等待服务/i);
    assert.match(body.message, /remote_output/);
    assert.match(body.message, /remote_ack/);
    assert.match(body.message, /remote_wait/);
    assert.equal(body.registration.status, 'recorded');
    const expectedRegistrationId = createHash('sha256')
      .update(JSON.stringify(['ws-alpha', 'job-1'])).digest('hex');
    assert.equal(body.registration.registrationId, expectedRegistrationId);
    assert.equal(body.warning, undefined);

    const calls = await readLog(logFile);
    assert.deepEqual(calls.map(call => call.action), ['task_register', 'task_start']);
    assert.equal(calls[0].request.protocol, 2);
    assert.equal(calls[0].request.command, 'npm test');
    assert.equal(calls[0].request.cwd, '/srv/project/sub/dir');
    assert.deepEqual(calls[0].request.env, { FOO: 'bar' });
    assert.equal(calls[0].request.executionTimeoutMs, 12345);
    assert.equal(calls[0].request.maxOutputBytes, 54321);
    assert.deepEqual(calls[1].request, { protocol: 2, jobId: 'job-1' });

    const config = await loadWorkspaceConfig(profilePath);
    const taskDir = join(identityStateDirectory(config.localStateDir, config.identity), 'tasks', 'job-1');
    const record = JSON.parse(await readFile(join(taskDir, 'record.json'), 'utf8'));
    assert.equal(record.protocol, 2);
    assert.equal(record.jobId, 'job-1');
    assert.equal(record.workspaceId, config.identity, 'task records keep the existing identity-based workspace key');
    assert.equal(record.sessionId, 'sess-bash');
    assert.equal(record.command, 'npm test');
    assert.equal(record.cwd, '/srv/project/sub/dir');
    assert.deepEqual(record.env, { FOO: 'bar' });
    assert.equal(record.executionTimeoutMs, 12345);
    assert.equal(record.maxOutputBytes, 54321);
    assert.deepEqual(JSON.parse(await readFile(join(taskDir, 'started.json'), 'utf8')), { confirmed: true });

    const stateDir = join(root, 'service-state');
    const inboxDir = join(stateDir, 'inbox');
    const inboxFiles = await readdir(inboxDir);
    assert.deepEqual(inboxFiles, [`${expectedRegistrationId}.json`]);
    const inboxPath = join(inboxDir, inboxFiles[0]);
    const registration = JSON.parse(await readFile(inboxPath, 'utf8'));
    assert.equal(registration.schemaVersion, 1);
    assert.equal(registration.kind, 'task');
    assert.equal(registration.registrationId, expectedRegistrationId);
    assert.equal(registration.profilePath, profilePath);
    assert.equal(registration.workspaceId, 'ws-alpha');
    assert.equal(registration.bindingName, 'alpha');
    assert.equal(registration.sessionId, 'sess-bash');
    assert.equal(registration.jobId, 'job-1');
    assert.equal(registration.intent, 'run tests');
    assert.equal(registration.createdAt, record.createdAt);
    assert.deepEqual(registration.completionEventRule, {
      version: 1,
      eventIdSource: 'task_service_status_terminal',
      eventIdDerivation: 'sha256(JSON.stringify([workspaceId, jobId, state, completedAt]))',
    });
    assert.equal(registration.path, undefined);
    assert.equal(registration.eventId, undefined, 'task eventId remains generated by TaskService.status');
    if (process.platform !== 'win32') assert.equal((await stat(inboxPath)).mode & 0o777, 0o600);

    // A second call without cwd defaults to remoteRoot, like CLI `run`.
    const secondReply = await client.callTool({ name: 'remote_bash',
      arguments: { intent: 'default cwd', command: 'echo second' }, _meta: meta });
    assert.equal(secondReply.isError, undefined, secondReply.content?.[0]?.text);
    const second = parseResult(secondReply);
    assert.equal(second.jobId, 'job-2');
    const secondCalls = (await readLog(logFile)).filter(call => call.action === 'task_register');
    assert.equal(secondCalls.at(-1).request.cwd, '/srv/project');
    assert.equal((await readdir(inboxDir)).length, 2);
  });
});

it('remote_bash preserves jobId on start errors, reports inbox failures without losing the task, and enforces command policies', async () => {
  await withFixture('remote-bash-failures', async ({ root, connect }) => {
    await writeSsh(root);
    await writeProfile(root, '.ssh-mcp-workspace.json', profile({ workspaceId: 'ws-fail' }));
    const blockedState = join(root, 'blocked-state');
    await writeFile(blockedState, 'not a directory');
    const logFile = join(root, 'remote.log');
    const preload = await writePreload(root, taskFakePreload({ logFile }));
    const client = await connect({ preload, env: { SSH_MCP_SERVICE_STATE_DIR: blockedState } });
    const meta = { session_id: 'sess-fail', workspace_path: root };

    const reply = await client.callTool({ name: 'remote_bash',
      arguments: { intent: 'inbox failure', command: 'echo ok' }, _meta: meta });
    assert.equal(reply.isError, undefined, reply.content?.[0]?.text);
    const body = parseResult(reply);
    assert.equal(body.jobId, 'job-1');
    assert.equal(body.registration.status, 'failed');
    assert.equal(body.registration.code, 'INBOX_WRITE_FAILED');
    assert.equal(typeof body.warning, 'string');
    assert.match(body.warning, /job-1/);
    const config = await loadWorkspaceConfig(join(root, '.ssh-mcp-workspace.json'));
    const recordPath = join(identityStateDirectory(config.localStateDir, config.identity), 'tasks', 'job-1', 'record.json');
    assert.equal(JSON.parse(await readFile(recordPath, 'utf8')).jobId, 'job-1');
    assert.equal((await stat(blockedState)).isFile(), true, 'failed inbox state remains untouched');
  });

  await withFixture('remote-bash-unconfirmed', async ({ root, connect }) => {
    await writeSsh(root);
    await writeProfile(root, '.ssh-mcp-workspace.json', profile({ workspaceId: 'ws-unconfirmed' }));
    const logFile = join(root, 'remote.log');
    const preload = await writePreload(root, taskFakePreload({ logFile, failTaskStart: true }));
    const client = await connect({ preload });
    const reply = await client.callTool({ name: 'remote_bash',
      arguments: { intent: 'lost response', command: 'echo ok' },
      _meta: { session_id: 'sess-unconfirmed', workspace_path: root } });
    const body = expectError(reply, 'START_UNCONFIRMED');
    assert.equal(body.jobId, 'job-1');
    const inbox = join(root, 'service-state', 'inbox');
    const files = await readdir(inbox);
    assert.equal(files.length, 1);
    const registration = JSON.parse(await readFile(join(inbox, files[0]), 'utf8'));
    assert.equal(registration.jobId, body.jobId);
    assert.equal(registration.intent, 'lost response');
    assert.equal(registration.sessionId, 'sess-unconfirmed');
    assert.equal(typeof body.message, 'string');
    assert.equal(body.retriable, false);
  });

  await withFixture('remote-bash-policy', async ({ root, connect }) => {
    await writeSsh(root, {
      conn: { host: '127.0.0.1', port: 1, username: 'tester', password: fixturePassword,
        commandWhitelist: ['^echo .*$'], commandBlacklist: ['rm'] },
    });
    await writeProfile(root, '.ssh-mcp-workspace.json', profile({ workspaceId: 'ws-policy' }));
    const logFile = join(root, 'remote.log');
    const preload = await writePreload(root, taskFakePreload({ logFile }));
    const client = await connect({ preload });
    const meta = { session_id: 'sess-policy', workspace_path: root };

    const notWhitelisted = await client.callTool({ name: 'remote_bash',
      arguments: { intent: 'ls', command: 'ls -la' }, _meta: meta });
    expectError(notWhitelisted, 'COMMAND_VALIDATION_FAILED');
    const blacklisted = await client.callTool({ name: 'remote_bash',
      arguments: { intent: 'rm', command: 'echo rm -rf /' }, _meta: meta });
    expectError(blacklisted, 'COMMAND_VALIDATION_FAILED');
    assert.deepEqual(await readLog(logFile), [], 'rejected commands never reach task_register/task_start');

    const allowed = await client.callTool({ name: 'remote_bash',
      arguments: { intent: 'allowed', command: 'echo ok' }, _meta: meta });
    assert.equal(allowed.isError, undefined, allowed.content?.[0]?.text);
    assert.equal(parseResult(allowed).jobId, 'job-1');
    assert.deepEqual((await readLog(logFile)).map(call => call.action), ['task_register', 'task_start']);
  });
});

it('remote_pending merges scoped recovery events offline, including event-only results, without reviving acked jobs', async () => {
  const { writeEvent, offlineTask } = await import('./fixtures/plugin-hooks.mjs');
  await withFixture('pending-ledger', async ({ root, connect }) => {
    await writeSsh(root);
    const name = '.ssh-mcp-workspace.json';
    await writeProfile(root, name, profile({}));
    const path = join(root, name);
    const stateDir = join(root, 'service-state');
    const config = await loadWorkspaceConfig(path);
    for (const jobId of ['duplicate', 'acked']) await offlineTask(path, { jobId });
    await writeFile(join(identityStateDirectory(config.localStateDir, config.identity), 'tasks', 'acked', 'ack.json'),
      JSON.stringify({ jobId: 'acked', acknowledgedAt: new Date().toISOString() }));
    for (const jobId of ['duplicate', 'acked', 'only-event']) {
      await writeEvent(stateDir, path, { jobId, delivery: { status: 'deferred', attempts: 1 } });
    }
    await writeEvent(stateDir, path, { jobId: 'other', sessionId: 'other' });
    await writeEvent(stateDir, path, { jobId: 'foreign', bindingName: 'foreign' });
    await writeEvent(stateDir, path, { jobId: 'confirmed', delivery: { status: 'confirmed', attempts: 1 } });
    const client = await connect();
    const reply = await client.callTool({ name: 'remote_pending', arguments: { sessionId: 'session-own' } });
    const jobs = parseResult(reply).tasks;
    assert.deepEqual(jobs.map(t => t.jobId).sort(), ['duplicate', 'only-event']);
    assert.ok(jobs.every(t => t.deliveryStatus === 'deferred' && t.eventId && t.state === 'exited'));
    await assert.rejects(access(join(stateDir, 'service.json')), { code: 'ENOENT' });
  });
});

it('picks up same-path binding replacements and changed SSH allowlists on the next request', async () => {
  await withFixture('changed', async ({ root, connect }) => {
    await writeSsh(root);
    const file = '.ssh-mcp-workspace.json';
    await writeProfile(root, file, profile({ remoteRoot: '/first' }));
    const client = await connect({ preload: await writePreload(root, genericCallPreload()) });
    const _meta = { session_id: 's', workspace_path: root };
    const workspace = async () => parseResult(await client.callTool({ name: 'remote_workspace', arguments: {}, _meta })).request;
    assert.equal((await workspace()).workspaceRoot, '/first');
    await writeProfile(root, file, profile({ remoteRoot: '/second' }));
    assert.equal((await workspace()).workspaceRoot, '/second');
    await writeSsh(root, { conn: { host: '127.0.0.2', port: 1, username: 'tester',
      password: fixturePassword, allowedRemotePaths: ['/changed'] } });
    assert.deepEqual((await workspace()).allowedRemotePaths, ['/changed']);
  });
});

it('keeps isolated runtime state cached per binding so one binding never disconnects another', async () => {
  await withFixture('isolation', async ({ root, connect }) => {
    await writeSsh(root);
    await writeProfile(root, '.ssh-mcp-workspace.alpha.json',
      profile({ workspaceId: 'ws-alpha', bindingName: 'alpha', remoteRoot: '/alpha', localStateDir: './state-alpha' }));
    await writeProfile(root, '.ssh-mcp-workspace.beta.json',
      profile({ workspaceId: 'ws-beta', bindingName: 'beta', remoteRoot: '/beta', localStateDir: './state-beta' }));
    const logFile = join(root, 'events.log');
    const preload = await writePreload(root, `import { appendFileSync } from 'node:fs';
import { RemoteAgentClient } from ${JSON.stringify(remoteClientUrl)};
import { SSHConnectionManager } from ${JSON.stringify(sshManagerUrl)};
const log = ${JSON.stringify(logFile)};
let nextInstance = 1;
let nextJob = 1;
const record = event => appendFileSync(log, JSON.stringify(event) + '\\n');
const originalCreate = SSHConnectionManager.createIsolated;
SSHConnectionManager.createIsolated = function () {
  const manager = originalCreate.call(this);
  const id = nextInstance++;
  const originalSetConfig = manager.setConfig.bind(manager);
  const originalDisconnect = manager.disconnect.bind(manager);
  manager.setConfig = function (configs, defaultName) {
    record({ event: 'setConfig', id });
    return originalSetConfig(configs, defaultName);
  };
  manager.disconnect = function () {
    record({ event: 'disconnect', id });
    return originalDisconnect();
  };
  record({ event: 'create', id });
  return manager;
};
RemoteAgentClient.prototype.call = async function (action, request) {
  if (action === 'maintenance') return {};
  if (action === 'task_register') {
    record({ event: 'remote', action, request });
    return { jobId: 'job-' + (nextJob++), state: 'prepared' };
  }
  if (action === 'task_start') {
    record({ event: 'remote', action, request });
    return { jobId: request.jobId, state: 'starting' };
  }
  throw new Error('Unexpected remote action: ' + action);
};`);
    const client = await connect({ preload });
    const meta = { session_id: 'sess-isolation', workspace_path: root };

    for (const [binding, command] of [['alpha', 'echo a1'], ['beta', 'echo b1'], ['alpha', 'echo a2']]) {
      const reply = await client.callTool({ name: 'remote_bash',
        arguments: { intent: 'isolation', command, binding }, _meta: meta });
      assert.equal(reply.isError, undefined, reply.content?.[0]?.text);
    }
    const events = await readLog(logFile);
    const creates = events.filter(event => event.event === 'create');
    assert.deepEqual(creates.map(event => event.id), [1, 2], 'each binding creates its own isolated manager once');
    const setConfigs = events.filter(event => event.event === 'setConfig');
    assert.deepEqual(setConfigs.map(event => event.id), [1, 2], 'runtime creation is cached per profile');
    const secondCreateIndex = events.findIndex(event => event.event === 'create' && event.id === 2);
    assert.ok(secondCreateIndex >= 0);
    assert.equal(events.slice(secondCreateIndex).some(event => event.event === 'disconnect' && event.id === 1), false,
      'creating or reusing another binding never disconnects the first binding');
    const remoteStarts = events.filter(event => event.event === 'remote' && event.action === 'task_register');
    assert.equal(remoteStarts.length, 3);

    const alphaConfig = await loadWorkspaceConfig(join(root, '.ssh-mcp-workspace.alpha.json'));
    const betaConfig = await loadWorkspaceConfig(join(root, '.ssh-mcp-workspace.beta.json'));
    const alphaJobs = await readdir(join(identityStateDirectory(alphaConfig.localStateDir, alphaConfig.identity), 'tasks'));
    const betaJobs = await readdir(join(identityStateDirectory(betaConfig.localStateDir, betaConfig.identity), 'tasks'));
    assert.deepEqual(alphaJobs.sort(), ['job-1', 'job-3']);
    assert.deepEqual(betaJobs, ['job-2']);
  });
});
