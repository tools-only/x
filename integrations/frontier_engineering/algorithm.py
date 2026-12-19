"""Keep Frontier-Eval's evaluator authoritative while the layered harness evolves online."""

from __future__ import annotations

import asyncio
import difflib
import hashlib
import json
import math
import os
import shutil
import subprocess
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from frontier_eval.algorithms.base import Algorithm
from frontier_eval.tasks.base import Task


_DEBUG_WFD = os.environ.get('HOST_SERVE_DEBUG') == '1'
ROOT = Path(__file__).resolve().parents[2]
RUNTIME = ROOT / "integrations" / "frontier_engineering" / "runtime.ts"


def _metrics(result: Any) -> dict[str, Any]:
    if isinstance(result, dict):
        return result
    value = getattr(result, "metrics", None)
    if not isinstance(value, dict):
        raise TypeError("Frontier evaluator returned neither metrics mapping nor EvaluationResult")
    return value


def _repo_revision_meta(repo_root: Path) -> dict[str, Any]:
    def run_git(args: list[str]) -> str | None:
        try:
            proc = subprocess.run(["git", "-C", str(repo_root), *args],
                capture_output=True, text=True, timeout=5)
        except (OSError, subprocess.TimeoutExpired):
            return None
        # #08: no silent newline stripping — return the exact bytes git produced;
        # consumers strip explicitly at the point of display.
        return proc.stdout if proc.returncode == 0 else None

    head_raw = run_git(["rev-parse", "HEAD"])
    branch_raw = run_git(["rev-parse", "--abbrev-ref", "HEAD"])
    status_raw = run_git(["status", "--porcelain"])
    diff_raw = run_git(["diff", "HEAD"])
    diff_bytes = diff_raw.encode("utf-8") if diff_raw else b""
    return {
        "git_head": head_raw.strip() if head_raw is not None else None,
        "git_branch": branch_raw.strip() if branch_raw is not None else None,
        "git_dirty": None if status_raw is None else bool(status_raw.strip()),
        "worktree_path": str(repo_root),
        "patch_bytes": len(diff_bytes) if diff_raw is not None else None,
        "patch_sha256": hashlib.sha256(diff_bytes).hexdigest() if diff_bytes else None,
        # Exact measurement inputs for provenance (#08): raw byte counts and the
        # unstripped git outputs, side by side with the display values above.
        "git_head_bytes": len(head_raw.encode("utf-8")) if head_raw is not None else None,
        "git_branch_bytes": len(branch_raw.encode("utf-8")) if branch_raw is not None else None,
        "git_status_bytes": len(status_raw.encode("utf-8")) if status_raw is not None else None,
        "git_status_raw": status_raw,
    }


def _history_context(path: Path) -> str:
    # Full records remain queryable through the public process-evidence source.
    omit_keys = {"action_receipts", "receipts", "proposal_usage", "usage", "projected_reasoning_chars", "components_shown"}
    projected = []
    for line in path.read_text(encoding="utf-8").splitlines():
        row = json.loads(line)
        compact: dict[str, Any] = {}
        for key, value in row.items():
            if key in omit_keys:
                continue
            if key == "validation_diagnostic" and isinstance(value, str) and len(value) > 600:
                compact[key] = value[:600] + " ... [truncated; query read_process_evidence source=public]"
            elif key == "metrics" and isinstance(value, dict):
                raw_metrics = json.dumps(value, ensure_ascii=False, default=str)
                compact[key] = value if len(raw_metrics) <= 800 else {"combined_score": value.get("combined_score"), "valid": value.get("valid"), "truncated": True}
            else:
                compact[key] = value
        projected.append(json.dumps(compact, ensure_ascii=False, default=str))
    recent = []
    chars = 0
    for line in reversed(projected):
        if recent and chars + len(line) + 1 > 5000:
            break
        recent.append(line)
        chars += len(line) + 1
    return "\n".join(reversed(recent))


