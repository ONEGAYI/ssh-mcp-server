import { it } from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdtemp, mkdir, readFile, readdir, writeFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { spawnSync } from 'node:child_process';
import { legacyV1, legacyV2, legacyV3 } from './legacy-doc-generations.mjs';
import { loadWorkspaceConfig } from '../build/config/workspace.js';
import { TaskService } from '../build/services/task-service.js';
import { taskOriginFor } from '../build/services/task-origin.js';
import { discoverWorkspaceBindings } from '../build/services/plugin-bindings.js';
import { homeEnv, stopService } from './fixtures/plugin-hooks.mjs';
// Namespace import keeps the whole suite runnable while inspect/update land (ticket #18).
import * as setupServer from '../build/core/setup-server.js';
const { configureFromTool, setupFromTool } = setupServer;

// Spawned setup servers must never pick up a default library saved in the
// real home directory; every protocol test points the variable at a missing file.
const noSavedDefault = root => ({ ...process.env, SSH_MCP_SETUP_DEFAULTS: join(root, 'no-defaults.json') });

it('setup advertises an explicit read-only connection listing from the startup JSON library', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ssh-mcp-list-connections-'));
  const client = new Client({ name: 'connection-list-contract', version: '1' });
  try {
    const auth = join(root, 'ssh-config.json');
    const content = JSON.stringify({ eda: { host: 'private.example', port: 22, username: 'private-user', password: 'list-secret', description: 'EDA 仿真服务器' },
      build: { host: 'other.example', port: 22, username: 'private-user', password: 'list-secret' } });
    await writeFile(auth, content);
    await client.connect(new StdioClientTransport({ command: process.execPath,
      args: [fileURLToPath(new URL('../build/index.js', import.meta.url)), '--setup', '--config-file', auth], stderr: 'pipe',
      env: noSavedDefault(root) }));
    const tool = (await client.listTools()).tools.find(entry => entry.name === 'remote_setup');
    assert.ok(tool.inputSchema.properties.action.enum.includes('list_connections'));
    assert.match(tool.description, /list_connections/);
    const reply = await client.callTool({ name: 'remote_setup', arguments: { action: 'list_connections' } });
    assert.equal(reply.isError, undefined, JSON.stringify(reply));
    const result = JSON.parse(reply.content[0].text);
    assert.equal(result.status, 'connections_listed');
    assert.deepEqual(result.connections, ['eda', 'build']);
    assert.deepEqual(result.descriptions, { eda: 'EDA 仿真服务器' }, 'descriptions maps connection names to their optional purpose text');
    assert.doesNotMatch(JSON.stringify(result), /list-secret|private-user|private.example|other.example/);
    assert.match(result.instructions, /\.ssh/);
    assert.deepEqual(await readdir(root), ['ssh-config.json']);
    assert.equal(await readFile(auth, 'utf8'), content);
  } finally { await client.close(); await rm(root, { recursive: true, force: true }); }
});

it('connection listing asks only for a missing JSON path and accepts an explicit library without configuring a binding', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ssh-mcp-list-path-'));
  try {
    // Third argument isolates this call from any default saved in the real
    // home directory: a saved default must not flip this assertion on a
    // machine that actively uses the persistence feature.
    const missing = await setupFromTool({ action: 'list_connections' }, undefined, join(root, 'no-defaults.json'));
    assert.equal(missing.status, 'needs_input');
    assert.deepEqual(missing.questions.map(q => q.fields), [['sshConfigFile']]);
    assert.deepEqual(missing.connections, []);
    assert.match(missing.instructions, /\.ssh/);
    const auth = join(root, 'ssh.json');
    await writeFile(auth, JSON.stringify({ vm: { host: '127.0.0.1', port: 22, username: 'fixture', password: 'fixture' } }));
    const result = await setupFromTool({ action: 'list_connections', sshConfigFile: auth }, join(root, 'not-used.json'));
    assert.deepEqual(result.connections, ['vm']);
    await assert.rejects(setupFromTool({ action: 'list_connections', sshConfigFile: join(root, 'missing.json') }), { code: 'SETUP_INVALID_SSH_CONFIG' });
    await assert.rejects(setupFromTool({ action: 'list_connections', sshConfigFile: 'relative.json' }), { code: 'SETUP_INVALID_PATH' });
    await writeFile(auth, '{}');
    await assert.rejects(setupFromTool({ action: 'list_connections', sshConfigFile: auth }), { code: 'SETUP_INVALID_SSH_CONFIG' });
    assert.deepEqual(await readdir(root), ['ssh.json']);
  } finally { await rm(root, { recursive: true, force: true }); }
});

it('connection choices carry each library entry\'s optional description without changing the name list', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ssh-mcp-list-descriptions-'));
  try {
    const noDefaults = join(root, 'no-defaults.json');
    const library = (file, entries) => writeFile(join(root, file), JSON.stringify(entries));
    const entry = description => ({ host: '127.0.0.1', port: 22, username: 'fixture', password: 'list-secret',
      ...(description === undefined ? {} : { description }) });
    const list = file => setupFromTool({ action: 'list_connections', sshConfigFile: join(root, file) }, undefined, noDefaults);
    // Object form: described, blank and absent entries side by side.
    await library('object.json', { eda: entry('  EDA 仿真服务器  '), build: entry(), plain: entry('   ') });
    const object = await list('object.json');
    assert.deepEqual(object.connections, ['eda', 'build', 'plain']);
    assert.deepEqual(object.descriptions, { eda: 'EDA 仿真服务器' });
    assert.doesNotMatch(JSON.stringify(object), /list-secret|fixture|127\.0\.0\./);
    // Upstream's array form is read the same way.
    await library('array.json', [{ name: 'dev', ...entry('开发机') }]);
    const array = await list('array.json');
    assert.deepEqual(array.connections, ['dev']);
    assert.deepEqual(array.descriptions, { dev: '开发机' });
    // A library without any description still answers with an empty map.
    await library('bare.json', { vm: entry() });
    assert.deepEqual((await list('bare.json')).descriptions, {});
    // A description that is not text marks the library invalid instead of being dropped silently.
    await library('junk.json', { bad: { ...entry(), description: ['not', 'text'] } });
    await assert.rejects(list('junk.json'), { code: 'SETUP_INVALID_SSH_CONFIG' });
    // configure offers the same choices with the descriptions inline.
    const asked = await configureFromTool({ localRoot: root, remoteRoot: '/src', remoteStateDir: '/state',
      sshConfigFile: join(root, 'object.json') }, undefined, noDefaults);
    assert.equal(asked.status, 'needs_input');
    assert.deepEqual(asked.connections, ['eda', 'build', 'plain']);
    assert.deepEqual(asked.descriptions, { eda: 'EDA 仿真服务器' });
    const question = asked.questions.find(q => q.fields.includes('connectionName')).question;
    assert.ok(question.includes('eda（EDA 仿真服务器）、build、plain'), question);
    assert.deepEqual((await readdir(root)).sort(), ['array.json', 'bare.json', 'junk.json', 'object.json'], 'listing and asking write nothing');
  } finally { await rm(root, { recursive: true, force: true }); }
});

