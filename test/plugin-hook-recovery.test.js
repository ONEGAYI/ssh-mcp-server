import { it } from 'node:test';
import assert from 'node:assert/strict';
import { access, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { loadWorkspaceConfig, identityStateDirectory } from '../build/config/workspace.js';
import { connectWaitService } from '../build/services/wait-service-client.js';
import { getCompletionEvent } from '../build/services/wait-service-events.js';
import { getWaitServiceStatus } from '../build/services/wait-service-admin.js';
import {
  countServiceHosts,
  exists,
  homeEnv,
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

const MAX_CONTEXT_BYTES = 8192;

async function withRoot(name, run) {
  const root = await makeRoot(`plugin-hook-recovery-${name}-`);
  const { env, home, stateDir } = homeEnv(root);
  try {
    await run({ root, env, home, stateDir });
  } finally {
    await stopService(stateDir);
    await removeRoot(root);
  }
}

function promptInput(cwd, sessionId = 'session-own', extra = {}) {
  return {
    hook_event_name: 'UserPromptSubmit',
    session_id: sessionId,
    cwd,
    prompt: 'continue the task',
    ...extra,
  };
}

function assertPromptOutput(run, label = 'user-prompt-submit') {
  assert.equal(run.status, 0, `${label}: ${run.stdout}\n${run.stderr}`);
  assert.ok(run.stdout.endsWith('\n'), `${label}: output is newline terminated`);
  const output = parseHookOutput(run, label);
  assert.equal(output.hookSpecificOutput.hookEventName, 'UserPromptSubmit');
  assert.equal(typeof output.hookSpecificOutput.additionalContext, 'string');
  assert.ok(output.hookSpecificOutput.additionalContext.length > 0);
  return output.hookSpecificOutput.additionalContext;
}

it('returns {} for invalid input, missing bindings and invalid-only binding files without creating state', async () => {
  await withRoot('invalid', async ({ root, env, home, stateDir }) => {
    await writeSshConfig(root);
    const runs = [
      ['broken JSON', { rawInput: '{broken' }],
      ['empty input', { rawInput: '' }],
      ['oversized input', { rawInput: 'x'.repeat(1048577) }],
      ['wrong event', { input: promptInput(root, 'session-own', { hook_event_name: 'Stop' }) }],
      ['missing session', { input: { hook_event_name: 'UserPromptSubmit', cwd: root } }],
      ['relative cwd', { input: promptInput('relative/path') }],
      ['no binding', { input: promptInput(root) }],
    ];
    for (const [label, args] of runs) {
      const run = runHook('user-prompt-submit', { ...args, env });
      const output = parseHookOutput(run, label);
      assert.deepEqual(output, {}, `${label} must return an empty object`);
      assert.ok(run.stdout.trim() === '{}', `${label}: expected {}, got ${run.stdout}`);
    }
    await writeFile(join(root, '.ssh-mcp-workspace.broken.json'), '{bad json');
    const invalidOnly = runHook('user-prompt-submit', { input: promptInput(root), env });
    const output = parseHookOutput(invalidOnly, 'invalid-only bindings');
    assert.deepEqual(output, {});
    assert.equal(await exists(join(home, '.ssh-mcp-agent')), false);
    assert.equal(countServiceHosts(stateDir), 0);
  });
});

it('injects session, binding and new plugin workflow guidance without starting the service when there is no work', async () => {
  await withRoot('idle', async ({ root, env, home, stateDir }) => {
    await writeSshConfig(root);
    const profile = await writeProfile(root, '.ssh-mcp-workspace.json', { workspaceId: 'ws-idle' });
    const run = runHook('user-prompt-submit', { input: promptInput(root), env });
    const context = assertPromptOutput(run);
    assert.equal(run.stdout.trim().split('\n').length, 1, 'stdout is one-line JSON');
    assert.ok(run.elapsedMs < 4000, `offline prompt hook stays fast (${run.elapsedMs}ms)`);
    assert.ok(context.includes('session-own'), 'real session id is present');
    assert.ok(context.includes('ws-idle'));
    assert.ok(context.includes('"connectionName":"conn"'));
    assert.ok(context.includes('"remoteRoot":"/work"'));
    assert.ok(context.includes('"profilePath":'));
    assert.ok(context.includes(JSON.stringify(profile).slice(1, -1)), 'binding summary contains the profile path');
    for (const token of [
      'remote_bash', 'remote_wait', '最多 10 秒', 'remote_output', 'remote_status',
      'remote_ack', 'jobIds', 'remote_pending', 'remote_bindings', 'binding',
      'remote_service', 'ssh-mcp-job service status/list',
    ]) {
      assert.ok(context.includes(token), `guidance must mention ${token}`);
    }
    assert.doesNotMatch(context, /run_in_background|原生后台 Shell|ssh-mcp-job run/i);
    assert.match(context, /共享等待服务：未运行/);
    assert.match(context, /当前没有未确认任务、未完成观察登记或待恢复完成事件/);
    assert.equal(await exists(join(home, '.ssh-mcp-agent')), false, 'no work must not create service state');
    assert.equal(countServiceHosts(stateDir), 0);
    await assert.rejects(access(join(root, '.zcode')), { code: 'ENOENT' });
  });
});

it('does not tell the model there is no work when the prompt ledger scan is incomplete', async () => {
  await withRoot('incomplete', async ({ root, env, stateDir }) => {
    await writeSshConfig(root);
    const profile = await writeProfile(root);
    const event = await writeEvent(stateDir, profile);
    await writeFile(join(stateDir, 'events', event.eventId + '.json'), '{bad');
    const context = assertPromptOutput(runHook('user-prompt-submit', { input: promptInput(root), env }));
    assert.doesNotMatch(context, /当前没有未确认任务|当前没有待处理工作/);
    assert.match(context, /不可据此认定没有未完成任务/);
  });
});

it('reads offline without SSH even when the binding points at a live but unresponsive SSH server', async () => {
  const root = await makeRoot('plugin-hook-recovery-offline-');
  const { env, home, stateDir } = homeEnv(root);
  const sockets = [];
  const server = createServer(socket => {
    sockets.push(socket);
    socket.on('error', () => {});
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    await writeSshConfig(root, {
      conn: { host: '127.0.0.1', port: server.address().port, username: 'tester', password: 'fixture-only' },
    });
    await writeProfile(root);
    const run = runHook('user-prompt-submit', { input: promptInput(root), env });
    assertPromptOutput(run, 'offline prompt');
    assert.ok(run.elapsedMs < 4000, `hook must not wait on SSH (${run.elapsedMs}ms)`);
    assert.equal(sockets.length, 0, 'no SSH connection is attempted by the prompt hook');
    assert.equal(await exists(join(home, '.ssh-mcp-agent')), false);
    assert.equal(countServiceHosts(stateDir), 0);
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => server.close(resolve));
    await stopService(stateDir);
    await removeRoot(root);
  }
});

it('reports an already-running service read-only without ensuring when there is no work', async () => {
  await withRoot('running-readonly', async ({ root, home, env }) => {
    const { runUserPromptSubmitInput } = await import('../build/cli/plugin-hook.js');
    await writeSshConfig(root);
    await writeProfile(root);
    const calls = [];
    let ensured = 0;
    const output = await runUserPromptSubmitInput(promptInput(root), {
      env, getServiceStatus: async options => {
        calls.push(options);
        return {
          running: true,
          staleRegistry: false,
          service: {
            serviceId: 'svc-existing', pid: 4321, buildVersion: '9.9.9',
            observedTasks: 0, activeTasks: 0, pendingEvents: 0,
          },
        };
      },
      ensureService: async () => {
        ensured++;
        throw new Error('ensure must not be called without work');
      },
    });
    assert.equal(ensured, 0);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].clientType, 'hook');
    const context = output.hookSpecificOutput.additionalContext;
    assert.match(context, /共享等待服务：运行中/);
    assert.ok(context.includes('svc-existing'));
    assert.match(context, /当前没有未确认任务/);
    assert.equal(await exists(join(home, '.ssh-mcp-agent')), false);
  });
});

