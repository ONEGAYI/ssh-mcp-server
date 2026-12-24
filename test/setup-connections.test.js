import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { link, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { setupFromTool } from '../build/core/setup-server.js';

const scripts = fileURLToPath(new URL('../plugin-skills/setup/scripts/', import.meta.url));
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'setup 连接库 '));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  const file = join(root, 'connections.json'), defaults = join(root, 'default.json');
  const call = (which, args, expectOk = true) => {
    const result = spawnSync(process.execPath, [join(scripts, which + '.mjs'), ...args], {
      encoding: 'utf8', windowsHide: true, timeout: 5000, cwd: root,
      env: { ...process.env, HOME: root, USERPROFILE: root, SSH_MCP_SETUP_DEFAULTS: defaults },
    });
    assert.equal(result.status, expectOk ? 0 : 1, result.stdout + result.stderr);
    assert.doesNotMatch(result.stderr + result.stdout, /secret-fixture|private\.example|private-user|private-key\.txt/);
    const data = JSON.parse(result.stdout);
    assert.equal(data.ok, expectOk);
    return data;
  };
  const manage = (action, args = [], ok) => call('manage-connections', [action, file, ...args], ok);
  const save = ok => call('set-default-config', [file], ok);
  return { root, file, defaults, manage, save, defaultsTool: (...args) => call('set-default-config', ...args) };
}
const server = ['--name', 'lab', '--host', 'private.example', '--username', 'private-user'];
const add = [...server, '--agent', 'pageant', '--description', '内网仿真'];

test('new connection library: preview, apply, persist the path, and bind a workspace without SSH', async t => {
  const { root, file, defaults, manage, save } = await fixture(t);
  const plan = manage('add', add);
  assert.equal(plan.status, 'preview');
  await assert.rejects(readFile(file), { code: 'ENOENT' });
  const result = manage('add', [...add, '--apply', plan.revision]);
  assert.equal(result.status, 'saved');
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), {
    lab: { host: 'private.example', port: 22, username: 'private-user', agent: 'pageant', description: '内网仿真' },
  });
  assert.deepEqual(manage('list').connections, [{ name: 'lab', description: '内网仿真' }]);
  save();
  assert.deepEqual(JSON.parse(await readFile(defaults, 'utf8')), { sshConfigFile: file });
  const list = await setupFromTool({ action: 'list_connections' }, undefined, defaults);
  assert.deepEqual(list.descriptions, { lab: '内网仿真' });
  const configured = await setupFromTool({ localRoot: root, remoteRoot: '/src', remoteStateDir: '/state' }, undefined, defaults);
  assert.equal(configured.sshVerified, false);
  assert.equal(JSON.parse(await readFile(configured.profilePath, 'utf8')).connectionName, 'lab');
});

test('preserves existing array/object authentication, requires matching approval and refuses deleting the last entry', async t => {
  const { file, root, manage } = await fixture(t);
  const key = join(root, 'private-key.txt');
  await writeFile(key, 'not a real key');
  const item = { host: 'private.example', port: 22, username: 'private-user', password: 'secret-fixture',
    commandWhitelist: ['date'], proxy: 'https://proxy.invalid:443' };
  for (const data of [{ old: item }, [{ name: 'old', ...item }]]) {
    const original = JSON.stringify(data);
    await writeFile(file, original);
    const args = [...server, '--private-key', key, '--port', '2222'];
    const { revision } = manage('add', args);
    manage('add', [...args, '--apply', 'wrong'], false);
    await writeFile(file, original + '\n');
    manage('add', [...args, '--apply', revision], false);
    assert.equal(await readFile(file, 'utf8'), original + '\n');
    const fresh = manage('add', args).revision;
    manage('add', [...args, '--apply', fresh]);
    const saved = JSON.parse(await readFile(file, 'utf8'));
    assert.equal(Array.isArray(saved), Array.isArray(data));
    assert.deepEqual(Array.isArray(saved) ? saved[0] : saved.old, Array.isArray(data) ? data[0] : item);
    assert.equal((Array.isArray(saved) ? saved[1] : saved.lab).privateKey, key);
    manage('add', args, false);
    const rename = ['--name', 'lab', '--description', '平台一'];
    const describe = manage('describe', rename);
    manage('remove', ['--name', 'old', '--apply', describe.revision], false);
    manage('describe', [...rename, '--apply', describe.revision]);
    assert.deepEqual(manage('list').connections[1], { name: 'lab', description: '平台一' });
    const removal = manage('remove', ['--name', 'lab']);
    assert.equal(manage('list').connections.length, 2);
    manage('remove', ['--name', 'lab', '--apply', removal.revision]);
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), data);
    manage('remove', ['--name', 'old'], false);
  }
});

