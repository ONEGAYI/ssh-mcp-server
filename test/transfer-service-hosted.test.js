import { it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, isAbsolute } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { WaitService } from '../build/services/wait-service-server.js';
import { connectWaitService } from '../build/services/wait-service-client.js';
import { loadWorkspaceConfig, identityStateDirectory } from '../build/config/workspace.js';
import { FileService } from '../build/services/file-service.js';
import { payloadView } from '../build/core/payload-view.js';
import { TransferService } from '../build/services/transfer-service.js';
import { taskOriginFor } from '../build/services/task-origin.js';
import { TaskService } from '../build/services/task-service.js';
import { createTransferServiceRegistration, writeTransferServiceRegistration, readTransferServiceRegistrations } from '../build/services/wait-service-transfer-registry.js';
import { createFakeTransferRemote, readRemoteAudit } from './fixtures/fake-transfer-remote.mjs';

const legacyEntry = fileURLToPath(new URL('../build/index.js', import.meta.url));
const pluginEntry = fileURLToPath(new URL('../build/core/plugin-workspace-server.js', import.meta.url));
const fixtureUrl = new URL('./fixtures/fake-transfer-remote.mjs', import.meta.url).href;
const CHUNK = 64 * 1024;
const MiB = 1024 * 1024;
const realDelay = ms => new Promise(resolve => setTimeout(resolve, ms));

async function waitUntil(check, timeoutMs = 8000, intervalMs = 20) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) return;
    if (Date.now() > deadline) throw new Error('waitUntil timed out');
    await realDelay(intervalMs);
  }
}

function baseEnv(extra = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('ZCODE_') || key.startsWith('CLAUDE_') || key.startsWith('SSH_MCP_')) delete env[key];
  }
  return { ...env, ...extra };
}

async function createHarness(name, { remote: remoteOptions = { registerDelayMs: 0, blockDelayMs: 200 }, service: serviceOptions = {} } = {}) {
  const root = await mkdtemp(join(tmpdir(), `ssh-mcp-transfer-hosted-${name}-`));
  const profilePath = join(root, '.ssh-mcp-workspace.json');
  await writeFile(join(root, 'ssh.json'), JSON.stringify({
    conn: { host: '127.0.0.1', port: 1, username: 'tester', password: 'fixture-only' },
  }));
  await writeFile(profilePath, JSON.stringify({
    workspaceId: 'ws-hosted', bindingName: 'alpha', connectionName: 'conn',
    sshConfigFile: './ssh.json', remoteRoot: '/work', remoteStateDir: '/state', localStateDir: './state',
  }));
  const config = await loadWorkspaceConfig(profilePath);
  const remote = createFakeTransferRemote(root, remoteOptions);
  const stateDir = join(root, 'service');
  const service = new WaitService({
    stateDir,
    idleTimeoutMs: 120000,
    heartbeatIntervalMs: 60000,
    processStartTime: `test:hosted-${name}`,
    transferScanIntervalMs: 15,
    ...serviceOptions,
    transferRuntimeFactory: async (profile, helpers) => {
      const runtimeConfig = await loadWorkspaceConfig(profile);
      const files = new FileService(remote, runtimeConfig);
      const transfers = new TransferService(remote, runtimeConfig, files, { driverRequest: helpers.driverRequest });
      return { config: runtimeConfig, transfers, close() {} };
    },
  });
  const env = baseEnv({
    HOME: join(root, 'home'),
    USERPROFILE: join(root, 'home'),
    SSH_MCP_SERVICE_STATE_DIR: stateDir,
    SSH_MCP_BACKGROUND_FIXTURE: root,
  });
  const preload = join(root, 'preload.mjs');
  await writeFile(preload, `import { installTransferFixturePreload } from ${JSON.stringify(fixtureUrl)};
await installTransferFixturePreload(process.env.SSH_MCP_BACKGROUND_FIXTURE, { registerDelayMs: 0, blockDelayMs: 0 });\n`);
  const connectLegacy = async () => {
    const client = new Client({ name: 'hosted-transfer-test', version: '1' });
    await client.connect(new StdioClientTransport({
      command: process.execPath,
      args: ['--import', pathToFileURL(preload).href, legacyEntry, '--workspace', profilePath],
      stderr: 'pipe',
      env,
    }));
    return client;
  };
  const connectPlugin = async () => {
    const client = new Client({ name: 'hosted-plugin-transfer-test', version: '1' });
    await client.connect(new StdioClientTransport({
      command: process.execPath,
      args: ['--import', pathToFileURL(preload).href, pluginEntry],
      cwd: root,
      stderr: 'pipe',
      env,
    }));
    return client;
  };
  const transferDir = id => join(identityStateDirectory(config.localStateDir, config.identity), 'transfers', id);
  const pathExists = path => stat(path).then(() => true, error => { if (error.code === 'ENOENT') return false; throw error; });
  return {
    root, profilePath, config, remote, stateDir, service, env, preload,
    connectLegacy, connectPlugin, transferDir, pathExists,
    async close() {
      await service.stop({ force: true }).catch(() => {});
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(() => {});
    },
  };
}

