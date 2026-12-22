"""Offline, read-only adoption audit for a frontier-engineering run directory.

Pure stdlib. Tolerant of missing / malformed inputs (a missing file is reported
as null/0, never a crash). This script only reports facts parsed from the run's
own artifacts; it makes no policy judgments and never writes to the run dir.

Usage:
    python tools/audit_frontier_run.py <run_dir> [--json]
"""

from __future__ import annotations

import argparse
import json
import os
import re
import statistics
import sys
from pathlib import Path
from typing import Any

# --------------------------------------------------------------------------- #
# tolerant readers
# --------------------------------------------------------------------------- #


def _read_json(path: Path) -> Any:
    try:
        return json.loads(path.read_text(encoding="utf-8", errors="replace"))
    except (OSError, json.JSONDecodeError, ValueError):
        return None


def _read_jsonl(path: Path) -> list[dict[str, Any]]:
    if not path.is_file():
        return []
    rows: list[dict[str, Any]] = []
    try:
        lines = path.read_text(encoding="utf-8", errors="replace").splitlines()
    except OSError:
        return []
    for line in lines:
        line = line.strip()
        if not line:
            continue
        try:
            obj = json.loads(line)
        except (json.JSONDecodeError, ValueError):
            continue
        if isinstance(obj, dict):
            rows.append(obj)
    return rows


def _as_float(value: Any) -> float | None:
    if isinstance(value, bool) or value is None:
        return None
    if isinstance(value, (int, float)):
        return float(value)
    try:
        return float(str(value))
    except (TypeError, ValueError):
        return None


def _int(value: Any, default: int = 0) -> int:
    if isinstance(value, bool):
        return default
    if isinstance(value, (int, float)):
        return int(value)
    try:
        return int(str(value))
    except (TypeError, ValueError):
        return default


def _summary_stats(values: list[float]) -> dict[str, Any]:
    clean = [v for v in values if isinstance(v, (int, float))]
    if not clean:
        return {"count": 0, "min": None, "median": None, "max": None}
    return {
        "count": len(clean),
        "min": round(min(clean), 6),
        "median": round(float(statistics.median(clean)), 6),
        "max": round(max(clean), 6),
    }


def _dist(keys: list[str], rows: list[dict[str, Any]], field: str) -> dict[str, int]:
    out = {k: 0 for k in keys}
    for row in rows:
        raw = row.get(field)
        key = str(raw) if raw is not None else "unknown"
        out[key] = out.get(key, 0) + 1
    return out


# --------------------------------------------------------------------------- #
# artifact loading
# --------------------------------------------------------------------------- #

# method names we count from harness_ctx call sites (ctx.<method>( or
# harness_ctx.<method>() or from harness_ctx import <method>).
_CTX_METHODS = (
    "solutions",
    "diff_solutions",
    "extract_symbol",
    "run_bench",
    "profile",
    "log_experiment",
    "solution_view",
    "read_solution",
)

_HARNESS_CTX_IMPORT_RE = re.compile(
    r"^\s*(?:import\s+harness_ctx|from\s+harness_ctx\s+import\b)", re.MULTILINE
)

_ARCHIVE_READ_RE = re.compile(r"\.archive/", re.IGNORECASE)


def _ctx_call_counts(text: str) -> dict[str, int]:
    out: dict[str, int] = {}
    for method in _CTX_METHODS:
        # ctx.method( / harness_ctx.method( / context.method(
        call = re.compile(rf"\b(?:ctx|harness_ctx|context)\.{method}\s*\(")
        out[method] = len(call.findall(text))
    return out


