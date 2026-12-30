import test from 'node:test';
import assert from 'node:assert/strict';
import { link, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { registerCandidatePluginTools } from '../build/core/plugin-candidate.js';
import { RemoteAgentClient } from '../build/services/remote-agent-client.js';
import { MaintenanceService } from '../build/services/maintenance.js';
import { setupFromTool } from '../build/core/setup-server.js';
import { identityStateDirectory, loadWorkspaceConfig, profileSchema } from '../build/config/workspace.js';
import { removeWorkspaceBinding, revisionOf } from '../build/services/workspace-setup.js';
import { legacyV3 } from './legacy-doc-generations.mjs';
import { CommandLineParser } from '../build/cli/command-line-parser.js';
import { discoverHookBindings, discoverWorkspaceBindings } from '../build/services/plugin-bindings.js';

function isolateRuntime(t, home) {
  for (const [key, value] of Object.entries({ CODEX_HOME: home, SSH_MCP_SERVICE_STATE_DIR: join(home, 'service') })) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  t.mock.method(MaintenanceService.prototype, 'maybeMaintain', async () => ({}));
}

async function fixture(t, host, afterDiscovery) {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'dual setup ')));
  const workspaceRoot = join(home, 'project');
  const sshConfigFile = join(home, 'external.json');
  const auth = JSON.stringify({ vm: { host: '127.0.0.1', port: 1, username: 'test', password: 'hidden-test-value' } });
  await mkdir(workspaceRoot);
  await writeFile(sshConfigFile, auth);
  const server = new McpServer({ name: host, version: 'test' });
  const client = new Client({ name: 'test', version: 'test' });
  const [left, right] = InMemoryTransport.createLinkedPair();
  const tools = registerCandidatePluginTools(server, {
    host,
    resolveIdentity: async () => ({ workspaceRoot, sessionId: 'current' }),
    async discoverBindings(root) {
      const result = await discoverWorkspaceBindings(root, host);
      await afterDiscovery?.();
      return result;
    },
  });
  t.after(async () => {
    await tools.close(); await client.close(); await server.close();
    await rm(home, { recursive: true, force: true });
  });
  await server.connect(left);
  await client.connect(right);
  async function call(name, args) {
    const result = await client.callTool({ name, arguments: args });
    const body = result.content[0].text;
    assert.doesNotMatch(body, /hidden-test-value/);
    return JSON.parse(body);
  }
  return { home, root: workspaceRoot, auth, client, call,
    input: { sshConfigFile, localStateDir: join(home, 'state'), remoteRoot: '/work', remoteStateDir: '/state' },
    setup: args => call('remote_setup', args), list: () => call('remote_bindings', {}) };
}

