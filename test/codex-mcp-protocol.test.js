import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as tick } from 'node:timers/promises';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { CodexMcpTransport } from '../build/services/codex-mcp-transport.js';

const version = '2026-07-28';
const protocol = 'io.modelcontextprotocol/protocolVersion';
const capabilities = 'io.modelcontextprotocol/clientCapabilities';
const metadata = { [protocol]: version, [capabilities]: {} };
const serverInfo = { name: 'ssh-mcp-workspace', version: 'test' };

async function setup(t, handler, authorize) {
  const server = new McpServer(serverInfo);
  server.registerTool('echo', { inputSchema: { value: z.string() } }, handler ?? (() => ({ content: [] })));
  const [client, wire] = InMemoryTransport.createLinkedPair();
  const output = [];
  client.onmessage = message => output.push(message);
  await client.start();
  await server.connect(new CodexMcpTransport(wire, serverInfo, new Set(['echo']), authorize));
  t.after(() => server.close());
  const send = (id, method, params = {}) => client.send({
    jsonrpc: '2.0', id, method, params: { _meta: metadata, ...params },
  });
  return { output, send, client };
}

test('a cancelled claim cannot dispatch late or answer a reused request ID', async t => {
  const pending = [];
  const calls = [];
  const { send, client, output } = await setup(t, input => {
    calls.push(input.value);
    return { content: [] };
  }, (_, forward) => new Promise(resolve => pending.push(() => { forward(); resolve(); })));
  await send(0, 'tools/call', { name: 'echo', arguments: { value: 'old' } });
  await client.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 0 } });
  await send(0, 'tools/call', { name: 'echo', arguments: { value: 'current' } });
  await tick();
  assert.equal(pending.length, 2);
  for (const complete of pending) complete();
  await tick();
  assert.deepEqual(calls, ['current']);
  assert.deepEqual(output.map(m => m.id), [0]);
});

test('modern discovery is optional; version and capabilities are checked on every request', async t => {
  const { send, output } = await setup(t);
  await send(0, 'tools/list');
  await tick();
  assert.equal(output[0].result.resultType, 'complete');
  assert.equal(output[0].result.tools[0].name, 'echo');
  await send('d', 'server/discover');
  await send(1, 'tools/list', { _meta: { ...metadata, [protocol]: '2099-01-01' } });
  await send(2, 'tools/list', { _meta: { [protocol]: version } });
  await send(3, 'tools/list', { _meta: { [capabilities]: {} } });
  await send(4, 'tools/call', {});
  await send(5, 'tools/call', { name: 'unknown' });
  await send(6, 'tools/call', { name: 'echo', arguments: {} });
  await send(7, 'not/a/method');
  await send(8, 'tools/call', { name: 'echo', arguments: [] });
  await send(9, 'tools/list', { cursor: 123 });
  await tick();
  const messages = new Map(output.map(m => [m.id, m]));
  assert.equal(messages.size, 11);
  const discovery = messages.get('d').result;
  assert.equal(discovery.resultType, 'complete');
  for (const result of [discovery, messages.get(0).result]) {
    assert.equal(result.ttlMs, 0);
    assert.equal(result.cacheScope, 'public');
  }
  assert.deepEqual(discovery.supportedVersions, [version]);
  assert.deepEqual(discovery.capabilities, { tools: {} });
  assert.deepEqual(discovery._meta['io.modelcontextprotocol/serverInfo'], serverInfo);
  assert.equal(messages.get(1).error.code, -32022);
  assert.deepEqual(messages.get(1).error.data, { supported: [version], requested: '2099-01-01' });
  for (const id of [2, 3, 4, 5, 8, 9]) assert.equal(messages.get(id).error.code, -32602, 'request ' + id);
  assert.equal(messages.get(6).result.isError, true);
  assert.equal(messages.get(6).result.resultType, 'complete');
  assert.equal(messages.get(6).result.ttlMs, undefined);
  assert.equal(messages.get(7).error.code, -32601);
});

test('same numeric and string ID stay distinct; cancellation aborts only the selected SDK call', async t => {
  const calls = [];
  const { send, client, output } = await setup(t, ({ value }, { signal, _meta }) =>
    new Promise(resolve => calls.push({ signal, thread: _meta.threadId,
      finish: () => resolve({ content: [{ type: 'text', text: value }] }) })));
  for (const [id, value] of [[0, 'A'], ['0', 'B'], [2, 'C']]) {
    await send(id, 'tools/call', { _meta: { ...metadata, threadId: value }, name: 'echo', arguments: { value } });
  }
  await tick();
  assert.deepEqual(calls.map(c => c.thread), ['A', 'B', 'C']);
  await client.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 0 } });
  await tick();
  assert.deepEqual(calls.map(c => c.signal.aborted), [true, false, false]);
  calls[2].finish();
  calls[0].finish();
  calls[1].finish();
  await tick();
  assert.deepEqual(output.map(m => [m.id, m.result.content[0].text, m.result.resultType]),
    [[2, 'C', 'complete'], ['0', 'B', 'complete']]);
});

test('legacy initialize explicitly negotiates the SDK revision, not modern sharing', async t => {
  const { client, output } = await setup(t);
  await client.send({ jsonrpc: '2.0', id: 'init', method: 'initialize',
    params: { protocolVersion: version, capabilities: {}, clientInfo: { name: 'legacy', version: '1' } } });
  await tick();
  assert.equal(output[0].result.protocolVersion, '2025-11-25');
  assert.match(output[0].result.instructions, /sharing/i);
  await client.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  await client.send({ jsonrpc: '2.0', id: 0, method: 'tools/list' });
  await tick();
  assert.equal(output[1].result.tools[0].name, 'echo');
  assert.equal(output[1].result.resultType, undefined);
});
