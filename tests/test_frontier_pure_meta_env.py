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
