import { it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { WaitService } from '../build/services/wait-service-server.js';
import { connectWaitService } from '../build/services/wait-service-client.js';
import { ensureWaitService, listWaitService, stopWaitService } from '../build/services/wait-service-admin.js';
import { WaitServiceError } from '../build/services/wait-service-common.js';
import { loadWorkspaceConfig, identityStateDirectory } from '../build/config/workspace.js';
import { runUserPromptSubmitInput } from '../build/cli/plugin-hook.js';
import { TaskService } from '../build/services/task-service.js';
import { taskOriginFor } from '../build/services/task-origin.js';
import {
  getCompletionEvent,
  readCompletionEvents,
} from '../build/services/wait-service-events.js';
import {
  createTaskObservationRegistration,
  parseTaskObservationRegistration,
  readTaskObservations,
  writeTaskObservationRegistration,
} from '../build/services/wait-service-inbox.js';
import {
  fakeRemote,
  observationOptions,
  realDelay,
  waitUntil,
  withRoot,
  writeWorkspace,
} from './fixtures/wait-service-observation.mjs';

/** Extend the shared observation fixture with the remote output exchange needed by TaskService.wait. */
function taskRemote() {
  const remote = fakeRemote();
  const streams = new Map();
  remote.setOutput = (jobId, output = {}) => {
    streams.set(jobId, {
      stdout: Buffer.from(output.stdout ?? ''),
      stderr: Buffer.from(output.stderr ?? ''),
    });
  };
  remote.streams = streams;
  const baseCall = remote.call.bind(remote);
  remote.call = async (action, request) => {
    if (action === 'output') {
      remote.calls.push({ action, request: JSON.parse(JSON.stringify(request)) });
      const task = remote.tasks.get(request.jobId);
      if (!task) {
        throw Object.assign(new Error('No local or remote registration'), { code: 'JOB_NOT_FOUND' });
      }
      if (task.error) throw task.error;
      if (!streams.has(request.jobId)) streams.set(request.jobId, { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) });
      const buffers = streams.get(request.jobId);
      const chunk = (buffer, offset) => {
        if (request.tail) {
          const data = buffer.length > 0 ? buffer.subarray(buffer.length - 1) : Buffer.alloc(0);
          return { data: data.toString('base64'), nextOffset: buffer.length, hasMore: false };
        }
        const max = request.maxBytes ?? 32768;
        const slice = buffer.subarray(offset, Math.min(buffer.length, offset + max));
        return {
          data: slice.toString('base64'),
          nextOffset: offset + slice.length,
          hasMore: offset + slice.length < buffer.length,
        };
      };
      const terminal = ['exited', 'cancelled', 'interrupted'].includes(task.state);
      return {
        jobId: request.jobId,
        state: task.state,
        terminal,
        stdout: chunk(buffers.stdout, request.stdoutOffset ?? 0),
        stderr: chunk(buffers.stderr, request.stderrOffset ?? 0),
      };
    }
    if (action === 'task_register') {
      const result = await baseCall(action, request);
      remote.setOutput(result.jobId);
      return result;
    }
    return baseCall(action, request);
  };
  return remote;
}

it('a direct workspace ack during the extension batch window prevents a stale claim', async () => {
  await withTaskService('claim-ack', async ({ profilePath, remote, connect }) => {
    const cli = await connect();
    const extension = await connect('extension');
    const started = await cli.startTask(startParams(profilePath));
    remote.complete(started.jobId);
    await waitUntil(async () => (await extension.listDeliverableEvents()).events.length === 1);
    const [event] = (await extension.listDeliverableEvents()).events;
    const config = await loadWorkspaceConfig(profilePath);
    const tasks = new TaskService(remote, config.localStateDir, config.identity);
    await tasks.acknowledge(started.jobId, event.sessionId);
    await assert.rejects(extension.beginDelivery({ sessionId: event.sessionId, requestId: 'stale',
      eventIds: [event.eventId] }), { code: 'EVENT_NOT_DELIVERABLE' });
  }, { observation: { inboxScanIntervalMs: 60000 } });
});

it('wait on a legacy mixed-host task cannot send an unproven session to ZCode', async () => {
  await withTaskService('legacy-mixed', async ({ profilePath, remote, connect }) => {
    const profile = JSON.parse(await readFile(profilePath, 'utf8'));
    await writeFile(profilePath, JSON.stringify({ ...profile, clients: ['zcode', 'codex'] }));
    const config = await loadWorkspaceConfig(profilePath);
    const tasks = new TaskService(remote, config.localStateDir, config.identity);
    const record = await tasks.start({ sessionId: 'sess-1', command: 'echo original', cwd: '/work' });
    remote.complete(record.jobId);
    const cli = await connect();
    await cli.waitTask({ profilePath, jobId: record.jobId, sessionId: 'sess-1', waitTimeoutMs: 1000 });
    await waitUntil(async () => (await cli.list()).events.length === 1);
    const extension = await connect('extension');
    assert.equal((await extension.listDeliverableEvents()).events.length, 0);
  });
});

it('a Codex-only task is observable but not deliverable to a ZCode session with the same ID', async () => {
  await withTaskService('host-scope', async ({ profilePath, remote, connect }) => {
    const config = JSON.parse(await readFile(profilePath, 'utf8'));
    await writeFile(profilePath, JSON.stringify({ ...config, clients: ['codex'] }));
    const cli = await connect();
    const extension = await connect('extension');
    const task = await cli.startTask(startParams(profilePath));
    remote.complete(task.jobId);
    await waitUntil(async () => (await cli.list()).events.length === 1);
    const [event] = (await cli.list()).events;
    assert.deepEqual((await extension.listDeliverableEvents()).events, []);
    await assert.rejects(extension.beginDelivery({ sessionId: event.sessionId, requestId: 'wrong-host',
      eventIds: [event.eventId] }), { code: 'EVENT_NOT_DELIVERABLE' });
    assert.equal((await cli.status()).pendingEvents, 0);
  });
});

it('a replaced binding no longer holds the old lease and resumes the original task on restoration', async () => {
  await withTaskService('rebind-observe', async ({ profilePath, remote, connect, tracker, stateDir }) => {
    const cli = await connect();
    const original = await readFile(profilePath, 'utf8');
    const task = await cli.startTask(startParams(profilePath));
    await waitUntil(async () => (await cli.list()).tasks.some(t => t.state === 'running'));
    await writeFile(profilePath, JSON.stringify({ ...JSON.parse(original), remoteRoot: '/replacement' }));
    await waitUntil(async () => (await cli.status()).issueCount > 0);
    assert.equal((await cli.status()).activeTasks, 0);
    assert.equal((await readdir(join(stateDir, 'inbox'))).length, 1);
    await waitUntil(() => tracker.closed > 0);
    await writeFile(profilePath, original);
    remote.complete(task.jobId);
    await waitUntil(async () => (await cli.list()).events.some(e => e.jobId === task.jobId));
  });
});

it('revalidates the profile and SSH settings for new CLI tasks even with a cached runtime', async () => {
  await withTaskService('reload-binding', async ({ profilePath, root, remote, connect }) => {
    const cli = await connect();
    await cli.startTask(startParams(profilePath));
    const config = JSON.parse(await readFile(profilePath, 'utf8'));
    await writeFile(profilePath, JSON.stringify({ ...config, remoteRoot: '/changed' }));
    await cli.startTask(startParams(profilePath));
    assert.deepEqual(remote.calls.filter(c => c.action === 'task_register').map(c => c.request.cwd), ['/work', '/changed']);
    await writeFile(join(root, 'ssh.json'), '{}');
    await assert.rejects(cli.startTask(startParams(profilePath)), { code: 'INVALID_CONFIG' });
    assert.equal(remote.calls.filter(c => c.action === 'task_register').length, 2);
  });
});

