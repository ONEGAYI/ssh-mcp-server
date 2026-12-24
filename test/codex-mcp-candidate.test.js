import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { buildCodexCandidate } from '../scripts/build-codex-plugin.mjs';

const read = async file => JSON.parse(await readFile(file, 'utf8'));
const modern = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28',
  'io.modelcontextprotocol/clientCapabilities': {} };

test('one installed-root Codex entry serves static tools in either era and fails closed without identity',
  { timeout: 30000 }, async t => {
    const root = await mkdtemp(join(tmpdir(), 'codex candidate '));
    t.after(() => rm(root, { recursive: true, force: true }));
    const plugin = join(root, 'plugin');
    await buildCodexCandidate(plugin);
    const manifest = await read(join(plugin, '.codex-plugin', 'plugin.json'));
    assert.equal(manifest.name, 'ssh-mcp-server');
    const { mcpServers } = await read(join(plugin, manifest.mcpServers));
    assert.deepEqual(Object.keys(mcpServers), ['ssh-mcp-workspace']);
    const config = mcpServers['ssh-mcp-workspace'];
    assert.deepEqual(config, { command: 'node', args: ['build/core/codex-server.js'], cwd: '.', env_vars: ['CODEX_HOME'] });
    for (const legacy of [false, true]) {
      const wire = new StdioClientTransport({ command: process.execPath, args: config.args, cwd: plugin,
        env: { HOME: root, USERPROFILE: root, CODEX_HOME: root }, stderr: 'pipe' });
      let seq = 0;
      const call = (method, args = {}) => new Promise((resolve, reject) => {
        const id = ++seq;
        wire.onmessage = response => {
          if (response.id !== id) return reject(new Error('Unmatched response ID'));
          if (response.error) return reject(new Error(response.error.message));
          resolve(response.result);
        };
        wire.onerror = reject;
        wire.onclose = () => reject(new Error('Premature close'));
        wire.send({ jsonrpc: '2.0', id, method, params: { ...args, ...(!legacy && { _meta: modern }) } }).catch(reject);
      });
      try {
        await wire.start();
        if (legacy) {
          const init = await call('initialize', { protocolVersion: '2025-11-25',
            clientInfo: { name: 'legacy', version: '1' }, capabilities: {} });
          assert.equal(init.protocolVersion, '2025-11-25');
          assert.match(init.instructions, /no connection sharing/);
          await wire.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
        } else {
          const discovery = await call('server/discover');
          assert.deepEqual(discovery.supportedVersions, ['2026-07-28']);
        }
        const { tools } = await call('tools/list');
        assert.equal(new Set(tools.map(tool => tool.name)).size, 21);
        assert.equal(tools.length, 21);
        assert.ok(Buffer.byteLength(JSON.stringify(tools)) <= 20480);
        assert.ok(tools.every(tool => !tool.inputSchema.properties?.sessionId));
        assert.ok(!JSON.stringify(tools).includes(JSON.stringify(root).slice(1, -1)));
        const invoke = name => call('tools/call', { name, arguments: {} });
        const help = await invoke('remote_help');
        assert.match(help.content[0].text, /Codex/);
        assert.match((await invoke('remote_setup')).content[0].text, /needs_input/);
        assert.equal((await invoke('remote_bindings')).isError, true);
        assert.equal((await call('tools/call', { name: 'remote_setup', arguments: { action: 'inspect_global' } })).isError, true);
        assert.equal((await call('tools/call', { name: 'remote_service', arguments: { action: 'status' } })).isError, true);
      } finally {
        await wire.close();
      }
    }
  });
