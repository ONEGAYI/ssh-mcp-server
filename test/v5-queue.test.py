"""Standalone Windows regression probe; PASS reproduces the V5-02 blocker."""
import json
import subprocess
import sys
from pathlib import Path

if not __debug__:
    raise SystemExit("Assertions required")
probe = Path(__file__).resolve().parents[1] / "scripts/probes/v5-queue.py"
result = subprocess.run([sys.executable, "-I", "-B", str(probe), "queue-hook"],
                        capture_output=True, text=True, timeout=60)
if result.returncode:
    raise SystemExit(result.stderr)
rows = [json.loads(s) for s in result.stdout.splitlines() if s.startswith("{")]
assert len(rows) == 1, "Missing comparable CLI + manual/queued Hook evidence"
report, = rows
print(json.dumps(report))
assert report["exit"] == 0 and report["distinct_message_id"]
assert report["during_active"] and report["already_stopped"] is False
assert report["same_thread"] and report["same_prompt"] and report["paired_turns"]
assert report["hook_order"] == ["UserPromptSubmit", "Stop"] * 2
assert report["message_id_in_hooks"] is False
assert report["varying_fields"] == ["turn_id"]
assert report["completed_turns_control"] == 2
print("BLOCKED: Stop cannot identify the queued submission.")