async function taskRuntimeFactory(remote) {
  const tracker = { created: [], closed: 0 };
  const createRuntime = async profilePath => {
    tracker.created.push(profilePath);
    const config = await loadWorkspaceConfig(profilePath);
    const tasks = new TaskService({ call: (action, request) => remote.call(action, request) },
      config.localStateDir, config.identity);
    return { config, tasks, start(request) { return tasks.start(request); }, close() { tracker.closed++; } };
  };
  return { createRuntime, tracker };
}

async function withTaskService(name, run, options = {}) {
  await withRoot(name, async ({ root }) => {
    const profilePath = await writeWorkspace(root);
    const remote = taskRemote();
    const { createRuntime, tracker } = await taskRuntimeFactory(remote);
    const stateDir = join(root, 'service');
    const service = new WaitService({
      stateDir,
      idleTimeoutMs: 60000,
      heartbeatIntervalMs: 60000,
      processStartTime: `test:${name}`,
      ...options.service,
      observation: observationOptions(createRuntime, {
        pollIntervalMs: 10,
        inboxScanIntervalMs: 15,
        retryBaseMs: 15,
        retryMaxMs: 60,
        deliveryWindowMs: 60000,
        ...(options.observation ?? {}),
      }),
    });
    const clients = [];
    try {
      await service.start();
      await run({
        root, profilePath, remote, tracker, stateDir, service,
        connect: async (clientType = 'cli', extra = {}) => {
          const client = await connectWaitService({
            stateDir, clientType, connectTimeoutMs: 1000, requestTimeoutMs: 4000, ...extra,
          });
          clients.push(client);
          return client;
        },
      });
    } finally {
      for (const client of clients.reverse()) client.close();
      await service.stop({ force: true }).catch(() => {});
    }
  });
}

const startParams = (profilePath, overrides = {}) => ({
  profilePath,
  sessionId: 'sess-1',
  command: 'npm test',
  ...overrides,
});

async function withCodexWake(name, run, mergeMs = 120) {
  const thread = randomUUID(), targetId = randomUUID(), calls = [];
  let enabled = true, result = 'pending', beforeSend;
  const codexWake = {
    mergeMs, pollMs: 25,
    resolve: async config => enabled && config.bindingName !== 'off'
      ? { targetId, executable: 'stub', codexHome: 'isolated' } : undefined,
    exchange: async (target, request, authorize) => {
      if (request.kind === 'enqueue') await beforeSend?.();
      if (!await authorize()) return 'revoked';
      calls.push(request);
      if (request.kind === 'enqueue') return 'queued';
      if (result === 'error') throw new Error('private-dialog-body');
      return result;
    },
  };
  await withTaskService(name, async ({ root, remote, connect, stateDir }) => {
    const home = join(root, 'codex');
    await mkdir(home);
    const cli = await connect();
    const extension = await connect('extension');
    const hook = await connect('hook');
    async function launch(binding = 'alpha', sessionId = thread) {
      const profilePath = await writeWorkspace(root, {
        fileName: '.ssh-mcp-workspace.' + binding + '.json',
        profile: { clients: ['codex'], codexIntegration: 'plugin', workspaceId: binding, bindingName: binding },
      });
      const config = await loadWorkspaceConfig(profilePath);
      const origin = await taskOriginFor(config, 'codex', home);
      const { jobId } = await cli.startTask(startParams(profilePath, { sessionId, origin }));
      remote.complete(jobId);
      return { jobId, profilePath, sessionId, origin };
    }
    const events = async () => (await readCompletionEvents({ stateDir })).events;
    await run({ cli, extension, hook, stateDir, codexWake, thread, launch, events, calls,
      sent: () => calls.filter(c => c.kind === 'enqueue'),
      revoke: () => { enabled = false; }, outcome: value => { result = value; },
      before: callback => { beforeSend = callback; } });
  }, { observation: { codexWake } });
}

it('Codex groups enabled bindings, holds across ack and restart and releases only on exact receipt', async () => {
  await withCodexWake('two-batches', async ({ launch, thread, events, cli, extension, sent, calls, outcome, stateDir, codexWake }) => {
    const first = await launch();
    const second = await launch('beta');
    await launch('off');
    await waitUntil(() => sent().length === 1);
    const anchor = (await events()).find(e => e.codexWake?.clientId);
    assert.equal(anchor.codexWake.clientId, sent()[0].clientId);
    assert.equal(anchor.codexWake.eventIds.length, 2);
    assert.equal(sent()[0].threadId, thread);
    assert.deepEqual((await extension.listDeliverableEvents()).events, []);
    await cli.taskAck(first);
    await cli.taskAck(second);
    await launch('later');
    await waitUntil(() => calls.filter(c => c.kind === 'receipt').length >= 2);
    const { CodexWakeDriver } = await import('../build/services/wait-service-codex.js');
    const recovery = new CodexWakeDriver(stateDir, codexWake);
    await recovery.tick(await events());
    assert.equal(sent().length, 1);
    outcome('completed');
    await waitUntil(() => sent().length === 2);
    assert.notEqual(sent()[0].clientId, sent()[1].clientId);
    await waitUntil(async () => (await events()).filter(e => e.codexWake?.state === 'completed').length === 2);
    assert.ok(!(await events()).find(e => e.bindingName === 'off').codexWake);
    assert.ok(!JSON.stringify(await cli.list()).includes(sent()[0].clientId));
  });
});

it('Codex rechecks permission after reservation before sending, and never replays', async () => {
  await withCodexWake('revoked', async ({ launch, events, before, revoke, sent }) => {
    before(async () => { assert.ok((await events()).some(e => e.codexWake?.state === 'reserved')); revoke(); });
    await launch();
    await waitUntil(async () => (await events()).some(e => e.codexWake?.reason === 'revoked'));
    assert.equal(sent().length, 0);
  });
});

it('Codex prompt wins before claim, query failures pause only that thread without raw errors', async () => {
  await withCodexWake('pause', async ({ launch, events, hook, cli, sent, outcome, thread }) => {
    const first = await launch();
    await waitUntil(async () => (await events()).length === 1);
    await hook.promptCovered(thread, [(await events())[0].eventId], first.origin);
    await realDelay(190);
    assert.equal(sent().length, 0);
    outcome('error');
    await launch('fail');
    await waitUntil(async () => (await events()).some(e => e.codexWake?.state === 'paused'));
    await launch('blocked');
    await launch('independent', randomUUID());
    await waitUntil(() => sent().length === 2);
    assert.notEqual(sent()[0].threadId, sent()[1].threadId);
    assert.ok(!JSON.stringify([await cli.list(), await events()]).includes('private-dialog-body'));
  });
});

it('prompt between Codex reservation and enqueue suppresses that notification without wedging the next', async () => {
  await withCodexWake('prompt-race', async ({ launch, before, events, sent, thread, hook }) => {
    const first = launch();
    let reservation;
    before(async () => {
      before(undefined);
      [reservation] = await events();
      await hook.promptCovered(thread, [reservation.eventId], (await first).origin);
    });
    await first;
    // Coverage is visible before the driver's final authorization check. Starting
    // another fixture rewrites the shared ssh.json, so wait for that check to finish.
    await waitUntil(async () => (await events()).some(e => e.delivery.coveredAt && e.codexWake.state !== 'reserved'));
    assert.equal(reservation.codexWake.state, 'reserved');
    assert.equal((await events())[0].codexWake.state, 'waiting');
    assert.equal(sent().length, 0);
    await launch('next');
    await waitUntil(() => sent().length === 1);
    const [one, two] = await events();
    assert.ok(one.delivery.coveredAt);
    assert.deepEqual(two.codexWake.eventIds, [two.eventId]);
  }, 0);
});

