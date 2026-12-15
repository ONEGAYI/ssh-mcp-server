import { it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { loadWorkspaceConfig, identityStateDirectory } from '../build/config/workspace.js';
import { transferDriverEndpoint } from '../build/services/transfer-driver.js';
import { reapWaitService } from '../build/services/wait-service-admin.js';
import { createTransferServiceRegistration, writeTransferServiceRegistration } from '../build/services/wait-service-transfer-registry.js';
import { WaitService } from '../build/services/wait-service-server.js';
import { FileService } from '../build/services/file-service.js';
import { TransferService } from '../build/services/transfer-service.js';
import { createFakeTransferRemote } from './fixtures/fake-transfer-remote.mjs';

const children = new Set();

async function waitUntil(check, timeoutMs = 5000, intervalMs = 30) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) return;
    if (Date.now() > deadline) throw new Error('waitUntil timed out');
    await delay(intervalMs);
  }
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code !== 'ESRCH';
  }
}

async function spawnNode(args) {
  const child = spawn(process.execPath, args, { stdio: 'ignore', windowsHide: true });
  children.add(child);
  await once(child, 'spawn');
  child.once('exit', () => children.delete(child));
  return child;
}

async function cleanupChildren() {
  for (const child of children) {
    if (child.exitCode === null && child.signalCode === null) child.kill();
  }
  await Promise.all([...children].map(child => once(child, 'exit').catch(() => undefined)));
  children.clear();
}

async function createReapFixture(name) {
  const root = await mkdtemp(join(tmpdir(), `ssh-mcp-reap-transfer-${name}-`));
  const profilePath = join(root, '.ssh-mcp-workspace.json');
  await writeFile(join(root, 'ssh.json'), JSON.stringify({
    conn: { host: '127.0.0.1', port: 1, username: 'tester', password: 'fixture-only' },
  }));
  await writeFile(profilePath, JSON.stringify({
    workspaceId: 'ws-reap', bindingName: 'alpha', connectionName: 'conn',
    sshConfigFile: './ssh.json', remoteRoot: '/work', remoteStateDir: '/state', localStateDir: './state',
  }));
  const config = await loadWorkspaceConfig(profilePath);
  const stateDir = join(root, 'service');
  const transferDir = id => join(identityStateDirectory(config.localStateDir, config.identity), 'transfers', id);
  const seed = async (transferId, recordFields = {}, driver) => {
    const directory = transferDir(transferId);
    await mkdir(directory, { recursive: true });
    const record = {
      schemaVersion: 1, transferId, workspaceId: config.workspaceId, sessionId: 'session-a',
      direction: 'download', localPath: join(root, `${transferId}.bin`), remotePath: '/work/source.bin',
      totalBytes: 1024, totalSha256: 'a'.repeat(64), chunkSize: 65536,
      overwrite: false, create: false, expectedVersion: null,
      createdAt: new Date().toISOString(), expiresAt: Date.now() + 86400000,
      background: true, totalBytesKnown: true, state: 'transferring', confirmedOffset: 128,
      ...recordFields,
    };
    await writeFile(join(directory, 'record.json'), JSON.stringify(record));
    if (driver !== undefined) await writeFile(join(directory, 'driver.json'), JSON.stringify(driver));
    await writeTransferServiceRegistration(createTransferServiceRegistration({
      transferId, profilePath, workspaceId: config.workspaceId, bindingName: 'alpha',
      sessionId: record.sessionId, direction: record.direction, createdAt: record.createdAt,
    }), { stateDir });
    return { directory, record };
  };
  const pathExists = path => stat(path).then(() => true, error => { if (error.code === 'ENOENT') return false; throw error; });
  return { root, profilePath, config, stateDir, transferDir, seed, pathExists };
}

