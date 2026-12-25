import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { runPreToolUseInput } from '../build/cli/zcode-pretool.js';
import { getWaitServiceStatus } from '../build/services/wait-service-admin.js';
import {
  homeEnv, makeRoot, removeRoot, repoRoot, runHook, stopService, writeProfile, writeSshConfig,
} from './fixtures/plugin-hooks.mjs';

const item = { intent: 'do-not-store-purpose', command: 'do-not-store-command' };
const batch = { commands: Array(4).fill(item), binding: 'selected', env: { KEY: 'do-not-store-value' } };

for (const host of ['codex', 'zcode']) {
  test(host + ' PreToolUse validates the whole batch before warming one selected binding', async t => {
    const root = await makeRoot('batch-hook');
    const { env, stateDir } = homeEnv(root, { CODEX_HOME: join(root, 'codex') });
    t.after(async () => { await stopService(stateDir); await removeRoot(root); });
    await mkdir(env.CODEX_HOME);
    await writeSshConfig(root);
    for (const name of ['selected', 'other']) {
      await writeProfile(root, '.ssh-mcp-workspace.' + name + '.json', {
        workspaceId: name, clients: ['zcode', 'codex'], codexIntegration: 'plugin',
      });
    }
    const codex = host === 'codex';
    const prefix = codex ? 'mcp__ssh_mcp_workspace__' : 'mcp__plugin_ssh-mcp-server_ssh-mcp-workspace__';
    const event = { cwd: root, session_id: 'thread', turn_id: 'turn', hook_event_name: 'PreToolUse',
      tool_name: prefix + 'remote_bash' };
    function invoke(tool_use_id, tool_input) {
      const reply = runHook('pre-tool-use', {
        input: { ...event, tool_use_id, tool_input }, env, timeoutMs: 5000,
        ...(codex && { entry: join(repoRoot, 'build/cli/codex-pretool.js') }),
      });
      assert.equal(reply.status, 0, reply.stderr);
      assert.equal(reply.stdout.trim(), '{}');
      assert.equal(reply.stderr, '');
    }
    const invalid = [
      { commands: [] }, { commands: Array(5).fill(item) }, { commands: null },
      { commands: [item, { ...item, cwd: '.' }] }, { commands: [item, { ...item, intent: ' ' }] },
      { commands: [item, { ...item, command: '' }] }, { commands: [{ ...item, intent: '中'.repeat(501) }] },
      { intent: 'mixed' }, { command: 'mixed' }, { binding: 'missing' },
    ];
    invalid.forEach((patch, index) => invoke('invalid-' + index, { ...batch, ...patch }));
    assert.equal((await getWaitServiceStatus({ stateDir })).running, false);
    invoke('batch', batch);
    const status = await getWaitServiceStatus({ stateDir });
    assert.equal(status.running, true);
    assert.equal(status.service.observedTasks, 0);
    if (codex) {
      const scope = (await readdir(env.CODEX_HOME)).find(name => name.startsWith('ssh-mcp-pretool-v1-'));
      const saved = await readFile(join(env.CODEX_HOME, scope, 'calls.json'), 'utf8');
      assert.doesNotMatch(saved, /do-not-store/);
      assert.equal(JSON.parse(saved).filter(row => row.tool_use_id === 'batch').length, 1);
    } else {
      let ensures = 0;
      await runPreToolUseInput({ ...event, session_id: 'fresh', toolInput: batch }, {
        env, ensureService: async () => { ensures++; },
      });
      assert.equal(ensures, 1);
    }
  });
}
