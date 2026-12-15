import { it, mock } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { clientSchema, clientsSchema, identityStateDirectory, loadWorkspaceConfig } from '../build/config/workspace.js';
import { SERVER_CONFIG } from '../build/config/server.js';
import { agyCommandHook, agyHookArgv, commandHook, hookArgv, ownsProfile } from '../build/services/client-hooks.js';
import { removeWorkspaceBinding } from '../build/services/workspace-setup.js';
import { sessionStartContext } from '../build/services/session-context.js';
import { setupFromTool } from '../build/core/setup-server.js';
import { TaskService } from '../build/services/task-service.js';
import { legacyV3 } from './legacy-doc-generations.mjs';

const repo = fileURLToPath(new URL('../', import.meta.url));
const readJson = async path => JSON.parse(await readFile(path, 'utf8'));
const missing = path => assert.rejects(lstat(path), { code: 'ENOENT' });
const nodeRun = (args, options) => spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 15000, ...options });

async function project(t, prefix = 'agy-r1-') {
  const root = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(root, { recursive: true, force: true }));
  const ssh = join(root, 'ssh.json');
  await writeFile(ssh, JSON.stringify({ vm: { host: '127.0.0.1', port: 1, username: 'test', password: 'fixture' } }));
  const setup = (clients, extra = {}) => setupFromTool({ localRoot: root, sshConfigFile: ssh, connectionName: 'vm',
    remoteRoot: '/work', remoteStateDir: '/state', localStateDir: join(root, 'state'), clients, ...extra });
  const update = async (clients, bindingName) => {
    const args = { localRoot: root, bindingName };
    const { revision } = await setupFromTool({ ...args, action: 'inspect' });
    return setupFromTool({ ...args, action: 'update', revision, clients });
  };
  return { root, setup, update };
}

function legacyZcodeEntries(configured) {
  return {
    mcp: { servers: { [configured.serverName]: { command: process.execPath, args: [join(repo, 'build/index.js'), '--workspace', configured.profilePath], enable: true } } },
    hooks: { events: {
      UserPromptSubmit: [{ hooks: [{ type: 'process', command: process.execPath,
        args: [join(repo, 'build/cli/recovery.js'), '--workspace', configured.profilePath, '--client', 'zcode'] }] }],
      SessionStart: [{ hooks: [{ type: 'process', command: process.execPath,
        args: [join(repo, 'build/cli/session-start.js'), '--workspace', configured.profilePath, '--client', 'zcode'], timeoutMs: 65000 }] }],
    } },
  };
}

// New ZCode setup writes no project .zcode/config.json entries; tests that
// exercise legacy cleanup seed the old setup shape explicitly.
async function seedLegacyZcode(root, configured) {
  await mkdir(join(root, '.zcode'), { recursive: true });
  await writeFile(join(root, '.zcode/config.json'), JSON.stringify(legacyZcodeEntries(configured), null, 2) + '\n');
}

function cliOutput(cli, args, input, nodeFlags = []) {
  const result = nodeRun([...nodeFlags, join(repo, 'build/cli', cli + '.js'), ...args], { input: JSON.stringify(input) });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

async function withFsMock(method, replacement, run) {
  const stub = mock.method(fs, method, replacement(fs[method]));
  syncBuiltinESMExports();
  try { return await run(); }
  finally { stub.mock.restore(); syncBuiltinESMExports(); }
}

async function validateWithAgy(t, dir, name) {
  const installed = process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'agy/bin/agy.exe');
  const candidates = [installed, ...(process.env.PATH ?? '').split(delimiter).filter(Boolean).map(dir => join(dir, 'agy.exe'))];
  let exe;
  for (const candidate of candidates) {
    if (!candidate || !await stat(candidate).then(info => info.isFile(), () => false)) continue;
    if (candidate !== installed && spawnSync(candidate, ['plugin', 'validate', '--help'], { timeout: 10000 }).status !== 0) continue;
    exe = candidate;
    break;
  }
  if (!exe) return t.skip('agy.exe not installed');
  const run = spawnSync(exe, ['plugin', 'validate', dir, '--strict', '--json'], { encoding: 'utf8', timeout: 20000 });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  const report = JSON.parse(run.stdout);
  assert.equal(report.name, name);
  assert.deepEqual(report.findings.filter(f => ['error', 'warning'].includes(f.severity)), []);
  t.diagnostic(`AGY strict validation: ${report.name}, 0 errors, 0 warnings`);
}

function runHookCommand(command, inputObject) {
  const input = JSON.stringify(inputObject);
  if (process.platform === 'win32') {
    return spawnSync('cmd.exe', ['/d', '/s', '/c', command], { input, encoding: 'utf8', timeout: 10000 });
  }
  return spawnSync('/bin/sh', ['-c', command], { input, encoding: 'utf8', timeout: 10000 });
}

it('schema defaults to zcode, accepts 3 unique clients including agy, and rejects duplicates', () => {
  assert.equal(clientSchema.parse('agy'), 'agy');
  assert.deepEqual(clientsSchema.parse(['zcode', 'codex', 'agy']), ['zcode', 'codex', 'agy']);
  assert.throws(() => clientsSchema.parse(['agy', 'agy']));
  assert.throws(() => clientsSchema.parse(['zcode', 'codex', 'agy', 'zcode']));
  assert.throws(() => clientSchema.parse('unknown'));
});

it('Windows PowerShell 5.1 passes smart apostrophes and Chinese paths through AGY and Codex unchanged', async t => {
  if (process.platform !== 'win32') return t.skip('Windows PowerShell 5.1 required');
  const { root } = await project(t);
  const script = join(root, 'O’Brien 中文 空格.cjs');
  await writeFile(script, 'process.stdout.write(JSON.stringify(process.argv.slice(2)))');
  const paths = ["O'Brien", 'O‘Brien', 'O’Brien', 'O‚Brien', 'O‛Brien'].map(name => join(root, name + ' 中文 空格'));
  const argv = [process.execPath, script, ...paths];
  const agy = agyCommandHook(argv, 'win32'), codex = commandHook(argv);
  assert.deepEqual(agyHookArgv(agy), argv);
  assert.deepEqual(hookArgv(codex), argv);
  for (const command of [agy.command, codex.commandWindows]) {
    const result = runHookCommand(command, {});
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), paths);
  }
});