def load_run(run_dir: Path) -> dict[str, Any]:
    """Load all known run artifacts, tolerating absence/malformation."""
    root = run_dir
    history = _read_jsonl(root / "history.jsonl")
    result = _read_json(root / "result.json")
    state = _read_json(root / ".frontier_state.json")
    ledger = _read_jsonl(root / "work" / "experiment_ledger.jsonl")
    decisions = _read_jsonl(root / "orchestration-decisions.jsonl")
    evidence = _read_jsonl(root / "process-evidence.jsonl")
    if not evidence:
        evidence = _read_jsonl(root / "events.jsonl")

    # Collect every textual field worth scanning for harness_ctx adoption.
    blob_parts: list[str] = []
    for rows in (history, decisions, evidence):
        for row in rows:
            blob_parts.append(json.dumps(row, ensure_ascii=False))
    work_dir = root / "work"
    if work_dir.is_dir():
        for path in work_dir.rglob("*.py"):
            try:
                blob_parts.append(path.read_text(encoding="utf-8", errors="replace"))
            except OSError:
                continue
    # Scan source files inside the run's work/ tree if present.
    blob = "\n".join(blob_parts)

    # Collect optional component registry snapshots when present.
    components_dir = root / "components"
    component_defs: list[dict[str, Any]] = []
    if components_dir.is_dir():
        for reg_path in sorted(components_dir.glob("*.json")):
            data = _read_json(reg_path)
            if isinstance(data, list):
                for item in data:
                    if isinstance(item, dict) and item.get("kind") and item.get("name"):
                        component_defs.append(item)
            elif isinstance(data, dict) and data.get("kind") and data.get("name"):
                component_defs.append(data)
            elif isinstance(data, dict) and isinstance(data.get("items"), list):
                for item in data["items"]:
                    if isinstance(item, dict) and item.get("kind") and item.get("name"):
                        component_defs.append(item)
    events_log = _read_jsonl(root / "events.jsonl")

    return {
        "root": str(root),
        "history": history,
        "result": result if isinstance(result, dict) else {},
        "state": state if isinstance(state, dict) else {},
        "ledger": ledger,
        "decisions": decisions,
        "evidence": evidence,
        "events_log": events_log,
        "component_defs": component_defs,
        "blob": blob,
    }


# --------------------------------------------------------------------------- #
# metric groups
# --------------------------------------------------------------------------- #


def audit_stability(run: dict[str, Any]) -> dict[str, Any]:
    history = run["history"]
    evidence = run["evidence"]
    decisions = run["decisions"]

    failed_model_calls = 0
    shell_timeouts = 0
    for row in evidence + history:
        kind = str(row.get("type") or row.get("event") or row.get("kind") or "").lower()
        status = str(row.get("status") or "").lower()
        err = str(row.get("error") or "").lower()
        if ("model" in kind or "llm" in kind or row.get("provider")) and (
            "fail" in kind or "error" in kind or status in ("error", "failed", "timeout")
        ):
            failed_model_calls += 1
        elif status in ("error", "failed") and "model" in kind:
            failed_model_calls += 1
        if ("shell" in kind or "command" in kind or row.get("shell")) and (
            "timeout" in status or "timeout" in err or "timed out" in err
        ):
            shell_timeouts += 1
    # timeout-ish history entries also count
    for row in history:
        if row.get("timeout") is True:
            shell_timeouts += 1

    incomplete_reviews = 0
    for row in decisions:
        if "review" in str(row.get("kind") or row.get("type") or "").lower() and (
            row.get("complete") is False
            or str(row.get("status") or "").lower() in ("incomplete", "partial", "timeout")
            or row.get("incomplete") is True
        ):
            incomplete_reviews += 1
    for row in run["state"].get("incomplete_reviews", []) if isinstance(run["state"].get("incomplete_reviews"), list) else []:
        incomplete_reviews += 1
    for row in history:
        if row.get("incomplete_review") is True or row.get("review_incomplete") is True:
            incomplete_reviews += 1

    same_track_continuations = 0
    for row in decisions:
        if "continuation" in str(row.get("kind") or row.get("type") or "").lower() or row.get("continuation"):
            same_track_continuations += 1
    for row in history:
        if row.get("continuation") or row.get("track_continuation"):
            same_track_continuations += 1

    keep_draft_releases = 0
    for row in decisions:
        if "release" in str(row.get("kind") or row.get("type") or "").lower() and (
            "keep_draft" in json.dumps(row, ensure_ascii=False).lower()
        ):
            keep_draft_releases += 1
    for row in run["state"].get("releases", []) if isinstance(run["state"].get("releases"), list) else []:
        if "keep_draft" in json.dumps(row, ensure_ascii=False).lower():
            keep_draft_releases += 1

    return {
        "failed_model_calls": failed_model_calls,
        "shell_timeouts": shell_timeouts,
        "incomplete_reviews": incomplete_reviews,
        "same_track_continuations": same_track_continuations,
        "keep_draft_releases": keep_draft_releases,
    }


