#!/usr/bin/env node
// All runnable modules (including shared chunks) stay exactly one level
// below build/: import.meta.url locates package.json, helpers and sibling CLIs.
import { build } from 'esbuild';
import { isBuiltin } from 'node:module';
import { copyFile, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const repo = fileURLToPath(new URL('../', import.meta.url));
const json = async path => JSON.parse(await readFile(join(repo, path), 'utf8'));
const entries = [
  'core/plugin-workspace-server', 'extension/main', 'config/workspace', 'services/workspace-setup',
  'cli/command-line-parser', 'cli/plugin-hook', 'cli/job', 'cli/service-host',
  'cli/recovery', 'cli/session-start', 'cli/transfer-worker',
];

const pureJsSsh = {
  name: 'pure-js-ssh2',
  setup(ctx) {
    // Both accelerators are optional inside ssh2's try/catch blocks. Do not
    // resolve native binaries from the build machine or the user's NODE_PATH.
    ctx.onResolve({ filter: /^(cpu-features|\.\/crypto\/build\/Release\/sshcrypto\.node)$/ }, args => {
      if (/[\\/]ssh2[\\/]lib[\\/]protocol[\\/]/.test(args.importer)) {
        return { path: args.path, namespace: 'optional-ssh2' };
      }
    });
    ctx.onLoad({ filter: /.*/, namespace: 'optional-ssh2' }, () => ({
      contents: 'throw new Error("ssh2 optional accelerator not bundled");',
    }));
  },
};

async function notices(meta) {
  const packages = new Set();
  for (const input of Object.keys(meta.inputs)) {
    const match = input.match(/^node_modules\/(?:@[^/]+\/)?[^/]+(?:\/node_modules\/(?:@[^/]+\/)?[^/]+)*/);
    if (match) packages.add(match[0]);
  }
  const blocks = [];
  for (const dir of [...packages].sort()) {
    const manifest = await json(dir + '/package.json');
    const names = (await readdir(join(repo, dir))).filter(f => /^(licen[cs]e|notice|copying)(\..*)?$/i.test(f)).sort();
    const terms = await Promise.all(names.map(f => readFile(join(repo, dir, f), 'utf8')));
    const license = manifest.license ?? manifest.licenses?.map(l => l.type).join(' OR ');
    if (!license || terms.length === 0) throw new Error('Missing third-party license: ' + dir);
    blocks.push([manifest.name + '@' + manifest.version + ' (' + license + ')', ...terms].join('\n'));
  }
  return blocks.join('\n\n') + '\n';
}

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
  const put = (path, value) => writeFile(join(output, path), JSON.stringify(value, null, 2) + '\n');
  const copy = async path => {
    const target = join(output, path);
    await mkdir(dirname(target), { recursive: true });
    await copyFile(join(repo, path), target);
  };
  for (const path of ['LICENSE', '.zcode-plugin/plugin.json', '.mcp.json', 'hooks/hooks.json',
    'hooks/entry.mjs', 'extension/index.js', 'plugin-skills/setup/scripts/set-default-config.mjs',
    'plugin-skills/setup/scripts/manage-connections.mjs', 'plugin-skills/setup/SKILL.md',
    'scripts/setup-workspace.mjs']) await copy(path);
  for (const topic of ['connections', 'workspace', 'advanced', 'session-context', 'migration', 'troubleshooting']) {
    await copy('plugin-skills/setup/references/' + topic + '.md');
  }
  const outdir = join(output, 'build');
  const { metafile } = await build({
    absWorkingDir: repo, entryPoints: { 'cli/index': 'src/index.ts',
      ...Object.fromEntries(entries.map(name => [name, 'src/' + name + '.ts'])) },
    outdir, platform: 'node', format: 'esm', target: 'node20', bundle: true, splitting: true,
    chunkNames: 'chunks/[name]-[hash]', metafile: true, legalComments: 'inline',
    // Bundled CommonJS modules use built-ins via require and ssh2 locates
    // its Windows Pageant bridge relative to the directory of the chunk.
    banner: { js: [
      'import { createRequire as __makeRequire } from "node:module";',
      'import { fileURLToPath as __filePath } from "node:url";',
      'import { dirname as __parentDir } from "node:path";',
      'const require = __makeRequire(import.meta.url), __filename = __filePath(import.meta.url), __dirname = __parentDir(__filename);',
    ].join('\n') },
    plugins: [pureJsSsh],
  });
  for (const file of Object.values(metafile.outputs)) {
    for (const item of file.imports) {
      if (item.external && !isBuiltin(item.path)) throw new Error('Unbundled runtime dependency: ' + item.path);
    }
  }
  await writeFile(join(outdir, 'index.js'), 'import "./cli/index.js";\n');
  await mkdir(join(outdir, 'util'));
  await copyFile(join(repo, 'node_modules/ssh2/util/pagent.exe'), join(outdir, 'util/pagent.exe'));
  await mkdir(join(outdir, 'remote'));
  for (const file of ['agent.py', 'common.py', 'discovery.py', 'files.py', 'ledger.py', 'locks.py', 'reclaim.py', 'transfer.py']) {
    await copyFile(join(repo, 'remote', file), join(outdir, 'remote', file));
  }
  await writeFile(join(output, 'THIRD_PARTY_NOTICES.txt'), await notices(metafile));
  await put('package.json', { name: pkg.name, version: pkg.version, private: true, type: 'module', license: pkg.license });
  const release = { formatVersion: 1, pluginName: manifest.name, pluginVersion: pkg.version, nodeTarget: 'node20' };
  await put('release.json', release);
  return release;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const { values } = parseArgs({ options: { output: { type: 'string' } } });
  if (!values.output) throw new Error('Usage: npm run build:zcode -- --output <new-plugin-directory>');
  const output = resolve(values.output);
  console.log(JSON.stringify({ output, ...await buildZcodePlugin(output) }));
}
