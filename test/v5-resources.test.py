"""Windows only. python -I -B test/v5-resources.test.py <offline-bundle>"""
import json
from pathlib import Path
import subprocess
import sys

if not __debug__ or len(sys.argv) != 2:
    raise SystemExit(__doc__)

probe = Path(__file__).resolve().parents[1] / "scripts/probes/v5-resources.py"
with subprocess.Popen([sys.executable, "-I", "-B", "-u", str(probe), sys.argv[1]],
                      stdout=subprocess.PIPE) as child:
    groups = {}
    for line in child.stdout:
        print(line.decode().strip(), flush=True)
        row = json.loads(line)
        if "protocol" in row:
            groups[row["protocol"]] = row
    assert child.wait() == 0, "resource probe failed"

assert set(groups) == {"initialize", "2026-07-28"}
old, shared = groups["initialize"], groups["2026-07-28"]
for group, count in ((old, 3), (shared, 1)):
    assert group["tools"] == 21 and group["projects"] == ["A", "A", "B"]
    assert group["writes"] == 4 and group["reads"] == 4 and group["sessions"] == 3
    assert group["mixed"] and group["open"] == 0
    assert group["afterAll"] == [] and len(group["afterA"]["business"]) == 1
    assert group["unloaded"] == 3 and group["survivors"] == []
    assert set(group["hookMs"]) == {"SessionStart", "PreToolUse", "UserPromptSubmit"}
    assert all(len(times) >= 3 and min(times) > 0 for times in group["hookMs"].values())
    for phase in ("idle", "loaded"):
        sample = group[phase]
        assert len(set(sample["business"])) == count
        assert sample["business"] == group["idle"]["business"]
        assert sample["serviceBytes"] > 0
        assert all(p["bytes"] > 0 for p in sample["tree"])
        assert sample["totalBytes"] == sum(p["bytes"] for p in sample["tree"]) + sample["serviceBytes"]
for phase in ("idle", "loaded"):
    assert shared[phase]["totalBytes"] < old[phase]["totalBytes"], phase
