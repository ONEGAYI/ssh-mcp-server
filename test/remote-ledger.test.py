"""Ticket #8 behavior tests: temp-resource ledger, fixed lock slots and the
cross-process workspace space ledger, driven through the helper's public CLI.
Runs on Linux (fcntl) with Python 3.6+."""
import base64
import errno
from concurrent.futures import ThreadPoolExecutor
import fcntl
import hashlib
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest import mock


HELPER = Path(__file__).resolve().parents[1] / 'remote' / 'agent.py'
STATE = 'state'


class RemoteLedgerTest(unittest.TestCase):
    def setUp(self):
        self.fixture = tempfile.TemporaryDirectory(prefix='ssh-mcp ledger ')
        self.root = Path(self.fixture.name)
        self.work = self.root / 'work'
        self.work.mkdir()

    def tearDown(self):
        self.fixture.cleanup()

    # --- helpers ---------------------------------------------------------------

    @property
    def state(self):
        return self.root / STATE

    def call(self, action, request, session='session-one'):
        data = dict(request, workspaceRoot=str(self.work), sessionId=session)
        run = subprocess.run([sys.executable, str(HELPER), '--root', str(self.state), action],
                             input=json.dumps(data), stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                             universal_newlines=True, timeout=15)
        self.assertEqual(run.returncode, 0, run.stderr)
        self.assertTrue(run.stdout.startswith('SSH_MCP_V1 '), run.stdout)
        return json.loads(base64.b64decode(run.stdout.split(' ', 1)[1]))

    def set_limit(self, limit):
        directory = self.state / 'ledger'
        directory.mkdir(parents=True, exist_ok=True)
        (directory / 'policy.json').write_text(json.dumps({'spaceLimitBytes': limit}))

    def ledger_json(self):
        return json.loads((self.state / 'ledger' / 'ledger.json').read_text())

    def temp_files(self):
        return sorted(path.name for path in self.work.iterdir() if path.name.startswith('.ssh-mcp-'))

    # --- space ledger: reservations and quota ----------------------------------

    def test_state_measurement_uses_directory_entries_without_reopening_each_path(self):
        sys.path.insert(0, str(HELPER.parent))
        import ledger
        nested = self.state / 'jobs' / 'one' / 'ledger'
        nested.mkdir(parents=True)
        (nested / 'state.json').write_bytes(b'abc')
        (self.state / 'stdout').write_bytes(b'xyz12')
        (self.state / 'ledger').mkdir()
        (self.state / 'ledger' / 'ignore').write_bytes(b'ignored')
        (self.work / 'outside').write_bytes(b'not workspace state')
        (self.state / 'link').symlink_to(self.work, target_is_directory=True)
        (self.state / 'alias').symlink_to(self.state / 'stdout')
        os.mkfifo(str(self.state / 'pipe'))
        with mock.patch.object(os, 'lstat', wraps=os.lstat) as lstat, \
                mock.patch.object(os, 'stat', wraps=os.stat) as stat:
            self.assertEqual(ledger.measure_state_bytes(self.state), 8)
        # The path was already enumerated. Do not repeat a path-based lstat
        # for every historical file under the cross-process ledger lock.
        measured = {str(args[0]) for args, _ in lstat.call_args_list + stat.call_args_list}
        self.assertNotIn(str(nested / 'state.json'), measured)
        self.assertNotIn(str(self.state / 'stdout'), measured)

    def test_only_slow_wide_state_walks_use_four_bounded_lanes_and_count_every_file_once(self):
        sys.path.insert(0, str(HELPER.parent))
        import ledger
        for i in range(80):
            directory = self.state / 'jobs' / str(i)
            directory.mkdir(parents=True)
            (directory / 'stdout').write_bytes(b'x' * (i + 1))
        (self.state / 'ledger').mkdir()
        (self.state / 'ledger' / 'ignore').write_bytes(b'not-measured')
        (self.state / 'jobs' / 'link').symlink_to(self.state, target_is_directory=True)
        expected = sum(range(1, 81))
        with mock.patch.object(ledger, 'time') as clock, \
                mock.patch('concurrent.futures.ThreadPoolExecutor', wraps=ThreadPoolExecutor) as pool:
            clock.monotonic.side_effect = [1, 1.0001]
            self.assertEqual(ledger.measure_state_bytes(self.state), expected)
            pool.assert_not_called()
            clock.monotonic.side_effect = [1, 1.08]
            self.assertEqual(ledger.measure_state_bytes(self.state), expected)
            pool.assert_called_once_with(max_workers=4)
            # A process/thread limit must not grant free space or reuse stale sizes.
            (self.state / 'jobs' / '4' / 'stderr').write_bytes(b'new')
            pool.side_effect = RuntimeError('cannot start thread')
            clock.monotonic.side_effect = [1, 1.08]
            self.assertEqual(ledger.measure_state_bytes(self.state), expected + 3)

    def test_review_reinstall_after_legacy_writer_invalidates_once(self):
        sys.path.insert(0, str(HELPER.parent))
        import ledger
        # Run the installer's actual inline Python against a disposable image.
        source = (HELPER.parents[1] / 'src/services/remote-agent-client.ts').read_text()
        lines = source.split('const INSTALL_HELPER = [', 1)[1].split('].join(', 1)[0]
        script = '\n'.join(json.loads(line.strip().rstrip(',')) for line in lines.splitlines() if line.strip())
        image = json.dumps({'files': {'agent.py': 'Iw=='}}).encode()
        digest = hashlib.sha256(image).hexdigest()
        target = self.state / 'helpers' / digest / 'agent.py'

        def install():
            subprocess.run([sys.executable, '-c', script, str(target), digest], input=image,
                           stdout=subprocess.PIPE, timeout=5, check=True)

        legacy = self.state / 'helpers' / ('a' * 64)
        legacy.mkdir(parents=True)
        (legacy / 'agent.py').write_bytes(b'old')
        install()
        ledger.usage(self.state)
        # A stopped old client reinstalled its own image and wrote a read
        # credential without knowing about the new meter. No mixed writers.
        (legacy / 'new').write_bytes(b'old')
        os.replace(str(legacy / 'new'), str(legacy / 'agent.py'))
        (self.state / 'reads').mkdir()
        (self.state / 'reads' / 'legacy.json').write_bytes(b'x' * 50)
        install()
        with mock.patch.object(ledger, 'measure_state_bytes', wraps=ledger.measure_state_bytes) as walk:
            self.assertEqual(ledger.reserve(self.state, {'bytes': 1})['usedBytes'], 55)
            install()
            self.assertEqual(ledger.reserve(self.state, {'bytes': 1})['usedBytes'], 56)
            self.assertEqual(walk.call_count, 1)

    def test_review_unknown_holder_never_reissues_a_live_grant(self):
        sys.path.insert(0, str(HELPER.parent))
        import ledger
        self.set_limit(7)
        for name in ('first', 'second'):
            (self.state / 'jobs' / name).mkdir(parents=True)
        self.assertEqual(ledger.log_allowance(self.state, True, 'first'), 7)
        read = Path.read_text
        def inaccessible(path, *args, **kwargs):
            if str(path) == '/proc/{}/stat'.format(os.getpid()):
                raise PermissionError('inaccessible')
            return read(path, *args, **kwargs)
        with mock.patch.object(Path, 'read_text', inaccessible):
            with self.assertRaises(ledger.AgentError):
                ledger.reserve(self.state, {'bytes': 1})
        probes = []
        def transient(path, *args, **kwargs):
            if str(path) == '/proc/{}/stat'.format(os.getpid()):
                probes.append(1)
                if len(probes) == 2:
                    raise PermissionError('transient')
            return read(path, *args, **kwargs)
        with mock.patch.object(Path, 'read_text', transient):
            with self.assertRaisesRegex(ledger.AgentError, 'limit'):
                ledger.reserve(self.state, {'bytes': 1})
        self.assertEqual(len(probes), 1)
        self.assertEqual(ledger.log_allowance(self.state, True, 'second'), 0)

    def test_review_half_failed_lane_does_not_leak_deleted_sizes(self):
        sys.path.insert(0, str(HELPER.parent))
        import ledger
        self.state.mkdir()
        (self.state / 'kept').write_bytes(b'x' * 100)
        for i in range(80):
            path = self.state / 'jobs' / str(i)
            path.mkdir(parents=True)
            (path / 'stdout').write_bytes(b'x' * 40)

        def partial(fn, lanes):
            fn(lanes[0])
            path = Path(lanes[0][0]) / 'stdout'
            with ledger.state_change(self.state, path):
                path.unlink()
            raise OSError('lane failed')

        # Feed a private stack: the directory walker consumes its argument.
        def lane(fn, lanes):
            return partial(lambda paths: fn(list(paths)), lanes)

        with mock.patch('concurrent.futures.ThreadPoolExecutor') as pool, \
                mock.patch.object(ledger.time, 'monotonic', side_effect=[1, 2, 3, 3]):
            pool.return_value.__enter__.return_value.map.side_effect = lane
            self.assertEqual(ledger.usage(self.state)['stateBytes'], 100 + 79 * 40)
        self.assertEqual(ledger.reserve(self.state, {'bytes': 1})['usedBytes'], 100 + 79 * 40 + 1)

    def test_review_warm_audit_death_does_not_grow_a_journal(self):
        sys.path.insert(0, str(HELPER.parent))
        import ledger
        self.state.mkdir()
        ledger.usage(self.state)
        child = os.fork()
        if child == 0:
            with mock.patch.object(ledger, 'measure_state_bytes', side_effect=lambda *_: os._exit(0)):
                ledger.usage(self.state)
            os._exit(2)
        self.assertEqual(os.waitpid(child, 0)[1], 0)
        with mock.patch.object(ledger, 'measure_state_bytes', side_effect=AssertionError('unexpected rebuild')):
            for i in range(5):
                ledger.state_json(self.state, self.state / str(i), {})
            self.assertEqual(ledger.reserve(self.state, {'bytes': 1})['usedBytes'], 11)
            self.assertNotIn('scan', ledger._log_window(self.state))

    def test_review_reports_wait_for_a_shared_audit_but_debits_do_not(self):
        sys.path.insert(0, str(HELPER.parent))
        import ledger
        self.state.mkdir()
        ledger.usage(self.state)
        (self.state / 'new').write_bytes(b'1234567')
        entered, resume = threading.Event(), threading.Event()
        walk = ledger.measure_state_bytes

        def pause(*args):
            entered.set()
            self.assertTrue(resume.wait(5))
            return walk(*args)

        with mock.patch.object(ledger, 'measure_state_bytes', pause), ThreadPoolExecutor(2) as pool:
            first = pool.submit(ledger.usage, self.state)
            self.assertTrue(entered.wait(5))
            second = pool.submit(ledger.usage, self.state)
            try:
                ledger.reserve(self.state, {'bytes': 1})
                time.sleep(.1)
                self.assertFalse(second.done())
            finally:
                resume.set()
            self.assertEqual(first.result()['usedBytes'], 8)
            self.assertEqual(second.result()['usedBytes'], 8)

    def test_review_crash_before_publication_stays_with_its_owner(self):
        sys.path.insert(0, str(HELPER.parent))
        import ledger
        import reclaim
        job = self.state / 'jobs' / 'crash'
        job.mkdir(parents=True)
        ledger.usage(self.state)
        child = os.fork()
        if child == 0:
            replace = os.replace
            def stop(source, target):
                if Path(target) == job / 'request.json':
                    os._exit(0)
                replace(source, target)
            with mock.patch.object(os, 'replace', stop):
                ledger.state_json(self.state, job / 'request.json', {'command': 'body'})
            os._exit(2)
        self.assertEqual(os.waitpid(child, 0)[1], 0)
        self.assertTrue(list(job.glob('.pending-*')))
        self.assertEqual(ledger.reserve(self.state, {'bytes': 1})['usedBytes'], ledger.measure_state_bytes(self.state) + 1)
        ledger.state_json(self.state, job / 'request.json', {})
        reclaim._remove_tree(job)
        self.assertFalse(list(self.state.rglob('.pending-*')))
        self.assertEqual(ledger.reserve(self.state, {'bytes': 1})['usedBytes'], 2)

    def test_review_manifest_rewrite_interleaves_with_an_audit(self):
        sys.path.insert(0, str(HELPER.parent))
        import ledger
        import transfer
        job = 'f' * 32
        path = self.state / 'transfers' / job
        path.mkdir(parents=True)
        (path / 'chunks.jsonl').write_bytes(b'{}\n{}\n')
        ledger.usage(self.state)
        sync = os.fsync
        def during_sync(fd):
            if '.manifest-pending-' in os.readlink('/proc/self/fd/{}'.format(fd)):
                ledger.usage(self.state)
            return sync(fd)
        with mock.patch.object(os, 'fsync', during_sync):
            transfer._truncate_manifest(self.state, job, 1)
        self.assertEqual(ledger.reserve(self.state, {'bytes': 1})['usedBytes'], 4)

    def test_review_launcher_failure_is_included_in_warm_meter(self):
        sys.path.insert(0, str(HELPER.parent))
        import ledger
        job = self.state / 'jobs' / 'broken'
        job.mkdir(parents=True)
        (job / 'worker.claim').touch()
        ledger.usage(self.state)
        with (job / 'launcher.log').open('ab') as stream:
            subprocess.run([sys.executable, str(HELPER), '--root', str(self.state), '_worker',
                            '--job-id', 'broken'], stdout=stream, stderr=stream, check=True, timeout=10)
        self.assertGreater((job / 'launcher.log').stat().st_size, 0)
        self.assertEqual(ledger.reserve(self.state, {'bytes': 1})['usedBytes'], ledger.measure_state_bytes(self.state) + 1)

    def test_review_worker_stderr_cannot_bypass_accounting(self):
        sys.path.insert(0, str(HELPER.parent))
        import ledger
        import agent
        self.state.mkdir()
        ledger.usage(self.state)
        job = agent.task_register(self.state, {'protocol': 2, 'command': 'printf ok',
                                              'cwd': str(self.work)})['jobId']
        with mock.patch.dict(os.environ, {'PYTHONVERBOSE': '1'}):
            result = agent.task_start(self.state, {'protocol': 2, 'jobId': job, 'quick': True})
        self.assertEqual(result['exitCode'], 0)
        launcher = self.state / 'jobs' / job / 'launcher.log'
        self.assertFalse(launcher.exists() and launcher.stat().st_size)
        self.assertEqual(ledger.reserve(self.state, {'bytes': 1})['usedBytes'], ledger.measure_state_bytes(self.state) + 1)

    def test_review_ack_and_cleanup_share_the_maintenance_job_lock(self):
        sys.path.insert(0, str(HELPER.parent))
        import agent
        job = self.state / 'jobs' / 'done'
        job.mkdir(parents=True)
        (job / 'state.json').write_text('{"jobId":"done","state":"exited"}')
        locks = self.state / 'locks'
        locks.mkdir()
        write = agent.atomic_json

        def checked(file, value):
            with (locks / 'done').open('a') as probe:
                with self.assertRaises(BlockingIOError):
                    fcntl.flock(probe, fcntl.LOCK_EX | fcntl.LOCK_NB)
            write(file, value)

        with mock.patch.object(agent, 'atomic_json', checked):
            agent.acknowledge_task(self.state, 'done')
            self.assertEqual(agent.cleanup(self.state, {'retentionDays': 0})['purgedJobs'], ['done'])

    def test_scan_never_holds_the_ledger_even_during_upgrade_or_audit(self):
        sys.path.insert(0, str(HELPER.parent))
        import ledger
        self.state.mkdir()
        walk = ledger.measure_state_bytes
        calls = []

        def observe(*args, **kwargs):
            with (self.state / 'ledger' / 'ledger.lock').open('a') as probe:
                fcntl.flock(probe, fcntl.LOCK_EX | fcntl.LOCK_NB)
            calls.append(1)
            return walk(*args, **kwargs)

        with mock.patch.object(ledger, 'measure_state_bytes', observe):
            ledger.reserve(self.state, {'bytes': 1})
            ledger.usage(self.state)
        self.assertTrue(calls)

    def test_ten_thousand_historical_jobs_four_processes_cross_the_window(self):
        import multiprocessing
        sys.path.insert(0, str(HELPER.parent))
        import ledger
        for i in range(10000):
            path = self.state / 'jobs' / str(i)
            path.mkdir(parents=True)
            for name in ('request.json', 'state.json', 'ack.json', 'stdout', 'stderr'):
                (path / name).write_bytes(b'{}')
        window = self.state / 'ledger' / 'log-window.json'
        window.parent.mkdir()
        window.write_text('{"remaining":4096,"grants":{}}')
        ctx = multiprocessing.get_context('fork')
        scans = ctx.Value('i', 0)
        start = ctx.Barrier(4, timeout=15)
        walk = ledger.measure_state_bytes

        def counted(*args, **kwargs):
            with scans.get_lock():
                scans.value += 1
                if scans.value > 1:
                    raise AssertionError('unexpected history scan on the warm path')
            return walk(*args, **kwargs)

        def worker(name):
            job = self.state / 'jobs' / name
            job.mkdir()
            with (job / 'stdout').open('ab', buffering=0) as out:
                start.wait()
                for i in range(70):
                    if ledger.log_allowance(self.state, True, name, 4096 * i) != 4096:
                        raise AssertionError('short grant lost')
                    out.write(b'x' * 4096)

        with mock.patch.object(ledger, 'measure_state_bytes', counted):
            before = time.monotonic()
            workers = [ctx.Process(target=worker, args=('new' + str(i),)) for i in range(4)]
            for w in workers:
                w.start()
            for w in workers:
                w.join(30)
                if w.is_alive():
                    w.terminate()
                    w.join()
            elapsed = time.monotonic() - before
            self.assertEqual([w.exitcode for w in workers], [0] * 4)
            before = time.monotonic()
            for _ in range(10):
                ticket = ledger.reserve(self.state, {'bytes': 1})
                self.assertEqual(ticket['usedBytes'], 100000 + 280 * 4096 + 1)
                ledger.release_reservation(self.state, ticket)
            warm = time.monotonic() - before
            print('quota: jobs=10000 files=50000 workers=4 grants=280 cold+batch={:.3f}s '
                  'warm10={:.3f}s scans={}'.format(elapsed, warm, scans.value), flush=True)
            self.assertEqual(scans.value, 1)
            self.assertLess(warm, 5)
            self.assertLess(elapsed, 20)
            # Real channel workers, not just synthetic grant calls. Collect
            # both streams through the normal inline receipt for all three.
            import agent
            agent.atomic_json(self.state / 'protocol.json', {'protocol': 2})
            gate = ctx.Barrier(3, timeout=10)

            def short(index):
                job = agent.task_register(self.state, {'protocol': 2, 'cwd': str(self.work),
                    'command': 'printf ok{}; printf err >&2'.format(index)})['jobId']
                gate.wait()
                reply = agent.task_start(self.state, {'protocol': 2, 'jobId': job, 'quick': True}, channel=True)
                out = reply['output']
                if (reply.get('exitCode') != 0 or reply.get('outputTruncated')
                        or base64.b64decode(out['stdout']['data']) != ('ok' + str(index)).encode()
                        or base64.b64decode(out['stderr']['data']) != b'err'):
                    raise AssertionError('missing inline logs')
                os.waitpid(int((self.state / 'jobs' / job / 'worker.claim').read_text()), 0)

            before = time.monotonic()
            jobs = [ctx.Process(target=short, args=(index,)) for index in range(3)]
            for child in jobs:
                child.start()
            for child in jobs:
                child.join(15)
                if child.is_alive():
                    child.terminate()
                    child.join()
            self.assertEqual([child.exitcode for child in jobs], [0, 0, 0])
            print('quota: 3 inline commands {:.3f}s'.format(time.monotonic() - before), flush=True)
            self.assertEqual(scans.value, 1)
            self.assertEqual(ledger.reserve(self.state, {'bytes': 1})['usedBytes'], walk(self.state) + 1)

    def test_broken_meter_does_not_give_unmeasured_credit(self):
        sys.path.insert(0, str(HELPER.parent))
        import agent
        self.set_limit(1)
        (self.state / 'ledger' / 'policy.json').write_text('{')
        self.assertEqual(agent.log_allowance(self.state, 1, 'blocked', 0), 0)

    def test_unclean_writer_replay_and_deletion_use_exact_sizes(self):
        sys.path.insert(0, str(HELPER.parent))
        import ledger
        self.set_limit(17)
        path = self.state / 'protocol.json'
        path.write_bytes(b'old')
        ledger.usage(self.state)
        with mock.patch.object(ledger, 'measure_state_bytes', side_effect=AssertionError('hot scan')):
            child = os.fork()
            if child == 0:
                with ledger.state_change(self.state, path):
                    path.write_bytes(b'new payload')
                    os._exit(0)
            self.assertEqual(os.waitpid(child, 0)[1], 0)
            self.assertEqual(ledger.log_allowance(self.state, False), 6)
            with ledger.state_change(self.state, path):
                path.unlink()
            self.assertEqual(ledger.log_allowance(self.state, False), 17)

    def test_audit_replays_concurrent_metadata_and_live_legacy_grants_once(self):
        sys.path.insert(0, str(HELPER.parent))
        import ledger
        self.set_limit(100)
        job = self.state / 'jobs' / 'legacy'
        job.mkdir(parents=True)
        (job / 'stdout').write_bytes(b'abc')
        path = self.state / 'protocol.json'
        path.write_bytes(b'old')
        window = self.state / 'ledger' / 'log-window.json'
        pid, identity = ledger._holder()
        window.write_text(json.dumps({'remaining': 999, 'grants': {
            'legacy': {'pid': pid, 'identity': identity, 'end': 10}}}))
        original = ledger.measure_state_bytes

        def overlap(*args):
            total = original(*args)
            with ledger.state_change(self.state, path):
                path.write_bytes(b'changed')
            (job / 'stderr').write_bytes(b'xyz')
            return total

        with mock.patch.object(ledger, 'measure_state_bytes', overlap):
            self.assertEqual(ledger.log_allowance(self.state, False), 83)
        self.assertEqual(ledger.reserve(self.state, {'bytes': 80})['usedBytes'], 97)
        self.assertEqual(ledger.usage(self.state)['reservedBytes'], 84)
        self.assertEqual(ledger.log_allowance(self.state, True), 3)

    def test_dead_scan_owner_and_failed_scan_recover_without_free_credit(self):
        sys.path.insert(0, str(HELPER.parent))
        import ledger
        self.set_limit(10)
        (self.state / 'historical').write_bytes(b'1234567')
        child = os.fork()
        if child == 0:
            with mock.patch.object(ledger, 'measure_state_bytes', side_effect=lambda *_: os._exit(0)):
                ledger.log_allowance(self.state, True)
            os._exit(2)
        self.assertEqual(os.waitpid(child, 0)[1], 0)
        with mock.patch.object(os, 'scandir', side_effect=PermissionError('denied')):
            with self.assertRaises(PermissionError):
                ledger.log_allowance(self.state, True)
        self.assertEqual(ledger.log_allowance(self.state, True), 3)

    def test_corrupt_window_preserves_terminal_metadata_and_denies_grants(self):
        sys.path.insert(0, str(HELPER.parent))
        import ledger
        import agent
        self.set_limit(100)
        window = self.state / 'ledger' / 'log-window.json'
        window.write_text('{')
        self.assertEqual(agent.log_allowance(self.state, 1, 'job', 0), 0)
        path = self.state / 'jobs' / 'job' / 'state.json'
        path.parent.mkdir(parents=True)
        ledger.state_json(self.state, path, {'state': 'exited'})
        self.assertEqual(json.loads(path.read_text())['state'], 'exited')
        self.assertEqual(window.read_text(), '{')
        with self.assertRaises(ledger.AgentError):
            ledger.reserve(self.state, {'bytes': 1})

    def test_log_window_requires_measurement_on_upgrade_and_is_revoked_at_limit(self):
        sys.path.insert(0, str(HELPER.parent))
        import ledger
        self.state.mkdir()
        limit = ledger.DEFAULT_SPACE_LIMIT_BYTES
        with mock.patch.object(ledger, 'measure_state_bytes', return_value=limit) as walk:
            self.assertEqual(ledger.log_allowance(self.state, True), 0)
            walk.return_value = 0
            self.assertEqual(ledger.usage(self.state)['usedBytes'], 0)
            self.assertEqual(ledger.log_allowance(self.state, True), 4096)
            walk.return_value = limit
            self.assertEqual(ledger.usage(self.state)['usedBytes'], limit)
            self.assertEqual(ledger.log_allowance(self.state, True), 0)

    def test_log_writers_cannot_claim_the_same_final_bytes(self):
        sys.path.insert(0, str(HELPER.parent))
        import ledger
        self.set_limit(7)
        for name in ('one', 'two'):
            (self.state / 'jobs' / name).mkdir(parents=True)
        def grant(name):
            return ledger.log_allowance(self.state, True, name, 0)
        with ThreadPoolExecutor(max_workers=2) as pool:
            sizes = list(pool.map(grant, ['one', 'two']))
        self.assertEqual(sorted(sizes), [0, 7])
        job = ['one', 'two'][sizes.index(7)]
        (self.state / 'jobs' / job / 'stdout').write_bytes(b'12345')
        summary = ledger.usage(self.state)
        self.assertEqual(summary['usedBytes'], 7)
        self.assertEqual(summary['reservedBytes'], 2)

    def test_log_measurement_uses_the_same_size_for_usage_and_unspent_credit(self):
        sys.path.insert(0, str(HELPER.parent))
        import ledger
        self.set_limit(11)
        job = self.state / 'jobs' / 'one'
        job.mkdir(parents=True)
        self.assertEqual(ledger.log_allowance(self.state, True, 'one', 0), 11)
        walk = ledger.measure_state_bytes

        def append_before_walk(*args, **kwargs):
            (job / 'stdout').write_bytes(b'12345678')
            return walk(*args, **kwargs)

        with mock.patch.object(ledger, 'measure_state_bytes', append_before_walk):
            usage = ledger.usage(self.state)
        self.assertEqual(usage['usedBytes'], 11)
        self.assertEqual(usage['reservedBytes'], 3)

    def test_short_logs_share_one_bounded_window_after_one_initial_scan(self):
        sys.path.insert(0, str(HELPER.parent))
        import ledger
        self.state.mkdir()
        with mock.patch.object(ledger, 'measure_state_bytes', return_value=0) as walk:
            with ThreadPoolExecutor(max_workers=4) as pool:
                sizes = list(pool.map(lambda _: ledger.log_allowance(self.state, True), range(8)))
            self.assertEqual(sizes, [4096] * 8)
            self.assertEqual(walk.call_count, 1)
            window = self.state / 'ledger' / 'log-window.json'
            self.assertEqual(json.loads(window.read_text())['remaining'], 1024 * 1024 - 8 * 4096)
            # Old credit without a verified meter cannot bypass the quota.
            window.write_text('{"remaining":4096,"grants":{}}')
            walk.return_value = ledger.DEFAULT_SPACE_LIMIT_BYTES + 1
            with ThreadPoolExecutor(max_workers=2) as pool:
                sizes = list(pool.map(lambda _: ledger.log_allowance(self.state, True), range(2)))
            self.assertEqual(sizes, [0, 0])
            self.assertEqual(walk.call_count, 2)
            self.assertEqual(ledger.log_allowance(self.state, True), 0)
            # Explicit audit reconciles changes made outside this helper.
            walk.return_value = 0
            self.assertEqual(ledger.usage(self.state)['stateBytes'], 0)
            self.assertEqual(ledger.log_allowance(self.state, True), 4096)
            self.assertEqual(walk.call_count, 3)
            window.write_text('{"remaining":9999999999}')
            with self.assertRaises(ledger.AgentError):
                ledger.log_allowance(self.state, True)

    def test_short_logs_respect_explicit_limits_reservations_and_exact_large_blocks(self):
        sys.path.insert(0, str(HELPER.parent))
        import ledger
        self.state.mkdir()
        with mock.patch.object(ledger, 'measure_state_bytes', return_value=0) as walk:
            self.assertEqual(ledger.log_allowance(self.state, True), 4096)
            self.assertEqual(ledger.log_allowance(self.state, False), 1024 * 1024)
            self.assertEqual(walk.call_count, 1)
            self.set_limit(7)
            self.assertEqual(ledger.log_allowance(self.state, True), 7)
            path = self.state / 'protocol.json'
            with ledger.state_change(self.state, path):
                path.write_bytes(b'1234567')
            self.assertEqual(ledger.log_allowance(self.state, True), 0)
            self.set_limit(ledger.DEFAULT_SPACE_LIMIT_BYTES)
            self.assertEqual(ledger.log_allowance(self.state, True), 1024 * 1024)
            self.assertEqual(walk.call_count, 1)
            (self.state / 'ledger' / 'policy.json').unlink()
            data = ledger.empty_ledger()
            data['reservations']['test'] = {'bytes': ledger.DEFAULT_SPACE_LIMIT_BYTES}
            ledger.save(self.state, data)
            self.assertEqual(ledger.log_allowance(self.state, True), 0)

    def test_concurrent_reservations_never_exceed_the_workspace_limit(self):
        self.set_limit(8192)
        with ThreadPoolExecutor(max_workers=4) as pool:
            results = list(pool.map(lambda index: self.call('resource_reserve', {'bytes': 4096, 'note': 'child {}'.format(index)}), range(4)))
        accepted = [result for result in results if result['ok']]
        rejected = [result for result in results if not result['ok']]
        self.assertEqual(len(accepted), 2, results)
        self.assertEqual({result['error']['code'] for result in rejected}, {'WORKSPACE_QUOTA_EXCEEDED'})
        self.assertIn('limit', rejected[0]['error']['message'])
        usage = self.call('resource_usage', {})['result']
        self.assertEqual(usage['reservedBytes'], 8192)
        self.assertEqual(usage['usedBytes'], usage['stateBytes'] + 8192)
        self.assertEqual(usage['limitBytes'], 8192)
        self.assertEqual(usage['resourceCount'], 0)
        # Releasing one reservation frees room for exactly one more.
        released = self.call('resource_release', {'reservationId': accepted[0]['result']['reservationId']})
        self.assertTrue(released['ok'], released)
        again = self.call('resource_reserve', {'bytes': 4096, 'note': 'after release'})
        self.assertTrue(again['ok'], again)
        self.assertFalse(self.call('resource_release', {'reservationId': accepted[0]['result']['reservationId']})['ok'])

    def test_reservation_consumption_avoids_double_counting(self):
        # 额度收紧到“刚好被预留占满”（state 目录自身不计量）：
        # 引用预留的登记净增 0，必须放行，配额与返回值都不得重复叠加。
        self.set_limit(4096)
        reservation = self.call('resource_reserve', {'bytes': 4096})['result']['reservationId']
        before = self.call('resource_usage', {})['result']
        self.assertEqual(before['reservedBytes'], 4096)
        self.assertEqual(before['usedBytes'], before['stateBytes'] + 4096)
        self.assertEqual(before['usedBytes'], before['limitBytes'])
        resource = self.call('resource_register', {'path': str(self.work / 'transfer.part'), 'bytes': 1500,
                                                   'origin': 'test', 'reservationId': reservation})
        self.assertTrue(resource['ok'], resource)
        self.assertEqual(resource['result']['usedBytes'], before['usedBytes'])
        after = self.call('resource_usage', {})['result']
        self.assertEqual(after['tempBytes'], 1500)
        self.assertEqual(after['reservedBytes'], 4096 - 1500)
        self.assertEqual(after['usedBytes'], before['usedBytes'])
        self.assertLessEqual(after['usedBytes'], after['limitBytes'])
        # A fully consumed reservation no longer exists and cannot be referenced again.
        drained = self.call('resource_register', {'path': str(self.work / 'more.part'), 'bytes': 2596,
                                                  'origin': 'test', 'reservationId': reservation})
        self.assertTrue(drained['ok'], drained)
        self.assertEqual(self.call('resource_usage', {})['result']['reservedBytes'], 0)
        expired = self.call('resource_register', {'path': str(self.work / 'final.part'), 'bytes': 10,
                                                  'origin': 'test', 'reservationId': reservation})
        self.assertFalse(expired['ok'])
        self.assertEqual(expired['error']['code'], 'RESOURCE_NOT_FOUND')
        self.assertEqual(self.call('resource_usage', {})['result']['usedBytes'], before['usedBytes'])
        for payload in (resource, drained):
            forgot = self.call('resource_forget', {'resourceId': payload['result']['resourceId']})
            self.assertTrue(forgot['ok'], forgot)
        final = self.call('resource_usage', {})['result']
        self.assertEqual(final['tempBytes'], 0)
        self.assertEqual(final['usedBytes'], before['usedBytes'] - 4096)

    def test_register_quota_checks_the_net_increase_over_a_partial_reservation(self):
        # 预留只覆盖一部分时，quota 检查与返回的 usedBytes 都按净增量
        # （超出预留的部分）核算：预留占满剩余额度后仍可兑现更大登记。
        self.set_limit(1500)
        reservation = self.call('resource_reserve', {'bytes': 1000})['result']['reservationId']
        resource = self.call('resource_register', {'path': str(self.work / 'grow.part'), 'bytes': 1500,
                                                   'origin': 'test', 'reservationId': reservation})
        self.assertTrue(resource['ok'], resource)
        usage = self.call('resource_usage', {})['result']
        self.assertEqual(usage['tempBytes'], 1500)
        self.assertEqual(usage['reservedBytes'], 0)
        self.assertEqual(resource['result']['usedBytes'], usage['usedBytes'])
        self.assertLessEqual(usage['usedBytes'], usage['limitBytes'])

    def test_invalid_ledger_requests_and_policy_are_rejected(self):
        for request in ({'bytes': 0}, {'bytes': -5}, {'bytes': 'big'}, {}):
            result = self.call('resource_reserve', request)
            self.assertFalse(result['ok'], request)
            self.assertEqual(result['error']['code'], 'INVALID_REQUEST')
        relative = self.call('resource_register', {'path': 'relative.part', 'bytes': 10})
        self.assertEqual(relative['error']['code'], 'INVALID_REQUEST')
        (self.state / 'ledger').mkdir(parents=True, exist_ok=True)
        (self.state / 'ledger' / 'policy.json').write_text('{"spaceLimitBytes": "big"}')
        broken = self.call('resource_usage', {})
        self.assertFalse(broken['ok'])
        self.assertEqual(broken['error']['code'], 'INVALID_POLICY')

    def test_quota_rejects_new_usage_with_explicit_code_and_no_partial_temp(self):
        self.set_limit(4096)
        denied = self.call('file_write', {'path': 'blocked.txt', 'text': 'x' * 8192, 'create': True})
        self.assertFalse(denied['ok'], denied)
        self.assertEqual(denied['error']['code'], 'WORKSPACE_QUOTA_EXCEEDED')
        self.assertRegex(denied['error']['message'], 'Remote.*remote_workspace.*includeStorage')
        self.assertEqual(self.temp_files(), [])
        self.assertFalse((self.work / 'blocked.txt').exists())
        self.assertEqual(self.call('resource_usage', {})['result']['tempBytes'], 0)
        # Smaller known-size writes still fit; rejection only blocks the new usage.
        allowed = self.call('file_write', {'path': 'blocked.txt', 'text': 'y' * 100, 'create': True})
        self.assertTrue(allowed['ok'], allowed)

    def test_committed_targets_leave_the_space_measurement(self):
        self.set_limit(4096)
        first = self.call('file_write', {'path': 'a.txt', 'text': 'a' * 2048, 'create': True})
        self.assertTrue(first['ok'], first)
        usage = self.call('resource_usage', {})['result']
        self.assertEqual(usage['tempBytes'], 0)
        self.assertLess(usage['usedBytes'], 1024, usage)
        # If committed targets stayed counted this second write would exceed the limit.
        second = self.call('file_write', {'path': 'b.txt', 'text': 'b' * 2048, 'create': True})
        self.assertTrue(second['ok'], second)
        self.assertEqual((self.work / 'b.txt').read_text(), 'b' * 2048)

    # --- registration must precede any temp file that could be left behind ----

    def test_temporary_registration_precedes_temporary_creation(self):
        # Part A: while another process holds the ledger lock, a write must not
        # create any temp file - registration and the quota gate happen first.
        self.state.mkdir(parents=True, exist_ok=True)
        (self.state / 'ledger').mkdir(parents=True, exist_ok=True)
        guard = (self.state / 'ledger' / 'ledger.lock').open('a')
        try:
            fcntl.flock(guard, fcntl.LOCK_EX)
            process = subprocess.Popen([sys.executable, str(HELPER), '--root', str(self.state), 'file_write'],
                                       stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                       universal_newlines=True)
            process.stdin.write(json.dumps({'path': 'slow.txt', 'text': 'z' * 4096, 'create': True,
                                            'workspaceRoot': str(self.work), 'sessionId': 'session-one'}))
            process.stdin.close()
            time.sleep(0.6)
            self.assertIsNone(process.poll(), 'helper should still be waiting on the ledger lock')
            self.assertEqual(self.temp_files(), [])
        finally:
            fcntl.flock(guard, fcntl.LOCK_UN)
            guard.close()
        output = process.stdout.read()
        process.wait(timeout=15)
        self.assertEqual(process.returncode, 0)
        self.assertTrue(output.startswith('SSH_MCP_V1 '), output)
        self.assertTrue(json.loads(base64.b64decode(output.split(' ', 1)[1]))['ok'], output)

        # Part B: the moment a temp file becomes observable, its registration
        # must already be durable; killing the writer leaves both behind for #17.
        for attempt in range(3):
            process = subprocess.Popen([sys.executable, str(HELPER), '--root', str(self.state), 'file_write'],
                                       stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                       universal_newlines=True)
            process.stdin.write(json.dumps({'path': 'crash-{}.txt'.format(attempt), 'text': 'c' * (14 * 1024 * 1024),
                                            'create': True, 'workspaceRoot': str(self.work), 'sessionId': 'session-one'}))
            process.stdin.close()
            observed = None
            deadline = time.monotonic() + 10
            while time.monotonic() < deadline:
                temps = self.temp_files()
                if temps:
                    observed = self.work / temps[0]
                    break
                if process.poll() is not None:
                    break
                time.sleep(0.001)
            if observed is None:
                process.stdin.close()
                process.stdout.read()
                process.wait(timeout=15)
                process.stdout.close()
                process.stderr.close()
                continue
            registered = self.ledger_json()['resources']
            entry = next((value for value in registered.values() if value['path'] == str(observed)), None)
            if entry is not None:
                # The writer may finish between observation and the kill; that is
                # fine - the invariant under test is registration-before-existence.
                os.kill(process.pid, signal.SIGKILL)
                process.stdout.read()
                process.wait(timeout=15)
                process.stdout.close()
                process.stderr.close()
                self.assertEqual(entry['bytes'], 14 * 1024 * 1024)
                self.assertEqual(entry['kind'], 'temp-file')
                usage = self.call('resource_usage', {})['result']
                if observed.exists():
                    self.assertEqual(usage['tempBytes'], 14 * 1024 * 1024)
                return
            self.fail('temp file {} existed without a ledger registration'.format(observed))
        self.fail('no write stayed observable long enough to check crash registration')

    # --- occupancy evidence: PID reuse and age must not misjudge ----------------

    def test_pid_reuse_and_stale_age_do_not_misjudge_occupancy(self):
        target = self.work / 'held.part'
        target.write_bytes(b'partial')
        resource = self.call('resource_register', {'path': str(target), 'bytes': 7, 'origin': 'test'})['result']
        entry_id = resource['resourceId']
        # The one-shot helper process that registered the resource is gone.
        gone = self.call('resource_inspect', {'resourceId': entry_id})['result']
        self.assertTrue(gone['exists'])
        self.assertFalse(gone['holderAlive'])

        ledger = self.ledger_json()
        # PID reuse: the recorded pid now belongs to a live but different process.
        ledger['resources'][entry_id]['holderPid'] = os.getpid()
        (self.state / 'ledger' / 'ledger.json').write_text(json.dumps(ledger))
        reused = self.call('resource_inspect', {'resourceId': entry_id})['result']
        self.assertFalse(reused['holderAlive'], 'a reused PID must not be reported as the holder')

        # A genuinely live holder with a matching identity stays occupied no
        # matter how old the record is; age alone never flips the verdict.
        child = subprocess.Popen(['sleep', '30'])
        try:
            stat_fields = Path('/proc/{}/stat'.format(child.pid)).read_text().rsplit(')', 1)[1].split()
            identity = Path('/proc/sys/kernel/random/boot_id').read_text().strip() + ':' + stat_fields[19]
            ledger = self.ledger_json()
            ledger['resources'][entry_id].update(holderPid=child.pid, holderIdentity=identity,
                                                 createdAt=time.time() - 30 * 86400)
            (self.state / 'ledger' / 'ledger.json').write_text(json.dumps(ledger))
            held = self.call('resource_inspect', {'resourceId': entry_id})['result']
            self.assertTrue(held['holderAlive'], 'an old record with a live matching holder is still occupied')
        finally:
            child.kill()
            child.wait()

    def test_inspect_reports_object_identity_evidence(self):
        target = self.work / 'identity.part'
        target.write_bytes(b'payload')
        resource = self.call('resource_register', {'path': str(target), 'bytes': 7, 'origin': 'test'})['result']
        stats = target.stat()
        identity = '{}:{}'.format(stats.st_dev, stats.st_ino)
        inspect = self.call('resource_inspect', {'resourceId': resource['resourceId']})['result']
        self.assertIsNone(inspect['identityMatches'])
        # A committed write attaches the observed identity; replicate that via the module.
        sys.path.insert(0, str(HELPER.parent))
        import ledger as ledger_module
        with ledger_module.ledger_lock(self.state):
            state = ledger_module.load(self.state)
            state['resources'][resource['resourceId']]['identity'] = identity
            ledger_module.save(self.state, state)
        confirmed = self.call('resource_inspect', {'resourceId': resource['resourceId']})['result']
        self.assertTrue(confirmed['identityMatches'])
        # Object identity is dev:ino: an in-place rewrite keeps it, a
        # replacement through a new inode must not match anymore.
        replacement = self.work / 'identity.replacement'
        replacement.write_bytes(b'a different object')
        os.replace(str(replacement), str(target))
        replaced = self.call('resource_inspect', {'resourceId': resource['resourceId']})['result']
        self.assertFalse(replaced['identityMatches'])
        target.unlink()
        missing = self.call('resource_inspect', {'resourceId': resource['resourceId']})['result']
        self.assertFalse(missing['exists'])
        self.assertIsNone(missing['identityMatches'])
        self.assertFalse(self.call('resource_inspect', {'resourceId': 'f' * 32})['ok'])

    # --- fixed lock slots and the protocol switch -------------------------------

    def test_lock_switch_refused_until_legacy_locks_drain(self):
        target = self.work / 'switch.txt'
        target.write_text('content\n')
        legacy = self.state / 'file-locks' / hashlib.sha256(str(target.resolve()).encode('utf8')).hexdigest()
        legacy.parent.mkdir(parents=True, exist_ok=True)
        holder = legacy.open('a')
        try:
            fcntl.flock(holder, fcntl.LOCK_EX)
            blocked = self.call('file_read', {'path': 'switch.txt'})
            self.assertFalse(blocked['ok'], blocked)
            self.assertEqual(blocked['error']['code'], 'LOCK_SWITCH_BLOCKED')
            self.assertFalse((self.state / 'file-locks' / 'slots.json').exists())
        finally:
            fcntl.flock(holder, fcntl.LOCK_UN)
            holder.close()
        switched = self.call('file_read', {'path': 'switch.txt'})
        self.assertTrue(switched['ok'], switched)
        marker = json.loads((self.state / 'file-locks' / 'slots.json').read_text())
        self.assertEqual(marker['protocol'], 'fixed-slots')
        self.assertEqual(marker['slots'], 256)
        names = sorted(path.name for path in (self.state / 'file-locks').iterdir())
        self.assertTrue(all(name.startswith('slot-') or name in ('slots.json', '.switch.lock')
                            or name == legacy.name for name in names), names)
        # The only 64-hex file may be the legacy lock this test created itself.
        self.assertEqual([name for name in names if len(name) == 64], [legacy.name],
                         'per-path lock files must not be recreated')
        sys.path.insert(0, str(HELPER.parent))
        import locks as locks_module
        for index in range(4):
            self.assertLess(locks_module.slot_index('/workspace/file-{}'.format(index)), 256)

    def test_same_slot_targets_are_deduplicated_for_multi_target_locks(self):
        sys.path.insert(0, str(HELPER.parent))
        import locks as locks_module
        first, second = 'same-slot-a', 'same-slot-b'
        for index in range(10000):
            if locks_module.slot_index(str(self.work / first)) == locks_module.slot_index(str(self.work / second)):
                break
            second = 'same-slot-b-{}'.format(index)
        self.assertEqual(locks_module.slot_index(str(self.work / first)), locks_module.slot_index(str(self.work / second)))
        # The helper process normally creates the state root; this white-box
        # case drives the slot machinery directly, so create it here.
        self.state.mkdir(exist_ok=True)
        # Without dedupe the two flock calls would target the same slot file and
        # the acquisition would deadlock against itself; file_move retired with
        # issue #20, so the slot machinery is driven directly. The thread
        # watchdog turns a deadlock into a failure instead of a hang.
        acquired = []
        def holder():
            with locks_module.acquire_slots(self.state, [str(self.work / first), str(self.work / second)]):
                acquired.append(True)
        worker = threading.Thread(target=holder)
        worker.start()
        worker.join(timeout=10)
        self.assertFalse(worker.is_alive(), 'same-slot multi-target acquisition must not deadlock')
        self.assertEqual(acquired, [True])
        # The deduplicated slot is a real mutual exclusion: another holder of
        # the same slot blocks a second acquisition, and the contender proceeds
        # once the outer holder releases.
        blocked = []
        def contender():
            with locks_module.acquire_slots(self.state, [str(self.work / first)]):
                blocked.append(True)
        rival = threading.Thread(target=contender)
        with locks_module.acquire_slots(self.state, [str(self.work / first)]):
            rival.start()
            rival.join(timeout=0.5)
            self.assertTrue(rival.is_alive(), 'the slot must exclude concurrent holders')
            self.assertEqual(blocked, [])
        rival.join(timeout=5)
        self.assertFalse(rival.is_alive(), 'the contender must proceed once the slot is released')
        self.assertEqual(blocked, [True])

    # --- physical ENOSPC maps to an explicit failure ----------------------------

    def test_enospc_maps_to_storage_full_and_releases_the_registration(self):
        sys.path.insert(0, str(HELPER.parent))
        import files as files_module
        target = self.work / 'nospace.txt'
        target.write_text('before')
        token = self.call('file_read', {'path': 'nospace.txt'})['result']['readToken']
        failure = OSError(errno.ENOSPC, 'No space left on device')
        with mock.patch('files.write_temporary', side_effect=failure):
            service = files_module.FileService(self.state, str(self.work), 'session-one')
            with self.assertRaises(files_module.AgentError) as raised:
                service.edit({'path': 'nospace.txt', 'readToken': token,
                              'edits': [{'oldText': 'before', 'newText': 'after'}]})
        self.assertEqual(raised.exception.code, 'STORAGE_FULL')
        self.assertEqual(target.read_text(), 'before')
        self.assertEqual(self.temp_files(), [])
        usage = self.call('resource_usage', {})['result']
        self.assertEqual(usage['tempBytes'], 0)
        self.assertEqual(usage['resourceCount'], 0)


if __name__ == '__main__':
    unittest.main(verbosity=2)
