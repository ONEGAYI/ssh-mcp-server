import { it } from 'node:test';
import assert from 'node:assert/strict';
import { createConnection } from 'node:net';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  WAIT_SERVICE_PROTOCOL_VERSION,
  waitServicePaths,
} from '../build/services/wait-service-common.js';
import { WaitService } from '../build/services/wait-service-server.js';
import { connectWaitService } from '../build/services/wait-service-client.js';
import { loadWorkspaceConfig, identityStateDirectory } from '../build/config/workspace.js';
import { FileService } from '../build/services/file-service.js';
import { TransferService } from '../build/services/transfer-service.js';
import { transferDriverRunning } from '../build/services/transfer-driver.js';
import {
  createTransferServiceRegistration,
  writeTransferServiceRegistration,
} from '../build/services/wait-service-transfer-registry.js';
import { readRemoteAudit, createFakeTransferRemote } from './fixtures/fake-transfer-remote.mjs';

const CHUNK = 64 * 1024;
const realDelay = ms => new Promise(resolve => setTimeout(resolve, ms));

async function waitUntil(check, timeoutMs = 5000, intervalMs = 15) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) return;
    if (Date.now() > deadline) throw new Error('waitUntil timed out');
    await realDelay(intervalMs);
  }
}

function rawExchange(endpoint, messages, { waitForResponses = 1, timeoutMs = 3000 } = {}) {
  return new Promise((resolve, reject) => {
    const socket = createConnection(endpoint);
    let buffer = '';
    const replies = [];
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error('raw exchange timed out; replies=' + JSON.stringify(replies)));
    }, timeoutMs);
    const finish = () => {
      clearTimeout(timer);
      socket.destroy();
      resolve(replies);
    };
    socket.setEncoding('utf8');
    socket.on('connect', () => {
      for (const message of messages) socket.write(JSON.stringify(message) + '\n');
    });
    socket.on('data', chunk => {
      buffer += chunk;
      for (;;) {
        const at = buffer.indexOf('\n');
        if (at < 0) break;
        const line = buffer.slice(0, at);
        buffer = buffer.slice(at + 1);
        if (line) replies.push(JSON.parse(line));
      }
      if (replies.length >= waitForResponses) finish();
    });
    socket.on('error', error => {
      clearTimeout(timer);
      if (replies.length) resolve(replies);
      else reject(error);
    });
    socket.on('close', () => {
      clearTimeout(timer);
      resolve(replies);
    });
  });
}

const packageJson = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
function hello(token, clientType = 'cli', extra = {}) {
  return {
    type: 'hello',
    token,
    protocolVersion: WAIT_SERVICE_PROTOCOL_VERSION,
    buildVersion: packageJson.version,
    clientType,
    ...extra,
  };
}

async function createHarness(name, { remote: remoteOptions = {}, service: serviceOptions = {} } = {}) {
  const root = await mkdtemp(join(tmpdir(), `ssh-mcp-transfer-ops-${name}-`));
  const profilePath = join(root, '.ssh-mcp-workspace.json');
  await writeFile(join(root, 'ssh.json'), JSON.stringify({
    conn: { host: '127.0.0.1', port: 1, username: 'tester', password: 'fixture-only' },
  }));
  await writeFile(profilePath, JSON.stringify({
    workspaceId: 'ws-transfer',
    bindingName: 'alpha',
    connectionName: 'conn',
    sshConfigFile: './ssh.json',
    remoteRoot: '/work',
    remoteStateDir: '/state',
    localStateDir: './state',
  }));
  const config = await loadWorkspaceConfig(profilePath);
  const remote = createFakeTransferRemote(root, remoteOptions);
  const tracker = { created: [], closed: 0 };
  const stateDir = join(root, 'service');
  const service = new WaitService({
    stateDir,
    idleTimeoutMs: 60000,
    heartbeatIntervalMs: 60000,
    processStartTime: `test:${name}`,
    transferScanIntervalMs: 15,
    ...serviceOptions,
    transferRuntimeFactory: async (profile, helpers) => {
      tracker.created.push(profile);
      const runtimeConfig = await loadWorkspaceConfig(profile);
      const files = new FileService(remote, runtimeConfig);
      const transfers = new TransferService(remote, runtimeConfig, files, { driverRequest: helpers.driverRequest });
      return { config: runtimeConfig, transfers, close() { tracker.closed++; } };
    },
  });
  await service.start();
  const paths = waitServicePaths(stateDir);
  const connect = (clientType = 'cli', options = {}) => connectWaitService({
    stateDir, clientType, connectTimeoutMs: 1000, requestTimeoutMs: 5000, ...options,
  });
  const transferDir = id => join(identityStateDirectory(config.localStateDir, config.identity), 'transfers', id);
  const seedRecord = async (id, fields = {}) => {
    const directory = transferDir(id);
    await mkdir(directory, { recursive: true });
    const record = {
      schemaVersion: 1,
      transferId: id,
      workspaceId: config.workspaceId,
      sessionId: 'session-a',
      direction: 'download',
      localPath: join(root, `${id}.bin`),
      remotePath: '/work/source.bin',
      totalBytes: 100,
      totalSha256: 'a'.repeat(64),
      chunkSize: CHUNK,
      overwrite: false,
      create: true,
      expectedVersion: null,
      createdAt: new Date().toISOString(),
      expiresAt: Date.now() + 86400000,
      background: true,
      totalBytesKnown: true,
      state: 'transferring',
      confirmedOffset: 0,
      ...fields,
    };
    await writeFile(join(directory, 'record.json'), JSON.stringify(record));
    return directory;
  };
  const register = async (transferId, fields = {}) => {
    const registration = createTransferServiceRegistration({
      profilePath,
      workspaceId: config.workspaceId,
      bindingName: 'alpha',
      sessionId: fields.sessionId ?? 'session-a',
      transferId,
      direction: fields.direction ?? 'download',
      createdAt: fields.createdAt,
    });
    await writeTransferServiceRegistration(registration, { stateDir });
    return registration;
  };
  const pathExists = path => stat(path).then(() => true, error => { if (error.code === 'ENOENT') return false; throw error; });
  return {
    root, profilePath, config, remote, tracker, stateDir, paths, service, connect, transferDir,
    seedRecord, register, pathExists,
    writeSource: data => writeFile(join(root, 'remote-source.bin'), data),
    writeLocal: (name, data) => writeFile(join(root, name), data),
    async close() {
      await service.stop({ force: true }).catch(() => {});
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(() => {});
    },
  };
}

