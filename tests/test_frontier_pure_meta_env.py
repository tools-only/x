"""Pure Meta tests: FRONTIER_EVAL_PYTHON alignment and unbound host plateau overwrite."""

from __future__ import annotations

import sys
import types
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))


def _ensure_frontier_eval_stub() -> None:
    if "frontier_eval.algorithms.base" in sys.modules:
        return
    fe = types.ModuleType("frontier_eval")
    algs = types.ModuleType("frontier_eval.algorithms")
    alg_base = types.ModuleType("frontier_eval.algorithms.base")
    tasks = types.ModuleType("frontier_eval.tasks")
    task_base = types.ModuleType("frontier_eval.tasks.base")
    alg_base.Algorithm = type("Algorithm", (), {})
    task_base.Task = type("Task", (), {})
    fe.algorithms = algs
    fe.tasks = tasks
    algs.base = alg_base
    tasks.base = task_base
    sys.modules.setdefault("frontier_eval", fe)
    sys.modules.setdefault("frontier_eval.algorithms", algs)
    sys.modules.setdefault("frontier_eval.algorithms.base", alg_base)
    sys.modules.setdefault("frontier_eval.tasks", tasks)
    sys.modules.setdefault("frontier_eval.tasks.base", task_base)


_ensure_frontier_eval_stub()

from integrations.frontier_engineering import pi_algorithm, pi_launcher
from integrations.frontier_engineering.eval_state import FrontierEvalTracker


def test_default_plateau_switch_after_is_disabled() -> None:
    assert pi_algorithm.DEFAULTS["plateau_switch_after"] == 0


def test_runtime_env_exports_frontier_eval_python(tmp_path: Path, monkeypatch) -> None:
    assert "FRONTIER_EVAL_PYTHON" in pi_launcher._PASSTHROUGH_ENV
    ws = tmp_path / "ws"
    ws.mkdir()
    target = ws / "solver.py"
    target.write_text("x = 1\n", encoding="utf-8")
    tracker = FrontierEvalTracker(tmp_path, paired_evaluation=False, initial_artifact=target)
    algo = object.__new__(pi_algorithm.CognitivePiAlgorithm)
    algo.cfg = type("Cfg", (), {"algorithm": {}, "llm": type("L", (), {"model": "m"})()})()

    monkeypatch.setenv("FRONTIER_EVAL_PYTHON", "/opt/eval-env/bin/python")
    env = algo._build_runtime_env(
        workspace=ws, target_name="solver.py", task_files=ws / "task_files",
        archive_dir=ws / ".archive", state_file=tmp_path / "state.json",
        staged_files=[], tracker=tracker, history_row=None, iteration=1,
    )
    assert env["FRONTIER_EVAL_PYTHON"] == "/opt/eval-env/bin/python"


def test_state_snapshot_omits_derived_ledger_views_by_default(tmp_path: Path) -> None:
    import json

    assert pi_algorithm.DEFAULTS["emit_derived_ledger_views"] is False
    ws = tmp_path / "ws"
    (ws / "task_files").mkdir(parents=True)
    archive = ws / ".archive"
    archive.mkdir(parents=True)
    target = ws / "solver.py"
    target.write_text("def solve(): return 1\n", encoding="utf-8")
    state_file = tmp_path / "state.json"

    tracker = FrontierEvalTracker(tmp_path, paired_evaluation=False, initial_artifact=target)
    algo = object.__new__(pi_algorithm.CognitivePiAlgorithm)
    algo.cfg = type("Cfg", (), {"algorithm": {}, "llm": type("L", (), {"model": "m"})()})()
    rows = [
        {"iteration": 1, "sha256": "1" * 64, "valid": True, "decision": "accepted",
         "score": 10.0, "relative_score": 10.0, "metrics": {"elapsed_s": 5.0}},
        {"iteration": 2, "sha256": "2" * 64, "valid": True, "decision": "accepted",
         "score": 20.0, "relative_score": 20.0, "metrics": {"elapsed_s": 12.0}},
    ]
    algo._write_state_snapshot(
        state_file, workspace=ws, target_name="solver.py", archive_dir=archive,
        staged_files=[], tracker=tracker, parent={"applied": "best"},
        history_row=rows[-1], history_rows=rows, iteration=3, iterations=10,
    )
    snap = json.loads(state_file.read_text(encoding="utf-8"))
    for derived_key in ("task_demands", "pareto_anchors", "edit_mix", "radar_frontier"):
        assert derived_key not in snap, f"{derived_key} must be omitted when emit_derived_ledger_views=False"
    for raw_key in ("solutions", "trajectory_rows", "official_eval_budget", "run_health"):
        assert raw_key in snap, f"raw fact {raw_key} must remain present"
    assert all("pareto_tags" not in r for r in snap["trajectory_rows"])


