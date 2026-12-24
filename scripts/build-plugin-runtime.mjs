// All runnable modules (including shared chunks) stay exactly one level
// below build/: import.meta.url locates package.json, helpers and sibling CLIs.
import { build } from 'esbuild';
import { isBuiltin } from 'node:module';
import { copyFile, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = fileURLToPath(new URL('../', import.meta.url));
const json = async path => JSON.parse(await readFile(join(repo, path), 'utf8'));
const entries = [
  'config/workspace', 'services/workspace-setup',
  'cli/command-line-parser', 'cli/job', 'cli/service-host',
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

// Native hooks are strictly opt-in. Default plugin builds never require Go.
export const nativeHook = process.env.SSH_MCP_NATIVE_HOOK === '1';
async function buildNativeHook(outdir, version) {
  if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('Native hooks require Windows x64');
  const { execFileSync } = await import('node:child_process');
  const options = {
    cwd: repo, windowsHide: true,
    env: { ...process.env, GOTOOLCHAIN: 'local', GOOS: 'windows', GOARCH: 'amd64', CGO_ENABLED: '0',
      GOPROXY: 'off', GOSUMDB: 'off' },
  };
  execFileSync('go', ['build', '-trimpath', '-buildvcs=false', '-ldflags', '-s -w -X main.buildVersion=' + version,
    '-o', join(outdir, 'cli/hook-windows.exe'), 'hooks/launcher_windows.go'], options);
  const goRoot = execFileSync('go', ['env', 'GOROOT'], options).toString().trim();
  return '\nGo standard library\n' + await readFile(join(goRoot, 'LICENSE'), 'utf8');
}

export async function buildPluginRuntime(output, manifest, hostEntries) {
  const pkg = await json('package.json');
  const put = (path, value) => writeFile(join(output, path), JSON.stringify(value, null, 2) + '\n');
  const outdir = join(output, 'build');
  const { metafile } = await build({
    define: { __SSH_MCP_NATIVE_HOOK__: String(nativeHook) },
    absWorkingDir: repo, entryPoints: { 'cli/index': 'src/index.ts',
      ...Object.fromEntries([...entries, ...hostEntries].map(name => [name, 'src/' + name + '.ts'])) },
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
  const extraNotices = nativeHook ? await buildNativeHook(outdir, pkg.version) : '';
  await mkdir(join(outdir, 'util'));
  await copyFile(join(repo, 'node_modules/ssh2/util/pagent.exe'), join(outdir, 'util/pagent.exe'));
  await mkdir(join(outdir, 'remote'));
  for (const file of ['agent.py', 'common.py', 'discovery.py', 'files.py', 'ledger.py', 'locks.py', 'reclaim.py', 'transfer.py']) {
    await copyFile(join(repo, 'remote', file), join(outdir, 'remote', file));
  }
  await writeFile(join(output, 'THIRD_PARTY_NOTICES.txt'), (await notices(metafile)) + extraNotices);
  await put('package.json', { name: pkg.name, version: pkg.version, private: true, type: 'module', license: pkg.license });
  const release = { formatVersion: 1, pluginName: manifest.name, pluginVersion: pkg.version, nodeTarget: 'node20' };
  await put('release.json', release);
  return release;
}
