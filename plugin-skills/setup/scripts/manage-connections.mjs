#!/usr/bin/env node
// Local library management only. Resolve the same built modules in a source
// checkout and in the standalone plugin; never send credentials to an MCP.
import { lstat, open, readFile, stat, unlink } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';
import { parseArgs } from 'node:util';
import { CommandLineParser } from '../../../build/cli/command-line-parser.js';
import { revisionOf, writeAtomic } from '../../../build/services/workspace-setup.js';

const help = 'manage-connections.mjs list|add|describe|remove <absolute.json> [--name N --host H --username U (--agent A | --private-key PATH [--prompt-passphrase] | --prompt-password)] [--port 22] [--description D] [--apply REV]';
class InputError extends Error {}
function check(ok, message = help) {
  if (!ok) throw new InputError(message);
}
const nonempty = s => typeof s === 'string' && s.trim() && !/[\x00-\x1f]/.test(s);

function checkWritable(info) {
  check(info.nlink === 1, '连接库有多个硬链接，原子替换会使别名失效；请在本机处理。');
}

async function load(file, writable) {
  let raw;
  try {
    const info = await lstat(file);
    check(info.isFile(), '仅支持本地普通 JSON 文件。');
    if (writable) checkWritable(info);
    raw = await readFile(file, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return { data: {}, entries: new Map() };
    throw e;
  }
  const data = JSON.parse(raw);
  check(data && typeof data === 'object', '需要 SSH MCP JSON 对象或数组。');
  const pairs = Array.isArray(data) ? data.map(item => [item.name, item]) : Object.entries(data);
  const entries = new Map(pairs);
  check(entries.size === pairs.length, '连接库有重名条目，请先在本机处理。');
  for (const [name, item] of entries) {
    check(nonempty(name) && name !== '__proto__' && nonempty(item.host) && nonempty(item.username || item.user),
      '请检查已有连接的名称、主机和用户名。');
  }
  if (entries.size) CommandLineParser.parseArgs(['--config-file', file]);
  return { data, raw, entries };
}

async function save(file, data, raw) {
  // Serialize concurrent uses of this helper; recheck the user's original
  // bytes after taking the lock and publish only the complete file.
  const lock = file + '.setup.lock';
  const handle = await open(lock, 'wx', 0o600);
  try {
    if (raw !== undefined) checkWritable(await lstat(file));
    await writeAtomic(file, JSON.stringify(data, null, 2) + '\n', raw);
  } finally {
    await handle.close();
    await unlink(lock);
  }
}

async function askSecret(label) {
  check(process.stdin.isTTY && process.stderr.isTTY, '请用户自行在本机交互终端运行；不接受管道或命令行中的口令。');
  const sink = new Writable({ write(_data, _encoding, done) { done(); } });
  const input = createInterface({ input: process.stdin, output: sink, terminal: true, historySize: 0 });
  try {
    process.stderr.write(label + '（不回显，将以明文存入本机 JSON；Ctrl+C 取消）：');
    const value = await new Promise(done => {
      input.once('line', done);
      input.once('close', () => done(''));
      input.once('SIGINT', () => done(''));
    });
    check(value.length > 0, '已取消，未写入。');
    return value;
  } finally {
    input.close();
    process.stderr.write('\n');
  }
}

async function main() {
  const { positionals, values: args } = parseArgs({ allowPositionals: true, options: {
    'prompt-password': { type: 'boolean' }, 'prompt-passphrase': { type: 'boolean' },
    name: { type: 'string' }, host: { type: 'string' }, username: { type: 'string' }, port: { type: 'string' },
    agent: { type: 'string' }, 'private-key': { type: 'string' }, description: { type: 'string' }, apply: { type: 'string' },
  } });
  const [action, path] = positionals;
  check(positionals.length === 2 && isAbsolute(path) && /\.json$/i.test(path));
  const file = resolve(path);
  const { data, raw, entries } = await load(file, action !== 'list');
  if (action === 'list') {
    check(!Object.keys(args).length && raw !== undefined);
    return { action, connections: [...entries].map(([name, item]) => ({ name, description: item.description })) };
  }
  const { name, host, username, description, agent, 'private-key': key, apply } = args;
  check(nonempty(name) && name !== '__proto__');
  const password = args['prompt-password'], passphrase = args['prompt-passphrase'];
  if (action === 'add') {
    check(!entries.has(name), '同名连接已存在，请使用新名称。');
    check(nonempty(host) && nonempty(username) && !/[\s@/\\]/.test(host), '请提供主机地址和用户名。');
    const port = Number(args.port ?? 22);
    check(/^\d+$/.test(args.port ?? '22') && Number.isInteger(port) && port > 0 && port <= 65535,
      '端口必须为 1–65535 的整数。');
    check([key, agent, password].filter(v => v !== undefined).length === 1 && (!passphrase || key !== undefined),
      '请选择一种认证方式：agent、私钥（可带口令）或本机输入密码。');
    if (key !== undefined) check(isAbsolute(key) && (await stat(key)).isFile(), '请提供已有私钥文件的绝对路径。');
    if (agent !== undefined) check(nonempty(agent), '请指定 SSH agent。');
    const entry = { host, port, username, agent, privateKey: key, description };
    if (Array.isArray(data)) {
      entry.name = name;
      data.push(entry);
    } else data[name] = entry;
    entries.set(name, entry);
  } else {
    check(Object.keys(args).every(k => ['name', 'apply'].includes(k) || (action === 'describe' && k === 'description')));
    check(entries.has(name), '连接不存在。');
    if (action === 'describe') {
      check(nonempty(description), '请提供用途说明。');
      entries.get(name).description = description;
    } else {
      check(action === 'remove');
      check(entries.size > 1, '不能移除库中最后一个连接，请先确认没有依赖它的项目并在本机处理。');
      if (Array.isArray(data)) data.splice(data.indexOf(entries.get(name)), 1);
      else delete data[name];
    }
  }
  // Bind approval to this exact library snapshot, target and proposed change.
  const prompt = password ? 'password' : passphrase ? 'passphrase' : undefined;
  const revision = revisionOf(JSON.stringify([file, raw, action, name, data, prompt]));
  if (apply === undefined) return { action, status: 'preview', name, revision, localPrompt: Boolean(prompt) };
  check(apply === revision, '连接库或操作已变化，请重新预览。');
  if (prompt) entries.get(name)[prompt] = await askSecret(password ? 'SSH 登录密码' : '私钥口令');
  await save(file, data, raw);
  return { action, status: 'saved', name };
}

try {
  console.log(JSON.stringify({ ok: true, ...await main() }));
} catch (error) {
  // Parser and OS errors can include values or fragments of a credential file.
  const message = error instanceof InputError ? error.message :
    error.code === 'SETUP_CONFLICT' ? '连接库已变化，请重新预览。' :
    error.code === 'EEXIST' ? '连接库正被其他操作占用。' :
    '请检查参数、目录权限与 SSH MCP JSON 格式。不要粘贴文件内容。';
  console.log(JSON.stringify({ ok: false, error: message }));
  process.exitCode = 1;
}
