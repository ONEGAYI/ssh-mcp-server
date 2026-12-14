import { it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const sshManagerUrl = new URL('../build/services/ssh-connection-manager.js', import.meta.url).href;
const remoteClientUrl = new URL('../build/services/remote-agent-client.js', import.meta.url).href;
const pluginHookUrl = new URL('../build/cli/plugin-hook.js', import.meta.url).href;
const sessionContextUrl = new URL('../build/services/session-context.js', import.meta.url).href;

function baseEnv(extra = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('ZCODE_') || key.startsWith('CLAUDE_') || key.startsWith('SSH_MCP_')) delete env[key];
  }
  return { ...env, ...extra };
}

function preloadSource(logFile) {
  return `import { appendFileSync } from 'node:fs';
import { SSHConnectionManager } from ${JSON.stringify(sshManagerUrl)};
import { RemoteAgentClient } from ${JSON.stringify(remoteClientUrl)};
const logFile = ${JSON.stringify(logFile)};
const record = event => appendFileSync(logFile, JSON.stringify(event) + '\\n');
let nextManager = 1;
const originalGetInstance = SSHConnectionManager.getInstance;
SSHConnectionManager.getInstance = function () {
  record({ event: 'getInstance' });
  return originalGetInstance.call(this);
};
const originalCreateIsolated = SSHConnectionManager.createIsolated;
SSHConnectionManager.createIsolated = function () {
  const manager = originalCreateIsolated.call(this);
  const id = nextManager++;
  const originalSetConfig = manager.setConfig.bind(manager);
  const originalDisconnect = manager.disconnect.bind(manager);
  manager.setConfig = function (configs, defaultName) {
    record({ event: 'setConfig', id });
    return originalSetConfig(configs, defaultName);
  };
  manager.disconnect = function () {
    record({ event: 'disconnect', id });
    return originalDisconnect();
  };
  record({ event: 'create', id });
  return manager;
};
RemoteAgentClient.prototype.call = async function (action, request) {
  record({ event: 'remote', action, path: request?.path });
  if (action === 'file_read') {
    if (request.path === 'AGENTS.md') return { text: 'RULES-' + this.options.connectionName, truncated: false };
    return { text: '---\\nname: demo-' + this.options.connectionName + '\\ndescription: fixture skill\\n---\\nBODY', truncated: false };
  }
  if (action === 'file_list') return { entries: request.path === '.agents/skills' ? [{ path: '.agents/skills/demo', type: 'directory' }] : [], truncated: false };
  throw new Error('unexpected remote action ' + action);
};`;
}

function readLog(text) {
  return text.trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
}

