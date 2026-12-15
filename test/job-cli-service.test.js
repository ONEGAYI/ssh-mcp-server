import { it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WaitService } from '../build/services/wait-service-server.js';
import { readCompletionEvents } from '../build/services/wait-service-events.js';
import { loadWorkspaceConfig, identityStateDirectory } from '../build/config/workspace.js';
import { TaskService } from '../build/services/task-service.js';
import { observationOptions, waitUntil, writeWorkspace } from './fixtures/wait-service-observation.mjs';
import { observationSettings, taskRemote, taskRuntimeFactory } from './fixtures/wait-service-task.mjs';

const jobCli = fileURLToPath(new URL('../build/cli/job.js', import.meta.url));
const packageJson = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
const windows = process.platform === 'win32';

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
      try { child.kill(); } catch { /* already gone */ }
      rejectRun(new Error(`job CLI timed out: ${args.join(' ')}\n${stdout}\n${stderr}`));
    }, options.timeoutMs ?? 15000);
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

async function exists(path) {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

async function waitForNewJob(remote, before, timeoutMs = 6000) {
  let found;
  await waitUntil(() => {
    for (const [jobId, task] of remote.tasks) {
      if (!before.has(jobId) && task.state === 'running') {
        found = jobId;
        return true;
      }
    }
    return false;
  }, timeoutMs);
  return found;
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

async function writeOfflineProfile(root) {
  await writeFile(join(root, 'ssh.json'), JSON.stringify({
    vm: { host: '127.0.0.1', port: 1, username: 'test', password: 'fixture' },
  }));
  const profile = join(root, 'workspace.json');
  await writeFile(profile, JSON.stringify({
    workspaceId: 'offline-registry',
    connectionName: 'vm',
    sshConfigFile: 'ssh.json',
    remoteRoot: '/work',
    remoteStateDir: '/tmp/agent-state',
    localStateDir: 'state',
  }));
  return profile;
}

async function withCliService(name, run, options = {}) {
  const root = await mkdtemp(join(tmpdir(), `ssh-mcp-job-cli-${name}-`));
  const profilePath = await writeWorkspace(root);
  const remote = taskRemote();
  const { createRuntime } = await taskRuntimeFactory(remote);
  const stateDir = join(root, 'service');
  const service = new WaitService({
    stateDir,
    idleTimeoutMs: 60000,
    heartbeatIntervalMs: 60000,
    processStartTime: `test:cli-${name}`,
    ...options.service,
    observation: observationOptions(createRuntime, observationSettings(options.observation)),
  });
  const env = serviceEnv(stateDir, root);
  const invoke = (args, runOptions = {}) => runJob([
    ...args,
    '--workspace', profilePath,
    '--session', runOptions.session ?? 'sess-1',
  ], {
    env: runOptions.env ?? env,
    timeoutMs: runOptions.timeoutMs ?? 15000,
  });
  try {
    await service.start();
    await run({ root, profilePath, remote, stateDir, service, env, invoke });
  } finally {
    await service.stop({ force: true }).catch(() => {});
    const child = relative(tmpdir(), root);
    assert.ok(child && !isAbsolute(child) && !child.startsWith('..'));
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(() => {});
  }
}

it('run executes through the shared service and preserves raw output, task result and exit code', async () => {
  await withCliService('run', async ({ remote, stateDir, invoke }) => {
    const before = new Set(remote.tasks.keys());
    const running = invoke(['run', '--command', 'printf "CLI_OK\\n"; exit 7',
      '--cwd', 'sub', '--env', 'FOO=bar', '--intent', 'run one']);
    const jobId = await waitForNewJob(remote, before);
    remote.setOutput(jobId, { stdout: 'CLI_OK\n', stderr: 'warn: 世界\n' });
    remote.complete(jobId, { exitCode: 7, completedAt: Date.now() / 1000 });
    const run = await running;
    assert.equal(run.status, 7, `${run.stdout}\n${run.stderr}`);
    assert.match(run.stdout, /CLI_OK/);
    assert.match(run.stderr, /warn: 世界/);
    const packets = parsePackets(run.stdout);
    const started = packets.find(packet => packet.kind === 'task-started');
    assert.deepEqual(started, { kind: 'task-started', jobId, sessionId: 'sess-1', workspaceId: 'ws-obs' });
    const result = packets.find(packet => packet.kind === 'task-result');
    assert.equal(result.task.jobId, jobId);
    assert.equal(result.task.state, 'exited');
    assert.equal(result.task.exitCode, 7);
    assert.equal(result.timedOut, false);
    assert.equal(result.acknowledgementRequired, true);
    assert.equal(result.stdoutOffset, 7);
    assert.equal(result.stderrOffset, Buffer.byteLength('warn: 世界\n'));
    assert.equal('stdout' in result, false);
    assert.equal('stderr' in result, false);
    assert.equal(run.stdout.includes('CLI_OK\n\n'), true);

    const register = remote.calls.find(call => call.action === 'task_register');
    assert.equal(register.request.protocol, 2);
    assert.equal(register.request.cwd, '/work/sub');
    assert.deepEqual(register.request.env, { FOO: 'bar' });
    await waitUntil(async () => (await readCompletionEvents({ stateDir, env: {} })).events.length === 1);
    const event = (await readCompletionEvents({ stateDir, env: {} })).events[0];
    assert.equal(event.jobId, jobId);
    assert.equal(event.sessionId, 'sess-1');
    assert.equal(event.intent, 'run one');
    assert.equal(event.state, 'exited');
    assert.equal(event.exitCode, 7);
    assert.equal(event.delivery.status, 'pending');
  });
});

it('run prints the omitted-output hint when displayed output exceeds 65536 bytes', async () => {
  await withCliService('run-omitted', async ({ remote, invoke }) => {
    const before = new Set(remote.tasks.keys());
    const running = invoke(['run', '--command', 'big output']);
    const jobId = await waitForNewJob(remote, before);
    remote.setOutput(jobId, { stdout: Buffer.alloc(70000, 0x62), stderr: '' });
    remote.complete(jobId, { exitCode: 0 });
    const run = await running;
    assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
    assert.ok(run.stdout.includes('b'.repeat(65536) + '\n['), 'raw output is capped at 65536 bytes');
    assert.equal(run.stdout.includes('b'.repeat(65537)), false);
    assert.match(run.stdout, /\[4464 output bytes omitted here; use remote_output with byte offsets or tail=true to read logs\]/);
    const packet = parsePackets(run.stdout).find(item => item.kind === 'task-result');
    assert.equal(packet.stdoutOffset, 70000);
    assert.equal(packet.stderrOffset, 0);
    assert.equal(packet.acknowledgementRequired, true);
  });
});

it('start returns the original id even if combined registration and execution outlast the CLI default RPC timer', async () => {
  await withCliService('start-timeout', async ({ remote, invoke, env }) => {
    const base = remote.call;
    remote.call = async (action, request) => {
      if (action === 'task_register' || action === 'task_start') await new Promise(r => setTimeout(r, 180));
      return base(action, request);
    };
    // Compress the CLI's 30 second general IPC timeout; the remote operations
    // remain individually bounded. Do not add 30 seconds to the test suite.
    const preload = 'const real = globalThis.setTimeout; globalThis.setTimeout = (fn, ms, ...args) => real(fn, ms === 30000 ? 250 : ms, ...args);';
    const result = await invoke(['start', '--command', 'echo slow'], {
      env: { ...env, NODE_OPTIONS: '--import=data:text/javascript,' + encodeURIComponent(preload) },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).jobId, 'job-1');
  });
});

it('run preserves jobId and structured details when task startup is unconfirmed', async () => {
  await withCliService('start-unconfirmed', async ({ remote, invoke, stateDir }) => {
    const baseCall = remote.call;
    remote.call = async (action, request) => {
      if (action === 'task_start') throw new Error('connection lost during start');
      return baseCall(action, request);
    };
    const result = await invoke(['run', '--command', 'echo hi']);
    const error = parseError(result, 'unconfirmed start');
    assert.equal(error.code, 'START_UNCONFIRMED');
    assert.match(error.message, /Task job-\d+/);
    assert.match(error.jobId, /^job-\d+$/);
    assert.equal(error.details?.jobId, error.jobId);
    assert.equal(error.details?.causeMessage, 'connection lost during start');
    assert.equal(result.stdout.trim(), '', 'no task-started packet is printed for an unconfirmed start');
    assert.equal((await readdir(join(stateDir, 'inbox'))).length, 1);
    remote.call = baseCall;
    await waitUntil(() => remote.tasks.get(error.jobId)?.state === 'running');
    remote.complete(error.jobId);
    await waitUntil(async () => (await readCompletionEvents({ stateDir })).events.some(event => event.jobId === error.jobId));
    assert.equal(remote.calls.filter(c => c.action === 'task_register').length, 1);
  });
});

it('run maps cancelled, timeout, output-limit and out-of-range exit codes to the CLI exit code contract', async () => {
  await withCliService('exit-codes', async ({ remote, invoke }) => {
    const cases = [
      { label: 'cancelled', fields: { state: 'cancelled' }, code: 130 },
      { label: 'execution timeout', fields: { state: 'exited', exitCode: 1, reason: 'EXECUTION_TIMEOUT' }, code: 124 },
      { label: 'output limit', fields: { state: 'exited', exitCode: 1, reason: 'OUTPUT_LIMIT' }, code: 125 },
      { label: 'large exit code', fields: { state: 'exited', exitCode: 300 }, code: 255 },
      { label: 'negative exit code', fields: { state: 'exited', exitCode: -9 }, code: 137 },
    ];
    for (const testCase of cases) {
      const before = new Set(remote.tasks.keys());
      const running = invoke(['run', '--command', `case ${testCase.label}`]);
      const jobId = await waitForNewJob(remote, before);
      remote.complete(jobId, { ...testCase.fields });
      const outcome = await running;
      assert.equal(outcome.status, testCase.code, `${testCase.label}: ${outcome.stdout}\n${outcome.stderr}`);
      const packets = parsePackets(outcome.stdout);
      const result = packets.find(packet => packet.kind === 'task-result');
      assert.ok(result, `${testCase.label} missing task-result`);
      assert.equal(result.task.jobId, jobId);
      assert.equal(result.acknowledgementRequired, true);
    }
  });
});

it('run wait-timeout pauses without cancelling and the service keeps observing for a later wait', async () => {
  await withCliService('run-pause', async ({ remote, stateDir, service, invoke }) => {
    const before = new Set(remote.tasks.keys());
    const running = invoke(['run', '--command', 'sleep 60', '--wait-timeout', '150']);
    const jobId = await waitForNewJob(remote, before);
    const paused = await running;
    assert.equal(paused.status, 0, `${paused.stdout}\n${paused.stderr}`);
    const packets = parsePackets(paused.stdout);
    assert.deepEqual(packets.find(packet => packet.kind === 'task-started'),
      { kind: 'task-started', jobId, sessionId: 'sess-1', workspaceId: 'ws-obs' });
    const pausedResult = packets.find(packet => packet.kind === 'wait-paused');
    assert.equal(pausedResult.timedOut, true);
    assert.equal(pausedResult.task.jobId, jobId);
    assert.equal(pausedResult.acknowledgementRequired, true);
    assert.equal(remote.actions().includes('cancel'), false, 'wait timeout never cancels the remote task');
    await waitUntil(async () => (await service.list({ sessionId: 'sess-1' })).tasks
      .some(task => task.jobId === jobId && task.state === 'running'));
    assert.ok((await readdir(join(stateDir, 'inbox'))).some(name => name.endsWith('.json')));

    remote.setOutput(jobId, { stdout: 'finished\n' });
    remote.complete(jobId, { exitCode: 0 });
    const waited = await invoke(['wait', '--job-id', jobId]);
    assert.equal(waited.status, 0, `${waited.stdout}\n${waited.stderr}`);
    assert.match(waited.stdout, /finished/);
    const result = parsePackets(waited.stdout).find(packet => packet.kind === 'task-result');
    assert.equal(result.task.jobId, jobId);
    assert.equal(result.task.exitCode, 0);
    assert.equal(result.timedOut, false);
  });
});

it('start is non-blocking and wait/status/cancel/ack follow the existing JSON and error contracts', async () => {
  await withCliService('actions', async ({ profilePath, remote, stateDir, invoke }) => {
    const started = await invoke(['start', '--command', 'sleep 60', '--intent', 'background job']);
    assert.equal(started.status, 0, `${started.stdout}\n${started.stderr}`);
    const startPacket = parseSingleJson(started.stdout, 'start');
    assert.equal(startPacket.kind, 'task-started');
    assert.equal(startPacket.sessionId, 'sess-1');
    assert.equal(startPacket.workspaceId, 'ws-obs');
    const jobId = startPacket.jobId;
    assert.equal(remote.tasks.get(jobId).state, 'running');
    assert.equal(remote.actions().includes('task_start'), true);
    const inbox = await readdir(join(stateDir, 'inbox'));
    const registration = JSON.parse(await readFile(join(stateDir, 'inbox', inbox.find(name => name.endsWith('.json'))), 'utf8'));
    assert.equal(registration.jobId, jobId);
    assert.equal(registration.intent, 'background job');

    const status = await invoke(['status', '--job-id', jobId]);
    assert.equal(status.status, 0, status.stderr);
    const statusBody = parseSingleJson(status.stdout, 'status');
    assert.equal(statusBody.jobId, jobId);
    assert.equal(statusBody.state, 'running');

    const crossStatus = await invoke(['status', '--job-id', jobId], { session: 'sess-other' });
    const crossError = parseError(crossStatus, 'cross-session status');
    assert.equal(crossError.code, 'TASK_SCOPE_MISMATCH');
    assert.equal(crossError.jobId, jobId);

    const missingStatus = await invoke(['status', '--job-id', 'missing-job']);
    assert.equal(parseError(missingStatus, 'missing status').code, 'JOB_NOT_FOUND');

    const ackRunning = await invoke(['ack', '--job-id', jobId]);
    const notFinished = parseError(ackRunning, 'ack running');
    assert.equal(notFinished.code, 'TASK_NOT_FINISHED');
    assert.equal(notFinished.jobId, jobId);

    const waitPaused = await invoke(['wait', '--job-id', jobId, '--wait-timeout', '150']);
    assert.equal(waitPaused.status, 0, `${waitPaused.stdout}\n${waitPaused.stderr}`);
    const paused = parseSingleJson(waitPaused.stdout, 'wait paused');
    assert.equal(paused.kind, 'wait-paused');
    assert.equal(paused.timedOut, true);
    assert.equal(paused.task.jobId, jobId);
    assert.equal(paused.acknowledgementRequired, true);
    assert.equal(remote.actions().includes('cancel'), false);

    const cancelled = await invoke(['cancel', '--job-id', jobId]);
    assert.equal(cancelled.status, 0, cancelled.stderr);
    const cancelBody = parseSingleJson(cancelled.stdout, 'cancel');
    assert.equal(cancelBody.jobId, jobId);
    assert.equal(cancelBody.state, 'cancelled');
    const config = await loadWorkspaceConfig(profilePath);
    const taskDir = join(identityStateDirectory(config.localStateDir, config.identity), 'tasks', jobId);
    assert.equal(await exists(join(taskDir, 'ack.json')), false, 'cancel never acknowledges');
    const pending = parseSingleJson((await invoke(['pending'])).stdout, 'pending');
    assert.ok(pending.tasks.some(task => task.jobId === jobId), 'cancelled result stays pending until ack');

    const waited = await invoke(['wait', '--job-id', jobId]);
    assert.equal(waited.status, 130, `${waited.stdout}\n${waited.stderr}`);
    const waitedBody = parseSingleJson(waited.stdout, 'wait cancelled');
    assert.equal(waitedBody.kind, 'task-result');
    assert.equal(waitedBody.task.state, 'cancelled');
    assert.equal(waitedBody.acknowledgementRequired, true);
    const replayed = await invoke(['wait', '--job-id', jobId, '--wait-timeout', '100']);
    assert.equal(replayed.status, 130, 'wait on a terminal task replays immediately');
    assert.equal(parseSingleJson(replayed.stdout, 'wait replay').kind, 'task-result');

    await waitUntil(async () => {
      const events = (await readCompletionEvents({ stateDir, env: {} })).events;
      return events.some(event => event.jobId === jobId && event.delivery.status === 'pending');
    });
    const ack = await invoke(['ack', '--job-id', jobId]);
    assert.equal(ack.status, 0, ack.stderr);
    assert.deepEqual(JSON.parse(ack.stdout.trim()), { acknowledged: true, jobId });
    assert.equal(await exists(join(taskDir, 'ack.json')), true);
    const pendingAfter = parseSingleJson((await invoke(['pending'])).stdout, 'pending after ack');
    assert.equal(pendingAfter.tasks.some(task => task.jobId === jobId), false);
    await waitUntil(async () => {
      const event = (await readCompletionEvents({ stateDir, env: {} })).events.find(item => item.jobId === jobId);
      return event?.delivery.status === 'confirmed';
    });

    const defaultStarted = await invoke(['start', '--command', 'echo default intent']);
    assert.equal(defaultStarted.status, 0, defaultStarted.stderr);
    const defaultJobId = parseSingleJson(defaultStarted.stdout, 'default start').jobId;
    const defaultInbox = await readdir(join(stateDir, 'inbox'));
    const defaultRegistration = JSON.parse(await readFile(
      join(stateDir, 'inbox', defaultInbox.find(name => name.endsWith('.json'))), 'utf8'));
    assert.equal(defaultRegistration.jobId, defaultJobId);
    assert.equal(defaultRegistration.intent, 'CLI task');
  });
});

it('pending reads local task registrations offline without service state, HOME state or SSH', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ssh-mcp-job-pending-offline-'));
  try {
    const profile = await writeOfflineProfile(root);
    const config = await loadWorkspaceConfig(profile);
    const remote = taskRemote();
    const tasks = new TaskService({ call: (action, request) => remote.call(action, request) },
      config.localStateDir, config.identity);
    const mine = await tasks.start({ sessionId: 'session-one', command: 'echo mine', cwd: '/work', env: {} });
    await tasks.start({ sessionId: 'session-two', command: 'echo other', cwd: '/work', env: {} });
    const stateDir = join(root, 'service-state');
    const env = serviceEnv(stateDir, root);
    const listing = await runJob(['pending', '--workspace', profile, '--session', 'session-one'], { env, timeoutMs: 5000 });
    assert.equal(listing.status, 0, `${listing.stdout}\n${listing.stderr}`);
    const body = JSON.parse(listing.stdout.trim());
    assert.deepEqual(Object.keys(body), ['tasks']);
    assert.equal(body.tasks.length, 1);
    assert.equal(body.tasks[0].jobId, mine.jobId);
    assert.equal(body.tasks[0].sessionId, 'session-one');
    assert.equal(body.tasks[0].command, 'echo mine');
    assert.equal(await exists(stateDir), false, 'pending never creates service state');
    assert.equal(await exists(join(root, 'home', '.ssh-mcp-agent')), false, 'pending never creates home service state');
  } finally {
    const child = relative(tmpdir(), root);
    assert.ok(child && !isAbsolute(child) && !child.startsWith('..'));
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(() => {});
  }
});

it('validates options before ensuring the service and documents start in help', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ssh-mcp-job-validation-'));
  const stateDir = join(root, 'service');
  const profile = await writeOfflineProfile(root);
  const env = serviceEnv(stateDir, root);
  try {
    const help = await runJob(['--help'], { env });
    assert.equal(help.status, 0);
    assert.match(help.stdout, /run\|wait\|start\|status/);
    assert.match(help.stdout, /start --command/);
    assert.match(help.stdout, /shared/i);

    const cases = [
      { args: ['run', '--command', 'echo hi'], code: 'INVALID_OPTION', label: 'missing workspace/session' },
      { args: ['run', '--workspace', profile, '--session', 's1'], code: 'INVALID_OPTION', label: 'run missing command' },
      { args: ['start', '--workspace', profile, '--session', 's1'], code: 'INVALID_OPTION', label: 'start missing command' },
      { args: ['run', '--workspace', profile, '--session', 's1', '--command', 'echo hi', '--env', 'BAD'], code: 'INVALID_OPTION', label: 'bad env' },
      { args: ['run', '--workspace', profile, '--session', 's1', '--command', 'echo hi', '--wait-timeout', 'abc'], code: 'INVALID_OPTION', label: 'bad wait timeout' },
      { args: ['wait', '--workspace', profile, '--session', 's1'], code: 'INVALID_OPTION', label: 'wait missing job-id' },
      { args: ['status', '--workspace', profile, '--session', 's1', '--job-id', 'bad job'], code: 'INVALID_JOB_ID', label: 'invalid job-id' },
      { args: ['unknown-action', '--workspace', profile, '--session', 's1'], code: 'INVALID_OPTION', label: 'unknown action' },
    ];
    for (const testCase of cases) {
      const result = await runJob(testCase.args, { env, timeoutMs: 5000 });
      const error = parseError(result, testCase.label);
      assert.equal(error.code, testCase.code, `${testCase.label}: ${JSON.stringify(error)}`);
      assert.equal(await exists(stateDir), false, `${testCase.label} must not ensure the service`);
    }
  } finally {
    const child = relative(tmpdir(), root);
    assert.ok(child && !isAbsolute(child) && !child.startsWith('..'));
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(() => {});
  }
});