it('two processes claim once; losing the sender before recording its reply leaves a read-only reservation', async () => {
  await withCodexWake('claim-race', async ({ launch, events, stateDir, codexWake }) => {
    await launch();
    await waitUntil(async () => (await events()).length === 1);
    const claim = () => promisify(execFile)(process.execPath, [
      '--input-type=module', '-e', `
        import { CodexWakeDriver } from './build/services/wait-service-codex.js';
        import { readCompletionEvents } from './build/services/wait-service-events.js';
        const stateDir = process.argv[1];
        const {events} = await readCompletionEvents({stateDir});
        const driver = new CodexWakeDriver(stateDir, {
          mergeMs: 0,
          resolve: async () => ({targetId: events[0].codexWake.targetId, executable:'stub', codexHome:'temp'}),
          exchange: async (_, request, authorize) => {
            if (!await authorize()) throw Error('not authorized');
            if (request.kind === 'enqueue') {
              process.stdout.write('submitted', () => process.exit(0));
              await new Promise(() => {});
            }
            return 'pending';
          },
        });
        await driver.tick(events);
      `, stateDir,
    ], { cwd: new URL('../', import.meta.url), windowsHide: true, timeout: 10000 });
    const results = await Promise.all([claim(), claim()]);
    assert.deepEqual(results.map(r => r.stdout).sort(), ['', 'submitted']);
    const [anchor] = await events();
    assert.equal(anchor.codexWake.state, 'reserved');
    const requests = [];
    const { CodexWakeDriver } = await import('../build/services/wait-service-codex.js');
    const restart = new CodexWakeDriver(stateDir, { ...codexWake, exchange: async (_, request) => {
      requests.push(request);
      return 'completed';
    } });
    await restart.tick(await events());
    assert.deepEqual(requests, [{ kind: 'receipt', clientId: anchor.codexWake.clientId, threadId: anchor.sessionId }]);
    assert.equal((await events())[0].codexWake.state, 'completed');
  }, 60000);
});

it('wait protocol rejects a v1 writer before task registration', async () => {
  await withTaskService('old-writer', async ({ connect }) => {
    await assert.rejects(connect('cli', { protocolVersion: 1 }), { code: 'SERVICE_VERSION_INCOMPATIBLE' });
  });
});

it('a concurrent offline registration cannot replace a different origin or downgrade it to legacy', async () => {
  await withRoot('inbox-conflict', async ({ root }) => {
    const profilePath = await writeWorkspace(root, { profile: { clients: ['codex', 'zcode'] } });
    const config = await loadWorkspaceConfig(profilePath);
    const options = { stateDir: join(root, 'service') };
    const input = { profilePath, workspaceId: config.workspaceId, bindingName: config.bindingName,
      sessionId: 'same', intent: 'same', jobId: 'same-job' };
    const z = createTaskObservationRegistration({ ...input, origin: await taskOriginFor(config, 'zcode') });
    const c = createTaskObservationRegistration({ ...input, origin: await taskOriginFor(config, 'codex', root) });
    for (const origin of [undefined, {}, { ...c.origin, extra: 'field' }, { ...c.origin, environmentId: '' }]) {
      assert.equal(parseTaskObservationRegistration({ ...c, origin }), undefined);
    }
    const attempts = await Promise.allSettled([z, c].map(r => writeTaskObservationRegistration(r, options)));
    assert.equal(attempts.filter(r => r.status === 'fulfilled').length, 1);
    const winner = attempts.find(r => r.status === 'fulfilled').value.registration;
    await assert.rejects(writeTaskObservationRegistration(createTaskObservationRegistration(input), options));
    assert.deepEqual((await readTaskObservations(options)).registrations, [winner]);
  });
});

it('a replacement process keeps the v1 in-flight input and v2 ownership without re-executing', async () => {
  await withTaskService('mixed-restart', async ({ profilePath, root, service, connect, remote, stateDir }) => {
    const cli = await connect();
    const extension = await connect('extension');
    const old = await cli.startTask(startParams(profilePath));
    remote.complete(old.jobId);
    await waitUntil(async () => (await extension.listDeliverableEvents()).events.length === 1);
    const [first] = (await extension.listDeliverableEvents()).events;
    const watch = { sessionId: old.sessionId, requestId: 'legacy', commandId: 'op-legacy' };
    await extension.beginDelivery({ sessionId: old.sessionId, requestId: watch.requestId, eventIds: [first.eventId] });
    await extension.reportDelivery({ ...watch, outcome: 'accepted', delivery: 'queued' });
    const profile = JSON.parse(await readFile(profilePath, 'utf8'));
    await writeFile(profilePath, JSON.stringify({ ...profile, clients: ['zcode', 'codex'] }));
    const config = await loadWorkspaceConfig(profilePath);
    const z = await taskOriginFor(config, 'zcode');
    const c = await taskOriginFor(config, 'codex', root);
    const second = await cli.startTask(startParams(profilePath, { origin: z }));
    const third = await cli.startTask(startParams(profilePath, { origin: c }));
    remote.complete(second.jobId);
    remote.complete(third.jobId);
    await waitUntil(async () => (await cli.list()).events.length === 3);
    await service.stop({ force: true });
    const replacement = await ensureWaitService({ stateDir });
    try {
      assert.notEqual(replacement.service.pid, process.pid);
      const resumed = await connect('extension');
      assert.deepEqual(await resumed.listDeliverableEvents(), { watches: [watch], events: [] });
      const rows = await listWaitService({ stateDir, clientType: 'mcp',
        scope: { workspaceId: config.workspaceId, binding: config.bindingName, sessionId: old.sessionId, origin: c } });
      assert.deepEqual(rows.events.map(e => e.jobId), [third.jobId]);
      await resumed.wakeProgress({ ...watch, status: 'completed' });
      assert.deepEqual((await resumed.listDeliverableEvents()).events.map(e => e.jobId), [second.jobId]);
      assert.equal((await getCompletionEvent(first.eventId, { stateDir })).delivery.commandId, watch.commandId);
      assert.equal(remote.actions().filter(a => a === 'task_start').length, 3);
    } finally {
      await stopWaitService({ stateDir, force: true });
    }
  });
});

