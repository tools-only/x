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
        "repetition_count": {name: sum(r.mode == name for r in result.repetitions) for name in modes},
    }


def failure_family(value: str | None) -> str | None:
    if not value:
        return None
    text = value.lower()
    for word, family in (("overlay", "overlay_import_mismatch"), ("scope", "scope_invalid"),
                         ("candidate_invalid", "scope_invalid"), ("wer", "gate_wer"),
                         ("latency", "gate_latency"), ("ttfa", "gate_latency"),
                         ("itl", "gate_latency"), ("server", "server_crash"),
                         ("infrastructure", "server_crash")):
        if word in text:
            return family
    return "gate_other"
