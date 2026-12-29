#!/usr/bin/env python3
"""SSH remote helper. Python 3.6 standard library only; no network listener."""
import argparse
import base64
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import select
import selectors
import signal
import subprocess
import sys
import time
import uuid
sys.dont_write_bytecode = True
from common import AgentError, read_json
import ledger


def atomic_json(path, value):
    """Agent-owned records are under jobs/<id>, except the protocol marker."""
    root = path.parent if path.name == 'protocol.json' else path.parents[2]
    ledger.state_json(root, path, value)


PROTOCOL = 'SSH_MCP_V1 '
PROTOCOL_VERSION = 2
DEFAULT_INLINE_WAIT_MS = 10000
MAX_INLINE_WAIT_MS = 20000
TERMINAL = frozenset(('exited', 'cancelled', 'interrupted'))
# Query actions that also trigger a throttled lazy reclamation round (#16).
# Single definition lives in reclaim.py; importing keeps the copies from
# drifting apart when an action is added or renamed.
from reclaim import LAZY_ACTIONS


def process_identity(pid):
    try:
        fields = Path('/proc/{}/stat'.format(pid)).read_text().rsplit(')', 1)[1].split()
        if fields[0] in ('Z', 'X'):
            return None
        return Path('/proc/sys/kernel/random/boot_id').read_text().strip() + ':' + fields[19]
    except (OSError, ValueError, IndexError):
        return None


def job_path(root, job_id):
    if not isinstance(job_id, str) or not re.fullmatch(r'[A-Za-z0-9_-]{1,80}', job_id):
        raise AgentError('INVALID_JOB_ID', 'Invalid task identifier')
    path = root / 'jobs' / job_id
    if path.is_symlink():
        raise AgentError('INVALID_STATE_PATH', 'Task directory must not be a symlink')
    return path


def describe(root, job_id):
    path = job_path(root, job_id)
    if not (path / 'state.json').is_file():
        # A durable registration without a startup record is an observable,
        # not-yet-executed task. It must not be reported as missing.
        if (path / 'registration.json').is_file():
            registration = read_json(path / 'registration.json')
            return {'schemaVersion': 1, 'jobId': job_id, 'state': 'prepared',
                    'registeredAt': registration.get('registeredAt'),
                    'cancelRequested': (path / 'cancel.json').exists()}
        raise AgentError('JOB_NOT_FOUND', 'Task record not found')
    state = read_json(path / 'state.json')
    if state['state'] == 'starting' and time.time() - state['createdAt'] > 30:
        state = dict(state, state='unknown', reason='START_STATE_UNKNOWN')
    if state['state'] == 'running' and process_identity(state['workerPid']) != state['workerIdentity']:
        state = dict(state, state='unknown', reason='WORKER_UNAVAILABLE')
    state['cancelRequested'] = (path / 'cancel.json').exists()
    return state


def request_digest(normalized):
    return hashlib.sha256(json.dumps(normalized, sort_keys=True).encode('utf8')).hexdigest()


def validate_task_request(request):
    """Validate the common task parameters; return the normalized request body."""
    command = request.get('command')
    cwd = request.get('cwd')
    environment = request.get('env', {})
    if not isinstance(command, str) or not command or '\0' in command:
        raise AgentError('INVALID_COMMAND', 'Command must be nonempty text without NUL')
    if not isinstance(cwd, str) or not os.path.isabs(cwd) or '\0' in cwd:
        raise AgentError('INVALID_CWD', 'Working directory must be an absolute directory')
    if not isinstance(environment, dict) or any(
            not isinstance(key, str) or not re.fullmatch(r'[A-Za-z_][A-Za-z0-9_]*', key)
            or not isinstance(value, str) or '\0' in value for key, value in environment.items()):
        raise AgentError('INVALID_ENV', 'Environment must contain valid variable names and string values')
    timeout_ms = request.get('executionTimeoutMs')
    if timeout_ms is not None and (not isinstance(timeout_ms, int) or isinstance(timeout_ms, bool) or not 1 <= timeout_ms <= 9007199254740991):
        raise AgentError('INVALID_TIMEOUT', 'executionTimeoutMs must be a positive safe integer')
    output_limit = request.get('maxOutputBytes', 256 * 1024 * 1024)
    if not isinstance(output_limit, int) or isinstance(output_limit, bool) or not 1 <= output_limit <= 9007199254740991:
        raise AgentError('INVALID_LIMIT', 'maxOutputBytes must be a positive safe integer')
    return {'command': command, 'cwd': cwd, 'env': environment,
            'executionTimeoutMs': timeout_ms, 'maxOutputBytes': output_limit}


