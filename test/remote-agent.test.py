"""Contract tests against the remote helper's public CLI (Python 3.6+)."""
import base64
import json
import os
from pathlib import Path
import shutil
import subprocess
import signal
import sys
import tempfile
import time
import unittest
from unittest import mock


HELPER = Path(__file__).resolve().parents[1] / 'remote' / 'agent.py'


class RemoteAgentTest(unittest.TestCase):
    def setUp(self):
        self.fixture = tempfile.TemporaryDirectory(prefix='ssh-mcp remote agent ')
        self.root = Path(self.fixture.name)

    def tearDown(self):
        # Stop only processes recorded by this private test fixture.
        for state_file in (self.root / 'state' / 'jobs').glob('*/state.json'):
            try:
                state = json.loads(state_file.read_text())
                for pid_key, identity_key in (('pid', 'processIdentity'), ('workerPid', 'workerIdentity')):
                    pid = state.get(pid_key)
                    if not pid:
                        continue
                    fields = Path('/proc/{}/stat'.format(pid)).read_text().rsplit(')', 1)[1].split()
                    identity = Path('/proc/sys/kernel/random/boot_id').read_text().strip() + ':' + fields[19]
                    if identity == state.get(identity_key) and os.getpgid(pid) == pid:
                        os.killpg(pid, signal.SIGKILL)
            except (FileNotFoundError, ProcessLookupError):
                pass
        self.fixture.cleanup()

    def call(self, action, data):
        run = subprocess.run([sys.executable, str(HELPER), '--root', str(self.root / 'state'), action],
                             input=json.dumps(data), stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                             universal_newlines=True, timeout=10)
        self.assertEqual(run.returncode, 0, run.stderr)
        self.assertTrue(run.stdout.startswith('SSH_MCP_V1 '), run.stdout)
        return json.loads(base64.b64decode(run.stdout.split(' ', 1)[1]))

    def wait_exit(self, job_id):
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            response = self.call('status', {'jobId': job_id})
            self.assertTrue(response['ok'], response)
            if response['result']['state'] == 'exited':
                return response['result']
            time.sleep(0.025)
        self.fail('Task did not exit')

    def test_task_preserves_cwd_environment_streams_and_exit_result(self):
        work = self.root / 'work 空格'
        work.mkdir()
        started = self.call('start', {'jobId': 'job-one', 'cwd': str(work),
                                     'command': 'printf "%s\\n" "$PROBE_TEXT"; pwd; printf "warning\\n" >&2; exit 7',
                                     'env': {'PROBE_TEXT': 'hello'}})
        self.assertTrue(started['ok'], started)
        self.assertEqual(started['result']['jobId'], 'job-one')
        ended = self.wait_exit('job-one')
        self.assertEqual(ended['exitCode'], 7)
        output = self.call('output', {'jobId': 'job-one'})
        self.assertTrue(output['ok'], output)
        self.assertEqual(base64.b64decode(output['result']['stdout']['data']), ('hello\n' + str(work) + '\n').encode())
        self.assertEqual(base64.b64decode(output['result']['stderr']['data']), b'warning\n')
        self.assertTrue(output['result']['terminal'])

    def test_output_includes_only_requested_outcome_from_one_snapshot(self):
        sys.path.insert(0, str(HELPER.parent))
        import agent
        root = self.root / 'state'
        path = root / 'jobs' / 'job-output'
        path.mkdir(parents=True)
        request = {'jobId': 'job-output', 'maxBytes': 4096}
        state = {'jobId': 'job-output', 'state': 'exited', 'exitCode': -15, 'reason': 'OUTPUT_LIMIT',
                 'outputTruncated': True, 'workerPid': 123, 'completedAt': 42}
        (path / 'state.json').write_text(json.dumps(state))
        (path / 'stdout').write_bytes(b'x' * 4097)
        (path / 'stderr').write_bytes(b'two')
        original = agent.output(root, request)
        self.assertEqual(set(original), {'jobId', 'state', 'terminal', 'stdout', 'stderr'})
        with mock.patch.object(agent, 'describe', wraps=agent.describe) as describe:
            snapshot = agent.output(root, dict(request, includeOutcome=True))
            describe.assert_called_once_with(root, 'job-output')
        self.assertEqual(snapshot, dict(original, exitCode=-15, reason='OUTPUT_LIMIT',
                                        outputTruncated=True, cancelRequested=False))
        self.assertEqual(snapshot['stdout']['nextOffset'], 4096)
        self.assertTrue(snapshot['stdout']['hasMore'])
        self.assertFalse(snapshot['stderr']['hasMore'])
        (path / 'state.json').write_text(json.dumps(dict(state, jobId='other')))
        with self.assertRaises(agent.AgentError) as raised:
            agent.output(root, dict(request, includeOutcome=True))
        self.assertEqual(raised.exception.code, 'TASK_SCOPE_MISMATCH')

    def test_wait_snapshot_observes_state_and_offsets_without_stream_data(self):
        path = self.root / 'state' / 'jobs' / 'job-snapshot'
        path.mkdir(parents=True)
        request = {'jobId': 'job-snapshot'}
        state = dict(request, state='exited', exitCode=7, completedAt=123)
        (path / 'state.json').write_text(json.dumps(state))
        (path / 'stdout').write_bytes(b'x' * 1048576)
        (path / 'stderr').write_bytes('警告'.encode('utf8'))
        snapshot = self.call('wait_snapshot', request)
        self.assertEqual(snapshot, {'ok': True, 'result': {
            'task': dict(state, cancelRequested=False), 'stdoutOffset': 1048576, 'stderrOffset': 6}})
        (path / 'stderr').unlink()
        self.assertEqual(self.call('wait_snapshot', request)['result']['stderrOffset'], 0)
        (path / 'purged.json').write_text('{}')
        purged = self.call('wait_snapshot', request)['error']
        self.assertEqual(purged['code'], 'LOGS_PURGED')
        self.assertIn('remote_status', purged['message'])

    def test_retrying_start_returns_original_task_without_reexecuting_command(self):
        request = {'jobId': 'job-retry', 'cwd': str(self.root), 'command': 'printf x >> counter'}
        first = self.call('start', request)
        self.assertTrue(first['ok'], first)
        self.wait_exit('job-retry')
        second = self.call('start', request)
        self.assertTrue(second['ok'], second)
        self.assertEqual(second['result']['jobId'], 'job-retry')
        self.assertEqual((self.root / 'counter').read_text(), 'x')
        conflict = self.call('start', dict(request, command='printf y >> counter'))
        self.assertFalse(conflict['ok'])
        self.assertEqual(conflict['error']['code'], 'REQUEST_CONFLICT')

    def test_cancel_terminates_the_task_and_reports_observed_result(self):
        started = self.call('start', {'jobId': 'job-cancel', 'cwd': str(self.root),
                                     'command': 'printf ready > ready; sleep 30'})
        self.assertTrue(started['ok'], started)
        deadline = time.monotonic() + 5
        while not (self.root / 'ready').exists() and time.monotonic() < deadline:
            time.sleep(0.025)
        self.assertTrue((self.root / 'ready').exists())
        cancelled = self.call('cancel', {'jobId': 'job-cancel'})
        self.assertTrue(cancelled['ok'], cancelled)
        while time.monotonic() < deadline:
            state = self.call('status', {'jobId': 'job-cancel'})['result']
            if state['state'] == 'cancelled':
                break
            time.sleep(0.025)
        self.assertEqual(state['state'], 'cancelled')
        self.assertLess(state['exitCode'], 0)

    def test_explicit_execution_deadline_stops_a_long_command(self):
        started = self.call('start', {'jobId': 'job-deadline', 'cwd': str(self.root),
                                     'command': 'sleep 30', 'executionTimeoutMs': 100})
        self.assertTrue(started['ok'], started)
        ended = self.wait_exit('job-deadline')
        self.assertEqual(ended['reason'], 'EXECUTION_TIMEOUT')
        self.assertLess(ended['exitCode'], 0)

    def test_task_channel_bounds_a_partial_frame_and_handles_split_input(self):
        sys.path.insert(0, str(HELPER.parent))
        import agent
        read, write = os.pipe()
        with os.fdopen(read, 'rb') as source, os.fdopen(write, 'wb', buffering=0) as sink:
            sink.write(b'[1,"task')
            with mock.patch.object(agent.select, 'select', side_effect=[([source], [], []), ([], [], [])]) as poll:
                self.assertIsNone(agent.read_task_frame(source))
                self.assertEqual(poll.call_count, 2)
            sink.write(b'[1,"task_register",{}]\n')
            self.assertEqual(agent.read_task_frame(source), b'[1,"task_register",{}]\n')

    def test_quota_block_does_not_disable_cancellation_or_execution_deadline(self):
        ledger = self.root / 'state' / 'ledger'
        ledger.mkdir(parents=True)
        (ledger / 'policy.json').write_text(json.dumps({'spaceLimitBytes': 1}))
        for mode, expected in [('timeout', 'EXECUTION_TIMEOUT'), ('cancel', 'CANCELLED')]:
            with self.subTest(mode=mode):
                spec = {'jobId': mode, 'cwd': str(self.root), 'command': 'printf blocked; sleep 2'}
                if mode == 'timeout':
                    spec['executionTimeoutMs'] = 350
                else:
                    spec['command'] = 'printf blocked; sleep .25; touch ready; sleep 2'
                self.assertTrue(self.call('start', spec)['ok'])
                deadline = time.monotonic() + 6
                if mode == 'cancel':
                    while not (self.root / 'ready').exists() and time.monotonic() < deadline:
                        time.sleep(.025)
                    self.assertTrue((self.root / 'ready').exists())
                    self.assertTrue(self.call('cancel', {'jobId': mode})['ok'])
                while time.monotonic() < deadline:
                    state = self.call('status', {'jobId': mode})['result']
                    if state['state'] in ('exited', 'cancelled', 'interrupted'):
                        break
                    time.sleep(.05)
                self.assertEqual(state.get('reason'), expected)
                self.assertTrue(state['outputTruncated'])
                self.assertLess(state['exitCode'], 0)

    def test_output_budget_bounds_persisted_bytes_and_reports_the_reason(self):
        started = self.call('start', {'jobId': 'job-budget', 'cwd': str(self.root),
                                     'command': "printf '%2048s' x; sleep 30", 'maxOutputBytes': 1024})
        self.assertTrue(started['ok'], started)
        ended = self.wait_exit('job-budget')
        self.assertEqual(ended['reason'], 'OUTPUT_LIMIT')
        output = self.call('output', {'jobId': 'job-budget'})['result']
        total = len(base64.b64decode(output['stdout']['data'])) + len(base64.b64decode(output['stderr']['data']))
        self.assertEqual(total, 1024)

    def test_cancel_reaps_resistant_group_after_shell_exits(self):
        command = "trap 'exit 0' TERM; /bin/bash -c 'trap \"\" TERM; echo $$ > resistant.pid; while :; do sleep 1; done' & wait"
        started = self.call('start', {'jobId': 'job-group', 'cwd': str(self.root), 'command': command})
        self.assertTrue(started['ok'], started)
        deadline = time.monotonic() + 5
        while not (self.root / 'resistant.pid').exists() and time.monotonic() < deadline:
            time.sleep(0.025)
        pid = int((self.root / 'resistant.pid').read_text())
        try:
            self.assertTrue(self.call('cancel', {'jobId': 'job-group'})['ok'])
            while time.monotonic() < deadline:
                state = self.call('status', {'jobId': 'job-group'})['result']
                if state['state'] == 'cancelled':
                    break
                time.sleep(0.025)
            self.assertEqual(state['state'], 'cancelled')
            proc = Path('/proc/{}/stat'.format(pid))
            if proc.exists():
                self.assertIn(proc.read_text().rsplit(')', 1)[1].split()[0], ('Z', 'X'))
        finally:
            # This test-created descendant may survive the deliberately failing implementation.
            try:
                if Path('/proc/{}/stat'.format(pid)).exists():
                    os.kill(pid, signal.SIGKILL)
            except ProcessLookupError:
                pass

    def test_log_cleanup_requires_ack_and_preserves_start_deduplication(self):
        request = {'jobId': 'job-cleanup', 'cwd': str(self.root), 'command': 'printf x >> counter; printf log'}
        self.assertTrue(self.call('start', request)['ok'])
        self.wait_exit('job-cleanup')
        self.assertEqual(self.call('cleanup', {'retentionDays': 0})['result']['purgedJobs'], [])
        self.assertTrue(self.call('ack', {'jobId': 'job-cleanup'})['ok'])
        cleaned = self.call('cleanup', {'retentionDays': 0})
        self.assertEqual(cleaned['result']['purgedJobs'], ['job-cleanup'])
        self.assertEqual(self.call('output', {'jobId': 'job-cleanup'})['error']['code'], 'LOGS_PURGED')
        self.assertTrue(self.call('start', request)['ok'])
        self.assertEqual((self.root / 'counter').read_text(), 'x')

    def test_ack_batch_parallel_and_bounded(self):
        import threading
        sys.path.insert(0, str(HELPER.parent))
        self.addCleanup(sys.path.pop, 0)
        import agent
        ids = ['job-{}'.format(i) for i in range(50)]
        root = self.root / 'state'
        for job in ids:
            path = root / 'jobs' / job
            path.mkdir(parents=True)
            (path / 'state.json').write_text(json.dumps(
                {'jobId': job, 'state': 'exited', 'completedAt': 123}))

        # Four concurrent durable writes must rendezvous. Serial execution
        # breaks the barrier; counting thread identities also catches fan-out.
        barrier = threading.Barrier(4, timeout=3)
        writers = set()
        write = agent.atomic_json

        def observe(path, value):
            writers.add(threading.get_ident())
            if path.parent.name in ids[:4]:
                barrier.wait()
            write(path, value)

        with mock.patch.object(agent, 'atomic_json', observe):
            rows = agent.acknowledge_batch(root, {'jobIds': ids})
        self.assertEqual(len(writers), 4)
        self.assertEqual([row['task']['jobId'] for row in rows], ids)
        self.assertEqual(len(list(root.glob('jobs/*/ack.json'))), 50)

    def test_ack_batch_cli_validates_each_terminal_task_and_is_idempotent(self):
        jobs = self.root / 'state' / 'jobs'
        for job, state in [('ok', 'exited'), ('busy', 'starting'), ('bad', 'cancelled')]:
            path = jobs / job
            path.mkdir(parents=True)
            (path / 'state.json').write_text(json.dumps({
                'jobId': 'other' if job == 'bad' else job, 'state': state,
                'createdAt': time.time(), 'completedAt': 123}))
        for invalid in ([], ['ok'] * 51, 'ok'):
            self.assertFalse(self.call('ack_batch', {'jobIds': invalid})['ok'])
        self.assertFalse((jobs / 'ok' / 'ack.json').exists())
        response = self.call('ack_batch', {'jobIds': ['busy', 'ok', 'missing', 'bad', '../escape']})
        self.assertTrue(response['ok'], response)
        rows = response['result']
        self.assertEqual(rows[1]['task']['completedAt'], 123)
        self.assertEqual([r['error']['code'] for r in rows if 'error' in r],
                         ['TASK_NOT_FINISHED', 'JOB_NOT_FOUND', 'TASK_SCOPE_MISMATCH', 'INVALID_JOB_ID'])
        self.assertRegex(rows[0]['error']['message'], 'starting.*remote_ack')
        self.assertRegex(rows[2]['error']['message'], 'remote_pending.*[Dd]o not rerun')
        offset = self.call('output', {'jobId': 'ok', 'stderrOffset': 1})['error']
        self.assertEqual(offset['code'], 'INVALID_OFFSET')
        self.assertRegex(offset['message'], 'stderrOffset.*0.*nextOffset')
        receipt = jobs / 'ok' / 'ack.json'
        self.assertEqual(list(jobs.glob('*/ack.json')), [receipt])
        before = receipt.read_bytes()
        self.assertEqual(self.call('ack_batch', {'jobIds': ['ok']})['result'], [rows[1]])
        self.assertEqual(receipt.read_bytes(), before)

    def test_atomic_json_syncs_the_parent_directory_entry(self):
        # os.replace 之后的目录项掉电持久性需要父目录 fsync 兜底；
        # atomic_json 必须经过该辅助（打开失败时静默跳过不影响调用）。
        sys.path.insert(0, str(HELPER.parent))
        import common as common_module
        target = self.root / 'state' / 'nested' / 'state.json'
        target.parent.mkdir(parents=True)
        with mock.patch.object(common_module, '_sync_parent_directory',
                               wraps=common_module._sync_parent_directory) as observed:
            common_module.atomic_json(target, {'b': 2, 'a': 1})
        observed.assert_called_once_with(target)
        self.assertEqual(json.loads(target.read_text()), {'a': 1, 'b': 2})

    def test_task_channel_can_announce_an_id_without_implicitly_starting(self):
        req = {'protocol': 2, 'cwd': str(self.root), 'command': 'touch started', 'notifyAssignment': True}
        raw = subprocess.check_output([sys.executable, str(HELPER), '--root', str(self.root / 'state'), 'task_channel'],
                                      input=(json.dumps([9, 'task_register', req]) + '\n').encode(), timeout=3)
        replies = [json.loads(base64.b64decode(line.split()[1])) for line in raw.splitlines()]
        self.assertEqual(len(replies), 2)
        job = replies[1]['result']['jobId']
        self.assertEqual(replies[0], {'id': 9, 'assigned': job})
        self.assertEqual(self.call('status', {'jobId': job})['result']['state'], 'prepared')
        self.assertFalse((self.root / 'started').exists())

    def test_channel_launch_receipt_precedes_output_and_is_not_sent_on_replay(self):
        req = {'protocol': 2, 'command': 'printf one >> count; sleep .6', 'cwd': str(self.root)}
        job = self.call('task_register', req)['result']['jobId']
        ref = {'protocol': 2, 'quick': True, 'jobId': job, 'notifyLaunch': True}
        path = self.root / 'state' / 'jobs' / job
        def exchange():
            data = json.dumps([1, 'task_start', ref]) + '\n'
            raw = subprocess.check_output([sys.executable, str(HELPER), '--root', str(self.root / 'state'),
                                           'task_channel'], input=data.encode(), timeout=3)
            return [json.loads(base64.b64decode(line.split()[1])) for line in raw.splitlines()]
        replies = exchange()
        self.assertEqual(len(replies), 2)
        self.assertEqual(replies[0], {'id': 1, 'launched': job})
        self.assertTrue(replies[1]['ok'])
        self.assertTrue((path / 'state.json').is_file())
        self.assertEqual(len(exchange()), 1)
        self.assertEqual(self.wait_exit(job)['exitCode'], 0)
        self.assertEqual((self.root / 'count').read_text(), 'one')

    def test_channel_refuses_replaced_state_root(self):
        root = self.root / 'state'
        moved = self.root / 'prior'
        with subprocess.Popen([sys.executable, str(HELPER), '--root', str(root), 'task_channel'],
                              stdin=subprocess.PIPE, stdout=subprocess.PIPE) as proc:
            try:
                for seq in (1, 2):
                    line = [seq, 'task_register', {'protocol': 2, 'command': 'true', 'cwd': str(self.root)}]
                    proc.stdin.write(json.dumps(line).encode() + b'\n')
                    proc.stdin.flush()
                    reply = json.loads(base64.b64decode(proc.stdout.readline().split()[1]))
                    if seq == 1:
                        self.assertTrue(reply['ok'])
                        root.rename(moved)
                        root.mkdir()
                    else:
                        self.assertFalse(reply['ok'])
                        self.assertEqual(reply['error']['code'], 'INVALID_STATE_PATH')
                        self.assertFalse((root / 'jobs').exists())
            finally:
                proc.stdin.close()
                proc.wait(timeout=2)

    def test_exact_quota_waits_for_the_running_snapshot_before_counting(self):
        sys.path.insert(0, str(HELPER.parent))
        import ledger
        directory = self.root / 'state'
        directory.mkdir()
        calls = []
        with mock.patch.object(ledger, 'measure_state_bytes', side_effect=lambda *_: calls.append('walk') or 0):
            for _ in range(2):
                ledger.log_allowance(directory, True, before_scan=lambda: calls.append('commit'))
        self.assertEqual(calls, ['commit', 'walk', 'commit'])

    def test_running_write_failure_cannot_publish_log_bytes_or_a_successful_exit(self):
        sys.path.insert(0, str(HELPER.parent))
        import agent
        root = self.root / 'state'
        root.mkdir()
        job_id = agent.task_register(root, {'protocol': 2, 'command': 'printf hello', 'cwd': str(self.root)})['jobId']
        path = root / 'jobs' / job_id
        original = agent.atomic_json

        def fail(file, state):
            if state.get('state') == 'running':
                raise OSError('no running snapshot')
            original(file, state)

        with mock.patch.object(agent, 'atomic_json', fail):
            agent.task_start(root, {'protocol': 2, 'jobId': job_id, 'quick': True}, channel=True)
        worker = int((path / 'worker.claim').read_text())
        os.waitpid(worker, 0)
        self.assertEqual(agent.describe(root, job_id)['state'], 'interrupted')
        self.assertEqual((path / 'stdout').read_bytes(), b'')

    def test_running_and_first_log_grant_overlap_but_both_commit_before_output(self):
        sys.path.insert(0, str(HELPER.parent))
        import agent
        import threading
        root = self.root / 'state'
        root.mkdir()
        job_id = agent.task_register(root, {'protocol': 2, 'command': 'printf hello', 'cwd': str(self.root)})['jobId']
        path = root / 'jobs' / job_id
        original_write = agent.atomic_json
        original_grant = agent.log_allowance

        def persist(file, state):
            if state.get('state') == 'running':
                # Neither the log bytes nor the terminal state may be published
                # while the running snapshot is still in flight.
                if not reserving.wait(1):
                    raise RuntimeError('serialized with the log grant')
                if (path / 'stdout').stat().st_size:
                    raise RuntimeError('log published too soon')
            original_write(file, state)

        def grant(*args):
            reserving.set()
            return original_grant(*args)

        reserving = threading.Event()
        with mock.patch.object(agent, 'atomic_json', persist), mock.patch.object(agent, 'log_allowance', grant):
            agent.task_start(root, {'protocol': 2, 'jobId': job_id, 'quick': True}, channel=True)
        _, status = os.waitpid(int((path / 'worker.claim').read_text()), 0)
        self.assertEqual(status, 0)
        result = agent.describe(root, job_id)
        self.assertEqual(result['state'], 'exited', result)
        self.assertEqual((path / 'stdout').read_bytes(), b'hello')

    def test_channel_reuses_the_immutable_registration_and_publishes_process_identity_once(self):
        sys.path.insert(0, str(HELPER.parent))
        import agent
        root = self.root / 'state'
        root.mkdir()
        req = {'protocol': 2, 'command': 'echo once >> count; sleep 1', 'cwd': str(self.root)}
        job_id = agent.task_register(root, req)['jobId']
        path = root / 'jobs' / job_id
        original = agent.atomic_json

        def observe(file, payload):
            original(file, payload)
            if payload.get('state') == 'running':
                with (path / 'published').open('a') as f:
                    f.write(str(payload.get('pid')) + '\n')

        with mock.patch.object(agent, 'atomic_json', observe):
            # Inspect both identities while the one-second command is still live.
            result = agent.task_start(root, {'protocol': 2, 'jobId': job_id, 'quick': True,
                                             'inlineWaitMs': 200}, channel=True)
        self.assertIn(result['state'], ('starting', 'running'))
        running = agent.describe(root, job_id)
        self.assertEqual(running['state'], 'running')
        self.assertTrue(running['workerIdentity'])
        self.assertTrue(running['processIdentity'])
        try:
            self.assertEqual(self.wait_exit(job_id)['exitCode'], 0)
        finally:
            os.waitpid(running['workerPid'], 0)
        self.assertTrue((path / 'request.json').samefile(path / 'registration.json'))
        self.assertEqual((path / 'published').read_text().splitlines(), [str(running['pid'])])
        self.assertEqual(agent.start(root, dict(req, jobId=job_id))['state'], 'exited')
        self.assertEqual((self.root / 'count').read_text(), 'once\n')

    def test_channel_recovers_a_request_only_launch_with_a_working_child_wait(self):
        req = {'protocol': 2, 'command': 'echo ok; exit 7', 'cwd': str(self.root)}
        job_id = self.call('task_register', req)['result']['jobId']
        job = self.root / 'state' / 'jobs' / job_id
        (job / 'request.json').write_bytes((job / 'registration.json').read_bytes())
        line = json.dumps([1, 'task_start', {'protocol': 2, 'jobId': job_id, 'quick': True}]) + '\n'
        subprocess.run([sys.executable, str(HELPER), '--root', str(self.root / 'state'), 'task_channel'],
                       input=line.encode(), stdout=subprocess.PIPE, timeout=3, check=True)
        self.assertEqual(self.wait_exit(job_id)['exitCode'], 7)

    def test_task_channel_uses_framed_requests_and_survives_a_refused_frame(self):
        root = self.root / 'state'
        with subprocess.Popen([sys.executable, str(HELPER), '--root', str(root), 'task_channel'],
                              stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE) as proc:
            def send(seq, action, request):
                import select
                proc.stdin.write(json.dumps([seq, action, request]).encode() + b'\n')
                proc.stdin.flush()
                self.assertTrue(select.select([proc.stdout], [], [], 3)[0])
                line = proc.stdout.readline()
                self.assertTrue(line.startswith(b'SSH_MCP_V1 '), line)
                reply = json.loads(base64.b64decode(line.split()[1]))
                self.assertEqual(reply['id'], seq)
                return reply
            try:
                self.assertEqual(send(1, 'cleanup', {})['error']['code'], 'UNSUPPORTED_ACTION')
                job = send(2, 'task_register', {'protocol': 2, 'command': 'echo once >> count; echo ok',
                                                'cwd': str(self.root)})['result']['jobId']
                ref = {'jobId': job, 'protocol': 2, 'quick': True}
                first = send(3, 'task_start', ref)['result']
                self.assertEqual(base64.b64decode(first['output']['stdout']['data']), b'ok\n')
                self.assertEqual(send(4, 'task_start', ref)['result']['exitCode'], 0)
                self.assertEqual((self.root / 'count').read_text(), 'once\n')
                ack = send(5, 'ack_batch', {'jobIds': [job]})['result']
                self.assertEqual(ack[0]['task']['jobId'], job)
                slow = send(6, 'task_register', {'protocol': 2, 'command': 'sleep 1; echo done',
                                                'cwd': str(self.root)})['result']['jobId']
                receipt = send(7, 'task_start', dict(ref, jobId=slow))['result']
                self.assertEqual(receipt['exitCode'], 0)
                self.assertEqual(base64.b64decode(receipt['output']['stdout']['data']), b'done\n')
            finally:
                proc.stdin.close()
                proc.wait(timeout=2)
        self.assertEqual(self.wait_exit(slow)['exitCode'], 0)
        self.assertEqual(base64.b64decode(self.call('output', {'jobId': slow})['result']['stdout']['data']), b'done\n')

    def test_quick_output_uses_existing_pages_and_never_restarts_or_acknowledges(self):
        job_id = self.call('task_register', {'protocol': 2, 'cwd': str(self.root),
                           'command': 'printf x >> count; printf "%05000d" 1; printf bad >&2; exit 7'})['result']['jobId']
        ref = {'jobId': job_id, 'protocol': 2}
        result = self.call('task_start', dict(ref, quick=True))['result']
        self.assertEqual(result['state'], 'exited')
        self.assertEqual(result['exitCode'], 7)
        self.assertEqual(result['output'], self.call('output', dict(ref, maxBytes=4096))['result'])
        self.assertTrue(result['output']['stdout']['hasMore'])
        self.assertEqual(result['output']['stdout']['nextOffset'], 4096)
        self.assertEqual(base64.b64decode(result['output']['stderr']['data']), b'bad')
        self.assertNotIn('output', self.call('status', ref)['result'])
        self.assertNotIn('output', self.call('task_start', ref)['result'])
        self.assertEqual(self.call('task_start', dict(ref, quick=True))['result']['exitCode'], 7)
        self.assertEqual((self.root / 'count').read_text(), 'x')
        self.assertFalse((self.root / 'state' / 'jobs' / job_id / 'ack.json').exists())

    def test_quick_launch_waits_for_worker_exit_without_timed_process_polling(self):
        sys.path.insert(0, str(HELPER.parent))
        import agent
        root = self.root / 'state'
        root.mkdir()
        job_id = agent.task_register(root, {'protocol': 2, 'cwd': str(self.root), 'command': 'true'})['jobId']
        original = subprocess.Popen.wait

        def no_poll(proc, timeout=None):
            code = original(proc)
            self.assertIsNone(timeout, 'do not use Popen.wait timeout/backoff on the fast path')
            return code

        with mock.patch.object(subprocess.Popen, 'wait', no_poll):
            result = agent.task_start(root, {'protocol': 2, 'jobId': job_id, 'quick': True})
        self.assertEqual(result['exitCode'], 0)

    def test_quick_window_default_and_configured_budget(self):
        sys.path.insert(0, str(HELPER.parent))
        import agent
        root = self.root / 'state'
        root.mkdir()
        for params, expected in [({}, 10000), ({'inlineWaitMs': 725}, 725)]:
            job = agent.task_register(root, {'protocol': 2, 'cwd': str(self.root), 'command': 'true'})['jobId']
            real_poll = agent.select.poll()
            with mock.patch.object(agent.select, 'poll', return_value=mock.Mock(wraps=real_poll)) as poll:
                result = agent.task_start(root, dict(params, protocol=2, jobId=job, quick=True))
                poll.return_value.poll.assert_called_once_with(expected)
                self.assertEqual(result['exitCode'], 0)

    def test_invalid_window_is_rejected_before_dispatch(self):
        job = self.call('task_register', {'protocol': 2, 'cwd': str(self.root),
                        'command': 'touch should-not-start'})['result']['jobId']
        for value in [-1, 20001, True, 2.5, '100', None]:
            reply = self.call('task_start', {'protocol': 2, 'jobId': job, 'quick': True, 'inlineWaitMs': value})
            self.assertFalse(reply['ok'])
            self.assertEqual(reply['error']['code'], 'INVALID_TIMEOUT')
        self.assertEqual(self.call('status', {'jobId': job})['result']['state'], 'prepared')
        self.assertFalse((self.root / 'should-not-start').exists())

    def test_quick_window_does_not_bound_or_kill_the_command(self):
        job_id = self.call('task_register', {'protocol': 2, 'cwd': str(self.root),
                           'command': 'sleep 1; echo ok'})['result']['jobId']
        ref = {'jobId': job_id, 'protocol': 2}
        result = self.call('task_start', dict(ref, quick=True, inlineWaitMs=60))['result']
        self.assertIn(result['state'], ('starting', 'running'))
        self.assertNotIn('output', result)
        self.assertEqual(self.wait_exit(job_id)['exitCode'], 0)
        page = self.call('output', ref)['result']
        self.assertEqual(base64.b64decode(page['stdout']['data']), b'ok\n')

    def test_protocol_v2_registers_before_executing_and_rejects_unregistered_ids(self):
        registered = self.call('task_register', {'protocol': 2, 'cwd': str(self.root),
                                                 'command': 'printf once >> v2-counter'})
        self.assertTrue(registered['ok'], registered)
        self.assertIn('jobId', registered['result'])
        job_id = registered['result']['jobId']
        started = self.call('task_start', {'protocol': 2, 'jobId': job_id})
        self.assertTrue(started['ok'], started)
        self.assertEqual(self.wait_exit(job_id)['state'], 'exited')
        # Retrying the start (a lost response must not execute the task twice).
        for _ in range(2):
            retried = self.call('task_start', {'protocol': 2, 'jobId': job_id})
            self.assertTrue(retried['ok'], retried)
        self.assertEqual((self.root / 'v2-counter').read_text(), 'once')
        # Unknown identifiers are rejected; execution never falls back to creation.
        missing = self.call('task_start', {'protocol': 2, 'jobId': 'never-registered'})
        self.assertFalse(missing['ok'])
        self.assertEqual(missing['error']['code'], 'REQUEST_EXPIRED_OR_UNKNOWN')
        # Once the v2 protocol is active the legacy entry cannot create tasks.
        legacy = self.call('start', {'jobId': 'legacy-fresh', 'cwd': str(self.root), 'command': 'printf x'})
        self.assertFalse(legacy['ok'])
        self.assertEqual(legacy['error']['code'], 'PROTOCOL_UPGRADE_REQUIRED')

    def test_cancel_prepared_is_terminal_and_late_start_cannot_revive_it(self):
        job_id = self.call('task_register', {'protocol': 2, 'cwd': str(self.root),
                                             'command': 'touch unexpected'})['result']['jobId']
        ref = {'jobId': job_id}
        stopped = self.call('cancel', ref)['result']
        self.assertEqual(stopped['state'], 'cancelled')
        self.assertEqual(stopped['reason'], 'CANCELLED_BEFORE_START')
        self.assertTrue(stopped['cancelRequested'])
        self.assertIn('completedAt', stopped)
        self.assertNotIn('exitCode', stopped)
        self.assertEqual(self.call('cancel', ref)['result'], stopped)
        self.assertEqual(self.call('task_start', dict(ref, protocol=2))['result'], stopped)
        output = self.call('output', ref)['result']
        self.assertTrue(output['terminal'])
        self.assertEqual(output['stdout']['totalBytes'] + output['stderr']['totalBytes'], 0)
        self.assertFalse((self.root / 'state' / 'jobs' / job_id / 'request.json').exists())
        self.assertTrue(self.call('ack', ref)['ok'])
        reclaimed = self.call('maintenance', {'retentionMs': {'confirmedResultMs': 0}})
        self.assertEqual(reclaimed['result']['removedJobs'], [job_id])
        self.assertEqual(self.call('task_start', dict(ref, protocol=2))['error']['code'],
                         'REQUEST_EXPIRED_OR_UNKNOWN')
        self.assertFalse((self.root / 'unexpected').exists())

    def test_cancel_prepared_marker_survives_crash_before_terminal_write(self):
        job_id = self.call('task_register', {'protocol': 2, 'cwd': str(self.root),
                                             'command': 'touch unexpected'})['result']['jobId']
        path = self.root / 'state' / 'jobs' / job_id
        # Both a legacy cancel and a crash can leave only a cancel marker.
        (path / 'cancel.json').write_text(json.dumps({'requestedAt': time.time()}))
        (path / 'request.json').write_text((path / 'registration.json').read_text())
        reply = self.call('task_start', {'protocol': 2, 'jobId': job_id})
        self.assertEqual(reply['result']['state'], 'cancelled')
        self.assertFalse((path / 'launcher.log').exists())

    def test_cancel_prepared_rechecks_state_under_the_start_lock(self):
        sys.path.insert(0, str(HELPER.parent))
        self.addCleanup(sys.path.pop, 0)
        import agent
        job_id = self.call('task_register', {'protocol': 2, 'cwd': str(self.root),
                                             'command': 'true'})['result']['jobId']
        root = self.root / 'state'
        flock = agent.fcntl.flock

        def start_won(lock, mode):
            if Path(lock.name) == root / 'ledger' / 'ledger.lock':
                return flock(lock, mode)  # State publication has its own lock.
            self.assertEqual(Path(lock.name), root / 'locks' / job_id)
            self.assertEqual(mode, agent.fcntl.LOCK_EX)
            # Model task_start winning the job lock and publishing state.
            agent.atomic_json(root / 'jobs' / job_id / 'state.json',
                              {'state': 'starting', 'createdAt': time.time(), 'jobId': job_id})
            flock(lock, mode)

        with mock.patch.object(agent.fcntl, 'flock', start_won):
            result = agent.cancel(root, {'jobId': job_id})
        self.assertEqual(result['state'], 'starting')
        self.assertTrue(result['cancelRequested'])

    def test_task_start_recovers_from_a_crash_between_the_two_startup_writes(self):
        # 崩溃窗口：request.json 已写、state.json 未写。该窗口内 worker 必然
        # 从未 spawn（state.json 写在 spawn 之前），task_start 必须补写状态并
        # 启动 worker，而不是永远回报 prepared 让任务既不执行也不报错。
        registered = self.call('task_register', {'protocol': 2, 'cwd': str(self.root),
                                                 'command': 'printf once >> crash-counter'})
        self.assertTrue(registered['ok'], registered)
        job_id = registered['result']['jobId']
        job = self.root / 'state' / 'jobs' / job_id
        registration = json.loads((job / 'registration.json').read_text())
        request = {'jobId': job_id, 'command': registration['command'], 'cwd': registration['cwd'],
                   'env': registration['env'], 'executionTimeoutMs': registration['executionTimeoutMs'],
                   'maxOutputBytes': registration['maxOutputBytes']}
        (job / 'request.json').write_text(json.dumps(request))
        started = self.call('task_start', {'protocol': 2, 'jobId': job_id})
        self.assertTrue(started['ok'], started)
        ended = self.wait_exit(job_id)
        self.assertEqual(ended['exitCode'], 0)
        self.assertEqual((self.root / 'crash-counter').read_text(), 'once')

    def test_protocol_handshake_blocks_activation_until_legacy_tasks_drain(self):
        # Before activation the legacy entry still works (upgrade window).
        started = self.call('start', {'jobId': 'legacy-running', 'cwd': str(self.root), 'command': 'sleep 30'})
        self.assertTrue(started['ok'], started)
        blocked = self.call('handshake', {'protocol': 2})
        self.assertFalse(blocked['ok'])
        self.assertEqual(blocked['error']['code'], 'LEGACY_TASKS_PENDING')
        rejected = self.call('task_register', {'protocol': 2, 'cwd': str(self.root), 'command': 'printf y'})
        self.assertFalse(rejected['ok'])
        self.assertEqual(rejected['error']['code'], 'LEGACY_TASKS_PENDING')
        # Drain the legacy task without killing it silently: cancel and observe.
        self.assertTrue(self.call('cancel', {'jobId': 'legacy-running'})['ok'])
        deadline = time.monotonic() + 5
        state = None
        while time.monotonic() < deadline:
            state = self.call('status', {'jobId': 'legacy-running'})['result']
            if state['state'] == 'cancelled':
                break
            time.sleep(0.025)
        self.assertEqual(state['state'], 'cancelled')
        active = self.call('handshake', {'protocol': 2})
        self.assertTrue(active['ok'], active)
        self.assertEqual(active['result']['status'], 'active')
        repeated = self.call('handshake', {'protocol': 2})
        self.assertTrue(repeated['ok'], repeated)
        self.assertEqual(repeated['result']['status'], 'active')
        # Observed legacy tasks stay queryable and their replay entry stays idempotent.
        replay = self.call('start', {'jobId': 'legacy-running', 'cwd': str(self.root), 'command': 'sleep 30'})
        self.assertTrue(replay['ok'], replay)
        self.assertEqual(replay['result']['state'], 'cancelled')
        fresh = self.call('start', {'jobId': 'legacy-after', 'cwd': str(self.root), 'command': 'printf z'})
        self.assertFalse(fresh['ok'])
        self.assertEqual(fresh['error']['code'], 'PROTOCOL_UPGRADE_REQUIRED')

    def test_deleted_task_records_reject_old_ids_and_new_ids_differ(self):
        registered = self.call('task_register', {'protocol': 2, 'cwd': str(self.root), 'command': 'printf done'})
        self.assertTrue(registered['ok'], registered)
        job_id = registered['result']['jobId']
        self.assertTrue(self.call('task_start', {'protocol': 2, 'jobId': job_id})['ok'])
        self.wait_exit(job_id)
        shutil.rmtree(str(self.root / 'state' / 'jobs' / job_id))
        restart = self.call('task_start', {'protocol': 2, 'jobId': job_id})
        self.assertFalse(restart['ok'])
        self.assertEqual(restart['error']['code'], 'REQUEST_EXPIRED_OR_UNKNOWN')
        recreated = self.call('start', {'jobId': job_id, 'cwd': str(self.root), 'command': 'printf done'})
        self.assertFalse(recreated['ok'])
        self.assertEqual(recreated['error']['code'], 'PROTOCOL_UPGRADE_REQUIRED')
        fresh = self.call('task_register', {'protocol': 2, 'cwd': str(self.root), 'command': 'printf done'})
        self.assertTrue(fresh['ok'], fresh)
        self.assertNotEqual(fresh['result']['jobId'], job_id)

    def test_v2_actions_require_explicit_protocol_and_registration_reports_prepared(self):
        missing = self.call('task_register', {'cwd': str(self.root), 'command': 'printf x'})
        self.assertFalse(missing['ok'])
        self.assertEqual(missing['error']['code'], 'INVALID_PROTOCOL')
        unversioned = self.call('task_start', {'jobId': 'anything'})
        self.assertFalse(unversioned['ok'])
        self.assertEqual(unversioned['error']['code'], 'INVALID_PROTOCOL')
        registered = self.call('task_register', {'protocol': 2, 'cwd': str(self.root), 'command': 'printf x'})
        self.assertTrue(registered['ok'], registered)
        observed = self.call('status', {'jobId': registered['result']['jobId']})
        self.assertTrue(observed['ok'], observed)
        self.assertEqual(observed['result']['state'], 'prepared')


if __name__ == '__main__':
    unittest.main(verbosity=2)