it('auto-ensures a real detached service host, reuses it and cleans up with service stop', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ssh-mcp-job-cli-ensure-'));
  const stateDir = join(root, 'service');
  const env = serviceEnv(stateDir, root);
  const profile = await writeOfflineProfile(root);
  try {
    const pending = await runJob(['pending', '--workspace', profile, '--session', 'sess-1'], { env, timeoutMs: 5000 });
    assert.equal(pending.status, 0, pending.stderr);
    assert.equal(await exists(stateDir), false, 'pending stays offline before any ensure');

    const first = await runJob(['status', '--workspace', profile, '--session', 'sess-1', '--job-id', 'missing-job'],
      { env, timeoutMs: 20000 });
    const firstError = parseError(first, 'auto ensure status');
    assert.equal(firstError.code, 'JOB_NOT_FOUND');
    assert.equal(firstError.jobId, 'missing-job');
    assert.equal(await exists(join(stateDir, 'service.json')), true);
    const status = await runJob(['service', 'status'], { env });
    const statusBody = parseJsonLine(status.stdout, 'service status');
    assert.equal(statusBody.running, true);
    assert.equal(statusBody.service.buildVersion, packageJson.version);
    const servicePid = statusBody.service.pid;
    await waitUntil(async () => countServiceHosts(stateDir) === 1, 4000);

    const second = await runJob(['status', '--workspace', profile, '--session', 'sess-1', '--job-id', 'missing-job'],
      { env, timeoutMs: 20000 });
    assert.equal(parseError(second, 'reused service status').code, 'JOB_NOT_FOUND');
    const statusAgain = parseJsonLine((await runJob(['service', 'status'], { env })).stdout, 'status again');
    assert.equal(statusAgain.service.pid, servicePid, 'consecutive CLI actions reuse the running service');
    await waitUntil(async () => countServiceHosts(stateDir) === 1, 4000);

    const stopped = await runJob(['service', 'stop', '--force'], { env });
    assert.equal(stopped.status, 0, stopped.stderr);
    assert.equal(parseJsonLine(stopped.stdout, 'service stop').stopped, true);
    await waitUntil(async () => countServiceHosts(stateDir) === 0, 5000);
  } finally {
    await runJob(['service', 'stop', '--force'], { env, timeoutMs: 8000 }).catch(() => {});
    const child = relative(tmpdir(), root);
    assert.ok(child && !isAbsolute(child) && !child.startsWith('..'));
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(() => {});
  }
});

