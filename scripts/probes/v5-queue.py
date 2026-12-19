"""Reproduce V5-02 on Windows using a fresh CLI home and a loopback model."""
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
from uuid import UUID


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
            assert self.server.release.wait(20)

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
        self.end_headers()
        self.wfile.write(body)


class Client:
    """Original stdio owner. This control is not available to the wait service."""

    def __init__(self, proc):
        self.proc = proc
        self.messages = queue.Queue()
        self.seq = 0

        def read():
            for line in proc.stdout:
                self.messages.put(json.loads(line))
            self.messages.put(None)

        threading.Thread(target=read, daemon=True).start()
        self.call("initialize", clientInfo=dict(name="probe", version="1.0"),
                  capabilities=dict(experimentalApi=True))
        self.send(dict(method="initialized", params={}))

    def send(self, msg):
        self.proc.stdin.write((json.dumps(msg) + "\n").encode())
        self.proc.stdin.flush()

    def next(self):
        msg = self.messages.get(timeout=20)
        assert msg is not None, "App Server disconnected"
        return msg

    def call(self, method, **params):
        self.seq += 1
        self.send(dict(method=method, id=self.seq, params=params))
        while True:
            msg = self.next()
            if msg.get("id") == self.seq and "method" not in msg:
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


def observe(hooks, tid, result):
    # Only CLI and Hook data cross the observer boundary.
    match = re.fullmatch(r"Queued message ([0-9a-f-]{36}) for thread ([0-9a-f-]{36})\.",
                         result.stdout.strip())
    assert match and match[2] == tid, "Unexpected queue acknowledgement"
    mid = str(UUID(match[1]))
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
    command, log = configure_hooks(root, home)
    provider = ('model_providers.localtest={name="Local probe",base_url="http://127.0.0.1:%d/v1",'
                'wire_api="responses",request_max_retries=0,stream_max_retries=0}' % httpd.server_port)
    args = [cli, "app-server", "--stdio", "-c", "check_for_update_on_startup=false",
            "-c", "analytics.enabled=false", "-c", 'model="gpt-5.4"',
            "-c", 'model_provider="localtest"', "-c", provider]
    with sp.Popen(args, cwd=root, env=env, stdin=sp.PIPE, stdout=sp.PIPE, stderr=sp.DEVNULL) as proc:
        try:
            client = Client(proc)
            trust_hooks(client, workspace, home, command)
            tid = client.call("thread/start", cwd=str(workspace), ephemeral=False,
                              approvalPolicy="never", sandbox="read-only")["thread"]["id"]
            assert str(UUID(tid)) == tid
            first = client.call("turn/start", threadId=tid, input=[dict(type="text", text=PROMPT)])["turn"]["id"]
            assert httpd.started.wait(8)
            active = client.call("thread/read", threadId=tid, includeTurns=False)["thread"]["status"]["type"]
            result = sp.run([cli, "queue", "--thread", tid, "--message", PROMPT],
                            cwd=workspace, env=env, capture_output=True, text=True, timeout=12)
            assert result.returncode == 0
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
            proc.stdin.close()
            try:
                proc.wait(timeout=2)
            except sp.TimeoutExpired:
                proc.terminate()


if __name__ == "__main__":
    if not __debug__ or sys.argv[1:] != ["queue-hook"]:
        raise SystemExit("python -I -B scripts/probes/v5-queue.py queue-hook (do not use -O)")
    with tempfile.TemporaryDirectory(prefix="v5q-") as td, \
            http.server.ThreadingHTTPServer(("127.0.0.1", 0), Model) as server:
        server.started, server.release = threading.Event(), threading.Event()
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            run(Path(td).resolve(), server)
        finally:
            server.shutdown()