it('handles an unusable service state path safely without leaking credentials', async () => {
  await withRoot('unusable-state', async ({ root, env }) => {
    await writeSshConfig(root);
    await writeProfile(root);
    const badState = join(root, 'not-a-directory');
    await writeFile(badState, 'file');
    const run = runHook('user-prompt-submit', {
      input: promptInput(root),
      env: { ...env, SSH_MCP_SERVICE_STATE_DIR: badState },
    });
    const context = assertPromptOutput(run, 'unusable prompt state');
    assert.ok(!context.includes('fixture-only'), 'context must not expose credentials');
    assert.equal(run.stdout.trim().split('\n').length, 1);
  });
});

it('accepts camelCase fields while preferring snake_case values', async () => {
  await withRoot('camel', async ({ root, env }) => {
    await writeSshConfig(root);
    await writeProfile(root);
    const camel = runHook('user-prompt-submit', {
      input: { hookEventName: 'UserPromptSubmit', sessionId: 'session-camel', cwd: root },
      env,
    });
    const camelContext = assertPromptOutput(camel, 'camelCase');
    assert.ok(camelContext.includes('session-camel'));
    const both = runHook('user-prompt-submit', {
      input: promptInput(root, 'session-snake', { sessionId: 'session-camel', hookEventName: 'Stop' }),
      env,
    });
    const bothContext = assertPromptOutput(both, 'snake priority');
    assert.ok(bothContext.includes('session-snake'));
    assert.ok(!bothContext.includes('session-camel'));
  });
});