for (const host of ['codex', 'zcode']) {
  test(host + ': concise input errors name each field once, before dispatch', async t => {
    const { client } = await fixture(t, host);
    const invalid = async (name, args) => {
      const result = await client.callTool({ name, arguments: args });
      assert.equal(result.isError, true);
      return result.content[0].text;
    };
    const blank = { intent: '', command: '' };
    const text = await invalid('remote_bash', { commands: [blank, blank] });
    for (const i of [0, 1]) for (const field of ['intent', 'command']) {
      assert.equal(text.split(`commands[${i}].${field}`).length, 2, text);
    }
    assert.ok(Buffer.byteLength(text) <= 240, text);
    assert.match(await invalid('remote_bash', { intent: 'x', command: '  ' }), /blank.*command/i);
    for (const name of ['remote_help', 'remote_bindings']) {
      assert.match(await invalid(name, { sessionId: 'forged' }), /\{\}.*sessionId/);
    }
    assert.match(await invalid('remote_service', { action: 'start' }), /read.only.*status.*list/i);
    for (const name of ['remote_upload', 'remote_download']) {
      const wrong = await invalid(name, { localPaths: ['file'] });
      assert.match(wrong, /remove.*localPaths/i);
      assert.doesNotMatch(wrong, /chunk-size|budget/);
      assert.match(await invalid(name, { chunkSize: 1 }), /CLI --chunk-size\/--budget/);
    }
  });

  test(host + ': binding guidance distinguishes missing, damaged and stale profiles', async t => {
    const { root, input, setup, list, call } = await fixture(t, host);
    const missing = await call('remote_workspace', {});
    assert.equal(missing.code, 'WORKSPACE_NOT_CONFIGURED');
    assert.match(missing.message, /remote_setup/);
    const broken = join(root, '.ssh-mcp-workspace.bad.json');
    await writeFile(broken, '{');
    const { error } = (await list()).bindings[0];
    assert.equal(error.code, 'BINDING_PROFILE_INVALID');
    assert.match(error.message, /fix.*JSON/i);
    const bad = await call('remote_service', { action: 'list' });
    assert.equal(bad.code, 'BINDING_CONFIG_INVALID');
    assert.match(bad.message, /fix|repair/i);
    await setup({ ...input, bindingName: 'lab' });
    const { revision } = await setup({ action: 'inspect', bindingName: 'lab' });
    const stale = await setup({ action: 'update', bindingName: 'lab', revision: '0'.repeat(64), pythonPath: '/other' });
    assert.equal(stale.code, 'SETUP_CONFLICT');
    assert.match(stale.message, /inspect.*review/i);
    const locked = await setup({ action: 'update', bindingName: 'lab', revision, remoteRoot: '/other' });
    assert.equal(locked.code, 'SETUP_IDENTITY_LOCKED');
    assert.match(locked.message, /remoteRoot.*new binding/);
    assert.ok(locked.message.length < 165);
  });

  test(host + ': initial setup advertises configurable file scope without a new prompt', async t => {
    const { input, setup } = await fixture(t, host);
    const configured = await setup(input);
    assert.equal(configured.status, 'configured');
    assert.equal(configured.sshVerified, false);
    assert.equal(configured.directoryScope, 'restricted');
    assert.match(configured.directoryScopeHint, /用户明确同意.*remote_setup.*directoryScope.*unrestricted/);
    assert.match(configured.directoryScopeHint, /读写保护/);
    const open = await setup({ ...input, bindingName: 'open', directoryScope: 'unrestricted' });
    assert.equal(open.directoryScope, 'unrestricted');
    assert.equal(open.directoryScopeHint, undefined);
  });

  test(host + ': recover original identifiers without relaunching work, including partial pages and batches', async t => {
    const { home, input, call, setup } = await fixture(t, host);
    isolateRuntime(t, home);
    const configured = await setup(input);
    const config = await loadWorkspaceConfig(configured.profilePath, host, 'plugin');
    const state = identityStateDirectory(config.localStateDir, config.identity);
    const jobId = 'missing', transferId = '1'.repeat(32);
    for (const name of ['remote_status', 'remote_wait', 'remote_output', 'remote_cancel', 'remote_ack']) {
      const error = await call(name, { jobId });
      assert.equal(error.code, 'JOB_NOT_FOUND', name);
      assert.equal(error.jobId, jobId, name);
      assert.match(error.message, /remote_pending/, name);
      assert.equal(error.retriable, false);
    }
    for (const name of ['remote_wait', 'remote_output', 'remote_ack']) {
      const batch = await call(name, { jobIds: [jobId] });
      const [failed] = batch.results ?? batch.failed;
      assert.equal(failed.jobId, jobId);
      assert.match(failed.message, /remote_pending/);
    }
    for (const name of ['remote_upload', 'remote_download']) {
      assert.match((await call(name, { path: 'item' })).message, name === 'remote_upload'
        ? /localPath.*source/i : /localPath.*target/i);
      for (const args of [{ action: 'resume' }, { action: 'status', transferId }]) {
        const error = await call(name, args);
        assert.equal(error.code, args.transferId ? 'TRANSFER_NOT_FOUND' : 'INVALID_REQUEST');
        assert.match(error.message, /remote_transfer_pending/);
        assert.equal(error.transferId, args.transferId);
      }
    }
    for (const [name, folder, id, tool] of [
      ['remote_pending', 'tasks', jobId, 'remote_status'],
      ['remote_transfer_pending', 'transfers', transferId, 'status'],
    ]) {
      assert.equal((await call(name, {})).hint, undefined);
      await mkdir(join(state, folder, id), { recursive: true });
      const page = await call(name, {});
      assert.equal(page.registryIssueCount, 1);
      assert.match(page.hint, new RegExp('incomplete.*' + tool, 'i'));
    }
  });

  test(host + ': workspace scope guidance follows inspect/update in the same plugin session', async t => {
    const { home, input, call, setup } = await fixture(t, host);
    isolateRuntime(t, home);
    t.mock.method(RemoteAgentClient.prototype, 'call', async (action, request) =>
      action === 'file_workspace' ? { remoteRoot: request.workspaceRoot, directoryScope: request.directoryScope } : {});
    assert.equal((await setup(input)).status, 'configured');
    for (const args of [{}, { verbose: true }]) {
      const restricted = await call('remote_workspace', args);
      assert.equal(restricted.directoryScope, 'restricted');
      assert.match(restricted.directoryScopeHint, /remote_setup.*unrestricted/);
    }
    const { revision } = await setup({ action: 'inspect' });
    const updated = await setup({ action: 'update', revision, directoryScope: 'unrestricted' });
    assert.equal(updated.status, 'updated');
    const open = await call('remote_workspace', {});
    assert.equal(open.directoryScope, 'unrestricted');
    assert.equal(open.directoryScopeHint, undefined);
    assert.match(updated.effective, /directoryScope.*next plugin file call/);
  });

  test(host + ': offline help gives scope guidance without suggesting a shell bypass', async t => {
    const { call } = await fixture(t, host);
    const { guide } = await call('remote_help', {});
    assert.match(guide, /directoryScope.*restricted.*用户明确同意.*remote_setup.*inspect.*revision.*update.*unrestricted/);
    assert.match(guide, /allowedRemotePaths/);
    assert.match(guide, /不.*Shell.*绕过/i);
  });

  test(host + ': new single and shared bindings are immediately usable without project registration', async t => {
    const { root, auth, input, setup, list } = await fixture(t, host);
    assert.deepEqual((await list()).bindings, []);
    assert.deepEqual((await setup({ action: 'list_connections', sshConfigFile: input.sshConfigFile })).connections, ['vm']);
    assert.equal((await setup({ sshConfigFile: input.sshConfigFile })).status, 'needs_input');
    assert.deepEqual(await readdir(root), []);
    for (const [bindingName, clients] of [['solo', undefined], ['shared', ['codex', 'zcode']]]) {
      const target = { bindingName };
      const result = await setup({ ...target, ...input, clients });
      assert.equal(result.status, 'configured', JSON.stringify(result));
      assert.equal(result.pluginManaged, true);
      assert.equal((await list()).defaultBinding, bindingName);
      const { config, revision } = await setup({ ...target, action: 'inspect' });
      assert.equal(config.policy.search.respectGitignore, true);
      assert.deepEqual(config.clients, clients ?? [host]);
      assert.equal(config.codexIntegration, config.clients.includes('codex') ? 'plugin' : undefined);
      const update = await setup({ ...target, action: 'update', revision, sessionStart: { maxBytes: 0 } });
      assert.deepEqual(update.changed, ['sessionStart.maxBytes']);
      assert.equal(update.policy.search.respectGitignore, true);
      assert.equal(JSON.parse(await readFile(result.profilePath)).policy?.search?.respectGitignore, undefined);
      assert.equal((await setup({ ...target, action: 'remove', revision })).code, 'SETUP_CONFLICT');
      assert.deepEqual(await readdir(root), ['.ssh-mcp-workspace.' + bindingName + '.json']);
      assert.equal((await setup({ ...target, action: 'remove', revision: update.revision })).status, 'removed');
      assert.deepEqual((await list()).bindings, []);
      assert.deepEqual(await readdir(root), []);
      assert.equal(await readFile(input.sshConfigFile, 'utf8'), auth);
    }
  });
}

