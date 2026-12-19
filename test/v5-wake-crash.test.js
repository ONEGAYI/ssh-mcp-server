import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { readCompletionEvents } from '../build/services/wait-service-events.js';
import { baseEnv, withRoot } from './fixtures/wait-service-observation.mjs';

const fixture = fileURLToPath(new URL('./fixtures/v5-wake-crash.mjs', import.meta.url));

for (const mode of ['crash', 'unknown']) {
  test('Codex enqueue ' + mode + ': restarting the service never repeats the send or task', () =>
    withRoot(mode, async ({ root }) => {
      const thread = randomUUID(), target = randomUUID();
      const stateDir = join(root, 'service');
      const run = action => promisify(execFile)(process.execPath, [fixture, action, thread, target], {
        cwd: root, env: baseEnv({ HOME: root, USERPROFILE: root, CODEX_HOME: root }),
        windowsHide: true, timeout: 15000,
      });
      async function read() {
        const { events, issues } = await readCompletionEvents({ stateDir });
        assert.deepEqual(issues, []);
        assert.equal(events.length, 1);
        const [event] = events;
        assert.equal(event.sessionId, thread);
        return event;
      }
      if (mode === 'crash') await assert.rejects(run(mode), { code: 77 });
      else await run(mode);
      const before = await read();
      const wake = before.codexWake;
      assert.equal(wake.state, mode === 'crash' ? 'reserved' : 'paused');
      if (mode === 'unknown') assert.equal(wake.reason, 'enqueue');
      const { stdout } = await run('restart');
      const after = await read();
      assert.equal(after.jobId, before.jobId);
      assert.equal(after.eventId, before.eventId);
      assert.equal(after.codexWake.state, mode === 'crash' ? 'completed' : 'paused');
      const common = { threadId: thread, clientId: wake.clientId };
      const expected = [{ ...common, kind: 'enqueue' }];
      if (mode === 'crash') expected.push({ ...common, kind: 'receipt' });
      assert.deepEqual(JSON.parse(stdout), expected);
    }));
}
