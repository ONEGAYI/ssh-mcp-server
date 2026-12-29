// Windows + WSL Ubuntu. No sshd, user project, live model or host configuration.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import ssh2 from 'ssh2';
import { hookCommand } from './v5-latency.mjs';

const interrupt = process.argv.includes('--disconnect');
const batchProbe = process.argv.includes('--batch');
const parallelCommands = [0, 1, 2].map(i => ({
  intent: 'overlap probe ' + i,
  command: 'date +%s%N; sleep 2; date +%s%N; exit ' + i,
}));
const dropped = new Set();
const wsl = ['-d', 'Ubuntu', '--exec', '/usr/bin/env', '-i', 'PATH=/usr/bin:/bin'];
// The creator owns cleanup. EOF also releases it if the Windows caller exits.
const guard = String.raw`
import os, sys, tempfile, time
from pathlib import Path
assert os.getuid() != 0
with tempfile.TemporaryDirectory(prefix='ssh-v19-', dir='/tmp') as d:
    for name in ['a','b']:
        (Path(d)/name).mkdir()
    print(d, flush=True)
    sys.stdin.buffer.read()
    def busy():
        for proc in Path('/proc').glob('[0-9]*'):
            try:
                if str(proc.joinpath('cwd').readlink()).startswith(d) or d.encode() in (proc/'cmdline').read_bytes():
                    return True
            except OSError:
                pass
        return False
    for _ in range(250):
        if not busy(): break
        time.sleep(.1)
    assert not busy()
assert not os.path.lexists(d)
print('WSL clean: no helpers/tasks or temp root', flush=True)
`;
const python = code => "exec(__import__('base64').b64decode('" + Buffer.from(code).toString('base64') + "'))";
const command = batch => 'sleep 3; printf field-' + batch;

const channels = process.argv.includes('--channels');
if (channels && !batchProbe) throw new Error('--channels requires --batch');
const framedStarts = new Map();

// The loopback peer only forwards complete, parsed frames for the fixed
// probe commands. It never accepts an arbitrary interactive SSH stream.
function serveFrames(channel, agent, scoped, remote, workers) {
  const child = spawn('wsl.exe', [...wsl, 'HOME=' + remote, 'TMPDIR=' + remote,
    '/usr/bin/python3', '-B', agent, '--root', scoped, 'task_channel'], { windowsHide: true, timeout: 30000 });
  workers.add(child);
  child.stdin.on('error', () => {});
  child.stdout.pipe(channel, { end: false });
  child.stderr.pipe(channel.stderr, { end: false });
  const end = () => child.stdin.end();
  channel.once('end', end);
  channel.once('close', end);
  child.once('close', code => {
    workers.delete(child);
    if (!channel.destroyed) { channel.exit(code ?? 1); channel.end(); }
  });
  let tail = Buffer.alloc(0);
  channel.on('data', chunk => {
    if (child.stdin.writableEnded) return;
    tail = Buffer.concat([tail, chunk]);
    try {
      assert.ok(tail.length <= 8192);
      const end = tail.indexOf(10);
      if (end < 0) return;
      assert.equal(end, tail.length - 1);
      const [seq, action, item] = JSON.parse(tail.toString('utf8'));
      tail = Buffer.alloc(0);
      assert.ok(Number.isSafeInteger(seq) && seq > 0);
      assert.equal(item.protocol, 2);
      if (action === 'task_register') {
        assert.ok(parallelCommands.some(row => row.command === item.command));
        assert.equal(item.cwd, remote + '/a');
        assert.deepEqual(item.env, {});
      } else {
        assert.equal(action, 'task_start');
        assert.equal(item.quick, true);
        assert.match(item.jobId, /^[a-f0-9-]{36}$/);
        assert.ok(!framedStarts.has(item.jobId));
        framedStarts.set(item.jobId, child.pid);
      }
      child.stdin.write(JSON.stringify([seq, action, item]) + '\n');
    } catch {
      child.stdin.end();
      channel.close();
    }
  });
}

