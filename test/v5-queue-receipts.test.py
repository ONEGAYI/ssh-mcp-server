"""Exercise independent App Server receipt visibility on synthetic Codex threads."""
import json
import subprocess
import sys
from pathlib import Path

if not __debug__:
    raise SystemExit("Assertions required")
probe = Path(__file__).resolve().parents[1] / "scripts/probes/v5-queue.py"
reports = {}
for case in ("complete", "delete", "reuse", "interrupt", "crash"):
    result = subprocess.run([sys.executable, "-I", "-B", str(probe), case],
                            capture_output=True, text=True, timeout=75)
    assert result.returncode == 0, (case, result.stderr)
    report = reports[case] = json.loads(result.stdout)
    print(json.dumps(report), flush=True)
    assert report["case"] == case
    assert report["public_queue_error"] == -32600
    assert not report["mid_equals_cid"]
    assert not report["queued_during"] and not report["queued_late"]
    assert report["owner_during"] == "active"
    assert report["public_during"]["statuses"] == ["completed", "interrupted"]
    expected = {"interrupt": "interrupted", "crash": "killed"}.get(case, "completed")
    assert report["control"] == expected
    terminal = "interrupted" if case == "crash" else expected
    assert report["public_after"]["statuses"] == ["completed", terminal]
    assert report["restart"] == report["public_after"]
    assert report["matches_control"] == (case != "delete")
    for phase in ("public_during", "public_after", "restart"):
        page = report[phase]
        assert not page["header_matches"] and not page["mid_in_user_ids"]
        assert page["with_client_id"] == [False, case != "delete"]
        assert page["cid_statuses"] == ([] if case == "delete" else page["statuses"][1:])
assert reports["delete"]["deleted"] and reports["reuse"]["deleted"]
assert reports["complete"]["public_after"] == reports["reuse"]["public_after"]
print("BLOCKED: CLI queue UUID does not provide a reliable receipt.")