test('adding Codex via plugin chooses plugin mode and never edits existing user integrations', async t => {
  const { root, input, setup, client } = await fixture(t, 'zcode');
  await mkdir(join(root, '.codex'));
  await mkdir(join(root, '.zcode'));
  const files = { '.codex/config.toml': '# user settings\r\n', '.codex/hooks.json': '{ "hooks": {} }',
    '.zcode/config.json': '{ "mcp": {} }' };
  for (const [path, text] of Object.entries(files)) await writeFile(join(root, path), text);
  const { profilePath } = await setup(input);
  const { revision } = await setup({ action: 'inspect' });
  const result = await setup({ action: 'update', revision, clients: ['zcode', 'codex', 'agy'] });
  assert.equal(result.status, 'updated');
  assert.equal((await setup({ action: 'inspect' })).config.codexIntegration, 'plugin');
  assert.equal((await discoverWorkspaceBindings(root, 'codex')).bindings.length, 1);
  const [agy] = await readdir(join(root, '.agents/plugins'));
  const mcp = JSON.parse(await readFile(join(root, '.agents/plugins', agy, 'mcp_config.json')));
  assert.deepEqual(mcp.mcpServers.workspace.args.slice(1), ['--workspace', profilePath]);
  const update = { action: 'update', revision: result.revision, codexIntegration: 'project' };
  assert.equal((await client.callTool({ name: 'remote_setup', arguments: update })).isError, true);
  const off = await setup({ action: 'update', revision: result.revision, clients: ['zcode'] });
  assert.equal(off.status, 'updated');
  const raw = JSON.parse(await readFile(profilePath));
  assert.equal(raw.codexIntegration, undefined);
  assert.equal(profileSchema.safeParse({ ...raw, codexIntegration: 'plugin' }).success, false);
  for (const [path, text] of Object.entries(files)) assert.equal(await readFile(join(root, path), 'utf8'), text);
});

