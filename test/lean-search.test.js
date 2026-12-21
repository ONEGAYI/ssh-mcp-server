import { it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadWorkspaceConfig } from '../build/config/workspace.js';
import { FileService } from '../build/services/file-service.js';

for (const host of ['zcode', 'codex']) {
  it(`${host} forwards discovery filters from the current binding snapshot with explicit per-call overrides`, async t => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'lean-search-')));
    t.after(() => rm(root, { recursive: true, force: true }));
    await writeFile(join(root, 'ssh.json'), JSON.stringify({
      vm: { host: '127.0.0.1', port: 22, username: 'test', password: 'fixture' },
    }));
    const profilePath = join(root, '.ssh-mcp-workspace.json');
    const save = search => writeFile(profilePath, JSON.stringify({
      workspaceId: 'test', connectionName: 'vm', sshConfigFile: 'ssh.json',
      remoteRoot: '/work', remoteStateDir: '/state', clients: ['codex', 'zcode'], codexIntegration: 'plugin',
      policy: { search },
    }));
    const remote = { call: async (_, request) => request };
    const signal = new AbortController().signal;
    const origin = { host, environmentId: 'test', bindingKey: 'test' };
    for (const configured of [undefined, false, true]) {
      await save({ respectGitignore: configured, includeHidden: false, timeBudgetMs: 2000 });
      const config = await loadWorkspaceConfig(profilePath, host, 'plugin');
      const plugin = new FileService(remote, config, origin, signal);
      await save({ respectGitignore: !(configured ?? true) }); // no second profile read in a plugin invocation
      for (const action of ['file_search', 'file_find']) {
        for (const override of [{}, { respectGitignore: false }, { respectGitignore: true, includeHidden: true }]) {
          const request = await plugin.call(action, 'session', override, signal);
          assert.equal(request.respectGitignore, override.respectGitignore ?? configured ?? true);
          assert.equal(request.includeHidden, override.includeHidden ?? false);
          assert.equal(request.scanBudgetMs, 2000);
          assert.equal(request.hostBudgetMs, 20000);
        }
      }
      const listing = await plugin.call('file_list', 'session', {}, signal);
      assert.equal(listing.respectGitignore, undefined);
    }

    await save({});
    const legacy = new FileService(remote, await loadWorkspaceConfig(profilePath));
    for (const action of ['file_find', 'file_search']) {
      for (const legacySignal of [undefined, signal]) {
        const request = await legacy.call(action, 'session', {}, legacySignal);
        assert.equal(request.respectGitignore, undefined);
        assert.equal(request.includeHidden, undefined);
        assert.equal((await legacy.call(action, 'session', { respectGitignore: true }, legacySignal)).respectGitignore, true);
      }
    }
  });
}