it('updates and removes legacy Codex hooks with smart apostrophes without duplicating them', async t => {
  const { root, setup, update } = await project(t, "agy-O’Brien-O'Brien-");
  const { profilePath } = await setup(['codex']);
  const hooksPath = join(root, '.codex/hooks.json');
  const generated = await readJson(hooksPath);
  const legacy = structuredClone(generated);
  for (const event of ['UserPromptSubmit', 'SessionStart']) {
    const hook = legacy.hooks[event][0].hooks[0];
    const argv = hookArgv(hook);
    // The old generator escaped ASCII apostrophes but not PowerShell's smart quotes.
    const script = '& ' + argv.map(arg => "'" + arg.replace(/'/g, "''") + "'").join(' ');
    const prefix = 'powershell.exe -NoProfile -NonInteractive -EncodedCommand ';
    hook.commandWindows = prefix + Buffer.from(script, 'utf16le').toString('base64');
    assert.notEqual(hook.commandWindows, generated.hooks[event][0].hooks[0].commandWindows);
    assert.equal(hookArgv({ ...hook, commandWindows: prefix + Buffer.from(script + ' ', 'utf16le').toString('base64') }), undefined);
  }
  await writeFile(hooksPath, JSON.stringify(legacy));
  await update(['codex', 'zcode']);
  assert.deepEqual(await readJson(hooksPath), generated);

  // Remove must also work for a binding whose hooks were never upgraded.
  await writeFile(hooksPath, JSON.stringify(legacy));
  const preview = await removeWorkspaceBinding(profilePath);
  const removed = await removeWorkspaceBinding(profilePath, preview.revision);
  assert.deepEqual(removed.unhooked.codex, { mcpServerEntry: true, recoveryHooks: 1, sessionStartHooks: 1 });
  assert.deepEqual((await readJson(hooksPath)).hooks, { UserPromptSubmit: [], SessionStart: [] });
});

it('Lab_1 has a compact public name, stable storage and no AGY tool name overflows', async t => {
  const { root, setup } = await project(t);
  const storage = 'ssh-workspace-lab-1-' + createHash('sha256').update('Lab_1').digest('hex').slice(0, 8);
  const { agyPluginNameForWorkspaceId: name } = await import('../build/services/agy-integration.js');
  assert.equal(name('lab'), 'ssh-workspace-lab', 'names within the 17-character budget stay byte-identical');
  const ids = ['Lab_1', 'lab-1', 'lab--1', 'Lab__1--', 'x'.repeat(128), 'x'.repeat(127) + 'y'];
  assert.equal(new Set(ids.map(name)).size, ids.length);
  for (const id of ids) {
    assert.match(name(id), /^ssh-[a-f0-9]{13}$/);
    assert.ok(('mcp_' + name(id) + '_workspace_').length <= 32);
  }
  const a = await setup(['agy'], { workspaceId: 'Lab_1', bindingName: 'a' });
  assert.ok(a.instructions.includes(name('Lab_1') + '_workspace'));
  const b = await setup(['agy'], { workspaceId: 'lab-1', bindingName: 'b' });
  const dir = join(root, '.agents/plugins', storage);
  assert.equal((await readJson(join(dir, 'plugin.json'))).name, name('Lab_1'));
  assert.deepEqual(Object.keys(await readJson(join(dir, 'hooks.json'))), [storage]);
  const mcp = (await readJson(join(dir, 'mcp_config.json'))).mcpServers.workspace;
  assert.equal(mcp.args.at(-1), a.profilePath);
  assert.equal((await readJson(join(root, '.agents/plugins', b.serverName, 'plugin.json'))).name, name('lab-1'));
  const recovery = cliOutput('recovery', ['--client=agy', '--workspace', a.profilePath],
    { hookEventName: 'PreInvocation', cwd: root, conversationId: 'lab', invocationNum: 0 });
  assert.ok(recovery.injectSteps[0].systemMessage.systemMessage.includes(name('Lab_1') + '_workspace'));
  const client = new Client({ name: 'agy-budget', version: '1' });
  try {
    await client.connect(new StdioClientTransport({ ...mcp, stderr: 'pipe' }));
    const tools = (await client.listTools()).tools;
    assert.ok(tools.some(tool => tool.name === 'remote_transfer_pending'));
    for (const tool of tools) assert.ok(('mcp_' + name('Lab_1') + '_workspace_' + tool.name).length <= 64, tool.name);
  } finally { await client.close(); }
  await t.test('AGY CLI strict validation of the generated Lab_1 workspace', st => validateWithAgy(st, dir, name('Lab_1')));
});

it('AGY upgrades a v3 registration in place and preserves existing hooks, paths and unrelated content', async t => {
  const { root, setup, update } = await project(t);
  const { profilePath, serverName } = await setup(['agy']);
  const dir = join(root, '.agents/plugins', serverName), manifest = join(dir, 'plugin.json');
  const previous = { ...await readJson(manifest), name: serverName, version: '3.0.0', custom: 'preserve' };
  await writeFile(manifest, JSON.stringify(previous));
  const profile = await readFile(profilePath, 'utf8');
  const shown = conversationId => cliOutput('recovery', ['--client=agy', '--workspace', profilePath],
    { hookEventName: 'PreInvocation', cwd: root, conversationId, invocationNum: 0 }).injectSteps[0].systemMessage.systemMessage;
  assert.ok(shown('before').includes(serverName + '_workspace'));
  const hooks = await readFile(join(dir, 'hooks.json'), 'utf8');
  const mcp = await readFile(join(dir, 'mcp_config.json'), 'utf8');
  const refreshed = await update(['agy']);
  const next = await readJson(manifest);
  assert.match(next.name, /^ssh-[a-f0-9]{13}$/);
  assert.equal(next.custom, 'preserve');
  assert.ok(refreshed.note.includes(next.name + '_workspace'));
  assert.ok(shown('after').includes(next.name + '_workspace'));
  assert.deepEqual(await readdir(dirname(dir)), [serverName]);
  assert.equal(await readFile(profilePath, 'utf8'), profile);
  assert.equal(await readFile(join(dir, 'hooks.json'), 'utf8'), hooks);
  assert.equal(await readFile(join(dir, 'mcp_config.json'), 'utf8'), mcp);
  await writeFile(manifest, JSON.stringify({ ...previous, custom: undefined }));
  const plan = await removeWorkspaceBinding(profilePath);
  assert.equal((await removeWorkspaceBinding(profilePath, plan.revision)).unhooked.agy.mcpServerEntry, true);
  await missing(dir);
});

it('a different plugin claiming the public AGY alias blocks setup without touching the foreign plugin', async t => {
  const { root, setup } = await project(t);
  const { agyPluginNameForWorkspaceId: name } = await import('../build/services/agy-integration.js');
  const foreign = join(root, '.agents/plugins/custom');
  await mkdir(foreign, { recursive: true });
  const manifest = JSON.stringify({ name: name('Lab_1'), version: '1.0.0' });
  await writeFile(join(foreign, 'plugin.json'), manifest);
  await assert.rejects(setup(['agy'], { workspaceId: 'Lab_1' }), { code: 'SETUP_CONFLICT' });
  assert.equal(await readFile(join(foreign, 'plugin.json'), 'utf8'), manifest);
  await missing(join(root, '.ssh-mcp-workspace.json'));
});

it('disable keeps user files but removes all three plugin files; nonempty manifestless directories cannot be claimed', async t => {
  const { root, setup, update } = await project(t);
  const { serverName } = await setup(['agy']);
  const dir = join(root, '.agents/plugins', serverName);
  await mkdir(join(dir, 'notes'));
  await writeFile(join(dir, 'notes/user.txt'), 'mine');
  const off = await update(['zcode']);
  assert.match(off.note, /user files/i);
  assert.deepEqual(await readdir(dir), ['notes']);
  await assert.rejects(update(['agy']), { code: 'SETUP_CONFLICT', message: /plugin\.json/ });
  assert.equal(await readFile(join(dir, 'notes/user.txt'), 'utf8'), 'mine');
  await fs.rename(join(dir, 'notes'), join(root, 'notes'));
  await update(['agy']); // An existing but empty directory is available.
  await writeFile(join(dir, 'keep.txt'), 'keep');
  const { revision } = await setupFromTool({ localRoot: root, action: 'inspect' });
  const removed = await setupFromTool({ localRoot: root, action: 'remove', revision });
  assert.match(removed.unhooked.agy.note, /user files/i);
  assert.deepEqual(await readdir(dir), ['keep.txt']);
});

it('disable with custom MCP or hook entries retains a usable manifest and re-enables only into free slots', async t => {
  const { root, setup, update } = await project(t);
  const { serverName } = await setup(['agy']);
  const dir = join(root, '.agents/plugins', serverName);
  const mcp = join(dir, 'mcp_config.json'), hooks = join(dir, 'hooks.json');
  const custom = { command: 'my-tool', args: [] };
  const other = { SessionStart: [{ type: 'command', command: 'user-script' }] };
  const m = await readJson(mcp), h = await readJson(hooks);
  m.mcpServers.custom = custom; h.other = other;
  await writeFile(mcp, JSON.stringify(m)); await writeFile(hooks, JSON.stringify(h));
  await update(['zcode']);
  assert.match((await readJson(join(dir, 'plugin.json'))).name, /^ssh-[a-f0-9]{13}$/);
  assert.deepEqual(await readJson(mcp), { mcpServers: { custom } });
  assert.deepEqual(await readJson(hooks), { other });
  // Both the MCP slot and the hook namespace are reserved. Don't adopt a foreign occupant.
  await writeFile(mcp, JSON.stringify({ mcpServers: { custom, workspace: custom } }));
  await assert.rejects(update(['agy']), { code: 'SETUP_CONFLICT' });
  await writeFile(mcp, JSON.stringify({ mcpServers: { custom } }));
  await writeFile(hooks, JSON.stringify({ other, [serverName]: other }));
  await assert.rejects(update(['agy']), { code: 'SETUP_CONFLICT' });
  await writeFile(hooks, JSON.stringify({ other, [serverName]: { SessionStart: [] } }));
  await update(['agy']);
  assert.deepEqual((await readJson(mcp)).mcpServers.custom, custom);
  assert.deepEqual((await readJson(hooks)).other, other);
  assert.equal((await readJson(hooks))[serverName].PreInvocation.length, 1);
});

it('disable removes generated files even when the two registration maps were already emptied', async t => {
  const { root, setup, update } = await project(t);
  const { serverName } = await setup(['agy']);
  const dir = join(root, '.agents/plugins', serverName);
  await writeFile(join(dir, 'mcp_config.json'), '{"mcpServers":{}}');
  await writeFile(join(dir, 'hooks.json'), '{}');
  await update(['zcode']);
  await missing(dir);
});

it('different single-host bindings share one lastBinding decision and reject the same ID across hosts', async t => {
  for (const [first, second] of [['agy', 'zcode'], ['zcode', 'agy'], ['codex', 'agy'], ['agy', 'codex']]) {
    await t.test(first + ' then ' + second, async st => {
      const { root, setup } = await project(st);
      const a = await setup([first], { bindingName: 'a', workspaceId: 'Lab_1' });
      await assert.rejects(setup([second], { bindingName: 'b', workspaceId: 'Lab_1' }), { code: 'SETUP_CONFLICT' });
      await missing(join(root, '.ssh-mcp-workspace.b.json'));
      const b = await setup([second], { bindingName: 'b', workspaceId: 'other' });
      await writeFile(join(root, 'AGENTS.md'), legacyV3);
      const preview = await removeWorkspaceBinding(a.profilePath);
      assert.equal(preview.wouldRemove.lastBinding, false);
      assert.equal((await removeWorkspaceBinding(a.profilePath, preview.revision)).lastBinding, false);
      assert.equal(await readFile(join(root, 'AGENTS.md'), 'utf8'), legacyV3);
      const last = await removeWorkspaceBinding(b.profilePath);
      assert.equal(last.wouldRemove.lastBinding, true);
      assert.equal((await removeWorkspaceBinding(b.profilePath, last.revision)).lastBinding, true);
      await missing(join(root, 'AGENTS.md'));
    });
  }
});

it('same ID collisions reject surviving registrations in a host being switched off', async t => {
  for (const host of ['agy', 'codex']) await t.test(host, async st => {
    const { root, setup, update } = await project(st);
    const { serverName, profilePath } = await setup([host]);
    const before = await readFile(profilePath, 'utf8');
    const foreign = { command: process.execPath, args: ['index.js', '--workspace', join(root, 'other.json')] };
    const slot = host === 'agy' ? join(root, '.agents/plugins', serverName, 'mcp_config.json') : join(root, '.codex/config.toml');
    const text = host === 'agy' ? JSON.stringify({ mcpServers: { workspace: foreign } })
      : `[mcp_servers.${serverName}]\ncommand = ${JSON.stringify(foreign.command)}\nargs = ${JSON.stringify(foreign.args)}\n`;
    await writeFile(slot, text);

    await assert.rejects(update(['zcode']), { code: 'SETUP_CONFLICT' });
    assert.equal(await readFile(profilePath, 'utf8'), before);
    assert.equal(await readFile(slot, 'utf8'), text);
    await missing(join(root, '.zcode/config.json'));
  });
});

it('same ID collisions include AGY plugins whose only registration is a foreign recovery hook', async t => {
  const { root, setup, update } = await project(t);
  const { serverName, profilePath } = await setup(['agy'], { bindingName: 'a', workspaceId: 'same-id' });
  const dir = join(root, '.agents/plugins', serverName), mcp = join(dir, 'mcp_config.json'), hooks = join(dir, 'hooks.json');
  const foreign = agyCommandHook([process.execPath, 'recovery.js', `--workspace=${join(root, 'other.json')}`, '--client=agy']);
  const text = JSON.stringify({ [serverName]: { PreInvocation: [foreign] } });
  await fs.unlink(mcp);
  await writeFile(hooks, text);
  const before = await readFile(profilePath, 'utf8');

  const configure = () => setup(['codex'], { bindingName: 'b', workspaceId: 'same-id' });
  await assert.rejects(configure(), { code: 'SETUP_CONFLICT' }); // AGY was not selected.
  await assert.rejects(update(['zcode'], 'a'), { code: 'SETUP_CONFLICT' }); // Switching away from AGY.
  await writeFile(mcp, '{broken'); // Independently readable registrations still count.
  await assert.rejects(configure(), { code: 'SETUP_CONFLICT' });
  assert.equal(await readFile(hooks, 'utf8'), text);
  assert.equal(await readFile(profilePath, 'utf8'), before);
  await missing(join(root, '.ssh-mcp-workspace.b.json'));
  await missing(join(root, '.codex/config.toml'));
  await missing(join(root, '.zcode/config.json'));
});

it('malformed AGY events cannot hide foreign registrations when AGY is unselected', async t => {
  const { root, setup } = await project(t);
  const { serverName, profilePath } = await setup(['agy'], { bindingName: 'a', workspaceId: 'same-id' });
  const dir = join(root, '.agents/plugins', serverName);
  const mcpPath = join(dir, 'mcp_config.json'), hooksPath = join(dir, 'hooks.json');
  const foreign = agyCommandHook([process.execPath, 'recovery.js', '--workspace', profilePath, '--client', 'agy']);
  const configure = () => setup(['zcode'], { bindingName: 'b', workspaceId: 'same-id' });
  await fs.unlink(mcpPath);
  for (const events of [
    { SessionStart: { damaged: true }, PreInvocation: [foreign] },
    { AnotherEvent: [foreign] },
    { SessionStart: { damaged: true } },
  ]) {
    const hooks = JSON.stringify({ [serverName]: events });
    await writeFile(hooksPath, hooks);
    await assert.rejects(configure(), { code: 'SETUP_CONFLICT' }, JSON.stringify(Object.keys(events)));
    assert.equal(await readFile(hooksPath, 'utf8'), hooks);
  }
  await fs.unlink(hooksPath);
  await writeFile(mcpPath, '{damaged');
  await assert.rejects(configure(), { code: 'SETUP_CONFLICT' });
  await missing(join(root, '.ssh-mcp-workspace.b.json'));
  await missing(join(root, '.zcode/config.json'));

  const other = await setup(['zcode'], { bindingName: 'b', workspaceId: 'different-id' });
  const legacyDoc = join(root, 'AGENTS.md');
  await writeFile(legacyDoc, legacyV3);
  const preview = await removeWorkspaceBinding(other.profilePath);
  assert.equal(preview.wouldRemove.lastBinding, false);
  assert.equal((await removeWorkspaceBinding(other.profilePath, preview.revision)).lastBinding, false);
  assert.equal(await readFile(legacyDoc, 'utf8'), legacyV3);
});

it('lastBinding checks live registrations before reclaim even if another binding appeared during removal', async t => {
  const { root, setup } = await project(t);
  const { profilePath } = await setup(['zcode']);
  const zcode = join(root, '.zcode/config.json');
  await mkdir(join(root, '.zcode'), { recursive: true });
  await writeFile(zcode, JSON.stringify({ mcp: { servers: {} }, hooks: { events: {} } }, null, 2) + '\n');
  await writeFile(join(root, 'AGENTS.md'), legacyV3);
  const preview = await removeWorkspaceBinding(profilePath);
  assert.equal(preview.wouldRemove.lastBinding, true);
  const removed = await withFsMock('unlink', real => async path => {
    await real(path);
    if (path === profilePath) {
      const config = await readJson(zcode);
      config.mcp.servers['ssh-workspace-other'] = { command: 'node', args: ['index.js', '--workspace', 'other.json'] };
      await writeFile(zcode, JSON.stringify(config));
    }
  }, () => removeWorkspaceBinding(profilePath, preview.revision));
  assert.equal(removed.lastBinding, false);
  assert.equal(await readFile(join(root, 'AGENTS.md'), 'utf8'), legacyV3);
});

it('lastBinding stays conservative for a sibling AGY plugin with only recovery hooks or unreadable hooks', async t => {
  const { root, setup } = await project(t);
  const a = await setup(['agy'], { bindingName: 'a' });
  const b = await setup(['zcode'], { bindingName: 'b' });
  const dir = join(root, '.agents/plugins', a.serverName);
  await fs.unlink(join(dir, 'mcp_config.json'));
  assert.equal((await removeWorkspaceBinding(b.profilePath)).wouldRemove.lastBinding, false);
  await writeFile(join(dir, 'hooks.json'), '{broken');
  assert.equal((await removeWorkspaceBinding(b.profilePath)).wouldRemove.lastBinding, false);
  await writeFile(join(dir, 'hooks.json'), '{"user":{}}');
  assert.equal((await removeWorkspaceBinding(b.profilePath)).wouldRemove.lastBinding, true, 'valid user-only plugin is not an SSH registration');
});

it('removal preview and execution both count same-plugin workspace registrations for another profile', async t => {
  for (const kind of ['recovery hook', 'custom MCP']) await t.test(kind, async st => {
    const { root, setup } = await project(st);
    const { profilePath, serverName } = await setup(['agy']);
    const dir = join(root, '.agents/plugins', serverName);
    const otherProfile = join(root, 'other.json');
    const legacyDoc = join(root, 'AGENTS.md');
    await writeFile(legacyDoc, legacyV3);

    const hook = agyCommandHook([process.execPath, 'recovery.js', '--workspace', otherProfile, '--client', 'agy']);
    const mcp = { command: process.execPath, args: ['index.js', '--workspace', otherProfile] };
    const isHook = kind === 'recovery hook';
    const path = join(dir, isHook ? 'hooks.json' : 'mcp_config.json');
    const config = await readJson(path);
    if (isHook) config[serverName].PreInvocation.push(hook);
    else config.mcpServers.custom = mcp;
    const before = JSON.stringify(config);
    await writeFile(path, before);

    const preview = await removeWorkspaceBinding(profilePath);
    assert.equal(await readFile(path, 'utf8'), before);
    const removed = await removeWorkspaceBinding(profilePath, preview.revision);
    assert.deepEqual([preview.wouldRemove.lastBinding, removed.lastBinding], [false, false]);
    assert.deepEqual(removed.unhooked.agy, { mcpServerEntry: true, recoveryHooks: 1, sessionStartHooks: 1 });
    assert.deepEqual(await readJson(path), isHook
      ? { [serverName]: { PreInvocation: [hook] } } : { mcpServers: { custom: mcp } });
    assert.equal(await readFile(legacyDoc, 'utf8'), legacyV3);
  });
});

it('AGY inventory distinguishes manifestless user files from unmarked workspace commands', async t => {
  await t.test('user files alone do not keep a binding registered', async st => {
    const { root, setup } = await project(st);
    const { profilePath, serverName } = await setup(['agy']);
    const dir = join(root, '.agents/plugins', serverName);
    for (const file of ['plugin.json', 'mcp_config.json', 'hooks.json']) await fs.unlink(join(dir, file));
    const userFile = join(dir, 'notes.txt'), legacyDoc = join(root, 'AGENTS.md');
    await writeFile(userFile, 'mine');
    await writeFile(legacyDoc, legacyV3);

    const preview = await removeWorkspaceBinding(profilePath);
    assert.equal(preview.wouldRemove.lastBinding, true);
    assert.equal((await removeWorkspaceBinding(profilePath, preview.revision)).lastBinding, true);
    assert.equal(await readFile(userFile, 'utf8'), 'mine');
    await missing(legacyDoc);
  });

  for (const kind of ['direct', 'EncodedCommand', 'dynamic workspace']) await t.test(kind, async st => {
    const { root, setup, update } = await project(st);
    const { profilePath, serverName } = await setup(['agy'], { bindingName: 'a', workspaceId: 'same-id' });
    const dir = join(root, '.agents/plugins', serverName), hooksPath = join(dir, 'hooks.json');
    const other = join(root, 'other profile.json'), legacyDoc = join(root, 'AGENTS.md');
    const script = `& 'node' './cli/recovery.js' '--workspace' '${other.replaceAll("'", "''")}'`;
    const commands = {
      direct: `node "./cli/recovery.js" "--workspace" "${other}"`,
      EncodedCommand: 'powershell.exe -NoProfile -EncodedCommand ' + Buffer.from(script, 'utf16le').toString('base64'),
      'dynamic workspace': 'node ./cli/recovery.js --workspace ${WORKSPACE_PROFILE}',
    };
    const hooks = JSON.stringify({ [serverName]: { PreInvocation: [{ type: 'command', command: commands[kind] }] } });
    await fs.unlink(join(dir, 'mcp_config.json'));
    await writeFile(hooksPath, hooks);
    await writeFile(legacyDoc, legacyV3);

    await assert.rejects(setup(['zcode'], { bindingName: 'b', workspaceId: 'same-id' }), { code: 'SETUP_CONFLICT' });
    await assert.rejects(update(['zcode'], 'a'), { code: 'SETUP_CONFLICT' });
    const preview = await removeWorkspaceBinding(profilePath);
    assert.equal(preview.wouldRemove.lastBinding, false);
    assert.equal((await removeWorkspaceBinding(profilePath, preview.revision)).lastBinding, false);
    assert.equal(await readFile(hooksPath, 'utf8'), hooks);
    assert.equal(await readFile(legacyDoc, 'utf8'), legacyV3);
  });

  await t.test('a literal unmarked command targeting this profile is retained, not a foreign ID', async st => {
    const { root, setup, update } = await project(st);
    const { profilePath, serverName } = await setup(['agy']);
    const hooksPath = join(root, '.agents/plugins', serverName, 'hooks.json');
    const hook = { type: 'command', command: `node ./cli/recovery.js --workspace "${profilePath}"` };
    const hooks = await readJson(hooksPath);
    hooks[serverName].PreInvocation.push(hook);
    await writeFile(hooksPath, JSON.stringify(hooks));

    await update(['zcode']);
    assert.deepEqual(await readJson(hooksPath), { [serverName]: { PreInvocation: [hook] } });
    const preview = await removeWorkspaceBinding(profilePath);
    assert.equal(preview.wouldRemove.lastBinding, false);
    assert.equal((await removeWorkspaceBinding(profilePath, preview.revision)).lastBinding, false);
  });

  for (const [label, commandFor] of [
    ['PowerShell -enc shorthand', p => 'powershell.exe -NoProfile -enc ' + Buffer.from(`& 'node' 'recovery.js' '--workspace' '${p}'`, 'utf16le').toString('base64')],
    ['PowerShell argument array before script', p => 'powershell.exe -NoProfile -EncodedCommand ' + Buffer.from(`$a=@('--workspace','${p}'); & 'node' 'recovery.js' @a`, 'utf16le').toString('base64')],
    ['PowerShell argument array with smart quotes', p => 'powershell.exe -NoProfile -enc ' + Buffer.from(`$a=@(\u2018--workspace\u2019,\u2018${p}\u2019); & \u2018node\u2019 \u2018recovery.js\u2019 @a`, 'utf16le').toString('base64')],
  ]) {
    await t.test('unmarked ' + label + ' blocks same-ID conflict and keeps lastBinding conservative', async st => {
      const { root, setup, update } = await project(st);
      const { profilePath, serverName } = await setup(['agy'], { bindingName: 'a', workspaceId: 'same-id' });
      const dir = join(root, '.agents/plugins', serverName), hooksPath = join(dir, 'hooks.json'), legacyDoc = join(root, 'AGENTS.md');
      const otherProfile = join(root, '.ssh-mcp-workspace.other.json');
      const hooks = JSON.stringify({ [serverName]: { PreInvocation: [{ type: 'command', command: commandFor(otherProfile) }] } });
      await fs.unlink(join(dir, 'mcp_config.json'));
      await writeFile(hooksPath, hooks);
      await writeFile(legacyDoc, legacyV3);

      await assert.rejects(setup(['zcode'], { bindingName: 'b', workspaceId: 'same-id' }), { code: 'SETUP_CONFLICT' });
      await assert.rejects(update(['zcode'], 'a'), { code: 'SETUP_CONFLICT' });
      const preview = await removeWorkspaceBinding(profilePath);
      assert.equal(preview.wouldRemove.lastBinding, false);
      assert.equal((await removeWorkspaceBinding(profilePath, preview.revision)).lastBinding, false);
      assert.equal(await readFile(legacyDoc, 'utf8'), legacyV3);
    });
  }

  await t.test('custom non-workspace MCP slot with leading Node flags still blocks same-ID conflict and keeps lastBinding false', async st => {
    const { root, setup, update } = await project(st);
    const { profilePath, serverName } = await setup(['agy'], { bindingName: 'a', workspaceId: 'same-id' });
    const dir = join(root, '.agents/plugins', serverName), mcpPath = join(dir, 'mcp_config.json'), legacyDoc = join(root, 'AGENTS.md');
    const otherProfile = join(root, '.ssh-mcp-workspace.other.json');
    const mcp = await readJson(mcpPath);
    mcp.mcpServers.custom = { command: process.execPath, args: ['--enable-source-maps', join(repo, 'build/index.js'), '--workspace', otherProfile] };
    await writeFile(mcpPath, JSON.stringify(mcp));
    await writeFile(legacyDoc, legacyV3);

    await assert.rejects(setup(['zcode'], { bindingName: 'b', workspaceId: 'same-id' }), { code: 'SETUP_CONFLICT' });
    await assert.rejects(update(['zcode'], 'a'), { code: 'SETUP_CONFLICT' });
    const preview = await removeWorkspaceBinding(profilePath);
    assert.equal(preview.wouldRemove.lastBinding, false);
    assert.equal((await removeWorkspaceBinding(profilePath, preview.revision)).lastBinding, false);
    assert.equal(await readFile(legacyDoc, 'utf8'), legacyV3);
  });

  await t.test('custom non-workspace MCP slot with leading Node flags targeting this profile allows update while staying preserved', async st => {
    const { root, setup, update } = await project(st);
    const { profilePath, serverName } = await setup(['agy']);
    const dir = join(root, '.agents/plugins', serverName), mcpPath = join(dir, 'mcp_config.json');
    const custom = { command: process.execPath, args: ['--enable-source-maps', join(repo, 'build/index.js'), '--workspace', profilePath] };
    const relativeCustom = { command: process.execPath, args: ['--report-directory', '.', join(repo, 'build/index.js'), '--workspace', '../../../.ssh-mcp-workspace.json'] };
    const mcp = await readJson(mcpPath);
    mcp.mcpServers.custom = custom;
    mcp.mcpServers.relativeCustom = relativeCustom;
    await writeFile(mcpPath, JSON.stringify(mcp));

    assert.equal((await update(['zcode'])).status, 'updated');
    assert.deepEqual((await readJson(mcpPath)).mcpServers, { custom, relativeCustom });
    const preview = await removeWorkspaceBinding(profilePath);
    assert.equal(preview.wouldRemove.lastBinding, false);
    assert.equal((await removeWorkspaceBinding(profilePath, preview.revision)).lastBinding, false);
  });

  for (const [label, argsFor] of [
    ['--report-directory value flag before index.js', p => ['--report-directory', '.', join(repo, 'build/index.js'), '--workspace', p]],
    ['--require preloading build/index.js', p => ['--require', join(repo, 'build/index.js'), 'tool.js', '--workspace', p]],
  ]) {
    await t.test('custom non-workspace MCP slot using ' + label + ' blocks same-ID conflict and keeps lastBinding false', async st => {
      const { root, setup, update } = await project(st);
      const { profilePath, serverName } = await setup(['agy'], { bindingName: 'a', workspaceId: 'same-id' });
      const dir = join(root, '.agents/plugins', serverName), mcpPath = join(dir, 'mcp_config.json'), legacyDoc = join(root, 'AGENTS.md');
      const otherProfile = join(root, '.ssh-mcp-workspace.other.json');
      const mcp = await readJson(mcpPath);
      mcp.mcpServers.custom = { command: process.execPath, args: argsFor(otherProfile) };
      await writeFile(mcpPath, JSON.stringify(mcp));
      await writeFile(legacyDoc, legacyV3);

      await assert.rejects(setup(['zcode'], { bindingName: 'b', workspaceId: 'same-id' }), { code: 'SETUP_CONFLICT' });
      await assert.rejects(update(['zcode'], 'a'), { code: 'SETUP_CONFLICT' });
      const preview = await removeWorkspaceBinding(profilePath);
      assert.equal(preview.wouldRemove.lastBinding, false);
      assert.equal((await removeWorkspaceBinding(profilePath, preview.revision)).lastBinding, false);
      assert.equal(await readFile(legacyDoc, 'utf8'), legacyV3);
    });
  }

  await t.test('unrelated MCP whose --workspace value happens to be named index.js is not mistaken for a workspace binding', async st => {
    const { root, setup, update } = await project(st);
    const { profilePath, serverName } = await setup(['agy'], { bindingName: 'a', workspaceId: 'same-id' });
    const dir = join(root, '.agents/plugins', serverName), mcpPath = join(dir, 'mcp_config.json'), legacyDoc = join(root, 'AGENTS.md');
    const mcp = await readJson(mcpPath);
    mcp.mcpServers.unrelated = { command: process.execPath, args: ['other.js', '--workspace', 'index.js'] };
    mcp.mcpServers.unrelatedInline = { command: process.execPath, args: ['other.js', '--workspace=./index.js'] };
    await writeFile(mcpPath, JSON.stringify(mcp));
    await writeFile(legacyDoc, legacyV3);

    assert.equal((await update(['zcode'], 'a')).status, 'updated');
    const preview = await removeWorkspaceBinding(profilePath);
    assert.equal(preview.wouldRemove.lastBinding, true);
    assert.equal((await removeWorkspaceBinding(profilePath, preview.revision)).lastBinding, true);
    await missing(legacyDoc);
  });
});

it('ownership checks the actual script operand rather than later arguments', async t => {
  const { root } = await project(t), profile = join(root, 'workspace.json');
  const flag = ['--workspace', profile];
  assert.equal(await ownsProfile({ args: ['other.js', 'index.js', ...flag] }, profile), false);
  assert.equal(await ownsProfile(commandHook(['node', 'other.js', 'recovery.js', ...flag]), profile), false);
  assert.equal(await ownsProfile({ args: ['index.js', ...flag] }, profile), true);
  assert.equal(await ownsProfile({ type: 'process', args: ['recovery.js', ...flag] }, profile), true);
  assert.equal(await ownsProfile({ args: ['recovery.js', ...flag] }, profile), true, 'legacy script-first process hook');
  assert.equal(await ownsProfile({ args: ['recovery.js', ...flag] }, profile, 'mcp'), false);
  assert.equal(await ownsProfile(commandHook(['node', 'session-start.js', ...flag]), profile), true);
});

it('ambiguous workspace argv never belongs to either profile, regardless of flag spelling', async t => {
  const { root } = await project(t);
  const a = join(root, 'a.json'), b = join(root, 'b.json');
  for (const flags of [
    ['--workspace', a, '--workspace', b],
    ['--workspace', a, `--workspace=${b}`],
    [`--workspace=${a}`, '--workspace', b],
    [`--workspace=${a}`, `--workspace=${b}`],
    ['--workspace', a, '--workspace', a],
  ]) {
    for (const profile of [a, b]) {
      assert.equal(await ownsProfile({ args: ['index.js', ...flags] }, profile, 'mcp'), false, JSON.stringify(flags));
      assert.equal(await ownsProfile(commandHook(['node', 'recovery.js', ...flags]), profile, 'hook'), false);
    }
  }
});

it('inline-only workspace flags do not establish ownership of MCP or hook entries', async t => {
  const { root } = await project(t), profile = join(root, 'workspace.json');
  const flag = `--workspace=${profile}`;
  assert.deepEqual(await Promise.all([
    ownsProfile({ args: ['index.js', flag] }, profile, 'mcp'),
    ownsProfile({ type: 'process', args: ['recovery.js', flag] }, profile, 'hook'),
    ownsProfile(commandHook(['node', 'session-start.js', flag]), profile, 'hook'),
  ]), [false, false, false]);
});

it('setup and removal retain inaccessible foreign hooks without taking ownership', async t => {
  for (const host of ['zcode', 'agy']) await t.test(host, async st => {
    const { root, setup, update } = await project(st);
    const { profilePath, serverName } = await setup([host]);
    const blocked = join(root, 'inaccessible.json');
    const path = host === 'zcode' ? join(root, '.zcode/config.json') : join(root, '.agents/plugins', serverName, 'hooks.json');
    const args = ['recovery.js', '--workspace', blocked, '--client', host];
    const foreign = host === 'zcode' ? { type: 'process', command: process.execPath, args }
      : agyCommandHook([process.execPath, ...args]);
    if (host === 'zcode') {
      await mkdir(join(root, '.zcode'), { recursive: true });
      await writeFile(path, JSON.stringify({
        mcp: { servers: { [serverName]: { command: process.execPath,
          args: [join(repo, 'build/index.js'), '--workspace', profilePath], enable: true } } },
        hooks: { events: {
          UserPromptSubmit: [{ hooks: [{ type: 'process', command: process.execPath,
            args: [join(repo, 'build/cli/recovery.js'), '--workspace', profilePath, '--client', 'zcode'] }] }],
          SessionStart: [{ hooks: [{ type: 'process', command: process.execPath,
            args: [join(repo, 'build/cli/session-start.js'), '--workspace', profilePath, '--client', 'zcode'], timeoutMs: 65000 }] }],
        } },
      }, null, 2) + '\n');
    }
    const config = await readJson(path);
    if (host === 'zcode') config.hooks.events.UserPromptSubmit[0].hooks.push(foreign);
    else config[serverName].PreInvocation.push(foreign);
    await writeFile(path, JSON.stringify(config));

    let denied = 0;
    await withFsMock('realpath', real => async (candidate, ...args) => {
      if (candidate === blocked) {
        denied++;
        throw Object.assign(new Error('fixture denied foreign profile access'), { code: 'EACCES' });
      }
      return real(candidate, ...args);
    }, async () => {
      if (host === 'zcode') assert.equal((await update(['zcode'])).status, 'updated');
      const preview = await removeWorkspaceBinding(profilePath);
      const removed = await removeWorkspaceBinding(profilePath, preview.revision);
      const unhooked = host === 'agy' ? removed.unhooked.agy : removed.unhooked;
      assert.equal(removed.status, 'removed');
      assert.equal(unhooked.mcpServerEntry, true);
      assert.equal(unhooked.recoveryHooks, 1);
      assert.equal(unhooked.sessionStartHooks, 1);
    });
    assert.ok(denied > 0);
    await missing(profilePath);
    const remaining = await readJson(path);
    assert.deepEqual(host === 'zcode' ? remaining.hooks.events.UserPromptSubmit : remaining[serverName].PreInvocation,
      host === 'zcode' ? [{ hooks: [foreign] }] : [foreign]);
  });
});

it('AGY follow-up skips a missing profile; both hook CLIs retain --client=agy format on argument errors', async t => {
  const { root } = await project(t);
  const args = ['--workspace', join(root, 'missing.json'), '--client=agy'];
  const input = { hookEventName: 'PreInvocation', cwd: root, conversationId: 'c', invocationNum: 1 };
  assert.deepEqual(cliOutput('recovery', args, input), {});
  for (const cli of ['recovery', 'session-start']) {
    const error = cliOutput(cli, [...args, '--unknown-flag'], input);
    assert.ok(error.injectSteps[0].systemMessage.systemMessage);
    assert.equal(error.hookSpecificOutput, undefined);
  }
});

it('ZCode/Codex recovery keeps lexical cwd boundaries; AGY uses the real directory', async t => {
  const { root, setup } = await project(t);
  const projectDir = join(root, 'project'), external = join(root, 'external');
  await mkdir(projectDir); await mkdir(external);
  const cwd = join(projectDir, 'linked');
  await symlink(external, cwd, process.platform === 'win32' ? 'junction' : 'dir');
  const { profilePath } = await setup(['zcode', 'codex', 'agy'], { localRoot: projectDir });
  for (const client of ['zcode', 'codex']) {
    const output = cliOutput('recovery', ['--client', client, '--workspace', profilePath],
      { hook_event_name: 'UserPromptSubmit', session_id: 'via-link', cwd });
    assert.match(output.hookSpecificOutput.additionalContext, /via-link/);
  }
  assert.deepEqual(cliOutput('recovery', ['--client', 'agy', '--workspace', profilePath],
    { hookEventName: 'PreInvocation', conversationId: 'via-link', cwd }), {});
});

it('unreadable AGY state injects normal guidance, but failed step-only persistence stays silent', async t => {
  const { root, setup } = await project(t);
  const { profilePath } = await setup(['agy']);
  const args = ['--workspace', profilePath, '--client=agy'];
  const input = { hookEventName: 'PreInvocation', conversationId: 'state', cwd: root, invocationNum: 0, initialNumSteps: 1 };
  const config = await loadWorkspaceConfig(profilePath);
  const state = join(identityStateDirectory(config.localStateDir, config.identity), 'agy-hooks',
    createHash('sha256').update('state').digest('hex') + '.json');
  assert.match(cliOutput('recovery', args, input).injectSteps[0].systemMessage.systemMessage, /MCP/);
  // Force a late write error without relying on POSIX chmod or Windows share modes.
  const fault = join(root, 'deny-state.mjs');
  await writeFile(fault, "import fs from 'node:fs/promises'; import { syncBuiltinESMExports } from 'node:module';\n" +
    "const rename = fs.rename; fs.rename = (a,b) => b === " + JSON.stringify(state) +
    " ? Promise.reject(new Error('locked state')) : rename(a,b); syncBuiltinESMExports();");
  assert.deepEqual(cliOutput('recovery', args, { ...input, initialNumSteps: 10 }, ['--import', pathToFileURL(fault).href]), {});
  assert.equal((await readJson(state)).lastInitialNumSteps, 1);
  const malformed = { ...await readJson(state), lastInitialNumSteps: 'bad' };
  await writeFile(state, JSON.stringify(malformed));
  assert.match(cliOutput('recovery', args, { ...input, initialNumSteps: 20 }).injectSteps[0].systemMessage.systemMessage, /MCP/);
});

it('agyCommandHook and agyHookArgv reject forged markers and survive Windows cmd /c UTF-8 round-trips', () => {
  const argv = [process.execPath, 'C:\\Program Files\\path with spaces\\script.js', '--workspace', 'D:\\测试目录\\profile.json', '--client', 'agy'];
  const winHook = agyCommandHook(argv, 'win32');
  assert.equal(winHook.type, 'command');
  assert.ok(winHook.command.startsWith('powershell.exe -NoProfile -NonInteractive -EncodedCommand '));
  assert.deepEqual(agyHookArgv(winHook), argv);

  const posixHook = agyCommandHook(argv, 'linux');
  assert.deepEqual(agyHookArgv(posixHook), argv);

  // Tampered marker payload or appended command must never match.
  assert.equal(agyHookArgv({ type: 'command', command: posixHook.command + '; rm -rf /' }), undefined);
  const tamperedScript = `# ssh-mcp-hook ${Buffer.from(JSON.stringify(argv)).toString('base64')}\n& 'evil.exe'`;
  assert.equal(agyHookArgv({
    type: 'command',
    command: 'powershell.exe -NoProfile -NonInteractive -EncodedCommand ' + Buffer.from(tamperedScript, 'utf16le').toString('base64'),
  }), undefined);
  assert.equal(agyHookArgv({ type: 'http', command: winHook.command }), undefined);
});

it('AGY-only integration creates isolated workspace plugin, ignores broken ZCode/Codex files, and leaves sibling .agents files byte-for-byte', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ssh-mcp-agy-only-'));
  try {
    const auth = join(root, 'ssh.json');
    await writeFile(auth, JSON.stringify({ vm: { host: '127.0.0.1', port: 1, username: 'test', password: 'secret' } }));
    await mkdir(join(root, '.zcode'));
    await writeFile(join(root, '.zcode/config.json'), '{broken zcode');
    await mkdir(join(root, '.codex'));
    await writeFile(join(root, '.codex/config.toml'), 'broken = [');
    await mkdir(join(root, '.agents/skills/user-skill'), { recursive: true });
    await mkdir(join(root, '.agents/rules'), { recursive: true });
    await mkdir(join(root, '.agents/plugins/other-plugin'), { recursive: true });
    const preservedFiles = [
      [join(root, '.agents/skills/user-skill/SKILL.md'), '---\nname: user-skill\ndescription: keep\n---\nbody\n'],
      [join(root, '.agents/rules/AGENTS.md'), '# user rules\n'],
      [join(root, '.agents/hooks.json'), '{"UserHook":[]}\n'],
      [join(root, '.agents/mcp_config.json'), '{"mcpServers":{}}\n'],
      [join(root, '.agents/plugins/other-plugin/plugin.json'), '{"name":"other-plugin","version":"1.0.0"}\n'],
    ];
    for (const [file, content] of preservedFiles) await writeFile(file, content);

    const configured = await setupFromTool({
      localRoot: root, sshConfigFile: auth, connectionName: 'vm',
      remoteRoot: '/work', remoteStateDir: '/state', localStateDir: join(root, 'state'),
      clients: ['agy'],
    });
    assert.ok(configured.profilePath.endsWith('.ssh-mcp-workspace.json'));
    const pluginDir = join(root, '.agents/plugins', configured.serverName);
    const manifest = JSON.parse(await readFile(join(pluginDir, 'plugin.json'), 'utf8'));
    assert.deepEqual(Object.keys(manifest).sort(), ['description', 'displayName', 'name', 'version']);
    assert.match(manifest.name, /^ssh-[a-f0-9]{13}$/);
    assert.ok(configured.instructions.includes(manifest.name + '_workspace'));
    assert.equal(manifest.version, SERVER_CONFIG.version);

    const mcp = JSON.parse(await readFile(join(pluginDir, 'mcp_config.json'), 'utf8'));
    assert.deepEqual(Object.keys(mcp.mcpServers), ['workspace']);
    assert.equal(mcp.mcpServers.workspace.type, undefined);
    assert.equal(mcp.mcpServers.workspace.enabled, undefined);
    assert.equal(mcp.mcpServers.workspace.command, process.execPath);
    assert.equal(mcp.mcpServers.workspace.args[1], '--workspace');

    const hooks = JSON.parse(await readFile(join(pluginDir, 'hooks.json'), 'utf8'));
    assert.ok(Array.isArray(hooks[configured.serverName].SessionStart));
    assert.ok(Array.isArray(hooks[configured.serverName].PreInvocation));
    assert.equal(hooks[configured.serverName].SessionStart[0].timeout, 65);
    assert.equal(hooks[configured.serverName].PreInvocation[0].timeout, 15);
    assert.equal(hooks[configured.serverName].SessionStart[0].hooks, undefined);

    // Idempotent rerun changes nothing.
    const beforeFiles = await Promise.all(['plugin.json', 'mcp_config.json', 'hooks.json'].map(name => readFile(join(pluginDir, name), 'utf8')));
    await setupFromTool({
      localRoot: root, sshConfigFile: auth, connectionName: 'vm',
      remoteRoot: '/work', remoteStateDir: '/state', localStateDir: join(root, 'state'),
      clients: ['agy'],
    });
    const afterFiles = await Promise.all(['plugin.json', 'mcp_config.json', 'hooks.json'].map(name => readFile(join(pluginDir, name), 'utf8')));
    assert.deepEqual(afterFiles, beforeFiles);

    // Unrelated ZCode/Codex/AGY files stayed untouched.
    assert.equal(await readFile(join(root, '.zcode/config.json'), 'utf8'), '{broken zcode');
    assert.equal(await readFile(join(root, '.codex/config.toml'), 'utf8'), 'broken = [');
    for (const [file, content] of preservedFiles) assert.equal(await readFile(file, 'utf8'), content);

    // Remove cleans up empty binding directory while keeping sibling .agents/* files.
    const inspected = await setupFromTool({ action: 'inspect', localRoot: root });
    assert.deepEqual(inspected.config.clients, ['agy']);
    const removed = await setupFromTool({ action: 'remove', localRoot: root, revision: inspected.revision });
    assert.equal(removed.status, 'removed');
    assert.equal(removed.lastBinding, false, 'unreadable other-host configs cannot authorize legacy doc cleanup');
    assert.deepEqual(removed.unhooked.agy, { mcpServerEntry: true, recoveryHooks: 1, sessionStartHooks: 1 });
    await assert.rejects(lstat(pluginDir), { code: 'ENOENT' });
    for (const [file, content] of preservedFiles) assert.equal(await readFile(file, 'utf8'), content);
  } finally { await rm(root, { recursive: true, force: true }); }
});

it('multiple AGY bindings isolate plugins and compute lastBinding accurately across removal and legacy doc reclaim', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ssh-mcp-agy-multi-'));
  try {
    const auth = join(root, 'ssh.json');
    await writeFile(auth, JSON.stringify({ vm: { host: '127.0.0.1', port: 1, username: 'test', password: 'secret' } }));
    const common = { localRoot: root, sshConfigFile: auth, connectionName: 'vm', remoteStateDir: '/state', localStateDir: join(root, 'state'), clients: ['agy'] };
    const a = await setupFromTool({ ...common, bindingName: 'alpha', remoteRoot: '/alpha' });
    const b = await setupFromTool({ ...common, bindingName: 'beta', remoteRoot: '/beta' });
    assert.notEqual(a.serverName, b.serverName);
    await writeFile(join(root, 'AGENTS.md'), legacyV3);

    const inspectA = await setupFromTool({ action: 'inspect', localRoot: root, bindingName: 'alpha' });
    const removeA = await setupFromTool({ action: 'remove', localRoot: root, bindingName: 'alpha', revision: inspectA.revision });
    assert.equal(removeA.lastBinding, false);
    assert.ok(await readFile(join(root, 'AGENTS.md'), 'utf8'), 'legacy doc survives while beta remains');

    const inspectB = await setupFromTool({ action: 'inspect', localRoot: root, bindingName: 'beta' });
    const removeB = await setupFromTool({ action: 'remove', localRoot: root, bindingName: 'beta', revision: inspectB.revision });
    assert.equal(removeB.lastBinding, true);
    assert.equal(removeB.legacyDocs.removed.length, 1);
    await assert.rejects(readFile(join(root, 'AGENTS.md')), { code: 'ENOENT' });
  } finally { await rm(root, { recursive: true, force: true }); }
});

