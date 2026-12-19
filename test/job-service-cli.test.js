import { it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const jobCli = fileURLToPath(new URL('../build/cli/job.js', import.meta.url));
const packageJson = JSON.parse(
  await readFile(new URL('../package.json', import.meta.url), 'utf8'),
);
const windows = process.platform === 'win32';

function baseEnv(extra = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('ZCODE_') || key === 'SSH_MCP_SERVICE_STATE_DIR'
      || key === 'SSH_MCP_TEST_WORKSPACE' || key === 'SSH_MCP_SETUP_DEFAULTS') {
      delete env[key];
    }
  }
  return { ...env, ...extra };
}

function serviceEnv(stateDir, extra = {}) {
  return baseEnv({ SSH_MCP_SERVICE_STATE_DIR: stateDir, ...extra });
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
    const timer = setTimeout(() => {
      child.kill();
      rejectRun(new Error(`job CLI timed out: ${args.join(' ')}\n${stdout}\n${stderr}`));
    }, options.timeoutMs ?? 15000);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', error => {
      clearTimeout(timer);
      rejectRun(error);
    });
    child.on('close', (status, signal) => {
      clearTimeout(timer);
      resolveRun({ status, signal, stdout, stderr });
    });
  });
}

function parseJson(run, label) {
  assert.equal(run.status, 0, `${label} exited ${run.status}\nstdout=${run.stdout}\nstderr=${run.stderr}`);
  try {
    return JSON.parse(run.stdout.trim().split('\n').at(-1));
  } catch (error) {
    throw new Error(`${label} did not print JSON: ${run.stdout}\n${run.stderr}\n${error}`);
  }
}

async function waitUntil(check, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) return;
    if (Date.now() > deadline) throw new Error('waitUntil timed out');
    await new Promise(resolveDelay => setTimeout(resolveDelay, 60));
  }
}

async function exists(path) {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

function countServiceHosts(stateDir) {
  if (windows) {
    const script = "@(Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -and $_.CommandLine.Contains($env:SSH_MCP_SERVICE_HOST_MATCH) }).Count";
    const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      env: { ...process.env, SSH_MCP_SERVICE_HOST_MATCH: stateDir },
      encoding: 'utf8',
      timeout: 10000,
      windowsHide: true,
    });
    if (result.status !== 0) throw new Error(`powershell failed: ${result.stdout}\n${result.stderr}`);
    return Number(result.stdout.trim());
  }
  const result = spawnSync('ps', ['-eo', 'args='], { encoding: 'utf8', timeout: 5000 });
  if (result.status !== 0) return -1;
  return result.stdout.split('\n').filter(line => line.includes('service-host.js') && line.includes(stateDir)).length;
}

async function cleanup(root, env) {
  await runJob(['service', 'stop', '--force'], { env, timeoutMs: 8000 }).catch(() => {});
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(() => {});
}

