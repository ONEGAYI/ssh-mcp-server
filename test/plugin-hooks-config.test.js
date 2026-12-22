import { it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { access, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const hooksPath = join(repoRoot, 'hooks', 'hooks.json');
const entryPath = join(repoRoot, 'hooks', 'entry.mjs');

const expectedHooks = {
  PreToolUse: { subcommand: 'pre-tool-use', minTimeoutMs: 5000, maxTimeoutMs: 5000 },
  Stop: { subcommand: 'stop', minTimeoutMs: 10000, maxTimeoutMs: 15000 },
  UserPromptSubmit: { subcommand: 'user-prompt-submit', minTimeoutMs: 10000, maxTimeoutMs: 15000 },
  SessionStart: { subcommand: 'session-start', minTimeoutMs: 60000, maxTimeoutMs: 65000 },
};

it('declares plugin-level PreToolUse, Stop, UserPromptSubmit and SessionStart process hooks in the wrapper format', async () => {
  const document = JSON.parse(await readFile(hooksPath, 'utf8'));
  assert.deepEqual(Object.keys(document), ['hooks'], 'hooks.json uses the { hooks: { ... } } wrapper');
  assert.deepEqual(Object.keys(document.hooks).sort(), Object.keys(expectedHooks).sort());
  for (const [event, expected] of Object.entries(expectedHooks)) {
    const groups = document.hooks[event];
    assert.ok(Array.isArray(groups) && groups.length >= 1, `${event} has a matcher group array`);
    const group = groups[0];
    assert.ok(group && typeof group === 'object' && !Array.isArray(group));
    if (event === 'PreToolUse') assert.equal(group.matcher, '^mcp__plugin_ssh-mcp-server_ssh-mcp-workspace__remote_bash$');
    if (group.matcher !== undefined) assert.equal(typeof group.matcher, 'string');
    assert.ok(Array.isArray(group.hooks) && group.hooks.length >= 1, `${event} group declares hooks`);
    const hook = group.hooks[0];
    assert.equal(hook.type, 'process');
    assert.equal(hook.command, 'node');
    assert.deepEqual(hook.args, ['${ZCODE_PLUGIN_ROOT}/hooks/entry.mjs', expected.subcommand]);
    assert.ok(Number.isSafeInteger(hook.timeoutMs) && hook.timeoutMs > 0, `${event} timeoutMs is a positive integer`);
    assert.ok(hook.timeoutMs >= expected.minTimeoutMs && hook.timeoutMs <= expected.maxTimeoutMs,
      `${event} timeoutMs ${hook.timeoutMs} stays inside the intended budget`);
    assert.notEqual(hook.enabled, false);
  }
});

it('ships a build-independent wrapper that passes syntax checks and resolves the built entry dynamically', async () => {
  const check = spawnSync(process.execPath, ['--check', entryPath], { encoding: 'utf8', timeout: 5000 });
  assert.equal(check.status, 0, check.stdout + '\n' + check.stderr);
  const source = await readFile(entryPath, 'utf8');
  assert.match(source, /build\/cli\/plugin-hook\.js/, 'the wrapper dynamically locates the built handler');
  await access(join(repoRoot, 'build', 'cli', 'plugin-hook.js'));

  const unknown = spawnSync(process.execPath, [entryPath, 'unknown-subcommand'], {
    input: '{}', encoding: 'utf8', timeout: 3000,
  });
  assert.equal(unknown.status, 0, unknown.stderr);
  assert.equal(unknown.stdout, '', 'unknown subcommands stay silent');

  const run = spawnSync(process.execPath, [entryPath, 'stop'], {
    input: 'not json', encoding: 'utf8', timeout: 5000,
  });
  assert.equal(run.status, 0, run.stdout + '\n' + run.stderr);
  assert.ok(run.stdout.trim() === '' || run.stdout.trim() === '{}', `unexpected stop output: ${run.stdout}`);
});

it('exits 0 silently for every subcommand when the built entry is absent', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ssh-mcp-hooks-unbuilt-'));
  try {
    await mkdir(join(root, 'hooks'), { recursive: true });
    await copyFile(entryPath, join(root, 'hooks', 'entry.mjs'));
    for (const subcommand of ['pre-tool-use', 'stop', 'user-prompt-submit', 'session-start']) {
      const run = spawnSync(process.execPath, [join(root, 'hooks', 'entry.mjs'), subcommand], {
        input: JSON.stringify({ hook_event_name: 'SessionStart', session_id: 'sess', cwd: root }),
        encoding: 'utf8', timeout: 3000,
      });
      assert.equal(run.status, 0, `${subcommand}: ${run.stderr}`);
      assert.equal(run.stdout, '', `${subcommand} must not emit output before the build exists`);
    }
  } finally {
    const child = relative(tmpdir(), root);
    assert.ok(child && !isAbsolute(child) && !child.startsWith('..'));
    await rm(root, { recursive: true, force: true });
  }
});

it('keeps hook execution free of project config writes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ssh-mcp-hooks-config-nowrite-'));
  try {
    await writeFile(join(root, 'ssh.json'), JSON.stringify({
      conn: { host: '127.0.0.1', port: 1, username: 'tester', password: 'fixture-only' },
    }));
    await writeFile(join(root, '.ssh-mcp-workspace.json'), JSON.stringify({
      workspaceId: 'ws-main', connectionName: 'conn', sshConfigFile: './ssh.json',
      remoteRoot: '/work', remoteStateDir: '/state', localStateDir: './state',
    }));
    const env = { ...process.env, HOME: join(root, 'home'), USERPROFILE: join(root, 'home') };
    delete env.SSH_MCP_SERVICE_STATE_DIR;
    const run = spawnSync(process.execPath, [entryPath, 'stop'], {
      cwd: root,
      input: JSON.stringify({ hook_event_name: 'Stop', session_id: 'sess-none', cwd: root }),
      encoding: 'utf8', timeout: 5000, env,
    });
    assert.equal(run.status, 0, run.stdout + '\n' + run.stderr);
    await assert.rejects(access(join(root, '.zcode')), { code: 'ENOENT' });
    await assert.rejects(access(join(root, '.codex')), { code: 'ENOENT' });
  } finally {
    const child = relative(tmpdir(), root);
    assert.ok(child && !isAbsolute(child) && !child.startsWith('..'));
    await rm(root, { recursive: true, force: true });
  }
});
