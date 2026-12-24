import { test } from 'node:test';
import { generateKeyPairSync, createHash } from 'node:crypto';
import { unzipSync } from 'fflate';
import ssh2 from 'ssh2';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const repo = fileURLToPath(new URL('../', import.meta.url));
const readJson = async path => JSON.parse(await readFile(path, 'utf8'));
const pkg = await readJson(join(repo, 'package.json'));
const name = 'ssh-mcp-server';
const rootVar = '${ZCODE_PLUGIN_ROOT}';
const invoke = (args, options = {}) => spawnSync(process.execPath, args, {
  cwd: repo, encoding: 'utf8', windowsHide: true, timeout: 90000, ...options,
});
function success(result) {
  assert.equal(result.status, 0, [result.error, result.stdout, result.stderr].filter(Boolean).join('\n'));
  return result.stdout;
}

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'ZCode 离线验证 '));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const plugin = join(root, 'plugin');
  const env = { HOME: root, USERPROFILE: root, SSH_MCP_SERVICE_STATE_DIR: join(root, 'service'),
    SSH_MCP_SETUP_DEFAULTS: join(root, 'defaults.json'), PATH: '', NODE_PATH: '', NODE_OPTIONS: '',
    ...(process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {}) };
  return { root, plugin, env };
}

async function withMcp(f, key, fn) {
  const server = (await readJson(join(f.plugin, '.mcp.json'))).mcpServers[key];
  assert.equal(server.command, 'node');
  const client = new Client({ name: 'distribution-test', version: '1' });
  const transport = new StdioClientTransport({ command: f.node ?? process.execPath,
    args: server.args.map(arg => arg.replace(rootVar, f.plugin)), cwd: f.root, env: f.env, stderr: 'pipe' });
  let diagnostic = '';
  transport.stderr?.on('data', data => { diagnostic = (diagnostic + data).slice(-2500); });
  try {
    await client.connect(transport);
    assert.equal(client.getServerVersion().version, pkg.version);
    const names = (await client.listTools()).tools.map(tool => tool.name);
    await fn(client, names);
  } catch (error) {
    throw new Error(error.message + '\n' + diagnostic, { cause: error });
  } finally { await client.close(); }
}

