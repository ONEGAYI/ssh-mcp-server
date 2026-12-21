"""Behavior tests for issues #11/#12: multi-backend search and filename find.

Runs the real helper CLI (remote/agent.py) like remote-files.test.py. Fake
ripgrep/grep executables are generated at runtime into tmpdir directories and
selected through PATH, so backend availability, preference order and crash
fallback are all exercised without installing anything.
"""
import base64
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest import mock


HELPER = Path(__file__).resolve().parents[1] / 'remote' / 'agent.py'
NEEDLE = 'NEEDLE-7f3a-中文'

# A drop-in stand-in for ripgrep/grep supporting exactly the flags the helper
# uses: literal fixed-string, case-sensitive, binary-as-text, line numbers on
# stdin, output "N:line" per matching line. For issue #12 the fake rg also
# implements "--files" enumeration (every non-directory entry under the root
# argument, NUL-separated, mirroring rg --files --hidden --no-ignore which has
# all implicit filtering disabled; the helper's common filter does the rest).
# Honors two test env vars: SSH_MCP_FAKE_BACKEND_LOG (append argv per
# invocation) and SSH_MCP_FAKE_BACKEND_CRASH (exit 3 before doing any work).
FAKE_BACKEND = """#!/usr/bin/env python3
import os
import sys

args = sys.argv[1:]
if os.environ.get('SSH_MCP_FAKE_BACKEND_CRASH'):
    sys.stderr.write('fake backend crash on demand')
    sys.exit(3)
log = os.environ.get('SSH_MCP_FAKE_BACKEND_LOG')
if log:
    with open(log, 'a') as stream:
        stream.write(os.path.basename(sys.argv[0]) + ' ' + ' '.join(args) + chr(10))
if '--' in args:
    rest = args[args.index('--') + 1:]
else:
    rest = args
if '--files' in args:
    def walk(directory):
        with os.scandir(directory) as scanner:
            entries = sorted(scanner, key=lambda entry: entry.name)
        for entry in entries:
            if entry.is_dir(follow_symlinks=False):
                walk(entry.path)
            else:
                sys.stdout.buffer.write(os.path.abspath(entry.path).encode(
                    'utf8', 'surrogateescape') + b'\\0')
    for root in (rest or ['.']):
        walk(root)
    sys.exit(0)
pattern = rest[0].encode('utf8', 'surrogateescape') if rest else b''
data = sys.stdin.buffer.read()
lines = data.split(b'\\n')
if lines and lines[-1] == b'':
    lines.pop()
matched = []
for number, line in enumerate(lines, 1):
    if pattern and pattern in line:
        matched.append(('%d:' % number).encode('ascii') + line)
if matched:
    sys.stdout.buffer.write(b'\\n'.join(matched) + b'\\n')
"""


def make_backend_dir(root, names):
    directory = Path(tempfile.mkdtemp(prefix='ssh-mcp backends ', dir=str(root)))
    # Absolute interpreter path: the controlled PATH contains no other binaries,
    # and the rewrite drops CRLF from the checked-out source string.
    source = FAKE_BACKEND.replace('#!/usr/bin/env python3', '#!' + sys.executable).replace('\r\n', '\n')
    for name in names:
        script = directory / name
        script.write_bytes(source.encode('utf8'))
        script.chmod(0o755)
    return directory