it('round-trips service ensure/status/list/stop without workspace or session options', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ssh-mcp-job-service-'));
  const stateDir = join(root, 'service');
  const env = serviceEnv(stateDir);
  try {
    const initialStatus = parseJson(await runJob(['service', 'status'], { env }), 'status before ensure');
    assert.equal(initialStatus.kind, 'service-status');
    assert.equal(initialStatus.running, false);
    assert.equal(initialStatus.service, null);

    const initialList = parseJson(await runJob(['service', 'list'], { env }), 'list before ensure');
    assert.equal(initialList.kind, 'service-list');
    assert.equal(initialList.running, false);
    assert.deepEqual(initialList.tasks, []);
    assert.deepEqual(initialList.events, []);

    const ensured = parseJson(await runJob(['service', 'ensure'], { env }), 'ensure');
    assert.equal(ensured.kind, 'service-ensure');
    assert.equal(ensured.running, true);
    assert.equal(ensured.started, true);
    assert.equal(ensured.service.buildVersion, packageJson.version);
    assert.equal(ensured.service.protocolVersion, 2);
    assert.equal(ensured.service.idleTimeoutMs, 5 * 60 * 1000);
    assert.equal(ensured.service.stateDir, stateDir);
    assert.equal(typeof ensured.service.pid, 'number');
    assert.ok(ensured.service.pid > 0);
    assert.match(ensured.service.serviceId, /^[0-9a-f-]{32,}$/);
    if (windows) assert.match(ensured.service.endpoint, /^\\\\\.\\pipe\\ssh-mcp-service-/);
    else assert.equal(ensured.service.endpoint, join(stateDir, 'service.sock'));

    const registry = JSON.parse(await readFile(join(stateDir, 'service.json'), 'utf8'));
    assert.equal(registry.pid, ensured.service.pid);
    assert.equal(registry.serviceId, ensured.service.serviceId);
    assert.equal((await stat(join(stateDir, 'token'))).isFile(), true);
    assert.equal((await stat(join(stateDir, 'inbox'))).isDirectory(), true);
    assert.equal((await stat(join(stateDir, 'events'))).isDirectory(), true);

    const again = parseJson(await runJob(['service', 'ensure'], { env }), 'existing ensure');
    assert.equal(again.started, false);
    assert.equal(again.service.pid, ensured.service.pid);
    assert.equal(again.service.serviceId, ensured.service.serviceId);

    const status = parseJson(await runJob(['service', 'status'], { env }), 'status running');
    assert.equal(status.running, true);
    assert.equal(status.service.serviceId, ensured.service.serviceId);
    assert.equal(status.service.observedTasks, 0);

    const list = parseJson(await runJob(['service', 'list'], { env }), 'list running');
    assert.equal(list.running, true);
    assert.equal(list.service.serviceId, ensured.service.serviceId);
    assert.deepEqual(list.tasks, []);
    assert.deepEqual(list.events, []);

    const stopped = parseJson(await runJob(['service', 'stop'], { env }), 'stop');
    assert.equal(stopped.kind, 'service-stop');
    assert.equal(stopped.stopped, true);
    assert.equal(stopped.running, false);
    await assert.rejects(stat(join(stateDir, 'service.json')), { code: 'ENOENT' });
    assert.equal(await exists(join(stateDir, 'service.json')), false);

    const stoppedAgain = parseJson(await runJob(['service', 'stop'], { env }), 'stop idempotent');
    assert.equal(stoppedAgain.stopped, false);
    assert.equal(stoppedAgain.running, false);

    const afterStatus = parseJson(await runJob(['service', 'status'], { env }), 'status after stop');
    assert.equal(afterStatus.running, false);
    assert.equal(afterStatus.service, null);

    const restarted = parseJson(await runJob(['service', 'ensure'], { env }), 'ensure after stop');
    assert.equal(restarted.running, true);
    assert.equal(restarted.started, true);
    assert.notEqual(restarted.service.serviceId, ensured.service.serviceId);
  } finally {
    await cleanup(root, env);
  }
});

it('concurrent ensure elects one service instance and every caller connects to it', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ssh-mcp-job-service-race-'));
  const stateDir = join(root, 'service');
  const env = serviceEnv(stateDir);
  try {
    const runs = await Promise.all([
      runJob(['service', 'ensure'], { env }),
      runJob(['service', 'ensure'], { env }),
      runJob(['service', 'ensure'], { env }),
    ]);
    const bodies = runs.map((run, index) => parseJson(run, `ensure ${index}`));
    for (const body of bodies) {
      assert.equal(body.running, true);
      assert.equal(body.service.serviceId, bodies[0].service.serviceId);
      assert.equal(body.service.pid, bodies[0].service.pid);
    }
    assert.equal(bodies.filter(body => body.started).length, 1);
    await waitUntil(() => countServiceHosts(stateDir) === 1, 4000);
    assert.equal(countServiceHosts(stateDir), 1, 'exactly one service host process stays alive');

    const status = parseJson(await runJob(['service', 'status'], { env }), 'status');
    assert.equal(status.running, true);
    assert.equal(status.service.pid, bodies[0].service.pid);

    const stopped = parseJson(await runJob(['service', 'stop'], { env }), 'stop');
    assert.equal(stopped.stopped, true);
    await waitUntil(() => countServiceHosts(stateDir) === 0);
  } finally {
    await cleanup(root, env);
  }
});

