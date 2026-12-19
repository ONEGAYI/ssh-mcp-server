#!/usr/bin/env node
// Local protocol candidate only. Distribution, helpers and notices belong to package-offline.
import { build } from 'esbuild';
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
  await put('package.json', { name: manifest.name, type: 'module', private: true, version });
  const source = join(repo, 'plugin-skills/setup');
  const skill = join(output, 'skills/setup');
  await mkdir(join(skill, 'scripts'), { recursive: true });
  await mkdir(join(skill, 'references'));
  await copyFile(join(source, 'codex.md'), join(skill, 'SKILL.md'));
  for (const file of ['scripts/manage-connections.mjs', 'scripts/set-default-config.mjs',
    'references/connections.md', 'references/workspace.md', 'references/advanced.md', 'references/session-context.md']) {
    await copyFile(join(source, file), join(skill, file));
  }
  await mkdir(join(output, 'hooks'));
  await put('hooks/hooks.json', { hooks: { PreToolUse: [{
    matcher: '^mcp__ssh_mcp_workspace__remote_[a-z_]+$',
    hooks: [{ type: 'command', command: 'node "${PLUGIN_ROOT}/build/cli/codex-pretool.js"', timeout: 5 }],
  }] } });
  await put('.mcp.json', { mcpServers: {
    'ssh-mcp-workspace': { command: 'node', args: ['build/core/codex-server.js'], cwd: '.', env_vars: ['CODEX_HOME'] },
  } });
  await build({
    absWorkingDir: repo,
    entryPoints: { 'core/codex-server': 'src/core/codex-server.ts', 'cli/codex-pretool': 'src/cli/codex-pretool.ts',
      'cli/command-line-parser': 'src/cli/command-line-parser.ts', 'services/workspace-setup': 'src/services/workspace-setup.ts' },
    outdir: join(output, 'build'), platform: 'node', format: 'esm', target: 'node20',
    bundle: true, splitting: true, chunkNames: 'chunks/[name]-[hash]',
    // Match build-zcode-plugin: ssh2 catches these optional native imports.
    plugins: [{ name: 'pure-js-ssh2', setup(ctx) {
      ctx.onResolve({ filter: /^(cpu-features|\.\/crypto\/build\/Release\/sshcrypto\.node)$/ }, args => {
        if (/[\\/]ssh2[\\/]lib[\\/]protocol[\\/]/.test(args.importer)) {
          return { path: args.path, namespace: 'optional-ssh2' };
        }
      });
      ctx.onLoad({ filter: /.*/, namespace: 'optional-ssh2' }, () => ({
        contents: 'throw new Error("ssh2 optional accelerator not bundled");',
      }));
    } }],
    banner: { js: 'import { createRequire as __makeRequire } from "node:module"; const require = __makeRequire(import.meta.url);' },
  });
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  if (process.argv.length !== 3) throw new Error('Usage: node scripts/build-codex-plugin.mjs <new-plugin-directory>');
  await buildCodexCandidate(resolve(process.argv[2]));
}
