import test from 'node:test';
import assert from 'node:assert/strict';
import { fixedCommands, summarize, eventTiming, localEvent } from '../scripts/probes/v5-latency.mjs';

test('short-command probe records inline hits, charges a miss to the original job and never resubmits', async () => {
  const { readCommand } = await import('../scripts/probes/v5-latency.mjs');
  for (const hit of [true, false]) {
    const calls = [], row = {};
    const call = async (tool, args) => {
      calls.push([tool, args]);
      const done = { jobId: 'once', state: 'exited', exitCode: 0, stdout: { text: 'ok' } };
      if (tool === 'bash') return hit ? done : { jobId: 'once', state: 'starting', observing: true };
      if (tool === 'wait') return { task: done };
      if (tool === 'output') return done;
      throw new Error('unexpected call');
    };
    const output = await readCommand(call, 'echo ok', row);
    assert.equal(output.stdout.text, 'ok');
    assert.equal(row.quickHit, hit);
    assert.deepEqual(calls[0][1], { command: 'echo ok', intent: 'SSH latency probe' });
    assert.deepEqual(calls.map(c => c[0]), hit ? ['bash'] : ['bash', 'wait', 'output']);
    for (const [, args] of calls.slice(1)) assert.equal(args.jobId, 'once');
  }
});

test('latency probe forces background for event pairs only when supported, preserving older bundles', async () => {
  const { probeMode } = await import('../scripts/probes/v5-latency.mjs');
  for (const settings of [{}, { events: true }, { quick: true }, { background: true }]) {
    assert.deepEqual(probeMode(settings, { background: {}, quick: {} }),
      settings.events || settings.background ? { background: true } : settings.quick ? { quick: true } : {});
    assert.deepEqual(probeMode(settings, { quick: {} }), settings.quick ? { quick: true } : {});
  }
});

test('latency probe only measures fixed read-only commands inside the selected workspace', () => {
  assert.deepEqual(fixedCommands('unit_test_cases/'), { echo: 'echo ok', ls: "ls -1 -- 'unit_test_cases/'" });
  for (const bad of ['../other', '/home', 'a/../b', '$(cmd)', 'x; echo injection', "a'b", '']) {
    assert.throws(() => fixedCommands(bad));
  }
});

test('offline completion inspection reports only durations, without a bundle, SSH or raw task identifiers', async t => {
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { execFileSync } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const root = await mkdtemp(join(tmpdir(), 'perf-offline-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, 'completion.json');
  await writeFile(file, JSON.stringify({ jobId: 'not-public', state: 'exited', createdAt: 1, startedAt: 1.125,
    completedAt: 21.125, reason: 'sensitive', command: 'never print this' }));
  const cli = fileURLToPath(new URL('../scripts/probes/v5-latency.mjs', import.meta.url));
  const data = execFileSync(process.execPath, [cli, '--completion', file], { encoding: 'utf8' });
  assert.deepEqual(JSON.parse(data), { workerStartupMs: 125, workerMs: 20000 });
});

test('a short wait timeout uses the matching local event, never another SSH query', async t => {
  const { mkdtemp, mkdir, writeFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { performance } = await import('node:perf_hooks');
  const home = await mkdtemp(join(tmpdir(), 'latency-event-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const events = join(home, 'service', 'events');
  const job = join(home, 'tasks', 'job-id');
  await mkdir(events, { recursive: true });
  await mkdir(job, { recursive: true });
  await writeFile(join(events, 'another.json'), JSON.stringify({ jobId: 'other', exitCode: 1 }));
  await writeFile(join(job, 'completion.json'), JSON.stringify({
    jobId: 'job-id', createdAt: 100, startedAt: 100.1, completedAt: 120.1,
  }));
  await writeFile(join(events, 'event.json'), JSON.stringify({ jobId: 'job-id', state: 'exited', exitCode: 0 }));
  const start = performance.now() - 22000;
  const r = await localEvent(home, join(home, 'tasks'), 'job-id', start, start+300, start+900);
  assert.equal(r.workerMs, 20000);
  assert.equal(r.workerStartupMs, 100);
  assert.ok(r.minLagMs >= 1000 && r.maxLagMs >= 1600);
  await assert.rejects(localEvent(home, join(home, 'tasks'), '../bad', start, start, start), /BAD_JOB/);
});

test('event lag uses a clock-independent interval, not a client minus server timestamp', () => {
  const { workerMs, workerStartupMs, minLagMs, maxLagMs } = eventTiming(100, 300, 900,
    { createdAt: 1700000000, startedAt: 1700000000.125, completedAt: 1700000000.25 });
  assert.deepEqual([workerMs, workerStartupMs, minLagMs, maxLagMs], [125, 125, 350, 550]);
  assert.throws(() => eventTiming(100, 300, 900, { createdAt: 1, startedAt: 3, completedAt: 2 }));
});

test('latency summary separates host, command and temperature and keeps hook time inside total', () => {
  const row = { host: 'codex', command: 'echo', mode: 'warm', toOutputMs: 17, totalMs: 20, hookMs: 3 };
  const data = summarize([row, { ...row, totalMs: 30 }, { ...row, host: 'zcode' },
    { ...row, command: 'ls' }, { ...row, mode: 'cold' }, { ...row, failed: true, totalMs: 999 }]);
  assert.equal(data.length, 4);
  assert.equal(data[0].n, 2);
  assert.equal(data[0].failures, 1);
  assert.equal(data[0].median.totalMs, 25);
  assert.equal(data[0].median.hookMs, 3);
  assert.equal(data[0].median.toOutputMs, 17);
});