async function callTool(client, name, args, timeout = 5000) {
  const reply = await client.callTool({ name, arguments: args }, undefined, { timeout });
  assert.equal(reply.isError, undefined, reply.content?.[0]?.text);
  return JSON.parse(reply.content[0].text);
}

it('MCP start registers a durable transfer, the running service hosts the driver and survives MCP exit', async () => {
  const h = await createHarness('mcp-running');
  try {
    await h.service.start();
    const data = Buffer.alloc(MiB * 3 + 21, 0x55);
    await writeFile(join(h.root, 'mcp-upload.bin'), data);
    let transferId;
    const client = await h.connectLegacy();
    try {
      const started = await callTool(client, 'remote_upload', {
        sessionId: 'session-own', action: 'start',
        localPath: join(h.root, 'mcp-upload.bin'), path: 'target.bin',
      }, 5000);
      transferId = started.transferId;
      assert.equal(started.state, 'preparing');
      assert.match(transferId, /^[a-f0-9]{32}$/);
      const registration = JSON.parse(await readFile(join(h.stateDir, 'transfers', `${transferId}.json`), 'utf8'));
      assert.equal(registration.transferId, transferId);
      assert.equal(registration.workspaceId, h.config.workspaceId);
      assert.equal(registration.sessionId, 'session-own');
      assert.equal(registration.direction, 'upload');
      await waitUntil(async () => h.pathExists(join(h.transferDir(transferId), 'driver.json')));
      const driver = JSON.parse(await readFile(join(h.transferDir(transferId), 'driver.json'), 'utf8'));
      assert.equal(driver.pid, process.pid, 'the service process, not MCP, hosts the driver');
      assert.equal(driver.managedBy, 'service');
      const pending = await callTool(client, 'remote_transfer_pending', { sessionId: 'session-own' });
      assert.equal(pending.transfers[0].transferId, transferId);
      await client.close();
      await waitUntil(async () => (await h.remote.state(transferId).catch(() => null))?.state === 'completed');
      const blocks = readRemoteAudit(h.root).filter(entry => entry.action === 'transfer_block' && entry.transferId === transferId);
      assert.deepEqual([...new Set(blocks.map(entry => entry.offset))].sort((a, b) => a - b), [0, MiB, MiB * 2, MiB * 3]);
      assert.deepEqual(await readFile(join(h.root, 'remote-target.bin')), data);
      const registrations = (await readFile(join(h.root, 'registrations.log'), 'utf8')).trim().split('\n');
      assert.equal(registrations.filter(id => id === transferId).length, 1);
    } finally {
      await client.close().catch(() => {});
    }

    // A fresh MCP process observes the terminal result and acknowledges it.
    const acker = await h.connectLegacy();
    try {
      const pending = await callTool(acker, 'remote_transfer_pending', { sessionId: 'session-own' });
      assert.equal(pending.transfers.length, 1);
      assert.equal(pending.transfers[0].transferId, transferId);
      const observed = await callTool(acker, 'remote_upload', {
        sessionId: 'session-own', action: 'status', transferId,
      });
      assert.equal(observed.state, 'completed');
      assert.equal(observed.acknowledgementRequired, true);
      assert.equal(observed.nextAction.tool, 'remote_upload');
      const acked = await callTool(acker, observed.nextAction.tool, observed.nextAction.arguments);
      assert.equal(acked.acknowledged, true);
      assert.equal((await callTool(acker, 'remote_transfer_pending', { sessionId: 'session-own' })).transfers.length, 0);
    } finally {
      await acker.close();
    }
  } finally { await h.close(); }
});

