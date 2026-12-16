"""Regression tests for the general Frontier evolution fixes (Steps 1-3).

These scripted runs exercise function and wiring only; they do not make provider
behavior or benchmark-quality claims.
"""

from __future__ import annotations

import asyncio
import importlib
import json
import sys
import tempfile
import types
import unittest
from pathlib import Path
from typing import Any
from unittest.mock import patch


class AttrDict(dict):
    __getattr__ = dict.__getitem__


def load_algorithm():
    base = types.ModuleType("frontier_eval.algorithms.base")
    base.Algorithm = type("Algorithm", (), {})
    task_base = types.ModuleType("frontier_eval.tasks.base")
    task_base.Task = type("Task", (), {})
    with patch.dict(sys.modules, {"frontier_eval.algorithms.base": base, "frontier_eval.tasks.base": task_base}):
        return importlib.import_module("integrations.frontier_engineering.algorithm")


def run_scripted(*, proposals: list[dict[str, Any]], evaluate, algorithm_overrides: dict[str, Any] | None = None):
    """Run the algorithm with a scripted runtime; returns (result, seen_payloads, history)."""
    algorithm = load_algorithm()
    with tempfile.TemporaryDirectory() as temporary:
        root = Path(temporary)
        initial = root / "baseline.py"
        initial.write_text("0", encoding="utf-8")
        runner = algorithm.CognitiveHarnessAlgorithm.__new__(algorithm.CognitiveHarnessAlgorithm)
        runner.repo_root = root
        config = {
            "python_workspace": False,
            "paired_evaluation": False,
            "reasoning_projection": False,
            "evolution_schedule": "periodic",
            "allow_agent_stop": False,
            "max_turns": 2,
            "iterations": len(proposals),
            "max_model_calls": max(10, len(proposals) * 2),
            "max_wall_seconds": 60,
            "evolution_arm": "fixed",
            "seed_method_skill": False,
            "use_workflow": False,
        }
        config.update(algorithm_overrides or {})
        runner.cfg = AttrDict(
            run=AttrDict(output_dir=str(root / "run")),
            algorithm=AttrDict(config),
            llm=AttrDict(api_key="scripted", model="scripted", api_base="http://unused", max_tokens=100, timeout=5),
        )
        seen: list[dict[str, Any]] = []
        queue = list(proposals)

        def fake_runtime(payload: dict[str, Any], _env: dict[str, str]) -> dict[str, Any]:
            seen.append(payload)
            op = payload["op"]
            if op in {"settle", "refresh_policy"}:
                return {"review_schedule": {"scheduled": False}}
            if op == "precheck":
                return {"error": "", "checks": []}
            attempt = root / "run/harness/runtime-attempt.json"
            attempt.parent.mkdir(parents=True, exist_ok=True)
            attempt.write_text(json.dumps({"model_calls": 1, "usage": []}), encoding="utf-8")
            if op == "propose":
                return queue.pop(0) if queue else {"code": "fallback"}
            return {"changes": []}

        runner._runtime = fake_runtime  # type: ignore[method-assign]
        task = types.SimpleNamespace(
            NAME="scripted",
            initial_program_path=lambda: initial,
            evaluate_program=evaluate,
        )
        asyncio.run(runner.run(task))
        result = json.loads((root / "run/result.json").read_text(encoding="utf-8"))
        history = [json.loads(line) for line in (root / "run/history.jsonl").read_text(encoding="utf-8").splitlines() if line]
        return result, seen, history


