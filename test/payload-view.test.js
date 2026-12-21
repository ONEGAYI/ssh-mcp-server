import assert from 'node:assert/strict';
import test from 'node:test';
import { payloadView } from '../build/core/payload-view.js';

const jobId = 'bc081470-1054-4e72-ae30-f5acf8c0b6bf';
const empty = { data: '', startOffset: 0, nextOffset: 0, totalBytes: 0, hasMore: false };

test('output exposes UTF-8 without a second copy or invented exit code; counts bytes, not characters', () => {
  const stdout = { data: '5LitCg==', startOffset: 0, nextOffset: 4, totalBytes: 4, hasMore: false };
  const raw = { jobId, state: 'exited', terminal: true, stdout, stderr: empty };
  const result = payloadView('remote_output', raw, {});
  assert.deepEqual(result, { jobId, state: 'exited', terminal: true,
    stdout: { text: '中\n', startOffset: 0, nextOffset: 4, totalBytes: 4, hasMore: false } });
  assert.ok(Buffer.byteLength(JSON.stringify(result)) - Buffer.byteLength('中\n') <= 200);
  assert.deepEqual(payloadView('remote_output', raw, { format: 'base64' }), raw);
  assert.equal(stdout.data, '5LitCg==');
});

test('escaped log text must fit the 64 KiB wire budget without losing either stream', () => {
  const bytes = Buffer.from('\x1b[0m'.repeat(4000));
  const chunk = { ...empty, data: bytes.toString('base64'), nextOffset: bytes.length, totalBytes: bytes.length };
  const output = payloadView('remote_output', { jobId, state: 'running', stdout: chunk, stderr: chunk }, {});
  assert.ok(Buffer.byteLength(JSON.stringify(output)) <= 65536);
  for (const stream of [output.stdout, output.stderr]) {
    assert.deepEqual(stream.text == null ? Buffer.from(stream.data, 'base64') : Buffer.from(stream.text), bytes);
    assert.equal(stream.nextOffset, bytes.length);
  }
});

test('output keeps each raw binary, invalid or split UTF-8 page intact, including tail and EOF cursors', () => {
  const stderr = { data: '77u/eA==', startOffset: 3, nextOffset: 7, totalBytes: 7, hasMore: false };
  for (const [data, startOffset, nextOffset, totalBytes] of [
    ['5Lg=', 0, 2, 3], // first two bytes of 中
    ['rQ==', 2, 3, 3], // tail starting inside 中
    ['AP8=', 4, 6, 6], ['YQBi', 0, 3, 3], ['not base64!', 0, 8, 8],
  ]) {
    const stdout = { data, startOffset, nextOffset, totalBytes, hasMore: nextOffset < totalBytes };
    const raw = { jobId, state: 'running', terminal: false, stdout, stderr, outputTruncated: true };
    assert.deepEqual(payloadView('remote_output', raw, { format: 'auto', tail: !stdout.hasMore }),
      { ...raw, stderr: { text: '\uFEFFx', startOffset: 3, nextOffset: 7, totalBytes: 7, hasMore: false } });
  }
  const eof = { ...empty, startOffset: 7, nextOffset: 7, totalBytes: 7 };
  assert.equal(payloadView('remote_output', { jobId, stderr: eof }, {}).stderr.nextOffset, 7);
});

test('read removes ordinary formatting metadata, not credentials, byte and line ranges or pagination', () => {
  const delivered = { path: '/r/f', text: 'a\n', version: 'm1', size: 5, readToken: 't', complete: false,
    startOffset: 0, endOffset: 2, nextOffset: 2, truncated: true, lineStart: 1, lineEnd: 1, lineEndComplete: true };
  const read = { ...delivered, bom: false, encoding: 'utf8', newline: 'LF' };
  assert.deepEqual(payloadView('remote_read', read, {}), delivered);
  const unusual = { ...delivered, bom: true, newline: 'mixed', lineEndComplete: false };
  assert.deepEqual(payloadView('remote_read', unusual, {}), unusual);
  const metadata = { path: '/r/f', exists: false, version: null, size: null, bom: null };
  const binary = { data: 'AA==', encoding: 'base64', startOffset: 0, endOffset: 1, nextOffset: null, truncated: false };
  assert.deepEqual(payloadView('remote_read', metadata, { metadataOnly: true }), metadata);
  assert.deepEqual(payloadView('remote_read', binary, { encoding: 'base64' }), binary);
});