test('standalone project mode stays invisible to Codex plugin; ZCode cannot migrate it via update', async t => {
  const { root, input, setup } = await fixture(t, 'zcode');
  const clients = ['zcode', 'codex'];
  const { profilePath } = await setupFromTool({ ...input, localRoot: root, clients });
  const hooks = join(root, '.codex/hooks.json');
  const edited = JSON.stringify(JSON.parse(await readFile(hooks)));
  await writeFile(hooks, edited);
  assert.equal(JSON.parse(await readFile(profilePath)).codexIntegration, undefined);
  const { revision, config } = await setup({ action: 'inspect' });
  assert.equal(config.codexIntegration, 'project');
  await assert.rejects(setupFromTool({ localRoot: root, action: 'inspect' }, undefined, undefined, 'codex'),
    { code: 'SETUP_PROFILE_NOT_FOUND' });
  assert.equal((await setup({ action: 'update', revision, clients: ['zcode'] })).code, 'SETUP_CONFLICT');
  const result = await setup({ action: 'update', revision, clients, sessionStart: { enabled: true } });
  assert.equal(result.status, 'updated');
  assert.equal(JSON.parse(await readFile(profilePath)).codexIntegration, undefined);
  assert.equal(await readFile(hooks, 'utf8'), edited);
});

test('setup rejects cross-project aliases and profiles redirecting removal to another directory', async t => {
  const { home, root, input, setup } = await fixture(t, 'codex');
  const other = join(home, 'other');
  await mkdir(other);
  const alias = join(root, 'alias');
  await symlink(other, alias, 'junction');
  assert.equal((await setup({ ...input, localRoot: alias })).code, 'WORKSPACE_MISMATCH');
  assert.deepEqual(await readdir(other), []);
  const { profilePath } = await setup(input);
  const content = JSON.stringify({ ...JSON.parse(await readFile(profilePath)), localRoot: alias });
  await writeFile(profilePath, content);
  for (const action of ['inspect', 'update', 'remove']) {
    const result = await setup({ action, revision: revisionOf(content) });
    assert.equal(result.code, 'WORKSPACE_MISMATCH', action);
  }
  assert.equal(await readFile(profilePath, 'utf8'), content);
  assert.deepEqual(await readdir(other), []);
});

