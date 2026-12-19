import { it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { loadWorkspaceConfig, identityStateDirectory } from '../build/config/workspace.js';
import { getWaitServiceStatus } from '../build/services/wait-service-admin.js';
import { runUserPromptSubmitInput } from '../build/cli/plugin-hook.js';
import { taskOriginFor } from '../build/services/task-origin.js';
import { TaskService } from '../build/services/task-service.js';
import {
  countServiceHosts,
  exists,
  homeEnv,
  makeRoot,
  parseHookOutput,
  removeRoot,
  runHook,
  stopService,
  waitNoServiceHosts,
  waitUntil,
  writeProfile,
  writeSshConfig,
} from './fixtures/plugin-hooks.mjs';

async function withRoot(name, run) {
  const root = await makeRoot(`plugin-hook-transfer-${name}-`);
  const { env, home, stateDir } = homeEnv(root);
  try {
    await run({ root, env, home, stateDir });
  } finally {
    await stopService(stateDir);
    await removeRoot(root);
  }
}

function stopInput(cwd, sessionId = 'session-own', extra = {}) {
  return {
    hook_event_name: 'Stop',
    stop_hook_active: false,
    last_assistant_message: 'done',
    session_id: sessionId,
    cwd,
    ...extra,
  };
}

function promptInput(cwd, sessionId = 'session-own', extra = {}) {
  return {
    hook_event_name: 'UserPromptSubmit',
    session_id: sessionId,
    cwd,
    prompt: 'continue the work',
    ...extra,
  };
}

const DEFAULT_CHUNK = 64 * 1024;

async function seedPendingTransfer(profilePath, options = {}) {
  const config = await loadWorkspaceConfig(profilePath);
  const transferId = options.transferId ?? 'a'.repeat(32);
  const directory = join(identityStateDirectory(config.localStateDir, config.identity), 'transfers', transferId);
  await mkdir(directory, { recursive: true });
  const createdAt = options.createdAt ?? new Date().toISOString();
  await writeFile(join(directory, 'record.json'), JSON.stringify({
    schemaVersion: options.origin ? 2 : 1,
    origin: options.origin,
    transferId,
    workspaceId: config.workspaceId,
    sessionId: options.sessionId ?? 'session-own',
    direction: options.direction ?? 'download',
    localPath: options.localPath ?? `download-${transferId}.bin`,
    remotePath: options.remotePath ?? '/work/source.bin',
    totalBytes: options.totalBytes ?? 131072,
    totalBytesKnown: true,
    totalSha256: 'f'.repeat(64),
    chunkSize: DEFAULT_CHUNK,
    overwrite: false,
    create: false,
    expectedVersion: null,
    background: options.background ?? false,
    state: options.state ?? 'transferring',
    confirmedOffset: options.confirmedOffset ?? 4096,
    createdAt,
  }));
  return { transferId, directory };
}

function quietStop(run, label = 'stop') {
  assert.equal(run.status, 0, `${label}: ${run.stdout}\n${run.stderr}`);
  const output = parseHookOutput(run, label);
  assert.equal(output.decision, undefined);
  assert.notEqual(output.continue, false);
}

it('dual transfer recovery: ZCode repairs only its own scoped registration on a mixed binding', async () => {
  await withRoot('mixed', async ({ root, env, stateDir }) => {
    await writeSshConfig(root);
    const profile = await writeProfile(root, '.ssh-mcp-workspace.json', { clients: ['zcode', 'codex'], codexIntegration: 'plugin' });
    const config = await loadWorkspaceConfig(profile);
    const origin = await taskOriginFor(config, 'zcode');
    const own = await seedPendingTransfer(profile, { origin });
    const other = await seedPendingTransfer(profile, { transferId: 'b'.repeat(32), origin: await taskOriginFor(config, 'codex', root) });
    const legacy = await seedPendingTransfer(profile, { transferId: 'c'.repeat(32) });
    const output = await runUserPromptSubmitInput(promptInput(root), {
      env, ensureService: async () => ({ running: false }), getServiceStatus: async () => ({ running: false }),
    });
    const context = output.hookSpecificOutput.additionalContext;
    assert.ok(context.includes(own.transferId));
    const path = row => join(stateDir, 'transfers', row.transferId + '.json');
    assert.deepEqual(JSON.parse(await readFile(path(own), 'utf8')).origin, origin);
    for (const row of [other, legacy]) {
      assert.ok(!context.includes(row.transferId));
      assert.equal(await exists(path(row)), false);
    }
  });
});

it('Codex prompt restores scoped transfers across bindings within the same global task and transfer budget', async () => {
  await withRoot('codex', async ({ root, env, stateDir }) => {
    await writeSshConfig(root);
    env.CODEX_HOME = root;
    for (const name of ['a', 'b']) {
      const path = await writeProfile(root, '.ssh-mcp-workspace.' + name + '.json', {
        workspaceId: 'ws-' + name, clients: ['codex', 'zcode'], codexIntegration: 'plugin',
      });
      const config = await loadWorkspaceConfig(path);
      const origin = await taskOriginFor(config, 'codex', root);
      await seedPendingTransfer(path, { transferId: 'f'.repeat(31) + name, origin: await taskOriginFor(config, 'zcode') });
      await seedPendingTransfer(path, { transferId: 'e'.repeat(31) + name });
      for (let i = 0; i < 6; i++) await seedPendingTransfer(path, { transferId: name.repeat(31) + i, origin });
      if (name === 'b') {
        const tasks = new TaskService({ call: async () => ({ jobId: 'own-job' }) }, config.localStateDir, config.identity);
        await tasks.start({ origin, sessionId: 'session-own', command: 'echo hello', cwd: '/work' });
      }
    }
    const output = await runUserPromptSubmitInput(promptInput(root), {
      host: 'codex', env, ensureService: async () => ({ running: false }), getServiceStatus: async () => ({ running: false }),
    });
    const text = output.hookSpecificOutput.additionalContext;
    assert.match(text, /own-job/);
    assert.equal(text.match(/"transferId":/g)?.length, 9);
    assert.match(text, /其余 3 个传输.*remote_transfer_pending/);
    assert.ok(Buffer.byteLength(text) <= 8192);
    for (const name of ['a', 'b']) {
      assert.ok(text.includes(name.repeat(31)));
      const file = id => join(stateDir, 'transfers', id + '.json');
      assert.equal(JSON.parse(await readFile(file(name.repeat(31) + '5'))).origin.host, 'codex');
      for (const foreign of ['e', 'f']) assert.equal(await exists(file(foreign.repeat(31) + name)), false);
    }
  });
});

it('Stop ensures the shared service for a pending transfer and writes its durable registration offline', async () => {
  await withRoot('stop', async ({ root, env, home, stateDir }) => {
    await writeSshConfig(root);
    const profile = await writeProfile(root);
    const { transferId } = await seedPendingTransfer(profile, {
      state: 'transferring', confirmedOffset: 4096,
    });
    const run = runHook('stop', { input: stopInput(root), env, timeoutMs: 15000 });
    quietStop(run, 'transfer stop');
    assert.ok(run.elapsedMs < 12000, `Stop hook took ${run.elapsedMs}ms`);
    await waitUntil(() => exists(join(stateDir, 'service.json')), 4000);
    const status = await getWaitServiceStatus({ stateDir });
    assert.equal(status.running, true);
    const registration = JSON.parse(await readFile(join(stateDir, 'transfers', `${transferId}.json`), 'utf8'));
    assert.equal(registration.transferId, transferId);
    assert.equal(registration.workspaceId, 'ws-main');
    assert.equal(registration.sessionId, 'session-own');
    assert.equal(registration.direction, 'download');
    assert.equal(registration.profilePath, profile);
    assert.equal(countServiceHosts(stateDir), 1);
    await stopService(stateDir);
    await waitNoServiceHosts(stateDir, 4000);
    assert.equal(await exists(join(home, '.ssh-mcp-agent')), true);
  });
});

it('Stop ignores transfers belonging to another session and creates no service state', async () => {
  await withRoot('stop-isolation', async ({ root, env, home, stateDir }) => {
    await writeSshConfig(root);
    const profile = await writeProfile(root);
    await seedPendingTransfer(profile, { transferId: 'b'.repeat(32), sessionId: 'session-other' });
    const run = runHook('stop', { input: stopInput(root, 'session-own'), env });
    quietStop(run, 'isolated stop');
    assert.ok(run.elapsedMs < 4000, `idle transfer Stop should stay fast (${run.elapsedMs}ms)`);
    assert.equal(await exists(join(stateDir, 'service.json')), false);
    assert.equal(await exists(join(home, '.ssh-mcp-agent')), false);
    assert.equal(countServiceHosts(stateDir), 0);
  });
});

it('UserPromptSubmit lists offline pending transfers, ensures the service and writes registrations', async () => {
  await withRoot('prompt', async ({ root, env, stateDir }) => {
    await writeSshConfig(root);
    const profile = await writeProfile(root, '.ssh-mcp-workspace.json', { workspaceId: 'ws-transfer-hook' });
    const ownId = 'c'.repeat(32);
    await seedPendingTransfer(profile, {
      transferId: ownId, sessionId: 'session-own', direction: 'upload',
      remotePath: '/work/target.bin', localPath: join(root, 'upload-source.bin'),
      state: 'transferring', confirmedOffset: 65536, totalBytes: 262144, background: false,
    });
    await seedPendingTransfer(profile, {
      transferId: 'd'.repeat(32), sessionId: 'session-other', direction: 'download',
      remotePath: '/work/other-secret.bin',
    });
    const run = runHook('user-prompt-submit', { input: promptInput(root), env, timeoutMs: 20000 });
    assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
    const output = parseHookOutput(run, 'prompt');
    const context = output.hookSpecificOutput.additionalContext;
    assert.ok(Buffer.byteLength(context, 'utf8') <= 8192, 'context stays within 8 KiB');
    assert.ok(run.elapsedMs < 12000, `prompt hook reached ensure quickly (${run.elapsedMs}ms)`);
    assert.ok(context.includes(ownId));
    assert.ok(context.includes('待处理大文件传输（1 个，均未确认）'));
    assert.ok(context.includes('"direction":"upload"'));
    assert.ok(context.includes('"totalBytes":262144'));
    assert.ok(context.includes('"path":"/work/target.bin"'));
    assert.ok(context.includes(JSON.stringify(join(root, 'upload-source.bin')).slice(1, -1)));
    assert.ok(context.includes('ssh-mcp-job transfer wait --transfer-id'));
    assert.ok(context.includes('remote_upload/remote_download action=resume'));
    assert.ok(context.includes('action=ack'));
    assert.ok(!context.includes('d'.repeat(32)), 'other session transfer is hidden');
    assert.ok(!context.includes('/work/other-secret.bin'));
    assert.match(context, /共享等待服务：运行中/);
    await waitUntil(() => exists(join(stateDir, 'service.json')), 4000);
    const registration = JSON.parse(await readFile(join(stateDir, 'transfers', `${ownId}.json`), 'utf8'));
    assert.equal(registration.transferId, ownId);
    assert.equal(registration.sessionId, 'session-own');
    assert.equal(registration.direction, 'upload');
    assert.equal(await exists(join(stateDir, 'transfers', `${'d'.repeat(32)}.json`)), false);
    await stopService(stateDir);
    await waitNoServiceHosts(stateDir, 4000);
  });
});

it('bounds many pending transfers in the recovery prompt and points at transfer pending/prompt lists', async () => {
  await withRoot('many', async ({ root, env, stateDir }) => {
    await writeSshConfig(root);
    const profile = await writeProfile(root);
    for (let i = 0; i < 25; i++) {
      const id = createHashId(i);
      await seedPendingTransfer(profile, {
        transferId: id, sessionId: 'session-own', direction: i % 2 ? 'upload' : 'download',
        createdAt: new Date(Date.UTC(2026, 11, 15, 0, 0, i)).toISOString(),
      });
    }
    const run = runHook('user-prompt-submit', { input: promptInput(root), env, timeoutMs: 20000 });
    assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
    const context = parseHookOutput(run, 'many transfers').hookSpecificOutput.additionalContext;
    assert.ok(Buffer.byteLength(context, 'utf8') <= 8192);
    assert.match(context, /待处理大文件传输（25 个/);
    assert.match(context, /其余 15 个传输未展开/);
    assert.match(context, /还有更多.*remote_transfer_pending/);
    const listed = context.match(/"transferId":"[a-f0-9]{32}"/g) ?? [];
    assert.ok(listed.length === 10, `listed ${listed.length} transfers`);
    await stopService(stateDir);
    await waitNoServiceHosts(stateDir, 4000);
  });
});

function createHashId(index) {
  return index.toString(16).padStart(32, 'a');
}
