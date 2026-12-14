import { it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WaitService } from '../build/services/wait-service-server.js';
import { loadWorkspaceConfig, identityStateDirectory } from '../build/config/workspace.js';
import { FileService } from '../build/services/file-service.js';
import { TransferService } from '../build/services/transfer-service.js';
import { createTransferServiceRegistration, writeTransferServiceRegistration } from '../build/services/wait-service-transfer-registry.js';
import { connectWaitService } from '../build/services/wait-service-client.js';
import { createFakeTransferRemote, readRemoteAudit } from './fixtures/fake-transfer-remote.mjs';

const jobCli = fileURLToPath(new URL('../build/cli/job.js', import.meta.url));
const packageJson = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
const CHUNK = 64 * 1024;

function baseEnv(extra = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('ZCODE_') || key.startsWith('CLAUDE_') || key.startsWith('SSH_MCP_')) delete env[key];
  }
  return { ...env, ...extra };
}

function serviceEnv(stateDir, root, extra = {}) {
  return baseEnv({
    SSH_MCP_SERVICE_STATE_DIR: stateDir,
    HOME: join(root, 'home'),
    USERPROFILE: join(root, 'home'),
    ...extra,
  });
}

function runJob(args, options = {}) {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, [jobCli, ...args], {
      cwd: resolve(fileURLToPath(new URL('..', import.meta.url))),
      env: options.env ?? baseEnv(),
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill(); } catch { /* gone */ }
      rejectRun(new Error(`job CLI timed out: ${args.join(' ')}\n${stdout}\n${stderr}`));
    }, options.timeoutMs ?? 20000);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', error => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rejectRun(error);
    });
    child.on('close', (status, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveRun({ status, signal, stdout, stderr });
    });
  });
}

function parsePackets(stdout) {
  return stdout.split(/\r?\n/).filter(line => line.startsWith('{')).map(line => JSON.parse(line));
}

function parseSingleJson(text, label = 'output') {
  const lines = text.trim().split(/\r?\n/).filter(Boolean);
  assert.ok(lines.length > 0, `${label} is empty`);
  return JSON.parse(lines.at(-1));
}

function parseError(run, label = 'error') {
  assert.notEqual(run.status, 0, `${label} unexpectedly succeeded: ${run.stdout}\n${run.stderr}`);
  const error = parseSingleJson(run.stderr, `${label} stderr`);
  assert.equal(error.kind, 'error', JSON.stringify(error));
  return error;
}

async function waitUntil(check, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) return;
    if (Date.now() > deadline) throw new Error('waitUntil timed out');
    await new Promise(resolveDelay => setTimeout(resolveDelay, 20));
  }
}

async function exists(path) {
  return stat(path).then(() => true, error => { if (error.code === 'ENOENT') return false; throw error; });
}

function countTransferWorkers(root) {
  if (process.platform === 'win32') {
    const script = "@(Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -and $_.CommandLine.Contains($env:SSH_MCP_TRANSFER_MATCH) }).Count";
    const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      env: { ...process.env, SSH_MCP_TRANSFER_MATCH: root },
      encoding: 'utf8', timeout: 10000, windowsHide: true,
    });
    if (result.status !== 0) return -1;
    return Number(result.stdout.trim());
  }
  const result = spawnSync('ps', ['-eo', 'args='], { encoding: 'utf8', timeout: 5000 });
  if (result.status !== 0) return -1;
  return result.stdout.split('\n').filter(line => line.includes('transfer-worker.js') && line.includes(root)).length;
}