it('AGY remove preserves custom MCP servers, custom hooks, and extra files inside the binding plugin directory', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ssh-mcp-agy-preserve-'));
  try {
    const auth = join(root, 'ssh.json');
    await writeFile(auth, JSON.stringify({ vm: { host: '127.0.0.1', port: 1, username: 'test', password: 'secret' } }));
    const configured = await setupFromTool({
      localRoot: root, sshConfigFile: auth, connectionName: 'vm',
      remoteRoot: '/work', remoteStateDir: '/state', localStateDir: join(root, 'state'),
      clients: ['agy'],
    });
    const pluginDir = join(root, '.agents/plugins', configured.serverName);
    const mcpPath = join(pluginDir, 'mcp_config.json');
    const mcp = JSON.parse(await readFile(mcpPath, 'utf8'));
    mcp.mcpServers.custom = { command: 'node', args: ['custom.js'] };
    await writeFile(mcpPath, JSON.stringify(mcp, null, 2) + '\n');

    const hooksPath = join(pluginDir, 'hooks.json');
    const hooks = JSON.parse(await readFile(hooksPath, 'utf8'));
    hooks[configured.serverName].PreInvocation.push({ type: 'command', command: 'echo user-hook', timeout: 5 });
    hooks[configured.serverName].PostInvocation = [{ type: 'command', command: 'echo post', timeout: 5 }];
    await writeFile(hooksPath, JSON.stringify(hooks, null, 2) + '\n');

    await mkdir(join(pluginDir, 'skills/local-note'), { recursive: true });
    await writeFile(join(pluginDir, 'skills/local-note/SKILL.md'), '---\nname: local-note\ndescription: keep\n---\n');

    const inspected = await setupFromTool({ action: 'inspect', localRoot: root });
    const removed = await setupFromTool({ action: 'remove', localRoot: root, revision: inspected.revision });
    assert.equal(removed.status, 'removed');
    assert.equal(removed.lastBinding, true);
    const { note, ...counts } = removed.unhooked.agy;
    assert.match(note, /user files/i);
    assert.deepEqual(counts, { mcpServerEntry: true, recoveryHooks: 1, sessionStartHooks: 1 });

    // plugin.json, user MCP server, user hooks, and extra skill directory must remain.
    assert.ok(await readFile(join(pluginDir, 'plugin.json'), 'utf8'));
    const remainingMcp = JSON.parse(await readFile(mcpPath, 'utf8'));
    assert.deepEqual(remainingMcp.mcpServers, { custom: { command: 'node', args: ['custom.js'] } });
    const remainingHooks = JSON.parse(await readFile(hooksPath, 'utf8'));
    assert.deepEqual(remainingHooks[configured.serverName].PreInvocation, [{ type: 'command', command: 'echo user-hook', timeout: 5 }]);
    assert.deepEqual(remainingHooks[configured.serverName].PostInvocation, [{ type: 'command', command: 'echo post', timeout: 5 }]);
    assert.equal(remainingHooks[configured.serverName].SessionStart, undefined);
    assert.ok(await readFile(join(pluginDir, 'skills/local-note/SKILL.md'), 'utf8'));
  } finally { await rm(root, { recursive: true, force: true }); }
});

