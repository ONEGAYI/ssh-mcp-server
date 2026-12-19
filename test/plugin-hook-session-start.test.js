import { it } from 'node:test';
import assert from 'node:assert/strict';
import { access } from 'node:fs/promises';
import { createServer } from 'node:net';
import { basename, join } from 'node:path';
import { RemoteAgentError } from '../build/services/remote-agent-client.js';
import {
  exists,
  homeEnv,
  makeRoot,
  parseHookOutput,
  removeRoot,
  runHook,
  stopService,
  writeProfile,
  writeSshConfig,
} from './fixtures/plugin-hooks.mjs';

async function loadPluginHook() {
  return import('../build/cli/plugin-hook.js');
}

async function withRoot(name, run) {
  const root = await makeRoot(`plugin-hook-session-start-${name}-`);
  const { env, home, stateDir } = homeEnv(root);
  try {
    await run({ root, env, home, stateDir });
  } finally {
    await stopService(stateDir);
    await removeRoot(root);
  }
}

function sessionStartInput(cwd, sessionId = 'session-own', extra = {}) {
  return {
    hook_event_name: 'SessionStart',
    session_id: sessionId,
    cwd,
    source: 'startup',
    ...extra,
  };
}

function assertSessionStartOutput(output, label = 'session-start') {
  assert.ok(output && typeof output === 'object' && output.hookSpecificOutput, `${label}: missing hookSpecificOutput`);
  assert.equal(output.hookSpecificOutput.hookEventName, 'SessionStart');
  assert.equal(typeof output.hookSpecificOutput.additionalContext, 'string');
  assert.ok(output.hookSpecificOutput.additionalContext.length > 0);
  return output.hookSpecificOutput.additionalContext;
}

function fakeRuntimeFactory({ opened, closed, rules, skills = false, fail }) {
  return async profilePath => {
    opened.push(profilePath);
    if (fail === 'open') throw new RemoteAgentError('CONTEXT_TIMEOUT', 'secret detail');
    const fileName = basename(profilePath);
    return {
      files: {
        async call(action, sessionId, request) {
          assert.equal(sessionId, 'session-own');
          if (fail === 'read') throw new RemoteAgentError('PATH_NOT_FOUND', 'private diagnostics');
          if (action === 'file_read') {
            assert.equal(request.grantRead, false);
            if (request.path === 'AGENTS.md') return { text: rules(fileName), truncated: false };
            if (request.path.endsWith('SKILL.md')) {
              return {
                text: `---\nname: skill-${fileName.replace(/[^a-z0-9]+/gi, '-')}\ndescription: demo skill\n---\nBODY`,
                truncated: false,
              };
            }
            throw new RemoteAgentError('PATH_NOT_FOUND', 'missing file');
          }
          if (action === 'file_list') {
            return {
              entries: skills ? [{ path: `${request.path}/demo`, type: 'directory' }] : [],
              truncated: false,
            };
          }
          throw new Error(`unexpected action ${action}`);
        },
      },
      close() {
        closed.push(profilePath);
      },
    };
  };
}

it('returns {} quickly without SSH or service state when sessionStart is disabled', async () => {
  const root = await makeRoot('plugin-hook-session-start-disabled-');
  const { env, home, stateDir } = homeEnv(root);
  const sockets = [];
  const server = createServer(socket => {
    sockets.push(socket);
    socket.on('error', () => {});
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    await writeSshConfig(root, {
      conn: { host: '127.0.0.1', port: server.address().port, username: 'tester', password: 'fixture-only' },
    });
    await writeProfile(root);
    const run = runHook('session-start', { input: sessionStartInput(root), env, timeoutMs: 5000 });
    assert.equal(run.status, 0, run.stdout + '\n' + run.stderr);
    assert.ok(run.elapsedMs < 4000, `disabled SessionStart stays fast (${run.elapsedMs}ms)`);
    assert.ok(run.stdout.trim() === '' || run.stdout.trim() === '{}', `unexpected output: ${run.stdout}`);
    assert.deepEqual(parseHookOutput(run, 'disabled SessionStart'), {});
    assert.equal(sockets.length, 0, 'disabled SessionStart must not connect to SSH');
    assert.equal(await exists(join(home, '.ssh-mcp-agent')), false, 'no service state is created');
    assert.equal(await exists(stateDir), false);
    await assert.rejects(access(join(root, '.zcode')), { code: 'ENOENT' });
    await assert.rejects(access(join(root, '.codex')), { code: 'ENOENT' });
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => server.close(resolve));
    await stopService(stateDir);
    await removeRoot(root);
  }
});

