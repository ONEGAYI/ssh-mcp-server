import { validateSkill } from '../scripts/check-settings.mjs';
import { assertPluginDirectory } from './fixtures/plugin-directory.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { unzipSync } from 'fflate';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { agyHookArgv } from '../build/services/client-hooks.js';

const repo = fileURLToPath(new URL('../', import.meta.url));
const json = async path => JSON.parse(await readFile(path, 'utf8'));
const { version } = await json(join(repo, 'package.json'));
const name = 'ssh-mcp-server';
function run(node, args, opts) {
  const result = spawnSync(node, args, { ...opts, timeout: 120000, encoding: 'utf8', windowsHide: true });
  assert.equal(result.status, 0, result.error?.message || result.stderr || result.stdout);
  return result.stdout.trim();
}

async function checkAgy(client, host, plugin, node, root, env) {
  const cwd = join(root, host + ' 工程');
  await mkdir(cwd);
  const sshConfigFile = join(root, host + '.json');
  await writeFile(sshConfigFile, JSON.stringify({ lab: { host: '127.0.0.1', port: 1, username: 'test', agent: 'mock' } }));
  const ctx = { session_id: 'fixture', workspace_path: cwd };
  const input = { clients: [host, 'agy'], sshConfigFile, remoteRoot: '/work', remoteStateDir: '/state' };
  let seq = 0;
  async function setup(args) {
    let meta = { ...ctx, 'com.zcode/request-context': ctx };
    if (host === 'codex') {
      const id = 'setup-' + ++seq;
      const event = { hook_event_name: 'PreToolUse', tool_name: 'mcp__ssh_mcp_workspace__remote_setup',
        tool_use_id: id, session_id: 'fixture', turn_id: 'turn1', cwd, tool_input: args };
      run(node, [join(plugin, 'build/cli/codex-pretool.js')], { cwd, env, input: JSON.stringify(event) });
      meta = { threadId: 'fixture', callId: id, 'x-codex-turn-metadata': { turn_id: 'turn1', thread_id: 'fixture' } };
    }
    const response = await client.callTool({ name: 'remote_setup', _meta: meta, arguments: args });
    assert.ok(!response.isError, response.content[0].text);
    return JSON.parse(response.content[0].text);
  }
  assert.equal((await setup({ action: 'catalog' })).categories.length, 8);
  const pref = await setup({ action: 'inspect_global' });
  const changed = await setup({ action: 'update_global', revision: pref.revision, global: { inlineWaitMs: 5000 } });
  assert.equal((await setup({ action: 'inspect_global' })).config.inlineWaitMs, 5000);
  const restored = await setup({ action: 'reset_global', setting: 'inlineWaitMs', revision: changed.revision });
  assert.equal(restored.config.inlineWaitMs, 10000);
  assert.equal((await setup(input)).status, 'configured');
  const [agy] = await readdir(join(cwd, '.agents/plugins'));
  const dir = join(cwd, '.agents/plugins', agy);
  const workspace = (await json(join(dir, 'mcp_config.json'))).mcpServers.workspace;
  assert.equal(workspace.args[0], join(plugin, 'build/index.js'));
  const [hooks] = Object.values(await json(join(dir, 'hooks.json')));
  for (const [event, file] of [['SessionStart', 'session-start.js'], ['PreInvocation', 'recovery.js']]) {
    const [executable, script] = agyHookArgv(hooks[event][0]);
    assert.equal(executable, workspace.command);
    assert.equal(script, join(plugin, 'build/cli', file));
  }
  const legacy = new Client({ name: 'agy-test', version: '1' });
  try {
    await legacy.connect(new StdioClientTransport({ ...workspace, cwd, env }));
    assert.ok((await legacy.listTools()).tools.some(tool => tool.name === 'remote_workspace'));
  } finally { await legacy.close(); }
}