it('AGY integration rejects symlinks, foreign plugin collisions, invalid JSON, and rolls back deletions on failure', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ssh-mcp-agy-guards-'));
  try {
    const auth = join(root, 'ssh.json');
    await writeFile(auth, JSON.stringify({ vm: { host: '127.0.0.1', port: 1, username: 'test', password: 'secret' } }));

    // Symlink / junction guard on .agents.
    const linkProject = join(root, 'link-project');
    const outside = join(root, 'outside');
    await mkdir(linkProject);
    await mkdir(outside);
    await symlink(outside, join(linkProject, '.agents'), process.platform === 'win32' ? 'junction' : 'dir');
    await assert.rejects(setupFromTool({
      localRoot: linkProject, sshConfigFile: auth, connectionName: 'vm',
      remoteRoot: '/work', remoteStateDir: '/state', clients: ['agy'],
    }), { code: 'SETUP_INVALID_PATH' });
    assert.deepEqual(await readdir(outside), []);

    // Foreign same-name plugin collision + invalid JSON guard.
    const project = join(root, 'project');
    await mkdir(project);
    const probe = await setupFromTool({
      localRoot: project, sshConfigFile: auth, connectionName: 'vm',
      remoteRoot: '/work', remoteStateDir: '/state', localStateDir: join(root, 'state'),
      clients: ['zcode'],
    });
    const inspected0 = await setupFromTool({ action: 'inspect', localRoot: project });
    await mkdir(join(project, '.zcode'), { recursive: true });
    await writeFile(join(project, '.zcode/config.json'), JSON.stringify({ mcp: { servers: {} }, hooks: { events: {} } }, null, 2) + '\n');
    const foreignPluginDir = join(project, '.agents/plugins', probe.serverName);
    await mkdir(foreignPluginDir, { recursive: true });
    await writeFile(join(foreignPluginDir, 'plugin.json'), JSON.stringify({ name: probe.serverName, version: '0.1.0' }));
    await assert.rejects(setupFromTool({
      action: 'update', localRoot: project, revision: inspected0.revision, clients: ['zcode', 'agy'],
    }), { code: 'SETUP_CONFLICT' });

    await writeFile(join(foreignPluginDir, 'plugin.json'), '{not-json');
    await assert.rejects(setupFromTool({
      action: 'update', localRoot: project, revision: inspected0.revision, clients: ['zcode', 'agy'],
    }), { code: 'SETUP_INVALID_CONFIG' });
    await rm(foreignPluginDir, { recursive: true, force: true });

    // Enable agy, then fail profile write while switching off agy -> deleted AGY files must roll back!
    const enabled = await setupFromTool({
      action: 'update', localRoot: project, revision: inspected0.revision, clients: ['zcode', 'agy'],
    });
    const beforePlugin = await readFile(join(foreignPluginDir, 'plugin.json'), 'utf8');
    const beforeMcp = await readFile(join(foreignPluginDir, 'mcp_config.json'), 'utf8');
    const beforeHooks = await readFile(join(foreignPluginDir, 'hooks.json'), 'utf8');
    const beforeZcode = await readFile(join(project, '.zcode/config.json'), 'utf8');
    const beforeProfile = await readFile(probe.profilePath, 'utf8');

    let failed = false;
    const originalRename = fs.rename;
    const renameMock = mock.method(fs, 'rename', async (source, target, ...rest) => {
      if (target === probe.profilePath && !failed) {
        failed = true;
        throw Object.assign(new Error('fixture write denied'), { code: 'EACCES' });
      }
      return originalRename(source, target, ...rest);
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(setupFromTool({
        action: 'update', localRoot: project, revision: enabled.revision, clients: ['zcode'],
      }), { code: 'EACCES' });
      assert.equal(failed, true);
    } finally {
      renameMock.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal(await readFile(join(foreignPluginDir, 'plugin.json'), 'utf8'), beforePlugin);
    assert.equal(await readFile(join(foreignPluginDir, 'mcp_config.json'), 'utf8'), beforeMcp);
    assert.equal(await readFile(join(foreignPluginDir, 'hooks.json'), 'utf8'), beforeHooks);
    assert.equal(await readFile(join(project, '.zcode/config.json'), 'utf8'), beforeZcode);
    assert.equal(await readFile(probe.profilePath, 'utf8'), beforeProfile);

    // Switching off `agy` via update deletes only the empty binding plugin directory.
    const switchedOff = await setupFromTool({
      action: 'update', localRoot: project, revision: enabled.revision, clients: ['zcode'],
    });
    assert.ok(switchedOff.changed.includes('clients'));
    await assert.rejects(lstat(foreignPluginDir), { code: 'ENOENT' });

    // Squatting mcpServers.workspace leaves the foreign server intact and sets lastBinding=false.
    const reEnabled = await setupFromTool({
      action: 'update', localRoot: project, revision: switchedOff.revision, clients: ['agy'],
    });
    const mcpFile = join(foreignPluginDir, 'mcp_config.json');
    const mcpObj = JSON.parse(await readFile(mcpFile, 'utf8'));
    const wsAt = mcpObj.mcpServers.workspace.args.indexOf('--workspace');
    mcpObj.mcpServers.workspace.args[wsAt + 1] = join(project, 'other-profile.json');
    await writeFile(mcpFile, JSON.stringify(mcpObj, null, 2) + '\n');
    const squatRemoved = await setupFromTool({
      action: 'remove', localRoot: project, revision: reEnabled.revision,
    });
    assert.equal(squatRemoved.unhooked.agy.mcpServerEntry, false);
    assert.equal(squatRemoved.unhooked.agy.recoveryHooks, 1);
    assert.equal(squatRemoved.unhooked.agy.sessionStartHooks, 1);
    assert.match(squatRemoved.unhooked.agy.note, /left untouched/);
    assert.equal(squatRemoved.lastBinding, false);
    assert.ok(await readFile(mcpFile, 'utf8'));
  } finally { await rm(root, { recursive: true, force: true }); }
});

it('saving a host switch rechecks parent links for both writes and deletes, and rolls back earlier saves', async t => {
  for (const enabling of [true, false]) await t.test(enabling ? 'write' : 'delete', async st => {
    const { root, setup, update } = await project(st);
    const configured = await setup(enabling ? ['zcode'] : ['zcode', 'agy']);
    await seedLegacyZcode(root, configured);
    const zcode = join(root, '.zcode/config.json'), before = await readFile(zcode, 'utf8');
    const parent = join(root, '.agents');
    let afterFirstSave = false, caught = false;
    await withFsMock('rename', real => async (from, to) => {
      await real(from, to);
      if (to === zcode) afterFirstSave = true;
    }, () => withFsMock('lstat', real => async (path, ...args) => {
      if (path === parent && afterFirstSave) {
        caught = true;
        return { isSymbolicLink: () => true, isDirectory: () => false };
      }
      return real(path, ...args);
    }, () => assert.rejects(update(enabling ? ['agy'] : ['codex']), { code: 'SETUP_INVALID_PATH' })));
    assert.equal(caught, true);
    assert.equal(await readFile(zcode, 'utf8'), before);
    assert.deepEqual((await setupFromTool({ action: 'inspect', localRoot: root })).config.clients,
      enabling ? ['zcode'] : ['zcode', 'agy']);
  });
});

it('temporary unlink failure after rename restores the original AGY and ZCode files', async t => {
  const { root, setup, update } = await project(t);
  const configured = await setup(['zcode', 'agy']);
  const { serverName, profilePath } = configured;
  await seedLegacyZcode(root, configured);
  const dir = join(root, '.agents/plugins', serverName), hooks = join(dir, 'hooks.json');
  const edited = await readJson(hooks);
  edited[serverName].PreInvocation[0].timeout = 99;
  await writeFile(hooks, JSON.stringify(edited));
  const paths = [profilePath, join(root, '.zcode/config.json'), join(dir, 'plugin.json'), join(dir, 'mcp_config.json'), hooks];
  const snapshot = () => Promise.all(paths.map(path => readFile(path, 'utf8')));
  const before = await snapshot();
  let denied = false;
  await withFsMock('unlink', real => async path => {
    if (!denied && basename(path).startsWith('hooks.json.') && path.endsWith('.tmp')) {
      assert.equal((await readJson(hooks))[serverName].PreInvocation[0].timeout, 15, 'new hooks are visible before cleanup fails');
      denied = true;
      throw Object.assign(new Error('fixture denied temporary cleanup'), { code: 'EPERM' });
    }
    return real(path);
  }, () => assert.rejects(update(['agy']), { code: 'EPERM' }));
  assert.equal(denied, true);
  assert.deepEqual(await snapshot(), before);
});

it('first AGY enable rolls back a link followed by EPERM and retries despite the leftover temp file', async t => {
  const { root, setup, update } = await project(t);
  const configured = await setup(['zcode']);
  const { serverName, profilePath } = configured;
  await seedLegacyZcode(root, configured);
  const plugins = join(root, '.agents/plugins'), dir = join(plugins, serverName);
  const files = ['hooks.json', 'mcp_config.json', 'plugin.json'];
  const original = [profilePath, join(root, '.zcode/config.json')];
  const snapshot = () => Promise.all(original.map(path => readFile(path, 'utf8')));
  const before = await snapshot();
  let deniedTemp;
  await withFsMock('unlink', real => async path => {
    if (!deniedTemp && basename(path).startsWith('hooks.json.') && path.endsWith('.tmp')) {
      for (const file of files) assert.ok(await readJson(join(dir, file)), 'all three files were published');
      deniedTemp = path;
      throw Object.assign(new Error('fixture denied temporary cleanup after link'), { code: 'EPERM' });
    }
    return real(path);
  }, () => assert.rejects(update(['agy']), { code: 'EPERM' }));
  assert.ok(deniedTemp);
  assert.deepEqual(await snapshot(), before);
  for (const file of files) await missing(join(dir, file));
  // Retry before making any filesystem repairs, with the denied file still in place.
  const rolledBackEntries = await readdir(dir).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
  assert.equal((await update(['agy'])).status, 'updated');
  assert.equal(rolledBackEntries, undefined, 'the newly created empty plugin directory was removed');
  assert.equal(dirname(deniedTemp), plugins);
  assert.ok((await lstat(deniedTemp)).isFile());
  assert.deepEqual((await readdir(dir)).sort(), files);
  const preview = await removeWorkspaceBinding(profilePath);
  assert.equal(preview.wouldRemove.lastBinding, true);
  assert.equal((await removeWorkspaceBinding(profilePath, preview.revision)).lastBinding, true);
});

it('deletion compares the opened file to the current directory entry before unlink', async t => {
  const { root, setup, update } = await project(t);
  const { serverName } = await setup(['agy']);
  const dir = join(root, '.agents/plugins', serverName);
  const target = join(dir, 'hooks.json');
  let replaced = false;
  await withFsMock('open', real => async (path, flags, ...rest) => {
    const handle = await real(path, flags, ...rest);
    if (path === target && !replaced) {
      const read = handle.readFile.bind(handle);
      handle.readFile = async (...args) => {
        const original = await read(...args);
        // Editing through another handle also works on Windows, where renaming
        // over the open destination may be refused before it reaches our CAS.
        await writeFile(target, '{"user":"edited during save"}\n');
        replaced = true;
        return original;
      };
    }
    return handle;
  }, () => assert.rejects(update(['zcode']), { code: 'SETUP_CONFLICT' }));
  assert.equal(replaced, true);
  assert.equal((await readJson(target)).user, 'edited during save');
  assert.ok((await readJson(join(dir, 'mcp_config.json'))).mcpServers.workspace);
  assert.deepEqual((await setupFromTool({ action: 'inspect', localRoot: root })).config.clients, ['agy']);
});

it('rmdir is best effort and happens after the profile update or removal commits', async t => {
  for (const remove of [false, true]) await t.test(remove ? 'remove' : 'update', async st => {
    const { root, setup, update } = await project(st);
    const { serverName, profilePath } = await setup(['agy']);
    const dir = join(root, '.agents/plugins', serverName);
    const { revision } = await removeWorkspaceBinding(profilePath);
    let profileAtCleanup;
    await withFsMock('rmdir', real => async (path, ...args) => {
      if (path !== dir) return real(path, ...args);
      profileAtCleanup = await readJson(profilePath).then(p => p.clients, e => e.code);
      throw Object.assign(new Error('directory busy'), { code: 'EBUSY' });
    }, async () => {
      const out = remove ? await removeWorkspaceBinding(profilePath, revision) : await update(['zcode']);
      assert.equal(out.status, remove ? 'removed' : 'updated');
    });
    assert.deepEqual(profileAtCleanup, remove ? 'ENOENT' : ['zcode']);
    assert.deepEqual(await readdir(dir), []);
  });
});

it('AGY PreInvocation recovery hook runs via shell, deduplicates within turns, re-injects on config/pending/step-reset, and formats errors as injectSteps', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ssh-mcp-agy-hook-'));
  try {
    const auth = join(root, 'ssh.json');
    await writeFile(auth, JSON.stringify({ vm: { host: '127.0.0.1', port: 1, username: 'test', password: 'secret' } }));
    const configured = await setupFromTool({
      localRoot: root, sshConfigFile: auth, connectionName: 'vm',
      remoteRoot: '/work', remoteStateDir: '/state', localStateDir: join(root, 'state'),
      clients: ['agy'],
    });
    const hooksPath = join(root, '.agents/plugins', configured.serverName, 'hooks.json');
    const preCmd = JSON.parse(await readFile(hooksPath, 'utf8'))[configured.serverName].PreInvocation[0].command;

    // Turn 1, invocationNum: 0, initialNumSteps: 1 with Chinese input -> injects.
    const t1s0 = runHookCommand(preCmd, {
      hookEventName: 'PreInvocation', conversationId: 'conv-中文-1', cwd: root,
      lastUserInput: '请帮我编译测试中文工程', invocationNum: 0, initialNumSteps: 1,
    });
    assert.equal(t1s0.status, 0, t1s0.stderr);
    const out1 = JSON.parse(t1s0.stdout);
    const msg1 = out1.injectSteps[0].systemMessage.systemMessage;
    const manifestName = (await readJson(join(dirname(hooksPath), 'plugin.json'))).name;
    assert.ok(msg1.includes(manifestName + '_workspace'));
    assert.ok(msg1.includes('conv-中文-1'));
    assert.ok(msg1.includes('run_command') && msg1.includes('manage_task'));

    // Turn 1, invocationNum: 1 -> skipped (`{}`).
    const t1s1 = runHookCommand(preCmd, {
      hookEventName: 'PreInvocation', conversationId: 'conv-中文-1', cwd: root,
      invocationNum: 1, initialNumSteps: 6,
    });
    assert.equal(t1s1.status, 0, t1s1.stderr);
    assert.deepEqual(JSON.parse(t1s1.stdout), {});

    // Turn 2, invocationNum: 0, initialNumSteps: 9 (increased, unchanged config, no pending) -> skipped (`{}`).
    const t2s0 = runHookCommand(preCmd, {
      hookEventName: 'PreInvocation', conversationId: 'conv-中文-1', cwd: root,
      invocationNum: 0, initialNumSteps: 9,
    });
    assert.equal(t2s0.status, 0, t2s0.stderr);
    assert.deepEqual(JSON.parse(t2s0.stdout), {});

    // Turn 3, invocationNum: 0, initialNumSteps: 5 (<= 9 step reset / compaction) -> re-injects!
    const t3s0 = runHookCommand(preCmd, {
      hookEventName: 'PreInvocation', conversationId: 'conv-中文-1', cwd: root,
      invocationNum: 0, initialNumSteps: 5,
    });
    assert.equal(t3s0.status, 0, t3s0.stderr);
    assert.ok(JSON.parse(t3s0.stdout).injectSteps[0].systemMessage.systemMessage.includes('conv-中文-1'));

    // Turn 4, config change (directoryScope: unrestricted) -> re-injects!
    const inspected = await setupFromTool({ action: 'inspect', localRoot: root });
    await setupFromTool({ action: 'update', localRoot: root, revision: inspected.revision, directoryScope: 'unrestricted' });
    const t4s0 = runHookCommand(preCmd, {
      hookEventName: 'PreInvocation', conversationId: 'conv-中文-1', cwd: root,
      invocationNum: 0, initialNumSteps: 20,
    });
    assert.equal(t4s0.status, 0, t4s0.stderr);
    assert.match(JSON.parse(t4s0.stdout).injectSteps[0].systemMessage.systemMessage, /unrestricted/);

    // Turn 5, pending task present -> always re-injects even when initialNumSteps grows and config matches!
    const config = await loadWorkspaceConfig(configured.profilePath);
    let seq = 0;
    const tasks = new TaskService({ async call(action, data) {
      if (action === 'task_register') return { jobId: 'agy-job-' + (++seq), state: 'prepared' };
      return { jobId: data.jobId, state: 'running' };
    } }, config.localStateDir, config.identity);
    const pendingTask = await tasks.start({ sessionId: 'conv-中文-1', cwd: '/work', command: 'make check' });
    const t5s0 = runHookCommand(preCmd, {
      hookEventName: 'PreInvocation', conversationId: 'conv-中文-1', cwd: root,
      invocationNum: 0, initialNumSteps: 30,
    });
    assert.equal(t5s0.status, 0, t5s0.stderr);
    assert.ok(JSON.parse(t5s0.stdout).injectSteps[0].systemMessage.systemMessage.includes(pendingTask.jobId));

    // Corrupt state file degrades gracefully to injecting.
    const stateFile = join(identityStateDirectory(config.localStateDir, config.identity),
      'agy-hooks', createHash('sha256').update('conv-中文-1').digest('hex') + '.json');
    await writeFile(stateFile, '{corrupt state');
    const repaired = runHookCommand(preCmd, {
      hookEventName: 'PreInvocation', conversationId: 'conv-中文-1', cwd: root,
      invocationNum: 0, initialNumSteps: 35,
    });
    assert.equal(repaired.status, 0);
    assert.ok(JSON.parse(repaired.stdout).injectSteps[0].systemMessage.systemMessage.includes('conv-中文-1'));

    // Another conversationId maintains independent state and injects on first call.
    const otherConv = runHookCommand(preCmd, {
      hookEventName: 'PreInvocation', conversationId: 'conv-other', cwd: root,
      invocationNum: 0, initialNumSteps: 50,
    });
    assert.equal(otherConv.status, 0);
    assert.ok(JSON.parse(otherConv.stdout).injectSteps[0].systemMessage.systemMessage.includes('conv-other'));

    // Outside cwd returns `{}`.
    const outside = runHookCommand(preCmd, {
      hookEventName: 'PreInvocation', conversationId: 'conv-中文-1', cwd: tmpdir(),
      invocationNum: 0, initialNumSteps: 1,
    });
    assert.deepEqual(JSON.parse(outside.stdout), {});

    // Error fallback (malformed stdin) emits injectSteps instead of UserPromptSubmit.
    const recoveryCli = fileURLToPath(new URL('../build/cli/recovery.js', import.meta.url));
    const badInput = spawnSync(process.execPath, [recoveryCli, '--workspace', configured.profilePath, '--client', 'agy'], {
      input: '{broken json', encoding: 'utf8', timeout: 5000,
    });
    assert.equal(badInput.status, 0);
    const errPayload = JSON.parse(badInput.stdout);
    assert.ok(Array.isArray(errPayload.injectSteps));
    assert.equal(errPayload.hookSpecificOutput, undefined);
  } finally { await rm(root, { recursive: true, force: true }); }
});

