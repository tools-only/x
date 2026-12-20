"""Offline regression tests for Frontier Pi recovery & seeding fixes.

Covers:
  - P0-1A: `_resolve_model_max_tokens` default (16384) and override precedence.
  - P0-1B: `_last_assistant_stop`, `_format_no_submission_summary`, length-aware
    nudge, bounded `set_thinking_level("off")` recovery + restore on double
    `stopReason="length"`.
  - P0-2 complement: enriched `status="unknown", valid=False` receipt carries
    `stopReason=length` in `summary` & `diagnostic` and triggers `_complete_adapt`
    when `adapt_due=True`.
  - P1-1: real `stage_workspace` does not overwrite `workspace/init.py` or
    `candidates/candidate_000.py` with `Task.md`.
"""

from __future__ import annotations

import importlib
import json
import sys
import types
from pathlib import Path
from typing import Any

import pytest

ROOT = Path(__file__).resolve().parents[1]
for _p in (ROOT / "src", ROOT / "integrations"):
    if str(_p) not in sys.path:
        sys.path.insert(0, str(_p))

for _sibling in (ROOT.parent / "Frontier-Engineering", Path(r"D:\agent\tmp\Frontier-Engineering")):
    if (_sibling / "frontier_eval").is_dir() and str(_sibling) not in sys.path:
        sys.path.append(str(_sibling))


def _ensure_frontier_eval_stub() -> None:
    if "frontier_eval.algorithms.base" in sys.modules:
        return
    try:
        importlib.import_module("frontier_eval.algorithms.base")
        importlib.import_module("frontier_eval.tasks.base")
        return
    except ImportError:
        pass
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

from integrations.frontier_engineering import eval_state, pi_algorithm, pi_launcher  # noqa: E402


class AttrDict(dict):
    def __getattr__(self, key: str) -> Any:
        try:
            return self[key]
        except KeyError as exc:
            raise AttributeError(key) from exc

    def __setattr__(self, key: str, value: Any) -> None:
        self[key] = value


# ---------------------------------------------------------------------------
# Unit tests: helpers
# ---------------------------------------------------------------------------


def test_resolve_model_max_tokens_defaults_and_overrides():
    assert pi_algorithm._resolve_model_max_tokens(AttrDict(algorithm=AttrDict(), llm=AttrDict())) == 16384
    assert pi_algorithm._resolve_model_max_tokens(AttrDict(algorithm=AttrDict(), llm=AttrDict(max_tokens=None))) == 16384
    assert pi_algorithm._resolve_model_max_tokens(AttrDict(algorithm=AttrDict(), llm=AttrDict(max_tokens=0))) == 16384
    assert pi_algorithm._resolve_model_max_tokens(AttrDict(algorithm=AttrDict(), llm=AttrDict(max_tokens=8192))) == 8192
    assert (
        pi_algorithm._resolve_model_max_tokens(
            AttrDict(algorithm=AttrDict(max_tokens=24576), llm=AttrDict(max_tokens=4096))
        )
        == 24576
    )


def test_last_assistant_stop_and_format_no_submission_summary():
    msg_end_events = [
        {
            "type": "message_end",
            "message": {"role": "assistant", "stopReason": "length", "usage": {"output": 4096}},
        }
    ]
    assert pi_algorithm._last_assistant_stop(msg_end_events) == ("length", None, 4096)
    summary, diag = pi_algorithm._format_no_submission_summary(msg_end_events)
    assert "stopReason=length" in summary and "4096" in summary
    assert diag == "stopReason=length, output_tokens=4096"

    turn_end_events = [
        {
            "type": "turn_end",
            "message": {"role": "assistant", "stopReason": "length", "usage": {"completion_tokens": 2048}},
        }
    ]
    assert pi_algorithm._last_assistant_stop(turn_end_events) == ("length", None, 2048)

    agent_end_error = [
        {
            "type": "agent_end",
            "messages": [
                {"role": "user", "content": "hi"},
                {"role": "assistant", "stopReason": "error", "errorMessage": "502 upstream down"},
            ],
        }
    ]
    assert pi_algorithm._last_assistant_stop(agent_end_error) == ("error", "502 upstream down", None)
    err_summary, err_diag = pi_algorithm._format_no_submission_summary(agent_end_error)
    assert "stopReason=error: 502 upstream down" in err_summary
    assert err_diag == "stopReason=error: 502 upstream down"

    assert pi_algorithm._last_assistant_stop([]) == (None, None, None)
    assert pi_algorithm._format_no_submission_summary([]) == ("turn ended without a submission", "")