def require_protocol(request):
    if request.get('protocol') != PROTOCOL_VERSION:
        raise AgentError('INVALID_PROTOCOL', 'This action requires protocol version 2')


def read_protocol_state(root):
    """Return the persisted activation record, or None before activation.

    An unreadable activation record must never re-open the legacy creation
    entry, so corruption is raised instead of ignored."""
    path = root / 'protocol.json'
    if not path.is_file():
        return None
    try:
        state = read_json(path)
    except ValueError:
        raise AgentError('PROTOCOL_STATE_UNKNOWN', 'Protocol activation record is unreadable; resolve it before starting new tasks')
    if not isinstance(state, dict) or state.get('protocol') != PROTOCOL_VERSION:
        raise AgentError('PROTOCOL_STATE_UNKNOWN', 'Protocol activation record is invalid; resolve it before starting new tasks')
    return state


def legacy_pending_jobs(root):
    """Legacy (v1) task directories that have not reached a terminal state.

    A record that only LOOKS unfinished but whose worker is already gone
    (describe: unknown) cannot write anything anymore and must not block the
    protocol switch forever -- it stays observable and is reclaimed by the
    maintenance rounds once the protocol is active (issue #20). Live legacy
    tasks still block the switch: never kill them silently, and never let
    both protocols accept new writes at once."""
    jobs = root / 'jobs'
    pending = []
    if not jobs.exists():
        return pending
    for candidate in sorted(jobs.iterdir()):
        if candidate.is_symlink() or not candidate.is_dir():
            continue
        path = job_path(root, candidate.name)
        if (path / 'registration.json').is_file():
            continue
        try:
            state = read_json(path / 'state.json')
            finished = isinstance(state, dict) and state.get('state') in TERMINAL
        except (OSError, ValueError):
            finished = False
        if finished:
            continue
        try:
            # The live/dead verdict comes from the same observation the status
            # entry uses, so a switch can never be blocked by a dead record.
            observed = describe(root, candidate.name)
        except AgentError:
            observed = {}
        if observed.get('state') == 'unknown':
            continue
        pending.append(candidate.name)
    return pending


def ensure_protocol_active(root):
    """Idempotently activate the v2 register-then-execute protocol.

    Activation is refused while legacy tasks are still running: never kill
    them silently, and never let both protocols accept new writes at once."""
    state = read_protocol_state(root)
    if state is not None:
        return state
    locks = root / 'locks'
    locks.mkdir(mode=0o700, exist_ok=True)
    with (locks / 'protocol').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        state = read_protocol_state(root)
        if state is not None:
            return state
        pending = legacy_pending_jobs(root)
        if pending:
            raise AgentError('LEGACY_TASKS_PENDING',
                             'Legacy tasks are still running: {}'.format(', '.join(pending[:5])))
        state = {'schemaVersion': 1, 'protocol': PROTOCOL_VERSION, 'activatedAt': time.time()}
        atomic_json(root / 'protocol.json', state)
        return state


def handshake(root, request):
    require_protocol(request)
    state = ensure_protocol_active(root)
    return {'protocol': state['protocol'], 'status': 'active', 'activatedAt': state['activatedAt']}


def task_register(root, request, assignment_id=None):
    require_protocol(request)
    normalized = validate_task_request(request)
    ensure_protocol_active(root)
    job_id = str(uuid.uuid4())
    path = job_path(root, job_id)
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    try:
        path.mkdir(mode=0o700)
    except FileExistsError:
        raise AgentError('REQUEST_CONFLICT', 'Task identifier was already assigned')
    if assignment_id is not None:
        # Only the final reply confirms persistence. No command or recovery
        # observer is authorized by this provisional identifier.
        emit({'id': assignment_id, 'assigned': job_id})
        sys.stdout.flush()
    registration = dict(normalized, jobId=job_id, schemaVersion=1, requestHash=request_digest(normalized),
                        registeredAt=time.time())
    atomic_json(path / 'registration.json', registration)
    return {'jobId': job_id, 'state': 'prepared', 'registeredAt': registration['registeredAt']}


def _cancel_prepared_locked(root, path, job_id):
    # task_start writes state.json before spawning. A request.json alone
    # can be the result of a crash and does not mean a worker was launched.
    if (path / 'state.json').exists() or (path / 'worker.claim').exists():
        raise AgentError('START_STATE_UNKNOWN', 'Cannot prove this task never started')
    registration = read_json(path / 'registration.json')
    state = {'schemaVersion': 1, 'jobId': job_id, 'state': 'cancelled',
             'reason': 'CANCELLED_BEFORE_START', 'createdAt': registration['registeredAt'],
             'completedAt': time.time(), 'requestHash': registration['requestHash']}
    atomic_json(path / 'state.json', state)
    return describe(root, job_id)


