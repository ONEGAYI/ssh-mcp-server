import { it } from 'node:test';
import assert from 'node:assert/strict';
import { assertPluginDirectory } from './fixtures/plugin-directory.mjs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

it('candidate registration keeps constraints and annotations in a 21-tool host-only directory', async t => {
  const { registerCandidatePluginTools } = await import('../build/core/plugin-candidate.js');
  const server = new McpServer({ name: 'candidate', version: 'test' });
  const client = new Client({ name: 'test', version: 'test' });
  const [left, right] = InMemoryTransport.createLinkedPair();
  const seen = [];
  const workspace = registerCandidatePluginTools(server, {
    host: 'codex',
    async resolveIdentity(name, extra) {
      seen.push([name, extra._meta?.callId]);
      throw Object.assign(new Error('No trusted call'), { code: 'CALL_UNTRUSTED' });
    },
  });
  t.after(async () => { await workspace.close(); await client.close(); await server.close(); });
  await server.connect(left);
  await client.connect(right);
  const { tools } = await client.listTools();
  assert.deepEqual(workspace.toolNames, new Set(tools.map(tool => tool.name)));
  assertPluginDirectory(tools, t, 'candidate');
  const call = (name, args = {}) => client.callTool({ name, arguments: args, _meta: { callId: 'call' } });
  assert.match((await call('remote_help')).content[0].text, /Codex/);
  for (const [name, args] of [['remote_bindings', {}], ['remote_service', { action: 'status' }],
    ['remote_setup', { action: 'list_connections' }], ['remote_workspace', {}]]) {
    const result = await call(name, args);
    assert.equal(result.isError, true);
    assert.equal(JSON.parse(result.content[0].text).code, 'CALL_UNTRUSTED');
    assert.deepEqual(seen.pop(), [name, 'call']);
  }
  assert.equal((await call('remote_ack', { jobId: 'a', jobIds: ['a'] })).isError, true);
  assert.equal((await call('remote_setup', { policy: { limits: { invalid: 1 } } })).isError, true);
  assert.deepEqual(seen, []);
});
