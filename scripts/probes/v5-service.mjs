// Run only via python -I -B scripts/probes/v5-queue.py service after npm run build.
// Synthetic remote, real task lifecycle and CLI. Refuse to exercise an existing profile.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { realpath, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { basename, join } from 'node:path';
import { homedir } from 'node:os';
import { loadWorkspaceConfig } from '../../build/config/workspace.js';
import { taskOriginFor } from '../../build/services/task-origin.js';
import { enableCodexWake } from '../../build/services/codex-wake.js';
import { WaitService } from '../../build/services/wait-service-server.js';
import { getWaitServiceStatus, stopWaitService } from '../../build/services/wait-service-admin.js';
import { readCompletionEvents } from '../../build/services/wait-service-events.js';
import { fakeRemote, runtimeFactory, observationOptions, taskFakePreload, writeWorkspace, waitUntil } from '../../test/fixtures/wait-service-observation.mjs';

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
const cwd = join(root, 'workspace');
const env = { ...process.env, SSH_MCP_SERVICE_STATE_DIR: stateDir };
const mock = join(root, 'synthetic.mjs');
const complete = join(root, 'complete');
const pretool = fileURLToPath(new URL('../../build/cli/codex-pretool.js', import.meta.url));
const mcp = fileURLToPath(new URL('../../build/core/codex-server.js', import.meta.url));
// Both the plugin and its detached observer use the same synthetic SSH boundary.
// Hold the first two jobs until their registrations are visible to the service.
await writeFile(mock, taskFakePreload() + `
  import { existsSync } from 'node:fs';
  const original = RemoteAgentClient.prototype.call;
  RemoteAgentClient.prototype.call = async function (action, request) {
    if (action === 'status' && existsSync(${JSON.stringify(complete)})) {
      return { jobId: request.jobId, state: 'exited', exitCode: 0, completedAt: Date.now() / 1000 };
    }
    return original.call(this, action, request);
  };
`);
const args = ['--import', pathToFileURL(mock).href];
const client = new Client({ name: 'synthetic-probe', version: '1' });
const records = async () => {
  const { events, issues } = await readCompletionEvents({ stateDir });
  assert.equal(issues.length, 0);
  for (const event of events) {
    assert.deepEqual(event.origin, origin);
    assert.ok(event.codexWake);
    assert.notEqual(event.codexWake.state, 'paused', event.codexWake.reason);
  }
  return events.map(e => e.codexWake);
};
let service;
try {
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [...args, mcp], env, cwd }));
  assert.equal((await getWaitServiceStatus({ stateDir })).running, false);
  async function task() {
    const turn_id = randomUUID(), tool_use_id = randomUUID();
    const input = { command: 'synthetic', intent: 'synthetic' };
    const hook = { hook_event_name: 'PreToolUse', session_id: sessionId, turn_id, tool_use_id,
      tool_name: 'mcp__ssh_mcp_workspace__remote_bash', tool_input: input, cwd };
    const result = spawnSync(process.execPath, [...args, pretool], {
      env, cwd, input: JSON.stringify(hook), windowsHide: true, timeout: 8000,
    });
    assert.equal(result.status, 0);
    assert.equal((await getWaitServiceStatus({ stateDir })).running, true);
    const reply = await client.callTool({ name: 'remote_bash', arguments: input,
      _meta: { threadId: sessionId, callId: tool_use_id, 'x-codex-turn-metadata': { turn_id, thread_id: sessionId } } });
    assert.ok(!reply.isError);
    const task = JSON.parse(reply.content[0].text);
    assert.equal(task.sessionId, undefined);
    if (task.observing) {
      assert.equal(task.wake, 'opted_in');
      assert.equal(task.nextAction, 'work_or_yield');
    } else {
      assert.ok(existsSync(complete), 'first two commands must already be observed');
      assert.equal(task.registration.service.status, 'existing-event');
      assert.equal(task.nextAction, 'inspect_result');
    }
  }
  await task();
  await task();
  await writeFile(complete, '', { flag: 'wx' });
  await waitUntil(async () => (await records()).some(r => r.state === 'queued'), 18000, 100);
  await task();
  await waitUntil(async () => (await records()).length === 3);
  await client.close();
  await stopWaitService({ stateDir, force: true });
  await writeFile(join(root, 'queued'), '', { flag: 'wx' });
  service = new WaitService({ stateDir, processStartTime: 'synthetic', observation: observationOptions(
    runtimeFactory(fakeRemote()).createRuntime, { inboxScanIntervalMs: 100, codexWake: { pollMs: 500 } }) });
  await service.start();
  await waitUntil(async () => (await records()).filter(r => r.state === 'completed').length === 2, 34000, 200);
  const batches = (await records()).filter(r => r.state === 'completed').sort((a, b) => a.attemptedAt.localeCompare(b.attemptedAt));
  assert.notEqual(batches[0].clientId, batches[1].clientId);
  console.log(JSON.stringify({ batches: batches.map(r => r.eventIds.length), restarted: true, coldPreToolUse: true }));
} finally {
  await client.close();
  if (service) await service.stop({ force: true });
  else await stopWaitService({ stateDir, force: true });
}