async function withService(name, run, options = {}) {
  const root = await mkdtemp(join(tmpdir(), `ssh-mcp-cli-transfer-${name}-`));
  const profilePath = join(root, '.ssh-mcp-workspace.json');
  await writeFile(join(root, 'ssh.json'), JSON.stringify({
    conn: { host: '127.0.0.1', port: 1, username: 'tester', password: 'fixture-only' },
  }));
  await writeFile(profilePath, JSON.stringify({
    workspaceId: 'ws-cli', bindingName: 'alpha', connectionName: 'conn',
    sshConfigFile: './ssh.json', remoteRoot: '/work', remoteStateDir: '/state',
    localStateDir: './state',
  }));
  const config = await loadWorkspaceConfig(profilePath);
  const remote = createFakeTransferRemote(root, options.remote ?? { registerDelayMs: 0, blockDelayMs: 20 });
  const stateDir = join(root, 'service');
  const service = new WaitService({
    stateDir,
    idleTimeoutMs: 120000,
    heartbeatIntervalMs: 60000,
    buildVersion: '3.0.0',
    processStartTime: `test:cli-${name}`,
    transferScanIntervalMs: 15,
    ...(options.service ?? {}),
    transferRuntimeFactory: async (profile, helpers) => {
      const runtimeConfig = await loadWorkspaceConfig(profile);
      const files = new FileService(remote, runtimeConfig);
      const transfers = new TransferService(remote, runtimeConfig, files, { driverRequest: helpers.driverRequest });
      return { config: runtimeConfig, transfers, close() {} };
    },
  });
  const env = serviceEnv(stateDir, root);
  const invoke = (args, runOptions = {}) => runJob([
    ...args, '--workspace', profilePath, '--session', runOptions.session ?? 'sess-1',
  ], { env: runOptions.env ?? env, timeoutMs: runOptions.timeoutMs ?? 20000 });
  const transferDir = id => join(identityStateDirectory(config.localStateDir, config.identity), 'transfers', id);
  const seedRecord = async (id, fields = {}) => {
    const directory = transferDir(id);
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, 'record.json'), JSON.stringify({
      schemaVersion: 1, transferId: id, workspaceId: config.workspaceId, sessionId: 'sess-1',
      direction: 'download', localPath: join(root, `${id}.bin`), remotePath: '/work/source.bin',
      totalBytes: CHUNK * 2, totalSha256: 'a'.repeat(64), chunkSize: CHUNK,
      overwrite: false, create: true, expectedVersion: null,
      createdAt: new Date().toISOString(), expiresAt: Date.now() + 86400000,
      background: true, totalBytesKnown: true, state: 'transferring', confirmedOffset: 0,
      ...fields,
    }));
    return directory;
  };
  const register = async (id, fields = {}) => writeTransferServiceRegistration(createTransferServiceRegistration({
    profilePath, workspaceId: config.workspaceId, bindingName: 'alpha',
    sessionId: fields.sessionId ?? 'sess-1', transferId: id,
    direction: fields.direction ?? 'download', createdAt: fields.createdAt,
  }), { stateDir });
  try {
    await service.start();
    await run({ root, profilePath, config, env, stateDir, remote, service, invoke, transferDir, seedRecord, register });
  } finally {
    await service.stop({ force: true }).catch(() => {});
    const child = relative(tmpdir(), root);
    assert.ok(child && !isAbsolute(child) && !child.startsWith('..'));
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(() => {});
  }
}