def _as_text(value: Any) -> str:
    """Decode JSON-escaped strings inside already-serialized rows so that
    call-site regexes see real newlines/backslashes."""
    return str(value).replace("\\\\", "\\").replace("\\n", "\n").replace("\\t", "\t")


def audit_adoption(run: dict[str, Any]) -> dict[str, Any]:
    blob = run["blob"]
    text = _as_text(blob)
    import_count = len(_HARNESS_CTX_IMPORT_RE.findall(text))
    method_counts = _ctx_call_counts(text)
    archive_reads = len(_ARCHIVE_READ_RE.findall(text))

    ledger = run["ledger"]
    auto_logged = sum(1 for row in ledger if row.get("auto_logged") is True)
    manual = len(ledger) - auto_logged

    # review_pin_adherence: proportion of solutions rows carrying a pin ref
    # (archive_file/pin/sha) when reviews cite a solution.
    reviews = [row for row in run["decisions"] if "review" in str(row.get("kind") or row.get("type") or "").lower()]
    cited = [row for row in reviews if any(k in row for k in ("solution_ref", "pin", "archive_file", "sha"))]
    review_pin_adherence = (len(cited) / len(reviews)) if reviews else None

    return {
        "harness_ctx_imports": import_count,
        "method_calls": method_counts,
        "archive_reads": archive_reads,
        "local_ledger_rows": {"total": len(ledger), "auto_logged": auto_logged, "manual": manual},
        "review_pin_adherence": round(review_pin_adherence, 6) if review_pin_adherence is not None else None,
    }


def audit_structure(run: dict[str, Any]) -> dict[str, Any]:
    state = run["state"]
    solutions = state.get("solutions") if isinstance(state.get("solutions"), list) else []
    valid = sum(1 for s in solutions if isinstance(s, dict) and s.get("valid") is True)
    invalid = sum(1 for s in solutions if isinstance(s, dict) and s.get("valid") is False)
    dup = sum(1 for s in solutions if isinstance(s, dict) and s.get("duplicate") is True)
    change_kind = _dist(["initial", "constants_only", "body_edit", "structural_edit"], [s for s in solutions if isinstance(s, dict)], "change_kind")
    budgets = [b for b in (_as_float(s.get("eval_budget_pct")) for s in solutions if isinstance(s, dict)) if b is not None]
    anchors = state.get("pareto_anchors") if isinstance(state.get("pareto_anchors"), list) else []
    if not anchors:
        radar = state.get("radar_frontier")
        if isinstance(radar, dict) and isinstance(radar.get("anchors"), list):
            anchors = radar["anchors"]
    host_load = state.get("host_load") if isinstance(state.get("host_load"), dict) else None
    if host_load is None:
        host_rows = [row.get("eval_host_load") for row in run["history"] if isinstance(row.get("eval_host_load"), dict)]
        host_load = {"samples": len(host_rows), "last": host_rows[-1] if host_rows else None}
    return {
        "official_submissions": {"valid": valid, "invalid": invalid, "duplicate": dup, "total": len(solutions)},
        "change_kind_distribution": change_kind,
        "eval_budget_pct": _summary_stats(budgets),
        "pareto_anchor_count": len(anchors),
        "host_load": host_load,
    }


def _review_after_gains(run: dict[str, Any]) -> list[float]:
    history = run["history"]
    gains: list[float] = []
    review_active = False
    prev: float | None = None
    for row in history:
        kind = str(row.get("type") or row.get("event") or row.get("kind") or "").lower()
        if "review" in kind:
            review_active = True
        score = _as_float(row.get("score"))
        if review_active and score is not None:
            if prev is not None and score > prev:
                gains.append(score - prev)
            prev = score
    return gains