class FrontierEvolutionStep1Test(unittest.TestCase):
    def test_default_confirmation_is_single_evaluation_and_reports_confidence(self) -> None:
        calls = {"count": 0}

        def evaluate(path: Path) -> dict[str, Any]:
            calls["count"] += 1
            return {"valid": 1, "combined_score": 20.0 if path.read_text(encoding="utf-8") == "better" else 10.0}

        result, _, history = run_scripted(proposals=[{"code": "better"}], evaluate=evaluate)
        self.assertEqual(calls["count"], 2, "one baseline + one candidate evaluation by default")
        self.assertEqual(result["best_score"], 20.0)
        self.assertEqual(result["confirmation_evaluations"], 0)
        self.assertEqual(result["artifact_retests"], 0)
        self.assertEqual(history[1]["same_artifact_scores"], {"observations": 1, "min": 20.0, "max": 20.0})
        self.assertTrue(history[1]["artifact_confidence"]["confirmed"])

    def test_explicit_reasoned_retest_accumulates_observations_and_is_bounded(self) -> None:
        scores = iter([10.0, 11.0, 12.0])
        proposals = [
            {"code": "same", "retest_reason": "initial"},
            {"code": "same", "retest_reason": "single score may be noisy; retest"},
            {"code": "same", "retest_reason": "one more retest"},
        ]

        def evaluate(path: Path) -> dict[str, Any]:
            return {"valid": 1, "combined_score": 10.0 if path.read_text(encoding="utf-8") == "0" else next(scores)}

        result, seen, history = run_scripted(
            proposals=proposals,
            evaluate=evaluate,
            algorithm_overrides={"block_duplicate_submissions": True, "max_artifact_retests": 1,
                "max_retests_per_artifact": 1, "max_consecutive_duplicates": 5},
        )
        proposals_seen = [payload for payload in seen if payload["op"] == "propose"]
        self.assertTrue(proposals_seen[0]["allow_artifact_retest"])
        self.assertTrue(proposals_seen[1]["allow_artifact_retest"])
        self.assertFalse(proposals_seen[2]["allow_artifact_retest"])
        self.assertIn("retested_artifact_hashes", proposals_seen[2])
        self.assertFalse(history[1]["retested"])
        self.assertTrue(history[2]["retested"])
        self.assertIn("single score may be noisy", history[2]["retest_reason"])
        self.assertTrue(history[3]["retest_rejected"])
        self.assertEqual(history[3]["same_artifact_scores"], {"observations": 3, "min": 10.0, "max": 12.0})
        self.assertEqual(result["evaluated_candidates"], 3)
        self.assertEqual(result["duplicate_evaluated_candidates"], 2)
        self.assertEqual(result["artifact_retests"], 1)

    def test_confirmation_prevents_unconfirmed_outlier_best(self) -> None:
        candidate_scores = {"outlier": iter([20.0, 1.0, 2.0]), "solid": iter([30.0, 40.0, 50.0])}

        def evaluate(path: Path) -> dict[str, Any]:
            code = path.read_text(encoding="utf-8")
            if code in candidate_scores:
                return {"valid": 1, "combined_score": next(candidate_scores[code])}
            return {"valid": 1, "combined_score": 10.0}

        result, _, history = run_scripted(
            proposals=[{"code": "outlier"}, {"code": "solid"}],
            evaluate=evaluate,
            algorithm_overrides={"best_confirmation_evaluations": 3},
        )
        self.assertFalse(history[1]["score_record_improved"])
        self.assertEqual(history[1]["best_score"], 10.0, "outlier must not replace best before confirmation")
        self.assertEqual(history[1]["same_artifact_scores"]["observations"], 3)
        self.assertTrue(history[1]["artifact_confidence"]["confirmed"])
        self.assertEqual(history[1]["artifact_confidence"]["aggregate_score"], 2.0)
        self.assertTrue(history[2]["improved"])
        self.assertEqual(history[2]["best_score"], 40.0)
        self.assertEqual(result["best_score"], 40.0)
        self.assertEqual(result["confirmation_evaluations"], 4)
        self.assertEqual(result["best_confidence"]["observations"], 3)
        self.assertEqual(result["best_confidence"]["spread"], 20.0)

    def test_duplicate_spam_still_stops_consecutive_duplicates(self) -> None:
        proposals = [{"code": "0", "retest_reason": "retest"} for _ in range(5)]

        def evaluate(path: Path) -> dict[str, Any]:
            return {"valid": 1, "combined_score": 1.0}

        result, _, _ = run_scripted(
            proposals=proposals,
            evaluate=evaluate,
            algorithm_overrides={"block_duplicate_submissions": True, "max_artifact_retests": 1,
                "max_consecutive_duplicates": 3},
        )
        self.assertEqual(result["stop_reason"], "duplicate_plateau_circuit_breaker")
        self.assertEqual(result["evaluated_candidates"], 3)
        self.assertEqual(result["artifact_retests"], 1)
        self.assertEqual(result["duplicate_evaluated_candidates"], 3)

    def test_bounded_early_stop_requires_noise_or_saturation_evidence(self) -> None:
        scores = iter([9.0, 8.0])

        def noisy_evaluate(path: Path) -> dict[str, Any]:
            return {"valid": 1, "combined_score": 10.0 if path.read_text(encoding="utf-8") == "0" else next(scores)}

        result, _, history = run_scripted(
            proposals=[{"code": "same"}, {"code": "same", "retest_reason": "noise check"}],
            evaluate=noisy_evaluate,
            algorithm_overrides={"no_progress_stop_rounds": 2, "iterations": 10, "max_artifact_retests": 1},
        )
        self.assertEqual(result["stop_reason"], "no_progress_noise_or_saturation")
        self.assertEqual(result["evaluated_candidates"], 2)
        self.assertLess(result["evaluated_candidates"], 10)
        self.assertEqual(result["best_score"], 10.0)
        self.assertTrue(result["best_candidate"].endswith("candidate_000.py"))
        self.assertEqual(result["best_metrics"]["combined_score"], 10.0)
        self.assertEqual(result["stop_detail"]["best_score"], 10.0)
        self.assertTrue(result["stop_detail"]["noise"])
        self.assertEqual(history[-1]["kind"], "bounded_early_stop")
        self.assertEqual(history[-1]["reason"], "sustained_no_progress_with_noise_or_saturation")

        # Decreasing unique scores without any repeat/noise/saturation evidence do not stop early.
        smooth_scores = iter([9.0, 8.0, 7.0])

        def smooth_evaluate(path: Path) -> dict[str, Any]:
            return {"valid": 1, "combined_score": 10.0 if path.read_text(encoding="utf-8") == "0" else next(smooth_scores)}

        result2, _, _ = run_scripted(
            proposals=[{"code": "a"}, {"code": "b"}, {"code": "c"}],
            evaluate=smooth_evaluate,
            algorithm_overrides={"no_progress_stop_rounds": 2},
        )
        self.assertEqual(result2["stop_reason"], "iterations_exhausted")
        self.assertEqual(result2["evaluated_candidates"], 3)

        # The safe default disables automatic early stop even when noise exists.
        default_scores = iter([9.0, 8.0])

        def default_evaluate(path: Path) -> dict[str, Any]:
            return {"valid": 1, "combined_score": 10.0 if path.read_text(encoding="utf-8") == "0" else next(default_scores)}

        result3, _, _ = run_scripted(
            proposals=[{"code": "same"}, {"code": "same", "retest_reason": "noise check"}],
            evaluate=default_evaluate,
            algorithm_overrides={"iterations": 2},
        )
        self.assertEqual(result3["stop_reason"], "iterations_exhausted")
        self.assertEqual(result3["evaluated_candidates"], 2)