async function peer(pack, remote) {
  // Capture the exact installer and verified helper image from this offline package.
  const { RemoteAgentClient } = await import(pathToFileURL(join(pack, 'build/services/remote-agent-client.js')));
  const state = remote + '/state';
  let installer, image;
  const captured = new RemoteAgentClient({ executeInputCommand: async (cmd, bytes) => {
    installer = cmd; image = bytes;
    throw new Error('captured');
  } }, { remoteStateDir: state });
  await assert.rejects(captured.call('handshake', {}), /captured/);
  const [, script, target, digest] = installer.match(/^'\/usr\/bin\/python3' -c '([\s\S]+)' '([^']+)' '([0-9a-f]{64})'$/);
  assert.equal(target, state + '/helpers/' + digest + '/agent.py');
  const prefix = "'/usr/bin/python3' '" + target + "' --root '" + state + "' ";
  const password = randomBytes(32).toString('hex');
  const connections = new Set(), workers = new Set();
  const hostKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ format: 'pem', type: 'pkcs1' });
  const server = new ssh2.Server({ hostKeys: [hostKey] }, client => {
    connections.add(client);
    client.on('close', () => connections.delete(client));
    client.on('error', () => {});
    client.on('authentication', ctx => {
      if (ctx.method === 'password' && ctx.username === 'probe' && ctx.password === password) ctx.accept();
      else ctx.reject(['password']);
    });
    client.on('ready', () => client.on('session', accept => {
      accept().on('exec', (accept, reject, info) => {
        // The product scopes each binding under state/workspaces/<24 hex>.
        const suffix = /\/workspaces\/[0-9a-f]{24}\//.exec(info.command)?.[0];
        if (!suffix) return reject();
        const commandTemplate = info.command.replaceAll(state + suffix.slice(0, -1), state);
        const scoped = state + suffix.slice(0, -1);
        const action = commandTemplate.startsWith(prefix)
          ? /^'(handshake|maintenance|task_register|task_start|status|wait_snapshot|output|cancel|ack|ack_batch|file_[a-z_]+|transfer_[a-z_]+|resource_[a-z_]+)'$/.exec(commandTemplate.slice(prefix.length))?.[1]
          : null;
        if (channels && commandTemplate === prefix + "'task_channel'") {
          const stream = accept();
          stream.on('error', () => {});
          return serveFrames(stream, target.replace(state, scoped), scoped, remote, workers);
        }
        if (!action && commandTemplate !== installer) return reject();
        const channel = accept(), chunks = [];
        channel.on('error', () => {});
        channel.on('data', chunk => chunks.push(chunk));
        channel.on('end', () => {
          const input = Buffer.concat(chunks);
          // Only allow the exact installer and test jobs. Never invoke an SSH shell.
          try {
            if (!action) assert.ok(image.equals(input));
            else {
              const request = JSON.parse(input.subarray(0, action === 'transfer_block' ? input.indexOf(10) : input.length));
              if (interrupt && ['transfer_block', 'transfer_fetch'].includes(action)
                  && request.index === 1 && !dropped.has(request.transferId)) {
                assert.equal(request.offset, 1024 * 1024);
                dropped.add(request.transferId);
                console.log('Disconnect SSH at offset', request.offset, action);
                client.end();
                return;
              }
              if (action === 'ack_batch') {
                assert.ok(Array.isArray(request.jobIds) && request.jobIds.length === (batchProbe ? 3 : 1));
                for (const id of request.jobIds) assert.match(id, /^[a-f0-9-]{36}$/);
              }
              if (action === 'task_register') {
                const allowed = batchProbe ? parallelCommands.map(item => item.command) : [command(1), command(2), command(3)];
                assert.ok(allowed.includes(request.command));
                assert.equal(request.cwd, remote + '/a');
                assert.deepEqual(request.env, {});
              }
              if (request.workspaceRoot) assert.ok([remote + '/a', remote + '/b'].includes(request.workspaceRoot));
            }
          } catch {
            console.error('Rejected payload', action);
            channel.exit(1); channel.end(); return;
          }
          const agent = target.replace(state, scoped);
          const args = action ? [agent, '--root', scoped, action] : ['-c', python(script.replaceAll("'\\''", "'")), agent, digest];
          const proc = spawn('wsl.exe', [...wsl, 'HOME=' + remote, 'TMPDIR=' + remote, '/usr/bin/python3', '-B', ...args],
            { windowsHide: true, timeout: 30000 });
          workers.add(proc);
          proc.stdin.on('error', () => {});
          proc.stdin.end(input);
          proc.stdout.pipe(channel, { end: false });
          proc.stderr.pipe(channel.stderr, { end: false });
          proc.on('close', code => {
            workers.delete(proc);
            if (code !== 0) console.error('helper failed', action, code);
            if (!channel.destroyed) { channel.exit(code ?? 1); channel.end(); }
          });
        });
      });
    }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    config: { host: '127.0.0.1', port: server.address().port, username: 'probe', password },
    async close() {
      const closed = once(server, 'close');
      server.close();
      for (const client of connections) client.end();
      await closed;
      await Promise.all([...workers].map(worker => once(worker, 'close')));
      assert.equal(server.address(), null);
      console.log('SSH listener closed, workers:', workers.size);
    },
  };
}

function run(exe, args, options = {}) {
  const { status, stdout, stderr } = spawnSync(exe, args,
    { encoding: 'utf8', timeout: 90000, windowsHide: true, ...options });
  assert.equal(status, 0, stderr || 'command failed: ' + args[0]);
  return stdout.trim();
}

async function check(root, pack, remote, config) {
  const cwd = join(root, '工程 A'), home = join(root, 'home'), sshConfigFile = join(home, 'ssh.json');
  await mkdir(home); await mkdir(cwd);
  // Preserve the original template/one-shot scenario unless explicitly testing framed lanes.
  const lab = batchProbe && !channels ? { ...config, commandTemplate: '<command>' } : config;
  await writeFile(sshConfigFile, JSON.stringify({ lab }));
  const node = join(pack, 'runtime/node.exe');
  const env = {
    SystemRoot: process.env.SystemRoot, PATH: join(pack, 'runtime'), HOME: home, USERPROFILE: home, CODEX_HOME: home,
    APPDATA: home, LOCALAPPDATA: home, TEMP: home, TMP: home, SSH_MCP_SERVICE_STATE_DIR: join(home, 'service'),
  };
  const service = (...args) => JSON.parse(run(node, ['build/cli/job.js', 'service', ...args], { cwd: pack, env }));
  const pids = new Set();
  const clients = new Set(), session_id = randomUUID();
  async function connect(host) {
    const codex = host === 'codex';
    const plugin = join(pack, codex ? 'codex-market' : '', 'plugins/ssh-mcp-server');
    const { args } = JSON.parse(await readFile(join(plugin, '.mcp.json'))).mcpServers['ssh-mcp-workspace'];
    const client = new Client({ name: 'field-probe', version: '1' });
    clients.add(client);
    const wire = new StdioClientTransport({ command: node, cwd: plugin, env,
      args: args.map(arg => arg.replace('${ZCODE_PLUGIN_ROOT}', plugin)) });
    await client.connect(wire);
    pids.add(wire.pid);
    assert.equal((await client.listTools()).tools.length, 21);
    const { hooks } = JSON.parse(await readFile(join(plugin, 'hooks/hooks.json')));
    const [{ matcher, hooks: [pre] }] = hooks.PreToolUse;
    const [hookExe, hookArgs] = hookCommand(node, plugin, host, pre);
    async function call(name, input = {}, expectedError = false) {
      const ctx = { session_id, workspace_path: cwd };
      let _meta = { ...ctx, 'com.zcode/request-context': ctx };
      if (codex) {
        const turn_id = randomUUID(), tool_use_id = randomUUID();
        const hook = { hook_event_name: 'PreToolUse', tool_name: 'mcp__ssh_mcp_workspace__' + name,
          turn_id, tool_use_id, session_id, cwd, tool_input: input };
        assert.match(hook.tool_name, new RegExp(matcher));
        run(hookExe, hookArgs, { cwd, env, input: JSON.stringify(hook) });
        _meta = { threadId: session_id, callId: tool_use_id, 'x-codex-turn-metadata': { turn_id, thread_id: session_id } };
      } else if (name === 'remote_bash') {
        const tool_name = 'mcp__plugin_ssh-mcp-server_ssh-mcp-workspace__remote_bash';
        assert.match(tool_name, new RegExp(matcher));
        const event = { hook_event_name: 'PreToolUse', session_id, cwd, tool_name, tool_input: input };
        run(hookExe, hookArgs, { cwd, env, input: JSON.stringify(event) });
      }
      if (name === 'remote_bash') assert.equal(service('status').running, true, host + ' preflight');
      const result = await client.callTool({ name, arguments: input, _meta });
      const data = JSON.parse(result.content[0].text);
      assert.equal(Boolean(result.isError), expectedError, [host, name, data.code, data.message].join(' '));
      return data;
    }
    return { call, async close() { await client.close(); clients.delete(client); } };
  }
  try {
    assert.equal(service('status').running, false);
    function checkColdStart(host, tool) {
      const status = service('status');
      assert.equal(status.running, true, host + ' did not start the service for ' + tool);
      assert.equal(status.service.stateDir, env.SSH_MCP_SERVICE_STATE_DIR);
      pids.add(status.service.pid);
      console.log('Cold start from', host, tool, 'without CLI ensure');
    }
    const hosts = { zcode: await connect('zcode'), codex: await connect('codex') };
    for (const [host, bindingName] of [['zcode', 'a'], ['codex', 'b']]) {
      const result = await hosts[host].call('remote_setup', {
        clients: Object.keys(hosts), bindingName, sshConfigFile, remoteRoot: remote + '/' + bindingName,
        remoteStateDir: remote + '/state',
      });
      assert.equal(result.status, 'configured');
    }
    assert.deepEqual((await readdir(cwd)).sort(), ['.ssh-mcp-workspace.a.json', '.ssh-mcp-workspace.b.json']);
    console.log('Setup: two profiles only');
    if (process.argv.includes('--migration')) {
      // Create a genuine project-mode binding via the offline standalone setup MCP.
      const legacy = new Client({ name: 'legacy-setup', version: '1' });
      clients.add(legacy);
      const wire = new StdioClientTransport({ command: node, cwd: pack, env, args: ['build/index.js', '--setup'] });
      await legacy.connect(wire);
      pids.add(wire.pid);
      const result = await legacy.callTool({ name: 'remote_setup', arguments: {
        localRoot: cwd, clients: ['codex'], bindingName: 'old', workspaceId: 'old', sshConfigFile,
        remoteRoot: remote + '/b', remoteStateDir: remote + '/state',
      } });
      assert.equal(JSON.parse(result.content[0].text).status, 'configured');
      await legacy.close();
      clients.delete(legacy);
      const snapshot = () => Promise.all(['.codex/config.toml', '.codex/hooks.json',
        ...['a', 'b', 'old'].map(id => '.ssh-mcp-workspace.' + id + '.json')].map(file => readFile(join(cwd, file))));
      const before = await snapshot();
      const { call } = hosts.codex;
      await call('remote_bindings');
      const migrate = (input = {}) => call('remote_setup', { action: 'migrate_codex', bindingName: 'old', ...input });
      const plan = await migrate();
      assert.deepEqual(plan.wouldRemove.mcpServers, ['ssh-workspace-old']);
      assert.deepEqual(plan.wouldRemove.hooks, { SessionStart: 1, UserPromptSubmit: 1 });
      assert.deepEqual(await snapshot(), before);
      const { rollbackRevision } = await migrate({ migration: 'apply', revision: plan.revision });
      assert.equal((await call('remote_bindings')).bindings.length, 3);
      await call('remote_write', { binding: 'old', path: 'moved.txt', text: 'moved', create: true });
      assert.equal((await call('remote_read', { binding: 'old', path: 'moved.txt' })).text, 'moved');
      assert.equal((await migrate({ migration: 'rollback', revision: rollbackRevision })).status, 'migration_rolled_back');
      assert.deepEqual(await snapshot(), before);
      console.log('Codex legacy preview, apply, SSH write/read, rollback: 5 files unchanged');
      return;
    }
    // Each host must handle a cold command without a Stop hook or a second prompt.
    for (const host of ['codex', 'zcode']) {
      const other = hosts[host === 'codex' ? 'zcode' : 'codex'];
      const call = (name, args = {}) => hosts[host].call(name, { binding: 'a', ...args });
      if (batchProbe) {
        if (host === 'zcode') service('stop');
        assert.equal(service('status').running, false);
        const { results } = await call('remote_bash', { commands: parallelCommands });
        checkColdStart(host, 'remote_bash');
        assert.deepEqual(results.map(r => [r.index, r.state, r.exitCode]),
          [[0, 'exited', 0], [1, 'exited', 1], [2, 'exited', 2]]);
        const jobIds = results.map(r => r.jobId);
        assert.equal(new Set(jobIds).size, 3);
        if (channels) {
          assert.ok(jobIds.every(id => framedStarts.has(id)), 'all three starts must use a task channel');
          assert.equal(new Set(jobIds.map(id => framedStarts.get(id))).size, 3, 'independent streams');
        }
        const times = results.map(r => r.stdout.text.trim().split('\n').map(BigInt));
        const lastStart = times.map(([start]) => start).reduce((a, b) => a > b ? a : b);
        const firstEnd = times.map(([, end]) => end).reduce((a, b) => a < b ? a : b);
        assert.ok(firstEnd > lastStart, 'remote execution intervals did not overlap');
        // A second, independent batch distinguishes actual reuse from
        // opening three fresh SSH execs every time. Keep both batches' IDs.
        const warmStart = performance.now();
        const { results: warm } = await call('remote_bash', { commands: parallelCommands });
        const elapsed = performance.now() - warmStart;
        const warmIds = warm.map(row => row.jobId);
        assert.equal(new Set([...jobIds, ...warmIds]).size, 6);
        assert.deepEqual(warm.map(r => [r.index, r.state, r.exitCode]),
          [[0, 'exited', 0], [1, 'exited', 1], [2, 'exited', 2]]);
        if (channels) {
          const lanes = ids => new Set(ids.map(id => framedStarts.get(id)));
          assert.deepEqual(lanes(warmIds), lanes(jobIds), 'second batch must reuse the three live helpers');
        }
        const starts = warm.map(row => BigInt(row.stdout.text.trim().split('\n')[0]));
        const skew = starts.reduce((a, b) => a > b ? a : b) - starts.reduce((a, b) => a < b ? a : b);
        console.log(host, 'second batch (ms):', Math.round(elapsed), 'start spread (ms):', Number(skew) / 1e6);
        assert.deepEqual((await call('remote_ack', { jobIds: warmIds })).acknowledged, warmIds);
        await hosts[host].close();
        hosts[host] = await connect(host);
        const denied = await other.call('remote_output', { binding: 'a', jobIds });
        assert.ok(denied.results.length === 3 && denied.results.every(r => r.code === 'TASK_SCOPE_MISMATCH'));
        const deniedWait = await other.call('remote_wait', { binding: 'a', jobIds });
        assert.deepEqual(deniedWait.results.map(r => r.code), jobIds.map(() => 'TASK_SCOPE_MISMATCH'));
        const waits = await call('remote_wait', { jobIds: [...jobIds].reverse(), waitTimeoutMs: 5000 });
        assert.deepEqual(waits.results.map(r => [r.jobId, r.task?.exitCode, r.timedOut]),
          [...results].reverse().map(r => [r.jobId, r.exitCode, false]));
        const pages = await call('remote_output', { jobIds: [...jobIds].reverse() });
        assert.deepEqual(pages.results.map(r => [r.jobId, r.exitCode, r.stdout.text]),
          [...results].reverse().map(r => [r.jobId, r.exitCode, r.stdout.text]));
        assert.deepEqual((await call('remote_ack', { jobIds })).acknowledged, jobIds);
        assert.deepEqual((await call('remote_pending')).tasks, []);
        console.log(host, '3 independent jobs, common overlap (ms):', Number(firstEnd - lastStart) / 1e6,
          channels ? '3 framed lanes' : 'one-shot', 'reconnect, scope, batch wait, reverse output, ack, pending=0');
        continue;
      }
      if (!interrupt) {
        assert.equal((await hosts[host].call('remote_bindings')).bindings.length, 2);
        const path = host + '.txt';
        const missing = await hosts[host].call('remote_read', { path }, true);
        console.log(host, 'ambiguous binding:', missing.code);
        await call('remote_write', { path, create: true, text: '前\n' });
        const first = await call('remote_read', { path });
        assert.equal(first.text, '前\n');
        await call('remote_edit', { path, readToken: first.readToken, edits: [{ oldText: '前', newText: '后' }] });
        assert.equal((await call('remote_read', { path })).text, '后\n');
        await call('remote_write', { binding: 'b', path, create: true, text: 'B' });
        assert.equal((await call('remote_read', { binding: 'b', path })).text, 'B');
        console.log(host, 'read, protected edit, binding selection OK');

        for (const batch of [1, 2, 3]) {
          const cold = batch === 1;
          // The first host has already consumed every task and transfer.
          if (cold && host === 'zcode') service('stop');
          if (cold) assert.equal(service('status').running, false);
          const receipt = await call('remote_bash', { intent: 'field check', command: command(batch), background: true });
          const { jobId } = receipt;
          assert.ok(jobId);
          assert.equal(receipt.observing, true, JSON.stringify(receipt));
          assert.equal(receipt.wake, host === 'zcode' ? 'if_granted_idle' : 'passive');
          assert.equal(receipt.nextAction, 'work_or_yield');
          if (cold) checkColdStart(host, 'remote_bash');
          if (batch === 1) {
            await hosts[host].close();
            hosts[host] = await connect(host);
          }
          assert.equal((await call('remote_pending')).tasks[0]?.jobId, jobId);
          assert.deepEqual((await other.call('remote_pending', { binding: 'a' })).tasks, []);
          const denied = await other.call('remote_status', { binding: 'a', jobId }, true);
          assert.equal(denied.code, 'TASK_SCOPE_MISMATCH');
          if (batch === 3) await call('remote_cancel', { jobId });
          let task;
          for (let i = 0; i < 30; i++) {
            task = (await call('remote_pending')).tasks.find(t => t.jobId === jobId);
            if (task?.state) break; // Only a ledger event adds state to the pending row.
            await sleep(500);
          }
          assert.equal(task?.state, batch === 3 ? 'cancelled' : 'exited', 'service event missing or unexpected');
          const output = await call('remote_output', { jobId });
          assert.equal(output.state, batch === 3 ? 'cancelled' : 'exited');
          if (batch !== 3) assert.equal(output.stdout.text, 'field-' + batch);
          assert.equal((await call('remote_ack', { jobId })).acknowledged, true);
          assert.deepEqual((await call('remote_pending')).tasks, []);
          console.log(host, 'batch', batch, output.state, 'event, scope, output, ack, pending=0');
        }
      }
      const bytes = randomBytes((interrupt ? 1024 : 128) * 1024 + 13);
      for (const direction of ['upload', 'download']) {
        const localPath = join(cwd, host + '-' + direction + '.bin');
        if (direction === 'upload') await writeFile(localPath, bytes);
        const tool = 'remote_' + direction;
        const cold = interrupt && host === 'codex' && direction === 'upload';
        if (cold) assert.equal(service('status').running, false);
        const { transferId } = await call(tool, { action: 'start', localPath, path: host + '.bin', create: true });
        assert.ok(transferId);
        if (cold) checkColdStart(host, tool);
        await hosts[host].close();
        hosts[host] = await connect(host);
        assert.equal((await call('remote_transfer_pending')).transfers[0]?.transferId, transferId);
        let row, resumed = false;
        for (let i = 0; i < 30; i++) {
          row = await call(tool, { action: 'status', transferId });
          if (interrupt && row.resumeRequired && !resumed) {
            await sleep(1500);
            await call(tool, { action: 'resume', transferId });
            resumed = true;
            console.log('Explicit resume after transport failure', row.confirmedOffset);
          }
          if (['completed', 'failed', 'interrupted', 'cancelled'].includes(row.state)) break;
          await sleep(500);
        }
        if (interrupt) assert.ok(dropped.has(transferId));
        assert.equal(row.state, 'completed', JSON.stringify(row));
        if (direction === 'download') assert.ok((await readFile(localPath)).equals(bytes));
        await call(tool, { action: 'ack', transferId });
        assert.deepEqual((await call('remote_transfer_pending')).transfers, []);
        console.log(host, direction, bytes.length, 'reconnect, completed, ack, pending=0');
      }
    }
  } finally {
    await Promise.all([...clients].map(client => client.close()));
    if (service('status').running) service('stop', '--force');
    assert.equal(service('status').running, false);
    for (const pid of pids) {
      for (let i = 0; i < 50; i++) {
        try { process.kill(pid, 0); }
        catch (error) { assert.equal(error.code, 'ESRCH'); break; }
        await sleep(100);
      }
      assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
    }
    console.log('MCP closed, private wait service offline; PIDs retired:', pids.size);
  }
}

assert.equal(process.platform, 'win32');
const root = await mkdtemp(join(tmpdir(), 'ssh-v19-'));
try {
  const pack = join(root, 'pack');
  console.log(run(process.execPath, ['scripts/package-offline.mjs', '--output', pack]));
  const owner = spawn('wsl.exe', [...wsl, '/usr/bin/python3', '-IB', '-c', python(guard)], { windowsHide: true });
  const done = once(owner, 'close');
  owner.stderr.pipe(process.stderr);
  const lines = createInterface({ input: owner.stdout });
  try {
    const [remote] = await Promise.race([once(lines, 'line'), done]);
    assert.match(remote, /^\/tmp\/ssh-v19-[a-z0-9_]+$/);
    lines.on('line', line => console.log(line));
    const server = await peer(pack, remote);
    try { await check(root, pack, remote, server.config); }
    finally { await server.close(); }
  } finally {
    owner.stdin.end();
    assert.equal((await done)[0], 0);
  }
} finally {
  await rm(root, { recursive: true, maxRetries: 5 });
  assert.ok(!existsSync(root));
  console.log('Windows temp root removed');
}
