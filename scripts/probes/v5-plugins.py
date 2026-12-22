"""Exercise a prebuilt offline bundle with both installed Windows hosts, no model or SSH.

python -I -B scripts/probes/v5-plugins.py <bundle> <path-to-zcode.cjs>
"""
import json
import os
from pathlib import Path
import runpy
import shutil
import subprocess as sp
import sys
import tempfile


NAME = 'ssh-mcp-server'
ID = NAME + '@' + NAME
SERVER = 'ssh-mcp-workspace'
Client = runpy.run_path(str(Path(__file__).with_name('v5-codex.py')))['Client']


def read(path):
    return json.loads(path.read_text(encoding='utf8'))


def check_cache(cache, user, plugin):
    assert cache.resolve().is_relative_to(user)
    assert not any((p / 'node_modules').exists() for p in (cache, *cache.parents))
    for path in plugin.rglob('*'):
        if path.is_file():
            cached = cache / path.relative_to(plugin)
            assert cached.read_bytes() == path.read_bytes(), path.name
    assert list(read(cache / '.mcp.json')['mcpServers']) == [SERVER]


def check_codex(cli, env, project, cache):
    args = [cli, 'app-server', '--stdio', '-c', 'check_for_update_on_startup=false',
            '-c', 'analytics.enabled=false', '-c', 'features.mcp_connection_sharing=true',
            '-c', 'model_provider="localtest"', '-c',
            'model_providers.localtest={name="Local test",base_url="http://127.0.0.1:1/v1",wire_api="responses"}']
    with sp.Popen(args, cwd=project, env=env, stdin=sp.PIPE, stdout=sp.PIPE) as proc:
        try:
            client = Client(proc)
            cwd = str(project)
            thread = client.call('thread/start', cwd=cwd, ephemeral=True,
                                 approvalPolicy='never', sandbox='read-only')['thread']
            status = client.call('mcpServerStatus/list', threadId=thread['id'])['data']
            [server] = [s for s in status if s['name'] == SERVER or 'remote_setup' in s['tools']]
            assert server['name'] == SERVER and len(server['tools']) == 21
            skills = client.call('skills/list', cwds=[cwd])['data'][0]['skills']
            [skill] = [s for s in skills if Path(s['path']).is_relative_to(cache)]
            assert skill['enabled'] and Path(skill['path']) == cache / 'skills/setup/SKILL.md'
            hooks = client.call('hooks/list', cwds=[cwd])['data'][0]['hooks']
            events = [h['eventName'].lower() for h in hooks if h.get('pluginId') == ID]
            expected = read(cache / 'hooks/hooks.json')['hooks']
            assert sorted(events) == sorted(k.lower() for k in expected) and 'pretooluse' in events
            assert 'stop' not in events
            print('Codex:', server['name'], len(server['tools']), skill['name'], events)
        finally:
            proc.stdin.close()
            try:
                proc.wait(timeout=5)
            except sp.TimeoutExpired:
                proc.terminate()


def probe(root, source, zcode_cli):
    user, home, temp, project = [root / k for k in ('用户', '用户/codex', 'tmp', '新 工程')]
    for folder in (user, home, temp, project):
        folder.mkdir()
    bundle = root / '搬迁 后'
    shutil.copytree(source, bundle)
    assert not (bundle / 'src').exists()
    agy = user / '.gemini/config/plugins' / NAME
    node = bundle / 'runtime/node.exe'
    codex = shutil.which('codex.exe')
    assert codex and Path(codex).is_absolute()
    env = {k: v for k, v in os.environ.items() if k.upper() in {
        'SYSTEMROOT', 'COMSPEC', 'PATHEXT', 'WINDIR', 'PROGRAMFILES', 'SYSTEMDRIVE', 'PROCESSOR_ARCHITECTURE'}}
    env.update(PATH=os.pathsep.join([str(node.parent), str(Path(env['SYSTEMROOT']) / 'System32')]),
               CODEX_HOME=str(home), HOME=str(user), USERPROFILE=str(user), APPDATA=str(user),
               LOCALAPPDATA=str(user), TEMP=str(temp), TMP=str(temp), NODE_PATH='', NODE_OPTIONS='',
               OPENAI_BASE_URL='http://127.0.0.1:1/v1', HTTP_PROXY='http://127.0.0.1:1',
               HTTPS_PROXY='http://127.0.0.1:1', ALL_PROXY='http://127.0.0.1:1')

    def call(*args):
        return sp.check_output(args, env=env, cwd=project, timeout=60, encoding='utf8').strip()

    def zcode(*args):
        data = json.loads(call(node, zcode_cli, 'plugins', *args, '--json'))
        assert not isinstance(data, dict) or data.get('ok') is not False, data.get('diagnostics')
        return data

    def check_zcode():
        [item] = [p for p in zcode('list') if p['name'] == NAME]
        assert item['id'] == ID and item['enabled'] and not item['diagnostics']
        assert item['mcpServerNames'] == ['plugin:' + NAME + ':' + SERVER]
        assert item['skillCount'] == 1
        assert sorted(h['event'] for h in item['hookDetails'] if h['runnable']) == [
            'PreToolUse', 'SessionStart', 'Stop', 'UserPromptSubmit']
        cache = Path(item['rootPath'])
        check_cache(cache, user, bundle / 'plugins' / NAME)
        print('ZCode:', item['mcpServerNames'], 'skills:', item['skillCount'], 'hooks:', len(item['hookDetails']))

    def install_codex():
        call(codex, 'plugin', 'add', ID)
        [cache] = [p.parent for p in (home / 'plugins/cache').rglob('.mcp.json') if NAME in p.parts]
        check_cache(cache, user, bundle / 'codex-market/plugins' / NAME)
        return cache

    version = read(bundle / 'package.json')['version']
    print('bundle:', version, call(node, '--version'), 'zcode.cjs:', call(node, zcode_cli, '--version'),
          call(codex, '--version'))
    assert call(node, bundle / 'build/index.js', '--version') == version
    call(node, bundle / 'scripts/install-agy-plugin.mjs', '--target', agy)
    zcode('validate', bundle / 'plugins' / NAME)
    zcode('marketplace', 'add', bundle, '--scope', 'user')
    zcode('install', ID, '--scope', 'user')
    check_zcode()
    call(codex, 'plugin', 'marketplace', 'add', bundle / 'codex-market')
    cache = install_codex()
    check_codex(codex, env, project, cache)
    call(codex, 'plugin', 'remove', ID)
    assert not cache.exists()
    check_zcode()
    cache = install_codex()
    # The non-interactive CLI requires confirmation. check_zcode has already
    # verified the entire cache and its location inside this disposable user.
    zcode('uninstall', ID, '--scope', 'user', '--force')
    assert not any(p['name'] == NAME for p in zcode('list'))
    check_codex(codex, env, project, cache)
    assert call(agy / 'runtime/node.exe', agy / 'build/index.js', '--version') == version
    print('Both uninstall directions passed; independent AGY runtime OK')


if __name__ == '__main__':
    if not __debug__ or os.name != 'nt' or len(sys.argv) != 3:
        raise SystemExit(__doc__)
    with tempfile.TemporaryDirectory(prefix='双端 ') as folder:
        probe(Path(folder).resolve(), Path(sys.argv[1]).resolve(), Path(sys.argv[2]).resolve())