it('named bindings coexist as discoverable profiles and plugin recovery sees only the current session tasks', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ssh-mcp-bindings-'));
  const { env, stateDir } = homeEnv(root);
  try {
    const auth = join(root, 'ssh.json');
    await writeFile(auth, JSON.stringify({ eda: { host: '127.0.0.1', port: 1, username: 'test', password: 'test' },
      other: { host: '127.0.0.2', port: 1, username: 'test', password: 'test' } }));
    const common = { localRoot: root, sshConfigFile: auth, remoteStateDir: '/state', localStateDir: join(root, 'state') };
    const inputs = [
      { ...common, connectionName: 'eda', remoteRoot: '/legacy' },
      { ...common, bindingName: 'eda-main', connectionName: 'eda', remoteRoot: '/main' },
      { ...common, bindingName: 'eda-tests', connectionName: 'eda', remoteRoot: '/tests' },
      { ...common, bindingName: 'builder', connectionName: 'other', remoteRoot: '/main' },
    ];
    const results = [];
    for (const input of inputs) results.push(await configureFromTool(input));
    assert.equal(new Set(results.map(r => r.profilePath)).size, 4);
    assert.equal(new Set(results.map(r => r.serverName)).size, 4);
    await assert.rejects(access(join(root, '.zcode')), { code: 'ENOENT' }, 'ZCode setup writes no project .zcode directory');
    const discovery = await discoverWorkspaceBindings(root);
    assert.equal(discovery.profileFiles, 4);
    assert.deepEqual(discovery.bindings.map(binding => binding.profilePath).sort(), results.map(r => r.profilePath).sort());
    const profilesBefore = await Promise.all(results.map(r => readFile(r.profilePath, 'utf8')));
    for (const input of inputs) await configureFromTool(input);
    assert.deepEqual(await Promise.all(results.map(r => readFile(r.profilePath, 'utf8'))), profilesBefore, 'repeated configure keeps profiles byte-identical');
    await assert.rejects(access(join(root, '.zcode')), { code: 'ENOENT' });
    await assert.rejects(configureFromTool({ ...inputs[1], remoteRoot: '/changed' }), { code: 'SETUP_CONFLICT' });
    const jobs = [];
    const unprovenJobs = [];
    const workspaceIds = [];
    for (const result of results) {
      const config = await loadWorkspaceConfig(result.profilePath);
      workspaceIds.push(config.workspaceId);
      let assigned = 0;
      const tasks = new TaskService({ call: async (action, r) => {
        if (action === 'task_register') return { jobId: config.workspaceId + '-job-' + (++assigned), state: 'prepared' };
        return { jobId: r.jobId, state: 'running' };
      } }, config.localStateDir, config.identity);
      const origin = await taskOriginFor(config, 'zcode');
      jobs.push((await tasks.start({ origin, sessionId: 'owner', cwd: config.remoteRoot, command: 'build-' + jobs.length })).jobId);
      await tasks.start({ origin, sessionId: 'someone-else', cwd: config.remoteRoot, command: 'private-other-session' });
      // An unregistered v1 record shares the session and SSH target, but has no proof of the owning project.
      unprovenJobs.push((await tasks.start({ sessionId: 'owner', cwd: config.remoteRoot, command: 'unproven-legacy' })).jobId);
    }
    const hookRun = spawnSync(process.execPath, [fileURLToPath(new URL('../hooks/entry.mjs', import.meta.url)), 'user-prompt-submit'], {
      cwd: root, encoding: 'utf8', timeout: 15000,
      input: JSON.stringify({ hook_event_name: 'UserPromptSubmit', cwd: root, session_id: 'owner' }), env,
    });
    assert.equal(hookRun.status, 0, hookRun.stdout + '\n' + hookRun.stderr);
    const hookOutput = JSON.parse(hookRun.stdout.trim().split('\n').at(-1));
    const context = hookOutput.hookSpecificOutput.additionalContext;
    for (const job of jobs) assert.ok(context.includes(job), 'plugin recovery lists every binding task for this session');
    for (const job of unprovenJobs) assert.ok(!context.includes(job), 'legacy recovery needs proof of the same profile path');
    assert.doesNotMatch(context, /unproven-legacy/);
    for (const result of results) {
      assert.ok(context.includes(JSON.stringify(result.profilePath).slice(1, -1)), 'plugin recovery lists each discovered binding profile');
    }
    for (const workspaceId of workspaceIds) assert.ok(context.includes(workspaceId));
    assert.doesNotMatch(context, /private-other-session/);
    await assert.rejects(access(join(root, '.zcode')), { code: 'ENOENT' }, 'plugin recovery writes no project ZCode config');
    // Issue #31: configure writes no markdown; guidance lives in remote_help.
    for (const name of ['AGENTS.md', 'SSH-WORKSPACE-GUIDE.md', 'CLAUDE.md']) {
      await assert.rejects(readFile(join(root, name)), { code: 'ENOENT' }, name + ' must not be written');
    }
  } finally {
    await stopService(stateDir);
    await rm(root, { recursive: true, force: true });
  }
});