test('a rejected profile path cannot leave a generated connection behind', async t => {
  const { root, setup } = await fixture(t, 'zcode');
  const profile = join(root, '.ssh-mcp-workspace.json');
  try { await symlink(join(root, 'missing.json'), profile, 'file'); }
  catch (error) { if (error.code === 'EPERM') return t.skip('file symlinks unavailable'); throw error; }
  const result = await setup({ host: '127.0.0.1', username: 'fixture', sshAgent: 'pageant',
    remoteRoot: '/work', remoteStateDir: '/state' });
  assert.equal(result.code, 'SETUP_INVALID_PATH');
  assert.deepEqual(await readdir(root), ['.ssh-mcp-workspace.json']);
});

test('an external library cannot be unlinked through a generated-path alias', async t => {
  const { root, auth, input, setup } = await fixture(t, 'codex');
  await setup(input);
  try { await symlink(input.sshConfigFile, join(root, '.ssh-mcp-connection.json'), 'file'); }
  catch (error) { if (error.code === 'EPERM') return t.skip('file symlinks unavailable'); throw error; }
  const { revision } = await setup({ action: 'inspect' });
  const result = await setup({ action: 'remove', revision });
  assert.equal(result.connectionFile.removed, false);
  assert.equal(await readFile(input.sshConfigFile, 'utf8'), auth);
});

test('plugin removal checks transfers from every session before touching the binding', async t => {
  const { auth, input, setup } = await fixture(t, 'codex');
  const { profilePath } = await setup(input);
  const { revision } = await setup({ action: 'inspect' });
  const config = await loadWorkspaceConfig(profilePath);
  const transferId = 'a'.repeat(32);
  const dir = join(identityStateDirectory(config.localStateDir, config.identity), 'transfers', transferId);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'record.json'), JSON.stringify({ schemaVersion: 1, transferId,
    workspaceId: config.workspaceId, sessionId: 'other', direction: 'upload', localPath: 'x',
    remotePath: '/x', totalBytes: 1, totalSha256: '0'.repeat(64), chunkSize: 1, overwrite: false,
    create: true, expectedVersion: null, createdAt: new Date().toISOString() }));
  assert.equal((await setup({ action: 'remove', revision })).code, 'SETUP_PENDING_OPERATIONS');
  assert.equal((await setup({ action: 'inspect' })).revision, revision);
  assert.equal(await readFile(input.sshConfigFile, 'utf8'), auth);
});

test('a sibling Codex-only plugin binding keeps project-wide documents through preview and removal', async t => {
  const { root, input, setup, list } = await fixture(t, 'codex');
  const { profilePath } = await setup(input);
  await setup({ ...input, bindingName: 'sibling' });
  const path = join(root, 'AGENTS.md');
  await writeFile(path, legacyV3);
  const preview = await removeWorkspaceBinding(profilePath);
  assert.equal(preview.wouldRemove.lastBinding, false);
  const removed = await setup({ action: 'remove', revision: preview.revision });
  assert.equal(removed.lastBinding, false);
  assert.equal(await readFile(path, 'utf8'), legacyV3);
  assert.equal((await list()).defaultBinding, 'sibling');
});

test('a plugin cannot adopt a supplied library as its own generated connection', async t => {
  const { root, auth, input, setup } = await fixture(t, 'zcode');
  const path = join(root, '.ssh-mcp-connection.json');
  await writeFile(path, auth);
  assert.equal((await setup({ ...input, sshConfigFile: path })).code, 'SETUP_CONFLICT');
  assert.deepEqual(await readdir(root), ['.ssh-mcp-connection.json']);
  assert.equal(await readFile(path, 'utf8'), auth);
});

test('changing session settings never rewrites an existing AGY registration', async t => {
  const { root, input, setup } = await fixture(t, 'codex');
  await setup({ ...input, clients: ['codex', 'agy'] });
  const { revision } = await setup({ action: 'inspect' });
  const [dir] = await readdir(join(root, '.agents/plugins'));
  const path = join(root, '.agents/plugins', dir, 'hooks.json');
  const hooks = JSON.stringify(JSON.parse(await readFile(path)));
  await writeFile(path, hooks);
  const result = await setup({ action: 'update', revision, sessionStart: { enabled: true } });
  assert.equal(result.status, 'updated');
  assert.equal(await readFile(path, 'utf8'), hooks);
});


