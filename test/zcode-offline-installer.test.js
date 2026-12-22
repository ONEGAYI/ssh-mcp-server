import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, copyFile, rm, writeFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const name = 'ssh-mcp-server', id = name + '@' + name;
const { version } = JSON.parse(await readFile(new URL('../package.json', import.meta.url)));

async function setup(t) {
  // Use the same SDK dependency as the production outer bundle.
  const dir = await mkdtemp(fileURLToPath(new URL('../build/ZCode 离线安装 ', import.meta.url)));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 4 }));
  const desktop = join(dir, 'ZCode.exe'), plugin = join(dir, 'plugins', name);
  for (const path of [plugin, join(dir, 'scripts'), join(dir, 'resources/glm')]) await mkdir(path, { recursive: true });
  await writeFile(desktop, '');
  const script = join(dir, 'scripts/zcode-offline.mjs');
  await copyFile(new URL('../scripts/zcode-offline.mjs', import.meta.url), script);
  await writeFile(join(dir, 'marketplace.json'), JSON.stringify({
    name, plugins: [{ name, version, source: './plugins/' + name }],
  }));
  await writeFile(join(plugin, 'release.json'), JSON.stringify({ pluginName: name, pluginVersion: version }));
  await mkdir(join(plugin, 'build/core'), { recursive: true });
  await copyFile(new URL('../.mcp.json', import.meta.url), join(plugin, '.mcp.json'));
  await writeFile(join(plugin, 'build/core/plugin-zcode.js'),
    'import {runZcodePluginServer} from "' + new URL('../build/core/plugin-zcode.js', import.meta.url).href + '"; await runZcodePluginServer();');
  await writeFile(join(plugin, 'build/index.js'), '// built v1');
  const market = { name, source: { source: 'directory', path: dir } };
  const installed = { id, name, enabled: true, version, rootPath: plugin, skillCount: 1,
    mcpServerNames: ['plugin:' + name + ':ssh-mcp-workspace'],
    hookDetails: ['PreToolUse', 'Stop', 'UserPromptSubmit', 'SessionStart'].map(event => ({ event, runnable: true })),
    diagnostics: [] };
  const state = join(dir, 'state.json');
  await writeFile(join(dir, 'resources/glm/zcode.cjs'), [
    'const fs = require("node:fs"), file = process.env.TEST_STATE;',
    'const s = JSON.parse(fs.readFileSync(file)), args = process.argv.slice(2);',
    'const cmd = args.slice(1, args[1] === "marketplace" ? 3 : 2).join(" ");',
    'if (args[0] !== "plugins" || !args.includes("--json")) process.exit(2);',
    'if (cmd === "marketplace list") console.log(JSON.stringify(s.markets));',
    'else if (cmd === "list") console.log(JSON.stringify(s.plugins));',
    'else if (cmd === "validate") console.log(JSON.stringify({ok: true, diagnostics: []}));',
    'else {',
    '  s.writes.push(args.join(" "));',
    '  if (cmd === "install" || cmd === "update") s.plugins = [s.installed];',
    '  if (cmd === "marketplace add") s.markets = [s.market];',
    '  fs.writeFileSync(file, JSON.stringify(s)); console.log(JSON.stringify({ok: true}));',
    '}',
  ].join('\n'));
  const run = async (markets, plugins, args = ['--install'], override = {}) => {
    await writeFile(state, JSON.stringify({ market, installed, writes: [], markets, plugins, ...override }));
    const result = spawnSync(process.execPath, [script, '--desktop', desktop, ...args], {
      cwd: dir, windowsHide: true, encoding: 'utf8', env: { ...process.env, TEST_STATE: state }, timeout: 15000,
    });
    return { ...result, writes: JSON.parse(await readFile(state, 'utf8')).writes };
  };
  return { run, installed, market, dir };
}

test('offline installer previews by default, installs once and only updates an older local copy', async t => {
  const { run, installed, market, dir } = await setup(t);
  const preview = await run([], [], []);
  assert.equal(preview.status, 0, preview.stderr);
  assert.deepEqual(preview.writes, []);
  const fresh = await run([], []);
  assert.equal(fresh.status, 0, fresh.stderr);
  assert.deepEqual(fresh.writes, ['plugins marketplace add ' + dir + ' --scope user --json',
    'plugins install ' + id + ' --scope user --json']);
  const again = await run([market], [installed]);
  assert.equal(again.status, 0, again.stderr);
  assert.deepEqual(again.writes, []);
  const upgrade = await run([market], [{ ...installed, version: '3.0.9' }]);
  assert.equal(upgrade.status, 0, upgrade.stderr);
  assert.deepEqual(upgrade.writes, ['plugins marketplace update ' + name + ' --json',
    'plugins update ' + id + ' --scope user --json']);
});

test('offline installer refuses conflicts, disabled plugins, downgrades and incomplete cached registrations', async t => {
  const { run, installed, market } = await setup(t);
  for (const [markets, plugins] of [
    [[{ ...market, source: { source: 'github' } }], []],
    [[{ ...market, source: { source: 'directory', path: tmpdir() } }], []],
    [[], [installed]], [[market], [{ ...installed, enabled: false }]],
    [[market], [{ ...installed, version: '999.0.0' }]],
    [[market], [{ ...installed, version: 'unknown' }]],
    [[market], [{ ...installed, id: name + '@other' }]],
    [[market], [{ ...installed, mcpServerNames: [] }]],
    [[market], [{ ...installed, mcpServerNames: [...installed.mcpServerNames, 'plugin:' + name + ':ssh-mcp-setup'] }]],
    [[market], [{ ...installed, hookDetails: [] }]],
    [[market], [{ ...installed, hookDetails: installed.hookDetails.filter(h => h.event !== 'PreToolUse') }]],
    [[market], [{ ...installed, rootPath: tmpdir() }]],
  ]) {
    const result = await run(markets, plugins);
    assert.notEqual(result.status, 0);
    assert.deepEqual(result.writes, []);
  }
  const stale = join(installed.rootPath, '../../cache');
  await mkdir(join(stale, 'build'), { recursive: true });
  await copyFile(join(installed.rootPath, 'release.json'), join(stale, 'release.json'));
  await writeFile(join(stale, 'build/index.js'), '// stale build, same version');
  const staleResult = await run([market], [{ ...installed, rootPath: stale }]);
  assert.notEqual(staleResult.status, 0, 'same version with stale code is not a successful install');
  assert.deepEqual(staleResult.writes, []);
  const incomplete = await run([], [], ['--install'], { installed: { ...installed, skillCount: 0 } });
  assert.notEqual(incomplete.status, 0, 'must verify registration after install');
});

test('offline installer rejects a registered MCP with a substituted tool before installing or launching', async t => {
  const { run, market, installed } = await setup(t);
  const v4 = JSON.parse(await readFile(new URL('./fixtures/registration-v4.json', import.meta.url)));
  const names = [...v4.setup, ...v4.plugin].map(tool => tool.name === 'remote_ack' ? 'remote_wrong' : tool.name);
  await writeFile(join(installed.rootPath, 'build/core/plugin-zcode.js'), `
    import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
    import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
    const server = new McpServer({ name: 'ssh-mcp-workspace', version: ${JSON.stringify(version)} });
    for (const name of ${JSON.stringify(names)}) server.registerTool(name, {}, async () => ({content:[]}));
    await server.connect(new StdioServerTransport());
  `);
  for (const result of [await run([], []), await run([market], [installed])]) {
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /remote_ack/);
    assert.deepEqual(result.writes, []);
  }
});