test('the prebuilt ZCode plugin is standalone, movable and needs neither npm nor a bundled Node', async t => {
  const f = await fixture(t);
  const build = ['scripts/build-zcode-plugin.mjs', '--output', f.plugin];
  success(invoke(build));
  const release = await readJson(join(f.plugin, 'release.json'));
  assert.equal(release.pluginName, name);
  assert.equal(release.pluginVersion, pkg.version);
  const paths = (await readdir(f.plugin, { recursive: true })).map(p => p.replaceAll('\\', '/'));
  assert.ok(paths.includes('build/remote/agent.py'));
  assert.ok(paths.includes('build/cli/service-host.js'));
  assert.ok(paths.includes('THIRD_PARTY_NOTICES.txt'));
  const notices = await readFile(join(f.plugin, 'THIRD_PARTY_NOTICES.txt'), 'utf8');
  assert.match(notices, /ssh2@/);
  assert.doesNotMatch(notices, /\(undefined\)/);
  const skill = await readFile(join(f.plugin, 'plugin-skills/setup/SKILL.md'), 'utf8');
  assert.doesNotMatch(skill, /npm (install|ci|run build)|缺少 build/);
  assert.match(skill, /remote_setup/);
  const links = [...skill.matchAll(/\]\((references\/[^)]+\.md)\)/g)].map(m => m[1]);
  assert.deepEqual(links.sort(), ['advanced', 'connections', 'migration', 'session-context', 'settings', 'troubleshooting', 'workspace']
    .map(name => 'references/' + name + '.md'));
  for (const link of links) assert.ok(paths.includes('plugin-skills/setup/' + link), link);
  assert.ok(!paths.includes('plugin-skills/setup/development.md'));
  assert.ok(!paths.some(p => /(^|\/)(node_modules|runtime|src|test|\.git|\.artifacts)(\/|$)|\.(node|ts|map)$/i.test(p)));
  assert.deepEqual(paths.filter(p => /\.exe$/i.test(p)), ['build/util/pagent.exe'], 'only the ssh2 Pageant bridge, never node.exe');
  assert.equal((await readJson(join(f.plugin, '.zcode-plugin/plugin.json'))).version, pkg.version);
  await withMcp(f, 'ssh-mcp-workspace', (_, names) => {
    for (const key of ['remote_setup', 'remote_workspace', 'remote_bash', 'remote_bindings', 'remote_read']) assert.ok(names.includes(key));
  });
  const run = (args, options) => success(invoke(args, { cwd: f.plugin, env: f.env, ...options }));
  assert.equal(run(['build/index.js', '--version']).trim(), pkg.version);
  const hooks = (await readJson(join(f.plugin, 'hooks/hooks.json'))).hooks;
  for (const key of ['PreToolUse', 'Stop', 'UserPromptSubmit', 'SessionStart']) {
    const hook = hooks[key][0].hooks[0];
    assert.equal(hook.command, 'node');
    const input = JSON.stringify({ hook_event_name: key, session_id: 'test', cwd: f.root });
    assert.deepEqual(JSON.parse(run(hook.args.map(arg => arg.replace(rootVar, f.plugin)), { input })), {});
  }
  const wrapper = (await readJson(join(f.plugin, '.zcode-plugin/plugin.json'))).extension.main;
  run(['--input-type=module', '-e', 'const ext=await import(' + JSON.stringify(pathToFileURL(join(f.plugin, wrapper)).href)
    + '); if(typeof ext.activate!=="function") throw Error("missing activate"); await ext.deactivate(); await import("./build/extension/main.js")']);
  const config = join(f.root, 'ssh.json');
  const add = ['plugin-skills/setup/scripts/manage-connections.mjs', 'add', config,
    '--name', 'local', '--host', '127.0.0.1', '--port', '1', '--username', 'test', '--agent', 'mock'];
  const preview = JSON.parse(run(add));
  assert.equal(JSON.parse(run([...add, '--apply', preview.revision])).status, 'saved');
  assert.equal(JSON.parse(run(['plugin-skills/setup/scripts/set-default-config.mjs', config])).ok, true);
  run(['scripts/setup-workspace.mjs', '--help']);
  await withMcp(f, 'ssh-mcp-workspace', async client => {
    const context = { workspace_path: f.root, session_id: 'fixture' };
    const setup = async args => {
      const result = await client.callTool({ name: 'remote_setup', arguments: args,
        _meta: { ...context, 'com.zcode/request-context': context } });
      assert.equal(result.isError, undefined, result.content[0].text);
      return JSON.parse(result.content[0].text);
    };
    assert.deepEqual((await setup({ action: 'list_connections' })).connections, ['local']);
    const binding = { localRoot: f.root, bindingName: 'lab' };
    const result = await setup({ ...binding, remoteRoot: '/src', remoteStateDir: '/state' });
    assert.equal(result.sshVerified, false);
    assert.equal(result.status, 'configured');
    const { revision } = await setup({ action: 'inspect', ...binding });
    await setup({ action: 'update', ...binding, revision, sessionStart: { enabled: true },
      policy: { search: { respectGitignore: true } } });
    const after = await setup({ action: 'inspect', ...binding });
    assert.equal(after.config.policy.search.respectGitignore, true);
    assert.equal(after.config.sessionStart.enabled, true);
    assert.equal(after.config.connectionName, 'local');
    assert.ok(!(await readdir(f.root)).includes('.zcode'));
  });
  const service = (...args) => JSON.parse(run(['build/cli/job.js', 'service', ...args]));
  try {
    service('ensure', '--idle-timeout', '30000');
    assert.equal(service('status').service.buildVersion, pkg.version);
  } finally { service('stop', '--force'); }
  assert.notEqual(invoke(build).status, 0, 'an existing output directory is never overwritten');
});

