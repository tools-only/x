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


def test_receipt_exposes_evaluated_parent_gain_only():
    algorithm = object.__new__(pi_algorithm.CognitivePiAlgorithm)
    entry = {"valid": True, "decision": "accepted", "relative_score": 1.02,
             "parent_score": 1.0, "metrics": {}}
    receipt = algorithm._receipt_for(entry, "sha", 2)
    assert receipt["delta_vs_parent"] == pytest.approx(0.02)
    assert "delta_vs_parent" not in algorithm._receipt_for({**entry, "parent_score": None}, "sha", 3)
    assert "delta_vs_parent" not in algorithm._receipt_for({**entry, "valid": False}, "sha", 4)


def test_receipt_for_exposes_submitted_evaluated_infra_error_and_noise():
    algorithm = object.__new__(pi_algorithm.CognitivePiAlgorithm)

    normal_entry = {"valid": True, "decision": "accepted", "relative_score": 1.0,
                     "metrics": {}, "noise": False}
    normal_receipt = algorithm._receipt_for(normal_entry, "sha", 2)
    assert normal_receipt["submitted"] is True
    assert normal_receipt["evaluated"] is True
    assert "infra_error" not in normal_receipt
    assert normal_receipt["noise"] is False

    exception_entry = {"valid": False, "score": None, "baseline": None,
                        "evaluation_source": "infra_fault", "outcome": "infra_fault",
                        "diagnostic": "evaluator error: boom", "metrics": {"elapsed_s": 0.1}}
    exception_receipt = algorithm._receipt_for(exception_entry, "sha", 3)
    assert exception_receipt["submitted"] is True
    assert exception_receipt["evaluated"] is False
    assert exception_receipt["infra_error"] is True
    assert "noise" not in exception_receipt

    timeout_entry = {"valid": False, "decision": "invalid_candidate", "relative_score": None,
                      "failure_kind": "timeout", "timed_out": True,
                      "metrics": {"elapsed_s": 30.0, "failure_kind": "timeout", "timed_out": True}}
    timeout_receipt = algorithm._receipt_for(timeout_entry, "sha", 4)
    assert timeout_receipt["submitted"] is True
    assert timeout_receipt["evaluated"] is True
    assert "infra_error" not in timeout_receipt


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


def test_complete_adapt_preserves_incomplete_with_mutations(tmp_path):
    out = tmp_path / "out"
    state_dir = out / "harness_pi"
    state_dir.mkdir(parents=True)
    (state_dir / "evolution-latest.json").write_text(
        json.dumps(
            {
                "decision": "incomplete",
                "termination_reason": "round_budget",
                "incomplete_tracks": ["strategy_l4_l5"],
                "note": "",
                "mutations": ["reflect_component"],
                "changed_components": [{"kind": "orchestration", "name": "p1", "version": 1}],
                "sequence": 6,
            }
        ),
        encoding="utf-8",
    )
    (state_dir / "adapt-ack.json").write_text(json.dumps({"ok": True, "controls": {}}), encoding="utf-8")

    class _AckKernel:
        def send(self, *_args: Any, **_kwargs: Any) -> dict[str, Any]:
            (state_dir / "adapt-ack.json").write_text(json.dumps({"ok": True, "controls": {}}), encoding="utf-8")
            return {"ok": True, "controls": {}}

    algo = pi_algorithm.CognitivePiAlgorithm.__new__(pi_algorithm.CognitivePiAlgorithm)
    algo.output_dir = out
    algo._adapt_history_rows = []
    result = algo._complete_adapt(_AckKernel(), {"adapt_timeout_seconds": 30.0}, iteration=3)
    assert result["decision"] == "incomplete"
    assert result["incomplete_with_mutations"] is True
    assert result["termination_reason"] == "round_budget"
    assert result["incomplete_tracks"] == ["strategy_l4_l5"]
    assert result["mutations"] == ["reflect_component"]
    handoff = json.loads((state_dir / "adapt-handoff.json").read_text(encoding="utf-8"))
    assert handoff["decision"] == "incomplete"
    assert handoff["incomplete_with_mutations"] is True
    assert algo._adapt_history_rows[0]["decision"] == "incomplete"
    assert algo._adapt_history_rows[0]["incomplete_with_mutations"] is True


def test_no_submission_and_keep_draft_plateau_accounting(tmp_path):
    init_file = tmp_path / "init.py"
    init_file.write_text("def solve(): return 1\n", encoding="utf-8")
    ws = tmp_path / "ws"
    ws.mkdir()
    target = ws / "init.py"
    target.write_text("def solve(): return 1\n", encoding="utf-8")
    task_files = tmp_path / "task_files"
    task_files.mkdir()
    archive = tmp_path / "archive"
    archive.mkdir()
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
    assert tracker.is_plateau_active() is False
    # Below plateau threshold: keep_draft has no plateau_suppressed_by.
    early = tracker.select_parent_for_submission(2, selection="keep_draft")
    assert early["applied"] == "keep_draft"
    assert early["plateau_active"] is False
    assert "plateau_suppressed_by" not in early

    e1 = tracker.note_no_submission(1, "turn ended without a submission", "timeout")
    assert e1["decision"] == "no_submission"
    assert e1["no_progress_streak"] == 1
    assert e1["plateau_active"] is False
    assert tracker.attempted_iterations == 1

    e2 = tracker.note_no_submission(2, "turn ended without a submission", "length", parent_selection=early)
    assert e2["no_progress_streak"] == 2
    assert e2["plateau_active"] is True
    assert tracker.attempted_iterations == 2

    res = json.loads((tmp_path / "out" / "result.json").read_text(encoding="utf-8"))
    assert res["attempted_iterations"] == 2
    assert res["plateau_switch_after"] == 2
    assert res["plateau_active"] is True
    history = [json.loads(line) for line in (tmp_path / "out" / "history.jsonl").read_text(encoding="utf-8").splitlines()]
    assert [row["decision"] for row in history] == ["no_submission", "no_submission"]

    # At/above threshold: keep_draft still preserves the draft, but reports plateau suppression.
    suppressed = tracker.select_parent_for_submission(3, selection="keep_draft")
    assert suppressed["applied"] == "keep_draft"
    assert suppressed["plateau_active"] is True
    assert suppressed["plateau_suppressed_by"] == "keep_draft"
    planned = tracker.plan_parent(3, selection="keep_draft")
    assert planned["applied"] == "keep_draft"
    assert planned["plateau_active"] is True
    assert planned["plateau_suppressed_by"] == "keep_draft"

    # State snapshot, runtime env, and prompt facts surface plateau state.
    algo = pi_algorithm.CognitivePiAlgorithm.__new__(pi_algorithm.CognitivePiAlgorithm)
    algo.cfg = types.SimpleNamespace(algorithm={})
    state_file = ws / ".frontier_state.json"
    algo._write_state_snapshot(
        state_file, workspace=ws, target_name="init.py", archive_dir=archive,
        staged_files=[], tracker=tracker, parent=suppressed, history_row=e2,
        history_rows=history, iteration=3, iterations=5,
    )
    snap = json.loads(state_file.read_text(encoding="utf-8"))
    assert snap["plateau_active"] is True
    assert snap["plateau_switch_after"] == 2
    assert snap["plateau_suppressed_by"] == "keep_draft"
    env = algo._build_runtime_env(
        workspace=ws, target_name="init.py", task_files=task_files, archive_dir=archive,
        state_file=state_file, staged_files=[], tracker=tracker, history_row=e2, iteration=3,
    )
    assert env["FRONTIER_NO_PROGRESS_STREAK"] == "2"
    assert env["FRONTIER_PLATEAU_ACTIVE"] == "true"
    prompt = algo._prompt_text("solve task", "init.py", tracker, suppressed, e2, 3, 5)
    assert "plateau_active=true" in prompt
    assert "plateau_suppressed_by=keep_draft" in prompt


