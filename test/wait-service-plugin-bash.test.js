import { it } from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { WaitService } from '../build/services/wait-service-server.js';
import { readCompletionEvents } from '../build/services/wait-service-events.js';
import {
  connectPluginClient,
  fakeRemote,
  observationOptions,
  parseToolResult,
  runtimeFactory,
  taskFakePreload,
  waitUntil,
  withRoot,
  writeWorkspace,
} from './fixtures/wait-service-observation.mjs';

it('remote_bash notifies a reachable service via IPC and falls back to inbox-only when the service is absent', async () => {
  await withRoot('remotebash-service', async ({ root, clients }) => {
    // The file name is authoritative even without an explicit bindingName.
    const profilePath = await writeWorkspace(root, { profile: { workspaceId: 'ws-bash', bindingName: undefined } });
    const stateDir = join(root, 'service-state');
    const remote = fakeRemote();
    const completedAt = Date.now() / 1000 + 1;
    remote.setTask('job-1', { jobId: 'job-1', state: 'exited', exitCode: 0, completedAt });
    const { createRuntime } = runtimeFactory(remote);
    const service = new WaitService({
      stateDir,
      idleTimeoutMs: 60000,
      heartbeatIntervalMs: 60000,
      processStartTime: 'test:obs-remotebash',
      observation: observationOptions(createRuntime, { pollIntervalMs: 10 }),
    });
    const preloadFile = join(root, 'preload.mjs');
    await writeFile(preloadFile, taskFakePreload());
    try {
      await service.start();
      const client = await connectPluginClient(root, stateDir, preloadFile, clients);
      const reply = await client.callTool({
        name: 'remote_bash',
        arguments: { intent: 'ipc bash', command: 'echo ok' },
        _meta: { session_id: 'sess-bash', workspace_path: root },
      });
      assert.equal(reply.isError, undefined, reply.content?.[0]?.text);
      const body = parseToolResult(reply);
      assert.equal(body.jobId, 'job-1');
      assert.equal(body.sessionId, 'sess-bash');
      assert.equal(body.registration.status, 'recorded');
      assert.equal(body.warning, undefined);
      assert.ok(['observing', 'already-observing'].includes(body.registration.service?.status), body.registration.service?.status);
      await waitUntil(async () => (await readCompletionEvents({ stateDir, env: {} })).events.length === 1);
      assert.deepEqual(await readdir(join(stateDir, 'inbox')), []);
      const event = (await readCompletionEvents({ stateDir, env: {} })).events[0];
      assert.equal(event.jobId, 'job-1');
      assert.equal(event.workspaceId, 'ws-bash');
      assert.equal(event.bindingName, 'alpha');
      assert.equal(event.sessionId, 'sess-bash');
      assert.equal(event.intent, 'ipc bash');
      assert.equal(event.commandPreview, 'echo ok');
      assert.equal(event.state, 'exited');
      assert.equal(event.exitCode, 0);
      await waitUntil(async () => (await service.status).observedTasks === 0 && (await service.status).pendingEvents === 1);
      assert.equal(profilePath, join(root, '.ssh-mcp-workspace.alpha.json'));
    } finally {
      await service.stop({ force: true }).catch(() => {});
    }
  });

  await withRoot('remotebash-offline', async ({ root, clients }) => {
    await writeWorkspace(root, { profile: { workspaceId: 'ws-offline' } });
    const stateDir = join(root, 'service-state');
    const preloadFile = join(root, 'preload.mjs');
    await writeFile(preloadFile, taskFakePreload());
    const client = await connectPluginClient(root, stateDir, preloadFile, clients);
    const reply = await client.callTool({
      name: 'remote_bash',
      arguments: { intent: 'offline bash', command: 'echo offline' },
      _meta: { session_id: 'sess-offline', workspace_path: root },
    });
    assert.equal(reply.isError, undefined, reply.content?.[0]?.text);
    const body = parseToolResult(reply);
    assert.equal(body.jobId, 'job-1');
    assert.equal(body.registration.status, 'recorded');
    assert.equal(body.warning, undefined);
    const inbox = await readdir(join(stateDir, 'inbox'));
    assert.equal(inbox.length, 1);
    await assert.rejects(readFile(join(stateDir, 'service.json')), { code: 'ENOENT' });

    // The inbox registration survives until a later service start picks it up.
    const remote = fakeRemote();
    remote.setTask('job-1', {
      jobId: 'job-1',
      state: 'exited',
      exitCode: 0,
      completedAt: Date.now() / 1000,
    });
    const { createRuntime } = runtimeFactory(remote);
    const service = new WaitService({
      stateDir,
      idleTimeoutMs: 60_000,
      heartbeatIntervalMs: 60_000,
      processStartTime: 'test:obs-remotebash-late',
      observation: observationOptions(createRuntime, { pollIntervalMs: 10 }),
    });
    try {
      await service.start();
      await waitUntil(async () => (await readCompletionEvents({ stateDir, env: {} })).events.length === 1);
      assert.deepEqual(await readdir(join(stateDir, 'inbox')), []);
      const event = (await readCompletionEvents({ stateDir, env: {} })).events[0];
      assert.equal(event.jobId, 'job-1');
      assert.equal(event.workspaceId, 'ws-offline');
      assert.equal(event.sessionId, 'sess-offline');
      assert.equal(event.state, 'exited');
    } finally {
      await service.stop({ force: true }).catch(() => {});
    }
  });
});

it('remote_bash reports a structured busy service error without losing the started jobId', async () => {
  await withRoot('remotebash-busy', async ({ root, clients }) => {
    await writeWorkspace(root, { profile: { workspaceId: 'ws-busy' } });
    const stateDir = join(root, 'service-state');
    const service = new WaitService({
      stateDir,
      buildVersion: '0.0.1-old',
      idleTimeoutMs: 60000,
      heartbeatIntervalMs: 60000,
      processStartTime: 'test:obs-remotebash-busy',
      workload: { observedTasks: () => 1, activeTasks: () => 1, pendingEvents: () => 0 },
    });
    const preloadFile = join(root, 'preload.mjs');
    await writeFile(preloadFile, taskFakePreload());
    try {
      await service.start();
      const client = await connectPluginClient(root, stateDir, preloadFile, clients);
      const reply = await client.callTool({
        name: 'remote_bash',
        arguments: { intent: 'busy bash', command: 'echo busy' },
        _meta: { session_id: 'sess-busy', workspace_path: root },
      });
      assert.equal(reply.isError, undefined, reply.content?.[0]?.text);
      const body = parseToolResult(reply);
      assert.equal(body.jobId, 'job-1');
      assert.equal(body.registration.status, 'recorded');
      assert.equal(body.registration.service?.status, 'error');
      assert.equal(body.registration.service?.code, 'SERVICE_VERSION_BUSY');
      assert.equal(body.registration.service?.details?.serviceBuildVersion, '0.0.1-old');
      assert.equal(typeof body.warning, 'string');
      assert.match(body.warning, /SERVICE_VERSION_BUSY/);
      assert.match(body.warning, /job-1/);
      assert.equal((await readdir(join(stateDir, 'inbox'))).length, 1);
      const status = service.status;
      assert.equal(status.draining, true);
      assert.equal(status.incompatibleSeen, true);
    } finally {
      await service.stop({ force: true }).catch(() => {});
    }
  });
});