class FrontierEvolutionStep2Test(unittest.TestCase):
    def test_plateau_switches_deterministically_to_root_then_non_best_branch(self) -> None:
        codes = ["A", "B", "C", "D", "E"]
        scores = {"0": 10.0, "A": 30.0, "B": 20.0, "C": 20.0, "D": 20.0, "E": 20.0}

        def evaluate(path: Path) -> dict[str, Any]:
            return {"valid": 1, "combined_score": scores[path.read_text(encoding="utf-8")]}

        result, seen, history = run_scripted(
            proposals=[{"code": code} for code in codes],
            evaluate=evaluate,
            algorithm_overrides={"plateau_switch_after": 2},
        )
        parents = [payload["code"] for payload in seen if payload["op"] == "propose"]
        self.assertEqual(parents, ["0", "A", "A", "0", "B"])
        self.assertEqual(history[4]["parent_selection"]["reason"], "plateau_exploration")
        self.assertEqual(history[4]["parent_selection"]["applied"], "root")
        self.assertEqual(history[5]["parent_selection"]["applied"], "archive")
        self.assertEqual(result["plateau_switches"], 2)
        self.assertEqual(result["best_score"], 30.0)

    def test_plateau_switch_can_be_disabled_and_preserves_best_parent(self) -> None:
        codes = ["A", "B", "C", "D"]
        scores = {"0": 10.0, "A": 30.0, "B": 20.0, "C": 20.0, "D": 20.0}

        def evaluate(path: Path) -> dict[str, Any]:
            return {"valid": 1, "combined_score": scores[path.read_text(encoding="utf-8")]}

        result, seen, history = run_scripted(
            proposals=[{"code": code} for code in codes],
            evaluate=evaluate,
            algorithm_overrides={"plateau_switch_after": 0},
        )
        parents = [payload["code"] for payload in seen if payload["op"] == "propose"]
        self.assertEqual(parents, ["0", "A", "A", "A"])
        self.assertTrue(all("parent_selection" not in event for event in history))
        self.assertEqual(result["plateau_switches"], 0)
        self.assertEqual(result["best_score"], 30.0)


if __name__ == "__main__":
    unittest.main()