it('validates transfer parameters strictly, enforces client permissions and scopes operations', async () => {
  const h = await createHarness('protocol');
  try {
    const token = (await readFile(h.paths.tokenPath, 'utf8')).trim();
    const transferId = 'a'.repeat(32);
    const baseStatus = {
      profilePath: h.profilePath, sessionId: 'session-a', transferId,
    };
    const baseStart = {
      profilePath: h.profilePath, sessionId: 'session-a', direction: 'upload',
      localPath: join(h.root, 'x'), path: '/work/x',
    };
    const raw = await rawExchange(h.paths.endpoint, [
      { ...hello(token, 'cli'), type: 'hello' },
      { type: 'request', id: 'ext', method: 'transferStatus', params: baseStatus },
      { type: 'request', id: 'hook', method: 'transferStatus', params: baseStatus },
      { type: 'request', id: 'mcp-wait', method: 'transferWait', params: baseStatus },
      { type: 'request', id: 'mcp-start-sync', method: 'transferStart', params: { ...baseStart, background: false } },
      { type: 'request', id: 'unknown', method: 'transferStatus', params: { ...baseStatus, extra: 1 } },
      { type: 'request', id: 'bad-id', method: 'transferStatus', params: { ...baseStatus, transferId: '' } },
      { type: 'request', id: 'bad-profile', method: 'transferStatus', params: { ...baseStatus, profilePath: 'relative.json' } },
      { type: 'request', id: 'bad-budget', method: 'transferResume', params: { ...baseStatus, budgetMs: -5 } },
      { type: 'request', id: 'bad-chunk', method: 'transferStart', params: { ...baseStart, chunkSize: 'big' } },
      { type: 'request', id: 'bad-dir', method: 'transferStart', params: { ...baseStart, direction: 'sideways' } },
      { type: 'request', id: 'missing', method: 'transferStatus', params: baseStatus },
    ], { waitForResponses: 12 });
    assert.equal(raw[0].type, 'hello-ok');
    const byId = Object.fromEntries(raw.slice(1).map(reply => [reply.id, reply]));
    // The raw connection is CLI, so extension/hook permission checks use a
    // separate handshake each.
    assert.equal(byId['mcp-wait'].ok, false, 'CLI wait on a missing transfer is handled');
    assert.equal(byId['mcp-wait'].error.code, 'TRANSFER_NOT_FOUND');
    assert.equal(byId.unknown.ok, false);
    assert.equal(byId.unknown.error.code, 'SERVICE_INVALID_PARAMS');
    assert.equal(byId['bad-id'].ok, false);
    assert.equal(byId['bad-id'].error.code, 'SERVICE_INVALID_PARAMS');
    assert.equal(byId['bad-profile'].ok, false);
    assert.equal(byId['bad-profile'].error.code, 'SERVICE_INVALID_PARAMS');
    assert.equal(byId['bad-budget'].ok, false);
    assert.equal(byId['bad-budget'].error.code, 'SERVICE_INVALID_PARAMS');
    assert.equal(byId['bad-chunk'].ok, false);
    assert.equal(byId['bad-chunk'].error.code, 'SERVICE_INVALID_PARAMS');
    assert.equal(byId['bad-dir'].ok, false);
    assert.equal(byId['bad-dir'].error.code, 'SERVICE_INVALID_PARAMS');
    assert.equal(byId.missing.ok, false);
    assert.equal(byId.missing.error.code, 'TRANSFER_NOT_FOUND');

    for (const [clientType, method, params] of [
      ['extension', 'transferStatus', baseStatus],
      ['hook', 'transferStatus', baseStatus],
      ['mcp', 'transferWait', baseStatus],
      ['mcp', 'transferStart', { ...baseStart, background: false }],
    ]) {
      const replies = await rawExchange(h.paths.endpoint, [
        hello(token, clientType),
        { type: 'request', id: 'x', method, params },
      ], { waitForResponses: 2 });
      assert.equal(replies[0].type, 'hello-ok');
      assert.equal(replies[1].ok, false, `${clientType} ${method} must be forbidden`);
      assert.equal(replies[1].error.code, 'SERVICE_FORBIDDEN', `${clientType} ${method}`);
    }

    // MCP may start a background transfer and inspect it, but not wait.
    const mcp = await h.connect('mcp');
    try {
      await h.writeSource(Buffer.alloc(CHUNK + 10, 0x31));
      const started = await mcp.transferStart({
        profilePath: h.profilePath, sessionId: 'session-a', direction: 'download',
        localPath: join(h.root, 'mcp-download.bin'), path: '/work/source.bin', background: true,
      });
      assert.equal(started.state, 'preparing');
      const status = await mcp.transferStatus({ profilePath: h.profilePath, sessionId: 'session-a', transferId: started.transferId });
      assert.equal(status.transferId, started.transferId);
      const cross = await mcp.transferStatus({ profilePath: h.profilePath, sessionId: 'session-other', transferId: started.transferId })
        .then(() => { throw new Error('expected scope mismatch'); }, error => error);
      assert.equal(cross.code, 'TRANSFER_SCOPE_MISMATCH');
      await waitUntil(async () => {
        const result = await mcp.transferStatus({ profilePath: h.profilePath, sessionId: 'session-a', transferId: started.transferId });
        return result.state === 'completed';
      });
      const ack = await mcp.transferAck({ profilePath: h.profilePath, sessionId: 'session-a', transferId: started.transferId });
      assert.deepEqual(ack, { acknowledged: true, transferId: started.transferId, state: 'completed' });
    } finally { mcp.close(); }
  } finally { await h.close(); }
});