def test_frontier_slice2_codeact_env_snapshot_slim_prompt_and_subprocess(tmp_path):
    import os
    import shutil
    import subprocess
    import sys

    init_file = tmp_path / "init.py"
    init_file.write_text("def solve(): return 1\n", encoding="utf-8")
    ws = tmp_path / "ws"
    work = ws / "work"
    task_files = ws / "task_files"
    archive = ws / ".archive"
    tools_dir = ws / ".harness_tools"
    for d in (work, task_files, archive, tools_dir):
        d.mkdir(parents=True)
    (ws / "init.py").write_text("def solve(): return 1\n", encoding="utf-8")
    (archive / "best.py").write_text("def solve(): return 1\n", encoding="utf-8")
    (archive / "last_draft_iter2.py").write_text("def solve(): return 99\n", encoding="utf-8")
    (work / "parallel_v2.py").write_text("def solve():\n    return 2\n", encoding="utf-8")
    src_ctx = Path(__file__).resolve().parents[1] / "packages" / "cognitive-harness" / "src" / "harness_ctx.py"
    shutil.copy2(src_ctx, tools_dir / "harness_ctx.py")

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
        iterations=10,
    )
    rows = []
    for i in range(1, 7):
        rows.append({
            "iteration": i, "sha256": f"{i:08x}abcdef", "valid": True,
            "decision": "accepted", "score": float(i), "relative_score": float(i),
            "metrics": {"elapsed_s": 12.5, "extra_big": "x" * 100},
            "validation_diagnostic": "D" * 600,
        })
    parent = {"parent": None, "requested": "best", "applied": "best", "candidate": "root"}
    algo = pi_algorithm.CognitivePiAlgorithm.__new__(pi_algorithm.CognitivePiAlgorithm)
    algo.cfg = types.SimpleNamespace(algorithm={})
    state_file = ws / ".frontier_state.json"
    algo._write_state_snapshot(
        state_file, workspace=ws, target_name="init.py", archive_dir=archive,
        staged_files=["spec.md"], tracker=tracker, parent=parent, history_row=rows[-1],
        history_rows=rows, iteration=7, iterations=10,
        last_overwritten_draft="./.archive/last_draft_iter2.py",
    )
    snap = json.loads(state_file.read_text(encoding="utf-8"))
    assert any(b["path"] == "work/parallel_v2.py" for b in snap["workspace_branches"])
    assert any(d["path"] == "./.archive/last_draft_iter2.py" for d in snap["draft_backups"])
    assert snap["last_overwritten_draft"] == "./.archive/last_draft_iter2.py"

    env = algo._build_runtime_env(
        workspace=ws, target_name="init.py", task_files=task_files, archive_dir=archive,
        state_file=state_file, staged_files=["spec.md"], tracker=tracker, history_row=rows[-1], iteration=7,
    )
    assert env["HARNESS_STATE_FILE"] == str(state_file.resolve())
    assert env["HARNESS_LEDGER_FILE"] == str((work / "experiment_ledger.jsonl").resolve())
    assert env["HARNESS_BRANCHES_DIR"] == str(work.resolve())
    assert env["HARNESS_BEST_FILE"] == str((archive / "best.py").resolve())
    assert str(tools_dir.resolve()) in env["PYTHONPATH"].split(os.pathsep)

    prompt = algo._prompt_text(
        "Optimize solver", "init.py", tracker, parent, rows[-1], 7, 10,
        staged_files=["spec.md"], codemode_active=True, history_rows=rows,
        last_overwritten_draft="./.archive/last_draft_iter2.py",
    )
    assert "Previous draft preserved at ./.archive/last_draft_iter2.py." in prompt
    assert "Recent official ledger:\n" in prompt
    ledger_section = prompt.split("Recent official ledger:\n", 1)[1].split("\n\n", 1)[0]
    assert len(ledger_section.splitlines()) <= 3
    assert "Previous official evaluation: " in prompt
    prev_section = prompt.split("Previous official evaluation: ", 1)[1].split("\n\n", 1)[0]
    assert len(prev_section) <= 500
    for token in ("FRONTIER_TARGET_FILE", "FRONTIER_STATE_FILE", "json.load", "./task_files/", "./.archive/best", "codemode", "submit_candidate", "harness_ctx"):
        assert token in prompt, f"missing expected prompt token: {token}"

    # End-to-end subprocess import & write/read through PYTHONPATH.
    sub_env = {**os.environ, **env}
    proc = subprocess.run(
        [
            sys.executable, "-c",
            "import json, harness_ctx as ctx; "
            "ctx.log_experiment(hypothesis='parallel restart', artifact='work/parallel_v2.py', lever_class='parallel', verdict='improved', conclusion='ok'); "
            "pv = ctx.plateau_view(); "
            "print(json.dumps({'count': pv['local_experiments_count'], 'levers': pv['tried_lever_classes'], 'branches': [b['path'] for b in pv['active_branches']]}))",
        ],
        cwd=str(ws), env=sub_env, capture_output=True, text=True, check=True, timeout=15,
    )
    payload = json.loads(proc.stdout.strip())
    assert payload == {"count": 1, "levers": ["parallel"], "branches": ["work/parallel_v2.py"]}
    assert "call submit_candidate once" in prompt


def test_keep_draft_bounded_escape_hatch_and_reset(tmp_path):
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
        max_consecutive_duplicates=5,
        plateau_switch_after=2,
        max_keep_draft_without_improvement=3,
        no_progress_stop_rounds=0,
        initial_artifact=init_file,
        model="mock-model",
        evolution_arm="full",
        iterations=10,
    )
    # Seed baseline best.
    rec0 = {"sha256": "aaa000", "candidate_path": str(init_file)}
    tracker.note_submission(rec0)
    tracker.record_evaluation(rec0, {"valid": True, "score": 10.0, "metrics": {"combined_score": 10.0, "valid": 1.0}})

    # First 3 non-improving keep_draft iterations keep the draft and track streak.
    for i in range(1, 4):
        sel = tracker.select_parent_for_submission(i + 1, selection="keep_draft")
        assert sel["applied"] == "keep_draft"
        cand = tmp_path / f"d{i}.py"
        cand.write_text(f"def solve(): return -{i}\n", encoding="utf-8")
        rec = {"sha256": f"ddd{i:03d}", "candidate_path": str(cand)}
        tracker.note_submission(rec)
        tracker.record_evaluation(
            rec,
            {"valid": True, "score": 5.0, "metrics": {"combined_score": 5.0, "valid": 1.0}},
            parent_selection=sel,
        )
        assert tracker.keep_draft_no_improve_streak == i

    # Preview reflects release without mutating.
    preview = tracker.plan_parent(5, selection="keep_draft")
    assert preview["reason"] == "plateau_exploration"
    assert preview["plateau_keep_draft_released"] is True
    assert tracker.plateau_switches == 0

    # Actual selection releases keep_draft to plateau exploration and resets streak.
    released = tracker.select_parent_for_submission(5, selection="keep_draft")
    assert released["reason"] == "plateau_exploration"
    assert released["plateau_keep_draft_released"] is True
    assert released["released_from"] == "keep_draft"
    assert released["keep_draft_no_improve_streak"] == 3
    assert tracker.plateau_switches == 1
    assert tracker.keep_draft_no_improve_streak == 0

    # Improvement resets keep_draft_no_improve_streak immediately.
    sel_k = tracker.select_parent_for_submission(6, selection="keep_draft")
    tracker.note_no_submission(6, "no sub", "", parent_selection=sel_k)
    assert tracker.keep_draft_no_improve_streak == 1
    better = tmp_path / "better.py"
    better.write_text("def solve(): return 100\n", encoding="utf-8")
    rec_b = {"sha256": "bbb999", "candidate_path": str(better)}
    tracker.note_submission(rec_b)
    tracker.record_evaluation(
        rec_b,
        {"valid": True, "score": 20.0, "metrics": {"combined_score": 20.0, "valid": 1.0}},
        parent_selection=sel_k,
    )
    assert tracker.keep_draft_no_improve_streak == 0


