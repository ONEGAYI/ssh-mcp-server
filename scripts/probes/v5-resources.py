"""Windows resource comparison. Run through test/v5-resources.test.py."""
import ctypes as c
from ctypes import wintypes as w
import http.server
import json
import os
import re
from pathlib import Path
import runpy
import shutil
import subprocess as sp
import sys
import tempfile
import threading
import time
from contextlib import contextmanager

here = Path(__file__).resolve().parent
host = runpy.run_path(str(here / 'v5-codex-routing.py'))
probe = host['probe']
plugins = runpy.run_path(str(here / 'v5-plugins.py'))
memory = probe['private_bytes']
tree = probe['descendants']
name = host['NAME']
projects = ['A', 'A', 'B']
files = ['one.txt', 'two.txt', 'one.txt']


class Model(host['Model']):
    """Identify each concurrent turn solely by its synthetic user input."""
    def do_POST(self):
        assert self.path.endswith('/responses')
        items = json.loads(self.rfile.read(int(self.headers['Content-Length'])))['input']
        user = next(i for i in reversed(items) if i.get('role') == 'user')
        tag = user['content'][-1]['text'].strip().split()[-1]
        tool, args = self.server.calls[tag]
        cid = 'call_' + tag
        if any(i.get('type') == 'function_call_output' and i['call_id'] == cid for i in items):
            self.respond(dict(type='message', id='msg_' + tag, role='assistant', status='completed',
                              content=[dict(type='output_text', text='OK', annotations=[])]))
        else:
            self.respond(dict(type='function_call', id='fc_' + tag, namespace='mcp__ssh_mcp_workspace',
                              name=tool, call_id=cid, arguments=json.dumps(args), status='completed'))


def wave(client, model, threads, action, indices):
    pending = {}
    expected = {}
    for i in indices:
        tid = threads[i]
        tag = action + str(i)
        write = action == 'write' or (action == 'mixed' and i == 1)
        tool = 'remote_write' if write else 'remote_read'
        args = dict(path='three.txt' if i == 1 and action != 'write' else files[i])
        if write:
            args.update(text='AaB'[i] * 1024, create=True)
        model.calls[tag] = (tool, args)
        client.seq += 1
        pending[client.seq] = tid
        expected[tid] = i
        client.send(dict(id=client.seq, method='turn/start',
                         params=dict(threadId=tid, input=[dict(type='text', text='probe ' + tag)])))
    turns, results = {}, set()
    deadline = time.monotonic() + 45
    while expected:
        msg = client.messages.get(timeout=max(0, deadline - time.monotonic()))
        assert msg is not None
        method = msg.get('method')
        p = msg.get('params', {})
        if method and 'id' in msg:
            assert method == 'mcpServer/elicitation/request' and p['serverName'] == name
            tid = p['threadId']
            assert turns[tid] == p['turnId']
            meta = p['_meta']
            assert (meta['tool_name'], meta['tool_params']) == model.calls[action + str(expected[tid])], (
                meta['tool_name'], type(meta['tool_params']))
            client.send(dict(id=msg['id'], result=dict(action='accept', content={})))
            continue
        if 'id' in msg:
            assert not method and 'result' in msg, method
            turns[pending.pop(msg['id'])] = msg['result']['turn']['id']
        elif method == 'item/completed' and p['item']['type'] == 'mcpToolCall':
            item = p['item']
            tid = p['threadId']
            i = expected[tid]
            assert turns[tid] == p['turnId'] and tid not in results
            assert item['server'] == name and (item['tool'], item['arguments']) == model.calls[action + str(i)]
            if not item.get('result'):
                error = str(item.get('error'))
                raise AssertionError((action, item['status'], re.findall(r'[A-Z][A-Z_]{4,}|denied|approval|rejected|cancelled|refused', error)))
            data = json.loads(item['result']['content'][0]['text'])
            assert data.get('path') == item['arguments']['path'], data.get('code')
            if item['tool'] == 'remote_write':
                assert data['bytes'] == 1024
            else:
                assert data['text'] == 'AaB'[i] * 1024
            results.add(tid)
        elif method == 'turn/completed':
            tid = p['threadId']
            assert p['turn']['status'] == 'completed' and tid in results, (action, p['turn']['status'])
            assert turns[tid] == p['turn']['id']
            del expected[tid]


def sample(app, service, count):
    # Let short-lived hook helpers exit; include every resident child, not just Node.
    time.sleep(.5)
    children = tree(app.pid)
    nodes = sorted(p['pid'] for p in children if p['exe'].lower() == 'node.exe')
    assert len(nodes) == count, children
    assert not tree(service.pid)
    for p in children:
        p['bytes'] = memory(p['pid'])
    wait = memory(service.pid)
    return dict(app=app.pid, tree=children, business=nodes, service=service.pid, serviceBytes=wait,
                totalBytes=sum(p['bytes'] for p in children) + wait)


