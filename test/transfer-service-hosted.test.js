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
import { loadWorkspaceConfig, identityStateDirectory } from '../build/config/workspace.js';
import { FileService } from '../build/services/file-service.js';
import { TransferService } from '../build/services/transfer-service.js';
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
    buildVersion: '3.0.0',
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

export { createHash, readdir, relative, isAbsolute };
