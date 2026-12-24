#!/usr/bin/env node
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { buildPluginRuntime, nativeHook } from './build-plugin-runtime.mjs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const repo = fileURLToPath(new URL('../', import.meta.url));
const json = async path => JSON.parse(await readFile(join(repo, path), 'utf8'));
export async function buildZcodePlugin(output) {
  const pkg = await json('package.json');
  const manifest = await json('.zcode-plugin/plugin.json');
  const market = await json('marketplace.json');
  const lock = await json('package-lock.json');
  const entry = market.plugins.find(p => p.name === manifest.name);
  if (!entry || [manifest.version, entry.version, lock.version, lock.packages[''].version].some(v => v !== pkg.version)) {
    throw new Error('Plugin, marketplace and package versions must match');
  }
  await mkdir(output); // Never overwrite an installation or mix two builds.
  const copy = async path => {
    const target = join(output, path);
    await mkdir(dirname(target), { recursive: true });
    await copyFile(join(repo, path), target);
  };
  for (const path of ['LICENSE', '.zcode-plugin/plugin.json', '.mcp.json', 'hooks/hooks.json',
    'hooks/entry.mjs', 'extension/index.js', 'plugin-skills/setup/scripts/set-default-config.mjs',
    'plugin-skills/setup/scripts/manage-connections.mjs', 'plugin-skills/setup/SKILL.md',
    'scripts/setup-workspace.mjs']) await copy(path);
  for (const topic of ['connections', 'workspace', 'advanced', 'session-context', 'settings', 'migration', 'troubleshooting']) {
    await copy('plugin-skills/setup/references/' + topic + '.md');
  }
  if (nativeHook) {
    const hooks = await json('hooks/hooks.json');
    const hook = hooks.hooks.PreToolUse[0].hooks[0];
    hook.command = '${ZCODE_PLUGIN_ROOT}/build/cli/hook-windows.exe';
    hook.args = ['zcode'];
    await writeFile(join(output, 'hooks/hooks.json'), JSON.stringify(hooks, null, 2) + '\n');
  }
  return buildPluginRuntime(output, manifest, [
    'core/plugin-workspace-server', 'core/plugin-zcode', 'extension/main', 'cli/plugin-hook', 'cli/zcode-pretool',
    'services/codex-migration',
  ]);
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const { values } = parseArgs({ options: { output: { type: 'string' } } });
  if (!values.output) throw new Error('Usage: npm run build:zcode -- --output <new-plugin-directory>');
  const output = resolve(values.output);
  console.log(JSON.stringify({ output, ...await buildZcodePlugin(output) }));
}