it('transfer start/wait/status/ack work through the service with compatible output and exit codes', async () => {
  await withService('happy', async ({ root, env, remote, seedRecord, register, invoke }) => {
    const data = Buffer.alloc(CHUNK * 2 + 13, 0x51);
    await writeFile(join(root, 'upload.bin'), data);
    const started = await invoke(['transfer', 'start', '--direction', 'upload',
      '--local', join(root, 'upload.bin'), '--remote', '/work/target.bin', '--chunk-size', String(CHUNK)]);
    assert.equal(started.status, 0, `${started.stdout}\n${started.stderr}`);
    const upload = parseSingleJson(started.stdout, 'upload start');
    assert.equal(upload.kind, 'transfer-result');
    assert.equal(upload.state, 'completed');
    assert.equal(upload.acknowledgementRequired, true);
    assert.deepEqual(await readFile(join(root, 'remote-target.bin')), data);
    const pending = parseSingleJson((await invoke(['transfer', 'pending'])).stdout, 'pending');
    assert.equal(pending.transfers.length, 1);
    assert.equal(pending.transfers[0].transferId, upload.transferId);
    const acked = await invoke(['transfer', 'ack', '--transfer-id', upload.transferId]);
    assert.equal(acked.status, 0, acked.stderr);
    assert.deepEqual(JSON.parse(acked.stdout.trim()), { acknowledged: true, transferId: upload.transferId, state: 'completed' });
    assert.deepEqual(parseSingleJson((await invoke(['transfer', 'pending'])).stdout).transfers, []);

    await writeFile(join(root, 'remote-source.bin'), Buffer.alloc(CHUNK + 7, 0x62));
    const target = join(root, 'download.bin');
    const downloaded = await invoke(['transfer', 'start', '--direction', 'download',
      '--local', target, '--remote', '/work/source.bin', '--chunk-size', String(CHUNK)]);
    assert.equal(downloaded.status, 0, `${downloaded.stdout}\n${downloaded.stderr}`);
    const download = parseSingleJson(downloaded.stdout, 'download start');
    assert.equal(download.kind, 'transfer-result');
    assert.equal(download.state, 'completed');
    assert.deepEqual(await readFile(target), Buffer.alloc(CHUNK + 7, 0x62));
    const status = await invoke(['transfer', 'status', '--transfer-id', download.transferId]);
    assert.equal(status.status, 0, status.stderr);
    const statusBody = parseSingleJson(status.stdout, 'status');
    assert.equal(statusBody.state, 'completed');
    assert.equal(statusBody.transferId, download.transferId);

    // Unknown ids keep the durable error contract.
    const missing = parseError(await invoke(['transfer', 'status', '--transfer-id', 'f'.repeat(32)]), 'missing');
    assert.equal(missing.code, 'TRANSFER_NOT_FOUND');
    assert.equal(missing.transferId, 'f'.repeat(32));
    const cross = parseError(await invoke(['transfer', 'status', '--transfer-id', download.transferId], { session: 'sess-other' }), 'cross session');
    assert.equal(cross.code, 'TRANSFER_SCOPE_MISMATCH');

    // Seed a foreground record to verify the replay shape of status output.
    const seededId = 'a'.repeat(32);
    await seedRecord(seededId, { state: 'transferring', confirmedOffset: 4096, background: false });
    await register(seededId);
    const seeded = parseSingleJson((await invoke(['transfer', 'status', '--transfer-id', seededId])).stdout, 'seeded status');
    assert.equal(seeded.state, 'transferring');
    assert.equal(seeded.confirmedOffset, 4096);
    assert.equal(seeded.transferId, seededId);

    // Overwrite/create contract errors flow through the service.
    await writeFile(join(root, 'existing.bin'), 'existing');
    const conflict = await invoke(['transfer', 'start', '--direction', 'download',
      '--local', join(root, 'existing.bin'), '--remote', '/work/source.bin']);
    const fault = parseError(conflict, 'download conflict');
    assert.equal(fault.code, 'FILE_CONFLICT');
    const overwriteNoVersion = await invoke(['transfer', 'start', '--direction', 'download',
      '--local', join(root, 'existing.bin'), '--remote', '/work/source.bin', '--overwrite']);
    assert.equal(parseError(overwriteNoVersion, 'overwrite without version').code, 'INVALID_REQUEST');
  });
});

it('budget exhaustion returns transfer-started progress and wait/resume continue without resending confirmed blocks', async () => {
  await withService('budget', async ({ root, env, remote, invoke }) => {
    const data = Buffer.alloc(CHUNK * 5 + 9, 0x33);
    await writeFile(join(root, 'budget-upload.bin'), data);
    const started = await invoke(['transfer', 'start', '--direction', 'upload',
      '--local', join(root, 'budget-upload.bin'), '--remote', '/work/target.bin',
      '--chunk-size', String(CHUNK), '--budget', '1000'], { timeoutMs: 30000 });
    assert.equal(started.status, 0, `${started.stdout}\n${started.stderr}`);
    const progress = parseSingleJson(started.stdout, 'budget start');
    assert.equal(progress.kind, 'transfer-started');
    assert.equal(progress.state, 'transferring');
    assert.equal(progress.budgetExhausted, true);
    assert.match(progress.hint, /transfer wait --transfer-id/);
    assert.ok(progress.confirmedOffset >= CHUNK && progress.confirmedOffset < data.length);

    const resumed = await invoke(['transfer', 'resume', '--transfer-id', progress.transferId, '--budget', '1000'],
      { timeoutMs: 30000 });
    assert.equal(resumed.status, 0, `${resumed.stdout}\n${resumed.stderr}`);
    const resumedProgress = parseSingleJson(resumed.stdout, 'resume progress');
    assert.equal(resumedProgress.kind, 'transfer-progress');
    assert.equal(resumedProgress.state, 'transferring');
    assert.ok(resumedProgress.confirmedOffset > progress.confirmedOffset);

    const waited = await invoke(['transfer', 'wait', '--transfer-id', progress.transferId, '--wait-timeout', '15000'],
      { timeoutMs: 30000 });
    assert.equal(waited.status, 0, `${waited.stdout}\n${waited.stderr}`);
    const result = parseSingleJson(waited.stdout, 'wait result');
    assert.equal(result.kind, 'transfer-result');
    assert.equal(result.state, 'completed');
    assert.equal(result.acknowledgementRequired, true);
    assert.deepEqual(await readFile(join(root, 'remote-target.bin')), data);
    const blocks = readRemoteAudit(root).filter(entry => entry.action === 'transfer_block' && entry.transferId === progress.transferId);
    const offsets = blocks.map(entry => entry.offset);
    assert.deepEqual([...new Set(offsets)].sort((a, b) => a - b), [0, CHUNK, CHUNK * 2, CHUNK * 3, CHUNK * 4, CHUNK * 5]);

    // Download resume returns transfer-progress while budget remains and
    // transfer-result once the transfer finishes.
    await writeFile(join(root, 'remote-source.bin'), Buffer.alloc(CHUNK * 3 + 5, 0x24));
    const target = join(root, 'budget-download.bin');
    const first = await invoke(['transfer', 'start', '--direction', 'download',
      '--local', target, '--remote', '/work/source.bin',
      '--chunk-size', String(CHUNK), '--budget', '1000'], { timeoutMs: 30000 });
    assert.equal(first.status, 0, `${first.stdout}\n${first.stderr}`);
    const firstBody = parseSingleJson(first.stdout, 'download partial');
    assert.equal(firstBody.kind, 'transfer-started');
    assert.equal(firstBody.budgetExhausted, true);
    const resumedDownload = await invoke(['transfer', 'resume', '--transfer-id', firstBody.transferId, '--budget', '30000'],
      { timeoutMs: 30000 });
    assert.equal(resumedDownload.status, 0, `${resumedDownload.stdout}\n${resumedDownload.stderr}`);
    const resumedBody = parseSingleJson(resumedDownload.stdout, 'resume result');
    assert.equal(resumedBody.kind, 'transfer-result');
    assert.equal(resumedBody.state, 'completed');
    assert.equal(resumedBody.acknowledgementRequired, true);
    assert.deepEqual(await readFile(target), Buffer.alloc(CHUNK * 3 + 5, 0x24));
    const fetches = readRemoteAudit(root).filter(entry => entry.action === 'transfer_fetch' && entry.transferId === firstBody.transferId);
    assert.deepEqual([...new Set(fetches.map(entry => entry.offset))].sort((a, b) => a - b), [0, CHUNK, CHUNK * 2, CHUNK * 3]);
  }, { remote: { registerDelayMs: 0, blockDelayMs: 350, fetchDelayMs: 350 } });
});