def alive(pid):
    # A terminated process can still expose PrivateUsage until the final
    # Windows handle closes. Use the process object's signaled state.
    kernel = c.WinDLL('kernel32', use_last_error=True)
    kernel.OpenProcess.restype = w.HANDLE
    handle = w.HANDLE(kernel.OpenProcess(0x100000, False, pid))  # SYNCHRONIZE
    if not handle.value:
        if c.get_last_error() == 87:
            return False
        raise c.WinError(c.get_last_error())
    try:
        state = kernel.WaitForSingleObject(handle, 0)
        assert state in (0, 258)
        return state == 258  # WAIT_TIMEOUT
    finally:
        kernel.CloseHandle(handle)


def unload(client, ids):
    for tid in ids:
        assert client.call('thread/unsubscribe', threadId=tid)['status'] == 'unsubscribed'
    for _ in range(100):
        if not set(ids).intersection(client.call('thread/loaded/list')['data']):
            return
        time.sleep(.1)
    raise AssertionError('threads not released')


def hooks(client, cache, root, home):
    def listing():
        return client.call('hooks/list', cwds=[str(root / 'A')])['data'][0]['hooks']
    entries = listing()
    assert len(entries) == 3
    with (home / 'config.toml').open('a', encoding='utf8') as f:
        for hook in entries:
            assert hook['pluginId'] == plugins['ID'] and hook['source'] == 'plugin'
            assert Path(hook['sourcePath']) == cache / 'hooks/hooks.json'
            assert hook['trustStatus'] == 'untrusted'
            f.write(f'\n[hooks.state.{json.dumps(hook["key"])}]\ntrusted_hash = {json.dumps(hook["currentHash"].split("/")[0])}\n')
    assert all(h['trustStatus'] == 'trusted' for h in listing())


def hook_times(node, cache, root, env, threads):
    times = {}
    for event, args in [('SessionStart', ['codex-hook.js', 'session-start']),
                        ('UserPromptSubmit', ['codex-hook.js', 'user-prompt-submit']),
                        ('PreToolUse', ['codex-pretool.js'])]:
        times[event] = []
        for tid, project in zip(threads, projects):
            folder = root / project
            data = json.dumps(dict(hook_event_name=event, session_id=tid, cwd=str(folder),
                                   turn_id='benchmark', tool_use_id='measure',
                                   tool_name='mcp__ssh_mcp_workspace__remote_read')).encode()
            start = time.perf_counter()
            proc = sp.run([node, cache / 'build/cli' / args[0], *args[1:]], input=data,
                          cwd=folder, env=env, timeout=15, check=True, capture_output=True)
            times[event].append(round((time.perf_counter() - start) * 1000, 1))
            assert not proc.stderr
            json.loads(proc.stdout)
    return times


@contextmanager
def process(args, root, env):
    with sp.Popen(args, env=env, cwd=root, stdin=sp.PIPE, stdout=sp.PIPE) as child:
        try:
            yield child
        finally:
            child.stdin.close()
            try:
                child.wait(timeout=8)
            except sp.TimeoutExpired:
                child.terminate()
                raise
    assert child.returncode == 0


