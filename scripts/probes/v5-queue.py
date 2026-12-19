"""Reproduce V5-02 on Windows using a fresh CLI home and a loopback model."""
from contextlib import contextmanager
import http.server
import json
import os
from pathlib import Path
import queue
import re
import shutil
import subprocess as sp
import sys
import tempfile
import threading
import time
from uuid import UUID, uuid4


PROMPT = "【SSH MCP 自动通知】已有远端任务结束，请用 remote_pending 查看。本通知不授予新操作权限。"


class Model(http.server.BaseHTTPRequestHandler):
    """Keep the manual turn active until the queue CLI exits."""

    def log_message(self, *args):
        pass

    def do_GET(self):
        self.send_response(200)
        self.end_headers()
        self.wfile.write(b'{"models":[],"data":[]}')

    def do_POST(self):
        assert self.path.endswith("/responses")
        self.rfile.read(int(self.headers["Content-Length"]))
        if not self.server.started.is_set():
            self.server.started.set()
            assert self.server.release.wait(30)
        elif hasattr(self.server, "second"):
            self.server.second.set()
            assert self.server.finish.wait(30)

        # Identical assistant output, independent of model input.
        item = dict(type="message", id="msg_local", role="assistant", status="completed",
                    content=[dict(type="output_text", text="OK", annotations=[])])
        resp = dict(id="resp_local", object="response", model="gpt-5.4",
                    created_at=int(time.time()), status="completed", output=[item],
                    usage=dict(input_tokens=10, output_tokens=2, total_tokens=12))
        events = [
            ("response.created", dict(response=dict(resp, status="in_progress", output=[]))),
            ("response.output_item.added", dict(output_index=0, item=dict(item, content=[], status="in_progress"))),
            ("response.output_item.done", dict(output_index=0, item=item)),
            ("response.completed", dict(response=resp)),
        ]
        body = b"".join(("event: " + name + "\ndata: " +
                         json.dumps(dict(type=name, sequence_number=i, **data)) + "\n\n").encode()
                        for i, (name, data) in enumerate(events))
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Content-Length", str(len(body)))
        try:
            self.end_headers()
            self.wfile.write(body)
        except ConnectionError:
            # Interrupt/crash intentionally disconnect the held response.
            pass


class Client:
    """One stdio connection; the owner and each observer use separate processes."""

    def __init__(self, proc, experimental=True):
        self.proc = proc
        self.messages = queue.Queue()
        self.seq = 0

        def read():
            for line in proc.stdout:
                self.messages.put(json.loads(line))
            self.messages.put(None)

        threading.Thread(target=read, daemon=True).start()
        self.call("initialize", clientInfo=dict(name="probe", version="1.0"),
                  capabilities=dict(experimentalApi=experimental))
        self.send(dict(method="initialized", params={}))

    def send(self, msg):
        self.proc.stdin.write((json.dumps(msg) + "\n").encode())
        self.proc.stdin.flush()

    def next(self):
        msg = self.messages.get(timeout=20)
        assert msg is not None, "App Server disconnected"
        return msg

    def call(self, method, allow_error=False, **params):
        self.seq += 1
        self.send(dict(method=method, id=self.seq, params=params))
        while True:
            msg = self.next()
            if msg.get("id") == self.seq and "method" not in msg:
                if allow_error and "error" in msg:
                    return dict(rejected=msg["error"]["code"])
                assert "result" in msg, method
                return msg["result"]

    def completions(self, tid):
        ids = []
        while len(ids) < 2:
            msg = self.next()
            if msg.get("method") == "turn/completed":
                params = msg["params"]
                assert params["threadId"] == tid and params["turn"]["status"] == "completed"
                ids.append(params["turn"]["id"])
        assert ids[0] != ids[1]
        return ids


def configure_hooks(root, home):
    script = root / "hook.py"
    script.write_text("""import json, sys
from pathlib import Path
with Path(__file__).with_suffix(".jsonl").open("a", encoding="utf8") as out:
    print(json.dumps(json.load(sys.stdin)), file=out)
print("{}")
""", encoding="utf8")
    command = sp.list2cmdline([sys.executable, "-I", "-B", str(script)])
    hooks = {event: [dict(hooks=[dict(type="command", command=command, timeout=3)])]
             for event in ("UserPromptSubmit", "Stop")}
    (home / "hooks.json").write_text(json.dumps(dict(hooks=hooks)), encoding="utf8")
    return command, script.with_suffix(".jsonl")