it('paused and unknown results preserve CLI output shapes, exit codes and acknowledgement guards', async () => {
  await withService('paused-unknown', async ({ root, transferDir, seedRecord, register, invoke }) => {
    const pausedId = 'b'.repeat(32);
    const pausedDir = await seedRecord(pausedId, {
      state: 'transferring', confirmedOffset: CHUNK, totalBytes: CHUNK * 2,
      localPath: join(root, 'paused.bin'), tempPath: join(root, '.ssh-mcp-download-' + pausedId),
    });
    await writeFile(join(pausedDir, 'driver.json'), JSON.stringify({
      pid: 0, token: 'paused', error: { code: 'EPERM', message: 'State file access refused', phase: 'transfer-state', retriable: true },
      retryAfter: Date.now() + 60000,
    }));
    await register(pausedId);
    const pausedWait = await invoke(['transfer', 'wait', '--transfer-id', pausedId, '--wait-timeout', '500']);
    assert.equal(pausedWait.status, 1, `${pausedWait.stdout}\n${pausedWait.stderr}`);
    const pausedBody = parseSingleJson(pausedWait.stdout, 'paused wait');
    assert.equal(pausedBody.kind, 'transfer-wait-paused');
    assert.equal(pausedBody.state, 'paused');
    assert.equal(pausedBody.acknowledgementRequired, false);
    const pausedResume = await invoke(['transfer', 'resume', '--transfer-id', pausedId, '--budget', '1000']);
    assert.equal(pausedResume.status, 1, `${pausedResume.stdout}\n${pausedResume.stderr}`);
    const pausedResumeBody = parseSingleJson(pausedResume.stdout, 'paused resume');
    assert.equal(pausedResumeBody.kind, 'transfer-result');
    assert.equal(pausedResumeBody.state, 'paused');
    assert.equal(pausedResumeBody.acknowledgementRequired, false);
    assert.equal(pausedResumeBody.resumeAttempted, false);
    const pausedAck = parseError(await invoke(['transfer', 'ack', '--transfer-id', pausedId]), 'paused ack');
    assert.equal(pausedAck.code, 'TRANSFER_NOT_FINISHED');

    const unknownId = 'c'.repeat(32);
    const unknownDir = await seedRecord(unknownId, {
      state: 'unknown', confirmedOffset: 100, totalBytes: 100,
      error: { code: 'TRANSFER_STATE_UNKNOWN', message: 'Outcome requires inspection', retriable: false },
    });
    await register(unknownId);
    for (const args of [
      ['transfer', 'wait', '--transfer-id', unknownId, '--wait-timeout', '200'],
      ['transfer', 'resume', '--transfer-id', unknownId, '--budget', '1000'],
    ]) {
      const run = await invoke(args);
      assert.equal(run.status, 1, `${args.join(' ')}: ${run.stdout}\n${run.stderr}`);
      const body = parseSingleJson(run.stdout, args.join(' '));
      assert.equal(body.kind, 'transfer-result');
      assert.equal(body.state, 'unknown');
      assert.equal(body.acknowledgementRequired, false);
      assert.equal(body.error.code, 'TRANSFER_STATE_UNKNOWN');
    }
    const unknownAck = parseError(await invoke(['transfer', 'ack', '--transfer-id', unknownId]), 'unknown ack');
    assert.equal(unknownAck.code, 'TRANSFER_STATE_UNKNOWN');
    await assert.rejects(stat(join(unknownDir, 'ack.json')), { code: 'ENOENT' });
    await assert.rejects(stat(join(pausedDir, 'ack.json')), { code: 'ENOENT' });
  });
});

