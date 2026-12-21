"""Unit tests for the domain-agnostic CodeAct helper packages/cognitive-harness/src/harness_ctx.py."""
from __future__ import annotations

import importlib.util
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
CTX_PATH = ROOT / "packages" / "cognitive-harness" / "src" / "harness_ctx.py"


def _load_ctx():
    spec = importlib.util.spec_from_file_location("harness_ctx_under_test", CTX_PATH)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = mod
    spec.loader.exec_module(mod)
    return mod


def test_harness_ctx_state_ledger_branches_and_plateau(tmp_path, monkeypatch):
    ctx = _load_ctx()
    ws = tmp_path / "ws"
    work = ws / "work"
    archive = ws / ".archive"
    work.mkdir(parents=True)
    archive.mkdir(parents=True)
    state_file = ws / ".frontier_state.json"
    ledger_file = work / "experiment_ledger.jsonl"
    best_file = archive / "best.py"
    best_file.write_text("def solve():\n    return 1\n", encoding="utf-8")

    branch_file = work / "inc_eval_v2.py"
    branch_file.write_text("def solve():\n    x = 2\n    return x\n", encoding="utf-8")

    state_file.write_text(
        json.dumps(
            {
                "iteration": 4,
                "no_progress_streak": 3,
                "plateau_active": True,
                "plateau_switch_after": 2,
                "plateau_switches": 1,
                "plateau_suppressed_by": "keep_draft",
                "trajectory_rows": [
                    {"iter": 1, "valid": True, "score": 10.0},
                    {"iter": 2, "valid": True, "score": 12.0},
                ],
                "draft_backups": [
                    {"path": "./.archive/last_draft_iter3.py", "sha12": "deadbeef1234", "bytes": 42}
                ],
            }
        ),
        encoding="utf-8",
    )
    # Seed one malformed line to ensure defensive parsing.
    ledger_file.write_text("{not valid json\n", encoding="utf-8")

    monkeypatch.setenv("HARNESS_WORKSPACE", str(ws))
    monkeypatch.setenv("HARNESS_STATE_FILE", str(state_file))
    monkeypatch.setenv("HARNESS_LEDGER_FILE", str(ledger_file))
    monkeypatch.setenv("HARNESS_BRANCHES_DIR", str(work))
    monkeypatch.setenv("HARNESS_BEST_FILE", str(best_file))
    monkeypatch.setenv("HARNESS_ITERATION", "4")

    assert ctx.state()["iteration"] == 4
    off = ctx.official_ledger()
    assert len(off) == 2
    assert all(row["source"] == "official" for row in off)

    # Attempting to pass source='official' or unknown verdict must be sanitized.
    r1 = ctx.log_experiment(
        hypothesis="incremental delta estimator",
        artifact="work/inc_eval_v2.py",
        lever_class="incremental_eval",
        metrics={"speedup": 3.2},
        verdict="bogus_status",
        source="official",
        conclusion="prefix bound drifted on case 12",
    )
    assert r1["source"] == "local_agent"
    assert r1["verdict"] == "inconclusive"
    assert r1["artifact_ref"] == "work/inc_eval_v2.py"
    assert isinstance(r1["artifact_sha"], str) and len(r1["artifact_sha"]) == 12
    assert r1["iteration"] == 4

    r2 = ctx.log_experiment(
        hypothesis="random single swap without restart",
        lever_class="neighborhood",
        verdict="refuted",
        conclusion="stalled on local optimum",
    )
    assert r2["source"] == "local_agent"
    assert r2["refuted"] is True

    # Duplicate refuted hypothesis should deduplicate in refuted_directions().
    ctx.log_experiment(
        hypothesis="random single swap without restart",
        lever_class="neighborhood",
        refuted=True,
        conclusion="repeated stall",
    )

    assert len(ctx.local_ledger()) == 3
    assert len(ctx.local_ledger(lever_class="incremental_eval")) == 1
    assert len(ctx.ledger(source="official")) == 2
    assert len(ctx.ledger(source="local_agent")) == 3
    assert len(ctx.ledger()) == 5

    refuted = ctx.refuted_directions()
    assert len(refuted) == 1
    assert refuted[0]["hypothesis"] == "random single swap without restart"

    branches = ctx.branches()
    ws_branches = [b for b in branches if b["kind"] == "workspace_branch"]
    backups = [b for b in branches if b["kind"] == "draft_backup"]
    assert len(ws_branches) == 1
    assert ws_branches[0]["path"] == "work/inc_eval_v2.py"
    assert ws_branches[0]["diff_vs_best"] == {"added": 2, "removed": 1}
    assert ws_branches[0]["last_experiment"]["experiment_id"] == r1["experiment_id"]
    assert len(backups) == 1
    assert backups[0]["path"] == "./.archive/last_draft_iter3.py"

    pv = ctx.plateau_view()
    assert pv["official_no_improve_streak"] == 3
    assert pv["plateau_active"] is True
    assert pv["plateau_suppressed_by"] == "keep_draft"
    assert pv["local_experiments_count"] == 3
    assert pv["tried_lever_classes"] == ["incremental_eval", "neighborhood"]
    assert len(pv["refuted_directions"]) == 1
    assert len(pv["active_branches"]) == 1
    assert len(pv["official_recent"]) == 2
    assert "log_experiment" in ctx.help()

    # Slice 4: artifact_digest (direct AST parse + snapshot) and run_health().
    branch_file.write_text(
        "import math\nLIMIT = 10\nclass Solver:\n    def run(self, x):\n        return x\ndef helper(a, b):\n    return math.hypot(a, b)\n",
        encoding="utf-8",
    )
    dig = ctx.artifact_digest("work/inc_eval_v2.py")
    assert dig["path"] == "work/inc_eval_v2.py"
    assert "math" in dig["imports"]
    assert "LIMIT" in dig["constants"]
    assert any(s.startswith("class Solver [run]") for s in dig["symbols"])
    assert any(s.startswith("def helper(a, b)") for s in dig["symbols"])
    assert ctx.run_health() == {}
