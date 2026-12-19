"""Windows: prove one local Codex plugin MCP serves A/A/B using the real App Server.

Run: python -I -B scripts/probes/v5-codex.py
No model turns, SSH, host settings or existing threads. Requires Node, esbuild and codex.exe.
"""
import ctypes as c
from ctypes import wintypes as w
import json
import os
from pathlib import Path
import queue
import shutil
import subprocess as sp
import sys
import tempfile
import threading
import time


def descendants(owner):
    """Return just this probe's descendants. No command lines or user state."""
    kernel = c.WinDLL('kernel32', use_last_error=True)

    class Entry(c.Structure):
        _fields_ = [('size', w.DWORD), ('usage', w.DWORD), ('pid', w.DWORD),
                    ('heap', c.c_size_t), ('module', w.DWORD), ('threads', w.DWORD),
                    ('ppid', w.DWORD), ('priority', w.LONG), ('flags', w.DWORD),
                    ('exe', w.WCHAR * 260)]

    kernel.CreateToolhelp32Snapshot.restype = w.HANDLE
    handle = w.HANDLE(kernel.CreateToolhelp32Snapshot(2, 0))
    if handle.value == w.HANDLE(-1).value:
        raise c.WinError(c.get_last_error())
    processes = {}
    try:
        p = Entry()
        p.size = c.sizeof(p)
        ok = kernel.Process32FirstW(handle, c.byref(p))
        while ok:
            processes.setdefault(p.ppid, []).append((p.pid, p.exe))
            ok = kernel.Process32NextW(handle, c.byref(p))
    finally:
        kernel.CloseHandle(handle)
    result = []
    todo = [owner]
    while todo:
        parent = todo.pop()
        for pid, exe in processes.get(parent, []):
            result.append(dict(pid=pid, parent=parent, exe=exe))
            todo.append(pid)
    return result


def private_bytes(pid):
    kernel = c.WinDLL('kernel32', use_last_error=True)
    kernel.OpenProcess.restype = w.HANDLE
    handle = w.HANDLE(kernel.OpenProcess(0x1000, False, pid))
    if not handle.value:
        raise c.WinError(c.get_last_error())

    class Memory(c.Structure):
        _fields_ = [('size', w.DWORD), ('faults', w.DWORD), ('counters', c.c_size_t * 9)]
    try:
        info = Memory()
        info.size = c.sizeof(info)
        if not kernel.K32GetProcessMemoryInfo(handle, c.byref(info), info.size):
            raise c.WinError(c.get_last_error())
        return info.counters[8]
    finally:
        kernel.CloseHandle(handle)


class Client:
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

    def call(self, method, **params):
        self.seq += 1
        self.send(dict(method=method, id=self.seq, params=params))
        deadline = time.monotonic() + 25
        while True:
            msg = self.messages.get(timeout=max(0, deadline - time.monotonic()))
            assert msg is not None, "App Server disconnected"
            if msg.get("id") == self.seq and "method" not in msg:
                assert "result" in msg, (method, msg.get("error"))
                return msg["result"]


def install(root, home, env, cli):
    market = root / "market"
    plugin = market / "plugins" / "ssh-mcp-server"
    plugin.parent.mkdir(parents=True)
    builder = Path(__file__).resolve().parents[1] / "build-codex-plugin.mjs"
    sp.run(["node", str(builder), str(plugin)], check=True, timeout=30)
    manifest = market / ".agents" / "plugins" / "marketplace.json"
    manifest.parent.mkdir(parents=True)
    entry = dict(name=plugin.name, source=dict(source="local", path="./plugins/" + plugin.name),
                 policy=dict(installation="AVAILABLE", authentication="ON_INSTALL"))
    manifest.write_text(json.dumps(dict(name="ssh-lab", plugins=[entry])), encoding="utf8")
    for args in [["plugin", "marketplace", "add", str(market)], ["plugin", "add", "ssh-mcp-server@ssh-lab"]]:
        sp.run([cli, *args], cwd=root, env=env, timeout=25, check=True, stdout=sp.PIPE)
    cached = list((home / "plugins" / "cache").rglob(".mcp.json"))
    assert len(cached) == 1
    config = json.loads(cached[0].read_text(encoding="utf8"))
    assert list(config["mcpServers"]) == ["ssh-mcp-workspace"]
    return cached[0].parent