it('safely returns {} for invalid SessionStart input', async () => {
  await withRoot('invalid', async ({ root, env, home, stateDir }) => {
    await writeSshConfig(root);
    await writeProfile(root);
    const cases = [
      ['broken JSON', { rawInput: '{broken' }],
      ['empty input', { rawInput: '' }],
      ['oversized input', { rawInput: 'x'.repeat(1048577) }],
      ['wrong event', { input: sessionStartInput(root, 'session-own', { hook_event_name: 'Stop' }) }],
      ['missing session', { input: { hook_event_name: 'SessionStart', cwd: root } }],
      ['relative cwd', { input: sessionStartInput('relative/path') }],
    ];
    for (const [label, args] of cases) {
      const run = runHook('session-start', { ...args, env, timeoutMs: 5000 });
      assert.equal(run.status, 0, `${label}: ${run.stderr}`);
      assert.deepEqual(parseHookOutput(run, label), {});
    }
    assert.equal(await exists(join(home, '.ssh-mcp-agent')), false);
    assert.equal(await exists(stateDir), false);
  });
});

it('merges enabled bindings through an injected runtime factory and skips disabled or wrong-host bindings', async () => {
  await withRoot('merge', async ({ root, env, home, stateDir }) => {
    const { runPluginSessionStartInput } = await loadPluginHook();
    await writeSshConfig(root);
    const mainProfile = await writeProfile(root, '.ssh-mcp-workspace.json', {
      workspaceId: 'ws-main',
      sessionStart: { enabled: true, maxBytes: 8192 },
    });
    const alphaProfile = await writeProfile(root, '.ssh-mcp-workspace.alpha.json', {
      workspaceId: 'ws-alpha', remoteRoot: '/alpha',
      sessionStart: { enabled: true, maxBytes: 8192, timeoutMs: 3000 },
    });
    await writeProfile(root, '.ssh-mcp-workspace.disabled.json', {
      workspaceId: 'ws-disabled', remoteRoot: '/disabled',
      sessionStart: { enabled: false },
    });
    await writeProfile(root, '.ssh-mcp-workspace.codexonly.json', {
      workspaceId: 'ws-codexonly', remoteRoot: '/codexonly', clients: ['codex'],
      sessionStart: { enabled: true },
    });
    const opened = [];
    const closed = [];
    const openRuntime = fakeRuntimeFactory({
      opened,
      closed,
      skills: true,
      rules: fileName => fileName.includes('alpha') ? 'ALPHA RULES' : 'MAIN RULES',
    });
    const output = await runPluginSessionStartInput(sessionStartInput(root), { openRuntime, env });
    const text = assertSessionStartOutput(output);
    assert.ok(text.includes('SSH 绑定：alpha'));
    assert.ok(text.includes('SSH 绑定：ws-main'));
    assert.ok(text.includes('工作区 ws-alpha'));
    assert.ok(text.includes('远端根 /alpha'));
    assert.ok(text.includes('.ssh-mcp-workspace.alpha.json'));
    assert.ok(text.includes('ALPHA RULES'));
    assert.ok(text.includes('MAIN RULES'));
    assert.ok(text.includes('skill-'));
    assert.ok(text.includes('/.agents/skills/demo/SKILL.md'));
    assert.ok(text.includes('.zcode/skills'));
    assert.ok(text.includes('\n\n---\n\n'), 'multiple binding outputs are separated');
    assert.ok(!text.includes('ws-disabled'));
    assert.ok(!text.includes('ws-codexonly'));
    assert.deepEqual([...opened].sort(), [alphaProfile, mainProfile].sort());
    assert.deepEqual([...closed].sort(), [alphaProfile, mainProfile].sort());
    assert.equal(await exists(join(home, '.ssh-mcp-agent')), false);
    assert.equal(await exists(stateDir), false);

    // camelCase input fields work through the same seam.
    const camel = await runPluginSessionStartInput(
      { hookEventName: 'SessionStart', sessionId: 'session-own', cwd: root, source: 'compact' },
      { openRuntime, env },
    );
    assert.ok(assertSessionStartOutput(camel, 'camelCase').includes('ALPHA RULES'));
  });
});

