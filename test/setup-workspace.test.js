import { it } from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

it('setup writes binding integration without touching project ZCode hooks or MCP entries', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ssh-mcp-setup-'));
  try {
    await writeFile(join(root, 'ssh.json'), JSON.stringify({ offline: { host: 'localhost', port: 22, username: 'test', password: 'test-only' } }));
    const profile = join(root, 'profile.json');
    await writeFile(profile, JSON.stringify({ workspaceId: 'test', connectionName: 'offline', sshConfigFile: 'ssh.json', remoteRoot: '/work', remoteStateDir: '/state' }));
    await mkdir(join(root, '.zcode'));
    const configPath = join(root, '.zcode', 'config.json');
    const existing = JSON.stringify({ mcp: { servers: { existing: { command: 'keep' } } }, hooks: { events: { Stop: [] } } }, null, 2) + '\n';
    await writeFile(configPath, existing);
    await writeFile(join(root, 'AGENTS.md'), 'keep rules');
    let last;
    for (let i = 0; i < 2; i++) {
      const run = spawnSync(process.execPath, [fileURLToPath(new URL('../scripts/setup-workspace.mjs', import.meta.url)), '--workspace', profile, '--apply'], { encoding: 'utf8', timeout: 10000 });
      assert.equal(run.status, 0, run.stderr);
      last = JSON.parse(run.stdout);
    }
    assert.equal(await readFile(configPath, 'utf8'), existing, 'project ZCode config stays byte-for-byte untouched');
    const config = JSON.parse(existing);
    assert.equal(config.mcp.servers.existing.command, 'keep');
    assert.equal(config.mcp.servers['ssh-workspace-test'], undefined, 'no per-binding ZCode MCP entry is written');
    assert.equal(config.hooks.events.UserPromptSubmit, undefined, 'no ZCode workspace hook is written');
    assert.equal(await readFile(join(root, 'AGENTS.md'), 'utf8'), 'keep rules');
    // Issue #31: CLAUDE.md is no longer generated; user files stay untouched.
    await assert.rejects(readFile(join(root, 'CLAUDE.md')), { code: 'ENOENT' });
    // The manual CLI path carries the plugin-managed note and the same .ssh-mcp-*.json gitignore suggestion.
    assert.equal(last.applied, true);
    assert.equal(last.zcode.pluginManaged, true);
    assert.equal(last.zcode.configWritten, false);
    assert.match(last.note, /plugin/i);
    assert.match(last.note, /gitignore/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('profiles with a policy section keep the manual CLI integration path working without creating ZCode config', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ssh-mcp-setup-policy-'));
  try {
    await writeFile(join(root, 'ssh.json'), JSON.stringify({ offline: { host: 'localhost', port: 22, username: 'test', password: 'test-only' } }));
    const profile = join(root, 'profile.json');
    await writeFile(profile, JSON.stringify({ workspaceId: 'policy-test', connectionName: 'offline', sshConfigFile: 'ssh.json',
      remoteRoot: '/work', remoteStateDir: '/state',
      policy: { search: { scanBudgetBytes: 1048576 }, retention: { readTokenMs: 86400000 } } }));
    const run = spawnSync(process.execPath, [fileURLToPath(new URL('../scripts/setup-workspace.mjs', import.meta.url)), '--workspace', profile, '--apply'], { encoding: 'utf8', timeout: 10000 });
    assert.equal(run.status, 0, run.stderr);
    const result = JSON.parse(run.stdout);
    assert.equal(result.applied, true, 'integration completes with a policy-bearing profile');
    assert.equal(result.zcode.pluginManaged, true);
    assert.match(result.note, /plugin/i);
    await assert.rejects(access(join(root, '.zcode')), { code: 'ENOENT' }, 'ZCode setup creates no project .zcode directory');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
