"""Bounded, public measurements passed from the evaluator to the next agent round."""

from __future__ import annotations

import statistics

from ..contracts import EvalResult


def summarize_result(result: EvalResult | None) -> dict | None:
    if result is None:
        return None
    modes = {}
    for name in ("streaming", "non_streaming"):
        metrics = getattr(result, name)
        qps = [record.metrics.qps for record in result.repetitions if record.mode == name]
        modes[name] = {
            "qps": metrics.qps, "ttfa_p99_ms": metrics.ttfa_p99_ms,
            "itl_p99_ms": metrics.itl_p99_ms, "underrun_rate": metrics.underrun_rate,
            "wer_corpus": metrics.wer_corpus,
            "qps_cv": statistics.pstdev(qps) / statistics.mean(qps) if len(qps) > 1 and statistics.mean(qps) else None,
        }
    return {
        "status": result.status, "valid": result.valid,
        "combined_speedup": result.combined_speedup,
        "speedup_streaming": result.speedup_streaming,
        "speedup_non_streaming": result.speedup_non_streaming,
        # Evaluator strings can include request details. The agent only needs
        # the public gate family, never the hidden example or judge trace.
        "failure_signature": failure_family(result.failure_signature),
        "guardrail_failures": [failure_family(item) for item in result.guardrail_failures[:12]],
        "modes": modes,
        "profile_summary": result.profile_summary.to_dict() if result.profile_summary else None,
        "unit_outcome_compat": {
            "valid": result.unit_outcome_compat.get("valid", result.valid),
            "score": result.unit_outcome_compat.get("score", result.reward),
            "failures": result.unit_outcome_compat.get("failures", len(result.guardrail_failures)),
            "failureSignature": failure_family(result.unit_outcome_compat.get("failureSignature")),
            "domainFacts": {key: value for key, value in result.unit_outcome_compat.get("domainFacts", {}).items()
                            if key in ("combined_speedup", "speedup_streaming", "speedup_non_streaming",
                                       "streaming_qps", "non_streaming_qps", "ttfa_p99_ms", "itl_p99_ms",
                                       "underrun_rate", "wer_mean", "acoustic_similarity_mean",
                                       "speaker_similarity_mean", "stage0_pct", "stage1_pct", "stage2_pct",
                                       "host_dispatch_gap_pct")},
        },
        "repetition_count": {name: sum(r.mode == name for r in result.repetitions) for name in modes},
    }


def failure_family(value: str | None) -> str | None:
    if not value:
        return None
    text = value.lower()
    if "no_speedup" in text or "below_threshold" in text or "below_promotion" in text or "qps_not_improved" in text:
        return "no_speedup"
    for word, family in (("overlay", "overlay_import_mismatch"), ("scope", "scope_invalid"),
                         ("candidate_invalid", "scope_invalid"), ("wer", "gate_wer"),
                         ("latency", "gate_latency"), ("ttfa", "gate_latency"),
                         ("itl", "gate_latency"), ("server", "server_crash"),
                         ("infrastructure", "server_crash")):
        if word in text:
            return family
    return "gate_other"
