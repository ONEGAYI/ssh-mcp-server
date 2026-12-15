// Issue #67: new ZCode setup writes only binding/connection configuration and
// keeps project .zcode/config.json untouched; legacy cleanup is previewed and
// applied explicitly through the migrate_zcode action.
import { it, mock } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import { access, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { configureFromTool, setupFromTool } from '../build/core/setup-server.js';
import { revisionOf, setupWorkspaceIntegration } from '../build/services/workspace-setup.js';
import { discoverWorkspaceBindings } from '../build/services/plugin-bindings.js';

const repo = fileURLToPath(new URL('..', import.meta.url));
const buildRoot = join(repo, 'build');
const setupEntry = join(repo, 'build', 'index.js');

function legacyMcpEntry(profilePath) {
  return { command: process.execPath, args: [join(buildRoot, 'index.js'), '--workspace', profilePath], enable: true };
}

function legacyHookEntry(event, profilePath) {
  return {
    type: 'process',
    command: process.execPath,
    args: [join(buildRoot, 'cli', event === 'SessionStart' ? 'session-start.js' : 'recovery.js'),
      '--workspace', profilePath, '--client', 'zcode'],
    ...(event === 'SessionStart' ? { timeoutMs: 65000 } : {}),
  };
}

async function makeProject(prefix = 'ssh-mcp-zcode-setup-') {
  const root = await mkdtemp(join(tmpdir(), prefix));
  const auth = join(root, 'ssh.json');
  await writeFile(auth, JSON.stringify({
    eda: { host: '127.0.0.1', port: 1, username: 'test', password: 'fixture-only' },
    other: { host: '127.0.0.2', port: 1, username: 'test', password: 'fixture-only' },
  }));
  const common = { localRoot: root, sshConfigFile: auth, remoteStateDir: '/state', localStateDir: join(root, 'state') };
  return { root, auth, common };
}

async function readJson(path) {
  return JSON.parse(await readFile(path, 'utf8'));
}

function commonFrom(root) {
  return { localRoot: root, sshConfigFile: join(root, 'ssh.json'), remoteStateDir: '/state', localStateDir: join(root, 'state') };
}

it('ZCode configure writes only binding and connection configuration, leaving project ZCode config untouched', async () => {
  const { root, common } = await makeProject('ssh-mcp-zcode-configure-');
  try {
    const zcodeDir = join(root, '.zcode');
    const configPath = join(zcodeDir, 'config.json');
    await mkdir(zcodeDir);
    const existing = JSON.stringify({
      mcp: { servers: { existing: { command: 'keep-me' } }, enabled: true },
      hooks: { enabled: true, events: { Stop: [{ hooks: [{ type: 'process', command: 'echo', args: ['stop'] }] }],
        UserPromptSubmit: [{ matcher: 'user', hooks: [{ type: 'process', command: 'echo', args: ['prompt'] }] }] } },
      custom: { keep: true },
    }, null, 2) + '\n';
    await writeFile(configPath, existing);

    const configured = await configureFromTool({ ...common, connectionName: 'eda', remoteRoot: '/work' });
    assert.equal(configured.status, 'configured');
    assert.equal(configured.hooksInstalled, false, 'new ZCode setup must not claim project hooks were installed');
    assert.equal(configured.pluginManaged, true, 'response states ZCode tools come from the plugin');
    assert.equal('mcpServer' in configured, false, 'response no longer provides a per-workspace MCP server config');
    assert.equal(configured.zcode.pluginManaged, true);
    assert.equal(configured.zcode.configPath, configPath);
    assert.equal(configured.zcode.configWritten, false);
    assert.match(configured.instructions, /plugin/i);
    assert.match(configured.instructions, /no project \.zcode\/config\.json/i);
    assert.doesNotMatch(configured.instructions, /Review and trust hooks in each selected client/);
    assert.match(configured.instructions, /gitignore/);

    const profile = await readJson(configured.profilePath);
    assert.equal(profile.connectionName, 'eda');
    assert.equal(profile.remoteRoot, '/work');
    assert.equal(profile.remoteStateDir, '/state');
    assert.equal(profile.sshConfigFile, common.sshConfigFile);

    const discovery = await discoverWorkspaceBindings(root);
    assert.equal(discovery.profileFiles, 1);
    assert.equal(discovery.bindings.length, 1);
    assert.equal(discovery.bindings[0].profilePath, configured.profilePath);
    assert.equal(discovery.bindings[0].workspaceId, profile.workspaceId);
    assert.equal(discovery.defaultBinding, discovery.bindings[0].binding);
    assert.equal(await readFile(configPath, 'utf8'), existing, 'existing project ZCode config must stay byte-for-byte untouched');

    const again = await configureFromTool({ ...common, connectionName: 'eda', remoteRoot: '/work' });
    assert.equal(again.status, 'configured');
    assert.equal(await readFile(configPath, 'utf8'), existing);
    assert.equal(await readFile(configured.profilePath, 'utf8'), await readFile(again.profilePath, 'utf8'));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('ZCode configure on a fresh project creates no .zcode directory and dry-run writes nothing', async () => {
  const { root, auth, common } = await makeProject('ssh-mcp-zcode-fresh-');
  try {
    const configured = await configureFromTool({ ...common, connectionName: 'eda', remoteRoot: '/work' });
    assert.equal(configured.status, 'configured');
    await assert.rejects(access(join(root, '.zcode')), { code: 'ENOENT' });
    await assert.rejects(readFile(join(root, '.zcode', 'config.json')), { code: 'ENOENT' });

    const dryRoot = await mkdtemp(join(tmpdir(), 'ssh-mcp-zcode-dry-'));
    try {
      const dryAuth = join(dryRoot, 'ssh.json');
      await writeFile(dryAuth, await readFile(auth, 'utf8'));
      const profilePath = join(dryRoot, '.ssh-mcp-workspace.json');
      const result = await setupWorkspaceIntegration({
        localRoot: dryRoot, workspaceId: 'dry-run', profilePath, clients: ['zcode'],
      }, false);
      assert.equal(result.applied, false);
      assert.equal(result.hooksInstalled, false, 'setup integration never claims project hooks were installed');
      assert.equal(result.pluginManaged, true);
      assert.equal(result.zcode.pluginManaged, true);
      assert.equal(result.zcode.configWritten, false);
      assert.match(result.note, /plugin/i);
      assert.match(result.note, /gitignore/);
      assert.deepEqual(await readdir(dryRoot), ['ssh.json']);
      await assert.rejects(access(join(dryRoot, '.zcode')), { code: 'ENOENT' });
    } finally {
      await rm(dryRoot, { recursive: true, force: true });
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('ZCode updates keep named bindings discoverable and never write project ZCode hook or MCP entries', async () => {
  const { common } = await makeProject('ssh-mcp-zcode-update-');
  try {
    const root = common.localRoot;
    const zcodeDir = join(root, '.zcode');
    await mkdir(zcodeDir);
    const configPath = join(zcodeDir, 'config.json');
    const existing = JSON.stringify({ mcp: { servers: { unrelated: { command: 'node' } } }, hooks: { events: { Stop: [] } } }, null, 2) + '\n';
    await writeFile(configPath, existing);

    const first = await configureFromTool({ ...common, bindingName: 'main', connectionName: 'eda', remoteRoot: '/main' });
    const second = await configureFromTool({ ...common, bindingName: 'docs', connectionName: 'other', remoteRoot: '/docs' });
    assert.equal(first.status, 'configured');
    assert.equal(second.status, 'configured');
    const discovery = await discoverWorkspaceBindings(root);
    assert.deepEqual(discovery.bindings.map(binding => binding.binding).sort(), ['docs', 'main']);

    const inspected = await setupFromTool({ action: 'inspect', localRoot: root, bindingName: 'main' });
    const updated = await setupFromTool({ action: 'update', localRoot: root, bindingName: 'main', revision: inspected.revision,
      sessionStart: { enabled: true, maxBytes: 4096 } });
    assert.equal(updated.status, 'updated');
    assert.deepEqual(updated.changed, ['sessionStart.enabled', 'sessionStart.maxBytes']);
    assert.equal(await readFile(configPath, 'utf8'), existing, 'sessionStart updates must not touch ZCode config');

    const inspectedAgain = await setupFromTool({ action: 'inspect', localRoot: root, bindingName: 'main' });
    const switched = await setupFromTool({ action: 'update', localRoot: root, bindingName: 'main', revision: inspectedAgain.revision,
      clients: ['zcode', 'codex'] });
    assert.equal(switched.status, 'updated');
    assert.ok(switched.changed.includes('clients'));
    assert.equal(await readFile(configPath, 'utf8'), existing, 'client updates with zcode selected must not touch ZCode config');
    assert.ok((await readFile(join(root, '.codex', 'config.toml'), 'utf8')).includes(first.serverName));
    const stillDiscovered = await discoverWorkspaceBindings(root);
    assert.deepEqual(stillDiscovered.bindings.map(binding => binding.binding).sort(), ['docs', 'main']);
  } finally {
    await rm(common.localRoot, { recursive: true, force: true });
  }
});

it('only ZCode-enabled profiles are visible to plugin discovery and pluginManaged matches the selected hosts', async () => {
  const { root, common } = await makeProject('ssh-mcp-zcode-hosts-');
  try {
    const foreign = await configureFromTool({ ...common, bindingName: 'other', connectionName: 'other',
      remoteRoot: '/other', clients: ['codex'] });
    assert.equal((await discoverWorkspaceBindings(root)).profileFiles, 0);
    assert.equal(foreign.pluginManaged, false);
    await configureFromTool({ ...common, bindingName: 'main', connectionName: 'eda', remoteRoot: '/main' });
    const visible = await discoverWorkspaceBindings(root);
    assert.equal(visible.defaultBinding, 'main');
    assert.deepEqual(visible.summaries.map(item => item.binding), ['main']);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('switching a binding away from zcode cleans only its own legacy ZCode entries per ownership', async () => {
  const { root, common } = await makeProject('ssh-mcp-zcode-switch-');
  try {
    const a = await configureFromTool({ ...common, bindingName: 'main', connectionName: 'eda', remoteRoot: '/main' });
    const b = await configureFromTool({ ...common, bindingName: 'docs', connectionName: 'other', remoteRoot: '/docs' });
    const configPath = join(root, '.zcode', 'config.json');
    await mkdir(join(root, '.zcode'));
    const foreignHook = { type: 'process', command: 'echo', args: ['foreign'] };
    const foreignMcp = { command: 'node', args: ['foreign.js'] };
    const legacy = {
      mcp: { servers: {
        [a.serverName]: legacyMcpEntry(a.profilePath),
        [b.serverName]: legacyMcpEntry(b.profilePath),
        foreign: foreignMcp,
      }, enabled: true },
      hooks: { enabled: true, events: {
        UserPromptSubmit: [
          { matcher: 'a', hooks: [legacyHookEntry('UserPromptSubmit', a.profilePath), foreignHook] },
          { hooks: [legacyHookEntry('UserPromptSubmit', b.profilePath)] },
        ],
        SessionStart: [{ hooks: [legacyHookEntry('SessionStart', a.profilePath)] }],
        Stop: [{ hooks: [foreignHook] }],
      } },
      other: { keep: true },
    };
    await writeFile(configPath, JSON.stringify(legacy, null, 2) + '\n');

    const inspected = await setupFromTool({ action: 'inspect', localRoot: root, bindingName: 'main' });
    const updated = await setupFromTool({ action: 'update', localRoot: root, bindingName: 'main', revision: inspected.revision,
      clients: ['codex'] });
    assert.equal(updated.status, 'updated');
    const config = await readJson(configPath);
    assert.equal(config.mcp.servers[a.serverName], undefined, "this binding's legacy MCP entry is removed");
    assert.ok(config.mcp.servers[b.serverName], "sibling binding's legacy MCP entry stays");
    assert.deepEqual(config.mcp.servers.foreign, foreignMcp);
    assert.equal(config.mcp.enabled, true);
    assert.deepEqual(config.hooks.events.UserPromptSubmit, [
      { matcher: 'a', hooks: [foreignHook] },
      { hooks: [legacyHookEntry('UserPromptSubmit', b.profilePath)] },
    ]);
    assert.deepEqual(config.hooks.events.SessionStart, [], 'emptied event array stays as an empty node');
    assert.deepEqual(config.hooks.events.Stop, [{ hooks: [foreignHook] }]);
    assert.equal(config.hooks.enabled, true);
    assert.deepEqual(config.other, { keep: true });
    assert.ok((await readFile(join(root, '.codex', 'config.toml'), 'utf8')).includes(a.serverName));

    // Switching off zcode when the project never had a ZCode config creates no directory either.
    const clean = await makeProject('ssh-mcp-zcode-switch-clean-');
    try {
      const configured = await configureFromTool({ ...clean.common, connectionName: 'eda', remoteRoot: '/work' });
      const cleanInspected = await setupFromTool({ action: 'inspect', localRoot: clean.root });
      const cleanUpdated = await setupFromTool({ action: 'update', localRoot: clean.root, revision: cleanInspected.revision,
        clients: ['codex'] });
      assert.equal(cleanUpdated.status, 'updated');
      assert.equal(configured.status, 'configured');
      await assert.rejects(access(join(clean.root, '.zcode')), { code: 'ENOENT' });
      assert.ok((await readFile(join(clean.root, '.codex', 'config.toml'), 'utf8')).includes(configured.serverName));
    } finally {
      await rm(clean.root, { recursive: true, force: true });
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('configure hints the migrate_zcode preview when legacy project ZCode entries are detected', async () => {
  const { root, common } = await makeProject('ssh-mcp-zcode-hint-');
  try {
    const oldProfile = join(root, '.ssh-mcp-workspace.old.json');
    await writeFile(oldProfile, JSON.stringify({
      workspaceId: 'old', bindingName: 'old', connectionName: 'eda', sshConfigFile: common.sshConfigFile,
      remoteRoot: '/old', remoteStateDir: '/state',
    }));
    const configPath = join(root, '.zcode', 'config.json');
    await mkdir(join(root, '.zcode'));
    const legacy = JSON.stringify({
      mcp: { servers: { 'ssh-workspace-old': legacyMcpEntry(oldProfile) } },
      hooks: { events: { UserPromptSubmit: [{ hooks: [legacyHookEntry('UserPromptSubmit', oldProfile)] }] } },
    }, null, 2) + '\n';
    await writeFile(configPath, legacy);

    const configured = await configureFromTool({ ...common, bindingName: 'fresh', connectionName: 'eda', remoteRoot: '/fresh' });
    assert.equal(configured.status, 'configured');
    assert.equal(configured.zcode.legacyEntriesDetected, true);
    assert.match(configured.instructions, /migrate_zcode/);
    assert.match(configured.zcode.legacyPreview?.instructions ?? configured.instructions, /revision/i);
    assert.equal(await readFile(configPath, 'utf8'), legacy, 'hint alone never changes or migrates the config');

    const inspected = await setupFromTool({ action: 'inspect', localRoot: root, bindingName: 'fresh' });
    const updated = await setupFromTool({ action: 'update', localRoot: root, bindingName: 'fresh', revision: inspected.revision,
      sessionStart: { enabled: true } });
    assert.match(updated.instructions ?? '', /migrate_zcode|plugin|ZCode/i);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('a workspaceId used by another project binding profile is rejected before any integration is written', async () => {
  const { root, common } = await makeProject('ssh-mcp-zcode-wsid-');
  try {
    const first = await configureFromTool({ ...common, bindingName: 'main', connectionName: 'eda', remoteRoot: '/main',
      workspaceId: 'shared-id' });
    assert.equal(first.status, 'configured');
    await assert.rejects(configureFromTool({ ...common, bindingName: 'other', connectionName: 'other', remoteRoot: '/other',
      workspaceId: 'shared-id' }), { code: 'SETUP_CONFLICT' });
    await assert.rejects(readFile(join(root, '.ssh-mcp-workspace.other.json')), { code: 'ENOENT' });
    await assert.rejects(configureFromTool({ ...common, bindingName: 'codex', connectionName: 'other', remoteRoot: '/codex',
      workspaceId: 'shared-id', clients: ['codex'] }), { code: 'SETUP_CONFLICT' });
    await assert.rejects(readFile(join(root, '.codex', 'config.toml')), { code: 'ENOENT' });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

async function snapshotFiles(root, { skip = [] } = {}) {
  const entries = [];
  const walk = async directory => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const full = join(directory, entry.name);
      const rel = full.slice(root.length + 1).replaceAll('\\', '/');
      if (skip.some(prefix => rel === prefix || rel.startsWith(prefix + '/'))) continue;
      if (entry.isDirectory()) await walk(full);
      else if (entry.isFile()) entries.push([rel, await readFile(full)]);
    }
  };
  await walk(root);
  return entries.sort(([left], [right]) => left.localeCompare(right));
}

function legacyProjectConfig(entries) {
  return JSON.stringify(entries, null, 2) + '\n';
}

async function withFsMock(method, replacement, run) {
  const stub = mock.method(fs, method, replacement(fs[method]));
  syncBuiltinESMExports();
  try { return await run(); }
  finally { stub.mock.restore(); syncBuiltinESMExports(); }
}

it('migration previews and removes owned legacy ZCode hooks then MCP entries while preserving everything else', async () => {
  const { root } = await makeProject('ssh-mcp-zcode-migrate-');
  try {
    const main = await configureFromTool({
      localRoot: root, host: '127.0.0.1', port: 1, username: 'test', sshAgent: 'pageant',
      remoteRoot: '/work', remoteStateDir: '/state', localStateDir: join(root, 'state'),
    });
    const docs = await configureFromTool({
      localRoot: root, host: '127.0.0.1', port: 1, username: 'test', sshAgent: 'pageant',
      bindingName: 'docs', remoteRoot: '/docs', remoteStateDir: '/state', localStateDir: join(root, 'state'),
    });
    // Unrelated local state, Codex and AGY files must remain byte-for-byte untouched.
    await mkdir(join(root, 'state', 'tasks', 'old-job'), { recursive: true });
    await writeFile(join(root, 'state', 'tasks', 'old-job', 'record.json'), '{"schemaVersion":1}\n');
    await mkdir(join(root, '.codex'), { recursive: true });
    await writeFile(join(root, '.codex', 'config.toml'), '# codex keep\n[mcp_servers.foreign]\ncommand = "foreign"\n');
    await writeFile(join(root, '.codex', 'hooks.json'), '{"hooks":{"Stop":[{"hooks":[{"type":"command","command":"keep"}]}]}}\n');
    await mkdir(join(root, '.agents', 'plugins', 'ssh-workspace-keep'), { recursive: true });
    await writeFile(join(root, '.agents', 'plugins', 'ssh-workspace-keep', 'plugin.json'), '{"name":"ssh-workspace-keep"}\n');
    await mkdir(join(root, '.zcode'), { recursive: true });

    const foreignHook = { type: 'process', command: 'echo', args: ['foreign'] };
    const configPath = join(root, '.zcode', 'config.json');
    const legacy = {
      theme: 'dark',
      mcp: { enabled: true, extra: { keep: true }, servers: {
        [main.serverName]: legacyMcpEntry(main.profilePath),
        [docs.serverName]: legacyMcpEntry(docs.profilePath),
        custom: { command: 'node', args: ['custom.js'] },
      } },
      hooks: { enabled: true, custom: true, events: {
        UserPromptSubmit: [
          { matcher: 'main', customGroup: true, hooks: [legacyHookEntry('UserPromptSubmit', main.profilePath), foreignHook] },
          { hooks: [legacyHookEntry('UserPromptSubmit', docs.profilePath)] },
        ],
        SessionStart: [{ hooks: [legacyHookEntry('SessionStart', main.profilePath)] }],
        Stop: [{ hooks: [foreignHook] }],
      } },
      other: { untouched: true },
    };
    await writeFile(configPath, JSON.stringify(legacy, null, 2) + '\n');
    const configBefore = await readFile(configPath, 'utf8');
    const otherBefore = await snapshotFiles(root, { skip: ['.zcode'] });

    const preview = await setupFromTool({ action: 'migrate_zcode', localRoot: root });
    assert.equal(preview.status, 'migration_preview');
    assert.equal(preview.configPath, configPath);
    assert.match(preview.revision, /^[0-9a-f]{64}$/);
    assert.equal(preview.exists, true);
    assert.deepEqual(preview.wouldRemove, {
      hooks: { UserPromptSubmit: 2, SessionStart: 1 },
      mcpServers: [
        { name: main.serverName, profilePath: main.profilePath },
        { name: docs.serverName, profilePath: docs.profilePath },
      ],
    });
    assert.deepEqual(preview.conflicts, []);
    assert.ok(preview.kept.some(entry => entry.kind === 'mcp' && entry.serverName === 'custom'));
    assert.ok(preview.kept.some(entry => entry.kind === 'hook' && entry.reason.includes('not a')) || preview.kept.some(entry => entry.kind === 'hook' && entry.event === 'UserPromptSubmit'));
    assert.match(preview.instructions, /revision/i);
    assert.match(preview.instructions, /no SSH connection/i);
    assert.equal(await readFile(configPath, 'utf8'), configBefore, 'preview writes nothing');
    assert.deepEqual(await snapshotFiles(root, { skip: ['.zcode'] }), otherBefore, 'preview touches no other files');

    const applied = await setupFromTool({ action: 'migrate_zcode', localRoot: root, revision: preview.revision });
    assert.equal(applied.status, 'migrated');
    assert.equal(applied.configPath, configPath);
    assert.deepEqual(applied.removed, preview.wouldRemove);
    assert.deepEqual(applied.order, ['hooks', 'mcp']);
    assert.notEqual(applied.revision, preview.revision);
    const afterText = await readFile(configPath, 'utf8');
    assert.equal(revisionOf(afterText), applied.revision);
    const config = JSON.parse(afterText);
    assert.equal(config.theme, 'dark');
    assert.deepEqual(config.other, { untouched: true });
    assert.equal(config.mcp.enabled, true);
    assert.deepEqual(config.mcp.extra, { keep: true });
    assert.deepEqual(Object.keys(config.mcp.servers), ['custom']);
    assert.equal(config.hooks.enabled, true);
    assert.equal(config.hooks.custom, true);
    assert.deepEqual(config.hooks.events.UserPromptSubmit, [
      { matcher: 'main', customGroup: true, hooks: [foreignHook] },
    ], 'a matcher group emptied by removal drops; groups keeping foreign hooks keep their extra fields');
    assert.deepEqual(config.hooks.events.SessionStart, [], 'an emptied event array remains as an empty node');
    assert.deepEqual(config.hooks.events.Stop, [{ hooks: [foreignHook] }]);
    assert.deepEqual(await snapshotFiles(root, { skip: ['.zcode'] }), otherBefore,
      'profiles, connection, task/transfer state, Codex and AGY files stay byte-for-byte');

    const secondPreview = await setupFromTool({ action: 'migrate_zcode', localRoot: root });
    assert.equal(secondPreview.status, 'migration_preview');
    assert.equal(secondPreview.revision, applied.revision);
    assert.deepEqual(secondPreview.wouldRemove, { hooks: { UserPromptSubmit: 0, SessionStart: 0 }, mcpServers: [] });
    const secondApply = await setupFromTool({ action: 'migrate_zcode', localRoot: root, revision: secondPreview.revision });
    assert.equal(secondApply.status, 'nothing_to_migrate');
    assert.deepEqual(secondApply.removed, { hooks: { UserPromptSubmit: 0, SessionStart: 0 }, mcpServers: [] });
    assert.equal(secondApply.revision, applied.revision);
    assert.equal(await readFile(configPath, 'utf8'), afterText, 'a no-op migration rewrites nothing');

    await assert.rejects(setupFromTool({ action: 'migrate_zcode', localRoot: root, revision: preview.revision }),
      { code: 'SETUP_CONFLICT' }, 'the stale preview revision is rejected after migration');
    assert.equal(await readFile(configPath, 'utf8'), afterText);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('migration keeps conflicts, foreign entries and other events while reporting each reason', async () => {
  const { root } = await makeProject('ssh-mcp-zcode-conflicts-');
  const outsideRoot = await mkdtemp(join(tmpdir(), 'ssh-mcp-zcode-outside-'));
  try {
    const main = await configureFromTool({ ...commonFrom(root), connectionName: 'eda', remoteRoot: '/work' });
    const outsideProfile = join(outsideRoot, '.ssh-mcp-workspace.json');
    await writeFile(outsideProfile, JSON.stringify({ workspaceId: 'outside' }));
    const wrongName = join(root, 'not-a-profile.json');
    await writeFile(wrongName, JSON.stringify({ workspaceId: 'wrong' }));
    const escapeDir = join(root, 'escape');
    await symlink(outsideRoot, escapeDir, process.platform === 'win32' ? 'junction' : 'dir');

    const configPath = join(root, '.zcode', 'config.json');
    await mkdir(join(root, '.zcode'), { recursive: true });
    const foreignHook = { type: 'process', command: 'echo', args: ['foreign'] };
    const legacy = {
      mcp: { servers: {
        'ssh-workspace-owned': legacyMcpEntry(main.profilePath),
        'ssh-workspace-outside': legacyMcpEntry(outsideProfile),
        'ssh-workspace-escape': legacyMcpEntry(join(escapeDir, '.ssh-mcp-workspace.json')),
        'ssh-workspace-missing': legacyMcpEntry(join(root, '.ssh-mcp-workspace.missing.json')),
        'ssh-workspace-wrongname': legacyMcpEntry(wrongName),
        'ssh-workspace-foreign': { command: process.execPath, args: ['other.js', '--workspace', main.profilePath] },
        'ssh-workspace-other-command': { command: 'docker', args: ['run', 'x'] },
        'ssh-workspace-malformed': 'not-an-object',
        custom: { command: 'node', args: ['custom.js'] },
      } },
      hooks: { events: {
        UserPromptSubmit: [
          { hooks: [legacyHookEntry('UserPromptSubmit', main.profilePath)] },
          { hooks: [legacyHookEntry('UserPromptSubmit', outsideProfile)] },
          { hooks: [legacyHookEntry('UserPromptSubmit', join(root, '.ssh-mcp-workspace.missing.json'))] },
          { hooks: [{ ...legacyHookEntry('UserPromptSubmit', main.profilePath), args: [...legacyHookEntry('UserPromptSubmit', main.profilePath).args.slice(0, -2), '--client', 'codex'] }] },
          { hooks: [{ ...legacyHookEntry('UserPromptSubmit', main.profilePath), args: [...legacyHookEntry('UserPromptSubmit', main.profilePath).args, '--extra'] }] },
          { hooks: [{ ...legacyHookEntry('UserPromptSubmit', main.profilePath), type: 'command' }] },
          { hooks: [null] },
          { hooks: [foreignHook] },
        ],
        SessionStart: [{ hooks: [legacyHookEntry('SessionStart', main.profilePath)] }],
        Stop: [{ hooks: [legacyHookEntry('UserPromptSubmit', main.profilePath)] }],
      } },
      keep: true,
    };
    const expectedOwned = {
      hooks: { UserPromptSubmit: 1, SessionStart: 1 },
      mcpServers: [{ name: 'ssh-workspace-owned', profilePath: main.profilePath }],
    };
    await writeFile(configPath, JSON.stringify(legacy, null, 2) + '\n');
    const original = await readFile(configPath, 'utf8');

    const preview = await setupFromTool({ action: 'migrate_zcode', localRoot: root });
    assert.deepEqual(preview.wouldRemove, expectedOwned);
    const conflictNames = new Set(preview.conflicts.filter(entry => entry.kind === 'mcp').map(entry => entry.serverName));
    for (const name of ['ssh-workspace-outside', 'ssh-workspace-escape', 'ssh-workspace-missing',
      'ssh-workspace-wrongname', 'ssh-workspace-foreign', 'ssh-workspace-other-command', 'ssh-workspace-malformed']) {
      assert.ok(conflictNames.has(name), `expected conflict for ${name}`);
    }
    const reasons = preview.conflicts.map(entry => entry.reason).join('\n');
    assert.match(reasons, /outside the project/i);
    assert.match(reasons, /symlink escape|outside the project/i);
    assert.match(reasons, /does not exist/i);
    assert.match(reasons, /filename/i);
    assert.match(reasons, /single index\.js|not the generated Node/i);
    assert.match(reasons, /JSON object/i);
    assert.ok(preview.conflicts.some(entry => entry.kind === 'hook' && entry.event === 'UserPromptSubmit'));
    assert.ok(preview.kept.some(entry => entry.kind === 'mcp' && entry.serverName === 'custom'));
    assert.ok(preview.kept.some(entry => entry.kind === 'hook' && entry.event === 'UserPromptSubmit' && entry.reason.includes('malformed')));
    assert.ok(preview.kept.some(entry => entry.kind === 'hook' && entry.event === 'UserPromptSubmit' && entry.reason.includes('Node executable')));
    assert.equal(await readFile(configPath, 'utf8'), original);

    const applied = await setupFromTool({ action: 'migrate_zcode', localRoot: root, revision: preview.revision });
    assert.equal(applied.status, 'migrated');
    assert.deepEqual(applied.removed, expectedOwned);
    const config = JSON.parse(await readFile(configPath, 'utf8'));
    assert.equal(config.mcp.servers['ssh-workspace-owned'], undefined);
    for (const name of ['ssh-workspace-outside', 'ssh-workspace-escape', 'ssh-workspace-missing',
      'ssh-workspace-wrongname', 'ssh-workspace-foreign', 'ssh-workspace-other-command', 'ssh-workspace-malformed']) {
      assert.deepEqual(config.mcp.servers[name], legacy.mcp.servers[name], `${name} stays untouched`);
    }
    assert.deepEqual(config.mcp.servers.custom, legacy.mcp.servers.custom);
    assert.equal(config.hooks.events.UserPromptSubmit.length, 7, 'the first hook group was emptied and dropped');
    assert.ok(config.hooks.events.UserPromptSubmit.some(group => group.hooks.length === 1 && group.hooks[0] === null));
    assert.deepEqual(config.hooks.events.UserPromptSubmit.at(-1), { hooks: [foreignHook] });
    assert.ok(!JSON.stringify(config.hooks.events.UserPromptSubmit).includes(main.profilePath), 'no owned workspace hook remains');
    assert.deepEqual(config.hooks.events.SessionStart, []);
    assert.deepEqual(config.hooks.events.Stop, legacy.hooks.events.Stop, 'legacy-shaped hooks in other events are never touched');
    assert.equal(config.keep, true);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(outsideRoot, { recursive: true, force: true });
  }
});

it('migration fails safely on invalid JSON, structural errors and linked config paths without changing files', async () => {
  const { root } = await makeProject('ssh-mcp-zcode-invalid-');
  const outsideRoot = await mkdtemp(join(tmpdir(), 'ssh-mcp-zcode-link-'));
  try {
    const projectRoot = join(root, 'project');
    await mkdir(projectRoot);
    const auth = join(projectRoot, 'ssh.json');
    await writeFile(auth, await readFile(join(root, 'ssh.json'), 'utf8'));
    await configureFromTool({ localRoot: projectRoot, sshConfigFile: auth, connectionName: 'eda', remoteRoot: '/work', remoteStateDir: '/state' });
    const configPath = join(projectRoot, '.zcode', 'config.json');
    await mkdir(join(projectRoot, '.zcode'), { recursive: true });
    for (const invalid of [
      'not json at all',
      '[]',
      'null',
      '{"mcp":[]}',
      '{"mcp":{"servers":[]}}',
      '{"mcp":{"servers":"not-an-object"}}',
      '{"hooks":[]}',
      '{"hooks":{"events":[]}}',
      '{"hooks":{"events":{"UserPromptSubmit":{}}}}',
      '{"hooks":{"events":{"UserPromptSubmit":[{"hooks":"no"}]}}}',
      '{"hooks":{"events":{"SessionStart":[null]}}}',
    ]) {
      await writeFile(configPath, invalid);
      await assert.rejects(setupFromTool({ action: 'migrate_zcode', localRoot: projectRoot }), { code: 'SETUP_INVALID_CONFIG' }, invalid);
      await assert.rejects(setupFromTool({ action: 'migrate_zcode', localRoot: projectRoot, revision: '0'.repeat(64) }),
        { code: 'SETUP_INVALID_CONFIG' }, invalid);
      assert.equal(await readFile(configPath, 'utf8'), invalid, 'invalid config stays byte-for-byte untouched');
    }

    const linkedRoot = join(root, 'linked');
    await mkdir(linkedRoot);
    await writeFile(join(outsideRoot, 'config.json'), '{"keep":"outside"}\n');
    await symlink(outsideRoot, join(linkedRoot, '.zcode'), process.platform === 'win32' ? 'junction' : 'dir');
    await assert.rejects(setupFromTool({ action: 'migrate_zcode', localRoot: linkedRoot }), { code: 'SETUP_INVALID_PATH' });
    assert.equal(await readFile(join(outsideRoot, 'config.json'), 'utf8'), '{"keep":"outside"}\n');

    const missingRoot = join(root, 'no-zcode');
    await mkdir(missingRoot);
    const emptyPreview = await setupFromTool({ action: 'migrate_zcode', localRoot: missingRoot });
    assert.equal(emptyPreview.status, 'migration_preview');
    assert.equal(emptyPreview.exists, false);
    assert.match(emptyPreview.revision, /^[0-9a-f]{64}$/);
    assert.deepEqual(emptyPreview.wouldRemove, { hooks: { UserPromptSubmit: 0, SessionStart: 0 }, mcpServers: [] });
    assert.deepEqual(await readdir(missingRoot), []);
    const emptyApply = await setupFromTool({ action: 'migrate_zcode', localRoot: missingRoot, revision: emptyPreview.revision });
    assert.equal(emptyApply.status, 'nothing_to_migrate');
    assert.deepEqual(await readdir(missingRoot), []);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(outsideRoot, { recursive: true, force: true });
  }
});

it('migration rejects stale revisions and leaves no partial JSON when the atomic write fails', async () => {
  const { root } = await makeProject('ssh-mcp-zcode-conflict-');
  try {
    const main = await configureFromTool({ ...commonFrom(root), connectionName: 'eda', remoteRoot: '/work' });
    const configPath = join(root, '.zcode', 'config.json');
    await mkdir(join(root, '.zcode'), { recursive: true });
    const original = JSON.stringify({
      mcp: { servers: { [main.serverName]: legacyMcpEntry(main.profilePath) } },
      hooks: { events: { UserPromptSubmit: [{ hooks: [legacyHookEntry('UserPromptSubmit', main.profilePath)] }] } },
    }, null, 2) + '\n';
    await writeFile(configPath, original);
    const preview = await setupFromTool({ action: 'migrate_zcode', localRoot: root });
    assert.equal(preview.status, 'migration_preview');

    await assert.rejects(setupFromTool({ action: 'migrate_zcode', localRoot: root, revision: 'wrong-token' }),
      { code: 'SETUP_CONFLICT' });
    assert.equal(await readFile(configPath, 'utf8'), original);

    // A concurrent edit invalidates the preview revision without being overwritten.
    const edited = JSON.stringify({ ...JSON.parse(original), concurrent: true }, null, 2) + '\n';
    await writeFile(configPath, edited);
    await assert.rejects(setupFromTool({ action: 'migrate_zcode', localRoot: root, revision: preview.revision }),
      { code: 'SETUP_CONFLICT' });
    assert.equal(await readFile(configPath, 'utf8'), edited);
    const refreshed = await setupFromTool({ action: 'migrate_zcode', localRoot: root });
    assert.notEqual(refreshed.revision, preview.revision);

    let denied = false;
    await withFsMock('rename', real => async (source, target, ...args) => {
      if (!denied && String(target).toLowerCase() === configPath.toLowerCase()) {
        denied = true;
        throw Object.assign(new Error('fixture denied rename'), { code: 'EACCES' });
      }
      return real(source, target, ...args);
    }, () => assert.rejects(setupFromTool({ action: 'migrate_zcode', localRoot: root, revision: refreshed.revision }),
      { code: 'EACCES' }));
    assert.equal(denied, true, 'fixture must reach the atomic write boundary');
    assert.equal(await readFile(configPath, 'utf8'), edited, 'a failed write leaves the original file intact');
    const leftovers = (await readdir(join(root, '.zcode'))).filter(name => name.endsWith('.tmp'));
    assert.deepEqual(leftovers, [], 'failed writes remove their temporary files');
    const afterFailure = await setupFromTool({ action: 'migrate_zcode', localRoot: root });
    assert.equal(afterFailure.revision, refreshed.revision);
    assert.equal(afterFailure.wouldRemove.hooks.UserPromptSubmit, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('the manual CLI exposes the migration preview and applies only with the printed revision', async () => {
  const { root } = await makeProject('ssh-mcp-zcode-cli-');
  const script = fileURLToPath(new URL('../scripts/setup-workspace.mjs', import.meta.url));
  try {
    const profilePath = join(root, '.ssh-mcp-workspace.json');
    await writeFile(profilePath, JSON.stringify({ workspaceId: 'cli-migrate', connectionName: 'eda', sshConfigFile: 'ssh.json',
      remoteRoot: '/work', remoteStateDir: '/state', localStateDir: './state' }));
    const configPath = join(root, '.zcode', 'config.json');
    await mkdir(join(root, '.zcode'), { recursive: true });
    const legacy = JSON.stringify({
      mcp: { servers: { 'ssh-workspace-cli-migrate': legacyMcpEntry(profilePath) } },
      hooks: { events: { UserPromptSubmit: [{ hooks: [legacyHookEntry('UserPromptSubmit', profilePath)] }] } },
      keep: true,
    }, null, 2) + '\n';
    await writeFile(configPath, legacy);
    const run = args => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', timeout: 10000 });

    const help = run(['--help']);
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /--zcode-migration/);
    assert.match(help.stdout, /--local-root/);

    const missingRootArg = run(['--zcode-migration']);
    assert.notEqual(missingRootArg.status, 0);
    assert.match(missingRootArg.stderr + missingRootArg.stdout, /local-root/i);
    const relative = run(['--zcode-migration', '--local-root', 'relative']);
    assert.notEqual(relative.status, 0);
    assert.match(relative.stderr + relative.stdout, /absolute/i);
    const applyWithoutRevision = run(['--zcode-migration', '--local-root', root, '--apply']);
    assert.notEqual(applyWithoutRevision.status, 0);
    assert.match(applyWithoutRevision.stderr + applyWithoutRevision.stdout, /revision/i);

    const previewRun = run(['--zcode-migration', '--local-root', root]);
    assert.equal(previewRun.status, 0, previewRun.stderr);
    const preview = JSON.parse(previewRun.stdout);
    assert.equal(preview.status, 'migration_preview');
    assert.deepEqual(preview.wouldRemove, {
      hooks: { UserPromptSubmit: 1, SessionStart: 0 },
      mcpServers: [{ name: 'ssh-workspace-cli-migrate', profilePath }],
    });
    assert.equal(await readFile(configPath, 'utf8'), legacy);

    const stale = run(['--zcode-migration', '--local-root', root, '--apply', '--revision', 'stale']);
    assert.notEqual(stale.status, 0);
    assert.match(stale.stderr, /SETUP_CONFLICT/);
    assert.equal(await readFile(configPath, 'utf8'), legacy);

    const appliedRun = run(['--zcode-migration', '--local-root', root, '--apply', '--revision', preview.revision]);
    assert.equal(appliedRun.status, 0, appliedRun.stderr);
    const applied = JSON.parse(appliedRun.stdout);
    assert.equal(applied.status, 'migrated');
    assert.deepEqual(applied.removed, preview.wouldRemove);
    const after = JSON.parse(await readFile(configPath, 'utf8'));
    assert.equal(after.keep, true);
    assert.deepEqual(after.mcp.servers, {});
    assert.deepEqual(after.hooks.events.UserPromptSubmit, []);

    const noop = run(['--zcode-migration', '--local-root', root, '--revision', applied.revision]);
    assert.equal(noop.status, 0, noop.stderr);
    assert.equal(JSON.parse(noop.stdout).status, 'nothing_to_migrate');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('remote_setup advertises migrate_zcode and exposes the preview/apply flow over MCP', async () => {
  const { root } = await makeProject('ssh-mcp-zcode-protocol-');
  const client = new Client({ name: 'zcode-migration-contract', version: '1' });
  try {
    const main = await configureFromTool({ ...commonFrom(root), connectionName: 'eda', remoteRoot: '/work' });
    const configPath = join(root, '.zcode', 'config.json');
    await mkdir(join(root, '.zcode'), { recursive: true });
    await writeFile(configPath, JSON.stringify({
      mcp: { servers: { [main.serverName]: legacyMcpEntry(main.profilePath) } },
      hooks: { events: { UserPromptSubmit: [{ hooks: [legacyHookEntry('UserPromptSubmit', main.profilePath)] }] } },
    }, null, 2) + '\n');
    await client.connect(new StdioClientTransport({
      command: process.execPath,
      args: [setupEntry, '--setup'],
      stderr: 'pipe',
      env: { ...process.env, SSH_MCP_SETUP_DEFAULTS: join(root, 'no-defaults.json') },
    }));
    const tool = (await client.listTools()).tools.find(entry => entry.name === 'remote_setup');
    assert.ok(tool, 'remote_setup is advertised');
    assert.ok(tool.inputSchema.properties.action.enum.includes('migrate_zcode'));
    assert.match(tool.description, /migrate_zcode/);
    assert.match(tool.description, /plugin/i);
    assert.ok(Buffer.byteLength(JSON.stringify(tool), 'utf8') <= 7 * 1024, 'setup tool definition stays within the 7 KiB budget');

    const missingRoot = await client.callTool({ name: 'remote_setup', arguments: { action: 'migrate_zcode' } });
    assert.equal(missingRoot.isError, undefined, JSON.stringify(missingRoot));
    assert.equal(JSON.parse(missingRoot.content[0].text).status, 'needs_input');
    const relativeRoot = await client.callTool({ name: 'remote_setup', arguments: { action: 'migrate_zcode', localRoot: 'relative' } });
    assert.equal(relativeRoot.isError, true);
    assert.equal(JSON.parse(relativeRoot.content[0].text).code, 'SETUP_INVALID_PATH');

    const previewReply = await client.callTool({ name: 'remote_setup', arguments: { action: 'migrate_zcode', localRoot: root } });
    assert.equal(previewReply.isError, undefined, JSON.stringify(previewReply));
    const preview = JSON.parse(previewReply.content[0].text);
    assert.equal(preview.status, 'migration_preview');
    const appliedReply = await client.callTool({ name: 'remote_setup', arguments: {
      action: 'migrate_zcode', localRoot: root, revision: preview.revision,
    } });
    assert.equal(appliedReply.isError, undefined, JSON.stringify(appliedReply));
    const applied = JSON.parse(appliedReply.content[0].text);
    assert.equal(applied.status, 'migrated');
    assert.deepEqual(applied.removed, preview.wouldRemove);
  } finally {
    await client.close();
    await rm(root, { recursive: true, force: true });
  }
});