it('reap preserves uncertain records and registrations from a replaced binding', async () => {
  const f = await createReapFixture('uncertain');
  try {
    const id = 'd'.repeat(32);
    const { directory, record } = await f.seed(id, {}, { error: { phase: 'transfer-state' } });
    const registration = join(f.stateDir, 'transfers', id + '.json');
    const contents = JSON.parse(await readFile(registration, 'utf8'));
    await writeFile(registration, JSON.stringify({ ...contents, transferDirectory: directory }));
    await writeFile(join(directory, 'record.json'), '{');
    const unreadable = await reapWaitService({ stateDir: f.stateDir });
    assert.deepEqual(unreadable.removedTransferRegistrations, []);
    assert.ok(await f.pathExists(join(directory, 'driver.json')));
    await writeFile(join(directory, 'record.json'), JSON.stringify(record));
    const profile = JSON.parse(await readFile(f.profilePath, 'utf8'));
    await writeFile(f.profilePath, JSON.stringify({ ...profile, remoteRoot: '/replacement' }));
    assert.deepEqual((await reapWaitService({ stateDir: f.stateDir })).removedTransferRegistrations, []);
    assert.ok(await f.pathExists(registration));
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

it('reap cleans stale transfer drivers and terminal/expired registrations while preserving resumable records', async () => {
  const fixture = await createReapFixture('stale');
  try {
    const deadPid = spawnSync(process.execPath, ['-e', ''], { stdio: 'ignore' }).pid;
    const activeId = 'a'.repeat(32);
    const active = await fixture.seed(activeId, { state: 'transferring' }, { pid: deadPid, token: 'dead-active' });
    const terminalId = 'b'.repeat(32);
    const terminal = await fixture.seed(terminalId, { state: 'completed', completedAt: Date.now() - 1000 }, { pid: deadPid, token: 'dead-done' });
    const expiredId = 'c'.repeat(32);
    const expired = await fixture.seed(expiredId, { state: 'transferring', expiresAt: Date.now() - 1000 }, { pid: deadPid, token: 'dead-expired' });
    const pausedId = 'd'.repeat(32);
    const paused = await fixture.seed(pausedId, { state: 'transferring' }, {
      pid: 0, token: 'paused-token',
      error: { code: 'EPERM', message: 'State file access refused', phase: 'transfer-state', retriable: true },
      retryAfter: Date.now() + 60000,
    });

    const result = await reapWaitService({ stateDir: fixture.stateDir });
    assert.equal(result.running, false);
    assert.ok(result.removedTransferDrivers.includes(`${activeId}/driver.json`));
    assert.ok(result.removedTransferDrivers.includes(`${terminalId}/driver.json`));
    assert.ok(result.removedTransferDrivers.includes(`${expiredId}/driver.json`));
    assert.equal(result.removedTransferDrivers.includes(`${pausedId}/driver.json`), false);
    await assert.rejects(stat(join(active.directory, 'driver.json')), { code: 'ENOENT' });
    await assert.rejects(stat(join(terminal.directory, 'driver.json')), { code: 'ENOENT' });
    await assert.rejects(stat(join(expired.directory, 'driver.json')), { code: 'ENOENT' });
    assert.equal(await fixture.pathExists(join(paused.directory, 'driver.json')), true,
      'paused diagnostic metadata stays resumable');
    for (const entry of [active, terminal, expired, paused]) {
      assert.equal(await fixture.pathExists(join(entry.directory, 'record.json')), true, 'records are never deleted by reap');
    }
    assert.ok(result.removedTransferRegistrations.includes(`${terminalId}.json`));
    assert.ok(result.removedTransferRegistrations.includes(`${expiredId}.json`));
    assert.equal(result.removedTransferRegistrations.includes(`${activeId}.json`), false);
    assert.equal(result.removedTransferRegistrations.includes(`${pausedId}.json`), false);
    await assert.rejects(stat(join(fixture.stateDir, 'transfers', `${terminalId}.json`)), { code: 'ENOENT' });
    await assert.rejects(stat(join(fixture.stateDir, 'transfers', `${expiredId}.json`)), { code: 'ENOENT' });
    assert.equal(await fixture.pathExists(join(fixture.stateDir, 'transfers', `${activeId}.json`)), true);
    assert.equal(await fixture.pathExists(join(fixture.stateDir, 'transfers', `${pausedId}.json`)), true);
  } finally {
    await rm(fixture.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(() => {});
  }
});

it('reap terminates verified legacy transfer workers and preserves reused PIDs', async () => {
  const fixture = await createReapFixture('legacy');
  try {
    const workerScript = join(fixture.root, 'transfer-worker.js');
    await writeFile(workerScript, 'setInterval(() => {}, 1000);\n');
    const legacyId = 'e'.repeat(32);
    await fixture.seed(legacyId, { state: 'transferring' });
    const legacyWorker = await spawnNode([
      workerScript, '--workspace', fixture.profilePath, '--session', 'session-a', '--transfer-id', legacyId,
    ]);
    await fixture.seed(legacyId, { state: 'transferring' });
    // seed() already wrote a registration and record; add the legacy metadata.
    await writeFile(join(fixture.transferDir(legacyId), 'driver.json'), JSON.stringify({
      pid: legacyWorker.pid, token: 'legacy-worker',
    }));

    const reusedId = 'f'.repeat(32);
    const sleeper = await spawnNode(['-e', 'setInterval(() => {}, 1000);']);
    await fixture.seed(reusedId, { state: 'transferring' }, {
      pid: sleeper.pid, token: 'reused-pid-driver', processStartTime: 'test:mismatch',
    });

    const result = await reapWaitService({ stateDir: fixture.stateDir });
    assert.ok(result.terminatedTransferDriverPids.includes(legacyWorker.pid), JSON.stringify(result));
    assert.ok(result.transferPidReused.includes(sleeper.pid), JSON.stringify(result));
    assert.equal(result.terminatedTransferDriverPids.includes(sleeper.pid), false);
    await waitUntil(() => !isAlive(legacyWorker.pid));
    assert.equal(isAlive(sleeper.pid), true, 'a PID reused by an unrelated process must never be killed');
    await assert.rejects(stat(join(fixture.transferDir(legacyId), 'driver.json')), { code: 'ENOENT' });
    await assert.rejects(stat(join(fixture.transferDir(reusedId), 'driver.json')), { code: 'ENOENT' });
    assert.equal(await fixture.pathExists(join(fixture.transferDir(legacyId), 'record.json')), true);
    assert.equal(await fixture.pathExists(join(fixture.stateDir, 'transfers', `${legacyId}.json`)), true);
  } finally {
    await cleanupChildren();
    await rm(fixture.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(() => {});
  }
});

it('reap keeps a live transfer driver endpoint and a live service-managed driver untouched', async () => {
  const fixture = await createReapFixture('live-endpoint');
  try {
    const liveId = '1'.repeat(32);
    const { directory } = await fixture.seed(liveId, { state: 'transferring' }, {
      pid: process.pid, token: 'live-server', processStartTime: 'test:live',
    });
    const server = createServer(socket => socket.destroy());
    const endpoint = transferDriverEndpoint(fixture.config.identity, liveId);
    await new Promise((resolveListen, rejectListen) => {
      server.once('error', rejectListen);
      server.listen(endpoint, () => resolveListen());
    });
    try {
      const result = await reapWaitService({ stateDir: fixture.stateDir });
      assert.equal(result.removedTransferDrivers.includes(`${liveId}/driver.json`), false);
      assert.equal(result.terminatedTransferDriverPids.includes(process.pid), false);
      assert.equal(await fixture.pathExists(join(directory, 'driver.json')), true);
      assert.equal(isAlive(process.pid), true);
    } finally {
      await new Promise(resolveClose => server.close(resolveClose));
    }
  } finally {
    await rm(fixture.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(() => {});
  }

  const root = await mkdtemp(join(tmpdir(), 'ssh-mcp-reap-transfer-live-service-'));
  try {
    const profilePath = join(root, '.ssh-mcp-workspace.json');
    await writeFile(join(root, 'ssh.json'), JSON.stringify({
      conn: { host: '127.0.0.1', port: 1, username: 'tester', password: 'fixture-only' },
    }));
    await writeFile(profilePath, JSON.stringify({
      workspaceId: 'ws-reap-live', bindingName: 'alpha', connectionName: 'conn',
      sshConfigFile: './ssh.json', remoteRoot: '/work', remoteStateDir: '/state', localStateDir: './state',
    }));
    const config = await loadWorkspaceConfig(profilePath);
    const stateDir = join(root, 'service');
    const remote = createFakeTransferRemote(root, { registerDelayMs: 0, blockDelayMs: 120 });
    const service = new WaitService({
      stateDir,
      idleTimeoutMs: 60000,
      heartbeatIntervalMs: 60000,
      buildVersion: '3.0.0',
      processStartTime: 'test:live-service-reap',
      transferScanIntervalMs: 15,
      transferRuntimeFactory: async (profile, helpers) => {
        const runtimeConfig = await loadWorkspaceConfig(profile);
        const files = new FileService(remote, runtimeConfig);
        const transfers = new TransferService(remote, runtimeConfig, files, { driverRequest: helpers.driverRequest });
        return { config: runtimeConfig, transfers, close() {} };
      },
    });
    try {
      await service.start();
      const source = join(root, 'live-upload.bin');
      await writeFile(source, Buffer.alloc(64 * 1024 * 3 + 5, 0x31));
      const client = await import('../build/services/wait-service-client.js').then(module =>
        module.connectWaitService({ stateDir, clientType: 'mcp', connectTimeoutMs: 1000, requestTimeoutMs: 3000 }));
      let transferId;
      try {
        const started = await client.transferStart({
          profilePath, sessionId: 'session-live', direction: 'upload', localPath: source,
          path: '/work/target.bin', chunkSize: 64 * 1024, background: true,
        });
        transferId = started.transferId;
        await waitUntil(async () => {
          const serviceStatus = await client.status();
          return serviceStatus.activeTransfers >= 1;
        });
        const result = await reapWaitService({ stateDir });
        assert.equal(result.running, true);
        assert.equal(result.removedTransferDrivers.length, 0);
        assert.equal(result.terminatedTransferDriverPids.length, 0);
        const driver = JSON.parse(await readFile(join(identityStateDirectory(config.localStateDir, config.identity),
          'transfers', transferId, 'driver.json'), 'utf8'));
        assert.equal(driver.pid, process.pid);
        await waitUntil(async () => (await remote.state(transferId).catch(() => null))?.state === 'completed');
      } finally { client.close(); }
    } finally {
      await service.stop({ force: true }).catch(() => {});
    }
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(() => {});
  }
});
