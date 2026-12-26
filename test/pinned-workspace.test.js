import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { claimCodexCall, registerCodexCall } from '../build/services/codex-identity.js';
import { pinZcodeProject, zcodeProject } from '../build/services/zcode-identity.js';

async function fixture(t, scan) {
  const home = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'pin-scan-')));
  const root = join(home, 'project'), child = join(root, 'child'), other = join(home, 'other');
  const prev = process.env.CODEX_HOME;
  process.env.CODEX_HOME = home;
  const open = fs.opendir;
  const mock = t.mock.method(fs, 'opendir', (path, ...args) =>
    path === child ? scan(() => open(path, ...args)) : open(path, ...args));
  syncBuiltinESMExports();
  t.after(async () => {
    mock.mock.restore();
    syncBuiltinESMExports();
    if (prev === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prev;
    await fs.rm(home, { recursive: true, force: true, maxRetries: 3 });
  });
  await fs.mkdir(child, { recursive: true });
  await fs.mkdir(other);
  async function call(cwd, id, thread = 'a') {
    await registerCodexCall({ hook_event_name: 'PreToolUse', cwd, session_id: thread, turn_id: 'turn',
      tool_use_id: id, tool_name: 'mcp__ssh_mcp_workspace__remote_bindings' });
    return claimCodexCall('remote_bindings', {
      threadId: thread, callId: id, 'x-codex-turn-metadata': { turn_id: 'turn' },
    });
  }
  await call(root, 'pin');
  return { root, child, other, call, env: { HOME: home, USERPROFILE: home } };
}

test('Codex releases the shared call ledger before checking a slow subtree', { timeout: 12000 }, async t => {
  const entered = Promise.withResolvers(), resume = Promise.withResolvers();
  const { root, child, other, call } = await fixture(t, async open => {
    entered.resolve();
    await resume.promise;
    return open();
  });
  const slow = call(child, 'slow');
  try {
    await Promise.race([entered.promise, slow.then(() => assert.fail('missing boundary check'))]);
    assert.equal((await call(other, 'fast', 'b')).workspaceRoot, other);
  } finally {
    resume.resolve();
    assert.equal((await slow).workspaceRoot, root);
  }
});

for (const host of ['zcode', 'codex']) {
  test(host + ' reports an unreadable subtree as a workspace conflict without exposing paths', async t => {
    const { root, child, env, call } = await fixture(t, async () => {
      throw Object.assign(new Error('sensitive-path'), { code: 'EACCES' });
    });
    const zcode = async path => pinZcodeProject('a', await zcodeProject(path), env, 'route');
    if (host === 'zcode') await zcode(root);
    await assert.rejects(host === 'zcode' ? zcode(child) : call(child, 'denied'), error => {
      assert.equal(error.code, host === 'zcode' ? 'WORKSPACE_MISMATCH' : 'CODEX_WORKSPACE_CONFLICT');
      assert.match(error.message, /return to .*root/i);
      assert.doesNotMatch(error.message, /sensitive-path|home permissions/);
      return true;
    });
    assert.equal(host === 'zcode' ? await zcode(root) : (await call(root, 'back')).workspaceRoot, root);
  });
}