def test_pure_meta_env_and_help_hide_starter_pack_helpers(tmp_path: Path, monkeypatch) -> None:
    assert "pure_meta" in pi_algorithm.EVOLUTION_ARMS
    assert pi_algorithm.DEFAULTS["starter_pack"] is None
    ws = tmp_path / "ws"
    ws.mkdir()
    target = ws / "solver.py"
    target.write_text("x = 1\n", encoding="utf-8")
    tracker = FrontierEvalTracker(tmp_path, paired_evaluation=False, initial_artifact=target)
    algo = object.__new__(pi_algorithm.CognitivePiAlgorithm)
    algo.cfg = type("Cfg", (), {"algorithm": {"evolution_arm": "pure_meta"}, "llm": type("L", (), {"model": "m"})()})()

    env = algo._build_runtime_env(
        workspace=ws, target_name="solver.py", task_files=ws / "task_files",
        archive_dir=ws / ".archive", state_file=tmp_path / "state.json",
        staged_files=[], tracker=tracker, history_row=None, iteration=1,
    )
    assert env["HARNESS_STARTER_PACK"] == "0"

    sys.path.insert(0, str(ROOT / "packages" / "cognitive-harness" / "src"))
    import harness_ctx  # type: ignore

    monkeypatch.setenv("HARNESS_STARTER_PACK", "0")
    minimal_help = harness_ctx.help()
    assert "ctx.official_ledger(" in minimal_help
    assert "ctx.solutions(" in minimal_help
    assert "ctx.branches(" not in minimal_help
    assert "ctx.diff_solutions(" not in minimal_help
    assert "ctx.plateau_view(" not in minimal_help
    assert "ctx.run_bench(" not in minimal_help

    monkeypatch.setenv("HARNESS_STARTER_PACK", "1")
    full_help = harness_ctx.help()
    assert "ctx.branches(" in full_help
    assert "ctx.diff_solutions(" in full_help


def test_frontier_defaults_to_pure_meta_and_keeps_explicit_full(tmp_path: Path) -> None:
    assert pi_algorithm.DEFAULTS["evolution_arm"] == "pure_meta"
    assert pi_algorithm.DEFAULTS["max_keep_draft_without_improvement"] == 0
    ws = tmp_path / "ws"
    ws.mkdir()
    target = ws / "solver.py"
    target.write_text("x = 1\n", encoding="utf-8")
    tracker = FrontierEvalTracker(tmp_path, paired_evaluation=False, initial_artifact=target)
    assert tracker.evolution_arm == "pure_meta"

    algo_default = object.__new__(pi_algorithm.CognitivePiAlgorithm)
    algo_default.cfg = type("Cfg", (), {"algorithm": {}, "llm": type("L", (), {"model": "m"})()})()
    env_default = algo_default._build_runtime_env(
        workspace=ws, target_name="solver.py", task_files=ws / "task_files",
        archive_dir=ws / ".archive", state_file=tmp_path / "state.json",
        staged_files=[], tracker=tracker, history_row=None, iteration=1,
    )
    assert env_default["HARNESS_STARTER_PACK"] == "0"

    algo_full = object.__new__(pi_algorithm.CognitivePiAlgorithm)
    algo_full.cfg = type("Cfg", (), {"algorithm": {"evolution_arm": "full"}, "llm": type("L", (), {"model": "m"})()})()
    env_full = algo_full._build_runtime_env(
        workspace=ws, target_name="solver.py", task_files=ws / "task_files",
        archive_dir=ws / ".archive", state_file=tmp_path / "state.json",
        staged_files=[], tracker=tracker, history_row=None, iteration=1,
    )
    assert env_full["HARNESS_STARTER_PACK"] == "1"