def run(root, bundle, model, modern, catalogs):
    node, cli = bundle / 'runtime/node.exe', shutil.which('codex.exe')
    assert cli and Path(cli).is_absolute() and node.is_file()
    home = root / 'home'
    for folder in [home, root / 'A', root / 'B', root / 'tmp']:
        folder.mkdir()
    for project in ['A', 'B']:
        (root / project / '.ssh-mcp-workspace.same.json').write_text(json.dumps(dict(
            workspaceId='ws', clients=['codex'], codexIntegration='plugin', sshConfigFile='ssh.json',
            connectionName='conn', remoteRoot='/work/' + project, remoteStateDir='/state')), encoding='utf8')
    env = {k: v for k, v in os.environ.items() if k.upper() in {
        'SYSTEMROOT', 'COMSPEC', 'PATHEXT', 'WINDIR', 'PROGRAMFILES', 'SYSTEMDRIVE', 'PROCESSOR_ARCHITECTURE'}}
    env.update(PATH=os.pathsep.join([str(node.parent), str(Path(env['SYSTEMROOT']) / 'System32')]),
               CODEX_HOME=str(home), HOME=str(root), USERPROFILE=str(root), APPDATA=str(root),
               LOCALAPPDATA=str(root), TEMP=str(root / 'tmp'), TMP=str(root / 'tmp'), OPENAI_BASE_URL='http://127.0.0.1:1/v1',
               HTTP_PROXY='http://127.0.0.1:1', HTTPS_PROXY='http://127.0.0.1:1', NO_PROXY='127.0.0.1')
    def call(*args):
        return sp.check_output(args, cwd=root, env=env, timeout=25, encoding='utf8').strip()
    market = bundle / 'codex-market'
    call(cli, 'plugin', 'marketplace', 'add', market)
    call(cli, 'plugin', 'add', plugins['ID'])
    [cache] = [p.parent for p in (home / 'plugins/cache').rglob('.mcp.json')]
    plugins['check_cache'](cache, root, market / 'plugins' / plugins['NAME'])
    protocol = '2026-07-28' if modern else 'initialize'
    print(json.dumps(dict(mode=protocol, version=plugins['read'](cache / 'release.json')['pluginVersion'],
                          cli=call(cli, '--version'), node=call(node, '--version'))))
    provider = ('model_providers.localtest={name="Loopback",base_url="http://127.0.0.1:%d/v1",'
                'wire_api="responses",request_max_retries=0,stream_max_retries=0}' % model.server_port)
    args = [cli, 'app-server', '--stdio', '-c', 'check_for_update_on_startup=false',
            '-c', 'analytics.enabled=false', '-c', 'thread_unload_delay_secs=0',
            '-c', 'features.mcp_connection_sharing=' + str(modern).lower(),
            '-c', 'model="gpt-5.4"', '-c', 'model_provider="localtest"', '-c', provider]
    def job(action):
        return json.loads(call(node, cache / 'build/cli/job.js', 'service', action))
    with process([node, here / 'v5-resource-peer.mjs'], root, env) as peer, \
            process([node, cache / 'build/cli/service-host.js'], root, env) as service:
        assert peer.stdout.readline().strip() == b'ready'
        try:
            for _ in range(10):
                if (job('status').get('service') or {}).get('pid') == service.pid:
                    break
                time.sleep(.2)
            else:
                raise AssertionError('no isolated service')
            with process(args, root, env) as app:
                client = probe['Client'](app)
                hooks(client, cache, root, home)
                threads = []
                for project in projects:
                    tid = client.call('thread/start', cwd=str(root / project), ephemeral=False,
                                      approvalPolicy='on-request', sandbox='read-only')['thread']['id']
                    threads.append(tid)
                    servers = client.call('mcpServerStatus/list', threadId=tid)['data']
                    [server] = [s for s in servers if s['name'] == name]
                    assert len(server['tools']) == 21
                    catalogs.append(server['tools'])
                    assert catalogs[0] == server['tools']
                    meta = server.get('toolListMeta') or {}
                    assert ('io.modelcontextprotocol/serverInfo' in meta) == modern, list(meta)
                    result = client.call('mcpServer/tool/call', threadId=tid, server=name,
                                         tool='remote_help', arguments={})
                    assert 'Codex' in result['content'][0]['text'] and not result.get('isError')
                    assert ('io.modelcontextprotocol/serverInfo' in (result.get('_meta') or {})) == modern
                assert len(set(threads)) == 3 and set(threads) <= set(client.call('thread/loaded/list')['data'])
                count = 1 if modern else 3
                idle = sample(app, service, count)
                wave(client, model, threads, 'write', range(3))
                wave(client, model, threads, 'mixed', range(3))
                wave(client, model, threads, 'verify', [1])
                loaded = sample(app, service, count)
                times = hook_times(node, cache, root, env, threads)
                unload(client, threads[:2])
                wave(client, model, threads, 'again', [2])
                after = sample(app, service, 1)
                assert set(after['business']) <= set(loaded['business'])
                unload(client, threads[2:])
                time.sleep(.5)
                last = tree(app.pid)
                for i, path in enumerate(['A-one', 'A-two', 'B-one', 'A-three']):
                    assert (root / 'remote' / (path + '.txt')).read_bytes() == bytes(['AaBa'.encode()[i]]) * 1024
            peer.stdin.close()
            stats = json.loads(peer.stdout.readline())
            assert stats['open'] == 0
        finally:
            job('stop')
    pids = {p['pid'] for phase in [idle, loaded, after] for p in phase['tree']}
    pids.update(p['pid'] for p in last)
    survivors = [pid for pid in pids if alive(pid)]
    return dict(protocol=protocol, projects=projects, tools=len(server['tools']), idle=idle,
                loaded=loaded, hookMs=times, afterA=after, unloaded=3, afterAll=last,
                survivors=survivors, **stats)


if __name__ == '__main__':
    if not __debug__ or os.name != 'nt' or len(sys.argv) != 2:
        raise SystemExit(__doc__)
    catalogs = []
    with http.server.ThreadingHTTPServer(('127.0.0.1', 0), Model) as server:
        server.calls = {}
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            for modern in (False, True):
                with tempfile.TemporaryDirectory(prefix='v5res-') as temp:
                    print(json.dumps(run(Path(temp).resolve(), Path(sys.argv[1]).resolve(), server, modern, catalogs)))
        finally:
            server.shutdown()
