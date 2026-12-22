#!/usr/bin/env node
// Distributed next to the local market; only uses the outer bundle's Node.
import { spawnSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve, dirname, delimiter, relative } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const root = resolve(fileURLToPath(new URL('../', import.meta.url)));
const name = 'ssh-mcp-server', id = name + '@' + name;
const plugin = join(root, 'plugins', name);
const json = path => JSON.parse(readFileSync(path, 'utf8'));
const env = { ...process.env };
// Windows environment keys are case insensitive; don't pass Path AND PATH.
const pathKey = Object.keys(env).find(k => k.toUpperCase() === 'PATH') ?? 'PATH';
env[pathKey] = [dirname(process.execPath), env[pathKey]].filter(Boolean).join(delimiter);

function findDesktop() {
  const ps = join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe');
  const result = spawnSync(ps, ['-NoProfile', '-NonInteractive', '-Command', [
    '[Console]::OutputEncoding=[Text.Encoding]::UTF8;',
    "Get-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*','HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*' -ErrorAction SilentlyContinue",
    "| Where-Object { $_.DisplayName -match '^ZCode( |$)' -and $_.InstallLocation }",
    "| ForEach-Object { Join-Path $_.InstallLocation 'ZCode.exe' }",
  ].join(' ')], { encoding: 'utf8', windowsHide: true, timeout: 10000 });
  const choices = [...new Set((result.stdout ?? '').trim().split(/\r?\n/).filter(p => p && existsSync(p)))];
  if (choices.length !== 1) throw Error('无法唯一定位 ZCode。请按 AGENTS.md 指定 --desktop "完整路径\\ZCode.exe"。');
  return choices[0];
}

function needsUpgrade(current, target) {
  if (![current, target].every(v => /^\d+\.\d+\.\d+$/.test(v))) throw Error('版本不明确，未自动升级。');
  const a = current.split('.').map(Number), b = target.split('.').map(Number);
  for (let i = 0; i < a.length; i++) {
    if (a[i] > b[i]) throw Error('已安装更高版本 ' + current + '，不自动降级。');
    if (a[i] < b[i]) return true;
  }
  return false;
}

const required = [
  'setup', 'bindings', 'help', 'workspace', 'service', 'list', 'find', 'search', 'read', 'edit', 'write',
  'bash', 'wait', 'pending', 'status', 'output', 'cancel', 'ack', 'upload', 'download', 'transfer_pending',
].map(tool => 'remote_' + tool);

async function checkTools(dir, version) {
  const { mcpServers } = json(join(dir, '.mcp.json'));
  const server = mcpServers?.['ssh-mcp-workspace'];
  const entry = 'build/core/plugin-zcode.js';
  if (!server || Object.keys(mcpServers).length !== 1 || server.type !== 'stdio' ||
      server.command !== 'node' || server.args?.length !== 1 || server.args[0] !== '${ZCODE_PLUGIN_ROOT}/' + entry) {
    throw Error('预期仅注册 ssh-mcp-workspace。请检查离线包来源。');
  }
  // Probe the actual stdio entry without any workspace, credentials or SSH calls.
  const client = new Client({ name: 'offline-check', version });
  const timeout = { timeout: 10000 };
  try {
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [join(dir, entry)], cwd: dir }), timeout);
    const info = client.getServerVersion();
    if (info?.version !== version || info.name !== 'ssh-mcp-workspace') throw Error('MCP 名称或版本不符。');
    const { tools, nextCursor } = await client.listTools({}, timeout);
    const names = new Set(tools.map(tool => tool.name));
    const missing = required.filter(tool => !names.has(tool));
    if (missing.length || tools.length !== required.length || nextCursor !== undefined ||
        Buffer.byteLength(JSON.stringify(tools)) > 20480) {
      throw Error('MCP 工具目录不符合 21 项、20 KiB 约定。' + (missing.length ? '缺少：' + missing.join(', ') : ''));
    }
  } finally { await client.close(); }
}

