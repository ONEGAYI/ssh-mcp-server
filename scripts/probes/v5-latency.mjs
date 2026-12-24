// Run with the portable Node from a trusted Windows v5 offline package. No live model.
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { parseArgs, promisify } from 'node:util';

const read = async path => JSON.parse(await readFile(path, 'utf8'));
const round = value => Math.round(value * 100) / 100;
const elapsed = start => round(performance.now() - start);
const print = value => console.log(JSON.stringify(value));
const check = (ok, code) => { if (!ok) throw Object.assign(new Error(code), { probeCode: code }); };

export function fixedCommands(path) {
  check(/^[\w./-]+$/.test(path) && !path.startsWith('/') && !path.split('/').includes('..'), 'BAD_LIST_PATH');
  return { echo: 'echo ok', ls: "ls -1 -- '" + path + "'" };
}

export function summarize(samples) {
  const groups = new Map();
  for (const { host, command, mode, failed, ...row } of samples) {
    const key = [host, command, mode].join('/');
    if (!groups.has(key)) groups.set(key, { host, command, mode, n: 0, failures: 0, metrics: {} });
    const group = groups.get(key);
    if (failed) { group.failures++; continue; }
    group.n++;
    for (const [k, v] of Object.entries(row)) {
      if (k.endsWith('Ms') && Number.isFinite(v)) (group.metrics[k] ??= []).push(v);
    }
  }
  return [...groups.values()].map(({ metrics, ...group }) => {
    const median = {};
    for (const [k, list] of Object.entries(metrics)) {
      list.sort((a, b) => a - b);
      median[k] = round((list[Math.floor((list.length-1)/2)] + list[Math.floor(list.length/2)]) / 2);
    }
    return { ...group, median };
  });
}

