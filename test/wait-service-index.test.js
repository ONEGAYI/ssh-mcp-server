import assert from 'node:assert/strict';
import { it } from 'node:test';
import fs from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { join, basename, dirname } from 'node:path';
import { z } from 'zod';
import { makeRoot, removeRoot, writeProfile, writeSshConfig, writeEvent } from './fixtures/plugin-hooks.mjs';
import { identityStateDirectory, loadWorkspaceConfig } from '../build/config/workspace.js';
import { TaskService } from '../build/services/task-service.js';
import { registerWorkspaceToolset } from '../build/core/workspace-tools.js';
import { TaskObservationEngine } from '../build/services/wait-service-observation.js';
import { createTaskObservationRegistration, writeTaskObservationRegistration } from '../build/services/wait-service-inbox.js';
import { createCompletionEvent } from '../build/services/wait-service-events.js';

async function fixture(t) {
  const root = await makeRoot('index');
  const stateDir = join(root, 'service');
  const prev = process.env.SSH_MCP_SERVICE_STATE_DIR;
  process.env.SSH_MCP_SERVICE_STATE_DIR = stateDir;
  t.after(async () => {
    if (prev === undefined) delete process.env.SSH_MCP_SERVICE_STATE_DIR;
    else process.env.SSH_MCP_SERVICE_STATE_DIR = prev;
    await removeRoot(root);
  });
  await writeSshConfig(root);
  const profilePath = await writeProfile(root);
  const config = await loadWorkspaceConfig(profilePath, 'zcode');
  const tasks = new TaskService({}, config.localStateDir, config.identity);
  const engine = new TaskObservationEngine({ stateDir, inboxScanIntervalMs: 60_000 });
  const taskDir = id => join(identityStateDirectory(config.localStateDir, config.identity), 'tasks', id);
  const eventsDir = engine.paths.eventsDir;
  await fs.mkdir(eventsDir, { recursive: true });
  const meta = { profilePath, workspaceId: config.workspaceId, sessionId: 'own', intent: 'test' };
  const ids = Array.from({ length: 79 }, (_, i) => 'job-' + String(i).padStart(2, '0'));
  const eventPaths = [];
  for (const [i, jobId] of ids.entries()) {
    const createdAt = new Date(Date.now() - 10000 + i).toISOString();
    await fs.mkdir(taskDir(jobId), { recursive: true });
    await fs.writeFile(join(taskDir(jobId), 'record.json'), JSON.stringify({
      schemaVersion: 1, workspaceId: config.identity, sessionId: 'own', jobId, createdAt,
      wakeEligible: true, command: 'true', cwd: '/work',
    }));
    const event = createCompletionEvent({ ...meta, jobId, createdAt, completedAt: createdAt,
      eventId: i.toString(16).padStart(64, '0'), commandPreview: 'true', state: 'exited' });
    eventPaths.push(join(eventsDir, event.eventId + '.json'));
    await fs.writeFile(eventPaths[i], JSON.stringify(event));
  }
  const calls = {};
  registerWorkspaceToolset({ registerTool(name, schema, handler) { calls[name] = handler; } }, {
    sessionIdSchema: z.string().optional(), bindingSchema: z.string().optional(),
    resolveContext: async () => ({ runtime: { tasks, config } }), resolveSessionId: input => input.sessionId,
  });
  const pending = async (offset = 0, sessionId = 'own') => {
    const reply = await calls.remote_pending({ offset, sessionId }, {});
    assert.ok(!reply.isError, reply.content[0].text);
    return JSON.parse(reply.content[0].text);
  };
  const counts = { record: 0, ack: 0, event: 0, eventStat: 0, scans: 0 };
  for (const key of ['readFile', 'stat', 'readdir']) {
    const original = fs[key];
    fs[key] = async (path, ...args) => {
      if (typeof path === 'string' && path.startsWith(root)) {
        if (key === 'readdir' && path === eventsDir) counts.scans++;
        if (key === 'stat' && dirname(path) === eventsDir) counts.eventStat++;
        if (key === 'readFile') {
          if (dirname(path) === eventsDir) counts.event++;
          if (basename(path) === 'ack.json') counts.ack++;
          if (basename(path) === 'record.json') counts.record++;
        }
      }
      return original(path, ...args);
    };
    t.after(() => { fs[key] = original; syncBuiltinESMExports(); });
  }
  syncBuiltinESMExports();
  const sample = label => {
    const snapshot = { ...counts };
    console.log(label, snapshot);
    for (const key of Object.keys(counts)) counts[key] = 0;
    return snapshot;
  };
  return { tasks, pending, engine, taskDir, eventPaths, ids, meta, sample, stateDir };
}