test('default offline directory relocates with two distinct local markets and standalone runtimes', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), '双宿主 离线 ')));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const pack = join(root, 'pack'), preview = join(root, 'preview'), moved = join(root, '搬迁 后');
  run(process.execPath, ['scripts/package-offline.mjs', '--output', pack, '--market-output', preview], { cwd: repo });
  await rename(pack, moved);
  const node = join(moved, 'runtime', process.platform === 'win32' ? 'node.exe' : 'node');
  const env = { HOME: root, USERPROFILE: root, CODEX_HOME: root, NODE_PATH: '', NODE_OPTIONS: '', PATH: '',
    ...(process.platform === 'win32' && { SystemRoot: process.env.SystemRoot }) };
  assert.equal(run(node, ['build/index.js', '--version'], { cwd: moved, env }), version);
  const files = (await json(join(moved, 'MANIFEST.json'))).files.map(f => f.path);
  assert.ok(files.includes('node_modules/ssh2/lib/client.js'));
  assert.ok(!files.some(f => /^build\/(npm-cache\/|.*\.log$)|^node_modules\/ssh2\/test\//.test(f)));
  const zcode = await json(join(moved, 'marketplace.json'));
  const codex = await json(join(moved, 'codex-market/.agents/plugins/marketplace.json'));
  assert.deepEqual(zcode.plugins.map(p => p.source), ['./plugins/' + name]);
  assert.deepEqual(codex.plugins.map(p => p.source), [{ source: 'local', path: './plugins/' + name }]);
  // Only the ZCode inventory is simulated; the installer, SDK, runtime and
  // tools/list probe all come from the relocated production directory.
  const desktop = join(root, 'ZCode.exe');
  await mkdir(join(root, 'resources/glm'), { recursive: true });
  await writeFile(desktop, '');
  const market = { name, source: { source: 'directory', path: moved } };
  const installed = { name, id: name + '@' + name, version, enabled: true, skillCount: 1,
    rootPath: join(moved, 'plugins', name), mcpServerNames: ['plugin:' + name + ':ssh-mcp-workspace'],
    hookDetails: ['PreToolUse', 'Stop', 'UserPromptSubmit', 'SessionStart'].map(event => ({ event, runnable: true })) };
  await writeFile(join(root, 'resources/glm/zcode.cjs'), `
    if (!process.argv.includes('list')) process.exit(1);
    console.log(JSON.stringify(process.argv.includes('marketplace') ? ${JSON.stringify([market])} : ${JSON.stringify([installed])}));
  `);
  assert.match(run(node, ['scripts/zcode-offline.mjs', '--desktop', desktop], { cwd: moved, env }), /21 个工具/);
  const zip = unzipSync(await readFile(join(preview, name + '-' + version + '.zip')));
  for (const host of ['zcode', 'codex']) {
    const isCodex = host === 'codex';
    const plugin = join(root, host);
    await rename(join(moved, isCodex ? 'codex-market' : '', 'plugins', name), plugin);
    const paths = (await readdir(plugin, { recursive: true })).map(p => p.replaceAll('\\', '/'));
    assert.ok(!paths.some(p => /(^|\/)(node_modules|src|runtime|\.git)(\/|$)/.test(p)));
    assert.ok(!paths.includes(isCodex ? '.zcode-plugin' : '.codex-plugin'));
    if (!isCodex) {
      assert.deepEqual(Object.keys(zip).sort(), files.filter(f => f.startsWith('plugins/' + name + '/'))
        .map(f => f.slice(('plugins/' + name + '/').length)).sort());
      for (const [file, data] of Object.entries(zip)) assert.ok((await readFile(join(plugin, file))).equals(data), file);
    }
    const manifest = await json(join(plugin, '.' + host + '-plugin/plugin.json'));
    assert.equal(manifest.version, version);
    const skill = join(plugin, manifest.skills, 'setup');
    assert.equal(paths.filter(p => p.endsWith('/SKILL.md')).length, 1);
    const guide = await readFile(join(skill, 'SKILL.md'), 'utf8');
    assert.match(guide, /^name: setup$/m);
    await validateSkill(pathToFileURL(skill + '/'), guide, host);
    for (const [, link] of guide.matchAll(/\]\((references\/[^)]+\.md)\)/g)) await readFile(join(skill, link));
    const hooks = (await json(join(plugin, 'hooks/hooks.json'))).hooks;
    assert.deepEqual(Object.keys(hooks).sort(), isCodex
      ? ['PreToolUse', 'SessionStart', 'UserPromptSubmit']
      : ['PreToolUse', 'SessionStart', 'Stop', 'UserPromptSubmit']);
    const { mcpServers } = await json(join(plugin, '.mcp.json'));
    assert.doesNotMatch(JSON.stringify({ manifest, hooks, mcpServers }), isCodex ? /ZCODE_PLUGIN_ROOT/ : /\$\{PLUGIN_ROOT\}/);
    assert.deepEqual(Object.keys(mcpServers), ['ssh-mcp-workspace']);
    for (const file of ['build/cli/service-host.js', 'build/cli/recovery.js', 'build/cli/session-start.js',
      'build/cli/job.js', 'build/util/pagent.exe', 'build/remote/agent.py', 'build/remote/transfer.py']) {
      assert.ok(paths.includes(file), file);
    }
    assert.match(await readFile(join(plugin, 'THIRD_PARTY_NOTICES.txt'), 'utf8'), /ssh2@/);
    assert.equal(run(node, ['build/index.js', '--version'], { cwd: plugin, env }), version);
    run(node, [join(skill, 'scripts/set-default-config.mjs'), '--show'], { cwd: root, env });
    const config = mcpServers['ssh-mcp-workspace'];
    const client = new Client({ name: 'package-test', version: '1' });
    const transport = new StdioClientTransport({ command: node, cwd: isCodex ? plugin : root, env,
      args: config.args.map(arg => arg.replace('${ZCODE_PLUGIN_ROOT}', plugin)) });
    try {
      await client.connect(transport);
      const { tools } = await client.listTools();
      assertPluginDirectory(tools, t, host);
      await checkAgy(client, host, plugin, node, root, env);
    } finally { await client.close(); }
  }
  assert.match(await readFile(join(moved, 'AGENTS.md'), 'utf8'), /codex-market/);
  for (const file of ['ZCode-Offline.cmd', 'scripts/zcode-offline.mjs', 'build/cli/codex-wake.js']) assert.ok(files.includes(file), file);
});