def audit_outcome(run: dict[str, Any]) -> dict[str, Any]:
    result = run["result"]
    history = run["history"]
    state = run["state"]

    scores: list[float] = []
    for row in history:
        score = _as_float(row.get("score"))
        if score is not None:
            scores.append(score)
    if not scores:
        for key in ("initial_score", "top_score", "best_score", "score"):
            val = _as_float(result.get(key))
            if val is not None:
                scores.append(val)
    initial = _as_float(result.get("initial_score"))
    top = _as_float(result.get("top_score"))
    if initial is None and scores:
        initial = scores[0]
    if top is None and scores:
        top = max(scores)
    total_gain = (top - initial) if (initial is not None and top is not None) else None
    post_review = _review_after_gains(run)

    eval_s = 0.0
    for row in history:
        val = _as_float(row.get("eval_s"))
        if val is not None:
            eval_s += val
    if eval_s == 0.0:
        for s in state.get("solutions", []) if isinstance(state.get("solutions"), list) else []:
            if isinstance(s, dict):
                eval_s += _as_float(s.get("eval_s")) or 0.0
    wall = _as_float(result.get("wall_s"))
    if wall is None:
        wall = _as_float(state.get("wall_s"))

    return {
        "initial_score": initial,
        "top_score": top,
        "total_gain": total_gain,
        "post_review_gain": {
            "count": len(post_review),
            "values": [round(g, 6) for g in post_review],
            "median": round(float(statistics.median(post_review)), 6) if post_review else None,
        },
        "total_eval_s": round(eval_s, 6),
        "wall_s": wall,
    }


_KIND_TO_LAYER = {
    "tool": "L1",
    "memory": "L2",
    "skill": "L3",
    "subagent": "L4",
    "orchestration": "L5",
}


def audit_components_funnel(run: dict[str, Any]) -> dict[str, Any]:
    """Summarize trigger modes and L1-L5 component funnel from run logs (read-only)."""
    trigger_modes = {"periodic_floor": 0, "demand_driven": 0, "unknown": 0}
    task_demands_seen = 0
    for row in run.get("decisions", []):
        if not isinstance(row, dict):
            continue
        if row.get("adapt_due"):
            tm = row.get("trigger_mode")
            if tm in ("periodic_floor", "demand_driven"):
                trigger_modes[tm] += 1
            else:
                trigger_modes["unknown"] += 1
        td = row.get("task_demands_count")
        if isinstance(td, int) and td > 0:
            task_demands_seen += 1

    comp_map: dict[str, dict[str, Any]] = {}

    def ensure(kind: str, name: str, version: Any = None, layer: str | None = None) -> dict[str, Any]:
        cid = f"{kind}/{name}@v{version}" if version is not None else f"{kind}/{name}"
        entry = comp_map.get(cid)
        if entry is None:
            entry = {
                "id": cid,
                "kind": kind,
                "layer": layer or _KIND_TO_LAYER.get(kind, "L1"),
                "retired": False,
                "shown": 0,
                "reads": 0,
                "invocations": 0,
                "import_invocations": 0,
                "action_producing": 0,
                "errors": 0,
            }
            comp_map[cid] = entry
        return entry

    for item in run.get("component_defs", []):
        entry = ensure(str(item["kind"]), str(item["name"]), item.get("version"), item.get("layer"))
        if item.get("retired"):
            entry["retired"] = True

    events_source = run.get("events_log") or run.get("evidence") or []
    for ev in events_source:
        if not isinstance(ev, dict):
            continue
        if ev.get("actor") == "review":
            continue
        ekind = ev.get("kind") or ev.get("type")
        payload = ev.get("payload") if isinstance(ev.get("payload"), dict) else ev
        ref = payload.get("component") if isinstance(payload.get("component"), dict) else None
        if ref is None and payload.get("kind") and payload.get("name"):
            ref = {"kind": payload.get("kind"), "name": payload.get("name"), "version": payload.get("version"), "layer": payload.get("layer")}
        if not ref or not ref.get("kind") or not ref.get("name"):
            continue
        entry = ensure(str(ref["kind"]), str(ref["name"]), ref.get("version"), ref.get("layer"))
        if ekind == "component_exposure":
            entry["shown"] += 1
        elif ekind == "component_read":
            entry["reads"] += 1
        elif ekind == "bound_use":
            if payload.get("ok") is False:
                entry["errors"] += 1
            else:
                entry["invocations"] += 1
                if payload.get("via") == "harness_tools_import":
                    entry["import_invocations"] += 1
                if payload.get("action_producing") is True:
                    entry["action_producing"] += 1
        elif ekind == "receipt" and payload.get("control_consumption") is True:
            entry["invocations"] += 1
            if payload.get("changed_action") is True:
                entry["action_producing"] += 1
        elif ekind == "control_consumption" and not run.get("events_log"):
            entry["invocations"] += 1
            if payload.get("changed_action") is True:
                entry["action_producing"] += 1

    by_layer: dict[str, dict[str, int]] = {
        layer: {"defined": 0, "active": 0, "retired": 0, "shown": 0, "reads": 0, "invocations": 0, "import_invocations": 0, "action_producing": 0}
        for layer in ("L1", "L2", "L3", "L4", "L5")
    }
    components: list[dict[str, Any]] = []
    for entry in sorted(comp_map.values(), key=lambda item: (item["layer"], item["id"])):
        layer = entry["layer"] if entry["layer"] in by_layer else "L1"
        flag = None
        if entry["errors"] >= 2:
            flag = "failing"
        elif entry["kind"] != "memory" and (
            (entry["shown"] >= 3 and entry["invocations"] == 0)
            or (entry["kind"] in ("skill", "tool") and entry["reads"] >= 2 and entry["invocations"] == 0)
        ):
            flag = "read_only_unused"
        elif entry["kind"] in ("orchestration", "tool") and entry["invocations"] >= 2 and entry["action_producing"] == 0:
            flag = "no_action_effect"
        out_entry = {**entry, **({"lifecycle_flag": flag} if flag else {})}
        components.append(out_entry)
        bucket = by_layer[layer]
        bucket["defined"] += 1
        if entry["retired"]:
            bucket["retired"] += 1
        else:
            bucket["active"] += 1
        bucket["shown"] += entry["shown"]
        bucket["reads"] += entry["reads"]
        bucket["invocations"] += entry["invocations"]
        bucket["import_invocations"] += entry["import_invocations"]
        bucket["action_producing"] += entry["action_producing"]

    return {
        "trigger_modes": trigger_modes,
        "decisions_with_task_demands": task_demands_seen,
        "by_layer": by_layer,
        "components": components,
    }


