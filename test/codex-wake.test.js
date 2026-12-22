import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { registerCandidatePluginTools } from '../build/core/plugin-candidate.js';
import { loadWorkspaceConfig } from '../build/config/workspace.js';
import { taskOriginFor } from '../build/services/task-origin.js';

const cli = resolve('build/cli/codex-wake.js');
const executable = process.env.SSH_MCP_TEST_CODEX_CLI;
const thread = randomUUID();

async function fixture(t) {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'wake test ')));
  const workspaceRoot = join(home, 'project');
  const codexHome = join(home, 'private-home');
  const sshConfigFile = join(home, 'connections.json');
  await mkdir(workspaceRoot);
  await mkdir(codexHome);
  await writeFile(sshConfigFile, JSON.stringify({ vm: { host: '127.0.0.1', port: 1, username: 'test', password: 'secret-marker' } }));
  const old = { CODEX_HOME: process.env.CODEX_HOME, HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  Object.assign(process.env, { CODEX_HOME: codexHome, HOME: home, USERPROFILE: home });
  const server = new McpServer({ name: 'candidate', version: 'test' });
  const client = new Client({ name: 'test', version: 'test' });
  const [left, right] = InMemoryTransport.createLinkedPair();
  const tools = registerCandidatePluginTools(server, {
    host: 'codex', resolveIdentity: async () => ({ workspaceRoot, sessionId: thread }),
  });
  t.after(async () => {
    for (const [k, v] of Object.entries(old)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await tools.close(); await client.close(); await server.close();
    await rm(home, { recursive: true, force: true });
  });
  await server.connect(left);
  await client.connect(right);
  const request = args => client.callTool({ name: 'remote_setup', arguments: args });
  const setup = async args => JSON.parse((await request(args)).content[0].text);
  const input = { sshConfigFile, remoteRoot: '/work', remoteStateDir: '/state', workspaceId: 'exact-same' };
  const created = await setup(input);
  assert.equal(created.status, 'configured');
  return { setup, request, input, created, home, workspaceRoot, codexHome, sshConfigFile };
}

test('Codex plugin setup reports passive recovery and cannot write a local notification grant', async t => {
  const { setup, request, created, workspaceRoot, codexHome } = await fixture(t);
  const inspect = await setup({ action: 'inspect' });
  for (const result of [created, inspect]) {
    assert.equal(result.codexWake?.enabled, false);
    assert.match(result.codexWake.instructions, /codex-wake\.js/);
    assert.match(result.codexWake.instructions, /remote_pending/);
  }
  for (const args of [{ codexWake: true }, { action: 'update', revision: inspect.revision, codexWake: { enabled: true } }]) {
    assert.equal((await request(args)).isError, true);
  }
  assert.deepEqual(await readdir(workspaceRoot), ['.ssh-mcp-workspace.json']);
  assert.deepEqual(await readdir(codexHome), []);
  assert.doesNotMatch(await readFile(created.profilePath, 'utf8'), /codexWake/);
});

function run(...args) {
  const result = spawnSync(process.execPath, [cli, ...args], { input: 'yes\n', encoding: 'utf8' });
  assert.equal(result.stderr, '');
  assert.doesNotMatch(result.stdout, /secret-marker|private-home|test-profile|connections\.json|targetId/);
  return { ...JSON.parse(result.stdout), exit: result.status };
}

test('service distinguishes a missing grant from an unreadable grant store without enabling delivery', async t => {
  const { home, codexHome, created: { profilePath } } = await fixture(t);
  const { resolveCodexWakeTarget } = await import('../build/services/codex-wake.js');
  const { TaskObservationEngine } = await import('../build/services/wait-service-observation.js');
  const config = await loadWorkspaceConfig(profilePath);
  const origin = await taskOriginFor(config, 'codex', codexHome);
  const observer = new TaskObservationEngine({ stateDir: join(home, 'isolated-service') });
  const probe = () => observer.codexWakeEligible(config, { origin, sessionId: thread }, Date.now() + 1500);
  assert.equal(await probe(), false, 'no local grant');
  await writeFile(join(home, '.ssh-mcp-codex-wake-v1'), 'not a grant directory');
  assert.equal(await probe(), undefined, 'grant store cannot be verified');
  assert.equal(await resolveCodexWakeTarget(config, origin, thread), undefined, 'fail closed at delivery');
});

test('CLI refuses piped confirmation, missing CLI and legacy bindings, with a recovery path', async t => {
  const { created: { profilePath }, codexHome } = await fixture(t);
  const args = ['--profile', profilePath];
  assert.equal(run('status', ...args).enabled, false);
  for (const options of [[], ['--cli', process.execPath], ['--cli', 'codex'], ['--yes']]) {
    const result = run('enable', ...args, ...options);
    assert.notEqual(result.exit, 0);
    assert.match(result.instructions, /remote_pending/);
  }
  const profile = JSON.parse(await readFile(profilePath, 'utf8'));
  delete profile.codexIntegration;
  await writeFile(profilePath, JSON.stringify(profile));
  assert.equal(run('status', ...args).enabled, false);
  assert.deepEqual(await readdir(codexHome), []);
});

test('granted Codex binding reports passive recovery when the active service belongs to a different home',
  { skip: !executable && 'requires trusted local Codex CLI' }, async t => {
    const { home, codexHome, created: { profilePath }, setup } = await fixture(t);
    const { enableCodexWake } = await import('../build/services/codex-wake.js');
    const { ensureWaitService, stopWaitService } = await import('../build/services/wait-service-admin.js');
    const foreign = join(home, 'other-home');
    await mkdir(foreign);
    const stateDir = join(home, 'isolated-service');
    const previous = process.env.SSH_MCP_SERVICE_STATE_DIR;
    process.env.SSH_MCP_SERVICE_STATE_DIR = stateDir;
    try {
      await ensureWaitService({ stateDir, env: { CODEX_HOME: foreign } });
      const grant = await enableCodexWake(profilePath, executable, async (_, challenge) => challenge);
      const { codexWake } = await setup({ action: 'inspect' });
      for (const state of [grant, codexWake, run('status', '--profile', profilePath)]) {
        assert.equal(state.enabled, false);
        assert.equal(state.reason, 'SERVICE_CODEX_HOME_MISMATCH');
        assert.match(state.instructions, /被动.*remote_pending/);
        assert.doesNotMatch(JSON.stringify(state), /other-home|private-home|targetId|environmentId/);
      }
      assert.deepEqual(await readdir(foreign), []);
      await stopWaitService({ stateDir, force: true });
      await ensureWaitService({ stateDir, env: { CODEX_HOME: codexHome } });
      assert.equal((await setup({ action: 'inspect' })).codexWake.enabled, true);
    } finally {
      await stopWaitService({ stateDir, force: true });
      if (previous === undefined) delete process.env.SSH_MCP_SERVICE_STATE_DIR;
      else process.env.SSH_MCP_SERVICE_STATE_DIR = previous;
    }
  });

// Hardware-independent except for the explicitly supplied real Codex installation.
// Substitute the human response, not the capability probe or the grant file.
test('explicit grant survives restart, fences grants by target and environment, and rechecks revocation',
  { skip: !executable && 'set SSH_MCP_TEST_CODEX_CLI to a trusted absolute Codex executable' }, async t => {
  const { setup, created: { profilePath }, input, home, codexHome, sshConfigFile } = await fixture(t);
  const { enableCodexWake, resolveCodexWakeTarget } = await import('../build/services/codex-wake.js');
  const args = ['--profile', profilePath];
  const config = await loadWorkspaceConfig(profilePath);
  const origin = await taskOriginFor(config, 'codex', codexHome);
  const lookup = () => resolveCodexWakeTarget(config, origin, thread);
  const approve = async (notice, challenge) => {
    for (const word of ['用户角色', '额度', '延迟', '撤回', '实验', '摘要', '同页', '正文']) assert.ok(notice.includes(word), word);
    assert.doesNotMatch(notice, /secret-marker/);
    return challenge;
  };
  assert.equal(await lookup(), undefined);
  assert.equal((await enableCodexWake(profilePath, executable, async () => 'yes')).enabled, false);
  assert.equal(await lookup(), undefined);
  const enable = async () => assert.equal((await enableCodexWake(profilePath, executable, approve)).enabled, true);
  await enable();
  const first = await lookup();
  assert.equal(first.executable, await realpath(executable));
  assert.equal(first.codexHome, codexHome);
  assert.ok(first.targetId);
  assert.equal(run('status', ...args).enabled, true);
  const refused = await enableCodexWake(profilePath, executable, async () => 'no');
  assert.equal(refused.reason, 'DECLINED');
  assert.equal(refused.enabled, true, 'declining a replacement grant does not disable an existing grant');
  assert.equal((await lookup()).targetId, first.targetId);
  const { codexWake } = await setup({ action: 'inspect' });
  assert.equal(codexWake.enabled, true);
  assert.doesNotMatch(JSON.stringify(codexWake), /secret-marker|private-home|targetId|connections\.json/);
  for (const invalid of [undefined, { ...origin, host: 'zcode' }, { ...origin, bindingKey: 'a'.repeat(64) }]) {
    assert.equal(await resolveCodexWakeTarget(config, invalid, thread), undefined);
  }
  assert.equal(await resolveCodexWakeTarget(config, origin, 'not-a-thread'), undefined);
  const other = join(home, 'other');
  await mkdir(other);
  process.env.CODEX_HOME = other;
  assert.equal(await lookup(), undefined);
  assert.equal(run('status', ...args).enabled, false);
  run('disable', ...args);
  process.env.CODEX_HOME = codexHome;
  assert.equal((await lookup()).targetId, first.targetId);
  const second = await setup({ ...input, bindingName: 'two', workspaceId: 'two' });
  assert.equal(second.codexWake.enabled, false);
  const off = run('disable', ...args);
  assert.equal(off.exit, 0);
  assert.match(off.instructions, /撤回/);
  assert.equal(await lookup(), undefined);
  await enable();
  const next = await lookup();
  assert.notEqual(first.targetId, next.targetId);
  const revision = (await setup({ action: 'inspect' })).revision;
  assert.equal((await setup({ action: 'remove', revision })).status, 'removed');
  assert.equal((await setup(input)).codexWake.enabled, false);
  assert.equal(await lookup(), undefined);
  await enable();
  assert.notEqual((await lookup()).targetId, next.targetId);
  const update = await setup({ action: 'update', sessionStart: { enabled: true }, revision: (await setup({ action: 'inspect' })).revision });
  assert.equal(update.codexWake.enabled, false);
  assert.match(update.codexWake.instructions, /重新授权/);
  assert.equal(await lookup(), undefined);
  await enable();
  await writeFile(sshConfigFile, (await readFile(sshConfigFile, 'utf8')).replace('127.0.0.1', '127.0.0.2'));
  assert.equal(await lookup(), undefined);
  assert.equal((await setup({ action: 'inspect' })).codexWake.enabled, false);
  assert.deepEqual(await readdir(codexHome), []);
});

test('invalid CLI and project settings never grant permission or change hook trust', async t => {
  const { created: { profilePath }, codexHome } = await fixture(t);
  const { enableCodexWake, codexWakeStatus } = await import('../build/services/codex-wake.js');
  const profile = JSON.parse(await readFile(profilePath, 'utf8'));
  const trust = join(codexHome, 'config.toml');
  await writeFile(trust, '# unchanged');
  let prompts = 0;
  const prompt = async () => { prompts++; return ''; };
  for (const path of [process.execPath, 'codex', join(codexHome, 'unknown', 'codex.exe')]) {
    assert.equal((await enableCodexWake(profilePath, path, prompt)).enabled, false);
  }
  for (const patch of [{ codexWake: true }, { codexIntegration: 'project' }]) {
    await writeFile(profilePath, JSON.stringify({ ...profile, ...patch }));
    assert.equal((await codexWakeStatus(profilePath)).enabled, false);
    if (executable) assert.equal((await enableCodexWake(profilePath, executable, prompt)).enabled, false);
  }
  assert.equal(prompts, 0);
  assert.equal(await readFile(trust, 'utf8'), '# unchanged');
});