def fork_worker(root, job_id, log):
    """Only the single-threaded SSH task channel takes this path."""
    done, notify = os.pipe()
    try:
        pid = os.fork()
    except BaseException:
        os.close(done)
        os.close(notify)
        raise
    if pid:
        os.close(notify)
        return os.fdopen(done, 'rb')
    try:
        signal.signal(signal.SIGCHLD, signal.SIG_DFL)
        os.setsid()
        with open(os.devnull, 'rb') as empty:
            os.dup2(empty.fileno(), 0)
        os.dup2(log.fileno(), 1)
        os.dup2(log.fileno(), 2)
        # Do not inherit SSH, the job lock, or other references to the
        # controller. The close-on-exec pipe signals exit without polling.
        for entry in os.listdir('/proc/self/fd'):
            fd = int(entry)
            if fd > 2 and fd != notify:
                try:
                    os.close(fd)
                except OSError:
                    pass  # /proc's directory descriptor has already closed.
        worker(root, job_id, channel=True)
        os._exit(0)
    except BaseException:
        os._exit(1)


def task_start(root, request, channel=False, launch_id=None):
    require_protocol(request)
    job_id = request.get('jobId')
    path = job_path(root, job_id)
    locks = root / 'locks'
    locks.mkdir(mode=0o700, exist_ok=True)
    with (locks / job_id).open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if not (path / 'registration.json').is_file():
            # Unknown or removed identifiers never fall back to creation.
            raise AgentError('REQUEST_EXPIRED_OR_UNKNOWN',
                             'No registration for this task identifier; register it explicitly first')
        # A prior cancel (including a crash after writing its marker) wins
        # over both normal launch and the request-only crash recovery below.
        if (path / 'cancel.json').exists() and not (path / 'state.json').is_file():
            return _cancel_prepared_locked(root, path, job_id)
        if (path / 'request.json').is_file():
            # At most one execution per registration, including lost responses.
            if not (path / 'state.json').is_file():
                # Crash between the two writes: request.json was persisted but
                # state.json was not, so the worker was never spawned (the
                # state write precedes the spawn). Finish the startup here
                # instead of reporting prepared forever.
                registration = read_json(path / 'registration.json')
                state = {'schemaVersion': 1, 'jobId': job_id, 'state': 'starting', 'createdAt': time.time(),
                         'requestHash': registration['requestHash']}
                atomic_json(path / 'state.json', state)
                with (path / 'launcher.log').open('ab') as log:
                    if channel:
                        # The channel ignores SIGCHLD; fork_worker resets it
                        # before starting bash, including on crash recovery.
                        fork_worker(root, job_id, log).close()
                    else:
                        subprocess.Popen([sys.executable, os.path.abspath(__file__), '--root', str(root), '_worker', '--job-id', job_id],
                                         stdin=subprocess.DEVNULL, stdout=log, stderr=log, start_new_session=True, close_fds=True)
            return describe(root, job_id)
        if (path / 'state.json').is_file():
            state = describe(root, job_id)
            if (state.get('jobId') == job_id and state['state'] == 'cancelled'
                    and state.get('reason') == 'CANCELLED_BEFORE_START'):
                return state
            raise AgentError('START_STATE_UNKNOWN', 'Existing task has an incomplete startup record; do not rerun')
        registration = read_json(path / 'registration.json')
        if not os.path.isdir(registration['cwd']):
            raise AgentError('INVALID_CWD', 'Working directory must exist when starting a new task')
        # An optional result page never changes the immutable registration
        # or the command's execution timeout. Reject invalid budgets before
        # committing request.json, which can authorize crash recovery.
        wait_ms = request.get('inlineWaitMs', DEFAULT_INLINE_WAIT_MS) if request.get('quick') is True else 0
        if type(wait_ms) is not int or not 0 <= wait_ms <= MAX_INLINE_WAIT_MS:
            raise AgentError('INVALID_TIMEOUT', 'Invalid inlineWaitMs')
        normalized = {'jobId': job_id, 'command': registration['command'], 'cwd': registration['cwd'],
                      'env': registration['env'], 'executionTimeoutMs': registration['executionTimeoutMs'],
                      'maxOutputBytes': registration['maxOutputBytes']}
        if channel and registration.get('jobId') == job_id:
            # The registration already contains the immutable request bytes.
            # The following durable state commit also syncs this directory
            # entry before a worker can exist. Preserve the copy on non-link FS.
            try:
                with ledger.state_change(root, path / 'request.json'):
                    os.link(str(path / 'registration.json'), str(path / 'request.json'))
            except FileExistsError:
                raise
            except OSError:
                atomic_json(path / 'request.json', normalized)
        else:
            atomic_json(path / 'request.json', normalized)
        state = {'schemaVersion': 1, 'jobId': job_id, 'state': 'starting', 'createdAt': time.time(),
                 'requestHash': registration['requestHash']}
        atomic_json(path / 'state.json', state)
        quick = wait_ms > 0
        with (path / 'launcher.log').open('ab') as log:
            if channel:
                done = fork_worker(root, job_id, log)
            else:
                child = subprocess.Popen([sys.executable, os.path.abspath(__file__), '--root', str(root), '_worker', '--job-id', job_id],
                                         stdin=subprocess.PIPE if quick else subprocess.DEVNULL,
                                         stdout=log, stderr=log, start_new_session=True, close_fds=True)
                done = child.stdin
        launched = describe(root, job_id)

    # Optional early receipt on the framed channel only. No replay, rejection
    # or cancellation path above may announce a new launch.
    if channel and launch_id is not None:
        emit({'id': launch_id, 'launched': job_id})
        sys.stdout.flush()

    # Wait only for our own newly spawned worker, outside the launch lock.
    # This budget never changes the execution timeout or the detached session.
    if quick:
        try:
            # Closing either end signals POLLHUP or POLLERR. No timed
            # waitpid backoff. Bash always sees /dev/null as stdin.
            with done:
                closed = select.poll()
                closed.register(done, 0)
                if not closed.poll(wait_ms):
                    return launched
            if not channel:
                child.poll()
            state = describe(root, job_id)
            if state['state'] == 'exited':
                return dict(state, output=output(root, {'jobId': job_id, 'maxBytes': 4096}))
        except (OSError, ValueError, AgentError):
            # A missing optional page must not turn a confirmed launch into a retry.
            pass
    return launched