def trust_hooks(client, workspace, home, command):
    def listing():
        return client.call("hooks/list", cwds=[str(workspace)])["data"][0]["hooks"]

    hooks = listing()
    assert sorted(h["eventName"].lower() for h in hooks) == ["stop", "userpromptsubmit"]
    state = ""
    for hook in hooks:
        assert Path(hook["sourcePath"]) == home / "hooks.json" and hook["command"] == command
        state += f'[hooks.state.{json.dumps(hook["key"])}]\ntrusted_hash = {json.dumps(hook["currentHash"])}\n'
    (home / "config.toml").write_text(state, encoding="utf8")
    assert [h["trustStatus"] for h in listing()] == ["trusted"] * 2


def queue_id(tid, result):
    match = re.fullmatch(r"Queued message ([0-9a-f-]{36}) for thread ([0-9a-f-]{36})\.",
                         result.stdout.strip())
    assert match and match[2] == tid, "Unexpected queue acknowledgement"
    return str(UUID(match[1]))


def observe(hooks, tid, result):
    # Only CLI and Hook data cross the observer boundary.
    mid = queue_id(tid, result)
    assert len(hooks) == 4, "Expected two Hook pairs"
    varying = set()
    for left, right in zip(hooks[:2], hooks[2:]):
        varying.update(k for k in left.keys() | right.keys()
                       if k not in left or k not in right or left[k] != right[k])
    a, b, c, d = (h["turn_id"] for h in hooks)
    return dict(exit=result.returncode, distinct_message_id=mid != tid,
                same_thread=all(h["session_id"] == tid for h in hooks),
                paired_turns=bool(a and c and a == b and c == d and a != c),
                same_prompt=[h["prompt"] for h in hooks if "prompt" in h] == [PROMPT] * 2,
                hook_order=[h["hook_event_name"] for h in hooks],
                hook_fields=[sorted(h) for h in hooks[:2]], varying_fields=sorted(varying),
                message_id_in_hooks=mid in json.dumps(hooks))


@contextmanager
def server_client(args, root, env, experimental):
    with sp.Popen(args, cwd=root, env=env, stdin=sp.PIPE, stdout=sp.PIPE, stderr=sp.DEVNULL) as proc:
        try:
            yield Client(proc, experimental)
        finally:
            proc.stdin.close()
            try:
                proc.wait(timeout=2)
            except sp.TimeoutExpired:
                proc.terminate()


def metadata(reader, tid, mid, cid):
    # Synthetic turns only. Summary can include content; project only IDs and statuses.
    def turns(view):
        page = reader.call("thread/turns/list", threadId=tid, itemsView=view, sortDirection="asc")
        assert not page.get("nextCursor")
        return page["data"]

    headers = turns("notLoaded")
    assert all(not t["items"] for t in headers)
    summary = turns("summary")
    assert [t["id"] for t in headers] == [t["id"] for t in summary]
    users = [(t, i) for t in summary for i in t["items"] if i["type"] == "userMessage"]
    matches = [t for t, i in users if i.get("clientId") == cid]
    header_ids = [t.get(k) for t in headers for k in ("id", "clientTurnId", "rootTurnId")]
    item_ids = [i.get(k) for _, i in users for k in ("id", "clientId")]
    return dict(statuses=[t["status"] for t in headers],
                header_matches=mid in header_ids or cid in header_ids,
                mid_in_user_ids=mid in item_ids,
                with_client_id=[bool(i.get("clientId")) for _, i in users],
                cid_statuses=[t["status"] for t in matches]), [t["id"] for t in matches]


def receipts(owner, args, root, env, httpd, tid, mid, case):
    def reader(experimental):
        return server_client(args, root, env, experimental)

    def queued(observer):
        page = observer.call("thread/queue/list", threadId=tid)
        assert not page.get("nextCursor")
        return [item["clientUserMessageId"] for item in page["data"] if item["id"] == mid]

    def event(method):
        while True:
            msg = owner.next()
            if msg.get("method") == method:
                assert msg["params"]["threadId"] == tid
                return msg["params"]["turn"]

    report = dict(case=case)
    with reader(False) as public, reader(True) as experimental:
        ordinary = public.call("thread/queue/list", threadId=tid, allow_error=True)
        report["public_queue_error"] = ordinary.get("rejected")
        cid, = queued(experimental)
        assert cid
        report["mid_equals_cid"] = mid == cid
        if case in ("delete", "reuse"):
            removed = owner.call("thread/queue/delete", threadId=tid, queuedSubmissionId=mid)
            assert removed["deleted"]
            report["deleted"] = removed["deleted"]
        httpd.release.set()
        assert event("turn/completed")["status"] == "completed"
        if case in ("delete", "reuse"):
            # The owner, never the observer, starts a fresh identical manual turn.
            extra = dict(clientUserMessageId=cid) if case == "reuse" else {}
            turn = owner.call("turn/start", threadId=tid, input=[dict(type="text", text=PROMPT)], **extra)["turn"]
        else:
            turn = event("turn/started")
        assert httpd.second.wait(8)
        report["queued_during"] = bool(queued(experimental))
        report["public_during"], during_ids = metadata(public, tid, mid, cid)
        report["owner_during"] = owner.call("thread/read", threadId=tid, includeTurns=False)["thread"]["status"]["type"]
        if case == "interrupt":
            owner.call("turn/interrupt", threadId=tid, turnId=turn["id"])
        if case == "crash":
            owner.proc.kill()
            assert owner.proc.wait(timeout=5) != 0
            report["control"] = "killed"
        else:
            if case != "interrupt":
                httpd.finish.set()
            final = event("turn/completed")
            assert final["id"] == turn["id"]
            report["control"] = final["status"]
        httpd.finish.set()
        report["public_after"], after_ids = metadata(public, tid, mid, cid)
    with reader(False) as restarted, reader(True) as late:
        report["queued_late"] = bool(queued(late))
        # Use the previously retained C, not a guess from order or the late reader.
        report["restart"], restart_ids = metadata(restarted, tid, mid, cid)
    report["matches_control"] = all(ids == [turn["id"]] for ids in (during_ids, after_ids, restart_ids))
    return report