it('runs foreground upload/download start, wait, resume and status through the shared service', async () => {
  const h = await createHarness('foreground');
  try {
    const client = await h.connect('cli');
    try {
      const data = Buffer.alloc(CHUNK * 2 + 37, 0x52);
      await h.writeLocal('upload-source.bin', data);
      const uploaded = await client.transferStart({
        profilePath: h.profilePath, sessionId: 'session-a', direction: 'upload',
        localPath: join(h.root, 'upload-source.bin'), path: '/work/target.bin', chunkSize: CHUNK,
      });
      assert.equal(uploaded.state, 'completed');
      assert.equal(uploaded.acknowledgementRequired, undefined);
      assert.deepEqual(await readFile(join(h.root, 'remote-target.bin')), data);
      const status = await client.transferStatus({
        profilePath: h.profilePath, sessionId: 'session-a', transferId: uploaded.transferId,
      });
      assert.equal(status.state, 'completed');
      const ack = await client.transferAck({
        profilePath: h.profilePath, sessionId: 'session-a', transferId: uploaded.transferId,
      });
      assert.equal(ack.acknowledged, true);

      await h.writeSource(Buffer.alloc(CHUNK + 5, 0x73));
      const localTarget = join(h.root, 'download-target.bin');
      const downloaded = await client.transferStart({
        profilePath: h.profilePath, sessionId: 'session-a', direction: 'download',
        localPath: localTarget, path: '/work/source.bin', chunkSize: CHUNK,
      });
      assert.equal(downloaded.state, 'completed');
      assert.deepEqual(await readFile(localTarget), Buffer.alloc(CHUNK + 5, 0x73));
      const unknown = await client.transferStatus({
        profilePath: h.profilePath, sessionId: 'session-a', transferId: 'f'.repeat(32),
      }).then(() => { throw new Error('expected unknown id error'); }, error => error);
      assert.equal(unknown.code, 'TRANSFER_NOT_FOUND');
    } finally { client.close(); }
  } finally { await h.close(); }
});

it('hosts background transfers in the service, counts them as workload and survives caller disconnect', async () => {
  const h = await createHarness('hosted', { remote: { blockDelayMs: 60, registerDelayMs: 0 } });
  try {
    const data = Buffer.alloc(CHUNK * 3 + 11, 0x44);
    const localPath = join(h.root, 'hosted-upload.bin');
    await h.writeLocal('hosted-upload.bin', data);
    const client = await h.connect('mcp');
    const started = await client.transferStart({
      profilePath: h.profilePath, sessionId: 'session-a', direction: 'upload',
      localPath, path: '/work/target.bin', chunkSize: CHUNK, background: true,
    });
    assert.equal(started.state, 'preparing');
    const transferId = started.transferId;
    await waitUntil(async () => {
      const record = JSON.parse(await readFile(join(h.transferDir(transferId), 'record.json'), 'utf8'));
      return record.confirmedOffset > 0;
    });
    const driver = JSON.parse(await readFile(join(h.transferDir(transferId), 'driver.json'), 'utf8'));
    assert.equal(driver.pid, process.pid, 'the service process hosts the driver, not a detached worker');
    assert.ok((await h.service.status).activeTransfers >= 1);
    client.close();
    await waitUntil(async () => {
      const state = await h.remote.state(transferId);
      return state.state === 'completed';
    }, 8000);
    await waitUntil(async () => (await h.service.status).activeTransfers === 0);
    const audit = readRemoteAudit(h.root).filter(entry => entry.action === 'transfer_block' && entry.transferId === transferId);
    const offsets = audit.map(entry => entry.offset);
    assert.equal(new Set(offsets).size, offsets.length, 'confirmed blocks must never be resent');
    assert.deepEqual(await readFile(join(h.root, 'remote-target.bin')), data);
    assert.equal(h.tracker.closed >= 0, true);
  } finally { await h.close(); }
});