test('edit preserves exact ranges for simple, scoped, rebased and committed-but-reread receipts', () => {
  const fields = { path: '/r/f', written: true, bytesWritten: 1, beforeVersion: 'm1', version: 'm2',
    editsApplied: 1, readToken: 't', complete: true, concurrentReplayAvailable: true, rereadRequired: false, rebased: false };
  const item = { scope: 'file', replacementsApplied: 1, ranges: [[0, 1]], rangesTruncated: false };
  const basic = { ...fields, editResults: [item] };
  assert.deepEqual(payloadView('remote_edit', basic, {}), basic);
  for (const patch of [
    { editResults: [{ ...item, scope: 'readRanges' }] }, { editResults: [{ ...item, rangesTruncated: true }] },
    { editsApplied: 2, editResults: [item, item] }, { rebased: true },
    { rereadRequired: true, readToken: null, readTokenError: 'READ_RECORD_UNAVAILABLE', message: 'Read again' },
  ]) {
    const receipt = { ...basic, ...patch };
    assert.deepEqual(payloadView('remote_edit', receipt, {}), receipt);
  }
  const conflict = { code: 'FILE_CONFLICT', message: 'Read again' };
  assert.deepEqual(payloadView('remote_write', conflict, {}), conflict);
});

test('discovery hides routine counters and repeated flags, retaining skipped files, partial pages and snippet cuts', () => {
  const match = { path: 'p', line: 1, text: 'ok' };
  const cut = { ...match, line: 2, lineTruncated: true };
  const page = { matches: [{ ...match, lineTruncated: false }, cut], truncated: false, engine: 'python-literal',
    nextCursor: null, scannedFiles: 2, bytesScanned: 345, skippedFiles: 0, skippedDetail: { binary: 0, encoding: 0, io: 0 },
    fallbackFiles: 0, ignores: ['.git'], gitignoreSupported: true, respectGitignore: false };
  assert.deepEqual(payloadView('remote_search', page, {}), { matches: [match, cut], respectGitignore: false });
  const partial = { ...page, truncated: true, reason: 'SCAN_TIME_LIMIT', nextCursor: 'continue', fallbackFiles: 1,
    skippedFiles: 2, skippedDetail: { binary: 1, io: 1 }, gitignoreSupported: false };
  const shown = payloadView('remote_search', partial, {});
  for (const field of ['truncated', 'nextCursor', 'reason', 'skippedFiles', 'skippedDetail', 'gitignoreSupported',
    'scannedFiles', 'bytesScanned', 'fallbackFiles']) assert.deepEqual(shown[field], partial[field]);
  for (const name of ['remote_find', 'remote_list']) {
    const entries = { entries: [], totalEntries: 0 };
    assert.deepEqual(payloadView(name, { ...entries, truncated: false, nextCursor: null }, {}), entries);
    const more = { entries: [], totalEntries: null, truncated: true, reason: 'SCAN_TIME_LIMIT', nextCursor: 'more' };
    assert.deepEqual(payloadView(name, more, {}), more);
  }
});

test('workspace preserves boundaries and rules, offers explicit full capabilities and passes through storage', () => {
  const workspace = { remoteRoot: '/src', directoryScope: 'restricted', ruleFiles: ['AGENTS.md'],
    python: '3.6', runtimeLibc: 'glibc 2.17', instructions: 'Read nested rules before editing' };
  const raw = { ...workspace, capabilities: { searchEngine: 'rg', rgPath: '/bin/rg', readTokenTtlDays: 3 } };
  assert.deepEqual(payloadView('remote_workspace', raw, {}), workspace);
  assert.deepEqual(payloadView('remote_workspace', raw, { verbose: true }), raw);
  const storage = { storage: { local: {}, remote: null, warning: 'unavailable' } };
  assert.deepEqual(payloadView('remote_workspace', storage, { includeStorage: true }), storage);
});