it('rejects unsafe binding names and explicit workspaceId collisions between bindings', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ssh-mcp-binding-rules-'));
  try {
    const auth = join(root, 'ssh.json');
    await writeFile(auth, JSON.stringify({ eda: { host: '127.0.0.1', port: 22, username: 'test', password: 'test' } }));
    const common = { localRoot: root, sshConfigFile: auth, connectionName: 'eda', remoteStateDir: '/state', localStateDir: join(root, 'state') };
    for (const bad of ['eda-main.json', '../escape', 'Eda-Main', 'eda main', '-eda', 'a'.repeat(65)]) {
      await assert.rejects(configureFromTool({ ...common, bindingName: bad, remoteRoot: '/main' }), { code: 'SETUP_INVALID_BINDING' }, bad);
    }
    await configureFromTool({ ...common, bindingName: 'eda-main', remoteRoot: '/main', workspaceId: 'shared-id' });
    await assert.rejects(configureFromTool({ ...common, bindingName: 'eda-tests', remoteRoot: '/tests', workspaceId: 'shared-id' }), { code: 'SETUP_CONFLICT' });
    await assert.rejects(readFile(join(root, '.ssh-mcp-workspace.eda-tests.json')), { code: 'ENOENT' },
      'a rejected binding must not leave a profile file behind');
    const distinct = await configureFromTool({ ...common, bindingName: 'eda-tests', remoteRoot: '/tests' });
    assert.notEqual(distinct.serverName, 'ssh-workspace-shared-id');
    assert.match(distinct.profilePath, /\.ssh-mcp-workspace\.eda-tests\.json$/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

it('setup reuses a startup SSH config and reveals connection names without credentials', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ssh-mcp-presets-'));
  const client = new Client({ name: 'preset-contract', version: '1' });
  try {
    const auth = join(root, 'ssh.json');
    await writeFile(auth, JSON.stringify({ eda: { host: '127.0.0.1', port: 22, username: 'test', password: 'never-show-secret' },
      build: { host: '127.0.0.2', port: 22, username: 'test', password: 'never-show-secret' } }));
    await client.connect(new StdioClientTransport({ command: process.execPath,
      args: [fileURLToPath(new URL('../build/index.js', import.meta.url)), '--setup', '--config-file', auth], stderr: 'pipe',
      env: noSavedDefault(root) }));
    const missing = await client.callTool({ name: 'remote_setup', arguments: {} });
    assert.equal(missing.isError, undefined, JSON.stringify(missing));
    assert.doesNotMatch(JSON.stringify(missing), /never-show-secret/);
    const discovery = JSON.parse(missing.content[0].text);
    assert.deepEqual(discovery.connections, ['eda', 'build']);
    assert.ok(!discovery.questions.some(q => q.fields.includes('privateKey')));
    assert.ok(discovery.questions.some(q => q.fields.includes('connectionName') && q.question.includes('无需另行查证')),
      'connection names are presented as complete choices needing no host lookup');
    const result = await client.callTool({ name: 'remote_setup', arguments: {
      localRoot: root, connectionName: 'build', remoteRoot: '/project', remoteStateDir: '/state' } });
    assert.equal(result.isError, undefined, JSON.stringify(result));
    const profile = JSON.parse(await readFile(JSON.parse(result.content[0].text).profilePath, 'utf8'));
    assert.equal(profile.sshConfigFile, auth);
    assert.equal(profile.connectionName, 'build');
  } finally { await client.close(); await rm(root, { recursive: true, force: true }); }
});

it('setup MCP accepts bindingName and directoryScope through the protocol surface', async t => {
  const root = await mkdtemp(join(tmpdir(), 'ssh-mcp-protocol-bindings-'));
  const client = new Client({ name: 'protocol-binding', version: '1' });
  try {
    const auth = join(root, 'ssh.json');
    await writeFile(auth, JSON.stringify({ eda: { host: '127.0.0.1', port: 22, username: 'test', password: 'fixture' } }));
    await client.connect(new StdioClientTransport({ command: process.execPath,
      args: [fileURLToPath(new URL('../build/index.js', import.meta.url)), '--setup', '--config-file', auth], stderr: 'pipe',
      env: noSavedDefault(root) }));
    const tool = (await client.listTools()).tools.find(entry => entry.name === 'remote_setup');
    assert.ok(tool, 'remote_setup is advertised');
    const definitionBytes = Buffer.byteLength(JSON.stringify(tool), 'utf8');
    t.diagnostic(`remote_setup definition: ${definitionBytes} bytes (7 KiB budget)`);
    assert.ok(definitionBytes <= 7 * 1024, `setup tool definition exceeds 7 KiB: ${definitionBytes}`);
    assert.ok(!tool.description.includes('First-time'), 'setup must read as repeatable, not one-shot');
    assert.ok(tool.description.includes('bindingName'), 'the description points at additional bindings');
    assert.ok(!JSON.stringify(tool.inputSchema).includes('legacy'), 'field docs avoid maintainer jargon');
    const rejected = await client.callTool({ name: 'remote_setup', arguments: { localRoot: root, bindingName: 'eda-main',
      connectionName: 'eda', remoteRoot: '/main', remoteStateDir: '/state', directoryScope: 'sometimes' } });
    assert.ok(rejected.isError, JSON.stringify(rejected));
    const result = await client.callTool({ name: 'remote_setup', arguments: { localRoot: root, bindingName: 'eda-main',
      connectionName: 'eda', remoteRoot: '/main', remoteStateDir: '/state', directoryScope: 'unrestricted' } });
    assert.equal(result.isError, undefined, JSON.stringify(result));
    const payload = JSON.parse(result.content[0].text);
    assert.match(payload.profilePath, /\.ssh-mcp-workspace\.eda-main\.json$/);
    const profile = JSON.parse(await readFile(payload.profilePath, 'utf8'));
    assert.equal(profile.bindingName, 'eda-main');
    assert.equal(profile.directoryScope, 'unrestricted');
  } finally { await client.close(); await rm(root, { recursive: true, force: true }); }
});

it('setup rejects an empty connection library instead of asking an unanswerable question', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ssh-mcp-empty-library-'));
  try {
    const auth = join(root, 'ssh.json');
    await writeFile(auth, JSON.stringify({}));
    await assert.rejects(configureFromTool({ localRoot: root, sshConfigFile: auth, remoteRoot: '/work', remoteStateDir: '/state' }),
      (error) => error.code === 'SETUP_INVALID_SSH_CONFIG' && /contains no connections/.test(error.message),
      'the error names the empty library itself, not missing host parameters');
  } finally { await rm(root, { recursive: true, force: true }); }
});

it('setup MCP asks for missing inputs and prepares plugin-managed binding configuration without manual setup commands', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ssh-mcp-setup-api-'));
  const client = new Client({ name: 'setup-contract', version: '1' });
  try {
    await client.connect(new StdioClientTransport({ command: process.execPath,
      args: [fileURLToPath(new URL('../build/index.js', import.meta.url)), '--setup'], stderr: 'pipe',
      env: noSavedDefault(root) }));
    assert.ok((await client.listTools()).tools.some(tool => tool.name === 'remote_setup'));
    const call = async args => {
      const result = await client.callTool({ name: 'remote_setup', arguments: args });
      assert.equal(result.isError, undefined, JSON.stringify(result));
      return JSON.parse(result.content[0].text);
    };
    const missing = await call({});
    assert.equal(missing.status, 'needs_input');
    assert.ok(missing.questions.some(item => item.fields.includes('remoteRoot')));
    assert.ok(missing.questions.some(item => item.fields.includes('sshConfigFile')));
    assert.match(missing.instructions, /local SSH configs/, 'missing-input guidance must steer agents to ask the user instead of probing');
    assert.match(missing.instructions, /complete connection choice/, 'a preset connection name needs no host lookup');
    await mkdir(join(root, '.zcode'));
    const configPath = join(root, '.zcode', 'config.json');
    const existing = JSON.stringify({ mcp: { servers: { existing: { command: 'keep-me' } } }, hooks: { events: { Stop: [] } } });
    await writeFile(configPath, existing);
    await writeFile(join(root, 'AGENTS.md'), 'existing project rules');
    const auth = join(root, 'ssh.json');
    await writeFile(auth, JSON.stringify({ target: { host: '127.0.0.1', port: 1, username: 'test', password: 'do-not-echo' } }));
    const input = { localRoot: root, remoteRoot: '/work', remoteStateDir: '/state', sshConfigFile: auth, connectionName: 'target' };
    const configured = await call(input);
    assert.equal(configured.status, 'configured');
    assert.doesNotMatch(JSON.stringify(configured), /do-not-echo/);
    assert.equal(configured.sshVerified, false);
    assert.equal(configured.hooksInstalled, false, 'new ZCode setup no longer claims project hooks were installed');
    assert.equal(configured.pluginManaged, true);
    assert.equal('mcpServer' in configured, false, 'new ZCode setup provides no per-workspace MCP server config');
    assert.equal(configured.zcode.pluginManaged, true);
    assert.equal(configured.zcode.configWritten, false);
    await call(input);
    assert.equal(await readFile(configPath, 'utf8'), existing, 'Repeated setup leaves project ZCode config byte-identical');
    const config = JSON.parse(existing);
    assert.equal(config.mcp.servers.existing.command, 'keep-me');
    assert.equal(config.hooks.events.UserPromptSubmit, undefined, 'setup wrote no project ZCode hook');
    assert.equal(await readFile(join(root, 'AGENTS.md'), 'utf8'), 'existing project rules');
    const bound = new Client({ name: 'bound-contract', version: '1' });
    try {
      await bound.connect(new StdioClientTransport({
        command: process.execPath,
        args: [fileURLToPath(new URL('../build/core/plugin-workspace-server.js', import.meta.url))],
        cwd: root,
        stderr: 'pipe',
        env: { ...process.env, HOME: join(root, 'home'), USERPROFILE: join(root, 'home'),
          SSH_MCP_SERVICE_STATE_DIR: join(root, 'service-state') },
      }));
      const names = (await bound.listTools()).tools.map(tool => tool.name);
      assert.ok(names.includes('remote_read'), 'plugin global MCP exposes workspace tools without project MCP config');
      assert.ok(names.includes('remote_bash'));
    } finally {
      await bound.close();
    }
  } finally {
    await client.close();
    await rm(root, { recursive: true, force: true });
  }
});