def audit_cost_and_hygiene(run: dict[str, Any]) -> dict[str, Any]:
    """Summarize tokens/cost by actor plus context folding and recovery telemetry."""
    by_actor: dict[str, dict[str, Any]] = {}
    reported_cost_sum = 0.0
    reported_cost_seen = False
    fold_events = 0
    folded_outputs = 0
    removed_chars = 0
    spills_archived = 0
    folded_recoveries = 0
    for ev in run.get("evidence", []):
        if not isinstance(ev, dict):
            continue
        etype = ev.get("type")
        if etype == "usage":
            actor = str(ev.get("actor") or "task")
            bucket = by_actor.setdefault(actor, {"calls": 0, "input_tokens": 0, "output_tokens": 0, "total_tokens": 0})
            bucket["calls"] += 1
            u = ev.get("usage") if isinstance(ev.get("usage"), dict) else {}
            in_t = u.get("input") or u.get("input_tokens") or u.get("prompt_tokens") or 0
            out_t = u.get("output") or u.get("output_tokens") or u.get("completion_tokens") or 0
            tot_t = u.get("totalTokens") or u.get("total_tokens") or ((in_t if isinstance(in_t, (int, float)) else 0) + (out_t if isinstance(out_t, (int, float)) else 0))
            if isinstance(in_t, (int, float)) and not isinstance(in_t, bool):
                bucket["input_tokens"] += int(in_t)
            if isinstance(out_t, (int, float)) and not isinstance(out_t, bool):
                bucket["output_tokens"] += int(out_t)
            if isinstance(tot_t, (int, float)) and not isinstance(tot_t, bool):
                bucket["total_tokens"] += int(tot_t)
            cost_obj = u.get("cost") if isinstance(u.get("cost"), dict) else {}
            raw_cost = cost_obj.get("total") if isinstance(cost_obj, dict) else u.get("cost_usd")
            if raw_cost is None:
                raw_cost = u.get("cost_usd") or u.get("total_cost")
            if isinstance(raw_cost, (int, float)) and not isinstance(raw_cost, bool) and raw_cost > 0:
                reported_cost_sum += float(raw_cost)
                reported_cost_seen = True
        elif etype == "intra_episode_tool_fold":
            fold_events += 1
            fc = ev.get("folded_count")
            rc = ev.get("removed_chars")
            if isinstance(fc, (int, float)) and not isinstance(fc, bool):
                folded_outputs += int(fc)
            if isinstance(rc, (int, float)) and not isinstance(rc, bool):
                removed_chars += int(rc)
        elif etype == "tool_spill_archived":
            spills_archived += 1
        elif etype == "tool" and ev.get("tool") == "read_folded_output":
            folded_recoveries += 1

    total_calls = sum(b["calls"] for b in by_actor.values())
    total_tokens = sum(b["total_tokens"] for b in by_actor.values())
    result_data = run.get("result") if isinstance(run.get("result"), dict) else {}
    cost_summary = result_data.get("cost_summary") if isinstance(result_data.get("cost_summary"), dict) else {}
    if reported_cost_seen:
        cost_status = "reported"
        reported_cost_usd: float | None = round(reported_cost_sum, 6)
        estimated_cost_usd: float | None = None
    elif cost_summary.get("cost_status") in ("reported", "estimated"):
        cost_status = str(cost_summary["cost_status"])
        reported_cost_usd = cost_summary.get("reported_cost_usd")
        estimated_cost_usd = cost_summary.get("estimated_cost_usd")
    else:
        cost_status = "unpriced"
        reported_cost_usd = None
        estimated_cost_usd = None
    return {
        "total_calls": total_calls,
        "total_tokens": total_tokens,
        "avg_tokens_per_call": round(total_tokens / total_calls) if total_calls > 0 else None,
        "by_actor": by_actor,
        "cost_status": cost_status,
        "reported_cost_usd": reported_cost_usd,
        "estimated_cost_usd": estimated_cost_usd,
        "fold_events": fold_events,
        "folded_outputs": folded_outputs,
        "removed_chars": removed_chars,
        "spills_archived": spills_archived,
        "folded_recoveries": folded_recoveries,
    }


