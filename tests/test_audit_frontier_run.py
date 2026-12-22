"""Tests for tools/audit_frontier_run.py.

Function-only tests: they build synthetic run directories under tmp_path and
verify the four metric groups plus missing-file tolerance. They do NOT run a
provider and do NOT claim real-provider adoption or effect.
"""

from __future__ import annotations

import importlib.util
import json
from pathlib import Path

import pytest

_ROOT = Path(__file__).resolve().parents[1]
_SPEC = importlib.util.spec_from_file_location("audit_frontier_run", _ROOT / "tools" / "audit_frontier_run.py")
assert _SPEC is not None
audit = importlib.util.module_from_spec(_SPEC)
assert _SPEC.loader is not None
_SPEC.loader.exec_module(audit)


def _write_jsonl(path: Path, rows: list[dict]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("\n".join(json.dumps(r, ensure_ascii=False) for r in rows) + "\n", encoding="utf-8")


def _write_json(path: Path, obj: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(obj, ensure_ascii=False), encoding="utf-8")


def _build_full_run(root: Path) -> None:
    _write_jsonl(
        root / "history.jsonl",
        [
            {"iteration": 1, "score": 0.25, "eval_s": 10.0, "candidate": "import harness_ctx as ctx\nctx.solutions()\nx = ctx.run_bench()"},
            {"iteration": 2, "score": 0.5, "eval_s": 12.0, "candidate": "ctx.log_experiment(hypothesis='x')"},
            {"type": "review", "iteration": 2, "score": 0.5},
            {"iteration": 3, "score": 0.75, "eval_s": 8.0},
        ],
    )
    _write_json(root / "result.json", {"initial_score": 0.25, "top_score": 0.75, "wall_s": 120.0})
    _write_json(
        root / ".frontier_state.json",
        {
            "solutions": [
                {"iter": 1, "valid": True, "change_kind": "initial", "eval_budget_pct": 10.0, "score": 0.25},
                {"iter": 2, "valid": True, "change_kind": "constants_only", "eval_budget_pct": 30.0, "score": 0.5},
                {"iter": 3, "valid": False, "change_kind": "body_edit", "eval_budget_pct": 60.0, "score": 0.0},
                {"iter": 4, "valid": True, "change_kind": "structural_edit", "eval_budget_pct": 90.0, "score": 0.75, "duplicate": True},
            ],
            "pareto_anchors": [{"iter": 1, "tag": "fast_high"}, {"iter": 4, "tag": "compact_high"}, {"iter": 3, "tag": "distinct_branch"}],
            "host_load": {"load_1m": 0.5, "host_cpus": 16},
            "plateau_active": True,
        },
    )
    _write_jsonl(
        root / "work" / "experiment_ledger.jsonl",
        [
            {"experiment_id": "e1", "auto_logged": True, "bench": {"repeats": 3}},
            {"experiment_id": "e2", "auto_logged": False},
        ],
    )
    _write_jsonl(
        root / "orchestration-decisions.jsonl",
        [
            {"kind": "review", "complete": False, "solution_ref": ".archive/candidate_001.py"},
            {"kind": "track_continuation", "continuation": True},
            {"kind": "release", "note": "keep_draft"},
        ],
    )
    _write_jsonl(
        root / "process-evidence.jsonl",
        [
            {"type": "model_call", "status": "error"},
            {"type": "shell_command", "status": "timeout"},
        ],
    )
    (root / "work").mkdir(parents=True, exist_ok=True)
    (root / "work" / "branch.py").write_text("import harness_ctx as ctx\nctx.diff_solutions('best')\n", encoding="utf-8")


def test_audit_full_run_metrics_and_tolerance(tmp_path: Path) -> None:
    run = tmp_path / "run1"
    _build_full_run(run)
    report = audit.audit_run(run)

    # stability
    st = report["stability"]
    assert st["failed_model_calls"] == 1
    assert st["shell_timeouts"] == 1
    assert st["incomplete_reviews"] == 1
    assert st["same_track_continuations"] == 1
    assert st["keep_draft_releases"] == 1

    # adoption
    ad = report["adoption"]
    assert ad["harness_ctx_imports"] == 1
    assert ad["method_calls"]["solutions"] == 1
    assert ad["method_calls"]["run_bench"] == 1
    assert ad["method_calls"]["diff_solutions"] == 1
    assert ad["method_calls"]["log_experiment"] == 1
    assert ad["method_calls"]["profile"] == 0
    assert ad["archive_reads"] >= 1
    assert ad["local_ledger_rows"] == {"total": 2, "auto_logged": 1, "manual": 1}
    assert ad["review_pin_adherence"] == 1.0

    # structure
    sc = report["structure"]
    assert sc["official_submissions"] == {"valid": 3, "invalid": 1, "duplicate": 1, "total": 4}
    assert sc["change_kind_distribution"]["initial"] == 1
    assert sc["change_kind_distribution"]["constants_only"] == 1
    assert sc["change_kind_distribution"]["body_edit"] == 1
    assert sc["change_kind_distribution"]["structural_edit"] == 1
    b = sc["eval_budget_pct"]
    assert b["min"] == 10.0 and b["max"] == 90.0
    assert b["median"] == 45.0
    assert sc["pareto_anchor_count"] == 3
    assert sc["host_load"]["host_cpus"] == 16

    # outcome
    oc = report["outcome"]
    assert oc["initial_score"] == 0.25
    assert oc["top_score"] == 0.75
    assert oc["total_gain"] == 0.5
    assert oc["post_review_gain"]["count"] == 1
    assert oc["post_review_gain"]["values"] == [0.25]
    assert oc["total_eval_s"] == 30.0
    assert oc["wall_s"] == 120.0

    # CLI: --json emits valid JSON containing the four groups
    import io
    import contextlib

    buf = io.StringIO()
    with contextlib.redirect_stdout(buf):
        rc = audit.main([str(run), "--json"])
    assert rc == 0
    parsed = json.loads(buf.getvalue())
    assert set(parsed) >= {"stability", "adoption", "structure", "outcome"}


def test_audit_tolerates_missing_files_and_malformed_lines(tmp_path: Path) -> None:
    run = tmp_path / "empty_run"
    run.mkdir()
    report = audit.audit_run(run)
    assert all(v is False for v in report["artifacts_present"].values())
    assert report["stability"]["failed_model_calls"] == 0
    assert report["adoption"]["harness_ctx_imports"] == 0
    assert report["adoption"]["local_ledger_rows"] == {"total": 0, "auto_logged": 0, "manual": 0}
    assert report["structure"]["official_submissions"]["total"] == 0
    assert report["structure"]["eval_budget_pct"]["count"] == 0
    assert report["outcome"]["initial_score"] is None
    assert report["outcome"]["total_eval_s"] == 0.0

    # malformed JSONL lines must be skipped, not crash
    (run / "history.jsonl").write_text('not json\n{"score": 0.4, "eval_s": 2}\n', encoding="utf-8")
    (run / "work").mkdir(exist_ok=True)
    (run / "work" / "experiment_ledger.jsonl").write_text("garbage\n{\"auto_logged\": true}\n", encoding="utf-8")
    report2 = audit.audit_run(run)
    assert report2["outcome"]["top_score"] == 0.4
    assert report2["adoption"]["local_ledger_rows"] == {"total": 1, "auto_logged": 1, "manual": 0}

    # CLI text output must not crash on empty dir
    import io
    import contextlib

    buf = io.StringIO()
    with contextlib.redirect_stdout(buf):
        rc = audit.main([str(run)])
    assert rc == 0
    assert "Frontier run audit" in buf.getvalue()


def test_audit_cli_missing_dir_errors(tmp_path: Path) -> None:
    import contextlib
    import io

    err = io.StringIO()
    with contextlib.redirect_stderr(err):
        rc = audit.main([str(tmp_path / "does_not_exist")])
    assert rc == 2
    assert "not found" in err.getvalue()


def test_audit_components_funnel_and_trigger_modes(tmp_path: Path) -> None:
    run = tmp_path / "funnel_run"
    run.mkdir()
    (run / "orchestration-decisions.jsonl").write_text(
        json.dumps({"adapt_due": True, "trigger_mode": "periodic_floor", "task_demands_count": 0}) + "\n"
        + json.dumps({"adapt_due": True, "trigger_mode": "demand_driven", "task_demands_count": 2}) + "\n",
        encoding="utf-8",
    )
    (run / "events.jsonl").write_text(
        "\n".join([
            json.dumps({"actor": "task", "kind": "component_exposure", "payload": {"component": {"kind": "skill", "name": "s1", "version": 1}}}),
            json.dumps({"actor": "task", "kind": "component_read", "payload": {"component": {"kind": "skill", "name": "s1", "version": 1}}}),
            json.dumps({"actor": "task", "kind": "component_read", "payload": {"component": {"kind": "skill", "name": "s1", "version": 1}}}),
            json.dumps({"actor": "task", "kind": "bound_use", "payload": {"component": {"kind": "tool", "name": "t1", "version": 1}, "ok": True, "action_producing": True}}),
            json.dumps({"actor": "task", "kind": "bound_use", "payload": {"component": {"kind": "tool", "name": "t2", "version": 1}, "ok": True, "via": "harness_tools_import", "action_producing": True}}),
            json.dumps({"actor": "task", "kind": "receipt", "payload": {"component": {"kind": "orchestration", "name": "o1", "version": 1}, "control_consumption": True, "changed_action": False}}),
            json.dumps({"actor": "task", "kind": "receipt", "payload": {"component": {"kind": "orchestration", "name": "o1", "version": 1}, "control_consumption": True, "changed_action": False}}),
        ]) + "\n",
        encoding="utf-8",
    )
    report = audit.audit_run(run)
    cf = report["components_funnel"]
    assert cf["trigger_modes"] == {"periodic_floor": 1, "demand_driven": 1, "unknown": 0}
    assert cf["decisions_with_task_demands"] == 1
    by_id = {c["id"]: c for c in cf["components"]}
    assert by_id["skill/s1@v1"]["lifecycle_flag"] == "read_only_unused"
    assert by_id["tool/t1@v1"]["action_producing"] == 1
    assert by_id["tool/t2@v1"]["import_invocations"] == 1
    assert by_id["tool/t2@v1"]["invocations"] == 1
    assert by_id["tool/t2@v1"]["action_producing"] == 1
    assert by_id["orchestration/o1@v1"]["lifecycle_flag"] == "no_action_effect"
    assert cf["by_layer"]["L1"]["invocations"] == 2
    assert cf["by_layer"]["L1"]["import_invocations"] == 1
    assert cf["by_layer"]["L3"]["reads"] == 2
    assert cf["by_layer"]["L5"]["invocations"] == 2
    rendered = audit._format_text(report)
    assert "[Components Funnel]" in rendered
    assert "periodic_floor=1" in rendered
    assert "imp=1" in rendered


def test_audit_cost_and_hygiene_unpriced_and_reported(tmp_path: Path) -> None:
    run = tmp_path / "cost_run"
    run.mkdir()
    (run / "process-evidence.jsonl").write_text(
        "\n".join([
            json.dumps({"actor": "task", "type": "usage", "usage": {"input": 1000, "output": 200, "totalTokens": 1200, "cost": {"total": 0}}}),
            json.dumps({"actor": "adapt", "type": "usage", "usage": {"input": 500, "output": 100, "totalTokens": 600}}),
            json.dumps({"actor": "task", "type": "intra_episode_tool_fold", "folded_count": 3, "removed_chars": 4500}),
            json.dumps({"actor": "task", "type": "tool_spill_archived", "ref": "fold_1_1_bash"}),
            json.dumps({"actor": "task", "type": "tool", "tool": "read_folded_output", "ok": True}),
        ]) + "\n",
        encoding="utf-8",
    )
    report = audit.audit_run(run)
    ch = report["cost_and_hygiene"]
    assert ch["total_calls"] == 2
    assert ch["total_tokens"] == 1800
    assert ch["avg_tokens_per_call"] == 900
    assert ch["cost_status"] == "unpriced"
    assert ch["reported_cost_usd"] is None
    assert ch["fold_events"] == 1
    assert ch["folded_outputs"] == 3
    assert ch["removed_chars"] == 4500
    assert ch["spills_archived"] == 1
    assert ch["folded_recoveries"] == 1
    rendered = audit._format_text(report)
    assert "[Cost & Context Hygiene]" in rendered
    assert "cost_status=unpriced" in rendered

    # Positive reported cost flips status to reported
    (run / "process-evidence.jsonl").write_text(
        json.dumps({"actor": "task", "type": "usage", "usage": {"totalTokens": 1000, "cost": {"total": 0.025}}}) + "\n",
        encoding="utf-8",
    )
    ch2 = audit.audit_run(run)["cost_and_hygiene"]
    assert ch2["cost_status"] == "reported"
    assert ch2["reported_cost_usd"] == 0.025