it('MCP start with no service stays explicitly recoverable and a later service ensure takes over from durable registration', async () => {
  const h = await createHarness('mcp-offline');
  try {
    const data = Buffer.alloc(MiB * 2 + 7, 0x66);
    await writeFile(join(h.root, 'offline-upload.bin'), data);
    const client = await h.connectLegacy();
    let transferId;
    try {
      const started = await callTool(client, 'remote_upload', {
        sessionId: 'session-own', action: 'start',
        localPath: join(h.root, 'offline-upload.bin'), path: 'target.bin',
      }, 3000);
      transferId = started.transferId;
      assert.equal(started.state, 'preparing');
      assert.equal(started.driverRunning, false);
      assert.equal(started.resumeRequired, true);
      const registrations = await readTransferServiceRegistrations({ stateDir: h.stateDir });
      assert.ok(registrations.registrations.some(entry => entry.transferId === transferId));
      assert.equal(await h.pathExists(join(h.transferDir(transferId), 'driver.json')), false);
      assert.equal(readRemoteAudit(h.root).some(entry => entry.transferId === transferId), false);
      await realDelay(120);
      assert.equal(readRemoteAudit(h.root).some(entry => entry.transferId === transferId), false,
        'no detached worker may contact SSH while the service is absent');
      assert.equal(await h.service.status.observedTasks, 0);
    } finally {
      await client.close();
    }
    // Service ensure picks up the durable registration and completes it.
    await h.service.start();
    await waitUntil(async () => (await h.remote.state(transferId).catch(() => null))?.state === 'completed');
    assert.deepEqual(await readFile(join(h.root, 'remote-target.bin')), data);
    const blocks = readRemoteAudit(h.root).filter(entry => entry.action === 'transfer_block' && entry.transferId === transferId);
    assert.deepEqual([...new Set(blocks.map(entry => entry.offset))].sort((a, b) => a - b), [0, MiB, MiB * 2]);
  } finally { await h.close(); }
});

