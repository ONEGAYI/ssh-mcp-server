import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { registerCandidatePluginTools } from '../build/core/plugin-candidate.js';
import { setupFromTool } from '../build/core/setup-server.js';
import { loadWorkspaceConfig, identityStateDirectory } from '../build/config/workspace.js';
import { registerCodexCall, claimCodexCall } from '../build/services/codex-identity.js';
import { discoverWorkspaceBindings } from '../build/services/plugin-bindings.js';
import { taskOriginFor } from '../build/services/task-origin.js';
import { TaskService } from '../build/services/task-service.js';
import { TransferService } from '../build/services/transfer-service.js';
import { commandHook } from '../build/services/client-hooks.js';

const script = fileURLToPath(new URL('../scripts/setup-workspace.mjs', import.meta.url));
const action = 'migrate_codex';
async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), 'migration-home-'));
  const prior = process.env.CODEX_HOME;
  process.env.CODEX_HOME = home;
  t.after(async () => {
    if (prior === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prior;
    await rm(home, { recursive: true, force: true });
  });
  const root = await realpath(await mkdtemp(join(tmpdir(), 'codex migration ')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const legacy = (bindingName, clients = ['codex']) => setupFromTool({
    localRoot: root, bindingName, workspaceId: bindingName ?? 'legacy', clients, localStateDir: join(root, 'state'),
    remoteRoot: '/work', remoteStateDir: '/state', host: 'hidden-value', username: 'test', sshAgent: 'pageant',
  });
  const preview = bindingName => setupFromTool({ action, localRoot: root, bindingName });
  const cli = (...args) => promisify(execFile)(process.execPath, [script, '--codex-migration', '--local-root', root, ...args]);
  const snapshot = async () => Promise.all((await readdir(root, { recursive: true, withFileTypes: true }))
    .filter(e => e.isFile()).map(async e => [e.name, await readFile(join(e.parentPath, e.name), 'utf8')]));
  const migrate = (migration, revision, bindingName) =>
    setupFromTool({ action, localRoot: root, bindingName, migration, revision });
  return { home, root, legacy, preview, cli, snapshot, migrate, toml: join(root, '.codex/config.toml'), hooks: join(root, '.codex/hooks.json') };
}

test('MCP and CLI offer the same read-only migration of a selected legacy project', async t => {
  const { root, legacy, cli, snapshot } = await fixture(t);
  await legacy('one');
  const before = await snapshot();
  const server = new McpServer({ name: 'candidate', version: 'test' });
  const client = new Client({ name: 'test', version: 'test' });
  const tools = registerCandidatePluginTools(server, {
    host: 'codex', resolveIdentity: async () => ({ workspaceRoot: root, sessionId: 'current' }),
  });
  t.after(async () => { await tools.close(); await client.close(); await server.close(); });
  const [left, right] = InMemoryTransport.createLinkedPair();
  await server.connect(left);
  await client.connect(right);
  const call = args => client.callTool({ name: 'remote_setup', arguments: { action, bindingName: 'one', ...args } });
  const reply = await call({});
  assert.ok(!reply.isError, reply.content[0].text);
  const result = JSON.parse(reply.content[0].text);
  assert.equal(result.status, 'migration_preview');
  assert.equal(result.localRoot, root);
  assert.equal(result.bindingName, 'one');
  assert.deepEqual(result.modeChange, { from: 'project', to: 'plugin' });
  assert.deepEqual(result.wouldRemove.mcpServers, ['ssh-workspace-one']);
  assert.deepEqual(result.wouldRemove.hooks, { SessionStart: 1, UserPromptSubmit: 1 });
  assert.deepEqual(result.hookGroupIndices, { SessionStart: [0], UserPromptSubmit: [0] });
  assert.deepEqual(result.conflicts, []);
  assert.match(result.instructions, /global/i);
  assert.match(result.backup, /original/i);
  assert.match(result.rollback, /restore/i);
  const { stdout } = await cli('--binding-name', 'one');
  assert.doesNotMatch(stdout, /hidden-value|EncodedCommand/);
  assert.deepEqual(JSON.parse(stdout), result);
  assert.equal((await call({ localRoot: tmpdir() })).isError, true);
  assert.equal((await call({ revision: result.revision })).isError, true);
  await assert.rejects(cli('--binding-name', 'one', '--apply', '--revision', result.revision));
  assert.deepEqual(await snapshot(), before);
  await pair(root);
  const applied = await call({ migration: 'apply', revision: result.revision });
  assert.ok(!applied.isError, applied.content[0].text);
  const { rollbackRevision } = JSON.parse(applied.content[0].text);
  assert.equal(JSON.parse((await call({ migration: 'rollback', revision: rollbackRevision })).content[0].text).status,
    'migration_rolled_back');
  assert.deepEqual(await snapshot(), before);
});

test('selection isolates other bindings; a mixed group and same-name manual server block migration', async t => {
  const { legacy, toml, hooks, preview, cli, snapshot } = await fixture(t);
  await legacy('one');
  await legacy('two');
  const pure = await preview('one');
  assert.deepEqual(pure.wouldRemove.mcpServers, ['ssh-workspace-one']);
  assert.deepEqual(pure.wouldRemove.hooks, { SessionStart: 1, UserPromptSubmit: 1 });
  assert.equal(pure.kept.length, 3);
  assert.equal(pure.conflicts.length, 0);
  assert.notEqual((await preview('two')).revision, pure.revision);
  const config = JSON.parse(await readFile(hooks));
  const manual = { type: 'command', command: 'hidden-value' };
  config.hooks.SessionStart[0].hooks.push(manual);
  config.hooks.UserPromptSubmit.push({ hooks: [manual] });
  await writeFile(hooks, JSON.stringify(config));
  await writeFile(toml, '[mcp_servers.ssh-workspace-one]\ncommand = "hidden-value"\n');
  const before = await snapshot();
  const plan = await preview('one');
  assert.deepEqual(plan.wouldRemove, { mcpServers: [], hooks: { SessionStart: 0, UserPromptSubmit: 1 } });
  assert.deepEqual(plan.conflicts.map(c => c.kind), ['mcp', 'hook']);
  assert.equal(plan.conflicts[1].groupIndex, 0);
  assert.ok(plan.kept.some(e => e.event === 'UserPromptSubmit' && e.groupIndex === 2));
  const { stdout } = await cli('--binding-name', 'one');
  assert.doesNotMatch(stdout, /hidden-value|EncodedCommand/);
  assert.deepEqual(JSON.parse(stdout), plan);
  assert.deepEqual(await snapshot(), before);
});

test('CRLF block remains recognizable, but a manual duplicate under another name is a conflict', async t => {
  const { legacy, toml, hooks, preview } = await fixture(t);
  await legacy();
  const original = (await readFile(toml, 'utf8')).replaceAll('\n', '\r\n');
  await writeFile(toml, original + original.replaceAll('ssh-workspace-legacy', 'hidden-value'));
  const config = JSON.parse(await readFile(hooks));
  config.hooks.SessionStart.unshift({ hooks: [{ type: 'command', command: 'hidden-value' }] });
  await writeFile(hooks, JSON.stringify(config));
  const result = await preview();
  assert.deepEqual(result.wouldRemove.mcpServers, ['ssh-workspace-legacy']);
  assert.deepEqual(result.conflicts.map(c => c.serverIndex), [1]);
  assert.deepEqual(result.hookGroupIndices, { SessionStart: [1], UserPromptSubmit: [0] });
  assert.doesNotMatch(JSON.stringify(result), /hidden-value/);
});

test('edited, unmarked or ambiguous MCP blocks, foreign hooks and escaping targets cannot claim ownership', async t => {
  const { root, legacy, toml, hooks, preview } = await fixture(t);
  const { profilePath } = await legacy();
  const original = await readFile(toml, 'utf8');
  const foreign = join(root, '..', '.ssh-mcp-workspace.json');
  const config = JSON.parse(await readFile(hooks));
  const prompt = config.hooks.UserPromptSubmit;
  const cmd = prompt[0].hooks[0];
  prompt.push({ hooks: [{ ...cmd, commandWindows: 'hidden-value' }] });
  prompt.push({ hooks: [{ ...cmd, ...commandHook([process.execPath, join(root, 'recovery.js'), '--workspace', foreign, '--client', 'codex']) }] });
  prompt.push({ hooks: [{ type: 'process', args: ['recovery.js', '--workspace', profilePath] }] });
  await writeFile(hooks, JSON.stringify(config));
  for (const source of [
    original.replace(/^#.*\n/gm, ''),
    original.replace('enabled = true', '# hidden-value\nenabled = true'),
    original.replace('enabled = true', 'enabled = true\nenv = {TOKEN = "hidden-value"}'),
    original.replace('command = ', 'command = "foreign" # '),
    original + '# ssh-mcp begin ssh-workspace-legacy\n',
    '# ssh-mcp begin ssh-workspace-legacy\n# ssh-mcp end ssh-workspace-legacy\n',
  ]) {
    assert.notEqual(source, original);
    await writeFile(toml, source);
    const plan = await preview();
    assert.deepEqual(plan.wouldRemove.mcpServers, []);
    assert.deepEqual(plan.wouldRemove.hooks, { SessionStart: 1, UserPromptSubmit: 1 });
    assert.deepEqual(plan.conflicts.map(c => c.kind), ['mcp', 'hook', 'hook', 'hook']);
    assert.doesNotMatch(JSON.stringify(plan), /hidden-value|EncodedCommand/);
    assert.equal(await readFile(toml, 'utf8'), source);
  }
});

test('revision binds target, mode, exact profile and both Codex files including absence', async t => {
  const { root, toml, hooks, preview } = await fixture(t);
  const empty = await preview();
  assert.equal(empty.exists, false);
  assert.equal(empty.modeChange, null);
  assert.deepEqual(await readdir(root), []);
  assert.deepEqual(await preview(), empty);
  assert.notEqual((await preview('other')).revision, empty.revision);
  assert.notEqual((await (await fixture(t)).preview()).revision, empty.revision);
  const profile = { workspaceId: 'old', clients: ['codex'], connectionName: 'unavailable',
    sshConfigFile: 'missing.json', remoteRoot: '/work', remoteStateDir: '/state' };
  await mkdir(join(root, '.codex'));
  const changes = [
    [empty.profilePath, JSON.stringify(profile)], [toml, ''], [hooks, '{}'],
    [toml, '# note\n'], [hooks, '{}\n'], [empty.profilePath, JSON.stringify(profile) + '\n'],
    [empty.profilePath, JSON.stringify({ ...profile, codexIntegration: 'plugin' })],
  ];
  const revisions = new Set([empty.revision]);
  for (const [file, text] of changes) {
    await writeFile(file, text);
    const result = await preview();
    assert.ok(!revisions.has(result.revision));
    revisions.add(result.revision);
    assert.deepEqual(await preview(), result);
  }
  const migrated = await preview();
  assert.equal(migrated.currentMode, 'plugin');
  assert.equal(migrated.modeChange, null);
  assert.deepEqual(migrated.wouldRemove, { mcpServers: [], hooks: { SessionStart: 0, UserPromptSubmit: 0 } });
});

test('broken project files and path escapes are rejected without following links or repairing data', async t => {
  const { root, toml, hooks, preview, legacy } = await fixture(t);
  const other = await fixture(t);
  const { profilePath } = await legacy();
  const profile = JSON.parse(await readFile(profilePath));
  for (const [file, text] of [[toml, '[hidden-value'], [hooks, '{"hooks":{"SessionStart":null}}'],
    [hooks, '{"hooks":{"UserPromptSubmit":[{"hooks":[null]}]}}'], [profilePath, '{"hidden-value"']]) {
    const original = await readFile(file);
    await writeFile(file, text);
    await assert.rejects(preview(), e => e.code === 'SETUP_INVALID_CONFIG' && !e.message.includes('hidden-value'));
    assert.equal(await readFile(file, 'utf8'), text);
    await writeFile(file, original);
  }
  await assert.rejects(preview('../escape'), { code: 'SETUP_INVALID_BINDING' });
  await writeFile(profilePath, JSON.stringify({ ...profile, localRoot: other.root }));
  await assert.rejects(preview(), { code: 'WORKSPACE_MISMATCH' });
  await symlink(join(root, '.codex'), join(other.root, '.codex'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(other.preview(), { code: 'SETUP_INVALID_PATH' });
});


async function pair(root, fail = false) {
  await registerCodexCall({ hook_event_name: 'PreToolUse', session_id: 'original', turn_id: 'turn',
    tool_use_id: 'call', tool_name: 'mcp__ssh_mcp_workspace__remote_bindings', cwd: root });
  const server = new McpServer({ name: 'migration', version: 'test' });
  const client = new Client({ name: 'test', version: 'test' });
  const tools = registerCandidatePluginTools(server, {
    host: 'codex', resolveIdentity: (name, extra) => claimCodexCall(name, extra._meta),
    discoverBindings: path => {
      if (fail) throw new Error('Discovery failed');
      return discoverWorkspaceBindings(path, 'codex');
    },
  });
  const [left, right] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(left);
    await client.connect(right);
    const result = await client.callTool({ name: 'remote_bindings', arguments: {},
      _meta: { threadId: 'original', callId: 'call', 'x-codex-turn-metadata': { turn_id: 'turn' } } });
    assert.equal(!!result.isError, fail, result.content[0].text);
  } finally { await tools.close(); await client.close(); await server.close(); }
}

test('paired but failed remote_bindings is not evidence for migration', async t => {
  const { root, legacy, migrate, preview, snapshot } = await fixture(t);
  await legacy();
  const { revision } = await preview();
  const before = await snapshot();
  await pair(root, true);
  await assert.rejects(migrate('apply', revision), { code: 'CODEX_PLUGIN_REQUIRED' });
  assert.deepEqual(await snapshot(), before);
});

test('apply needs explicit confirmation, current revision and live project-bound plugin evidence', async t => {
  const { root, legacy, migrate, preview, snapshot, toml, cli } = await fixture(t);
  await legacy();
  const { revision } = await preview();
  const before = await snapshot();
  await assert.rejects(migrate('apply'), { code: 'SETUP_REVISION_REQUIRED' });
  await assert.rejects(migrate(undefined, revision), { code: 'SETUP_CONFLICT' });
  await assert.rejects(migrate('apply', revision), { code: 'CODEX_PLUGIN_REQUIRED' });
  await assert.rejects(cli('--apply', '--revision', revision), e => JSON.parse(e.stderr).code === 'CODEX_PLUGIN_REQUIRED');
  assert.deepEqual(await snapshot(), before);
  await pair(root);
  await writeFile(toml, (await readFile(toml, 'utf8')) + '# new edit\n');
  const edited = await snapshot();
  await assert.rejects(migrate('apply', revision), { code: 'SETUP_CONFLICT' });
  assert.deepEqual(await snapshot(), edited);
  await writeFile(toml, '[mcp_servers.ssh-workspace-legacy]\ncommand = "mine"\n');
  const conflict = await snapshot();
  await assert.rejects(migrate('apply', (await preview()).revision), { code: 'SETUP_CONFLICT' });
  assert.deepEqual(await snapshot(), conflict);
});

test('CLI applies only the exact previewed groups and binding; MCP rollback guards every postimage', async t => {
  const { root, legacy, preview, cli, snapshot, migrate, toml, hooks } = await fixture(t);
  await legacy('one');
  await legacy('two');
  const manual = { hooks: [{ type: 'command', command: 'mine' }] };
  const config = JSON.parse(await readFile(hooks));
  config.hooks.SessionStart.unshift({ hooks: [] }, manual);
  config.hooks.Stop = [manual];
  await writeFile(hooks, JSON.stringify(config));
  await writeFile(toml, '# keep\r\n' + (await readFile(toml, 'utf8')).replaceAll('\n', '\r\n'));
  const before = await snapshot();
  const plan = await preview('one');
  await pair(root);
  const result = JSON.parse((await cli('--binding-name', 'one', '--apply', '--revision', plan.revision)).stdout);
  assert.equal(result.status, 'migration_applied');
  const after = await preview('one');
  assert.equal(after.currentMode, 'plugin');
  assert.equal(after.revision, result.rollbackRevision);
  assert.deepEqual(after.wouldRemove, { mcpServers: [], hooks: { SessionStart: 0, UserPromptSubmit: 0 } });
  assert.equal((await preview('two')).currentMode, 'project');
  const rest = await readFile(toml, 'utf8');
  assert.ok(rest.startsWith('# keep\r\n'));
  assert.doesNotMatch(rest, /ssh-workspace-one/);
  assert.match(rest, /ssh-workspace-two/);
  config.hooks.SessionStart.splice(2, 1);
  config.hooks.UserPromptSubmit.shift();
  assert.deepEqual(JSON.parse(await readFile(hooks)), config);
  await writeFile(toml, rest + '# mine\n');
  const edited = await snapshot();
  await assert.rejects(migrate('rollback', (await preview('one')).revision, 'one'),
    e => e.code === 'SETUP_CONFLICT' && /manual/i.test(e.message));
  assert.deepEqual(await snapshot(), edited);
  await writeFile(toml, rest);
  assert.equal((await migrate('rollback', after.revision, 'one')).status, 'migration_rolled_back');
  assert.deepEqual(await snapshot(), before);
});

test('unproven legacy work blocks both kinds; known ZCode work keeps original IDs without execution', async t => {
  const { root, legacy, preview, snapshot, migrate } = await fixture(t);
  const { profilePath } = await legacy(undefined, ['codex', 'zcode']);
  const cfg = await loadWorkspaceConfig(profilePath);
  const origin = await taskOriginFor(cfg, 'zcode');
  const dir = identityStateDirectory(cfg.localStateDir, cfg.identity);
  const sessionId = 'old-session', jobId = 'job-1', transferId = 'a'.repeat(32);
  const task = join(dir, 'tasks', jobId), transfer = join(dir, 'transfers', transferId);
  await mkdir(task, { recursive: true });
  await mkdir(transfer, { recursive: true });
  const putTask = scoped => writeFile(join(task, 'record.json'), JSON.stringify({
    schemaVersion: 1, jobId, sessionId, protocol: 2, workspaceId: cfg.identity, ...scoped,
  }));
  const putTransfer = scoped => writeFile(join(transfer, 'record.json'), JSON.stringify({
    schemaVersion: 1, transferId, workspaceId: cfg.workspaceId, sessionId, direction: 'upload', localPath: 'x',
    remotePath: '/x', totalBytes: 1, totalSha256: '0'.repeat(64), chunkSize: 1, overwrite: false,
    create: true, expectedVersion: null, createdAt: new Date().toISOString(), ...scoped,
  }));
  const { revision } = await preview();
  await pair(root);
  for (const put of [putTask, putTransfer]) {
    await put();
    const before = await snapshot();
    await assert.rejects(migrate('apply', revision), { code: 'SETUP_PENDING_OPERATIONS' });
    assert.deepEqual(await snapshot(), before);
    await put({ schemaVersion: 2, origin });
  }
  async function check() {
    const config = await loadWorkspaceConfig(profilePath);
    const tasks = new TaskService({}, config.localStateDir, config.identity);
    const transfers = new TransferService({}, config, {});
    const current = await taskOriginFor(config, 'zcode');
    assert.deepEqual((await tasks.pending(sessionId, current)).map(t => t.jobId), [jobId]);
    assert.deepEqual((await transfers.forOrigin(current).pending(sessionId)).map(t => t.transferId), [transferId]);
    assert.equal((await transfers.pendingAcross())[0].origin, undefined);
  }
  await check();
  await migrate('apply', revision);
  await check();
});

for (const destination of ['config.toml', 'hooks.json']) {
  test('recover interrupted migration after replacing ' + destination + ' in a new process', async t => {
    const { root, home, legacy, snapshot, preview, cli, migrate } = await fixture(t);
    await legacy();
    await legacy('other');
    const { revision } = await preview();
    const before = await snapshot();
    await pair(root);
    const inject = join(home, 'interrupt.mjs');
    await writeFile(inject, `
      import fs from 'node:fs/promises';
      import { basename } from 'node:path';
      import { syncBuiltinESMExports } from 'node:module';
      const rename = fs.rename;
      fs.rename = async (src, dst) => {
        await rename(src, dst);
        if (basename(dst) === '${destination}') process.exit(73);
      };
      syncBuiltinESMExports();
    `);
    await assert.rejects(promisify(execFile)(process.execPath, ['--import', pathToFileURL(inject).href,
      script, '--codex-migration', '--local-root', root, '--apply', '--revision', revision]), { code: 73 });
    const interrupted = JSON.parse((await cli()).stdout);
    assert.notEqual(interrupted.revision, revision);
    assert.equal(interrupted.recovery.phase, 'prepared');
    const mid = await snapshot();
    await assert.rejects(migrate('apply', (await preview('other')).revision, 'other'),
      e => e.code === 'SETUP_CONFLICT' && /rollback/i.test(e.message));
    assert.deepEqual(await snapshot(), mid);
    const restored = JSON.parse((await cli('--rollback', '--revision', interrupted.revision)).stdout);
    assert.equal(restored.status, 'migration_rolled_back');
    assert.deepEqual(await snapshot(), before);
  });
}

test('a handled write failure automatically restores the initial project and permits a fresh retry', async t => {
  const { root, home, legacy, snapshot, preview, migrate } = await fixture(t);
  await legacy();
  await pair(root);
  const { revision } = await preview();
  const before = await snapshot();
  const inject = join(home, 'failure.mjs');
  await writeFile(inject, `
    import fs from 'node:fs/promises';
    import { basename } from 'node:path';
    import { syncBuiltinESMExports } from 'node:module';
    const rename = fs.rename;
    fs.rename = async (src, dst) => {
      if (basename(dst) === '.ssh-mcp-workspace.json') throw Object.assign(new Error(), { code: 'EBUSY' });
      return rename(src, dst);
    };
    syncBuiltinESMExports();
  `);
  await assert.rejects(promisify(execFile)(process.execPath, ['--import', pathToFileURL(inject).href,
    script, '--codex-migration', '--local-root', root, '--apply', '--revision', revision]),
    e => JSON.parse(e.stderr).code === 'EBUSY');
  assert.deepEqual(await snapshot(), before);
  assert.equal((await migrate('apply', revision)).status, 'migration_applied');
});

test('a different root, expired proof or project-local CODEX_HOME cannot prove plugin availability', async t => {
  const { root, home, legacy, migrate, preview, snapshot } = await fixture(t);
  await legacy();
  const { revision } = await preview();
  const before = await snapshot();
  const other = join(home, 'other');
  await mkdir(other);
  await pair(other);
  await assert.rejects(migrate('apply', revision), { code: 'CODEX_PLUGIN_REQUIRED' });
  const fresh = join(home, 'fresh');
  await mkdir(fresh);
  process.env.CODEX_HOME = fresh;
  await pair(root);
  const now = Date.now();
  t.mock.method(Date, 'now', () => now + 120001);
  await assert.rejects(migrate('apply', revision), { code: 'CODEX_PLUGIN_REQUIRED' });
  t.mock.restoreAll();
  assert.deepEqual(await snapshot(), before);
  process.env.CODEX_HOME = join(root, '.codex');
  await pair(root);
  const unsafe = await snapshot();
  await assert.rejects(migrate('apply', revision), { code: 'CODEX_PLUGIN_REQUIRED' });
  assert.deepEqual(await snapshot(), unsafe);
});

test('absent project entries stay absent; plugin work blocks rollback until acknowledged', async t => {
  const { root, home, legacy, preview, migrate, toml, hooks } = await fixture(t);
  const { profilePath } = await legacy();
  await rm(toml);
  await rm(hooks);
  await pair(root);
  const result = await migrate('apply', (await preview()).revision);
  const config = await loadWorkspaceConfig(profilePath);
  const origin = await taskOriginFor(config, 'codex', home);
  const jobId = 'plugin-job';
  const task = join(identityStateDirectory(config.localStateDir, config.identity), 'tasks', jobId);
  await mkdir(task, { recursive: true });
  await writeFile(join(task, 'record.json'), JSON.stringify({ schemaVersion: 2, jobId, origin,
    sessionId: 'original', protocol: 2, workspaceId: config.identity }));
  await assert.rejects(migrate('rollback', result.rollbackRevision), { code: 'SETUP_PENDING_OPERATIONS' });
  await writeFile(join(task, 'ack.json'), JSON.stringify({ jobId, acknowledgedAt: new Date().toISOString() }));
  assert.equal((await migrate('rollback', result.rollbackRevision)).status, 'migration_rolled_back');
  assert.deepEqual(await readdir(join(root, '.codex')), []);
});
