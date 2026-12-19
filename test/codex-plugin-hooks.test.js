import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { buildCodexCandidate } from '../scripts/build-codex-plugin.mjs';
import { runPluginSessionStartInput, runStopHookInput, runUserPromptSubmitInput } from '../build/cli/plugin-hook.js';
import { loadWorkspaceConfig } from '../build/config/workspace.js';
import { taskOriginFor } from '../build/services/task-origin.js';
import { TaskService } from '../build/services/task-service.js';
import { sessionStartContext } from '../build/services/session-context.js';
import { getWaitServiceStatus } from '../build/services/wait-service-admin.js';
import { connectWaitService } from '../build/services/wait-service-client.js';
import { WaitService } from '../build/services/wait-service-server.js';
import { readCompletionEvents } from '../build/services/wait-service-events.js';
import { fakeRemote, observationOptions, runtimeFactory, startLocalTask, waitUntil } from './fixtures/wait-service-observation.mjs';
import { listTaskObservationRegistrations, createTaskObservationRegistration, writeTaskObservationRegistration } from '../build/services/wait-service-inbox.js';
import {
  homeEnv, makeRoot, removeRoot, writeProfile, writeSshConfig, runHook, parseHookOutput, writeInbox,
} from './fixtures/plugin-hooks.mjs';

const event = (cwd, hook_event_name = 'UserPromptSubmit') => ({
  cwd, hook_event_name, session_id: 'session-own',
});
async function fixture(t) {
  const root = await realpath(await makeRoot('codex hook '));
  t.after(() => removeRoot(root));
  const { env, stateDir } = homeEnv(root, { CODEX_HOME: join(root, 'codex') });
  await mkdir(env.CODEX_HOME);
  await writeSshConfig(root);
  const profile = (name, extra) => writeProfile(root, '.ssh-mcp-workspace.' + name + '.json', {
    workspaceId: 'ws-' + name, clients: ['codex'], codexIntegration: 'plugin', ...extra,
  });
  return { root, env, stateDir, profile, host: 'codex' };
}

const offline = {
  ensureService: async () => { throw new Error('unavailable'); },
  getServiceStatus: async () => ({ running: false }),
};
async function task(config, jobId, origin, wakeEligible, sessionId = 'session-own') {
  const tasks = new TaskService({
    async call(action) {
      if (action === 'task_register') return { jobId, state: 'prepared' };
      assert.equal(action, 'task_start');
      return { jobId, state: 'running' };
    },
  }, config.localStateDir, config.identity);
  return tasks.start({ sessionId, origin, wakeEligible, command: 'echo ' + jobId, cwd: '/work' });
}

test('mixed Codex prompt repairs missing observation only for this home, thread and plugin bindings', async t => {
  const deps = await fixture(t);
  const { root, env, stateDir, profile } = deps;
  const config = await loadWorkspaceConfig(await profile('a', { clients: ['codex', 'zcode'] }));
  const other = await loadWorkspaceConfig(await profile('b'));
  const old = await loadWorkspaceConfig(await profile('old', { codexIntegration: 'project' }));
  const origin = await taskOriginFor(config, 'codex', env.CODEX_HOME);
  await task(config, 'hidden-zcode', await taskOriginFor(config, 'zcode'), true);
  await task(config, 'hidden-home', await taskOriginFor(config, 'codex', root), false);
  await task(config, 'hidden-thread', origin, false, 'elsewhere');
  await task(old, 'hidden-project', await taskOriginFor(old, 'codex', env.CODEX_HOME), false);
  await task(config, 'hidden-legacy');
  await writeInbox(stateDir, config.profilePath, { jobId: 'hidden-legacy' });
  await task(config, 'own-a', origin, false);
  const another = await task(other, 'own-b', await taskOriginFor(other, 'codex', env.CODEX_HOME), false);
  const existing = createTaskObservationRegistration({
    ...another, profilePath: other.profilePath, workspaceId: other.workspaceId,
    bindingName: 'b', intent: 'existing intent',
  });
  await writeTaskObservationRegistration(existing, { stateDir });
  const input = event(root);
  for (let n = 0; n < 2; ++n) {
    const output = await runUserPromptSubmitInput(input, { ...deps, ...offline });
    const text = output.hookSpecificOutput.additionalContext;
    assert.match(text, /"jobId":"own-a"/);
    assert.equal(text.match(/"jobId":"own-b"/g)?.length, 1);
    assert.match(text, /existing intent/);
    assert.doesNotMatch(text, /hidden-|ws-old/);
    const rows = await listTaskObservationRegistrations({ stateDir });
    assert.deepEqual(rows.map(r => r.jobId).sort(), ['hidden-legacy', 'own-a', 'own-b']);
    assert.deepEqual(rows.find(r => r.jobId === 'own-a').origin, origin);
    assert.deepEqual(rows.find(r => r.jobId === 'own-b'), existing);
  }
  assert.equal((await runStopHookInput(event(root, 'Stop'), deps)).ensured, false);
});