it('cancel stops a transfer and acknowledgement consumes only the terminal result', async () => {
  await withService('cancel', async ({ root, remote, invoke }) => {
    await writeFile(join(root, 'cancel-upload.bin'), Buffer.alloc(CHUNK * 4 + 3, 0x71));
    const started = await invoke(['transfer', 'start', '--direction', 'upload',
      '--local', join(root, 'cancel-upload.bin'), '--remote', '/work/target.bin',
      '--chunk-size', String(CHUNK), '--budget', '1000'], { timeoutMs: 30000 });
    assert.equal(started.status, 0, `${started.stdout}\n${started.stderr}`);
    const body = parseSingleJson(started.stdout, 'partial upload');
    assert.equal(body.kind, 'transfer-started');
    const cancelled = await invoke(['transfer', 'cancel', '--transfer-id', body.transferId]);
    assert.equal(cancelled.status, 0, `${cancelled.stdout}\n${cancelled.stderr}`);
    const cancelBody = parseSingleJson(cancelled.stdout, 'cancel');
    assert.equal(cancelBody.transferId, body.transferId);
    assert.equal(cancelBody.state, 'cancelled');
    assert.equal((await remote.state(body.transferId)).state, 'cancelled');
    assert.equal(readRemoteAudit(root).some(entry => entry.action === 'transfer_cancel' && entry.transferId === body.transferId), true);
    const pending = parseSingleJson((await invoke(['transfer', 'pending'])).stdout, 'pending cancelled');
    assert.equal(pending.transfers.some(entry => entry.transferId === body.transferId), true);
    const acked = await invoke(['transfer', 'ack', '--transfer-id', body.transferId]);
    assert.equal(acked.status, 0, acked.stderr);
    assert.equal(JSON.parse(acked.stdout.trim()).state, 'cancelled');
    assert.deepEqual(parseSingleJson((await invoke(['transfer', 'pending'])).stdout).transfers, []);
  }, { remote: { registerDelayMs: 0, blockDelayMs: 350 } });
});

it('quick wait timeout reports transfer-wait-paused with exit 0 while the service keeps driving', async () => {
  await withService('wait-timeout', async ({ root, config, profilePath, stateDir, invoke }) => {
    await writeFile(join(root, 'timeout-upload.bin'), Buffer.alloc(CHUNK * 3 + 5, 0x39));
    const client = await connectWaitService({ stateDir, clientType: 'mcp', connectTimeoutMs: 1000, requestTimeoutMs: 3000 });
    try {
      const started = await client.transferStart({
        profilePath, sessionId: 'sess-1', direction: 'upload',
        localPath: join(root, 'timeout-upload.bin'), path: '/work/target.bin',
        chunkSize: CHUNK, background: true,
      });
      const timedOut = await invoke(['transfer', 'wait', '--transfer-id', started.transferId, '--wait-timeout', '120']);
      assert.equal(timedOut.status, 0, `${timedOut.stdout}\n${timedOut.stderr}`);
      const paused = parseSingleJson(timedOut.stdout, 'wait timeout');
      assert.equal(paused.kind, 'transfer-wait-paused');
      assert.equal(paused.transferId, started.transferId);
      assert.match(paused.message, /Wait timeout reached/);
      const completed = await invoke(['transfer', 'wait', '--transfer-id', started.transferId, '--wait-timeout', '15000']);
      assert.equal(completed.status, 0, `${completed.stdout}\n${completed.stderr}`);
      const result = parseSingleJson(completed.stdout, 'wait completion');
      assert.equal(result.kind, 'transfer-result');
      assert.equal(result.state, 'completed');
      assert.equal(config.workspaceId, 'ws-cli');
    } finally { client.close(); }
  }, { remote: { registerDelayMs: 0, blockDelayMs: 260 } });
});