it('recovers an interrupted transfer after service stop without retransmitting confirmed blocks or cancelling remote', async t => {
  const h = await createHarness('recover', { remote: { blockDelayMs: 0, registerDelayMs: 0 } });
  t.after(() => h.close());
  // The driver starts the next block only after persisting the previous
  // offset. Pause there instead of opening record.json every 15 ms while
  // the driver atomically replaces it (Windows sharing violations).
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let blocks = 0;
  let committed = false;
  const exchange = h.remote.exchange;
  t.mock.method(h.remote, 'exchange', async (action, ...args) => {
    if (action === 'transfer_block' && ++blocks === 2) await gate;
    const result = await exchange(action, ...args);
    if (action === 'transfer_commit') committed = true;
    return result;
  });
  const data = Buffer.alloc(CHUNK * 4 + 9, 0x61);
  const localPath = join(h.root, 'recover-upload.bin');
  await h.writeLocal('recover-upload.bin', data);
  const client = await h.connect('mcp');
  let transferId;
  try {
    const started = await client.transferStart({
      profilePath: h.profilePath, sessionId: 'session-a', direction: 'upload',
      localPath, path: '/work/target.bin', chunkSize: CHUNK, background: true,
    });
    transferId = started.transferId;
    await waitUntil(() => blocks === 2);
    const checkpoint = JSON.parse(await readFile(join(h.transferDir(transferId), 'record.json'), 'utf8'));
    assert.equal(checkpoint.confirmedOffset, CHUNK);
  } finally {
    client.close();
    const stopping = h.service.stop({ force: true });
    release();
    await stopping;
  }
  const recordAfterStop = JSON.parse(await readFile(join(h.transferDir(transferId), 'record.json'), 'utf8'));
  assert.ok(recordAfterStop.confirmedOffset >= CHUNK, 'durable progress survives stop');
  assert.equal(['completed', 'failed', 'cancelled'].includes(recordAfterStop.state), false);
  assert.equal(await transferDriverRunning(h.config.identity, transferId), false);
  const auditBeforeRestart = readRemoteAudit(h.root);
  assert.equal(auditBeforeRestart.some(entry => entry.action === 'transfer_cancel' && entry.transferId === transferId), false,
    'service stop never cancels the remote transfer');
  const confirmedAtStop = (await h.remote.state(transferId)).confirmedOffset;
  assert.ok(confirmedAtStop < data.length, 'the restart must still have blocks to send');

  const recovered = new WaitService({
    stateDir: h.stateDir,
    idleTimeoutMs: 60000,
    heartbeatIntervalMs: 60000,
    processStartTime: 'test:recover-2',
    transferScanIntervalMs: 15,
    transferRuntimeFactory: async (profile, helpers) => {
      const runtimeConfig = await loadWorkspaceConfig(profile);
      const files = new FileService(h.remote, runtimeConfig);
      const transfers = new TransferService(h.remote, runtimeConfig, files, { driverRequest: helpers.driverRequest });
      return { config: runtimeConfig, transfers, close() {} };
    },
  });
  try {
    await recovered.start();
    await waitUntil(() => committed, 8000);
    assert.equal((await h.remote.state(transferId)).state, 'completed');
    const audit = readRemoteAudit(h.root).filter(entry => entry.action === 'transfer_block' && entry.transferId === transferId);
    const resumedBlocks = audit.slice(auditBeforeRestart.filter(entry => entry.action === 'transfer_block' && entry.transferId === transferId).length);
    for (const entry of resumedBlocks) {
      assert.ok(entry.offset >= confirmedAtStop,
        `recovery resent already-confirmed offset ${entry.offset} below ${confirmedAtStop}`);
    }
    const offsets = audit.map(entry => entry.offset);
    assert.equal(new Set(offsets).size, offsets.length, 'confirmed blocks must not be resent at all after recovery');
    assert.deepEqual([...new Set(offsets)].sort((a, b) => a - b), [0, CHUNK, CHUNK * 2, CHUNK * 3, CHUNK * 4]);
    assert.deepEqual(await readFile(join(h.root, 'remote-target.bin')), data);
    assert.equal((await readFile(join(h.root, 'registrations.log'), 'utf8')).trim().split('\n').filter(id => id === transferId).length, 1);
  } finally {
    await recovered.stop({ force: true }).catch(() => {});
  }
});

