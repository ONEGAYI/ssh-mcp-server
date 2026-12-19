import { it } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

// Compare to frozen v4 wire schemas, not to the candidate's own validators.
const baseline = JSON.parse(await readFile(new URL('./fixtures/registration-v4.json', import.meta.url), 'utf8'));
function constraints(schema) {
  return JSON.parse(JSON.stringify(schema, (key, value) => key === 'description' ? undefined : value));
}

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
  assert.equal(tools.length, 21);
  assert.deepEqual(workspace.toolNames, new Set(tools.map(tool => tool.name)));
  const bytes = Buffer.byteLength(JSON.stringify(tools));
  t.diagnostic(`candidate: ${bytes} UTF-8 bytes`);
  assert.ok(bytes <= 20 * 1024);
  for (const previous of [...baseline.setup, ...baseline.plugin]) {
    const tool = tools.find(entry => entry.name === previous.name);
    assert.deepEqual(tool.annotations, previous.annotations);
    const expected = constraints(previous.inputSchema);
    if (previous.name === 'remote_setup') {
      expected.properties.action.enum.push('migrate_codex');
      expected.properties.migration = { type: 'string', enum: ['apply', 'rollback'] };
    }
    delete expected.properties.sessionId;
    expected.additionalProperties = false;
    assert.deepEqual(constraints(tool.inputSchema), expected, previous.name);
  }
  const setup = tools.find(tool => tool.name === 'remote_setup');
  assert.match(setup.inputSchema.properties.privateKey.description, /never key contents/);
  assert.match(setup.inputSchema.properties.directoryScope.description, /explicit consent/);
  assert.match(setup.inputSchema.properties.sessionStart.description, /0 removes the byte limit/);
  assert.match(setup.description, /remove.*explicit/);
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
