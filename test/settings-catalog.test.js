import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, realpath, mkdir, readdir, readFile, writeFile, link, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { registerCandidatePluginTools } from '../build/core/plugin-candidate.js';
import { loadWorkspaceConfig } from '../build/config/workspace.js';
import { readInlineWaitMs } from '../build/config/inline-wait.js';

async function local(t) {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'settings-')));
  const root = join(home, 'project');
  await mkdir(root);
  const env = { HOME: home, USERPROFILE: home, CODEX_HOME: home, SSH_MCP_SETUP_DEFAULTS: join(home, 'defaults.json') };
  const saved = { ...process.env };
  Object.assign(process.env, env);
  t.after(async () => {
    for (const key of Object.keys(env)) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    await rm(home, { recursive: true, force: true, maxRetries: 3 });
  });
  assert.equal(await realpath(homedir()), home);
  async function connect(host) {
    const client = new Client({ name: 'settings-test', version: '1' });
    const server = new McpServer({ name: host, version: '1' });
    const [left, right] = InMemoryTransport.createLinkedPair();
    const tools = registerCandidatePluginTools(server, {
      host, resolveIdentity: async () => ({ workspaceRoot: root, sessionId: 'test' }),
    });
    await server.connect(left);
    await client.connect(right);
    t.after(async () => { await client.close(); await server.close(); await tools.close(); });
    return async (args, failure) => {
      const reply = await client.callTool({ name: 'remote_setup', arguments: args });
      const text = reply.content[0].text;
      assert.doesNotMatch(text, /NOT_FOR_AGENT/);
      assert.equal(Boolean(reply.isError), Boolean(failure), text);
      if (failure === true) return;
      const data = JSON.parse(text);
      if (failure) assert.equal(data.code, failure, text);
      return data;
    };
  }
  return { home, root, connect, file: join(home, '.ssh-mcp-settings.json') };
}

test('coverage guard rejects missing schema fields, missing operations, stale metadata and bad skill pointers', async () => {
  const { validateCatalog } = await import('../scripts/check-settings.mjs');
  const { settingsCatalog, categoryIds } = await import('../build/config/settings-catalog.js');
  const rows = categoryIds.flatMap(category => settingsCatalog('codex', category).items);
  const without = key => rows.filter(row => row.key !== key);
  assert.throws(() => validateCatalog('codex', without('policy.search.includeHidden')), /includeHidden/);
  assert.throws(() => validateCatalog('codex', without('inlineWaitMs')), /inlineWaitMs/);
  assert.throws(() => validateCatalog('codex', [...rows, rows[0]]), /duplicate/i);
  const corrupt = delta => rows.map(row => row.key === 'policy.search.timeBudgetMs' ? { ...row, ...delta } : row);
  for (const delta of [{ default: 42 }, { effect: '' }, { reset: undefined }, { constraints: {} }])
    assert.throws(() => validateCatalog('codex', corrupt(delta)), /timeBudgetMs/);
  assert.throws(() => validateCatalog('codex', rows.map(row => row.key === 'policy.search.pageSizeBytes'
    ? { ...row, support: 'runtime' } : row)), /pageSizeBytes/);
});

test('example checks reject writes that would fail or do nothing in the plugin', async () => {
  const { validateSkill, validateExamples } = await import('../scripts/check-settings.mjs');
  const base = new URL('../plugin-skills/setup/', import.meta.url);
  const guide = await readFile(new URL('codex.md', base), 'utf8');
  const examples = await readFile(new URL('references/settings.md', base), 'utf8');
  assert.throws(() => validateExamples(examples.replace('"setting": "inlineWaitMs"', '"setting": "clients"')), /clients/);
  assert.throws(() => validateExamples(examples.replace('"setting": "policy.search.respectGitignore"', '"setting": "inlineWaitMs"')), /inlineWaitMs/);
  for (const [from, to] of [
    ['"revision": "<当前全局版本>", ', ''], ['"revision": "<当前绑定版本>", ', ''],
    ['"inlineWaitMs": 5000', ''], ['"respectGitignore": false', ''],
    ['"action": "update_global"', '"action": "update_global", "bindingName": "lab"'],
    ['"respectGitignore": false', '"timeBudgetMs": 1'],
  ]) assert.throws(() => validateExamples(examples.replace(from, to)), from);
  await assert.rejects(validateSkill(base, guide + '\\n[失效链接](references/missing.md)'), /missing.md/);
});

