import { it } from 'node:test';
import assert from 'node:assert/strict';
import { createConnection } from 'node:net';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  WAIT_SERVICE_PROTOCOL_VERSION,
  waitServicePaths,
} from '../build/services/wait-service-common.js';
import { WaitService } from '../build/services/wait-service-server.js';
import { connectWaitService } from '../build/services/wait-service-client.js';
import { ensureWaitService, stopWaitService } from '../build/services/wait-service-admin.js';

import { Socket } from 'node:net';
import { attachWaitServiceLineReader, WAIT_SERVICE_MAX_LINE_BYTES } from '../build/services/wait-service-protocol.js';

it('limits each IPC line independently when multiple response pages arrive together', () => {
  const socket = new Socket();
  const messages = [], errors = [];
  attachWaitServiceLineReader(socket, { onMessage: v => messages.push(v), onProtocolError: e => errors.push(e) });
  const data = JSON.stringify('x'.repeat(WAIT_SERVICE_MAX_LINE_BYTES / 2)) + '\n';
  socket.emit('data', data + data);
  assert.equal(messages.length, 2);
  assert.deepEqual(errors, []);
  socket.emit('data', 'x'.repeat(WAIT_SERVICE_MAX_LINE_BYTES + 1));
  assert.equal(errors.length, 1);
  socket.destroy();
});

const packageJson = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
const windows = process.platform === 'win32';

async function withService(options, run) {
  const root = await mkdtemp(join(tmpdir(), 'ssh-mcp-wait-proto-'));
  const paths = waitServicePaths(join(root, 'state'));
  const service = new WaitService({
    stateDir: paths.stateDir,
    processStartTime: 'test:1',
    idleTimeoutMs: 60000,
    heartbeatIntervalMs: 60000,
    ...options,
  });
  try {
    await service.start();
    await run({ root, paths, service });
  } finally {
    await service.stop({ force: true }).catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
}

/** Send raw JSON lines to the endpoint and collect raw reply objects. */
function rawExchange(endpoint, messages, { waitForResponses = 1, timeoutMs = 3000 } = {}) {
  return new Promise((resolve, reject) => {
    const socket = createConnection(endpoint);
    let buffer = '';
    const replies = [];
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error('raw exchange timed out; replies=' + JSON.stringify(replies)));
    }, timeoutMs);
    const finish = () => {
      clearTimeout(timer);
      socket.destroy();
      resolve(replies);
    };
    socket.setEncoding('utf8');
    socket.on('connect', () => {
      for (const message of messages) socket.write(JSON.stringify(message) + '\n');
    });
    socket.on('data', chunk => {
      buffer += chunk;
      for (;;) {
        const at = buffer.indexOf('\n');
        if (at < 0) break;
        const line = buffer.slice(0, at);
        buffer = buffer.slice(at + 1);
        if (line) replies.push(JSON.parse(line));
      }
      if (replies.length >= waitForResponses) finish();
    });
    socket.on('error', error => {
      clearTimeout(timer);
      if (replies.length) resolve(replies);
      else reject(error);
    });
    socket.on('close', () => {
      clearTimeout(timer);
      resolve(replies);
    });
  });
}

function hello(overrides = {}) {
  return {
    type: 'hello',
    token: overrides.token,
    protocolVersion: WAIT_SERVICE_PROTOCOL_VERSION,
    buildVersion: packageJson.version,
    clientType: 'cli',
  };
}