for (const host of ['codex', 'zcode']) {
  test(host + ': copied foreign profiles cannot list, run or inspect outside the host root', async t => {
    const { root, home, setup, list, input, call } = await fixture(t, host);
    const { profilePath } = await setup(input);
    const other = join(home, 'other');
    await mkdir(other);
    const copied = JSON.stringify({ ...JSON.parse(await readFile(profilePath)), localRoot: other });
    await writeFile(profilePath, copied);
    // Standalone --workspace retains its explicit target, unlike the global plugin.
    assert.equal((await loadWorkspaceConfig(profilePath)).localRoot, other);
    const parser = t.mock.method(CommandLineParser, 'parseArgs');
    const summary = await list();
    assert.equal(parser.mock.callCount(), 0, 'foreign library read before root verification');
    assert.equal(summary.defaultBinding, null);
    assert.deepEqual(summary.bindings, [], 'even the foreign binding name must not be advertised');
    assert.ok(!JSON.stringify(summary).includes('vm'));
    assert.equal((await discoverHookBindings(root, host)).bindings.length, 0);
    const reply = await call('remote_transfer_pending', {});
    assert.ok(['BINDING_CONFIG_INVALID', 'WORKSPACE_NOT_CONFIGURED'].includes(reply.code));
    for (const action of ['inspect', 'update', 'remove']) {
      assert.equal((await setup({ action, revision: revisionOf(copied) })).code, 'WORKSPACE_MISMATCH');
    }
    assert.equal(parser.mock.callCount(), 0);
    assert.equal(await readFile(profilePath, 'utf8'), copied);
  });

  for (const redirect of ['foreign', 'link']) {
    test(host + ': selection cannot reload a ' + redirect + ' replacement with unchanged summary', async t => {
      let replace;
      const { home, setup, input, call } = await fixture(t, host, () => replace?.());
      const { profilePath } = await setup(input);
      const other = join(home, 'other');
      await mkdir(other);
      const original = JSON.parse(await readFile(profilePath));
      const next = join(other, 'profile.json');
      await writeFile(next, JSON.stringify({ ...original, localRoot: redirect === 'link' ? '.' : other }));
      replace = async () => {
        await rm(profilePath);
        if (redirect === 'link') await link(next, profilePath);
        else await writeFile(profilePath, await readFile(next));
      };
      const parser = t.mock.method(CommandLineParser, 'parseArgs');
      const result = await call('remote_transfer_pending', {});
      assert.equal(parser.mock.callCount(), 1, 'only the original, validated discovery may load a library');
      assert.ok(['BINDING_CHANGED', 'WORKSPACE_MISMATCH', 'SETUP_INVALID_PATH'].includes(result.code), JSON.stringify(result));
      if (redirect === 'link') {
        assert.equal((await setup({ action: 'inspect' })).code, 'SETUP_INVALID_PATH');
        assert.equal((await setup({ action: 'migrate_codex' })).code, 'SETUP_INVALID_PATH');
      }
      assert.equal(parser.mock.callCount(), 1);
    });
  }

  test(host + ': a symlink profile is never opened even when its declared root matches', async t => {
    const { root, home, setup, list, input } = await fixture(t, host);
    const { profilePath } = await setup(input);
    const external = join(home, 'external-profile.json');
    await writeFile(external, await readFile(profilePath));
    await rm(profilePath);
    try { await symlink(external, profilePath, 'file'); }
    catch (e) { if (e.code === 'EPERM') return t.skip('file symlinks unavailable'); throw e; }
    const parser = t.mock.method(CommandLineParser, 'parseArgs');
    assert.equal((await list()).defaultBinding, null);
    assert.equal((await discoverHookBindings(root, host)).bindings.length, 0);
    assert.equal((await setup({ action: 'inspect' })).code, 'SETUP_INVALID_PATH');
    assert.equal(parser.mock.callCount(), 0);
  });
}
