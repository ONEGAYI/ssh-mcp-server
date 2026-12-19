// Filesystem-backed fake SSH transfer boundary shared by in-process test
// runtimes and child-process preloads. It preserves the wire-level contract of
// the real helper (register/start/resume/block/fetch/verify/commit/cancel/ack)
// so TransferService logic is exercised without an SSH hop.
import { appendFile, mkdir, open, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';

const digest = data => createHash('sha256').update(data).digest('hex');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const missing = error => error.code === 'ENOENT';
const alive = pid => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === 'ESRCH') return false;
    throw error;
  }
};

export function readRemoteAudit(root) {
  try {
    const text = readFileSync(join(root, 'remote-audit.jsonl'), 'utf8');
    return text.trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

export function createFakeTransferRemote(root, options = {}) {
  const env = options.env ?? process.env;
  const stateDir = join(root, 'remote');
  const sourceFile = join(root, 'remote-source.bin');
  const targetFile = join(root, 'remote-target.bin');
  const stateFile = id => join(stateDir, id + '.json');
  const binaryFile = id => join(stateDir, id + '.bin');
  const auditFile = join(root, 'remote-audit.jsonl');
  const registrationsFile = join(root, 'registrations.log');
  const opts = {
    registerDelayMs: options.registerDelayMs ?? 250,
    blockDelayMs: options.blockDelayMs ?? 120,
    fetchDelayMs: options.fetchDelayMs ?? 120,
    registerDelay: options.registerDelay !== undefined ? options.registerDelay : undefined,
    blockDelay: options.blockDelay !== undefined ? options.blockDelay : undefined,
    fetchDelay: options.fetchDelay !== undefined ? options.fetchDelay : undefined,
    lostRegister: options.lostRegister ?? env.SSH_MCP_BACKGROUND_LOST_REGISTER === '1',
    lostVerify: options.lostVerify ?? env.SSH_MCP_BACKGROUND_LOST_VERIFY === '1',
    lostStart: options.lostStart ?? env.SSH_MCP_BACKGROUND_LOST_START === '1',
    rejectRegister: options.rejectRegister,
  };
  let counter = 0;

  const audit = async entry => {
    await mkdir(root, { recursive: true });
    await appendFile(auditFile, JSON.stringify(entry) + '\n');
  };
  const save = async record => {
    await mkdir(stateDir, { recursive: true });
    // Polling must observe either snapshot, never an in-place truncated file.
    const target = stateFile(record.transferId);
    const temp = target + '.' + randomUUID();
    await writeFile(temp, JSON.stringify(record));
    await rename(temp, target);
  };
  const load = async id => JSON.parse(await readFile(stateFile(id), 'utf8'));
  const describe = record => ({ ...record, sha256: record.totalSha256 });

  const checkScope = (record, request) => {
    if (request.sessionId && request.sessionId !== record.sessionId) {
      throw Object.assign(new Error('Transfer belongs to another conversation'), { code: 'TRANSFER_SCOPE_MISMATCH' });
    }
  };

  const register = async request => {
    if (opts.rejectRegister) {
      const error = typeof opts.rejectRegister === 'function' ? opts.rejectRegister(request) : opts.rejectRegister;
      if (error) throw error;
    }
    if (opts.registerDelay) await sleep(opts.registerDelay);
    if (opts.registerDelayMs) await sleep(opts.registerDelayMs);
    const id = request.transferId && /^[a-f0-9]{32}$/.test(request.transferId)
      ? request.transferId
      : String(++counter).padStart(32, '0');
    let existing;
    try { existing = await load(id); }
    catch (error) { if (!missing(error)) throw error; }
    if (existing) return describe(existing);
    let record;
    if (request.direction === 'download') {
      let source;
      try { source = await readFile(sourceFile); }
      catch (error) {
        if (missing(error)) throw Object.assign(new Error('Remote source file is missing'), { code: 'FILE_NOT_FOUND' });
        throw error;
      }
      record = { ...request, transferId: id, state: 'prepared', confirmedOffset: 0,
        totalBytes: source.length, totalSha256: digest(source), sourceVersion: 'm1-fixture', chunkCount: 0 };
    } else {
      record = { ...request, transferId: id, state: 'prepared', confirmedOffset: 0,
        totalBytes: request.totalBytes, totalSha256: request.totalSha256, chunkCount: 0 };
    }
    await save(record);
    await appendFile(registrationsFile, id + '\n');
    await audit({ action: 'transfer_register', transferId: id, direction: record.direction,
      targetPath: record.targetPath, sourcePath: record.sourcePath, chunkSize: record.chunkSize });
    if (opts.lostRegister) {
      throw Object.assign(new Error('Lost registration response'), { code: 'COMMAND_TIMEOUT', retriable: true });
    }
    return describe(record);
  };

  const exchange = async (action, input) => {
    const split = input.indexOf(10);
    const request = JSON.parse(split < 0 ? input.toString('utf8') : input.subarray(0, split).toString('utf8'));
    if (action === 'transfer_register') return register(request);
    const record = await load(request.transferId);
    checkScope(record, request);
    if (action === 'transfer_status') return describe(record);
    if (action === 'transfer_start' || action === 'transfer_resume') {
      if (action === 'transfer_start' && opts.lostStart && !record.startFaultInjected) {
        record.startFaultInjected = true;
        await save(record);
        throw Object.assign(new Error('Start request was not executed'), { code: 'COMMAND_TIMEOUT', retriable: true });
      }
      if (action === 'transfer_resume' && record.state === 'prepared') {
        throw Object.assign(new Error('Prepared transfer must start first'), { code: 'INVALID_STATE' });
      }
      if (record.driverPid && record.driverPid !== process.pid && alive(record.driverPid)) {
        throw Object.assign(new Error('Two simultaneous transfer drivers'), { code: 'TRANSFER_DRIVER_CONFLICT' });
      }
      record.driverPid = process.pid;
      if (record.state === 'prepared') record.state = 'transferring';
      await save(record);
      return describe(record);
    }
    if (action === 'transfer_block') {
      if (opts.blockDelay) await sleep(opts.blockDelay);
      else if (opts.blockDelayMs) await sleep(opts.blockDelayMs);
      const payload = input.subarray(split + 1);
      await audit({ action: 'transfer_block', transferId: request.transferId,
        offset: request.offset, size: request.size, pid: process.pid });
      if (digest(payload) !== request.sha256 || request.offset !== record.confirmedOffset) {
        throw Object.assign(new Error('Invalid block or duplicate writer'), { code: 'BLOCK_CONFLICT' });
      }
      const handle = await open(binaryFile(record.transferId), record.confirmedOffset ? 'r+' : 'w');
      try { await handle.write(payload, 0, payload.length, request.offset); }
      finally { await handle.close(); }
      record.confirmedOffset += payload.length;
      await save(record);
      return { confirmedOffset: record.confirmedOffset };
    }
    if (action === 'transfer_verify') {
      if (opts.lostVerify && record.direction === 'download' && !record.verifyFaultInjected) {
        record.verifyFaultInjected = true;
        await save(record);
        throw Object.assign(new Error('Verification response lost'), { code: 'COMMAND_TIMEOUT', retriable: true });
      }
      if (record.direction === 'upload' && digest(await readFile(binaryFile(record.transferId))) !== record.totalSha256) {
        throw Object.assign(new Error('Whole-file mismatch'), { code: 'VERIFY_MISMATCH' });
      }
      if (record.direction === 'download' && request.sha256 !== record.totalSha256) {
        throw Object.assign(new Error('Receiver whole-file mismatch'), { code: 'VERIFY_MISMATCH' });
      }
      await audit({ action: 'transfer_verify', transferId: record.transferId, direction: record.direction });
      return {};
    }
    if (action === 'transfer_commit') {
      if (record.direction === 'upload') {
        if (record.state !== 'completed') {
          await rename(binaryFile(record.transferId), targetFile).catch(async error => {
            if (!missing(error)) throw error;
          });
        }
        record.state = 'completed';
        record.completedAt = Date.now() / 1000;
        await save(record);
      } else {
        record.state = 'completed';
        record.completedAt = record.completedAt ?? Date.now() / 1000;
        await save(record);
      }
      await audit({ action: 'transfer_commit', transferId: record.transferId, direction: record.direction });
      return { path: '/work/target.bin', bytesWritten: record.totalBytes,
        sha256: record.totalSha256, committedAt: Date.now() / 1000 };
    }
    if (action === 'transfer_cancel') {
      await audit({ action: 'transfer_cancel', transferId: record.transferId, state: record.state });
      if (record.state !== 'completed' && record.state !== 'cancelled') {
        record.state = 'cancelled';
        record.completedAt = Date.now() / 1000;
        await save(record);
        await unlink(binaryFile(record.transferId)).catch(error => { if (!missing(error)) throw error; });
      }
      return describe(record);
    }
    if (action === 'transfer_ack') {
      await audit({ action: 'transfer_ack', transferId: record.transferId });
      if (!['completed', 'failed', 'cancelled', 'interrupted'].includes(record.state)) {
        throw Object.assign(new Error('Transfer is not finished'), { code: 'TRANSFER_NOT_FINISHED' });
      }
      return { acknowledged: true, transferId: record.transferId, state: record.state };
    }
    throw new Error('Unexpected transfer action: ' + action);
  };

  const exchangeBinary = async (action, input) => {
    if (action !== 'transfer_fetch') throw new Error('Unexpected binary action');
    const request = JSON.parse(input.toString('utf8'));
    const record = await load(request.transferId);
    checkScope(record, request);
    if (opts.fetchDelay) await sleep(opts.fetchDelay);
    else if (opts.fetchDelayMs) await sleep(opts.fetchDelayMs);
    const source = await readFile(sourceFile);
    const payload = source.subarray(request.offset, request.offset + request.size);
    await audit({ action: 'transfer_fetch', transferId: request.transferId,
      offset: request.offset, size: rowSize(payload.length), pid: process.pid });
    record.confirmedOffset = request.offset + payload.length;
    record.chunkCount = Math.floor(record.confirmedOffset / record.chunkSize)
      + (record.confirmedOffset % record.chunkSize ? 1 : 0);
    await save(record);
    return {
      control: { index: request.index, offset: request.offset, sha256: digest(payload) },
      payload,
      result: { confirmedOffset: record.confirmedOffset },
    };
  };

  const call = async (action, request) => {
    if (action === 'maintenance') return {};
    if (typeof action === 'string' && action.startsWith('transfer_')) {
      return exchange(action, Buffer.from(JSON.stringify({ ...request }), 'utf8'));
    }
    throw new Error('Unexpected remote action: ' + action);
  };

  return {
    call,
    exchange,
    exchangeBinary,
    async state(transferId) { return load(transferId); },
    async reset() {
      await unlink(auditFile).catch(() => undefined);
      await unlink(registrationsFile).catch(() => undefined);
    },
    auditFile,
  };
}

function rowSize(length) {
  return length;
}

/** Patch fs.promises.rename/link to inject Windows-style state-file refusals.
 * Only installed in the driver/service worker process, matching the legacy
 * transfer-worker fixture behavior. Restores are left to process exit. */
export function installStateFaults(root, stateFault) {
  if (!stateFault) return;
  if (!/transfer-worker\.js$|service-host\.js$/.test(process.argv[1] ?? '')) return;
  const originalRename = fs.promises.rename;
  const originalLink = fs.promises.link;
  let injected = false;
  fs.promises.rename = async (source, target) => {
    if (stateFault !== 'data-denied' && String(target).endsWith('record.json')
      && (!injected || stateFault === 'persistent' || stateFault === 'complete-denied')) {
      let record;
      try { record = JSON.parse(await readFile(source, 'utf8')); } catch { record = {}; }
      const available = await readFile(join(root, 'state-available')).then(() => true, error => {
        if (error.code === 'ENOENT') return false;
        throw error;
      });
      const refused = stateFault === 'complete-denied' ? record.state === 'completed'
        : (record.state === 'transferring' && record.confirmedOffset >= 65536)
          || (injected && stateFault === 'persistent');
      if (!available && refused) {
        injected = true;
        const code = stateFault === 'eio' ? 'EIO' : stateFault === 'busy' ? 'EBUSY' : 'EPERM';
        await appendFile(join(root, 'state-faults.log'), code + '\n');
        throw Object.assign(new Error(`${code}: operation not permitted, rename '${source}' -> '${target}'`),
          { code, syscall: 'rename', path: source, dest: target });
      }
    }
    return originalRename(source, target);
  };
  if (stateFault === 'data-denied') {
    fs.promises.link = async (source, target) => {
      if (String(target) !== join(root, 'download.bin')) return originalLink(source, target);
      await appendFile(join(root, 'state-faults.log'), 'EPERM\n');
      throw Object.assign(new Error('EPERM: actual destination refuses publication'),
        { code: 'EPERM', syscall: 'link', path: source, dest: target });
    };
  }
  syncBuiltinESMExports();
}

/** Preload entry for child processes: route RemoteAgentClient to the
 * filesystem fake and install optional state-write faults. */
export async function installTransferFixturePreload(root = process.env.SSH_MCP_BACKGROUND_FIXTURE, options = {}) {
  if (!root) return;
  const { RemoteAgentClient } = await import('../../build/services/remote-agent-client.js');
  const remote = createFakeTransferRemote(root, options);
  RemoteAgentClient.prototype.call = async function (action, request) {
    return remote.call(action, request);
  };
  RemoteAgentClient.prototype.exchange = async function (action, input) {
    return remote.exchange(action, input);
  };
  RemoteAgentClient.prototype.exchangeBinary = async function (action, input) {
    return remote.exchangeBinary(action, input);
  };
  const stateFault = process.env.SSH_MCP_BACKGROUND_STATE_RENAME ?? '';
  installStateFaults(root, stateFault);
  if (process.env.SSH_MCP_BACKGROUND_INIT_FAILURE === '1'
    && /transfer-worker\.js$|service-host\.js$/.test(process.argv[1] ?? '')) {
    const profilePath = join(root, 'workspace.json');
    const profile = JSON.parse(await readFile(profilePath, 'utf8'));
    profile.connectionName = 'missing-connection';
    await writeFile(profilePath, JSON.stringify(profile));
  }
}