it('local validation failures never ensure the service and pending reads offline without state or SSH', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ssh-mcp-cli-transfer-offline-'));
  try {
    const profilePath = join(root, '.ssh-mcp-workspace.json');
    await writeFile(join(root, 'ssh.json'), JSON.stringify({
      conn: { host: '127.0.0.1', port: 1, username: 'tester', password: 'fixture-only' },
    }));
    await writeFile(profilePath, JSON.stringify({
      workspaceId: 'ws-cli', bindingName: 'alpha', connectionName: 'conn',
      sshConfigFile: './ssh.json', remoteRoot: '/work', remoteStateDir: '/state', localStateDir: './state',
    }));
    const config = await loadWorkspaceConfig(profilePath);
    const stateDir = join(root, 'service');
    const env = serviceEnv(stateDir, root);
    const transferId = 'd'.repeat(32);
    const directory = join(identityStateDirectory(config.localStateDir, config.identity), 'transfers', transferId);
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, 'record.json'), JSON.stringify({
      schemaVersion: 1, transferId, workspaceId: config.workspaceId, sessionId: 'sess-one',
      direction: 'download', localPath: join(root, 'dest.bin'), remotePath: '/work/src.bin',
      totalBytes: 123, totalSha256: 'e'.repeat(64), chunkSize: CHUNK,
      overwrite: false, create: false, expectedVersion: null,
      createdAt: '2026-12-15T00:00:00.000Z', state: 'transferring', confirmedOffset: 7,
    }));
    const pending = await runJob(['transfer', 'pending', '--workspace', profilePath, '--session', 'sess-one'], { env, timeoutMs: 5000 });
    assert.equal(pending.status, 0, `${pending.stdout}\n${pending.stderr}`);
    const listed = JSON.parse(pending.stdout);
    assert.deepEqual(Object.keys(listed), ['transfers']);
    assert.equal(listed.transfers.length, 1);
    assert.equal(listed.transfers[0].transferId, transferId);
    assert.equal(listed.transfers[0].state, 'transferring');
    assert.equal(listed.transfers[0].confirmedOffset, 7);
    assert.equal(await exists(stateDir), false, 'pending must not create service state');
    assert.equal(await exists(join(root, 'home', '.ssh-mcp-agent')), false, 'pending must not create home service state');

    const help = await runJob(['--help'], { env });
    assert.equal(help.status, 0);
    assert.match(help.stdout, /transfer/);
    assert.match(help.stdout, /shared service|共享服务/i);
    assert.match(help.stdout, /pending reads local|离线/i);

    const cases = [
      { args: ['transfer', 'start', '--direction', 'sideways', '--local', 'x', '--remote', '/work/x'], code: 'INVALID_OPTION' },
      { args: ['transfer', 'start', '--direction', 'upload', '--local', 'x'], code: 'INVALID_OPTION' },
      { args: ['transfer', 'start', '--direction', 'upload', '--local', 'x', '--remote', '/work/x', '--budget', '10'], code: 'INVALID_REQUEST' },
      { args: ['transfer', 'start', '--direction', 'upload', '--local', 'x', '--remote', '/work/x', '--chunk-size', '1'], code: 'INVALID_REQUEST' },
      { args: ['transfer', 'wait'], code: 'INVALID_OPTION' },
      { args: ['transfer', 'status'], code: 'INVALID_OPTION' },
      { args: ['transfer', 'resume', '--transfer-id', transferId, '--budget', 'abc'], code: 'INVALID_OPTION' },
      { args: ['transfer', 'wait', '--transfer-id', transferId, '--wait-timeout=-1'], code: 'INVALID_OPTION' },
    ];
    for (const testCase of cases) {
      const run = await runJob([...testCase.args, '--workspace', profilePath, '--session', 'sess-one'], { env, timeoutMs: 5000 });
      const error = parseError(run, testCase.args.join(' '));
      assert.equal(error.code, testCase.code, `${testCase.args.join(' ')}: ${JSON.stringify(error)}`);
      assert.match(error.message, /transfer-id|direction|local|budget|chunk|wait|requires|between|Numeric/i);
    }
    assert.equal(await exists(stateDir), false, 'validation failures must not ensure the service');
  } finally {
    const child = relative(tmpdir(), root);
    assert.ok(child && !isAbsolute(child) && !child.startsWith('..'));
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(() => {});
  }
});