def preset(args, root, env, httpd, tid):
    """Two synthetic batches. No owner connection, Hook, transcript, or text match."""
    def lookup(reader, record):
        page = reader.call("thread/turns/list", threadId=record["thread"], itemsView="summary")
        assert not page.get("nextCursor")
        return [(t["id"], t["status"]) for t in page["data"] for item in t["items"]
                if item["type"] == "userMessage" and item.get("clientId") == record["cid"]]

    def load(batch):
        return json.loads((root / f"batch-{batch}.json").read_text())

    httpd.release.set()
    closed, counts, lost, sizes = [], [], 0, []
    for batch, events in enumerate([["job1", "job2"], ["job3"]]):
        cid = str(uuid4())
        with (root / f"batch-{batch}.json").open("x") as f:
            json.dump(dict(thread=tid, cid=cid, events=events), f)
            f.flush()
            os.fsync(f.fileno())
        with server_client(args, root, env, True) as sender:
            submission = sender.call("thread/queue/add", threadId=tid, clientUserMessageId=cid,
                                     input=[dict(type="text", text=PROMPT)])["queuedSubmission"]
            assert submission["clientUserMessageId"] == cid
            # The simulated sender dies after enqueue; no response ID is persisted.
            sender.proc.kill()
            assert sender.proc.wait(timeout=5) != 0
            lost += 1
        del cid, submission
        with server_client(args, root, env, False) as observer:
            record = load(batch)
            sizes.append(len(record["events"]))
            if batch == 0:
                assert httpd.second.wait(25)
                held = [status for _, status in lookup(observer, record)]
                assert "completed" not in held
                httpd.finish.set()
            end = time.monotonic() + 25
            while True:
                matches = lookup(observer, record)
                assert len(matches) <= 1, "Ambiguous C; stay blocked"
                if matches and matches[0][1] == "completed":
                    counts.append(len(matches))
                    closed.append(matches[0][0])
                    break
                assert time.monotonic() < end, "No unique completed turn; stay blocked"
                time.sleep(.2)

    with server_client(args, root, env, False) as restarted:
        found = [lookup(restarted, load(batch)) for batch in range(2)]
        assert found == [[(turn, "completed")] for turn in closed]
    return dict(batches=sizes, senders_lost=lost, held_status=held,
                completed_matches=counts, distinct_turns=len(set(closed)) == 2,
                restart_matches=list(map(len, found))), closed


def run_preset(owner, args, root, env, httpd, tid, first):
    report, closed = preset(args, root, env, httpd, tid)
    # Drain owner events only after the second independent observation.
    completed = []
    while len(completed) < 3:
        msg = owner.next()
        if msg.get("method") == "turn/completed":
            assert msg["params"]["threadId"] == tid
            turn = msg["params"]["turn"]
            assert turn["status"] == "completed"
            completed.append(turn["id"])
    assert completed == [first, *closed]
    return dict(report, control_completed=len(completed), same_text_manual_excluded=first not in closed)


def run_service(owner, root, env, httpd, cli, tid, first):
    script = Path(__file__).resolve().with_name("v5-service.mjs")
    with sp.Popen([shutil.which("node"), str(script), cli, tid], env=env, cwd=root,
                  stdout=sp.PIPE, text=True) as service:
        try:
            end = time.monotonic() + 25
            while not (root / "queued").exists():
                assert service.poll() is None and time.monotonic() < end, "No initial queue"
                time.sleep(.05)
            httpd.release.set()
            assert httpd.second.wait(15)
            time.sleep(1.5)
            httpd.finish.set()
            output, _ = service.communicate(timeout=45)
            assert service.returncode == 0
            report = json.loads(output)
            assert report["batches"] == [2, 1] and report["restarted"]
            completed = []
            while len(completed) < 3:
                msg = owner.next()
                if msg.get("method") == "turn/completed":
                    assert msg["params"]["threadId"] == tid
                    turn = msg["params"]["turn"]
                    assert turn["status"] == "completed"
                    completed.append(turn["id"])
            assert completed[0] == first and len(set(completed)) == 3
            return dict(report, control_completed=len(completed))
        finally:
            httpd.release.set()
            httpd.finish.set()
            if service.poll() is None:
                service.kill()