class RemoteDiscoveryTest(unittest.TestCase):
    def setUp(self):
        self.fixture = tempfile.TemporaryDirectory(prefix='ssh-mcp discovery ')
        self.root = Path(self.fixture.name)
        self.work = self.root / 'work'
        self.work.mkdir()
        self.bin_rg_and_grep = make_backend_dir(self.root, ['rg', 'grep'])
        self.bin_grep_only = make_backend_dir(self.root, ['grep'])
        self.bin_empty = make_backend_dir(self.root, [])

    def tearDown(self):
        self.fixture.cleanup()

    def call(self, action, request, backends='system', session='session-one', timeout=30):
        """backends: 'system' uses the ambient PATH; otherwise a controlled bin dir."""
        env = dict(os.environ)
        if backends == 'rg+grep':
            env['PATH'] = str(self.bin_rg_and_grep)
        elif backends == 'grep':
            env['PATH'] = str(self.bin_grep_only)
        elif backends == 'none':
            env['PATH'] = str(self.bin_empty)
        data = dict(request, workspaceRoot=str(self.work), sessionId=session)
        run = subprocess.run([sys.executable, str(HELPER), '--root', str(self.root / 'state'), action],
                             input=json.dumps(data), stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                             universal_newlines=True, timeout=timeout, env=env)
        self.assertEqual(run.returncode, 0, run.stderr)
        self.assertTrue(run.stdout.startswith('SSH_MCP_V1 '), run.stdout)
        return json.loads(base64.b64decode(run.stdout.split(' ', 1)[1]))

    def call_env(self, action, request, env, timeout=30):
        data = dict(request, workspaceRoot=str(self.work), sessionId='session-one')
        run = subprocess.run([sys.executable, str(HELPER), '--root', str(self.root / 'state'), action],
                             input=json.dumps(data), stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                             universal_newlines=True, timeout=timeout, env=env)
        self.assertEqual(run.returncode, 0, run.stderr)
        self.assertTrue(run.stdout.startswith('SSH_MCP_V1 '), run.stdout)
        return json.loads(base64.b64decode(run.stdout.split(' ', 1)[1]))

    # --- helpers -------------------------------------------------------------

    def write(self, relative, content):
        target = self.work / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        if isinstance(content, str):
            content = content.encode('utf8')
        target.write_bytes(content)
        return target

    def hits(self, result):
        return [(match['path'], match['line']) for match in result['matches']]

    def big_file(self, relative, total_bytes, needle_lines):
        """Deterministic line-numbered filler; needle_lines = set of line numbers to hit."""
        path = self.work / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        number, written = 0, 0
        with open(str(path), 'w', encoding='utf8') as stream:
            while written < total_bytes:
                number += 1
                if number in needle_lines:
                    line = 'entry {:09d} contains {} payload'.format(number, NEEDLE)
                else:
                    line = 'entry {:09d} padding-padding-padding-padding'.format(number)
                stream.write(line + '\n')
                written += len(line.encode('utf8')) + 1
        return path

    # --- backend selection and engine reporting ------------------------------

    def test_backend_preference_is_rg_over_grep_over_python_and_engine_reports_actual_use(self):
        self.write('small.txt', 'tiny needle-free line\n')
        self.big_file('large.log', 2 * 1024 * 1024, {5})
        for backends, engine in [('rg+grep', 'ripgrep'), ('grep', 'gnu-grep'), ('none', 'python-literal')]:
            result = self.call('file_search', {'path': '.', 'pattern': NEEDLE}, backends=backends)
            self.assertTrue(result['ok'], (backends, result))
            self.assertEqual(result['result']['engine'], engine)
            self.assertEqual(self.hits(result['result']), [('large.log', 5)])
        # Small-file-only pages never spawn an external backend, so the engine
        # reports the built-in scan even when rg is available.
        small = self.call('file_search', {'path': 'small.txt', 'pattern': 'needle'}, backends='rg+grep')['result']
        self.assertEqual(small['engine'], 'python-literal')

    def test_preferred_backend_is_actually_invoked(self):
        self.big_file('large.log', 2 * 1024 * 1024, {5})
        log = self.root / 'backend-calls.log'
        env = dict(os.environ)
        env['PATH'] = str(self.bin_rg_and_grep)
        env['SSH_MCP_FAKE_BACKEND_LOG'] = str(log)
        self.call_env('file_search', {'path': 'large.log', 'pattern': NEEDLE}, env)
        content = log.read_text()
        self.assertTrue(content.startswith('rg '), content)
        self.assertNotIn('\ngrep ', content)
        self.assertIn(NEEDLE, content)

        log_grep = self.root / 'grep-calls.log'
        env_grep = dict(os.environ)
        env_grep['PATH'] = str(self.bin_grep_only)
        env_grep['SSH_MCP_FAKE_BACKEND_LOG'] = str(log_grep)
        self.call_env('file_search', {'path': 'large.log', 'pattern': NEEDLE}, env_grep)
        self.assertTrue(log_grep.read_text().startswith('grep '))

    def test_results_are_identical_across_backends_including_real_ones(self):
        self.write('plain.txt', 'alpha\n{} middle\nomega\n'.format(NEEDLE))
        self.write('.hidden.txt', 'hidden {}\n'.format(NEEDLE))
        self.write('crlf.txt', 'line\r\n{} with crlf\r\n'.format(NEEDLE))
        self.write('utf8-deep.txt', '中文首行\n第二{}行\n'.format(NEEDLE))
        self.write('skipped.bin', b'\x00binary\x00' + NEEDLE.encode('utf8') + b'\x00')
        self.write('invalid.utf8', b'ok line\n' + NEEDLE.encode('utf8') + b' \xff\xfe broken\n')
        # A multi-megabyte file forces the external-backend path.
        self.big_file('large.log', 3 * 1024 * 1024, {7, 31234})
        request = {'path': '.', 'pattern': NEEDLE, 'limit': 1000}
        results = []
        for backends in ('rg+grep', 'grep', 'none', 'system'):
            result = self.call('file_search', request, backends=backends)
            self.assertTrue(result['ok'], (backends, result))
            results.append(result['result'])
            self.assertEqual(result['result']['skippedFiles'], 2, backends)
        for other in results[1:]:
            self.assertEqual(results[0]['matches'], other['matches'])
        expected = {('plain.txt', 2), ('.hidden.txt', 1), ('crlf.txt', 2), ('utf8-deep.txt', 2),
                    ('large.log', 7), ('large.log', 31234)}
        self.assertEqual(set(self.hits(results[0])), expected)
        text = [match['text'] for match in results[0]['matches'] if match['path'] == 'plain.txt']
        self.assertEqual(text, ['{} middle'.format(NEEDLE)])

    def test_backend_crash_falls_back_without_losing_matches_or_faking_no_match(self):
        self.big_file('large.log', 2 * 1024 * 1024, {3, 9999})
        env = dict(os.environ)
        env['PATH'] = str(self.bin_rg_and_grep)
        env['SSH_MCP_FAKE_BACKEND_CRASH'] = '1'
        result = self.call_env('file_search', {'path': 'large.log', 'pattern': NEEDLE}, env)['result']
        # Matches survive through the built-in fallback; the crash is visible in
        # the counters instead of being reported as "no matches".
        self.assertEqual(self.hits(result), [('large.log', 3), ('large.log', 9999)])
        self.assertGreaterEqual(result['fallbackFiles'], 1)
        self.assertFalse(result['truncated'])
        self.assertEqual(result['engine'], 'python-literal')
        baseline = self.call('file_search', {'path': 'large.log', 'pattern': NEEDLE}, backends='none')['result']
        self.assertEqual(result['matches'], baseline['matches'])

    def test_non_ascii_pattern_survives_c_locale_argv_encoding(self):
        # 远端 sshd 不传 LANG/LC_* 时 Python 3.6 的 filesystem encoding 是
        # ascii（PEP 538 locale 强制是 3.7+）：str argv 经 Popen 编码抛
        # UnicodeEncodeError，中文 pattern 让 file_search 整体崩成
        # HELPER_ERROR。argv 改为 bytes 后不再依赖 locale。PYTHONUTF8=0
        # 同时禁掉 PEP 540，让本地新 Python 同样退化到 ascii 复现 3.6 行为。
        # 路径保持 ASCII：非 ASCII 路径在 C locale 下会先在 resolve 阶段
        # 失败（files.py 的既有行为，超出本缺陷范围）。
        env = dict(os.environ)
        env['PATH'] = str(self.bin_rg_and_grep)
        env['LC_ALL'] = 'C'
        env['PYTHONCOERCECLOCALE'] = '0'
        env['PYTHONUTF8'] = '0'
        # 大文件把 file_search 推上 external rg 后端（>= EXTERNAL_THRESHOLD_BYTES）。
        self.big_file('large.log', 2 * 1024 * 1024, {5})
        search = self.call_env('file_search', {'path': 'large.log', 'pattern': NEEDLE}, env)
        self.assertTrue(search['ok'], search)
        self.assertEqual(self.hits(search['result']), [('large.log', 5)])
        self.assertEqual(search['result']['engine'], 'ripgrep')

    # --- pagination and cursors ------------------------------------------------

    def test_pagination_returns_all_hits_in_order_without_rescanning_finished_files(self):
        # a.log is a large hit-free file: if later pages rescanned it, their
        # byte counts would include its size again.
        self.big_file('a.log', 1536 * 1024, set())
        self.write('b.txt', 'first {}\nsecond {}\n'.format(NEEDLE, NEEDLE))
        self.write('c.txt', 'c {} one\nc {} two\n'.format(NEEDLE, NEEDLE))
        collected, cursor, pages, byte_counts = [], None, 0, []
        while True:
            request = {'path': '.', 'pattern': NEEDLE, 'limit': 1}
            if cursor:
                request['cursor'] = cursor
            result = self.call('file_search', request)['result']
            collected.extend(self.hits(result))
            byte_counts.append(result['bytesScanned'])
            pages += 1
            self.assertLessEqual(pages, 8)
            cursor = result.get('nextCursor')
            if not cursor:
                self.assertFalse(result['truncated'])
                break
            self.assertTrue(result['truncated'])
        self.assertEqual(collected, [('b.txt', 1), ('b.txt', 2), ('c.txt', 1), ('c.txt', 2)])
        # Page 1 must actually read a.log; later pages must not rescan it.
        self.assertGreaterEqual(byte_counts[0], 1536 * 1024)
        for count in byte_counts[1:]:
            self.assertLess(count, 64 * 1024, byte_counts)

    def test_budget_exhaustion_reports_partial_with_resumable_cursor(self):
        self.big_file('large.log', 4 * 1024 * 1024, {3, 30000})
        first = self.call('file_search', {'path': 'large.log', 'pattern': NEEDLE,
                                          'scanBudgetBytes': 64 * 1024})['result']
        self.assertTrue(first['truncated'])
        self.assertEqual(first['reason'], 'SCAN_BYTE_LIMIT')
        self.assertIsNotNone(first['nextCursor'])
        # The budget is part of the cursor's query binding: keep it identical.
        collected, cursor, pages = list(self.hits(first)), first['nextCursor'], 1
        while cursor:
            result = self.call('file_search', {'path': 'large.log', 'pattern': NEEDLE,
                                               'scanBudgetBytes': 64 * 1024,
                                               'cursor': cursor})['result']
            collected.extend(self.hits(result))
            pages += 1
            self.assertLessEqual(pages, 30)
            cursor = result.get('nextCursor')
        self.assertEqual(collected, [('large.log', 3), ('large.log', 30000)])

    def test_scan_budget_milliseconds_bind_search_and_find_cursors(self):
        self.write('a.txt', NEEDLE + '\n')
        self.write('b.txt', NEEDLE + '\n')
        for action, pattern in (('file_search', NEEDLE), ('file_find', '*.txt')):
            with self.subTest(action=action):
                params = {'pattern': pattern, 'limit': 1}
                legacy = self.call(action, params, backends='none')['result']
                cursor = legacy['nextCursor']
                self.assertIsNotNone(cursor)
                # Integral milliseconds keep the query identity of a legacy cursor.
                equivalent = self.call(action, dict(params, cursor=cursor, scanBudgetMs=10000),
                                       backends='none')
                self.assertTrue(equivalent['ok'], equivalent)

                first = self.call(action, dict(params, scanBudgetMs=1234), backends='none')['result']
                next_cursor = first['nextCursor']
                self.assertIsNotNone(next_cursor)
                same = self.call(action, dict(params, cursor=next_cursor, scanBudgetMs=1234),
                                 backends='none')
                self.assertTrue(same['ok'], same)
                changed = self.call(action, dict(params, cursor=next_cursor, scanBudgetMs=1235),
                                    backends='none')
                self.assertEqual(changed.get('error', {}).get('code'), 'STALE_CURSOR')
                invalid = self.call(action, dict(params, scanBudgetMs=60001), backends='none')
                self.assertEqual(invalid.get('error', {}).get('code'), 'INVALID_LIMIT')

    def test_cursor_rejects_changed_query_directory_and_changed_file(self):
        self.write('a.txt', 'x {} x\n'.format(NEEDLE))
        self.write('b.txt', 'y {} y\n'.format(NEEDLE))
        first = self.call('file_search', {'path': '.', 'pattern': NEEDLE, 'limit': 1})['result']
        cursor = first['nextCursor']
        self.assertTrue(first['truncated'])
        # A different query string cannot reuse the cursor.
        other = self.call('file_search', {'path': '.', 'pattern': 'other', 'cursor': cursor})
        self.assertEqual(other['error']['code'], 'STALE_CURSOR')
        # Directory contents changed between pages.
        self.write('new.txt', 'z\n')
        stale = self.call('file_search', {'path': '.', 'pattern': NEEDLE, 'cursor': cursor})
        self.assertEqual(stale['error']['code'], 'STALE_CURSOR')
        (self.work / 'new.txt').unlink()
        # Changing the resume file's content while paging is a cursor conflict.
        # A single-file query with two hits and limit 1 parks the cursor inside
        # that file, so rewriting it must be detected on the next page.
        self.write('two.txt', 'first {}\nsecond {}\n'.format(NEEDLE, NEEDLE))
        fresh = self.call('file_search', {'path': 'two.txt', 'pattern': NEEDLE, 'limit': 1})['result']
        resumed = fresh['nextCursor']
        self.assertTrue(fresh['truncated'])
        (self.work / 'two.txt').write_text('rewritten longer content {}\n'.format(NEEDLE))
        conflict = self.call('file_search', {'path': 'two.txt', 'pattern': NEEDLE, 'cursor': resumed})
        self.assertEqual(conflict['error']['code'], 'CURSOR_CONFLICT')

    def test_search_deadline_covers_backend_that_buffers_until_after_stdin_closes(self):
        self.big_file('large.log', 2 * 1024 * 1024, {3})
        (self.bin_rg_and_grep / 'rg').write_text(
            '#!' + sys.executable + '\nimport sys, time\nsys.stdin.buffer.read()\ntime.sleep(3)\n')
        request = {'path': 'large.log', 'pattern': NEEDLE, 'scanBudgetMs': 1000}
        result = self.call('file_search', request, backends='rg+grep')['result']
        self.assertEqual(result.get('reason'), 'SCAN_TIME_LIMIT')
        self.assertTrue(result['truncated'])
        stalled = self.call('file_search', dict(request, cursor=result['nextCursor']), backends='rg+grep')
        self.assertEqual(stalled.get('error', {}).get('code'), 'SCAN_TIME_LIMIT')
        # No emitted line certifies progress; replay must include the first block.
        resumed = self.call('file_search', dict(request, cursor=result['nextCursor']), backends='none')['result']
        self.assertEqual([hit['line'] for hit in resumed['matches']], [3])

    def test_search_enumeration_shares_deadline_and_restarts_only_once(self):
        sys.path.insert(0, str(HELPER.parent))
        self.addCleanup(sys.path.pop, 0)
        import discovery
        from common import AgentError
        from files import FileService
        self.write('a.txt', NEEDLE + '\n')
        self.write('b.txt', NEEDLE + '\n')
        (self.root / 'state').mkdir(exist_ok=True)
        service = FileService(self.root / 'state', str(self.work), 'session-one')
        request = {'pattern': NEEDLE, 'limit': 1}
        ticks = [0]
        original = discovery.os.scandir

        def slow_open(path):
            ticks[0] += 31
            return original(path)

        with mock.patch.object(discovery.time, 'monotonic', lambda: ticks[0]), \
                mock.patch.object(discovery.os, 'scandir', slow_open):
            first = discovery.file_search(service, self.work, request)
            self.assertEqual(first.get('reason'), 'SCAN_TIME_LIMIT')
            self.assertEqual(first['matches'], [])
            self.assertEqual(first['bytesScanned'], 0)
            self.assertTrue(first['nextCursor'])
            with self.assertRaises(AgentError) as caught:
                discovery.file_search(service, self.work, dict(request, cursor=first['nextCursor']))
            self.assertEqual(caught.exception.code, 'SCAN_TIME_LIMIT')

        retry = dict(request, cursor=first['nextCursor'])
        with self.assertRaises(AgentError) as caught:
            discovery.file_search(service, self.work, dict(retry, filePattern='*.txt'))
        self.assertEqual(caught.exception.code, 'STALE_CURSOR')
        resumed = discovery.file_search(service, self.work, retry)
        self.assertEqual(resumed['matches'][0]['path'], 'a.txt')
        self.write('c.txt', NEEDLE + '\n')
        with self.assertRaises(AgentError) as caught:
            discovery.file_search(service, self.work, dict(request, cursor=resumed['nextCursor']))
        self.assertEqual(caught.exception.code, 'STALE_CURSOR')

    def test_host_cap_stops_wide_directory_even_with_long_policy(self):
        sys.path.insert(0, str(HELPER.parent))
        self.addCleanup(sys.path.pop, 0)
        import discovery
        from files import FileService
        (self.root / 'state').mkdir(exist_ok=True)
        service = FileService(self.root / 'state', str(self.work), 'session-one')
        for i in range(30):
            self.write('{}.txt'.format(i), NEEDLE + '\n')
        for action, pattern in [('file_search', NEEDLE), ('file_find', '*')]:
            ticks = [0]

            def clock():
                ticks[0] += 1
                return ticks[0]

            with mock.patch.object(discovery.shutil, 'which', return_value=None), \
                    mock.patch.object(discovery.time, 'monotonic', clock):
                result = discovery.discover(service, action, {
                    'pattern': pattern, 'scanBudgetMs': 60000, 'hostBudgetMs': 20000})
            self.assertEqual(result.get('reason'), 'SCAN_TIME_LIMIT')
            self.assertLessEqual(ticks[0], 23)
            self.assertEqual(result.get('entries', result.get('matches')), [])

    def test_time_budget_is_reported_as_partial(self):
        # In-process test: inject a time source that expires immediately.
        sys.path.insert(0, str(HELPER.parent))
        import discovery
        from files import FileService
        self.big_file('large.log', 2 * 1024 * 1024, {3})
        (self.root / 'state').mkdir(parents=True, exist_ok=True)
        service = FileService(self.root / 'state', str(self.work), 'session-one')
        original = discovery.time.monotonic
        ticks = [0]

        def fast_clock():
            ticks[0] += 5.0
            return ticks[0]
        try:
            discovery.time.monotonic = fast_clock
            result = discovery.discover(service, 'file_search', {'path': 'large.log', 'pattern': NEEDLE})
        finally:
            discovery.time.monotonic = original
        self.assertTrue(result['truncated'])
        self.assertEqual(result['reason'], 'SCAN_TIME_LIMIT')
        self.assertIsNotNone(result['nextCursor'])

    # --- filters ----------------------------------------------------------------

    def test_ignore_bom_in_root_and_nested_rules(self):
        self.write('.gitignore', '\ufeffnode_modules/\n')
        self.write('pkg/.gitignore', '\ufeffdist/\n')
        for name in ['node_modules/dep.js', 'pkg/dist/dep.js', 'pkg/keep.js']:
            self.write(name, NEEDLE)
        for op, pattern, field in [('file_find', '*.js', 'entries'), ('file_search', NEEDLE, 'matches')]:
            with self.subTest(op=op):
                page = self.call(op, dict(path='.', pattern=pattern, respectGitignore=True))['result']
                self.assertEqual([row['path'] for row in page[field]], ['pkg/keep.js'])

    def test_explicit_hidden_search_roots_respect_include_hidden(self):
        self.write('pkg/.cache/sub/a.js', NEEDLE)
        self.write('pkg/.hidden.js', NEEDLE)
        for op, pattern, field in [('file_find', '*', 'entries'), ('file_search', NEEDLE, 'matches')]:
            for path in ['pkg/.cache', 'pkg/.cache/sub', 'pkg/.hidden.js']:
                for backend in ['rg+grep', 'none']:
                    with self.subTest(op=op, path=path, backend=backend):
                        args = dict(path=path, pattern=pattern, includeHidden=False, respectGitignore=False)
                        self.assertEqual(self.call(op, args, backend)['result'][field], [])

    def test_gitignore_escaped_globs_match_literals_not_wildcards(self):
        self.write('.gitignore', r'\[draft\].js' + '\n' + r'file\?.js' + '\n' + r'star\*.js' + '\n')
        for name in ['[draft].js', 'd.js', 'file?.js', 'file1.js', 'star*.js', 'star2.js']:
            self.write(name, NEEDLE)
        for op, pattern, field in [('file_find', '*.js', 'entries'), ('file_search', NEEDLE, 'matches')]:
            result = self.call(op, {'path': '.', 'pattern': pattern, 'respectGitignore': True})['result']
            self.assertEqual(sorted(row['path'] for row in result[field]), ['d.js', 'file1.js', 'star2.js'])

    def test_find_rg_raw_overflow_rechecks_cap_after_visibility_filter(self):
        sys.path.insert(0, str(HELPER.parent))
        self.addCleanup(sys.path.pop, 0)
        import discovery
        from files import FileService
        from common import AgentError
        for path in ['visible', '.git/one', '.git/two', '.cache/three']:
            self.write(path, 'a')
        (self.root / 'state').mkdir()
        service = FileService(self.root / 'state', str(self.work), 'session-one')
        rg = str(make_backend_dir(self.root, ['rg']) / 'rg')
        request = dict(path='.', pattern='*', respectGitignore=False, includeHidden=False)
        with mock.patch.object(discovery.shutil, 'which', return_value=rg), \
                mock.patch.object(discovery, 'MAX_CANDIDATES', 2):
            page = discovery.discover(service, 'file_find', request)
            self.assertEqual([item['path'] for item in page['entries']], ['visible'])
            self.write('two', 'a')
            self.write('three', 'a')
            with self.assertRaises(AgentError) as capped:
                discovery.discover(service, 'file_find', request)
            self.assertEqual(capped.exception.code, 'SCAN_LIMIT')

    def test_gitignore_parsing_checks_the_page_deadline(self):
        sys.path.insert(0, str(HELPER.parent))
        self.addCleanup(sys.path.pop, 0)
        import discovery
        budget = mock.Mock()
        budget.check_time.side_effect = [None, discovery.BudgetStop('time')]
        with self.assertRaises(discovery.BudgetStop):
            discovery.parse_gitignore(['first', 'second', 'third'], budget)
        self.assertEqual(discovery.parse_gitignore(['file\\ ' + ' ' * 10000], mock.Mock())[0]['segments'], ['file '])

    def test_gitignore_subtree_pages_inherit_ancestors_and_isolate_siblings(self):
        sys.path.insert(0, str(HELPER.parent))
        self.addCleanup(sys.path.pop, 0)
        import discovery
        from common import AgentError
        from files import FileService

        self.write('.gitignore', '/pkg/node_modules/\n*.gen.js\n/pkg/root.js\n')
        self.write('pkg/.gitignore', '!keep.gen.js\n')
        self.write('pkg/a/.gitignore', 'later.js\n')
        ignored = ['pkg/node_modules/dep.js', 'pkg/root.js', 'pkg/skip.gen.js', 'pkg/a/later.js']
        kept = ['pkg/later.js', 'pkg/keep.gen.js', 'pkg/example/node_modules/dep.js']
        for name in ignored + kept + ['pkg/.dot.js', 'pkg/.git/private.js']:
            self.write(name, NEEDLE + '\n')
        state = self.root / 'state'
        state.mkdir()
        service = FileService(state, str(self.work), 'session-one')

        # Simulate an installed but unavailable external engine. With ignore
        # filtering the walker must prune before rg can collect ignored files.
        with mock.patch.object(discovery.shutil, 'which', return_value='rg'), \
                mock.patch.object(discovery, 'rg_list', side_effect=discovery.BackendFailure) as rg:
            for action, pattern, key in [('file_search', NEEDLE, 'matches'), ('file_find', '*.js', 'entries')]:
                with self.subTest(action=action):
                    request = dict(path='pkg', pattern=pattern, limit=1, respectGitignore=True, includeHidden=False)
                    page = discovery.discover(service, action, request)
                    self.assertEqual(page.get('reason'), 'RESULT_LIMIT')
                    with self.assertRaises(AgentError) as stale:
                        discovery.discover(service, action, dict(request, respectGitignore=False, cursor=page['nextCursor']))
                    self.assertEqual(stale.exception.code, 'STALE_CURSOR')
                    paths = []
                    for _ in range(len(kept) + 1):
                        paths.extend(Path(item['path']).as_posix() for item in page[key])
                        if not page['nextCursor']:
                            break
                        page = discovery.discover(service, action, dict(request, cursor=page['nextCursor']))
                    self.assertFalse(page['truncated'])
                    self.assertEqual(paths, sorted(kept))
                    for path in ['pkg/node_modules', 'pkg/node_modules/dep.js', 'pkg/root.js']:
                        self.assertEqual(discovery.discover(service, action, dict(request, path=path))[key], [])
                    rg.assert_not_called()
                    full = discovery.discover(service, action, dict(request, limit=100, respectGitignore=False))
                    self.assertEqual(sorted(Path(item['path']).as_posix() for item in full[key]), sorted(kept + ignored))
                    if action == 'file_find':
                        rg.assert_called_once()
                        self.assertEqual(full['engine'], 'python-walk')

    def test_gitignore_never_reads_above_allowed_root(self):
        sys.path.insert(0, str(HELPER.parent))
        self.addCleanup(sys.path.pop, 0)
        import discovery
        from files import FileService

        self.write('.gitignore', '*.js\n')
        self.write('pkg/.gitignore', 'excluded.js\n')
        self.write('pkg/src/kept.js', NEEDLE)
        self.write('pkg/src/excluded.js', NEEDLE)
        state = self.root / 'state'
        state.mkdir()
        service = FileService(state, str(self.work), 'session-one', [str(self.work / 'pkg')])
        for action, key, pattern in [('file_search', 'matches', NEEDLE), ('file_find', 'entries', '*.js')]:
            page = discovery.discover(service, action, dict(path='pkg/src', pattern=pattern, respectGitignore=True))
            self.assertEqual([Path(item['path']).name for item in page[key]], ['kept.js'])

    def test_gitignore_trailing_globstar_allows_reincluding_direct_children(self):
        sys.path.insert(0, str(HELPER.parent))
        self.addCleanup(sys.path.pop, 0)
        import discovery
        from files import FileService

        self.write('.gitignore', '**/out/**\n!**/out/keep.js\n')
        self.write('src/out/keep.js', NEEDLE)
        self.write('src/out/generated.js', NEEDLE)
        self.write('out/keep.js', NEEDLE)
        self.write('out/deep/keep.js', NEEDLE)
        state = self.root / 'state'
        state.mkdir()
        service = FileService(state, str(self.work), 'session-one')
        for action, key, pattern in [('file_search', 'matches', NEEDLE), ('file_find', 'entries', '*.js')]:
            page = discovery.discover(service, action, dict(pattern=pattern, respectGitignore=True))
            self.assertEqual([Path(item['path']).as_posix() for item in page[key]], ['out/keep.js', 'src/out/keep.js'])

    def test_gitignore_semantics_when_explicitly_enabled(self):
        self.write('logs/keep.log', 'keep {}\n'.format(NEEDLE))
        self.write('logs/skip.log', 'skip {}\n'.format(NEEDLE))
        self.write('build/artifact.txt', 'build {}\n'.format(NEEDLE))
        self.write('#hash.txt', 'hash {}\n'.format(NEEDLE))
        self.write('escaped space.txt', 'escape {}\n'.format(NEEDLE))
        self.write('nested/inner.txt', 'inner {}\n'.format(NEEDLE))
        self.write('nested/deep/kept.txt', 'deep {}\n'.format(NEEDLE))
        self.write('excluded/kept-child.txt', 'reincluded {}\n'.format(NEEDLE))
        self.write('.gitignore', 'logs/skip.log\nbuild/\n\\#hash.txt\nescaped\\ space.txt\n'
                                 'nested/inner.txt\nexcluded/\n!excluded/kept-child.txt\n')
        # A deeper .gitignore negates the shallower rule for inner.txt.
        self.write('nested/.gitignore', '!inner.txt\n')
        default = self.call('file_search', {'path': '.', 'pattern': NEEDLE})['result']
        self.assertEqual(set(self.hits(default)), {
            ('logs/keep.log', 1), ('logs/skip.log', 1), ('build/artifact.txt', 1), ('#hash.txt', 1),
            ('escaped space.txt', 1), ('nested/inner.txt', 1), ('nested/deep/kept.txt', 1),
            ('excluded/kept-child.txt', 1)})
        filtered = self.call('file_search', {'path': '.', 'pattern': NEEDLE, 'respectGitignore': True})['result']
        # kept-child.txt stays excluded: an ignored parent directory cannot be
        # re-included for its children; inner.txt returns via the nested negation.
        self.assertEqual(set(self.hits(filtered)), {
            ('logs/keep.log', 1), ('nested/inner.txt', 1), ('nested/deep/kept.txt', 1)})

    def test_hidden_files_default_included_and_toggle_excludes_git_always(self):
        self.write('.dotfile', 'hidden {}\n'.format(NEEDLE))
        self.write('.dotdir/inner.txt', 'dotdir {}\n'.format(NEEDLE))
        self.write('visible.txt', 'visible {}\n'.format(NEEDLE))
        self.write('.git/config', 'git {}\n'.format(NEEDLE))
        default = self.call('file_search', {'path': '.', 'pattern': NEEDLE})['result']
        self.assertEqual(set(self.hits(default)), {('.dotfile', 1), ('.dotdir/inner.txt', 1), ('visible.txt', 1)})
        hidden_off = self.call('file_search', {'path': '.', 'pattern': NEEDLE, 'includeHidden': False})['result']
        self.assertEqual(self.hits(hidden_off), [('visible.txt', 1)])
        explicit_git = self.call('file_search', {'path': '.git', 'pattern': NEEDLE})
        self.assertEqual(explicit_git['error']['code'], 'PATH_NOT_ALLOWED')

    def test_no_match_is_complete_and_search_never_issues_read_tokens(self):
        self.write('content.txt', 'nothing relevant\n')
        result = self.call('file_search', {'path': 'content.txt', 'pattern': 'absent'})['result']
        self.assertEqual(result['matches'], [])
        self.assertFalse(result['truncated'])
        self.assertIsNone(result.get('nextCursor'))
        hit = self.call('file_search', {'path': 'content.txt', 'pattern': 'nothing'})['result']
        self.assertNotIn('readToken', hit)

    def test_pattern_validation_rejects_multiline_and_oversized_patterns(self):
        for pattern in ('with\nnewline', 'with\0nul', '', 'x' * 4097):
            result = self.call('file_search', {'path': '.', 'pattern': pattern})
            self.assertEqual(result['error']['code'], 'INVALID_PATTERN', repr(pattern[:20]))

    # --- capabilities -----------------------------------------------------------

    def test_workspace_capabilities_report_available_backends(self):
        for backends, engine in [('rg+grep', 'ripgrep'), ('grep', 'gnu-grep'), ('none', 'python-literal')]:
            result = self.call('file_workspace', {}, backends=backends)['result']
            self.assertEqual(result['capabilities']['searchEngine'], engine)
            self.assertEqual(result['capabilities']['searchBackends'][0], engine)
            self.assertIn('python-literal', result['capabilities']['searchBackends'])
            self.assertTrue(result['capabilities']['gitignoreSearch'])

    # --- large files --------------------------------------------------------------

    def test_64mib_file_search_across_blocks_long_lines_and_pagination(self):
        # ~52 MiB of regular lines, then a 1.5 MiB single line (spans two read
        # blocks), then an unterminated >8 MiB segment (forces bounded fragment
        # reporting). The needle appears at row 1, the middle row, the last
        # regular row and inside both giant lines.
        path = self.work / 'huge.log'
        expected, number, written = [], 0, 0
        target_regular = 52 * 1024 * 1024
        with open(str(path), 'w', encoding='utf8') as stream:
            while written < target_regular:
                number += 1
                marker = NEEDLE if number in (1, 312345, 556789) else 'padding'
                line = 'row {:07d} {} content\n'.format(number, marker)
                if number in (1, 312345, 556789):
                    expected.append(number)
                stream.write(line)
                written += len(line.encode('utf8')) + 1
            long_line = number + 1
            stream.write('single-line ' + 'x' * (1536 * 1024) + ' {} '.format(NEEDLE) + 'y' * 64 + '\n')
            expected.append(long_line)
            stream.write('segment-start\n')
            segment_line = long_line + 2  # segment-start occupies its own line
            stream.write('a' * (4 * 1024 * 1024) + ' {} '.format(NEEDLE) + 'b' * (5 * 1024 * 1024))
            expected.append(segment_line)
        collected, texts = [], {}
        cursor, pages = None, 0
        while True:
            request = {'path': 'huge.log', 'pattern': NEEDLE, 'limit': 2,
                       'scanBudgetSeconds': 30}
            if cursor:
                request['cursor'] = cursor
            result = self.call('file_search', request, timeout=300)['result']
            for match in result['matches']:
                collected.append((match['line'], match['lineTruncated']))
                texts[match['line']] = match['text']
            pages += 1
            self.assertLessEqual(pages, 10)
            cursor = result.get('nextCursor')
            if not cursor:
                break
        self.assertEqual([line for line, _ in collected], expected)
        truncated = dict(collected)
        self.assertTrue(truncated[long_line])
        self.assertTrue(truncated[segment_line])
        for number in (1, 312345, 556789):
            self.assertEqual(texts[number], 'row {:07d} {} content'.format(number, NEEDLE))

    def test_200mib_file_is_searchable(self):
        path = self.work / 'netlist.log'
        per_line = 96
        lines = 200 * 1024 * 1024 // per_line
        hits = {1, lines // 2, lines}
        with open(str(path), 'w', encoding='utf8') as stream:
            for number in range(1, lines + 1):
                if number in hits:
                    stream.write('cell {:09d} nets {} value\n'.format(number, NEEDLE))
                else:
                    stream.write('cell {:09d} nets 0000000000 value\n'.format(number))
        collected, cursor, pages = [], None, 0
        while True:
            request = {'path': 'netlist.log', 'pattern': NEEDLE, 'limit': 2,
                       'scanBudgetSeconds': 60}
            if cursor:
                request['cursor'] = cursor
            result = self.call('file_search', request, timeout=300)['result']
            collected.extend(self.hits(result))
            pages += 1
            self.assertLessEqual(pages, 8)
            cursor = result.get('nextCursor')
            if not cursor:
                break
        self.assertEqual(collected, [('netlist.log', 1), ('netlist.log', lines // 2), ('netlist.log', lines)])


    # --- filename find: backend alignment and filters (issue #12) -------------

    def build_find_matrix(self):
        """Shared fixture: hidden entries, layered .gitignore, empty dir, .git, symlink."""
        self.write('a.txt', 'alpha\n')
        self.write('b.txt', 'beta\n')
        self.write('visible.log', 'log\n')
        self.write('.hidden.txt', 'hidden\n')
        self.write('.dotdir/inner.txt', 'dot\n')
        self.write('logs/keep.log', 'keep\n')
        self.write('logs/skip.log', 'skip\n')
        self.write('build/artifact.txt', 'build\n')
        self.write('nested/keep.txt', 'keep\n')
        self.write('nested/inner.txt', 'inner\n')
        self.write('nested/deep/kept.txt', 'deep\n')
        self.write('excluded/kept-child.txt', 'child\n')
        self.write('.gitignore', 'logs/skip.log\nbuild/\nnested/inner.txt\nexcluded/\n!excluded/kept-child.txt\n')
        # A deeper .gitignore negates the shallower rule for inner.txt.
        self.write('nested/.gitignore', '!inner.txt\n')
        self.write('.git/config', 'git internals\n')
        (self.work / 'empty-dir').mkdir(parents=True, exist_ok=True)
        (self.work / 'link').symlink_to(self.work / 'a.txt')

    FIND_ALL_DEFAULT = [
        '.dotdir', '.dotdir/inner.txt', '.gitignore', '.hidden.txt', 'a.txt', 'b.txt',
        'build', 'build/artifact.txt', 'empty-dir', 'excluded', 'excluded/kept-child.txt',
        'link', 'logs', 'logs/keep.log', 'logs/skip.log', 'nested', 'nested/.gitignore',
        'nested/deep', 'nested/deep/kept.txt', 'nested/inner.txt', 'nested/keep.txt', 'visible.log']
    FIND_ALL_GITIGNORE = [
        '.dotdir', '.dotdir/inner.txt', '.gitignore', '.hidden.txt', 'a.txt', 'b.txt', 'empty-dir',
        'link', 'logs', 'logs/keep.log', 'nested', 'nested/.gitignore', 'nested/deep',
        'nested/deep/kept.txt', 'nested/inner.txt', 'nested/keep.txt', 'visible.log']
    FIND_ALL_HIDDEN_OFF = [
        'a.txt', 'b.txt', 'build', 'build/artifact.txt', 'empty-dir', 'excluded',
        'excluded/kept-child.txt', 'link', 'logs', 'logs/keep.log', 'logs/skip.log',
        'nested', 'nested/deep', 'nested/deep/kept.txt', 'nested/inner.txt',
        'nested/keep.txt', 'visible.log']
    FIND_DIRECTORIES = frozenset(
        ['.dotdir', 'build', 'empty-dir', 'excluded', 'logs', 'nested', 'nested/deep'])

    def find_entries(self, request, backends='system'):
        return self.call('file_find', request, backends=backends)['result']['entries']

    def test_find_backends_agree_across_glob_hidden_and_ignore_matrices(self):
        self.build_find_matrix()
        matrices = [({}, self.FIND_ALL_DEFAULT),
                    ({'respectGitignore': True}, self.FIND_ALL_GITIGNORE),
                    ({'includeHidden': False}, self.FIND_ALL_HIDDEN_OFF)]
        for extra, expected in matrices:
            request = dict({'path': '.', 'pattern': '*', 'limit': 1000}, **extra)
            results = {}
            for backends in ('rg+grep', 'grep', 'none'):
                entries = self.find_entries(request, backends=backends)
                self.assertEqual([entry['path'] for entry in entries], expected,
                                 (backends, extra, [entry['path'] for entry in entries]))
                types = {entry['path']: entry['type'] for entry in entries}
                for path in self.FIND_DIRECTORIES.intersection(expected):
                    self.assertEqual(types[path], 'directory', (path, extra))
                self.assertEqual(types['link'], 'symlink')
                # Full entries (path, type, size) must be identical across the
                # rg and Python enumeration backends, not just the path set.
                results[backends] = entries
            self.assertEqual(results['rg+grep'], results['grep'])
            self.assertEqual(results['rg+grep'], results['none'])
        # Glob patterns keep matching against the basename or the relative path.
        for pattern, expected in [
                ('*.txt', ['.dotdir/inner.txt', '.hidden.txt', 'a.txt', 'b.txt',
                           'build/artifact.txt', 'excluded/kept-child.txt',
                           'nested/deep/kept.txt', 'nested/inner.txt', 'nested/keep.txt']),
                ('nested/*', ['nested/.gitignore', 'nested/deep', 'nested/deep/kept.txt',
                              'nested/inner.txt', 'nested/keep.txt']),
                ('keep.txt', ['nested/keep.txt'])]:
            request = {'path': '.', 'pattern': pattern, 'limit': 1000}
            baseline = [entry['path'] for entry in self.find_entries(request, backends='none')]
            self.assertEqual(baseline, expected, pattern)
            self.assertEqual(self.find_entries(request, backends='rg+grep'),
                             self.find_entries(request, backends='none'), pattern)

    def test_find_always_excludes_git_and_rejects_explicit_git_root(self):
        self.build_find_matrix()
        for extra in ({}, {'respectGitignore': True}, {'includeHidden': False}):
            request = dict({'path': '.', 'pattern': '*', 'limit': 1000}, **extra)
            for backends in ('rg+grep', 'none'):
                paths = [entry['path'] for entry in self.find_entries(request, backends=backends)]
                self.assertFalse(any(path == '.git' or path.startswith('.git/') for path in paths),
                                 (backends, extra))
        for target in ('.git', '.git/config'):
            blocked = self.call('file_find', {'path': target, 'pattern': '*'})
            self.assertEqual(blocked['error']['code'], 'PATH_NOT_ALLOWED', target)

    def test_find_reports_engine_invokes_rg_and_never_grep_for_enumeration(self):
        self.build_find_matrix()
        with_rg = self.call('file_find', {'path': '.', 'pattern': '*.txt'}, backends='rg+grep')['result']
        self.assertEqual(with_rg['engine'], 'ripgrep-files')
        log = self.root / 'find-backend-calls.log'
        env = dict(os.environ)
        env['PATH'] = str(self.bin_rg_and_grep)
        env['SSH_MCP_FAKE_BACKEND_LOG'] = str(log)
        self.call_env('file_find', {'path': '.', 'pattern': '*.txt'}, env)
        content = log.read_text()
        # rg does the enumeration with implicit filtering disabled; the root is
        # one argv element, never shell text.
        self.assertTrue(content.startswith('rg --files'), content)
        self.assertIn('--no-ignore', content)
        self.assertIn('--hidden', content)
        self.assertIn(str(self.work), content)
        self.assertNotIn('\ngrep ', content)
        # grep provides no file enumeration: a grep-only host stays on the
        # Python walk and grep is never spawned for filename lookups.
        log_grep = self.root / 'find-grep-calls.log'
        env_grep = dict(os.environ)
        env_grep['PATH'] = str(self.bin_grep_only)
        env_grep['SSH_MCP_FAKE_BACKEND_LOG'] = str(log_grep)
        grep_only = self.call_env('file_find', {'path': '.', 'pattern': '*.txt'}, env_grep)['result']
        self.assertEqual(grep_only['engine'], 'python-walk')
        if log_grep.exists():
            self.assertEqual(log_grep.read_text(), '')
        self.assertEqual(self.call('file_find', {'path': '.', 'pattern': '*.txt'},
                                   backends='none')['result']['engine'], 'python-walk')
        for backends, engine, backends_list in [
                ('rg+grep', 'ripgrep-files', ['ripgrep-files', 'python-walk']),
                ('grep', 'python-walk', ['python-walk']),
                ('none', 'python-walk', ['python-walk'])]:
            capabilities = self.call('file_workspace', {}, backends=backends)['result']['capabilities']
            self.assertEqual(capabilities['findEngine'], engine, backends)
            self.assertEqual(capabilities['findBackends'], backends_list, backends)

    def test_find_backend_crash_falls_back_to_python_walk(self):
        self.build_find_matrix()
        env = dict(os.environ)
        env['PATH'] = str(self.bin_rg_and_grep)
        env['SSH_MCP_FAKE_BACKEND_CRASH'] = '1'
        crashed = self.call_env('file_find', {'path': '.', 'pattern': '*', 'limit': 1000}, env)['result']
        baseline = self.call('file_find', {'path': '.', 'pattern': '*', 'limit': 1000},
                             backends='none')['result']
        self.assertEqual(crashed['engine'], 'python-walk')
        self.assertEqual(crashed['entries'], baseline['entries'])

    def test_find_byte_budget_stops_enumeration_with_resumable_lossless_cursor(self):
        # Non-matching candidates charge the enumeration budget by path bytes
        # without filling the result page, so the 64 KiB byte budget stops the
        # walk mid-stream before any matching entry is even reached; later
        # pages resume after the last considered candidate without loss.
        for index in range(2500):
            self.write('aa-padding-entry-with-longer-names-{:04}.log'.format(index), 'x')
        for index in range(1700):
            self.write('f{:04}.txt'.format(index), 'x')
        first = self.call('file_find', {'path': '.', 'pattern': 'f*.txt', 'limit': 1000,
                                         'scanBudgetBytes': 64 * 1024})['result']
        self.assertTrue(first['truncated'])
        self.assertEqual(first['reason'], 'SCAN_BYTE_LIMIT')
        self.assertIsNotNone(first['nextCursor'])
        self.assertIsNone(first['totalEntries'])
        collected = [entry['path'] for entry in first['entries']]
        cursor, pages = first['nextCursor'], 1
        while cursor:
            result = self.call('file_find', {'path': '.', 'pattern': 'f*.txt', 'limit': 1000,
                                              'scanBudgetBytes': 64 * 1024,
                                              'cursor': cursor})['result']
            collected.extend(entry['path'] for entry in result['entries'])
            pages += 1
            self.assertLessEqual(pages, 5)
            cursor = result.get('nextCursor')
            if cursor is None:
                self.assertFalse(result['truncated'])
                self.assertEqual(result['totalEntries'], 1700)
        self.assertEqual(len(collected), 1700)
        self.assertEqual(len(set(collected)), 1700)

    def test_find_time_budget_is_reported_as_partial(self):
        # In-process test: inject a time source that expires immediately.
        sys.path.insert(0, str(HELPER.parent))
        import discovery
        from files import FileService
        self.build_find_matrix()
        (self.root / 'state').mkdir(parents=True, exist_ok=True)
        service = FileService(self.root / 'state', str(self.work), 'session-one')
        original = discovery.time.monotonic
        ticks = [0]

        def fast_clock():
            ticks[0] += 5.0
            return ticks[0]
        try:
            discovery.time.monotonic = fast_clock
            result = discovery.discover(service, 'file_find', {'path': '.', 'pattern': '*'})
        finally:
            discovery.time.monotonic = original
        self.assertTrue(result['truncated'])
        self.assertEqual(result['reason'], 'SCAN_TIME_LIMIT')
        self.assertIsNotNone(result['nextCursor'])

    def test_find_rg_enumeration_time_budget_returns_partial_not_helper_error(self):
        # rg --files enumeration is eager: its BudgetStop must surface as a
        # normal time-budget partial page (empty entries, resumable cursor),
        # never escape to the agent fallback as HELPER_ERROR.
        sys.path.insert(0, str(HELPER.parent))
        import discovery
        from files import FileService
        self.write('a.txt', 'a\n')
        (self.root / 'state').mkdir(parents=True, exist_ok=True)
        service = FileService(self.root / 'state', str(self.work), 'session-one')
        saved_which = discovery.shutil.which
        saved_list = discovery.rg_list
        discovery.shutil.which = lambda name: '/usr/bin/rg' if name == 'rg' else saved_which(name)

        def exhausted(*args, **kwargs):
            raise discovery.BudgetStop('time')
        try:
            discovery.rg_list = exhausted
            result = discovery.discover(service, 'file_find', {'path': '.', 'pattern': '*'})
        finally:
            discovery.shutil.which = saved_which
            discovery.rg_list = saved_list
        self.assertEqual(result['entries'], [])
        self.assertTrue(result['truncated'])
        self.assertEqual(result['reason'], 'SCAN_TIME_LIMIT')
        self.assertEqual(result['engine'], 'ripgrep-files')
        self.assertIsNotNone(result['nextCursor'])
        cursor = json.loads(base64.b64decode(result['nextCursor']).decode('utf8'))
        self.assertEqual(cursor['v'], 2)
        # 首页的游标保持 after=None：重启枚举而不是声称完成。
        self.assertIsNone(cursor['after'])

    def test_find_second_page_zero_advance_raises_instead_of_repeating_cursor(self):
        # 续页把整个时间预算耗在跳过已返回候选上时，返回同游标的
        # partial 会让每页重新全量枚举又同样超时，查询永久不可完成：
        # 应报明确的 SCAN_TIME_LIMIT 错误。首页（after=None）语义不变。
        sys.path.insert(0, str(HELPER.parent))
        import discovery
        from common import AgentError
        from files import FileService
        self.write('a.txt', 'a\n')
        self.write('b.txt', 'b\n')
        self.write('c.txt', 'c\n')
        (self.root / 'state').mkdir(parents=True, exist_ok=True)
        service = FileService(self.root / 'state', str(self.work), 'session-one')
        saved_which = discovery.shutil.which
        discovery.shutil.which = lambda name: None  # 确定性走 python-walk
        try:
            first = discovery.discover(service, 'file_find', {'path': '.', 'pattern': '*', 'limit': 1})
            self.assertTrue(first['truncated'])
            cursor = first['nextCursor']
            original = discovery.time.monotonic
            ticks = [0]

            def fast_clock():
                ticks[0] += 10.0
                return ticks[0]
            try:
                discovery.time.monotonic = fast_clock
                with self.assertRaises(AgentError) as caught:
                    discovery.discover(service, 'file_find',
                                       {'path': '.', 'pattern': '*', 'limit': 1, 'cursor': cursor})
            finally:
                discovery.time.monotonic = original
        finally:
            discovery.shutil.which = saved_which
        self.assertEqual(caught.exception.code, 'SCAN_TIME_LIMIT')
        self.assertIn('narrow the search directory', str(caught.exception))

    def test_find_cursor_advances_past_last_admitted_entry_on_byte_budget_stop(self):
        # 字节预算恰好在最后一个已采纳条目计费后耗尽时，游标必须推进过
        # 该条目：否则下一页重新考虑并再次返回它，分页结果重复同一条目
        # （匹配分支的 last=current 原在 ensure_within 之后执行）。
        sys.path.insert(0, str(HELPER.parent))
        import discovery
        from files import FileService
        self.write('aa.txt', 'a\n')
        self.write('bb.txt', 'b\n')
        (self.root / 'state').mkdir(parents=True, exist_ok=True)
        service = FileService(self.root / 'state', str(self.work), 'session-one')
        saved_which = discovery.shutil.which
        discovery.shutil.which = lambda name: None  # 确定性走 python-walk

        # A deterministic byte budget: the second charged candidate trips the
        # overrun check right after being admitted (charges are counted per
        # candidate because real ones bill by path bytes with a 64 KiB floor).
        class TwoChargeBudget(discovery.Budget):
            charged = 0

            def add(self, count):
                self.charged += 1

            def ensure_within(self):
                if self.charged >= 2:
                    raise discovery.BudgetStop('bytes')

        saved_budget = discovery.Budget
        discovery.Budget = TwoChargeBudget
        try:
            first = discovery.discover(service, 'file_find',
                                       {'path': '.', 'pattern': '*.txt', 'limit': 10})
            self.assertTrue(first['truncated'])
            self.assertEqual([entry['path'] for entry in first['entries']], ['aa.txt', 'bb.txt'])
            cursor = json.loads(base64.b64decode(first['nextCursor']))
            self.assertEqual(cursor['after'], str(self.work / 'bb.txt'))
            second = discovery.discover(service, 'file_find',
                                        {'path': '.', 'pattern': '*.txt', 'limit': 10,
                                         'cursor': first['nextCursor']})
            self.assertFalse(second['truncated'])
            self.assertEqual(second['entries'], [])  # bb 不重复返回
            self.assertEqual(second['totalEntries'], 2)
        finally:
            discovery.Budget = saved_budget
            discovery.shutil.which = saved_which

    def test_find_skips_candidates_deleted_between_enumeration_and_lstat(self):
        # 枚举与 lstat 之间条目被外部删除：该候选已不再出现，游标推进
        # 过它并跳过，查询整体成功且其余结果完整（与 file_search 的
        # 静默排除一致），而不是 FileNotFoundError 崩成 HELPER_ERROR。
        sys.path.insert(0, str(HELPER.parent))
        from pathlib import Path
        import discovery
        from files import FileService
        self.write('a.txt', 'a\n')
        self.write('vanishing.txt', 'gone soon\n')
        self.write('z.txt', 'z\n')
        (self.root / 'state').mkdir(parents=True, exist_ok=True)
        service = FileService(self.root / 'state', str(self.work), 'session-one')
        original_lstat = Path.lstat

        def flaky_lstat(self):
            if self.name == 'vanishing.txt':
                raise FileNotFoundError(2, 'No such file or directory')
            return original_lstat(self)
        Path.lstat = flaky_lstat
        try:
            result = discovery.discover(service, 'file_find', {'path': '.', 'pattern': '*', 'limit': 10})
        finally:
            Path.lstat = original_lstat
        self.assertFalse(result['truncated'])
        self.assertEqual([entry['path'] for entry in result['entries']], ['a.txt', 'z.txt'])

    def test_find_cursor_rejects_changed_query(self):
        self.write('a.txt', 'a\n')
        self.write('b.txt', 'b\n')
        first = self.call('file_find', {'path': '.', 'pattern': '*', 'limit': 1})['result']
        self.assertTrue(first['truncated'])
        other = self.call('file_find', {'path': '.', 'pattern': '*.txt', 'limit': 1,
                                         'cursor': first['nextCursor']})
        self.assertEqual(other['error']['code'], 'STALE_CURSOR')
        tighter = self.call('file_find', {'path': '.', 'pattern': '*', 'limit': 1,
                                           'scanBudgetBytes': 128 * 1024,
                                           'cursor': first['nextCursor']})
        self.assertEqual(tighter['error']['code'], 'STALE_CURSOR')

    def test_find_glob_contract_and_pagination_preserved(self):
        self.build_find_matrix()
        whole = self.call('file_find', {'path': '.', 'pattern': '*'})['result']
        self.assertFalse(whole['truncated'])
        self.assertIsNone(whole['nextCursor'])
        self.assertEqual(whole['totalEntries'], len(self.FIND_ALL_DEFAULT))
        self.assertEqual(len(whole['entries']), len(self.FIND_ALL_DEFAULT))
        for entry in whole['entries']:
            self.assertEqual(sorted(entry.keys()), ['path', 'size', 'type'])
            self.assertIn(entry['type'], ('file', 'directory', 'symlink', 'other'))
        # Page through with small limits; the union must reproduce the whole list.
        collected, cursor = [], None
        while True:
            request = {'path': '.', 'pattern': '*', 'limit': 5}
            if cursor:
                request['cursor'] = cursor
            result = self.call('file_find', request)['result']
            collected.extend(entry['path'] for entry in result['entries'])
            cursor = result.get('nextCursor')
            if cursor is None:
                self.assertFalse(result['truncated'])
                break
            self.assertTrue(result['truncated'])
        self.assertEqual(collected, self.FIND_ALL_DEFAULT)
        # file_list keeps its legacy contract: immediate entries, hidden by
        # default included, .git pruned, digest-cursor pagination, no engine.
        listing = self.call('file_list', {'path': '.', 'limit': 1000})['result']
        names = [entry['path'] for entry in listing['entries']]
        self.assertEqual(names, sorted(['.gitignore', '.hidden.txt', '.dotdir', 'a.txt', 'b.txt',
                                        'visible.log', 'empty-dir', 'logs', 'build', 'nested',
                                        'excluded', 'link']))
        self.assertNotIn('engine', listing)
        first_page = self.call('file_list', {'path': '.', 'limit': 3})['result']
        second_page = self.call('file_list', {'path': '.', 'limit': 1000,
                                               'cursor': first_page['nextCursor']})['result']
        self.assertEqual([entry['path'] for entry in first_page['entries'] + second_page['entries']],
                         names)


if __name__ == '__main__':
    unittest.main(verbosity=2)