it('MCP resume dispatches the service-hosted driver and cancel is confirmed by it', async () => {
  const h = await createHarness('mcp-resume-cancel', { remote: { registerDelayMs: 0, blockDelayMs: 160 } });
  try {
    await h.service.start();
    const data = Buffer.alloc(CHUNK * 2 + 3, 0x77);
    const localTarget = join(h.root, 'resume-download.bin');
    const transferId = 'a'.repeat(32);
    const directory = h.transferDir(transferId);
    await mkdir(directory, { recursive: true });
    const localRecord = {
      schemaVersion: 1, transferId, workspaceId: h.config.workspaceId, sessionId: 'session-own',
      direction: 'download', background: true, totalBytesKnown: false, state: 'transferring', confirmedOffset: 0,
      localPath: localTarget, remotePath: '/work/source.bin', totalBytes: 0, totalSha256: '',
      chunkSize: CHUNK, overwrite: false, create: true, expectedVersion: null,
      createdAt: new Date().toISOString(), expiresAt: Date.now() + 86400000,
      initialRequest: { localPath: localTarget, path: '/work/source.bin', chunkSize: CHUNK },
    };
    await writeFile(join(directory, 'record.json'), JSON.stringify(localRecord));
    // Paused metadata keeps the service scanner from auto-starting the driver;
    // an explicit MCP resume must dispatch a new service-hosted driver.
    await writeFile(join(directory, 'driver.json'), JSON.stringify({
      pid: 0, token: 'paused-token',
      error: { code: 'EPERM', message: 'State file access was refused', phase: 'transfer-state', retriable: true },
      retryAfter: Date.now() - 1000,
    }));
    await writeTransferServiceRegistration(createTransferServiceRegistration({
      transferId, profilePath: h.profilePath, workspaceId: h.config.workspaceId, bindingName: 'alpha',
      sessionId: 'session-own', direction: 'download', createdAt: localRecord.createdAt,
    }), { stateDir: h.stateDir });
    await writeFile(join(h.root, 'remote-source.bin'), data);
    const client = await h.connectLegacy();
    try {
      const resumed = await callTool(client, 'remote_download', {
        sessionId: 'session-own', action: 'resume', transferId,
      });
      assert.equal(resumed.resumeAttempted, true, JSON.stringify(resumed));
      await waitUntil(async () => {
        const status = await callTool(client, 'remote_download', {
          sessionId: 'session-own', action: 'status', transferId,
        });
        return status.state === 'completed';
      });
      assert.deepEqual(await readFile(localTarget), data);
      await callTool(client, 'remote_download', { sessionId: 'session-own', action: 'ack', transferId });
      assert.equal((await callTool(client, 'remote_transfer_pending', { sessionId: 'session-own' })).transfers.length, 0);
    } finally { await client.close(); }
  } finally { await h.close(); }
});

it('MCP cancel on an active background transfer is confirmed by the service-hosted driver', async () => {
  const h = await createHarness('mcp-cancel', { remote: { registerDelayMs: 0, blockDelayMs: 220 } });
  try {
    await h.service.start();
    await writeFile(join(h.root, 'cancel-mcp.bin'), Buffer.alloc(CHUNK * 4 + 5, 0x18));
    const client = await h.connectLegacy();
    try {
      const started = await callTool(client, 'remote_upload', {
        sessionId: 'session-own', action: 'start',
        localPath: join(h.root, 'cancel-mcp.bin'), path: 'target.bin',
      }, 3000);
      const transferId = started.transferId;
      await waitUntil(async () => (await h.pathExists(join(h.transferDir(transferId), 'driver.json'))));
      const requested = await callTool(client, 'remote_upload', {
        sessionId: 'session-own', action: 'cancel', transferId,
      });
      assert.equal(requested.state, 'cancelling');
      await waitUntil(async () => {
        const status = await callTool(client, 'remote_upload', {
          sessionId: 'session-own', action: 'status', transferId,
        });
        return status.state === 'cancelled' && status.driverRunning === false;
      }, 8000);
      assert.equal(await h.pathExists(join(h.root, 'remote-target.bin')), false);
      const status = await callTool(client, 'remote_upload', { sessionId: 'session-own', action: 'status', transferId });
      assert.equal(status.acknowledgementRequired, true);
      const acked = await callTool(client, 'remote_upload', { sessionId: 'session-own', action: 'ack', transferId });
      assert.equal(acked.acknowledged, true);
    } finally { await client.close(); }
  } finally { await h.close(); }
});