it('auto-ensures a real detached service host for transfer commands and reuses it', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ssh-mcp-cli-transfer-ensure-'));
  const profilePath = join(root, '.ssh-mcp-workspace.json');
  const stateDir = join(root, 'service');
  const env = serviceEnv(stateDir, root);
  try {
    await writeFile(join(root, 'ssh.json'), JSON.stringify({
      conn: { host: '127.0.0.1', port: 1, username: 'tester', password: 'fixture-only' },
    }));
    await writeFile(profilePath, JSON.stringify({
      workspaceId: 'ws-cli', bindingName: 'alpha', connectionName: 'conn',
      sshConfigFile: './ssh.json', remoteRoot: '/work', remoteStateDir: '/state', localStateDir: './state',
    }));
    const config = await loadWorkspaceConfig(profilePath);
    const transferId = 'e'.repeat(32);
    const directory = join(identityStateDirectory(config.localStateDir, config.identity), 'transfers', transferId);
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, 'record.json'), JSON.stringify({
      schemaVersion: 1, transferId, workspaceId: config.workspaceId, sessionId: 'sess-one',
      direction: 'download', localPath: join(root, 'dest.bin'), remotePath: '/work/src.bin',
      background: false, totalBytes: 100, totalBytesKnown: true, totalSha256: 'f'.repeat(64),
      chunkSize: CHUNK, overwrite: false, create: false, expectedVersion: null,
      createdAt: new Date().toISOString(), expiresAt: Date.now() + 86400000,
      state: 'transferring', confirmedOffset: 100,
    }));
    const status = await runJob(['transfer', 'status', '--workspace', profilePath,
      '--session', 'sess-one', '--transfer-id', transferId], { env, timeoutMs: 20000 });
    assert.equal(status.status, 0, `${status.stdout}\n${status.stderr}`);
    const body = parseSingleJson(status.stdout, 'status');
    assert.equal(body.transferId, transferId);
    assert.equal(body.state, 'transferring');
    assert.equal(await exists(join(stateDir, 'service.json')), true);
    const serviceStatus = await runJob(['service', 'status'], { env, timeoutMs: 10000 });
    const running = parseJsonLine(serviceStatus.stdout, 'service status');
    assert.equal(running.running, true);
    assert.equal(running.service.buildVersion, packageJson.version);
    const firstPid = running.service.pid;
    const second = await runJob(['transfer', 'status', '--workspace', profilePath,
      '--session', 'sess-one', '--transfer-id', transferId], { env, timeoutMs: 20000 });
    assert.equal(second.status, 0, second.stderr);
    const again = parseJsonLine((await runJob(['service', 'status'], { env })).stdout, 'service again');
    assert.equal(again.service.pid, firstPid, 'consecutive transfer commands reuse the running service');
    const stopped = parseJsonLine((await runJob(['service', 'stop', '--force'], { env })).stdout, 'stop');
    assert.equal(stopped.stopped, true);
    assert.equal(countTransferWorkers(root) >= 0, true);
  } finally {
    await runJob(['service', 'stop', '--force'], { env, timeoutMs: 8000 }).catch(() => {});
    const child = relative(tmpdir(), root);
    assert.ok(child && !isAbsolute(child) && !child.startsWith('..'));
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(() => {});
  }
});