it('starts a single local service with private state files and an authenticated handshake', async () => {
  await withService({}, async ({ paths, service }) => {
    const registry = JSON.parse(await readFile(paths.registryPath, 'utf8'));
    assert.equal(registry.schemaVersion, 1);
    assert.equal(registry.serviceId, service.serviceId);
    assert.equal(registry.pid, process.pid);
    assert.equal(registry.processStartTime, 'test:1');
    assert.equal(registry.protocolVersion, WAIT_SERVICE_PROTOCOL_VERSION);
    assert.equal(registry.buildVersion, packageJson.version);
    assert.equal(registry.endpoint, paths.endpoint);
    assert.equal(registry.tokenPath, paths.tokenPath);
    assert.equal(registry.observedTasks, 0);
    assert.ok(!Number.isNaN(Date.parse(registry.startedAt)));
    assert.ok(!Number.isNaN(Date.parse(registry.lastHeartbeatAt)));
    assert.ok((await stat(paths.inboxDir)).isDirectory());
    assert.ok((await stat(paths.eventsDir)).isDirectory());

    const token = (await readFile(paths.tokenPath, 'utf8')).trim();
    assert.match(token, /^[0-9a-f]{32,}$/);

    if (windows) {
      assert.match(paths.endpoint, /^\\\\\.\\pipe\\ssh-mcp-service-/);
      assert.equal(registry.endpoint, paths.endpoint);
    } else {
      assert.equal(paths.endpoint, join(paths.stateDir, 'service.sock'));
      assert.equal((await stat(paths.stateDir)).mode & 0o777, 0o700);
      assert.equal((await stat(paths.tokenPath)).mode & 0o777, 0o600);
      assert.equal((await stat(paths.registryPath)).mode & 0o777, 0o600);
      assert.equal((await stat(paths.endpoint)).mode & 0o777, 0o600);
    }

    const client = await connectWaitService({ stateDir: paths.stateDir, clientType: 'cli' });
    try {
      const status = await client.status();
      assert.equal(status.serviceId, service.serviceId);
      assert.equal(status.pid, process.pid);
      assert.equal(status.protocolVersion, WAIT_SERVICE_PROTOCOL_VERSION);
      assert.equal(status.buildVersion, packageJson.version);
      assert.equal(status.observedTasks, 0);
      assert.equal(status.activeTasks, 0);
      assert.equal(status.pendingEvents, 0);
      assert.equal(status.idleTimeoutMs, 60000);
      assert.deepEqual(await client.list(), { tasks: [], events: [] });
    } finally {
      client.close();
    }
  });
});

it('rejects a wrong token, malformed handshake and missing identity fields', async () => {
  await withService({}, async ({ paths }) => {
    const token = (await readFile(paths.tokenPath, 'utf8')).trim();
    const wrong = await rawExchange(paths.endpoint, [hello({ token: '0'.repeat(64) })]);
    assert.equal(wrong[0].type, 'hello-error');
    assert.equal(wrong[0].code, 'SERVICE_INVALID_TOKEN');

    const unknownField = await rawExchange(paths.endpoint, [
      { ...hello({ token }), unexpected: true },
    ]);
    assert.equal(unknownField[0].type, 'hello-error');
    assert.equal(unknownField[0].code, 'SERVICE_INVALID_REQUEST');

    const badType = await rawExchange(paths.endpoint, [
      { ...hello({ token }), clientType: 'browser' },
    ]);
    assert.equal(badType[0].type, 'hello-error');
    assert.equal(badType[0].code, 'SERVICE_INVALID_REQUEST');

    const requestFirst = await rawExchange(paths.endpoint, [
      { type: 'request', id: 1, method: 'status', params: {} },
    ]);
    assert.equal(requestFirst[0].type, 'hello-error');
    assert.equal(requestFirst[0].code, 'SERVICE_INVALID_REQUEST');

    await assert.rejects(
      connectWaitService({ stateDir: paths.stateDir, clientType: 'cli', token: 'f'.repeat(64) }),
      error => error.code === 'SERVICE_INVALID_TOKEN',
    );
  });
});

it('reports protocol and build incompatibility during the handshake, rejects the client and exits an idle service', async () => {
  await withService({}, async ({ paths, service }) => {
    const token = (await readFile(paths.tokenPath, 'utf8')).trim();
    const protocol = await rawExchange(paths.endpoint, [
      { ...hello({ token }), protocolVersion: WAIT_SERVICE_PROTOCOL_VERSION + 1 },
    ]);
    assert.equal(protocol[0].type, 'hello-error');
    assert.equal(protocol[0].code, 'SERVICE_VERSION_INCOMPATIBLE');
    assert.equal(protocol[0].reason, 'protocol');
    assert.equal(protocol[0].serviceProtocolVersion, WAIT_SERVICE_PROTOCOL_VERSION);
    assert.equal(protocol[0].serviceBuildVersion, packageJson.version);
    assert.equal(protocol[0].exiting, true);
    await service.whenClosed;
    await assert.rejects(stat(paths.registryPath), { code: 'ENOENT' });
  });

  await withService({}, async ({ paths, service }) => {
    const token = (await readFile(paths.tokenPath, 'utf8')).trim();
    const build = await rawExchange(paths.endpoint, [
      { ...hello({ token }), buildVersion: '0.0.1' },
    ]);
    assert.equal(build[0].type, 'hello-error');
    assert.equal(build[0].code, 'SERVICE_VERSION_INCOMPATIBLE');
    assert.equal(build[0].reason, 'build');
    assert.equal(build[0].serviceBuildVersion, packageJson.version);
    assert.equal(build[0].exiting, true);
    await service.whenClosed;
  });

  await withService({}, async ({ paths, service }) => {
    await assert.rejects(
      connectWaitService({ stateDir: paths.stateDir, clientType: 'cli', protocolVersion: WAIT_SERVICE_PROTOCOL_VERSION + 1 }),
      error => error.code === 'SERVICE_VERSION_INCOMPATIBLE' && error.details?.reason === 'protocol'
        && error.details?.exiting === true,
    );
    await service.whenClosed;
  });

  await withService({}, async ({ paths, service }) => {
    await assert.rejects(
      connectWaitService({ stateDir: paths.stateDir, clientType: 'cli', buildVersion: '0.0.1' }),
      error => error.code === 'SERVICE_VERSION_INCOMPATIBLE' && error.details?.reason === 'build'
        && error.details?.exiting === true,
    );
    await service.whenClosed;
  });
});