def start(root, request):
    """Legacy entry: replay observations for existing tasks only.

    Before the v2 protocol is activated this can still create tasks (upgrade
    window); afterwards creation is refused so no client can bypass
    registration."""
    job_id = request.get('jobId')
    path = job_path(root, job_id)
    normalized = dict(validate_task_request(request), jobId=job_id)
    digest = request_digest(normalized)
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    locks = root / 'locks'
    locks.mkdir(mode=0o700, exist_ok=True)
    with (locks / job_id).open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if path.exists():
            if not (path / 'request.json').is_file():
                raise AgentError('START_STATE_UNKNOWN', 'Existing task has an incomplete startup record; do not rerun')
            saved = read_json(path / 'request.json')
            if (path / 'registration.json').exists() and (path / 'request.json').samefile(path / 'registration.json'):
                saved = {key: saved[key] for key in normalized}
            if saved != normalized:
                raise AgentError('REQUEST_CONFLICT', 'Task identifier was already used with different parameters')
            return describe(root, job_id)
        # Serialize the creation check with activation so both protocols can
        # never accept new writes at once. Lock order: job lock, then protocol lock.
        with (locks / 'protocol').open('a') as protocol_lock:
            fcntl.flock(protocol_lock, fcntl.LOCK_EX)
            if read_protocol_state(root) is not None:
                raise AgentError('PROTOCOL_UPGRADE_REQUIRED',
                                 'The register-then-execute protocol is active; create tasks through task_register')
            if not os.path.isdir(normalized['cwd']):
                raise AgentError('INVALID_CWD', 'Working directory must exist when starting a new task')
            path.mkdir(mode=0o700)
            atomic_json(path / 'request.json', normalized)
            state = {'schemaVersion': 1, 'jobId': job_id, 'state': 'starting', 'createdAt': time.time(), 'requestHash': digest}
            atomic_json(path / 'state.json', state)
            with (path / 'launcher.log').open('ab') as log:
                subprocess.Popen([sys.executable, os.path.abspath(__file__), '--root', str(root), '_worker', '--job-id', job_id],
                                 stdin=subprocess.DEVNULL, stdout=log, stderr=log, start_new_session=True, close_fds=True)
        return describe(root, job_id)


def publish_running(path, state):
    """One worker-local writer. No thread lives in the channel that forks."""
    from threading import Thread
    failure = []

    def publish():
        try:
            atomic_json(path, state)
        except Exception as error:
            failure.append(error)

    writer = Thread(target=publish)
    try:
        writer.start()
    except RuntimeError:  # A tight per-user process limit: stay synchronous.
        atomic_json(path, state)
        return None

    def finish():
        writer.join()
        if failure:
            raise failure[0]

    return finish