const categories = ['global', 'connections', 'workspace', 'search', 'storage', 'session', 'wake', 'maintenance'];
const valueAt = (data, key) => key.split('.').reduce((v, k) => v?.[k], data);
const patch = (key, value) => key.split('.').reduceRight((obj, k) => ({ [k]: obj }), value);

test('settings menu is compact, lazy and read-only without a binding, credentials or valid preferences', async t => {
  const { connect, home, root, file } = await local(t);
  await writeFile(file, 'NOT_FOR_AGENT');
  await writeFile(join(home, 'defaults.json'), 'NOT_FOR_AGENT');
  for (const host of ['zcode', 'codex']) {
    const setup = await connect(host);
    const menu = await setup({ action: 'catalog' });
    assert.deepEqual(menu.categories.map(c => c.id), categories);
    assert.ok(menu.categories.every(c => c.title && c.summary && !c.items));
    assert.ok(Buffer.byteLength(JSON.stringify(menu)) < 1800);
    assert.ok(!JSON.stringify(menu).includes(home));
    const details = await setup({ action: 'catalog', category: 'search' });
    assert.ok(details.items.every(row => row.key.startsWith('policy.search.')));
    const git = details.items.find(r => r.key === 'policy.search.respectGitignore');
    assert.equal(git.default, true);
    const limit = details.items.find(r => r.key === 'policy.search.timeBudgetMs');
    assert.equal(limit.constraints.maximum, 60000);
    await setup({ action: 'update_global', revision: 'bad', global: { inlineWaitMs: 5000 } }, true);
    assert.equal(await readFile(file, 'utf8'), 'NOT_FOR_AGENT');
  }
  assert.deepEqual(await readdir(root), []);
});

test('both hosts share global preferences: inspect, set, verify runtime, reject stale edits, reset just one key', async t => {
  const { connect, root, file } = await local(t);
  const codex = await connect('codex'), zcode = await connect('zcode');
  const inspect = { action: 'inspect_global' };
  const { items } = await codex({ action: 'catalog', category: 'global' });
  assert.deepEqual(items.filter(s => s.reset === 'reset_global').map(s => s.key), ['inlineWaitMs'],
    'Every new global setting needs a write, runtime verification and reset example');
  const initial = await codex(inspect);
  assert.equal(initial.config.inlineWaitMs, 10000);
  assert.deepEqual(initial.overrides, []);
  await assert.rejects(readFile(file), { code: 'ENOENT' });
  const unchanged = await zcode({ action: 'reset_global', setting: 'inlineWaitMs', revision: initial.revision });
  assert.deepEqual(unchanged.changed, []);
  await assert.rejects(readFile(file), { code: 'ENOENT' });
  const change = { action: 'update_global', global: { inlineWaitMs: 5000 } };
  await codex(change, 'SETUP_REVISION_REQUIRED');
  const applied = await codex({ ...change, revision: initial.revision });
  assert.equal(applied.config.inlineWaitMs, 5000);
  assert.deepEqual(applied.overrides, ['inlineWaitMs']);
  assert.equal(await readInlineWaitMs(), 5000);
  assert.equal((await zcode(inspect)).revision, applied.revision);
  await zcode({ ...change, revision: initial.revision }, 'SETUP_CONFLICT');
  await writeFile(file, '\uFEFF' + JSON.stringify({ inlineWaitMs: 5000, future: 'NOT_FOR_AGENT' }));
  const { revision } = await zcode(inspect);
  await zcode({ ...change, revision: applied.revision }, 'SETUP_CONFLICT');
  for (const input of [{ ...change, revision, bindingName: 'lab' }, { ...change, revision, pythonPath: '/bin/py' },
    { action: 'update', global: change.global }, { global: change.global }, { action: 'reset_global', revision, setting: 'future' },
    { action: 'update_global', revision, global: {} }, { action: 'update_global', revision, global: { inlineWaitMs: -1 } },
    { action: 'update_global', revision, global: { arbitrary: 1 } }, { action: 'inspect_global', revision }]) await codex(input, true);
  assert.equal((await zcode(inspect)).revision, revision);
  const zero = await zcode({ ...change, revision, global: { inlineWaitMs: 0 } });
  assert.equal(await readInlineWaitMs(), 0);
  const reset = await codex({ action: 'reset_global', setting: 'inlineWaitMs', revision: zero.revision });
  assert.equal(reset.config.inlineWaitMs, 10000);
  assert.equal(await readInlineWaitMs(), 10000);
  assert.deepEqual(JSON.parse(await readFile(file)), { future: 'NOT_FOR_AGENT' });
  assert.deepEqual(await readdir(root), []);
  await link(file, join(root, 'alias'));
  await assert.rejects(readInlineWaitMs(), { code: 'INVALID_CONFIG' });
  await codex({ ...change, revision: reset.revision }, 'SETUP_INVALID_PATH');
  assert.deepEqual(JSON.parse(await readFile(file)), { future: 'NOT_FOR_AGENT' });
});

