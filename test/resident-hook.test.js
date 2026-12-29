import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';
import { createConnection, createServer } from 'node:net';
import { buildCodexCandidate } from '../scripts/build-codex-plugin.mjs';
import { buildZcodePlugin } from '../scripts/build-zcode-plugin.mjs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
const optedIn = process.platform === 'win32' && process.env.SSH_MCP_NATIVE_HOOK === '1';

test('latency probe honors each manifest hook rather than substituting the legacy Node command', async () => {
  const { hookCommand } = await import('../scripts/probes/v5-latency.mjs');
  const plugin = join('root', 'with space'), node = join('bin', 'node.exe');
  for (const host of ['codex', 'zcode']) {
    const relay = host === 'codex'
      ? { type: 'command', command: '"${PLUGIN_ROOT}/build/cli/hook-windows.exe" codex' }
      : { type: 'process', command: '${ZCODE_PLUGIN_ROOT}/build/cli/hook-windows.exe', args: ['zcode'] };
    const old = host === 'codex'
      ? { type: 'command', command: 'node "${PLUGIN_ROOT}/build/cli/codex-pretool.js"' }
      : { type: 'process', command: 'node', args: ['${ZCODE_PLUGIN_ROOT}/hooks/entry.mjs', 'pre-tool-use'] };
    assert.deepEqual(hookCommand(node, plugin, host, relay), [join(plugin, 'build/cli/hook-windows.exe'), [host]]);
    assert.equal(hookCommand(node, plugin, host, old)[0], node);
    assert.throws(() => hookCommand(node, plugin, host, { ...relay, command: 'other' }), /BAD_HOOK/);
  }
});

test('diagnostic route is bounded, unambiguous and contains no raw hook payload', async () => {
  const { hookRoute } = await import('../scripts/probes/v5-latency.mjs');
  assert.equal(hookRoute('HOOK_PATH resident\n'), 'resident');
  assert.equal(hookRoute('HOOK_PATH cold\nwarning text\n'), 'cold');
  assert.throws(() => hookRoute('HOOK_PATH resident\nHOOK_PATH cold\n'), /BAD_HOOK_ROUTE/);
  assert.throws(() => hookRoute('HOOK_PATH unconfirmed\n'), /BAD_HOOK_ROUTE/);
});