def test_baseline_root_duplicate_and_is_root_fix(tmp_path):
    init_file = tmp_path / "init.py"
    init_file.write_text("def solve(): return 1\n", encoding="utf-8")
    tracker = eval_state.FrontierEvalTracker(
        tmp_path / "out",
        repo_root=tmp_path,
        target_score=None,
        paired_evaluation=True,
        best_confirmation_evaluations=1,
        max_artifact_retests=1,
        max_retests_per_artifact=1,
        max_consecutive_duplicates=5,
        plateau_switch_after=0,
        no_progress_stop_rounds=0,
        initial_artifact=init_file,
        model="mock-model",
        evolution_arm="full",
        iterations=10,
    )
    import hashlib
    root_sha = hashlib.sha256(init_file.read_bytes()).hexdigest()
    root_rec = {"sha256": root_sha, "candidate_path": str(init_file)}
    assert tracker.note_submission(root_rec)["action"] == "evaluate"
    e0 = tracker.record_evaluation(root_rec, {"valid": True, "score": 100.0, "baseline": 100.0, "metrics": {"valid": 1.0}})
    assert e0["decision"] == "accepted"
    assert tracker.best_score == pytest.approx(1.0)

    # Better candidate raises best_score to 1.2.
    cand_file = tmp_path / "c1.py"
    cand_file.write_text("def solve(): return 2\n", encoding="utf-8")
    c1_rec = {"sha256": "cand111", "candidate_path": str(cand_file)}
    assert tracker.note_submission(c1_rec)["action"] == "evaluate"
    e1 = tracker.record_evaluation(c1_rec, {"valid": True, "score": 120.0, "baseline": 100.0, "metrics": {"valid": 1.0}})
    assert e1["decision"] == "accepted"
    assert tracker.best_score == pytest.approx(1.2)

    # Resubmitting unmodified root without retest_reason must be blocked as duplicate.
    dup = tracker.note_submission(dict(root_rec))
    assert dup["action"] == "skip"
    assert dup["reason"] == "duplicate_submission"

    # Even when re-evaluated via explicit retest_reason, root must NOT reset best_score down to 1.0.
    retest_plan = tracker.note_submission({**root_rec, "retest_reason": "sanity_recheck"})
    assert retest_plan.get("retest_allowed") is True
    plan2 = tracker.note_submission(dict(root_rec))
    assert plan2["action"] == "evaluate" and plan2["kind"] == "retest"
    e_root_re = tracker.record_evaluation(root_rec, {"valid": True, "score": 100.0, "baseline": 100.0, "metrics": {"valid": 1.0}})
    assert e_root_re["decision"] == "rejected_no_improvement"
    assert tracker.best_score == pytest.approx(1.2)


def test_slice4_state_snapshot_digest_inventory_run_health_and_budget(tmp_path):
    init_file = tmp_path / "init.py"
    init_file.write_text(
        "import os\nMAX_ITERS = 5\n\nclass Engine:\n    def step(self, x):\n        return x\n\ndef solve(data):\n    return data\n",
        encoding="utf-8",
    )
    ws = tmp_path / "ws"
    work = ws / "work"
    task_files = ws / "task_files"
    archive = ws / ".archive"
    for d in (work, task_files, archive):
        d.mkdir(parents=True)
    target = ws / "init.py"
    target.write_text(init_file.read_text(encoding="utf-8"), encoding="utf-8")
    (work / "alt_v1.py").write_text("def solve(): return 2\n", encoding="utf-8")
    (task_files / "spec.md").write_text("spec\n", encoding="utf-8")
    (archive / "best.py").write_text("def solve(): return 1\n", encoding="utf-8")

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
        iterations=10,
    )
    history_rows = [
        {"iteration": 0, "valid": True, "decision": "accepted", "score": 1.0, "metrics": {"elapsed_s": 4.2}},
        {"iteration": 1, "valid": False, "decision": "rejected"},
        {"iteration": 2, "valid": False, "decision": "duplicate_submission"},
        {"iteration": 3, "valid": False, "decision": "no_submission"},
        {"kind": "adapt_review", "decision": "incomplete", "incomplete_with_mutations": True},
    ]
    algo = pi_algorithm.CognitivePiAlgorithm.__new__(pi_algorithm.CognitivePiAlgorithm)
    algo.cfg = types.SimpleNamespace(algorithm={"eval_timeout_s": 60})
    state_file = ws / ".frontier_state.json"
    algo._write_state_snapshot(
        state_file, workspace=ws, target_name="init.py", archive_dir=archive,
        staged_files=["spec.md"], tracker=tracker,
        parent={"parent": None, "requested": "best", "applied": "best"},
        history_row=history_rows[0], history_rows=history_rows, iteration=4, iterations=10,
        remaining_model_calls=40, remaining_wall_s=300.0,
    )
    snap = json.loads(state_file.read_text(encoding="utf-8"))
    ad = snap["artifact_digest"]
    assert ad["path"] == "init.py"
    assert "os" in ad["imports"]
    assert "MAX_ITERS" in ad["constants"]
    assert any(s.startswith("class Engine [step]") for s in ad["symbols"])
    assert any(s.startswith("def solve(data)") for s in ad["symbols"])
    inv = snap["workspace_inventory"]
    assert inv["work_branches"] == 1
    assert inv["task_files"] == 1
    assert inv["archive_files"] == 1
    rh = snap["run_health"]
    assert rh["valid_evals"] == 1
    assert rh["invalid_evals"] == 1
    assert rh["duplicates"] == 1
    assert rh["no_submissions"] == 1
    assert rh["adapt_reviews"] == 1
    assert rh["incomplete_reviews"] == 1
    assert rh["incomplete_with_mutations"] == 1
    budget = snap["official_eval_budget"]
    assert budget["eval_timeout_s"] == 60
    assert budget["remaining_units"] == 6
    assert budget["remaining_model_calls"] == 40
    assert budget["remaining_wall_s"] == 300