const storedOnly = ['policy.limits.remoteWorkspaceBytes', 'policy.retention.readTokenMs', 'policy.search.pageSizeBytes'];
for (const host of ['codex', 'zcode']) test(host + ': prevent earlier cleanup on update and reset, including mixed edits', async t => {
  const { connect, home } = await local(t);
  const setup = await connect(host);
  const sshConfigFile = join(home, 'servers.json');
  await writeFile(sshConfigFile, JSON.stringify({ test: { host: 'localhost', port: 1, username: 'fixture' } }));
  const bindingName = 'lab';
  const { profilePath } = await setup({ bindingName, sshConfigFile, remoteRoot: '/work', remoteStateDir: '/state' });
  const { config, revision } = await setup({ bindingName, action: 'inspect' });
  const before = await readFile(profilePath, 'utf8');
  for (const key of Object.keys(config.policy.retention).filter(k => k !== 'readTokenMs')) {
    await setup({ action: 'update', bindingName, revision, pythonPath: '/bin/not-applied',
      policy: { retention: { [key]: 1 } } }, 'SETUP_RETENTION_SHORTENING');
  }
  assert.equal(await readFile(profilePath, 'utf8'), before);
  const updated = await setup({ action: 'update', bindingName, revision,
    policy: { retention: { unconfirmedResultMs: config.policy.retention.unconfirmedResultMs + 1 } } });
  await setup({ action: 'reset', bindingName, revision: updated.revision,
    setting: 'policy.retention.unconfirmedResultMs' }, 'SETUP_RETENTION_SHORTENING');
  assert.equal((await setup({ bindingName, action: 'inspect' })).revision, updated.revision);
});

