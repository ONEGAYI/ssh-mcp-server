import { it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  probeWaitServiceEndpoint,
  queryProcessStartTime,
  waitServicePaths,
} from '../build/services/wait-service-common.js';
import { WaitService } from '../build/services/wait-service-server.js';
import { connectWaitService } from '../build/services/wait-service-client.js';
import { reapWaitService } from '../build/services/wait-service-admin.js';

const jobCli = fileURLToPath(new URL('../build/cli/job.js', import.meta.url));
const windows = process.platform === 'win32';
const realDelay = ms => new Promise(resolve => setTimeout(resolve, ms));

async function waitUntil(check, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) return;
    if (Date.now() > deadline) throw new Error('waitUntil timed out');
    await realDelay(25);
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

const children = new Set();

async function spawnSleeper() {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], {
    stdio: 'ignore',
    windowsHide: true,
  });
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

function registryFor(paths, overrides = {}) {
  const now = new Date().toISOString();
  return {
    schemaVersion: 1,
    serviceId: 'stale-service-id',
    pid: process.pid,
    processStartTime: 'test:stale',
    protocolVersion: 1,
    buildVersion: '3.0.0',
    endpoint: paths.endpoint,
    tokenPath: paths.tokenPath,
    startedAt: now,
    lastHeartbeatAt: now,
    observedTasks: 0,
    ...overrides,
  };
}

function jobEnv(stateDir, extra = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('ZCODE_') || key === 'SSH_MCP_SERVICE_STATE_DIR' || key === 'SSH_MCP_SETUP_DEFAULTS') {
      delete env[key];
    }
  }
  return { ...env, SSH_MCP_SERVICE_STATE_DIR: stateDir, ...extra };
}

function runReapCli(stateDir) {
  const result = spawnSync(process.execPath, [jobCli, 'service', 'reap'], {
    env: jobEnv(stateDir),
    encoding: 'utf8',
    timeout: 15000,
  });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  return JSON.parse(result.stdout.trim().split('\n').at(-1));
}

it('reap leaves a live service untouched while cleaning old temp files and honoring age', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ssh-mcp-reap-live-'));
  const paths = waitServicePaths(join(root, 'service'));
  const service = new WaitService({
    stateDir: paths.stateDir,
    buildVersion: '3.0.0',
    processStartTime: 'test:live',
    idleTimeoutMs: 60000,
    heartbeatIntervalMs: 60000,
  });
  try {
    await service.start();
    const oldTemp = join(paths.stateDir, 'old-write.tmp');
    const freshTemp = join(paths.stateDir, 'fresh-write.tmp');
    const oldInboxTemp = join(paths.inboxDir, 'old-inbox.tmp');
    await writeFile(oldTemp, 'old');
    await writeFile(freshTemp, 'fresh');
    await writeFile(oldInboxTemp, 'old');
    const old = new Date(Date.now() - 2 * 3600 * 1000);
    await utimes(oldTemp, old, old);
    await utimes(oldInboxTemp, old, old);

    const result = await reapWaitService({ stateDir: paths.stateDir, tempMaxAgeMs: 3600000 });
    assert.equal(result.running, true);
    assert.equal(result.serviceId, service.serviceId);
    assert.equal(result.removedRegistry, false);
    assert.equal(result.removedEndpoint, false);
    assert.deepEqual(result.terminatedServicePids, []);
    assert.deepEqual(result.removedTempFiles.sort(), ['inbox/old-inbox.tmp', 'old-write.tmp']);
    await assert.rejects(stat(oldTemp), { code: 'ENOENT' });
    await assert.rejects(stat(oldInboxTemp), { code: 'ENOENT' });
    assert.equal((await stat(freshTemp)).isFile(), true);
    assert.equal((await stat(paths.registryPath)).isFile(), true);
    const client = await connectWaitService({ stateDir: paths.stateDir, clientType: 'cli' });
    try {
      assert.equal((await client.status()).serviceId, service.serviceId);
    } finally {
      client.close();
    }
  } finally {
    await service.stop({ force: true }).catch(() => {});
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
  }
});

it('reap cleans a stale registry and dead endpoint without killing a reused PID', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ssh-mcp-reap-stale-'));
  const paths = waitServicePaths(join(root, 'service'));
  const sleeper = await spawnSleeper();
  try {
    await mkdir(paths.stateDir, { recursive: true });
    const stale = registryFor(paths, { pid: sleeper.pid, processStartTime: 'win:1' });
    await writeFile(paths.registryPath, JSON.stringify(stale));
    await writeFile(paths.tokenPath, 'a'.repeat(64));
    const dead = spawnSync(process.execPath, ['-e', ''], { stdio: 'ignore' });
    await writeFile(paths.startLockPath, JSON.stringify({ pid: dead.pid, acquiredAt: Date.now() }));

    const result = await reapWaitService({ stateDir: paths.stateDir });
    assert.equal(result.running, false);
    assert.equal(result.removedRegistry, true);
    assert.equal(result.removedStaleLock, true);
    await assert.rejects(stat(paths.startLockPath), { code: 'ENOENT' });
    assert.ok(result.pidReused.includes(sleeper.pid), JSON.stringify(result));
    assert.deepEqual(result.terminatedServicePids, []);
    await assert.rejects(stat(paths.registryPath), { code: 'ENOENT' });
    assert.equal(isAlive(sleeper.pid), true, 'a PID reused by an unrelated process must never be killed');
    assert.equal(await probeWaitServiceEndpoint(paths.endpoint, 100), false);
  } finally {
    await cleanupChildren();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
  }
});