def test_slice5a_snapshot_writes_solutions_edit_mix_radar(tmp_path):
    """Function-only: state snapshot carries solutions[], edit_mix, radar_frontier."""
    init_file = tmp_path / "init.py"
    init_file.write_text("def solve(): return 1\n", encoding="utf-8")
    ws = tmp_path / "ws"
    work = ws / "work"
    archive = ws / ".archive"
    for d in (work, archive):
        d.mkdir(parents=True)
    (work / "parallel_v2.py").write_text("def solve():\n    return 2\n", encoding="utf-8")
    (ws / "init.py").write_text("def solve(): return 1\n", encoding="utf-8")
    (archive / "last_draft_iter2.py").write_text("def solve(): return 99\n", encoding="utf-8")
    (archive / "candidate_001.py").write_text("K = 1\ndef solve():\n    return K\n", encoding="utf-8")
    (archive / "candidate_002.py").write_text("K = 2\ndef solve():\n    return K\n", encoding="utf-8")
    (archive / "candidate_003.py").write_text("K = 2\ndef helper():\n    return 1\ndef solve():\n    return helper() + K\n", encoding="utf-8")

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
        iterations=10,
    )
    src_rows = [
        (1, "11111111abcdef", 1.0, 5.0, ".archive/candidate_001.py",
         "K = 1\ndef solve():\n    return K\n"),
        (2, "22222222abcdef", 2.0, 20.0, ".archive/candidate_002.py",
         "K = 2\ndef solve():\n    return K\n"),
        (3, "33333333abcdef", 3.0, 30.0, ".archive/candidate_003.py",
         "K = 2\ndef helper():\n    return 1\ndef solve():\n    return helper() + K\n"),
    ]
    rows = []
    prev_struct = pi_algorithm._structure_snapshot("def solve(): return 1\n")
    for iteration, sha, score, elapsed, archive_file, code in src_rows:
        cur_struct = pi_algorithm._structure_snapshot(code)
        delta = pi_algorithm._structure_delta(prev_struct, cur_struct, 1, 1)
        rows.append({
            "iteration": iteration, "sha256": sha, "valid": True, "decision": "accepted",
            "score": score, "relative_score": score,
            "artifact_path": str(ws / archive_file),
            "metrics": {"elapsed_s": elapsed, "cases": {"a": {"score": score}}},
            "archive_file": archive_file,
            "structure": cur_struct, "structure_delta": delta,
            "code_bytes": len(code.encode("utf-8")),
            "parent_iter": iteration - 1 if iteration > 1 else None,
            "parent_score": {1: None, 2: 1.0, 3: 2.0}[iteration],
            "parent": {1: None, 2: "11111111abcdef", 3: "22222222abcdef"}[iteration],
        })
        prev_struct = cur_struct
    parent = {"parent": None, "requested": "best", "applied": "best", "candidate": "root"}
    algo = pi_algorithm.CognitivePiAlgorithm.__new__(pi_algorithm.CognitivePiAlgorithm)
    algo.cfg = types.SimpleNamespace(algorithm={"eval_timeout_s": 60.0, "emit_derived_ledger_views": True})
    state_file = ws / ".frontier_state.json"
    algo._write_state_snapshot(
        state_file, workspace=ws, target_name="init.py", archive_dir=archive,
        staged_files=["spec.md"], tracker=tracker, parent=parent, history_row=rows[-1],
        history_rows=rows, iteration=4, iterations=10,
        last_overwritten_draft="./.archive/last_draft_iter2.py",
    )
    snap = json.loads(state_file.read_text(encoding="utf-8"))
    assert any(b["path"] == "work/parallel_v2.py" for b in snap["workspace_branches"])
    assert any(d["path"] == "./.archive/last_draft_iter2.py" for d in snap["draft_backups"])
    assert snap["last_overwritten_draft"] == "./.archive/last_draft_iter2.py"
    ad = snap["artifact_digest"]
    assert ad["path"] == "init.py"
    inv = snap["workspace_inventory"]
    assert inv["work_branches"] == 1
    assert inv["task_files"] == 0
    assert inv["archive_files"] == 4
    sols = snap.get("solutions") or []
    assert [s.get("iter") for s in sols] == [1, 2, 3], sols
    assert all(s.get("archive_file", "").startswith(".archive/") for s in sols)
    kinds = {s.get("iter"): s.get("change_kind") for s in sols}
    assert kinds[2] == "constants_only", kinds
    assert kinds[3] == "structural_edit", kinds
    assert all(isinstance(s.get("eval_budget_pct"), (int, float)) for s in sols)
    assert next(s for s in sols if s["iter"] == 3)["gain_per_100s"] is not None
    em = snap.get("edit_mix")
    assert isinstance(em, dict) and em.get("total"), em
    assert sum(em["total"].values()) == 3, em
    assert sum(em["recent_4"].values()) == 3, em
    radar = snap.get("radar_frontier")
    assert isinstance(radar, dict) and radar
    anchors = snap.get("pareto_anchors") or []
    tags = [a.get("tag") for a in anchors if isinstance(a, dict) and a.get("tag")]
    assert "fast_high" in tags or "compact_high" in tags or "distinct_branch" in tags, anchors
    dumped = json.dumps(snap, ensure_ascii=False).lower()
    for banned in ("workflow memo", "solver hint"):
        assert banned not in dumped


def test_slice5a_structure_snapshot_and_change_kind():
    """Function-only: AST structure snapshot + four change_kind classification."""
    s0 = pi_algorithm._structure_snapshot("def solve():\n    return 1\n")
    assert s0["symbols"] and s0["symbols"][0]["name"] == "solve"

    s1 = pi_algorithm._structure_snapshot("def solve():\n    return 2\n")
    d_const = pi_algorithm._structure_delta(s0, s1, 0, 0)
    assert d_const["change_kind"] == "body_edit", d_const

    s2 = pi_algorithm._structure_snapshot("import os\nK = 2\ndef solve():\n    return K\n")
    d_init = pi_algorithm._structure_delta(s0, s2, 1, 0)
    assert d_init["change_kind"] == "structural_edit", d_init

    s3 = pi_algorithm._structure_snapshot("import os\ndef solve():\n    return 3\n")
    d_import = pi_algorithm._structure_delta(s0, s3, 1, 0)
    assert d_import["change_kind"] == "structural_edit", d_import

    d_init2 = pi_algorithm._structure_delta(None, s0, 1, 0)
    assert d_init2["change_kind"] == "initial", d_init2
    d_const2 = pi_algorithm._structure_delta(
        s0, pi_algorithm._structure_snapshot("K = 1\ndef solve():\n    return K\n"), 0, 0
    )
    assert d_const2["change_kind"] in ("constants_only", "body_edit"), d_const2


def test_slice5b_sample_host_load_and_public_breakdown():
    """Function-only: sample_host_load returns numeric load/cpus; breakdown is bounded."""
    hl = pi_algorithm._sample_host_load()
    assert isinstance(hl, dict)
    assert set(hl) == {"load_1m", "host_cpus"}, hl
    assert hl["host_cpus"] is None or isinstance(hl["host_cpus"], int)
    assert hl["load_1m"] is None or isinstance(hl["load_1m"], float)

    raw = {
        "metrics": {"cases": {f"case_{i}": {"score": i / 100} for i in range(50)}},
        "artifacts": {"stdout": "x" * 9000, "traceback": "tb"},
    }
    pb = pi_algorithm._extract_public_breakdown(raw, raw["metrics"])
    assert isinstance(pb, dict)
    assert "stdout" not in pb and "traceback" not in pb
    assert pb.get("truncated") is True or pb.get("cases") is not None
    assert len(__import__("json").dumps(pb, ensure_ascii=False)) <= 4500


def test_slice5b_ctx_profile_and_run_bench(tmp_path):
    """Function-only: harness_ctx exposes ctx.profile() and ctx.run_bench()."""
    src = Path(__file__).resolve().parents[1] / "packages" / "cognitive-harness" / "src" / "harness_ctx.py"
    text = src.read_text(encoding="utf-8")
    assert "def profile(" in text
    assert "def run_bench(" in text
    assert "cProfile" in text
    assert "median" in text


def test_slice6_derive_task_demands(tmp_path):
    """Function-only: _derive_task_demands produces factual signals without solver hints."""
    ledger = tmp_path / "work" / "experiment_ledger.jsonl"
    ledger.parent.mkdir(parents=True)
    ledger.write_text(
        __import__("json").dumps({
            "source": "local_agent", "bench": {"score_stats": {"spread": 0.45}},
        }) + "\n" + __import__("json").dumps({
            "source": "local_agent", "entry_type": "task_need", "scope": "engineering",
            "summary": "need faster checker", "iteration": 3,
        }) + "\n",
        encoding="utf-8",
    )
    solutions = [
        {"iter": 1, "valid": True, "score": 90.0, "delta_vs_parent": None, "eval_budget_pct": 40.0,
         "structure_delta": {"change_kind": "initial"}},
        {"iter": 2, "valid": True, "score": 91.0, "delta_vs_parent": 1.0, "eval_budget_pct": 70.0,
         "structure_delta": {"change_kind": "constants_only"}},
        {"iter": 3, "valid": True, "score": 91.2, "delta_vs_parent": 0.2, "eval_budget_pct": 91.5,
         "structure_delta": {"change_kind": "constants_only"}},
    ]
    eval_rows = [
        {"valid": False, "decision": "invalid_candidate"},
        {"valid": False, "decision": "invalid_candidate"},
    ]
    demands = pi_algorithm.CognitivePiAlgorithm._derive_task_demands(
        solutions,
        {"total": {}, "recent_4": {}},
        {"headroom_s": 51.0},
        {"invalid_evals": 2},
        ledger,
        eval_rows,
        iteration=3,
    )
    kinds = {d["kind"] for d in demands}
    assert "eval_wall_crowding" in kinds
    assert "constants_only_streak" in kinds
    assert "recurring_invalid" in kinds
    assert "local_bench_high_spread" in kinds
    assert "task_note_need" in kinds