// Every directly mutable setting must prove a full round trip, not just
// appear in a help table. Pick a non-default value for every leaf.
const samples = {
  directoryScope: 'unrestricted', pythonPath: '/opt/test/python',
  'sessionStart.enabled': true, 'sessionStart.maxBytes': 0, 'sessionStart.timeoutMs': 1234,
  'policy.limits.localWorkspaceBytes': 51000000, 'policy.limits.remoteWorkspaceBytes': 55000000,
  'policy.retention.confirmedTaskLogMs': 21, 'policy.retention.interruptedTransferDataMs': 22,
  'policy.retention.readTokenMs': 23, 'policy.retention.confirmedResultMs': 24,
  'policy.retention.unconfirmedResultMs': 25, 'policy.retention.unknownRecordMs': 26,
  'policy.search.respectGitignore': false, 'policy.search.includeHidden': false,
  'policy.search.scanBudgetBytes': 65536, 'policy.search.timeBudgetMs': 4000, 'policy.search.pageSizeBytes': 4096,
  'policy.maintenance.intervalMs': 123, 'policy.maintenance.maxItemsPerRun': 42, 'policy.maintenance.timeBudgetMs': 789,
};
for (const host of ['codex', 'zcode']) test(host + ': every binding preference supports safe leaf update and reset', async t => {
  const { connect, home } = await local(t);
  const setup = await connect(host);
  const sshConfigFile = join(home, 'library.json');
  await writeFile(sshConfigFile, JSON.stringify({ test: { host: 'localhost', port: 1, username: 'fixture', password: 'NOT_FOR_AGENT' } }));
  const target = { bindingName: 'lab' };
  const retention = Object.fromEntries(Object.keys(samples).filter(k => k.startsWith('policy.retention.') && !storedOnly.includes(k))
    .map(key => [key.split('.')[2], 0]));
  const { profilePath } = await setup({ ...target, sshConfigFile, remoteRoot: '/work', remoteStateDir: '/state', policy: { retention } });
  const inspect = () => setup({ ...target, action: 'inspect' });
  const original = await inspect();
  const all = [];
  for (const category of categories) all.push(...(await setup({ action: 'catalog', category })).items);
  const managed = all.filter(r => r.scope === 'binding' && r.reset === 'reset');
  assert.deepEqual(managed.map(r => r.key).sort(), Object.keys(samples).sort());
  assert.deepEqual(managed.filter(row => row.support === 'stored_only').map(row => row.key).sort(), storedOnly);
  assert.deepEqual(original.storedOnly.sort(), storedOnly);
  const other = host === 'codex' ? 'zcode' : 'codex';
  await setup({ ...target, action: 'update', clients: [host, other], revision: original.revision });
  assert.deepEqual((await inspect()).config.clients, [host, other]);
  let current = await inspect();
  for (const key of ['remoteRoot', 'clients', 'codexIntegration', 'policy.search', '__proto__.polluted', 'inlineWaitMs'])
    await setup({ ...target, action: 'reset', setting: key, revision: current.revision }, true);
  await setup({ ...target, action: 'reset', setting: 'pythonPath', revision: original.revision }, 'SETUP_CONFLICT');
  await setup({ ...target, action: 'reset', setting: 'pythonPath', revision: current.revision, policy: {} }, true);
  const before = JSON.parse(await readFile(profilePath));
  for (const { key, default: expected } of managed) {
    const initial = key.startsWith('policy.retention.') && !storedOnly.includes(key) ? 0 : expected;
    assert.deepEqual(valueAt(current.config, key), initial, key);
    assert.notDeepEqual(samples[key], expected);
    const result = await setup({ ...target, action: 'update', revision: current.revision, ...patch(key, samples[key]) });
    assert.deepEqual(result.storedOnly ?? [], storedOnly.includes(key) ? [key] : []);
    const changed = await inspect();
    assert.deepEqual(valueAt(changed.config, key), samples[key], key);
    assert.deepEqual(valueAt(await loadWorkspaceConfig(profilePath, host, 'plugin'), key), samples[key], key);
    await setup({ ...target, action: 'reset', revision: changed.revision, setting: key });
    current = await inspect();
    assert.deepEqual(valueAt(current.config, key), expected, key);
    assert.deepEqual(valueAt(await loadWorkspaceConfig(profilePath, host, 'plugin'), key), expected, key);
    assert.equal(valueAt(JSON.parse(await readFile(profilePath)), key), undefined);
  }
  const after = JSON.parse(await readFile(profilePath));
  delete before.policy; // All initial retention overrides have been reset.
  delete before.pythonPath; // Newly created profiles spell out the default interpreter.
  assert.deepEqual(after, before);

  const edited = await setup({ ...target, action: 'update', revision: current.revision,
    policy: { search: { includeHidden: false, timeBudgetMs: 5000 } } });
  await setup({ ...target, action: 'reset', setting: 'policy.search.timeBudgetMs', revision: edited.revision });
  assert.deepEqual(JSON.parse(await readFile(profilePath)).policy.search, { includeHidden: false });
});