it('bounds merged multi-binding output to the total budget with a truncation marker', async () => {
  await withRoot('truncate', async ({ root, env }) => {
    const { runPluginSessionStartInput, PLUGIN_SESSION_START_MAX_TOTAL_BYTES } = await loadPluginHook();
    await writeSshConfig(root);
    await writeProfile(root, '.ssh-mcp-workspace.alpha.json', {
      workspaceId: 'ws-alpha', sessionStart: { enabled: true, maxBytes: 16384 },
    });
    await writeProfile(root, '.ssh-mcp-workspace.beta.json', {
      workspaceId: 'ws-beta', sessionStart: { enabled: true, maxBytes: 16384 },
    });
    const opened = [];
    const closed = [];
    const bigRules = '甲'.repeat(3000);
    const openRuntime = fakeRuntimeFactory({
      opened,
      closed,
      rules: () => bigRules,
    });
    const output = await runPluginSessionStartInput(sessionStartInput(root), { openRuntime, env });
    const text = assertSessionStartOutput(output, 'truncated SessionStart');
    assert.ok(Buffer.byteLength(text, 'utf8') <= PLUGIN_SESSION_START_MAX_TOTAL_BYTES,
      `merged context ${Buffer.byteLength(text, 'utf8')} exceeds the total budget`);
    assert.match(text, /超过总预算|已截断/);
    assert.ok(text.includes('SSH 绑定：alpha'));
    assert.ok(text.includes('SSH 绑定：beta'));
    assert.ok(text.includes('甲'));
    assert.ok(!text.includes('\uFFFD'), 'UTF-8 truncation must not split a character');
  });
});

it('keeps per-binding failure hints without throwing or leaking diagnostics', async () => {
  await withRoot('failure', async ({ root, env }) => {
    const { runPluginSessionStartInput } = await loadPluginHook();
    await writeSshConfig(root);
    const alphaProfile = await writeProfile(root, '.ssh-mcp-workspace.alpha.json', {
      workspaceId: 'ws-alpha', sessionStart: { enabled: true },
    });
    const betaProfile = await writeProfile(root, '.ssh-mcp-workspace.beta.json', {
      workspaceId: 'ws-beta', sessionStart: { enabled: true },
    });
    const gammaProfile = await writeProfile(root, '.ssh-mcp-workspace.gamma.json', {
      workspaceId: 'ws-gamma', sessionStart: { enabled: true },
    });
    const opened = [];
    const closed = [];
    const normal = fakeRuntimeFactory({ opened, closed, rules: () => 'GAMMA RULES' });
    const openRuntime = async profilePath => {
      if (profilePath === alphaProfile) {
        opened.push(profilePath);
        throw new RemoteAgentError('CONTEXT_TIMEOUT', 'secret detail');
      }
      if (profilePath === betaProfile) {
        return fakeRuntimeFactory({ opened, closed, rules: () => 'ignored', fail: 'read' })(profilePath);
      }
      return normal(profilePath);
    };
    const output = await runPluginSessionStartInput(sessionStartInput(root), { openRuntime, env });
    const text = assertSessionStartOutput(output, 'failure SessionStart');
    assert.ok(text.includes('SSH 绑定：alpha'));
    assert.ok(text.includes('CONTEXT_TIMEOUT'));
    assert.ok(!text.includes('secret detail'));
    assert.ok(text.includes('SSH 绑定：beta'));
    assert.ok(text.includes('PATH_NOT_FOUND'));
    assert.ok(!text.includes('private diagnostics'));
    assert.ok(text.includes('SSH 绑定：gamma'));
    assert.ok(text.includes('GAMMA RULES'));
    assert.deepEqual([...closed].sort(), [betaProfile, gammaProfile].sort());
  });
});

it('runs the real wrapper for an enabled binding and degrades to a bounded failure hint quickly', async () => {
  await withRoot('failure-spawn', async ({ root, env, home, stateDir }) => {
    await writeSshConfig(root);
    await writeProfile(root, '.ssh-mcp-workspace.json', {
      workspaceId: 'ws-spawn',
      sessionStart: { enabled: true, timeoutMs: 100 },
    });
    const run = runHook('session-start', { input: sessionStartInput(root), env, timeoutMs: 8000 });
    assert.equal(run.status, 0, run.stdout + '\n' + run.stderr);
    assert.ok(run.elapsedMs < 5000, `enabled SessionStart exits within its budget (${run.elapsedMs}ms)`);
    const output = parseHookOutput(run, 'spawned SessionStart');
    const text = assertSessionStartOutput(output, 'spawned SessionStart');
    assert.ok(text.includes('SSH 绑定：ws-spawn'));
    assert.match(text, /未完整加载|未加载/);
    assert.equal(await exists(join(home, '.ssh-mcp-agent')), false);
    assert.equal(await exists(stateDir), false);
    await assert.rejects(access(join(root, '.zcode')), { code: 'ENOENT' });
  });
});
