// Separate wait-service process, synthetic remote and notification transport.
// Exit between the accepted side effect and the driver's durable reply.
import assert from 'node:assert/strict';
import { appendFile, readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { loadWorkspaceConfig } from '../../build/config/workspace.js';
import { taskOriginFor } from '../../build/services/task-origin.js';
import { readCompletionEvents } from '../../build/services/wait-service-events.js';
import { WaitService } from '../../build/services/wait-service-server.js';
import { connectClient, fakeRemote, observationOptions, runtimeFactory, waitUntil, writeWorkspace } from './wait-service-observation.mjs';

const [mode, sessionId, targetId] = process.argv.slice(2);
const root = process.cwd(), stateDir = join(root, 'service');
assert.match(basename(root), /^ssh-mcp-obs-(crash|unknown)-/);
assert.ok(['crash', 'unknown', 'restart'].includes(mode));
const remote = fakeRemote();
const call = remote.call.bind(remote);
remote.call = async (action, ...args) => {
  if (action === 'task_register' || action === 'task_start') await appendFile('tasks', action + '\n');
  return call(action, ...args);
};
const { createRuntime } = runtimeFactory(remote);
const service = new WaitService({ stateDir, processStartTime: 'fixture',
  observation: observationOptions(createRuntime, { codexWake: {
    mergeMs: 0, pollMs: 20,
    resolve: async () => ({ targetId, executable: 'stub', codexHome: root }),
    async exchange(_, request, authorize) {
      if (!await authorize()) return 'revoked';
      await appendFile('calls', JSON.stringify(request) + '\n');
      if (mode === 'crash') process.exit(77);
      if (mode === 'unknown') throw new Error('Synthetic lost CLI reply');
      return 'completed';
    },
  } }),
});
const wakeState = async () => (await readCompletionEvents({ stateDir })).events[0]?.codexWake?.state;
await service.start();
const client = await connectClient(stateDir);
try {
  if (mode !== 'restart') {
    const profilePath = await writeWorkspace(root, { profile: { clients: ['codex'], codexIntegration: 'plugin' } });
    const origin = await taskOriginFor(await loadWorkspaceConfig(profilePath), 'codex', root);
    const { jobId } = await client.startTask({ profilePath, sessionId, origin, command: 'fixture' });
    remote.complete(jobId);
    await waitUntil(async () => await wakeState() === 'paused');
  } else {
    await waitUntil(async () => (await client.list()).events.length === 1);
    await waitUntil(async () => ['completed', 'paused'].includes(await wakeState()));
  }
} finally {
  client.close();
  await service.stop({ force: true });
}
assert.equal(await readFile('tasks', 'utf8'), 'task_register\ntask_start\n');
console.log(JSON.stringify((await readFile('calls', 'utf8')).trim().split('\n').map(JSON.parse)));
