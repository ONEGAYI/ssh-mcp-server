#!/usr/bin/env node
import { buildPluginRuntime, nativeHook } from './build-plugin-runtime.mjs';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repo = fileURLToPath(new URL('../', import.meta.url));
const json = async path => JSON.parse(await readFile(join(repo, path), 'utf8'));

export async function buildCodexCandidate(output) {
  const { version } = await json('package.json');
  const manifest = {
    name: 'ssh-mcp-server', description: 'SSH 远端工作区：配置、文件操作和任务恢复。',
    mcpServers: './.mcp.json', skills: './skills/',
  };
  await mkdir(output);
  await mkdir(join(output, '.codex-plugin'));
  const put = (file, data) => writeFile(join(output, file), JSON.stringify(data, null, 2) + '\n');
  await put('.codex-plugin/plugin.json', { ...manifest, version });
  await copyFile(join(repo, 'LICENSE'), join(output, 'LICENSE'));
  const source = join(repo, 'plugin-skills/setup');
  const skill = join(output, 'skills/setup');
  await mkdir(join(skill, 'scripts'), { recursive: true });
  await mkdir(join(skill, 'references'));
  await copyFile(join(source, 'codex.md'), join(skill, 'SKILL.md'));
  for (const file of ['scripts/manage-connections.mjs', 'scripts/set-default-config.mjs',
    'references/connections.md', 'references/workspace.md', 'references/advanced.md', 'references/session-context.md',
    'references/migration.md', 'references/settings.md', 'references/codex-wake.md']) {
    await copyFile(join(source, file), join(skill, file));
  }
  await mkdir(join(output, 'hooks'));
  const recovery = (event, timeout) => [{ hooks: [{
    type: 'command', command: 'node "${PLUGIN_ROOT}/build/cli/codex-hook.js" ' + event,
    timeout, additionalContextLimit: 0,
  }] }];
  await put('hooks/hooks.json', { hooks: {
    PreToolUse: [{
      matcher: '^mcp__ssh_mcp_workspace__remote_[a-z_]+$',
      hooks: [{ type: 'command', command: nativeHook
        ? '"${PLUGIN_ROOT}/build/cli/hook-windows.exe" codex'
        : 'node "${PLUGIN_ROOT}/build/cli/codex-pretool.js"', timeout: 5 }],
    }],
    SessionStart: recovery('session-start', 65),
    UserPromptSubmit: recovery('user-prompt-submit', 15),
  } });
  await put('.mcp.json', { mcpServers: {
    'ssh-mcp-workspace': { command: 'node', args: ['build/core/codex-server.js'], cwd: '.', env_vars: ['CODEX_HOME'] },
  } });
  return buildPluginRuntime(output, manifest, ['core/codex-server', 'cli/codex-pretool', 'cli/codex-hook']);
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  if (process.argv.length !== 3) throw new Error('Usage: node scripts/build-codex-plugin.mjs <new-plugin-directory>');
  await buildCodexCandidate(resolve(process.argv[2]));
}