test('malformed secrets never appear in validation output, and ambiguous inputs leave files alone', async t => {
  const { manage, file, save } = await fixture(t);
  const invalid = '{"lab":{"password":"secret-fixture","port":"secret-fixture"}}';
  await writeFile(file, invalid);
  manage('list', [], false);
  save(false);
  assert.equal(await readFile(file, 'utf8'), invalid);
  const old = { host: 'private.example', port: 22, username: 'private-user', name: 'old', password: 'secret-fixture' };
  await writeFile(file, JSON.stringify([old, old]));
  manage('add', add, false);
  await writeFile(file, '{}');
  for (const args of [
    [...server, '--password', 'secret-fixture'], [...server, '--agent', 'agent', '--port', '65536'],
    [...add, '--name', '__proto__'], [...add, '--private-key', file], [...add, '--prompt-password'],
    [...server, '--private-key', 'relative-key'], [...server, '--prompt-passphrase'],
  ]) manage('add', args, false);
  assert.equal(await readFile(file, 'utf8'), '{}');
});

test('password or encrypted-key prompts allow planning, but refuse piped input and never stage partial files', async t => {
  const { root, manage, file } = await fixture(t);
  const key = join(root, 'private-key.txt');
  await writeFile(key, 'fixture');
  for (const args of [[...server, '--prompt-password'], [...server, '--private-key', key, '--prompt-passphrase']]) {
    const plan = manage('add', args);
    assert.equal(plan.localPrompt, true);
    const failed = manage('add', [...args, '--apply', plan.revision], false);
    assert.match(failed.error, /本机.*终端/);
    await assert.rejects(readFile(file), { code: 'ENOENT' });
  }
});

test('resetting a default library requires its observed path and never deletes the library', async t => {
  const { file, manage, save, defaultsTool } = await fixture(t);
  const plan = manage('add', add);
  manage('add', [...add, '--apply', plan.revision]);
  save();
  const prior = await readFile(file, 'utf8');
  assert.equal(defaultsTool(['--show']).sshConfigFile, file);
  defaultsTool(['--reset', file + '.stale'], false);
  assert.equal(defaultsTool(['--show']).sshConfigFile, file);
  defaultsTool(['--reset', file]);
  assert.equal(defaultsTool(['--show']).sshConfigFile, null);
  assert.equal(await readFile(file, 'utf8'), prior);
});

test('default-path helper does not replace a library or print objects from corrupt settings', async t => {
  const { file, defaults, save } = await fixture(t);
  const raw = JSON.stringify({ lab: { host: 'localhost', port: 22, username: 'test', password: 'secret-fixture' } });
  await writeFile(file, raw);
  const run = args => spawnSync(process.execPath, [join(scripts, 'set-default-config.mjs'), ...args],
    { encoding: 'utf8', env: { ...process.env, SSH_MCP_SETUP_DEFAULTS: file } });
  assert.equal(run([file]).status, 1);
  assert.equal(await readFile(file, 'utf8'), raw);
  await writeFile(file, JSON.stringify({ sshConfigFile: { password: 'secret-fixture' } }));
  const shown = run(['--show']);
  assert.equal(shown.status, 1);
  assert.doesNotMatch(shown.stdout + shown.stderr, /secret-fixture/);
  await writeFile(file, raw);
  await writeFile(defaults, raw);
  save(false);
  assert.equal(await readFile(defaults, 'utf8'), raw);
});

test('hard-linked libraries stay readable but atomic replacement cannot silently detach an alias', async t => {
  const { root, file, manage } = await fixture(t);
  const data = JSON.stringify({ old: { host: 'localhost', port: 22, username: 'dev', agent: 'pageant' } });
  await writeFile(file, data);
  const alias = join(root, 'alias.json');
  await link(file, alias);
  assert.deepEqual(manage('list').connections, [{ name: 'old' }]);
  const plan = manage('add', add, false);
  assert.match(plan.error, /硬链接/);
  assert.equal(await readFile(alias, 'utf8'), data);
});