it('B: plugin SessionStart runs multi-binding contexts on isolated runtimes without touching the global singleton', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ssh-mcp-review-session-start-'));
  try {
    const logFile = join(root, 'events.log');
    const preload = join(root, 'preload.mjs');
    await writeFile(preload, preloadSource(logFile));
    await writeFile(join(root, 'ssh.json'), JSON.stringify({
      conn: { host: '127.0.0.1', port: 1, username: 'tester', password: 'fixture-only' },
    }));
    await writeFile(join(root, '.ssh-mcp-workspace.alpha.json'), JSON.stringify({
      workspaceId: 'ws-alpha', bindingName: 'alpha', connectionName: 'conn',
      sshConfigFile: './ssh.json', remoteRoot: '/alpha', remoteStateDir: '/state',
      localStateDir: './state-alpha', sessionStart: { enabled: true, maxBytes: 8192 },
    }));
    await writeFile(join(root, '.ssh-mcp-workspace.beta.json'), JSON.stringify({
      workspaceId: 'ws-beta', bindingName: 'beta', connectionName: 'conn',
      sshConfigFile: './ssh.json', remoteRoot: '/beta', remoteStateDir: '/state',
      localStateDir: './state-beta', sessionStart: { enabled: true, maxBytes: 8192 },
    }));
    const runner = join(root, 'runner.mjs');
    await writeFile(runner, `import { runPluginSessionStartInput } from ${JSON.stringify(pluginHookUrl)};
const output = await runPluginSessionStartInput({
  hook_event_name: 'SessionStart',
  session_id: 'session-own',
  cwd: ${JSON.stringify(root)},
  source: 'startup',
});
process.stdout.write(JSON.stringify(output));`);
    const run = spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, runner], {
      cwd: root,
      env: baseEnv({ HOME: join(root, 'home'), USERPROFILE: join(root, 'home') }),
      encoding: 'utf8',
      timeout: 15000,
      windowsHide: true,
    });
    assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
    const output = JSON.parse(run.stdout);
    const text = output?.hookSpecificOutput?.additionalContext ?? '';
    assert.match(text, /SSH 绑定：alpha/);
    assert.match(text, /SSH 绑定：beta/);
    assert.match(text, /RULES-conn/);
    assert.match(text, /demo-conn/);

    const events = readLog(await readFile(logFile, 'utf8'));
    assert.equal(events.some(event => event.event === 'getInstance'), false,
      'plugin SessionStart must not touch the global SSH singleton');
    const creates = events.filter(event => event.event === 'create');
    assert.deepEqual(creates.map(event => event.id).sort(), [1, 2], 'each binding creates an isolated manager');
    const setConfigs = events.filter(event => event.event === 'setConfig');
    assert.deepEqual(setConfigs.map(event => event.id).sort(), [1, 2], 'each isolated manager is configured once');
    const disconnects = events.filter(event => event.event === 'disconnect');
    assert.deepEqual([...new Set(disconnects.map(event => event.id))].sort(), [1, 2],
      'each isolated manager is closed after its binding context is collected');
    const remoteCalls = events.filter(event => event.event === 'remote');
    assert.ok(remoteCalls.filter(event => event.path === 'AGENTS.md').length === 2,
      'both bindings read their remote rules');
  } finally {
    const child = relative(tmpdir(), root);
    assert.ok(child && !isAbsolute(child) && !child.startsWith('..'));
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(() => {});
  }
});

it('B: legacy single-profile sessionStartContext keeps using the global singleton runtime', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ssh-mcp-review-session-start-legacy-'));
  try {
    const logFile = join(root, 'events.log');
    const preload = join(root, 'preload.mjs');
    await writeFile(preload, preloadSource(logFile));
    await writeFile(join(root, 'ssh.json'), JSON.stringify({
      conn: { host: '127.0.0.1', port: 1, username: 'tester', password: 'fixture-only' },
    }));
    const profilePath = join(root, '.ssh-mcp-workspace.json');
    await writeFile(profilePath, JSON.stringify({
      workspaceId: 'ws-main', connectionName: 'conn', sshConfigFile: './ssh.json',
      remoteRoot: '/work', remoteStateDir: '/state', localStateDir: './state',
      clients: ['zcode'], sessionStart: { enabled: true, maxBytes: 8192 },
    }));
    const runner = join(root, 'runner.mjs');
    await writeFile(runner, `import { sessionStartContext } from ${JSON.stringify(sessionContextUrl)};
const output = await sessionStartContext(${JSON.stringify(profilePath)}, 'zcode', {
  hook_event_name: 'SessionStart', session_id: 'session-own', cwd: ${JSON.stringify(root)},
});
process.stdout.write(JSON.stringify(output));`);
    const run = spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, runner], {
      cwd: root,
      env: baseEnv({ HOME: join(root, 'home'), USERPROFILE: join(root, 'home') }),
      encoding: 'utf8',
      timeout: 15000,
      windowsHide: true,
    });
    assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
    const output = JSON.parse(run.stdout);
    assert.match(output?.hookSpecificOutput?.additionalContext ?? '', /RULES-conn/);
    const events = readLog(await readFile(logFile, 'utf8'));
    assert.equal(events.filter(event => event.event === 'getInstance').length >= 1, true,
      'legacy single-binding path keeps the singleton SSH manager');
    assert.equal(events.some(event => event.event === 'create'), false);
  } finally {
    const child = relative(tmpdir(), root);
    assert.ok(child && !isAbsolute(child) && !child.startsWith('..'));
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(() => {});
  }
});