def test_loop1_plateau_capability_gap_and_urgent_spread(tmp_path):
    """Loop 1: plateau_capability_gap fires on stalled valid runs, suppressed by recurring_invalid; spread > |delta| is urgent."""
    ledger = tmp_path / "work" / "experiment_ledger.jsonl"
    ledger.parent.mkdir(parents=True)
    ledger.write_text(
        __import__("json").dumps({
            "source": "local_agent", "bench": {"score_stats": {"spread": 0.2}},
        }) + "\n",
        encoding="utf-8",
    )
    stalled_solutions = [
        {"iter": 1, "valid": True, "score": 99.90, "delta_vs_parent": None, "eval_budget_pct": 40.0,
         "structure_delta": {"change_kind": "initial"}},
        {"iter": 2, "valid": True, "score": 99.94, "delta_vs_parent": 0.04, "eval_budget_pct": 42.0,
         "structure_delta": {"change_kind": "body_edit"}},
    ]
    demands = pi_algorithm.CognitivePiAlgorithm._derive_task_demands(
        stalled_solutions,
        {"total": {}, "recent_4": {}},
        {"headroom_s": 100.0},
        {"invalid_evals": 0},
        ledger,
        [{"valid": True}, {"valid": True}],
        iteration=4,
        no_progress_streak=2,
        plateau_switch_after=2,
        workspace_branches=[{"path": "work/alt.py"}],
    )
    by_kind = {d["kind"]: d for d in demands}
    assert "plateau_capability_gap" in by_kind
    assert by_kind["plateau_capability_gap"]["scope"] == "engineering"
    assert by_kind["plateau_capability_gap"]["urgent"] is True
    assert "work_branches=1" in by_kind["plateau_capability_gap"]["fact"]
    assert "local_bench_high_spread" in by_kind
    assert by_kind["local_bench_high_spread"]["urgent"] is True

    # Negative case 1: recurring_invalid suppresses plateau_capability_gap
    inv_demands = pi_algorithm.CognitivePiAlgorithm._derive_task_demands(
        stalled_solutions,
        {"total": {}, "recent_4": {}},
        {"headroom_s": 100.0},
        {"invalid_evals": 2},
        ledger,
        [{"valid": False, "decision": "invalid"}, {"valid": False, "decision": "invalid"}],
        iteration=4,
        no_progress_streak=2,
        plateau_switch_after=2,
    )
    inv_kinds = {d["kind"] for d in inv_demands}
    assert "recurring_invalid" in inv_kinds
    assert "plateau_capability_gap" not in inv_kinds

    # Negative case 2: healthy improving run (no_progress_streak=0) does not fire plateau_capability_gap
    healthy = pi_algorithm.CognitivePiAlgorithm._derive_task_demands(
        stalled_solutions,
        {"total": {}, "recent_4": {}},
        {"headroom_s": 100.0},
        {"invalid_evals": 0},
        ledger,
        [{"valid": True}, {"valid": True}],
        iteration=2,
        no_progress_streak=0,
        plateau_switch_after=2,
    )
    assert "plateau_capability_gap" not in {d["kind"] for d in healthy}

    # Verify the legacy Starter Pack still exposes ctx.note_need
    class _FakeTracker:
        def status(self):
            return {"best_score": 99.94, "no_progress_streak": 2, "evaluated": 2, "plateau_active": True}

    algo = object.__new__(pi_algorithm.CognitivePiAlgorithm)
    algo.cfg = type("Cfg", (), {"algorithm": {"starter_pack": True}})()
    algo._eval_timeout_seconds = lambda: 60.0
    algo._host_hardware_facts = lambda: {}
    algo._compact_eval_summary = lambda row: None
    algo._format_official_ledger = lambda rows, limit=3: []
    prompt = algo._prompt_text("Optimize", "solver.py", _FakeTracker(), {"requested": "best", "applied": "best"}, None, 3, 10)
    assert "ctx.note_need" in prompt


def test_loop2_pi_algorithm_emits_control_consumptions_for_parent_selection():
    """Loop 2: pi_algorithm attaches control_consumptions when parentSelection is explicitly controlled."""
    src = Path(pi_algorithm.__file__).read_text(encoding="utf-8")
    assert 'input_event["control_consumptions"]' in src
    assert '"control": "parentSelection"' in src
    assert "parent_control_explicit" in src


def test_loop3_defaults_duplicate_recovery_and_l4l5_strategy_prompt():
    """Loop 3: tightened duplicate breaker, repeat cap, duplicate-specific retry nudge, and 4-lever L4-L5 prompt."""
    assert pi_algorithm.DEFAULTS["max_consecutive_duplicates"] == 2
    assert pi_algorithm.DEFAULTS["max_identical_tool_repeats"] == 4
    algo_src = Path(pi_algorithm.__file__).read_text(encoding="utf-8")
    assert "blocked_dup_first = _extract_blocked_duplicate_path(turn_events)" in algo_src
    assert "Do NOT call submit_candidate again on unchanged bytes" in algo_src
    prompt_path = Path(pi_algorithm.__file__).resolve().parent / "pi_adapt_prompt_strategy.md"
    prompt_text = prompt_path.read_text(encoding="utf-8")
    assert "4-lever toolbox" in prompt_text
    for token in ("parentSelection", "subagent", "consult", "method_loop", "workflow-ts-v1", "active_workflow", "available_subagents", "method_priors"):
        assert token in prompt_text, f"missing {token!r} in pi_adapt_prompt_strategy.md"


def test_loop4_summarize_usage_cost_and_nested_cache_tokens(tmp_path):
    """Loop 4: cost summary never disguises unpriced runs as $0.00; handles reported and estimated modes."""
    from frontier_engineering import eval_state

    # Unpriced when provider sends no positive cost and no env rates
    unpriced = eval_state.summarize_usage_cost(
        {"prompt_tokens": 1000, "completion_tokens": 200, "cached_tokens": 400, "total_tokens": 1200},
        env={},
    )
    assert unpriced["cost_status"] == "unpriced"
    assert unpriced["reported_cost_usd"] is None
    assert unpriced["effective_cost_usd"] is None

    # Estimated when env rates are supplied
    est = eval_state.summarize_usage_cost(
        {"prompt_tokens": 1_000_000, "completion_tokens": 500_000, "cached_tokens": 200_000, "total_tokens": 1_500_000},
        env={"HARNESS_INPUT_COST_PER_1M": "1.0", "HARNESS_OUTPUT_COST_PER_1M": "2.0", "HARNESS_CACHED_COST_PER_1M": "0.1"},
    )
    assert est["cost_status"] == "estimated"
    assert est["estimated_cost_usd"] == pytest.approx(0.8 + 0.02 + 1.0, abs=1e-6)

    # Reported when positive cost is present
    rep = eval_state.summarize_usage_cost(
        {"prompt_tokens": 100, "completion_tokens": 50, "cost": {"total": 0.0123}},
        env={},
    )
    assert rep["cost_status"] == "reported"
    assert rep["reported_cost_usd"] == pytest.approx(0.0123, abs=1e-6)

    # record_model_usage accumulates nested cached_tokens and positive cost
    tracker = eval_state.FrontierEvalTracker(output_dir=tmp_path, max_consecutive_duplicates=2)
    tracker.record_model_usage(
        calls=1,
        usage={
            "prompt_tokens": 1000,
            "completion_tokens": 100,
            "total_tokens": 1100,
            "prompt_tokens_details": {"cached_tokens": 300},
            "cost": {"total": 0.005},
        },
    )
    assert tracker.usage["cached_tokens"] == 300
    assert tracker.usage["reported_cost_usd"] == pytest.approx(0.005, abs=1e-6)