it('same session string cannot read, cancel or acknowledge another host or Codex environment', async () => {
  await withTaskService('origin', async ({ root, profilePath, remote, connect, stateDir, service }) => {
    const profile = JSON.parse(await readFile(profilePath, 'utf8'));
    await writeFile(profilePath, JSON.stringify({ ...profile, clients: ['zcode', 'codex'] }));
    const config = await loadWorkspaceConfig(profilePath);
    const cli = await connect();
    const mcp = await connect('mcp');
    const extension = await connect('extension');
    const hook = await connect('hook');
    const tasks = new TaskService(remote, config.localStateDir, config.identity);
    const base = { sessionId: 'sess-1', workspaceId: profile.workspaceId, binding: profile.bindingName };
    const homes = [join(root, 'home-a'), join(root, 'home-b')];
    for (const home of homes) await mkdir(home);
    const origins = [await taskOriginFor(config, 'zcode'),
      ...await Promise.all(homes.map(home => taskOriginFor(config, 'codex', home)))];
    assert.notDeepEqual(origins[1], origins[2]);
    const refs = [];
    for (const origin of origins) {
      const { jobId } = await cli.startTask(startParams(profilePath, { origin }));
      refs.push({ profilePath, jobId, sessionId: base.sessionId, origin });
      const record = await tasks.record(jobId);
      assert.equal(record.schemaVersion, 2);
      assert.deepEqual(record.origin, origin);
      assert.equal(remote.calls.find(c => c.action === 'task_register').request.origin, undefined);
    }
    const prompt = await runUserPromptSubmitInput({ hook_event_name: 'UserPromptSubmit', session_id: base.sessionId, cwd: root },
      { env: { HOME: root, USERPROFILE: root, SSH_MCP_SERVICE_STATE_DIR: stateDir }, ensureService: async () => ({ running: false }),
        getServiceStatus: async () => ({ running: false }) });
    const context = prompt.hookSpecificOutput.additionalContext;
    assert.ok(context.includes(refs[0].jobId));
    assert.ok(!context.includes(refs[1].jobId) && !context.includes(refs[2].jobId));
    for (const ref of refs) {
      const scope = { ...base, origin: ref.origin };
      assert.deepEqual((await mcp.list(scope)).tasks.map(t => t.jobId), [ref.jobId]);
      assert.deepEqual((await tasks.pending(ref.sessionId, ref.origin)).map(t => t.jobId), [ref.jobId]);
      for (const other of [...origins, undefined]) {
        if (other === ref.origin) continue;
        const wrong = { ...ref, origin: other };
        for (const op of ['taskStatus', 'taskCancel', 'taskAck', 'waitTask']) {
          await assert.rejects(cli[op](wrong), { code: 'TASK_SCOPE_MISMATCH' });
        }
      }
      remote.complete(ref.jobId);
    }
    await waitUntil(async () => (await cli.list()).events.length === refs.length);
    assert.deepEqual((await mcp.list(base)).events, []);
    const events = [];
    for (const ref of refs) {
      const { events: rows } = await mcp.list({ ...base, origin: ref.origin });
      assert.deepEqual(rows.map(row => row.jobId), [ref.jobId]);
      events.push(rows[0]);
      const record = await tasks.record(ref.jobId);
      const registration = createTaskObservationRegistration({ ...ref, workspaceId: profile.workspaceId,
        bindingName: profile.bindingName, createdAt: record.createdAt, intent: 'repeat' });
      await assert.rejects(mcp.registerTask({ ...registration, origin: origins[(refs.indexOf(ref) + 1) % 3] }),
        { code: 'TASK_SCOPE_MISMATCH' });
      assert.equal((await mcp.registerTask(registration)).status, 'existing-event');
    }
    assert.equal((await cli.list()).events.length, 3);
    assert.deepEqual((await extension.listDeliverableEvents()).events.map(e => e.jobId), [refs[0].jobId]);
    await assert.rejects(extension.beginDelivery({ sessionId: base.sessionId,
      eventIds: [events[1].eventId], requestId: 'wrong-host' }), { code: 'EVENT_NOT_DELIVERABLE' });
    await assert.rejects(hook.promptCovered(base.sessionId, [events[2].eventId]));
    assert.equal((await getCompletionEvent(events[2].eventId, { stateDir })).delivery.coveredAt, undefined);
    await assert.rejects(tasks.acknowledge(refs[1].jobId, base.sessionId), { code: 'TASK_SCOPE_MISMATCH' });
    await cli.taskAck(refs[1]);
    assert.equal((await getCompletionEvent(events[1].eventId, { stateDir })).delivery.status, 'confirmed');
    assert.equal(remote.actions().filter(a => a === 'ack').length, 1);
    await service.stop({ force: true });
    const origin = await taskOriginFor(await loadWorkspaceConfig(profilePath), 'codex', homes[1]);
    await assert.rejects(listWaitService({ stateDir, clientType: 'mcp', scope: { sessionId: base.sessionId } }),
      { code: 'SERVICE_FORBIDDEN' });
    const offline = await listWaitService({ stateDir, clientType: 'mcp', scope: { ...base, origin } });
    assert.equal(offline.running, false);
    assert.deepEqual(offline.events[0].origin, origin);
    assert.deepEqual(offline.events.map(e => e.jobId), [refs[2].jobId]);
    assert.equal(remote.actions().filter(a => a === 'task_start').length, 3);
  });
});

it('a changed binding suspends origin-bound wake and cannot consume the old task', async () => {
  await withTaskService('origin-rebind', async ({ profilePath, remote, connect, stateDir }) => {
    const profile = JSON.parse(await readFile(profilePath, 'utf8'));
    const config = await loadWorkspaceConfig(profilePath);
    const origin = await taskOriginFor(config, 'zcode');
    const cli = await connect();
    const extension = await connect('extension');
    const { jobId } = await cli.startTask(startParams(profilePath, { origin }));
    remote.complete(jobId);
    await waitUntil(async () => (await extension.listDeliverableEvents()).events.length === 1);
    const [event] = (await readCompletionEvents({ stateDir })).events;
    const claim = { sessionId: event.sessionId, requestId: 'original', eventIds: [event.eventId] };
    await writeFile(profilePath, JSON.stringify({ ...profile, remoteRoot: '/other' }));
    const other = await taskOriginFor(await loadWorkspaceConfig(profilePath), 'zcode');
    const scope = { workspaceId: profile.workspaceId, binding: profile.bindingName, sessionId: event.sessionId };
    assert.deepEqual((await cli.list({ ...scope, origin: other })).events, []);
    await assert.rejects(cli.startTask(startParams(profilePath, { origin })), { code: 'TASK_SCOPE_MISMATCH' });
    await assert.rejects(extension.beginDelivery(claim), { code: 'EVENT_SCOPE_MISMATCH' });
    assert.equal((await getCompletionEvent(event.eventId, { stateDir })).delivery.attempts, 0);
    await writeFile(profilePath, JSON.stringify(profile));
    assert.deepEqual((await extension.beginDelivery(claim)).eventIds, claim.eventIds);
  });
});