it('setup refuses a project config directory redirected outside the selected workspace', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ssh-mcp-link-'));
  const project = join(root, 'project');
  const outside = join(root, 'outside');
  const client = new Client({ name: 'link-contract', version: '1' });
  try {
    await mkdir(project); await mkdir(outside);
    await writeFile(join(outside, 'config.json'), '{}');
    await symlink(outside, join(project, '.zcode'), process.platform === 'win32' ? 'junction' : 'dir');
    await client.connect(new StdioClientTransport({ command: process.execPath,
      args: [fileURLToPath(new URL('../build/index.js', import.meta.url)), '--setup'], stderr: 'pipe',
      env: noSavedDefault(root) }));
    const result = await client.callTool({ name: 'remote_setup', arguments: { localRoot: project, remoteRoot: '/work', remoteStateDir: '/state',
      host: '127.0.0.1', username: 'test', sshAgent: 'pageant' } });
    assert.equal(result.isError, true);
    assert.equal(await readFile(join(outside, 'config.json'), 'utf8'), '{}');
  } finally { await client.close(); await rm(root, { recursive: true, force: true }); }
});

it('setup accepts host and SSH agent details without requiring a separate SSH config file', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ssh-mcp-inline-'));
  const client = new Client({ name: 'inline-contract', version: '1' });
  try {
    await client.connect(new StdioClientTransport({ command: process.execPath,
      args: [fileURLToPath(new URL('../build/index.js', import.meta.url)), '--setup'], stderr: 'pipe',
      env: noSavedDefault(root) }));
    const result = await client.callTool({ name: 'remote_setup', arguments: { localRoot: root, remoteRoot: '/work', remoteStateDir: '/state',
      host: '127.0.0.1', port: 1, username: 'test', sshAgent: 'pageant' } });
    assert.equal(result.isError, undefined, JSON.stringify(result));
    const configured = JSON.parse(result.content[0].text);
    assert.equal(configured.status, 'configured');
    const profile = JSON.parse(await readFile(configured.profilePath, 'utf8'));
    const auth = JSON.parse(await readFile(profile.sshConfigFile, 'utf8'))[profile.connectionName];
    assert.equal(auth.host, '127.0.0.1');
    assert.equal(auth.port, 1);
    assert.equal(auth.agent, 'pageant');
    assert.equal(auth.password, undefined);
  } finally { await client.close(); await rm(root, { recursive: true, force: true }); }
});

const dayMs = 86400000;
const gib = 10737418240;

it('inspect returns sanitized configuration with a revision and effective policy defaults', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ssh-mcp-inspect-'));
  try {
    const auth = join(root, 'ssh.json');
    await writeFile(auth, JSON.stringify({ eda: { host: '127.0.0.1', port: 22, username: 'test', password: 'inspect-secret' } }));
    const configured = await configureFromTool({ localRoot: root, bindingName: 'eda-main', sshConfigFile: auth,
      connectionName: 'eda', remoteRoot: '/main', remoteStateDir: '/state' });
    const missing = await setupFromTool({ action: 'inspect' });
    assert.equal(missing.status, 'needs_input', 'inspect without a project directory asks for one instead of guessing');
    const inspected = await setupFromTool({ action: 'inspect', localRoot: root, bindingName: 'eda-main' });
    assert.equal(inspected.status, 'inspected');
    assert.equal(inspected.profilePath, configured.profilePath);
    assert.match(inspected.revision, /^[0-9a-f]{64}$/, 'revision identifies the inspected profile content');
    assert.equal(inspected.config.workspaceId, JSON.parse(await readFile(configured.profilePath, 'utf8')).workspaceId);
    assert.equal(inspected.config.remoteRoot, '/main');
    assert.equal(inspected.config.remoteStateDir, '/state');
    assert.equal(inspected.config.directoryScope, 'restricted', 'absent scope resolves to restricted');
    assert.equal(inspected.config.pythonPath, '/usr/bin/python3', 'absent pythonPath resolves to the default');
    assert.equal(inspected.config.policy.limits.localWorkspaceBytes, gib);
    assert.equal(inspected.config.policy.limits.remoteWorkspaceBytes, gib);
    assert.equal(inspected.config.policy.retention.confirmedTaskLogMs, 3 * dayMs);
    assert.equal(inspected.config.policy.retention.confirmedResultMs, 30 * dayMs);
    assert.equal(inspected.config.policy.retention.unconfirmedResultMs, 30 * dayMs);
    assert.equal(inspected.config.policy.retention.unknownRecordMs, 30 * dayMs);
    assert.equal(inspected.config.policy.retention.interruptedTransferDataMs, 3 * dayMs);
    assert.equal(inspected.config.policy.retention.readTokenMs, 3 * dayMs);
    assert.equal(inspected.config.policy.search.respectGitignore, false);
    assert.equal(inspected.config.policy.search.includeHidden, true);
    assert.equal(inspected.config.policy.search.scanBudgetBytes, 536870912);
    assert.equal(inspected.config.policy.search.timeBudgetMs, 10000);
    assert.equal(inspected.config.policy.search.pageSizeBytes, 65536);
    assert.equal(inspected.config.policy.maintenance.intervalMs, 3600000);
    assert.equal(inspected.config.policy.maintenance.maxItemsPerRun, 100);
    assert.equal(inspected.config.policy.maintenance.timeBudgetMs, 2000);
    assert.equal(inspected.authentication.source, auth, 'inspect names where credentials live without opening them');
    assert.ok(inspected.authentication.note.length > 0);
    assert.doesNotMatch(JSON.stringify(inspected), /inspect-secret/, 'credentials must never be echoed');
    assert.equal(JSON.parse(await readFile(configured.profilePath, 'utf8')).policy, undefined,
      'defaults are effective values, not materialized into the profile');
  } finally { await rm(root, { recursive: true, force: true }); }
});

