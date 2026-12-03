import { it, mock } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { clientSchema, clientsSchema, identityStateDirectory, loadWorkspaceConfig } from '../build/config/workspace.js';
import { SERVER_CONFIG } from '../build/config/server.js';
import { agyCommandHook, agyHookArgv } from '../build/services/client-hooks.js';
import { sessionStartContext } from '../build/services/session-context.js';
import { setupFromTool } from '../build/core/setup-server.js';
import { TaskService } from '../build/services/task-service.js';
import { legacyV3 } from './legacy-doc-generations.mjs';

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
    assert.equal(manifest.name, configured.serverName);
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
    assert.equal(removed.lastBinding, true);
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
    assert.deepEqual(removed.unhooked.agy, { mcpServerEntry: true, recoveryHooks: 1, sessionStartHooks: 1 });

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
    assert.ok(msg1.includes(`${configured.serverName}_workspace`));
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

it('install-agy-plugin builds a self-contained AGY global plugin that validates and shakes hands over MCP', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ssh-mcp-install-agy-'));
  const target = join(root, 'plugin');
  const script = fileURLToPath(new URL('../scripts/install-agy-plugin.mjs', import.meta.url));
  const defaultsPath = join(root, 'defaults.json');
  try {
    const ssh = join(root, 'ssh.json');
    await writeFile(ssh, JSON.stringify({ lab: { host: '127.0.0.1', port: 22, username: 'test', password: 'secret' } }));
    const install = spawnSync(process.execPath, [script, '--target', target, '--config-file', ssh], { encoding: 'utf8', timeout: 30000 });
    assert.equal(install.status, 0, install.stdout + '\n' + install.stderr);

    const plugin = JSON.parse(await readFile(join(target, 'plugin.json'), 'utf8'));
    assert.equal(plugin.name, 'ssh-mcp-server');
    assert.equal(plugin.version, SERVER_CONFIG.version);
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

    // Preserve unrelated user files across idempotent reinstall.
    await writeFile(join(target, 'user-note.txt'), 'keep me');
    const reinstall = spawnSync(process.execPath, [script, '--target', target, '--config-file', ssh], { encoding: 'utf8', timeout: 30000 });
    assert.equal(reinstall.status, 0, reinstall.stderr);
    assert.equal(await readFile(join(target, 'user-note.txt'), 'utf8'), 'keep me');

    // Reject symlink target.
    const symlinkTarget = join(root, 'linked-target');
    await symlink(target, symlinkTarget, process.platform === 'win32' ? 'junction' : 'dir');
    const rejected = spawnSync(process.execPath, [script, '--target', symlinkTarget], { encoding: 'utf8', timeout: 10000 });
    assert.notEqual(rejected.status, 0);

    // Handshake with installed setup MCP after expanding ${PLUGIN_ROOT}.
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
    assert.match(guide, /run_command/);
    assert.match(guide, /manage_task/);
    assert.match(guide, /Codex/);
  } finally { await client.close(); await rm(root, { recursive: true, force: true }); }
});
