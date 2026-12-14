import { it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { access, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join, relative, isAbsolute } from 'node:path';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const manifestPath = join(repoRoot, '.zcode-plugin', 'plugin.json');
const packagePath = join(repoRoot, 'package.json');
const marketplacePath = join(repoRoot, 'marketplace.json');
const wrapperPath = join(repoRoot, 'extension', 'index.js');
const wrapperUrl = pathToFileURL(wrapperPath).href;

function isCompatibleEnginesRange(range, hostVersion) {
  const exact = /^(\d+)\.(\d+)\.(\d+)$/.exec(range);
  const caret = /^\^(\d+)\.(\d+)\.(\d+)$/.exec(range);
  const host = /^(\d+)\.(\d+)\.(\d+)$/.exec(hostVersion);
  if (!host) return false;
  if (exact) {
    return range === hostVersion;
  }
  if (!caret) return false;
  const [major, minor, patch] = caret.slice(1).map(Number);
  const [hostMajor, hostMinor, hostPatch] = host.slice(1).map(Number);
  if (hostMajor !== major) return false;
  if (hostMinor !== minor) return hostMinor > minor;
  return hostPatch >= patch;
}

async function flushAsync() {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise(resolve => setImmediate(resolve));
}

function fakeTimers() {
  let nextId = 1;
  const timers = new Map();
  const delays = [];
  return {
    timers,
    delays,
    setTimeout(callback, ms) {
      const id = nextId++;
      timers.set(id, { callback, ms });
      delays.push(ms);
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    async runNext() {
      const first = [...timers.entries()][0];
      if (!first) throw new Error('no timer scheduled');
      timers.delete(first[0]);
      first[1].callback();
      await flushAsync();
    },
  };
}

it('declares a strict ZCode extension manifest that keeps existing plugin fields', async () => {
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  const packageJson = JSON.parse(await readFile(packagePath, 'utf8'));
  const marketplace = JSON.parse(await readFile(marketplacePath, 'utf8'));

  assert.equal(manifest.name, 'ssh-mcp-server');
  assert.equal(manifest.version, packageJson.version);
  const marketplaceEntry = Array.isArray(marketplace.plugins)
    ? marketplace.plugins.find(entry => entry.name === manifest.name)
    : Array.isArray(marketplace)
      ? marketplace.find(entry => entry.name === manifest.name)
      : marketplace.plugins?.[manifest.name];
  if (marketplaceEntry) assert.equal(marketplaceEntry.version, manifest.version);
  assert.equal(typeof manifest.description, 'string');
  assert.ok(manifest.description.length > 0);
  assert.deepEqual(manifest.author, { name: 'ONEGAYI' });
  assert.equal(manifest.homepage, 'https://github.com/ONEGAYI/ssh-mcp-server#readme');
  assert.equal(manifest.license, 'ISC');
  assert.equal(manifest.skills, './plugin-skills');

  assert.ok(manifest.extension && typeof manifest.extension === 'object');
  // Window Host parses `extension` with strictObject: unknown keys invalidate the extension.
  assert.deepEqual(Object.keys(manifest.extension).sort(), ['activationEvents', 'engines', 'grants', 'main']);
  assert.deepEqual(Object.keys(manifest.extension.engines), ['zcode']);
  assert.equal(manifest.extension.engines.zcode, '^1.3.0');
  // 4.2.0 host EXTENSION_API_VERSION is 1.4.0; ^1.3.0 covers sendToSession (added in 1.3.0).
  assert.equal(isCompatibleEnginesRange(manifest.extension.engines.zcode, '1.4.0'), true);
  assert.equal(isCompatibleEnginesRange(manifest.extension.engines.zcode, '1.3.0'), true);
  assert.equal(isCompatibleEnginesRange(manifest.extension.engines.zcode, '2.0.0'), false);
  assert.equal(isCompatibleEnginesRange(manifest.extension.engines.zcode, '1.2.9'), false);
  assert.equal(manifest.extension.main, './extension/index.js');
  assert.equal(/^([a-zA-Z]:|[\\/])/.test(manifest.extension.main), false);
  assert.equal(manifest.extension.main.split(/[\\/]+/).includes('..'), false);
  assert.deepEqual(manifest.extension.activationEvents, ['onAvailable']);
  assert.deepEqual(manifest.extension.grants, ['sessions.write']);
  assert.equal(manifest.extension.grants.includes('sessions.fullAccess'), false);

  const mainAbsolute = join(repoRoot, manifest.extension.main);
  const rel = relative(repoRoot, mainAbsolute);
  assert.ok(rel && !isAbsolute(rel) && !rel.startsWith('..'));
  await access(mainAbsolute);

  const builtMain = join(repoRoot, 'build', 'extension', 'main.js');
  await access(builtMain);
  const builtModule = await import(pathToFileURL(builtMain).href);
  assert.equal(typeof builtModule.activate, 'function');
  assert.equal(typeof builtModule.deactivate, 'function');
});

it('ships a tracked ESM wrapper entry that passes node --check and exports activate/deactivate', async () => {
  const source = await readFile(wrapperPath, 'utf8');
  assert.equal(/process\.exit\s*\(/.test(source), false);
  const checked = spawnSync(process.execPath, ['--check', wrapperPath], { encoding: 'utf8' });
  assert.equal(checked.status, 0, checked.stderr);

  const wrapper = await import(wrapperUrl);
  assert.equal(typeof wrapper.activate, 'function');
  assert.equal(typeof wrapper.deactivate, 'function');
  assert.equal(typeof wrapper.createExtensionEntry, 'function');
});

it('wrapper retries missing build output with bounded backoff while active and activates once built', async () => {
  const timers = fakeTimers();
  const logs = [];
  const ctx = {
    log: {
      info(message) { logs.push({ level: 'info', message }); },
      warn(message) { logs.push({ level: 'warn', message }); },
      error(message) { logs.push({ level: 'error', message }); },
    },
  };
  let attempts = 0;
  let innerActivated = 0;
  let innerDeactivated = 0;
  let activatedWith;
  const wrapper = await import(wrapperUrl);
  const entry = wrapper.createExtensionEntry({
    targetUrl: 'file:///missing/build/extension/main.js',
    importModule: async () => {
      attempts++;
      if (attempts < 3) {
        throw Object.assign(new Error('Cannot find module build/extension/main.js'), { code: 'ERR_MODULE_NOT_FOUND' });
      }
      return {
        activate: async value => { innerActivated++; activatedWith = value; },
        deactivate: async () => { innerDeactivated++; },
      };
    },
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    retryBaseMs: 2000,
    retryMaxMs: 3000,
    log: (level, message) => logs.push({ level, message }),
  });

  await entry.activate(ctx);
  assert.equal(attempts, 1);
  assert.equal(innerActivated, 0);
  assert.ok(logs.some(item => item.level === 'warn' && /build/i.test(item.message)));
  assert.equal(timers.timers.size, 1);

  await timers.runNext();
  assert.equal(attempts, 2);
  assert.equal(innerActivated, 0);
  assert.equal(timers.timers.size, 1);

  await timers.runNext();
  assert.equal(attempts, 3);
  assert.equal(innerActivated, 1);
  assert.equal(activatedWith, ctx);
  assert.equal(timers.timers.size, 0);
  assert.deepEqual(timers.delays, [2000, 3000]);

  await entry.deactivate();
  assert.equal(innerDeactivated, 1);
  await entry.deactivate();
  assert.equal(innerDeactivated, 1);
});

it('wrapper deactivate cancels pending retries and ignores imports that finish afterwards', async () => {
  const timers = fakeTimers();
  const logs = [];
  const wrapper = await import(wrapperUrl);
  let innerActivated = 0;
  const retrying = wrapper.createExtensionEntry({
    targetUrl: 'file:///missing/build/extension/main.js',
    importModule: async () => { throw new Error('missing build'); },
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    log: (level, message) => logs.push({ level, message }),
  });
  await retrying.activate({});
  assert.equal(timers.timers.size, 1);
  await retrying.deactivate();
  assert.equal(timers.timers.size, 0);

  let resolveImport;
  const pending = new Promise(resolve => { resolveImport = resolve; });
  const racing = wrapper.createExtensionEntry({
    targetUrl: 'file:///missing/build/extension/main.js',
    importModule: () => pending,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    log: (level, message) => logs.push({ level, message }),
  });
  const activation = racing.activate({});
  await flushAsync();
  await racing.deactivate();
  resolveImport({ activate: async () => { innerActivated++; } });
  await activation;
  assert.equal(innerActivated, 0);
  assert.equal(timers.timers.size, 0);
});

it('real wrapper loads the compiled entry with a default state dir from home and does not create service state', async () => {
  const home = await mkdtemp(join(tmpdir(), 'ssh-mcp-ext-home-'));
  const script = `
    import { existsSync } from "node:fs";
    const wrapper = await import(${JSON.stringify(wrapperUrl)});
    const logs = [];
    const ctx = {
      extension: { id: "ssh-mcp-server@test", version: "3.0.0" },
      log: {
        info: message => logs.push({ level: "info", message }),
        warn: message => logs.push({ level: "warn", message }),
        error: message => logs.push({ level: "error", message }),
      },
      grants: { request: async () => ({ granted: ["sessions.write"] }) },
      sessions: { sendToSession: async () => ({ admission: "accepted", delivery: "queued" }) },
    };
    await wrapper.activate(ctx);
    await new Promise(resolve => setTimeout(resolve, 80));
    await wrapper.deactivate();
    process.stdout.write(JSON.stringify({
      logs,
      stateExists: existsSync(${JSON.stringify(join(home, '.ssh-mcp-agent', 'service'))}),
    }));
  `;
  try {
    const env = { ...process.env, HOME: home, USERPROFILE: home };
    for (const key of Object.keys(env)) {
      if (key.startsWith('ZCODE_') || key.startsWith('SSH_MCP_')) delete env[key];
    }
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      encoding: 'utf8',
      timeout: 10000,
      env,
    });
    assert.equal(result.status, 0, result.stderr);
    const report = JSON.parse(result.stdout);
    assert.equal(report.stateExists, false);
    assert.equal(Array.isArray(report.logs), true);
    assert.ok(report.logs.some(entry => /Service|wait service|Connected|unavailable/i.test(entry.message)));
  } finally {
    const child = relative(tmpdir(), home);
    assert.ok(child && !isAbsolute(child) && !child.startsWith('..'));
    await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
  }
});
