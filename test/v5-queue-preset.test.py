"""Standalone opt-in; conditional experimental path, not a release gate."""
import json
import subprocess
import sys
from pathlib import Path

if not __debug__:
    raise SystemExit("Assertions required")
probe = Path(__file__).resolve().parents[1] / "scripts/probes/v5-queue.py"
result = subprocess.run([sys.executable, "-I", "-B", str(probe), "preset"],
                        capture_output=True, text=True, timeout=100)
assert result.returncode == 0, result.stderr
report = json.loads(result.stdout)
print(json.dumps(report))
assert report["batches"] == [2, 1]
assert report["senders_lost"] == 2
assert report["held_status"] == ["interrupted"]
assert report["completed_matches"] == [1, 1] and report["distinct_turns"]
assert report["control_completed"] == 3
assert report["same_text_manual_excluded"]
assert report["restart_matches"] == [1, 1]
print("CONDITIONAL: two observed completions with experimental queue/add.")
