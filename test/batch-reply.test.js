import assert from 'node:assert/strict';
import { it } from 'node:test';
import { batchReply } from '../build/core/batch-reply.js';

function read(reply) {
  const text = reply.content[0].text;
  assert.ok(Buffer.byteLength(text) <= 48 * 1024);
  return JSON.parse(text);
}

it('batch receipts keep the text path for ordinary output, even with partial failures', () => {
  const payload = { binding: 'dev', results: [
    { index: 0, jobId: 'a', state: 'exited', exitCode: 1, stdout: { text: '输出' } },
    { index: 1, jobId: 'b', code: 'START_UNCONFIRMED', nextAction: 'check_status' },
  ] };
  assert.deepEqual(read(batchReply(payload)), payload);
});

it('escaped batch pages fit the wire budget without losing bytes, independent cursors or outcomes', () => {
  const text = '"\n'.repeat(2048);
  const results = Array.from({ length: 4 }, (_, index) => ({
    index, jobId: 'task-' + index, state: 'exited', exitCode: index,
    stdout: { text, hasMore: true, nextOffset: 4096 },
    stderr: { text, hasMore: false, startOffset: 0, nextOffset: 4096, totalBytes: 4096 },
  }));
  const reply = read(batchReply({ results }));
  assert.equal(reply.results.length, 4);
  for (const [index, row] of reply.results.entries()) {
    assert.equal(row.exitCode, index);
    assert.equal(row.jobId, 'task-' + index);
    for (const stream of [row.stdout, row.stderr]) {
      assert.equal(stream.text ?? Buffer.from(stream.data, 'base64').toString(), text);
      assert.equal(stream.nextOffset, 4096);
    }
    assert.equal(row.stdout.hasMore, true);
    assert.equal(row.stderr.hasMore, false);
    assert.equal(row.stderr.totalBytes, 4096);
  }
});

it('a large error alongside full binary streams leaves a usable cursor for deferred bytes', () => {
  const data = Buffer.alloc(4096).toString('base64');
  const page = { data, startOffset: 0, nextOffset: 4096, totalBytes: 4096, hasMore: false };
  const error = { index: 0, jobId: 'a', code: 'START_REJECTED', message: '错'.repeat(7000) };
  const rows = [1, 2, 3].map(index => ({ index, jobId: String(index), stdout: page, stderr: page }));
  const { results } = read(batchReply({ results: [error, ...rows] }));
  assert.deepEqual(results[0], error);
  for (const row of results.slice(1)) {
    for (const stream of [row.stdout, row.stderr]) {
      if (stream.data !== undefined) assert.deepEqual(stream, page);
      else assert.deepEqual(stream, { startOffset: 0, nextOffset: 0, totalBytes: 4096, hasMore: true });
    }
  }
});
