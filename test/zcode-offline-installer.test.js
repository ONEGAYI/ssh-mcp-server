import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, copyFile, rm, writeFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const name = 'ssh-mcp-server', id = name + '@' + name;

async function setup(t) {
  const dir = await mkdtemp(join(tmpdir(), 'ZCode 离线安装 '));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 4 }));
  const desktop = join(dir, 'ZCode.exe'), plugin = join(dir, 'plugins', name);
  for (const path of [plugin, join(dir, 'scripts'), join(dir, 'resources/glm')]) await mkdir(path, { recursive: true });
  await writeFile(desktop, '');
  const script = join(dir, 'scripts/zcode-offline.mjs');
  await copyFile(new URL('../scripts/zcode-offline.mjs', import.meta.url), script);
  await writeFile(join(dir, 'marketplace.json'), JSON.stringify({
    name, plugins: [{ name, version: '3.1.0', source: './plugins/' + name }],
  }));
  await writeFile(join(plugin, 'release.json'), JSON.stringify({ pluginName: name, pluginVersion: '3.1.0' }));
  await mkdir(join(plugin, 'build'));
  await writeFile(join(plugin, 'build/index.js'), '// built v1');
  const market = { name, source: { source: 'directory', path: dir } };
  const installed = { id, name, enabled: true, version: '3.1.0', rootPath: plugin, skillCount: 1,
    mcpServerNames: ['plugin:' + name + ':ssh-mcp-workspace', 'plugin:' + name + ':ssh-mcp-setup'],
    hookDetails: ['Stop', 'UserPromptSubmit', 'SessionStart'].map(event => ({ event, runnable: true })),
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
    [[market], [{ ...installed, version: '3.10.0' }]],
    [[market], [{ ...installed, version: 'unknown' }]],
    [[market], [{ ...installed, id: name + '@other' }]],
    [[market], [{ ...installed, mcpServerNames: [] }]],
    [[market], [{ ...installed, hookDetails: [] }]],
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