it('fresh Stop and Prompt processes skip unchanged foreign and acknowledged history but detect replacements', async t => {
  const { taskDir, eventPaths, ids, meta, stateDir, sample } = await fixture(t);
  const { runUserPromptSubmitInput, runStopHookInput } = await import('../build/cli/plugin-hook.js');
  const config = await loadWorkspaceConfig(meta.profilePath, 'zcode');
  const root = dirname(meta.profilePath);
  const env = { ...process.env, HOME: root, USERPROFILE: root, SSH_MCP_SERVICE_STATE_DIR: stateDir };
  const status = async () => ({ running: false, service: null });
  const deps = { env, getServiceStatus: status, ensureService: status };
  const event = { cwd: root, session_id: 'own' };
  const stop = () => runStopHookInput({ ...event, hook_event_name: 'Stop' }, deps);
  const prompt = async () => (await runUserPromptSubmitInput(
    { ...event, hook_event_name: 'UserPromptSubmit' }, deps)).hookSpecificOutput.additionalContext;
  const record = id => join(taskDir(id), 'record.json');
  const ack = id => join(taskDir(id), 'ack.json');
  const { taskOriginFor } = await import('../build/services/task-origin.js');
  const origin = await taskOriginFor(config, 'zcode');
  await Promise.all(eventPaths.map(file => fs.unlink(file)));
  for (const [index, jobId] of ids.entries()) {
    const row = JSON.parse(await fs.readFile(record(jobId)));
    await fs.writeFile(record(jobId), JSON.stringify({ ...row, origin, protocol: 2, schemaVersion: 2,
      sessionId: index % 2 ? 'foreign' : 'own', command: 'private-command', env: { secret: 'not-in-cache' } }));
    if (!(index % 2)) await fs.writeFile(ack(jobId), JSON.stringify({ jobId, acknowledgedAt: row.createdAt }));
  }
  sample('seed');
  assert.equal((await stop()).workFound, false);
  assert.equal(sample('cold Stop').record, ids.length);
  assert.doesNotMatch(await prompt(), /未确认任务/);
  const warm = sample('warm Prompt');
  assert.equal(warm.record + warm.ack, 0);
  const cache = join(dirname(taskDir(ids[0])), '.hook-index.json');
  assert.doesNotMatch(await fs.readFile(cache, 'utf8'), /private-command|not-in-cache|\/work/);
  const changed = record(ids[1]);
  const row = JSON.parse(await fs.readFile(changed));
  await fs.writeFile(changed + '.new', JSON.stringify({ ...row, sessionId: 'own' }));
  await fs.rename(changed + '.new', changed);
  await fs.unlink(ack(ids[0]));
  await fs.writeFile(ack(ids[2]), '{broken');
  await fs.writeFile(record(ids[3]), '{broken');
  const digest = await prompt();
  for (const id of ids.slice(0,3)) assert.ok(digest.includes(id), digest);
  assert.match(digest, /无法读取/);
  assert.doesNotMatch(digest, /job-04|job-05/);
  await fs.writeFile(cache, '{broken');
  assert.equal((await stop()).workFound, true, 'a corrupt projection is never a negative result');
});

it('offline prompt does not reopen the entire completion ledger just to show service status', async t => {
  const { meta, stateDir, sample } = await fixture(t);
  const { runUserPromptSubmitInput } = await import('../build/cli/plugin-hook.js');
  const cwd = dirname(meta.profilePath);
  const env = { ...process.env, HOME: cwd, USERPROFILE: cwd, SSH_MCP_SERVICE_STATE_DIR: stateDir };
  await runUserPromptSubmitInput({ cwd, session_id: 'unrelated', hook_event_name: 'UserPromptSubmit' }, { env });
  assert.equal(sample('offline idle').scans, 1);
});