class CognitiveHarnessAlgorithm(Algorithm):
    NAME = "cognitive_harness"

    async def run(self, task: Task) -> None:
        worker = None
        enabled = self.cfg.algorithm.get("python_workspace", True)
        if not isinstance(enabled, bool):
            raise ValueError("python_workspace must be a boolean")

        async def invoke(payload: dict[str, Any], env: dict[str, str]) -> dict[str, Any]:
            nonlocal worker
            if not enabled:
                return self._runtime(payload, env)
            timeout = self._runtime_timeout(payload)
            if worker is None:
                worker = await asyncio.create_subprocess_exec(
                    "node", "--experimental-transform-types", str(RUNTIME), "--serve", env=env,
                    stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, limit=8 * 1024 * 1024)

            async def exchange() -> dict[str, Any]:
                worker.stdin.write((json.dumps({**payload, "python_workspace": True}, default=str) + "\n").encode())
                await worker.stdin.drain()
                reply = await worker.stdout.readline()
                if not reply:
                    raise RuntimeError("cognitive runtime closed its response stream")
                return json.loads(reply)

            try:
                result = await asyncio.wait_for(exchange(), timeout)
            except (TimeoutError, OSError, ValueError, RuntimeError) as error:
                failed_worker, worker = worker, None
                if failed_worker.returncode is None:
                    failed_worker.kill()
                await failed_worker.wait()
                raise RuntimeError(f"persistent cognitive runtime failed: {error or type(error).__name__}") from error
            if "runtime_error" in result:
                raise RuntimeError(result["runtime_error"])
            return result

        try:
            await self._run(task, invoke)
        finally:
            if worker is not None:
                worker.stdin.close()
                try:
                    await asyncio.wait_for(worker.wait(), 5)
                except TimeoutError:
                    worker.kill()
                    await worker.wait()

    async def _run(self, task: Task, invoke) -> None:
        output = Path(str(self.cfg.run.output_dir)).resolve()
        output.mkdir(parents=True, exist_ok=True)
        candidates = output / "candidates"
        candidates.mkdir(exist_ok=True)
        initial = task.initial_program_path().resolve()
        context_parts: list[str] = []
        if task.NAME == "unified":
            from frontier_eval.tasks.unified.spec import load_unified_task_spec
            from .eval_state import find_task_doc

            spec = load_unified_task_spec(task_cfg=self.cfg.task, repo_root=self.repo_root)
            task_doc = find_task_doc(spec.benchmark_dir)
            if task_doc is not None and task_doc.is_file():
                context_parts.append(task_doc.read_text(encoding="utf-8")[:12000])
            if spec.constraints_text:
                context_parts.append(spec.constraints_text[:3000])
            for relative in spec.agent_files:
                allowed = spec.benchmark_dir / relative
                if allowed.is_file() and allowed != initial and allowed.suffix.lower() in {".md", ".txt"}:
                    context_parts.append(f"[{relative}]\n{allowed.read_text(encoding='utf-8')[:4000]}")
        else:
            from .eval_state import find_task_doc

            task_doc = find_task_doc(initial.parent.parent)
            if task_doc is not None and task_doc.is_file():
                context_parts.append(task_doc.read_text(encoding="utf-8")[:12000])
        context = "\n\n".join(context_parts)[:24000]
        iterations = max(0, int(self.cfg.algorithm.iterations))
        max_candidate_attempts = self.cfg.algorithm.get("max_candidate_attempts")
        if max_candidate_attempts is not None and (type(max_candidate_attempts) is not int or max_candidate_attempts < 0):
            raise ValueError("max_candidate_attempts must be a nonnegative integer")
        initial_copy = candidates / f"candidate_000{initial.suffix}"
        shutil.copy2(initial, initial_copy)
        initial_hash = hashlib.sha256(initial_copy.read_bytes()).hexdigest()
        paired_evaluation = bool(self.cfg.algorithm.get("paired_evaluation", False))
        confirmation_evaluations = self.cfg.algorithm.get("best_confirmation_evaluations", 1)
        if type(confirmation_evaluations) is not int or confirmation_evaluations < 1:
            raise ValueError("best_confirmation_evaluations must be a positive integer")
        max_artifact_retests = self.cfg.algorithm.get("max_artifact_retests", 1)
        if type(max_artifact_retests) is not int or max_artifact_retests < 0:
            raise ValueError("max_artifact_retests must be a nonnegative integer")
        max_retests_per_artifact = self.cfg.algorithm.get("max_retests_per_artifact", 1)
        if type(max_retests_per_artifact) is not int or max_retests_per_artifact < 0:
            raise ValueError("max_retests_per_artifact must be a nonnegative integer")
        no_progress_stop_rounds = self.cfg.algorithm.get("no_progress_stop_rounds", 0)
        if type(no_progress_stop_rounds) is not int or no_progress_stop_rounds < 0:
            raise ValueError("no_progress_stop_rounds must be a nonnegative integer")
        plateau_switch_after = self.cfg.algorithm.get("plateau_switch_after", 2)
        if type(plateau_switch_after) is not int or plateau_switch_after < 0:
            raise ValueError("plateau_switch_after must be a nonnegative integer")
        best_path = initial_copy
        best_score: float | None = None
        history = output / "history.jsonl"
        key = str(self.cfg.llm.api_key or "")
        if iterations and not key:
            raise ValueError("OPENAI_API_KEY is required when algorithm.iterations > 0")
        model_env = {**os.environ, "COGNITIVE_MODEL_API_KEY": key}
        configured_budget = self.cfg.algorithm.get("max_model_calls", iterations * 2)
        budget = None if configured_budget is None else int(configured_budget)
        model_calls = 0
        best_metrics: dict[str, Any] = {}
        total_usage: dict[str, int] = {}
        failed_model_calls = 0
        evaluated_candidates = 0
        duplicate_evaluated_candidates = 0
        attempted_iterations = 0
        stop_reason = "iterations_exhausted"
        stop_detail = None
        candidate_hashes = {}
        block_duplicate_submissions = bool(self.cfg.algorithm.get("block_duplicate_submissions", self.cfg.algorithm.get("python_workspace", True)))
        # Calibration runs (#18) re-measure identical artifacts deliberately: an explicit opt-in
        # switch disables the cross-unit duplicate relaxation gates below. Nothing implicit.
        calibration_mode = bool(self.cfg.algorithm.get("calibration", False))
        raw_max_duplicates = self.cfg.algorithm.get("max_consecutive_duplicates", 3 if block_duplicate_submissions else None)
        max_consecutive_duplicates = None if raw_max_duplicates is None else max(1, int(raw_max_duplicates))
        if calibration_mode and "max_consecutive_duplicates" not in self.cfg.algorithm:
            max_consecutive_duplicates = None  # duplicate_observed is recorded; the run is not stopped
        artifact_scores: dict[str, list[float]] = {}
        artifact_relative_scores: dict[str, list[float]] = {}
        artifact_retest_counts: dict[str, int] = {}
        total_artifact_retests = 0
        confirmation_evaluation_count = 0
        no_progress_streak = 0
        recent_valid_scores: list[float] = []
        best_confidence: dict[str, Any] | None = None
        plateau_switches = 0
        started_at = time.monotonic()
        configured_wall_seconds = self.cfg.algorithm.get("max_wall_seconds")
        max_wall_seconds = math.inf if configured_wall_seconds is None else float(configured_wall_seconds)
        reasoning_projection = bool(self.cfg.algorithm.get("reasoning_projection", True))
        prime = {f"prime_p{number}": bool(self.cfg.algorithm.get(f"prime_p{number}", True)) for number in range(1, 5)}
        max_turns = max(1, int(self.cfg.algorithm.get("max_turns", 6)))
        allow_agent_stop = bool(self.cfg.algorithm.get("allow_agent_stop", False))
        raw_target_score = self.cfg.algorithm.get("target_score")
        target_score = None if raw_target_score is None else float(raw_target_score)
        evolution_arms = {
            "fixed": [], "l1_l3": ["L1", "L2", "L3"],
            "l1_l4": ["L1", "L2", "L3", "L4"],
            "l1_l5": ["L1", "L2", "L3", "L5"],
            "full": ["L1", "L2", "L3", "L4", "L5"],
        }
        evolution_arm = str(self.cfg.algorithm.get("evolution_arm", "full"))
        if evolution_arm not in evolution_arms:
            raise ValueError(f"unknown evolution_arm: {evolution_arm}")
        allowed_evolution_layers = evolution_arms[evolution_arm]
        valid_carriers = {"memory", "skill", "prompt", "tool", "subagent", "orchestration"}
        raw_allowed_carriers = self.cfg.algorithm.get("allowed_carriers")
        allowed_carriers: list[str] | None = None
        if raw_allowed_carriers is not None:
            if not isinstance(raw_allowed_carriers, list) or any(item not in valid_carriers for item in raw_allowed_carriers):
                raise ValueError(f"invalid allowed_carriers: {raw_allowed_carriers!r}")
            allowed_carriers = list(raw_allowed_carriers)
        evolution_schedule = self.cfg.algorithm.get("evolution_schedule", "events")
        if evolution_schedule not in {"periodic", "events", "in_task"}:
            raise ValueError(f"unknown evolution_schedule: {evolution_schedule}")
        archive: list[dict[str, Any]] = []
        controls: dict[str, Any] = {}
        guards: dict[str, Any] = {}
        # Mirrors DEFAULT_ON_EVENTS in packages/cognitive-harness/src/kernel/unit_settlement.ts;
        # tests/kernel_unit_settlement.test.ts fails if the two lists drift apart.
        default_evolution = {"mode": "on_events", "everyNUnits": 0, "onEvents": ["invalid", "improved", "no_progress", "duplicate", "model_failure"], "maxRounds": 2} if evolution_schedule == "events" else {
            "mode": "in_task", "everyNUnits": 0, "maxRounds": 0} if evolution_schedule == "in_task" else {
            "mode": "periodic", "everyNUnits": 1, "maxRounds": 10000}
        latest_failure = None
        failed_candidate_code = None
        run_meta = {
            **_repo_revision_meta(ROOT),
            "runtime_path": str(RUNTIME),
            "model": str(self.cfg.llm.model),
            "evolution_arm": evolution_arm,
            "iterations": iterations,
            "paired_evaluation": paired_evaluation,
            "calibration_mode": calibration_mode,
            "max_tokens": self.cfg.llm.get("max_tokens"),
            "started_at": datetime.now(timezone.utc).isoformat(),
        }
        # Measurement conditions travel beside the run identity (#08): baseline scores and
        # thresholds are recorded as data, never as hardcoded noise cutoffs in the evaluator.
        run_meta["measurement_conditions"] = {
            "paired_evaluation": paired_evaluation,
            "block_duplicate_submissions": block_duplicate_submissions,
            "max_consecutive_duplicates": max_consecutive_duplicates,
            "best_confirmation_evaluations": confirmation_evaluations,
            "max_artifact_retests": max_artifact_retests,
            "max_retests_per_artifact": max_retests_per_artifact,
            "no_progress_stop_rounds": no_progress_stop_rounds,
            "plateau_switch_after": plateau_switch_after,
            "target_score": target_score,
        }
        (output / "run_meta.json").write_text(json.dumps(run_meta, indent=2), encoding="utf-8")
        print(json.dumps({"kind": "run_meta", **run_meta}, ensure_ascii=False))

        def remaining_wall_ms() -> int | None:
            if not math.isfinite(max_wall_seconds):
                return None
            return max(0, int((max_wall_seconds - (time.monotonic() - started_at)) * 1000))

        def account_attempt() -> tuple[int, list[Any]]:
            nonlocal model_calls
            attempt = output / "harness" / "runtime-attempt.json"
            record = json.loads(attempt.read_text(encoding="utf-8")) if attempt.is_file() else {}
            calls = max(0, int(record.get("model_calls", 0)))
            model_calls += calls
            for item in record.get("usage", []):
                if isinstance(item, dict):
                    for name, value in item.items():
                        if isinstance(value, int):
                            total_usage[name] = total_usage.get(name, 0) + value
            return calls, record.get("usage", [])

        async def recover_proposal_failure(payload: dict[str, Any], error: str) -> None:
            # One review on the first failure in a streak; subsequent failures remain logged.
            if evolution_schedule != "events" or consecutive_failures != 1 or not allowed_evolution_layers:
                return
            if (budget is not None and model_calls >= budget) or (remaining_wall_ms() is not None and remaining_wall_ms() <= 0):
                return
            recovery = {**payload, "op": "settle", "model_failure": {"operation": "propose", "error": error[:400]},
                "feedback": {"valid": False, "validation_diagnostic": error[:400]},
                "pass_result": {"pass": evaluated_candidates + 1, "max_iterations": iterations, "executed": 0,
                    "new_states": 0, "failures": 1, "surprises": 0, "completed": False,
                    "no_progress": False, "facts": ["propose model failure"]},
                "default_evolution": default_evolution, "review_available": True,
                "history": _history_context(history), "remaining_model_calls": None if budget is None else budget - model_calls,
                "max_wall_ms": remaining_wall_ms()}
            settled_failure = await invoke(recovery, model_env)
            if not (settled_failure.get("review_schedule") or {}).get("scheduled"):
                return
            recovery.update(op="evolve", review_available=True,
                remaining_model_calls=None if budget is None else budget - model_calls, max_wall_ms=remaining_wall_ms())
            if (budget is not None and model_calls >= budget) or (remaining_wall_ms() is not None and remaining_wall_ms() <= 0):
                return
            try:
                result = await invoke(recovery, model_env)
            except RuntimeError as review_error:
                account_attempt()
                with history.open("a", encoding="utf-8") as sink:
                    sink.write(json.dumps({"kind": "model_failure", "iteration": index, "operation": "evolve",
                        "error": str(review_error)[-2000:], "model_calls": model_calls}) + "\n")
                return
            account_attempt()
            with history.open("a", encoding="utf-8") as sink:
                sink.write(json.dumps({"kind": "friction_recovery", "after_iteration": index,
                    "applied": result.get("applied", []), "error": result.get("error"), "model_calls": model_calls}) + "\n")

        def score_median(values: list[float]) -> float:
            ordered = sorted(values)
            middle = len(ordered) // 2
            return ordered[middle] if len(ordered) % 2 else (ordered[middle - 1] + ordered[middle]) / 2

        async def paired_score(candidate: Path) -> tuple[Any, dict[str, Any], dict[str, Any]]:
            if not paired_evaluation:
                result = await asyncio.to_thread(task.evaluate_program, candidate)
                return result, _metrics(result), {}
            if candidate == initial_copy:
                result = await asyncio.to_thread(task.evaluate_program, candidate)
                metrics = _metrics(result)
                return result, metrics, {"baseline_before": metrics, "baseline_after": metrics,
                    "relative_score": 1.0 if float(metrics.get("valid", 0)) > 0 else None}
            before = _metrics(await asyncio.to_thread(task.evaluate_program, initial_copy))
            result = await asyncio.to_thread(task.evaluate_program, candidate)
            metrics = _metrics(result)
            after = _metrics(await asyncio.to_thread(task.evaluate_program, initial_copy))
            valid = float(metrics.get("valid", 0)) > 0 and all(float(item.get("valid", 0)) > 0 for item in (before, after))
            reference = (float(before.get("combined_score", 0)) + float(after.get("combined_score", 0))) / 2
            comparison = {"baseline_before": before, "baseline_after": after,
                "relative_score": float(metrics.get("combined_score", 0)) / reference if valid and reference > 0 else None}
            return result, metrics, comparison

        max_consecutive_failures = max(1, int(self.cfg.algorithm.get("max_consecutive_failures", 3)))
        consecutive_failures = 0
        consecutive_duplicates = 0
        last_duplicate_of: str | None = None
        index = -1
        while evaluated_candidates < iterations or index < 0:
            if index >= 0 and max_candidate_attempts is not None and attempted_iterations >= max_candidate_attempts:
                stop_reason = "candidate_attempt_budget_exhausted"
                break
            if consecutive_failures >= max_consecutive_failures:
                stop_reason = "consecutive_failures_exhausted"
                break
            if max_consecutive_duplicates is not None and consecutive_duplicates >= max_consecutive_duplicates:
                stop_reason = "duplicate_plateau_circuit_breaker"
                stop_detail = {
                    "consecutive_duplicates": consecutive_duplicates,
                    "duplicate_of": last_duplicate_of,
                    "best_score": best_score,
                }
                break
            index += 1
            if time.monotonic() - started_at >= max_wall_seconds:
                stop_reason = "wall_budget_exhausted"
                break
            candidate = initial_copy if index == 0 else candidates / f"candidate_{index:03d}{initial.suffix}"
            proposal: dict[str, Any] = {}
            parent_selection = None
            if index:
                parent = best_path
                selection = controls.get("parentSelection", "best")
                plateau_active = plateau_switch_after > 0 and no_progress_streak >= plateau_switch_after
                if plateau_active and selection in {"best", "diverse"}:
                    plateau_switches += 1
                    best_hash = hashlib.sha256(best_path.read_bytes()).hexdigest() if best_path.is_file() else None
                    choices: list[tuple[Path, float | None, str]] = []
                    seen_hashes: set[str] = set()
                    for choice_path, choice_score, origin in [
                        (initial_copy, None, "root"),
                        *[(Path(entry["path"]), entry.get("score"), "archive")
                          for entry in sorted(archive, key=lambda entry: (-float(entry.get("score", float("-inf"))), Path(entry["path"]).name))],
                    ]:
                        if not choice_path.is_file():
                            continue
                        choice_hash = hashlib.sha256(choice_path.read_bytes()).hexdigest()
                        if choice_hash == best_hash or choice_hash in seen_hashes:
                            continue
                        seen_hashes.add(choice_hash)
                        choices.append((choice_path, choice_score, origin))
                    if choices:
                        chosen_index = (plateau_switches - 1) % len(choices)
                        parent, chosen_score, origin = choices[chosen_index]
                        parent_selection = {"reason": "plateau_exploration", "requested": selection,
                            "applied": origin, "candidate": parent.name, "score": chosen_score,
                            "no_progress_streak": no_progress_streak, "switch_index": chosen_index}
                elif selection == "root":
                    parent = initial_copy
                elif selection == "diverse" and archive:
                    alternatives = [entry for entry in archive if Path(entry["path"]) != best_path]
                    if alternatives:
                        parent = Path(max(alternatives, key=lambda entry: entry["score"])["path"])
                elif isinstance(selection, str) and any(Path(entry["path"]).stem == selection for entry in archive):
                    parent = next(Path(entry["path"]) for entry in archive if Path(entry["path"]).stem == selection)
                payload = {
                    "op": "propose", "root": str(output), "task": context,
                    "feedback": {**feedback, "latest_failure": latest_failure}, "allowed_evolution_layers": allowed_evolution_layers,
                    "failed_candidate_code": failed_candidate_code,
                    "candidate_evidence": {"candidate": parent.name, "sha256": hashlib.sha256(parent.read_bytes()).hexdigest()},
                    "code": parent.read_text(encoding="utf-8"), "history": _history_context(history),
                    "edit_mode": controls.get("editMode"),
                    "use_workflow": bool(self.cfg.algorithm.get("use_workflow", True)),
                    "seed_method_skill": bool(self.cfg.algorithm.get("seed_method_skill", True)),
                    "model": str(self.cfg.llm.model), "api_base": str(self.cfg.llm.api_base),
                    "max_tokens": self.cfg.llm.max_tokens,
                    "context_window_tokens": int(self.cfg.llm.get("context_window_tokens", 102400)),
                    "temperature": float(self.cfg.llm.get("temperature", 0.7)),
                    "reasoning_effort": self.cfg.llm.get("propose_reasoning_effort", self.cfg.llm.get("reasoning_effort")),
                    "max_reasoning_chars": self.cfg.algorithm.get("propose_max_reasoning_chars", 48000),
                    "json_response": bool(self.cfg.llm.get("json_response", False)),
                    "timeout_ms": None if self.cfg.llm.get("timeout", 60) is None else int(float(self.cfg.llm.get("timeout", 60)) * 1000),
                    "retries": int(self.cfg.llm.get("retries", 3)),
                    "retry_delay_ms": int(float(self.cfg.llm.get("retry_delay", 5)) * 1000),
                    "max_wall_ms": remaining_wall_ms(),
                    "reasoning_projection": reasoning_projection, "max_turns": max_turns,
                    "allow_consult": controls.get("allowConsult", True),
                    "allow_agent_stop": allow_agent_stop,
                    **({"evaluated_artifact_hashes": dict(candidate_hashes)} if block_duplicate_submissions and candidate_hashes and not calibration_mode else {}),
                    "allow_artifact_retest": max_artifact_retests > 0 and total_artifact_retests < max_artifact_retests,
                    **({"retested_artifact_hashes": [artifact_hash for artifact_hash, count in artifact_retest_counts.items()
                        if count >= max_retests_per_artifact]} if artifact_retest_counts else {}),
                    **({"target_score": target_score} if target_score is not None else {}),
                    **({"allowed_carriers": allowed_carriers} if allowed_carriers is not None else {}),
                    **prime,
                    "remaining_model_calls": None if budget is None else budget - model_calls,
                }
                if (budget is not None and model_calls >= budget):
                    stop_reason = "model_budget_exhausted"
                    break
                attempted_iterations += 1
                try:
                    proposal = await invoke(payload, model_env)
                except RuntimeError as error:
                    calls, recorded_usage = account_attempt()
                    failed_model_calls += 1
                    consecutive_failures += 1
                    with history.open("a", encoding="utf-8") as sink:
                        sink.write(json.dumps({"kind": "model_failure", "iteration": index,
                            "operation": "propose", "error": str(error)[-2000:], "model_calls": model_calls,
                            "attempt_calls": calls, "usage": recorded_usage}) + "\n")
                    await recover_proposal_failure(payload, str(error))
                    continue
                calls, recorded_usage = account_attempt()
                if proposal.get("error"):
                    failed_model_calls += 1
                    consecutive_failures += 1
                    with history.open("a", encoding="utf-8") as sink:
                        sink.write(json.dumps({"kind": "protocol_failure", "iteration": index,
                            "operation": "propose", "error": proposal["error"],
                            "receipts": proposal.get("receipts", []), "model_calls": model_calls,
                            "attempt_calls": calls, "usage": recorded_usage}, ensure_ascii=False) + "\n")
                    await recover_proposal_failure(payload, str(proposal["error"]))
                    continue
                if allow_agent_stop and proposal.get("stop") is True:
                    stop_reason = "agent_stopped"
                    stop_detail = {"reason": proposal["reason"], "evidence": proposal.get("evidence", [])}
                    with history.open("a", encoding="utf-8") as sink:
                        sink.write(json.dumps({"kind": "agent_stop", "operation": "propose", **stop_detail, "model_calls": model_calls}) + "\n")
                    break
                code = proposal.get("code")
                if not isinstance(code, str) or not code.strip():
                    failed_model_calls += 1
                    consecutive_failures += 1
                    with history.open("a", encoding="utf-8") as sink:
                        sink.write(json.dumps({"kind": "protocol_failure", "iteration": index,
                            "operation": "propose", "error": "model did not return code", "model_calls": model_calls,
                            "attempt_calls": calls, "usage": recorded_usage}) + "\n")
                    continue
                consecutive_failures = 0
                candidate.write_bytes(code.encode("utf-8"))

            candidate_bytes = candidate.read_bytes()
            candidate_hash = hashlib.sha256(candidate_bytes).hexdigest()
            duplicate_of = candidate_hashes.get(candidate_hash)
            precheck_error = ""
            precheck_fault = ""
            precheck_rejection = ""
            precheck_checks = []
            precheck_request_id = None
            if index and (self.cfg.algorithm.get("python_workspace", True) or controls.get("precheckTools") or guards.get("preflightTools")):
                try:
                    checked = await invoke({"op": "precheck", "root": str(output),
                        "process_request_id": proposal.get("process_request_id"),
                        "code": candidate.read_text(encoding="utf-8"),
                        **({"precheck_tools": controls["precheckTools"]} if "precheckTools" in controls else {}),
                        "allowed_carriers": allowed_carriers, "prime_p1": prime["prime_p1"]}, model_env)
                    precheck_error = str(checked.get("error", ""))
                    precheck_checks = checked.get("checks", [])
                    precheck_request_id = checked.get("precheck_request_id")
                    if precheck_error:
                        precheck_rejection = precheck_error[-500:]
                except RuntimeError as error:
                    precheck_fault = str(error)[-500:]

            if hashlib.sha256(initial_copy.read_bytes()).hexdigest() != initial_hash:
                raise RuntimeError("initial program changed during the experiment")
            if precheck_rejection:
                result, metrics, comparison = None, {"valid": 0}, {}
            else:
                result, metrics, comparison = await paired_score(candidate)
                candidate_hashes.setdefault(candidate_hash, candidate.name)
            retest_reason = proposal.get("retest_reason") if isinstance(proposal.get("retest_reason"), str) else ""
            retest_reason = retest_reason.strip()[:500]
            retest_allowed = False
            if index:
                evaluated_candidates += 1
                if not precheck_rejection:
                    if duplicate_of is not None:
                        duplicate_evaluated_candidates += 1
                        consecutive_duplicates += 1
                        last_duplicate_of = duplicate_of
                        if (retest_reason and total_artifact_retests < max_artifact_retests
                                and artifact_retest_counts.get(candidate_hash, 0) < max_retests_per_artifact):
                            retest_allowed = True
                            total_artifact_retests += 1
                            artifact_retest_counts[candidate_hash] = artifact_retest_counts.get(candidate_hash, 0) + 1
                    else:
                        consecutive_duplicates = 0
                        last_duplicate_of = None
            diagnostic = ""
            artifacts = getattr(result, "artifacts", None)
            if isinstance(artifacts, dict) and float(metrics.get("valid", 0)) <= 0:
                diagnostic = str(artifacts.get("error_message") or artifacts.get("failure_summary") or "")[:500]
                detail = str(artifacts.get("user_artifact::validate_detail", "") or artifacts.get("validate_detail", ""))
                if detail:
                    diagnostic = (diagnostic + "\n" + detail)[:3000]
                diagnostic = "".join(char for char in diagnostic if ord(char) >= 32 or char in "\n\t")
            valid = float(metrics.get("valid", 0)) > 0
            score = float(metrics.get("combined_score", float("-inf")))
            if not math.isfinite(score):
                score = float("-inf")
            relative_score = comparison.get("relative_score") if paired_evaluation else score if math.isfinite(score) else None
            same_artifact_scores = None
            artifact_confidence = None
            aggregate_score: float | None = None
            confirmed = False
            if not precheck_rejection and math.isfinite(score):
                observations = artifact_scores.setdefault(candidate_hash, [])
                observations.append(score)
                if valid and relative_score is not None and math.isfinite(relative_score):
                    relative_observations = artifact_relative_scores.setdefault(candidate_hash, [])
                    relative_observations.append(relative_score)
                    prospective = index == 0 or best_score is None or relative_score > best_score or score_median(relative_observations) > best_score
                    if index > 0 and confirmation_evaluations > 1 and len(relative_observations) < confirmation_evaluations and prospective:
                        while len(relative_observations) < confirmation_evaluations and time.monotonic() - started_at < max_wall_seconds:
                            extra_result, extra_metrics, extra_comparison = await paired_score(candidate)
                            confirmation_evaluation_count += 1
                            extra_score = float(extra_metrics.get("combined_score", float("-inf")))
                            if not math.isfinite(extra_score):
                                break
                            extra_valid = float(extra_metrics.get("valid", 0)) > 0
                            extra_relative = extra_comparison.get("relative_score") if paired_evaluation else extra_score if math.isfinite(extra_score) else None
                            if extra_valid and extra_relative is not None and math.isfinite(extra_relative):
                                observations.append(extra_score)
                                relative_observations.append(extra_relative)
                            else:
                                break
                    same_artifact_scores = {"observations": len(observations), "min": min(observations), "max": max(observations)}
                    aggregate_score = relative_score if index == 0 or confirmation_evaluations == 1 else score_median(relative_observations)
                    confirmed = index == 0 or confirmation_evaluations == 1 or len(relative_observations) >= confirmation_evaluations
                    artifact_confidence = {"k": confirmation_evaluations, "observations": len(relative_observations),
                        "aggregate_score": aggregate_score, "min": min(relative_observations), "max": max(relative_observations),
                        "spread": max(relative_observations) - min(relative_observations), "confirmed": confirmed}
                else:
                    same_artifact_scores = {"observations": len(observations), "min": min(observations), "max": max(observations)}
            record_high = bool(valid and aggregate_score is not None and math.isfinite(aggregate_score)
                and confirmed and (best_score is None or aggregate_score > best_score))
            score_record_improved = index > 0 and record_high
            improved = score_record_improved and duplicate_of is None
            if record_high:
                best_score, best_path = aggregate_score, candidate
                best_metrics = metrics
                if artifact_confidence is not None:
                    best_confidence = artifact_confidence
            if index > 0 and not precheck_rejection:
                if improved:
                    no_progress_streak = 0
                elif valid and math.isfinite(score):
                    no_progress_streak += 1
            if valid and math.isfinite(score):
                recent_valid_scores.append(score)
            if valid and relative_score is not None and math.isfinite(relative_score):
                archive.append({"path": str(candidate), "score": relative_score, "sha256": candidate_hash,
                    "parent": str(parent) if index else None})
            # Public scalar metrics only: bound size at the evaluator boundary.
            public_metrics: dict[str, Any] = {}
            for name, value in metrics.items():
                if not isinstance(name, str) or len(name) > 128:
                    continue
                if value is not None and not isinstance(value, (str, int, float, bool)):
                    continue
                if isinstance(value, float) and not math.isfinite(value):
                    continue
                if isinstance(value, str) and len(value) > 512:
                    continue
                entry = {**public_metrics, name: value}
                if len(json.dumps(entry, ensure_ascii=False).encode("utf-8")) <= 4096:
                    public_metrics = entry
                if len(public_metrics) >= 64:
                    break
            candidate_evidence = {"candidate": candidate.name, "sha256": candidate_hash,
                "parent": parent.name if index else None,
                "parent_sha256": hashlib.sha256(parent.read_bytes()).hexdigest() if index else None}
            if index:
                candidate_evidence["diff"] = "".join(difflib.unified_diff(
                    parent.read_text(encoding="utf-8").splitlines(keepends=True),
                    candidate.read_text(encoding="utf-8").splitlines(keepends=True),
                    fromfile=parent.name, tofile=candidate.name))
            auto_components: list[dict[str, Any]] = []
            for check in precheck_checks if isinstance(precheck_checks, list) else []:
                if isinstance(check, dict):
                    auto_components.append({"kind": check.get("kind", "tool"), "name": check.get("name"),
                        "version": check.get("version"), "trigger": check.get("trigger", "precheck"),
                        "via": "precheck", "ok": check.get("ok")})
            for item in (proposal.get("auto_attached") if index and isinstance(proposal.get("auto_attached"), list) else []):
                if isinstance(item, dict):
                    auto_components.append({"kind": item.get("kind"), "name": item.get("name"),
                        "version": item.get("version"), "trigger": item.get("trigger", "workflow_step"),
                        "via": "auto_attached", "used": bool(item.get("used"))})
            event = {"submission": proposal.get("submission"), "process_request_id": proposal.get("process_request_id"), "sha256": candidate_hash, **({"duplicate_of": duplicate_of} if duplicate_of else {}), "candidate_bytes": len(candidate_bytes), "metrics": public_metrics, "iteration": index, "candidate": str(candidate), "valid": valid,
                     "decision": proposal.get("decision"),
                     "evaluation_source": "precheck_rejection" if precheck_rejection else "infra_fault" if precheck_fault else "evaluator",
                     "validation_diagnostic": precheck_rejection or precheck_fault or diagnostic, "precheck_checks": precheck_checks, "precheck_request_id": precheck_request_id, "paired": comparison,
                     "parent": str(parent) if index else None,
                     "score": None if precheck_rejection else score if math.isfinite(score) else None,
                     "best_score": best_score, "improved": improved,
                     "score_record_improved": score_record_improved, "same_artifact_scores": same_artifact_scores,
                     "artifact_confidence": artifact_confidence,
                     "retested": retest_allowed, **({"retest_reason": retest_reason} if retest_allowed else {}),
                     **({"retest_rejected": True} if duplicate_of is not None and retest_reason and not retest_allowed else {}),
                     "no_progress_streak": no_progress_streak,
                     **({"parent_selection": parent_selection} if parent_selection else {}),
                     "model_calls": model_calls,
                     **({"duplicate_observed": True} if calibration_mode and duplicate_of is not None else {}),
                     "proposal_usage": proposal.get("usage") if index else None,
                     "components_shown": proposal.get("shown") if index else [],
                     "components_used": proposal.get("used") if index else [],
                     "components_auto": auto_components[:24],
                     "action_receipts": proposal.get("receipts") if index else [],
                     "projected_reasoning_chars": proposal.get("projected_chars", 0) if index else 0}
            latest_failure = None if valid else {"candidate": candidate.name, "sha256": candidate_hash,
                "evaluation_source": event["evaluation_source"],
                "validation_diagnostic": event["validation_diagnostic"], "metrics": public_metrics}
            failed_candidate_code = None if valid else candidate_bytes.decode("utf-8")
            with history.open("a", encoding="utf-8") as sink:
                sink.write(json.dumps(event, ensure_ascii=False, default=str) + "\n")
            print(json.dumps(event, ensure_ascii=False, default=str))

            if no_progress_stop_rounds > 0 and index > 0 and no_progress_streak >= no_progress_stop_rounds:
                noise = [{"sha256": artifact_hash[:12], "observations": len(values), "spread": max(values) - min(values)}
                    for artifact_hash, values in artifact_scores.items() if len(values) >= 2 and max(values) > min(values)]
                saturation: list[str] = []
                if target_score is not None and best_score is not None and best_score >= target_score:
                    saturation.append("target_score_reached")
                if any(len(values) >= 2 and max(values) == min(values) for values in artifact_scores.values()):
                    saturation.append("repeat_scores_identical")
                recent = recent_valid_scores[-no_progress_stop_rounds:]
                if len(recent) >= 2 and max(recent) - min(recent) <= 1e-9:
                    saturation.append("recent_scores_plateau")
                if noise or saturation:
                    stop_reason = "no_progress_noise_or_saturation"
                    stop_detail = {"reason": "sustained_no_progress_with_noise_or_saturation",
                        "no_progress_rounds": no_progress_streak, "noise": noise[:8], "saturation": saturation[:8],
                        "best_score": best_score, "best_candidate": str(best_path)}
                    with history.open("a", encoding="utf-8") as sink:
                        sink.write(json.dumps({"kind": "bounded_early_stop", "iteration": index, **stop_detail,
                            "model_calls": model_calls}, ensure_ascii=False) + "\n")
                    break
            feedback = dict(event)
            feedback["relative_score"] = relative_score
            feedback["paired_evaluation"] = paired_evaluation
            llm_timeout = self.cfg.llm.get("timeout", 60)
            evolution_timeout = self.cfg.algorithm.get("evolution_timeout", None if llm_timeout is None else max(float(llm_timeout), 300.0))
            attempts_remaining = max_candidate_attempts is None or attempted_iterations < max_candidate_attempts
            review_available = bool(attempts_remaining and evaluated_candidates < iterations and time.monotonic() - started_at < max_wall_seconds and allowed_evolution_layers and (budget is None or model_calls < budget))
            if _DEBUG_WFD:
                print('WFD algorithm', index, 'eval', evaluated_candidates, 'iter', iterations, 'att', attempted_iterations, 'mca', max_candidate_attempts, 'attempts_remaining', attempts_remaining, 'model_calls', model_calls, 'budget', budget, 'layers', allowed_evolution_layers, 'review_available', review_available, flush=True)
            evolution_payload = {"op": "evolve", "root": str(output), "task": context,
                               "default_evolution": default_evolution, "review_available": review_available,
                               "feedback": feedback, "code": candidate.read_text(encoding="utf-8"), "candidate_evidence": candidate_evidence, "history": _history_context(history),
                               "failed_candidate_code": failed_candidate_code,
                               "use_workflow": bool(self.cfg.algorithm.get("use_workflow", True)),
                               "seed_method_skill": bool(self.cfg.algorithm.get("seed_method_skill", True)),
                               "model": str(self.cfg.llm.model), "api_base": str(self.cfg.llm.api_base),
                               "max_tokens": self.cfg.llm.max_tokens,
                               "context_window_tokens": int(self.cfg.llm.get("context_window_tokens", 102400)),
                               "temperature": float(self.cfg.llm.get("temperature", 0.7)),
                               "reasoning_effort": self.cfg.llm.get("evolve_reasoning_effort", self.cfg.llm.get("reasoning_effort")),
                               "max_reasoning_chars": self.cfg.algorithm.get("evolve_max_reasoning_chars", 20000),
                               "json_response": bool(self.cfg.llm.get("json_response", False)),
                               "timeout_ms": None if evolution_timeout is None else int(float(evolution_timeout) * 1000),
                               "retries": int(self.cfg.llm.get("retries", 3)),
                               "retry_delay_ms": int(float(self.cfg.llm.get("retry_delay", 5)) * 1000),
                               "max_wall_ms": remaining_wall_ms(),
                               "reasoning_projection": reasoning_projection, "max_turns": max_turns,
                               "allow_agent_stop": allow_agent_stop,
                               **({"target_score": target_score} if target_score is not None else {}),
                               "max_consults_per_evolution": int(self.cfg.algorithm.get("max_consults_per_evolution", 1)),
                               "allow_consult": controls.get("allowConsult", True),
                               "allowed_evolution_layers": allowed_evolution_layers,
                               **({"allowed_carriers": allowed_carriers} if allowed_carriers is not None else {}),
                               **prime,
                               "remaining_model_calls": None if budget is None else budget - model_calls,
                               "pass_result": {"pass": evaluated_candidates + 1, "max_iterations": iterations, "executed": 1,
                                   "new_states": int(improved), "failures": int(not valid), "surprises": 0,
                                   "completed": bool(metrics.get("completed", False)), "no_progress": not improved,
                                   "facts": [f"candidate={candidate.name}", f"valid={valid}", f"score={score}", "metrics=" + json.dumps(public_metrics, ensure_ascii=False)]}}
            # Settle the scored unit before deciding whether the next review is worth a model call.
            settled = await invoke({**evolution_payload, "op": "settle",
                "candidate_ids": [Path(entry["path"]).stem for entry in archive]}, model_env)
            domain_policy = settled.get("domain_policy")
            if allow_agent_stop and domain_policy and domain_policy.get("flow", {}).get("onSettle") == "stop":
                stop_reason = "agent_stopped"
                stop_detail = {"reason": "Agent policy requested stop", "evidence": [str(domain_policy.get("source"))]}
                with history.open("a", encoding="utf-8") as sink:
                    sink.write(json.dumps({"kind": "agent_stop", "operation": "settle", **stop_detail, "model_calls": model_calls}) + "\n")
                break
            if isinstance(domain_policy, dict):
                controls = domain_policy.get("controls") or {}
                guards = domain_policy.get("guards") or {}
                policy_evolution = domain_policy.get("evolution")
                with history.open("a", encoding="utf-8") as sink:
                    sink.write(json.dumps({"kind": "domain_policy", "after_iteration": index,
                        "source": domain_policy.get("source"), "version": domain_policy.get("version"),
                        "controls": controls, "evolution": policy_evolution}) + "\n")
            else:
                controls = {}
                guards = {}
                policy_evolution = None
            review_schedule = settled.get("review_schedule") or {"scheduled": False}
            if _DEBUG_WFD:
                print('WFD settled2', 'model_calls', model_calls, 'schedule', review_schedule, 'settled_keys', sorted(settled.keys()) if isinstance(settled, dict) else type(settled).__name__, flush=True)
            if evolution_schedule in {"events", "in_task"}:
                with history.open("a", encoding="utf-8") as sink:
                    sink.write(json.dumps({"kind": "review_schedule", "after_iteration": index, **review_schedule}) + "\n")
                evolution_payload["history"] = _history_context(history)
            evolution_payload["allow_consult"] = controls.get("allowConsult", True)
            if _DEBUG_WFD:
                print('WFD after-sched', review_schedule.get('scheduled'), flush=True)
            if not review_schedule["scheduled"]:
                continue
            evolution_round = 0
            while True:
                evolution_payload["remaining_model_calls"] = None if budget is None else budget - model_calls
                evolution_payload["max_wall_ms"] = remaining_wall_ms()
                if evolution_payload["op"] == "evolve" and ((budget is not None and model_calls >= budget) or
                        (remaining_wall_ms() is not None and remaining_wall_ms() <= 0)):
                    break
                if _DEBUG_WFD:
                    print('WFD pre-invoke op', evolution_payload.get('op'), 'rem', evolution_payload.get('remaining_model_calls'), flush=True)
                try:
                    evolution = await invoke(evolution_payload, model_env)
                except RuntimeError as error:
                    calls, recorded_usage = account_attempt()
                    failed_model_calls += 1
                    with history.open("a", encoding="utf-8") as sink:
                        sink.write(json.dumps({"kind": "model_failure", "iteration": index,
                            "operation": "evolve", "error": str(error)[-2000:], "model_calls": model_calls,
                            "attempt_calls": calls, "usage": recorded_usage}) + "\n")
                    state_path = output / "harness" / "runtime-state.json"
                    state = json.loads(state_path.read_text(encoding="utf-8")) if state_path.is_file() else {}
                    state["recovery"] = str(error)[:200]
                    state_path.parent.mkdir(parents=True, exist_ok=True)
                    state_path.write_text(json.dumps(state), encoding="utf-8")
                    await invoke({**evolution_payload, "op": "settle",
                        "candidate_ids": [Path(entry["path"]).stem for entry in archive]}, model_env)
                    break
                if _DEBUG_WFD:
                    print('WFD evolution', type(evolution).__name__, list(evolution.keys()) if isinstance(evolution, dict) else evolution, flush=True)
                if evolution_payload["op"] == "evolve":
                    calls, recorded_usage = account_attempt()
                    if evolution.get("error"):
                        failed_model_calls += 1
                        with history.open("a", encoding="utf-8") as sink:
                            sink.write(json.dumps({"kind": "protocol_failure", "iteration": index,
                                "operation": "evolve", "error": evolution["error"],
                                "receipts": evolution.get("receipts", []), "model_calls": model_calls,
                                "attempt_calls": calls, "usage": recorded_usage}, ensure_ascii=False) + "\n")
                        break
                if allow_agent_stop and evolution.get("stop") is True:
                    stop_reason = "agent_stopped"
                    stop_detail = {"reason": evolution["reason"], "evidence": evolution.get("evidence", [])}
                    with history.open("a", encoding="utf-8") as sink:
                        sink.write(json.dumps({"kind": "agent_stop", "operation": "evolve", **stop_detail, "model_calls": model_calls}) + "\n")
                    break
                if "loop" in evolution:
                    evolution_round += 1
                    loop = evolution["loop"]
                    with history.open("a", encoding="utf-8") as sink:
                        sink.write(json.dumps({"kind": "harness_evolution", "after_iteration": index,
                            "round": evolution_round,
                            "applied": evolution.get("applied", []), "loop": loop,
                            "settlement": evolution.get("settlement"), "model_calls": model_calls,
                            "components_shown": evolution.get("shown"), "components_used": evolution.get("used"),
                            "action_receipts": evolution.get("receipts"), "projected_reasoning_chars": evolution.get("projected_chars", 0),
                            "usage": evolution.get("usage")}, ensure_ascii=False, default=str) + "\n")
                refreshed = await invoke({**evolution_payload, "op": "refresh_policy",
                    "candidate_ids": [Path(entry["path"]).stem for entry in archive]}, model_env)
                refreshed_policy = refreshed.get("domain_policy")
                if isinstance(refreshed_policy, dict):
                    controls = refreshed_policy.get("controls") or {}
                    guards = refreshed_policy.get("guards") or {}
                    policy_evolution = refreshed_policy.get("evolution")
                    evolution_payload["allow_consult"] = controls.get("allowConsult", True)
                else:
                    controls = {}
                    guards = {}
                    policy_evolution = None
                    evolution_payload["allow_consult"] = True
                if not (evolution.get("review_schedule") or {}).get("scheduled") or (budget is not None and model_calls >= budget) or (remaining_wall_ms() is not None and remaining_wall_ms() <= 0):
                    break
                evolution_payload["history"] = _history_context(history)

            if stop_reason == "agent_stopped":
                break

        (output / "result.json").write_text(json.dumps({"best_candidate": str(best_path),
            "best_score": best_score, "best_metrics": best_metrics, "model_calls": model_calls,
            "evolution_arm": evolution_arm,
            "planned_iterations": iterations, "attempted_iterations": attempted_iterations,
            "max_candidate_attempts": max_candidate_attempts,
            "evaluated_candidates": evaluated_candidates,
            "unique_evaluated_candidates": max(0, evaluated_candidates - duplicate_evaluated_candidates),
            "duplicate_evaluated_candidates": duplicate_evaluated_candidates,
            "artifact_retests": total_artifact_retests,
            "confirmation_evaluations": confirmation_evaluation_count,
            "best_confidence": best_confidence,
            "plateau_switches": plateau_switches,
            "completed": evaluated_candidates == iterations,
            "stop_reason": stop_reason, **({"stop_detail": stop_detail} if stop_detail else {}),
            "usage": total_usage, "failed_model_calls": failed_model_calls,
            "elapsed_seconds": time.monotonic() - started_at}, indent=2, default=str), encoding="utf-8")

    @staticmethod
    def _runtime_timeout(payload: dict[str, Any]) -> float | None:
        if "timeout_ms" in payload and payload["timeout_ms"] is None:
            return None
        default_timeout_ms = 300000 if payload.get("op") == "evolve" else 60000
        request_timeout = float(payload.get("timeout_ms", default_timeout_ms)) / 1000
        retries = int(payload.get("retries", 0))
        retry_delay = float(payload.get("retry_delay_ms", 5000)) / 1000
        max_turns = max(1, int(payload.get("max_turns", 1)))
        extra_calls = 1 + (max(0, int(payload.get("max_consults_per_evolution", 1))) if payload.get("op") == "evolve" else 0)
        call_slots = max_turns + extra_calls
        if payload.get("remaining_model_calls") is not None:
            call_slots = min(call_slots, max(1, int(payload["remaining_model_calls"])))
        timeout = (request_timeout * (retries + 1) + retry_delay * retries) * call_slots + 30
        if payload.get("max_wall_ms") is not None:
            timeout = min(timeout, float(payload["max_wall_ms"]) / 1000 + 30)
        return timeout

    @staticmethod
    def _runtime(payload: dict[str, Any], env: dict[str, str]) -> dict[str, Any]:
        if payload["op"] not in {"settle", "refresh_policy"}:
            (Path(payload["root"]) / "harness" / "runtime-attempt.json").unlink(missing_ok=True)
        timeout = CognitiveHarnessAlgorithm._runtime_timeout(payload)
        try:
            process = subprocess.run(["node", "--experimental-transform-types", str(RUNTIME)],
                input=json.dumps(payload, default=str), text=True, capture_output=True, env=env,
                timeout=timeout)
        except subprocess.TimeoutExpired as error:
            raise RuntimeError(f"cognitive runtime timed out after {error.timeout}s") from error
        if process.returncode:
            raise RuntimeError(f"cognitive runtime failed: {process.stderr[-2000:]}")
        return json.loads(process.stdout)
