// Run only via python -I -B scripts/probes/v5-queue.py service after npm run build.
// Synthetic remote, real task lifecycle and CLI. Refuse to exercise an existing profile.
import assert from 'node:assert/strict';
import { realpath, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { homedir } from 'node:os';
import { loadWorkspaceConfig } from '../../build/config/workspace.js';
import { taskOriginFor } from '../../build/services/task-origin.js';
import { enableCodexWake } from '../../build/services/codex-wake.js';
import { WaitService } from '../../build/services/wait-service-server.js';
import { connectWaitService } from '../../build/services/wait-service-client.js';
import { readCompletionEvents } from '../../build/services/wait-service-events.js';
import { fakeRemote, runtimeFactory, observationOptions, writeWorkspace, waitUntil } from '../../test/fixtures/wait-service-observation.mjs';

const [cli, sessionId] = process.argv.slice(2);
const root = await realpath(process.cwd());
assert.match(basename(root), /^v5q-[\w-]+$/);
assert.equal(await realpath(homedir()), root);
assert.equal(await realpath(process.env.CODEX_HOME), join(root, 'home'));
const profilePath = await writeWorkspace(join(root, 'workspace'), {
  profile: { clients: ['codex'], codexIntegration: 'plugin' },
});
const grant = await enableCodexWake(profilePath, cli, async (_, challenge) => challenge);
assert.equal(grant.enabled, true);
const origin = await taskOriginFor(await loadWorkspaceConfig(profilePath), 'codex', process.env.CODEX_HOME);
const stateDir = join(root, 'service');
const remote = fakeRemote();
const { createRuntime } = runtimeFactory(remote);
const options = { stateDir, processStartTime: 'synthetic', observation: observationOptions(
  async path => {
    const runtime = await createRuntime(path);
    return { ...runtime, start: request => runtime.tasks.start(request) };
  }, { inboxScanIntervalMs: 100, codexWake: { pollMs: 500 } }) };
const records = async () => {
  const { events, issues } = await readCompletionEvents({ stateDir });
  assert.equal(issues.length, 0);
  for (const event of events) {
    assert.ok(event.codexWake);
    assert.notEqual(event.codexWake.state, 'paused', event.codexWake.reason);
  }
  return events.map(e => e.codexWake);
};
let service = new WaitService(options), client;
try {
  await service.start();
  client = await connectWaitService({ stateDir, clientType: 'cli' });
  async function task() {
    const { jobId } = await client.startTask({ profilePath, sessionId, origin, command: 'synthetic' });
    remote.complete(jobId);
  }
  await task();
  await task();
  await waitUntil(async () => (await records()).some(r => r.state === 'queued'), 18000, 100);
  await task();
  await waitUntil(async () => (await records()).length === 3);
  client.close();
  await service.stop({ force: true });
  await writeFile(join(root, 'queued'), '', { flag: 'wx' });
  service = new WaitService(options);
  await service.start();
  await waitUntil(async () => (await records()).filter(r => r.state === 'completed').length === 2, 34000, 200);
  const batches = (await records()).filter(r => r.state === 'completed').sort((a, b) => a.attemptedAt.localeCompare(b.attemptedAt));
  assert.notEqual(batches[0].clientId, batches[1].clientId);
  console.log(JSON.stringify({ batches: batches.map(r => r.eventIds.length), restarted: true }));
} finally {
  client?.close();
  await service.stop({ force: true });
}