async function checkRegistration(item, version) {
  const ready = item?.enabled && item.version === version && item.rootPath && item.skillCount === 1 &&
    !item.diagnostics?.length &&
    item.mcpServerNames?.length === 1 && item.mcpServerNames[0] === 'plugin:' + name + ':ssh-mcp-workspace' &&
    ['PreToolUse', 'Stop', 'UserPromptSubmit', 'SessionStart'].every(e => item.hookDetails?.some(h => h.event === e && h.runnable));
  if (!ready) throw Error('插件注册不完整，请在 ZCode 中检查版本、启用状态和诊断。');
  // A previous source install or a different local build can share this
  // version. Never silently accept stale code or edit the host's cache.
  for (const file of readdirSync(plugin, { recursive: true, withFileTypes: true })) {
    if (!file.isFile()) continue;
    const path = join(file.parentPath, file.name);
    const cached = join(item.rootPath, relative(plugin, path));
    if (!existsSync(cached) || !readFileSync(path).equals(readFileSync(cached))) {
      throw Error('同版本缓存内容不符：' + cached + '。请核对来源后从原市场重新安装。');
    }
  }
  await checkTools(item.rootPath, version);
  console.log('已确认 SSH MCP Server ' + version + '：一个 MCP、21 个工具、四个钩子、setup 技能。\n缓存：' + item.rootPath);
}

async function main() {
  const { values } = parseArgs({ options: {
    desktop: { type: 'string' }, install: { type: 'boolean' },
    launch: { type: 'boolean' }, interactive: { type: 'boolean' },
  } });
  const desktop = resolve(values.desktop || findDesktop());
  const cli = join(dirname(desktop), 'resources/glm/zcode.cjs');
  if (!existsSync(desktop) || !existsSync(cli)) throw Error('未找到 ZCode.exe 或随附的 resources/glm/zcode.cjs。');
  const market = json(join(root, 'marketplace.json'));
  const release = json(join(plugin, 'release.json'));
  const version = release.pluginVersion;
  if (market.name !== name || release.pluginName !== name || market.plugins.length !== 1 ||
      market.plugins[0].name !== name || market.plugins[0].source !== './plugins/' + name ||
      market.plugins[0].version !== version) throw Error('不是匹配的本地市场，请重新完整解压离线包。');
  function call(...args) {
    const result = spawnSync(process.execPath, [cli, 'plugins', ...args, '--json'], {
      env, cwd: root, encoding: 'utf8', windowsHide: true, timeout: 60000, maxBuffer: 8 * 1024 * 1024,
    });
    if (result.error) throw result.error;
    if (result.status !== 0) throw Error('ZCode ' + args[0] + ' 失败：' + (result.stderr || result.stdout).trim());
    const data = JSON.parse(result.stdout);
    if (data.ok === false) throw Error('ZCode 拒绝操作：' + JSON.stringify(data.diagnostics));
    return data;
  }
  const local = call('marketplace', 'list').find(m => m.name === name);
  if (local && (local.source?.source !== 'directory' || !local.source.path || relative(root, local.source.path))) {
    throw Error('同名市场来自其他位置。请在 ZCode 中核对来源；升级时应沿用原解压路径。未覆盖已有市场。');
  }
  const items = call('list').filter(p => p.name === name);
  const current = items[0];
  if (current && (!local || items.length !== 1 || current.id !== id || !current.enabled)) {
    throw Error('发现其他来源或已禁用的同名插件，请先在 ZCode 中核对。');
  }
  const change = !current || needsUpgrade(current.version, version);
  if (change) {
    call('validate', plugin);
    console.log('准备从 ' + root + ' 为当前用户' + (current ? '升级 ' + current.version + ' → ' : '安装 ') + name + ' ' + version);
    if (values.interactive) {
      const input = createInterface({ input: process.stdin, output: process.stdout });
      try {
        const answer = await input.question('请排空任务和传输，退出共用状态的宿主（含托盘）、MCP、CLI 和等待服务并备份状态。确认安装并启动？[y/N] ');
        if (!/^y(es)?$/i.test(answer.trim())) return;
      } finally { input.close(); }
    } else if (!values.install) {
      console.log('仅预览。添加 --install 执行安装。');
      return;
    }
    await checkTools(plugin, version);
    if (!local) call('marketplace', 'add', root, '--scope', 'user');
    else call('marketplace', 'update', name);
    call(current ? 'update' : 'install', id, '--scope', 'user');
  }
  await checkRegistration(change ? call('list').find(p => p.id === id) : current, version);
  if (values.launch || values.interactive) {
    const child = spawn(desktop, [], { env, detached: true, stdio: 'ignore', cwd: dirname(desktop) });
    await once(child, 'spawn');
    child.unref();
  }
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