test('after service restart the Codex prompt covers counted events for this home only, never acks or relaunches', async t => {
  const deps = await fixture(t);
  const { root, profile, env, stateDir } = deps;
  const remote = fakeRemote();
  const config = await loadWorkspaceConfig(await profile('a', { clients: ['zcode', 'codex'] }));
  const origin = await taskOriginFor(config, 'codex', env.CODEX_HOME);
  const sessionId = 'session-own';
  const other = await taskOriginFor(config, 'codex', root);
  const zcode = await taskOriginFor(config, 'zcode');
  for (const source of [other, zcode, ...Array(11).fill(origin)]) {
    const { record } = await startLocalTask(config.profilePath, remote, {
      sessionId, request: { origin: source, wakeEligible: source === zcode },
    });
    await writeTaskObservationRegistration(createTaskObservationRegistration({
      ...record, profilePath: config.profilePath, workspaceId: config.workspaceId,
      bindingName: 'a', intent: source === origin ? 'ours' : 'hidden',
    }), { stateDir });
    remote.complete(record.jobId, { state: 'cancelled' });
  }
  const start = async () => {
    const server = new WaitService({ stateDir, observation: observationOptions(runtimeFactory(remote).createRuntime) });
    await server.start();
    return server;
  };
  const events = async () => (await readCompletionEvents({ stateDir })).events;
  const first = await start();
  try { await waitUntil(async () => (await events()).length === 13); }
  finally { await first.stop({ force: true }); }
  const second = await start();
  try {
    const output = await runUserPromptSubmitInput(event(root), {
      ...deps, ensureService: () => getWaitServiceStatus({ stateDir }),
    });
    const text = output.hookSpecificOutput.additionalContext;
    assert.doesNotMatch(text, /hidden/);
    assert.match(text, /其余 1 个完成事件/);
    assert.match(text, /"state":"cancelled"/);
    assert.ok(Buffer.byteLength(text) <= 8192);
    const rows = await events();
    assert.equal(rows.filter(e => e.delivery.coveredAt).length, 11);
    for (const row of rows) {
      assert.equal(!!row.delivery.coveredAt, row.intent === 'ours');
      assert.notEqual(row.delivery.status, 'confirmed');
    }
    const client = await connectWaitService({ stateDir, clientType: 'hook' });
    try {
      const foreign = rows.find(e => e.origin.environmentId === other.environmentId);
      await assert.rejects(client.promptCovered(sessionId, [foreign.eventId], origin), { code: 'EVENT_SESSION_MISMATCH' });
    } finally { client.close(); }
    assert.equal(remote.actions().filter(a => a === 'task_start').length, 13);
    assert.ok(!remote.actions().includes('ack'));
  } finally { await second.stop({ force: true }); }
});

test('ZCode legacy task requires both wake eligibility and a matching profile in the inbox or ledger', async t => {
  const { root, profile, env, stateDir } = await fixture(t);
  const config = await loadWorkspaceConfig(await profile('a', { clients: ['codex', 'zcode'] }));
  await task(config, 'proof', undefined, true);
  await task(config, 'hidden-missing', undefined, true);
  await task(config, 'hidden-denied', undefined, false);
  await task(config, 'hidden-other', undefined, true);
  for (const jobId of ['proof', 'hidden-denied']) await writeInbox(stateDir, config.profilePath, { jobId });
  const elsewhere = await profile('other', { workspaceId: config.workspaceId, bindingName: 'a', clients: ['zcode'], codexIntegration: undefined });
  await writeInbox(stateDir, elsewhere, { jobId: 'hidden-other' });
  const output = await runUserPromptSubmitInput(event(root), { env, ...offline });
  const text = output.hookSpecificOutput.additionalContext;
  assert.match(text, /"jobId":"proof"/);
  assert.doesNotMatch(text, /hidden-/);
});