def discover(cache, env):
    """Inspect the actual cached wire catalog (not Codex's normalized Tool object)."""
    version = "2026-07-28"
    meta = {"io.modelcontextprotocol/protocolVersion": version,
            "io.modelcontextprotocol/clientCapabilities": {}}
    messages = [dict(jsonrpc="2.0", id=i, method=method, params=dict(_meta=meta))
                for i, method in enumerate(("server/discover", "tools/list"))]
    config = json.loads((cache / ".mcp.json").read_text(encoding="utf8"))["mcpServers"]["ssh-mcp-workspace"]
    raw = sp.check_output([config["command"], *config["args"]], cwd=cache, env=env,
                          input=b"".join((json.dumps(m) + "\n").encode() for m in messages), timeout=12)
    replies = {m["id"]: m["result"] for m in map(json.loads, raw.splitlines())}
    assert replies[0]["supportedVersions"] == [version]
    tools = replies[1]["tools"]
    size = len(json.dumps(tools, ensure_ascii=False, separators=(",", ":")).encode())
    assert len(tools) == 21 and size <= 20480
    print(json.dumps(dict(discovery=replies[0], toolsBytes=size)))


def run(root):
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
    version = sp.check_output([cli, "--version"], cwd=root, env=env, text=True, timeout=5).strip()
    cache = install(root, home, env, cli)
    print(version, "installed", cache.name)
    discover(cache, env)
    args = [cli, "app-server", "--stdio", "-c", "check_for_update_on_startup=false",
            "-c", "analytics.enabled=false", "-c", "thread_unload_delay_secs=0",
            "-c", "features.mcp_connection_sharing=true",
            "-c", 'model_provider="localtest"', "-c",
            'model_providers.localtest={name="Local test",base_url="http://127.0.0.1:1/v1",wire_api="responses"}']
    with sp.Popen(args, cwd=root, env=env, stdin=sp.PIPE, stdout=sp.PIPE) as proc:
        try:
            client = Client(proc)
            threads = []
            pids = set()
            for folder in [a, a, b]:
                tid = client.call("thread/start", cwd=str(folder), ephemeral=False,
                                  approvalPolicy="never", sandbox="read-only")["thread"]["id"]
                threads.append(tid)
                data = client.call("mcpServerStatus/list", threadId=tid)["data"]
                servers = [s for s in data if "remote_help" in s["tools"]]
                assert len(servers) == 1, [(s["name"], s.get("toolsError")) for s in data]
                server = servers[0]
                assert len(server["tools"]) == 21
                assert server["toolListMeta"]["io.modelcontextprotocol/serverInfo"]["name"] == "ssh-mcp-workspace"
                name = server["name"]
                result = client.call("mcpServer/tool/call", threadId=tid, server=name, tool="remote_help", arguments={})
                assert not result.get("isError") and "Codex" in result["content"][0]["text"]
                assert result["_meta"]["io.modelcontextprotocol/serverInfo"]["name"] == "ssh-mcp-workspace"
                tree = descendants(proc.pid)
                print(json.dumps(dict(folder=folder.name, server=name, tools=len(server["tools"]), tree=tree)))
                nodes = {p["pid"] for p in tree if p["exe"].lower() == "node.exe"}
                assert len(nodes) == 1
                pids.update(nodes)
            assert len(pids) == 1
            assert len(set(threads)) == 3 and set(threads) <= set(client.call("thread/loaded/list")["data"])
            memory = private_bytes(next(iter(pids)))
            status = client.call("thread/unsubscribe", threadId=threads[0])
            assert status["status"] == "unsubscribed"
            for _ in range(60):
                if threads[0] not in client.call("thread/loaded/list")["data"]:
                    break
                time.sleep(.1)
            else:
                raise AssertionError("A still loaded")
            result = client.call("mcpServer/tool/call", threadId=threads[-1], server=name, tool="remote_help", arguments={})
            assert not result.get("isError") and "Codex" in result["content"][0]["text"]
            assert pids == {p["pid"] for p in descendants(proc.pid) if p["exe"].lower() == "node.exe"}
            assert not list(a.iterdir()) and not list(b.iterdir())
            print(json.dumps(dict(privateBytes=memory, loaded=3, shared=True, B_after_A=True)))
        finally:
            proc.stdin.close()
            try:
                proc.wait(timeout=5)
            except sp.TimeoutExpired:
                proc.terminate()


if __name__ == "__main__":
    if not __debug__ or os.name != "nt" or sys.argv[1:]:
        raise SystemExit("Windows: python -I -B scripts/probes/v5-codex.py (do not use -O)")
    with tempfile.TemporaryDirectory(prefix="v5codex-") as td:
        run(Path(td).resolve())