it('validates request envelopes, scopes and CLI-only stop authorization', async () => {
  await withService({
    authorizeScope(hello, scope) {
      if (scope.sessionId && scope.sessionId !== 'session-allowed') {
        throw new Error('cross-session access refused');
      }
    },
  }, async ({ paths }) => {
    const token = (await readFile(paths.tokenPath, 'utf8')).trim();
    const mcp = await rawExchange(paths.endpoint, [
      { ...hello({ token }), clientType: 'mcp' },
      { type: 'request', id: 'a', method: 'list', params: { workspaceId: 'ws-a', binding: 'alpha', sessionId: 'session-allowed' } },
      { type: 'request', id: 'b', method: 'list', params: { workspaceId: 'ws-a', binding: 'alpha', sessionId: 'session-other' } },
      { type: 'request', id: 'c', method: 'list', params: { unknown: true } },
      { type: 'request', id: 'd', method: 'status', params: { extra: 1 } },
      { type: 'request', id: 'e', method: 'stop', params: {} },
      { type: 'request', id: 'f', method: 'mystery', params: {} },
    ], { waitForResponses: 7 });
    assert.equal(mcp[0].type, 'hello-ok');
    const byId = Object.fromEntries(mcp.slice(1).map(reply => [reply.id, reply]));
    assert.equal(byId.a.ok, true);
    assert.deepEqual(byId.a.result, { tasks: [], events: [] });
    assert.equal(byId.b.ok, false);
    assert.equal(byId.b.error.code, 'SERVICE_FORBIDDEN');
    assert.equal(byId.c.ok, false);
    assert.equal(byId.c.error.code, 'SERVICE_INVALID_PARAMS');
    assert.equal(byId.d.ok, false);
    assert.equal(byId.d.error.code, 'SERVICE_INVALID_PARAMS');
    assert.equal(byId.e.ok, false);
    assert.equal(byId.e.error.code, 'SERVICE_FORBIDDEN');
    assert.equal(byId.f.ok, false);
    assert.equal(byId.f.error.code, 'SERVICE_UNKNOWN_METHOD');

    const invalidEnvelope = await rawExchange(paths.endpoint, [
      hello({ token }),
      { type: 'request', id: 'g', method: 'list', extra: true },
    ], { waitForResponses: 2 });
    assert.equal(invalidEnvelope[1].ok, false);
    assert.equal(invalidEnvelope[1].error.code, 'SERVICE_INVALID_REQUEST');
  });
});

it('ensure switches an idle incompatible live service to the current build without spawning a second instance', async () => {
  await withService({ buildVersion: '9.9.9' }, async ({ paths, service }) => {
    const oldServiceId = service.serviceId;
    try {
      const ensured = await ensureWaitService({ stateDir: paths.stateDir });
      assert.equal(ensured.running, true);
      assert.equal(ensured.started, true);
      assert.equal(ensured.service.buildVersion, packageJson.version);
      assert.notEqual(ensured.service.serviceId, oldServiceId);
      await service.whenClosed;
      const client = await connectWaitService({ stateDir: paths.stateDir, clientType: 'cli' });
      try {
        assert.equal((await client.status()).serviceId, ensured.service.serviceId);
      } finally {
        client.close();
      }
    } finally {
      await stopWaitService({ stateDir: paths.stateDir, force: true, waitTimeoutMs: 1500 }).catch(() => {});
    }
  });
});