it('offline hook omits acknowledged results and CLI-only work in a shared binding', async () => {
  await withRoot('filtered', async ({ root, env, stateDir }) => {
    await writeSshConfig(root);
    const profile = await writeProfile(root, '.ssh-mcp-workspace.json', { clients: ['zcode', 'codex'] });
    const config = await loadWorkspaceConfig(profile);
    const tasks = join(identityStateDirectory(config.localStateDir, config.identity), 'tasks');
    for (const jobId of ['done-already', 'other-host']) {
      const record = await offlineTask(profile, { jobId, command: 'hidden-command' });
      if (jobId === 'other-host') {
        await writeFile(join(tasks, jobId, 'record.json'), JSON.stringify({ ...record, wakeEligible: false }));
      } else {
        await writeFile(join(tasks, jobId, 'ack.json'), JSON.stringify({ jobId, acknowledgedAt: new Date().toISOString() }));
      }
      await writeInbox(stateDir, profile, { jobId, intent: 'hidden-intent' });
      await writeEvent(stateDir, profile, { jobId, commandPreview: 'hidden-preview' });
    }
    const context = assertPromptOutput(runHook('user-prompt-submit', { input: promptInput(root), env }));
    assert.doesNotMatch(context, /other-host|done-already|hidden-command|hidden-preview|hidden-intent/);
    assert.equal(await exists(join(stateDir, 'service.json')), false);
  });
});

