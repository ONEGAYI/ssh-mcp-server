#!/usr/bin/env node
import { cp, copyFile, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { zipSync } from 'fflate';
import { buildZcodePlugin } from './build-zcode-plugin.mjs';
import { buildCodexCandidate } from './build-codex-plugin.mjs';

const { values } = parseArgs({ options: {
  output: { type: 'string' }, 'market-output': { type: 'string' }, help: { type: 'boolean' },
  candidate: { type: 'boolean' },
} });
const source = fileURLToPath(new URL('../', import.meta.url));
const readJson = async name => JSON.parse(await readFile(join(source, name), 'utf8'));
const writeJson = (root, name, data) => writeFile(join(root, name), JSON.stringify(data, null, 2) + '\n');
function contains(parent, child) {
  const path = relative(parent, child);
  return !isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep);
}

// Only package lockfile production entries, including nested dependencies.
async function copyProduction(output) {
  const lock = await readJson('package-lock.json');
  for (const [key, pkg] of Object.entries(lock.packages)) {
    if (!key.startsWith('node_modules/') || pkg.dev) continue;
    if (pkg.link || key.split('/').includes('..')) throw new Error('Unsupported dependency path: ' + key);
    const from = join(source, key);
    try {
      await cp(from, join(output, key), { recursive: true, filter: path => {
        const local = relative(from, path);
        // ssh2 ships disposable private keys in its test fixtures.
        if (key.endsWith('/ssh2') && local === 'test') return false;
        return !local.split(sep).includes('node_modules') && packageFilter(local);
      } });
    } catch (error) {
      if (!(pkg.optional && error.code === 'ENOENT' && error.path === from)) throw error;
    }
  }
}

async function packageMarket(output, preview, candidate) {
  const market = await readJson('marketplace.json');
  const plugin = await readJson('.zcode-plugin/plugin.json');
  const name = plugin.name;
  const parent = join(output, 'plugins');
  await mkdir(parent);
  const root = join(parent, name);
  const { pluginVersion: version } = await buildZcodePlugin(root, { candidate });
  const entry = market.plugins.find(item => item.name === name);
  entry.description_i18n['zh-CN'] = plugin.description + '。已预构建，安装后直接配置连接。';
  entry.source = './plugins/' + name;
  await writeJson(output, 'marketplace.json', market);
  if (candidate) {
    const codex = join(output, 'codex-market');
    await mkdir(join(codex, 'plugins'), { recursive: true });
    await buildCodexCandidate(join(codex, 'plugins', name));
    await mkdir(join(codex, '.agents/plugins'), { recursive: true });
    await writeJson(codex, '.agents/plugins/marketplace.json', { name, plugins: [{
      name, source: { source: 'local', path: './plugins/' + name },
      policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' },
    }] });
  }
  if (!preview) return;

  // Archive the very same files, including dotfiles, without a wrapping directory.
  const files = Object.create(null);
  for (const item of await readdir(root, { recursive: true, withFileTypes: true })) {
    if (!item.isFile()) continue;
    const path = join(item.parentPath, item.name);
    files[relative(root, path).replaceAll('\\', '/')] = await readFile(path);
  }
  const zip = zipSync(Object.fromEntries(Object.keys(files).sort().map(key => [key, files[key]])),
    { level: 6, mtime: new Date(2000, 0, 1) });
  const filename = name + '-' + version + '.zip';
  await writeFile(join(preview, filename), zip);
  entry.source = { source: 'url', type: 'zip',
    url: 'https://github.com/ONEGAYI/ssh-mcp-server/releases/download/v' + version + '/' + filename,
    sha256: createHash('sha256').update(zip).digest('hex'), stripRoot: false };
  await writeJson(preview, 'marketplace.json', market);
}

// build/ may contain local test evidence, npm caches or stale compiler output.
// Ship only the files produced for the current src/ and remote/ trees.
async function copyBuild(output) {
  for (const dir of ['src', 'remote']) {
    const tree = join(source, dir);
    for (const item of await readdir(tree, { recursive: true, withFileTypes: true })) {
      if (!item.isFile()) continue;
      const path = relative(tree, join(item.parentPath, item.name));
      if (dir === 'src' ? (!/\.c?ts$/.test(path) || /\.d\.ts$/.test(path)) : !/^[\w-]+\.py$/.test(path)) continue;
      const file = dir === 'src' ? path.replace(/ts$/, 'js') : join('remote', path);
      const target = join(output, 'build', file);
      await mkdir(dirname(target), { recursive: true });
      await copyFile(join(source, 'build', file), target);
    }
  }
}