it('update changes only named fields and preserves everything else', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ssh-mcp-update-'));
  try {
    const auth = join(root, 'ssh.json');
    await writeFile(auth, JSON.stringify({ eda: { host: '127.0.0.1', port: 22, username: 'test', password: 'update-secret' } }));
    const configured = await configureFromTool({ localRoot: root, sshConfigFile: auth, connectionName: 'eda',
      remoteRoot: '/main', remoteStateDir: '/state', pythonPath: '/usr/bin/python39', localStateDir: join(root, 'state'),
      policy: { limits: { localWorkspaceBytes: 1073741824 } } });
    const before = await setupFromTool({ action: 'inspect', localRoot: root });
    const updated = await setupFromTool({ action: 'update', localRoot: root, revision: before.revision,
      policy: { search: { scanBudgetBytes: 1048576 } } });
    assert.equal(updated.status, 'updated');
    assert.notEqual(updated.revision, before.revision);
    assert.deepEqual(updated.changed, ['policy.search.scanBudgetBytes']);
    assert.equal(updated.policy.search.scanBudgetBytes, 1048576, 'response reports the effective policy after the change');
    assert.equal(updated.policy.limits.localWorkspaceBytes, 1073741824, 'unrelated stored policy survives');
    assert.match(updated.effective, /never recalculated/, 'the result explains that retention changes are not retroactive');
    const profile = JSON.parse(await readFile(configured.profilePath, 'utf8'));
    assert.equal(profile.policy.search.scanBudgetBytes, 1048576);
    assert.equal(profile.policy.limits.localWorkspaceBytes, 1073741824, 'only named policy leaves change');
    assert.equal(profile.pythonPath, '/usr/bin/python39');
    assert.equal(profile.localStateDir, join(root, 'state'));
    assert.equal(profile.remoteRoot, '/main');
    assert.equal(profile.remoteStateDir, '/state');
    assert.equal(profile.connectionName, 'eda');
    assert.equal(profile.sshConfigFile, auth);
    const after = await setupFromTool({ action: 'inspect', localRoot: root });
    assert.equal(after.revision, updated.revision);
    assert.equal(after.config.policy.search.scanBudgetBytes, 1048576);
    assert.equal(after.config.policy.limits.localWorkspaceBytes, 1073741824);
    assert.equal(after.config.policy.search.pageSizeBytes, 65536, 'defaults still fill unnamed policy leaves');
  } finally { await rm(root, { recursive: true, force: true }); }
});

it('update rejects stale revisions and concurrent changes without half-writes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ssh-mcp-update-conflict-'));
  try {
    const auth = join(root, 'ssh.json');
    await writeFile(auth, JSON.stringify({ eda: { host: '127.0.0.1', port: 22, username: 'test', password: 'conflict-secret' } }));
    const configured = await configureFromTool({ localRoot: root, sshConfigFile: auth, connectionName: 'eda',
      remoteRoot: '/main', remoteStateDir: '/state' });
    const profilePath = configured.profilePath;
    const first = await setupFromTool({ action: 'inspect', localRoot: root });
    const request = { action: 'update', localRoot: root, revision: first.revision, policy: { retention: { readTokenMs: 3600000 } } };
    await setupFromTool(request);
    const afterFirst = await readFile(profilePath, 'utf8');
    await assert.rejects(setupFromTool(request), { code: 'SETUP_CONFLICT' },
      'a second writer reusing the inspected revision must be rejected, not merged');
    assert.equal(await readFile(profilePath, 'utf8'), afterFirst, 'a rejected update leaves no half-written profile');
    const applied = await setupFromTool({ action: 'inspect', localRoot: root });
    const tampered = JSON.parse(afterFirst);
    tampered.pythonPath = '/usr/bin/python3.11';
    await writeFile(profilePath, JSON.stringify(tampered, null, 2) + '\n');
    await assert.rejects(setupFromTool({ action: 'update', localRoot: root, revision: applied.revision,
      policy: { search: { includeHidden: false } } }), { code: 'SETUP_CONFLICT' },
      'an external edit invalidates the inspected revision');
    assert.equal(JSON.parse(await readFile(profilePath, 'utf8')).pythonPath, '/usr/bin/python3.11',
      'the external edit itself stays intact');
    const leftovers = (await readdir(root)).filter(name => name.endsWith('.tmp'));
    assert.deepEqual(leftovers, [], 'failed updates must not leave temporary files behind');
  } finally { await rm(root, { recursive: true, force: true }); }
});

it('update refuses identity and authentication changes and points at new bindings', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ssh-mcp-update-identity-'));
  try {
    const auth = join(root, 'ssh.json');
    await writeFile(auth, JSON.stringify({ eda: { host: '127.0.0.1', port: 22, username: 'test', password: 'identity-secret' },
      other: { host: '127.0.0.2', port: 22, username: 'test', password: 'identity-secret' } }));
    const configured = await configureFromTool({ localRoot: root, bindingName: 'eda-main', sshConfigFile: auth,
      connectionName: 'eda', remoteRoot: '/main', remoteStateDir: '/state' });
    const original = await readFile(configured.profilePath, 'utf8');
    const inspected = await setupFromTool({ action: 'inspect', localRoot: root, bindingName: 'eda-main' });
    const attempts = [
      { remoteRoot: '/elsewhere' }, { remoteStateDir: '/other-state' }, { localStateDir: join(root, 'moved-state') },
      { connectionName: 'other' }, { sshConfigFile: join(root, 'other.json') }, { host: '10.0.0.9' }, { port: 2222 },
      { username: 'attacker' }, { privateKey: join(root, 'key') }, { sshAgent: 'other-agent' }, { workspaceId: 'brand-new' },
    ];
    for (const attempt of attempts) {
      await assert.rejects(setupFromTool({ action: 'update', localRoot: root, bindingName: 'eda-main',
        revision: inspected.revision, ...attempt }),
        error => error.code === 'SETUP_IDENTITY_LOCKED' && /new binding/.test(error.message), JSON.stringify(attempt));
    }
    assert.equal(await readFile(configured.profilePath, 'utf8'), original, 'rejected identity changes leave the profile untouched');
  } finally { await rm(root, { recursive: true, force: true }); }
});

it('directoryScope updates in place without rekeying the binding identity', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ssh-mcp-update-scope-'));
  try {
    const auth = join(root, 'ssh.json');
    await writeFile(auth, JSON.stringify({ eda: { host: '127.0.0.1', port: 22, username: 'test', password: 'scope-secret' } }));
    const configured = await configureFromTool({ localRoot: root, sshConfigFile: auth, connectionName: 'eda',
      remoteRoot: '/home/user', remoteStateDir: '/state' });
    const before = await loadWorkspaceConfig(configured.profilePath);
    assert.equal(before.directoryScope, 'restricted');
    let inspected = await setupFromTool({ action: 'inspect', localRoot: root });
    const opened = await setupFromTool({ action: 'update', localRoot: root, revision: inspected.revision,
      directoryScope: 'unrestricted' });
    assert.deepEqual(opened.changed, ['directoryScope']);
    assert.equal(JSON.parse(await readFile(configured.profilePath, 'utf8')).directoryScope, 'unrestricted');
    const flipped = await loadWorkspaceConfig(configured.profilePath);
    assert.equal(flipped.directoryScope, 'unrestricted');
    assert.equal(flipped.identity, before.identity, 'scope deliberately stays out of identity so task ownership survives');
    inspected = await setupFromTool({ action: 'inspect', localRoot: root });
    const closed = await setupFromTool({ action: 'update', localRoot: root, revision: inspected.revision, directoryScope: 'restricted' });
    const stored = JSON.parse(await readFile(configured.profilePath, 'utf8'));
    assert.equal(stored.directoryScope, undefined, 'restricted is stored as the canonical absent value');
    assert.equal(closed.policy.maintenance.intervalMs, 3600000);
    assert.equal((await loadWorkspaceConfig(configured.profilePath)).identity, before.identity);
  } finally { await rm(root, { recursive: true, force: true }); }
});