it('MCP foreground resume with an unavailable service persists a durable registration and returns recoverable information', async () => {
  const h = await createHarness('mcp-foreground-offline');
  try {
    const transferId = 'b'.repeat(32);
    const directory = h.transferDir(transferId);
    await mkdir(directory, { recursive: true });
    const localPath = join(h.root, 'foreground-target.bin');
    await writeFile(join(directory, 'record.json'), JSON.stringify({
      schemaVersion: 1, transferId, workspaceId: h.config.workspaceId, sessionId: 'session-own',
      direction: 'download', background: false, state: 'transferring', confirmedOffset: 128,
      localPath, remotePath: '/work/source.bin', totalBytes: 256, totalSha256: 'a'.repeat(64),
      chunkSize: CHUNK, overwrite: false, create: true, expectedVersion: null,
      createdAt: new Date().toISOString(), expiresAt: Date.now() + 86400000,
    }));
    const client = await h.connectLegacy();
    try {
      const resumed = await callTool(client, 'remote_download', {
        sessionId: 'session-own', action: 'resume', transferId,
      }, 3000);
      assert.equal(resumed.transferId, transferId);
      assert.equal(resumed.resumeAttempted, false);
      assert.equal(resumed.resumeRequired, true);
      assert.equal(resumed.confirmedOffset, 128);
      assert.match(resumed.message, /shared wait service is unavailable/i);
      assert.equal(readRemoteAudit(h.root).some(entry => entry.transferId === transferId), false,
        'MCP must not drive SSH for an unavailable-service foreground resume');
      const registrations = await readTransferServiceRegistrations({ stateDir: h.stateDir });
      assert.ok(registrations.registrations.some(entry => entry.transferId === transferId));
      const stored = JSON.parse(await readFile(join(h.stateDir, 'transfers', `${transferId}.json`), 'utf8'));
      assert.equal(stored.transferDirectory, directory);
    } finally { await client.close(); }
  } finally { await h.close(); }
});

it('plugin-global MCP uses the same durable service-hosted transfer path', async () => {
  const h = await createHarness('plugin-mcp', { remote: { registerDelayMs: 0, blockDelayMs: 30 } });
  try {
    await h.service.start();
    const data = Buffer.alloc(CHUNK + 4, 0x91);
    await writeFile(join(h.root, 'remote-source.bin'), data);
    const localTarget = join(h.root, 'plugin-download.bin');
    const other = JSON.parse(await readFile(h.profilePath, 'utf8'));
    await writeFile(join(h.root, '.ssh-mcp-workspace.beta.json'), JSON.stringify({
      ...other, workspaceId: 'ws-other', bindingName: 'beta',
    }));
    let nextAction;
    const client = await h.connectPlugin();
    const meta = { session_id: 'session-plugin', workspace_path: h.root };
    try {
      const startedReply = await client.callTool({ name: 'remote_download', arguments: {
        action: 'start', path: '/work/source.bin', localPath: localTarget, binding: 'alpha',
      }, _meta: meta });
      assert.equal(startedReply.isError, undefined, startedReply.content?.[0]?.text);
      const started = JSON.parse(startedReply.content[0].text);
      assert.equal(started.state, 'preparing');
      await waitUntil(async () => {
        const statusReply = await client.callTool({ name: 'remote_download', arguments: {
          action: 'status', transferId: started.transferId, binding: 'alpha',
        }, _meta: meta });
        assert.equal(statusReply.isError, undefined, statusReply.content?.[0]?.text);
        const status = JSON.parse(statusReply.content[0].text);
        nextAction = status.nextAction;
        return status.state === 'completed';
      });
      assert.deepEqual(await readFile(localTarget), data);
      const pendingReply = await client.callTool({ name: 'remote_transfer_pending', arguments: { binding: 'alpha' }, _meta: meta });
      const pending = JSON.parse(pendingReply.content[0].text);
      assert.equal(pending.transfers.length, 1);
      assert.equal(nextAction.arguments.binding, 'alpha');
      const ackReply = await client.callTool({ name: nextAction.tool, arguments: nextAction.arguments, _meta: meta });
      assert.equal(ackReply.isError, undefined, ackReply.content?.[0]?.text);
      assert.equal(JSON.parse(ackReply.content[0].text).acknowledged, true);
    } finally { await client.close(); }
  } finally { await h.close(); }
});