it('collects multi-binding pending tasks, inbox registrations and completion events offline and ensures the service', async () => {
  await withRoot('multi', async ({ root, env, stateDir }) => {
    await writeSshConfig(root);
    const mainProfile = await writeProfile(root, '.ssh-mcp-workspace.json', {
      workspaceId: 'ws-main', localStateDir: './state-main',
    });
    const alphaProfile = await writeProfile(root, '.ssh-mcp-workspace.alpha.json', {
      workspaceId: 'ws-alpha', localStateDir: './state-alpha',
    });
    const longCommand = 'echo ' + 'a'.repeat(300);
    await offlineTask(mainProfile, {
      sessionId: 'session-own', jobId: 'job-main-own', command: 'echo main build', cwd: '/work/main',
    });
    await offlineTask(alphaProfile, {
      sessionId: 'session-own', jobId: 'job-alpha-own', command: longCommand, cwd: '/work/alpha',
      env: { SECRET_TOKEN: 'must-not-leak-env' },
    });
    await offlineTask(alphaProfile, {
      sessionId: 'session-other', jobId: 'job-alpha-other', command: 'other-secret-command', cwd: '/work/other',
    });
    // v1 records alone do not prove which project owned these tasks.
    await writeInbox(stateDir, mainProfile, { jobId: 'job-main-own' });
    await writeInbox(stateDir, alphaProfile, { jobId: 'job-alpha-own' });
    await writeInbox(stateDir, alphaProfile, {
      sessionId: 'session-own', jobId: 'job-alpha-inbox', intent: 'alpha inbox observe',
    });
    await writeInbox(stateDir, alphaProfile, {
      sessionId: 'session-other', jobId: 'job-alpha-inbox-other', intent: 'hidden inbox intent',
    });
    const pendingEvent = await writeEvent(stateDir, alphaProfile, {
      sessionId: 'session-own', jobId: 'job-alpha-event', intent: 'alpha event intent',
      commandPreview: 'npm run checks', state: 'exited', exitCode: 2, reason: 'failed check',
    });
    await writeEvent(stateDir, alphaProfile, {
      sessionId: 'session-own', jobId: 'job-alpha-deferred', intent: 'alpha deferred intent',
      delivery: { status: 'deferred', attempts: 2 },
    });
    await writeEvent(stateDir, alphaProfile, {
      sessionId: 'session-own', jobId: 'job-alpha-delivered', intent: 'alpha delivered intent',
      delivery: { status: 'delivered', attempts: 1, deliveredAt: new Date().toISOString() },
    });
    await writeEvent(stateDir, alphaProfile, {
      sessionId: 'session-own', jobId: 'job-alpha-confirmed', intent: 'confirmed hidden',
      delivery: { status: 'confirmed', attempts: 1 },
    });
    await writeEvent(stateDir, alphaProfile, {
      sessionId: 'session-other', jobId: 'job-alpha-other-event', intent: 'hidden event',
    });
    await writeEvent(stateDir, mainProfile, {
      sessionId: 'session-own', jobId: 'job-main-event', intent: 'main event intent',
      commandPreview: 'make test', state: 'cancelled', reason: 'cancelled by user',
    });

    const run = runHook('user-prompt-submit', { input: promptInput(root), env, timeoutMs: 20000 });
    const context = assertPromptOutput(run, 'multi-binding prompt');
    assert.ok(run.elapsedMs < 12000, `prompt hook reached ensure quickly (${run.elapsedMs}ms)`);
    assert.ok(Buffer.byteLength(context, 'utf8') <= MAX_CONTEXT_BYTES, 'context stays within 8 KiB');
    assert.ok(context.includes('session-own'));

    // Binding summary for both named and unnamed bindings.
    assert.ok(context.includes('"binding":"alpha"'));
    assert.ok(context.includes('"binding":"ws-main"'));
    assert.ok(context.includes('"workspaceId":"ws-alpha"'));
    assert.ok(context.includes('"workspaceId":"ws-main"'));
    assert.ok(context.includes('"connectionName":"conn"'));
    assert.ok(context.includes('"remoteRoot":"/work"'));
    assert.ok(context.includes(JSON.stringify(alphaProfile).slice(1, -1)));

    // Pending tasks: own session only, bounded command preview and cwd included.
    assert.ok(context.includes('job-main-own'));
    assert.ok(context.includes('job-alpha-own'));
    assert.ok(context.includes('"cwd":"/work/alpha"'));
    assert.ok(context.includes('a'.repeat(195)), 'command preview includes the bounded prefix');
    assert.ok(!context.includes('a'.repeat(201)), 'command preview is truncated to 200 chars');
    assert.ok(!context.includes('job-alpha-other'));
    assert.ok(!context.includes('other-secret-command'));

    // Inbox registrations: matching only.
    assert.ok(context.includes('job-alpha-inbox'));
    assert.ok(context.includes('alpha inbox observe'));
    assert.ok(!context.includes('job-alpha-inbox-other'));
    assert.ok(!context.includes('hidden inbox intent'));

    // Completion events: unconfirmed statuses included, confirmed/other session hidden.
    assert.ok(context.includes(pendingEvent.eventId));
    assert.ok(context.includes('job-alpha-event'));
    assert.ok(context.includes('alpha event intent'));
    assert.ok(context.includes('"state":"exited"'));
    assert.ok(context.includes('"exitCode":2'));
    assert.ok(context.includes('failed check'));
    assert.ok(context.includes('"completedAt":'));
    assert.ok(context.includes('"durationMs":1000'));
    assert.ok(context.includes('"status":"pending"'));
    assert.ok(context.includes('job-alpha-deferred'));
    assert.ok(context.includes('"status":"deferred"'));
    assert.ok(context.includes('job-alpha-delivered'));
    assert.ok(context.includes('job-main-event'));
    assert.ok(context.includes('"state":"cancelled"'));
    assert.ok(!context.includes('job-alpha-confirmed'));
    assert.ok(!context.includes('confirmed hidden'));
    assert.ok(!context.includes('job-alpha-other-event'));
    assert.ok(!context.includes('hidden event'));

    // No credential or environment leakage.
    for (const secret of ['fixture-only', 'must-not-leak-env', 'SECRET_TOKEN']) {
      assert.ok(!context.includes(secret), `context must not leak ${secret}`);
    }
    assert.equal(context.split(JSON.stringify(alphaProfile).slice(1, -1)).length - 1, 1,
      'event summaries do not repeat profilePath');

    // Service was ensured and reported as running.
    assert.match(context, /共享等待服务：运行中/);
    await waitUntil(() => exists(join(stateDir, 'service.json')), 3000);
    const registry = JSON.parse(await readFile(join(stateDir, 'service.json'), 'utf8'));
    const status = await getWaitServiceStatus({ stateDir });
    assert.equal(status.running, true);
    assert.equal(status.service.serviceId, registry.serviceId);
    assert.ok(context.includes(registry.serviceId), 'context reports the running service id');
    assert.equal(countServiceHosts(stateDir), 1, 'one shared service instance handles all bindings');
    await assert.rejects(access(join(root, '.zcode')), { code: 'ENOENT' });
    await stopService(stateDir);
    await waitNoServiceHosts(stateDir, 4000);
  });
});