it('setup search budget bounds reject invalid writes and allow repair of old profiles', async t => {
  const root = await mkdtemp(join(tmpdir(), 'ssh-mcp-setup-search-budget-'));
  const client = new Client({ name: 'search-budget-setup-contract', version: '1' });
  try {
    const auth = join(root, 'ssh.json');
    await writeFile(auth, JSON.stringify({ eda: { host: '127.0.0.1', port: 22, username: 'fixture', password: 'fixture-only' } }));
    await client.connect(new StdioClientTransport({ command: process.execPath,
      args: [fileURLToPath(new URL('../build/index.js', import.meta.url)), '--setup'], stderr: 'pipe',
      env: noSavedDefault(root) }));
    const call = args => client.callTool({ name: 'remote_setup', arguments: args });
    const read = reply => {
      assert.equal(reply.isError, undefined, reply.content[0].text);
      return JSON.parse(reply.content[0].text);
    };
    const configure = localRoot => ({ localRoot, sshConfigFile: auth, connectionName: 'eda',
      remoteRoot: '/main', remoteStateDir: '/state' });
    const bad = [
      { scanBudgetBytes: 65535 }, { scanBudgetBytes: 2147483649 },
      { timeBudgetMs: 500 }, { timeBudgetMs: 60001 },
    ];
    const expectInvalidBudget = async (args, search) => {
      const reply = await call({ ...args, policy: { search } });
      assert.equal(reply.isError, true, reply.content[0].text);
      const error = JSON.parse(reply.content[0].text);
      assert.equal(error.code, 'SETUP_INVALID_POLICY');
      assert.ok(error.message.includes(`search.${Object.keys(search)[0]}`), error.message);
    };

    await t.test('configure rejects all out-of-range budgets before writing', async () => {
      const localRoot = join(root, 'configure');
      await mkdir(localRoot);
      for (const search of bad) await expectInvalidBudget(configure(localRoot), search);
      assert.deepEqual(await readdir(localRoot), []);
    });

    await t.test('update rejects out-of-range writes and can repair old leaves one by one', async () => {
      const localRoot = join(root, 'update');
      await mkdir(localRoot);
      const minimum = { scanBudgetBytes: 65536, timeBudgetMs: 1000 };
      const configured = read(await call({ ...configure(localRoot), policy: { search: minimum } }));
      const original = await readFile(configured.profilePath, 'utf8');
      const inspect = async () => read(await call({ action: 'inspect', localRoot }));
      const update = ({ revision }) => ({ action: 'update', localRoot, revision });
      const current = await inspect();
      for (const search of bad) await expectInvalidBudget(update(current), search);
      assert.equal(await readFile(configured.profilePath, 'utf8'), original);

      const legacy = JSON.parse(original);
      legacy.policy.search = { scanBudgetBytes: 65535, timeBudgetMs: 500, includeHidden: false };
      await writeFile(configured.profilePath, JSON.stringify(legacy));
      const inspected = await inspect();
      assert.equal(inspected.config.policy.search.timeBudgetMs, 500);
      const fixedTime = read(await call({ ...update(inspected), policy: { search: { timeBudgetMs: 60000 } } }));
      assert.deepEqual(fixedTime.changed, ['policy.search.timeBudgetMs']);
      assert.equal(fixedTime.policy.search.scanBudgetBytes, 65535);
      const fixedBytes = read(await call({ ...update(await inspect()), policy: { search: { scanBudgetBytes: 2147483648 } } }));
      assert.deepEqual(fixedBytes.changed, ['policy.search.scanBudgetBytes']);
      const stored = JSON.parse(await readFile(configured.profilePath, 'utf8'));
      assert.deepEqual(stored.policy.search, { scanBudgetBytes: 2147483648, timeBudgetMs: 60000, includeHidden: false });
    });
  } finally { await client.close(); await rm(root, { recursive: true, force: true }); }
});

it('update validates its inputs and reports missing bindings and revisions', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ssh-mcp-update-invalid-'));
  try {
    const auth = join(root, 'ssh.json');
    await writeFile(auth, JSON.stringify({ eda: { host: '127.0.0.1', port: 22, username: 'test', password: 'invalid-secret' } }));
    const configured = await configureFromTool({ localRoot: root, sshConfigFile: auth, connectionName: 'eda',
      remoteRoot: '/main', remoteStateDir: '/state' });
    const profilePath = configured.profilePath;
    const inspected = await setupFromTool({ action: 'inspect', localRoot: root });
    const revision = inspected.revision;
    await assert.rejects(setupFromTool({ action: 'update', localRoot: root }), { code: 'SETUP_REVISION_REQUIRED' },
      'update without a revision is a usage error, not a silent overwrite');
    for (const bad of [
      { policy: { search: { scanBudgetBytes: -1 } } }, { policy: { search: { scanBudgetBytes: 'big' } } },
      { policy: { quotas: {} } }, { policy: { limits: { localWorkspaceBytes: 0 } } },
      { policy: { retention: { readTokenMs: 1.5 } } },
    ]) {
      await assert.rejects(setupFromTool({ action: 'update', localRoot: root, revision, ...bad }),
        { code: 'SETUP_INVALID_POLICY' }, JSON.stringify(bad));
    }
    await assert.rejects(setupFromTool({ action: 'update', localRoot: root, revision, directoryScope: 'sometimes' }),
      { code: 'SETUP_INVALID_SCOPE' });
    await assert.rejects(setupFromTool({ action: 'update', localRoot: root, revision, pythonPath: 'python3' }),
      { code: 'SETUP_INVALID_PATH' });
    assert.equal(JSON.parse(await readFile(profilePath, 'utf8')).policy, undefined,
      'all rejected updates together leave no policy behind');
    const empty = await mkdtemp(join(tmpdir(), 'ssh-mcp-update-missing-'));
    try {
      await assert.rejects(setupFromTool({ action: 'inspect', localRoot: empty }), { code: 'SETUP_PROFILE_NOT_FOUND' });
      await assert.rejects(setupFromTool({ action: 'update', localRoot: empty, revision: '0'.repeat(64) }),
        { code: 'SETUP_PROFILE_NOT_FOUND' });
    } finally { await rm(empty, { recursive: true, force: true }); }
  } finally { await rm(root, { recursive: true, force: true }); }
});

it('update preserves authentication files byte-for-byte and never echoes them', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ssh-mcp-update-auth-'));
  try {
    // Explicit host auth makes setup generate .ssh-mcp-connection.json; updates must not touch it.
    await writeFile(join(root, 'id_test'), 'PRIVATE KEY MATERIAL update-auth-marker');
    const configured = await configureFromTool({ localRoot: root, remoteRoot: '/work', remoteStateDir: '/state',
      host: '127.0.0.1', username: 'test', privateKey: join(root, 'id_test'), localStateDir: join(root, 'state') });
    const connectionPath = join(root, '.ssh-mcp-connection.json');
    const connectionBefore = await readFile(connectionPath, 'utf8');
    const inspected = await setupFromTool({ action: 'inspect', localRoot: root });
    assert.doesNotMatch(JSON.stringify(inspected), /update-auth-marker/, 'inspect never reads private key contents');
    await setupFromTool({ action: 'update', localRoot: root, revision: inspected.revision,
      policy: { limits: { remoteWorkspaceBytes: 2147483648 } } });
    assert.equal(await readFile(connectionPath, 'utf8'), connectionBefore,
      'a policy update must not rewrite generated authentication parameters');
  } finally { await rm(root, { recursive: true, force: true }); }
});