// Never forward SSH output, arguments, absolute paths or hook input to the report.
function run(exe, args, options = {}) {
  return execFileSync(exe, args, { timeout: 60000, encoding: 'utf8', windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'], ...options });
}

// The remote task is created somewhere between the local RPC send and receipt.
// Only subtract durations; machine clocks need not be synchronized.
function workerTiming(task) {
  const { createdAt, startedAt, completedAt } = task;
  check([createdAt, startedAt, completedAt].every(Number.isFinite)
    && createdAt <= startedAt && startedAt <= completedAt, 'BAD_REMOTE_CLOCK');
  return { workerStartupMs: round((startedAt - createdAt) * 1000), workerMs: round((completedAt - startedAt) * 1000) };
}

export function eventTiming(send, receipt, observed, task) {
  const worker = workerTiming(task);
  const duration = (task.completedAt - task.createdAt) * 1000;
  check(observed - send >= duration, 'BAD_REMOTE_CLOCK');
  return {
    ...worker, minLagMs: round(Math.max(0, observed - receipt - duration)), maxLagMs: round(observed - send - duration),
  };
}

// Observe the local service ledger, not remote_wait (which queries SSH independently).
export async function localEvent(home, tasks, jobId, start, send, received) {
  check(typeof jobId === 'string' && /^[a-z0-9_-]+$/i.test(jobId), 'BAD_JOB');
  const events = join(home, 'service', 'events');
  while (elapsed(start) < 60000) {
    for (const f of await readdir(events)) {
      if (!f.endsWith('.json')) continue;
      const event = await read(join(events, f));
      if (event.jobId !== jobId) continue;
      const observed = performance.now();
      check(event.state === 'exited' && event.exitCode === 0, 'COMMAND_FAILED');
      const task = await read(join(tasks, jobId, 'completion.json'));
      check(task.jobId === jobId, 'BAD_JOB');
      const bounds = eventTiming(send, received, observed, task);
      return { receiptMs: round(received - start), eventMs: round(observed - start), ...bounds };
    }
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  check(false, 'EVENT_TIMEOUT');
}

async function pair(settings, host, call, tasks, home, record) {
  for (const mode of ['cold-pair', 'warm-pair']) {
    const start = performance.now();
    const jobs = await Promise.allSettled(Object.entries(settings.commands).map(async ([command, script]) => {
      const row = { host, command, mode, hookMs: 0 };
      const receipt = await call('bash', { command: script, intent: 'SSH latency pair' }, row);
      const received = performance.now(), { jobId } = receipt;
      check(receipt.observing, 'HANDOFF_FAILED');
      const timing = await localEvent(home, tasks, jobId, start, received - row.bashMs, received);
      return { jobId, command, metrics: { ...row, ...timing } };
    }));
    for (const result of jobs) {
      if (result.status === 'rejected') throw result.reason;
      const { jobId, command, metrics } = result.value;
      const output = await call('output', { jobId }, { hookMs: 0 });
      check(!output.stdout?.hasMore && !output.stderr && (output.stdout?.text ?? '') === settings.controls[command], 'OUTPUT_MISMATCH');
      check((await call('ack', { jobId }, { hookMs: 0 })).acknowledged, 'ACK_FAILED');
      record(metrics);
    }
  }
}

export function probeMode(settings, properties) {
  if (settings.events || settings.background) return properties.background ? { background: true } : {};
  return settings.quick ? { quick: true } : {};
}

export async function readCommand(call, command, row, lateResult) {
  const receipt = await call('bash', { command, intent: 'SSH latency probe' }, row);
  const received = performance.now();
  check(receipt.jobId, 'BAD_JOB');
  row.quickHit = receipt.state === 'exited';
  if (row.quickHit) {
    check(receipt.exitCode === 0 && !receipt.outputTruncated, 'COMMAND_FAILED');
    return receipt;
  }
  check(receipt.observing, 'HANDOFF_FAILED');
  const job = { jobId: receipt.jobId };
  const result = await call('wait', { ...job, waitTimeoutMs: 10000 }, row);
  if (result.timedOut) {
    row.waitTimedOut = true;
    Object.assign(row, await lateResult(job.jobId, received));
  } else check(result.task.state === 'exited' && result.task.exitCode === 0, 'COMMAND_FAILED');
  const output = await call('output', job, row);
  check(output.jobId === job.jobId, 'BAD_JOB');
  return output;
}

// Read the actual hook contract. Do not run arbitrary manifest commands or
// charge both launcher and legacy Node when the launcher itself falls back.
export function hookCommand(node, plugin, host, hook) {
  const codex = host === 'codex';
  if (codex && hook.type === 'command' && hook.command === 'node "${PLUGIN_ROOT}/build/cli/codex-pretool.js"')
    return [node, [join(plugin, 'build/cli/codex-pretool.js')]];
  if (!codex && hook.type === 'process' && hook.command === 'node' && hook.args?.length === 2 &&
      hook.args[0] === '${ZCODE_PLUGIN_ROOT}/hooks/entry.mjs' && hook.args[1] === 'pre-tool-use')
    return [node, [join(plugin, 'hooks/entry.mjs'), 'pre-tool-use']];
  if ((codex && hook.type === 'command' && hook.command === '"${PLUGIN_ROOT}/build/cli/hook-windows.exe" codex') ||
      (!codex && hook.type === 'process' && hook.command === '${ZCODE_PLUGIN_ROOT}/build/cli/hook-windows.exe' &&
       hook.args?.length === 1 && hook.args[0] === 'zcode'))
    return [join(plugin, 'build/cli/hook-windows.exe'), [host]];
  check(false, 'BAD_HOOK');
}

export function hookRoute(stderr) {
  const routes = String(stderr).split(/\r?\n/).filter(line => line.startsWith('HOOK_PATH '));
  check(routes.length === 1 && /^HOOK_PATH (resident|cold)$/.test(routes[0]), 'BAD_HOOK_ROUTE');
  return routes[0].slice('HOOK_PATH '.length);
}

async function sampleHost(settings, host, command, script, expected, record) {
  const { bundle, node, profile, Client, StdioClientTransport } = settings;
  const codex = host === 'codex';
  const plugin = join(bundle, codex ? 'codex-market' : '', 'plugins/ssh-mcp-server');
  const { args } = (await read(join(plugin, '.mcp.json'))).mcpServers['ssh-mcp-workspace'];
  const [pre] = (await read(join(plugin, 'hooks/hooks.json'))).hooks.PreToolUse;
  const [hookExe, hookArgs] = hookCommand(node, plugin, host, pre.hooks[0]);
  const home = await mkdtemp(join(tmpdir(), 'ssh-perf-'));
  const cwd = join(home, 'workspace'), session_id = randomUUID();
  const env = {
    SystemRoot: process.env.SystemRoot, ComSpec: process.env.ComSpec, PATH: dirname(node),
    HOME: home, USERPROFILE: home, CODEX_HOME: home, APPDATA: home, LOCALAPPDATA: home,
    TEMP: home, TMP: home, SSH_MCP_SERVICE_STATE_DIR: join(home, 'service'), SSH_MCP_PERF_TRACE: '1',
  };
  const service = action => JSON.parse(run(node, ['build/cli/job.js', 'service', action], { cwd: bundle, env }));
  const client = new Client({ name: 'latency-probe', version: '1' });
  try {
    await mkdir(cwd);
    await writeFile(join(cwd, '.ssh-mcp-workspace.json'), JSON.stringify({
      ...profile, workspaceId: 'latency-' + randomUUID(), localRoot: cwd, localStateDir: join(home, 'state'),
    }));
    const wire = new StdioClientTransport({ command: node, cwd: plugin, env, stderr: 'pipe',
      args: args.map(arg => arg.replace('${ZCODE_PLUGIN_ROOT}', plugin)) });
    const traces = [];
    createInterface({ input: wire.stderr }).on('line', line => {
      if (!line.startsWith('SSH_MCP_PERF ')) return;
      try { traces.push(JSON.parse(line.slice('SSH_MCP_PERF '.length))); } catch { /* incomplete line */ }
    });
    const boot = performance.now();
    await client.connect(wire);
    const startupMs = elapsed(boot);
    check(client.getServerVersion()?.version === settings.version, 'BUNDLE_MISMATCH');
    const bash = (await client.listTools()).tools.find(t => t.name === 'remote_bash');
    const mode = probeMode(settings, bash.inputSchema.properties);
    async function call(tool, input, row) {
      if (tool === 'bash') input = { ...input, ...mode };
      const name = 'remote_' + tool;
      const ctx = { session_id, workspace_path: cwd };
      let _meta = { ...ctx, 'com.zcode/request-context': ctx };
      const tool_name = (codex ? 'mcp__ssh_mcp_workspace__' : 'mcp__plugin_ssh-mcp-server_ssh-mcp-workspace__') + name;
      if (new RegExp(pre.matcher).test(tool_name)) {
        const turn_id = randomUUID(), tool_use_id = randomUUID();
        const event = { hook_event_name: 'PreToolUse', session_id, cwd, tool_name, tool_input: input,
          ...(codex && { turn_id, tool_use_id }) };
        const before = performance.now();
        if (settings.events) {
          const child = promisify(execFile)(hookExe, hookArgs, { cwd, env, windowsHide: true, timeout: 5000 });
          child.child.stdin.end(JSON.stringify(event));
          const result = await child;
          if (hookExe !== node) row[tool + 'HookPath'] = hookRoute(result.stderr);
        } else if (hookExe !== node) {
          const result = spawnSync(hookExe, hookArgs, { cwd, env, input: JSON.stringify(event),
            encoding: 'utf8', timeout: 5000, windowsHide: true });
          check(result.status === 0 && result.stdout.trim() === '{}', 'BAD_HOOK_REPLY');
          row[tool + 'HookPath'] = hookRoute(result.stderr);
        } else run(hookExe, hookArgs, { cwd, env, input: JSON.stringify(event), timeout: 5000 });
        row[tool + 'HookMs'] = elapsed(before);
        row.hookMs = round(row.hookMs + row[tool + 'HookMs']);
        if (codex) _meta = { threadId: session_id, callId: tool_use_id,
          'x-codex-turn-metadata': { turn_id, thread_id: session_id } };
      }
      const before = performance.now();
      const result = await client.callTool({ name, arguments: input, _meta });
      row[tool + 'Ms'] = elapsed(before);
      const data = JSON.parse(result.content[0].text);
      if (result.isError) check(false, /^[A-Z_]{2,50}$/.test(data.code) ? data.code : 'TOOL_ERROR');
      return data;
    }
    const { loadWorkspaceConfig, identityStateDirectory } = settings.workspaceApi;
    const cfg = await loadWorkspaceConfig(join(cwd, '.ssh-mcp-workspace.json'), host, 'plugin');
    const tasks = join(identityStateDirectory(cfg.localStateDir, cfg.identity), 'tasks');
    if (settings.events) return await pair(settings, host, call, tasks, home, record);
    for (const mode of ['cold', 'warm']) {
      const row = { host, command, mode, hookMs: 0, ...(mode === 'cold' && { startupMs }) };
      const start = performance.now(), traceStart = traces.length;
      try {
        const output = await readCommand(call, script, row,
          (jobId, received) => localEvent(home, tasks, jobId, start, received - row.bashMs, received));
        const job = { jobId: output.jobId };
        row.toOutputMs = elapsed(start);
        check(!output.stdout?.hasMore && !output.stderr && (output.stdout?.text ?? '') === expected, 'OUTPUT_MISMATCH');
        check((await call('ack', job, row)).acknowledged, 'ACK_FAILED');
        row.totalMs = elapsed(start);
      } catch (error) {
        row.failed = true;
        row.error = error.probeCode ?? 'TRANSPORT_ERROR';
        row.totalMs = elapsed(start);
        throw error;
      } finally {
        // stderr and the JSON-RPC pipe are independent. Never charge trace draining to the command.
        await new Promise(resolve => setTimeout(resolve, 10));
        row.trace = traces.slice(traceStart);
        record(row);
      }
    }
  } finally {
    await client.close();
    if (service('status').running) service('stop');
    await rm(home, { recursive: true, force: true, maxRetries: 5 });
  }
}

async function main() {
  const { values: opts } = parseArgs({ options: { events: { type: 'boolean' }, background: { type: 'boolean' }, quick: { type: 'boolean' }, ...Object.fromEntries(
    ['bundle', 'workspace', 'ssh', 'ssh-config', 'list', 'rounds', 'completion'].map(key => [key, { type: 'string' }])) } });
  check(!((opts.events || opts.background) && opts.quick), 'INCOMPATIBLE_PROBE_MODES');
  if (opts.completion) {
    check(Object.keys(opts).length === 1, 'COMPLETION_ONLY');
    print(workerTiming(await read(opts.completion)));
    return;
  }
  check(opts.bundle && opts.workspace && /^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(opts.ssh ?? ''), 'REQUIRE_BUNDLE_WORKSPACE_SSH');
  const bundle = resolve(opts.bundle), node = join(bundle, 'runtime/node.exe');
  const rounds = Number(opts.rounds ?? 3);
  check(Number.isInteger(rounds) && rounds >= 1 && rounds <= 20, 'BAD_ROUNDS');
  const commands = fixedCommands(opts.list ?? '.');
  const require = createRequire(join(bundle, 'package.json'));
  const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');
  const version = (await read(join(bundle, 'package.json'))).version;
  const workspaceApi = await import(pathToFileURL(join(bundle, 'build/config/workspace.js')));
  const { loadWorkspaceConfig } = workspaceApi;
  const profilePath = resolve(opts.workspace);
  const profile = await read(profilePath);
  const zcode = await loadWorkspaceConfig(profilePath, 'zcode', 'plugin');
  const codex = await loadWorkspaceConfig(profilePath, 'codex', 'plugin');
  check(zcode && codex, 'DUAL_PLUGIN_BINDING_REQUIRED');
  profile.sshConfigFile = zcode.sshConfigFile;
  const root = zcode.remoteRoot;
  check(!/['\r\n]/.test(root), 'UNSUPPORTED_REMOTE_ROOT');
  const settings = { node, bundle, profile, Client, StdioClientTransport, version,
    events: opts.events, background: opts.background, quick: opts.quick, commands, controls: {}, workspaceApi };
  const samples = [];
  const record = row => { samples.push(row); print(row); };
  print({ version, rounds, quick: !!opts.quick, background: !!(opts.background || opts.events), unit: 'ms', order: 'cold then warm', startup: 'separate', hooks: 'included in total' });
  try {
    for (let n = 0; n < rounds; n++) {
      for (const [command, script] of Object.entries(commands)) {
        const args = ['-n','-T','-o','BatchMode=yes','-o','ControlPath=none',
          ...(opts['ssh-config'] ? ['-F', resolve(opts['ssh-config'])] : []), opts.ssh, "cd '" + root + "' && " + script];
        const start = performance.now();
        const expected = run('ssh.exe', args);
        const totalMs = elapsed(start);
        check(command !== 'echo' || expected === 'ok\n', 'BAD_DIRECT_CONTROL');
        record({ host: 'ssh', command, mode: 'direct', totalMs, toOutputMs: totalMs, hookMs: 0 });
        settings.controls[command] = expected;
        if (opts.events && command !== 'ls') continue;
        for (const host of n % 2 ? ['zcode', 'codex'] : ['codex', 'zcode']) {
          await sampleHost(settings, host, command, script, expected, record);
        }
      }
    }
  } finally { print({ summary: summarize(samples) }); }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch(error => { print({ failed: true, error: error.probeCode ?? 'PROBE_FAILED' }); process.exitCode = 1; });
}