it('maps service version busy and disconnect during a transfer wait to structured errors without local fallback', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ssh-mcp-cli-transfer-busy-'));
  const stateDir = join(root, 'service');
  const profilePath = join(root, '.ssh-mcp-workspace.json');
  const env = serviceEnv(stateDir, root);
  try {
    await writeFile(join(root, 'ssh.json'), JSON.stringify({
      conn: { host: '127.0.0.1', port: 1, username: 'tester', password: 'fixture-only' },
    }));
    await writeFile(profilePath, JSON.stringify({
      workspaceId: 'ws-cli', bindingName: 'alpha', connectionName: 'conn',
      sshConfigFile: './ssh.json', remoteRoot: '/work', remoteStateDir: '/state', localStateDir: './state',
    }));
    const busy = new WaitService({
      stateDir,
      buildVersion: '9.9.9',
      protocolVersion: 1,
      idleTimeoutMs: 60000,
      heartbeatIntervalMs: 60000,
      processStartTime: 'test:cli-transfer-busy',
      workload: { observedTasks: () => 1, activeTasks: () => 1, pendingEvents: () => 0 },
    });
    await busy.start();
    try {
      const result = await runJob(['transfer', 'status', '--workspace', profilePath, '--session', 'sess-1',
        '--transfer-id', 'f'.repeat(32)], { env, timeoutMs: 8000 });
      const error = parseError(result, 'version busy');
      assert.equal(error.code, 'SERVICE_VERSION_BUSY');
      assert.equal(error.details?.serviceBuildVersion, '9.9.9');
      assert.equal(error.details?.activeTasks, 1);
      assert.equal(await exists(join(stateDir, 'service.json')), true);
    } finally {
      await busy.stop({ force: true }).catch(() => {});
    }
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(() => {});
  }

  const root2 = await mkdtemp(join(tmpdir(), 'ssh-mcp-cli-transfer-disconnect-'));
  const stateDir2 = join(root2, 'service');
  const profilePath2 = join(root2, '.ssh-mcp-workspace.json');
  const env2 = serviceEnv(stateDir2, root2);
  const remote = createFakeTransferRemote(root2, { registerDelayMs: 0, blockDelayMs: 300 });
  const service = new WaitService({
    stateDir: stateDir2,
    idleTimeoutMs: 120000,
    heartbeatIntervalMs: 60000,
    buildVersion: '3.0.0',
    processStartTime: 'test:cli-transfer-disconnect',
    transferScanIntervalMs: 15,
    transferRuntimeFactory: async (profile, helpers) => {
      const runtimeConfig = await loadWorkspaceConfig(profile);
      const files = new FileService(remote, runtimeConfig);
      const transfers = new TransferService(remote, runtimeConfig, files, { driverRequest: helpers.driverRequest });
      return { config: runtimeConfig, transfers, close() {} };
    },
  });
  try {
    await writeFile(join(root2, 'ssh.json'), JSON.stringify({
      conn: { host: '127.0.0.1', port: 1, username: 'tester', password: 'fixture-only' },
    }));
    await writeFile(profilePath2, JSON.stringify({
      workspaceId: 'ws-cli', bindingName: 'alpha', connectionName: 'conn',
      sshConfigFile: './ssh.json', remoteRoot: '/work', remoteStateDir: '/state', localStateDir: './state',
    }));
    await writeFile(join(root2, 'slow.bin'), Buffer.alloc(CHUNK * 5 + 1, 0x45));
    await service.start();
    const started = await runJob(['transfer', 'start', '--workspace', profilePath2, '--session', 'sess-1',
      '--direction', 'upload', '--local', join(root2, 'slow.bin'), '--remote', '/work/target.bin',
      '--chunk-size', String(CHUNK), '--budget', '1000'], { env: env2, timeoutMs: 30000 });
    assert.equal(started.status, 0, `${started.stdout}\n${started.stderr}`);
    const partial = parseSingleJson(started.stdout, 'partial');
    assert.equal(partial.kind, 'transfer-started');
    const waiting = runJob(['transfer', 'wait', '--workspace', profilePath2, '--session', 'sess-1',
      '--transfer-id', partial.transferId, '--wait-timeout', '15000'], { env: env2, timeoutMs: 30000 });
    await waitUntil(() => service.status.activeTransfers >= 1, 5000);
    await service.stop({ force: true });
    const run = await waiting;
    assert.equal(run.status, 1, `${run.stdout}\n${run.stderr}`);
    const error = parseSingleJson(run.stderr, 'disconnect error');
    assert.equal(error.kind, 'error');
    assert.ok(['SERVICE_DISCONNECTED', 'SERVICE_STOPPING', 'SERVICE_PROTOCOL_ERROR'].includes(error.code), error.code);
    assert.equal(error.transferId, partial.transferId);
    assert.equal(readRemoteAudit(root2).some(entry => entry.action === 'transfer_cancel' && entry.transferId === partial.transferId), false);
  } finally {
    await service.stop({ force: true }).catch(() => {});
    await runJob(['service', 'stop', '--force'], { env: env2, timeoutMs: 10000 }).catch(() => {});
    await rm(root2, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(() => {});
  }
});

function parseJsonLine(text, label = 'json') {
  const packets = parsePackets(text.trim());
  assert.ok(packets.length > 0, `${label} has no JSON: ${text}`);
  return packets.at(-1);
}