it('setup MCP exposes inspect and update through the protocol surface', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ssh-mcp-protocol-update-'));
  const client = new Client({ name: 'protocol-update', version: '1' });
  try {
    const auth = join(root, 'ssh.json');
    await writeFile(auth, JSON.stringify({ eda: { host: '127.0.0.1', port: 22, username: 'test', password: 'protocol-secret' } }));
    await client.connect(new StdioClientTransport({ command: process.execPath,
      args: [fileURLToPath(new URL('../build/index.js', import.meta.url)), '--setup', '--config-file', auth], stderr: 'pipe',
      env: noSavedDefault(root) }));
    const tool = (await client.listTools()).tools.find(entry => entry.name === 'remote_setup');
    assert.ok(tool, 'remote_setup is advertised');
    const properties = Object.keys(tool.inputSchema.properties);
    for (const field of ['action', 'revision', 'policy']) assert.ok(properties.includes(field), `${field} is part of the schema`);
    const created = await client.callTool({ name: 'remote_setup', arguments: { localRoot: root, bindingName: 'eda-main',
      connectionName: 'eda', remoteRoot: '/main', remoteStateDir: '/state' } });
    assert.equal(created.isError, undefined, JSON.stringify(created));
    const profilePath = JSON.parse(created.content[0].text).profilePath;
    const inspected = await client.callTool({ name: 'remote_setup', arguments: { action: 'inspect', localRoot: root, bindingName: 'eda-main' } });
    assert.equal(inspected.isError, undefined, JSON.stringify(inspected));
    assert.doesNotMatch(JSON.stringify(inspected), /protocol-secret/);
    const revision = JSON.parse(inspected.content[0].text).revision;
    const noRevision = await client.callTool({ name: 'remote_setup', arguments: { action: 'update', localRoot: root,
      bindingName: 'eda-main', policy: { search: { timeBudgetMs: 20000 } } } });
    assert.ok(noRevision.isError, JSON.stringify(noRevision));
    assert.equal(JSON.parse(noRevision.content[0].text).code, 'SETUP_REVISION_REQUIRED');
    const updated = await client.callTool({ name: 'remote_setup', arguments: { action: 'update', localRoot: root,
      bindingName: 'eda-main', revision, policy: { search: { timeBudgetMs: 20000 } } } });
    assert.equal(updated.isError, undefined, JSON.stringify(updated));
    assert.equal(JSON.parse(await readFile(profilePath, 'utf8')).policy.search.timeBudgetMs, 20000);
  } finally { await client.close(); await rm(root, { recursive: true, force: true }); }
});

it('configure writes no markdown and reclaims legacy generated docs across three generations (issue #31)', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ssh-mcp-docs-'));
  try {
    const auth = join(root, 'ssh.json');
    await writeFile(auth, JSON.stringify({ eda: { host: '127.0.0.1', port: 22, username: 'test', password: 'test' } }));
    const common = { localRoot: root, sshConfigFile: auth, connectionName: 'eda', remoteRoot: '/work', remoteStateDir: '/state', localStateDir: join(root, 'state') };
    const absent = async name => assert.rejects(readFile(join(root, name)), { code: 'ENOENT' }, name + ' must not exist');

    // Fresh project: configure writes none of the three markdown files.
    const fresh = await configureFromTool(common);
    for (const name of ['AGENTS.md', 'SSH-WORKSPACE-GUIDE.md', 'CLAUDE.md']) await absent(name);
    assert.match(fresh.instructions, /gitignore/, 'configure return suggests gitignoring .ssh-mcp-*.json');

    // v3 stock plus the CLAUDE.md import: both reclaimed, both reported.
    await writeFile(join(root, 'AGENTS.md'), legacyV3);
    await writeFile(join(root, 'CLAUDE.md'), '@AGENTS.md\n');
    let result = await configureFromTool(common);
    await absent('AGENTS.md'); await absent('CLAUDE.md');
    assert.ok(result.legacyDocs.removed.some(e => e.path.endsWith('AGENTS.md') && e.generation === 'v3'));
    assert.ok(result.legacyDocs.removed.some(e => e.path.endsWith('CLAUDE.md')), 'the generated import follows its AGENTS.md');

    // v2 stock: reclaimed.
    await writeFile(join(root, 'AGENTS.md'), legacyV2);
    result = await configureFromTool(common);
    await absent('AGENTS.md');
    assert.ok(result.legacyDocs.removed.some(e => e.generation === 'v2'));

    // v1 stock matches any historical remoteRoot, not just the current one.
    await writeFile(join(root, 'AGENTS.md'), legacyV1('/a/different/root'));
    result = await configureFromTool(common);
    await absent('AGENTS.md');
    assert.ok(result.legacyDocs.removed.some(e => e.generation === 'v1'));

    // A multi-line payload between the v1 prefix and suffix is not ours: kept.
    await writeFile(join(root, 'AGENTS.md'), legacyV1('/first\n/second'));
    result = await configureFromTool(common);
    assert.equal(await readFile(join(root, 'AGENTS.md'), 'utf8'), legacyV1('/first\n/second'));
    assert.ok(!result.legacyDocs.removed.some(e => e.path.endsWith('AGENTS.md')), 'multi-line v1 payload must not be reclaimed');
    await rm(join(root, 'AGENTS.md'), { force: true });

    // User-edited docs stay and are reported; the import stays valid while AGENTS.md lives.
    const edited = legacyV3 + '\n- 我的项目额外规则\n';
    await writeFile(join(root, 'AGENTS.md'), edited);
    await writeFile(join(root, 'CLAUDE.md'), '@AGENTS.md\n');
    result = await configureFromTool(common);
    assert.equal(await readFile(join(root, 'AGENTS.md'), 'utf8'), edited);
    assert.equal(await readFile(join(root, 'CLAUDE.md'), 'utf8'), '@AGENTS.md\n');
    assert.ok(result.legacyDocs.kept.some(e => e.path.endsWith('AGENTS.md')), 'edited AGENTS.md is reported as kept');

    // The side-guide scenario: user's own AGENTS.md stays, the generated guide goes.
    await writeFile(join(root, 'AGENTS.md'), 'my own rules');
    await writeFile(join(root, 'SSH-WORKSPACE-GUIDE.md'), legacyV3);
    result = await configureFromTool(common);
    await absent('SSH-WORKSPACE-GUIDE.md');
    assert.equal(await readFile(join(root, 'AGENTS.md'), 'utf8'), 'my own rules');
    assert.ok(!result.legacyDocs.removed.some(e => e.path.endsWith('AGENTS.md')));
    assert.ok(result.legacyDocs.removed.some(e => e.path.endsWith('SSH-WORKSPACE-GUIDE.md')));

    // A CLAUDE.md that is not the generated import outlives its AGENTS.md and is reported.
    await writeFile(join(root, 'AGENTS.md'), legacyV3);
    await writeFile(join(root, 'CLAUDE.md'), '# my own claude rules\n');
    result = await configureFromTool(common);
    await absent('AGENTS.md');
    assert.equal(await readFile(join(root, 'CLAUDE.md'), 'utf8'), '# my own claude rules\n');
    assert.ok(result.legacyDocs.kept.some(e => e.path.endsWith('CLAUDE.md')), 'non-generated CLAUDE.md is reported as kept');
  } finally { await rm(root, { recursive: true, force: true }); }
});