def audit_run(run_dir: Path) -> dict[str, Any]:
    run = load_run(Path(run_dir))
    return {
        "run_dir": run["root"],
        "artifacts_present": {
            "history.jsonl": (Path(run_dir) / "history.jsonl").is_file(),
            "result.json": (Path(run_dir) / "result.json").is_file(),
            ".frontier_state.json": (Path(run_dir) / ".frontier_state.json").is_file(),
            "work/experiment_ledger.jsonl": (Path(run_dir) / "work" / "experiment_ledger.jsonl").is_file(),
            "orchestration-decisions.jsonl": (Path(run_dir) / "orchestration-decisions.jsonl").is_file(),
            "process-evidence.jsonl": (Path(run_dir) / "process-evidence.jsonl").is_file(),
        },
        "stability": audit_stability(run),
        "adoption": audit_adoption(run),
        "structure": audit_structure(run),
        "outcome": audit_outcome(run),
        "components_funnel": audit_components_funnel(run),
        "cost_and_hygiene": audit_cost_and_hygiene(run),
    }


# --------------------------------------------------------------------------- #
# CLI
# --------------------------------------------------------------------------- #


def _format_text(report: dict[str, Any]) -> str:
    lines: list[str] = []
    lines.append(f"Frontier run audit: {report['run_dir']}")
    present = report.get("artifacts_present", {})
    lines.append("artifacts: " + ", ".join(f"{k}={'yes' if v else 'no'}" for k, v in present.items()))
    st = report["stability"]
    lines.append("")
    lines.append("[Stability]")
    for k in ("failed_model_calls", "shell_timeouts", "incomplete_reviews", "same_track_continuations", "keep_draft_releases"):
        lines.append(f"  {k}: {st.get(k)}")
    ad = report["adoption"]
    lines.append("")
    lines.append("[Adoption]")
    lines.append(f"  harness_ctx imports: {ad.get('harness_ctx_imports')}")
    lines.append("  method calls: " + ", ".join(f"{k}={v}" for k, v in ad.get("method_calls", {}).items()))
    lines.append(f"  .archive/ reads: {ad.get('archive_reads')}")
    lr = ad.get("local_ledger_rows", {})
    lines.append(f"  local_ledger_rows: total={lr.get('total')} auto_logged={lr.get('auto_logged')} manual={lr.get('manual')}")
    lines.append(f"  review_pin_adherence: {ad.get('review_pin_adherence')}")
    sc = report["structure"]
    lines.append("")
    lines.append("[Structure & Search]")
    sub = sc.get("official_submissions", {})
    lines.append(f"  official_submissions: valid={sub.get('valid')} invalid={sub.get('invalid')} duplicate={sub.get('duplicate')} total={sub.get('total')}")
    lines.append("  change_kind: " + ", ".join(f"{k}={v}" for k, v in sc.get("change_kind_distribution", {}).items()))
    b = sc.get("eval_budget_pct", {})
    lines.append(f"  eval_budget_pct: min={b.get('min')} median={b.get('median')} max={b.get('max')}")
    lines.append(f"  pareto_anchors: {sc.get('pareto_anchor_count')}")
    lines.append(f"  host_load: {json.dumps(sc.get('host_load'), ensure_ascii=False)}")
    oc = report["outcome"]
    lines.append("")
    lines.append("[Outcome & Efficiency]")
    lines.append(f"  initial_score: {oc.get('initial_score')}")
    lines.append(f"  top_score: {oc.get('top_score')}")
    lines.append(f"  total_gain: {oc.get('total_gain')}")
    pr = oc.get("post_review_gain", {})
    lines.append(f"  post_review_gain: count={pr.get('count')} median={pr.get('median')} values={pr.get('values')}")
    lines.append(f"  total_eval_s: {oc.get('total_eval_s')}")
    lines.append(f"  wall_s: {oc.get('wall_s')}")
    cf = report.get("components_funnel", {})
    if cf:
        lines.append("")
        lines.append("[Components Funnel]")
        tm = cf.get("trigger_modes", {})
        lines.append(f"  trigger_modes: periodic_floor={tm.get('periodic_floor', 0)} demand_driven={tm.get('demand_driven', 0)} unknown={tm.get('unknown', 0)} (decisions_with_demands={cf.get('decisions_with_task_demands', 0)})")
        for layer, stats in cf.get("by_layer", {}).items():
            if any(stats.values()):
                imp = f" imp={stats['import_invocations']}" if stats.get("import_invocations") else ""
                lines.append(f"  {layer}: defined={stats['defined']} active={stats['active']} retired={stats['retired']} shown={stats['shown']} reads={stats['reads']} inv={stats['invocations']}{imp} act={stats['action_producing']}")
    ch = report.get("cost_and_hygiene", {})
    if ch:
        lines.append("")
        lines.append("[Cost & Context Hygiene]")
        lines.append(
            f"  tokens: total={ch.get('total_tokens', 0)} calls={ch.get('total_calls', 0)} "
            f"avg_per_call={ch.get('avg_tokens_per_call')} cost_status={ch.get('cost_status')} "
            f"reported_usd={ch.get('reported_cost_usd')} estimated_usd={ch.get('estimated_cost_usd')}"
        )
        lines.append(
            f"  folding: events={ch.get('fold_events', 0)} outputs={ch.get('folded_outputs', 0)} "
            f"removed_chars={ch.get('removed_chars', 0)} spills_archived={ch.get('spills_archived', 0)} "
            f"recoveries={ch.get('folded_recoveries', 0)}"
        )
    return "\n".join(lines)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Offline adoption audit for a frontier-engineering run directory (read-only).")
    parser.add_argument("run_dir", help="Path to the run directory to audit")
    parser.add_argument("--json", action="store_true", help="Emit the report as JSON")
    args = parser.parse_args(argv)

    run_dir = Path(args.run_dir)
    if not run_dir.is_dir():
        print(f"error: run directory not found: {run_dir}", file=sys.stderr)
        return 2
    report = audit_run(run_dir)
    if args.json:
        print(json.dumps(report, ensure_ascii=False, indent=2, sort_keys=True))
    else:
        print(_format_text(report))
    # exit code non-zero only on usage/IO errors; missing files are tolerated
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