it('exits the detached service after a configurable idle window', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ssh-mcp-job-service-idle-'));
  const stateDir = join(root, 'service');
  const env = serviceEnv(stateDir);
  try {
    const ensured = parseJson(await runJob(['service', 'ensure', '--idle-timeout', '400'], { env }), 'ensure');
    assert.equal(ensured.running, true);
    assert.equal(ensured.service.idleTimeoutMs, 400);
    assert.equal(await exists(join(stateDir, 'service.json')), true);

    // Do not send requests while waiting: a request would reset the idle window.
    await waitUntil(async () => !(await exists(join(stateDir, 'service.json'))), 6000);
    await waitUntil(() => !isAlive(ensured.service.pid), 3000);
    const status = parseJson(await runJob(['service', 'status'], { env }), 'status after idle exit');
    assert.equal(status.running, false);
  } finally {
    await cleanup(root, env);
  }
});

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code !== 'ESRCH';
  }
}

it('uses ~/.ssh-mcp-agent/service by default without plugin data environment variables', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ssh-mcp-job-service-home-'));
  const env = baseEnv({ HOME: root, USERPROFILE: root });
  const expectedStateDir = join(root, '.ssh-mcp-agent', 'service');
  try {
    const ensured = parseJson(await runJob(['service', 'ensure'], { env }), 'default home ensure');
    assert.equal(ensured.service.stateDir, expectedStateDir);
    assert.equal(await exists(join(expectedStateDir, 'service.json')), true);
    const status = parseJson(await runJob(['service', 'status'], { env }), 'default home status');
    assert.equal(status.running, true);
    const stopped = parseJson(await runJob(['service', 'stop', '--force'], { env }), 'default home force stop');
    assert.equal(stopped.stopped, true);
  } finally {
    await runJob(['service', 'stop', '--force'], { env, timeoutMs: 8000 }).catch(() => {});
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(() => {});
  }
});

it('reports a stale registry read-only and rejects invalid service option combinations', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ssh-mcp-job-service-stale-'));
  const stateDir = join(root, 'service');
  const env = serviceEnv(stateDir);
  try {
    const { mkdir, writeFile } = await import('node:fs/promises');
    await mkdir(stateDir, { recursive: true });
    const now = new Date().toISOString();
    await writeFile(join(stateDir, 'service.json'), JSON.stringify({
      schemaVersion: 1,
      serviceId: 'stale-status-service',
      pid: process.pid,
      processStartTime: 'win:1',
      protocolVersion: 1,
      buildVersion: packageJson.version,
      endpoint: join(stateDir, 'service.sock'),
      tokenPath: join(stateDir, 'token'),
      startedAt: now,
      lastHeartbeatAt: now,
      observedTasks: 0,
    }));
    const status = parseJson(await runJob(['service', 'status'], { env }), 'stale status');
    assert.equal(status.running, false);
    assert.equal(status.staleRegistry, true);
    assert.equal(status.registry.serviceId, 'stale-status-service');
    assert.equal(await exists(join(stateDir, 'service.json')), true);

    const list = parseJson(await runJob(['service', 'list'], { env }), 'stale list');
    assert.equal(list.running, false);
    assert.deepEqual(list.tasks, []);
    assert.deepEqual(list.events, []);

    for (const args of [
      ['service', 'stop', '--force', '--drain'],
      ['service', 'status', '--force'],
    ]) {
      const rejected = await runJob(args, { env });
      assert.notEqual(rejected.status, 0, args.join(' '));
      const error = JSON.parse(rejected.stderr.trim().split('\n').at(-1));
      assert.equal(error.kind, 'error');
      assert.equal(error.code, 'INVALID_OPTION');
    }
  } finally {
    await cleanup(root, env);
  }
});