async function dualHarness(t, options) {
  const h = await createHarness('dual', options);
  t.after(() => h.close());
  await writeFile(h.profilePath, JSON.stringify({
    ...JSON.parse(await readFile(h.profilePath, 'utf8')), clients: ['zcode', 'codex'], codexIntegration: 'plugin',
  }));
  const config = await loadWorkspaceConfig(h.profilePath);
  const connect = async (host, home = h.root, session = 'shared', root = h.root) => {
    const client = new Client({ name: 'transfer-test', version: '1' });
    const entry = fileURLToPath(new URL('./fixtures/plugin-transfer.mjs', import.meta.url));
    await client.connect(new StdioClientTransport({
      command: process.execPath, stderr: 'pipe', env: h.env,
      args: ['--import', pathToFileURL(h.preload).href, entry, host, root, home, session],
    }));
    t.after(() => client.close());
    return client;
  };
  return { ...h, config, connect };
}

it('plugin transfers keep paused and cancelling follow-ups in-session; legacy can attach CLI wait', async t => {
  const h = await dualHarness(t);
  const remote = createFakeTransferRemote(h.root, {});
  const legacy = new TransferService(remote, h.config, new FileService(remote, h.config), { driverRequest: async () => true });
  const plugin = legacy.forOrigin(await taskOriginFor(h.config, 'codex', h.root));
  for (const service of [legacy, plugin]) {
    const started = await service.start('shared', 'download', { path: 'source', localPath: 'target' });
    const { transferId } = started;
    if (service === plugin) {
      const active = { ...started, driverRunning: true, resumeRequired: false };
      assert.equal(payloadView('remote_download', active, {}).message, undefined);
      const note = { ...active, message: 'Check the receiver' };
      assert.deepEqual(payloadView('remote_download', note, {}), note);
    }
    await writeFile(join(h.transferDir(transferId), 'driver.json'), JSON.stringify({ error: { phase: 'transfer-state' } }));
    const resumed = await service.resume('shared', transferId);
    const cancelled = await service.cancel('shared', transferId);
    assert.equal(resumed.state, 'paused');
    assert.equal(resumed.resumeAttempted, true);
    assert.equal(cancelled.state, 'cancelling');
    for (const { message } of [started, resumed, cancelled]) {
      if (service === legacy) assert.match(message, /transfer wait/);
      else {
        assert.doesNotMatch(message, /transfer wait/);
        assert.match(message, /remote_download action=status/);
      }
    }
  }
});

it('dual transfer: identical sessions cannot borrow host, home, project or legacy authority', async t => {
  const h = await dualHarness(t);
  const other = join(h.root, 'other');
  await mkdir(other);
  await writeFile(join(other, '.ssh-mcp-workspace.json'), JSON.stringify({
    ...JSON.parse(await readFile(h.profilePath, 'utf8')), localStateDir: '../state', sshConfigFile: '../ssh.json',
  }));
  const owner = await h.connect('codex');
  const { transferId } = await callTool(owner, 'remote_download', { path: 'source', localPath: 'out.bin' });
  await owner.close();
  const legacy = await h.connectLegacy();
  t.after(() => legacy.close());
  const others = await Promise.all([
    h.connect('zcode'), h.connect('codex', other), h.connect('codex', h.root, 'different'),
    h.connect('codex', h.root, 'shared', other), legacy,
  ]);
  for (const client of others) {
    const args = client === legacy ? { sessionId: 'shared' } : {};
    assert.deepEqual((await callTool(client, 'remote_transfer_pending', args)).transfers, []);
    for (const action of ['status', 'resume', 'cancel', 'ack']) {
      const reply = await client.callTool({ name: 'remote_download', arguments: { ...args, action, transferId } });
      assert.equal(JSON.parse(reply.content[0].text).code, 'TRANSFER_SCOPE_MISMATCH');
    }
  }
  const recovered = await h.connect('codex');
  assert.equal((await callTool(recovered, 'remote_transfer_pending', {})).transfers[0].transferId, transferId);
  const record = JSON.parse(await readFile(join(h.transferDir(transferId), 'record.json'), 'utf8'));
  assert.deepEqual(record.origin, await taskOriginFor(h.config, 'codex', h.root));
  assert.equal(await h.pathExists(join(h.transferDir(transferId), 'cancel.json')), false);
});