def worker(root, job_id, channel=False):
    path = job_path(root, job_id)
    # Never run a second worker for the same task, including after a crash.
    with ledger.state_change(root, path / 'worker.claim'), (path / 'worker.claim').open('x') as claim:
        claim.write(str(os.getpid()))
    request = read_json(path / 'request.json')
    state = read_json(path / 'state.json')
    state.update(state='running', startedAt=time.time(), workerPid=os.getpid(), workerIdentity=process_identity(os.getpid()))
    # Channel launches have a durable starting record and exclusive claim.
    # Publish running once, with both identities, instead of syncing a
    # worker-only snapshot immediately followed by the shell PID.
    if not channel:
        atomic_json(path / 'state.json', state)
    process = None
    try:
        with (path / 'stdout').open('wb', buffering=0) as stdout, (path / 'stderr').open('wb', buffering=0) as stderr:
            process = subprocess.Popen(['/bin/bash', '-c', request['command']], cwd=request['cwd'],
                                       env=dict(os.environ, **request['env']), stdin=subprocess.DEVNULL,
                                       stdout=subprocess.PIPE, stderr=subprocess.PIPE, start_new_session=True, close_fds=True)
            state.update(pid=process.pid, processIdentity=process_identity(process.pid))
            finish = None
            if channel:
                finish = publish_running(path / 'state.json', dict(state))
            else:
                atomic_json(path / 'state.json', state)
            try:
                code, reason, truncated = collect_process(root, process, path, request, stdout, stderr, finish)
            finally:
                if finish:
                    finish()  # including empty logs and collector errors
        state.update(state='cancelled' if reason == 'CANCELLED' else 'exited', exitCode=code,
                     completedAt=time.time(), outputTruncated=truncated)
        if reason:
            state['reason'] = reason
    except Exception as error:
        if process is not None and process.returncode is None:
            try:
                os.killpg(process.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            process.wait()
        state.update(state='interrupted', reason='EXECUTION_ERROR', error=str(error), completedAt=time.time())
    atomic_json(path / 'state.json', state)


def log_allowance(root, first_chunk_bytes, job_id, written, before_scan=None):
    # Drain the pipes even on accounting failure, but never issue credit
    # without a durable grant. Cancellation and timeout remain observable.
    try:
        return ledger.log_allowance(root, 0 < first_chunk_bytes <= ledger.SHORT_LOG_BYTES,
                                    job_id, written, before_scan=before_scan)
    except (AgentError, OSError, ValueError):
        return 0


def collect_process(root, process, path, request, stdout, stderr, finish_running=None):
    selector = selectors.DefaultSelector()
    selector.register(process.stdout, selectors.EVENT_READ, stdout)
    selector.register(process.stderr, selectors.EVENT_READ, stderr)
    reason = None
    stopped_at = None
    finished_at = None
    killed = False
    truncated = False
    written = 0
    quota_blocked = False
    next_quota_check = 0
    deadline = time.monotonic() + request['executionTimeoutMs'] / 1000.0 if request['executionTimeoutMs'] else None
    try:
        while True:
            now = time.monotonic()
            # Observe without reaping. The retained child (even a zombie) anchors
            # the process-group ID until cancellation of descendants is finished.
            exited = os.waitid(os.P_PID, process.pid, os.WEXITED | os.WNOHANG | os.WNOWAIT) is not None
            if not exited:
                if reason is None and (path / 'cancel.json').exists():
                    reason = 'CANCELLED'
                if reason is None and deadline and now >= deadline:
                    reason = 'EXECUTION_TIMEOUT'
            elif finished_at is None:
                finished_at = now
            try:
                # Log storage exhaustion never suppresses cancellation or the
                # execution deadline. Keep it separate from termination causes.
                if reason and stopped_at is None:
                    os.killpg(process.pid, signal.SIGTERM)
                    stopped_at = now
                elif stopped_at is not None and now - stopped_at >= 1 and not killed:
                    os.killpg(process.pid, signal.SIGKILL)
                    killed = True
            except ProcessLookupError:
                stopped_at = stopped_at or now
                killed = True
            cancelling = stopped_at is not None and not killed
            if exited and not selector.get_map() and not cancelling:
                break
            if finished_at is not None and now - finished_at >= 1 and selector.get_map() and not cancelling:
                # A descendant may retain a pipe after the main command has exited.
                truncated = True
                break
            events = selector.select(0.05)
            if not events and finish_running:
                finish_running()
                finish_running = None
            for key, _ in events:
                data = os.read(key.fileobj.fileno(), 65536)
                if not data:
                    selector.unregister(key.fileobj)
                    continue
                offset = 0
                while offset < len(data) and not quota_blocked:
                    if written >= request['maxOutputBytes']:
                        truncated = True
                        reason = reason or 'OUTPUT_LIMIT'
                        break
                    if written >= next_quota_check:
                        # Count already accepted buffered bytes on an exact scan.
                        if written:
                            stdout.flush()
                            stderr.flush()
                        grant = log_allowance(root, len(data) if not written else 0, path.name, written, finish_running)
                        # Permit the independent ledger sync to overlap the
                        # running snapshot. Both must commit before log bytes.
                        if finish_running:
                            finish_running()
                            finish_running = None
                        if not grant:
                            quota_blocked = True
                            truncated = True
                            break
                        next_quota_check = written + grant
                    size = min(len(data) - offset, next_quota_check - written,
                               request['maxOutputBytes'] - written)
                    key.data.write(data[offset:offset + size])
                    offset += size
                    written += size
        return process.wait(), reason or ('STORAGE_LIMIT' if quota_blocked else None), truncated
    finally:
        selector.close()
        process.stdout.close()
        process.stderr.close()


def task_logs(root, request):
    state = describe(root, request.get('jobId'))
    path = job_path(root, request['jobId'])
    if (path / 'purged.json').exists():
        raise AgentError('LOGS_PURGED', 'Acknowledged logs were explicitly cleaned; the task outcome and deduplication record remain')
    return state, path


def wait_snapshot(root, request):
    """Short MCP observations need byte cursors, not log contents."""
    state, path = task_logs(root, request)
    result = {'task': state}
    for name in ('stdout', 'stderr'):
        try:
            result[name + 'Offset'] = (path / name).stat().st_size
        except FileNotFoundError:
            result[name + 'Offset'] = 0
    return result


def output(root, request):
    state, path = task_logs(root, request)
    limit = request.get('maxBytes', 65536)
    if not isinstance(limit, int) or isinstance(limit, bool) or not 1 <= limit <= 1048576:
        raise AgentError('INVALID_LIMIT', 'maxBytes must be between 1 and 1048576')
    result = {'jobId': request['jobId'], 'state': state['state'], 'terminal': state['state'] in TERMINAL}
    if request.get('includeOutcome') is True:
        if state.get('jobId') != request['jobId']:
            raise AgentError('TASK_SCOPE_MISMATCH', 'Remote task identity mismatch')
        # Same observation as the page, without exposing the full worker record.
        for key in ('exitCode', 'reason', 'error', 'outputTruncated', 'cancelRequested'):
            if key in state:
                result[key] = state[key]
    for name in ('stdout', 'stderr'):
        offset = request.get(name + 'Offset', 0)
        if not isinstance(offset, int) or isinstance(offset, bool) or offset < 0:
            raise AgentError('INVALID_OFFSET', 'Output offsets must be nonnegative integers')
        target = path / name
        size = target.stat().st_size if target.exists() else 0
        if request.get('tail', False):
            offset = max(0, size - limit)
        if offset > size:
            raise AgentError('INVALID_OFFSET', 'Output offset is beyond current log size')
        data = b''
        if target.exists():
            with target.open('rb') as stream:
                stream.seek(offset)
                data = stream.read(min(limit, size - offset))
        result[name] = {'data': base64.b64encode(data).decode('ascii'), 'startOffset': offset, 'nextOffset': offset + len(data),
                        'hasMore': offset + len(data) < size, 'totalBytes': size}
    return result


def cancel(root, request):
    job_id = request.get('jobId')
    path = job_path(root, job_id)
    if not path.is_dir():
        raise AgentError('JOB_NOT_FOUND', 'Task record not found')
    locks = root / 'locks'
    locks.mkdir(mode=0o700, exist_ok=True)
    with (locks / job_id).open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        state = describe(root, job_id)
        if state['state'] in TERMINAL:
            return state
        if state['state'] == 'unknown':
            raise AgentError('WORKER_UNAVAILABLE', 'Cannot confirm task control; do not signal an unverified PID')
        atomic_json(path / 'cancel.json', {'requestedAt': time.time()})
        if state['state'] == 'prepared':
            return _cancel_prepared_locked(root, path, job_id)
        return describe(root, job_id)


def _job_lock(root, job_id):
    job_path(root, job_id)  # Validate the name before joining it to locks.
    locks = root / 'locks'
    locks.mkdir(mode=0o700, exist_ok=True)
    return (locks / job_id).open('a')


def acknowledge_task(root, job_id):
    with _job_lock(root, job_id) as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        state = describe(root, job_id)
        if state.get('jobId') != job_id:
            raise AgentError('TASK_SCOPE_MISMATCH', 'Remote task identity mismatch')
        if state['state'] not in TERMINAL:
            raise AgentError('TASK_NOT_FINISHED', 'Only a terminal result can be acknowledged')
        path = job_path(root, job_id)
        if not (path / 'ack.json').exists():
            atomic_json(path / 'ack.json', {'acknowledgedAt': time.time(), 'jobId': job_id})
        return state


def acknowledge(root, request):
    task = acknowledge_task(root, request.get('jobId'))
    return {'acknowledged': True, 'jobId': task['jobId']}


def acknowledge_batch(root, request):
    ids = request.get('jobIds')
    if (not isinstance(ids, list) or not 1 <= len(ids) <= 50 or
            not all(isinstance(job, str) for job in ids) or len(set(ids)) != len(ids)):
        raise AgentError('INVALID_REQUEST', 'Expected 1-50 distinct task identifiers')

    def confirm(job_id):
        try:
            return {'jobId': job_id, 'task': acknowledge_task(root, job_id)}
        except Exception as error:
            return {'jobId': job_id, 'error': {'code': getattr(error, 'code', 'HELPER_ERROR'),
                                               'message': str(error)}}

    if len(ids) == 1:
        return [confirm(ids[0])]
    from concurrent.futures import ThreadPoolExecutor
    # Independent directories and fsyncs; map preserves the request order.
    with ThreadPoolExecutor(max_workers=4) as pool:
        return list(pool.map(confirm, ids))


def cleanup(root, request):
    days = request.get('retentionDays', 7)
    if not isinstance(days, (int, float)) or isinstance(days, bool) or not 0 <= days <= 36500:
        raise AgentError('INVALID_RETENTION', 'retentionDays must be between 0 and 36500')
    cutoff = time.time() - days * 86400
    purged = []
    jobs = root / 'jobs'
    if not jobs.exists():
        return {'purgedJobs': purged}
    for candidate in sorted(jobs.iterdir()):
        if candidate.is_symlink() or not candidate.is_dir():
            continue
        path = job_path(root, candidate.name)
        if not (path / 'ack.json').exists():
            continue
        with _job_lock(root, path.name) as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            ack = path / 'ack.json'
            if not ack.exists() or (path / 'purged.json').exists():
                continue
            if describe(root, path.name)['state'] not in TERMINAL or read_json(ack)['acknowledgedAt'] > cutoff:
                continue
            # Preserve request/state/claim as a permanent no-rerun record. Never recurse
            # over caller-selected paths or remove unacknowledged results.
            atomic_json(path / 'purged.json', {'purgedAt': time.time()})
            for name in ('stdout', 'stderr', 'launcher.log'):
                try:
                    with ledger.state_change(root, path / name):
                        (path / name).unlink()
                except FileNotFoundError:
                    pass
            purged.append(path.name)
    return {'purgedJobs': purged, 'retentionDays': days}


def read_task_frame(source):
    """One in-flight frame; bound the whole read, not just the first byte."""
    deadline = time.monotonic() + 60
    data = bytearray()
    limit = 1024 * 1024
    while len(data) < limit:
        remaining = deadline - time.monotonic()
        if remaining <= 0 or not select.select([source], [], [], remaining)[0]:
            return None
        chunk = os.read(source.fileno(), min(65536, limit - len(data)))
        if not chunk:
            return None
        data.extend(chunk)
        if b'\n' in chunk:
            if chunk.count(b'\n') != 1 or not chunk.endswith(b'\n'):
                return None
            return bytes(data)
    return None


def task_channel(root):
    """Short-lived, one request at a time on an existing SSH exec channel."""
    # Load worker libraries once while the channel is single-threaded.
    # Threads are created only in the detached worker after starting bash.
    import threading
    signal.signal(signal.SIGCHLD, signal.SIG_IGN)  # reap detached workers
    original = root.stat()
    floor = 0
    while True:
        line = read_task_frame(sys.stdin.buffer)
        if line is None:
            return
        seq, action, request = json.loads(line.decode('utf8'))
        if type(seq) is not int or seq <= floor or not isinstance(request, dict):
            return
        floor = seq
        try:
            current = root.lstat()
        except OSError:
            current = None
        if current is None or not os.path.samestat(original, current):
            emit({'id': seq, 'ok': False, 'error': {
                'code': 'INVALID_STATE_PATH', 'message': 'Task channel state root changed'}})
            sys.stdout.flush()
            return
        try:
            if action == 'task_register':
                notify = request.get('notifyAssignment') is True
                result = task_register(root, request, assignment_id=seq if notify else None)
            elif action == 'task_start' and request.get('quick') is True:
                notify = request.get('notifyLaunch') is True
                result = task_start(root, request, channel=True, launch_id=seq if notify else None)
            elif action == 'ack_batch' and len(request.get('jobIds', [])) == 1:
                result = acknowledge_batch(root, request)
            else:
                raise AgentError('UNSUPPORTED_ACTION', 'Not a task channel operation')
            reply = {'id': seq, 'ok': True, 'result': result}
        except Exception as error:
            reply = {'id': seq, 'ok': False, 'error': {
                'code': getattr(error, 'code', 'HELPER_ERROR'), 'message': str(error)}}
        emit(reply)
        sys.stdout.flush()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--root', required=True)
    parser.add_argument('action')
    parser.add_argument('--job-id')
    args = parser.parse_args()
    os.umask(0o077)
    root = Path(args.root)
    if not root.is_absolute() or str(root) == '/' or root.is_symlink():
        raise AgentError('INVALID_STATE_PATH', 'State root must be a private absolute directory')
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    if args.action == 'task_channel':
        task_channel(root)
        return
    if args.action == '_worker':
        try:
            worker(root, args.job_id)
        except Exception as error:
            # The detached exec worker's stdout is launcher.log. Account
            # even failures before a running snapshot could be written.
            with ledger.state_change(root, job_path(root, args.job_id) / 'launcher.log'):
                emit({'ok': False, 'error': {'code': getattr(error, 'code', 'HELPER_ERROR'),
                                             'message': str(error)}})
                sys.stdout.flush()
        return
    if args.action == 'transfer_block':
        # Block exchanges frame their own stdin: a JSON control line followed
        # by exactly `size` raw bytes, so the generic JSON parse never sees
        # the binary tail.
        from transfer import block_exchange
        result = block_exchange(root, sys.stdin.buffer)
        emit({'ok': True, 'result': result})
        return
    if args.action == 'transfer_fetch':
        # Download fetches invert the framing onto stdout: a JSON control
        # line, exactly `size` raw bytes, a newline, then the regular
        # envelope -- so binary blocks never ride inside base64 JSON. An
        # error keeps the envelope-only shape.
        from transfer import fetch_exchange
        control, payload, result = fetch_exchange(root, sys.stdin.buffer)
        sys.stdout.buffer.write(json.dumps(control, ensure_ascii=True, sort_keys=True).encode('utf8'))
        sys.stdout.buffer.write(b'\n')
        sys.stdout.buffer.write(payload)
        sys.stdout.buffer.write(b'\n')
        sys.stdout.buffer.flush()
        emit({'ok': True, 'result': result})
        return
    request = json.loads(sys.stdin.buffer.read().decode('utf8'))
    if not isinstance(request, dict):
        raise AgentError('INVALID_REQUEST', 'Request must be an object')
    if args.action == 'handshake':
        result = handshake(root, request)
    elif args.action == 'task_register':
        result = task_register(root, request)
    elif args.action == 'task_start':
        result = task_start(root, request)
    elif args.action == 'start':
        result = start(root, request)
    elif args.action == 'status':
        result = describe(root, request.get('jobId'))
    elif args.action == 'wait_snapshot':
        result = wait_snapshot(root, request)
    elif args.action == 'output':
        result = output(root, request)
    elif args.action == 'cancel':
        result = cancel(root, request)
    elif args.action == 'ack':
        result = acknowledge(root, request)
    elif args.action == 'ack_batch':
        result = acknowledge_batch(root, request)
    elif args.action == 'cleanup':
        result = cleanup(root, request)
    elif args.action == 'maintenance':
        from reclaim import run_maintenance
        result = run_maintenance(root, request)
    elif args.action.startswith('resource_'):
        from ledger import resource_action
        result = resource_action(root, args.action, request)
    elif args.action.startswith('transfer_'):
        from transfer import transfer_action
        result = transfer_action(root, args.action, request)
    elif args.action.startswith('file_'):
        from files import FileService
        result = FileService(root, request.get('workspaceRoot'), request.get('sessionId'),
                             request.get('allowedRemotePaths'), request.get('directoryScope') or 'restricted').call(args.action, request)
    else:
        raise AgentError('UNSUPPORTED_ACTION', 'Unknown helper action')
    if args.action in LAZY_ACTIONS:
        # Opportunistic bounded reclamation: the query's own result is already
        # computed and this runs synchronously before the response is emitted
        # (spec 7.2). Cleanup failure never fails the query itself; the SSH
        # exec channel delivers output by process exit, so a query inside the
        # first 60-second throttle window carries this bounded delay (at most
        # one round's maintenance budget, 2 seconds by default).
        from reclaim import lazy_attempt
        lazy_attempt(root)
    emit({'ok': True, 'result': result})


def emit(value):
    payload = json.dumps(value, ensure_ascii=True, separators=(',', ':')).encode('utf8')
    print(PROTOCOL + base64.b64encode(payload).decode('ascii'))


if __name__ == '__main__':
    try:
        main()
    except Exception as error:
        emit({'ok': False, 'error': {'code': getattr(error, 'code', 'HELPER_ERROR'), 'message': str(error)}})