it('AGY SessionStart scans only AGENTS.md and .agents/skills and outputs injectSteps including error fallback', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ssh-mcp-agy-session-start-'));
  try {
    const auth = join(root, 'ssh.json');
    await writeFile(auth, JSON.stringify({ vm: { host: '127.0.0.1', port: 1, username: 'test', password: 'secret' } }));
    const configured = await setupFromTool({
      localRoot: root, sshConfigFile: auth, connectionName: 'vm',
      remoteRoot: '/remote', remoteStateDir: '/state', localStateDir: join(root, 'state'),
      clients: ['agy'], sessionStart: { enabled: true },
    });
    const calls = [];
    const output = await sessionStartContext(configured.profilePath, 'agy', {
      hookEventName: 'SessionStart', conversationId: 'agy-conv-1', cwd: root,
    }, async () => ({
      files: {
        async call(action, sessionId, req) {
          calls.push(req.path);
          assert.equal(sessionId, 'agy-conv-1');
          if (action === 'file_list') return { entries: [{ path: '.agents/skills/build', type: 'directory' }], truncated: false };
          return { text: req.path === 'AGENTS.md' ? 'AGY 远端规则' : '---\nname: build\ndescription: 编译工程\n---\nBODY', truncated: false };
        },
      },
      close() {},
    }));
    const text = output.injectSteps[0].systemMessage.systemMessage;
    assert.match(text, /宿主 agy/);
    assert.match(text, /AGY 远端规则/);
    assert.match(text, /编译工程/);
    assert.ok(!calls.some(p => p.includes('.zcode') || p.includes('.codex')));

    // Real hook script failure (unreachable SSH + malformed stdin) under --client agy emits injectSteps.
    const hooksPath = join(root, '.agents/plugins', configured.serverName, 'hooks.json');
    const sessionStartCmd = JSON.parse(await readFile(hooksPath, 'utf8'))[configured.serverName].SessionStart[0].command;
    const failedCli = runHookCommand(sessionStartCmd, {
      hookEventName: 'SessionStart', conversationId: 'agy-conv-1', cwd: root,
    });
    assert.equal(failedCli.status, 0, failedCli.stderr);
    const cliPayload = JSON.parse(failedCli.stdout);
    assert.ok(Array.isArray(cliPayload.injectSteps));
    assert.equal(cliPayload.hookSpecificOutput, undefined);

    const sessionStartCli = fileURLToPath(new URL('../build/cli/session-start.js', import.meta.url));
    const badJson = spawnSync(process.execPath, [sessionStartCli, '--workspace', configured.profilePath, '--client', 'agy'], {
      input: '{broken json', encoding: 'utf8', timeout: 5000,
    });
    assert.equal(badJson.status, 0, badJson.stderr);
    const badPayload = JSON.parse(badJson.stdout);
    assert.ok(Array.isArray(badPayload.injectSteps));
    assert.equal(badPayload.hookSpecificOutput, undefined);
  } finally { await rm(root, { recursive: true, force: true }); }
});