def test_run_sync_syncs_proxy_upstream_errors_into_failed_model_calls(tmp_path, monkeypatch):
    algo, task, out, _baseline_code, recorded = _setup_run_env(
        tmp_path,
        monkeypatch,
        [[
            {"type": "message_end", "message": {"role": "assistant", "stopReason": "error", "errorMessage": "502 upstream_unreachable"}},
        ]],
    )
    orig_make = eval_state.StreamingBudgetProxy

    def _erroring_proxy(**kwargs: Any):
        proxy = orig_make(**kwargs)
        proxy.upstream_errors = 0
        proxy.telemetry_summary = lambda: {
            "calls": proxy.calls, "refunded_calls": 1, "upstream_errors": proxy.upstream_errors,
            "upstream_timeouts": 0, "upstream_5xx": proxy.upstream_errors, "upstream_retries": 2,
        }
        return proxy

    monkeypatch.setattr(eval_state, "StreamingBudgetProxy", _erroring_proxy)

    orig_kernel_cls = pi_algorithm._make_kernel_class()

    class _ErrKernel(orig_kernel_cls):
        def wait_for_agent_events(self, **kw: Any):
            if recorded["proxy"] is not None:
                recorded["proxy"].upstream_errors += 1
            return super().wait_for_agent_events(**kw)

    monkeypatch.setattr(pi_algorithm, "_make_kernel_class", lambda: _ErrKernel)

    algo._run_sync(task)
    result_disk = json.loads((out / "result.json").read_text(encoding="utf-8"))
    assert result_disk["failed_model_calls"] >= 1
    run_meta = json.loads((out / "run_meta.json").read_text(encoding="utf-8"))
    assert run_meta["proxy_telemetry"]["upstream_errors"] >= 1
    assert run_meta["proxy_telemetry"]["upstream_retries"] == 2


def test_run_sync_isolates_provider_502_as_environment_error(tmp_path, monkeypatch):
    algo, task, out, _baseline_code, _recorded = _setup_run_env(
        tmp_path,
        monkeypatch,
        [[
            {"type": "message_end", "message": {"role": "assistant", "stopReason": "error", "errorMessage": "502 upstream_unreachable"}},
        ]],
        sync_adapt_due=False,
    )
    algo._run_sync(task)
    public_events = [
        json.loads(line)
        for line in (out / "harness_pi" / "public-events.jsonl").read_text(encoding="utf-8").splitlines()
        if line.strip()
    ]
    receipts = [ev for ev in public_events if ev.get("type") == "receipt"]
    assert receipts
    last = receipts[-1]
    assert last["status"] == "environment_error"
    assert last["infra_error"] is True
    assert "502" in last.get("diagnostic", "")


def test_run_sync_passes_run_scope_and_cpu_quota_to_runtime_env(tmp_path, monkeypatch):
    algo, task, out, _baseline_code, _recorded = _setup_run_env(
        tmp_path,
        monkeypatch,
        [[
            {"type": "message_end", "message": {"role": "assistant", "stopReason": "stop"}},
        ]],
    )
    algo.cfg.algorithm["cpu_quota"] = 8
    algo.cfg.algorithm["blas_threads"] = 2
    algo._run_sync(task)
    cfg_payload = json.loads((out / "harness_pi" / "frontier-pi-config.json").read_text(encoding="utf-8"))
    rt_env = cfg_payload["runtime_env"]
    assert rt_env["FRONTIER_RUN_SCOPE"].startswith("frontier-")
    assert rt_env["FRONTIER_CPU_QUOTA"] == "8"
    assert rt_env["FRONTIER_BLAS_THREADS"] == "2"
    assert rt_env["OMP_NUM_THREADS"] == "2"
    assert int(rt_env["FRONTIER_HOST_CPUS"]) <= 8
    assert cfg_payload["max_consecutive_provider_errors"] == 5
    run_meta = json.loads((out / "run_meta.json").read_text(encoding="utf-8"))
    assert run_meta["run_scope"] == rt_env["FRONTIER_RUN_SCOPE"]
    assert run_meta["cpu_quota"] == 8
    assert run_meta["blas_threads"] == 2


def test_run_sync_writes_async_job_config_defaults_and_overrides(tmp_path, monkeypatch):
    algo, task, out, _baseline_code, _recorded = _setup_run_env(
        tmp_path,
        monkeypatch,
        [[
            {"type": "message_end", "message": {"role": "assistant", "stopReason": "stop"}},
        ]],
    )
    algo._run_sync(task)
    cfg_payload = json.loads((out / "harness_pi" / "frontier-pi-config.json").read_text(encoding="utf-8"))
    assert cfg_payload["enable_async_jobs"] is True
    assert cfg_payload["max_concurrent_jobs"] == 2
    assert cfg_payload["max_job_wall_seconds"] == 600
    assert cfg_payload["max_job_wait_seconds"] == 60
    assert cfg_payload["block_long_sleep_seconds"] == 60

    algo.cfg.algorithm["enable_async_jobs"] = False
    algo.cfg.algorithm["max_concurrent_jobs"] = 3
    algo._run_sync(task)
    cfg_override = json.loads((out / "harness_pi" / "frontier-pi-config.json").read_text(encoding="utf-8"))
    assert cfg_override["enable_async_jobs"] is False
    assert cfg_override["max_concurrent_jobs"] == 3


def test_dir1_complete_adapt_dual_pass_timeout_and_stale_sequence_guard(tmp_path):
    algo = pi_algorithm.CognitivePiAlgorithm.__new__(pi_algorithm.CognitivePiAlgorithm)
    state_dir = tmp_path / "harness_pi"
    state_dir.mkdir(parents=True, exist_ok=True)
    algo._state_dir = lambda: state_dir
    algo._adapt_history_rows = []
    algo._adapt_tracker = None

    # Write stale evolution-latest.json from sequence 2 while current boundary is sequence 4.
    (state_dir / "evolution-latest.json").write_text(json.dumps({
        "sequence": 2,
        "decision": "evolved",
        "note": "stale note",
        "changed_components": [{"kind": "skill", "name": "old", "version": 1}],
    }), encoding="utf-8")

    seen_timeouts: list[float] = []
    def _fake_adapt(_kernel: Any, timeout: float):
        seen_timeouts.append(timeout)
        return {"ok": True, "controls": {}}
    algo._adapt = _fake_adapt

    res = algo._complete_adapt(object(), {"sequence": 4, "adapt_timeout_seconds": 60.0, "extra_strategy_pass": True}, iteration=2)
    assert seen_timeouts == [135.0]
    assert res["decision"] == "incomplete"
    assert res["termination_reason"] == "adapt_rpc_timeout_or_stale"
    assert res["changed_components"] == []


def test_dir1_resolve_resource_quota_defaults(monkeypatch):
    import os
    monkeypatch.delenv("FRONTIER_CPU_QUOTA", raising=False)
    monkeypatch.delenv("FRONTIER_BLAS_THREADS", raising=False)
    monkeypatch.delenv("FRONTIER_CONCURRENCY", raising=False)
    monkeypatch.delenv("FRONTIER_QUEUE_WORKERS", raising=False)
    monkeypatch.setattr(os, "cpu_count", lambda: 64)

    q, b = pi_algorithm._resolve_resource_quota({})
    assert q is None
    assert b == 4

    monkeypatch.setenv("FRONTIER_CONCURRENCY", "4")
    q2, b2 = pi_algorithm._resolve_resource_quota({})
    assert q2 == 16
    assert b2 is None

    # Explicit opt-out with blas_threads=0 disables default capping.
    monkeypatch.delenv("FRONTIER_CONCURRENCY", raising=False)
    q3, b3 = pi_algorithm._resolve_resource_quota({"blas_threads": 0})
    assert q3 is None
    assert b3 is None


