// Synthetic SSH peer for v5-resources.py. Never execute client commands.
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import ssh2 from 'ssh2';

const root = realpathSync(process.cwd());
assert.match(basename(root), /^v5res-[\w-]+$/);
assert.equal(realpathSync(homedir()), root);
const remote = join(root, 'remote');
mkdirSync(remote);
const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs1', format: 'pem' } });
const password = randomUUID();
const sessions = new Map();
const peers = new Set();
let writes = 0, reads = 0, peak = 0, mixed = false;
const waiting = [];

function exchange(command, body) {
  if (command.includes(' -c ')) {
    assert.ok(body.files['agent.py'] && body.files['files.py']);
    return 'installed\n';
  }
  const op = command.match(/ --root '\/state\/workspaces\/[a-f0-9]{24}' '(file_read|file_write|maintenance)'$/)?.[1];
  assert.ok(op, 'unexpected command');
  let result = {};
  if (op !== 'maintenance') {
    const { workspaceRoot, path, sessionId } = body;
    assert.match(workspaceRoot, /^\/work\/[AB]$/);
    assert.match(path, /^(one|two|three)\.txt$/);
    assert.match(sessionId, /^files:[a-f0-9]{64}$/);
    const file = join(remote, workspaceRoot.slice(-1) + '-' + path);
    if (op === 'file_write') {
      assert.equal(body.create, true);
      if (path === 'three.txt') assert.equal(sessions.get(sessionId), join(remote, 'A-two.txt'));
      else {
        assert.ok(!sessions.has(sessionId));
        sessions.set(sessionId, file);
      }
      writeFileSync(file, body.text, { flag: 'wx' });
      writes++;
      result = { path, bytes: Buffer.byteLength(body.text) };
    } else {
      if (path === 'three.txt') assert.equal(sessions.get(sessionId), join(remote, 'A-two.txt'));
      else assert.equal(sessions.get(sessionId), file);
      result = { path, text: readFileSync(file, 'utf8') };
      reads++;
    }
  }
  return 'SSH_MCP_V1 ' + Buffer.from(JSON.stringify({ ok: true, result })).toString('base64') + '\n';
}

const server = new ssh2.Server({ hostKeys: [privateKey] }, peer => {
  peers.add(peer);
  // Codex can tear down stdio children on unsubscribe; a reset on A must
  // not kill the B fixture. All three sessions still have to finish I/O.
  peer.on('error', err => { if (err.code !== 'ECONNRESET') throw err; });
  peer.on('close', () => peers.delete(peer));
  peer.on('authentication', ctx => {
    if (ctx.username === 'lab' && ctx.method === 'password' && ctx.password === password) ctx.accept();
    else ctx.reject(['password']);
  });
  peer.on('ready', () => {
    peak = Math.max(peak, peers.size);
    peer.on('session', accept => accept().on('exec', (open, reject, info) => {
      const channel = open(), chunks = [];
      channel.on('data', data => chunks.push(data));
      channel.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks));
        const reply = () => {
          channel.write(exchange(info.command, body));
          channel.exit(0);
          channel.end();
        };
        // No mixed-wave reply until all three SSH requests are in flight.
        if (writes === 3 && body.path && body.path !== 'two.txt') {
          waiting.push(reply);
          if (waiting.length === 3) {
            for (const send of waiting) send();
            mixed = writes === 4 && reads === 2;
          }
        } else reply();
      });
    }));
  });
});
server.listen(0, '127.0.0.1', () => {
  const conn = { host: '127.0.0.1', port: server.address().port, username: 'lab', password };
  for (const project of ['A', 'B']) {
    writeFileSync(join(root, project, 'ssh.json'), JSON.stringify({ conn }), { flag: 'wx' });
  }
  console.log('ready');
});
process.stdin.on('end', () => {
  console.log(JSON.stringify({ writes, reads, sessions: sessions.size, peak, open: peers.size, mixed }));
  for (const peer of peers) peer.end();
  server.close();
}).resume();