# ---------------------------------------------------------------------------
# Fast offline end-to-end `_run_sync` tests
# ---------------------------------------------------------------------------


def _install_fake_spec_module(monkeypatch: pytest.MonkeyPatch, benchmark_dir: Path) -> None:
    spec = types.SimpleNamespace(
        benchmark_dir=benchmark_dir,
        agent_files=["baseline/init.py"],
        constraints_text="pure python only",
        summarize_task_md=lambda text: text.splitlines()[0],
    )
    root = sys.modules.get("frontier_eval") or types.ModuleType("frontier_eval")
    tasks = getattr(root, "tasks", None) or types.ModuleType("frontier_eval.tasks")
    unified = types.ModuleType("frontier_eval.tasks.unified")
    spec_mod = types.ModuleType("frontier_eval.tasks.unified.spec")
    spec_mod.load_unified_task_spec = lambda task_cfg=None, repo_root=None, _s=spec: _s
    root.tasks = tasks
    tasks.unified = unified
    unified.spec = spec_mod
    monkeypatch.setitem(sys.modules, "frontier_eval", root)
    monkeypatch.setitem(sys.modules, "frontier_eval.tasks", tasks)
    monkeypatch.setitem(sys.modules, "frontier_eval.tasks.unified", unified)
    monkeypatch.setitem(sys.modules, "frontier_eval.tasks.unified.spec", spec_mod)


class _FakeProxy:
    def __init__(self, **_kwargs: Any) -> None:
        self.url = "http://127.0.0.1:0"
        self.calls = 0
        self.usage: list[dict[str, Any]] = []

    def start(self) -> None:
        return None

    def stop(self) -> None:
        return None


class _FakeTask:
    def __init__(self, initial_path: Path) -> None:
        self._initial = initial_path

    def initial_program_path(self) -> str:
        return str(self._initial)