it('a saved default library feeds list_connections and configure without asking for the path', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ssh-mcp-default-config-'));
  const defaultsPath = join(root, 'setup-defaults.json');
  try {
    const auth = join(root, 'ssh.json');
    const auth2 = join(root, 'ssh2.json');
    const startup = join(root, 'startup.json');
    const writeLibrary = (path, names) => writeFile(path, JSON.stringify(Object.fromEntries(
      names.map(name => [name, { host: '127.0.0.1', port: 22, username: 'fixture', password: 'fixture' }]))));
    await writeLibrary(auth, ['vm']);
    await writeLibrary(auth2, ['alt']);
    await writeLibrary(startup, ['startupOnly']);
    await writeFile(defaultsPath, JSON.stringify({ sshConfigFile: auth }) + '\n');
    // Omitted sshConfigFile resolves to the saved default, not the startup argument.
    const listed = await setupFromTool({ action: 'list_connections' }, startup, defaultsPath);
    assert.equal(listed.status, 'connections_listed');
    assert.deepEqual(listed.connections, ['vm']);
    // An explicit library still wins over the saved default.
    const explicit = await setupFromTool({ action: 'list_connections', sshConfigFile: auth2 }, undefined, defaultsPath);
    assert.deepEqual(explicit.connections, ['alt']);
    // configure picks up the saved default without asking for a library path.
    const configured = await configureFromTool({ localRoot: root, remoteRoot: '/src', remoteStateDir: '/state',
      localStateDir: join(root, 'state'), connectionName: 'vm' }, undefined, defaultsPath);
    assert.equal(configured.status, 'configured');
    assert.equal(JSON.parse(await readFile(configured.profilePath, 'utf8')).sshConfigFile, auth);
    // A corrupt defaults file is reported instead of silently ignored.
    await writeFile(defaultsPath, '{ broken');
    await assert.rejects(setupFromTool({ action: 'list_connections' }, undefined, defaultsPath), { code: 'SETUP_INVALID_CONFIG' });
    // An unreadable defaults location reports the file instead of a generic failure.
    await rm(defaultsPath);
    await mkdir(defaultsPath);
    await assert.rejects(setupFromTool({ action: 'list_connections' }, undefined, defaultsPath),
      error => error.code === 'SETUP_INVALID_CONFIG' && /Could not read the default/.test(error.message));
  } finally { await rm(root, { recursive: true, force: true }); }
});

it('the setup skill script persists and reports the default library path', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ssh-mcp-default-script-'));
  const defaultsPath = join(root, 'setup-defaults.json');
  const script = fileURLToPath(new URL('../plugin-skills/setup/scripts/set-default-config.mjs', import.meta.url));
  const run = args => { const result = spawnSync(process.execPath, [script, ...args],
    { env: { ...process.env, SSH_MCP_SETUP_DEFAULTS: defaultsPath }, encoding: 'utf8' });
    return { status: result.status, output: JSON.parse(result.stdout.trim()) }; };
  try {
    // --show before any default exists reports null without failing.
    const empty = run(['--show']);
    assert.equal(empty.status, 0);
    assert.equal(empty.output.sshConfigFile, null);
    // Relative paths and missing files are rejected without writing.
    for (const bad of [['relative.json'], [join(root, 'missing.json')]]) {
      const rejected = run(bad);
      assert.equal(rejected.status, 1, JSON.stringify(rejected));
      assert.equal(rejected.output.ok, false);
    }
    const blankLibrary = join(root, 'blank.json');
    await writeFile(blankLibrary, '{}');
    assert.equal(run([blankLibrary]).status, 1);
    // Entries are validated like the MCP side: junk values or extra arguments are rejected.
    const junkLibrary = join(root, 'junk.json');
    await writeFile(junkLibrary, JSON.stringify({ notconn: 'just-a-string' }));
    assert.equal(run([junkLibrary]).status, 1);
    assert.equal(run([join(root, 'any.json'), 'extra']).status, 1);
    await assert.rejects(readFile(defaultsPath), { code: 'ENOENT' });
    // A valid library persists only its path and --show reads it back.
    const auth = join(root, 'ssh.json');
    await writeFile(auth, JSON.stringify({ vm: { host: '127.0.0.1', port: 22, username: 'fixture', password: 'fixture' } }));
    const saved = run([auth]);
    assert.equal(saved.status, 0);
    assert.equal(saved.output.sshConfigFile, auth);
    assert.deepEqual(saved.output.connections, ['vm']);
    assert.equal(JSON.parse(await readFile(defaultsPath, 'utf8')).sshConfigFile, auth);
    // Upstream's array library format is accepted with its connection names.
    const arrayLibrary = join(root, 'array-ssh.json');
    await writeFile(arrayLibrary, JSON.stringify([{ name: 'dev', host: '127.0.0.1', port: 22, username: 'fixture', password: 'fixture' }]));
    const arraySaved = run([arrayLibrary]);
    assert.equal(arraySaved.status, 0, JSON.stringify(arraySaved));
    assert.deepEqual(arraySaved.output.connections, ['dev']);
    const shown = run(['--show']);
    assert.equal(shown.status, 0);
    assert.equal(shown.output.sshConfigFile, arrayLibrary);
    // A null JSON body degrades to "no default" instead of crashing --show.
    await writeFile(defaultsPath, 'null');
    const nullShown = run(['--show']);
    assert.equal(nullShown.status, 0);
    assert.equal(nullShown.output.sshConfigFile, null);
    // The script never copies credentials into the defaults file.
    await writeFile(defaultsPath, JSON.stringify({ sshConfigFile: auth }) + '\n');
    assert.doesNotMatch(await readFile(defaultsPath, 'utf8'), /fixture|password/);
    // An empty SSH_MCP_SETUP_DEFAULTS counts as unset: both ends fall back to
    // the home default together instead of the writer failing on an empty path.
    const unsetEnv = spawnSync(process.execPath, [script, auth], { encoding: 'utf8',
      env: { ...process.env, SSH_MCP_SETUP_DEFAULTS: '', USERPROFILE: root, HOME: root } });
    assert.equal(unsetEnv.status, 0, unsetEnv.stdout + unsetEnv.stderr);
    assert.equal(JSON.parse(unsetEnv.stdout).defaultsPath, join(root, '.ssh-mcp-setup-defaults.json'));
    assert.equal(JSON.parse(await readFile(join(root, '.ssh-mcp-setup-defaults.json'), 'utf8')).sshConfigFile, auth);
  } finally { await rm(root, { recursive: true, force: true }); }
});

it('SSH_MCP_SETUP_DEFAULTS overrides where the MCP resolves the saved default', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ssh-mcp-default-env-'));
  const defaultsPath = join(root, 'env-defaults.json');
  try {
    const auth = join(root, 'ssh.json');
    await writeFile(auth, JSON.stringify({ vm: { host: '127.0.0.1', port: 22, username: 'fixture', password: 'fixture' } }));
    await writeFile(defaultsPath, JSON.stringify({ sshConfigFile: auth }) + '\n');
    process.env.SSH_MCP_SETUP_DEFAULTS = defaultsPath;
    try {
      // Single-argument calls resolve the defaults path through the same
      // environment variable the writer script honours.
      const listed = await setupFromTool({ action: 'list_connections' });
      assert.equal(listed.status, 'connections_listed');
      assert.deepEqual(listed.connections, ['vm']);
    } finally { delete process.env.SSH_MCP_SETUP_DEFAULTS; }
  } finally { await rm(root, { recursive: true, force: true }); }
});