for (const host of ['codex', 'zcode']) for (const direction of ['upload', 'download']) {
  it(`dual transfer: ${host} ${direction} survives disconnect and MCP restart without a task notification`, async t => {
    const h = await dualHarness(t, { remote: { registerDelayMs: 0, blockDelayMs: 0, fetchDelayMs: 0 } });
    const upload = direction === 'upload';
    const tool = 'remote_' + direction;
    const source = join(h.root, upload ? 'upload.bin' : 'remote-source.bin');
    const target = join(h.root, upload ? 'remote-target.bin' : 'download.bin');
    const data = Buffer.concat([Buffer.alloc(MiB, 0x77), Buffer.alloc(MiB + 7, 0x55)]);
    await writeFile(source, data);
    const origin = await taskOriginFor(h.config, host, h.root);
    const owner = await h.connect(host);
    const stale = await owner.callTool({ name: tool, arguments: {
      path: 'file.bin', localPath: upload ? source : target, overwrite: true,
    } });
    assert.equal(JSON.parse(stale.content[0].text).code, 'INVALID_REQUEST');
    assert.deepEqual((await callTool(owner, 'remote_transfer_pending', {})).transfers, []);
    const started = await callTool(owner, tool, { path: 'file.bin', localPath: upload ? source : target, create: true });
    const { transferId } = started;
    assert.equal(started.state, 'preparing');
    assert.match(transferId, /^[a-f0-9]{32}$/);
    await owner.close();
    const registrations = await readTransferServiceRegistrations({ stateDir: h.stateDir });
    assert.deepEqual(registrations.registrations[0].origin, origin);
    const channel = upload ? 'exchange' : 'exchangeBinary';
    const block = upload ? 'transfer_block' : 'transfer_fetch';
    const exchange = h.remote[channel];
    let disconnected = true;
    h.remote[channel] = async (action, input, ...args) => {
      if (disconnected && action === block && JSON.parse(input.subarray(0, input.indexOf(10))).offset === MiB) {
        throw Object.assign(new Error('offline'), { code: 'COMMAND_TIMEOUT', retriable: true });
      }
      return exchange(action, input, ...args);
    };
    await h.service.start();
    const client = await h.connect(host);
    const status = () => callTool(client, tool, { action: 'status', transferId });
    await waitUntil(async () => {
      const snapshot = await status();
      return snapshot.confirmedOffset === MiB && snapshot.resumeRequired && snapshot.error?.code === 'COMMAND_TIMEOUT';
    });
    assert.equal((await callTool(client, 'remote_transfer_pending', {})).transfers[0].transferId, transferId);
    const ipc = await connectWaitService({ stateDir: h.stateDir, clientType: 'mcp' });
    t.after(() => ipc.close());
    const ref = { profilePath: h.profilePath, sessionId: 'shared', transferId };
    await assert.rejects(ipc.transferStatus(ref), { code: 'TRANSFER_SCOPE_MISMATCH' });
    assert.equal((await ipc.transferStatus({ ...ref, origin })).confirmedOffset, MiB);
    disconnected = false;
    assert.equal((await callTool(client, tool, { action: 'resume', transferId })).transferId, transferId);
    await waitUntil(async () => (await status()).state === 'completed');
    assert.deepEqual(await readFile(target), data);
    const audit = readRemoteAudit(h.root);
    assert.deepEqual(audit.filter(row => row.action === block).map(row => row.offset), [0, MiB, 2 * MiB]);
    assert.ok(audit.filter(row => row.action === block).every(row => row.pid === process.pid));
    assert.deepEqual((await h.service.list()).events, []);
    const wrongAck = await client.callTool({ name: 'remote_ack', arguments: { jobId: transferId } });
    assert.equal(wrongAck.isError, true);
    assert.equal((await callTool(client, 'remote_transfer_pending', {})).transfers.length, 1);
    // Even identical IDs in the two registries have independent acknowledgements.
    const tasks = new TaskService({ async call() { return { jobId: transferId }; } },
      h.config.localStateDir, h.config.identity);
    await tasks.start({ origin, sessionId: 'shared', cwd: '/work', command: 'mock' });
    const { nextAction } = await status();
    assert.equal((await callTool(client, nextAction.tool, nextAction.arguments)).acknowledged, true);
    assert.deepEqual((await callTool(client, 'remote_transfer_pending', {})).transfers, []);
    assert.deepEqual((await tasks.pending('shared', origin)).map(row => row.jobId), [transferId]);
  });
}