// Keep destructive refusal cases on a miniature disposable source tree, never on the checkout.
async function installerFixture(t) {
  const { root } = await project(t);
  const src = join(root, 'source');
  for (const dir of ['scripts', 'build', 'node_modules/demo', 'plugin-skills/setup/scripts']) {
    await mkdir(join(src, dir), { recursive: true });
  }
  await fs.copyFile(join(repo, 'scripts/install-agy-plugin.mjs'), join(src, 'scripts/install-agy-plugin.mjs'));
  for (const [file, text] of Object.entries({ 'build/index.js': 'new build', 'node_modules/demo/data': 'new deps',
    'plugin-skills/setup/scripts/set-default-config.mjs': '// new skill', 'package.json': '{"version":"2.0.0"}',
    'package-lock.json': '{"packages":{"node_modules/demo":{}}}' })) await writeFile(join(src, file), text);
  const run = (target, options = [], nodeFlags = []) => nodeRun([...nodeFlags, join(src, 'scripts/install-agy-plugin.mjs'),
    '--target', target, ...options], { cwd: src });
  return { root, src, run };
}

it('installer refuses overlapping targets, linked ancestors and non-owned directories even in dry-run', async t => {
  const { root, src, run } = await installerFixture(t);
  const foreign = join(root, 'foreign'), linked = join(root, 'linked'), owned = join(root, 'owned');
  await mkdir(foreign); await writeFile(join(foreign, 'mine'), 'keep');
  await symlink(foreign, linked, process.platform === 'win32' ? 'junction' : 'dir');
  await mkdir(owned); await writeFile(join(owned, 'plugin.json'), '{"name":"ssh-mcp-server"}');
  await mkdir(join(owned, 'skills/ssh-mcp-setup'), { recursive: true });
  await symlink(foreign, join(owned, 'skills/ssh-mcp-setup/scripts'), process.platform === 'win32' ? 'junction' : 'dir');
  for (const options of [['--dry-run'], []]) {
    for (const [path, reason] of [['.', /source/i], [join(src, 'child'), /source/i], [root, /source/i],
      [join(linked, 'child'), /link|junction/i], [owned, /link|junction/i], [foreign, /plugin\.json|owned/i]]) {
      const result = run(path, options);
      assert.equal(result.status, 1, path + ': ' + result.stdout);
      assert.match(result.stderr, reason);
    }
  }
  for (const manifest of ['{invalid', '{"name":"other"}']) {
    await writeFile(join(foreign, 'plugin.json'), manifest);
    assert.equal(run(foreign).status, 1);
    assert.equal(await readFile(join(foreign, 'plugin.json'), 'utf8'), manifest);
  }
  assert.equal(await readFile(join(foreign, 'mine'), 'utf8'), 'keep');
  await missing(join(src, 'child')); await missing(join(foreign, 'child'));
});