it('does not auto-drive, complete or acknowledge paused and unknown transfers', async () => {
  const h = await createHarness('paused-unknown');
  try {
    const pausedId = 'b'.repeat(32);
    const pausedDir = await h.seedRecord(pausedId, {
      state: 'transferring', confirmedOffset: CHUNK, totalBytes: CHUNK * 2,
      localPath: join(h.root, 'paused.bin'), sourceVersion: 'm1-fixture',
      tempPath: join(h.root, '.ssh-mcp-download-' + pausedId),
    });
    await writeFile(join(pausedDir, 'driver.json'), JSON.stringify({
      pid: 0, token: 'paused-token',
      error: { code: 'EPERM', message: 'State file access was refused', phase: 'transfer-state', retriable: true },
      retryAfter: Date.now() + 60000,
    }));
    await h.register(pausedId, { direction: 'download' });
    const unknownId = 'c'.repeat(32);
    await h.seedRecord(unknownId, {
      state: 'unknown', confirmedOffset: 100, totalBytes: 100,
      error: { code: 'TRANSFER_STATE_UNKNOWN', message: 'Outcome requires inspection', retriable: false },
    });
    await h.register(unknownId, { direction: 'download' });

    await waitUntil(async () => (await readRemoteAudit(h.root)).length === 0, 500);
    await realDelay(120);
    const client = await h.connect('cli');
    try {
      const paused = await client.transferStatus({ profilePath: h.profilePath, sessionId: 'session-a', transferId: pausedId });
      assert.equal(paused.state, 'paused');
      assert.equal(paused.resumeRequired, true);
      assert.equal(paused.driverRunning, false);
      assert.equal(paused.error.phase, 'transfer-state');
      const pausedWait = await client.transferWait({
        profilePath: h.profilePath, sessionId: 'session-a', transferId: pausedId, waitTimeoutMs: 150,
      });
      assert.equal(pausedWait.timedOut, false);
      assert.equal(pausedWait.outcome.state, 'paused');
      const pausedAck = await client.transferAck({
        profilePath: h.profilePath, sessionId: 'session-a', transferId: pausedId,
      }).then(() => { throw new Error('paused must not be acknowledged'); }, error => error);
      assert.equal(pausedAck.code, 'TRANSFER_NOT_FINISHED');

      const unknown = await client.transferStatus({ profilePath: h.profilePath, sessionId: 'session-a', transferId: unknownId });
      assert.equal(unknown.state, 'unknown');
      const unknownWait = await client.transferWait({
        profilePath: h.profilePath, sessionId: 'session-a', transferId: unknownId, waitTimeoutMs: 150,
      });
      assert.equal(unknownWait.outcome.state, 'unknown');
      const unknownAck = await client.transferAck({
        profilePath: h.profilePath, sessionId: 'session-a', transferId: unknownId,
      }).then(() => { throw new Error('unknown must not be acknowledged'); }, error => error);
      assert.equal(unknownAck.code, 'TRANSFER_STATE_UNKNOWN');
    } finally { client.close(); }
    await assert.rejects(stat(join(h.transferDir(pausedId), 'ack.json')), { code: 'ENOENT' });
    await assert.rejects(stat(join(h.transferDir(unknownId), 'ack.json')), { code: 'ENOENT' });
    assert.equal((await h.remote.state(pausedId).catch(() => null)), null, 'paused transfer never reached the remote');
  } finally { await h.close(); }
});

it('keeps concurrent IPC operations responsive while a transfer wait is active and disconnects cleanly', async () => {
  const h = await createHarness('concurrency', { remote: { blockDelayMs: 120, registerDelayMs: 0 } });
  try {
    const data = Buffer.alloc(CHUNK * 3 + 3, 0x77);
    await h.writeLocal('slow-upload.bin', data);
    const waiter = await h.connect('cli');
    const observer = await h.connect('cli');
    try {
      const started = await waiter.transferStart({
        profilePath: h.profilePath, sessionId: 'session-a', direction: 'upload',
        localPath: join(h.root, 'slow-upload.bin'), path: '/work/target.bin', chunkSize: CHUNK, background: true,
      });
      const waitPromise = waiter.transferWait({
        profilePath: h.profilePath, sessionId: 'session-a', transferId: started.transferId, waitTimeoutMs: 5000,
      });
      await realDelay(40);
      const startedAt = Date.now();
      const status = await observer.status();
      const elapsed = Date.now() - startedAt;
      assert.ok(elapsed < 1500, `status was blocked behind transfer wait (${elapsed}ms)`);
      assert.ok(status.activeTransfers >= 1);
      assert.equal(typeof status.observedTasks, 'number');
      // Disconnecting a waiting client aborts only the waiter; the hosted
      // driver keeps its durable work and completes.
      waiter.close();
      const waitOutcome = await waitPromise.catch(error => error);
      assert.ok(waitOutcome.code === 'SERVICE_DISCONNECTED' || waitOutcome.code === 'SERVICE_PROTOCOL_ERROR' || waitOutcome.state,
        JSON.stringify(waitOutcome));
      const result = await observer.transferWait({
        profilePath: h.profilePath, sessionId: 'session-a', transferId: started.transferId, waitTimeoutMs: 8000,
      });
      assert.equal(result.timedOut, false);
      assert.equal(result.outcome.state, 'completed');
      assert.deepEqual(await readFile(join(h.root, 'remote-target.bin')), data);
      const blocks = readRemoteAudit(h.root).filter(entry => entry.action === 'transfer_block' && entry.transferId === started.transferId);
      assert.equal(new Set(blocks.map(entry => entry.offset)).size, blocks.length);
    } finally { waiter.close(); observer.close(); }
  } finally { await h.close(); }
});