it('dual transfer: live IPC registration and active lists cannot cross origins', async t => {
  const h = await dualHarness(t, { service: { transferScanIntervalMs: 60000 } });
  const gate = Promise.withResolvers();
  const exchange = h.remote.exchange;
  h.remote.exchange = async (action, ...args) => {
    if (action === 'transfer_register') await gate.promise;
    return exchange(action, ...args);
  };
  await writeFile(join(h.root, 'source.bin'), Buffer.alloc(CHUNK, 0x71));
  await h.service.start();
  const owner = await h.connect('codex');
  const ipc = await connectWaitService({ stateDir: h.stateDir, clientType: 'mcp' });
  t.after(() => ipc.close());
  const origin = await taskOriginFor(h.config, 'codex', h.root);
  const other = await taskOriginFor(h.config, 'zcode');
  const scope = { workspaceId: h.config.workspaceId, binding: 'alpha', sessionId: 'shared' };
  try {
    const { transferId } = await callTool(owner, 'remote_upload', { path: 'file.bin', localPath: 'source.bin' });
    const ref = { profilePath: h.profilePath, sessionId: 'shared', transferId };
    assert.deepEqual((await ipc.list({ ...scope, origin })).transfers.map(row => row.transferId), [transferId]);
    assert.deepEqual((await ipc.list(scope)).transfers ?? [], []);
    assert.deepEqual((await ipc.list({ ...scope, origin: other })).transfers ?? [], []);
    for (const method of ['transferRegister', 'transferResume', 'transferAck', 'transferCancel']) {
      await assert.rejects(ipc[method]({ ...ref, origin: other }), { code: 'TRANSFER_SCOPE_MISMATCH' });
    }
    await assert.rejects(ipc.transferStatus({ ...ref, origin: { ...origin, host: 'invalid' } }),
      { code: 'SERVICE_INVALID_PARAMS' });
    assert.equal(await h.pathExists(join(h.transferDir(transferId), 'cancel.json')), false);
    gate.resolve();
    await waitUntil(async () => (await ipc.transferStatus({ ...ref, origin })).state === 'completed');
  } finally { gate.resolve(); }
});

it('dual transfer: scoped IPC start retains ownership and cannot accept a changed registration ID', async t => {
  const h = await dualHarness(t, { remote: { registerDelayMs: 0 } });
  const origin = await taskOriginFor(h.config, 'codex', h.root);
  const exchange = h.remote.exchange;
  const changed = 'd'.repeat(32);
  h.remote.exchange = async (action, ...args) => {
    const result = await exchange(action, ...args);
    return action === 'transfer_register' ? { ...result, transferId: changed } : result;
  };
  await writeFile(join(h.root, 'remote-source.bin'), Buffer.alloc(CHUNK));
  await h.service.start();
  const ipc = await connectWaitService({ stateDir: h.stateDir, clientType: 'mcp' });
  t.after(() => ipc.close());
  const session = { profilePath: h.profilePath, sessionId: 'shared', origin };
  const { transferId } = await ipc.transferStart({
    ...session, direction: 'download', path: 'source', localPath: 'output.bin',
  });
  await waitUntil(async () => (await ipc.transferStatus({ ...session, transferId })).state === 'failed');
  assert.equal((await ipc.transferStatus({ ...session, transferId })).error.code, 'INVALID_HELPER_RESPONSE');
  assert.equal(await h.pathExists(h.transferDir(changed)), false);
});

export { createHash, readdir, relative, isAbsolute };