it('bounds many pending tasks and tells the model to query remote_pending', async () => {
  await withRoot('many-tasks', async ({ root, env, stateDir }) => {
    await writeSshConfig(root);
    const profile = await writeProfile(root);
    for (let i = 0; i < 25; i++) {
      await offlineTask(profile, {
        sessionId: 'session-own', jobId: `job-many-${i}`, command: `task-${i} ${'b'.repeat(80)}`,
      });
      await writeInbox(stateDir, profile, { jobId: `job-many-${i}` });
    }
    const run = runHook('user-prompt-submit', { input: promptInput(root), env, timeoutMs: 20000 });
    const context = assertPromptOutput(run, 'many tasks');
    assert.ok(Buffer.byteLength(context, 'utf8') <= MAX_CONTEXT_BYTES);
    assert.match(context, /未确认任务（25 个）/);
    assert.match(context, /其余 15 个未确认任务/);
    assert.match(context, /还有更多.*remote_pending/);
    const listed = context.match(/"jobId":"job-many-\d+"/g) ?? [];
    assert.ok(listed.length === 10, `listed ${listed.length} tasks`);
    await stopService(stateDir);
    await waitNoServiceHosts(stateDir, 4000);
  });
});

it('bounds many completion events and points at service list tooling', async () => {
  await withRoot('many-events', async ({ root, env, stateDir }) => {
    await writeSshConfig(root);
    const profile = await writeProfile(root);
    for (let i = 0; i < 25; i++) {
      await writeEvent(stateDir, profile, {
        sessionId: 'session-own', jobId: `job-ev-${i}`, intent: `event ${i}`,
        commandPreview: `check-${i}`, exitCode: i % 3,
      });
    }
    const run = runHook('user-prompt-submit', { input: promptInput(root), env, timeoutMs: 20000 });
    const context = assertPromptOutput(run, 'many events');
    assert.ok(Buffer.byteLength(context, 'utf8') <= MAX_CONTEXT_BYTES);
    assert.match(context, /待处理完成事件（25 个/);
    assert.match(context, /其余 15 个完成事件/);
    assert.match(context, /remote_service action=list/);
    assert.match(context, /ssh-mcp-job service list/);
    const listed = context.match(/"jobId":"job-ev-\d+"/g) ?? [];
    assert.ok(listed.length === 10, `listed ${listed.length} events`);
    await stopService(stateDir);
    await waitNoServiceHosts(stateDir, 4000);
  });
});