it('installer restores the previous runtime pair when the second staged directory cannot be published', async t => {
  const { root, run } = await installerFixture(t);
  const target = join(root, 'installed');
  assert.equal(run(target).status, 0);
  await writeFile(join(target, 'build/index.js'), 'old build');
  await writeFile(join(target, 'node_modules/demo/data'), 'old deps');
  const before = await readFile(join(target, 'plugin.json'), 'utf8');
  const fault = join(root, 'fail-publish.mjs');
  await writeFile(fault, "import fs from 'node:fs/promises'; import {syncBuiltinESMExports} from 'node:module';\n" +
    "let failed = false; const rename = fs.rename; fs.rename = async (a,b) => { if (!failed && b === " +
    JSON.stringify(join(target, 'node_modules')) + ") { failed = true; throw new Error('fixture publish failure'); }" +
    " return rename(a,b); }; syncBuiltinESMExports();");
  const result = run(target, [], ['--import', pathToFileURL(fault).href]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /fixture publish failure/);
  assert.equal(await readFile(join(target, 'build/index.js'), 'utf8'), 'old build');
  assert.equal(await readFile(join(target, 'node_modules/demo/data'), 'utf8'), 'old deps');
  assert.equal(await readFile(join(target, 'plugin.json'), 'utf8'), before);
});