// Packaging must never ship credentials, workspace profiles, caches or temp artifacts.
const EXCLUDED_SEGMENTS = /(^|[\\/])(\.artifacts|__pycache__|\.git|\.ssh-mcp-state)([\\/]|$)/;
const EXCLUDED_FILES = /(^|[\\/])(\.DS_Store|Thumbs\.db|\.ssh-mcp-workspace(\.[^\\/]*)?\.json|\.ssh-mcp-connection(\.[^\\/]*)?\.json)$/i;
const packageFilter = entry =>
  !EXCLUDED_SEGMENTS.test(entry)
  && !EXCLUDED_FILES.test(entry)
  && !/\.py[co]$/i.test(entry)
  && !/\.tmp$/i.test(entry);
if (values.help) {
  console.log('node scripts/package-offline.mjs --output <new-directory> [--market-output <separate-new-directory>] [--candidate]\nIncludes a prebuilt ZCode market, Node runtime and standalone CLI/AGY. Optionally stage a matching release ZIP and marketplace, without publishing. Use --candidate for the single-MCP ZCode and Codex local markets.');
} else {
  if (!values.output) throw new Error('--output is required');
  const output = resolve(values.output);
  const preview = values['market-output'] && resolve(values['market-output']);
  const trees = ['docs', 'examples'];
  if ((preview && (contains(output, preview) || contains(preview, output))) ||
      [...trees, 'build', 'src', 'remote', 'node_modules'].some(dir => [output, preview].some(path => path && contains(join(source, dir), path)))) {
    throw new Error('Output directories must be separate and outside the copied trees');
  }
  await mkdir(output); // Existing destinations are never overwritten.
  if (preview) await mkdir(preview);
  await packageMarket(output, preview, values.candidate);
  await copyBuild(output);
  await copyProduction(output);
  for (const name of trees) {
    await cp(join(source, name), join(output, name), { recursive: true, filter: path => packageFilter(relative(source, path)) });
  }
  // The released double-click installer checks the old two-MCP contract.
  await copyFile(join(source, values.candidate ? 'offline/candidate.md' : 'offline/AGENTS.md'), join(output, 'AGENTS.md'));
  const launcher = values.candidate ? [] : ['offline/ZCode-Offline.cmd', 'scripts/zcode-offline.mjs'];
  for (const name of ['package.json', 'package-lock.json', 'LICENSE', 'README.md', ...launcher,
    'scripts/setup-workspace.mjs', 'scripts/install-agy-plugin.mjs', 'plugin-skills/setup/scripts/set-default-config.mjs']) {
    const dest = join(output, name.replace(/^offline\//, ''));
    await mkdir(dirname(dest), { recursive: true });
    await copyFile(join(source, name), dest);
  }
  await mkdir(join(output, 'runtime'));
  const executable = process.platform === 'win32' ? 'node.exe' : 'node';
  await copyFile(process.execPath, join(output, 'runtime', executable));
  const files = [];
  const walk = async directory => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (entry.isFile()) {
        const data = await readFile(path);
        files.push({ path: relative(output, path).replaceAll('\\', '/'), bytes: data.length, sha256: createHash('sha256').update(data).digest('hex') });
      }
    }
  };
  await walk(output);
  const manifest = { formatVersion: 1, createdAt: new Date().toISOString(), platform: process.platform,
    arch: process.arch, nodeVersion: process.version, remoteRequirements: 'Linux Python >=3.6, /bin/bash, SSH exec; no remote network downloads', files };
  await writeFile(join(output, 'MANIFEST.json'), JSON.stringify(manifest, null, 2) + '\n');
  console.log(JSON.stringify({ output, files: files.length, bytes: files.reduce((sum, item) => sum + item.bytes, 0), nodeVersion: process.version, platform: process.platform, arch: process.arch }));
}