def test_dir1_run_sync_infra_error_exempts_tracker_counters(tmp_path, monkeypatch):
    algo, task, out, _baseline_code, _recorded = _setup_run_env(
        tmp_path,
        monkeypatch,
        [[
            {"type": "message_end", "message": {"role": "assistant", "stopReason": "error", "errorMessage": "502 upstream_unreachable"}},
        ]],
        sync_adapt_due=False,
    )
    algo._run_sync(task)
    history_lines = [json.loads(line) for line in (out / "history.jsonl").read_text(encoding="utf-8").splitlines() if line.strip()]
    infra_rows = [r for r in history_lines if r.get("infra_error") is True]
    assert len(infra_rows) >= 1
    assert infra_rows[0]["decision"] == "environment_error"
    assert infra_rows[0]["no_progress_streak"] == 0
    public_events = [json.loads(line) for line in (out / "harness_pi" / "public-events.jsonl").read_text(encoding="utf-8").splitlines() if line.strip()]
    receipts = [ev for ev in public_events if ev.get("type") == "receipt"]
    assert receipts and receipts[-1]["no_progress_streak"] == 0
    result_disk = json.loads((out / "result.json").read_text(encoding="utf-8"))
    assert result_disk.get("evaluated_candidates", 0) == 0


def test_run_sync_consecutive_infra_errors_abort_with_circuit_open(tmp_path, monkeypatch):
    algo, task, out, _baseline_code, _recorded = _setup_run_env(
        tmp_path,
        monkeypatch,
        [[
            {"type": "message_end", "message": {"role": "assistant", "stopReason": "error", "errorMessage": "503 upstream_circuit_open"}},
        ]] * 5,
        sync_adapt_due=False,
    )
    algo.cfg.algorithm.max_consecutive_provider_errors = 2
    algo.cfg.algorithm.iterations = 6
    algo._run_sync(task)
    result_disk = json.loads((out / "result.json").read_text(encoding="utf-8"))
    assert result_disk["stop_reason"] == "provider_error_circuit_open"
    assert result_disk["completed"] is False
    assert "consecutive_infra_errors=2" in result_disk["stop_detail"]
    history_lines = [json.loads(line) for line in (out / "history.jsonl").read_text(encoding="utf-8").splitlines() if line.strip()]
    infra_rows = [r for r in history_lines if r.get("infra_error") is True]
    assert len(infra_rows) == 2


def test_prompt_text_includes_codeact_facts_and_codemode_contract(tmp_path):
    algo = pi_algorithm.CognitivePiAlgorithm.__new__(pi_algorithm.CognitivePiAlgorithm)
    tracker = types.SimpleNamespace(
        status=lambda: {"best_score": 90.0, "no_progress_streak": 0, "evaluated": 1, "plateau_active": False},
        best_metrics={},
    )
    prompt = algo._prompt_text(
        "Solve task",
        "solver.py",
        tracker,
        {"requested": "best", "applied": "best"},
        None,
        1,
        10,
        staged_files=[],
        codemode_active=True,
        starter_pack=True,
    )
    assert "codeact=ctx.solutions()" in prompt
    assert "ctx.task_state()" in prompt
    assert "ctx.proposals()" in prompt
    assert "do NOT `JSON.parse` tool results" in prompt
    assert "await tools.bash({command:" in prompt


def test_dir2_evaluate_classifies_timeout_vs_evaluator_error(tmp_path):
    algo = pi_algorithm.CognitivePiAlgorithm.__new__(pi_algorithm.CognitivePiAlgorithm)
    algo._eval_timeout_seconds = lambda: 100.0
    algo._extract_evaluation_diagnostic = lambda raw, metrics, valid: str(metrics.get("diagnostic") or "")

    class _Task:
        def __init__(self, res):
            self._res = res
        def evaluate_program(self, _cand):
            return self._res

    cand = tmp_path / "c.py"
    cand.write_text("x = 1\n", encoding="utf-8")

    timeout_out = algo._evaluate(_Task({"valid": False, "diagnostic": "candidate timed out after 100s"}), cand)
    assert timeout_out["failure_kind"] == "timeout"
    assert timeout_out["timed_out"] is True
    assert timeout_out["metrics"]["failure_kind"] == "timeout"

    err_out = algo._evaluate(_Task({"valid": False, "diagnostic": "SyntaxError: bad indent"}), cand)
    assert err_out["failure_kind"] == "evaluator_error"
    assert err_out["timed_out"] is False


def test_dir2_state_snapshot_recent_score_deltas_and_review_mode(tmp_path, monkeypatch):
    algo, task, out, _baseline_code, _recorded = _setup_run_env(
        tmp_path,
        monkeypatch,
        [[
            {"type": "message_end", "message": {"role": "assistant", "stopReason": "stop"}},
        ]],
    )
    algo._run_sync(task)
    cfg_default = json.loads((out / "harness_pi" / "frontier-pi-config.json").read_text(encoding="utf-8"))
    assert cfg_default["review_mode"] == "unified"

    algo.cfg.algorithm["review_mode"] = "dual_track"
    algo._run_sync(task)
    cfg_dual = json.loads((out / "harness_pi" / "frontier-pi-config.json").read_text(encoding="utf-8"))
    assert cfg_dual["review_mode"] == "dual_track"
    run_meta = json.loads((out / "run_meta.json").read_text(encoding="utf-8"))
    assert run_meta["review_mode"] == "dual_track"

    # Verify _write_state_snapshot emits recent_score_deltas and run_health.timeout_invalids.
    class _FakeTracker:
        def status(self):
            return {"best_score": 126.01, "no_progress_streak": 2, "plateau_active": True, "evaluated": 3}
    state_file = tmp_path / "state.json"
    ws = tmp_path / "ws"
    arch = tmp_path / "arch"
    ws.mkdir(exist_ok=True)
    arch.mkdir(exist_ok=True)
    target = ws / "solver.py"
    target.write_text("x = 1\n", encoding="utf-8")
    algo._write_state_snapshot(
        state_file, workspace=ws, target_name="solver.py", archive_dir=arch,
        staged_files=[], tracker=_FakeTracker(), parent={}, history_row=None,
        history_rows=[
            {"iteration": 1, "valid": True, "score": 100.0, "metrics": {"elapsed_s": 2.0}},
            {"iteration": 2, "valid": True, "score": 125.0, "metrics": {"elapsed_s": 3.0}},
            {"iteration": 3, "valid": False, "decision": "invalid_candidate", "failure_kind": "timeout", "timed_out": True, "metrics": {"elapsed_s": 60.0}},
        ],
        iteration=3, iterations=10,
    )
    snap = json.loads(state_file.read_text(encoding="utf-8"))
    assert snap["run_health"]["timeout_invalids"] == 1
    assert snap["recent_score_deltas"][-1]["abs_delta"] == 25.0
    assert snap["recent_score_deltas"][-1]["rel_delta"] == 0.25
    assert snap["recent_trajectory_stats"]["window"] == 3
    assert snap["recent_trajectory_stats"]["distinct_scores"] == 2
    assert snap["recent_trajectory_stats"]["score_span"] == 25.0