test('binding summaries retain distinct selectors, default, connection and invalid profile recovery', () => {
  const binding = { binding: 'vm', workspaceId: 'vm1', connectionName: 'server', remoteRoot: '/src', valid: true };
  const unnamed = { binding: 'vm2', connectionName: 'server2', remoteRoot: '/tmp', valid: true };
  const invalid = { binding: 'broken', bindingName: 'broken', profilePath: '/p/broken', profileFileName: 'broken',
    valid: false, isDefault: false, error: { code: 'INVALID_CONFIG', message: 'bad file' } };
  const raw = { workspaceRoot: '/p', defaultBinding: null, bindings: [
    { ...binding, bindingName: 'vm', profilePath: '/p/foo', profileFileName: 'foo', isDefault: false },
    { ...unnamed, bindingName: null, workspaceId: 'vm2', profilePath: '/p/bar', profileFileName: 'bar', isDefault: false },
    invalid,
  ] };
  assert.deepEqual(payloadView('remote_bindings', raw, {}), { ...raw, bindings: [binding, unnamed, invalid] });
  assert.equal(payloadView('remote_bindings', { ...raw, bindings: [raw.bindings[0]], defaultBinding: 'vm' }, {}).defaultBinding, 'vm');
});

test('transfers keep progress, source identity, checksum, ack and recovery while hiding routine driver details', () => {
  const progress = { transferId: 'tx', direction: 'download', path: '/src', localPath: 'dst', totalBytes: 10,
    totalBytesKnown: true, confirmedOffset: 3, state: 'transferring', observation: 'local-driver-snapshot',
    driverRunning: true, resumeRequired: false, acknowledgementRequired: false };
  const raw = { ...progress, diagnosticLog: 'driver.log', message: 'The transfer stopped in state transferring' };
  assert.deepEqual(payloadView('remote_download', raw, {}), progress);
  const start = { ...progress, direction: 'upload', state: 'preparing', confirmedOffset: 0 };
  const message = 'Durably registered locally; check remote_upload action=status in this session and resume this transferId if required';
  assert.deepEqual(payloadView('remote_upload', { ...start, message }, { action: 'start' }), start);
  const complete = { ...progress, state: 'completed', driverRunning: false, confirmedOffset: 10, bytesWritten: 10, sha256: 'digest',
    acknowledgementRequired: true, nextAction: { tool: 'remote_download', arguments: { transferId: 'tx', action: 'ack' } } };
  assert.deepEqual(payloadView('remote_download', { ...complete, diagnosticLog: 'driver.log' }, {}), complete);
  for (const patch of [
    { state: 'paused', retryAfter: 2, error: { phase: 'transfer-state' }, message: 'Keep id' },
    { state: 'failed', resumeAttempted: false, message: 'Already failed' },
    { state: 'unknown', message: 'Check the receiver' },
    { resumeRequired: true, driverRunning: false, message: 'Resume this id' },
    { budgetExhausted: true, message: 'Verify and commit' },
  ]) {
    const receipt = { ...raw, ...patch };
    assert.deepEqual(payloadView('remote_download', receipt, {}), receipt);
  }
});

test('offline transfer pages keep identifiers, registry issues and continuation; unrelated tools are untouched', () => {
  const transfers = [{ transferId: 'tx', path: '/f', localPath: 'f', state: 'preparing', totalBytesKnown: false }];
  const page = { transfers, registryIssueCount: 0, nextOffset: null };
  assert.deepEqual(payloadView('remote_transfer_pending', page, {}), { transfers });
  const partial = { transfers, registryIssueCount: 1, nextOffset: 50 };
  assert.deepEqual(payloadView('remote_transfer_pending', partial, {}), partial);
  for (const name of ['remote_status', 'remote_setup', 'remote_help', 'remote_service', 'unknown']) {
    assert.equal(payloadView(name, page, {}), page);
  }
});