it('deduplicates concurrent driver requests for the same background transfer', async () => {
  const h = await createHarness('dedupe', { remote: { blockDelayMs: 50, registerDelayMs: 0 } });
  try {
    const data = Buffer.alloc(CHUNK * 2 + 5, 0x29);
    await h.writeLocal('dedupe-upload.bin', data);
    const client = await h.connect('mcp');
    try {
      const started = await client.transferStart({
        profilePath: h.profilePath, sessionId: 'session-a', direction: 'upload',
        localPath: join(h.root, 'dedupe-upload.bin'), path: '/work/target.bin', chunkSize: CHUNK, background: true,
      });
      const attempts = await Promise.allSettled([
        client.transferRegister({ profilePath: h.profilePath, sessionId: 'session-a', transferId: started.transferId }),
        client.transferRegister({ profilePath: h.profilePath, sessionId: 'session-a', transferId: started.transferId }),
        client.transferResume({ profilePath: h.profilePath, sessionId: 'session-a', transferId: started.transferId }),
      ]);
      for (const attempt of attempts) {
        if (attempt.status === 'rejected') assert.equal(attempt.reason.code, 'TRANSFER_NOT_FOUND');
      }
      await waitUntil(async () => (await h.remote.state(started.transferId).catch(() => null))?.state === 'completed', 8000);
      const blocks = readRemoteAudit(h.root).filter(entry => entry.action === 'transfer_block' && entry.transferId === started.transferId);
      assert.equal(new Set(blocks.map(entry => entry.offset)).size, blocks.length);
      assert.equal(blocks.length, 3);
      const registrations = (await readFile(join(h.root, 'registrations.log'), 'utf8')).trim().split('\n');
      assert.equal(registrations.filter(id => id === started.transferId).length, 1);
    } finally { client.close(); }
  } finally { await h.close(); }
});

it('active transfers block idle exit and service list reports scoped transfer summaries', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ssh-mcp-transfer-idle-'));
  const profilePath = join(root, '.ssh-mcp-workspace.json');
  const stateDir = join(root, 'service');
  await writeFile(join(root, 'ssh.json'), JSON.stringify({
    conn: { host: '127.0.0.1', port: 1, username: 'tester', password: 'fixture-only' },
  }));
  await writeFile(profilePath, JSON.stringify({
    workspaceId: 'ws-idle', bindingName: 'alpha', connectionName: 'conn',
    sshConfigFile: './ssh.json', remoteRoot: '/work', remoteStateDir: '/state', localStateDir: './state',
  }));
  const remote = createFakeTransferRemote(root, { registerDelayMs: 0, blockDelayMs: 180 });
  const makeService = () => new WaitService({
    stateDir,
    idleTimeoutMs: 150,
    heartbeatIntervalMs: 60000,
    processStartTime: 'test:idle-transfer',
    transferScanIntervalMs: 15,
    transferRuntimeFactory: async (profile, helpers) => {
      const runtimeConfig = await loadWorkspaceConfig(profile);
      const files = new FileService(remote, runtimeConfig);
      const transfers = new TransferService(remote, runtimeConfig, files, { driverRequest: helpers.driverRequest });
      return { config: runtimeConfig, transfers, close() {} };
    },
  });
  const service = makeService();
  try {
    await service.start();
    const data = Buffer.alloc(CHUNK * 2 + 5, 0x42);
    await writeFile(join(root, 'idle-upload.bin'), data);
    const client = await connectWaitService({
      stateDir, clientType: 'mcp', connectTimeoutMs: 1000, requestTimeoutMs: 3000,
    });
    let transferId;
    try {
      const started = await client.transferStart({
        profilePath, sessionId: 'session-a', direction: 'upload',
        localPath: join(root, 'idle-upload.bin'), path: '/work/target.bin',
        chunkSize: CHUNK, background: true,
      });
      transferId = started.transferId;
      await realDelay(260);
      const alive = await client.status();
      assert.ok(alive.activeTransfers >= 1, 'active transfer must block idle exit');
      assert.equal(service.status.pid, process.pid);
      const scoped = await client.list({ workspaceId: 'ws-idle', binding: 'alpha', sessionId: 'session-a' });
      assert.deepEqual(scoped.tasks, []);
      assert.deepEqual(scoped.events, []);
      assert.ok(Array.isArray(scoped.transfers) && scoped.transfers.length >= 1);
      const summary = scoped.transfers.find(entry => entry.transferId === transferId);
      assert.equal(summary.workspaceId, 'ws-idle');
      assert.equal(summary.binding, 'alpha');
      assert.equal(summary.direction, 'upload');
      assert.equal(summary.driverRunning, true);
      const other = await client.list({ workspaceId: 'ws-idle', binding: 'alpha', sessionId: 'session-other' });
      assert.equal(other.transfers, undefined);
      await waitUntil(async () => (await remote.state(transferId)).state === 'completed', 8000);
      client.close();
      await Promise.race([
        service.whenClosed,
        realDelay(3000).then(() => { throw new Error('service did not exit after transfer work ended'); }),
      ]);
    } finally { client.close(); }
  } finally {
    await service.stop({ force: true }).catch(() => {});
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(() => {});
  }
});

