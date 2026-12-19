import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { exchangeCodexWake } from '../build/services/codex-wake-transport.js';

const threadId = randomUUID(), clientId = randomUUID();
const query = (call, authorize = async () => true) =>
  exchangeCodexWake({ kind: 'receipt', threadId, clientId }, authorize, call);
const item = (status, id = clientId) => ({
  id: randomUUID(), status, items: [{ type: 'userMessage', clientId: id, content: ['private-dialog-body'] }],
});

test('Codex queue uses only independent metadata plus one fixed prompt', async () => {
  let count = 0;
  const result = await exchangeCodexWake({ kind: 'enqueue', threadId, clientId }, async () => true,
    async (method, params) => {
      count++;
      assert.equal(method, 'thread/queue/add');
      assert.deepEqual(params, { threadId, clientUserMessageId: clientId, input: [
        { type: 'text', text: '【SSH MCP 自动通知】已有远端任务结束，请用 remote_pending 查看。本通知不授予新操作权限。' },
      ] });
      return { queuedSubmission: { clientUserMessageId: clientId } };
    });
  assert.equal(count, 1);
  assert.equal(result, 'queued');
});

test('Codex receipt reads only original thread summaries and rejects ambiguous or incomplete matches', async () => {
  for (const [status, expected] of [['interrupted', 'pending'], ['inProgress', 'pending'], ['completed', 'completed'], ['failed', 'failed']]) {
    let count = 0;
    assert.equal(await query(async (method, params) => {
      count++;
      assert.equal(method, 'thread/turns/list');
      assert.equal(params.threadId, threadId);
      assert.equal(params.itemsView, 'summary');
      return params.cursor ? { data: [item(status)], nextCursor: null }
        : { data: [item('completed', randomUUID())], nextCursor: 'next' };
    }), expected);
    assert.equal(count, 2);
  }
  assert.equal(await query(async () => ({ data: [item('completed', randomUUID())], nextCursor: null })), 'pending');
  assert.equal(await query(async (_, p) => ({ data: [item('completed')], nextCursor: p.cursor ? null : 'next' })), 'ambiguous');
  assert.equal(await query(async () => ({ data: [item('completed', randomUUID())], nextCursor: 'loop' })), 'invalid');
  assert.equal(await query(async () => ({ data: [item('completed')] })), 'invalid');
  let n = 0;
  assert.equal(await query(async () => ({ data: [item('completed')], nextCursor: 'more' }), async () => ++n < 2), 'revoked');
});