async function exerciseSsh(f) {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
  const connections = new Set();
  let helpers;
  const server = new ssh2.Server({ hostKeys: [privateKey] }, peer => {
    connections.add(peer);
    peer.on('close', () => connections.delete(peer));
    peer.on('authentication', ctx => ctx.accept());
    peer.on('ready', () => peer.on('session', accept => {
      accept().on('exec', (open, reject, info) => {
        const channel = open(), chunks = [];
        channel.on('data', data => chunks.push(data));
        channel.on('end', () => {
          const input = Buffer.concat(chunks).toString();
          if (info.command.includes(' -c ')) {
            helpers = Object.keys(JSON.parse(input).files);
            channel.write('installed\n');
          } else {
            const result = { ok: true, result: { marker: 'offline-loopback' } };
            channel.write('SSH_MCP_V1 ' + Buffer.from(JSON.stringify(result)).toString('base64') + '\n');
          }
          channel.exit(0);
          channel.end();
        });
      });
    }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    await writeFile(join(f.root, 'ssh.json'), JSON.stringify({
      local: { host: '127.0.0.1', port: server.address().port, username: 'test', password: 'fixture-only' },
    }));
    await writeFile(join(f.root, '.ssh-mcp-workspace.json'), JSON.stringify({
      workspaceId: 'distribution', connectionName: 'local', sshConfigFile: './ssh.json',
      remoteRoot: '/work', remoteStateDir: '/state', localStateDir: './local-state',
    }));
    await withMcp(f, 'ssh-mcp-workspace', async client => {
      const context = { workspace_path: f.root, session_id: 'fixture' };
      const result = await client.callTool({ name: 'remote_workspace', arguments: {},
        _meta: { ...context, 'com.zcode/request-context': context } }, undefined, { timeout: 10000 });
      assert.equal(result.isError, undefined, result.content[0].text);
      assert.equal(JSON.parse(result.content[0].text).marker, 'offline-loopback');
      assert.ok(helpers.includes('agent.py') && helpers.includes('transfer.py'));
    });
  } finally {
    for (const peer of connections) peer.end();
    await new Promise(resolve => server.close(resolve));
  }
}

test('offline installs a local ZCode market and builds an identical ZIP candidate outside the bundle', async t => {
  const f = await fixture(t);
  const offline = join(f.root, 'offline'), market = join(f.root, 'preview');
  const args = ['scripts/package-offline.mjs', '--output', offline, '--market-output', market];
  success(invoke(args));
  const local = await readJson(join(offline, 'marketplace.json'));
  assert.equal(local.name, name);
  assert.equal(local.plugins[0].source, './plugins/' + name);
  assert.doesNotMatch(JSON.stringify(local), /npm|依赖构建|https?:/);
  const manifest = await readJson(join(offline, 'MANIFEST.json'));
  const paths = new Set(manifest.files.map(row => row.path));
  const prefix = 'plugins/' + name + '/';
  for (const path of ['build/index.js', 'scripts/install-agy-plugin.mjs', 'scripts/setup-workspace.mjs',
    'AGENTS.md', 'ZCode-Offline.cmd', 'scripts/zcode-offline.mjs', prefix + 'release.json',
    prefix + 'hooks/hooks.json', prefix + '.mcp.json', prefix + 'extension/index.js']) {
    assert.ok(paths.has(path), path);
  }
  assert.ok(!paths.has('.mcp.json'), 'outer root is a market, never a second plugin');
  assert.ok(![...paths].some(path => /^node_modules\/(?:esbuild|fflate|typescript|@esbuild|\.bin)\//.test(path)));
  assert.ok(![...paths].some(path => path.startsWith('node_modules/ssh2/test/')),
    'ssh2 test keys and fixtures must stay out of the Windows distribution');
  assert.ok(paths.has('node_modules/ssh2/lib/client.js'));
  const candidate = await readJson(join(market, 'marketplace.json'));
  const entry = candidate.plugins[0];
  const zipName = name + '-' + pkg.version + '.zip';
  const bytes = await readFile(join(market, zipName));
  assert.equal(entry.source.type, 'zip');
  assert.equal(entry.source.source, 'url');
  assert.ok(entry.source.url.endsWith('/v' + pkg.version + '/' + zipName));
  assert.equal(entry.source.stripRoot, false);
  assert.equal(entry.source.sha256, createHash('sha256').update(bytes).digest('hex'));
  const zip = unzipSync(bytes);
  assert.deepEqual(Object.keys(zip).sort(), [...paths].filter(p => p.startsWith(prefix)).map(p => p.slice(prefix.length)).sort());
  f.plugin = join(offline, 'plugins', name);
  for (const [file, data] of Object.entries(zip)) assert.ok((await readFile(join(f.plugin, file))).equals(data), file);
  f.node = join(offline, 'runtime', process.platform === 'win32' ? 'node.exe' : 'node');
  await withMcp(f, 'ssh-mcp-workspace', (_, names) => assert.ok(names.includes('remote_bash') && names.includes('remote_setup')));
  assert.notEqual(invoke(args).status, 0);
});

test('the shipped plugin opens SSH without native modules and installs the Python helper', async t => {
  const f = await fixture(t);
  success(invoke(['scripts/build-zcode-plugin.mjs', '--output', f.plugin]));
  await exerciseSsh(f);
});