it('drain stop stops drivers and waiting clients while preserving progress without cancelling remote', async () => {
  const h = await createHarness('drain', { remote: { blockDelayMs: 220, registerDelayMs: 0 } });
  try {
    const data = Buffer.alloc(CHUNK * 4 + 1, 0x27);
    await h.writeLocal('drain-upload.bin', data);
    const waiter = await h.connect('cli');
    const starter = await h.connect('mcp');
    let transferId;
    try {
      const started = await starter.transferStart({
        profilePath: h.profilePath, sessionId: 'session-a', direction: 'upload',
        localPath: join(h.root, 'drain-upload.bin'), path: '/work/target.bin',
        chunkSize: CHUNK, background: true,
      });
      transferId = started.transferId;
      await waitUntil(async () => {
        const record = JSON.parse(await readFile(join(h.transferDir(transferId), 'record.json'), 'utf8'));
        return record.confirmedOffset > 0;
      });
      const waiting = waiter.transferWait({
        profilePath: h.profilePath, sessionId: 'session-a', transferId, waitTimeoutMs: 10000,
      }).then(value => ({ value }), error => ({ error }));
      await h.service.stop({ drain: true, timeoutMs: 100 });
      const result = await waiting;
      if (result.error) {
        assert.ok(['SERVICE_STOPPING', 'SERVICE_DISCONNECTED', 'SERVICE_PROTOCOL_ERROR'].includes(result.error.code),
          result.error.code);
      }
      const record = JSON.parse(await readFile(join(h.transferDir(transferId), 'record.json'), 'utf8'));
      assert.ok(record.confirmedOffset > 0, 'durable progress survives drain stop');
      assert.equal(['completed', 'failed', 'cancelled'].includes(record.state), false);
      assert.equal(await transferDriverRunning(h.config.identity, transferId), false);
      const audit = readRemoteAudit(h.root);
      assert.equal(audit.some(entry => entry.action === 'transfer_cancel' && entry.transferId === transferId), false,
        'drain stop must not cancel the remote transfer');
    } finally { waiter.close(); starter.close(); }
  } finally { await h.close(); }
});

it('an invalid profile in an unrelated register request cannot fail another session transfer', async () => {
  const h = await createHarness('registration-owner', { service: { transferScanIntervalMs: 60000 } });
  const client = await h.connect();
  try {
    const transferId = '1'.repeat(32);
    const dir = await h.seedRecord(transferId);
    const record = join(dir, 'record.json');
    const before = await readFile(record, 'utf8');
    await writeTransferServiceRegistration(createTransferServiceRegistration({
      profilePath: h.profilePath, transferId, transferDirectory: dir, workspaceId: h.config.workspaceId,
      bindingName: 'alpha', sessionId: 'session-a', direction: 'download',
    }), { stateDir: h.stateDir });
    await assert.rejects(client.transferRegister({ profilePath: join(h.root, 'missing'), transferId,
      sessionId: 'unrelated' }), { code: 'INVALID_CONFIG' });
    assert.equal(await readFile(record, 'utf8'), before);
  } finally { client.close(); await h.close(); }
});