async function exists(path) {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

it('validates task operation parameters strictly and restricts task operations to CLI clients', async () => {
  await withTaskService('strict', async ({ profilePath, connect }) => {
    const cli = await connect('cli');
    const badStart = [
      [{ ...startParams(profilePath), extra: true }, 'unknown field'],
      [startParams('relative/profile.json'), 'relative profilePath'],
      [startParams(profilePath, { sessionId: '' }), 'empty sessionId'],
      [startParams(profilePath, { sessionId: 'bad\u0000session' }), 'control sessionId'],
      [startParams(profilePath, { command: '' }), 'empty command'],
      [startParams(profilePath, { command: 42 }), 'non-string command'],
      [startParams(profilePath, { env: { A: 1 } }), 'non-string env value'],
      [startParams(profilePath, { env: ['A=b'] }), 'non-object env'],
      [startParams(profilePath, { executionTimeoutMs: -1 }), 'negative executionTimeoutMs'],
      [startParams(profilePath, { maxOutputBytes: 1.5 }), 'fractional maxOutputBytes'],
      [startParams(profilePath, { intent: '   ' }), 'blank intent'],
      [startParams(profilePath, { intent: 'x'.repeat(501) }), 'overlong intent'],
      [startParams(profilePath, { cwd: '' }), 'empty cwd'],
    ];
    for (const [params, label] of badStart) {
      await assert.rejects(
        cli.request('startTask', params),
        error => error.code === 'SERVICE_INVALID_PARAMS',
        `startTask ${label}`,
      );
    }
    const ref = { profilePath, sessionId: 'sess-1', jobId: 'job-1' };
    const badRef = [
      [{ ...ref, extra: 1 }, 'taskStatus unknown field', 'taskStatus'],
      [{ ...ref, jobId: 'bad job' }, 'taskStatus bad jobId', 'taskStatus'],
      [{ ...ref, jobId: '' }, 'taskCancel empty jobId', 'taskCancel'],
      [{ ...ref, jobId: 5 }, 'taskAck numeric jobId', 'taskAck'],
      [{ profilePath: 'relative/profile.json', sessionId: 'sess-1', jobId: 'job-1' }, 'relative profile', 'taskStatus'],
      [{ ...ref, jobId: 'job-1', waitTimeoutMs: -5 }, 'waitTask negative timeout', 'waitTask'],
      [{ ...ref, jobId: 'job-1', waitTimeoutMs: '10' }, 'waitTask string timeout', 'waitTask'],
      [{ ...ref, jobId: 'job-1', unknown: true }, 'waitTask unknown field', 'waitTask'],
      [{ ...ref, jobId: 'job-1', intent: '' }, 'waitTask blank intent', 'waitTask'],
    ];
    for (const [params, label, method] of badRef) {
      await assert.rejects(
        cli.request(method, params),
        error => error.code === 'SERVICE_INVALID_PARAMS',
        label,
      );
    }

    for (const clientType of ['mcp', 'extension', 'hook']) {
      const other = await connect(clientType);
      for (const [method, params] of [
        ['startTask', startParams(profilePath)],
        ['waitTask', ref],
        ['taskStatus', ref],
        ['taskCancel', ref],
        ['taskAck', ref],
      ]) {
        await assert.rejects(
          other.request(method, params),
          error => error.code === 'SERVICE_FORBIDDEN',
          `${clientType} ${method}`,
        );
      }
    }

  });
});

it('enforces session ownership, terminal acknowledgement and structured config errors', async () => {
  await withTaskService('ownership', async ({ root, profilePath, remote, connect }) => {
    const cli = await connect('cli');
    await assert.rejects(
      cli.startTask(startParams(join(root, 'missing-profile.json'))),
      error => error.code === 'INVALID_CONFIG',
    );
    await writeFile(join(root, 'bad-profile.json'), '{not json');
    await assert.rejects(
      cli.startTask(startParams(join(root, 'bad-profile.json'))),
      error => error.code === 'INVALID_CONFIG',
    );
    await assert.rejects(
      cli.taskStatus({ profilePath: join(root, 'missing-profile.json'), sessionId: 'sess-1', jobId: 'job-1' }),
      error => error.code === 'INVALID_CONFIG',
    );

    const started = await cli.startTask(startParams(profilePath, { command: 'sleep 60' }));
    const ref = (sessionId = 'sess-1', jobId = started.jobId) => ({ profilePath, sessionId, jobId });
    for (const method of ['taskStatus', 'taskCancel', 'taskAck', 'waitTask']) {
      await assert.rejects(
        cli.request(method, ref('sess-other')),
        error => error.code === 'TASK_SCOPE_MISMATCH',
        `${method} cross-session`,
      );
      await assert.rejects(
        cli.request(method, ref('sess-1', 'missing-job')),
        error => error.code === 'JOB_NOT_FOUND',
        `${method} missing job`,
      );
    }
    await assert.rejects(cli.taskAck(ref()), error => error.code === 'TASK_NOT_FINISHED');
    assert.equal(remote.actions().includes('cancel'), false, 'rejected calls must not cancel or start anything');

    remote.complete(started.jobId, { exitCode: 0 });
    const completed = await cli.waitTask(ref());
    assert.equal(completed.timedOut, false);
    assert.equal(completed.task.state, 'exited');
    assert.deepEqual(await cli.taskAck(ref()), { acknowledged: true, jobId: started.jobId });
  });
});

it('authorizes task scopes with the configured binding and session', async () => {
  const seen = [];
  await withTaskService('scope-auth', async ({ profilePath, connect }) => {
    const cli = await connect('cli');
    const started = await cli.startTask(startParams(profilePath, { intent: 'allowed' }));
    assert.deepEqual(seen[0], {
      clientType: 'cli',
      method: 'startTask',
      scope: { workspaceId: 'ws-obs', binding: 'alpha', sessionId: 'sess-1' },
    });
    await cli.taskStatus({ profilePath, sessionId: 'sess-1', jobId: started.jobId });
    assert.deepEqual(seen[1], {
      clientType: 'cli',
      method: 'taskStatus',
      scope: { workspaceId: 'ws-obs', binding: 'alpha', sessionId: 'sess-1' },
    });
    await assert.rejects(
      cli.startTask(startParams(profilePath, { sessionId: 'sess-denied', command: 'echo denied' })),
      error => error.code === 'SERVICE_FORBIDDEN',
    );
    assert.equal(seen.at(-1).method, 'startTask');
    assert.equal(seen.at(-1).scope.sessionId, 'sess-denied');
  }, {
    service: {
      authorizeScope: (hello, scope, method) => {
        seen.push({ clientType: hello.clientType, method, scope });
        if (scope.sessionId === 'sess-denied') throw new WaitServiceError('SERVICE_FORBIDDEN', 'scope denied');
      },
    },
  });
});

it('applies binding command whitelist and blacklist through the isolated runtime wrapper', async () => {
  await withRoot('policy', async ({ root }) => {
    const profilePath = await writeWorkspace(root);
    await writeFile(join(root, 'ssh.json'), JSON.stringify({
      conn: {
        host: '127.0.0.1', port: 1, username: 'tester', password: 'fixture-only',
        commandWhitelist: ['^echo .*$'], commandBlacklist: ['secret'],
      },
    }));
    const stateDir = join(root, 'service');
    const service = new WaitService({
      stateDir,
      idleTimeoutMs: 60000,
      heartbeatIntervalMs: 60000,
      processStartTime: 'test:policy',
      observation: observationOptions(undefined, {}),
    });
    const clients = [];
    try {
      await service.start();
      const cli = await connectWaitService({
        stateDir, clientType: 'cli', connectTimeoutMs: 1000, requestTimeoutMs: 4000,
      });
      clients.push(cli);
      await assert.rejects(
        cli.startTask(startParams(profilePath, { command: 'rm -rf /tmp/x' })),
        error => {
          assert.equal(error.code, 'COMMAND_VALIDATION_FAILED');
          assert.match(error.message, /whitelist/i);
          return true;
        },
      );
      await assert.rejects(
        cli.startTask(startParams(profilePath, { command: 'echo secret' })),
        error => {
          assert.equal(error.code, 'COMMAND_VALIDATION_FAILED');
          assert.match(error.message, /blacklist/i);
          return true;
        },
      );
      assert.deepEqual(await readdir(join(stateDir, 'inbox')), []);
      assert.equal(await exists(join(root, 'state')), false, 'denied commands never create task state');
    } finally {
      for (const client of clients) client.close();
      await service.stop({ force: true }).catch(() => {});
    }
  });
});

it('returns at most 65536 displayed output bytes across both streams and reports omitted bytes and offsets', async () => {
  await withTaskService('output-cap', async ({ profilePath, remote, connect }) => {
    const cli = await connect('cli');
    const started = await cli.startTask(startParams(profilePath, { command: 'big output' }));
    const stdout = Buffer.alloc(70000, 0x61);
    const stderr = Buffer.from('0123456789');
    remote.setOutput(started.jobId, { stdout, stderr });
    remote.complete(started.jobId, { exitCode: 0 });

    const result = await cli.waitTask({ profilePath, sessionId: 'sess-1', jobId: started.jobId });
    assert.equal(result.timedOut, false);
    assert.equal(result.stdoutOffset, 70000);
    assert.equal(result.stderrOffset, 10);
    assert.equal(result.maxDisplayBytes, 65536);
    assert.equal(result.displayedBytes, 65536);
    assert.equal(result.omitted, 70000 + 10 - 65536);
    const shownStdout = Buffer.from(result.stdout, 'base64');
    const shownStderr = Buffer.from(result.stderr, 'base64');
    assert.equal(shownStdout.length + shownStderr.length, 65536);
    assert.equal(shownStdout.length, 65536 - 10);
    assert.equal(shownStderr.length, 10);
    assert.ok(shownStdout.every(byte => byte === 0x61));
    assert.equal(shownStderr.toString('utf8'), '0123456789');
  });
});

it('serves concurrent waits, status, list, registration and starts without blocking one connection', async () => {
  await withTaskService('concurrent', async ({ profilePath, remote, connect }) => {
    const cli = await connect('cli');
    const first = await cli.startTask(startParams(profilePath, { command: 'first', intent: 'first task' }));
    const second = await cli.startTask(startParams(profilePath, { command: 'second', intent: 'second task' }));

    let firstSettled = false;
    const waitFirst = cli.waitTask({ profilePath, sessionId: 'sess-1', jobId: first.jobId });
    waitFirst.then(() => { firstSettled = true; });
    await waitUntil(() => remote.calls.some(call => call.action === 'output' && call.request?.jobId === first.jobId));

    // Every request below shares the same connection that is still awaiting waitFirst.
    const status = await cli.status();
    assert.equal(status.observedTasks, 2);
    const listed = await cli.list({ sessionId: 'sess-1' });
    assert.equal(listed.tasks.length, 2);
    const observed = await cli.taskStatus({ profilePath, sessionId: 'sess-1', jobId: first.jobId });
    assert.equal(observed.jobId, first.jobId);
    assert.equal(observed.state, 'running');
    const registration = createTaskObservationRegistration({
      profilePath,
      workspaceId: 'ws-obs',
      bindingName: 'alpha',
      sessionId: 'sess-1',
      jobId: first.jobId,
      intent: 'first task',
      createdAt: first.createdAt,
    });
    const duplicate = await cli.registerTask(registration);
    assert.equal(duplicate.status, 'already-observing');
    const third = await cli.startTask(startParams(profilePath, { command: 'third', intent: 'third task' }));
    const waitThird = cli.waitTask({ profilePath, sessionId: 'sess-1', jobId: third.jobId });

    const other = await connect('cli');
    const waitSecond = other.waitTask({ profilePath, sessionId: 'sess-1', jobId: second.jobId });
    await waitUntil(() => remote.calls.some(call => call.action === 'output' && call.request?.jobId === second.jobId)
      && remote.calls.some(call => call.action === 'output' && call.request?.jobId === third.jobId));
    assert.equal(firstSettled, false, 'long waits stay pending while other requests complete');

    remote.setOutput(first.jobId, { stdout: 'one' });
    remote.setOutput(second.jobId, { stdout: 'two' });
    remote.setOutput(third.jobId, { stdout: 'three' });
    const completedAt = Date.now() / 1000;
    remote.complete(first.jobId, { exitCode: 0, completedAt });
    remote.complete(second.jobId, { exitCode: 0, completedAt });
    remote.complete(third.jobId, { exitCode: 0, completedAt });
    const [firstResult, secondResult, thirdResult] = await Promise.all([waitFirst, waitSecond, waitThird]);
    assert.equal(Buffer.from(firstResult.stdout, 'base64').toString(), 'one');
    assert.equal(Buffer.from(secondResult.stdout, 'base64').toString(), 'two');
    assert.equal(Buffer.from(thirdResult.stdout, 'base64').toString(), 'three');
    assert.equal(firstResult.timedOut, false);
    assert.equal(secondResult.timedOut, false);
    assert.equal(thirdResult.timedOut, false);
  });
});

it('stops service-side waiting when the CLI disconnects while observation continues', async () => {
  await withTaskService('disconnect', async ({ profilePath, remote, stateDir, connect }) => {
    const cli = await connect('cli');
    const started = await cli.startTask(startParams(profilePath, { command: 'sleep 60', intent: 'disconnect' }));
    const waiting = await connect('cli');
    let rejected;
    const pending = waiting.waitTask({ profilePath, sessionId: 'sess-1', jobId: started.jobId })
      .catch(error => { rejected = error; });
    await waitUntil(() => remote.calls.some(call => call.action === 'output' && call.request?.jobId === started.jobId));
    waiting.close();
    await waitUntil(() => rejected !== undefined, 2000);
    assert.ok(rejected.code === 'SERVICE_DISCONNECTED' || rejected.code === 'SERVICE_PROTOCOL_ERROR', rejected.code);
    const outputCalls = () => remote.calls.filter(call => call.action === 'output' && call.request?.jobId === started.jobId).length;
    const afterClose = outputCalls();
    await realDelay(700);
    assert.equal(outputCalls(), afterClose, 'the aborted waiter stops polling output');

    remote.complete(started.jobId, { exitCode: 0, completedAt: Date.parse(started.createdAt) / 1000 + 1 });
    await waitUntil(async () => (await readCompletionEvents({ stateDir, env: {} })).events.length === 1, 4000);
    assert.equal((await readCompletionEvents({ stateDir, env: {} })).events[0].jobId, started.jobId);
    assert.equal(remote.actions().includes('cancel'), false, 'client disconnect never cancels the remote task');
    await pending;
  });
});

it('aborts active waits on stop without cancelling remote tasks and preserves observation state', async () => {
  await withTaskService('stop-force', async ({ profilePath, remote, stateDir, service, connect }) => {
    const cli = await connect('cli');
    const started = await cli.startTask(startParams(profilePath, { command: 'sleep 60', intent: 'force stop' }));
    const waiting = await connect('cli');
    const pending = waiting.waitTask({ profilePath, sessionId: 'sess-1', jobId: started.jobId });
    await waitUntil(() => remote.calls.some(call => call.action === 'output' && call.request?.jobId === started.jobId));
    const stopped = service.stop({ force: true });
    const error = await pending.then(() => undefined, failure => failure);
    await stopped;
    assert.ok(error, 'an active waiter must not resolve as success on force stop');
    assert.ok(['SERVICE_STOPPING', 'SERVICE_DISCONNECTED'].includes(error.code), error.code);
    assert.equal(remote.actions().includes('cancel'), false);
    assert.deepEqual(await readCompletionEvents({ stateDir, env: {} }).then(read => read.events), []);
    const inbox = await readdir(join(stateDir, 'inbox'));
    assert.equal(inbox.length, 1, 'stopping keeps the inbox registration for recovery');
  });

  await withTaskService('stop-drain', async ({ profilePath, remote, stateDir, service, connect }) => {
    const cli = await connect('cli');
    const started = await cli.startTask(startParams(profilePath, { command: 'sleep 60', intent: 'drain' }));
    const waiting = await connect('cli');
    const pending = waiting.waitTask({ profilePath, sessionId: 'sess-1', jobId: started.jobId });
    await waitUntil(() => remote.calls.some(call => call.action === 'output' && call.request?.jobId === started.jobId));
    let settled = false;
    const stopping = service.stop({ drain: true, timeoutMs: 3000 }).then(() => { settled = true; });
    const error = await pending.then(() => undefined, failure => failure);
    assert.ok(error);
    assert.ok(['SERVICE_STOPPING', 'SERVICE_DISCONNECTED'].includes(error.code), error.code);
    await realDelay(80);
    assert.equal(settled, false, 'drain waits for the observed task');
    remote.complete(started.jobId, { exitCode: 0, completedAt: Date.parse(started.createdAt) / 1000 + 1 });
    await Promise.race([
      stopping,
      realDelay(3000).then(() => { throw new Error('drain stop did not finish'); }),
    ]);
    assert.equal(remote.actions().includes('cancel'), false);
    const events = (await readCompletionEvents({ stateDir, env: {} })).events;
    assert.equal(events.length, 1);
    assert.equal(events[0].jobId, started.jobId);
    assert.deepEqual(await readdir(join(stateDir, 'inbox')), []);
  }, { observation: { deliveryWindowMs: 0 } });
});

it('reconciles taskAck with a racing completion event so an acknowledged task is never deliverable', async () => {
  await withTaskService('ack-race', async ({ profilePath, remote, stateDir, connect }) => {
    const cli = await connect('cli');
    const started = await cli.startTask(startParams(profilePath, { command: 'echo race', intent: 'race' }));
    // Complete and acknowledge immediately: either no event is written or any written event is confirmed.
    remote.complete(started.jobId, { exitCode: 0, completedAt: Date.parse(started.createdAt) / 1000 + 1 });
    await cli.taskAck({ profilePath, sessionId: 'sess-1', jobId: started.jobId });
    await realDelay(150);
    const read = await readCompletionEvents({ stateDir, env: {} });
    for (const event of read.events) {
      assert.notEqual(event.delivery.status, 'pending', 'acknowledged task must not leave a pending wake event');
      if (event.jobId === started.jobId) assert.equal(event.delivery.status, 'confirmed');
    }
    assert.equal((await cli.status()).pendingEvents, 0);
    await waitUntil(async () => (await cli.status()).observedTasks === 0);
    const extension = await connect('extension');
    assert.deepEqual((await extension.listDeliverableEvents()).events, []);
    assert.deepEqual(await readdir(join(stateDir, 'inbox')), []);
  });
});

it('waitTask retries transient connection errors and reaches the terminal result', async () => {
  await withTaskService('retry', async ({ profilePath, remote, stateDir, connect }) => {
    const cli = await connect('cli');
    const started = await cli.startTask(startParams(profilePath, { command: 'retry task', intent: 'retry' }));
    const waitPromise = cli.waitTask({ profilePath, sessionId: 'sess-1', jobId: started.jobId });
    const outputCalls = () => remote.calls.filter(call => call.action === 'output' && call.request?.jobId === started.jobId).length;
    await waitUntil(() => outputCalls() >= 1);
    remote.fail(started.jobId, Object.assign(new Error('SSH connection dropped'), {
      code: 'SSH_CONNECTION_FAILED',
      retriable: true,
    }));
    await waitUntil(() => outputCalls() >= 2, 4000);
    remote.clearError(started.jobId);
    remote.setOutput(started.jobId, { stdout: 'recovered\n' });
    remote.complete(started.jobId, { exitCode: 0, completedAt: Date.now() / 1000 });
    const result = await waitPromise;
    assert.equal(result.timedOut, false);
    assert.equal(result.task.state, 'exited');
    assert.equal(Buffer.from(result.stdout, 'base64').toString(), 'recovered\n');
    await waitUntil(async () => (await readCompletionEvents({ stateDir, env: {} })).events.length === 1, 4000);
  });
});

it('counts active waitTask requests as workload that blocks idle exit', async () => {
  await withTaskService('waiter-idle', async ({ profilePath, remote, connect, service }) => {
    const cli = await connect('cli');
    const started = await cli.startTask(startParams(profilePath, { command: 'sleep 60', intent: 'waiter lease' }));
    let closed = false;
    service.whenClosed.then(() => { closed = true; });
    const waiting = await connect('cli');
    let settled = false;
    const waitPromise = waiting.waitTask({ profilePath, sessionId: 'sess-1', jobId: started.jobId })
      .then(result => { settled = true; return result; });
    await waitUntil(() => remote.calls.some(call => call.action === 'output' && call.request?.jobId === started.jobId));
    await realDelay(600);
    assert.equal(closed, false, 'an active waiter keeps the service alive past the idle timeout');
    assert.equal(settled, false);
    assert.ok((await service.status).observedTasks >= 0);
    remote.complete(started.jobId, { exitCode: 0, completedAt: Date.now() / 1000 });
    const result = await waitPromise;
    assert.equal(result.task.state, 'exited');
    await Promise.race([
      service.whenClosed,
      realDelay(2500).then(() => { throw new Error('service did not idle-exit after the waiter finished'); }),
    ]);
    assert.equal(closed, true);
  }, {
    service: {
      idleTimeoutMs: 400,
      heartbeatIntervalMs: 60000,
      workload: { observedTasks: () => 0, activeTasks: () => 0, pendingEvents: () => 0 },
    },
    observation: { deliveryWindowMs: 0 },
  });
});

it('reuses an existing observation registration for wait and defaults new wait observations to CLI task', async () => {
  await withRoot('wait-reuse', async ({ root }) => {
    const profilePath = await writeWorkspace(root);
    const remote = taskRemote();
    const config = await loadWorkspaceConfig(profilePath);
    const localTasks = new TaskService({ call: (action, request) => remote.call(action, request) },
      config.localStateDir, config.identity);
    const first = await localTasks.start({ sessionId: 'sess-1', command: 'echo first', cwd: '/work', env: {} });
    const second = await localTasks.start({ sessionId: 'sess-1', command: 'echo second', cwd: '/work', env: {} });
    remote.setTask(first.jobId, { state: 'running' });
    remote.setTask(second.jobId, { state: 'running' });
    const stateDir = join(root, 'service');
    const existing = createTaskObservationRegistration({
      profilePath,
      workspaceId: 'ws-obs',
      bindingName: 'alpha',
      sessionId: 'sess-1',
      jobId: first.jobId,
      intent: 'mcp intent',
      createdAt: first.createdAt,
    });
    await writeTaskObservationRegistration(existing, { stateDir, env: {} });
    const { createRuntime } = await taskRuntimeFactory(remote);
    const service = new WaitService({
      stateDir,
      idleTimeoutMs: 60000,
      heartbeatIntervalMs: 60000,
      processStartTime: 'test:wait-reuse',
      observation: observationOptions(createRuntime, {
        pollIntervalMs: 10,
        inboxScanIntervalMs: 15,
        retryBaseMs: 15,
        retryMaxMs: 60,
        deliveryWindowMs: 60000,
      }),
    });
    const clients = [];
    try {
      await service.start();
      const cli = await connectWaitService({
        stateDir, clientType: 'cli', connectTimeoutMs: 1000, requestTimeoutMs: 4000,
      });
      clients.push(cli);
      const waitFirst = cli.waitTask({ profilePath, sessionId: 'sess-1', jobId: first.jobId });
      const waitSecond = cli.waitTask({ profilePath, sessionId: 'sess-1', jobId: second.jobId });
      await waitUntil(() => remote.calls.some(call => call.action === 'output' && call.request?.jobId === first.jobId)
        && remote.calls.some(call => call.action === 'output' && call.request?.jobId === second.jobId));
      const inbox = await readdir(join(stateDir, 'inbox'));
      assert.equal(inbox.length, 2);
      assert.ok(inbox.includes(`${existing.registrationId}.json`));
      const secondFile = inbox.find(name => name !== `${existing.registrationId}.json`);
      const secondRegistration = JSON.parse(await readFile(join(stateDir, 'inbox', secondFile), 'utf8'));
      assert.equal(secondRegistration.jobId, second.jobId);
      assert.equal(secondRegistration.sessionId, 'sess-1');
      assert.equal(secondRegistration.intent, 'CLI task');

      remote.setOutput(first.jobId, { stdout: 'one' });
      remote.setOutput(second.jobId, { stdout: 'two' });
      const completedAt = Date.now() / 1000;
      remote.complete(first.jobId, { exitCode: 0, completedAt });
      remote.complete(second.jobId, { exitCode: 0, completedAt });
      const [firstResult, secondResult] = await Promise.all([waitFirst, waitSecond]);
      assert.equal(Buffer.from(firstResult.stdout, 'base64').toString(), 'one');
      assert.equal(Buffer.from(secondResult.stdout, 'base64').toString(), 'two');
      await waitUntil(async () => (await readCompletionEvents({ stateDir, env: {} })).events.length === 2);
      const events = (await readCompletionEvents({ stateDir, env: {} })).events;
      assert.equal(events.find(event => event.jobId === first.jobId).intent, 'mcp intent');
      assert.equal(events.find(event => event.jobId === second.jobId).intent, 'CLI task');
    } finally {
      for (const client of clients) client.close();
      await service.stop({ force: true }).catch(() => {});
    }
  });
});

it('starts a task through the isolated runtime, records observation and serves wait/status/cancel/ack', async () => {
  await withTaskService('lifecycle', async ({ root, profilePath, remote, tracker, stateDir, connect, service }) => {
    const cli = await connect('cli');
    const started = await cli.startTask(startParams(profilePath, {
      command: 'printf "CLI_OK\\n"; exit 7',
      cwd: 'sub/dir',
      env: { FOO: 'bar' },
      executionTimeoutMs: 1234,
      maxOutputBytes: 4321,
      intent: 'run the test suite',
    }));
    assert.equal(typeof started.jobId, 'string');
    assert.equal(started.workspaceId, 'ws-obs');
    assert.equal(started.binding, 'alpha');
    assert.equal(started.sessionId, 'sess-1');
    assert.equal(started.intent, 'run the test suite');
    assert.equal(started.observation.registered, true);
    assert.equal(started.observation.status, 'observing');
    assert.equal(started.observation.observing, true);
    assert.equal(started.observation.jobId, started.jobId);
    assert.equal(started.observation.workspaceId, 'ws-obs');
    assert.equal(started.observation.binding, 'alpha');
    assert.equal(started.observation.sessionId, 'sess-1');
    assert.equal(tracker.created.length, 1, 'the isolated runtime is created once per profile');
    assert.equal(tracker.created[0], profilePath);

    const registerCall = remote.calls.find(call => call.action === 'task_register');
    assert.equal(registerCall.request.protocol, 2);
    assert.equal(registerCall.request.command, 'printf "CLI_OK\\n"; exit 7');
    assert.equal(registerCall.request.cwd, '/work/sub/dir');
    assert.deepEqual(registerCall.request.env, { FOO: 'bar' });
    assert.equal(registerCall.request.executionTimeoutMs, 1234);
    assert.equal(registerCall.request.maxOutputBytes, 4321);
    const startIndex = remote.calls.findIndex(call => call.action === 'task_start');
    assert.ok(startIndex > remote.calls.findIndex(call => call.action === 'task_register'));
    assert.equal(remote.calls[startIndex].request.jobId, started.jobId);

    const inbox = await readdir(join(stateDir, 'inbox'));
    assert.deepEqual(inbox, [`${started.observation.registrationId}.json`]);
    const storedRegistration = JSON.parse(await readFile(
      join(stateDir, 'inbox', `${started.observation.registrationId}.json`), 'utf8'));
    assert.equal(storedRegistration.profilePath, profilePath);
    assert.equal(storedRegistration.workspaceId, 'ws-obs');
    assert.equal(storedRegistration.bindingName, 'alpha');
    assert.equal(storedRegistration.sessionId, 'sess-1');
    assert.equal(storedRegistration.jobId, started.jobId);
    assert.equal(storedRegistration.intent, 'run the test suite');
    assert.equal(storedRegistration.createdAt, started.createdAt);

    // The observer takes over immediately; the waiter sees the recorded running state.
    await waitUntil(async () => (await cli.list()).tasks.some(task => task.jobId === started.jobId && task.state === 'running'));
    const status = await cli.taskStatus({ profilePath, sessionId: 'sess-1', jobId: started.jobId });
    assert.equal(status.jobId, started.jobId);
    assert.equal(status.state, 'running');

    const waiting = cli.waitTask({ profilePath, sessionId: 'sess-1', jobId: started.jobId, waitTimeoutMs: 100 });
    const paused = await waiting;
    assert.equal(paused.timedOut, true);
    assert.equal(paused.task.jobId, started.jobId);
    assert.equal(remote.actions().includes('cancel'), false, 'wait timeout never cancels the remote task');

    // Complete the remote task with output and let the observer write the completion event.
    remote.setOutput(started.jobId, { stdout: 'CLI_OK\n', stderr: 'warn\n' });
    const completedAt = Date.parse(started.createdAt) / 1000 + 3;
    remote.complete(started.jobId, { exitCode: 7, completedAt });
    const result = await cli.waitTask({ profilePath, sessionId: 'sess-1', jobId: started.jobId, waitTimeoutMs: 5000 });
    assert.equal(result.timedOut, false);
    assert.equal(result.task.state, 'exited');
    assert.equal(result.task.exitCode, 7);
    assert.equal(Buffer.from(result.stdout, 'base64').toString('utf8'), 'CLI_OK\n');
    assert.equal(Buffer.from(result.stderr, 'base64').toString('utf8'), 'warn\n');
    assert.equal(result.stdoutOffset, 7);
    assert.equal(result.stderrOffset, 5);
    assert.equal(result.omitted, 0);

    const read = await readCompletionEvents({ stateDir, env: {} });
    // TaskService.status derives eventId from the binding identity, not the profile workspaceId.
    const config = await loadWorkspaceConfig(profilePath);
    const derivedEventId = createHash('sha256')
      .update(JSON.stringify([config.identity, started.jobId, 'exited', completedAt]))
      .digest('hex');
    await waitUntil(async () => (await readCompletionEvents({ stateDir, env: {} })).events.length === 1);
    const event = (await readCompletionEvents({ stateDir, env: {} })).events[0];
    assert.equal(event.eventId, derivedEventId);
    assert.equal(event.jobId, started.jobId);
    assert.equal(event.sessionId, 'sess-1');
    assert.equal(event.intent, 'run the test suite');
    assert.equal(event.commandPreview, 'printf "CLI_OK\\n"; exit 7');
    assert.equal(event.state, 'exited');
    assert.equal(event.exitCode, 7);
    assert.equal(event.delivery.status, 'pending');
    assert.deepEqual(await readdir(join(stateDir, 'inbox')), []);
    await waitUntil(async () => {
      const listed = await cli.list({ sessionId: 'sess-1' });
      return listed.events.length === 1 && listed.events[0].delivery.status === 'pending';
    });
    assert.equal(read.issues.length, 0);

    // Acknowledgement flips the completion event to confirmed so it is no longer deliverable.
    const acked = await cli.taskAck({ profilePath, sessionId: 'sess-1', jobId: started.jobId });
    assert.deepEqual(acked, { acknowledged: true, jobId: started.jobId });
    const storedEvent = await getCompletionEvent(derivedEventId, { stateDir, env: {} });
    assert.equal(storedEvent.delivery.status, 'confirmed');
    const ackFile = JSON.parse(await readFile(
      join(identityStateDirectory((await loadWorkspaceConfig(profilePath)).localStateDir,
        (await loadWorkspaceConfig(profilePath)).identity), 'tasks', started.jobId, 'ack.json'), 'utf8'));
    assert.equal(ackFile.jobId, started.jobId);
    await waitUntil(async () => (await cli.status()).pendingEvents === 0);
    const finalList = await cli.list();
    assert.deepEqual(finalList.tasks, []);
    assert.equal(finalList.events[0].delivery.status, 'confirmed');
    const extension = await connect('extension');
    assert.deepEqual((await extension.listDeliverableEvents()).events, []);
    assert.equal(remote.actions().includes('cancel'), false);

    // Cancel path: a running task is cancelled through the service and stays scoped to its session.
    const second = await cli.startTask(startParams(profilePath, { command: 'sleep 60', intent: 'cancel me' }));
    const cancelled = await cli.taskCancel({ profilePath, sessionId: 'sess-1', jobId: second.jobId });
    assert.equal(cancelled.jobId, second.jobId);
    assert.equal(cancelled.state, 'cancelled');
    const secondResult = await cli.waitTask({ profilePath, sessionId: 'sess-1', jobId: second.jobId, waitTimeoutMs: 5000 });
    assert.equal(secondResult.timedOut, false);
    assert.equal(secondResult.task.state, 'cancelled');
    const secondAck = await cli.taskAck({ profilePath, sessionId: 'sess-1', jobId: second.jobId });
    assert.deepEqual(secondAck, { acknowledged: true, jobId: second.jobId });
    assert.equal(remote.actions().includes('ack'), true);
    await waitUntil(async () => (await service.status).observedTasks === 0);
  });
});
