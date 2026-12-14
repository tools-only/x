"""OpenRSI-aligned long-horizon optimization loop with git ratchet, resume, and anti-early-stop."""

from __future__ import annotations

import json
import time
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Protocol

from .. import protocol
from ..contracts import ContinuationLedger, EvalResult, ExperimentRecord, StageProfileSummary
from ..npu_profiler import query_npu_smi_memory
from .hygiene import describe_bottleneck_shift, detect_dominant_bottleneck, prune_old_artifacts, wait_for_npu_memory_clear
from .proposal_guard import analyze_proposal_diff, category_is_saturated
from .anti_cheat import validate_candidate_scope
from .lifecycle import record_device_failure
from .workspace_layout import OpenRSIWorkspaceLayout
from .public_feedback import failure_family, summarize_result


@dataclass
class CandidateProposal:
    """Structured proposal emitted by an optimization agent / proposer for one round."""

    hypothesis: str
    reproduction: dict[str, Any] = field(default_factory=dict)
    patch_text: str | None = None
    apply_fn: Callable[[Path], None] | None = None
    request_stop: bool = False
    stop_reason: str | None = None
    usage: dict[str, int] = field(default_factory=dict)


class AgentProposer(Protocol):
    """Pluggable agent proposer (to be backed by integrate_arc_frontier_features in Phase 2)."""

    def propose(
        self,
        ledger: ContinuationLedger,
        layout: OpenRSIWorkspaceLayout,
        continuation_hint: str | None,
    ) -> CandidateProposal:
        ...


@dataclass
class LongHorizonConfig:
    """Budget, ratchet, two-tier promotion, and hygiene policy for long-horizon runs."""

    max_wall_sec: float = 86400.0
    max_rounds: int = 100
    sealed_checkpoint_every: int = 5
    min_dev_improvement_ratio: float = 1.02
    min_sealed_improvement_ratio: float = 1.00
    max_consecutive_hw_failures: int = 3
    max_consecutive_early_stops: int = 3
    keep_recent_artifacts: int = 10
    isolated_device_id: int | None = None
    npu_clear_max_used_mb: int = 256
    npu_clear_timeout_sec: float = 15.0
    scope_profile: str = "strict_omni"
    max_npu_sec: float | None = None
    max_model_calls: int | None = None
    b0_calibration_cv: dict[str, float] | None = None


