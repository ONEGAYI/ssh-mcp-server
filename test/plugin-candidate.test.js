import { it } from 'node:test';
import assert from 'node:assert/strict';
import { assertPluginDirectory } from './fixtures/plugin-directory.mjs';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv';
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
  const ajv = new AjvJsonSchemaValidator();
  const valid = (name, input) => ajv.getValidator(tools.find(t => t.name === name).inputSchema)(input).valid;
  const job = { intent: 'inspect', command: 'pwd' };
  for (const args of [{}, { command: 'pwd' }, { intent: 'x' }, { commands: [job], command: 'pwd' },
    { commands: [job], intent: 'inspect' }, { commands: [job], ...job }]) {
    assert.equal(valid('remote_bash', args), false, 'published bash: ' + JSON.stringify(args));
  }
  for (const args of [job, { commands: [job], background: true }]) assert.ok(valid('remote_bash', args));
  for (const args of [{}, { jobId: 'a', jobIds: ['b'] }, { jobIds: ['a', 'a'] },
    ...['stdoutOffset', 'stderrOffset', 'tail', 'maxBytes'].map(k => ({ jobIds: ['a'], [k]: k === 'tail' ? false : 1 }))]) {
    assert.equal(valid('remote_output', args), false, 'published output: ' + JSON.stringify(args));
  }
  for (const args of [{}, { jobId: 'a', jobIds: ['b'] }, { jobIds: ['a','a'] }, { jobIds: ['../a'] }]) {
    assert.equal(valid('remote_wait', args), false);
  }
  assert.ok(valid('remote_wait', { jobIds: ['a','b'], waitTimeoutMs: 10000 }));
  for (const args of [{ jobId: 'a', tail: true }, { jobIds: ['a', 'b'], format: 'base64' }]) assert.ok(valid('remote_output', args));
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
  // Verify the SDK's published schema survives compaction, including runtime refinements.
  const item = { intent: 'workspace', command: 'pwd' };
  for (const [name, args] of [['remote_bash', item], ['remote_bash', { commands: [item] }],
    ['remote_output', { jobId: 'a' }], ['remote_output', { jobIds: ['a', 'b'] }]]) {
    assert.equal(JSON.parse((await call(name, args)).content[0].text).code, 'CALL_UNTRUSTED');
    assert.deepEqual(seen.pop(), [name, 'call']);
  }
  for (const args of [{}, { ...item, commands: [item] }, { commands: [{ ...item, binding: 'other' }] },
    { commands: [item], sessionId: 'forged' }, { commands: [item, { ...item, command: ' ' }] }]) {
    assert.equal((await call('remote_bash', args)).isError, true);
  }
  for (const args of [{}, { jobIds: ['a', 'a'] }, { jobId: 'a', jobIds: ['a'] },
    { jobIds: ['a'], tail: true }, { jobIds: ['a'], maxBytes: 16000 }]) {
    assert.equal((await call('remote_output', args)).isError, true);
  }
  assert.equal((await call('remote_ack', { jobId: 'a', jobIds: ['a'] })).isError, true);
  assert.equal((await call('remote_setup', { policy: { limits: { invalid: 1 } } })).isError, true);
  assert.deepEqual(seen, []);
});

it('binding selection alone does not opt an embedded toolset into the v5 response format', async () => {
  const { registerWorkspaceToolset } = await import('../build/core/workspace-tools.js');
  const { z } = await import('zod');
  const schemas = new Map();
  registerWorkspaceToolset({ registerTool(name, config) { schemas.set(name, config.inputSchema); } },
    { bindingSchema: z.string().optional() });
  assert.equal(schemas.get('remote_output').format, undefined);
  assert.equal(schemas.get('remote_workspace').verbose, undefined);
});

it('v5 projects wait and output on the MCP side without leaking presentation arguments into SSH', async () => {
  const { registerWorkspaceToolset } = await import('../build/core/workspace-tools.js');
  const { z } = await import('zod');
  const handlers = new Map();
  const calls = [];
  const origin = { host: 'codex', bindingKey: 'a'.repeat(64), environmentId: 'b'.repeat(64) };
  const jobId = 'task-1';
  const chunk = { data: 'aGkK', startOffset: 0, nextOffset: 3, hasMore: false, totalBytes: 3 };
  const runtime = {
    tasks: {
      record: async () => ({ sessionId: 'owner', origin }),
      rejection: async () => undefined,
      wait: async () => ({ task: { jobId, state: 'running' }, timedOut: true, stdoutOffset: 3, stderrOffset: 0 }),
    },
    remote: { async call(action, args) {
      calls.push({ action, args });
      return { jobId, state: 'running', terminal: false, stdout: chunk, stderr: { ...chunk, data: '', nextOffset: 0, totalBytes: 0 } };
    } },
  };
  registerWorkspaceToolset({ registerTool(name, config, handler) { handlers.set(name, handler); } }, {
    hostSession: true, bindingSchema: z.string().optional(),
    resolveSessionId: () => 'owner',
    resolveContext: async () => ({ runtime, origin, maintain() {} }),
  });
  async function call(name, args) {
    const reply = await handlers.get(name)(args, {});
    assert.ok(!reply.isError, reply.content[0].text);
    return JSON.parse(reply.content[0].text);
  }
  assert.ok((await call('remote_wait', { jobId })).nextAction);
  assert.equal((await call('remote_output', { jobId })).stdout.text, 'hi\n');
  assert.equal((await call('remote_output', { jobId, format: 'base64' })).stdout.data, 'aGkK');
  assert.deepEqual(calls, Array(2).fill({ action: 'output', args: { jobId } }));
});