it('reap terminates verified stale service and legacy waiter processes while protecting reused PIDs', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ssh-mcp-reap-identity-'));
  const paths = waitServicePaths(join(root, 'service'));
  try {
    await mkdir(paths.stateDir, { recursive: true });

    const staleService = await spawnSleeper();
    const staleServiceStart = await queryProcessStartTime(staleService.pid);
    assert.ok(staleServiceStart, 'the platform process start-time probe must work');
    await writeFile(paths.registryPath, JSON.stringify(registryFor(paths, {
      pid: staleService.pid,
      processStartTime: staleServiceStart,
      serviceId: 'verified-stale-service',
    })));

    await mkdir(paths.waitersDir, { recursive: true });
    const verifiedWaiter = await spawnSleeper();
    const verifiedWaiterStart = await queryProcessStartTime(verifiedWaiter.pid);
    assert.ok(verifiedWaiterStart);
    await writeFile(join(paths.waitersDir, 'legacy-a.json'), JSON.stringify({
      schemaVersion: 1, pid: verifiedWaiter.pid, processStartTime: verifiedWaiterStart,
    }));
    const reusedWaiter = await spawnSleeper();
    await writeFile(join(paths.waitersDir, 'legacy-b.json'), JSON.stringify({
      schemaVersion: 1, pid: reusedWaiter.pid, processStartTime: 'test:reused-pid',
    }));

    const result = await reapWaitService({ stateDir: paths.stateDir });
    assert.deepEqual(result.terminatedServicePids, [staleService.pid]);
    assert.ok(result.pidReused.includes(reusedWaiter.pid), JSON.stringify(result));
    assert.deepEqual(result.terminatedWaiterPids, [verifiedWaiter.pid]);
    assert.deepEqual(result.removedWaiters.sort(), ['legacy-a.json', 'legacy-b.json']);
    await waitUntil(() => !isAlive(staleService.pid));
    await waitUntil(() => !isAlive(verifiedWaiter.pid));
    assert.equal(isAlive(reusedWaiter.pid), true, 'mismatched waiter PID must not be killed');
    await assert.rejects(stat(paths.registryPath), { code: 'ENOENT' });
    await assert.rejects(stat(join(paths.waitersDir, 'legacy-a.json')), { code: 'ENOENT' });
    await assert.rejects(stat(join(paths.waitersDir, 'legacy-b.json')), { code: 'ENOENT' });
  } finally {
    await cleanupChildren();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
  }
});

it('service reap and stop --force CLI report stale state without killing an unrelated PID', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ssh-mcp-reap-cli-'));
  const paths = waitServicePaths(join(root, 'service'));
  const sleeper = await spawnSleeper();
  try {
    const fresh = runReapCli(paths.stateDir);
    assert.equal(fresh.kind, 'service-reap');
    assert.equal(fresh.running, false);
    assert.equal(fresh.removedRegistry, false);
    assert.deepEqual(fresh.removedTempFiles, []);

    await mkdir(paths.stateDir, { recursive: true });
    await writeFile(paths.registryPath, JSON.stringify(registryFor(paths, {
      pid: sleeper.pid,
      processStartTime: 'win:1',
      serviceId: 'stale-cli-service',
    })));
    const oldTemp = join(paths.stateDir, 'stale.tmp');
    await writeFile(oldTemp, 'x');
    const old = new Date(Date.now() - 3 * 3600 * 1000);
    await utimes(oldTemp, old, old);

    const stop = spawnSync(process.execPath, [jobCli, 'service', 'stop', '--force'], {
      env: jobEnv(paths.stateDir),
      encoding: 'utf8',
      timeout: 15000,
    });
    assert.equal(stop.status, 0, `${stop.stdout}\n${stop.stderr}`);
    const stopped = JSON.parse(stop.stdout.trim().split('\n').at(-1));
    assert.equal(stopped.kind, 'service-stop');
    assert.equal(stopped.running, false);
    assert.equal(stopped.stopped, false);
    assert.equal(isAlive(sleeper.pid), true, 'stop must not signal a PID taken from a stale registry');

    const reaped = runReapCli(paths.stateDir);
    assert.equal(reaped.removedRegistry, true);
    assert.deepEqual(reaped.removedTempFiles, ['stale.tmp']);
    assert.ok(reaped.pidReused.includes(sleeper.pid));
    assert.equal(isAlive(sleeper.pid), true);
    await assert.rejects(stat(paths.registryPath), { code: 'ENOENT' });
    await assert.rejects(stat(oldTemp), { code: 'ENOENT' });
  } finally {
    await cleanupChildren();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
  }
});

it('reap removes a dead POSIX socket file left behind by an exited listener', {
  skip: windows, timeout: 10000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'ssh-mcp-reap-socket-'));
  const paths = waitServicePaths(join(root, 'service'));
  try {
    await mkdir(paths.stateDir, { recursive: true });
    const listener = spawn(process.execPath, [
      '-e',
      `const net=require('net');const s=net.createServer(()=>{});s.listen(process.argv[1],()=>process.exit(0));`,
      paths.endpoint,
    ], { stdio: 'ignore' });
    await once(listener, 'exit');
    assert.equal((await stat(paths.endpoint)).isSocket(), true);
    const result = await reapWaitService({ stateDir: paths.stateDir });
    assert.equal(result.removedEndpoint, true);
    await assert.rejects(stat(paths.endpoint), { code: 'ENOENT' });
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
  }
});