test('bundled Codex recovery commands are runnable; project-only, unbound and malformed calls stay silent', async t => {
  const { root, env, profile } = await fixture(t);
  const plugin = join(root, 'plugin');
  await buildCodexCandidate(plugin);
  const { hooks } = JSON.parse(await readFile(join(plugin, 'hooks/hooks.json')));
  assert.deepEqual(Object.keys(hooks).sort(), ['PreToolUse', 'SessionStart', 'UserPromptSubmit']);
  function invoke(name, input = event(root, name)) {
    const [{ hooks: [hook] }] = hooks[name];
    assert.equal(hook.additionalContextLimit, 0);
    const [, script, subcommand] = /^node "\$\{PLUGIN_ROOT\}\/([^"]+)" ([a-z-]+)$/.exec(hook.command);
    return parseHookOutput(runHook(subcommand, { env, input, cwd: plugin, entry: join(plugin, script) }));
  }
  assert.deepEqual(invoke('UserPromptSubmit'), {});
  await profile('old', { codexIntegration: undefined });
  assert.deepEqual(invoke('UserPromptSubmit'), {});
  const current = await profile('current');
  assert.deepEqual(invoke('SessionStart'), {});
  assert.deepEqual(invoke('UserPromptSubmit', { ...event(root), session_id: '' }), {});
  const text = invoke('UserPromptSubmit').hookSpecificOutput.additionalContext;
  assert.match(text, /ws-current/);
  assert.doesNotMatch(text, /ws-old/);
  const stale = spawnSync(process.execPath, [join(plugin, 'build/cli/recovery.js'),
    '--workspace', current, '--client', 'codex'], {
    env, input: JSON.stringify(event(root)), encoding: 'utf8', timeout: 5000,
  });
  assert.equal(stale.status, 0, stale.stderr);
  assert.deepEqual(JSON.parse(stale.stdout), {});
});

test('plugin hooks never follow a profile declaring a different local project', async t => {
  const deps = await fixture(t);
  const { profile, root, env } = deps;
  await profile('foreign', { localRoot: env.CODEX_HOME, clients: ['codex', 'zcode'], sessionStart: { enabled: true } });
  for (const host of ['codex', 'zcode']) {
    const options = { ...deps, host, ...offline, openRuntime: () => assert.fail('foreign workspace') };
    assert.deepEqual(await runUserPromptSubmitInput(event(root), options), {});
    assert.deepEqual(await runPluginSessionStartInput(event(root, 'SessionStart'), options), {});
  }
});

test('Codex SessionStart honors plugin mode, per-binding timeout, unlimited paging and host skill scope', async t => {
  const deps = await fixture(t);
  const { root, profile } = deps;
  const enabled = { sessionStart: { enabled: true, maxBytes: 0 } };
  await profile('old', { ...enabled, codexIntegration: 'project' });
  await profile('zcode', { ...enabled, clients: ['zcode'], codexIntegration: undefined });
  await profile('disabled');
  const active = await profile('active', enabled);
  assert.deepEqual(await sessionStartContext(active, 'codex', event(root, 'SessionStart'),
    () => assert.fail('stale project hook must not read plugin rules')), {});
  const slow = await profile('slow', { sessionStart: { enabled: true, timeoutMs: 100 } });
  const closed = [];
  const openRuntime = async path => ({
    close: () => closed.push(path),
    files: { async call(action, sessionId, request) {
      assert.equal(sessionId, 'session-own');
      if (path === slow) return action === 'file_list' ? new Promise(() => {}) : { text: 'partial' };
      if (action === 'file_list') return { entries: [{ type: 'directory', path: 'foo' }] };
      assert.equal(request.grantRead, false);
      if (request.path === 'AGENTS.md') {
        if (!request.offset) return { text: 'X'.repeat(65536), truncated: true, nextOffset: 65536, version: 'v' };
        assert.equal(request.expectedVersion, 'v');
        return { text: 'END-RULES' };
      }
      return { text: '---\nname: foo\ndescription: skill demo\n---\nhidden-body' };
    } },
  });
  const output = await runPluginSessionStartInput(event(root, 'SessionStart'), { ...deps, openRuntime });
  assert.deepEqual(closed.sort(), [active, slow].sort());
  const text = output.hookSpecificOutput.additionalContext;
  assert.match(text, /END-RULES/);
  assert.match(text, /CONTEXT_TIMEOUT/);
  assert.match(text, /\.agents\/skills\/foo\/SKILL.md/);
  assert.doesNotMatch(text, /hidden-body|partial|\.zcode\/skills|ws-old|ws-disabled/);
});
