"""Offline read-only metrics analyzer for Tesla-based ablation runs.

Computes:
1. Four mechanical consistency metrics (GCCP):
   - inter-role proposal response / linked-settlement / false-settlement rates
   - epistemic grounding / false-plateau signals
   - duplicate & repeated-tool rates
   - orient / working-set action fidelity
2. Four-bucket token ledger & per-unit compounding summary
3. MWLE policy diagnostics (layer weights, escalation count, fast-revert count)
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path
from typing import Any


def read_json(path: Path) -> dict[str, Any] | None:
    if not path.is_file():
        return None
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else None
    except Exception:
        return None


def read_jsonl(path: Path) -> list[dict[str, Any]]:
    if not path.is_file():
        return []
    rows: list[dict[str, Any]] = []
    for line in path.read_text(encoding="utf-8", errors="ignore").splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            obj = json.loads(line)
            if isinstance(obj, dict):
                rows.append(obj)
        except Exception:
            continue
    return rows


def safe_ratio(num: int | float, den: int | float) -> float | None:
    if not den:
        return None
    return round(float(num) / float(den), 4)


def analyze_run(run_dir: Path) -> dict[str, Any]:
    pi_root = run_dir / "harness_pi" if (run_dir / "harness_pi").is_dir() and not (run_dir / "process-evidence.jsonl").is_file() else run_dir
    process_events = read_jsonl(pi_root / "process-evidence.jsonl")
    events_log = read_jsonl(pi_root / "events.jsonl")
    proposals = read_jsonl(pi_root / "proposals.jsonl")
    decisions = read_jsonl(pi_root / "orchestration-decisions.jsonl")
    policy_path = pi_root / "evolution-policy-state.json"
    policy_state = read_json(policy_path)
    econ_state = read_json(pi_root / "evolution-economics-state.json")

    # --- 1. Inter-role consistency (proposals & linked settlement) ---
    proposal_created = [e for e in process_events if e.get("type") == "proposal_created"]
    proposal_responded = [e for e in process_events if e.get("type") == "proposal_responded"]
    proposal_linked = [e for e in process_events if e.get("type") == "proposal_linked_submission"]
    proposal_evaluated = [e for e in process_events if e.get("type") == "proposal_evaluated"]
    proposal_expired = [e for e in process_events if e.get("type") == "proposal_expired"]
    created_ids = {e.get("proposal_id") for e in proposal_created if e.get("proposal_id")}
    if not created_ids and proposals:
        created_ids = {p.get("id") for p in proposals if p.get("id")}
    responded_ids = {e.get("proposal_id") for e in proposal_responded if e.get("proposal_id")}
    linked_ids = {e.get("proposal_id") for e in proposal_linked if e.get("proposal_id")}
    evaluated_ids = {e.get("proposal_id") for e in proposal_evaluated if e.get("proposal_id")}

    # --- 2. Epistemic grounding & false-plateau signals ---
    orient_events = [e for e in process_events if e.get("type") == "orient_decision"]
    brief_events = [e for e in process_events if e.get("type") == "decision_brief_shown"]
    no_progress_triggers = [
        d for d in decisions if d.get("adapt_due") and "no_progress" in (d.get("trigger_signals") or [])
    ]
    unscored_with_no_progress = [
        d for d in no_progress_triggers if d.get("settlement") in ("unknown", "skipped:unknown")
    ]
    task_state = read_json(run_dir / "task-state.json") or {}
    adapt_layer = task_state.get("adapt") if isinstance(task_state.get("adapt"), dict) else {}
    bottlenecks = adapt_layer.get("bottlenecks") if isinstance(adapt_layer.get("bottlenecks"), list) else []
    grounded_bottlenecks = [
        b for b in bottlenecks if isinstance(b, dict) and (b.get("evidence_refs") or [])
    ]

    # --- 3. Duplicate & repeat waste ---
    dup_byte = [e for e in process_events if e.get("type") == "duplicate_submission_blocked"]
    dup_semantic = [e for e in process_events if e.get("type") == "duplicate_submission_semantic"]
    tool_events = [e for e in process_events if e.get("type") == "tool" and e.get("actor") == "task"]
    tool_errors = [e for e in tool_events if e.get("ok") is False]

    # --- 4. Orient / working-set action fidelity ---
    accepted_orient = [e for e in orient_events if e.get("decision") == "accept"]
    working_set = (
        task_state.get("task", {}).get("working_set")
        if isinstance(task_state.get("task"), dict)
        else []
    ) or []
    invoked_tools = {str(e.get("tool")) for e in tool_events if e.get("tool")}
    working_set_hits = [
        ref for ref in working_set if isinstance(ref, str) and ref.split("/")[-1] in invoked_tools
    ]

    # --- 5. Token economics & four-bucket ledger ---
    econ_ledger = (econ_state or {}).get("ledger") if isinstance((econ_state or {}).get("ledger"), dict) else None
    demotions = [e for e in process_events if e.get("type") == "context_tax_demoted"]
    payback_skips = [
        e for e in process_events if e.get("type") == "payback_gate" and e.get("allow") is False
    ]

    # --- 6. MWLE policy diagnostics ---
    policy_updates = [e for e in process_events if e.get("type") == "evolution_policy_update"]
    escalations = [e for e in policy_updates if e.get("mode") == "escalate_higher"]
    fast_reverts = [
        e for e in process_events
        if e.get("fast_reverted") is True or e.get("type") == "trial_fast_reverted"
    ]

    return {
        "run_dir": str(run_dir),
        "consistency": {
            "inter_role": {
                "proposals_created": len(created_ids),
                "proposals_responded": len(responded_ids),
                "proposals_linked": len(linked_ids),
                "proposals_evaluated": len(evaluated_ids),
                "proposals_expired": len(proposal_expired),
                "response_rate": safe_ratio(len(responded_ids), len(created_ids)),
                "link_rate_given_created": safe_ratio(len(linked_ids), len(created_ids)),
                "decision_briefs_shown": len(brief_events),
                "orient_decisions": len(orient_events),
            },
            "epistemic": {
                "bottlenecks_total": len(bottlenecks),
                "bottlenecks_with_evidence_refs": len(grounded_bottlenecks),
                "bottleneck_grounding_rate": safe_ratio(len(grounded_bottlenecks), len(bottlenecks)),
                "no_progress_triggers": len(no_progress_triggers),
                "unscored_no_progress_triggers": len(unscored_with_no_progress),
                "false_plateau_rate": safe_ratio(len(unscored_with_no_progress), len(no_progress_triggers)),
            },
            "temporal_non_regression": {
                "duplicate_byte_blocked": len(dup_byte),
                "duplicate_semantic": len(dup_semantic),
                "task_tool_calls": len(tool_events),
                "task_tool_errors": len(tool_errors),
                "task_tool_error_rate": safe_ratio(len(tool_errors), len(tool_events)),
            },
            "intent_action_fidelity": {
                "accepted_orients": len(accepted_orient),
                "working_set_size": len(working_set),
                "working_set_invoked": len(working_set_hits),
                "working_set_invocation_rate": safe_ratio(len(working_set_hits), len(working_set)),
            },
        },
        "economics": {
            "lambda": (econ_state or {}).get("lambda"),
            "ref_unit_tokens": (econ_state or {}).get("ref_unit_tokens"),
            "avg_adapt_tokens": (econ_state or {}).get("avg_adapt_tokens"),
            "failed_unit_tokens": (econ_ledger or {}).get("failed_unit_tokens") if isinstance(econ_ledger, dict) else None,
            "ledger": econ_ledger,
            "context_tax_demotions": len(demotions),
            "payback_skips": len(payback_skips),
        },
        "phase3_hygiene": {
            "mwle_state_present": policy_path.is_file(),
            "decision_briefs_shown": len(brief_events),
            "request_evolution_calls": sum(1 for e in process_events if e.get("type") in ("task_evolution_requested", "request_evolution")),
            "dry_run_replays": sum(1 for e in process_events if e.get("type") == "dry_run_replay"),
            "before_submit_interventions": sum(
                1 for e in events_log
                if e.get("kind") == "bound_use"
                and isinstance(e.get("payload"), dict)
                and e["payload"].get("via") == "workflow_before_submit"
                and e["payload"].get("intervened") is True
            ),
        },
        "evolution_policy": {
            "mode": (policy_state or {}).get("mode"),
            "layer_weights": {
                k: v.get("weight")
                for k, v in ((policy_state or {}).get("layers") or {}).items()
                if isinstance(v, dict)
            },
            "updates": len(policy_updates),
            "escalations": len(escalations),
            "fast_reverts": len(fast_reverts),
        },
    }


def main() -> None:
    parser = argparse.ArgumentParser(description="Analyze Tesla-based ablation run metrics.")
    parser.add_argument("run_dir", type=Path, help="Run root containing process-evidence.jsonl")
    parser.add_argument("--output", type=Path, default=None, help="Optional JSON output file")
    args = parser.parse_args()
    summary = analyze_run(args.run_dir)
    rendered = json.dumps(summary, indent=2, ensure_ascii=False)
    if args.output:
        args.output.parent.mkdir(parents=True, exist_ok=True)
        args.output.write_text(rendered + "\n", encoding="utf-8")
    else:
        print(rendered)


if __name__ == "__main__":
    main()