it('shares ten slots across bindings and registries, with failures first and no duplicate job', async () => {
  await withRoot('digest', async ({ root, env, stateDir }) => {
    await writeSshConfig(root);
    const a = await writeProfile(root);
    const b = await writeProfile(root, '.ssh-mcp-workspace.beta.json', { workspaceId: 'ws-beta', localStateDir: './b' });
    for (let i = 0; i < 14; i++) {
      await writeEvent(stateDir, i < 7 ? a : b, {
        jobId: 'id-' + i, completedAt: new Date(Date.UTC(2026, 11, 19, 0, 0, i)).toISOString(), exitCode: 0, intent: '测试😀'.repeat(80),
        commandPreview: '中'.repeat(190), reason: '🚀'.repeat(200),
      });
    }
    for (const profile of [a,b]) {
      await offlineTask(profile, { jobId: 'duplicate-job' });
      await writeInbox(stateDir, profile, { jobId: 'duplicate-job' });
      await writeEvent(stateDir, profile, { jobId: 'duplicate-job', exitCode: 2, intent: '检查日志' });
    }
    const { runUserPromptSubmitInput } = await import('../build/cli/plugin-hook.js');
    const output = await runUserPromptSubmitInput(promptInput(root), {
      env, ensureService: async () => ({ running: false }), getServiceStatus: async () => ({ running: false }),
    });
    const context = output.hookSpecificOutput.additionalContext;
    const ids = [...context.matchAll(/"jobId":"([^"]+)"/g)].map(m => m[1]);
    assert.equal(ids.length, 10);
    const rows = context.split('\n').filter(line => line.startsWith('{')).map(line => JSON.parse(line));
    assert.equal(rows.length, 10);
    assert.deepEqual(ids.slice(0, 3), ['duplicate-job', 'duplicate-job', 'id-13']);
    assert.equal(ids.filter(id => id === 'duplicate-job').length, 2);
    assert.match(context, /其余 6 个完成事件/);
    assert.ok(Buffer.byteLength(context) <= MAX_CONTEXT_BYTES);
  });
});

it('a global prompt covers its whole snapshot, never confirms jobs and does not steal later results', async () => {
  await withRoot('prompt-covers', async ({ root, env, stateDir }) => {
    await writeSshConfig(root);
    const profile = await writeProfile(root);
    const events = [];
    for (let n = 0; n < 12; n++) events.push(await writeEvent(stateDir, profile, { jobId: 'seen-' + n }));
    const other = await writeEvent(stateDir, profile, { sessionId: 'other', jobId: 'private' });
    const context = assertPromptOutput(runHook('user-prompt-submit', { input: promptInput(root), env }));
    assert.equal((context.match(/"jobId":/g) ?? []).length, 10);
    assert.match(context, /其余 2 个完成事件/);
    const fresh = await writeEvent(stateDir, profile, { jobId: 'late' });
    const extension = await connectWaitService({ stateDir, clientType: 'extension' });
    try {
      assert.deepEqual((await extension.listDeliverableEvents()).events.map(e => e.jobId).sort(), ['late','private']);
      for (const event of events) {
        const { delivery } = await getCompletionEvent(event.eventId, { stateDir });
        assert.notEqual(delivery.status, 'confirmed');
        assert.ok(delivery.coveredAt);
      }
      const claim = { sessionId: fresh.sessionId, requestId: 'stale', eventIds: [events[0].eventId] };
      await assert.rejects(extension.beginDelivery(claim), { code: 'EVENT_NOT_DELIVERABLE' });
      const input = { sessionId: fresh.sessionId, eventIds: [other.eventId] };
      await assert.rejects(extension.request('promptCovered', input), { code: 'SERVICE_FORBIDDEN' });
      const hook = await connectWaitService({ stateDir, clientType: 'hook' });
      try {
        await assert.rejects(hook.request('promptCovered', { ...input, extra: 1 }), { code: 'SERVICE_INVALID_PARAMS' });
        await assert.rejects(hook.request('promptCovered', input), { code: 'EVENT_SESSION_MISMATCH' });
      } finally { hook.close(); }
    } finally { extension.close(); }
  });
});
