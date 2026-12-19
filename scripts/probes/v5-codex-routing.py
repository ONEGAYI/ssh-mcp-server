"""Isolated Windows Codex App Server + synthetic Responses model, no SSH.
Run: python -I -B scripts/probes/v5-codex-routing.py
"""
import http.server
import json
import os
from pathlib import Path
import runpy
import shutil
import subprocess as sp
import sys
import tempfile
import threading
import time

probe = runpy.run_path(str(Path(__file__).with_name("v5-codex.py")))
NAME = "ssh-mcp-workspace"
TOOL = "remote_bindings"


class Model(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        self.send_response(200)
        self.end_headers()
        self.wfile.write(b'{"models":[],"data":[]}')

    def do_POST(self):
        assert self.path.endswith("/responses")
        request = self.rfile.read(int(self.headers["Content-Length"]))
        if self.server.call:
            self.server.recovered = "SSH 远端工作区恢复提示" in json.dumps(
                json.loads(request)["input"], ensure_ascii=False)
            self.server.call = False
            item = dict(type="function_call", id="fc_lab", namespace="mcp__" + NAME.replace("-", "_"), name=TOOL,
                        call_id="call_lab", arguments="{}", status="completed")
        else:
            item = dict(type="message", id="msg_lab", role="assistant", status="completed",
                        content=[dict(type="output_text", text="OK", annotations=[])])
        self.respond(item)

    def respond(self, item):
        resp = dict(id="resp_lab", object="response", model="gpt-5.4",
                    created_at=int(time.time()), status="completed", output=[item],
                    usage=dict(input_tokens=10, output_tokens=2, total_tokens=12))
        events = [
            ("response.created", dict(response=dict(resp, status="in_progress", output=[]))),
            ("response.output_item.added", dict(output_index=0, item=dict(item, status="in_progress"))),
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


def run(root, model):
    home, a, b = root / "home", root / "A", root / "B"
    for folder in (home, a, b):
        folder.mkdir()
    env = {k: v for k, v in os.environ.items() if k.upper() in {
        "PATH", "SYSTEMROOT", "COMSPEC", "PATHEXT", "WINDIR", "PROGRAMFILES",
        "SYSTEMDRIVE", "PROCESSOR_ARCHITECTURE"}}
    env.update(CODEX_HOME=str(home), HOME=str(root), USERPROFILE=str(root),
               APPDATA=str(root), LOCALAPPDATA=str(root), TEMP=str(root), TMP=str(root),
               OPENAI_BASE_URL="http://127.0.0.1:1/v1")
    cli = shutil.which("codex.exe")
    assert cli and Path(cli).is_absolute()
    print(sp.check_output([cli, "--version"], cwd=root, env=env, text=True, timeout=5).strip())
    cache = probe["install"](root, home, env, cli)
    provider = ('model_providers.localtest={name="Local probe",base_url="http://127.0.0.1:%d/v1",'
                'wire_api="responses",request_max_retries=0,stream_max_retries=0}' % model.server_port)
    args = [cli, "app-server", "--stdio", "-c", "check_for_update_on_startup=false",
            "-c", "analytics.enabled=false", "-c", 'model="gpt-5.4"',
            "-c", "features.mcp_connection_sharing=true",
            "-c", 'model_provider="localtest"', "-c", provider]
    with sp.Popen(args, cwd=root, env=env, stdin=sp.PIPE, stdout=sp.PIPE) as proc:
        try:
            client = probe["Client"](proc)

            def listing():
                entries = client.call("hooks/list", cwds=[str(a)])["data"][0]
                hooks = entries["hooks"]
                commands = dict(pretooluse='codex-pretool.js"', sessionstart='codex-hook.js" session-start',
                                userpromptsubmit='codex-hook.js" user-prompt-submit')
                assert sorted(h["eventName"].lower() for h in hooks) == sorted(commands)
                for hook in hooks:
                    assert Path(hook["sourcePath"]) == cache / "hooks" / "hooks.json"
                    assert hook["command"] == f'node "{cache}/build/cli/' + commands[hook["eventName"].lower()]
                    assert hook["source"] == "plugin" and hook["pluginId"] == "ssh-mcp-server@ssh-lab"
                return hooks

            def start(folder, parent=None):
                kwargs = dict(cwd=str(folder), ephemeral=False, approvalPolicy="on-request", sandbox="read-only")
                if parent:
                    kwargs.update(threadId=parent)
                tid = client.call("thread/fork" if parent else "thread/start", **kwargs)["thread"]["id"]
                data = client.call("mcpServerStatus/list", threadId=tid)["data"]
                [server] = [s for s in data if TOOL in s["tools"]]
                assert server["name"] == NAME, server["name"]
                return tid

            def turn(tid, **kwargs):
                model.call = True
                model.recovered = None
                kwargs.setdefault("input", [dict(type="text", text="call remote_bindings")])
                turn_id = client.call("turn/start", threadId=tid, **kwargs)["turn"]["id"]
                result = None
                while True:
                    msg = client.messages.get(timeout=20)
                    assert msg is not None
                    p = msg.get("params", {})
                    if "id" in msg:
                        raise AssertionError(msg)
                    if msg.get("method") == "item/completed":
                        item = p["item"]
                        if item["type"] == "mcpToolCall":
                            assert p["threadId"] == tid and p["turnId"] == turn_id
                            assert item["server"] == NAME and item["tool"] == TOOL and item["arguments"] == {}
                            result = json.loads(item["result"]["content"][0]["text"])
                    if msg.get("method") == "turn/completed":
                        assert p["threadId"] == tid and p["turn"]["id"] == turn_id
                        assert p["turn"]["status"] == "completed" and result, p["turn"]
                        return result

            hooks = listing()
            assert all(h["trustStatus"] == "untrusted" for h in hooks)
            (a / "ssh.json").write_text(json.dumps(dict(conn=dict(
                host="127.0.0.1", port=1, username="tester", password="fake"))), encoding="utf8")
            (a / ".ssh-mcp-workspace.same.json").write_text(json.dumps(dict(
                workspaceId="ws", clients=["codex"], codexIntegration="plugin", sshConfigFile="ssh.json",
                connectionName="conn", remoteRoot="/work/A", remoteStateDir="/state")), encoding="utf8")
            denied = turn(start(a))
            assert denied.get("code") == "CODEX_HOOK_REQUIRED", denied
            assert model.recovered is False
            with (home / "config.toml").open("a", encoding="utf8") as f:
                for hook in hooks:
                    f.write(f'\n[hooks.state.{json.dumps(hook["key"])}]\ntrusted_hash = {json.dumps(hook["currentHash"].split("/")[0])}\n')
            assert all(h["trustStatus"] == "trusted" for h in listing())
            trusted_config = (home / "config.toml").read_bytes()
            empty = turn(start(b))
            assert empty.get("bindings") == [] and not list(b.iterdir()), empty
            assert model.recovered is False
            print("3 plugin hooks; untrusted bound prompt silent and refused; trusted empty project clean")
            (b / "ssh.json").write_bytes((a / "ssh.json").read_bytes())
            profile = json.loads((a / ".ssh-mcp-workspace.same.json").read_text(encoding="utf8"))
            profile["remoteRoot"] = "/work/B"
            (b / ".ssh-mcp-workspace.same.json").write_text(json.dumps(profile), encoding="utf8")
            pids = set()

            def check(tid, folder, **kwargs):
                answer = turn(tid, **kwargs)
                assert Path(answer["workspaceRoot"]) == folder and answer["defaultBinding"] == "same"
                assert [x["remoteRoot"] for x in answer["bindings"]] == ["/work/" + folder.name]
                nodes = {p["pid"] for p in probe["descendants"](proc.pid) if p["exe"].lower() == "node.exe"}
                assert len(nodes) == 1, nodes
                pids.update(nodes)
                print(json.dumps(dict(project=folder.name, pid=next(iter(nodes)),
                                      privateBytes=probe["private_bytes"](next(iter(nodes))))))

            threads = [start(folder) for folder in (a, b, a)]
            assert len(set(threads)) == 3
            for tid, folder in zip(threads, (a, b, a)):
                check(tid, folder)
                assert model.recovered is True
            print("trusted UserPromptSubmit context received by synthetic model on A/B/A")
            fork = start(b, threads[0])
            assert fork not in threads
            direct = client.call("mcpServer/tool/call", threadId=fork, server=NAME, tool=TOOL,
                                 arguments={}, _meta={"threadId": threads[0], "callId": "call_lab"})
            assert direct["isError"] and "CODEX_IDENTITY_REQUIRED" in direct["content"][0]["text"], direct
            check(fork, b)
            check(threads[2], a, input=[], toolOutput=dict(name="probe", callId="call_background", output="OK"))
            assert turn(threads[0], cwd=str(b)).get("code") == "CODEX_WORKSPACE_CONFLICT"
            assert len(pids) == 1
            assert (home / "config.toml").read_bytes() == trusted_config
            print("A/B/A shared; RPC refused; fork B, toolOutput A, switch refused; trust unchanged")
        finally:
            proc.stdin.close()
            try:
                proc.wait(timeout=5)
            except sp.TimeoutExpired:
                proc.terminate()


if __name__ == "__main__":
    if not __debug__ or os.name != "nt" or sys.argv[1:]:
        raise SystemExit("Windows: python -I -B scripts/probes/v5-codex-routing.py (do not use -O)")
    with tempfile.TemporaryDirectory(prefix="v5 route ") as td, \
            http.server.ThreadingHTTPServer(("127.0.0.1", 0), Model) as server:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            run(Path(td).resolve(), server)
        finally:
            server.shutdown()