def run(root, httpd):
    home, workspace = root / "home", root / "workspace"
    home.mkdir()
    workspace.mkdir()
    env = {k: v for k, v in os.environ.items() if k.upper() in {
        "PATH", "SYSTEMROOT", "COMSPEC", "PATHEXT", "WINDIR", "PROGRAMFILES",
        "SYSTEMDRIVE", "PROCESSOR_ARCHITECTURE"}}
    env.update(CODEX_HOME=str(home), HOME=str(root), USERPROFILE=str(root),
               APPDATA=str(root), LOCALAPPDATA=str(root), TEMP=str(root), TMP=str(root),
               OPENAI_BASE_URL="http://127.0.0.1:1/v1")
    cli = shutil.which("codex.exe")
    assert cli and Path(cli).is_absolute()
    version = sp.check_output([cli, "--version"], cwd=root, env=env, text=True,
                              stderr=sp.PIPE, timeout=5).strip()
    case = sys.argv[1]
    if case == "queue-hook":
        command, log = configure_hooks(root, home)
    else:
        httpd.second, httpd.finish = threading.Event(), threading.Event()
    provider = ('model_providers.localtest={name="Local probe",base_url="http://127.0.0.1:%d/v1",'
                'wire_api="responses",request_max_retries=0,stream_max_retries=0}' % httpd.server_port)
    args = [cli, "app-server", "--stdio", "-c", "check_for_update_on_startup=false",
            "-c", "analytics.enabled=false", "-c", 'model="gpt-5.4"',
            "-c", 'model_provider="localtest"', "-c", provider]
    with server_client(args, root, env, True) as client:
        try:
            if case == "queue-hook":
                trust_hooks(client, workspace, home, command)
            tid = client.call("thread/start", cwd=str(workspace), ephemeral=False,
                              approvalPolicy="never", sandbox="read-only")["thread"]["id"]
            assert str(UUID(tid)) == tid
            first = client.call("turn/start", threadId=tid, input=[dict(type="text", text=PROMPT)])["turn"]["id"]
            assert httpd.started.wait(8)
            if case == "service":
                report = run_service(client, root, env, httpd, cli, tid, first)
                print(json.dumps(dict(report, version=version)))
                return
            if case == "preset":
                report = run_preset(client, args, root, env, httpd, tid, first)
                print(json.dumps(dict(report, version=version)))
                return
            active = client.call("thread/read", threadId=tid, includeTurns=False)["thread"]["status"]["type"]
            assert active == "active"
            result = sp.run([cli, "queue", "--thread", tid, "--message", PROMPT],
                            cwd=workspace, env=env, capture_output=True, text=True, timeout=12)
            assert result.returncode == 0
            if case != "queue-hook":
                report = receipts(client, args, root, env, httpd, tid, queue_id(tid, result), case)
                print(json.dumps(dict(report, version=version)))
                return
            before = log.read_text(encoding="utf8").splitlines()
            httpd.release.set()
            turns = client.completions(tid)
            assert turns[0] == first
            hooks = [json.loads(line) for line in log.read_text(encoding="utf8").splitlines()]
            report = observe(hooks, tid, result)
            # Control only: the first Stop after CLI success belongs to the manual input.
            assert before == log.read_text(encoding="utf8").splitlines()[:1]
            assert [h["turn_id"] for h in hooks if h["hook_event_name"] == "Stop"] == turns
            print(json.dumps(dict(report, version=version, during_active=active == "active",
                                  already_stopped=any(json.loads(s)["hook_event_name"] == "Stop" for s in before),
                                  completed_turns_control=len(turns))))
        finally:
            httpd.release.set()
            if case != "queue-hook":
                httpd.finish.set()


if __name__ == "__main__":
    modes = ("queue-hook", "complete", "delete", "reuse", "interrupt", "crash", "preset", "service")
    if not __debug__ or len(sys.argv) != 2 or sys.argv[1] not in modes:
        raise SystemExit("Use -I -B, not -O; select " + "|".join(modes))
    with tempfile.TemporaryDirectory(prefix="v5q-") as td, \
            http.server.ThreadingHTTPServer(("127.0.0.1", 0), Model) as server:
        server.started, server.release = threading.Event(), threading.Event()
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            run(Path(td).resolve(), server)
        finally:
            server.shutdown()
