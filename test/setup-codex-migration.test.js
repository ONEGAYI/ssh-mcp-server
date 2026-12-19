import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { registerCandidatePluginTools } from '../build/core/plugin-candidate.js';
import { setupFromTool } from '../build/core/setup-server.js';
import { commandHook } from '../build/services/client-hooks.js';

const script = fileURLToPath(new URL('../scripts/setup-workspace.mjs', import.meta.url));
const action = 'migrate_codex';
async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'codex migration ')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const legacy = bindingName => setupFromTool({
    localRoot: root, bindingName, workspaceId: bindingName ?? 'legacy', clients: ['codex'],
    remoteRoot: '/work', remoteStateDir: '/state', host: 'hidden-value', username: 'test', sshAgent: 'pageant',
  });
  const preview = bindingName => setupFromTool({ action, localRoot: root, bindingName });
  const cli = (...args) => promisify(execFile)(process.execPath, [script, '--codex-migration', '--local-root', root, ...args]);
  const snapshot = async () => Promise.all((await readdir(root, { recursive: true, withFileTypes: true }))
    .filter(e => e.isFile()).map(async e => [e.name, await readFile(join(e.parentPath, e.name), 'utf8')]));
  return { root, legacy, preview, cli, snapshot, toml: join(root, '.codex/config.toml'), hooks: join(root, '.codex/hooks.json') };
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