it('reuses the task summary index without borrowing another origin or its receipts', async t => {
  const { tasks, taskDir, eventPaths, ids, pending } = await fixture(t);
  const origin = { host: 'codex', environmentId: 'a'.repeat(64), bindingKey: 'b'.repeat(64) };
  const path = join(taskDir(ids[0]), 'record.json');
  const task = JSON.parse(await fs.readFile(path));
  await fs.unlink(eventPaths[0]);
  await fs.writeFile(path, JSON.stringify({ ...task, schemaVersion: 2, protocol: 2, origin, wakeEligible: false }));
  const own = await tasks.pendingSummaries('own', origin);
  assert.deepEqual(own.records.map(row => row.jobId), [ids[0]]);
  assert.deepEqual([...own.acknowledgements.keys()], [ids[0]]);
  assert.equal((await tasks.pendingSummaries('own')).acknowledgements.has(ids[0]), false);
  assert.equal((await pending()).tasks[0].jobId, ids[1]);
  assert.equal((await tasks.pendingSummaries('own', { ...origin, environmentId: 'c'.repeat(64) })).records.length, 0);
});

it('does not discard a scoped inbox row or join it to a legacy event with the same ids', async t => {
  const { engine, meta, stateDir, ids } = await fixture(t);
  const origin = { host: 'codex', environmentId: 'a'.repeat(64), bindingKey: 'b'.repeat(64) };
  await writeTaskObservationRegistration(createTaskObservationRegistration({ ...meta, jobId: ids[0], origin }), { stateDir });
  try {
    await engine.start();
    const { tasks } = await engine.list();
    assert.equal(tasks.length, 1);
    assert.equal(tasks[0].eventId, null);
    assert.deepEqual(tasks[0].origin, origin);
  } finally {
    await engine.stop({ force: true });
  }
});

it('remote_pending reuses validated pages, checks acknowledgements once and keeps external changes live', async t => {
  const { pending, taskDir, eventPaths, ids, sample, stateDir, meta } = await fixture(t);
  const first = await pending();
  assert.equal(first.nextOffset, 50);
  const cold = sample('pending cold');
  const next = await pending(first.nextOffset);
  assert.equal(next.tasks.length, 29);
  const warm = sample('pending next');
  assert.equal(cold.ack, 79);
  assert.equal(warm.record + warm.event, 0);
  assert.equal(warm.ack, 79);

  const ack = join(taskDir(ids[0]), 'ack.json');
  const record = join(taskDir(ids[1]), 'record.json');
  await fs.writeFile(ack, JSON.stringify({ jobId: ids[0], acknowledgedAt: 'now' }));
  const original = JSON.parse(await fs.readFile(record));
  await fs.writeFile(record + '.tmp', JSON.stringify({ ...original, sessionId: 'new' }));
  await fs.rename(record + '.tmp', record);
  await fs.unlink(eventPaths[1]);
  const event = JSON.parse(await fs.readFile(eventPaths[2]));
  event.delivery.status = 'confirmed';
  await fs.writeFile(eventPaths[2], JSON.stringify(event));
  await writeEvent(stateDir, meta.profilePath, { jobId: 'only-event', sessionId: 'own' });
  const changed = await pending();
  assert.equal(changed.tasks[0].jobId, ids[3]);
  assert.ok((await pending(50)).tasks.some(item => item.jobId === 'only-event'));
  assert.deepEqual((await pending(0, 'new')).tasks.map(item => item.jobId), [ids[1]]);
  await fs.writeFile(ack, '{');
  await fs.writeFile(record, '{');
  const corrupt = await pending();
  assert.equal(corrupt.tasks[0].jobId, ids[0]);
  assert.equal(corrupt.registryIssueCount, 2);
});

