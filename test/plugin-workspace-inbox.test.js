import { it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';
import {
  TASK_OBSERVATION_COMPLETION_EVENT_RULE,
  createTaskObservationRegistration,
  listTaskObservationRegistrations,
  parseTaskObservationRegistration,
  readTaskObservations,
  taskObservationPath,
  taskObservationRegistrationId,
  writeTaskObservationRegistration,
} from '../build/services/wait-service-inbox.js';
import { SSHConnectionManager } from '../build/services/ssh-connection-manager.js';
import { createWorkspaceRuntime } from '../build/services/workspace-runtime.js';
import { loadWorkspaceConfig } from '../build/config/workspace.js';

function registration(overrides = {}) {
  return {
    profilePath: '/workspace/.ssh-mcp-workspace.alpha.json',
    workspaceId: 'ws-alpha',
    bindingName: 'alpha',
    sessionId: 'sess-1',
    jobId: 'job-1',
    intent: 'run tests',
    createdAt: '2026-12-15T00:00:00.000Z',
    ...overrides,
  };
}

it('an existing identical inbox entry is validated without writing another temporary file', async t => {
  const root = await mkdtemp(join(tmpdir(), 'ssh-mcp-inbox-fast-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const reg = createTaskObservationRegistration(registration({ profilePath: join(root, 'profile.json') }));
  const opts = { stateDir: join(root, 'service') };
  const first = await writeTaskObservationRegistration(reg, opts);
  const fs = (await import('node:fs/promises')).default;
  const { syncBuiltinESMExports } = await import('node:module');
  const open = t.mock.method(fs, 'open');
  syncBuiltinESMExports();
  try {
    const events = join(opts.stateDir, 'events');
    await rm(events, { recursive: true });
    const duplicate = await writeTaskObservationRegistration(reg, opts);
    assert.ok((await stat(events)).isDirectory(), 'idempotent writes still ensure private service directories');
    assert.equal(duplicate.path, first.path);
    assert.equal(open.mock.calls.filter(c => c.arguments[1] === 'wx').length, 0);
    await assert.rejects(writeTaskObservationRegistration({ ...reg, intent: 'changed' }, opts),
      { code: 'SERVICE_REGISTRATION_CONFLICT' });
    await rm(first.path);
    await writeTaskObservationRegistration(reg, opts);
    assert.equal(open.mock.calls.filter(c => c.arguments[1] === 'wx').length, 1);
  } finally { open.mock.restore(); syncBuiltinESMExports(); }
});

it('creates, atomically writes and idempotently re-writes task observation registrations in the service inbox', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ssh-mcp-inbox-'));
  try {
    const stateDir = join(root, 'service');
    const profilePath = join(root, '.ssh-mcp-workspace.alpha.json');
    const created = createTaskObservationRegistration(registration({ profilePath }));
    const expectedId = createHash('sha256').update(JSON.stringify(['ws-alpha', 'job-1'])).digest('hex');
    assert.equal(created.schemaVersion, 1);
    assert.equal(created.kind, 'task');
    assert.equal(created.registrationId, expectedId);
    assert.equal(taskObservationRegistrationId('ws-alpha', 'job-1'), expectedId);
    assert.equal(created.profilePath, profilePath);
    assert.ok(isAbsolute(created.profilePath));
    assert.equal(created.bindingName, 'alpha');
    assert.deepEqual(created.completionEventRule, {
      version: 1,
      eventIdSource: 'task_service_status_terminal',
      eventIdDerivation: 'sha256(JSON.stringify([workspaceId, jobId, state, completedAt]))',
    });
    assert.deepEqual(created.completionEventRule, TASK_OBSERVATION_COMPLETION_EVENT_RULE);

    const first = await writeTaskObservationRegistration(created, { stateDir, env: {} });
    const expectedPath = join(stateDir, 'inbox', `${expectedId}.json`);
    assert.equal(first.path, expectedPath);
    assert.deepEqual(first.registration, created);
    assert.deepEqual(await readFile(expectedPath, 'utf8'), JSON.stringify(created));
    assert.ok((await stat(join(stateDir, 'inbox'))).isDirectory());
    assert.ok((await stat(join(stateDir, 'events'))).isDirectory());
    if (process.platform !== 'win32') assert.equal((await stat(expectedPath)).mode & 0o777, 0o600);

    // Re-writing the same registration is idempotent: one stable file, no temp debris.
    await writeTaskObservationRegistration(created, { stateDir, env: {} });
    assert.deepEqual(await readdir(join(stateDir, 'inbox')), [`${expectedId}.json`]);
    const statBefore = (await stat(expectedPath)).mtimeMs;
    const second = await writeTaskObservationRegistration(created, { stateDir, env: {} });
    assert.equal(second.path, expectedPath);
    assert.equal((await stat(expectedPath)).mtimeMs, statBefore, 'identical re-write is a no-op');
    assert.equal((await readdir(join(stateDir, 'inbox'))).some(name => name.endsWith('.tmp')), false);

    const another = createTaskObservationRegistration(registration({ jobId: 'job-2', bindingName: undefined }));
    assert.equal(another.bindingName, undefined);
    assert.equal(taskObservationPath({ inboxDir: join(stateDir, 'inbox') }, another.registrationId),
      join(stateDir, 'inbox', `${another.registrationId}.json`));
    await writeTaskObservationRegistration(another, { stateDir, env: {} });
    const read = await readTaskObservations({ stateDir, env: {} });
    assert.deepEqual(read.issues, []);
    assert.deepEqual(read.registrations.map(item => item.jobId), ['job-1', 'job-2']);
    const listed = await listTaskObservationRegistrations({ stateDir, env: {} });
    assert.deepEqual(listed.map(item => item.jobId), ['job-1', 'job-2']);

    // Unnamed binding registrations omit bindingName but remain parseable.
    assert.equal(parseTaskObservationRegistration(JSON.parse(JSON.stringify(another)))?.jobId, 'job-2');

    // Corrupt files are reported as issues without breaking valid registrations.
    await writeFile(join(stateDir, 'inbox', 'corrupt.json'), '{not json');
    await writeFile(join(stateDir, 'inbox', 'wrong-id.json'), JSON.stringify({ ...created, jobId: 'job-9' }));
    await writeFile(join(stateDir, 'inbox', 'temp.json.tmp'), '{}');
    const afterCorrupt = await readTaskObservations({ stateDir, env: {} });
    assert.deepEqual(afterCorrupt.registrations.map(item => item.jobId), ['job-1', 'job-2']);
    assert.deepEqual(afterCorrupt.issues.map(issue => [issue.file, issue.code]), [
      ['corrupt.json', 'INVALID_JSON'],
      ['wrong-id.json', 'INVALID_REGISTRATION'],
    ]);

    // Validation rejects mismatched schema, kind or identifier.
    assert.equal(parseTaskObservationRegistration({ ...created, schemaVersion: 2 }), undefined);
    assert.equal(parseTaskObservationRegistration({ ...created, kind: 'transfer' }), undefined);
    assert.equal(parseTaskObservationRegistration({ ...created, registrationId: '0'.repeat(64) }), undefined);
    assert.equal(parseTaskObservationRegistration({ ...created, profilePath: 'relative.json' }), undefined);
  } finally {
    const child = relative(tmpdir(), root);
    assert.ok(child && !isAbsolute(child) && !child.startsWith('..'));
    await rm(root, { recursive: true, force: true });
  }
});

it('resolves inbox state from SSH_MCP_SERVICE_STATE_DIR and otherwise from home', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ssh-mcp-inbox-home-'));
  try {
    const reg = createTaskObservationRegistration(registration({ jobId: 'job-home' }));
    const homeDir = join(root, 'home');
    const byHome = await writeTaskObservationRegistration(reg, { homeDir, env: {} });
    assert.equal(byHome.path, join(homeDir, '.ssh-mcp-agent', 'service', 'inbox', `${reg.registrationId}.json`));
    await stat(byHome.path);

    const custom = join(root, 'custom-service');
    const byEnv = await writeTaskObservationRegistration(reg, {
      homeDir,
      env: { SSH_MCP_SERVICE_STATE_DIR: custom },
    });
    assert.equal(byEnv.path, join(custom, 'inbox', `${reg.registrationId}.json`));
    await stat(byEnv.path);
  } finally {
    const child = relative(tmpdir(), root);
    assert.ok(child && !isAbsolute(child) && !child.startsWith('..'));
    await rm(root, { recursive: true, force: true });
  }
});

it('gives every plugin runtime an isolated SSH connection manager while legacy callers keep the singleton', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ssh-mcp-runtime-isolation-'));
  try {
    const sshPath = join(root, 'ssh.json');
    await writeFile(sshPath, JSON.stringify({
      first: { host: '127.0.0.1', port: 1, username: 'a', password: 'fixture' },
      second: { host: '127.0.0.1', port: 1, username: 'b', password: 'fixture' },
    }));
    const profilePath = join(root, '.ssh-mcp-workspace.json');
    await writeFile(profilePath, JSON.stringify({
      workspaceId: 'ws-isolated', bindingName: 'alpha', connectionName: 'first',
      sshConfigFile: './ssh.json', remoteRoot: '/work', remoteStateDir: '/state', localStateDir: './state',
    }));

    const singleton = SSHConnectionManager.getInstance();
    const isolatedA = SSHConnectionManager.createIsolated();
    const isolatedB = SSHConnectionManager.createIsolated();
    assert.notEqual(isolatedA, singleton);
    assert.notEqual(isolatedB, singleton);
    assert.notEqual(isolatedA, isolatedB);
    assert.equal(SSHConnectionManager.getInstance(), singleton);
    isolatedA.setConfig({ first: { host: '127.0.0.1', port: 1, username: 'a', password: 'fixture' } }, 'first');
    isolatedB.setConfig({ second: { host: '127.0.0.1', port: 1, username: 'b', password: 'fixture' } }, 'second');
    assert.equal(isolatedA.getConfig('first').username, 'a');
    assert.equal(isolatedB.getConfig('second').username, 'b');

    const legacy = await createWorkspaceRuntime(profilePath);
    assert.equal(legacy.ssh, singleton);
    legacy.close();
    const pluginA = await createWorkspaceRuntime(profilePath, { isolated: true });
    const pluginB = await createWorkspaceRuntime(profilePath, { isolated: true });
    assert.notEqual(pluginA.ssh, singleton);
    assert.notEqual(pluginB.ssh, singleton);
    assert.notEqual(pluginA.ssh, pluginB.ssh);
    assert.equal(pluginA.config.workspaceId, 'ws-isolated');
    assert.deepEqual(await loadWorkspaceConfig(profilePath).then(config => config.connectionName), 'first');
    pluginA.close();
    pluginB.close();
  } finally {
    const child = relative(tmpdir(), root);
    assert.ok(child && !isAbsolute(child) && !child.startsWith('..'));
    await rm(root, { recursive: true, force: true });
  }
});
