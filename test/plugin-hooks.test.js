import { it } from 'node:test';
import assert from 'node:assert/strict';
import { access, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { getCompletionEvent } from '../build/services/wait-service-events.js';
import { getWaitServiceStatus, ensureWaitService } from '../build/services/wait-service-admin.js';
import {
  countServiceHosts,
  exists,
  homeEnv,
  isAlive,
  makeRoot,
  offlineTask,
  parseHookOutput,
  removeRoot,
  runHook,
  stopService,
  waitNoServiceHosts,
  waitUntil,
  writeEvent,
  writeInbox,
  writeProfile,
  writeSshConfig,
} from './fixtures/plugin-hooks.mjs';

async function withRoot(name, run) {
  const root = await makeRoot(`plugin-hooks-${name}-`);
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

function assertQuietNonBlocking(run, label = 'stop') {
  assert.equal(run.status, 0, `${label}: ${run.stdout}\n${run.stderr}`);
  const text = run.stdout.trim();
  assert.ok(text === '' || text === '{}', `${label}: unexpected stdout ${JSON.stringify(run.stdout)}`);
  const output = parseHookOutput(run, label);
  assert.equal(output.decision, undefined, `${label}: Stop must never emit a blocking decision`);
  assert.notEqual(output.continue, false, `${label}: Stop must not stop the continuation control`);
  return output;
}

it('a warmed ZCode hook can skip discovery only after a real pin and a live service handshake', async () => {
  await withRoot('pre-warmed', async ({ root, env, stateDir }) => {
    const { runPreToolUseInput } = await import('../build/cli/plugin-hook.js');
    await writeSshConfig(root);
    await writeProfile(root);
    await ensureWaitService({ env, stateDir });
    const event = { cwd: root, session_id: 'own', hook_event_name: 'PreToolUse',
      tool_name: 'mcp__plugin_ssh-mcp-server_ssh-mcp-workspace__remote_bash', tool_input: { command: 'true', intent: 'test' } };
    let ensures = 0;
    const invoke = () => runPreToolUseInput(event, { env, ensureService: async () => { ensures++; } });
    await invoke();
    assert.equal(ensures, 1, 'a running service is not authority to establish a new project pin');
    await invoke();
    assert.equal(ensures, 1, 'a warm pinned call should not load the cold path');
    await stopService(stateDir);
    await invoke();
    assert.equal(ensures, 2, 'a stopped service needs the full discovery and ensure path');
  });
});

it('PreToolUse warms only this plugin command for a valid unambiguous project and never dispatches SSH', async () => {
  await withRoot('preflight', async ({ root, env, stateDir }) => {
    const event = { cwd: root, session_id: 'own', hook_event_name: 'PreToolUse',
      tool_name: 'mcp__plugin_ssh-mcp-server_ssh-mcp-workspace__remote_bash', tool_input: { command: 'do-not-echo', intent: 'test' } };
    function run(input) {
      const reply = runHook('pre-tool-use', { input, env, timeoutMs: 5000 });
      assertQuietNonBlocking(reply, 'PreToolUse');
      assert.doesNotMatch(reply.stderr, /do-not-echo/);
    }
    run(event);
    await writeSshConfig(root);
    await writeProfile(root, '.ssh-mcp-workspace.a.json', { workspaceId: 'one' });
    for (const patch of [
      { tool_name: 'remote_bash' }, { tool_name: 'mcp__ssh_mcp_workspace__remote_bash' },
      { tool_name: event.tool_name + '_other' }, { tool_name: event.tool_name.replace('bash', 'read') },
      { session_id: '' }, { tool_input: null }, { tool_input: { ...event.tool_input, binding: 'missing' } },
      { hook_event_name: 'PostToolUse' },
    ]) run({ ...event, ...patch });
    await writeProfile(root, '.ssh-mcp-workspace.b.json', { workspaceId: 'two' });
    run(event);
    assert.equal((await getWaitServiceStatus({ stateDir })).running, false);
    const selected = { ...event.tool_input, binding: 'one' };
    run({ ...event, tool_input: selected });
    const first = await getWaitServiceStatus({ stateDir });
    assert.equal(first.running, true);
    assert.equal(first.service.observedTasks, 0);
    assert.equal(await exists(join(root, 'state')), false, 'no job or transfer state');
    run({ cwd: root, sessionId: 'own', hookEventName: 'PreToolUse', toolName: event.tool_name, toolInput: selected });
    assert.equal((await getWaitServiceStatus({ stateDir })).service.serviceId, first.service.serviceId);
    await stopService(stateDir);
    run({ cwd: root, sessionId: 'own', hookEventName: 'PreToolUse', toolName: event.tool_name, toolInput: selected });
    assert.equal((await getWaitServiceStatus({ stateDir })).running, true);
  });
});

it('exits quickly without creating service state when there is no pending work', async () => {
  await withRoot('stop-idle', async ({ root, env, home, stateDir }) => {
    await writeSshConfig(root);
    await writeProfile(root);
    const run = runHook('stop', { input: stopInput(root), env });
    assertQuietNonBlocking(run);
    assert.ok(run.elapsedMs < 4000, `idle Stop hook should return quickly (${run.elapsedMs}ms)`);
    assert.equal(await exists(join(home, '.ssh-mcp-agent')), false, 'idle Stop must not create the service state directory');
    assert.equal(countServiceHosts(stateDir), 0);
    await assert.rejects(access(join(root, '.zcode')), { code: 'ENOENT' });
    await assert.rejects(access(join(root, '.codex')), { code: 'ENOENT' });
  });
});

it('safely exits 0 for invalid input, non-Stop events, missing bindings and invalid binding files', async () => {
  await withRoot('stop-invalid', async ({ root, env, home, stateDir }) => {
    await writeSshConfig(root);
    const cases = [
      ['broken JSON', { rawInput: '{broken' }],
      ['empty input', { rawInput: '' }],
      ['oversized input', { rawInput: 'x'.repeat(1048577) }],
      ['wrong event', { input: stopInput(root, 'session-own', { hook_event_name: 'UserPromptSubmit' }) }],
      ['relative cwd', { input: { ...stopInput(root), cwd: 'relative/path' } }],
      ['missing cwd', { input: { hook_event_name: 'Stop', session_id: 'session-own' } }],
      ['missing session', { input: { hook_event_name: 'Stop', cwd: root } }],
      ['no binding', { input: stopInput(root) }],
    ];
    for (const [label, args] of cases) {
      const run = runHook('stop', { ...args, env });
      assertQuietNonBlocking(run, label);
    }
    await assert.rejects(access(join(home, '.ssh-mcp-agent')), { code: 'ENOENT' });

    await writeFile(join(root, '.ssh-mcp-workspace.alpha.json'), JSON.stringify({
      workspaceId: 'ws-alpha', bindingName: 'wrong-name', connectionName: 'conn',
      sshConfigFile: './ssh.json', remoteRoot: '/work', remoteStateDir: '/state', localStateDir: './state',
    }));
    await writeFile(join(root, '.ssh-mcp-workspace.broken.json'), '{bad json');
    const invalid = runHook('stop', { input: stopInput(root), env });
    assertQuietNonBlocking(invalid, 'invalid bindings');
    assert.equal(await exists(join(home, '.ssh-mcp-agent')), false);
    assert.equal(countServiceHosts(stateDir), 0);
  });
});

it('ensures one detached service for local pending work, supports camelCase, ignores stop_hook_active and stays idempotent', async () => {
  await withRoot('stop-task', async ({ root, env, stateDir }) => {
    await writeSshConfig(root);
    const profile = await writeProfile(root, '.ssh-mcp-workspace.alpha.json', { workspaceId: 'ws-alpha' });
    const { jobId } = await offlineTask(profile, { sessionId: 'session-own', command: 'npm run build' });
    await writeInbox(stateDir, profile, { jobId });
    const input = {
      hook_event_name: 'Stop',
      hookEventName: 'NotStop',
      session_id: 'session-own',
      sessionId: 'session-other',
      stop_hook_active: true,
      cwd: root,
      last_assistant_message: 'done',
    };
    const first = runHook('stop', { input, env });
    assertQuietNonBlocking(first, 'first stop');
    assert.ok(first.elapsedMs < 12000, `first ensure took ${first.elapsedMs}ms`);
    const registryPath = join(stateDir, 'service.json');
    await waitUntil(() => exists(registryPath), 3000);
    const registry = JSON.parse(await readFile(registryPath, 'utf8'));
    assert.ok(isAlive(registry.pid), 'detached service stays alive after the hook exits');
    const status = await getWaitServiceStatus({ stateDir });
    assert.equal(status.running, true);
    assert.equal(status.service.serviceId, registry.serviceId);

    const second = runHook('stop', { input, env });
    assertQuietNonBlocking(second, 'second stop');
    assert.ok(second.elapsedMs < 8000, `second ensure took ${second.elapsedMs}ms`);
    const registryAfter = JSON.parse(await readFile(registryPath, 'utf8'));
    assert.equal(registryAfter.serviceId, registry.serviceId);
    assert.equal(registryAfter.pid, registry.pid);
    assert.equal(countServiceHosts(stateDir), 1, 'repeated Stop hooks keep one service process');
    await assert.rejects(access(join(root, '.zcode')), { code: 'ENOENT' });

    await stopService(stateDir);
    await waitNoServiceHosts(stateDir, 4000);
    assert.equal(countServiceHosts(stateDir), 0, 'no service host process may remain after cleanup');
  });
});

it('accepts camelCase Stop fields when snake_case fields are absent', async () => {
  await withRoot('stop-camel', async ({ root, env, stateDir }) => {
    await writeSshConfig(root);
    const profile = await writeProfile(root);
    const { jobId } = await offlineTask(profile, { sessionId: 'session-own' });
    await writeInbox(stateDir, profile, { jobId });
    const run = runHook('stop', {
      input: { hookEventName: 'Stop', sessionId: 'session-own', cwd: root, stop_hook_active: true },
      env,
    });
    assertQuietNonBlocking(run, 'camelCase stop');
    await waitUntil(() => exists(join(stateDir, 'service.json')), 3000);
    const status = await getWaitServiceStatus({ stateDir });
    assert.equal(status.running, true);
    await stopService(stateDir);
    await waitNoServiceHosts(stateDir, 4000);
  });
});

it('ensures service for a matching unfinished inbox registration', async () => {
  await withRoot('stop-inbox', async ({ root, env, stateDir }) => {
    await writeSshConfig(root);
    const profile = await writeProfile(root, '.ssh-mcp-workspace.alpha.json', { workspaceId: 'ws-alpha' });
    await writeInbox(stateDir, profile, { sessionId: 'session-own', jobId: 'job-inbox-own', intent: 'inbox build' });
    const run = runHook('stop', { input: stopInput(root), env });
    assertQuietNonBlocking(run, 'inbox stop');
    await waitUntil(() => exists(join(stateDir, 'service.json')), 3000);
    const status = await getWaitServiceStatus({ stateDir });
    assert.equal(status.running, true);
    await stopService(stateDir);
    await waitNoServiceHosts(stateDir, 4000);
  });
});

it('ensures service for unconfirmed completion events in the ledger', async () => {
  await withRoot('stop-events', async ({ root, env, stateDir }) => {
    await writeSshConfig(root);
    const profile = await writeProfile(root);
    await writeEvent(stateDir, profile, { sessionId: 'session-own', jobId: 'job-event-pending', intent: 'pending tests' });
    await writeEvent(stateDir, profile, {
      sessionId: 'session-own', jobId: 'job-event-deferred', intent: 'deferred tests',
      delivery: { status: 'deferred', attempts: 2 },
    });
    const run = runHook('stop', { input: stopInput(root), env });
    assertQuietNonBlocking(run, 'event stop');
    await waitUntil(() => exists(join(stateDir, 'service.json')), 3000);
    const status = await getWaitServiceStatus({ stateDir });
    assert.equal(status.running, true);
    await stopService(stateDir);
    await waitNoServiceHosts(stateDir, 4000);
  });
});

it('does not infer wake progress from unrelated Stop hooks', async () => {
  await withRoot('stop-signal', async ({ root, env, stateDir }) => {
    await writeSshConfig(root);
    const profile = await writeProfile(root, 'not-a-binding.json');
    const at = new Date().toISOString();
    const event = await writeEvent(stateDir, profile, {
      delivery: { status: 'delivered', attempts: 1, deliveredAt: at, queuedAt: at },
    });
    const read = async () => (await getCompletionEvent(event.eventId, { stateDir })).delivery;
    const stop = id => assertQuietNonBlocking(runHook('stop', { input: stopInput(root, id), env }));
    stop('session-own');
    assert.equal((await getWaitServiceStatus({ stateDir })).running, false);
    await ensureWaitService({ stateDir });
    stop('session-other');
    assert.equal((await read()).startedAt, undefined);
    stop('session-own');
    assert.equal((await read()).startedAt, undefined);
    assert.equal((await read()).consumedAt, undefined);
    stop('session-own');
    assert.equal((await read()).consumedAt, undefined);
  });
});

it('ignores work belonging to other sessions or bindings, and confirmed events', async () => {
  await withRoot('stop-isolation', async ({ root, env, stateDir }) => {
    await writeSshConfig(root);
    const alpha = await writeProfile(root, '.ssh-mcp-workspace.alpha.json', { workspaceId: 'ws-alpha', localStateDir: './state-alpha' });
    const beta = await writeProfile(root, '.ssh-mcp-workspace.beta.json', { workspaceId: 'ws-beta', localStateDir: './state-beta' });
    await offlineTask(alpha, { sessionId: 'session-other', command: 'other build' });
    await writeInbox(stateDir, beta, { sessionId: 'session-other', jobId: 'job-inbox-other' });
    await writeEvent(stateDir, beta, { sessionId: 'session-other', jobId: 'job-event-other' });
    await writeEvent(stateDir, alpha, {
      sessionId: 'session-own', jobId: 'job-event-confirmed', state: 'exited', exitCode: 0,
      delivery: { status: 'confirmed', attempts: 1 },
    });
    const run = runHook('stop', { input: stopInput(root, 'session-own'), env });
    assertQuietNonBlocking(run, 'isolation stop');
    assert.ok(run.elapsedMs < 4000, `offline work check stays fast (${run.elapsedMs}ms)`);
    assert.equal(await exists(join(stateDir, 'service.json')), false, 'unrelated work must not start the service');
    assert.equal(await exists(join(stateDir, 'token')), false);
    assert.equal(countServiceHosts(stateDir), 0);
  });
});

it('safely exits 0 when service state cannot be read', async () => {
  await withRoot('stop-unusable', async ({ root, env }) => {
    await writeSshConfig(root);
    const profile = await writeProfile(root);
    await offlineTask(profile, { sessionId: 'session-own' });
    const badState = join(root, 'not-a-directory');
    await writeFile(badState, 'file');
    const run = runHook('stop', {
      input: stopInput(root),
      env: { ...env, SSH_MCP_SERVICE_STATE_DIR: badState },
    });
    assertQuietNonBlocking(run, 'unusable state');
  });
});