def _atomic_write_json(path: Path, payload: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f"{path.name}.tmp")
    tmp.write_text(json.dumps(payload, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    tmp.replace(path)


class LongHorizonRunner:
    """Unattended long-horizon orchestrator aligned with OpenRSI-AI-Infra-Bench."""

    def __init__(
        self,
        root_dir: str | Path,
        *,
        config: LongHorizonConfig | None = None,
        run_id: str = "openrsi_ascend_run",
        npu_query_fn: Callable[[int], dict[str, int] | None] = query_npu_smi_memory,
    ):
        self.layout = OpenRSIWorkspaceLayout(root_dir)
        self.config = config or LongHorizonConfig()
        self.ledger_path = self.layout.root_dir / "continuation_ledger.json"
        self.npu_query_fn = npu_query_fn
        self._protected_artifacts: set[str] = set()
        self._last_profile: StageProfileSummary | None = None
        self._round_dev: EvalResult | None = None
        self._round_sealed: EvalResult | None = None
        self._round_dev_sec = 0.0
        self._round_sealed_sec = 0.0
        self._round_parent_profile: dict[str, Any] | None = None

        if self.ledger_path.is_file():
            self.ledger = ContinuationLedger.from_dict(json.loads(self.ledger_path.read_text(encoding="utf-8")))
            if self.ledger.latest_profile:
                self._last_profile = StageProfileSummary.from_dict(self.ledger.latest_profile)
            self.layout.checkout_commit(self.ledger.best_commit)
        else:
            best_commit = self.layout.current_commit()
            self.ledger = ContinuationLedger(
                run_id=run_id,
                started_at=time.time(),
                elapsed_sec=0.0,
                max_wall_sec=self.config.max_wall_sec,
                max_rounds=self.config.max_rounds,
                rounds_completed=0,
                best_commit=best_commit,
                best_dev_speedup=1.0,
                best_sealed_speedup=1.0,
                no_progress_streak=0,
                consecutive_hw_failures=0,
                early_stop_rejections=0,
                dominant_bottleneck="unknown",
                bottleneck_history=[],
                rejected_diff_hashes=[],
                last_status="initialized",
                halted_reason=None,
            )
            self._save_ledger()

    def _save_ledger(self) -> None:
        self.ledger.latest_profile = self._last_profile.to_dict() if self._last_profile else None
        _atomic_write_json(self.ledger_path, self.ledger.to_dict())

    def _publish_feedback(self, round_dir: Path, *, failure: str | None, retained: bool = False,
                          diff_hash: str = "") -> None:
        feedback = {"round_idx": self.ledger.rounds_completed,
                    "dev": summarize_result(self._round_dev), "sealed": summarize_result(self._round_sealed),
                    "retained": retained, "failure_signature": failure_family(failure),
                    "diff_hash": diff_hash,
                    "b0_calibration_cv": self.ledger.public_feedback.get("b0_calibration_cv"),
                    "cost": {"dev_sec": self._round_dev_sec, "sealed_sec": self._round_sealed_sec}}
        if self._round_sealed is None and self._round_dev is None:
            feedback["unit_outcome_compat"] = {"valid": False, "score": 0.0, "failures": 1,
                "failureSignature": failure_family(failure)}
        current = (self._round_sealed or self._round_dev)
        if current and current.profile_summary and self._round_parent_profile:
            profile = current.profile_summary.to_dict()
            feedback["stage_delta_pct_points"] = {
                key: round(profile[key] - self._round_parent_profile[key], 3)
                for key in ("stage0_frontend_pct", "stage1_talker_pct", "stage2_vocoder_pct", "host_dispatch_gap_pct")
            }
        _atomic_write_json(round_dir / "public_feedback.json", feedback)
        self.ledger.public_feedback = feedback
        if not retained:
            self.ledger.cost_accounting["rejected_candidates"] += 1

    def _build_continuation_hint(self, reason: str | None) -> str:
        remaining_rounds = max(0, self.config.max_rounds - self.ledger.rounds_completed)
        remaining_wall = max(0.0, self.config.max_wall_sec - self.ledger.elapsed_sec)
        shift = describe_bottleneck_shift(None, self._last_profile)
        overlay_context = {"scope_profile": self.config.scope_profile, "stack_manifest_path": str(self.layout.stack_manifest_path) if self.layout.stack_manifest_path.is_file() else None}
        return (
            f"Continue optimizing: stop request ({failure_family(reason) or 'unspecified'}) rejected while "
            f"{remaining_rounds} rounds and {remaining_wall:.1f}s wall budget remain. "
            f"Current best sealed speedup={self.ledger.best_sealed_speedup:.3f}x, "
            f"dominant_bottleneck={self.ledger.dominant_bottleneck}. "
            f"Next focus: {shift['guidance']} "
            + json.dumps({**overlay_context, "profile": self._last_profile.to_dict() if self._last_profile else None, "saturated_categories": [k for k,v in self.ledger.category_stats.items() if v.get("saturated")], "recent_failures": [{**row, "failure": failure_family(row.get("failure"))} for row in self.ledger.recent_failure_summaries[-5:]], "unexplored": [k for k in ("scheduler_batching", "talker_decode", "vocoder_streaming", "ascend_ops_graph", "sampling_runtime") if k not in self.ledger.category_stats]})
        )

    def _run_hygiene(self) -> None:
        prune_old_artifacts(
            self.layout.artifacts_dir,
            keep_recent=self.config.keep_recent_artifacts,
            protected_names=self._protected_artifacts,
        )
        if self.config.isolated_device_id is not None:
            ok, _ = wait_for_npu_memory_clear(
                self.ledger.active_sealed_device,
                max_used_mb=self.config.npu_clear_max_used_mb,
                timeout_sec=self.config.npu_clear_timeout_sec,
                query_fn=self.npu_query_fn,
            )
            if not ok:
                record_device_failure(self.ledger)

    def run(
        self,
        proposer: AgentProposer,
        *,
        eval_dev_fn: Callable[[Path, Path], EvalResult],
        eval_sealed_fn: Callable[[Path, str, Path], EvalResult],
    ) -> ContinuationLedger:
        """Execute rounds until budget exhaustion or circuit-breaker halt."""
        session_start = time.monotonic()
        base_elapsed = self.ledger.elapsed_sec
        self.ledger.halted_reason = None
        self.ledger.cost_accounting.setdefault("npu_sec", 0.0)
        self.ledger.cost_accounting.setdefault("dev_calls", 0)
        self.ledger.cost_accounting.setdefault("sealed_calls", 0)
        self.ledger.cost_accounting.setdefault("rejected_candidates", 0)
        self.ledger.cost_accounting.setdefault("model_calls", 0)
        self.ledger.cost_accounting.setdefault("input_tokens", 0)
        self.ledger.cost_accounting.setdefault("output_tokens", 0)
        self.ledger.cost_accounting.setdefault("agent_sec", 0.0)
        if self.config.b0_calibration_cv is not None:
            self.ledger.public_feedback.setdefault("b0_calibration_cv", self.config.b0_calibration_cv)
        continuation_hint: str | None = self._build_continuation_hint("resume")
        consecutive_early_stops = 0
        cosmetic_streak = 0

        while (
            self.ledger.rounds_completed < self.config.max_rounds
            and (base_elapsed + (time.monotonic() - session_start)) < self.config.max_wall_sec
            and self.ledger.consecutive_hw_failures < self.config.max_consecutive_hw_failures
            and (self.config.max_npu_sec is None or self.ledger.cost_accounting["npu_sec"] < self.config.max_npu_sec)
            and (self.config.max_model_calls is None or self.ledger.cost_accounting.get("model_calls", 0) < self.config.max_model_calls)
        ):
            round_t0 = time.monotonic()
            round_id = self.ledger.rounds_completed + 1
            round_name = f"round_{round_id:04d}"
            round_dir = self.layout.artifacts_dir / round_name
            round_dir.mkdir(parents=True, exist_ok=True)
            self._round_dev = self._round_sealed = None
            self._round_dev_sec = self._round_sealed_sec = 0.0
            self._round_parent_profile = self._last_profile.to_dict() if self._last_profile else None
            parent_commit = self.ledger.best_commit
            self.layout.checkout_commit(parent_commit)

            agent_started = time.monotonic()
            try:
                proposal = proposer.propose(self.ledger, self.layout, continuation_hint or self._build_continuation_hint("next proposal"))
            except Exception:
                self.ledger.cost_accounting["agent_sec"] += time.monotonic() - agent_started
                failure_usage = getattr(proposer, "failed_usage", {})
                for key in ("model_calls", "input_tokens", "output_tokens"):
                    self.ledger.cost_accounting[key] += failure_usage.get(key, 0)
                self.layout.checkout_commit(parent_commit)
                self.ledger.last_status = "agent_proposal_failed"
                self.ledger.halted_reason = "agent_proposal_failed"
                self.ledger.elapsed_sec = base_elapsed + (time.monotonic() - session_start)
                self._publish_feedback(round_dir, failure="agent_proposal_failed")
                self._save_ledger()
                raise
            self.ledger.cost_accounting["agent_sec"] += time.monotonic() - agent_started
            if self.config.max_model_calls is not None and "model_calls" not in proposal.usage:
                raise ValueError("model call budget requires agent usage reporting")
            if any(type(proposal.usage.get(key, 0)) is not int or proposal.usage.get(key, 0) < 0
                   for key in ("model_calls", "input_tokens", "output_tokens")):
                raise ValueError("invalid agent usage")
            for key in ("model_calls", "input_tokens", "output_tokens"):
                self.ledger.cost_accounting[key] += proposal.usage.get(key, 0)
            if self.config.max_model_calls is not None and self.ledger.cost_accounting["model_calls"] > self.config.max_model_calls and not proposal.request_stop:
                self.layout.checkout_commit(parent_commit)
                self.ledger.last_status = "model_call_budget_exhausted"
                self.ledger.elapsed_sec = base_elapsed + (time.monotonic() - session_start)
                self.ledger.halted_reason = "model_call_budget_exhausted"
                self._publish_feedback(round_dir, failure="model_call_budget_exhausted")
                self._save_ledger()
                break
            if proposal.request_stop:
                consecutive_early_stops += 1
                self.ledger.early_stop_rejections += 1
                self.ledger.last_status = "early_stop_rejected"
                self.ledger.elapsed_sec = base_elapsed + (time.monotonic() - session_start)
                self.layout.checkout_commit(parent_commit)
                # A stop request has not produced a candidate. Keep the previous
                # candidate feedback available for the next proposal.
                if consecutive_early_stops >= self.config.max_consecutive_early_stops:
                    self.ledger.halted_reason = "converged_or_exhausted_hypotheses"
                    self._save_ledger()
                    break
                continuation_hint = self._build_continuation_hint(proposal.stop_reason)
                self._save_ledger()
                continue
            consecutive_early_stops = 0
            continuation_hint = None

            apply_error: str | None = None
            try:
                if proposal.patch_text is not None:
                    self.layout.apply_patch(proposal.patch_text)
                if proposal.apply_fn is not None:
                    proposal.apply_fn(self.layout.working_repo_dir)
            except Exception as exc:
                apply_error = f"patch_apply_failed:{exc}"[:120]

            if apply_error:
                self.layout.checkout_commit(parent_commit)
                self.ledger.no_progress_streak += 1
                self.ledger.last_status = apply_error
                self.ledger.rounds_completed += 1
                self.ledger.elapsed_sec = base_elapsed + (time.monotonic() - session_start)
                self.layout.record_experiment(
                    ExperimentRecord(
                        round_id=round_id,
                        timestamp=datetime.now(timezone.utc).isoformat(),
                        parent_commit=parent_commit,
                        candidate_commit=None,
                        diff_hash="",
                        hypothesis=proposal.hypothesis,
                        dev_valid=False,
                        dev_speedup=0.0,
                        sealed_triggered=False,
                        sealed_valid=None,
                        sealed_speedup=None,
                        retained=False,
                        failure_signature=apply_error,
                        dominant_stage=self.ledger.dominant_bottleneck,
                        elapsed_sec=round(time.monotonic() - round_t0, 4),
                    )
                )
                self._publish_feedback(round_dir, failure=apply_error)
                self._run_hygiene()
                self._save_ledger()
                continue

            self.layout.clean_bytecode()
            # Inspect the live tree before exporting a diff: Git does not report
            # ignored or empty paths, but anti-cheat still rejects them.
            scope_ok, scope_errors = validate_candidate_scope(
                self.layout.pristine_b0_dir, self.layout.working_repo_dir,
                self.layout.research_dir, scope_profile=self.config.scope_profile, check_research=False,
            )
            if not scope_ok:
                sig = "candidate_invalid:" + ";".join(scope_errors)
                self.layout.checkout_commit(parent_commit)
                self.ledger.no_progress_streak += 1
                self.ledger.last_status = sig
                self.ledger.rounds_completed += 1
                self.ledger.elapsed_sec = base_elapsed + (time.monotonic() - session_start)
                self.layout.record_experiment(ExperimentRecord(
                    round_id=round_id, timestamp=datetime.now(timezone.utc).isoformat(),
                    parent_commit=parent_commit, candidate_commit=None, diff_hash="",
                    hypothesis=proposal.hypothesis, dev_valid=False, dev_speedup=0.0,
                    sealed_triggered=False, sealed_valid=None, sealed_speedup=None,
                    retained=False, failure_signature=sig,
                    dominant_stage=self.ledger.dominant_bottleneck,
                    elapsed_sec=round(time.monotonic() - round_t0, 4),
                ))
                self._publish_feedback(round_dir, failure=sig)
                self._run_hygiene()
                self._save_ledger()
                continue
            cand_diff_text, cand_diff_hash = self.layout.export_source_diff(
                base_ref=parent_commit,
                write_deliverable=False,
            )
            changed = self.layout._git("diff", "--name-only", parent_commit).splitlines()
            import tempfile
            with tempfile.TemporaryDirectory(prefix="openrsi-parent-") as parent_tmp:
                parent_dir = self.layout.materialize_commit_copy(Path(parent_tmp) / "parent", parent_commit)
                try:
                    analysis = analyze_proposal_diff(parent_dir, self.layout.working_repo_dir, changed)
                except SyntaxError:
                    analysis = {"category": "other", "semantic_diff_hash": cand_diff_hash, "is_cosmetic_or_noop": False}
                    apply_error = "candidate_invalid:invalid_python"
            category = analysis["category"]
            semantic_hash = analysis["semantic_diff_hash"]
            profile_pct = (self._last_profile.stage1_talker_pct + self._last_profile.stage2_vocoder_pct) if self._last_profile else 0.0
            precheck_sig = apply_error
            if not precheck_sig and analysis["is_cosmetic_or_noop"]:
                precheck_sig = "cosmetic_or_noop_diff"
            elif semantic_hash in self.ledger.semantic_rejected_hashes:
                precheck_sig = "semantic_diff_duplicate"
            elif category_is_saturated(self.ledger.category_stats, category, profile_pct):
                precheck_sig = "category_saturated:"
            if precheck_sig or not cand_diff_text.strip() or cand_diff_hash in self.ledger.rejected_diff_hashes:
                sig = precheck_sig or ("empty_diff" if not cand_diff_text.strip() else "rejected_diff_hash_duplicate")
                self.layout.checkout_commit(parent_commit)
                self.ledger.no_progress_streak += 1
                self.ledger.last_status = sig
                if sig != "cosmetic_or_noop_diff":
                    self.ledger.rounds_completed += 1
                else:
                    cosmetic_streak += 1
                    if cosmetic_streak >= 3:
                        self.ledger.halted_reason = "converged_or_exhausted_hypotheses"
                self.ledger.elapsed_sec = base_elapsed + (time.monotonic() - session_start)
                self.layout.record_experiment(
                    ExperimentRecord(
                        round_id=round_id,
                        timestamp=datetime.now(timezone.utc).isoformat(),
                        parent_commit=parent_commit,
                        candidate_commit=None,
                        diff_hash=cand_diff_hash,
                        hypothesis=proposal.hypothesis,
                        dev_valid=False,
                        dev_speedup=0.0,
                        sealed_triggered=False,
                        sealed_valid=None,
                        sealed_speedup=None,
                        retained=False,
                        failure_signature=sig,
                        dominant_stage=self.ledger.dominant_bottleneck,
                        elapsed_sec=round(time.monotonic() - round_t0, 4),
                    )
                )
                self._publish_feedback(round_dir, failure=sig, diff_hash=cand_diff_hash)
                self._run_hygiene()
                self._save_ledger()
                if self.ledger.halted_reason:
                    break
                continue

            cosmetic_streak = 0
            dev_res: EvalResult | None = None
            hw_error: str | None = None
            try:
                dev_started = time.monotonic()
                self.ledger.cost_accounting["dev_calls"] += 1
                dev_res = eval_dev_fn(self.layout.working_repo_dir, round_dir)
            except Exception as exc:
                hw_error = f"hw_or_eval_error:{exc}"[:120]
            finally:
                self._round_dev_sec = time.monotonic() - dev_started
                self.ledger.cost_accounting["npu_sec"] += self._round_dev_sec
                self._round_dev = dev_res

            if hw_error or dev_res is None or not dev_res.valid:
                sig = hw_error or (dev_res.failure_signature if dev_res else "dev_eval_failed")
                stats = self.ledger.category_stats.setdefault(category, {})
                stats["consecutive_no_improvement"] = stats.get("consecutive_no_improvement", 0) + 1
                current_pct = (dev_res.profile_summary.stage1_talker_pct + dev_res.profile_summary.stage2_vocoder_pct) if dev_res and dev_res.profile_summary else profile_pct
                stats["saturated"] = category_is_saturated(self.ledger.category_stats, category, current_pct)
                self.ledger.recent_failure_summaries = (self.ledger.recent_failure_summaries + [{"round": round_id, "category": category, "failure": sig}])[-5:]
                self.layout.checkout_commit(parent_commit)
                if cand_diff_hash and cand_diff_hash not in self.ledger.rejected_diff_hashes:
                    self.ledger.rejected_diff_hashes.append(cand_diff_hash)
                if semantic_hash:
                    self.ledger.semantic_rejected_hashes.append(semantic_hash)
                self.ledger.no_progress_streak += 1
                self.ledger.last_status = sig or "dev_rejected"
                self.ledger.rounds_completed += 1
                self.ledger.elapsed_sec = base_elapsed + (time.monotonic() - session_start)
                self.layout.record_experiment(
                    ExperimentRecord(
                        round_id=round_id,
                        timestamp=datetime.now(timezone.utc).isoformat(),
                        parent_commit=parent_commit,
                        candidate_commit=None,
                        diff_hash=cand_diff_hash,
                        hypothesis=proposal.hypothesis,
                        dev_valid=False,
                        dev_speedup=dev_res.combined_speedup if dev_res else 0.0,
                        sealed_triggered=False,
                        sealed_valid=None,
                        sealed_speedup=None,
                        retained=False,
                        failure_signature=sig,
                        dominant_stage=detect_dominant_bottleneck(dev_res.profile_summary if dev_res else None)[0],
                        elapsed_sec=round(time.monotonic() - round_t0, 4),
                    )
                )
                self._publish_feedback(round_dir, failure=sig, diff_hash=cand_diff_hash)
                self._run_hygiene()
                self._save_ledger()
                continue

            sealed_triggered = (
                dev_res.combined_speedup >= self.ledger.best_dev_speedup * self.config.min_dev_improvement_ratio
                or (self.config.sealed_checkpoint_every > 0 and round_id % self.config.sealed_checkpoint_every == 0)
            )
            sealed_res: EvalResult | None = None
            retained = False
            candidate_commit: str | None = None
            failure_sig: str | None = None
            active_profile = dev_res.profile_summary

            if sealed_triggered:
                cumulative_diff, _cum_hash = self.layout.export_source_diff(
                    base_ref="b0-baseline",
                    write_deliverable=False,
                )
                sealed_repo = self.layout.materialize_clean_copy(round_dir / "sealed_repo", diff_text=cumulative_diff)
                self.layout.write_hypothesis(proposal.hypothesis)
                self.layout.write_reproduction(proposal.reproduction or {"parent_commit": parent_commit})
                self.layout.source_diff_path.write_text(cumulative_diff, encoding="utf-8")
                scope_ok, scope_errors = validate_candidate_scope(self.layout.pristine_b0_dir, self.layout.working_repo_dir, self.layout.research_dir, scope_profile=self.config.scope_profile)
                try:
                    if not scope_ok:
                        raise ValueError("candidate_invalid:" + ";".join(scope_errors))
                    sealed_started = time.monotonic()
                    self.ledger.cost_accounting["sealed_calls"] += 1
                    sealed_res = eval_sealed_fn(sealed_repo, cumulative_diff, round_dir)
                    if sealed_res.status == "infrastructure":
                        record_device_failure(self.ledger)
                    else:
                        self.ledger.consecutive_hw_failures = 0
                except Exception as exc:
                    failure_sig = f"sealed_eval_error:{exc}"[:120]
                    if scope_ok:
                        record_device_failure(self.ledger)
                finally:
                    if scope_ok:
                        self._round_sealed_sec = time.monotonic() - sealed_started
                        self.ledger.cost_accounting["npu_sec"] += self._round_sealed_sec
                        self._round_sealed = sealed_res

                robust = True
                robust_failure: str | None = None
                if sealed_res is not None and self.config.scope_profile == "full_stack":
                    gain = sealed_res.combined_speedup / self.ledger.best_sealed_speedup - 1
                    baseline_cv = self.config.b0_calibration_cv or {}
                    observed = summarize_result(sealed_res)
                    noisy = any((observed["modes"][mode]["qps_cv"] or 0) > protocol.CALIBRATION_MAX_CV
                                or baseline_cv.get(mode, 0) > protocol.CALIBRATION_MAX_CV
                                for mode in ("streaming", "non_streaming"))
                    if gain < 0.05 or noisy:
                        records = sealed_res.repetitions
                        robust = sealed_res.b0_reference is not None and all(
                            len([r for r in records if r.mode == mode]) == protocol.REPETITIONS
                            and {r.seed for r in records if r.mode == mode} == set(protocol.REPETITION_SEEDS)
                            and all(r.guard_failures == [] and r.coverage == 1 and r.metrics.wer_corpus is not None
                                    and r.metrics.wer_corpus <= protocol.WER_ABSOLUTE_MAX
                                    for r in records if r.mode == mode)
                            for mode in ("streaming", "non_streaming")
                        )
                        if not robust:
                            robust_failure = "sealed_repetition_insufficient"
                        # Aggregated hard gates remain authoritative. A small
                        # gain must clear the current incumbent in each mode,
                        # rather than only the original B0 baseline.
                        if robust:
                            import statistics
                            for mode in ("streaming", "non_streaming"):
                                qps = [r.metrics.qps for r in records if r.mode == mode]
                                reference = sealed_res.b0_reference[mode]
                                b0_qps = reference.get("throughput_qps", reference.get("qps"))
                                incumbent_qps = self.ledger.best_sealed_mode_qps.get(mode)
                                if incumbent_qps is None and self.ledger.best_sealed_speedup > 1.0:
                                    robust = False  # A resumed older ledger lacks the incumbent's per-mode measurement.
                                    robust_failure = "incumbent_mode_measurement_missing"
                                    break
                                floor = incumbent_qps if incumbent_qps is not None else b0_qps
                                if not (statistics.mean(qps) > floor and statistics.median(qps) > floor):
                                    robust = False
                                    robust_failure = "incumbent_mode_qps_not_improved"
                if (
                    sealed_res is not None
                    and sealed_res.status == "eligible"
                    and sealed_res.valid
                    and robust
                    and sealed_res.combined_speedup > self.ledger.best_sealed_speedup * self.config.min_sealed_improvement_ratio
                ):
                    retained = True
                    candidate_commit = self.layout.commit_working_changes(
                        f"Round {round_id}: promoted sealed={sealed_res.combined_speedup:.3f}x"
                    )
                    self._protected_artifacts.add(round_name)
                    active_profile = sealed_res.profile_summary or dev_res.profile_summary
                    shift = describe_bottleneck_shift(self._last_profile, active_profile)
                    self._last_profile = active_profile
                    self.ledger.best_commit = candidate_commit
                    self.ledger.best_dev_speedup = max(self.ledger.best_dev_speedup, dev_res.combined_speedup)
                    self.ledger.best_sealed_speedup = sealed_res.combined_speedup
                    self.ledger.best_sealed_mode_qps = {
                        "streaming": sealed_res.streaming.qps,
                        "non_streaming": sealed_res.non_streaming.qps,
                    }
                    self.ledger.no_progress_streak = 0
                    self.ledger.dominant_bottleneck = shift["dominant_stage"]
                    self.ledger.bottleneck_history.append({"round_id": round_id, **shift})
                    self.ledger.last_status = f"promoted:{sealed_res.combined_speedup:.3f}x"
                    self.layout.write_hypothesis(
                        f"# Hypothesis (Round {round_id})\n\n"
                        f"- Latest Promoted Change: {proposal.hypothesis}\n"
                        f"- Sealed Speedup: {sealed_res.combined_speedup:.4f}x\n"
                        f"- Dominant Bottleneck: {shift['dominant_stage']} ({shift['dominant_pct']}%)\n"
                        f"- Next Guidance: {shift['guidance']}\n"
                    )
                    self.layout.write_reproduction(
                        {
                            "round_id": round_id,
                            "best_commit": candidate_commit,
                            "best_sealed_speedup": sealed_res.combined_speedup,
                            **proposal.reproduction,
                        }
                    )
                    self.layout.export_source_diff(base_ref="b0-baseline", write_deliverable=True)
                else:
                    failure_sig = failure_sig or (
                        sealed_res.failure_signature
                        if sealed_res and not sealed_res.valid
                        else robust_failure if not robust else "sealed_improvement_below_threshold"
                    )
                    self.layout.checkout_commit(parent_commit)
                    if sealed_res is not None and not sealed_res.valid and cand_diff_hash not in self.ledger.rejected_diff_hashes:
                        self.ledger.rejected_diff_hashes.append(cand_diff_hash)
                    self.ledger.no_progress_streak += 1
                    self.ledger.last_status = failure_sig
            else:
                self.layout.checkout_commit(parent_commit)
                self.ledger.no_progress_streak += 1
                self.ledger.last_status = "dev_below_promotion_threshold"

            stats = self.ledger.category_stats.setdefault(category, {})
            stats["consecutive_no_improvement"] = 0 if retained else stats.get("consecutive_no_improvement", 0) + 1
            current_pct = (dev_res.profile_summary.stage1_talker_pct + dev_res.profile_summary.stage2_vocoder_pct) if dev_res.profile_summary else profile_pct
            stats["saturated"] = category_is_saturated(self.ledger.category_stats, category, current_pct)
            if failure_sig:
                self.ledger.recent_failure_summaries = (self.ledger.recent_failure_summaries + [{"round": round_id, "category": category, "failure": failure_sig}])[-5:]
            self.ledger.rounds_completed += 1
            self.ledger.elapsed_sec = base_elapsed + (time.monotonic() - session_start)
            self.layout.record_experiment(
                ExperimentRecord(
                    round_id=round_id,
                    timestamp=datetime.now(timezone.utc).isoformat(),
                    parent_commit=parent_commit,
                    candidate_commit=candidate_commit,
                    diff_hash=cand_diff_hash,
                    hypothesis=proposal.hypothesis,
                    dev_valid=dev_res.valid,
                    dev_speedup=dev_res.combined_speedup,
                    sealed_triggered=sealed_triggered,
                    sealed_valid=sealed_res.valid if sealed_res else None,
                    sealed_speedup=sealed_res.combined_speedup if sealed_res else None,
                    retained=retained,
                    failure_signature=failure_sig,
                    dominant_stage=detect_dominant_bottleneck(active_profile)[0],
                    elapsed_sec=round(time.monotonic() - round_t0, 4),
                )
            )
            self._publish_feedback(round_dir, failure=failure_sig or (None if retained else self.ledger.last_status),
                                   retained=retained, diff_hash=cand_diff_hash)
            self._run_hygiene()
            self._save_ledger()

        if self.ledger.halted_reason is None:
            if self.ledger.consecutive_hw_failures >= self.config.max_consecutive_hw_failures:
                self.ledger.halted_reason = "consecutive_hw_failures_exhausted"
            elif self.ledger.rounds_completed >= self.config.max_rounds:
                self.ledger.halted_reason = "max_rounds_exhausted"
            elif self.config.max_npu_sec is not None and self.ledger.cost_accounting["npu_sec"] >= self.config.max_npu_sec:
                self.ledger.halted_reason = "npu_budget_exhausted"
            elif self.config.max_model_calls is not None and self.ledger.cost_accounting.get("model_calls", 0) >= self.config.max_model_calls:
                self.ledger.halted_reason = "model_call_budget_exhausted"
            else:
                self.ledger.halted_reason = "wall_budget_exhausted"
        self._save_ledger()
        return self.ledger
