// Ticket #13/#14 behavior tests: the local transfer driver for both
// directions. A fake SSH transport implements the remote helper protocol
// (SSH_MCP_V1 envelope over exec stdin, plus the framed binary stdout of
// download fetches) against the real filesystem, so the driver loop, the wire
// formats, budget handling, healing and resume behavior are exercised end to
// end without a real SSH hop.
import { it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, open, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { FileService } from '../build/services/file-service.js';
import { RemoteAgentClient } from '../build/services/remote-agent-client.js';
import { TransferService } from '../build/services/transfer-service.js';

const CHUNK = 64 * 1024;

class FakeRemote {
  constructor() {
    this.workspace = join(tmpdir(), 'ssh-mcp-transfer-fake-' + randomUUID());
    this.stateRoot = join(tmpdir(), 'ssh-mcp-transfer-state-' + randomUUID());
    mkdirSync(this.workspace, { recursive: true });
    mkdirSync(this.stateRoot, { recursive: true });
    this.records = new Map();
    this.counter = 0;
    this.activeLimit = 2;
    this.blockDelayMs = 0;
    this.failAt = null; // {index, mode: 'before'|'after'} on upload blocks
    this.fetchDelayMs = 0;
    this.failFetchAt = null; // {index, mode: 'before'|'after'} on download fetches
    this.corruptFetchAt = null; // {index} serve corrupted bytes once under the good digest
    this.exchanges = []; // every executeInputCommand call
  }

  async cleanup() {
    await rm(this.workspace, { recursive: true, force: true });
    await rm(this.stateRoot, { recursive: true, force: true });
  }

  describe(record) {
    const result = { schemaVersion: 1, transferId: record.transferId, direction: record.direction,
      state: record.state, targetPath: record.targetPath, chunkSize: record.chunkSize,
      totalBytes: record.totalBytes, sha256: record.totalSha256,
      confirmedOffset: record.confirmedOffset, chunkCount: record.chunkCount,
      overwrite: record.overwrite, create: record.create,
      registeredAt: record.registeredAt, expiresAt: record.expiresAt };
    if (record.direction === 'download') {
      result.sourcePath = record.sourcePath;
      result.sourceVersion = record.sourceVersion;
    }
    return result;
  }

  load(id) {
    const record = this.records.get(id);
    if (!record) { const error = new Error('No registration'); error.code = 'REQUEST_EXPIRED_OR_UNKNOWN'; throw error; }
    return record;
  }

  tempPath(record) {
    return join(this.workspace, '.ssh-mcp-upload-' + record.transferId);
  }

  targetPath(record) {
    return join(this.workspace, ...record.targetPath.split('/'));
  }

  sourceFile(record) {
    return join(this.workspace, ...record.sourcePath.replace(/^\//, '').split('/'));
  }

  async sourceVersionOf(source) {
    const info = await stat(source);
    return 'm1-' + createHash('sha256').update(`${info.size}:${info.mtimeMs}`).digest('hex');
  }

  async handle(action, input) {
    if (action === 'transfer_register') return this.register(JSON.parse(input.toString('utf8')));
    if (action === 'transfer_block') return this.block(input);
    if (action === 'transfer_fetch') return this.fetchBlock(input);
    const request = JSON.parse(input.toString('utf8'));
    if (action === 'transfer_start') return this.start(request);
    if (action === 'transfer_resume') return this.resume(request);
    if (action === 'transfer_verify') return this.verify(request);
    if (action === 'transfer_commit') return this.commit(request);
    if (action === 'transfer_status') return this.describe(this.load(request.transferId));
    if (action === 'transfer_cancel') return this.cancelAction(request);
    if (action === 'transfer_ack') return this.ackAction(request);
    const error = new Error('Unknown action ' + action); error.code = 'UNSUPPORTED_ACTION'; throw error;
  }

  // The remote cancel semantics are exercised thoroughly against the real
  // helper in test/remote-transfer.test.py; this simulation keeps the state
  // machine and the upload temp release so the driver layer can be verified.
  async cancelAction(request) {
    const record = this.load(request.transferId);
    if (request.sessionId !== record.sessionId) {
      const error = new Error('scope'); error.code = 'TRANSFER_SCOPE_MISMATCH'; throw error;
    }
    if (['completed', 'failed', 'cancelled'].includes(record.state)) return this.describe(record);
    if (record.state === 'committing') {
      // Evidence reconciliation on the remote is out of scope for the fake.
      const error = new Error('commit window'); error.code = 'TRANSFER_STATE_UNKNOWN'; throw error;
    }
    if (record.direction === 'upload') await rm(this.tempPath(record), { force: true });
    record.state = 'cancelled';
    record.completedAt = Date.now();
    await this.persist(record);
    return this.describe(record);
  }

  async ackAction(request) {
    const record = this.load(request.transferId);
    if (request.sessionId !== record.sessionId) {
      const error = new Error('scope'); error.code = 'TRANSFER_SCOPE_MISMATCH'; throw error;
    }
    if (!['completed', 'failed', 'cancelled', 'interrupted'].includes(record.state)) {
      const error = new Error('not finished'); error.code = 'TRANSFER_NOT_FINISHED'; throw error;
    }
    return { acknowledged: true, transferId: record.transferId, state: record.state };
  }

  async register(request) {
    if (request.protocol !== 2) { const error = new Error('protocol'); error.code = 'INVALID_PROTOCOL'; throw error; }
    if (this.records.size >= this.activeLimit) {
      const error = new Error('limit'); error.code = 'TRANSFER_LIMIT_REACHED'; throw error;
    }
    if (request.direction === 'download') return this.registerDownload(request);
    return this.registerUpload(request);
  }

  async registerUpload(request) {
    if (request.direction !== 'upload') { const error = new Error('direction'); error.code = 'INVALID_REQUEST'; throw error; }
    const transferId = request.transferId ?? String(++this.counter).padStart(32, '0');
    const target = request.targetPath.replace(/^\//, '');
    const record = { schemaVersion: 1, transferId, direction: 'upload', sessionId: request.sessionId,
      targetPath: target, chunkSize: request.chunkSize, totalBytes: request.totalBytes,
      totalSha256: request.totalSha256, sourceIdentity: request.sourceIdentity,
      overwrite: request.overwrite, create: request.create, expectedVersion: request.expectedVersion ?? null,
      state: 'prepared', confirmedOffset: 0, chunkCount: 0, resourceId: null,
      registeredAt: Date.now(), expiresAt: Date.now() + 3 * 24 * 3600 * 1000 };
    if (record.overwrite) {
      const error = new Error('target state'); error.code = 'FILE_CONFLICT';
      try { await stat(this.targetPath(record)); throw error; } catch (missing) {
        if (missing.code === 'FILE_CONFLICT') throw error;
      }
    } else {
      try {
        await stat(this.targetPath(record));
        const error = new Error('exists'); error.code = 'FILE_CONFLICT'; throw error;
      } catch (missing) { if (missing.code === 'FILE_CONFLICT') throw missing; }
    }
    this.records.set(transferId, record);
    await mkdir(join(this.stateRoot, 'transfers', transferId), { recursive: true });
    await writeFile(join(this.stateRoot, 'transfers', transferId, 'record.json'), JSON.stringify(record));
    return this.describe(record);
  }

  async registerDownload(request) {
    const transferId = request.transferId ?? String(++this.counter).padStart(32, '0');
    const source = this.sourceFile({ sourcePath: request.sourcePath });
    let content;
    try { content = await readFile(source); }
    catch (error) { const missing = new Error('no source'); missing.code = 'PATH_NOT_FOUND'; throw missing; }
    const record = { schemaVersion: 1, transferId, direction: 'download', sessionId: request.sessionId,
      sourcePath: request.sourcePath, sourceVersion: await this.sourceVersionOf(source),
      targetPath: request.targetPath, chunkSize: request.chunkSize, totalBytes: content.length,
      totalSha256: createHash('sha256').update(content).digest('hex'),
      overwrite: request.overwrite, create: request.create, expectedVersion: request.expectedVersion ?? null,
      state: 'prepared', confirmedOffset: 0, chunkCount: 0, resourceId: null,
      registeredAt: Date.now(), expiresAt: Date.now() + 3 * 24 * 3600 * 1000 };
    this.records.set(transferId, record);
    await mkdir(join(this.stateRoot, 'transfers', transferId), { recursive: true });
    await writeFile(join(this.stateRoot, 'transfers', transferId, 'record.json'), JSON.stringify(record));
    return this.describe(record);
  }

  async start(request) {
    const record = this.load(request.transferId);
    if (record.direction === 'download') {
      await this.assertDownloadSource(record, request.sourceVersion);
    } else if (this.sourceMismatch(record, request.sourceIdentity)) {
      const error = new Error('source changed'); error.code = 'TRANSFER_SOURCE_CHANGED'; throw error;
    }
    if (record.state === 'prepared') {
      if (record.direction === 'upload') {
        const descriptor = await open(this.tempPath(record), 'wx', 0o600);
        await descriptor.close();
      }
      record.state = 'transferring';
      await this.persist(record);
    }
    return this.describe(record);
  }

  async assertDownloadSource(record, echoed) {
    if (typeof echoed !== 'string' || echoed !== record.sourceVersion) {
      const error = new Error('source changed'); error.code = 'TRANSFER_SOURCE_CHANGED'; throw error;
    }
    if (await this.sourceVersionOf(this.sourceFile(record)) !== record.sourceVersion) {
      const error = new Error('source changed on disk'); error.code = 'TRANSFER_SOURCE_CHANGED'; throw error;
    }
  }

  async resume(request) {
    const record = this.load(request.transferId);
    if (record.direction === 'download') await this.assertDownloadSource(record, request.sourceVersion);
    else if (this.sourceMismatch(record, request.sourceIdentity)) {
      const error = new Error('source changed'); error.code = 'TRANSFER_SOURCE_CHANGED'; throw error;
    }
    if (record.state === 'prepared') { const error = new Error('not started'); error.code = 'INVALID_STATE'; throw error; }
    return this.describe(record);
  }

  async persist(record) {
    await writeFile(join(this.stateRoot, 'transfers', record.transferId, 'record.json'), JSON.stringify(record));
  }

  sourceMismatch(record, sourceIdentity) {
    return sourceIdentity.size !== record.sourceIdentity.size
      || sourceIdentity.mtimeMs !== record.sourceIdentity.mtimeMs;
  }

  async block(input) {
    const split = input.indexOf('\n'.charCodeAt(0));
    const control = JSON.parse(input.subarray(0, split).toString('utf8'));
    const payload = input.subarray(split + 1);
    const record = this.load(control.transferId);
    if (control.sessionId !== record.sessionId) {
      const error = new Error('scope'); error.code = 'TRANSFER_SCOPE_MISMATCH'; throw error;
    }
    if (record.state !== 'transferring') { const error = new Error('state'); error.code = 'INVALID_STATE'; throw error; }
    if (control.index !== record.chunkCount || control.offset !== record.confirmedOffset) {
      const error = new Error('order'); error.code = 'INVALID_REQUEST'; throw error;
    }
    if (createHash('sha256').update(payload).digest('hex') !== control.sha256) {
      const error = new Error('digest'); error.code = 'BLOCK_CHECKSUM_MISMATCH'; throw error;
    }
    if (this.failAt && this.failAt.index === control.index && this.failAt.mode === 'before') {
      const error = new Error('connection dropped'); error.code = 'CONNECTION_DROPPED'; error.retriable = true; throw error;
    }
    if (this.blockDelayMs) await new Promise(resolve => setTimeout(resolve, this.blockDelayMs));
    const handle = await open(this.tempPath(record), 'r+');
    try { await handle.write(payload, 0, payload.length, control.offset); } finally { await handle.close(); }
    record.chunkCount = control.index + 1;
    record.confirmedOffset = control.offset + payload.length;
    await this.persist(record);
    if (this.failAt && this.failAt.index === control.index && this.failAt.mode === 'after') {
      const error = new Error('connection dropped'); error.code = 'CONNECTION_DROPPED'; error.retriable = true; throw error;
    }
    return { transferId: control.transferId, index: control.index,
      confirmedOffset: record.confirmedOffset, totalBytes: record.totalBytes,
      complete: record.confirmedOffset >= record.totalBytes };
  }

  async fetchBlock(input) {
    const control = JSON.parse(input.toString('utf8').trim());
    const record = this.load(control.transferId);
    if (record.direction !== 'download') {
      const error = new Error('wrong direction'); error.code = 'INVALID_REQUEST'; throw error;
    }
    if (control.sessionId !== record.sessionId) {
      const error = new Error('scope'); error.code = 'TRANSFER_SCOPE_MISMATCH'; throw error;
    }
    if (record.state !== 'transferring') { const error = new Error('state'); error.code = 'INVALID_STATE'; throw error; }
    const nextBlock = control.index === record.chunkCount && control.offset === record.confirmedOffset;
    const rewind = control.index < record.chunkCount && control.offset === control.index * record.chunkSize;
    if (!nextBlock && !rewind) {
      const error = new Error('order'); error.code = 'INVALID_REQUEST'; throw error;
    }
    if (control.offset !== control.index * record.chunkSize
        || control.size < 1 || control.size > record.chunkSize
        || control.offset + control.size > record.totalBytes
        || (control.offset + control.size < record.totalBytes && control.size !== record.chunkSize)) {
      const error = new Error('bounds'); error.code = 'INVALID_REQUEST'; throw error;
    }
    if (await this.sourceVersionOf(this.sourceFile(record)) !== record.sourceVersion) {
      record.state = 'failed';
      record.error = { code: 'TRANSFER_SOURCE_CHANGED', message: 'source changed while serving' };
      await this.persist(record);
      const error = new Error('source changed'); error.code = 'TRANSFER_SOURCE_CHANGED'; throw error;
    }
    if (this.failFetchAt && this.failFetchAt.index === control.index && this.failFetchAt.mode === 'before') {
      const error = new Error('connection dropped'); error.code = 'CONNECTION_DROPPED'; error.retriable = true; throw error;
    }
    if (this.fetchDelayMs) await new Promise(resolve => setTimeout(resolve, this.fetchDelayMs));
    const source = await open(this.sourceFile(record), 'r');
    let payload;
    try {
      const buffer = Buffer.alloc(control.size);
      const read = await source.read(buffer, 0, control.size, control.offset);
      if (read.bytesRead !== control.size) {
        const error = new Error('short read'); error.code = 'TRANSFER_DATA_SHORT'; throw error;
      }
      payload = buffer;
    } finally { await source.close(); }
    const declared = createHash('sha256').update(payload).digest('hex');
    if (this.corruptFetchAt && this.corruptFetchAt.index === control.index) {
      this.corruptFetchAt = null;
      payload = Buffer.from(payload); // corrupt a byte under the good digest
      payload[0] = payload[0] ^ 0xff;
    }
    record.chunkCount = control.index + 1;
    record.confirmedOffset = control.offset + payload.length;
    record.lastProgressAt = Date.now();
    await this.persist(record);
    if (this.failFetchAt && this.failFetchAt.index === control.index && this.failFetchAt.mode === 'after') {
      const error = new Error('connection dropped'); error.code = 'CONNECTION_DROPPED'; error.retriable = true; throw error;
    }
    return { __framed: true,
      control: { transferId: control.transferId, index: control.index, offset: control.offset,
        size: payload.length, sha256: declared },
      payload,
      result: { transferId: control.transferId, index: control.index,
        confirmedOffset: record.confirmedOffset, totalBytes: record.totalBytes,
        complete: record.confirmedOffset >= record.totalBytes } };
  }

  async verify(request) {
    const record = this.load(request.transferId);
    if (record.direction === 'download') {
      if (record.state === 'verifying' || record.state === 'completed') return this.describe(record);
      if (record.state !== 'transferring' || record.confirmedOffset !== record.totalBytes) {
        const error = new Error('state'); error.code = 'INVALID_STATE'; throw error;
      }
      if (request.sha256 !== record.totalSha256) {
        record.state = 'failed';
        await this.persist(record);
        const error = new Error('mismatch'); error.code = 'VERIFY_MISMATCH'; throw error;
      }
      record.state = 'verifying';
      await this.persist(record);
      return this.describe(record);
    }
    if (record.state !== 'transferring' || record.confirmedOffset !== record.totalBytes) {
      const error = new Error('state'); error.code = 'INVALID_STATE'; throw error;
    }
    const content = await readFile(this.tempPath(record));
    if (createHash('sha256').update(content).digest('hex') !== record.totalSha256) {
      const error = new Error('mismatch'); error.code = 'VERIFY_MISMATCH'; throw error;
    }
    record.state = 'verifying';
    return this.describe(record);
  }

  async commit(request) {
    const record = this.load(request.transferId);
    if (record.state !== 'verifying') { const error = new Error('state'); error.code = 'INVALID_STATE'; throw error; }
    if (record.direction === 'download') {
      // The receiver publishes locally; the sender records the asserted outcome.
      record.state = 'completed';
      record.completedAt = Date.now();
      await this.persist(record);
      return { schemaVersion: 1, transferId: record.transferId, direction: record.direction,
        state: 'completed', path: record.targetPath, bytesWritten: record.totalBytes,
        sha256: record.totalSha256, committedAt: record.completedAt };
    }
    const { rename } = await import('node:fs/promises');
    await rename(this.tempPath(record), this.targetPath(record));
    record.state = 'completed';
    record.completedAt = Date.now();
    return { schemaVersion: 1, transferId: record.transferId, direction: record.direction,
      state: 'completed', path: this.targetPath(record), bytesWritten: record.totalBytes,
      sha256: record.totalSha256, created: record.create, overwritten: record.overwrite,
      committedAt: record.completedAt };
  }
}

async function buildHarness(limitBytes = 10 * 1024 ** 3) {
  const fake = new FakeRemote();
  // A real profile file: since #16 the ledger limit is reloaded from the
  // profile (loadPolicy) on every quota check, so the fixture must exist.
  const profilePath = join(fake.stateRoot, 'profile.json');
  await writeFile(profilePath, JSON.stringify({
    workspaceId: 'transfer-test',
    policy: { limits: { localWorkspaceBytes: limitBytes } },
  }));
  const parseAction = command => command.trim().split(' ').pop().replace(/'/g, '');
  const envelope = (ok, payload) => 'SSH_MCP_V1 '
    + Buffer.from(JSON.stringify(ok ? { ok: true, result: payload } : { ok: false, error: payload })).toString('base64') + '\n';
  const transport = {
    async executeInputCommand(command, input, name, options = {}) {
      options.beforeSend?.();
      fake.exchanges.push({ command, input, options, action: parseAction(command) });
      if (command.includes(' -c ')) return { stdout: 'installed\n', stderr: '', exitCode: 0 };
      try {
        const result = await fake.handle(parseAction(command), input);
        return { stdout: envelope(true, result), stderr: '', exitCode: 0 };
      } catch (error) {
        if (error.retriable) throw error; // simulate the SSH layer dropping the channel
        return { stdout: envelope(false, { code: error.code ?? 'HELPER_ERROR', message: error.message, pathBoundary: error.pathBoundary }), stderr: '', exitCode: 0 };
      }
    },
    async executeBinaryInputCommand(command, input, name, options = {}) {
      fake.exchanges.push({ command, input, options, action: parseAction(command) });
      if (command.includes(' -c ')) return { stdout: Buffer.from('installed\n'), stderr: '', exitCode: 0 };
      try {
        const result = await fake.handle(parseAction(command), input);
        if (result && result.__framed) {
          const head = Buffer.from(JSON.stringify(result.control) + '\n');
          const tail = Buffer.from('\n' + envelope(true, result.result));
          return { stdout: Buffer.concat([head, result.payload, tail]), stderr: '', exitCode: 0 };
        }
        return { stdout: Buffer.from(envelope(true, result)), stderr: '', exitCode: 0 };
      } catch (error) {
        if (error.retriable) throw error;
        return { stdout: Buffer.from(envelope(false, { code: error.code ?? 'HELPER_ERROR', message: error.message })), stderr: '', exitCode: 0 };
      }
    },
  };
  const remote = new RemoteAgentClient(transport, { remoteStateDir: '/fake/remote-state', pythonPath: '/usr/bin/python3' });
  const config = {
    workspaceId: 'test-workspace', identity: 'identity-13', profilePath,
    connectionName: 'default', sshConfigFile: '/tmp/ssh.json',
    sshConfigs: { default: { allowedLocalPaths: [], allowedRemotePaths: [] } },
    remoteRoot: fake.workspace, remoteStateDir: fake.stateRoot, directoryScope: 'restricted',
    localStateDir: join(fake.stateRoot, 'local-state'), localRoot: fake.workspace,
    pythonPath: '/usr/bin/python3', policy: { limits: { localWorkspaceBytes: limitBytes } },
  };
  const files = new FileService(remote, config);
  const transfers = new TransferService(remote, config, files);
  return { fake, transfers, files };
}

async function writeSource(directory, name, data) {
  const target = join(directory, name);
  const handle = await open(target, 'wx', 0o600);
  try { await handle.writeFile(data); } finally { await handle.close(); }
  const info = await stat(target);
  return { target, identity: { size: info.size, mtimeMs: info.mtimeMs } };
}

it('background status keeps the recovery hint for a remote path denial', async () => {
  const { fake, transfers } = await buildHarness();
  try {
    await writeSource(fake.workspace, 'file.bin', Buffer.from('x'));
    fake.register = () => {
      throw Object.assign(new Error('Denied'), { code: 'PATH_NOT_ALLOWED', pathBoundary: 'remoteRoot' });
    };
    const { transferId } = await transfers.start('session-a', 'upload', { path: '../target.bin', localPath: 'file.bin' });
    await transfers.runBackground('session-a', transferId, 'driver');
    const result = await transfers.status('session-a', transferId);
    assert.equal(result.state, 'failed');
    assert.equal(result.error.code, 'PATH_NOT_ALLOWED');
    assert.match(result.error.message, /remote_setup.*unrestricted/);
  } finally { await fake.cleanup(); }
});

it('uploads complete with verified digests and commit the binary-identical target', async () => {
  const { fake, transfers } = await buildHarness();
  try {
    const data = Buffer.from(randomUUID() + randomUUID()); // 72 bytes
    const big = Buffer.concat([Buffer.alloc(CHUNK, 7), Buffer.alloc(CHUNK + 100, 9), data]); // 3 blocks
    const source = await writeSource(fake.workspace, 'source-' + randomUUID() + '.bin', big);
    const outcome = await transfers.upload('session-a', {
      localPath: source.target, path: 'dest-' + randomUUID() + '.bin', chunkSize: CHUNK,
    });
    assert.equal(outcome.state, 'completed');
    assert.equal(outcome.bytesWritten, big.length);
    assert.equal(outcome.sha256, createHash('sha256').update(big).digest('hex'));
    assert.equal(outcome.blocksSent, 3);
    assert.equal(outcome.budgetExhausted, undefined);
    const committed = await readFile(outcome.path);
    assert.ok(committed.equals(big));
    // The local side keeps a small durable transfer record.
    const recordPath = join(fake.stateRoot, 'local-state',
      createHash('sha256').update('identity-13').digest('hex').slice(0, 24),
      'transfers', outcome.transferId, 'record.json');
    const record = JSON.parse(await readFile(recordPath, 'utf8'));
    assert.equal(record.direction, 'upload');
    assert.equal(record.sessionId, 'session-a');
    assert.equal(record.sourceIdentity.size, big.length);
  } finally { await fake.cleanup(); }
});

it('block exchanges carry a bounded control line plus raw bytes with an extended timeout', async () => {
  const { fake, transfers } = await buildHarness();
  try {
    const data = Buffer.alloc(CHUNK + 5, 0xab);
    const source = await writeSource(fake.workspace, 'wire-' + randomUUID() + '.bin', data);
    await transfers.upload('session-a', { localPath: source.target, path: 'wire-dest.bin', chunkSize: CHUNK });
    const blocks = fake.exchanges.filter(exchange => exchange.action === 'transfer_block');
    assert.equal(blocks.length, 2);
    for (const [position, exchange] of blocks.entries()) {
      const split = exchange.input.indexOf('\n'.charCodeAt(0));
      const control = JSON.parse(exchange.input.subarray(0, split).toString('utf8'));
      const payload = exchange.input.subarray(split + 1);
      assert.equal(control.index, position);
      assert.equal(control.offset, position * CHUNK);
      assert.equal(control.sha256, createHash('sha256').update(payload).digest('hex'));
      assert.equal(control.sessionId, 'session-a');
      assert.ok(payload.equals(data.subarray(position * CHUNK, position * CHUNK + control.size)));
      assert.equal(exchange.options.timeout, 60000); // per-block budget, not the 30 s default
    }
    for (const action of ['transfer_verify', 'transfer_commit']) {
      const exchange = fake.exchanges.find(item => item.action === action);
      assert.equal(exchange.options.timeout, 60000);
    }
  } finally { await fake.cleanup(); }
});

it('a transport break after persistence resumes from the confirmed offset only', async () => {
  const { fake, transfers } = await buildHarness();
  try {
    const data = Buffer.alloc(CHUNK * 4, 0x11);
    const source = await writeSource(fake.workspace, 'after-' + randomUUID() + '.bin', data);
    fake.failAt = { index: 2, mode: 'after' };
    let transferId;
    await assert.rejects(transfers.upload('session-a', {
      localPath: source.target, path: 'after-dest.bin', chunkSize: CHUNK,
    }), error => (error.code === 'CONNECTION_DROPPED' || error.message.includes('dropped'))
      && (transferId = error.transferId, true));
    fake.failAt = null;
    const resumed = await transfers.resume('session-a', transferId);
    assert.equal(resumed.state, 'completed');
    assert.equal(resumed.blocksSent, 1); // only the fourth block remained
    const blockCalls = fake.exchanges.filter(exchange => exchange.action === 'transfer_block');
    assert.deepEqual(blockCalls.map(exchange => JSON.parse(exchange.input.subarray(0, exchange.input.indexOf(10)).toString('utf8')).index), [0, 1, 2, 3]);
    const committed = await readFile(join(fake.workspace, 'after-dest.bin'));
    assert.ok(committed.equals(data));
  } finally { await fake.cleanup(); }
});

it('a transport break before persistence resends exactly the lost block', async () => {
  const { fake, transfers } = await buildHarness();
  try {
    const data = Buffer.alloc(CHUNK * 3, 0x22);
    const source = await writeSource(fake.workspace, 'before-' + randomUUID() + '.bin', data);
    fake.failAt = { index: 1, mode: 'before' };
    let transferId;
    await assert.rejects(transfers.upload('session-a', {
      localPath: source.target, path: 'before-dest.bin', chunkSize: CHUNK,
    }), error => (transferId = error.transferId, true));
    fake.failAt = null;
    const resumed = await transfers.resume('session-a', transferId);
    assert.equal(resumed.state, 'completed');
    assert.equal(resumed.blocksSent, 2); // the lost block and the final one
    const committed = await readFile(join(fake.workspace, 'before-dest.bin'));
    assert.ok(committed.equals(data));
  } finally { await fake.cleanup(); }
});

it('budget exhaustion returns bounded progress and resume finishes without re-sending', async () => {
  const { fake, transfers } = await buildHarness();
  try {
    const data = Buffer.alloc(CHUNK * 4 + 9, 0x33);
    const source = await writeSource(fake.workspace, 'budget-' + randomUUID() + '.bin', data);
    fake.blockDelayMs = 400;
    const partial = await transfers.upload('session-a', {
      localPath: source.target, path: 'budget-dest.bin', chunkSize: CHUNK, budgetMs: 1000,
    });
    assert.equal(partial.state, 'transferring');
    assert.equal(partial.budgetExhausted, true);
    assert.ok(partial.confirmedOffset > 0 && partial.confirmedOffset < data.length);
    const status = await transfers.status('session-a', partial.transferId);
    assert.equal(status.state, 'transferring');
    assert.equal(status.confirmedOffset, partial.confirmedOffset);
    assert.equal(status.totalBytes, data.length);
    fake.blockDelayMs = 0;
    const done = await transfers.resume('session-a', partial.transferId);
    assert.equal(done.state, 'completed');
    assert.equal(done.sha256, createHash('sha256').update(data).digest('hex'));
    const totalBlocks = fake.exchanges.filter(exchange => exchange.action === 'transfer_block').length;
    assert.equal(totalBlocks, 5); // four full chunks plus the short tail, each exactly once
  } finally { await fake.cleanup(); }
});

it('budget exhaustion right after the last block defers verify and commit to resume', async () => {
  const { fake, transfers } = await buildHarness();
  try {
    const data = Buffer.alloc(CHUNK * 3, 0x66);
    const source = await writeSource(fake.workspace, 'tail-' + randomUUID() + '.bin', data);
    fake.blockDelayMs = 400;
    // Three 400 ms blocks cross the 1000 ms budget only after the last block
    // confirms (the third pre-block checkpoint sits at ~800 ms), so the block
    // loop completes and only the verify/commit tail is left unaffordable.
    const partial = await transfers.upload('session-a', {
      localPath: source.target, path: 'tail-dest.bin', chunkSize: CHUNK, budgetMs: 1000,
    });
    assert.equal(partial.state, 'transferring');
    assert.equal(partial.budgetExhausted, true);
    assert.equal(partial.confirmedOffset, data.length); // every block already confirmed
    assert.equal(partial.blocksSent, 3);
    const uploadExchanges = fake.exchanges.slice(); // snapshot before resume
    const uploadActions = uploadExchanges.map(exchange => exchange.action);
    assert.ok(!uploadActions.includes('transfer_verify'), 'verify must stay inside the budget');
    assert.ok(!uploadActions.includes('transfer_commit'), 'commit must stay inside the budget');
    fake.blockDelayMs = 0;
    const done = await transfers.resume('session-a', partial.transferId);
    assert.equal(done.state, 'completed');
    assert.equal(done.blocksSent, 0); // nothing left to send; resume only verifies and commits
    assert.equal(done.sha256, createHash('sha256').update(data).digest('hex'));
    const resumedActions = fake.exchanges.slice(uploadExchanges.length).map(exchange => exchange.action);
    assert.deepEqual(resumedActions, ['transfer_resume', 'transfer_verify', 'transfer_commit']);
    const committed = await readFile(join(fake.workspace, 'tail-dest.bin'));
    assert.ok(committed.equals(data));
  } finally { await fake.cleanup(); }
});

it('a changed local source refuses to resume the original transfer', async () => {
  const { fake, transfers } = await buildHarness();
  try {
    const data = Buffer.alloc(CHUNK * 2, 0x44);
    const source = await writeSource(fake.workspace, 'stable-' + randomUUID() + '.bin', data);
    fake.failAt = { index: 1, mode: 'after' };
    let transferId;
    await assert.rejects(transfers.upload('session-a', {
      localPath: source.target, path: 'stable-dest.bin', chunkSize: CHUNK,
    }), error => (transferId = error.transferId, true));
    fake.failAt = null;
    const handle = await open(source.target, 'r+');
    try {
      const stamp = Buffer.from('mutation!');
      await handle.write(stamp, 0, stamp.length, CHUNK + 10);
      const info = await stat(source.target);
      // Restore the recorded size so only the mtime betrays the rewrite.
      // (Content and mtime both moved; either is enough to refuse.)
      source.identity = { size: info.size, mtimeMs: info.mtimeMs };
    } finally { await handle.close(); }
    await assert.rejects(transfers.resume('session-a', transferId),
      error => error.code === 'FILE_CONFLICT' && /source changed/i.test(error.message));
  } finally { await fake.cleanup(); }
});

it('resume and status are scoped to the owning session', async () => {
  const { fake, transfers } = await buildHarness();
  try {
    const data = Buffer.alloc(100, 0x55);
    const source = await writeSource(fake.workspace, 'scope-' + randomUUID() + '.bin', data);
    const outcome = await transfers.upload('session-a', {
      localPath: source.target, path: 'scope-dest.bin', chunkSize: CHUNK,
    });
    const transferId = outcome.transferId;
    await assert.rejects(transfers.resume('session-b', transferId),
      error => error.code === 'TRANSFER_SCOPE_MISMATCH');
    await assert.rejects(transfers.status('session-b', transferId),
      error => error.code === 'TRANSFER_SCOPE_MISMATCH');
    await assert.rejects(transfers.status('session-a', 'f'.repeat(32)),
      error => error.code === 'TRANSFER_NOT_FOUND');
  } finally { await fake.cleanup(); }
});

// --- download direction (issue #14) -----------------------------------------

function localLedgerPath(fake) {
  return join(fake.stateRoot, 'local-state',
    createHash('sha256').update('identity-13').digest('hex').slice(0, 24), 'ledger');
}

async function localTemps(directory) {
  const { readdir } = await import('node:fs/promises');
  return (await readdir(directory)).filter(name => name.startsWith('.ssh-mcp-download-'));
}

it('downloads complete with verified digests and commit the binary-identical local target', async () => {
  const { fake, transfers } = await buildHarness();
  try {
    const data = Buffer.concat([Buffer.alloc(CHUNK, 7), Buffer.alloc(CHUNK + 100, 9), Buffer.from(randomUUID())]);
    const name = 'dl-src-' + randomUUID() + '.bin';
    const source = await writeSource(fake.workspace, name, data);
    const destName = 'dl-dest-' + randomUUID() + '.bin';
    const outcome = await transfers.download('session-a', { path: name, localPath: destName, chunkSize: CHUNK });
    assert.equal(outcome.state, 'completed');
    assert.equal(outcome.bytesWritten, data.length);
    assert.equal(outcome.sha256, createHash('sha256').update(data).digest('hex'));
    assert.equal(outcome.blocksFetched, 3);
    assert.equal(outcome.budgetExhausted, undefined);
    assert.equal('readToken' in outcome, false); // downloads never grant read coverage
    const committed = await readFile(join(fake.workspace, destName));
    assert.ok(committed.equals(data));
    // No formal half file: the temp is gone and the ledger no longer measures it.
    assert.deepEqual(await localTemps(fake.workspace), []);
    const ledger = JSON.parse(await readFile(join(localLedgerPath(fake), 'ledger.json'), 'utf8'));
    assert.deepEqual(ledger.resources, {});
    // The local side keeps the durable receiver record.
    const record = JSON.parse(await readFile(join(fake.stateRoot, 'local-state',
      createHash('sha256').update('identity-13').digest('hex').slice(0, 24),
      'transfers', outcome.transferId, 'record.json'), 'utf8'));
    assert.equal(record.direction, 'download');
    assert.equal(record.sessionId, 'session-a');
    assert.equal(record.state, 'completed');
    assert.equal(record.totalSha256, outcome.sha256);
    assert.ok(record.sourceVersion.startsWith('m1-'));
  } finally { await fake.cleanup(); }
});

it('download fetch exchanges carry one control line and the extended timeout', async () => {
  const { fake, transfers } = await buildHarness();
  try {
    const data = Buffer.alloc(CHUNK + 5, 0xab);
    const name = 'wire-dl-' + randomUUID() + '.bin';
    await writeSource(fake.workspace, name, data);
    await transfers.download('session-a', { path: name, localPath: 'wire-dl-dest.bin', chunkSize: CHUNK });
    const fetches = fake.exchanges.filter(exchange => exchange.action === 'transfer_fetch');
    assert.equal(fetches.length, 2);
    for (const [position, exchange] of fetches.entries()) {
      const control = JSON.parse(exchange.input.toString('utf8').trim());
      assert.equal(control.index, position);
      assert.equal(control.offset, position * CHUNK);
      assert.equal(control.sessionId, 'session-a');
      assert.equal(control.size, Math.min(CHUNK, data.length - position * CHUNK));
      assert.equal('sha256' in control, false); // the digest arrives with the response, not the request
      assert.equal(exchange.options.timeout, 60000); // per-fetch budget, not the 30 s default
    }
    for (const action of ['transfer_verify', 'transfer_commit']) {
      const exchange = fake.exchanges.find(item => item.action === action);
      assert.equal(exchange.options.timeout, 60000);
    }
  } finally { await fake.cleanup(); }
});

it('a corrupted fetched block is refused, not persisted, and refetched in drive', async () => {
  const { fake, transfers } = await buildHarness();
  try {
    const data = Buffer.alloc(CHUNK * 3, 0x33);
    const name = 'corrupt-dl-' + randomUUID() + '.bin';
    await writeSource(fake.workspace, name, data);
    fake.corruptFetchAt = { index: 1 };
    const outcome = await transfers.download('session-a', { path: name, localPath: 'corrupt-dl.bin', chunkSize: CHUNK });
    assert.equal(outcome.state, 'completed');
    const committed = await readFile(join(fake.workspace, 'corrupt-dl.bin'));
    assert.ok(committed.equals(data));
    const indexes = fake.exchanges.filter(exchange => exchange.action === 'transfer_fetch')
      .map(exchange => JSON.parse(exchange.input.toString('utf8').trim()).index);
    assert.deepEqual(indexes, [0, 1, 1, 2]); // the corrupted block was re-requested once
  } finally { await fake.cleanup(); }
});

it('a lost fetch response after the sender advanced resumes through a rewind fetch', async () => {
  const { fake, transfers } = await buildHarness();
  try {
    const data = Buffer.alloc(CHUNK * 4, 0x44);
    const name = 'lost-dl-' + randomUUID() + '.bin';
    await writeSource(fake.workspace, name, data);
    fake.failFetchAt = { index: 2, mode: 'after' };
    let transferId;
    await assert.rejects(transfers.download('session-a', {
      path: name, localPath: 'lost-dl.bin', chunkSize: CHUNK,
    }), error => (transferId = error.transferId, true));
    fake.failFetchAt = null;
    const resumed = await transfers.resume('session-a', transferId);
    assert.equal(resumed.state, 'completed');
    assert.equal(resumed.blocksFetched, 2); // the lost block and the final one
    const indexes = fake.exchanges.filter(exchange => exchange.action === 'transfer_fetch')
      .map(exchange => JSON.parse(exchange.input.toString('utf8').trim()).index);
    // Initial 0,1; three refused attempts of 2; the rewind fetch of 2; then 3.
    assert.deepEqual(indexes, [0, 1, 2, 2, 2, 2, 3]);
    const committed = await readFile(join(fake.workspace, 'lost-dl.bin'));
    assert.ok(committed.equals(data));
  } finally { await fake.cleanup(); }
});

it('local temp corruption heals on resume from the last trusted boundary', async () => {
  const { fake, transfers } = await buildHarness();
  try {
    const data = Buffer.alloc(CHUNK * 4 + 9, 0x66);
    const name = 'heal-dl-' + randomUUID() + '.bin';
    await writeSource(fake.workspace, name, data);
    fake.fetchDelayMs = 400;
    const partial = await transfers.download('session-a', { path: name, localPath: 'heal-dl.bin', chunkSize: CHUNK, budgetMs: 1000 });
    assert.equal(partial.state, 'transferring');
    assert.equal(partial.budgetExhausted, true);
    fake.fetchDelayMs = 0;
    // Simulate torn writes inside already-confirmed data.
    const temp = join(fake.workspace, '.ssh-mcp-download-' + partial.transferId);
    const handle = await open(temp, 'r+');
    try { await handle.write(Buffer.from('corruption!'), 0, 11, CHUNK + 100); } finally { await handle.close(); }
    const resumed = await transfers.resume('session-a', partial.transferId);
    assert.equal(resumed.state, 'completed');
    assert.equal(resumed.sha256, createHash('sha256').update(data).digest('hex'));
    const committed = await readFile(join(fake.workspace, 'heal-dl.bin'));
    assert.ok(committed.equals(data));
  } finally { await fake.cleanup(); }
});

it('download budget exhaustion returns bounded progress and resume finishes without refetching', async () => {
  const { fake, transfers } = await buildHarness();
  try {
    const data = Buffer.alloc(CHUNK * 4 + 9, 0x77);
    const name = 'budget-dl-' + randomUUID() + '.bin';
    await writeSource(fake.workspace, name, data);
    fake.fetchDelayMs = 400;
    const partial = await transfers.download('session-a', {
      path: name, localPath: 'budget-dl.bin', chunkSize: CHUNK, budgetMs: 1000,
    });
    assert.equal(partial.state, 'transferring');
    assert.equal(partial.budgetExhausted, true);
    assert.ok(partial.confirmedOffset > 0 && partial.confirmedOffset < data.length);
    const status = await transfers.status('session-a', partial.transferId);
    assert.equal(status.state, 'transferring');
    assert.equal(status.confirmedOffset, partial.confirmedOffset);
    assert.equal(status.totalBytes, data.length);
    fake.fetchDelayMs = 0;
    const done = await transfers.resume('session-a', partial.transferId);
    assert.equal(done.state, 'completed');
    assert.equal(done.sha256, createHash('sha256').update(data).digest('hex'));
    const indexes = fake.exchanges.filter(exchange => exchange.action === 'transfer_fetch')
      .map(exchange => JSON.parse(exchange.input.toString('utf8').trim()).index);
    assert.deepEqual(indexes, [0, 1, 2, 3, 4]); // five blocks, each fetched exactly once
  } finally { await fake.cleanup(); }
});

function chargeCompletedFetches(t, fake) {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const fetch = fake.fetchBlock.bind(fake);
  t.mock.method(fake, 'fetchBlock', async input => {
    const result = await fetch(input);
    now += 400;
    return result;
  });
}

it('download budget exhaustion right after the last block defers verify and commit to resume', async t => {
  const { fake, transfers } = await buildHarness();
  try {
    const data = Buffer.concat([Buffer.alloc(CHUNK, 7), Buffer.alloc(CHUNK + 100, 9), Buffer.from(randomUUID())]);
    const name = 'tail-dl-' + randomUUID() + '.bin';
    await writeSource(fake.workspace, name, data);
    // Charge only completed fetches. At 800 ms the third block must still
    // start; at 1200 ms the verify/commit tail must wait for resume.
    chargeCompletedFetches(t, fake);
    const partial = await transfers.download('session-a', {
      path: name, localPath: 'tail-dl.bin', chunkSize: CHUNK, budgetMs: 1000,
    });
    assert.equal(partial.state, 'transferring');
    assert.equal(partial.budgetExhausted, true);
    assert.equal(partial.confirmedOffset, data.length); // every block already persisted
    assert.equal(partial.blocksFetched, 3);
    const downloadExchanges = fake.exchanges.slice();
    const downloadActions = downloadExchanges.map(exchange => exchange.action);
    assert.ok(!downloadActions.includes('transfer_verify'), 'verify must stay inside the budget');
    assert.ok(!downloadActions.includes('transfer_commit'), 'commit must stay inside the budget');
    const done = await transfers.resume('session-a', partial.transferId);
    assert.equal(done.state, 'completed');
    assert.equal(done.blocksFetched, 0); // nothing left to fetch; resume only verifies and commits
    assert.equal(done.sha256, createHash('sha256').update(data).digest('hex'));
    const indexes = fake.exchanges.filter(exchange => exchange.action === 'transfer_fetch')
      .map(exchange => JSON.parse(exchange.input.toString('utf8').trim()).index);
    assert.deepEqual(indexes, [0, 1, 2]); // each block fetched exactly once across both calls
  } finally { await fake.cleanup(); }
});

it('a torn local manifest tail truncates to the last complete line on resume', async t => {
  const { fake, transfers } = await buildHarness();
  try {
    const data = Buffer.concat([Buffer.alloc(CHUNK, 3), Buffer.alloc(CHUNK, 4), Buffer.from('tail')]);
    const name = 'torn-' + randomUUID() + '.bin';
    await writeSource(fake.workspace, name, data);
    // Model exactly 400 ms per completed block. Disk contention must not
    // consume the budget before the third block and bypass the torn-tail test.
    chargeCompletedFetches(t, fake);
    const partial = await transfers.download('session-a', {
      path: name, localPath: 'torn.bin', chunkSize: CHUNK, budgetMs: 1000,
    });
    assert.equal(partial.state, 'transferring');
    assert.equal(partial.confirmedOffset, data.length); // every block persisted
    assert.equal(partial.blocksFetched, 3);
    // A kill mid-manifest-append leaves a torn half line behind; the manifest
    // must resume from its last complete line, not crash the transfer forever.
    const manifest = join(fake.stateRoot, 'local-state',
      createHash('sha256').update('identity-13').digest('hex').slice(0, 24),
      'transfers', partial.transferId, 'chunks.jsonl');
    const complete = await readFile(manifest, 'utf8');
    await writeFile(manifest, complete + '{"ind', 'utf8');
    const done = await transfers.resume('session-a', partial.transferId);
    assert.equal(done.state, 'completed');
    assert.equal(done.blocksFetched, 0);
    assert.equal(await readFile(manifest, 'utf8'), complete);
    assert.equal(done.sha256, createHash('sha256').update(data).digest('hex'));
  } finally { await fake.cleanup(); }
});

it('local heal falls back to the last trusted boundary when persisted bytes end early', async t => {
  const { fake, transfers } = await buildHarness();
  try {
    const data = Buffer.concat([Buffer.alloc(CHUNK, 3), Buffer.alloc(CHUNK, 4),
      Buffer.alloc(CHUNK, 5), Buffer.from('tail')]);
    const name = 'short-' + randomUUID() + '.bin';
    await writeSource(fake.workspace, name, data);
    chargeCompletedFetches(t, fake);
    const partial = await transfers.download('session-a', {
      path: name, localPath: 'short.bin', chunkSize: CHUNK, budgetMs: 1000,
    });
    assert.equal(partial.state, 'transferring');
    assert.equal(partial.confirmedOffset, CHUNK * 3); // three blocks persisted
    // Power-loss shape: manifest and record are synced, but the last confirmed
    // block's bytes never reached the platter; the heal must rewind past it
    // instead of failing the resume with a data-short error.
    const temp = join(fake.workspace, '.ssh-mcp-download-' + partial.transferId);
    const handle = await open(temp, 'r+');
    try { await handle.truncate(CHUNK * 3 - 10); } finally { await handle.close(); }
    const done = await transfers.resume('session-a', partial.transferId);
    assert.equal(done.state, 'completed');
    assert.equal(done.sha256, createHash('sha256').update(data).digest('hex'));
    const indexes = fake.exchanges.filter(exchange => exchange.action === 'transfer_fetch')
      .map(exchange => JSON.parse(exchange.input.toString('utf8').trim()).index);
    assert.deepEqual(indexes, [0, 1, 2, 2, 3]); // block 2 refetched whole from the trusted boundary
  } finally { await fake.cleanup(); }
});

it('local transfer guidance names the correct end and never recommends replacing a directory', async () => {
  const { fake, transfers } = await buildHarness();
  try {
    for (const direction of ['upload', 'download']) {
      const start = localPath => transfers.start('owner', direction, { path: 'item', localPath });
      await assert.rejects(start(join(fake.stateRoot, 'profile.json')), error => {
        assert.equal(error.code, 'PATH_NOT_ALLOWED');
        assert.match(error.message, direction === 'download' ? /download target/i : /upload source/i);
        assert.match(error.message, /localPath.*allowedLocalPaths/);
        assert.doesNotMatch(error.message, /directoryScope/);
        return true;
      });
      await assert.rejects(start('no-parent/item'), error => error.code === 'ENOENT'
        && (direction === 'download' ? /parent/i : /upload source/i).test(error.message));
      await assert.rejects(start('.'), error => /directory.*file/i.test(error.message)
        && !/overwrite|expectedVersion/.test(error.message));
    }
    assert.equal(fake.exchanges.length, 0);
  } finally { await fake.cleanup(); }
});

it('download enforces the local target overwrite contract', async () => {
  const { fake, transfers } = await buildHarness();
  try {
    const data = Buffer.alloc(300, 0x88);
    const name = 'target-dl-' + randomUUID() + '.bin';
    await writeSource(fake.workspace, name, data);
    const dest = join(fake.workspace, 'target-dl.bin');
    await writeFile(dest, Buffer.from('original local content'));
    // Existing target without overwrite: refusal that reports the observed version.
    await assert.rejects(transfers.download('session-a', { path: name, localPath: 'target-dl.bin' }),
      error => error.code === 'FILE_CONFLICT' && /l1-\d+:\d+(\.\d+)?/.test(error.message));
    // overwrite needs expectedVersion; expectedVersion needs overwrite.
    await assert.rejects(transfers.download('session-a', { path: name, localPath: 'target-dl.bin', overwrite: true }),
      error => error.code === 'INVALID_REQUEST');
    await assert.rejects(transfers.download('session-a', { path: name, localPath: 'target-dl.bin', expectedVersion: 'l1-1:2' }),
      error => error.code === 'INVALID_REQUEST');
    await assert.rejects(transfers.download('session-a', {
      path: name, localPath: 'target-dl.bin', overwrite: true, expectedVersion: 'l1-1:2',
    }), error => error.code === 'FILE_CONFLICT');
    // The observed version from the refusal message authorizes the replacement.
    let observed;
    await assert.rejects(transfers.download('session-a', { path: name, localPath: 'target-dl.bin' }),
      error => (observed = /l1-\d+:\d+(\.\d+)?/.exec(error.message)?.[0], true));
    const replaced = await transfers.download('session-a', {
      path: name, localPath: 'target-dl.bin', overwrite: true, expectedVersion: observed,
    });
    assert.equal(replaced.state, 'completed');
    const committed = await readFile(dest);
    assert.ok(committed.equals(data));
    // An overwrite bound to a version that no longer describes the target is refused.
    await writeFile(dest, Buffer.from('moved underneath'));
    await assert.rejects(transfers.download('session-a', {
      path: name, localPath: 'target-dl.bin', overwrite: true, expectedVersion: observed,
    }), error => error.code === 'FILE_CONFLICT');
  } finally { await fake.cleanup(); }
});

it('a local target appearing mid-download refuses the commit without clobbering', async () => {
  const { fake, transfers } = await buildHarness();
  try {
    const data = Buffer.alloc(CHUNK * 4, 0x99); // four fetches outrun a 1 s budget at 400 ms each
    const name = 'appear-dl-' + randomUUID() + '.bin';
    await writeSource(fake.workspace, name, data);
    fake.fetchDelayMs = 400;
    const partial = await transfers.download('session-a', {
      path: name, localPath: 'appear-dl.bin', chunkSize: CHUNK, budgetMs: 1000,
    });
    assert.equal(partial.state, 'transferring');
    fake.fetchDelayMs = 0;
    const intruder = Buffer.from('externally created');
    await writeFile(join(fake.workspace, 'appear-dl.bin'), intruder);
    await assert.rejects(transfers.resume('session-a', partial.transferId),
      error => error.code === 'FILE_CONFLICT');
    assert.deepEqual(await readFile(join(fake.workspace, 'appear-dl.bin')), intruder);
    // The failed receiver keeps its records; the formal target was never touched.
    const record = JSON.parse(await readFile(join(fake.stateRoot, 'local-state',
      createHash('sha256').update('identity-13').digest('hex').slice(0, 24),
      'transfers', partial.transferId, 'record.json'), 'utf8'));
    assert.equal(record.state, 'failed');
  } finally { await fake.cleanup(); }
});

it('downloads register their temporary in the ledger before creation and refuse over-quota cleanly', async () => {
  const { fake, transfers } = await buildHarness(2048);
  try {
    const data = Buffer.alloc(5000, 7);
    const name = 'quota-dl-' + randomUUID() + '.bin';
    await writeSource(fake.workspace, name, data);
    await assert.rejects(transfers.download('session-a', { path: name, localPath: 'quota-dl.bin', chunkSize: CHUNK }),
      error => error.code === 'WORKSPACE_QUOTA_EXCEEDED' && /Local.*remote_workspace.*includeStorage/.test(error.message));
    assert.deepEqual(await localTemps(fake.workspace), []);
    const { SpaceLedger } = await import('../build/services/space-ledger.js');
    const usage = await new SpaceLedger(localLedgerPath(fake), 2048).usage();
    assert.equal(usage.tempBytes, 0);
  } finally { await fake.cleanup(); }
});

it('committed downloads leave the space measurement and clean their registrations', async () => {
  const { fake, transfers } = await buildHarness(8192);
  try {
    const data = Buffer.alloc(3000, 9);
    for (const name of ['first-dl.bin', 'second-dl.bin']) {
      const source = 'committed-' + randomUUID() + '.bin';
      await writeSource(fake.workspace, source, data);
      const outcome = await transfers.download('session-a', { path: source, localPath: name, chunkSize: CHUNK });
      assert.equal(outcome.state, 'completed');
      assert.equal(outcome.bytesWritten, data.length);
      assert.deepEqual(await readFile(join(fake.workspace, name)), data);
    }
    // Both committed files together exceed half the limit: they must not be counted.
    const { SpaceLedger } = await import('../build/services/space-ledger.js');
    const usage = await new SpaceLedger(localLedgerPath(fake), 8192).usage();
    assert.equal(usage.tempBytes, 0);
    assert.equal(usage.resourceCount, 0);
    assert.deepEqual(await localTemps(fake.workspace), []);
  } finally { await fake.cleanup(); }
});

it('local ENOSPC while receiving maps to STORAGE_FULL, clears the temp and stays resumable', async () => {
  const { fake, transfers } = await buildHarness(1 << 20);
  const scratch = await open(join(fake.workspace, 'probe'), 'w');
  const handlePrototype = Object.getPrototypeOf(scratch);
  await scratch.close();
  const original = handlePrototype.write;
  try {
    const data = Buffer.alloc(CHUNK * 2 + 500, 5);
    const name = 'enospc-' + randomUUID() + '.bin';
    await writeSource(fake.workspace, name, data);
    let failed = false;
    handlePrototype.write = async function (buffer, ...rest) {
      if (!failed && buffer.length > 1000) {
        failed = true;
        throw Object.assign(new Error('simulated no space'), { code: 'ENOSPC' });
      }
      return original.call(this, buffer, ...rest);
    };
    await assert.rejects(transfers.download('session-a', { path: name, localPath: 'enospc.bin', chunkSize: CHUNK }),
      error => error.code === 'STORAGE_FULL');
    handlePrototype.write = original;
    assert.deepEqual(await localTemps(fake.workspace), []);
    const { SpaceLedger } = await import('../build/services/space-ledger.js');
    assert.equal((await new SpaceLedger(localLedgerPath(fake), 1 << 20).usage()).resourceCount, 0);
  } finally {
    handlePrototype.write = original;
    await fake.cleanup();
  }
});

it('download resume and status are session-scoped and unknown ids are refused', async () => {
  const { fake, transfers } = await buildHarness();
  try {
    const data = Buffer.alloc(CHUNK * 3, 0x11);
    const name = 'scope-dl-' + randomUUID() + '.bin';
    await writeSource(fake.workspace, name, data);
    fake.fetchDelayMs = 400;
    const partial = await transfers.download('session-a', { path: name, localPath: 'scope-dl.bin', chunkSize: CHUNK, budgetMs: 1000 });
    fake.fetchDelayMs = 0;
    await assert.rejects(transfers.resume('session-b', partial.transferId),
      error => error.code === 'TRANSFER_SCOPE_MISMATCH');
    await assert.rejects(transfers.status('session-b', partial.transferId),
      error => error.code === 'TRANSFER_SCOPE_MISMATCH');
    await assert.rejects(transfers.status('session-a', 'f'.repeat(32)),
      error => error.code === 'TRANSFER_NOT_FOUND');
    const done = await transfers.resume('session-a', partial.transferId);
    assert.equal(done.state, 'completed');
  } finally { await fake.cleanup(); }
});

for (const direction of ['upload', 'download']) {
  it('continuous background ' + direction + ' does not recover the prefix on each time slice', async t => {
    const { fake, transfers } = await buildHarness();
    try {
      const data = Buffer.alloc(CHUNK * 4, 0x75);
      await writeSource(fake.workspace, 'source.bin', data);
      const transfer = await transfers.start('session-a', direction, {
        path: direction === 'upload' ? 'target.bin' : 'source.bin',
        localPath: direction === 'upload' ? 'source.bin' : 'target.bin',
        chunkSize: CHUNK,
      });
      const block = direction === 'upload' ? 'transfer_block' : 'transfer_fetch';
      // Advance only at confirmed block boundaries, crossing 55 s four times.
      const now = Date.now;
      let elapsed = 0;
      t.mock.method(Date, 'now', () => now() + elapsed);
      const handle = fake.handle.bind(fake);
      fake.handle = async (action, input) => {
        const result = await handle(action, input);
        if (action === block) elapsed += 56_000;
        return result;
      };
      await transfers.runBackground('session-a', transfer.transferId, 'driver');
      assert.equal((await transfers.status('session-a', transfer.transferId)).state, 'completed');
      assert.ok((await readFile(join(fake.workspace, 'target.bin'))).equals(data));
      const count = action => fake.exchanges.filter(x => x.action === action).length;
      assert.equal(count(block), 4);
      assert.equal(count('transfer_verify'), 1);
      assert.equal(count('transfer_commit'), 1);
      assert.equal(count('transfer_resume'), 0);
    } finally { await fake.cleanup(); }
  });
}

// --- issue #15: cancellation, acknowledgement and pending discovery ---------

function localTransfersDir(fake) {
  return join(fake.stateRoot, 'local-state',
    createHash('sha256').update('identity-13').digest('hex').slice(0, 24), 'transfers');
}

/** Drive a multi-block download to a mid-transfer budget stop, unthrottled. */
async function downloadPartial(fake, transfers, name = 'cancel-dl.bin') {
  const data = Buffer.alloc(CHUNK * 4, 0x15);
  const source = 'cancel-src-' + randomUUID() + '.bin';
  await writeSource(fake.workspace, source, data);
  fake.fetchDelayMs = 400;
  const partial = await transfers.download('session-a', { path: source, localPath: name, chunkSize: CHUNK, budgetMs: 1000 });
  fake.fetchDelayMs = 0;
  assert.equal(partial.state, 'transferring');
  assert.equal(partial.budgetExhausted, true);
  return { partial, data };
}

it('cancelling a mid-flight upload stops at the remote evidence and never resurrects', async () => {
  const { fake, transfers } = await buildHarness();
  try {
    const data = Buffer.alloc(CHUNK * 3, 0x25);
    const source = await writeSource(fake.workspace, 'cancel-up-' + randomUUID() + '.bin', data);
    fake.failAt = { index: 1, mode: 'after' };
    let transferId;
    await assert.rejects(transfers.upload('session-a', {
      localPath: source.target, path: 'cancel-up-dest.bin', chunkSize: CHUNK,
    }), error => (transferId = error.transferId, true));
    fake.failAt = null;
    // The remote temp still holds the confirmed prefix.
    assert.ok(await stat(join(fake.workspace, '.ssh-mcp-upload-' + transferId)).then(() => true, () => false));
    const cancelled = await transfers.cancel('session-a', transferId);
    assert.equal(cancelled.state, 'cancelled');
    assert.ok(cancelled.message !== undefined);
    // The uncommitted remote temp is gone and the transfer never resumes.
    await assert.rejects(stat(join(fake.workspace, '.ssh-mcp-upload-' + transferId)),
      error => error.code === 'ENOENT');
    const again = await transfers.cancel('session-a', transferId);
    assert.equal(again.state, 'cancelled');
    const dead = await transfers.resume('session-a', transferId);
    assert.equal(dead.state, 'cancelled'); // resume observes the stop, sends nothing
    const blocksAfterCancel = fake.exchanges.filter(exchange => exchange.action === 'transfer_block').length;
    await transfers.resume('session-a', transferId).catch(() => undefined);
    assert.equal(fake.exchanges.filter(exchange => exchange.action === 'transfer_block').length, blocksAfterCancel,
      'no blocks may move after the cancel');
    // A committed upload is never rolled back by a late cancel.
    const done = await transfers.upload('session-a', {
      localPath: source.target, path: 'cancel-up-dest2.bin', chunkSize: CHUNK });
    assert.equal(done.state, 'completed');
    const kept = await transfers.cancel('session-a', done.transferId);
    assert.equal(kept.state, 'completed');
    assert.ok((await readFile(join(fake.workspace, 'cancel-up-dest2.bin'))).equals(data));
  } finally { await fake.cleanup(); }
});

it('cancelling a mid-flight download releases the local temp, manifest and ledger', async () => {
  const { fake, transfers } = await buildHarness();
  try {
    const { partial } = await downloadPartial(fake, transfers);
    const temp = join(fake.workspace, '.ssh-mcp-download-' + partial.transferId);
    assert.ok(await stat(temp).then(() => true, () => false));
    const cancelled = await transfers.cancel('session-a', partial.transferId);
    assert.equal(cancelled.state, 'cancelled');
    // The uncommitted receiver data is released immediately.
    await assert.rejects(stat(temp), error => error.code === 'ENOENT');
    assert.deepEqual(await localTemps(fake.workspace), []);
    await assert.rejects(stat(join(localTransfersDir(fake), partial.transferId, 'chunks.jsonl')),
      error => error.code === 'ENOENT');
    const { SpaceLedger } = await import('../build/services/space-ledger.js');
    assert.equal((await new SpaceLedger(localLedgerPath(fake), 10 * 1024 ** 3).usage()).resourceCount, 0);
    // Repeated cancels and resumes stay idempotent and dead.
    assert.equal((await transfers.cancel('session-a', partial.transferId)).state, 'cancelled');
    const fetchesAfterCancel = fake.exchanges.filter(exchange => exchange.action === 'transfer_fetch').length;
    const resumed = await transfers.resume('session-a', partial.transferId);
    assert.equal(resumed.state, 'cancelled');
    assert.equal(fake.exchanges.filter(exchange => exchange.action === 'transfer_fetch').length, fetchesAfterCancel,
      'no fetch may move after the cancel');
    // The formal target never appeared.
    await assert.rejects(stat(join(fake.workspace, 'cancel-dl.bin')), error => error.code === 'ENOENT');
  } finally { await fake.cleanup(); }
});

it('cancelling a committed download reports completion instead of a rollback', async () => {
  const { fake, transfers } = await buildHarness();
  try {
    const data = Buffer.alloc(500, 0x35);
    const source = 'committed-cancel-' + randomUUID() + '.bin';
    await writeSource(fake.workspace, source, data);
    const done = await transfers.download('session-a', { path: source, localPath: 'committed-cancel.bin', chunkSize: CHUNK });
    assert.equal(done.state, 'completed');
    const observed = await transfers.cancel('session-a', done.transferId);
    assert.equal(observed.state, 'completed');
    assert.ok((await readFile(join(fake.workspace, 'committed-cancel.bin'))).equals(data));
  } finally { await fake.cleanup(); }
});

it('cancelling a download in the commit window reconciles by evidence', async () => {
  const { fake, transfers } = await buildHarness();
  try {
    const { partial, data } = await downloadPartial(fake, transfers, 'window.bin');
    const directory = join(localTransfersDir(fake), partial.transferId);
    const temp = join(fake.workspace, '.ssh-mcp-download-' + partial.transferId);
    const info = await stat(temp);
    const intent = { schemaVersion: 1, targetPath: join(fake.workspace, 'window.bin'),
      expectedVersion: null, overwrite: false, create: false,
      tempIdentity: `${info.dev}:${info.ino}`,
      totalSha256: createHash('sha256').update(data).digest('hex'), totalBytes: data.length, plannedAt: Date.now() };
    const markCommitting = async () => {
      const record = JSON.parse(await readFile(join(directory, 'record.json'), 'utf8'));
      record.state = 'committing';
      await writeFile(join(directory, 'record.json'), JSON.stringify(record));
      await writeFile(join(directory, 'intent.json'), JSON.stringify(intent));
    };
    // Window A: the intent exists but the publish never happened (temp still
    // there) -- the cancel is safe and releases the data.
    await markCommitting();
    const stopped = await transfers.cancel('session-a', partial.transferId);
    assert.equal(stopped.state, 'cancelled');
    await assert.rejects(stat(temp), error => error.code === 'ENOENT');
    await assert.rejects(stat(join(fake.workspace, 'window.bin')), error => error.code === 'ENOENT');
  } finally { await fake.cleanup(); }
});

it('a committed-but-unreceipted download completes through cancel and is never rolled back', async () => {
  const { fake, transfers } = await buildHarness();
  try {
    const data = Buffer.alloc(CHUNK + 700, 0x45);
    const source = 'window2-' + randomUUID() + '.bin';
    await writeSource(fake.workspace, source, data);
    const done = await transfers.download('session-a', { path: source, localPath: 'window2.bin', chunkSize: CHUNK });
    assert.equal(done.state, 'completed');
    const directory = join(localTransfersDir(fake), done.transferId);
    const target = join(fake.workspace, 'window2.bin');
    // Simulate the crash window after the rename: drop the receipt, rewind the
    // record into committing, and keep only the intent as evidence.
    const { unlink } = await import('node:fs/promises');
    await unlink(join(directory, 'receipt.json'));
    const info = await stat(target);
    const intent = { schemaVersion: 1, targetPath: target, expectedVersion: null, overwrite: false, create: false,
      tempIdentity: `${info.dev}:${info.ino}`, totalSha256: createHash('sha256').update(data).digest('hex'),
      totalBytes: data.length, plannedAt: Date.now() };
    await writeFile(join(directory, 'intent.json'), JSON.stringify(intent));
    const record = JSON.parse(await readFile(join(directory, 'record.json'), 'utf8'));
    record.state = 'committing';
    await writeFile(join(directory, 'record.json'), JSON.stringify(record));
    const reconciled = await transfers.cancel('session-a', done.transferId);
    assert.equal(reconciled.state, 'completed');
    assert.ok((await readFile(target)).equals(data));
    assert.ok(await stat(join(directory, 'receipt.json')).then(() => true, () => false));
  } finally { await fake.cleanup(); }
});

it('cancel refuses an unverifiable commit window without deleting data', async () => {
  const { fake, transfers } = await buildHarness();
  try {
    const { partial } = await downloadPartial(fake, transfers, 'window3.bin');
    const directory = join(localTransfersDir(fake), partial.transferId);
    const temp = join(fake.workspace, '.ssh-mcp-download-' + partial.transferId);
    const info = await stat(temp);
    // The temp vanished and the target is somebody else's object: no evidence.
    await rm(temp);
    const intent = { schemaVersion: 1, targetPath: join(fake.workspace, 'window3.bin'),
      expectedVersion: null, overwrite: false, create: false,
      tempIdentity: `${info.dev}:${info.ino}`, totalSha256: 'f'.repeat(64), totalBytes: 12345, plannedAt: Date.now() };
    const record = JSON.parse(await readFile(join(directory, 'record.json'), 'utf8'));
    record.state = 'committing';
    await writeFile(join(directory, 'record.json'), JSON.stringify(record));
    await writeFile(join(directory, 'intent.json'), JSON.stringify(intent));
    await assert.rejects(transfers.cancel('session-a', partial.transferId),
      error => error.code === 'TRANSFER_STATE_UNKNOWN');
    // Nothing was deleted or rewritten while the outcome stayed unknown.
    assert.equal(JSON.parse(await readFile(join(directory, 'record.json'), 'utf8')).state, 'committing');
  } finally { await fake.cleanup(); }
});

it('cancel refuses an unknown local outcome and leaves the data for inspection', async () => {
  const { fake, transfers } = await buildHarness();
  try {
    const { partial } = await downloadPartial(fake, transfers, 'unknown.bin');
    const directory = join(localTransfersDir(fake), partial.transferId);
    const temp = join(fake.workspace, '.ssh-mcp-download-' + partial.transferId);
    const record = JSON.parse(await readFile(join(directory, 'record.json'), 'utf8'));
    record.state = 'unknown';
    await writeFile(join(directory, 'record.json'), JSON.stringify(record));
    await assert.rejects(transfers.cancel('session-a', partial.transferId),
      error => error.code === 'TRANSFER_STATE_UNKNOWN');
    assert.ok(await stat(temp).then(() => true, () => false), 'unverified data must survive the refusal');
  } finally { await fake.cleanup(); }
});

it('a verification interrupted by shutdown does not fail a resumable download', async () => {
  const { fake, transfers } = await buildHarness();
  try {
    const { partial } = await downloadPartial(fake, transfers, 'verify-stop.bin');
    const id = partial.transferId;
    const controller = new AbortController();
    const originalVerify = fake.verify.bind(fake);
    fake.verify = async () => {
      controller.abort();
      throw Object.assign(new Error('stopped'), { code: 'SSH_DISCONNECTED' });
    };
    await assert.rejects(transfers.resume('session-a', id, undefined, true, { signal: controller.signal }));
    fake.verify = originalVerify;
    const saved = JSON.parse(await readFile(join(localTransfersDir(fake), id, 'record.json'), 'utf8'));
    assert.equal(saved.state, 'transferring');
    assert.equal(saved.confirmedOffset, saved.totalBytes);
    assert.equal((await transfers.resume('session-a', id)).state, 'completed');
  } finally { await fake.cleanup(); }
});

it('ack reconciles a published background download when the host stopped during verify', async () => {
  const { fake, transfers } = await buildHarness();
  try {
    const { partial } = await downloadPartial(fake, transfers, 'tail-stop.bin');
    const id = partial.transferId;
    const path = join(localTransfersDir(fake), id, 'record.json');
    const record = JSON.parse(await readFile(path, 'utf8'));
    await writeFile(path, JSON.stringify({ ...record, background: true }));
    const controller = new AbortController();
    const verify = fake.verify.bind(fake);
    fake.verify = async request => {
      const result = await verify(request);
      controller.abort();
      return result;
    };
    await transfers.runBackground('session-a', id, 'tail-stop', { signal: controller.signal })
      .catch(error => { if (error !== controller.signal.reason) throw error; });
    assert.equal((await transfers.status('session-a', id)).state, 'completed');
    assert.equal(fake.load(id).state, 'verifying');
    const before = fake.exchanges.length;
    assert.equal((await transfers.acknowledge('session-a', id)).acknowledged, true);
    assert.equal(fake.load(id).state, 'completed');
    assert.ok(!fake.exchanges.slice(before).some(e => e.action === 'transfer_fetch'));
    assert.equal((await transfers.acknowledge('session-a', id)).acknowledged, true);
  } finally { await fake.cleanup(); }
});

it('upload acknowledgement uses the locked remote result in one exchange and checks its identity', async () => {
  const { fake, transfers } = await buildHarness();
  try {
    const source = await writeSource(fake.workspace, 'local.bin', Buffer.from('hello'));
    const { transferId } = await transfers.upload('session-a', { localPath: source.target, path: 'remote.bin' });
    const ack = fake.ackAction.bind(fake);
    fake.ackAction = async request => ({ ...await ack(request), transferId: 'wrong' });
    await assert.rejects(transfers.acknowledge('session-a', transferId), { code: 'INVALID_HELPER_RESPONSE' });
    assert.equal((await transfers.pending('session-a')).length, 1);
    fake.ackAction = ack;
    const before = fake.exchanges.length;
    const result = await transfers.acknowledge('session-a', transferId);
    assert.deepEqual(result, { acknowledged: true, state: 'completed', transferId });
    assert.deepEqual(fake.exchanges.slice(before).map(e => e.action), ['transfer_ack']);
  } finally { await fake.cleanup(); }
});

it('only a dispatched transfer ack turns transport failure into an uncertain outcome', async () => {
  const { fake, transfers } = await buildHarness();
  try {
    const source = await writeSource(fake.workspace, 'source.bin', Buffer.from('test'));
    const { transferId } = await transfers.upload('session-a', { localPath: source.target, path: 'target.bin' });
    const signal = new AbortController().signal;
    const failure = Object.assign(new Error('connection failed'), { retriable: true, code: 'CONNECTION_ERROR' });
    const exchange = transfers.remote.exchange.bind(transfers.remote);
    transfers.remote.exchange = async () => { throw failure; };
    await assert.rejects(transfers.acknowledge('session-a', transferId, signal), { code: 'CONNECTION_ERROR' });
    transfers.remote.exchange = exchange;
    fake.ackAction = async () => { throw failure; };
    await assert.rejects(transfers.acknowledge('session-a', transferId, signal), { code: 'ACK_OUTCOME_UNKNOWN' });
    assert.equal((await transfers.pending('session-a')).length, 1);
  } finally { await fake.cleanup(); }
});

it('ack cancellation blocks download commit replay after the first exchange', async () => {
  const { fake, transfers } = await buildHarness();
  try {
    await writeSource(fake.workspace, 'remote.bin', Buffer.from('hello'));
    const { transferId } = await transfers.download('session-a', { localPath: 'local.bin', path: 'remote.bin' });
    fake.load(transferId).state = 'verifying';
    const controller = new AbortController();
    const ack = fake.ackAction.bind(fake);
    fake.ackAction = request => { controller.abort(); return ack(request); };
    const before = fake.exchanges.length;
    await assert.rejects(transfers.acknowledge('session-a', transferId, controller.signal),
      { code: 'ACK_OUTCOME_UNKNOWN' });
    assert.deepEqual(fake.exchanges.slice(before).map(e => e.action), ['transfer_ack']);
    assert.equal((await transfers.pending('session-a')).length, 1);
    fake.ackAction = ack;
    assert.equal((await transfers.acknowledge('session-a', transferId)).state, 'completed');
  } finally { await fake.cleanup(); }
});

it('acknowledgement consumes terminal results only and stays idempotent', async () => {
  const { fake, transfers } = await buildHarness();
  try {
    const { partial } = await downloadPartial(fake, transfers, 'ack-dl.bin');
    // An in-flight transfer cannot be acknowledged.
    await assert.rejects(transfers.acknowledge('session-a', partial.transferId),
      error => error.code === 'TRANSFER_NOT_FINISHED');
    await assert.rejects(stat(join(localTransfersDir(fake), partial.transferId, 'ack.json')),
      error => error.code === 'ENOENT');
    const done = await transfers.resume('session-a', partial.transferId);
    assert.equal(done.state, 'completed');
    const acked = await transfers.acknowledge('session-a', partial.transferId);
    assert.equal(acked.acknowledged, true);
    assert.equal(acked.state, 'completed');
    const stored = JSON.parse(await readFile(join(localTransfersDir(fake), partial.transferId, 'ack.json'), 'utf8'));
    assert.equal(stored.transferId, partial.transferId);
    assert.equal(stored.state, 'completed');
    assert.equal((await transfers.acknowledge('session-a', partial.transferId)).acknowledged, true);
    // A cancelled transfer result is equally consumable.
    const { partial: second } = await downloadPartial(fake, transfers, 'ack-cancel.bin');
    await transfers.cancel('session-a', second.transferId);
    const cancelledAck = await transfers.acknowledge('session-a', second.transferId);
    assert.equal(cancelledAck.state, 'cancelled');
    // Session ownership applies to acknowledgements.
    await assert.rejects(transfers.acknowledge('session-b', partial.transferId),
      error => error.code === 'TRANSFER_SCOPE_MISMATCH');
  } finally { await fake.cleanup(); }
});

it('pending lists this session unacknowledged transfers only', async () => {
  const { fake, transfers } = await buildHarness();
  try {
    fake.activeLimit = 3; // this scenario tracks three concurrent registrations
    const { partial: mine } = await downloadPartial(fake, transfers, 'pending-a.bin');
    const uploadSource = await writeSource(fake.workspace, 'pending-up-' + randomUUID() + '.bin', Buffer.alloc(CHUNK * 2, 3));
    fake.fetchDelayMs = 400; fake.blockDelayMs = 400;
    const upload = await transfers.upload('session-a', {
      localPath: uploadSource.target, path: 'pending-up-dest.bin', chunkSize: CHUNK, budgetMs: 1000 });
    fake.fetchDelayMs = 0; fake.blockDelayMs = 0;
    const otherData = Buffer.alloc(CHUNK * 4, 4);
    const otherSource = 'pending-other-' + randomUUID() + '.bin';
    await writeSource(fake.workspace, otherSource, otherData);
    fake.fetchDelayMs = 400;
    await transfers.download('session-b', { path: otherSource, localPath: 'pending-b.bin', chunkSize: CHUNK, budgetMs: 1000 });
    fake.fetchDelayMs = 0;
    let pending = await transfers.pending('session-a');
    assert.deepEqual(pending.map(entry => entry.transferId).sort(), [upload.transferId, mine.transferId].sort());
    const mineEntry = pending.find(entry => entry.transferId === mine.transferId);
    assert.equal(mineEntry.direction, 'download');
    assert.equal(mineEntry.state, 'transferring');
    assert.ok(mineEntry.localPath.endsWith('pending-a.bin'));
    assert.ok(mineEntry.createdAt);
    // Acknowledging removes the entry; the other session's transfer never shows.
    const finished = await transfers.resume('session-a', upload.transferId);
    assert.equal(finished.state, 'completed');
    await transfers.acknowledge('session-a', upload.transferId);
    pending = await transfers.pending('session-a');
    assert.deepEqual(pending.map(entry => entry.transferId), [mine.transferId]);
  } finally { await fake.cleanup(); }
});

it('pending tolerates broken registrations through registry issues', async () => {
  const { fake, transfers } = await buildHarness();
  try {
    const { partial } = await downloadPartial(fake, transfers, 'pending-broken.bin');
    // A well-formed identifier directory without its registration file.
    await mkdir(join(localTransfersDir(fake), 'f'.repeat(32)));
    const pending = await transfers.pending('session-a');
    assert.deepEqual(pending.map(entry => entry.transferId), [partial.transferId]);
    assert.equal(transfers.transferRegistryIssues.length, 1);
    assert.equal(transfers.transferRegistryIssues[0].code, 'TRANSFER_NOT_FOUND');
  } finally { await fake.cleanup(); }
});

// --- upload-side local record lifecycle (review R1/R2/R9) ----------------------

const DAY_MS = 86400000;

it('upload registrations carry the same expiresAt TTL as downloads and refresh it on resume', async () => {
  const { fake, transfers } = await buildHarness();
  try {
    const source = await writeSource(fake.workspace, 'ttl-up-' + randomUUID() + '.bin', Buffer.alloc(CHUNK * 4, 0x1a));
    fake.blockDelayMs = 400;
    const partial = await transfers.upload('session-a', {
      localPath: source.target, path: 'ttl-up-dest.bin', chunkSize: CHUNK, budgetMs: 1000,
    });
    assert.equal(partial.state, 'transferring');
    fake.blockDelayMs = 0;
    const recordPath = join(localTransfersDir(fake), partial.transferId, 'record.json');
    const record = JSON.parse(await readFile(recordPath, 'utf8'));
    assert.equal(typeof record.expiresAt, 'number', 'upload records must record their TTL');
    assert.ok(record.expiresAt > Date.now() + 2 * DAY_MS, 'the TTL is the 3-day transfer window');
    assert.ok(record.expiresAt <= Date.now() + 3 * DAY_MS + 60_000);
    // Simulate elapsed time, then resume: the mirror TTL refreshes like the
    // download driver refreshes it per block.
    record.expiresAt = Date.now() - DAY_MS;
    await writeFile(recordPath, JSON.stringify(record));
    await transfers.resume('session-a', partial.transferId);
    const refreshed = JSON.parse(await readFile(recordPath, 'utf8'));
    assert.ok(refreshed.expiresAt > Date.now() + 2 * DAY_MS, 'resume refreshes the mirrored expiry');
  } finally { await fake.cleanup(); }
});

it('a remotely reclaimed upload converges the local record to failed and stays consumable', async () => {
  const { fake, transfers } = await buildHarness();
  try {
    const data = Buffer.alloc(200, 0x1b);
    const source = await writeSource(fake.workspace, 'reclaim-up-' + randomUUID() + '.bin', data);
    const first = await transfers.upload('session-a', {
      localPath: source.target, path: 'reclaim-up-dest.bin', chunkSize: CHUNK, budgetMs: 1000 });
    const second = await transfers.upload('session-a', {
      localPath: source.target, path: 'reclaim-up-dest2.bin', chunkSize: CHUNK, budgetMs: 1000 });
    // The remote retention (#16) reclaimed both registrations after 3 days.
    fake.records.delete(first.transferId);
    fake.records.delete(second.transferId);
    // resume reports the expiry and CONVERGES the local mirror to a terminal
    // failure instead of leaving a zombie pending that fails every session.
    await assert.rejects(transfers.resume('session-a', first.transferId),
      error => error.code === 'REQUEST_EXPIRED_OR_UNKNOWN');
    let record = JSON.parse(await readFile(join(localTransfersDir(fake), first.transferId, 'record.json'), 'utf8'));
    assert.equal(record.state, 'failed');
    assert.equal(record.error.code, 'REQUEST_EXPIRED_OR_UNKNOWN');
    assert.ok(record.completedAt > 0);
    // cancel converges the same way.
    await assert.rejects(transfers.cancel('session-a', second.transferId),
      error => error.code === 'REQUEST_EXPIRED_OR_UNKNOWN');
    record = JSON.parse(await readFile(join(localTransfersDir(fake), second.transferId, 'record.json'), 'utf8'));
    assert.equal(record.state, 'failed');
    assert.equal(record.error.code, 'REQUEST_EXPIRED_OR_UNKNOWN');
    // The converged record stays visible in pending until consumed...
    let pending = await transfers.pending('session-a');
    assert.deepEqual(pending.map(entry => entry.transferId).sort(), [first.transferId, second.transferId].sort());
    // ...and acknowledging it works even though the remote record is gone.
    const acked = await transfers.acknowledge('session-a', first.transferId);
    assert.equal(acked.acknowledged, true);
    assert.equal(acked.state, 'failed');
    assert.ok(await stat(join(localTransfersDir(fake), first.transferId, 'ack.json')).then(() => true, () => false));
    assert.equal((await transfers.acknowledge('session-a', first.transferId)).acknowledged, true, 'idempotent');
    pending = await transfers.pending('session-a');
    assert.deepEqual(pending.map(entry => entry.transferId), [second.transferId]);
  } finally { await fake.cleanup(); }
});

it('insufficient download commit evidence stays unknown: not failed, not acknowledged, not cancelled', async () => {
  const { fake, transfers } = await buildHarness();
  try {
    const { partial } = await downloadPartial(fake, transfers, 'unknown-evidence.bin');
    const directory = join(localTransfersDir(fake), partial.transferId);
    // Crash shape: the record sits in the commit window but neither the
    // target nor the temp matches the persisted intent -- no proof either way.
    await rm(join(fake.workspace, '.ssh-mcp-download-' + partial.transferId));
    const intent = { schemaVersion: 1, targetPath: join(fake.workspace, 'unknown-evidence.bin'),
      expectedVersion: null, overwrite: false, create: false,
      tempIdentity: '9:9', totalSha256: 'f'.repeat(64), totalBytes: 12345, plannedAt: Date.now() };
    const record = JSON.parse(await readFile(join(directory, 'record.json'), 'utf8'));
    record.state = 'committing';
    await writeFile(join(directory, 'record.json'), JSON.stringify(record));
    await writeFile(join(directory, 'intent.json'), JSON.stringify(intent));
    await assert.rejects(transfers.resume('session-a', partial.transferId),
      error => error.code === 'TRANSFER_STATE_UNKNOWN');
    const after = JSON.parse(await readFile(join(directory, 'record.json'), 'utf8'));
    assert.equal(after.state, 'unknown', 'unprovable outcomes must not collapse into failed');
    assert.equal(after.error.code, 'TRANSFER_STATE_UNKNOWN');
    assert.ok(after.completedAt > 0);
    // The unknown defence line is reachable: neither ack nor cancel consume it.
    await assert.rejects(transfers.acknowledge('session-a', partial.transferId),
      error => error.code === 'TRANSFER_STATE_UNKNOWN');
    await assert.rejects(transfers.cancel('session-a', partial.transferId),
      error => error.code === 'TRANSFER_STATE_UNKNOWN');
    // A later resume only observes the unknown outcome, never re-drives it.
    const fetches = fake.exchanges.filter(exchange => exchange.action === 'transfer_fetch').length;
    const observed = await transfers.resume('session-a', partial.transferId);
    assert.equal(observed.state, 'unknown');
    assert.equal(fake.exchanges.filter(exchange => exchange.action === 'transfer_fetch').length, fetches,
      'an unknown outcome must not move more blocks');
  } finally { await fake.cleanup(); }
});

it('a corrupted ack.json keeps the transfer pending with an INVALID_ACKNOWLEDGEMENT issue', async () => {
  const { fake, transfers } = await buildHarness();
  try {
    const { partial } = await downloadPartial(fake, transfers, 'pending-corrupt-ack.bin');
    const ackPath = join(localTransfersDir(fake), partial.transferId, 'ack.json');
    // Torn/garbled JSON: same treatment as an invalid acknowledgement -- the
    // transfer stays pending and the defect is reported, never hidden.
    await writeFile(ackPath, '{"transferId": "not json', 'utf8');
    let pending = await transfers.pending('session-a');
    assert.deepEqual(pending.map(entry => entry.transferId), [partial.transferId]);
    assert.deepEqual(transfers.transferRegistryIssues,
      [{ transferId: partial.transferId, code: 'INVALID_ACKNOWLEDGEMENT' }]);
    // Well-formed JSON naming a different transfer: the existing locked shape.
    await writeFile(ackPath, JSON.stringify({ transferId: 'f'.repeat(32), acknowledgedAt: new Date().toISOString() }));
    pending = await transfers.pending('session-a');
    assert.deepEqual(pending.map(entry => entry.transferId), [partial.transferId]);
    assert.equal(transfers.transferRegistryIssues[0].code, 'INVALID_ACKNOWLEDGEMENT');
  } finally { await fake.cleanup(); }
});

it('pendingAcross lists unacknowledged transfers from every session for removal checks', async () => {
  const stateRoot = await mkdtemp(join(tmpdir(), 'ssh-mcp-transfers-across-'));
  try {
    const offline = { async call() { throw new Error('No remote calls'); }, async localPath() { throw new Error('No remote calls'); } };
    const config = { workspaceId: 'ws-across', identity: 'identity-across', profilePath: join(stateRoot, 'profile.json'),
      localStateDir: join(stateRoot, 'local') };
    const transfers = new TransferService(offline, config, offline);
    const identityDirectory = join(config.localStateDir, createHash('sha256').update(config.identity).digest('hex').slice(0, 24));
    const record = transferId => ({ schemaVersion: 1, transferId, workspaceId: config.workspaceId,
      sessionId: 'session-' + transferId[0], direction: 'upload', localPath: 'x', remotePath: '/x',
      totalBytes: 1, totalSha256: '0'.repeat(64), chunkSize: 1, overwrite: false, create: true,
      expectedVersion: null, createdAt: new Date().toISOString() });
    for (const id of ['a'.repeat(32), 'b'.repeat(32)]) {
      await mkdir(join(identityDirectory, 'transfers', id), { recursive: true });
      await writeFile(join(identityDirectory, 'transfers', id, 'record.json'), JSON.stringify(record(id)));
    }
    assert.deepEqual((await transfers.pending('session-a')).map(entry => entry.transferId), ['a'.repeat(32)]);
    assert.deepEqual((await transfers.pendingAcross()).map(entry => entry.transferId).sort(), ['a'.repeat(32), 'b'.repeat(32)],
      'removal checks see every session, not just the current one');
    await writeFile(join(identityDirectory, 'transfers', 'a'.repeat(32), 'ack.json'),
      JSON.stringify({ transferId: 'a'.repeat(32), state: 'completed', acknowledgedAt: new Date().toISOString() }));
    assert.deepEqual((await transfers.pendingAcross()).map(entry => entry.transferId), ['b'.repeat(32)]);
  } finally { await rm(stateRoot, { recursive: true, force: true }); }
});

it('a background cancellation in an unverifiable commit window remains unknown and cannot be acknowledged', async () => {
  const { fake, transfers } = await buildHarness();
  try {
    const { partial } = await downloadPartial(fake, transfers, 'background-unknown.bin');
    const directory = join(localTransfersDir(fake), partial.transferId);
    const record = JSON.parse(await readFile(join(directory, 'record.json'), 'utf8'));
    record.background = true; record.state = 'committing';
    await writeFile(join(directory, 'record.json'), JSON.stringify(record));
    await writeFile(join(directory, 'intent.json'), JSON.stringify({ tempIdentity: 'missing-object', totalBytes: record.totalBytes, totalSha256: record.totalSha256 }));
    await rm(record.tempPath);
    await writeFile(join(directory, 'cancel.json'), '{}');
    await writeFile(join(directory, 'driver.json'), JSON.stringify({ pid: process.pid, token: 'unknown-test' }));
    await transfers.runBackground('session-a', partial.transferId, 'unknown-test');
    assert.equal((await transfers.status('session-a', partial.transferId)).state, 'unknown');
    await assert.rejects(transfers.cancel('session-a', partial.transferId), e => e.code === 'TRANSFER_STATE_UNKNOWN');
    await assert.rejects(transfers.acknowledge('session-a', partial.transferId), e => e.code === 'TRANSFER_STATE_UNKNOWN');
  } finally { await fake.cleanup(); }
});