function parseJsonLine(text, label = 'json') {
  const packets = parsePackets(text.trim());
  assert.ok(packets.length > 0, `${label} has no JSON: ${text}`);
  return packets.at(-1);
}

it('maps SERVICE_VERSION_BUSY and handshake errors to structured CLI errors without a local fallback', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ssh-mcp-job-cli-busy-'));
  const stateDir = join(root, 'service');
  const env = serviceEnv(stateDir, root);
  const profile = await writeOfflineProfile(root);
  const busyService = new WaitService({
    stateDir,
    buildVersion: '9.9.9',
    protocolVersion: 1,
    idleTimeoutMs: 60000,
    heartbeatIntervalMs: 60000,
    processStartTime: 'test:cli-version-busy',
    workload: {
      observedTasks: () => 1,
      activeTasks: () => 1,
      pendingEvents: () => 0,
    },
  });
  try {
    await busyService.start();
    const result = await runJob(['status', '--workspace', profile, '--session', 'sess-1', '--job-id', 'missing-job'],
      { env, timeoutMs: 8000 });
    const error = parseError(result, 'version busy');
    assert.equal(error.code, 'SERVICE_VERSION_BUSY');
    assert.equal(error.details?.serviceProtocolVersion, 1);
    assert.equal(error.details?.serviceBuildVersion, '9.9.9');
    assert.equal(error.details?.observedTasks, 1);
    assert.equal(error.details?.activeTasks, 1);
    assert.equal(error.details?.pendingEvents, 0);
    assert.equal(error.details?.draining, true);
    assert.equal(busyService.status.draining, true);
    assert.equal(await exists(join(stateDir, 'service.json')), true, 'the busy old service stays alive');
    assert.equal(countServiceHosts(stateDir), 0, 'no second service host is spawned');
  } finally {
    await busyService.stop({ force: true }).catch(() => {});
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(() => {});
  }

  const root2 = await mkdtemp(join(tmpdir(), 'ssh-mcp-job-cli-token-'));
  const stateDir2 = join(root2, 'service');
  const env2 = serviceEnv(stateDir2, root2);
  const profile2 = await writeOfflineProfile(root2);
  const tokenService = new WaitService({
    stateDir: stateDir2,
    idleTimeoutMs: 60000,
    heartbeatIntervalMs: 60000,
    processStartTime: 'test:cli-token-mismatch',
  });
  try {
    await tokenService.start();
    await writeFile(join(stateDir2, 'token'), 'f'.repeat(64));
    const result = await runJob(['status', '--workspace', profile2, '--session', 'sess-1', '--job-id', 'missing-job'],
      { env: env2, timeoutMs: 8000 });
    const error = parseError(result, 'token mismatch');
    assert.equal(error.code, 'SERVICE_INVALID_TOKEN');
    assert.equal(await exists(join(stateDir2, 'service.json')), true);
  } finally {
    await tokenService.stop({ force: true }).catch(() => {});
    await rm(root2, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(() => {});
  }
});

it('maps a service stop or disconnect during run to a structured error that keeps jobId', async () => {
  await withCliService('disconnect', async ({ remote, service, invoke }) => {
    const before = new Set(remote.tasks.keys());
    const running = invoke(['run', '--command', 'sleep 60', '--intent', 'service stops']);
    const jobId = await waitForNewJob(remote, before);
    await waitUntil(() => remote.calls.some(call => call.action === 'output' && call.request?.jobId === jobId));
    await service.stop({ force: true });
    const result = await running;
    assert.equal(result.status, 1, `${result.stdout}\n${result.stderr}`);
    const packets = parsePackets(result.stdout);
    assert.equal(packets.find(packet => packet.kind === 'task-started')?.jobId, jobId);
    const error = parseSingleJson(result.stderr, 'disconnect stderr');
    assert.equal(error.kind, 'error');
    assert.equal(error.jobId, jobId);
    assert.ok(['SERVICE_STOPPING', 'SERVICE_DISCONNECTED', 'SERVICE_PROTOCOL_ERROR'].includes(error.code), error.code);
    assert.equal(remote.actions().includes('cancel'), false, 'losing the service never cancels the remote task');
  });
});