it('observer shares one ledger scan across expiry and list; new registrations only open unknown identities', async t => {
  const { engine, taskDir, eventPaths, ids, meta, stateDir, sample } = await fixture(t);
  assert.equal((await engine.list()).events.length, 79);
  const first = sample('list cold');
  assert.equal((await engine.list({ sessionId: 'foreign' })).events.length, 0);
  const warm = sample('list warm');
  const admit = jobId => engine.registerObservation(createTaskObservationRegistration({ ...meta, jobId }));
  for (let i = 0; i < 10; i++) assert.equal((await admit('new-' + i)).status, 'observing');
  const admissions = sample('10 new jobs');
  assert.equal(first.scans, 1);
  assert.equal(first.event, 79);
  assert.equal(warm.event, 0);
  assert.equal(admissions.event + admissions.eventStat, 0);

  await writeEvent(stateDir, meta.profilePath, { jobId: 'external', sessionId: 'own' });
  assert.equal((await admit('external')).status, 'existing-event');
  await fs.unlink(eventPaths[0]);
  assert.equal((await admit(ids[0])).status, 'observing');
  const content = await fs.readFile(eventPaths[1]);
  await fs.writeFile(eventPaths[1], '{');
  const partial = await engine.list();
  assert.equal(partial.events.length, 78);
  assert.ok(partial.issues.some(issue => issue.code === 'INVALID_JSON'));
  await fs.writeFile(eventPaths[1], content);
  await fs.writeFile(join(taskDir(ids[1]), 'ack.json'), JSON.stringify({ jobId: ids[1], acknowledgedAt: 'now' }));
  const restored = await engine.list();
  assert.equal(restored.events.length, 79);
  assert.equal(restored.events.find(event => event.jobId === ids[1]).delivery.status, 'confirmed');
});

it('keeps scanning the inbox without rechecking cold events and their acks every second', async t => {
  const { stateDir, eventPaths, ids, taskDir, sample, meta } = await fixture(t);
  // Real long jobs remain registered in the inbox until they finish.
  await writeTaskObservationRegistration(createTaskObservationRegistration({ ...meta, jobId: 'ongoing' }), { stateDir });
  for (const path of eventPaths) {
    const event = JSON.parse(await fs.readFile(path));
    event.delivery = event.jobId === ids[0]
      ? { status: 'deferred', attempts: 1, outcome: 'unknown', requestId: 'lost', wakePending: true }
      : { status: 'deferred', attempts: 0, coveredAt: event.completedAt };
    await fs.writeFile(path, JSON.stringify(event));
  }
  const engine = new TaskObservationEngine({
    stateDir, inboxScanIntervalMs: 15,
    sharedRuntime: async () => { throw new Error('offline fixture'); },
  });
  let inbox = 0;
  const readdir = fs.readdir;
  const mock = t.mock.method(fs, 'readdir', async (path, ...args) => {
    if (path === engine.paths.inboxDir) inbox++;
    return readdir(path, ...args);
  });
  syncBuiltinESMExports();
  try {
    await engine.start();
    inbox = 0;
    sample('startup + fixtures');
    const deadline = Date.now() + 3000;
    while (inbox < 3 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
    assert.ok(inbox >= 3);
    const idle = sample('idle maintenance');
    assert.equal(idle.eventStat + idle.ack + idle.scans, 0);
    await fs.writeFile(join(taskDir(ids[0]), 'ack.json'), JSON.stringify({ jobId: ids[0], acknowledgedAt: 'now' }));
    assert.equal((await engine.list()).events.find(e => e.jobId === ids[0]).delivery.status, 'confirmed');
  } finally {
    await engine.stop({ force: true });
    mock.mock.restore();
    syncBuiltinESMExports();
  }
});

it('service startup resolves an inbox burst against one live ledger, then sees cross-process replacements', async t => {
  const { engine, eventPaths, ids, meta, stateDir, sample } = await fixture(t);
  for (const jobId of ids.slice(0, 10)) {
    await writeTaskObservationRegistration(createTaskObservationRegistration({ ...meta, jobId }), { stateDir });
  }
  sample('before startup');
  try {
    await engine.start();
    assert.equal(engine.observedTasks(), 0);
    assert.equal(engine.pendingEvents(), 79);
    const start = sample('10 recoveries');
    assert.equal(start.scans, 1);
    assert.equal(start.event, 79);
    execFileSync(process.execPath, ['-e', `
      const fs = require('node:fs');
      const path = process.argv[1], times = fs.statSync(path);
      const text = fs.readFileSync(path, 'utf8').replace('"attempts":0', '"attempts":1');
      fs.writeFileSync(path + '.tmp', text);
      fs.utimesSync(path + '.tmp', times.atime, times.mtime);
      fs.renameSync(path + '.tmp', path);
    `, eventPaths[0]]);
    const listed = await engine.list();
    assert.equal(listed.events.find(row => row.jobId === ids[0]).delivery.attempts, 1);
    assert.equal(sample('single replacement').event, 1);
  } finally {
    await engine.stop({ force: true });
  }
});