it('offline package installs a self-contained AGY global plugin that validates and shakes hands over MCP', async t => {
  const root = await mkdtemp(join(tmpdir(), 'ssh-mcp-install-agy-'));
  const target = join(root, 'plugin');
  const packed = join(root, 'offline');
  const script = join(packed, 'scripts/install-agy-plugin.mjs');
  const defaultsPath = join(root, 'defaults.json');
  try {
    const pack = nodeRun([join(repo, 'scripts/package-offline.mjs'), '--output', packed], { timeout: 180000 });
    assert.equal(pack.status, 0, pack.stderr || pack.error?.message);
    const manifest = await readJson(join(packed, 'MANIFEST.json'));
    for (const file of ['package-lock.json', 'scripts/install-agy-plugin.mjs', 'plugin-skills/setup/scripts/set-default-config.mjs']) {
      assert.equal(manifest.files.find(f => f.path === file)?.bytes, (await stat(join(packed, file))).size);
    }
    const runtime = join(packed, 'runtime', process.platform === 'win32' ? 'node.exe' : 'node');
    const dry = spawnSync(runtime, [script, '--target', target, '--dry-run'], { encoding: 'utf8' });
    assert.equal(dry.status, 0, dry.stderr);
    assert.equal(JSON.parse(dry.stdout).dryRun, true);
    await missing(target);
    const ssh = join(root, 'ssh.json');
    await writeFile(ssh, JSON.stringify({ lab: { host: '127.0.0.1', port: 22, username: 'test', password: 'secret' } }));
    const install = spawnSync(runtime, [script, '--target', target, '--config-file', ssh], { encoding: 'utf8', timeout: 60000 });
    assert.equal(install.status, 0, install.stdout + '\n' + install.stderr);

    const plugin = JSON.parse(await readFile(join(target, 'plugin.json'), 'utf8'));
    assert.equal(plugin.name, 'ssh-mcp-server');
    assert.equal(plugin.version, SERVER_CONFIG.version);
    assert.equal(plugin.logo, 'assets/logo.svg');
    const logoSvg = await readFile(join(target, 'assets/logo.svg'), 'utf8');
    assert.match(logoSvg, /^<svg\b/);
    assert.match(logoSvg, /#16A34A/);
    await t.test('AGY CLI strict validation of the installed global plugin', st => validateWithAgy(st, target, plugin.name));
    const mcpConfig = JSON.parse(await readFile(join(target, 'mcp_config.json'), 'utf8'));
    assert.equal(mcpConfig.mcpServers.setup.args[0], '${PLUGIN_ROOT}/build/index.js');
    assert.deepEqual(mcpConfig.mcpServers.setup.args.slice(1), ['--setup', '--config-file', ssh]);
    assert.equal(mcpConfig.mcpServers.setup.type, undefined);
    assert.equal(mcpConfig.mcpServers.setup.enabled, undefined);

    const rules = await readFile(join(target, 'rules/AGENTS.md'), 'utf8');
    assert.ok(!rules.startsWith('---'));
    assert.ok(rules.trim().split(/\r?\n/).length <= 5);

    // No devDependencies inside installed node_modules.
    await assert.rejects(stat(join(target, 'node_modules/typescript')), { code: 'ENOENT' });
    await assert.rejects(stat(join(target, 'node_modules/@types')), { code: 'ENOENT' });

    // Preserve unrelated user files across idempotent reinstall (including files inside runtime/).
    await writeFile(join(target, 'user-note.txt'), 'keep me');
    const userSkill = join(target, 'skills/ssh-mcp-setup/scripts/user-note.txt');
    await writeFile(userSkill, 'keep skill addition');
    const userRuntime = join(target, 'runtime/user-note.txt');
    await writeFile(userRuntime, 'keep runtime addition');
    const reinstall = spawnSync(runtime, [script, '--target', target, '--config-file', ssh], { encoding: 'utf8', timeout: 60000 });
    assert.equal(reinstall.status, 0, reinstall.stderr);
    assert.equal(await readFile(join(target, 'user-note.txt'), 'utf8'), 'keep me');
    assert.equal(await readFile(userSkill, 'utf8'), 'keep skill addition');
    assert.equal(await readFile(userRuntime, 'utf8'), 'keep runtime addition');

    // Reject symlink target.
    const symlinkTarget = join(root, 'linked-target');
    await symlink(target, symlinkTarget, process.platform === 'win32' ? 'junction' : 'dir');
    const rejected = spawnSync(process.execPath, [script, '--target', symlinkTarget], { encoding: 'utf8', timeout: 10000 });
    assert.notEqual(rejected.status, 0);

    // Offline install bundles its own runtime so deleting the extracted offline source leaves the plugin runnable.
    const bundledNode = join(target, 'runtime', process.platform === 'win32' ? 'node.exe' : 'node');
    assert.equal(mcpConfig.mcpServers.setup.command, bundledNode);
    await rm(packed, { recursive: true, force: true });
    await missing(packed);

    // Handshake with installed setup MCP after expanding ${PLUGIN_ROOT} and removing the offline source.
    const serverSpec = mcpConfig.mcpServers.setup;
    const args = serverSpec.args.map(arg => arg.replace('${PLUGIN_ROOT}', target));
    const client = new Client({ name: 'agy-plugin-handshake', version: '1' });
    try {
      await client.connect(new StdioClientTransport({
        command: serverSpec.command,
        args,
        stderr: 'pipe',
        env: { ...process.env, SSH_MCP_SETUP_DEFAULTS: defaultsPath },
      }));
      const tools = await client.listTools();
      assert.ok(tools.tools.some(t => t.name === 'remote_setup'));
      const listed = await client.callTool({ name: 'remote_setup', arguments: { action: 'list_connections' } });
      assert.equal(listed.isError, undefined, JSON.stringify(listed));
      assert.deepEqual(JSON.parse(listed.content[0].text).connections, ['lab']);
    } finally { await client.close(); }

    // Installed set-default-config script works inside the installed plugin directory.
    const defaultScript = join(target, 'skills/ssh-mcp-setup/scripts/set-default-config.mjs');
    const saved = spawnSync(process.execPath, [defaultScript, ssh], {
      env: { ...process.env, SSH_MCP_SETUP_DEFAULTS: defaultsPath }, encoding: 'utf8', timeout: 10000,
    });
    assert.equal(saved.status, 0, saved.stdout + saved.stderr);
    assert.deepEqual(JSON.parse(saved.stdout).connections, ['lab']);
  } finally { await rm(root, { recursive: true, force: true }); }
});

it('job CLI help, remote_help, and workspace instructions advertise AGY alongside ZCode and Codex', async () => {
  const jobHelp = spawnSync(process.execPath, [fileURLToPath(new URL('../build/cli/job.js', import.meta.url)), '--help'], { encoding: 'utf8' });
  assert.equal(jobHelp.status, 0);
  assert.match(jobHelp.stdout, /ZCode/);
  assert.match(jobHelp.stdout, /Codex/);
  assert.match(jobHelp.stdout, /AGY/);

  const root = await mkdtemp(join(tmpdir(), 'ssh-mcp-agy-help-'));
  const client = new Client({ name: 'agy-help-contract', version: '1' });
  try {
    await writeFile(join(root, 'ssh.json'), JSON.stringify({ offline: { host: '127.0.0.1', port: 1, username: 'test', password: 'x' } }));
    await writeFile(join(root, 'workspace.json'), JSON.stringify({
      workspaceId: 'agy-help', connectionName: 'offline', sshConfigFile: './ssh.json',
      remoteRoot: '/work', remoteStateDir: '/state', clients: ['agy'],
    }));
    await client.connect(new StdioClientTransport({
      command: process.execPath,
      args: [fileURLToPath(new URL('../build/index.js', import.meta.url)), '--workspace', join(root, 'workspace.json')],
      stderr: 'pipe',
    }));
    assert.match(client.getInstructions(), /AGY/);
    assert.match(client.getInstructions(), /Codex/);
    const guide = JSON.parse((await client.callTool({ name: 'remote_help', arguments: {} })).content[0].text).guide;
    assert.match(guide, /ssh-workspace-\*_workspace/);
    assert.match(guide, /ssh-<.*>_workspace/);
    assert.match(guide, /run_command/);
    assert.match(guide, /manage_task/);
    assert.match(guide, /Codex/);
  } finally { await client.close(); await rm(root, { recursive: true, force: true }); }
});
