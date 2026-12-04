"""Keep Frontier-Eval's evaluator authoritative while the layered harness evolves online."""

from __future__ import annotations

import asyncio
import hashlib
import json
import math
import os
import shutil
import subprocess
import time
from pathlib import Path
from typing import Any

from frontier_eval.algorithms.base import Algorithm
from frontier_eval.tasks.base import Task

from .arms import EVOLUTION_LAYERS
from .context import compact_history, component_feedback, prepare_task_context


ROOT = Path(__file__).resolve().parents[2]
RUNTIME = ROOT / "integrations" / "frontier_engineering" / "runtime.ts"


def _metrics(result: Any) -> dict[str, Any]:
    if isinstance(result, dict):
        return result
    value = getattr(result, "metrics", None)
    if not isinstance(value, dict):
        raise TypeError("Frontier evaluator returned neither metrics mapping nor EvaluationResult")
    return value


class CognitiveHarnessAlgorithm(Algorithm):
    NAME = "cognitive_harness"

    async def run(self, task: Task) -> None:
        output = Path(str(self.cfg.run.output_dir)).resolve()
        output.mkdir(parents=True, exist_ok=True)
        candidates = output / "candidates"
        candidates.mkdir(exist_ok=True)
        initial = task.initial_program_path().resolve()
        if task.NAME == "unified":
            from frontier_eval.tasks.unified.spec import load_unified_task_spec

            spec = load_unified_task_spec(task_cfg=self.cfg.task, repo_root=self.repo_root)
            task_doc = spec.benchmark_dir / "Task.md"
            documents = [spec.benchmark_dir / relative for relative in spec.agent_files
                         if spec.benchmark_dir / relative != initial]
            context, review_context, context_sources = prepare_task_context(task_doc, documents, spec.constraints_text)
        else:
            context, review_context, context_sources = prepare_task_context(initial.parent.parent / "Task.md", [], "")
        (output / "task-context.json").write_text(json.dumps({"propose": context, "evolve": review_context,
            "sources": context_sources}, ensure_ascii=False), encoding="utf-8")
        iterations = max(0, int(self.cfg.algorithm.iterations))
        initial_copy = candidates / f"candidate_000{initial.suffix}"
        shutil.copy2(initial, initial_copy)
        initial_hash = hashlib.sha256(initial_copy.read_bytes()).hexdigest()
        paired_evaluation = bool(self.cfg.algorithm.get("paired_evaluation", False))
        best_path = initial_copy
        best_score: float | None = None
        history = output / "history.jsonl"
        key = str(self.cfg.llm.api_key or "")
        if iterations and not key:
            raise ValueError("OPENAI_API_KEY is required when algorithm.iterations > 0")
        model_env = {**os.environ, "COGNITIVE_MODEL_API_KEY": key}
        call_limit = self.cfg.algorithm.get("max_model_calls")
        budget = math.inf if call_limit is None else int(call_limit)
        model_calls = 0
        best_metrics: dict[str, Any] = {}
        total_usage: dict[str, int] = {}
        failed_model_calls = 0
        evaluated_candidates = 0
        attempted_iterations = 0
        evaluator_calls = 0
        baseline_evaluated = False
        precheck_rejections = 0
        stop_reason = "iterations_exhausted"
        started_at = time.monotonic()
        wall_limit = self.cfg.algorithm.get("max_wall_seconds")
        max_wall_seconds = math.inf if wall_limit is None else float(wall_limit)
        reasoning_projection = bool(self.cfg.algorithm.get("reasoning_projection", False))
        prime = {f"prime_p{number}": bool(self.cfg.algorithm.get(f"prime_p{number}", True)) for number in range(1, 5)}
        legacy_turns = self.cfg.algorithm.get("max_turns")
        propose_max_turns = max(1, min(8, int(self.cfg.algorithm.get("propose_max_turns", legacy_turns if legacy_turns is not None else 4))))
        evolve_max_turns = max(1, min(8, int(self.cfg.algorithm.get("evolve_max_turns", legacy_turns if legacy_turns is not None else 6))))
        request_timeout = self.cfg.llm.get("timeout")
        tool_timeout = self.cfg.algorithm.get("tool_timeout")
        evolution_arm = str(self.cfg.algorithm.get("evolution_arm", "full"))
        if evolution_arm not in EVOLUTION_LAYERS:
            raise ValueError(f"unknown evolution_arm: {evolution_arm}")
        allowed_evolution_layers = EVOLUTION_LAYERS[evolution_arm]
        archive: list[dict[str, Any]] = []
        controls: dict[str, Any] = {}
        pipeline: dict[str, Any] = {}
        policy_evolution: dict[str, Any] | None = None
        last_evolution_index = -1 if self.cfg.algorithm.get("evolution_every_n_units") == 1 else 0
        last_review_iteration = -1
        seen_review_events: set[str] = set()
        no_progress_streak = 0
        stage_name: str | None = None

        def remaining_calls() -> int | None:
            # Unlimited globally; each operation retains its turn/consult bounds.
            return max(0, int(budget - model_calls)) if math.isfinite(budget) else None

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

        async def evaluate(candidate: Path):
            nonlocal evaluator_calls
            evaluator_calls += 1
            return await asyncio.to_thread(task.evaluate_program, candidate)

        async def paired_score(candidate: Path) -> tuple[Any, dict[str, Any], dict[str, Any]]:
            if not paired_evaluation:
                result = await evaluate(candidate)
                return result, _metrics(result), {}
            if candidate == initial_copy:
                result = await evaluate(candidate)
                metrics = _metrics(result)
                return result, metrics, {"baseline_before": metrics, "baseline_after": metrics,
                    "relative_score": 1.0 if float(metrics.get("valid", 0)) > 0 else None}
            before = _metrics(await evaluate(initial_copy))
            result = await evaluate(candidate)
            metrics = _metrics(result)
            after = _metrics(await evaluate(initial_copy))
            valid = float(metrics.get("valid", 0)) > 0 and all(float(item.get("valid", 0)) > 0 for item in (before, after))
            reference = (float(before.get("combined_score", 0)) + float(after.get("combined_score", 0))) / 2
            comparison = {"baseline_before": before, "baseline_after": after,
                "relative_score": float(metrics.get("combined_score", 0)) / reference if valid and reference > 0 else None}
            return result, metrics, comparison

        max_consecutive_failures = max(1, int(self.cfg.algorithm.get("max_consecutive_failures", 3)))
        consecutive_failures = 0
        index = -1
        while evaluated_candidates < iterations or index < 0:
            if consecutive_failures >= max_consecutive_failures:
                stop_reason = "consecutive_failures_exhausted"
                break
            index += 1
            if time.monotonic() - started_at >= max_wall_seconds:
                stop_reason = "wall_budget_exhausted"
                break
            candidate = initial_copy if index == 0 else candidates / f"candidate_{index:03d}{initial.suffix}"
            proposal: dict[str, Any] = {}
            if index:
                parent = best_path
                selection = controls.get("parentSelection", "best")
                if selection == "root":
                    parent = initial_copy
                elif selection == "diverse" and archive:
                    alternatives = [entry for entry in archive if Path(entry["path"]) != best_path]
                    if alternatives:
                        parent = Path(max(alternatives, key=lambda entry: entry["score"])["path"])
                elif isinstance(selection, str) and any(Path(entry["path"]).stem == selection for entry in archive):
                    parent = next(Path(entry["path"]) for entry in archive if Path(entry["path"]).stem == selection)
                payload = {
                    "op": "propose", "root": str(output), "task": context,
                    "code": parent.read_text(encoding="utf-8"), "history": compact_history(history),
                    "history_format": "compact-v1", "context_sources": context_sources,
                    "edit_mode": controls.get("editMode"), "unit_id": index,
                    "allow_consult": controls.get("allowConsult", True),
                    "allowed_evolution_layers": allowed_evolution_layers,
                    "candidate_budget": {"evaluated": evaluated_candidates, "target": iterations},
                    "model": str(self.cfg.llm.model), "api_base": str(self.cfg.llm.api_base),
                    "max_tokens": int(self.cfg.llm.max_tokens),
                    "context_window_tokens": int(self.cfg.llm.get("context_window_tokens", 102400)),
                    "temperature": float(self.cfg.llm.get("temperature", 0.7)),
                    "reasoning_effort": self.cfg.llm.get("reasoning_effort"),
                    "json_response": bool(self.cfg.llm.get("json_response", False)),
                    "timeout_ms": None if request_timeout is None else int(float(request_timeout) * 1000),
                    "retries": int(self.cfg.llm.get("retries", 3)),
                    "retry_delay_ms": int(float(self.cfg.llm.get("retry_delay", 5)) * 1000),
                    "max_wall_ms": remaining_wall_ms(),
                    "reasoning_projection": reasoning_projection, "max_turns": propose_max_turns,
                    "tool_timeout_ms": None if tool_timeout is None else int(float(tool_timeout) * 1000),
                    **prime,
                    "remaining_model_calls": remaining_calls(),
                }
                if model_calls >= budget:
                    stop_reason = "model_budget_exhausted"
                    break
                attempted_iterations += 1
                try:
                    proposal = self._runtime(payload, model_env)
                except RuntimeError as error:
                    calls, recorded_usage = account_attempt()
                    failed_model_calls += 1
                    consecutive_failures += 1
                    with history.open("a", encoding="utf-8") as sink:
                        sink.write(json.dumps({"kind": "model_failure", "iteration": index,
                            "operation": "propose", "error": str(error)[-2000:], "model_calls": model_calls,
                            "attempt_calls": calls, "usage": recorded_usage}) + "\n")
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
                    continue
                code = proposal.get("code")
                if not isinstance(code, str) or not code.strip():
                    failed_model_calls += 1
                    consecutive_failures += 1
                    with history.open("a", encoding="utf-8") as sink:
                        sink.write(json.dumps({"kind": "protocol_failure", "iteration": index,
                            "operation": "propose", "error": "model did not return code", "model_calls": model_calls,
                            "attempt_calls": calls, "usage": recorded_usage}) + "\n")
                    continue
                candidate.write_text(code, encoding="utf-8")

            precheck_error = ""
            prior_outputs: dict[str, Any] = dict(proposal.get("pipeline_outputs") or {})
            check = pipeline.get("precheck") or {}
            check_names = [ref["name"] for ref in check.get("tools", [])] or controls.get("precheckTools", [])
            if index and check_names:
                for repair in range(2):
                    try:
                        checked = self._runtime({"op": "precheck", "root": str(output),
                            "code": candidate.read_text(encoding="utf-8"), "unit_id": index,
                            "precheck_tools": check_names, "precheck_refs": check.get("tools"),
                            "prime_p1": prime["prime_p1"], "allowed_evolution_layers": allowed_evolution_layers,
                            "max_wall_ms": remaining_wall_ms(),
                            "tool_timeout_ms": None if tool_timeout is None else int(float(tool_timeout) * 1000)}, model_env)
                        precheck_error = str(checked.get("error", ""))
                        for key, receipt in checked.get("outputs", {}).items():
                            if key in prior_outputs:
                                receipt.setdefault("firstCheck", prior_outputs[key])
                            prior_outputs[key] = receipt
                    except RuntimeError as error:
                        precheck_error = str(error)[-500:]
                        break
                    if (not precheck_error or not checked.get("repairable") or repair
                            or check.get("maxRepairs", 0) != 1 or model_calls >= budget
                            or remaining_wall_ms() is not None and remaining_wall_ms() <= 0):
                        break
                    try:
                        repaired = self._runtime({**payload, "code": candidate.read_text(encoding="utf-8"),
                            "repair_diagnostic": precheck_error, "edit_mode": "patch",
                            "remaining_model_calls": 1, "max_turns": 1, "retries": 0,
                            "max_wall_ms": remaining_wall_ms()}, model_env)
                    except RuntimeError:
                        account_attempt()
                        failed_model_calls += 1
                        break
                    account_attempt()
                    if repaired.get("error") or not isinstance(repaired.get("code"), str) or not repaired["code"].strip():
                        failed_model_calls += 1
                        break
                    candidate.write_text(repaired["code"], encoding="utf-8")
                    proposal.setdefault("receipts", []).extend(repaired.get("receipts") or [])
                    for entry in repaired.get("component_usage") or []:
                        previous = next((item for item in proposal.get("component_usage", []) if item["ref"] == entry["ref"]), None)
                        if previous:
                            previous["uses"] = sorted(set(previous["uses"] + entry["uses"]))
                            previous["failures"].extend(entry["failures"])
                        else:
                            proposal.setdefault("component_usage", []).append(entry)

            # Checker executions happen outside propose; attach their exact versions to the same scored unit.
            for key, receipt in prior_outputs.items():
                if not key.startswith("precheck/"):
                    continue
                ref = receipt["ref"]
                entry = next((item for item in proposal.get("component_usage", []) if item["ref"] == ref), None)
                if entry is None:
                    entry = {"ref": ref, "shown": False, "selected": True, "reads": 0,
                             "uses": [], "failures": [], "changed_action": "unknown"}
                    proposal.setdefault("component_usage", []).append(entry)
                for check_receipt in [receipt.get("firstCheck"), receipt]:
                    if not check_receipt:
                        continue
                    if check_receipt["status"] in ("passed", "rejected") and "bound_invocation" not in entry["uses"]:
                        entry["uses"].append("bound_invocation")
                    if check_receipt["status"] != "passed":
                        entry["failures"].append(check_receipt["summary"][:160])
                if entry["uses"]:
                    identifier = f"{ref['kind']}/{ref['name']}@v{ref['version']}"
                    if identifier not in proposal.setdefault("used", []):
                        proposal["used"].append(identifier)

            if hashlib.sha256(initial_copy.read_bytes()).hexdigest() != initial_hash:
                raise RuntimeError("initial program changed during the experiment")
            if precheck_error:
                result, metrics, comparison = None, {"valid": 0}, {}
                precheck_rejections += 1
                consecutive_failures += 1
            else:
                result, metrics, comparison = await paired_score(candidate)
                if index:
                    evaluated_candidates += 1
                else:
                    baseline_evaluated = True
                consecutive_failures = 0
            diagnostic = ""
            artifacts = getattr(result, "artifacts", None)
            if isinstance(artifacts, dict) and float(metrics.get("valid", 0)) <= 0:
                diagnostic = str(artifacts.get("error_message", ""))[:500]
                detail = str(artifacts.get("user_artifact::validate_detail", "") or artifacts.get("validate_detail", ""))
                if detail:
                    diagnostic = (diagnostic + "\n" + detail.splitlines()[0])[:1000]
            valid = float(metrics.get("valid", 0)) > 0
            score = float(metrics.get("combined_score", float("-inf")))
            if not math.isfinite(score):
                score = float("-inf")
            relative_score = comparison.get("relative_score") if paired_evaluation else score
            improved = valid and relative_score is not None and math.isfinite(relative_score) and (best_score is None or relative_score > best_score)
            if improved:
                best_score, best_path = relative_score, candidate
                best_metrics = metrics
            if valid and relative_score is not None and math.isfinite(relative_score):
                archive.append({"path": str(candidate), "score": relative_score,
                    "parent": str(parent) if index else None})
            no_progress_streak = 0 if improved else no_progress_streak + 1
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
            if proposal.get("orchestration"):
                action_receipt = proposal["orchestration"]["next_action"]
                action_receipt["proposal_code_hash"] = action_receipt["code_hash"]
                action_receipt["code_hash"] = hashlib.sha256(candidate.read_bytes()).hexdigest()
            event = {"kind": "baseline" if index == 0 else "precheck_rejection" if precheck_error else "candidate_evaluation", "metrics": public_metrics, "iteration": index, "candidate": str(candidate), "valid": valid,
                     "decision": proposal.get("decision"),
                     "validation_diagnostic": precheck_error or diagnostic, "paired": comparison,
                     "failure_kind": "precheck" if precheck_error else "evaluation" if not valid else None,
                     "orchestration_outputs": prior_outputs,
                     "component_usage": proposal.get("component_usage", []),
                     "orchestration": proposal.get("orchestration"),
                     "parent": str(parent) if index else None,
                     "score": score if math.isfinite(score) else None, "best_score": best_score, "improved": improved, "model_calls": model_calls,
                     "proposal_usage": proposal.get("usage") if index else None,
                     "components_shown": proposal.get("shown") if index else [],
                     "components_used": proposal.get("used") if index else [],
                     "action_receipts": proposal.get("receipts") if index else [],
                     "projected_reasoning_chars": proposal.get("projected_chars", 0) if index else 0}
            with history.open("a", encoding="utf-8") as sink:
                sink.write(json.dumps(event, ensure_ascii=False, default=str) + "\n")
            print(json.dumps(event, ensure_ascii=False, default=str))

            feedback = dict(event)
            feedback["relative_score"] = relative_score
            feedback["paired_evaluation"] = paired_evaluation
            feedback["raw_best_score"] = best_metrics.get("combined_score")
            if artifacts is not None:
                feedback["artifacts"] = artifacts
            evolution_timeout = self.cfg.algorithm.get("evolution_timeout", request_timeout)
            review_ready = evaluated_candidates >= max(0, int(self.cfg.algorithm.get("evolution_start_after", 0)))
            evolution_payload = {"op": "evolve" if review_ready and evaluated_candidates < iterations and time.monotonic() - started_at < max_wall_seconds and allowed_evolution_layers and model_calls < budget else "settle", "root": str(output), "task": review_context,
                               "history_format": "compact-v1", "context_sources": context_sources,
                               "code": candidate.read_text(encoding="utf-8"),
                               "feedback": feedback, "prior_outputs": prior_outputs,
                               "component_feedback": component_feedback(history, last_review_iteration),
                               "candidate_ids": [Path(entry["path"]).stem for entry in archive], "history": compact_history(history, latest_iteration=index),
                               "model": str(self.cfg.llm.model), "api_base": str(self.cfg.llm.api_base),
                               "max_tokens": int(self.cfg.algorithm.get("evolution_max_tokens", self.cfg.llm.max_tokens)),
                               "context_window_tokens": int(self.cfg.llm.get("context_window_tokens", 102400)),
                               "temperature": float(self.cfg.llm.get("temperature", 0.7)),
                               "reasoning_effort": self.cfg.algorithm.get("evolution_reasoning_effort", self.cfg.llm.get("reasoning_effort")),
                               "json_response": bool(self.cfg.llm.get("json_response", False)),
                               "timeout_ms": None if evolution_timeout is None else int(float(evolution_timeout) * 1000),
                               "retries": int(self.cfg.llm.get("retries", 3)),
                               "retry_delay_ms": int(float(self.cfg.llm.get("retry_delay", 5)) * 1000),
                               "max_wall_ms": remaining_wall_ms(),
                               "reasoning_projection": reasoning_projection, "max_turns": evolve_max_turns,
                               "tool_timeout_ms": None if tool_timeout is None else int(float(tool_timeout) * 1000),
                               "max_consults_per_evolution": int(self.cfg.algorithm.get("max_consults_per_evolution", 1)),
                               "allow_consult": controls.get("allowConsult", True),
                               "allowed_evolution_layers": allowed_evolution_layers,
                               "candidate_budget": {"evaluated": evaluated_candidates, "target": iterations},
                               **prime,
                               "remaining_model_calls": remaining_calls(),
                               "pass_result": {"pass": evaluated_candidates + precheck_rejections + 1, "max_iterations": iterations, "executed": 1,
                                   "new_states": int(improved), "failures": int(not valid), "surprises": 0,
                                   "completed": bool(metrics.get("completed", False)), "no_progress": not improved,
                                   "facts": [f"candidate={candidate.name}", f"valid={valid}", f"score={score}", "metrics=" + json.dumps(public_metrics, ensure_ascii=False)]}}
            # Settle the scored unit before deciding whether the next review is worth a model call.
            settled = self._runtime({**evolution_payload, "op": "settle",
                "candidate_ids": [Path(entry["path"]).stem for entry in archive]}, model_env)
            domain_policy = settled.get("domain_policy")
            next_stage = ((domain_policy or {}).get("stage") or {}).get("name") or (settled.get("settlement") or {}).get("phase")
            stage_shift = stage_name is not None and next_stage != stage_name
            stage_name = next_stage
            if isinstance(domain_policy, dict):
                controls = domain_policy.get("controls") or {}
                pipeline = domain_policy.get("pipeline") or {}
                policy_evolution = domain_policy.get("evolution")
                with history.open("a", encoding="utf-8") as sink:
                    sink.write(json.dumps({"kind": "domain_policy", "after_iteration": index,
                        "source": domain_policy.get("source"), "version": domain_policy.get("version"),
                        "controls": controls, "evolution": policy_evolution,
                        "stage": domain_policy.get("stage"), "pipeline": pipeline,
                        "ref": domain_policy.get("ref"), "resolved": domain_policy.get("resolved")}) + "\n")
            else:
                controls = {}
                pipeline = {}
                policy_evolution = None
            # Default reviews happen between evaluated candidates, with novel failures waking early.
            event_keys = set()
            if not valid:
                event_keys.add("invalid/" + (precheck_error or diagnostic or str(event["failure_kind"])))
            for entry in event.get("component_usage") or []:
                for failure in entry["failures"]:
                    event_keys.add(json.dumps([entry["ref"], failure], sort_keys=True))
            for receipt in prior_outputs.values():
                if receipt.get("status") == "error":
                    event_keys.add(json.dumps([receipt.get("ref"), receipt.get("summary")], sort_keys=True))
            if no_progress_streak >= 3:
                event_keys.add("stagnation/" + str(best_score))
            if policy_evolution is not None:
                interval = policy_evolution.get("everyNUnits", 1)
                events = policy_evolution.get("onEvents") or []
                wake = (not valid and "invalid" in events or
                    no_progress_streak >= 2 and "no_progress" in events or
                    math.isfinite(budget) and budget - model_calls <= 2 and "budget_low" in events or
                    stage_shift and "stage_shift" in events)
            else:
                interval = max(0, int(self.cfg.algorithm.get("evolution_every_n_units", 3)))
                wake = index > 0 and bool(event_keys - seen_review_events)
            due = interval > 0 and evaluated_candidates - last_evolution_index >= interval or wake
            if not due or (policy_evolution or {}).get("maxRounds") == 0:
                evolution_payload["op"] = "settle"
            with history.open("a", encoding="utf-8") as sink:
                sink.write(json.dumps({"kind": "orchestration.cadence", "after_iteration": index,
                    "source": "L5" if policy_evolution is not None else "default",
                    "due": bool(due), "next_operation": evolution_payload["op"],
                    "reason": "event" if wake else "interval" if due else "not_due"}) + "\n")
            evolution_payload["allow_consult"] = controls.get("allowConsult", True)
            if evolution_payload["op"] == "settle":
                continue
            review_limit = min(2, (policy_evolution or {}).get("maxRounds", 2))
            policy_changed = False
            for evolution_round in range(1, review_limit + 1):
                evolution_payload["allow_evolution_continue"] = evolution_round < review_limit
                evolution_payload["remaining_model_calls"] = remaining_calls()
                evolution_payload["max_wall_ms"] = remaining_wall_ms()
                if evolution_payload["op"] == "evolve" and (model_calls >= budget or
                        (remaining_wall_ms() is not None and remaining_wall_ms() <= 0)):
                    break
                try:
                    evolution = self._runtime(evolution_payload, model_env)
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
                    self._runtime({**evolution_payload, "op": "settle",
                        "candidate_ids": [Path(entry["path"]).stem for entry in archive]}, model_env)
                    break
                if evolution_payload["op"] == "evolve":
                    calls, recorded_usage = account_attempt()
                    last_evolution_index = evaluated_candidates
                    last_review_iteration = index
                    seen_review_events.update(event_keys)
                    if evolution.get("error"):
                        failed_model_calls += 1
                        with history.open("a", encoding="utf-8") as sink:
                            sink.write(json.dumps({"kind": "protocol_failure", "iteration": index,
                                "operation": "evolve", "error": evolution["error"],
                                "receipts": evolution.get("receipts", []), "model_calls": model_calls,
                                "attempt_calls": calls, "usage": recorded_usage}, ensure_ascii=False) + "\n")
                        break
                applied = evolution.get("applied", [])
                policy_changed |= any(item.get("kind") == "orchestration" for item in applied)
                if "loop" in evolution:
                    loop = evolution["loop"]
                    with history.open("a", encoding="utf-8") as sink:
                        sink.write(json.dumps({"kind": "harness_evolution", "after_iteration": index,
                            "round": evolution_round,
                            "applied": applied, "loop": loop,
                            "continuation_stop": evolution.get("continuation_stop"),
                            "continuation_evidence": evolution.get("continuation_evidence", []),
                            "settlement": evolution.get("settlement"), "model_calls": model_calls,
                            "components_shown": evolution.get("shown"), "components_used": evolution.get("used"),
                            "action_receipts": evolution.get("receipts"), "component_usage": evolution.get("component_usage"), "review_id": evolution.get("review_id"),
                            "decision": evolution.get("decision"), "projected_reasoning_chars": evolution.get("projected_chars", 0),
                            "usage": evolution.get("usage")}, ensure_ascii=False, default=str) + "\n")
                if not applied or not evolution.get("continue_evolution") or not evolution.get("continuation_evidence") or evolution_round == review_limit:
                    break
                evolution_payload["history"] = compact_history(history, latest_iteration=index)

            # A newly published/revised/retired policy governs the next candidate.
            if policy_changed:
                refreshed = self._runtime({**evolution_payload, "op": "settle",
                    "candidate_ids": [Path(entry["path"]).stem for entry in archive]}, model_env)
                current_policy = refreshed.get("domain_policy") or {}
                controls = current_policy.get("controls") or {}
                pipeline = current_policy.get("pipeline") or {}
                policy_evolution = current_policy.get("evolution")
                stage_name = (current_policy.get("stage") or {}).get("name") or stage_name

        (output / "result.json").write_text(json.dumps({"best_candidate": str(best_path),
            "best_score": best_score, "best_metrics": best_metrics, "model_calls": model_calls,
            "evolution_arm": evolution_arm,
            "planned_iterations": iterations, "attempted_iterations": attempted_iterations,
            "evaluated_candidates": evaluated_candidates, "settled_units": evaluated_candidates + precheck_rejections,
            "baseline_evaluated": baseline_evaluated, "precheck_rejections": precheck_rejections,
            "evaluator_calls": evaluator_calls,
            "completed": baseline_evaluated and evaluated_candidates == iterations,
            "stop_reason": stop_reason,
            "usage": total_usage, "failed_model_calls": failed_model_calls,
            "elapsed_seconds": time.monotonic() - started_at}, indent=2, default=str), encoding="utf-8")

    @staticmethod
    def _runtime(payload: dict[str, Any], env: dict[str, str]) -> dict[str, Any]:
        if payload["op"] != "settle":
            (Path(payload["root"]) / "harness" / "runtime-attempt.json").unlink(missing_ok=True)
        request_timeout_ms = payload.get("timeout_ms")
        retries = int(payload.get("retries", 0))
        retry_delay = float(payload.get("retry_delay_ms", 5000)) / 1000
        max_turns = max(1, min(8, int(payload.get("max_turns", 6 if payload.get("op") == "evolve" else 4))))
        child_calls = max_turns if payload.get("op") == "propose" else max(0, int(payload.get("max_consults_per_evolution", 1)))
        call_slots = max_turns + child_calls
        if payload.get("remaining_model_calls") is not None:
            call_slots = min(call_slots, max(1, int(payload["remaining_model_calls"])))
        # Request deadlines cannot bound unlimited tool execution.
        tool_timeout_ms = payload.get("tool_timeout_ms")
        timeout = None
        if request_timeout_ms is not None and tool_timeout_ms is not None:
            timeout = ((float(request_timeout_ms) / 1000 * (retries + 1) + retry_delay * retries)
                       * call_slots + float(tool_timeout_ms) / 1000 * max_turns + 30)
        if payload.get("max_wall_ms") is not None:
            wall_timeout = max(0, float(payload["max_wall_ms"]) / 1000) + 30
            timeout = wall_timeout if timeout is None else min(timeout, wall_timeout)
        try:
            process = subprocess.run(["node", "--experimental-transform-types", str(RUNTIME)],
                input=json.dumps(payload, default=str, allow_nan=False), text=True, capture_output=True, env=env,
                timeout=timeout)
        except subprocess.TimeoutExpired as error:
            raise RuntimeError(f"cognitive runtime timed out after {error.timeout}s") from error
        if process.returncode:
            raise RuntimeError(f"cognitive runtime failed: {process.stderr[-2000:]}")
        return json.loads(process.stdout)