test('native launcher uses the pinned MCP, never grants unpaired ownership, and reverts before dispatch only', {
  skip: !optedIn,
}, async t => {
  const { ensureWaitService, stopWaitService } = await import('../build/services/wait-service-admin.js');
  const { hookCommand } = await import('../scripts/probes/v5-latency.mjs');
  const root = await mkdtemp(join(tmpdir(), '常驻 热钩子 '));
  const cwd = join(root, 'project'), other = join(root, 'other');
  await mkdir(cwd); await mkdir(other);
  const stateDir = join(root, 'service');
  const env = { SystemRoot: process.env.SystemRoot, PATH: dirname(process.execPath), HOME: root, USERPROFILE: root,
    CODEX_HOME: root, TEMP: root, TMP: root, SSH_MCP_SERVICE_STATE_DIR: stateDir, SSH_MCP_PERF_TRACE: '1' };
  t.after(async () => {
    await stopWaitService({ stateDir, force: true });
    await rm(root, { recursive: true, force: true, maxRetries: 4 });
  });
  await ensureWaitService({ stateDir, env });
  for (const host of ['codex', 'zcode']) {
    const plugin = join(root, host), codex = host === 'codex';
    await (codex ? buildCodexCandidate : buildZcodePlugin)(plugin);
    const { hooks } = JSON.parse(await readFile(join(plugin, 'hooks/hooks.json'), 'utf8'));
    const [exe, args] = hookCommand(process.execPath, plugin, host, hooks.PreToolUse[0].hooks[0]);
    assert.match(exe, /hook-windows\.exe$/);
    // The bundled launcher's parent creation FILETIME must match the
    // established registry identity exactly (including the low ticks).
    const { queryProcessStartTime } = await import('../build/services/wait-service-common.js');
    const { stdout: ticks } = await promisify(execFile)(exe, ['parent-start'], { cwd, env, timeout: 2000, windowsHide: true });
    assert.match(ticks, /^[0-9]+$/);
    assert.equal('win:' + ticks, await queryProcessStartTime(process.pid));
    assert.match(await readFile(join(plugin, 'THIRD_PARTY_NOTICES.txt'), 'utf8'), /The Go Authors/);
    const client = new Client({ name: 'test', version: '1' });
    const wire = new StdioClientTransport({ command: process.execPath, args: [codex ? 'build/core/codex-server.js' : 'build/core/plugin-zcode.js'], cwd: plugin, env });
    await client.connect(wire);
    const meta = (id, path) => codex
      ? { threadId: 'thread', callId: id, 'x-codex-turn-metadata': { turn_id: 'turn' } }
      : { session_id: 'thread', workspace_path: path, 'com.zcode/request-context': { session_id: 'thread', workspace_path: path } };
    const call = async (id, name = 'remote_bash', path = cwd) => {
      const reply = await client.callTool({ name, arguments: name === 'remote_bash' ? { intent: 'test', command: 'true' } : {}, _meta: meta(id, path) });
      return JSON.parse(reply.content[0].text);
    };
    const raw = (id, path = cwd) => ({ session_id: 'thread', tool_use_id: id, turn_id: 'turn', hook_event_name: 'PreToolUse', cwd: path,
      tool_name: (codex ? 'mcp__ssh_mcp_workspace__' : 'mcp__plugin_ssh-mcp-server_ssh-mcp-workspace__') + 'remote_bash',
      tool_input: { intent: 'do-not-store-intent', command: 'do-not-store-command', env: { name: 'do-not-store-secret' } } });
    const batch = { commands: [{ intent: '测'.repeat(500), command: 'do-not-store-command' },
      { intent: 'do-not-store-intent', command: 'true' }], env: { name: 'do-not-store-secret' } };
    const invoke = async (id, path = cwd, override = {}, tool_input = raw(id).tool_input) => {
      const child = promisify(execFile)(exe, args, { cwd, env: { ...env, ...override }, timeout: 5000, windowsHide: true });
      child.child.stdin.end(JSON.stringify({ ...raw(id, path), tool_input }));
      const { stdout, stderr } = await child;
      assert.deepEqual(JSON.parse(stdout), {});
      assert.doesNotMatch(stderr, /do-not-store|thread|project/);
      return stderr;
    };
    try {
      assert.match(await invoke('first'), /HOOK_PATH cold/);
      const first = await call('first');
      assert.notEqual(first.code, 'CODEX_HOOK_REQUIRED');
      // This fixture deliberately fails discovery without an SSH round trip.
      // Wait for lease publication, not for another command to warm the hook.
      const { waitUntil } = await import('./fixtures/wait-service-observation.mjs');
      await waitUntil(async () => {
        const base = (await readdir(root)).find(p => p.startsWith('.ssh-mcp-hook-v1-'));
        if (!base) return false;
        const entry = (await readdir(join(root, base))).find(p => p.startsWith(host + '-'));
        if (!entry) return false;
        try { return JSON.parse(await readFile(join(root, base, entry, 'lease.json'), 'utf8')).host === host; }
        catch { return false; }
      });
      assert.match(await invoke('next'), /HOOK_PATH resident/);
      const reply = await call('next');
      assert.equal(reply.code, first.code);
      const sub = join(cwd, 'work');
      await mkdir(sub, { recursive: true });
      assert.match(await invoke('after-cd', sub), /HOOK_PATH resident/);
      assert.equal((await call('after-cd', 'remote_bash', sub)).code, first.code);
      assert.match(await invoke('batch', cwd, {}, batch), /HOOK_PATH resident/);
      // Claim by host call ID: the hook pairs once, not per command.
      assert.equal((await call('batch')).code, first.code);
      if (codex) assert.equal((await call('batch')).code, 'CODEX_CALL_SPENT');
      for (const [index, invalid] of [
        { ...batch, intent: 'mixed' }, { commands: [] }, { commands: Array(5).fill(batch.commands[0]) },
        { commands: [...batch.commands, { ...batch.commands[1], cwd: '.' }] },
        { commands: [...batch.commands, { intent: 'check', command: ' ' }] },
      ].entries()) assert.match(await invoke('invalid-' + index, cwd, {}, invalid), /HOOK_PATH cold/);
      if (codex) {
        assert.equal((await call('next')).code, 'CODEX_CALL_SPENT');
        // Codex counts decoded characters, not UTF-8 bytes. A large non-ASCII
        // write must still reach the original Node registration path.
        const write = { ...raw('large'), tool_name: 'mcp__ssh_mcp_workspace__remote_write',
          tool_input: { text: '中'.repeat(3_000_000) } };
        const large = promisify(execFile)(exe, args, { cwd, env, timeout: 5000, windowsHide: true });
        large.child.stdin.on('error', () => {});
        large.child.stdin.end(JSON.stringify(write));
        const receipt = await large;
        assert.match(receipt.stderr, /HOOK_PATH cold/);
        assert.deepEqual(JSON.parse(receipt.stdout), {});
        assert.equal((await call('large')).code, 'CODEX_IDENTITY_CONFLICT', 'paired to write, not bash');
        const both = await Promise.all([invoke('duplicate'), invoke('duplicate')]);
        assert.ok(both.every(x => /HOOK_PATH resident/.test(x)));
        assert.equal((await call('duplicate')).code, 'CODEX_CALL_SPENT');
        await invoke('different');
        assert.equal((await call('different', 'remote_bindings')).code, 'CODEX_IDENTITY_CONFLICT');
        assert.equal((await call('different')).code, 'CODEX_CALL_SPENT');
        assert.match(await invoke('wrong-root', other), /HOOK_PATH cold/);
        assert.equal((await call('wrong-root')).code, 'CODEX_WORKSPACE_CONFLICT');
        const scope = (await readdir(root)).find(p => p.startsWith('ssh-mcp-pretool-v1-'));
        assert.doesNotMatch(await readFile(join(root, scope, 'calls.json'), 'utf8'), /do-not-store/);
        const foreign = join(root, 'other-home');
        await mkdir(foreign);
        assert.match(await invoke('foreign', cwd, { CODEX_HOME: foreign }), /HOOK_PATH cold/);
        assert.equal((await call('foreign')).code, 'CODEX_HOOK_REQUIRED');
      }
      assert.match(await invoke('other-service', cwd, { SSH_MCP_SERVICE_STATE_DIR: join(root, 'unrelated') }), /HOOK_PATH cold/);
      const base = (await readdir(root)).find(p => p.startsWith('.ssh-mcp-hook-v1-'));
      const dir = join(root, base);
      const entry = (await readdir(dir)).find(p => p.startsWith(host + '-'));
      const path = join(dir, entry, 'lease.json');
      const original = await readFile(path, 'utf8');
      const lease = JSON.parse(original);
      // Capture the actual authenticated frame. An explicit decline before
      // registration permits exactly one fallback to Node.
      const pipe = '\\\\.\\pipe\\ssh-mcp-hook-' + randomUUID();
      let frame = '';
      const decline = createServer(peer => {
        peer.write(Buffer.alloc(32));
        peer.setEncoding('utf8').on('data', chunk => {
          frame += chunk;
          if (frame.endsWith('\n')) peer.end('0');
        });
      });
      decline.listen(pipe);
      await once(decline, 'listening');
      try {
        await writeFile(path, JSON.stringify({ ...lease, endpoint: pipe, pid: process.pid }));
        assert.match(await invoke('decline', cwd, {}, batch), /HOOK_PATH cold/);
        const { session_id, hook_event_name, tool_name, tool_use_id, turn_id } = raw('decline');
        assert.deepEqual(JSON.parse(frame.slice(65)), {
          session_id, hook_event_name, tool_name, cwd, ...(codex && { tool_use_id, turn_id }),
        });
        assert.equal((await call('decline')).code, first.code);
      } finally {
        decline.close();
        await writeFile(path, original);
      }
      if (codex) {
        for (const sent of [false, true]) {
          const endpoint = '\\\\.\\pipe\\ssh-mcp-hook-' + randomUUID();
          let peer;
          const stalled = createServer(socket => {
            peer = socket;
            socket.on('error', () => {});
            if (sent) socket.write(Buffer.alloc(32));
          });
          stalled.listen(endpoint);
          await once(stalled, 'listening');
          try {
            await writeFile(path, JSON.stringify({ ...lease, endpoint, pid: process.pid }));
            const id = 'stall-' + sent;
            assert.match(await invoke(id), sent ? /HOOK_PATH unconfirmed/ : /HOOK_PATH cold/);
            assert.ok(peer);
            assert.equal((await call(id)).code, sent ? 'CODEX_HOOK_REQUIRED' : first.code);
          } finally {
            peer?.destroy();
            stalled.close();
            await writeFile(path, original);
          }
        }
      }
      await writeFile(path, JSON.stringify({ ...lease, version: 'different' }));
      assert.match(await invoke('version'), /HOOK_PATH cold/);
      await writeFile(path, JSON.stringify({ ...lease, key: '00'.repeat(32) }));
      assert.match(await invoke('wrong-key'), /HOOK_PATH unconfirmed/);
      if (codex) assert.equal((await call('wrong-key')).code, 'CODEX_HOOK_REQUIRED');
      await writeFile(path, original);
      assert.match(await invoke('valid-after-fallback'), /HOOK_PATH resident/);
      assert.equal(await invoke('quiet', cwd, { SSH_MCP_PERF_TRACE: '0' }), '');
      const socket = createConnection(lease.endpoint);
      socket.on('error', () => {});
      await once(socket, 'data');
      const { tool_input, ...identity } = raw('spoof');
      socket.end('0'.repeat(64) + ' ' + JSON.stringify(identity) + '\n');
      await once(socket, 'close').catch(() => {});
      if (codex) assert.equal((await call('spoof')).code, 'CODEX_HOOK_REQUIRED');
    } finally { await client.close(); }
    assert.match(await invoke('stopped'), /HOOK_PATH cold/);
    const base = (await readdir(root)).find(p => p.startsWith('.ssh-mcp-hook-v1-'));
    assert.deepEqual((await readdir(join(root, base))).filter(p => p.startsWith(host + '-')), []);
  }
});