it('maps invalid profiles/options to structured errors and authorizes transfer scopes', async () => {
  const h = await createHarness('errors', { service: { authorizeScope: (hello, scope, method) => {
    if (scope.sessionId === 'blocked') throw new Error('denied by policy');
  } } });
  try {
    const client = await h.connect('cli');
    try {
      const missingProfile = await client.transferStatus({
        profilePath: join(h.root, 'missing-profile.json'), sessionId: 'session-a', transferId: 'a'.repeat(32),
      }).then(() => { throw new Error('expected config error'); }, error => error);
      assert.equal(missingProfile.code, 'INVALID_CONFIG');

      await h.writeLocal('error-upload.bin', Buffer.alloc(100, 0x11));
      const badBudget = await client.transferStart({
        profilePath: h.profilePath, sessionId: 'session-a', direction: 'upload',
        localPath: join(h.root, 'error-upload.bin'), path: '/work/target.bin', budgetMs: 10,
      }).then(() => { throw new Error('expected budget error'); }, error => error);
      assert.equal(badBudget.code, 'INVALID_REQUEST');
      assert.match(badBudget.message, /budgetMs must be between/);
      const badChunk = await client.transferStart({
        profilePath: h.profilePath, sessionId: 'session-a', direction: 'upload',
        localPath: join(h.root, 'error-upload.bin'), path: '/work/target.bin', chunkSize: 1,
      }).then(() => { throw new Error('expected chunk error'); }, error => error);
      assert.equal(badChunk.code, 'INVALID_REQUEST');
      assert.match(badChunk.message, /chunkSize must be between/);
      const bothModes = await client.transferStart({
        profilePath: h.profilePath, sessionId: 'session-a', direction: 'download',
        localPath: join(h.root, 'download-target.bin'), path: '/work/source.bin',
        create: true, overwrite: true, expectedVersion: 'l1-1:1',
      }).then(() => { throw new Error('expected overwrite contract error'); }, error => error);
      assert.equal(bothModes.code, 'INVALID_REQUEST');

      const blocked = await client.transferStatus({
        profilePath: h.profilePath, sessionId: 'blocked', transferId: 'a'.repeat(32),
      }).then(() => { throw new Error('expected authorization error'); }, error => error);
      assert.equal(blocked.code, 'SERVICE_FORBIDDEN');
    } finally { client.close(); }
  } finally { await h.close(); }
});

it('an unbounded transfer wait can hand off a retryable background driver on version drain', async () => {
  const h = await createHarness('handoff-transfer');
  const client = await h.connect();
  try {
    const transferId = 'f'.repeat(32);
    const dir = await h.seedRecord(transferId, { retryAfter: Date.now() + 60000 });
    const waiter = client.transferWait({ profilePath: h.profilePath, sessionId: 'session-a', transferId }, 1500)
      .catch(error => error);
    await waitUntil(() => h.service.status.activeTransfers > 0);
    await assert.rejects(h.connect('cli', { buildVersion: 'next' }), { code: 'SERVICE_VERSION_BUSY' });
    assert.equal((await waiter).code, 'SERVICE_VERSION_BUSY');
    assert.equal(JSON.parse(await readFile(join(dir, 'record.json'), 'utf8')).state, 'transferring');
  } finally { client.close(); await h.close(); }
});

it('transferWait honors waitTimeoutMs without stopping background work', async () => {
  const h = await createHarness('wait-timeout', { remote: { blockDelayMs: 220, registerDelayMs: 0 } });
  try {
    const data = Buffer.alloc(CHUNK * 2 + 3, 0x56);
    await h.writeLocal('wait-timeout-upload.bin', data);
    const starter = await h.connect('mcp');
    const waiter = await h.connect('cli');
    try {
      const started = await starter.transferStart({
        profilePath: h.profilePath, sessionId: 'session-a', direction: 'upload',
        localPath: join(h.root, 'wait-timeout-upload.bin'), path: '/work/target.bin',
        chunkSize: CHUNK, background: true,
      });
      const timed = await waiter.transferWait({
        profilePath: h.profilePath, sessionId: 'session-a', transferId: started.transferId, waitTimeoutMs: 120,
      });
      assert.equal(timed.timedOut, true);
      assert.equal(timed.outcome, undefined);
      const completed = await waiter.transferWait({
        profilePath: h.profilePath, sessionId: 'session-a', transferId: started.transferId, waitTimeoutMs: 8000,
      });
      assert.equal(completed.timedOut, false);
      assert.equal(completed.outcome.state, 'completed');
      assert.deepEqual(await readFile(join(h.root, 'remote-target.bin')), data);
    } finally { starter.close(); waiter.close(); }
  } finally { await h.close(); }
});

it('graceful stop aborts a hosted driver but keeps durable progress and never cancels remote', async () => {
  const h = await createHarness('graceful', { remote: { blockDelayMs: 220, registerDelayMs: 0 } });
  try {
    const data = Buffer.alloc(CHUNK * 4 + 3, 0x7a);
    await h.writeLocal('graceful-upload.bin', data);
    const client = await h.connect('mcp');
    let transferId;
    try {
      const started = await client.transferStart({
        profilePath: h.profilePath, sessionId: 'session-a', direction: 'upload',
        localPath: join(h.root, 'graceful-upload.bin'), path: '/work/target.bin',
        chunkSize: CHUNK, background: true,
      });
      transferId = started.transferId;
      await waitUntil(async () => {
        const record = JSON.parse(await readFile(join(h.transferDir(transferId), 'record.json'), 'utf8'));
        return record.confirmedOffset > 0;
      });
    } finally { client.close(); }
    await h.service.stop({});
    const record = JSON.parse(await readFile(join(h.transferDir(transferId), 'record.json'), 'utf8'));
    assert.ok(record.confirmedOffset > 0);
    assert.equal(['completed', 'failed', 'cancelled'].includes(record.state), false);
    assert.equal(await transferDriverRunning(h.config.identity, transferId), false);
    assert.equal(readRemoteAudit(h.root).some(entry => entry.action === 'transfer_cancel' && entry.transferId === transferId), false);
  } finally { await h.close(); }
});

export { randomUUID, createHash };