def _setup_run_env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, turn_scripts: list[list[dict[str, Any]]], *,
                   sync_adapt_due: bool = False, llm_max_tokens: int | None = None):
    bench = tmp_path / "bench"
    (bench / "baseline").mkdir(parents=True)
    baseline_code = "def solve_instance(instance):\n    return {'machine_schedules': []}\n"
    (bench / "Task.md").write_text("# Fake Task Spec\nDo scheduling.\n", encoding="utf-8")
    (bench / "baseline" / "init.py").write_text(baseline_code, encoding="utf-8")
    _install_fake_spec_module(monkeypatch, bench)

    out = tmp_path / "out"
    recorded: dict[str, Any] = {
        "commands": [],
        "prompts": [],
        "thinking_levels": [],
        "adapt_called": 0,
        "evaluated": [],
        "proxy": None,
    }

    class _FakeKernel:
        def __init__(self, argv: list[str]) -> None:
            self.argv = argv
            self.process = None
            self.isolated_command = None
            self._turn_idx = 0

        def start(self) -> "_FakeKernel":
            return self

        def close(self) -> None:
            return None

        def abort(self) -> None:
            return None

        def send(self, command: str, *, response_timeout: float | None = None, **params: Any) -> dict[str, Any]:
            recorded["commands"].append((command, params))
            if command == "set_thinking_level":
                recorded["thinking_levels"].append(params.get("level"))
                return {"ok": True}
            if command == "prompt":
                msg = str(params.get("message") or "")
                if msg.startswith("/_cognitive_sync"):
                    seq = int(msg.split()[1])
                    state_dir = out / "harness_pi"
                    ack = {
                        "sequence": seq,
                        "ok": True,
                        "adapt_due": bool(sync_adapt_due and seq % 2 == 0),
                        "controls": {},
                    }
                    (state_dir / f"sync-{seq}.json").write_text(json.dumps(ack), encoding="utf-8")
                    return ack
                if msg.startswith("/_cognitive_adapt"):
                    recorded["adapt_called"] += 1
                    state_dir = out / "harness_pi"
                    (state_dir / "evolution-latest.json").write_text(
                        json.dumps({"decision": "no_change", "changed_components": []}), encoding="utf-8"
                    )
                    (state_dir / "adapt-ack.json").write_text(json.dumps({"ok": True, "controls": {}}), encoding="utf-8")
                    return {"ok": True}
                recorded["prompts"].append(msg)
            return {"ok": True}

        def wait_for_agent_events(self, **_kwargs: Any) -> list[dict[str, Any]]:
            idx = self._turn_idx
            self._turn_idx += 1
            if recorded["proxy"] is not None:
                recorded["proxy"].calls += 1
                recorded["proxy"].usage.append({"prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 15})
            if idx < len(turn_scripts):
                return turn_scripts[idx]
            return []

    def _make_proxy(**kwargs: Any) -> _FakeProxy:
        proxy = _FakeProxy(**kwargs)
        recorded["proxy"] = proxy
        return proxy

    fake_cli = pi_launcher.PiCliInfo(
        cli_path=tmp_path / "cli.js",
        package_dir=tmp_path,
        version_tuple=(0, 87, 0),
    )

    monkeypatch.setattr(eval_state, "StreamingBudgetProxy", _make_proxy)
    monkeypatch.setattr(pi_algorithm, "_make_kernel_class", lambda: _FakeKernel)
    monkeypatch.setattr(pi_launcher, "resolve_pi_cli", lambda *a, **kw: fake_cli)
    monkeypatch.setattr(
        pi_launcher,
        "build_isolated_command",
        lambda base, **_kw: types.SimpleNamespace(
            argv=list(base),
            metadata={"pi_version": "0.87.0", "isolation_mode_requested": "container", "isolation_mode_effective": "container"},
        ),
    )

    cfg = AttrDict(
        task=AttrDict(name="demo"),
        algorithm=AttrDict(
            iterations=1,
            max_model_calls=10,
            max_wall_seconds=60,
            thinking="medium",
            allow_agent_stop=False,
            evolution_arm="full",
            isolation_mode="container",
            enable_codemode=False,
            enable_python_tool=False,
            paired_evaluation=False,
        ),
        llm=AttrDict(api_key="local-key", model="mock-model", api_base="http://127.0.0.1:1", max_tokens=llm_max_tokens),
        run=AttrDict(output_dir=str(out)),
    )

    algo = pi_algorithm.CognitivePiAlgorithm.__new__(pi_algorithm.CognitivePiAlgorithm)
    algo.cfg = cfg
    algo.repo_root = tmp_path
    algo.output_dir = out

    def _fake_eval(_task: Any, cand_path: Path) -> dict[str, Any]:
        code = cand_path.read_text(encoding="utf-8")
        recorded["evaluated"].append((cand_path.name, code))
        return {
            "combined_score": 10.0 if "def solve_instance" in code else 0.0,
            "score": 10.0 if "def solve_instance" in code else 0.0,
            "relative_score": 10.0 if "def solve_instance" in code else 0.0,
            "valid": "def solve_instance" in code,
            "metrics": {"combined_score": 10.0 if "def solve_instance" in code else 0.0, "valid": 1.0},
        }

    algo._evaluate = _fake_eval
    task = _FakeTask(bench / "baseline" / "init.py")
    return algo, task, out, baseline_code, recorded


def test_run_sync_seeds_baseline_before_stage_and_defaults_max_tokens_16384(tmp_path, monkeypatch):
    submitted_code = "def solve_instance(instance):\n    return {'machine_schedules': [], 'v': 2}\n"
    submit_turn = [
        {
            "type": "tool_execution_end",
            "toolName": "submit_candidate",
            "isError": False,
            "result": {"details": {"frontier_pi_candidate": {"code": submitted_code, "decision": "test"}, "action_id": "a1"}},
        }
    ]
    algo, task, out, baseline_code, recorded = _setup_run_env(tmp_path, monkeypatch, [submit_turn], llm_max_tokens=None)

    algo._run_sync(task)

    assert (out / "candidates" / "candidate_000.py").read_text(encoding="utf-8") == baseline_code
    assert "# Fake Task Spec" not in (out / "candidates" / "candidate_000.py").read_text(encoding="utf-8")
    assert recorded["evaluated"][0] == ("candidate_000.py", baseline_code)

    models_cfg = json.loads((out / "harness_pi" / ".pi-agent" / "models.json").read_text(encoding="utf-8"))
    assert models_cfg["providers"]["frontier-pi"]["models"][0]["maxTokens"] == 16384


def test_run_sync_recovers_from_double_length_truncation_by_lowering_thinking(tmp_path, monkeypatch):
    length_turn = [
        {
            "type": "message_end",
            "message": {"role": "assistant", "stopReason": "length", "usage": {"output": 4096}},
        }
    ]
    recovered_code = "def solve_instance(instance):\n    return {'machine_schedules': [], 'recovered': True}\n"
    submit_turn = [
        {
            "type": "tool_execution_end",
            "toolName": "submit_candidate",
            "isError": False,
            "result": {"details": {"frontier_pi_candidate": {"code": recovered_code, "decision": "recovered"}, "action_id": "a2"}},
        }
    ]
    algo, task, _out, _baseline_code, recorded = _setup_run_env(
        tmp_path, monkeypatch, [length_turn, length_turn, submit_turn]
    )

    algo._run_sync(task)

    assert len(recorded["prompts"]) == 3
    assert "stopReason=length" in recorded["prompts"][1]
    assert "Thinking is temporarily disabled" in recorded["prompts"][2]
    assert recorded["thinking_levels"] == ["off", "medium"]
    assert any(name == "candidate_001.py" and code == recovered_code for name, code in recorded["evaluated"])


def test_run_sync_exhausted_length_emits_diagnostic_and_triggers_adapt(tmp_path, monkeypatch):
    length_turn = [
        {
            "type": "message_end",
            "message": {"role": "assistant", "stopReason": "length", "usage": {"output": 4096}},
        }
    ]
    algo, task, out, _baseline_code, recorded = _setup_run_env(
        tmp_path, monkeypatch, [length_turn, length_turn, length_turn], sync_adapt_due=True
    )

    algo._run_sync(task)

    assert recorded["thinking_levels"] == ["off", "medium"]
    assert recorded["adapt_called"] == 1
    public_events = [
        json.loads(line)
        for line in (out / "harness_pi" / "public-events.jsonl").read_text(encoding="utf-8").splitlines()
        if line.strip()
    ]
    receipts = [ev for ev in public_events if ev.get("type") == "receipt"]
    assert len(receipts) == 1
    assert receipts[0]["status"] == "unknown"
    assert receipts[0]["valid"] is False
    assert "stopReason=length" in receipts[0]["summary"]
    assert receipts[0]["diagnostic"] == "stopReason=length, output_tokens=4096"


def test_extract_evaluation_diagnostic_reads_artifacts_and_fallback():
    raw_with_artifacts = types.SimpleNamespace(
        metrics={"valid": 0.0, "baseline_failures": 5.0, "benchmark_returncode": 1.0},
        artifacts={
            "error_message": "ValueError: overlap\x00",
            "validate_detail": "abz5 overlap at t=12",
        },
    )
    diag = pi_algorithm.CognitivePiAlgorithm._extract_evaluation_diagnostic(
        raw_with_artifacts, raw_with_artifacts.metrics, valid=False
    )
    assert "ValueError: overlap" in diag
    assert "abz5 overlap at t=12" in diag
    assert "\x00" not in diag

    raw_stdout_only = types.SimpleNamespace(
        metrics={"valid": 0.0},
        artifacts={"baseline_stdout": "prefix\nAssertionError: bad schedule"},
    )
    stdout_diag = pi_algorithm.CognitivePiAlgorithm._extract_evaluation_diagnostic(
        raw_stdout_only, raw_stdout_only.metrics, valid=False
    )
    assert "AssertionError: bad schedule" in stdout_diag

    fallback_diag = pi_algorithm.CognitivePiAlgorithm._extract_evaluation_diagnostic(
        types.SimpleNamespace(metrics={"valid": 0.0, "baseline_failures": 5.0, "benchmark_returncode": 1.0, "timeout": 0.0}),
        {"valid": 0.0, "baseline_failures": 5.0, "benchmark_returncode": 1.0, "timeout": 0.0},
        valid=False,
    )
    assert fallback_diag == "invalid (baseline_failures=5, benchmark_returncode=1, timeout=0)"

    metric_diag = pi_algorithm.CognitivePiAlgorithm._extract_evaluation_diagnostic(
        types.SimpleNamespace(artifacts={"error_message": "ignored"}),
        {"validation_diagnostic": "explicit metric error"},
        valid=False,
    )
    assert metric_diag == "explicit metric error"


def test_complete_adapt_preserves_mutations(tmp_path):
    out = tmp_path / "out"
    state_dir = out / "harness_pi"
    state_dir.mkdir(parents=True)
    (state_dir / "evolution-latest.json").write_text(
        json.dumps(
            {
                "decision": "evolved",
                "note": "published tool",
                "mutations": ["reflect_component"],
                "changed_components": [{"kind": "tool", "name": "check_sched", "version": 1}],
                "sequence": 4,
            }
        ),
        encoding="utf-8",
    )
    (state_dir / "adapt-ack.json").write_text(json.dumps({"ok": True, "controls": {}}), encoding="utf-8")

    class _AckKernel:
        def send(self, *_args: Any, **_kwargs: Any) -> dict[str, Any]:
            return {"ok": True, "controls": {}}

    algo = pi_algorithm.CognitivePiAlgorithm.__new__(pi_algorithm.CognitivePiAlgorithm)
    algo.output_dir = out
    result = algo._complete_adapt(_AckKernel(), {"adapt_timeout_seconds": 30.0}, iteration=2)
    assert result["mutations"] == ["reflect_component"]
    handoff = json.loads((state_dir / "adapt-handoff.json").read_text(encoding="utf-8"))
    assert handoff["mutations"] == ["reflect_component"]


def test_result_json_updates_on_invalid_and_non_improving_evals(tmp_path):
    init_file = tmp_path / "init.py"
    init_file.write_text("def solve(): return 1\n", encoding="utf-8")
    tracker = eval_state.FrontierEvalTracker(
        tmp_path / "out",
        repo_root=tmp_path,
        target_score=None,
        paired_evaluation=False,
        best_confirmation_evaluations=1,
        max_artifact_retests=0,
        max_retests_per_artifact=0,
        max_consecutive_duplicates=3,
        plateau_switch_after=2,
        no_progress_stop_rounds=0,
        initial_artifact=init_file,
        model="mock-model",
        evolution_arm="full",
        iterations=5,
    )
    cand0 = tmp_path / "c0.py"
    cand0.write_text("def solve(): return 1\n", encoding="utf-8")
    rec0 = {"sha256": "aaa", "candidate_path": str(cand0)}
    tracker.note_submission(rec0)
    tracker.record_evaluation(rec0, {"valid": True, "score": 10.0, "metrics": {"combined_score": 10.0, "valid": 1.0}})
    assert json.loads((tmp_path / "out" / "result.json").read_text(encoding="utf-8"))["attempted_iterations"] == 1

    cand1 = tmp_path / "c1.py"
    cand1.write_text("def solve(): return 0\n", encoding="utf-8")
    rec1 = {"sha256": "bbb", "candidate_path": str(cand1)}
    tracker.note_submission(rec1)
    tracker.record_evaluation(rec1, {"valid": False, "score": None, "outcome": "evaluator", "diagnostic": "boom", "metrics": {"valid": 0.0}})
    res1 = json.loads((tmp_path / "out" / "result.json").read_text(encoding="utf-8"))
    assert res1["attempted_iterations"] == 2

    cand2 = tmp_path / "c2.py"
    cand2.write_text("def solve(): return 2\n", encoding="utf-8")
    rec2 = {"sha256": "ccc", "candidate_path": str(cand2)}
    tracker.note_submission(rec2)
    tracker.record_evaluation(rec2, {"valid": True, "score": 5.0, "metrics": {"combined_score": 5.0, "valid": 1.0}})
    res2 = json.loads((tmp_path / "out" / "result.json").read_text(encoding="utf-8"))
    assert res2["attempted_iterations"] == 3
    assert res2["best_score"] == 10.0


def test_remaining_turn_budget_reserves_settle_grace_for_long_runs():
    import math

    assert pi_algorithm._remaining_turn_budget(math.inf, 0.0, now=100.0) == math.inf
    # Short wall limits (<= 120s) keep at least 30s without subtracting the 45s grace.
    assert pi_algorithm._remaining_turn_budget(90.0, 0.0, now=10.0) == 80.0
    assert pi_algorithm._remaining_turn_budget(90.0, 0.0, now=85.0) == 30.0
    # Long wall limits (e.g. 3600s) reserve WALL_SETTLE_GRACE_S (45s) for final sync/settlement.
    assert pi_algorithm._remaining_turn_budget(3600.0, 0.0, now=3000.0) == 555.0
    assert pi_algorithm._remaining_turn_budget(3600.0, 0.0, now=3590.0) == 15.0


def test_advisory_trials_default_false_and_receipt_carries_parent_score():
    assert pi_algorithm.DEFAULTS["advisory_trials"] is False
    algo = pi_algorithm.CognitivePiAlgorithm.__new__(pi_algorithm.CognitivePiAlgorithm)
    receipt = algo._receipt_for(
        {"valid": True, "score": 84.0, "relative_score": 84.0, "decision": "evaluated", "metrics": {"elapsed_s": 1.2}},
        "deadbeef1234",
        iteration=5,
        no_progress_streak=0,
        parent_score=80.5,
        parent_sha="abc12345",
    )
    assert receipt["parent_score"] == 80.5
    assert receipt["parent_sha"] == "abc12345"


def test_minimal_closed_loop_defaults_and_fixed_arm_stays_clean(tmp_path):
    assert pi_algorithm.DEFAULTS["evolution_arm"] == "full"
    assert pi_algorithm.DEFAULTS["advisory_trials"] is False
    assert pi_algorithm.DEFAULTS["enable_python_tool"] is True
    assert pi_algorithm.DEFAULTS["enable_codemode"] is True
    assert pi_algorithm.DEFAULTS["codemode_prompt"] == "experiment"
    assert pi_algorithm.DEFAULTS["experiment_audit"] is True
    assert pi_algorithm.DEFAULTS["paired_evaluation"] is False

    def _write_for(arm: str) -> dict[str, Any]:
        algo = pi_algorithm.CognitivePiAlgorithm.__new__(pi_algorithm.CognitivePiAlgorithm)
        algo.cfg = AttrDict(algorithm=AttrDict(evolution_arm=arm))
        algo.repo_root = tmp_path
        out = tmp_path / arm
        ws = out / "ws"
        tf = out / "tf"
        ar = out / "ar"
        ht = out / "ht"
        sd = out / "state"
        for d in (ws, tf, ar, ht, sd):
            d.mkdir(parents=True, exist_ok=True)
        cfg_path = out / "frontier-pi-config.json"
        tracker = types.SimpleNamespace(
            status=lambda: {"best_score": None, "no_progress_streak": 0, "evaluated": 0},
            best_metrics={},
            evaluated_artifact_hashes=lambda: {},
            retest_budget_summary=lambda: {},
        )
        algo._write_config(
            cfg_path,
            state_dir=sd, workspace=ws, task_files=tf, archive_dir=ar,
            harness_tools=ht, output=out, target_name="candidate.py",
            task_text="optimize", tracker=tracker, parent={},
            history_row=None, history_rows=[], iteration=1, iterations=4,
            options={**pi_algorithm.DEFAULTS, "evolution_arm": arm},
        )
        return json.loads(cfg_path.read_text(encoding="utf-8"))

    full_cfg = _write_for("full")
    assert full_cfg["enable_python_tool"] is True
    assert full_cfg["experiment_audit"] is True
    assert full_cfg["advisory_trials"] is False

    fixed_cfg = _write_for("fixed")
    assert fixed_cfg["enable_python_tool"] is False
    assert fixed_cfg["experiment_audit"] is False


def test_eval_timeout_seconds_reads_frontier_evaluator_env(monkeypatch):
    algo = pi_algorithm.CognitivePiAlgorithm.__new__(pi_algorithm.CognitivePiAlgorithm)
    algo.cfg = {}
    monkeypatch.setenv("FRONTIER_EVAL_EVALUATOR_TIMEOUT_S", "600")
    monkeypatch.delenv("FRONTIER_EVAL_TIMEOUT_S", raising=False)
    monkeypatch.delenv("EVAL_TIMEOUT_S", raising=False)
    assert algo._eval_timeout_seconds() == 600.0
    monkeypatch.setenv("FRONTIER_EVAL_TIMEOUT_S", "120")
    assert algo._eval_timeout_seconds() == 600.0
    monkeypatch.delenv("FRONTIER_CANDIDATE_TIMEOUT_S", raising=False)
    monkeypatch.setenv("CANDIDATE_TIMEOUT_S", "240")
    assert algo._candidate_timeout_seconds() == 240.0
    monkeypatch.delenv("CANDIDATE_TIMEOUT_S", raising=False)
    monkeypatch.setenv("TASK_CANDIDATE_TIMEOUT_S", "240")
    assert algo._candidate_timeout_seconds() == 240.0