def test_phase3_complete_adapt_native_turn_flow(tmp_path):
    out = tmp_path / "out"
    state_dir = out / "harness_pi"
    state_dir.mkdir(parents=True)
    calls: list[tuple[str, str]] = []

    class _NativeKernel:
        def send(self, command: str, **kwargs: Any) -> dict[str, Any]:
            msg = str(kwargs.get("message") or "")
            calls.append((command, msg[:40]))
            if msg.startswith("/_cognitive_adapt_begin"):
                (state_dir / "adapt-begin.json").write_text(
                    json.dumps({"ok": True, "sequence": 4, "prompt_message": '{"reflect_track":"unified"}'}),
                    encoding="utf-8",
                )
            elif msg.startswith("/_cognitive_adapt_end"):
                (state_dir / "evolution-latest.json").write_text(
                    json.dumps({
                        "sequence": 4,
                        "decision": "evolved",
                        "termination_reason": "explicit_finish",
                        "mode": "native_turn",
                        "mutations": ["reflect_component"],
                        "changed_components": [{"kind": "tool", "name": "helper_t", "version": 1}],
                    }),
                    encoding="utf-8",
                )
                (state_dir / "adapt-ack.json").write_text(
                    json.dumps({"ok": True, "decision": "evolved", "controls": {}}),
                    encoding="utf-8",
                )
            return {"ok": True}

        def wait_for_agent_events(self, **kwargs: Any) -> list[dict[str, Any]]:
            assert kwargs.get("stop_after_progress_tools") == {"finish_evolution"}
            calls.append(("wait_for_agent_events", ""))
            return [{"type": "message_end", "message": {"role": "assistant", "content": [{"type": "text", "text": "done"}]}}]

    algo = pi_algorithm.CognitivePiAlgorithm.__new__(pi_algorithm.CognitivePiAlgorithm)
    algo.output_dir = out
    res = algo._complete_adapt(
        _NativeKernel(),
        {"sequence": 4, "adapt_mode": "native_turn", "adapt_timeout_seconds": 60.0},
        iteration=2,
        wait_budget=180.0,
    )
    assert res["decision"] == "evolved"
    assert res["termination_reason"] == "explicit_finish"
    assert [c[0] for c in calls] == ["prompt", "prompt", "wait_for_agent_events", "prompt"]
    assert calls[0][1].startswith("/_cognitive_adapt_begin")
    assert calls[1][1].startswith('{"reflect_track":"unified"}')
    assert calls[3][1].startswith("/_cognitive_adapt_end")


def test_route_a_public_breakdown_values_everywhere(tmp_path):
    # Scalar metrics (excluding meta/sensitive keys) preserved on BOTH valid and invalid evals.
    raw = {
        "metrics": {
            "combined_score": 126.0,
            "valid": False,
            "elapsed_s": 4.2,
            "time_score": 2.058,
            "max_voltage": 4.251,
            "traceback_count": 999,
        },
        "artifacts": {"constraint_margin": -0.001, "stdout": "ignored"},
    }
    from types import SimpleNamespace
    raw_obj = SimpleNamespace(metrics=raw["metrics"], artifacts=raw["artifacts"])
    pb = pi_algorithm._extract_public_breakdown(raw_obj, raw_obj.metrics)
    assert pb == {"time_score": 2.058, "max_voltage": 4.251, "artifacts": {"constraint_margin": -0.001}}

    algo = pi_algorithm.CognitivePiAlgorithm.__new__(pi_algorithm.CognitivePiAlgorithm)
    class _Task:
        def evaluate_program(self, _path):
            return raw_obj
    cand = tmp_path / "cand.py"
    cand.write_text("x = 1\n", encoding="utf-8")
    algo._eval_timeout_seconds = lambda: 60.0
    ev = algo._evaluate(_Task(), cand)
    assert ev["valid"] is False
    assert ev["public_breakdown"]["max_voltage"] == 4.251
    assert ev["public_breakdown"]["artifacts"]["constraint_margin"] == -0.001

    receipt = algo._receipt_for(ev, "deadbeef", iteration=2, no_progress_streak=1)
    assert receipt["public_breakdown"]["time_score"] == 2.058

    # _prompt_text includes actual public_breakdown values (not just keys).
    class _FakeTracker:
        def status(self):
            return {"best_score": 126.0, "no_progress_streak": 1, "evaluated": 2}
    algo._host_hardware_facts = lambda: {}
    prompt = algo._prompt_text(
        "optimize", "solver.py", _FakeTracker(), {"candidate": "initial"},
        {"iteration": 2, "valid": True, "score": 126.0, "public_breakdown": pb, "metrics": {"elapsed_s": 1.2}},
        2, 10,
    )
    assert '"public_breakdown":' in prompt
    assert "4.251" in prompt and "2.058" in prompt

    # _write_state_snapshot emits last_eval.public_breakdown and best_public_breakdown.
    state_file = tmp_path / "state.json"
    ws = tmp_path / "ws"
    arch = tmp_path / "arch"
    ws.mkdir()
    arch.mkdir()
    (ws / "solver.py").write_text("x = 1\n", encoding="utf-8")
    algo._write_state_snapshot(
        state_file, workspace=ws, target_name="solver.py", archive_dir=arch,
        staged_files=[], tracker=_FakeTracker(), parent={}, history_row=None,
        history_rows=[
            {"iteration": 1, "valid": True, "score": 126.0, "public_breakdown": {"time_score": 2.1, "max_voltage": 4.24}, "metrics": {"elapsed_s": 1.0}},
            {"iteration": 2, "valid": True, "score": 120.0, "public_breakdown": {"time_score": 1.8, "max_voltage": 4.20}, "metrics": {"elapsed_s": 1.0}},
        ],
        iteration=2, iterations=10,
    )
    snap = json.loads(state_file.read_text(encoding="utf-8"))
    assert snap["last_eval"]["public_breakdown"] == {"time_score": 1.8, "max_voltage": 4.20}
    assert snap["best_public_breakdown"] == {"time_score": 2.1, "max_voltage": 4.24}


def test_route_b_build_clean_slate_stub_and_prompt(tmp_path):
    init_py = tmp_path / "solver.py"
    init_py.write_text(
        "import magic_incumbent\n"
        "SECRET_TEMPLATE = [1, 2, 3, 4, 5, 6, 7, 8]\n"
        "def _private_helper(x):\n"
        "    return x * 2\n"
        "def solve(cfg, steps: int = 8) -> dict:\n"
        "    \"\"\"Return a valid schedule dict.\"\"\"\n"
        "    return {'vals': SECRET_TEMPLATE, 'n': steps}\n"
        "class Policy:\n"
        "    \"\"\"Policy interface.\"\"\"\n"
        "    def act(self, obs: dict) -> float:\n"
        "        return 0.42\n",
        encoding="utf-8",
    )
    stub = eval_state.build_clean_slate_stub(init_py)
    assert "def solve(cfg, steps: int=8) -> dict:" in stub or "def solve(cfg, steps: int = 8) -> dict:" in stub
    assert "Return a valid schedule dict." in stub
    assert "class Policy:" in stub
    assert "def act(self, obs: dict) -> float:" in stub
    assert "NotImplementedError" in stub
    assert "SECRET_TEMPLATE" not in stub
    assert "magic_incumbent" not in stub
    assert "_private_helper" not in stub
    assert "0.42" not in stub

    non_py = tmp_path / "solver.cpp"
    non_py.write_text("int main() { return 0; }\n", encoding="utf-8")
    assert "Clean-slate stub" in eval_state.build_clean_slate_stub(non_py)

    algo = pi_algorithm.CognitivePiAlgorithm.__new__(pi_algorithm.CognitivePiAlgorithm)
    class _FakeTracker:
        def status(self):
            return {"best_score": 126.0, "no_progress_streak": 3, "evaluated": 5}
    algo._host_hardware_facts = lambda: {}
    algo._eval_timeout_seconds = lambda: 60.0
    prompt = algo._prompt_text(
        "optimize", "solver.py", _FakeTracker(), {"applied": "clean_slate", "requested": "clean_slate"},
        None, 4, 10,
    )
    assert "clean_slate stub" in prompt and "./.archive/best.py" in prompt

