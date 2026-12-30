"""Frontier algorithm entry for the Pi-native CodeAct arm (``cognitive_pi``).

Each iteration runs one Pi RPC turn against the staged workspace.  The
L1-L5 micro-kernel lives in the Frontier Pi extension (``pi_extension.ts``):
the Python side pushes objective facts with ``_cognitive_sync`` and lets the
host decide when an ADAPT review is due (``adapt_due``), then calls
``_cognitive_adapt``.  Submission freshness, paired evaluation, confirmation,
retests, plateau switching and no-progress stops are routed through
:class:`FrontierEvalTracker`, which writes ``history.jsonl`` / ``result.json``
/ ``run_meta.json``.
"""

from __future__ import annotations

import ast
import asyncio
import difflib
import hashlib
import json
import math
import os
import re
import subprocess
import sys
import threading
import time
import uuid
from pathlib import Path
from typing import Any, Mapping

from frontier_eval.algorithms.base import Algorithm
from frontier_eval.tasks.base import Task

from .algorithm import _metrics

EXTENSION_PATH = Path(__file__).resolve().with_name("pi_extension.ts")
QUERY_MARKER = "## Current task query"
PROVIDER = "frontier-pi"
UNKNOWN_SEQUENCE = "unknown public event sequence"
_TERMINAL_TYPES = frozenset({"agent_settled", "agent_end"})
DEFAULT_MAX_TOKENS = 16384
WALL_SETTLE_GRACE_S = 45.0


def _remaining_turn_budget(wall_limit: float, started: float, *, now: float | None = None) -> float:
    if not math.isfinite(wall_limit):
        return math.inf
    elapsed = (time.monotonic() if now is None else now) - started
    remaining = wall_limit - elapsed
    if wall_limit > 120.0:
        return max(15.0, remaining - WALL_SETTLE_GRACE_S)
    return max(30.0, remaining)

_SENSITIVE_REPO_SUBDIRS = ("benchmarks", "baseline_archive", "frontier_eval", "leaderboard", ".git")


def _sensitive_bwrap_mask_paths(
    repo_root: Path | str | None,
    *,
    benchmark_dir: Path | str | None = None,
    candidates_dir: Path | str | None = None,
    env_frontier_root: str | None = None,
) -> list[Path]:
    """Collect sensitive benchmark/repo paths to mask inside ``bwrap``."""
    roots: list[Path] = []
    for raw in (repo_root, env_frontier_root):
        if raw and str(raw).strip():
            p = Path(str(raw).strip()).expanduser().resolve()
            if p not in roots:
                roots.append(p)
    masks: list[Path] = []
    seen: set[Path] = set()

    def add(path: Path) -> None:
        resolved = path.resolve()
        if resolved not in seen and resolved.exists():
            seen.add(resolved)
            masks.append(resolved)

    for root in roots:
        for sub in _SENSITIVE_REPO_SUBDIRS:
            add(root / sub)
    if benchmark_dir:
        add(Path(benchmark_dir))
    if candidates_dir:
        add(Path(candidates_dir))
    return masks


#: Defaults per docs/plans/2026-12-16-frontier-cognitive-pi-route-a.md (Phase 3).
DEFAULTS: dict[str, Any] = {
    "evolution_arm": "pure_meta",
    "review_mode": "unified",
    "max_turns_per_iteration": 25,
    "isolation_mode": "auto",
    "enable_python_tool": False,
    "enable_codemode": True,
    "advisory_trials": True,
    "trial_window": 2,
    "best_confirmation_evaluations": 1,
    "max_artifact_retests": 1,
    "max_retests_per_artifact": 1,
    "max_consecutive_duplicates": 2,
    "max_identical_tool_repeats": 4,
    "plateau_switch_after": 0,
    "max_keep_draft_without_improvement": 0,
    "emit_derived_ledger_views": False,
    "starter_pack": None,
    "auto_bind": None,
    "allow_agent_stop": False,
    "no_progress_stop_rounds": 0,
    "max_wall_seconds": None,
    "periodic_every_n": None,
    "max_adapt_reviews": None,
    "continuity_max_chars": 4608,
    "lock_reasoning_effort": False,
    "evolution_policy_mode": None,
    "policy_eta": None,
    "enforce_escalation_guard": False,
    "fail_fast_on_error": None,
    "token_lambda": 0.0,
    "token_budget": None,
    "consistency_mode": None,
    "llm_timeout_seconds": 180.0,
    "proxy_max_retries": 2,
    "proxy_circuit_breaker_threshold": 5,
    "max_consecutive_provider_errors": 5,
    "cpu_quota": None,
    "blas_threads": None,
    "bash_timeout_seconds": 120,
    "max_bash_timeout_seconds": 300,
    "enable_async_jobs": True,
    "job_execution_facts": None,
    "historical_trace_replay": None,
    "max_concurrent_jobs": 2,
    "max_job_wall_seconds": 600,
    "max_job_wait_seconds": 60,
    "block_long_sleep_seconds": 60,
}


def _default_starter_pack(arm: str) -> bool:
    return arm not in {"pure_meta", "static_matched", "pure_reason", "fixed"}


EVOLUTION_ARMS: dict[str, list[str]] = {
    "fixed": [],
    "pure_reason": [],
    "static_matched": [],
    "l1_l3": ["L1", "L2", "L3"],
    "l1_l4": ["L1", "L2", "L3", "L4"],
    "l1_l5": ["L1", "L2", "L3", "L5"],
    "no_auto_binding": ["L1", "L2", "L3", "L4", "L5"],
    "periodic_adaptation": ["L1", "L2", "L3", "L4", "L5"],
    "rolling_summary": ["L1", "L2", "L3", "L4", "L5"],
    "unified_no_policy": ["L1", "L2", "L3", "L4", "L5"],
    "pure_meta": ["L1", "L2", "L3", "L4", "L5"],
    "mwle_frozen": ["L1", "L2", "L3", "L4", "L5"],
    "no_consistency": ["L1", "L2", "L3", "L4", "L5"],
    "full": ["L1", "L2", "L3", "L4", "L5"],
}


def _extract_rpc_outcome(events: list[dict[str, Any]]) -> tuple[dict[str, Any] | None, str | None, dict[str, Any] | None]:
    """Extract committed submit_candidate action, action_id, and early_stop from Pi RPC events."""
    action: dict[str, Any] | None = None
    action_id: str | None = None
    early_stop: dict[str, Any] | None = None
    for event in events:
        if event.get("type") != "tool_execution_end" or event.get("isError", False):
            continue
        tool_name = event.get("toolName")
        result = event.get("result") if isinstance(event.get("result"), dict) else {}
        details = result.get("details") if isinstance(result.get("details"), dict) else {}
        if tool_name == "submit_candidate":
            candidate = details.get("frontier_pi_candidate")
            if isinstance(candidate, dict) and isinstance(candidate.get("code"), str):
                action = candidate
                raw_id = details.get("action_id")
                action_id = raw_id if isinstance(raw_id, str) else None
        elif tool_name == "stop_search":
            stop_info = details.get("early_stop")
            if isinstance(stop_info, dict):
                early_stop = stop_info
    return action, action_id, early_stop


def _extract_blocked_duplicate_path(events: list[dict[str, Any]]) -> str | None:
    """If the turn aborted/ended after submit_candidate was blocked as duplicate_submission, return its path."""
    for event in reversed(events):
        if event.get("type") != "tool_execution_end" or event.get("toolName") != "submit_candidate":
            continue
        if not event.get("isError"):
            continue
        result = event.get("result") if isinstance(event.get("result"), dict) else {}
        content = result.get("content") if isinstance(result.get("content"), list) else []
        text = " ".join(str(part.get("text") or "") for part in content if isinstance(part, dict))
        if "duplicate_submission" in text:
            args = event.get("args") if isinstance(event.get("args"), dict) else {}
            raw_path = args.get("path")
            return str(raw_path).strip() if isinstance(raw_path, str) and raw_path.strip() else ""
    return None


def _resolve_model_max_tokens(cfg: Any) -> int:
    for container in (getattr(cfg, "algorithm", None), getattr(cfg, "llm", None)):
        if container is None:
            continue
        raw = container.get("max_tokens") if isinstance(container, dict) else getattr(container, "max_tokens", None)
        if raw is None and hasattr(container, "get"):
            try:
                raw = container.get("max_tokens")
            except Exception:  # noqa: BLE001
                raw = None
        if isinstance(raw, (int, float)) and not isinstance(raw, bool) and int(raw) > 0:
            return int(raw)
    return DEFAULT_MAX_TOKENS


def _last_assistant_stop(events: list[dict[str, Any]]) -> tuple[str | None, str | None, int | None]:
    """Return (stop_reason, error_message, output_tokens) for the last assistant message in RPC events."""
    def _extract_msg(msg: Any) -> tuple[str | None, str | None, int | None] | None:
        if not isinstance(msg, dict) or msg.get("role") != "assistant":
            return None
        stop_reason = msg.get("stopReason") or msg.get("stop_reason")
        err_msg = msg.get("errorMessage") or msg.get("error_message")
        usage = msg.get("usage") if isinstance(msg.get("usage"), dict) else {}
        raw_out = usage.get("output") if usage.get("output") is not None else usage.get("completion_tokens")
        out_tokens = int(raw_out) if isinstance(raw_out, (int, float)) and not isinstance(raw_out, bool) else None
        return (
            str(stop_reason) if stop_reason else None,
            str(err_msg).strip() if err_msg else None,
            out_tokens,
        )

    for event in reversed(events):
        if not isinstance(event, dict):
            continue
        etype = event.get("type")
        if etype in ("message_end", "turn_end"):
            extracted = _extract_msg(event.get("message"))
            if extracted is not None:
                return extracted
        elif etype == "agent_end":
            msgs = event.get("messages")
            if isinstance(msgs, list):
                for msg in reversed(msgs):
                    extracted = _extract_msg(msg)
                    if extracted is not None:
                        return extracted
    return None, None, None


_INFRA_ERROR_RE = re.compile(
    r"502|503|504|upstream_unreachable|upstream_circuit_open|upstream_error"
    r"|timed?\s*out|econnreset|etimedout|fetch failed|connection refused"
    r"|bad gateway|service unavailable",
    re.IGNORECASE,
)


def _is_provider_infra_error(events: list[dict[str, Any]], *, failed_delta: int = 0) -> tuple[bool, str]:
    """Return ``(True, detail)`` when a no-submission turn failed due to transient provider/infra error."""
    stop_reason, err_msg, _ = _last_assistant_stop(events)
    if stop_reason == "error" and (failed_delta > 0 or bool(err_msg and _INFRA_ERROR_RE.search(err_msg))):
        detail = f"stopReason=error: {err_msg[:160]}" if err_msg else "stopReason=error (upstream_error)"
        return True, detail
    if stop_reason is None and failed_delta > 0 and not events:
        return True, f"upstream_error (failed_delta={failed_delta})"
    return False, ""


def _parse_positive_int_opt(value: Any) -> int | None:
    if isinstance(value, bool) or value is None:
        return None
    if isinstance(value, (int, float)) and math.isfinite(float(value)) and value > 0:
        return int(value)
    if isinstance(value, str):
        stripped = value.strip()
        if stripped.isdigit() and int(stripped) > 0:
            return int(stripped)
    return None


def _resolve_resource_quota(options: Mapping[str, Any]) -> tuple[int | None, int | None]:
    cpu_quota = _parse_positive_int_opt(options.get("cpu_quota"))
    if cpu_quota is None:
        cpu_quota = _parse_positive_int_opt(os.environ.get("FRONTIER_CPU_QUOTA"))
    host_cpus = os.cpu_count() or 1
    if cpu_quota is None:
        workers = _parse_positive_int_opt(os.environ.get("FRONTIER_CONCURRENCY"))
        if workers is None:
            workers = _parse_positive_int_opt(os.environ.get("FRONTIER_QUEUE_WORKERS"))
        if workers is not None:
            cpu_quota = max(2, host_cpus // workers)

    raw_blas_opt = options.get("blas_threads")
    raw_blas_env = os.environ.get("FRONTIER_BLAS_THREADS")
    blas_explicit_disabled = (
        (raw_blas_opt is not None and str(raw_blas_opt).strip() == "0")
        or (raw_blas_opt is None and raw_blas_env is not None and raw_blas_env.strip() == "0")
    )
    if blas_explicit_disabled:
        blas_threads: int | None = None
    else:
        blas_threads = _parse_positive_int_opt(raw_blas_opt)
        if blas_threads is None:
            blas_threads = _parse_positive_int_opt(raw_blas_env)
        if blas_threads is None and cpu_quota is None and host_cpus >= 8:
            blas_threads = 4
    return cpu_quota, blas_threads


def _format_no_submission_summary(events: list[dict[str, Any]]) -> tuple[str, str]:
    """Return factual (summary, diagnostic) for a turn that ended without submit_candidate."""
    stop_reason, err_msg, out_tokens = _last_assistant_stop(events)
    if stop_reason == "length":
        detail = f"stopReason=length, output_tokens={out_tokens}" if out_tokens is not None else "stopReason=length"
        return f"turn ended without a submission ({detail})", detail
    if stop_reason == "error" and err_msg:
        detail = f"stopReason=error: {err_msg[:160]}"
        return f"turn ended without a submission ({detail})", detail
    return "turn ended without a submission", ""


def _sha256_text(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


# -- Slice 5a: structure snapshot, path safety, radar helpers ------------------
def _sample_host_load() -> dict[str, Any]:
    """Global machine load sample; None where unavailable (Windows)."""
    load_1m: float | None = None
    try:
        getloadavg = getattr(os, "getloadavg", None)
        if callable(getloadavg):
            load_1m = round(float(getloadavg()[0]), 3)
    except Exception:  # noqa: BLE001
        load_1m = None
    cpus: int | None = None
    try:
        cpus = int(os.cpu_count()) if os.cpu_count() else None
    except Exception:  # noqa: BLE001
        cpus = None
    return {"load_1m": load_1m, "host_cpus": cpus}


_PUBLIC_BREAKDOWN_MAX_ITEMS = 32
_PUBLIC_BREAKDOWN_MAX_BYTES = 4096
_PUBLIC_BREAKDOWN_SENSITIVE = ("log", "logs", "source", "code", "stdout", "stderr", "traceback", "stack", "diagnostic", "command", "cmd")


def _extract_public_breakdown(raw: Any, metrics: dict[str, Any]) -> dict[str, Any] | None:
    """Bounded public per-case breakdown from a valid official evaluation.

    Prefers nested dict/list metrics (e.g. per-case scores) and non-sensitive
    structured keys from ``raw.artifacts``. Never copies source/log strings.
    Caps per-key items at 32 and the whole JSON at ~4096 bytes; over-limit
    payloads are truncated and marked ``truncated: true``.
    """
    out: dict[str, Any] = {}

    def _clean(value: Any, depth: int = 0) -> Any:
        if depth > 4:
            return None
        if isinstance(value, bool) or isinstance(value, (int, float)):
            return value
        if isinstance(value, str):
            return value[:80]
        if isinstance(value, dict):
            cleaned = {}
            for k in list(value.keys())[:_PUBLIC_BREAKDOWN_MAX_ITEMS]:
                ks = str(k)
                if any(tok in ks.lower() for tok in _PUBLIC_BREAKDOWN_SENSITIVE):
                    continue
                cv = _clean(value[k], depth + 1)
                if cv is not None:
                    cleaned[ks] = cv
            return cleaned or None
        if isinstance(value, (list, tuple)):
            items = []
            for item in list(value)[:_PUBLIC_BREAKDOWN_MAX_ITEMS]:
                cv = _clean(item, depth + 1)
                if cv is not None:
                    items.append(cv)
            return items or None
        return None

    if isinstance(metrics, dict):
        _excluded_meta = (
            "elapsed_s", "noise", "saturation", "valid",
            "combined_score", "score", "relative_score",
            "baseline_score", "baseline", "failure_kind", "timed_out",
        )
        for key, value in metrics.items():
            ks = str(key)
            if ks in _excluded_meta or any(tok in ks.lower() for tok in _PUBLIC_BREAKDOWN_SENSITIVE):
                continue
            if isinstance(value, (dict, list, tuple)):
                cv = _clean(value)
                if cv:
                    out[ks] = cv
            elif isinstance(value, bool):
                out[ks] = value
            elif isinstance(value, (int, float)) and math.isfinite(float(value)):
                out[ks] = value
    raw_artifacts = raw.get("artifacts") if isinstance(raw, dict) else getattr(raw, "artifacts", None)
    if isinstance(raw_artifacts, dict):
        artifacts: dict[str, Any] = {}
        for key, value in raw_artifacts.items():
            if any(tok in str(key).lower() for tok in _PUBLIC_BREAKDOWN_SENSITIVE):
                continue
            if isinstance(value, (dict, list, tuple)):
                cv = _clean(value)
                if cv:
                    artifacts[str(key)] = cv
            elif isinstance(value, bool):
                artifacts[str(key)] = value
            elif isinstance(value, (int, float)) and math.isfinite(float(value)):
                artifacts[str(key)] = value
        if artifacts:
            out["artifacts"] = artifacts
    if not out:
        return None
    payload = json.dumps(out, ensure_ascii=False, default=str)
    if len(payload.encode("utf-8")) > _PUBLIC_BREAKDOWN_MAX_BYTES:
        out["truncated"] = True
        payload = json.dumps(out, ensure_ascii=False, default=str)
        # Trim keys in insertion order until within the byte cap.
        for key in list(out.keys()):
            if key == "truncated":
                continue
            if len(payload.encode("utf-8")) <= _PUBLIC_BREAKDOWN_MAX_BYTES:
                break
            del out[key]
            payload = json.dumps(out, ensure_ascii=False, default=str)
        if len(payload.encode("utf-8")) > _PUBLIC_BREAKDOWN_MAX_BYTES:
            return {"truncated": True}
        return out
    return out


def _structure_snapshot(text: str, *, suffix: str = ".py") -> dict[str, Any]:
    """Pure-stdlib AST structure snapshot for lineage comparison.

    Keeps only short scalar module constants and bounded symbol signatures so
    the result can be stored in state snapshots and history rows.  Non-Python
    or unparsable sources degrade to line/byte counts (plus ``parse_error``).
    """
    raw = text or ""
    out: dict[str, Any] = {
        "lines": raw.count("\n") + (1 if raw and not raw.endswith("\n") else 0),
        "bytes": len(raw.encode("utf-8", errors="replace")),
    }
    if suffix.lower() != ".py":
        return out
    try:
        tree = ast.parse(raw)
    except SyntaxError as err:
        out["parse_error"] = f"{err.msg} (line {err.lineno})"[:160]
        return out
    imports: list[str] = []
    constants: dict[str, str] = {}
    symbols: list[dict[str, Any]] = []

    def _const_value(node: ast.AST) -> str | None:
        if isinstance(node, ast.Constant):
            value = node.value
            if isinstance(value, bool) or value is None:
                return str(value)
            if isinstance(value, (int, float)):
                return str(value)
            if isinstance(value, str) and len(value) <= 24:
                return repr(value)
            return None
        if isinstance(node, ast.UnaryOp) and isinstance(node.op, (ast.USub, ast.UAdd)) and isinstance(node.operand, ast.Constant):
            value = node.operand.value
            if isinstance(value, (int, float)) and not isinstance(value, bool):
                return str(-value if isinstance(node.op, ast.USub) else value)
        return None

    for node in tree.body:
        if isinstance(node, ast.Import):
            for alias in node.names:
                name = alias.name.rsplit(".", 1)[0] if "." in alias.name else alias.name
                if name and name not in imports and len(imports) < 16:
                    imports.append(name)
        elif isinstance(node, ast.ImportFrom):
            mod = (node.module or "").split(".", 1)[0]
            if mod and mod not in imports and len(imports) < 16:
                imports.append(mod)
        elif isinstance(node, ast.Assign):
            rendered = _const_value(node.value)
            if rendered is None:
                continue
            for tgt in node.targets:
                if isinstance(tgt, ast.Name) and tgt.id.isupper() and len(constants) < 12 and tgt.id not in constants:
                    constants[tgt.id] = rendered
        elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            if len(symbols) < 24:
                try:
                    sig = ast.unparse(node.args)
                except Exception:  # noqa: BLE001 - synthetic trees
                    sig = ", ".join(a.arg for a in node.args.args[:6])
                symbols.append({
                    "kind": "async_def" if isinstance(node, ast.AsyncFunctionDef) else "def",
                    "name": node.name,
                    "sig": f"({sig})"[:120],
                    "lines": [node.lineno, getattr(node, "end_lineno", node.lineno)],
                    "body_hash": hashlib.sha256(ast.dump(node, include_attributes=False).encode("utf-8")).hexdigest()[:8],
                })
        elif isinstance(node, ast.ClassDef):
            if len(symbols) < 24:
                methods = [n.name for n in node.body if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef))][:12]
                symbols.append({
                    "kind": "class",
                    "name": node.name,
                    "sig": "",
                    "lines": [node.lineno, getattr(node, "end_lineno", node.lineno)],
                    "body_hash": hashlib.sha256(ast.dump(node, include_attributes=False).encode("utf-8")).hexdigest()[:8],
                    "methods": methods,
                })
    out["imports"] = imports
    out["constants"] = constants
    out["symbols"] = symbols
    return out


def _symbol_map(struct: dict[str, Any] | None) -> dict[str, dict[str, Any]]:
    out: dict[str, dict[str, Any]] = {}
    if not isinstance(struct, dict):
        return out
    for sym in struct.get("symbols") or []:
        if isinstance(sym, dict) and sym.get("name"):
            out[str(sym["name"])] = sym
    return out


def _symbol_names(struct: dict[str, Any] | None) -> list[str]:
    return sorted(_symbol_map(struct).keys())


def _sym_jaccard_distance(a: list[str], b: list[str]) -> float:
    sa, sb = set(a), set(b)
    if not sa and not sb:
        return 0.0
    union = sa | sb
    if not union:
        return 0.0
    return round(1.0 - len(sa & sb) / len(union), 3)


def _structure_delta(parent_struct: dict[str, Any] | None, cur_struct: dict[str, Any] | None,
                     diff_added: int | None, diff_removed: int | None) -> dict[str, Any]:
    """Classify the structural change between two snapshots (domain-agnostic)."""
    cur = cur_struct if isinstance(cur_struct, dict) else {}
    added: list[str] = []
    removed: list[str] = []
    changed: list[dict[str, Any]] = []
    changed_constants: dict[str, list[str]] = {}
    added_imports: list[str] = []
    cur_syms = _symbol_map(cur)
    if not isinstance(parent_struct, dict) or not parent_struct.get("symbols"):
        kind = "initial"
        added = sorted(cur_syms.keys())
    else:
        par_syms = _symbol_map(parent_struct)
        added = sorted(set(cur_syms) - set(par_syms))
        removed = sorted(set(par_syms) - set(cur_syms))
        for name in sorted(set(cur_syms) & set(par_syms)):
            ps, cs = par_syms[name], cur_syms[name]
            if ps.get("body_hash") != cs.get("body_hash") or ps.get("sig") != cs.get("sig"):
                plines = ps.get("lines") or [0, 0]
                clines = cs.get("lines") or [0, 0]
                changed.append({"name": name, "kind": cs.get("kind"),
                                "parent_lines": [plines[0], plines[1]],
                                "lines": [clines[0], clines[1]],
                                "delta_lines": int(clines[1] - clines[0]) - int(plines[1] - plines[0])})
        par_imports = list(parent_struct.get("imports") or [])
        added_imports = [imp for imp in (cur.get("imports") or []) if imp not in par_imports]
        par_consts = parent_struct.get("constants") if isinstance(parent_struct.get("constants"), dict) else {}
        cur_consts = cur.get("constants") if isinstance(cur.get("constants"), dict) else {}
        for key in list(cur_consts.keys()) + [k for k in par_consts if k not in cur_consts]:
            if par_consts.get(key) != cur_consts.get(key):
                changed_constants[str(key)] = [par_consts.get(key), cur_consts.get(key)]
        par_lines = int(parent_struct.get("lines") or 0)
        churn = ((diff_added or 0) + (diff_removed or 0)) / max(1, par_lines)
        if added or removed or added_imports:
            kind = "structural_edit"
        elif len(changed) >= 2 and churn >= 0.25:
            kind = "structural_edit"
        elif not changed and not changed_constants:
            kind = "body_edit"
        elif not changed:
            kind = "constants_only"
        else:
            kind = "body_edit"
    return {
        "change_kind": kind,
        "added_symbols": added[:12],
        "removed_symbols": removed[:12],
        "changed_symbols": changed[:12],
        "changed_constants": dict(list(changed_constants.items())[:8]),
        "added_imports": added_imports[:12],
        "diff_added": diff_added,
        "diff_removed": diff_removed,
    }


def _delta_summary(delta: dict[str, Any] | None) -> str:
    """Compact one-line rendering of a structure delta for rows/cards."""
    if not isinstance(delta, dict):
        return ""
    kind = str(delta.get("change_kind") or "")
    parts: list[str] = []
    added = delta.get("added_symbols") or []
    removed = delta.get("removed_symbols") or []
    changed = delta.get("changed_symbols") or []
    if added:
        parts.append("+" + ",".join(str(s) for s in added[:3]))
    if removed:
        parts.append("-" + ",".join(str(s) for s in removed[:3]))
    for sym in changed[:3]:
        if isinstance(sym, dict):
            name = str(sym.get("name") or "")
            dl = sym.get("delta_lines")
            parts.append(f"{name} (+{dl})" if isinstance(dl, int) and dl >= 0 else f"{name} ({dl})")
    consts = delta.get("changed_constants") or {}
    if isinstance(consts, dict):
        for key, pair in list(consts.items())[:3]:
            if isinstance(pair, (list, tuple)) and len(pair) == 2:
                parts.append(f"{key}={pair[0]}->{pair[1]}")
            else:
                parts.append(str(key))
    detail = ", ".join(parts)
    if kind and detail:
        return f"{kind}: {detail}"
    return kind or detail


def _archive_relative(name: str) -> str:
    base = name.rsplit("/", 1)[-1].rsplit("\\", 1)[-1]
    return f".archive/{base}"


def _is_within(child: Path, root: Path) -> bool:
    try:
        child.resolve().relative_to(root.resolve())
        return True
    except (ValueError, OSError):
        return False


class _PiRpcKernelMixin:
    """PiKernel adapter: spawn the launcher's isolated command and close the
    whole process group on close."""

    isolated_command: Any = None

    def start(self):  # type: ignore[override]
        if self.process is not None:  # type: ignore[attr-defined]
            return self
        command = self.isolated_command
        if command is not None:
            kwargs: dict[str, Any] = {
                "cwd": str(command.cwd), "env": dict(command.env),
                "stdin": subprocess.PIPE, "stdout": subprocess.PIPE, "stderr": subprocess.PIPE,
                "text": True, "encoding": "utf-8", "errors": "replace", "bufsize": 1,
            }
            if getattr(command, "use_process_group", True) and hasattr(command, "popen_kwargs"):
                kwargs.update(command.popen_kwargs())
            self.process = subprocess.Popen(list(command.argv), **kwargs)  # type: ignore[attr-defined]
        else:
            self.process = subprocess.Popen(  # type: ignore[attr-defined]
                self.command, cwd=self.cwd, env={**os.environ, **(self.env or {})},  # type: ignore[attr-defined]
                stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                text=True, encoding="utf-8", errors="replace", bufsize=1,
                start_new_session=os.name != "nt")
        self._reader_thread = threading.Thread(target=self._read_stdout, daemon=True)  # type: ignore[attr-defined]
        self._reader_thread.start()
        self._stderr_thread = threading.Thread(target=self._read_stderr, daemon=True)  # type: ignore[attr-defined]
        self._stderr_thread.start()
        return self

    def close(self) -> None:  # type: ignore[override]
        from .pi_launcher import kill_process_group

        process = self.process  # type: ignore[attr-defined]
        if process is not None and process.poll() is None:
            kill_process_group(process)
        try:
            super().close()  # type: ignore[misc]
        except Exception:  # noqa: BLE001 - best-effort cleanup
            pass


def _make_kernel_class() -> type:
    from autoresearch_pi.pi_kernel import PiKernel

    class FrontierPiKernel(_PiRpcKernelMixin, PiKernel):
        pass

    return FrontierPiKernel


class CognitivePiAlgorithm(Algorithm):
    NAME = "cognitive_pi"

    def _option(self, key: str) -> Any:
        return self.cfg.algorithm.get(key, DEFAULTS[key])

    async def run(self, task: Task) -> None:
        await asyncio.to_thread(self._run_sync, task)

    # -- host bridge -------------------------------------------------------
    def _sync_dict(self, kernel: Any, sequence: int) -> dict[str, Any]:
        """Sync one public event into the host and return its *ack* payload
        (the on-disk ``sync-<n>.json`` written by the host handler)."""
        path = self._state_dir() / f"sync-{sequence}.json"
        try:
            if path.exists():
                path.unlink()
        except OSError:
            pass
        response = self._command(kernel, "_cognitive_sync", str(sequence), timeout=180)
        deadline = time.monotonic() + 20.0
        while time.monotonic() < deadline:
            if path.exists():
                try:
                    return json.loads(path.read_text(encoding="utf-8"))
                except (OSError, json.JSONDecodeError):
                    pass
            time.sleep(0.02)
        details = response.get("details") if isinstance(response, dict) else None
        if isinstance(details, dict):
            return details
        return response if isinstance(response, dict) else {"ok": False}

    # -- state plumbing -----------------------------------------------------
    @property
    def output_dir(self) -> Path:
        return getattr(self, "_output_dir", None) or Path(str(self.cfg.run.output_dir)).resolve()

    @output_dir.setter
    def output_dir(self, value: Path) -> None:
        self._output_dir = Path(value)

    def _state_dir(self) -> Path:
        return Path(self.output_dir) / "harness_pi"

    def _append_public_events(self, events: list[dict[str, Any]]) -> None:
        path = self._state_dir() / "public-events.jsonl"
        with path.open("a", encoding="utf-8") as handle:
            for event in events:
                handle.write(json.dumps(event, ensure_ascii=False, default=str) + "\n")

    def _command(self, kernel: Any, name: str, argument: str, *, timeout: float) -> dict[str, Any]:
        """Invoke a Pi extension command through a ``prompt`` RPC.

        Pi's RPC mode only executes commands registered by extensions when they
        are sent as a prompt whose message is ``/<name> <args>``; the reply is
        the wrapped command's return value (already the host JSON payload).
        """
        try:
            message = f"/{name} {argument}".rstrip()
            response = kernel.send("prompt", message=message, response_timeout=timeout)
        except Exception as error:  # noqa: BLE001 - Pi may have exited between turns
            return {"ok": False, "error": f"{type(error).__name__}: {error}"}
        if isinstance(response, dict) and response.get("success") is False:
            return {"ok": False, "error": str(response.get("error", "command failed"))}
        data = response.get("data") if isinstance(response, dict) else None
        if isinstance(data, dict):
            return data
        return response if isinstance(response, dict) else {"ok": True, "raw": response}

    def _sync(self, kernel: Any, sequence: int) -> dict[str, Any]:
        path = self._state_dir() / f"sync-{sequence}.json"
        if path.exists():
            try:
                path.unlink()
            except OSError:
                pass
        response = self._command(kernel, "_cognitive_sync", str(sequence), timeout=180)
        if path.exists():
            try:
                return json.loads(path.read_text(encoding="utf-8"))
            except (OSError, json.JSONDecodeError):
                pass
        return response

    def _complete_adapt(self, kernel: Any, sync_out: dict[str, Any], iteration: int,
                        *, wait_budget: float | None = None) -> dict[str, Any]:
        """Run the host's model-driven ADAPT review for a pending episode.

        In ``native_turn`` mode (default when Pi supports ``setActiveTools``),
        drives ADAPT through the exact same Pi agent turn mechanism as Task
        turns (``_cognitive_adapt_begin`` -> ``prompt`` / ``wait_for_agent_events``
        -> ``_cognitive_adapt_end``) so ADAPT natively reuses ``codemode``,
        ``read``/``bash``, managed async jobs, context folding, and the unit
        tool budget. Falls back to the ``_cognitive_adapt`` RPC command for
        dual-pass reviews and legacy/mock kernels.
        """
        base_timeout = float(sync_out.get("adapt_timeout_seconds") or 120.0)
        timeout = (base_timeout * 2.0 + 15.0) if sync_out.get("extra_strategy_pass") else (base_timeout + 10.0)
        state_dir = self._state_dir()
        ack: dict[str, Any]
        if (
            sync_out.get("adapt_mode") == "native_turn"
            and not sync_out.get("extra_strategy_pass")
            and hasattr(kernel, "wait_for_agent_events")
        ):
            begin_path = state_dir / "adapt-begin.json"
            ack_path = state_dir / "adapt-ack.json"
            for p in (begin_path, ack_path):
                if p.exists():
                    try:
                        p.unlink()
                    except OSError:
                        pass
            begin_resp = self._command(kernel, "_cognitive_adapt_begin", "", timeout=30.0)
            begin_data: dict[str, Any] = {}
            if begin_path.exists():
                try:
                    begin_data = json.loads(begin_path.read_text(encoding="utf-8"))
                except (OSError, json.JSONDecodeError):
                    begin_data = {}
            elif isinstance(begin_resp, dict):
                begin_data = begin_resp
            if begin_data.get("ok") and begin_data.get("prompt_message"):
                end_meta: dict[str, Any] = {}
                turn_timeout = float(wait_budget) if (wait_budget is not None and math.isfinite(wait_budget)) else max(base_timeout, 300.0)
                turn_timeout = max(30.0, turn_timeout)
                try:
                    kernel.send("prompt", message=str(begin_data["prompt_message"]), response_timeout=60.0)
                    turn_events = kernel.wait_for_agent_events(
                        timeout=turn_timeout,
                        watchdog=None,
                        stop_after_progress_tools={"finish_evolution"},
                    )
                    last_text = ""
                    for ev in reversed(turn_events):
                        msg = ev.get("message") if isinstance(ev, dict) else None
                        if isinstance(msg, dict) and msg.get("role") == "assistant":
                            parts = msg.get("content")
                            if isinstance(parts, list):
                                txt = " ".join(str(part.get("text") or "") for part in parts if isinstance(part, dict) and part.get("type") == "text").strip()
                                if txt:
                                    last_text = txt[:500]
                                    break
                    if last_text:
                        end_meta["assistant_text"] = last_text
                except TimeoutError as exc:
                    end_meta["timed_out"] = True
                    end_meta["error"] = str(exc)[:500]
                    # A timed-out ADAPT turn must be aborted before the host finalizes
                    # the review; otherwise its still-running turn can leak into the
                    # next TASK unit and execute/commit as task work.
                    try:
                        abort = getattr(kernel, "abort", None)
                        if callable(abort):
                            abort()
                            kernel.wait_for_agent_events(timeout=10.0)
                    except Exception:
                        pass
                except Exception as exc:  # noqa: BLE001 - ensure _cognitive_adapt_end always runs
                    end_meta["error"] = str(exc)[:500]
                finally:
                    end_resp = self._command(kernel, "_cognitive_adapt_end", json.dumps(end_meta), timeout=30.0)
                if ack_path.exists():
                    try:
                        ack = json.loads(ack_path.read_text(encoding="utf-8"))
                    except (OSError, json.JSONDecodeError):
                        ack = end_resp if isinstance(end_resp, dict) else {}
                else:
                    ack = end_resp if isinstance(end_resp, dict) else {}
            else:
                ack = self._adapt(kernel, timeout)
        else:
            ack = self._adapt(kernel, timeout)
        review: dict[str, Any] = {}
        latest = self._state_dir() / "evolution-latest.json"
        if latest.exists():
            try:
                review = json.loads(latest.read_text(encoding="utf-8"))
            except (OSError, json.JSONDecodeError):
                review = {}
        expected_seq = sync_out.get("sequence")
        if isinstance(expected_seq, int) and review.get("sequence") != expected_seq:
            review = {
                "sequence": expected_seq,
                "decision": "incomplete",
                "termination_reason": "adapt_rpc_timeout_or_stale",
                "note": "ADAPT did not produce evolution-latest.json for this boundary",
                "changed_components": [],
            }
        changed = review.get("changed_components") or []
        raw_decision = str(review.get("decision") or "").strip()
        if raw_decision == "incomplete":
            decision = "incomplete"
        elif changed:
            decision = "evolved"
        else:
            decision = raw_decision or "no_change"
        incomplete_with_mutations = bool(decision == "incomplete" and changed)
        controls = ack.get("controls") if isinstance(ack, dict) and isinstance(ack.get("controls"), dict) else {}
        out: dict[str, Any] = {
               "decision": decision,
               "incomplete_with_mutations": incomplete_with_mutations,
               "note": str(review.get("note") or ""),
               "mutations": [str(m) for m in (review.get("mutations") or [])],
               "changed_components": changed,
               "controls": controls,
               "iteration": iteration, "sequence": review.get("sequence"), "ack": ack}
        if review.get("termination_reason") is not None:
            out["termination_reason"] = review.get("termination_reason")
        if review.get("incomplete_tracks") is not None:
            out["incomplete_tracks"] = list(review.get("incomplete_tracks") or [])
        try:
            (self._state_dir() / "adapt-handoff.json").write_text(json.dumps(out, ensure_ascii=False, default=str), encoding="utf-8")
            (self._state_dir() / "adapt-ack.json").write_text(json.dumps({"ok": True, "decision": out["decision"]}), encoding="utf-8")
        except OSError:
            pass
        rows = getattr(self, "_adapt_history_rows", None)
        summary: dict[str, Any] = {"iteration": iteration, "round": 0, "kind": "adapt_review",
                   "decision": out["decision"], "incomplete_with_mutations": incomplete_with_mutations,
                   "note": out["note"], "changed_components": changed, "components": changed}
        if "termination_reason" in out:
            summary["termination_reason"] = out["termination_reason"]
        if "incomplete_tracks" in out:
            summary["incomplete_tracks"] = out["incomplete_tracks"]
        if isinstance(rows, list):
            rows.append(summary)
        tracker = getattr(self, "_adapt_tracker", None)
        if tracker is not None:
            try:
                tracker.write_history(summary)
            except Exception:  # noqa: BLE001 - history mirror is best effort
                pass
        return out

    def _adapt(self, kernel: Any, timeout: float) -> dict[str, Any]:
        ack = self._state_dir() / "adapt-ack.json"
        if ack.exists():
            try:
                ack.unlink()
            except OSError:
                pass
        wait_seconds = max(float(timeout), 30.0)
        response = self._command(kernel, "_cognitive_adapt", "", timeout=wait_seconds)
        if isinstance(response, dict) and response.get("ok") is False and response.get("error"):
            return response
        deadline = time.monotonic() + wait_seconds
        while time.monotonic() < deadline:
            if ack.exists():
                try:
                    return json.loads(ack.read_text(encoding="utf-8"))
                except (OSError, json.JSONDecodeError):
                    pass
            time.sleep(0.02)
        return response

    def _latest_submission(self, sequence: int) -> dict[str, Any] | None:
        """Return the action recorded for the latest ``submission`` event of
        ``sequence`` (if any)."""
        events_path = self._state_dir() / "public-events.jsonl"
        if not events_path.exists():
            return None
        action: dict[str, Any] | None = None
        for line in events_path.read_text(encoding="utf-8").splitlines():
            try:
                row = json.loads(line)
            except json.JSONDecodeError:
                continue
            if row.get("type") == "submission" and row.get("sequence") == sequence:
                candidate = row.get("action")
                if isinstance(candidate, dict) and isinstance(candidate.get("code"), str):
                    action = candidate
        return action

    # -- dynamic workspace state & prompt -----------------------------------
    @staticmethod
    def _list_staged_files(task_files: Path, *, limit: int = 20) -> list[str]:
        if not task_files.is_dir():
            return []
        entries: list[str] = []
        for root, dirs, files in os.walk(task_files):
            dirs[:] = sorted(d for d in dirs if d not in (".git", "__pycache__", "node_modules"))
            for name in sorted(files):
                rel = (Path(root) / name).relative_to(task_files).as_posix()
                entries.append(rel)
                if len(entries) >= limit:
                    return entries
        return entries

    @staticmethod
    def _diff_line_counts(old_text: str | None, new_text: str | None) -> tuple[int, int]:
        if old_text is None or new_text is None:
            return (0, 0)
        added = removed = 0
        for line in difflib.unified_diff(old_text.splitlines(), new_text.splitlines(), n=0):
            if line.startswith("+++") or line.startswith("---") or line.startswith("@@"):
                continue
            if line.startswith("+"):
                added += 1
            elif line.startswith("-"):
                removed += 1
        return (added, removed)

    @staticmethod
    def _compact_eval_summary(history_row: dict[str, Any] | None) -> dict[str, Any] | None:
        if not isinstance(history_row, dict) or not history_row:
            return None
        metrics_raw = history_row.get("metrics")
        metrics_compact: dict[str, Any] = {}
        if isinstance(metrics_raw, dict):
            for key, value in list(metrics_raw.items())[:24]:
                if isinstance(value, (int, float, bool, str)) or value is None:
                    metrics_compact[str(key)] = value[:200] if isinstance(value, str) else value
        diagnostic = str(history_row.get("validation_diagnostic") or history_row.get("diagnostic") or "")[:1000]
        out: dict[str, Any] = {
            "iteration": history_row.get("iteration"),
            "valid": history_row.get("valid"),
            "decision": history_row.get("decision"),
            "score": history_row.get("score"),
            "relative_score": history_row.get("relative_score"),
            "improved": history_row.get("improved"),
            "metrics": metrics_compact,
            **({"validation_diagnostic": diagnostic} if diagnostic else {}),
        }
        for extra_key in ("sha256", "code_bytes", "diff_added", "diff_removed"):
            if history_row.get(extra_key) is not None:
                out[extra_key] = history_row[extra_key]
        pb = history_row.get("public_breakdown")
        if isinstance(pb, dict) and pb:
            out["public_breakdown"] = pb
        return out

    @staticmethod
    def _last_eval_row(history_rows: list[dict[str, Any]] | None) -> dict[str, Any] | None:
        for row in reversed(history_rows or []):
            if isinstance(row, dict) and row.get("kind") != "adapt_review":
                return row
        return None

    @staticmethod
    def _format_official_ledger(history_rows: list[dict[str, Any]] | None, *, limit: int = 6) -> list[str]:
        rows = [row for row in (history_rows or []) if isinstance(row, dict) and row.get("kind") != "adapt_review"]
        if not rows:
            return []
        lines: list[str] = []
        prev_score: float | None = None
        for row in rows[-limit:]:
            it = row.get("iteration", "?")
            sha = str(row.get("sha256") or row.get("artifact_sha256") or "")[:8] or "--------"
            raw_score = row.get("relative_score", row.get("score"))
            score_val = float(raw_score) if isinstance(raw_score, (int, float)) else None
            if score_val is not None:
                delta_str = "" if prev_score is None else f" (Δ{score_val - prev_score:+.4g})"
                score_str = f"{score_val:.6g}{delta_str}"
                prev_score = score_val
            else:
                score_str = f"invalid({row.get('decision') or 'err'})"
            elapsed = (row.get("metrics") or {}).get("elapsed_s") if isinstance(row.get("metrics"), dict) else None
            eval_str = f"{float(elapsed):.1f}s" if isinstance(elapsed, (int, float)) else "?"
            size_bytes = row.get("code_bytes")
            size_str = f"{size_bytes / 1024:.1f}KB" if isinstance(size_bytes, (int, float)) and size_bytes > 0 else "?"
            added = row.get("diff_added")
            removed = row.get("diff_removed")
            diff_str = f" (+{added}/-{removed})" if isinstance(added, int) and isinstance(removed, int) else ""
            lines.append(f"it{it}: sha={sha} | score={score_str} | eval={eval_str} | {size_str}{diff_str}")
        return lines

    def _eval_timeout_seconds(self) -> float | None:
        cfg = getattr(self, "cfg", None)
        containers: list[Any] = []
        for section in ("task", "algorithm"):
            if cfg is None:
                continue
            try:
                value = cfg.get(section) if isinstance(cfg, dict) else getattr(cfg, section, None)
            except (AttributeError, KeyError):
                value = None
            if value is not None:
                containers.append(value)
        for container in containers:
            for key in ("eval_timeout_s", "evaluation_timeout_s", "timeout_s", "timeout", "candidate_timeout_s"):
                try:
                    raw = container.get(key) if isinstance(container, dict) else getattr(container, key, None)
                except (AttributeError, KeyError):
                    raw = None
                if isinstance(raw, (int, float)) and raw > 0:
                    return float(raw)
        for env_key in ("FRONTIER_EVAL_TIMEOUT_S", "EVAL_TIMEOUT_S"):
            raw_env = os.environ.get(env_key)
            if raw_env:
                try:
                    val = float(raw_env)
                    if val > 0:
                        return val
                except ValueError:
                    pass
        return None

    @staticmethod
    def _host_hardware_facts() -> dict[str, Any]:
        cpus: int | None = None
        try:
            if hasattr(os, "sched_getaffinity"):
                cpus = len(os.sched_getaffinity(0))
        except OSError:
            cpus = None
        if not cpus:
            cpus = os.cpu_count()
        ram_gb: float | None = None
        try:
            meminfo = Path("/proc/meminfo")
            if meminfo.is_file():
                for line in meminfo.read_text(encoding="utf-8", errors="ignore").splitlines():
                    if line.startswith("MemTotal:"):
                        kb = int(line.split()[1])
                        ram_gb = round(kb / (1024 * 1024), 1)
                        break
            elif hasattr(os, "sysconf"):
                pages = os.sysconf("SC_PHYS_PAGES")
                page_size = os.sysconf("SC_PAGE_SIZE")
                if isinstance(pages, int) and isinstance(page_size, int) and pages > 0 and page_size > 0:
                    ram_gb = round((pages * page_size) / (1024 ** 3), 1)
        except (OSError, ValueError):
            ram_gb = None
        return {
            **({"host_cpus": int(cpus)} if cpus else {}),
            **({"host_ram_gb": ram_gb} if ram_gb is not None else {}),
        }

    def _build_runtime_env(
        self, *, workspace: Path, target_name: str, task_files: Path, archive_dir: Path,
        state_file: Path, staged_files: list[str], tracker: Any,
        history_row: dict[str, Any] | None, iteration: int,
        cpu_quota: int | None = None,
        blas_threads: int | None = None,
        run_scope: str | None = None,
    ) -> dict[str, str]:
        status = tracker.status()
        best = status.get("best_score")
        eval_summary = self._compact_eval_summary(history_row)
        hw = self._host_hardware_facts()
        target_path = workspace / target_name
        target_sha = ""
        try:
            if target_path.is_file():
                target_sha = _sha256_text(target_path.read_text(encoding="utf-8", errors="replace"))[:12]
        except OSError:
            target_sha = ""
        ws_resolved = workspace.resolve()
        branches_dir = ws_resolved / "work"
        ledger_file = branches_dir / "experiment_ledger.jsonl"
        harness_tools_dir = ws_resolved / ".harness_tools"
        best_file_resolved = (archive_dir / ("best" + Path(target_name).suffix)).resolve()
        existing_py_path = [p for p in os.environ.get("PYTHONPATH", "").split(os.pathsep) if p]
        tools_str = str(harness_tools_dir)
        merged_py_path = [tools_str, *[p for p in existing_py_path if p != tools_str]]
        env: dict[str, str] = {
            "FRONTIER_WORKSPACE": str(ws_resolved),
            "FRONTIER_TARGET_FILE": str(target_path.resolve()),
            "FRONTIER_TARGET_SHA": target_sha,
            "FRONTIER_TASK_FILES_DIR": str(task_files.resolve()),
            "FRONTIER_ARCHIVE_DIR": str(archive_dir.resolve()),
            "FRONTIER_BEST_FILE": str(best_file_resolved),
            "FRONTIER_STATE_FILE": str(state_file.resolve()),
            "FRONTIER_STAGED_FILES": json.dumps(staged_files, ensure_ascii=False),
            "FRONTIER_ITERATION": str(iteration),
            "FRONTIER_NO_PROGRESS_STREAK": str(status.get("no_progress_streak", 0)),
            "FRONTIER_PLATEAU_ACTIVE": "true" if status.get("plateau_active") else "false",
            "FRONTIER_BEST_SCORE": "" if best is None else str(best),
            "FRONTIER_LAST_SCORE": "" if not eval_summary or eval_summary.get("relative_score", eval_summary.get("score")) is None
            else str(eval_summary.get("relative_score", eval_summary.get("score"))),
            "FRONTIER_LAST_VALID": "" if not eval_summary or eval_summary.get("valid") is None else str(bool(eval_summary.get("valid"))).lower(),
            "FRONTIER_LAST_DECISION": "" if not eval_summary or not eval_summary.get("decision") else str(eval_summary.get("decision")),
            "FRONTIER_LAST_EVAL_JSON": json.dumps(eval_summary or {}, ensure_ascii=False, default=str)[:4000],
            "HARNESS_WORKSPACE": str(ws_resolved),
            "HARNESS_TARGET_FILE": str(target_path.resolve()),
            "HARNESS_STATE_FILE": str(state_file.resolve()),
            "HARNESS_LEDGER_FILE": str(ledger_file),
            "HARNESS_BRANCHES_DIR": str(branches_dir),
            "HARNESS_CACHE_DIR": str((ws_resolved / ".harness_cache").resolve()),
            "HARNESS_BEST_FILE": str(best_file_resolved),
            "HARNESS_ITERATION": str(iteration),
            "PYTHONPATH": os.pathsep.join(merged_py_path),
        }
        if "host_cpus" in hw:
            physical_cpus = int(hw["host_cpus"])
            if cpu_quota is not None and cpu_quota > 0:
                env["FRONTIER_PHYSICAL_CPUS"] = str(physical_cpus)
                env["FRONTIER_HOST_CPUS"] = str(min(physical_cpus, int(cpu_quota)))
            else:
                env["FRONTIER_HOST_CPUS"] = str(physical_cpus)
        if "host_ram_gb" in hw:
            env["FRONTIER_HOST_RAM_GB"] = str(hw["host_ram_gb"])
        if cpu_quota is not None or blas_threads is not None or run_scope:
            from .pi_launcher import build_resource_quota_env

            env.update(build_resource_quota_env(
                cpu_quota=cpu_quota,
                blas_threads=blas_threads,
                run_scope=run_scope,
            ))
        eval_timeout = self._eval_timeout_seconds()
        if eval_timeout is not None:
            env["FRONTIER_EVAL_TIMEOUT_S"] = str(eval_timeout)
        cfg_obj = getattr(self, "cfg", None)
        cfg_get = (lambda k: cfg_obj.get(k) if isinstance(cfg_obj, dict) else getattr(cfg_obj, k, None)) if cfg_obj is not None else (lambda _k: None)
        eval_python = (
            os.environ.get("FRONTIER_EVAL_PYTHON")
            or cfg_get("eval_python")
            or cfg_get("python_executable")
            or sys.executable
        )
        if eval_python:
            env["FRONTIER_EVAL_PYTHON"] = str(eval_python)
        raw_sp = self.cfg.algorithm.get("starter_pack")
        arm_name = str(self.cfg.algorithm.get("evolution_arm") or DEFAULTS["evolution_arm"])
        starter_pack_enabled = _default_starter_pack(arm_name) if raw_sp is None else bool(raw_sp)
        env["HARNESS_STARTER_PACK"] = "1" if starter_pack_enabled else "0"
        return env

    @staticmethod
    def _trajectory_rows(history_rows: list[dict[str, Any]] | None, *,
                         timeout_s: float | None = None) -> list[dict[str, Any]]:
        """Compact per-iteration trajectory rows for the strategy-l4-l5 review brief."""
        rows: list[dict[str, Any]] = []
        best: float | None = None
        for row in history_rows or []:
            if not isinstance(row, dict) or row.get("kind") == "adapt_review" or row.get("iteration") is None:
                continue
            sha = str(row.get("sha256") or "")
            score = row.get("relative_score", row.get("score"))
            if not isinstance(score, (int, float)) or isinstance(score, bool):
                score = None
            delta: float | None = None
            if row.get("valid") and score is not None:
                delta = None if best is None else round(float(score) - best, 6)
                if best is None or float(score) > best:
                    best = float(score)
            metrics = row.get("metrics") if isinstance(row.get("metrics"), dict) else {}
            eval_s = metrics.get("elapsed_s")
            rows.append({
                "iter": row.get("iteration"),
                "parent": row.get("parent"),
                "sha8": sha[:8],
                "valid": bool(row.get("valid")),
                "score": score,
                "delta_best": delta,
                "eval_s": round(float(eval_s), 2) if isinstance(eval_s, (int, float)) else None,
                "eval_budget_pct": (round(float(eval_s) / float(timeout_s) * 100.0, 1)
                                    if isinstance(eval_s, (int, float)) and timeout_s and timeout_s > 0 else None),
                "code_bytes": row.get("code_bytes"),
                "diff_added": row.get("diff_added"),
                "diff_removed": row.get("diff_removed"),
                "hypothesis": row.get("hypothesis") or None,
                "decision": row.get("decision"),
                "archive_file": row.get("archive_file"),
                "archive_basename": (Path(str(row.get("archive_file"))).name if row.get("archive_file") else None),
                "change_kind": ((row.get("structure_delta") or {}).get("change_kind")
                                if isinstance(row.get("structure_delta"), dict) else None),
                "structure_delta_summary": _delta_summary(row.get("structure_delta")),
                **({"pareto_tags": list(row["pareto_tags"])} if row.get("pareto_tags") else {}),
            })
        return rows

    @staticmethod
    def _pareto_anchors(history_rows: list[dict[str, Any]] | None, *,
                        solutions: list[dict[str, Any]] | None = None) -> list[dict[str, Any]]:
        """Up to four anchors: top score, fastest high score, smallest high score and
        the most structurally distinct high scorer."""
        valid: list[dict[str, Any]] = []
        for row in history_rows or []:
            if not isinstance(row, dict) or row.get("kind") == "adapt_review":
                continue
            score = row.get("relative_score", row.get("score"))
            if row.get("valid") is not True or not isinstance(score, (int, float)) or isinstance(score, bool):
                continue
            metrics = row.get("metrics") if isinstance(row.get("metrics"), dict) else {}
            eval_s = metrics.get("elapsed_s")
            struct = row.get("structure") if isinstance(row.get("structure"), dict) else {}
            valid.append({"iter": row.get("iteration"), "sha": str(row.get("sha256") or "")[:8],
                          "sha8": str(row.get("sha256") or "")[:8],
                          "score": float(score),
                          "eval_s": float(eval_s) if isinstance(eval_s, (int, float)) else None,
                          "code_kb": round(float(row.get("code_bytes") or 0) / 1024.0, 1)
                          if isinstance(row.get("code_bytes"), (int, float)) else None,
                          "archive_file": row.get("archive_file"),
                          "archive_basename": (Path(str(row.get("archive_file"))).name if row.get("archive_file") else None),
                          "symbols": _symbol_names(struct)})
        if not valid:
            return []
        anchors: list[dict[str, Any]] = []

        def add(anchor: dict[str, Any], label: str) -> None:
            if any(a["iter"] == anchor["iter"] for a in anchors):
                return
            anchors.append({**anchor, "label": label})

        top = max(valid, key=lambda item: (item["score"], -(item["eval_s"] or 10**9)))
        top_syms = top["symbols"]
        for item in valid:
            item["sym_jaccard_dist"] = _sym_jaccard_distance(top_syms, item["symbols"])
        add({"tag": "top_score", **{k: v for k, v in top.items() if k != "symbols"}, "label": "top_score",
             "sym_jaccard_dist": top["sym_jaccard_dist"]}, "top_score")
        if top["eval_s"] is not None:
            fast = [item for item in valid if item["eval_s"] is not None
                    and item["eval_s"] <= 0.6 * top["eval_s"]]
            if fast:
                chosen = max(fast, key=lambda item: (item["score"], -(item["eval_s"] or 0)))
                add({"tag": "fast_high", **chosen, "label": "fast_high"}, "fast_high")
        if top["code_kb"] is not None:
            compact = [item for item in valid if item["code_kb"] is not None
                       and item["code_kb"] <= 0.85 * top["code_kb"]]
            if compact:
                chosen = max(compact, key=lambda item: (item["score"], -(item["code_kb"] or 0)))
                add({"tag": "compact_high", **chosen, "label": "compact_high"}, "compact_high")
        distinct = [item for item in valid if item["sym_jaccard_dist"] > 0]
        if distinct:
            chosen = max(distinct, key=lambda item: (item["score"], item["sym_jaccard_dist"]))
            add({"tag": "distinct_branch", **chosen, "label": "distinct_branch"}, "distinct_branch")
        if solutions is not None:
            by_iter = {s.get("iter"): s for s in solutions if isinstance(s, dict)}
            for anchor in anchors:
                sol = by_iter.get(anchor.get("iter"))
                if sol is not None:
                    tags = list(sol.get("pareto_tags") or [])
                    if anchor.get("label") not in tags:
                        tags.append(anchor.get("label"))
                    sol["pareto_tags"] = tags
        return anchors

    @staticmethod
    def _solution_lineage(history_rows: list[dict[str, Any]] | None, *,
                          eval_timeout_s: float | None = None) -> list[dict[str, Any]]:
        """Build official ``solutions[]`` lineage rows from evaluated history rows."""
        rows = [row for row in (history_rows or []) if isinstance(row, dict) and row.get("kind") != "adapt_review"]
        solutions: list[dict[str, Any]] = []
        best_so_far: float | None = None
        by_sha: dict[str, int] = {}
        prev_eval_s: float | None = None
        for row in rows:
            sha = str(row.get("sha256") or "")
            if sha and sha not in by_sha:
                by_sha[sha] = len(solutions) + 1
            score_raw = row.get("relative_score", row.get("score"))
            score = float(score_raw) if isinstance(score_raw, (int, float)) and not isinstance(score_raw, bool) else None
            valid = row.get("valid") is True
            metrics = row.get("metrics") if isinstance(row.get("metrics"), dict) else {}
            elapsed = metrics.get("elapsed_s")
            eval_s = float(elapsed) if isinstance(elapsed, (int, float)) and not isinstance(elapsed, bool) else None
            delta_best = None
            delta_vs_parent = None
            if valid and score is not None:
                if row.get("iteration") is not None and row.get("iteration") != 0:
                    delta_best = None if best_so_far is None else round(score - best_so_far, 6)
                if row.get("parent_iter") is not None and isinstance(row.get("parent_score"), (int, float)):
                    delta_vs_parent = round(score - float(row["parent_score"]), 6)
                if best_so_far is None or score > best_so_far:
                    best_so_far = score
            parent_sha = str(row.get("parent") or "")
            parent_iter = row.get("parent_iter")
            if parent_iter is None and parent_sha:
                parent_iter = by_sha.get(parent_sha)
            delta_eval_s = None
            if eval_s is not None and prev_eval_s is not None:
                delta_eval_s = round(eval_s - prev_eval_s, 2)
            gain_per_100s = None
            if delta_eval_s is not None and delta_eval_s > 1 and delta_vs_parent is not None:
                gain_per_100s = round(delta_vs_parent / delta_eval_s * 100.0, 4)
            if eval_s is not None:
                prev_eval_s = eval_s
            struct = row.get("structure") if isinstance(row.get("structure"), dict) else None
            delta = row.get("structure_delta") if isinstance(row.get("structure_delta"), dict) else None
            candidate = row.get("candidate")
            entry: dict[str, Any] = {
                "iter": row.get("iteration"),
                "sha8": sha[:8],
                "parent": parent_sha or None,
                "parent_iter": parent_iter,
                "parent_sha8": parent_sha[:8] or None,
                "archive_file": row.get("archive_file") or (_archive_relative(Path(str(candidate)).name) if candidate else None),
                "archive_basename": (Path(str(row.get("archive_file"))).name if row.get("archive_file") else None),
                "valid": valid,
                "decision": row.get("decision"),
                "score": score,
                "delta_vs_parent": delta_vs_parent,
                "delta_best": delta_best,
                "eval_s": round(eval_s, 2) if eval_s is not None else None,
                "eval_budget_pct": (round(eval_s / float(eval_timeout_s) * 100.0, 1)
                                    if eval_s is not None and eval_timeout_s and eval_timeout_s > 0 else None),
                "delta_eval_s": delta_eval_s,
                "gain_per_100s": gain_per_100s,
                "code_bytes": row.get("code_bytes"),
                "diff_added": row.get("diff_added"),
                "diff_removed": row.get("diff_removed"),
                "structure": struct,
                "structure_delta": delta,
                "structure_delta_summary": _delta_summary(delta),
                "change_kind": (delta or {}).get("change_kind") if isinstance(delta, dict) else None,
                "pareto_tags": [],
                "hypothesis": row.get("hypothesis") or None,
                "review_pin_ref": row.get("review_pin_ref"),
                "eval_host_load": row.get("eval_host_load"),
                "public_breakdown": row.get("public_breakdown"),
            }
            solutions.append(entry)
        return solutions

    @staticmethod
    def _edit_mix_summary(solutions: list[dict[str, Any]] | None) -> dict[str, Any]:
        keys = ("initial", "constants_only", "body_edit", "structural_edit")
        total = {k: 0 for k in keys}
        recent = {k: 0 for k in keys}
        items = [s for s in (solutions or []) if isinstance(s, dict)]
        for sol in items:
            kind = str(sol.get("change_kind") or "initial")
            total[kind] = total.get(kind, 0) + 1
        for sol in items[-4:]:
            kind = str(sol.get("change_kind") or "initial")
            recent[kind] = recent.get(kind, 0) + 1
        return {"total": total, "recent_4": recent}

    @staticmethod
    def _radar_frontier(solutions: list[dict[str, Any]], history_rows: list[dict[str, Any]] | None,
                        eval_timeout_s: float | None = None) -> dict[str, Any]:
        """Domain-agnostic radar summary for the kernel hot card."""
        valid = [s for s in solutions if s.get("valid") and isinstance(s.get("score"), (int, float))]
        top = max(valid, key=lambda s: (s["score"], -(s.get("eval_s") or 10**9))) if valid else None
        top_eval = top.get("eval_s") if top else None
        headroom = None
        if eval_timeout_s and eval_timeout_s > 0 and isinstance(top_eval, (int, float)):
            headroom = round(max(0.0, float(eval_timeout_s) - float(top_eval)), 1)
        fast = next((s for s in valid if "fast_high" in (s.get("pareto_tags") or [])), None)
        distinct = next((s for s in valid if "distinct_branch" in (s.get("pareto_tags") or [])), None)

        def _anchor(sol: dict[str, Any] | None) -> dict[str, Any] | None:
            if not sol:
                return None
            return {"iter": sol.get("iter"), "score": sol.get("score"), "eval_s": sol.get("eval_s"),
                    "budget_pct": sol.get("eval_budget_pct"), "archive_file": sol.get("archive_file")}

        eval_rows = [r for r in (history_rows or []) if isinstance(r, dict) and r.get("kind") != "adapt_review"]
        valid_n = sum(1 for r in eval_rows if r.get("valid") is True)
        invalid_n = sum(1 for r in eval_rows if r.get("valid") is not True)
        return {
            "top_iter": top.get("iter") if top else None,
            "top_score": top.get("score") if top else None,
            "top_sha8": top.get("sha8") if top else None,
            "top_eval_s": top_eval,
            "top_budget_pct": top.get("eval_budget_pct") if top else None,
            "headroom_s": headroom,
            "fast_anchor": _anchor(fast),
            "distinct_anchor": _anchor(distinct),
            "evals_valid": valid_n,
            "evals_invalid": invalid_n,
        }

    @staticmethod
    def _branches_explored(rows: list[dict[str, Any]]) -> int:
        parents = {str(row.get("parent")) for row in rows if row.get("parent") not in (None, "")}
        return len(parents)

    @staticmethod
    def _workspace_differs_from_best(target_path: Path, best_path: Path) -> bool:
        try:
            if not target_path.is_file() or not best_path.is_file():
                return False
            return _sha256_text(target_path.read_text(encoding="utf-8", errors="replace")) != \
                _sha256_text(best_path.read_text(encoding="utf-8", errors="replace"))
        except OSError:
            return False

    @staticmethod
    def _workspace_branch_and_draft_summary(
        workspace: Path, archive_dir: Path,
    ) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
        """Compact summary of resumable ./work branches and ./.archive/last_draft_iter* backups."""
        branches: list[dict[str, Any]] = []
        work_dir = workspace / "work"
        code_suffixes = {".py", ".js", ".ts", ".mjs", ".sh", ".ps1", ".c", ".cc", ".cpp", ".h", ".rs", ".go", ".cu", ".json"}
        if work_dir.is_dir():
            candidates: list[tuple[float, Path]] = []
            for root, dirs, files in os.walk(work_dir):
                dirs[:] = [d for d in dirs if d not in ("__pycache__", ".git", "node_modules") and not d.startswith(".")]
                root_path = Path(root)
                if len(root_path.relative_to(work_dir).parts) >= 2:
                    dirs[:] = []
                for fname in files:
                    if fname.startswith(".") or fname == "experiment_ledger.jsonl":
                        continue
                    fpath = root_path / fname
                    if fpath.suffix.lower() not in code_suffixes:
                        continue
                    try:
                        candidates.append((fpath.stat().st_mtime, fpath))
                    except OSError:
                        continue
            candidates.sort(key=lambda pair: -pair[0])
            for _mtime, fpath in candidates[:12]:
                try:
                    data = fpath.read_bytes()
                    branches.append({
                        "path": fpath.relative_to(workspace).as_posix(),
                        "sha12": hashlib.sha256(data).hexdigest()[:12],
                        "bytes": len(data),
                    })
                except OSError:
                    continue
        drafts: list[dict[str, Any]] = []
        if archive_dir.is_dir():
            draft_files: list[tuple[float, Path]] = []
            for fpath in archive_dir.glob("last_draft_iter*"):
                if fpath.is_file():
                    try:
                        draft_files.append((fpath.stat().st_mtime, fpath))
                    except OSError:
                        continue
            draft_files.sort(key=lambda pair: -pair[0])
            for _mtime, fpath in draft_files[:5]:
                try:
                    data = fpath.read_bytes()
                    drafts.append({
                        "path": f"./.archive/{fpath.name}",
                        "sha12": hashlib.sha256(data).hexdigest()[:12],
                        "bytes": len(data),
                    })
                except OSError:
                    continue
        return branches, drafts

    @staticmethod
    def _artifact_digest(path: Path) -> dict[str, Any]:
        """Pure structural AST digest of the target file (no domain interpretation)."""
        if not path.is_file():
            return {"path": path.name, "missing": True}
        try:
            raw = path.read_bytes()
        except OSError:
            return {"path": path.name, "missing": True}
        sha12 = hashlib.sha256(raw).hexdigest()[:12]
        text = raw[:256 * 1024].decode("utf-8", errors="replace")
        lines = text.count("\n") + (1 if text and not text.endswith("\n") else 0)
        base: dict[str, Any] = {
            "path": path.name,
            "lines": lines,
            "bytes": len(raw),
            "sha12": sha12,
        }
        if path.suffix.lower() != ".py":
            return base
        try:
            tree = ast.parse(text)
        except SyntaxError as err:
            base["parse_error"] = f"{err.msg} (line {err.lineno})"[:160]
            return base
        imports: list[str] = []
        constants: list[str] = []
        symbols: list[str] = []
        for node in tree.body:
            if isinstance(node, ast.Import):
                for alias in node.names:
                    if alias.name not in imports and len(imports) < 16:
                        imports.append(alias.name)
            elif isinstance(node, ast.ImportFrom):
                mod = node.module or ""
                if mod and mod not in imports and len(imports) < 16:
                    imports.append(mod)
            elif isinstance(node, ast.Assign):
                for tgt in node.targets:
                    if isinstance(tgt, ast.Name) and tgt.id.isupper() and len(constants) < 12:
                        if tgt.id not in constants:
                            constants.append(tgt.id)
            elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                if len(symbols) < 24:
                    args = [a.arg for a in node.args.args[:6]]
                    symbols.append(f"def {node.name}({', '.join(args)})")
            elif isinstance(node, ast.ClassDef):
                if len(symbols) < 24:
                    methods = [
                        n.name for n in node.body
                        if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef))
                    ][:6]
                    suffix = f" [{', '.join(methods)}]" if methods else ""
                    symbols.append(f"class {node.name}{suffix}")
        base["imports"] = imports
        if constants:
            base["constants"] = constants
        base["symbols"] = symbols
        return base

    @staticmethod
    def _workspace_inventory(workspace: Path, task_files: Path, archive_dir: Path) -> dict[str, Any]:
        """Compact factual count/listing of workspace files (no content dump)."""
        top_files: list[str] = []
        scripts: list[str] = []
        if workspace.is_dir():
            for entry in sorted(workspace.iterdir(), key=lambda p: p.name):
                if entry.name.startswith(".") or not entry.is_file():
                    continue
                if len(top_files) < 16:
                    top_files.append(entry.name)
                if entry.suffix.lower() in (".py", ".sh", ".ps1", ".js", ".ts") and len(scripts) < 12:
                    scripts.append(entry.name)
        work_branches = 0
        work_dir = workspace / "work"
        if work_dir.is_dir():
            for fpath in work_dir.rglob("*"):
                if fpath.is_file() and fpath.name != "experiment_ledger.jsonl" and not fpath.name.startswith("."):
                    if "__pycache__" not in fpath.parts:
                        work_branches += 1
        task_count = sum(1 for p in task_files.rglob("*") if p.is_file()) if task_files.is_dir() else 0
        archive_count = sum(1 for p in archive_dir.rglob("*") if p.is_file()) if archive_dir.is_dir() else 0
        return {
            "top_files": top_files,
            "scripts": scripts,
            "work_branches": work_branches,
            "task_files": task_count,
            "archive_files": archive_count,
        }

    @staticmethod
    def _run_health_summary(tracker: Any, history_rows: list[dict[str, Any]] | None) -> dict[str, Any]:
        """Objective run-health counters derived from tracker and history rows."""
        rows = [r for r in (history_rows or []) if isinstance(r, dict)]
        eval_rows = [r for r in rows if r.get("kind") != "adapt_review"]
        adapt_rows = [r for r in rows if r.get("kind") == "adapt_review"]
        valid_evals = sum(1 for r in eval_rows if r.get("valid") is True)
        no_subs = sum(1 for r in eval_rows if r.get("decision") == "no_submission")
        duplicates = sum(1 for r in eval_rows if r.get("decision") == "duplicate_submission")
        invalid_evals = sum(
            1 for r in eval_rows
            if r.get("valid") is False and r.get("decision") not in ("no_submission", "duplicate_submission")
        )
        timeout_invalids = sum(
            1 for r in eval_rows
            if r.get("valid") is False
            and (
                r.get("failure_kind") == "timeout"
                or r.get("timed_out") is True
                or bool((r.get("metrics") or {}).get("timed_out"))
            )
        )
        incomplete_reviews = sum(1 for r in adapt_rows if r.get("decision") == "incomplete")
        incomplete_with_mut = sum(
            1 for r in adapt_rows
            if r.get("decision") == "incomplete" and bool(r.get("incomplete_with_mutations"))
        )
        run_meta = getattr(tracker, "run_meta", {}) or {}
        return {
            "total_evals": len(eval_rows),
            "valid_evals": valid_evals,
            "invalid_evals": invalid_evals,
            "timeout_invalids": timeout_invalids,
            "duplicates": duplicates,
            "no_submissions": no_subs,
            "adapt_reviews": len(adapt_rows),
            "incomplete_reviews": incomplete_reviews,
            "incomplete_with_mutations": incomplete_with_mut,
            "plateau_switches": int(getattr(tracker, "plateau_switches", 0) or 0),
            "orphan_processes_cleaned": int(run_meta.get("orphan_processes_cleaned", 0) or 0),
            "pi_restarts": int(run_meta.get("pi_restarts", 0) or 0),
        }

    @staticmethod
    def _derive_task_demands(
        solutions: list[dict[str, Any]],
        edit_mix: dict[str, Any],
        radar_frontier: dict[str, Any],
        run_health: dict[str, Any],
        ledger_path: Path,
        eval_rows: list[dict[str, Any]],
        iteration: int,
        no_progress_streak: int = 0,
        plateau_switch_after: int = 0,
        workspace_branches: list[dict[str, Any]] | None = None,
    ) -> list[dict[str, Any]]:
        """Derive pure factual task_demands from objective state and local ledger (no solver hints)."""
        demands: list[dict[str, Any]] = []
        valid_sols = [s for s in solutions if isinstance(s, dict) and s.get("valid") is True]
        if valid_sols:
            latest_sol = valid_sols[-1]
            bpct = latest_sol.get("eval_budget_pct")
            if isinstance(bpct, (int, float)) and not isinstance(bpct, bool) and bpct >= 85.0:
                demands.append({
                    "kind": "eval_wall_crowding",
                    "scope": "strategy",
                    "urgent": True,
                    "fact": f"latest eval_budget_pct={bpct}%, headroom_s={radar_frontier.get('headroom_s')}",
                })
            non_init = [
                s for s in valid_sols
                if isinstance(s.get("structure_delta"), dict)
                and s["structure_delta"].get("change_kind") not in (None, "initial")
            ]
            if len(non_init) >= 2 and all(
                s["structure_delta"].get("change_kind") == "constants_only" for s in non_init[-2:]
            ):
                last_delta = non_init[-1].get("delta_vs_parent")
                prev_delta = non_init[-2].get("delta_vs_parent")
                diminishing = (
                    isinstance(last_delta, (int, float)) and (
                        last_delta <= 0.5
                        or (isinstance(prev_delta, (int, float)) and prev_delta > 0 and last_delta < 0.5 * prev_delta)
                    )
                )
                if diminishing or last_delta is None:
                    demands.append({
                        "kind": "constants_only_streak",
                        "scope": "strategy",
                        "urgent": True,
                        "fact": f"last 2 valid edits are constants_only (delta_vs_parent={last_delta})",
                    })
        recent_evals = [r for r in eval_rows if isinstance(r, dict)][-2:]
        if (len(recent_evals) >= 2 and all(r.get("valid") is False for r in recent_evals)) or (
            int(run_health.get("invalid_evals") or 0) >= 2
            and recent_evals and recent_evals[-1].get("valid") is False
        ):
            demands.append({
                "kind": "recurring_invalid",
                "scope": "engineering",
                "urgent": True,
                "fact": f"invalid_evals={run_health.get('invalid_evals')}, last_decision={recent_evals[-1].get('decision')}",
            })
        has_recurring_invalid = any(d.get("kind") == "recurring_invalid" for d in demands)
        plateau_threshold = plateau_switch_after if plateau_switch_after > 0 else 3
        if not has_recurring_invalid and len(valid_sols) >= 2 and no_progress_streak >= plateau_threshold:
            latest_delta = valid_sols[-1].get("delta_vs_parent")
            if latest_delta is None or (isinstance(latest_delta, (int, float)) and not isinstance(latest_delta, bool) and float(latest_delta) <= 0.05):
                demands.append({
                    "kind": "plateau_capability_gap",
                    "scope": "engineering",
                    "urgent": True,
                    "fact": (
                        f"no_progress_streak={no_progress_streak}, valid_solutions={len(valid_sols)}, "
                        f"latest_delta={latest_delta}, work_branches={len(workspace_branches or [])}"
                    ),
                })
        if ledger_path.is_file():
            local_rows: list[dict[str, Any]] = []
            try:
                for line in ledger_path.read_text(encoding="utf-8", errors="replace").splitlines():
                    line = line.strip()
                    if not line:
                        continue
                    try:
                        obj = json.loads(line)
                    except json.JSONDecodeError:
                        continue
                    if isinstance(obj, dict):
                        local_rows.append(obj)
            except OSError:
                local_rows = []
            bench_rows = [
                r for r in local_rows
                if r.get("entry_type") != "task_need"
                and isinstance(r.get("bench"), dict)
                and isinstance((r["bench"].get("score_stats") or {}).get("spread"), (int, float))
            ]
            if bench_rows:
                spread = float(bench_rows[-1]["bench"]["score_stats"]["spread"])
                latest_delta = valid_sols[-1].get("delta_vs_parent") if valid_sols else None
                exceeds_delta = bool(
                    spread > 0 and isinstance(latest_delta, (int, float)) and not isinstance(latest_delta, bool)
                    and spread > abs(float(latest_delta))
                )
                if spread >= 0.3 or exceeds_delta:
                    demands.append({
                        "kind": "local_bench_high_spread",
                        "scope": "engineering",
                        "urgent": exceeds_delta,
                        "fact": f"local_bench_spread={round(spread, 4)}",
                    })
            resolved_need_ids = {
                str(r.get(key) or "").strip()
                for r in local_rows
                if r.get("entry_type") != "task_need"
                for key in ("resolved_need", "resolves_need", "need_ref")
                if str(r.get(key) or "").strip()
            }
            note_rows = [
                r for r in local_rows
                if r.get("entry_type") == "task_need"
                and not r.get("resolved")
                and str(r.get("id") or "").strip() not in resolved_need_ids
                and (
                    not isinstance(r.get("iteration"), int)
                    or r["iteration"] >= max(0, iteration - 1)
                )
            ]
            for nr in note_rows[-2:]:
                demands.append({
                    "kind": "task_note_need",
                    "scope": nr.get("scope") if nr.get("scope") in ("engineering", "strategy") else "engineering",
                    "urgent": True,
                    "fact": str(nr.get("summary") or "")[:160],
                })
        return demands[:6]

    def _write_state_snapshot(
        self, state_file: Path, *, workspace: Path, target_name: str, archive_dir: Path,
        staged_files: list[str], tracker: Any, parent: dict[str, Any],
        history_row: dict[str, Any] | None, history_rows: list[dict[str, Any]] | None,
        iteration: int, iterations: int,
        remaining_model_calls: int | None = None,
        remaining_wall_s: float | None = None,
        last_overwritten_draft: str | None = None,
    ) -> None:
        status = tracker.status()
        eval_rows = [row for row in (history_rows or []) if isinstance(row, dict) and row.get("kind") != "adapt_review"]
        latest_eval = eval_rows[-1] if eval_rows else history_row
        hw = self._host_hardware_facts()
        target_path = workspace / target_name
        target_sha = ""
        try:
            if target_path.is_file():
                target_sha = _sha256_text(target_path.read_text(encoding="utf-8", errors="replace"))[:12]
        except OSError:
            target_sha = ""
        eval_timeout = self._eval_timeout_seconds()
        workspace_branches, draft_backups = self._workspace_branch_and_draft_summary(workspace, archive_dir)
        snapshot = {
            "iteration": iteration,
            "iterations": iterations,
            "workspace": str(workspace.resolve()),
            "target_file": str(target_path.resolve()),
            "target_sha": target_sha,
            "best_file": str((archive_dir / ("best" + Path(target_name).suffix)).resolve()),
            "staged_files": staged_files,
            **hw,
            **({"eval_timeout_s": eval_timeout} if eval_timeout is not None else {}),
            "best_score": status.get("best_score"),
            "no_progress_streak": status.get("no_progress_streak", 0),
            "plateau_switch_after": status.get("plateau_switch_after", 0),
            "plateau_active": bool(status.get("plateau_active", False)),
            "plateau_switches": status.get("plateau_switches", 0),
            "keep_draft_no_improve_streak": status.get("keep_draft_no_improve_streak", 0),
            **({"plateau_keep_draft_released": True}
               if isinstance(parent, dict) and parent.get("plateau_keep_draft_released") else {}),
            **({"plateau_suppressed_by": parent["plateau_suppressed_by"]}
               if isinstance(parent, dict) and parent.get("plateau_suppressed_by") else {}),
            "evaluated": status.get("evaluated", 0),
            "parent": parent,
            "last_eval": self._compact_eval_summary(latest_eval),
            "ledger_lines": self._format_official_ledger(eval_rows, limit=8),
            "history_tail": [self._compact_eval_summary(row) for row in eval_rows[-8:]],
            "remaining_units": max(0, int(iterations) - int(iteration)),
            **({"remaining_model_calls": max(0, int(remaining_model_calls))} if remaining_model_calls is not None else {}),
            **({"remaining_wall_s": max(0, int(remaining_wall_s))} if remaining_wall_s is not None else {}),
            "workspace_branches": workspace_branches,
            "draft_backups": draft_backups,
            **({"last_overwritten_draft": last_overwritten_draft} if last_overwritten_draft else {}),
            "artifact_digest": self._artifact_digest(target_path),
            "workspace_inventory": self._workspace_inventory(workspace, workspace / "task_files", archive_dir),
            "run_health": self._run_health_summary(tracker, history_rows),
            "official_eval_budget": {
                k: v for k, v in {
                    "eval_timeout_s": eval_timeout,
                    "last_official_eval_s": (
                        (self._compact_eval_summary(latest_eval) or {}).get("metrics", {}).get("elapsed_s")
                        if isinstance((self._compact_eval_summary(latest_eval) or {}).get("metrics"), dict) else None
                    ),
                    "remaining_wall_s": max(0, int(remaining_wall_s)) if remaining_wall_s is not None else None,
                    "remaining_units": max(0, int(iterations) - int(iteration)),
                    "remaining_model_calls": max(0, int(remaining_model_calls)) if remaining_model_calls is not None else None,
                    "host_cpus": hw.get("host_cpus"),
                    "host_ram_gb": hw.get("host_ram_gb"),
                }.items() if v is not None
            },
        }
        emit_derived = False
        try:
            emit_derived = bool(self._option("emit_derived_ledger_views"))
        except Exception:  # noqa: BLE001
            emit_derived = False
        rows = self._trajectory_rows(history_rows, timeout_s=eval_timeout)
        solutions = self._solution_lineage(history_rows, eval_timeout_s=eval_timeout)
        if emit_derived:
            anchors = self._pareto_anchors(history_rows, solutions=solutions)
            by_sol = {sol.get("iter"): sol for sol in solutions if isinstance(sol, dict)}
            for row in rows:
                sol = by_sol.get(row.get("iter"))
                if sol is not None:
                    row["pareto_tags"] = list(sol.get("pareto_tags") or [])
            snapshot["pareto_anchors"] = anchors
        snapshot["trajectory_rows"] = rows
        snapshot["solutions"] = solutions
        valid_delta_rows: list[dict[str, Any]] = []
        prev_valid_score: float | None = None
        for r in rows:
            sc = r.get("score")
            if r.get("valid") is True and isinstance(sc, (int, float)) and not isinstance(sc, bool) and math.isfinite(float(sc)):
                fsc = float(sc)
                abs_d = round(fsc - prev_valid_score, 6) if prev_valid_score is not None else None
                rel_d = round(abs_d / abs(prev_valid_score), 6) if (abs_d is not None and prev_valid_score not in (None, 0.0)) else None
                valid_delta_rows.append({
                    "iter": r.get("iter"),
                    "score": fsc,
                    "abs_delta": abs_d,
                    "rel_delta": rel_d,
                    "eval_s": r.get("eval_s"),
                })
                prev_valid_score = fsc
        snapshot["recent_score_deltas"] = valid_delta_rows[-5:]
        recent_rows = rows[-5:]
        recent_valid_scores = [
            float(r["score"]) for r in recent_rows
            if r.get("valid") is True and isinstance(r.get("score"), (int, float))
            and not isinstance(r.get("score"), bool) and math.isfinite(float(r["score"]))
        ]
        recent_diff_lines = sorted(
            int(r.get("diff_added") or 0) + int(r.get("diff_removed") or 0)
            for r in recent_rows
            if isinstance(r.get("diff_added"), (int, float)) or isinstance(r.get("diff_removed"), (int, float))
        )
        if recent_diff_lines:
            mid = len(recent_diff_lines) // 2
            median_diff = (
                recent_diff_lines[mid] if len(recent_diff_lines) % 2 == 1
                else round((recent_diff_lines[mid - 1] + recent_diff_lines[mid]) / 2.0, 2)
            )
        else:
            median_diff = 0
        snapshot["recent_trajectory_stats"] = {
            "window": len(recent_rows),
            "distinct_scores": len(set(recent_valid_scores)),
            "score_span": round(max(recent_valid_scores) - min(recent_valid_scores), 6) if len(recent_valid_scores) >= 2 else 0.0,
            "median_diff_lines": median_diff,
        }
        best_pb_row = None
        best_pb_score = None
        for row in eval_rows:
            if row.get("valid") is not True or not isinstance(row.get("public_breakdown"), dict) or not row.get("public_breakdown"):
                continue
            sc = row.get("relative_score", row.get("score"))
            if isinstance(sc, (int, float)) and not isinstance(sc, bool) and math.isfinite(float(sc)):
                if best_pb_score is None or float(sc) > best_pb_score:
                    best_pb_score = float(sc)
                    best_pb_row = row
        if best_pb_row is not None:
            snapshot["best_public_breakdown"] = best_pb_row["public_breakdown"]
        if emit_derived:
            snapshot["edit_mix"] = self._edit_mix_summary(solutions)
            radar_frontier = self._radar_frontier(solutions, history_rows, eval_timeout)
            active_pin = parent.get("review_pin_ref") if isinstance(parent, dict) and parent.get("review_pin_ref") else None
            if active_pin:
                radar_frontier["active_pin"] = {"id": str(active_pin)}
            snapshot["radar_frontier"] = radar_frontier
            snapshot["task_demands"] = self._derive_task_demands(
                solutions,
                snapshot["edit_mix"],
                radar_frontier,
                snapshot["run_health"],
                workspace / "work" / "experiment_ledger.jsonl",
                eval_rows,
                iteration,
                no_progress_streak=int(status.get("no_progress_streak") or 0),
                plateau_switch_after=int(status.get("plateau_switch_after") or 0),
                workspace_branches=workspace_branches,
            )
        snapshot["branches_explored"] = self._branches_explored(rows)
        snapshot["workspace_draft_differs_from_best"] = self._workspace_differs_from_best(
            workspace / target_name, archive_dir / ("best" + Path(target_name).suffix))
        snapshot["candidate_ids"] = sorted({str(entry.get("sha256")) for entry in (history_rows or [])
                                            if entry and entry.get("sha256") and entry.get("kind") != "adapt_review"})[:32]
        try:
            if state_file.exists():
                os.chmod(state_file, 0o644)
        except OSError:
            pass
        state_file.write_text(json.dumps(snapshot, ensure_ascii=False, indent=2, default=str), encoding="utf-8")
        try:
            os.chmod(state_file, 0o444)
        except OSError:
            pass

    def _prompt_text(self, task_text: str, target_name: str, tracker: Any, parent: dict[str, Any],
                     history_row: dict[str, Any] | None, iteration: int, iterations: int,
                     *, staged_files: list[str] | None = None,
                     frontier_root: str | None = None,
                     codemode_active: bool = False,
                     history_rows: list[dict[str, Any]] | None = None,
                     last_overwritten_draft: str | None = None,
                     starter_pack: bool | None = None) -> str:
        status = tracker.status()
        best = status.get("best_score")
        last_score = (history_row or {}).get("relative_score", (history_row or {}).get("score"))
        hw = self._host_hardware_facts()
        eval_timeout = self._eval_timeout_seconds()
        facts = [
            f"iteration={iteration}/{iterations}",
            f"target_file={target_name}",
            f"parent={parent.get('candidate') or parent.get('parent') or 'initial'} "
            f"(requested={parent.get('requested', 'best')}, applied={parent.get('applied', 'best')})",
            f"best_relative_score={best if best is not None else 'none'}",
            f"last_relative_score={last_score if last_score is not None else 'none'}",
            f"no_progress_streak={status.get('no_progress_streak', 0)}",
            f"evaluated={status.get('evaluated', 0)}",
        ]
        if status.get("plateau_active"):
            facts.append("plateau_active=true")
            if isinstance(parent, dict) and parent.get("plateau_suppressed_by"):
                facts.append(f"plateau_suppressed_by={parent['plateau_suppressed_by']}")
        if isinstance(parent, dict) and parent.get("plateau_keep_draft_released"):
            facts.append("plateau_keep_draft_released=true")
        if "host_cpus" in hw:
            facts.append(f"host_cpus={hw['host_cpus']}")
        if "host_ram_gb" in hw:
            facts.append(f"host_ram_gb={hw['host_ram_gb']}")
        if eval_timeout is not None:
            facts.append(f"eval_timeout_s={eval_timeout:g}")
        staged = list(staged_files or [])
        staged_desc = ", ".join(staged) if staged else "(none)"
        access_line = "Only workspace and ./task_files/ are accessible."
        batch_hint = (
            "Use `codemode` to batch read/bash/job tool calls in JS async code — pass object args (e.g. `await tools.bash({command: '...'})`) and do NOT `JSON.parse` tool results (already objects/strings), e.g. `const [a, b] = await Promise.all([tools.read({path: 'work/a.py'}), tools.bash({command: 'ls work'})]); return {a, b};`; then call `submit_candidate` separately."
            if codemode_active else
            "Batch related checks/benchmarks in one script."
        )
        cfg_alg = getattr(getattr(self, "cfg", None), "algorithm", None) or {}
        if starter_pack is not None:
            sp_enabled = bool(starter_pack)
        elif cfg_alg.get("starter_pack") is not None:
            sp_enabled = bool(cfg_alg.get("starter_pack"))
        else:
            sp_enabled = _default_starter_pack(str(cfg_alg.get("evolution_arm") or DEFAULTS["evolution_arm"]))
        if sp_enabled:
            facts.append("codeact=ctx.solutions(), ctx.diff_solutions(a,b), ctx.extract_symbol(ref,name), ctx.run_bench(...), ctx.profile(...), ctx.log_experiment(...), ctx.cache_put/get/list(...), ctx.task_state(), ctx.proposals(), ctx.note_need(summary, scope='engineering')")
        else:
            facts.append("codeact=ctx.state(), ctx.official_ledger(), ctx.local_ledger(), ctx.run_health(), ctx.solutions(), ctx.read_solution(), ctx.cache_put/get/list(...)")
        eval_summary = self._compact_eval_summary(history_row)
        ledger_lines = self._format_official_ledger(history_rows, limit=3)
        parts = [
            QUERY_MARKER,
            task_text.strip(),
            f"Staged public files in ./task_files/: {staged_desc}",
            "Facts: " + " | ".join(facts),
        ]
        if last_overwritten_draft:
            parts.append(f"Previous draft preserved at {last_overwritten_draft}.")
        if isinstance(parent, dict) and parent.get("applied") == "clean_slate":
            parts.append(f"Workspace target has been reset to an interface-only clean_slate stub; ./.archive/best{Path(target_name).suffix} remains safely archived.")
        if ledger_lines:
            parts.append("Recent official ledger:\n" + "\n".join(ledger_lines))
        if eval_summary is not None:
            compact_prev: dict[str, Any] = {
                k: eval_summary[k]
                for k in ("iteration", "valid", "decision", "score", "relative_score")
                if k in eval_summary and eval_summary[k] is not None
            }
            metrics = eval_summary.get("metrics") if isinstance(eval_summary.get("metrics"), dict) else {}
            if "elapsed_s" in metrics and metrics["elapsed_s"] is not None:
                compact_prev["elapsed_s"] = metrics["elapsed_s"]
            diag = str(eval_summary.get("validation_diagnostic") or "").strip()
            if diag:
                compact_prev["diagnostic"] = diag[:200]
            load = eval_summary.get("eval_host_load")
            if isinstance(load, dict) and any(load.get(k) is not None for k in ("load_1m_before", "load_1m_after")):
                compact_prev["host_load"] = [load.get("load_1m_before"), load.get("load_1m_after")]
            pb = eval_summary.get("public_breakdown")
            if isinstance(pb, dict) and pb:
                pb_compact: dict[str, Any] = {}
                pb_chars = 0
                for k, v in pb.items():
                    piece = json.dumps({str(k): v}, ensure_ascii=False, default=str)
                    if pb_compact and pb_chars + len(piece) > 550:
                        pb_compact["truncated"] = True
                        break
                    pb_compact[str(k)] = v
                    pb_chars += len(piece)
                compact_prev["public_breakdown"] = pb_compact
            parts.append("Previous official evaluation: " + json.dumps(compact_prev, ensure_ascii=False, default=str)[:1050])
        codeact_hint = (
            "CodeAct state: `import harness_ctx as ctx` (raw ledger/storage: `ctx.state()`, `ctx.official_ledger()`, `ctx.local_ledger()`, `ctx.log_experiment(...)`, `ctx.solutions()`, `ctx.run_bench(...)`, `ctx.task_state()`, `ctx.proposals(active_only=True)`, `ctx.cache_put/get(...)`); call `ctx.note_need(summary, scope='engineering')` to record an unmet need. "
            if sp_enabled else
            "CodeAct state: `import harness_ctx as ctx` (raw objective data/storage primitives: `ctx.state()`, `ctx.official_ledger()`, `ctx.local_ledger()`, `ctx.run_health()`, `ctx.solutions()`, `ctx.read_solution()`, `ctx.cache_put/get/list(...)`). "
        )
        parts.append(
            f"Target: {target_name} | ./task_files/: {staged_desc} | Best: ./.archive/best{Path(target_name).suffix}. {access_line}\n"
            f"{codeact_hint}"
            "Env: FRONTIER_TARGET_FILE, FRONTIER_TARGET_SHA, FRONTIER_EVAL_PYTHON, FRONTIER_STATE_FILE (`json.load` for full history/metrics), FRONTIER_LAST_EVAL_JSON (`json.loads` for latest official evaluation metrics). "
            f"{batch_hint} call submit_candidate once before budget runs out."
        )
        return "\n\n".join(parts)

    # -- config consumed by pi_extension.ts ---------------------------------
    def _write_config(self, config_path: Path, *, state_dir: Path, workspace: Path, task_files: Path,
                      archive_dir: Path, harness_tools: Path, output: Path, target_name: str,
                      task_text: str, tracker: Any, parent: dict[str, Any],
                      history_row: dict[str, Any] | None, options: dict[str, Any],
                      history_rows: list[dict[str, Any]] | None = None,
                      iteration: int = 0, iterations: int = 1,
                      staged_files: list[str] | None = None,
                      codemode_active: bool | None = None,
                      remaining_model_calls: int | None = None,
                      remaining_wall_s: float | None = None,
                      last_overwritten_draft: str | None = None,
                      cpu_quota: int | None = None,
                      blas_threads: int | None = None,
                      run_scope: str | None = None) -> dict[str, str]:
        status = tracker.status()
        feedback = dict(tracker.best_metrics or {})
        if history_row:
            for key in ("relative_score", "score", "valid", "validation_diagnostic", "sha256", "decision"):
                if key in history_row:
                    feedback[key] = history_row[key]
        arm = str(options["evolution_arm"])
        if arm not in EVOLUTION_ARMS:
            raise ValueError(f"unknown evolution_arm: {arm}")
        raw_carriers = self.cfg.algorithm.get("allowed_carriers")
        allowed_carriers = list(raw_carriers) if isinstance(raw_carriers, list) else None
        staged = list(staged_files) if staged_files is not None else self._list_staged_files(task_files)
        state_file = workspace / ".frontier_state.json"
        self._write_state_snapshot(
            state_file, workspace=workspace, target_name=target_name, archive_dir=archive_dir,
            staged_files=staged, tracker=tracker, parent=parent, history_row=history_row,
            history_rows=history_rows, iteration=iteration, iterations=iterations,
            remaining_model_calls=remaining_model_calls, remaining_wall_s=remaining_wall_s,
            last_overwritten_draft=last_overwritten_draft,
        )
        runtime_env = self._build_runtime_env(
            workspace=workspace, target_name=target_name, task_files=task_files,
            archive_dir=archive_dir, state_file=state_file, staged_files=staged,
            tracker=tracker, history_row=history_row, iteration=iteration,
            cpu_quota=cpu_quota, blas_threads=blas_threads, run_scope=run_scope,
        )
        configured_wall = self.cfg.algorithm.get("max_wall_seconds", DEFAULTS["max_wall_seconds"])
        max_wall_s = float(configured_wall) if configured_wall is not None and math.isfinite(float(configured_wall)) else None
        max_model_calls_cfg = int(self.cfg.algorithm.get("max_model_calls", 500))
        raw_bash_timeout = options.get("bash_timeout_seconds")
        bash_timeout_s = float(raw_bash_timeout) if isinstance(raw_bash_timeout, (int, float)) and not isinstance(raw_bash_timeout, bool) and raw_bash_timeout > 0 else None
        raw_max_bash_timeout = options.get("max_bash_timeout_seconds")
        max_bash_timeout_s = float(raw_max_bash_timeout) if isinstance(raw_max_bash_timeout, (int, float)) and not isinstance(raw_max_bash_timeout, bool) and raw_max_bash_timeout > 0 else None
        payload = {
            "root": str(state_dir),
            "workspace_root": str(workspace),
            "task_files": str(task_files),
            "archive": str(archive_dir),
            "harness_tools": str(harness_tools),
            "state_file": str(state_file),
            "runtime_env": runtime_env,
            "output_dir": str(output),
            "target_name": target_name,
            "task_prompt": task_text[:4000],
            "candidate_ids": sorted({str(entry.get("sha256")) for entry in (history_rows or [])
                                      if entry and entry.get("sha256")})[:32],
            "max_turns_per_iteration": int(options["max_turns_per_iteration"]),
            "max_identical_tool_repeats": int(options["max_identical_tool_repeats"]),
            "max_wall_seconds": max_wall_s,
            "max_model_calls": max_model_calls_cfg,
            "max_consecutive_provider_errors": int(options["max_consecutive_provider_errors"]),
            "bash_timeout_seconds": bash_timeout_s,
            "max_bash_timeout_seconds": max_bash_timeout_s,
            "enable_async_jobs": bool(options.get("enable_async_jobs", True)),
            "job_execution_facts": (arm == "pure_meta" if options.get("job_execution_facts") is None else bool(options["job_execution_facts"])),
            "historical_trace_replay": (arm == "pure_meta" if options.get("historical_trace_replay") is None else bool(options["historical_trace_replay"])),
            "max_concurrent_jobs": int(options.get("max_concurrent_jobs", 2)),
            "max_job_wall_seconds": int(options.get("max_job_wall_seconds", 600)),
            "max_job_wait_seconds": int(options.get("max_job_wait_seconds", 60)),
            "block_long_sleep_seconds": int(options.get("block_long_sleep_seconds", 60)),
            "remaining_wall_s": float(remaining_wall_s) if remaining_wall_s is not None and math.isfinite(remaining_wall_s) else None,
            "remaining_model_calls": int(remaining_model_calls) if remaining_model_calls is not None else None,
            "evolution_arm": arm,
            "review_mode": "dual_track" if str(options.get("review_mode") or "unified") == "dual_track" else "unified",
            "allowed_evolution_layers": EVOLUTION_ARMS[arm],
            **({"allowed_carriers": allowed_carriers} if allowed_carriers is not None else {}),
            **({"allow_component_publication": False} if arm in {"static_matched", "pure_reason"} else {}),
            **({"auto_bind": bool(options["auto_bind"])} if options.get("auto_bind") is not None else ({"auto_bind": False} if arm in {"fixed", "pure_reason", "static_matched", "no_auto_binding"} else {})),
            **({"continuity_mode": "rolling_summary"} if arm == "rolling_summary" else {}),
            "continuity_max_chars": int(options.get("continuity_max_chars") or 8192),
            **({"consistency_mode": str(options["consistency_mode"])} if options.get("consistency_mode") else ({"consistency_mode": "legacy_unverified"} if arm == "no_consistency" else {})),
            **({"evolution_policy_mode": str(options["evolution_policy_mode"])} if options.get("evolution_policy_mode") else ({"evolution_policy_mode": "none"} if arm in {"unified_no_policy", "pure_meta", "pure_reason", "static_matched", "fixed"} else {})),
            "starter_pack": _default_starter_pack(arm) if options.get("starter_pack") is None else bool(options.get("starter_pack")),
            **({"policy_eta": float(options["policy_eta"])} if options.get("policy_eta") is not None else ({"policy_eta": 0.0} if arm == "mwle_frozen" else {})),
            "enforce_escalation_guard": bool(options.get("enforce_escalation_guard", False)),
            **({"fail_fast_on_error": bool(options["fail_fast_on_error"])} if options.get("fail_fast_on_error") is not None else {}),
            "token_lambda": float(options.get("token_lambda") or 0.0),
            **({"token_budget": int(options["token_budget"])} if options.get("token_budget") is not None else {}),
            "max_units": int(iterations),
            **({"periodic_every_n": int(options["periodic_every_n"])} if options.get("periodic_every_n") is not None else ({"periodic_every_n": 4} if arm == "periodic_adaptation" else {})),
            **({"max_adapt_reviews": int(options["max_adapt_reviews"])} if options.get("max_adapt_reviews") is not None else {}),
            "seed_method_skill": bool(self.cfg.algorithm.get("seed_method_skill")) if self.cfg.algorithm.get("seed_method_skill") is not None else ((_default_starter_pack(arm) if options.get("starter_pack") is None else bool(options.get("starter_pack"))) and arm not in {"fixed", "pure_reason", "l1_l3"}),
            "reasoning_projection": bool(self.cfg.algorithm.get("reasoning_projection", False)),
            "enforce_usage_for_revise": str(self.cfg.algorithm.get("enforce_usage_for_revise", "off")),
            "allow_agent_stop": bool(options["allow_agent_stop"]),
            "no_progress_stop_rounds": int(options["no_progress_stop_rounds"]),
            "evaluated_hashes": dict(tracker.evaluated_artifact_hashes()),
            "retested_hashes": list(tracker.retest_budget_summary().get("retested_artifact_hashes", [])),
            "llm_api_base": str(getattr(getattr(self, "cfg", None), "llm", None).api_base if getattr(self, "cfg", None) is not None and getattr(getattr(self, "cfg", None), "llm", None) is not None else "http://127.0.0.1:0"),
            "llm_api_key": "local-proxy",
            "llm_model": str(getattr(getattr(self, "cfg", None), "llm", None).model if getattr(self, "cfg", None) is not None and getattr(getattr(self, "cfg", None), "llm", None) is not None else "mock-model"),
            "export_tools_dir": str(harness_tools),
            "advisory_trials": bool(options["advisory_trials"]),
            "trial_window": int(options["trial_window"]),
            "enable_python_tool": bool(options["enable_python_tool"]),
            "enable_codemode": bool(options["enable_codemode"]) if codemode_active is None else bool(codemode_active),
            "enable_consult": True,
            "public_metrics": dict(tracker.best_metrics or {}),
            "evaluated_history": "",
            "feedback": feedback,
            "latest_failure": {"diagnostic": str(feedback.get("validation_diagnostic", "")),
                               "parent": parent.get("parent") if isinstance(parent, dict) else None,
                               "no_progress_streak": status.get("no_progress_streak", 0)},
        }
        config_path.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
        return runtime_env

    # -- evaluation ---------------------------------------------------------
    @staticmethod
    def _extract_evaluation_diagnostic(raw: Any, metrics: dict[str, Any], valid: bool) -> str:
        clean = lambda s: "".join(ch for ch in s if ord(ch) >= 32 or ch in "\n\t")
        metric_diag = metrics.get("validation_diagnostic") or metrics.get("diagnostic")
        if isinstance(metric_diag, str) and metric_diag.strip():
            return clean(metric_diag.strip())[:3000]
        artifacts = getattr(raw, "artifacts", None)
        if isinstance(artifacts, dict):
            primary = str(
                artifacts.get("error_message")
                or artifacts.get("failure_summary")
                or artifacts.get("error")
                or ""
            ).strip()[:600]
            detail = ""
            for key in ("user_artifact::validate_detail", "validate_detail", "traceback", "stderr", "baseline_stderr"):
                val = artifacts.get(key)
                if isinstance(val, str) and val.strip():
                    detail = val.strip()
                    break
            if not detail and not valid:
                for key in ("stdout", "baseline_stdout"):
                    val = artifacts.get(key)
                    if isinstance(val, str) and val.strip():
                        detail = val.strip()[-1500:]
                        break
            combined = f"{primary}\n{detail}".strip() if (primary and detail) else (primary or detail)
            if combined:
                return clean(combined)[:3000]
        if not valid:
            parts: list[str] = []
            for key in ("baseline_failures", "benchmark_returncode", "timeout", "runtime_s", "timeout_budget_s"):
                val = metrics.get(key)
                if isinstance(val, (int, float)) and not isinstance(val, bool) and math.isfinite(val):
                    rendered = str(int(val)) if float(val).is_integer() else f"{float(val):.2f}"
                    parts.append(f"{key}={rendered}")
            if parts:
                return f"invalid ({', '.join(parts)})"
        return ""

    def _evaluate(self, task: Task, candidate: Path) -> dict[str, Any]:
        started = time.monotonic()
        host_before = _sample_host_load()
        try:
            raw = task.evaluate_program(candidate)
            metrics = _metrics(raw)
        except Exception as error:  # noqa: BLE001 - an evaluator failure is an infra fault
            return {"valid": False, "score": None, "baseline": None,
                    "evaluation_source": "infra_fault", "outcome": "infra_fault",
                    "diagnostic": f"evaluator error: {error}", "metrics": {"elapsed_s": time.monotonic() - started}}
        elapsed = time.monotonic() - started
        host_after = _sample_host_load()
        eval_host_load = {
            "load_1m_before": host_before.get("load_1m"),
            "load_1m_after": host_after.get("load_1m"),
            "host_cpus": host_after.get("host_cpus", host_before.get("host_cpus")),
        }
        score = metrics.get("combined_score", metrics.get("score", metrics.get("relative_score")))
        valid = bool(metrics.get("valid", score is not None)) and score is not None
        diagnostic = self._extract_evaluation_diagnostic(raw, metrics, valid)
        eval_timeout = self._eval_timeout_seconds()
        is_timeout = (not valid) and bool(
            (eval_timeout is not None and eval_timeout > 0 and elapsed >= float(eval_timeout) * 0.95)
            or ("timeout" in diagnostic.lower() or "timed out" in diagnostic.lower())
        )
        failure_kind = None if valid else ("timeout" if is_timeout else "evaluator_error")
        result: dict[str, Any] = {"valid": valid,
                "score": score, "baseline": metrics.get("baseline_score", metrics.get("baseline")),
                "evaluation_source": "frontier_evaluator",
                "outcome": None if valid else "evaluator",
                "decision": "evaluated" if valid else "invalid_candidate",
                **({"failure_kind": failure_kind, "timed_out": is_timeout} if failure_kind is not None else {}),
                "diagnostic": diagnostic,
                "metrics": {**metrics, "elapsed_s": elapsed, **({"failure_kind": failure_kind, "timed_out": is_timeout} if failure_kind is not None else {})},
                "eval_host_load": eval_host_load,
                "noise": bool(metrics.get("noise", False)), "saturation": bool(metrics.get("saturation", False))}
        breakdown = _extract_public_breakdown(raw, metrics)
        if breakdown is not None:
            result["public_breakdown"] = breakdown
        return result

    def _receipt_for(self, entry: dict[str, Any], sha256: str, iteration: int | None = None,
                     *, no_progress_streak: int | None = None) -> dict[str, Any]:
        valid = bool(entry.get("valid"))
        decision = str(entry.get("decision") or "")
        improved = bool(entry.get("improved")) or decision in ("accepted", "confirmed")
        score = entry.get("relative_score", entry.get("score"))
        diagnostic = str(entry.get("validation_diagnostic") or entry.get("diagnostic") or "")[:1500]
        if valid and score is not None:
            summary = f"valid candidate: relative_score={score} ({decision or 'evaluated'})"
            if diagnostic:
                summary += f"; diagnostic={diagnostic[:300]}"
        elif valid:
            summary = f"valid candidate without a numeric score ({decision or 'evaluated'})"
        else:
            summary = f"invalid candidate ({decision or 'validation'}): {diagnostic[:300] or 'no diagnostic'}"
        elapsed = float(((entry.get("metrics") or {}).get("elapsed_s")) or 0.0)
        infra_error = entry.get("evaluation_source") == "infra_fault" or decision == "infra_fault"
        # The iteration travels at the top level so the Pi adapter can correlate
        # this receipt with the input of the same unit (unitId = iteration).
        receipt: dict[str, Any] = {"status": "executed" if valid else "rejected", "score": score,
                "improved": bool(improved and valid), "valid": valid, "decision": decision,
                "sha256": sha256, "summary": summary, "diagnostic": diagnostic,
                "elapsed_ms": round(elapsed * 1000.0, 1), "metrics": dict(entry.get("metrics") or {}),
                "episode_complete": True, "run_complete": False, "final": False,
                "submitted": True, "evaluated": not infra_error}
        if infra_error:
            receipt["infra_error"] = True
        if isinstance(entry.get("noise"), bool):
            receipt["noise"] = entry["noise"]
        if no_progress_streak is not None:
            receipt["no_progress_streak"] = int(no_progress_streak)
        if iteration is not None:
            receipt["iteration"] = iteration
        for extra_key in ("code_bytes", "diff_added", "diff_removed", "failure_kind", "timed_out", "public_breakdown"):
            val = entry.get(extra_key)
            if val is None and extra_key in ("failure_kind", "timed_out"):
                val = (entry.get("metrics") or {}).get(extra_key)
            if val is not None:
                receipt[extra_key] = val
        if valid and isinstance(score, (int, float)) and not isinstance(score, bool):
            parent_score = entry.get("parent_score")
            if isinstance(parent_score, (int, float)) and not isinstance(parent_score, bool):
                receipt["delta_vs_parent"] = round(float(score) - float(parent_score), 6)
        return receipt

    # -- wiring helpers -----------------------------------------------------
    def _ensure_relative_package(self) -> None:
        """Register this module package for ``from .x import ...`` under a
        top-level entrypoint, where ``__package__`` is empty."""
        import sys
        module = sys.modules.get(__name__)
        pkg = getattr(module, "__package__", "") or ""
        if pkg:
            return
        pkg = getattr(module, "_HARNESS_PACKAGE", "frontier_engineering")
        if module is not None:
            try:
                module.__package__ = pkg
            except Exception:  # noqa: BLE001 - synthetic stubs may reject assignment
                pass

    # -- main loop ----------------------------------------------------------
    def _run_sync(self, task: Task) -> None:
        self._ensure_relative_package()
        from .eval_state import (FrontierEvalTracker, StreamingBudgetProxy, backup_workspace_draft,
                                 build_clean_slate_stub, extract_task_bundle, mirror_archive, stage_workspace,
                                 sync_parent_to_workspace, write_best_anchor)
        from .pi_launcher import (_configured_thinking, build_isolated_command, cleanup_descendant_processes,
                                  pi_base_command, resolve_pi_cli)

        output = Path(self.output_dir)
        output.mkdir(parents=True, exist_ok=True)
        state_dir = self._state_dir()
        candidates_dir = output / "candidates"
        workspace = output / "workspace"
        task_files = workspace / "task_files"
        archive_dir = workspace / ".archive"
        harness_tools = workspace / ".harness_tools"
        agent_dir = state_dir / ".pi-agent"
        for directory in (candidates_dir, state_dir / "components", task_files, archive_dir, harness_tools, agent_dir, workspace / "work"):
            directory.mkdir(parents=True, exist_ok=True)
        config_path = state_dir / "frontier-pi-config.json"
        for stale in (config_path, state_dir / "public-events.jsonl", state_dir / "adapt-ack.json"):
            if stale.exists():
                stale.unlink()

        initial = Path(task.initial_program_path()).resolve()
        target_name = initial.name
        workspace_target = workspace / target_name
        if not workspace_target.exists():
            workspace_target.write_text(initial.read_text(encoding="utf-8"), encoding="utf-8")
        task_text = ""
        bundle_benchmark_dir: Path | None = None
        try:
            bundle = extract_task_bundle(self.cfg, Path(self.repo_root), workspace_target_name=target_name)
            bundle_benchmark_dir = getattr(bundle, "benchmark_dir", None)
            stage_workspace(bundle, workspace, target_name=target_name)
            task_text = bundle.task_doc_bytes.decode("utf-8", "replace")
            if getattr(bundle, "constraints_text", ""):
                task_text += "\n\n" + bundle.constraints_text
        except Exception as error:  # noqa: BLE001 - retain the initial-program fallback
            task_text = "Public task bundle could not be staged for this run. Use the initial program and the files available in the workspace."
            print(f"Frontier public task staging failed ({type(error).__name__}): {error}", file=sys.stderr)
        initial_copy = candidates_dir / f"candidate_{0:03d}{initial.suffix}"
        initial_copy.write_text(workspace_target.read_text(encoding="utf-8"), encoding="utf-8")

        options = {key: self._option(key) for key in DEFAULTS}
        if str(options["evolution_arm"]) == "pure_meta":
            if "starter_pack" not in self.cfg.algorithm:
                options["starter_pack"] = False
            if "max_keep_draft_without_improvement" not in self.cfg.algorithm:
                options["max_keep_draft_without_improvement"] = 0
        if options["starter_pack"] is None:
            options["starter_pack"] = _default_starter_pack(str(options["evolution_arm"]))
        iterations = max(1, int(self.cfg.algorithm.get("iterations") or 3))
        configured_wall = self.cfg.algorithm.get("max_wall_seconds", DEFAULTS["max_wall_seconds"])
        wall_limit = math.inf if configured_wall is None else float(configured_wall)
        call_limit = int(self.cfg.algorithm.get("max_model_calls", 500))
        effective_call_limit = call_limit if call_limit > 0 else math.inf
        model = str(self.cfg.llm.model)
        selection = "best"

        tracker = FrontierEvalTracker(
            output, repo_root=Path(self.repo_root), target_score=self.cfg.algorithm.get("target_score"),
            paired_evaluation=bool(self.cfg.algorithm.get("paired_evaluation", True)),
            best_confirmation_evaluations=int(options["best_confirmation_evaluations"]),
            max_artifact_retests=int(options["max_artifact_retests"]),
            max_retests_per_artifact=int(options["max_retests_per_artifact"]),
            max_consecutive_duplicates=int(options["max_consecutive_duplicates"]),
            plateau_switch_after=int(options["plateau_switch_after"]),
            max_keep_draft_without_improvement=int(options["max_keep_draft_without_improvement"]),
            no_progress_stop_rounds=int(options["no_progress_stop_rounds"]),
            initial_artifact=initial_copy, model=model,
            evolution_arm=str(options["evolution_arm"]), iterations=iterations,
            run_meta={"frontier_pi": True, "max_turns_per_iteration": int(options["max_turns_per_iteration"]),
                      "enable_python_tool": bool(options["enable_python_tool"]),
                      "enable_codemode": bool(options["enable_codemode"]),
                      "review_mode": "dual_track" if str(options.get("review_mode") or "unified") == "dual_track" else "unified",
                      "advisory_trials": bool(options["advisory_trials"]),
                      "trial_window": int(options["trial_window"]), "target": target_name,
                      "lock_reasoning_effort": bool(options["lock_reasoning_effort"]),
                      "periodic_every_n": options["periodic_every_n"],
                      "max_adapt_reviews": options["max_adapt_reviews"],
                      "continuity_max_chars": options["continuity_max_chars"],
                      "evolution_policy_mode": options["evolution_policy_mode"],
                      "policy_eta": float(options["policy_eta"]) if options.get("policy_eta") is not None else (0.0 if str(options["evolution_arm"]) == "mwle_frozen" else None),
                      "enforce_escalation_guard": bool(options["enforce_escalation_guard"]),
                      "fail_fast_on_error": options["fail_fast_on_error"],
                      "token_lambda": float(options["token_lambda"] or 0.0),
                      "token_budget": options["token_budget"],
                      "consistency_mode": options["consistency_mode"]})
        # Enabling. L5 primitives: keep ./.archive/best<ext> in sync with every committed best
        # (fresh, not restricted to mirror_archive's final snapshot).
        tracker.archive_dir = archive_dir
        tracker.target_name = target_name

        run_scope = f"frontier-{os.getpid()}-{uuid.uuid4().hex[:12]}"
        cpu_quota, blas_threads = _resolve_resource_quota(options)
        tracker.run_meta.update({
            "run_scope": run_scope,
            "cpu_quota": cpu_quota,
            "blas_threads": blas_threads,
        })
        raw_llm_timeout = None
        llm_cfg = getattr(self.cfg, "llm", None)
        if llm_cfg is not None:
            raw_llm_timeout = llm_cfg.get("timeout") if hasattr(llm_cfg, "get") else getattr(llm_cfg, "timeout", None)
        if isinstance(raw_llm_timeout, (int, float)) and not isinstance(raw_llm_timeout, bool) and math.isfinite(float(raw_llm_timeout)) and float(raw_llm_timeout) > 0:
            llm_timeout = float(raw_llm_timeout)
        else:
            llm_timeout = float(options["llm_timeout_seconds"])

        started = time.monotonic()
        proxy = StreamingBudgetProxy(
            upstream_base=str(self.cfg.llm.api_base), api_key=str(self.cfg.llm.api_key),
            max_model_calls=call_limit,
            max_upstream_attempts=call_limit,
            deadline=(started + wall_limit) if math.isfinite(wall_limit) else None,
            timeout=llm_timeout,
            max_retries=int(options["proxy_max_retries"]),
            circuit_breaker_threshold=int(options["proxy_circuit_breaker_threshold"]))
        proxy.start()
        kernel: Any = None
        isolated: Any = None
        restart_count = 0
        try:
            (agent_dir / "models.json").write_text(json.dumps({"providers": {PROVIDER: {
                "baseUrl": proxy.url, "api": "openai-completions", "apiKey": "local-proxy",
                "models": [{"id": model, "name": model, "reasoning": True, "contextWindow": 128000,
                            "maxTokens": _resolve_model_max_tokens(self.cfg)}]}}}), encoding="utf-8")
            configured_thinking = _configured_thinking(self.cfg, None)
            tracker.run_meta["thinking"] = configured_thinking
            (agent_dir / "settings.json").write_text(json.dumps({"compaction": {"enabled": False}}),
                                                      encoding="utf-8")

            from .pi_launcher import CODEMODE_VERSION

            cli = resolve_pi_cli(
                self.cfg, Path(self.repo_root), prefer_codemode=bool(options["enable_codemode"]),
            )
            codemode_active = bool(options["enable_codemode"]) and cli.at_least(CODEMODE_VERSION)
            staged_files = self._list_staged_files(task_files)
            latest_runtime_env: dict[str, str] = {}

            def config_args(parent: dict[str, Any], history_row: dict[str, Any] | None,
                            *, rows: list[dict[str, Any]] | None = None, iteration: int = 0,
                            last_overwritten_draft: str | None = None) -> None:
                nonlocal latest_runtime_env
                latest_runtime_env = self._write_config(
                    config_path, state_dir=state_dir, workspace=workspace, task_files=task_files,
                    archive_dir=archive_dir, harness_tools=harness_tools, output=output,
                    target_name=target_name, task_text=task_text, tracker=tracker, parent=parent,
                    history_row=history_row, options=options, history_rows=rows,
                    iteration=iteration, iterations=iterations, staged_files=staged_files,
                    codemode_active=codemode_active,
                    remaining_model_calls=(max(0, call_limit - int(getattr(proxy, "upstream_attempts", getattr(proxy, "calls", 0)))) if call_limit > 0 else None),
                    remaining_wall_s=(max(0.0, wall_limit - (time.monotonic() - started))
                                      if math.isfinite(wall_limit) else None),
                    last_overwritten_draft=last_overwritten_draft,
                    cpu_quota=cpu_quota,
                    blas_threads=blas_threads,
                    run_scope=run_scope,
                )

            def refresh_snapshot() -> None:
                # Refresh FRONTIER_STATE_FILE before the ADAPT pass so reviewBrief sees the
                # settled unit that triggered it (the per-iteration write happens before the unit).
                config_args(parent, self._last_eval_row(history_rows), rows=history_rows, iteration=iteration)

            def complete_adapt(sync_out: dict[str, Any]) -> None:
                refresh_snapshot()
                apply_controls(self._complete_adapt(
                    kernel, sync_out, iteration,
                    wait_budget=_remaining_turn_budget(wall_limit, started),
                ))

            def launch() -> Any:
                nonlocal kernel, isolated
                if isolated is None:
                    base = pi_base_command(cli, state_dir=state_dir, extension_path=EXTENSION_PATH,
                                           provider=PROVIDER, model=model, cfg=self.cfg,
                                           enable_codemode=codemode_active)
                    masked_paths = _sensitive_bwrap_mask_paths(
                        self.repo_root,
                        benchmark_dir=bundle_benchmark_dir,
                        candidates_dir=candidates_dir,
                        env_frontier_root=os.environ.get("FRONTIER_ENGINEERING_ROOT"),
                    )
                    isolated = build_isolated_command(
                        base, cli_info=cli, repo_root=Path(self.repo_root), workspace_dir=workspace,
                        state_dir=state_dir, agent_dir=agent_dir, config_path=config_path,
                        task_files_dir=task_files, archive_dir=archive_dir, harness_tools_dir=harness_tools,
                        isolation_mode=str(options["isolation_mode"]),
                        extra_rw_binds=[state_dir],
                        masked_paths=masked_paths,
                        extra_env=latest_runtime_env)
                    metadata = getattr(isolated, "metadata", {}) or {}
                    tracker.run_meta.update({"proxy_port": proxy.url,
                                             "pi_version": metadata.get("pi_version"),
                                             "codemode_active": codemode_active,
                                             "isolation_mode_requested": metadata.get("isolation_mode_requested"),
                                             "isolation_mode_effective": metadata.get("isolation_mode_effective")})
                kernel = _make_kernel_class()(isolated.argv)
                kernel.isolated_command = isolated
                kernel.start()
                return kernel

            def sync_run_meta() -> None:
                tracker.run_meta["scripted_tool_calls"] = {"scheduler": True, "has_early_stop": True}

            config_args(tracker.plan_parent(0, selection=selection), None, iteration=0)
            launch()

            # Iteration 0: official baseline of the initial copy.
            root_text = initial_copy.read_text(encoding="utf-8")
            root_sha = _sha256_text(root_text)
            root_struct = _structure_snapshot(root_text, suffix=initial.suffix)
            root_record = {"sha256": root_sha, "candidate_path": str(initial_copy),
                           "candidate": str(initial_copy),
                           "structure": root_struct,
                           "structure_delta": _structure_delta(None, root_struct, None, None),
                           "archive_file": _archive_relative(f"initial{initial.suffix}")}
            tracker.note_submission(root_record)
            baseline_row = tracker.record_evaluation(root_record, self._evaluate(task, initial_copy))
            baseline_row["code_bytes"] = len(root_text.encode("utf-8"))
            baseline_row["structure"] = root_struct
            baseline_row["structure_delta"] = root_record["structure_delta"]
            baseline_row["archive_file"] = root_record["archive_file"]
            history_rows: list[dict[str, Any]] = [baseline_row]
            self._adapt_history_rows = history_rows
            self._adapt_tracker = tracker
            model_calls_before = int(getattr(proxy, "calls", 0))
            upstream_errors_before = int(getattr(proxy, "upstream_errors", 0))
            usage_before = len(getattr(proxy, "usage", []))
            sequence = 0
            pending_receipt: dict[str, Any] | None = None

            def sync_proxy_accounting() -> None:
                nonlocal model_calls_before, upstream_errors_before, usage_before
                calls_now = int(getattr(proxy, "calls", 0))
                errors_now = int(getattr(proxy, "upstream_errors", 0))
                calls_delta = max(0, calls_now - model_calls_before)
                failed_delta = max(0, errors_now - upstream_errors_before)
                proxy_usages = list(getattr(proxy, "usage", []))
                new_usages = proxy_usages[usage_before:]
                usage_before = len(proxy_usages)
                telemetry_fn = getattr(proxy, "telemetry_summary", None)
                if callable(telemetry_fn):
                    tracker.run_meta["proxy_telemetry"] = telemetry_fn()
                if calls_delta > 0 or new_usages or failed_delta > 0:
                    if new_usages:
                        for idx_u, u_item in enumerate(new_usages):
                            tracker.record_model_usage(
                                calls=calls_delta if idx_u == 0 else 0,
                                usage=u_item if isinstance(u_item, dict) else None,
                                failed=failed_delta if idx_u == 0 else 0,
                            )
                    else:
                        tracker.record_model_usage(calls=calls_delta, failed=failed_delta)
                    model_calls_before = calls_now
                    upstream_errors_before = errors_now
                    if callable(getattr(tracker, "_write_result", None)):
                        tracker._write_result()
                    if callable(getattr(tracker, "_write_run_meta", None)):
                        tracker._write_run_meta()

            parent_control_explicit = False

            def apply_controls(sync_out: dict[str, Any]) -> None:
                nonlocal selection, parent_control_explicit
                if not isinstance(sync_out, dict) or not isinstance(sync_out.get("controls"), dict):
                    return
                controls = sync_out["controls"]
                raw_sel = controls.get("parentSelection")
                if isinstance(raw_sel, str) and raw_sel.strip():
                    selection = raw_sel.strip()
                    parent_control_explicit = True
                else:
                    selection = "best"
                    parent_control_explicit = False

            def select_parent_for_control(iteration_idx: int) -> dict[str, Any]:
                plateau_active = tracker.is_plateau_active()
                if iteration_idx > 1 and selection == "root":
                    result: dict[str, Any] = {
                        "parent": None, "reason": "root", "applied": "root",
                        "candidate": None, "score": None,
                        "no_progress_streak": tracker.no_progress_streak, "requested": "root",
                        "plateau_active": plateau_active,
                    }
                    if plateau_active:
                        result["plateau_suppressed_by"] = "root"
                    return result
                if iteration_idx > 1 and selection == "clean_slate":
                    result = {
                        "parent": "clean_slate", "reason": "clean_slate", "applied": "clean_slate",
                        "candidate": "clean_slate", "score": None,
                        "no_progress_streak": tracker.no_progress_streak, "requested": "clean_slate",
                        "plateau_active": plateau_active,
                    }
                    if plateau_active:
                        result["plateau_suppressed_by"] = "clean_slate"
                    return result
                if iteration_idx > 1 and selection not in ("best", "diverse", "root", "keep_draft", "latest", "clean_slate"):
                    matched_sha: str | None = None
                    if selection in tracker.artifact_records:
                        matched_sha = selection
                    elif len(selection) >= 7:
                        hits = [sha for sha in tracker.artifact_records if sha.startswith(selection)]
                        if len(hits) == 1:
                            matched_sha = hits[0]
                    if matched_sha is not None:
                        record = tracker.artifact_records.get(matched_sha) or {}
                        result = {
                            "parent": matched_sha, "reason": "selected", "applied": "archive",
                            "candidate": record.get("candidate") or matched_sha,
                            "score": record.get("score"),
                            "no_progress_streak": tracker.no_progress_streak,
                            "requested": selection,
                            "plateau_active": plateau_active,
                        }
                        if plateau_active:
                            result["plateau_suppressed_by"] = "explicit_parent"
                        return result
                return tracker.select_parent_for_submission(iteration_idx, selection=selection)

            def resolve_parent_path(parent_info: dict[str, Any]) -> Path:
                if parent_info.get("applied") == "clean_slate":
                    stub_path = candidates_dir / f"clean_slate_stub{initial.suffix}"
                    stub_path.parent.mkdir(parents=True, exist_ok=True)
                    stub_path.write_text(build_clean_slate_stub(initial_copy), encoding="utf-8")
                    return stub_path
                if parent_info.get("applied") == "root" or parent_info.get("parent") is None:
                    return initial_copy
                if selection not in ("best", "diverse", "root", "keep_draft", "latest", "clean_slate"):
                    if len(selection) >= 7:
                        hits = [sha for sha in tracker.artifact_records if sha.startswith(selection)]
                        if len(hits) == 1:
                            rec = tracker.artifact_records.get(hits[0]) or {}
                            cand = rec.get("candidate")
                            if cand and Path(str(cand)).exists():
                                return Path(str(cand))
                    for candidate_file in sorted(candidates_dir.glob(f"*{initial.suffix}")):
                        if candidate_file.stem == selection:
                            return candidate_file
                parent_ref = str(parent_info.get("parent") or "")
                record = tracker.artifact_records.get(parent_ref)
                if isinstance(record, dict) and record.get("candidate"):
                    candidate_file = Path(str(record["candidate"]))
                    if candidate_file.exists():
                        return candidate_file
                candidate_str = parent_info.get("candidate")
                if candidate_str and candidate_str != "root":
                    candidate_file = Path(str(candidate_str))
                    if candidate_file.exists():
                        return candidate_file
                best = Path(str(tracker.best_candidate)) if tracker.best_candidate else initial_copy
                return best if best.exists() else initial_copy

            def next_sequence() -> int:
                nonlocal sequence
                sequence += 1
                return sequence

            def emit_receipt(receipt: dict[str, Any], *, iteration: int | None = None) -> dict[str, Any]:
                seq = next_sequence()
                # A receipt for iteration N must land at sequence 2N so the Pi
                # adapter's unitId (derived from the top-level iteration) matches
                # the input event of the same unit.
                if iteration is not None and seq != 2 * iteration:
                    raise RuntimeError(
                        f"receipt sequence {seq} does not match iteration {iteration} (expected {2 * iteration})"
                    )
                row = {"sequence": seq, "type": "receipt", **receipt}
                self._append_public_events([row])
                return self._sync_dict(kernel, seq)

            from autoresearch_pi.pi_kernel import AgentLoopWatchdog

            watchdog = AgentLoopWatchdog(
                read_only_tools=frozenset({"read", "grep", "find", "ls", "read_component", "search_components"}),
                progress_tools=frozenset({"submit_candidate", "stop_search", "edit", "write", "bash", "python", "codemode"}),
            )

            consecutive_infra_errors = 0
            max_consec_provider_err = int(options.get("max_consecutive_provider_errors", 5) or 0)

            for iteration in range(1, iterations + 1):
                wall_remaining = wall_limit - (time.monotonic() - started)
                if math.isfinite(wall_limit) and wall_limit > 120.0 and wall_remaining <= WALL_SETTLE_GRACE_S:
                    tracker.finish("wall_time_exhausted", "reserved settle grace window", completed=True)
                    break
                if wall_remaining <= 0 or int(getattr(proxy, "upstream_attempts", getattr(proxy, "calls", 0))) >= effective_call_limit:
                    break
                if tracker.stop_reason:
                    break
                parent = select_parent_for_control(iteration)
                parent_path = resolve_parent_path(parent)
                keep_draft = parent.get("applied") in ("keep_draft", "latest")
                last_overwritten_draft: str | None = None
                if not keep_draft and parent_path.exists():
                    # Preserve an unfinished workspace draft before a parent switch overwrites it.
                    try:
                        if workspace_target.exists() and workspace_target.read_bytes() != parent_path.read_bytes():
                            backed_up = backup_workspace_draft(workspace_target, archive_dir, iteration)
                            if backed_up is not None:
                                last_overwritten_draft = f"./.archive/{backed_up.name}"
                    except OSError:
                        pass
                    sync_parent_to_workspace(parent_path, workspace_target)
                if iteration == 1 and not (archive_dir / ("best" + initial.suffix)).exists():
                    # Before the first commit the best verified candidate is the initial copy.
                    try:
                        write_best_anchor(archive_dir, target_name, initial_copy)
                    except OSError:
                        pass
                sync_run_meta()
                config_args(
                    parent, self._last_eval_row(history_rows), rows=history_rows,
                    iteration=iteration, last_overwritten_draft=last_overwritten_draft,
                )

                # Sequence 2k-1: task input.
                input_seq = next_sequence()
                input_event: dict[str, Any] = {
                    "sequence": input_seq, "type": "input",
                    "task": {"prompt": task_text[:2000], "iteration": iteration,
                             "facts": {"best_score": tracker.status().get("best_score"),
                                       "parent": parent.get("candidate") or parent.get("parent")}},
                }
                if parent_control_explicit:
                    applied_mode = str(parent.get("applied") or selection)
                    best_cand = tracker.best_candidate
                    chosen_cand = parent.get("candidate") or parent.get("parent")
                    parent_changed = bool(
                        applied_mode != "best"
                        or (
                            selection != "best"
                            and best_cand is not None
                            and chosen_cand is not None
                            and str(chosen_cand) != str(best_cand)
                        )
                    )
                    input_event["control_consumptions"] = [{
                        "control": "parentSelection",
                        "effective_value": applied_mode if applied_mode == selection else f"{selection}->{applied_mode}",
                        "changed": parent_changed,
                    }]
                self._append_public_events([input_event])
                sync = self._sync_dict(kernel, input_seq)
                apply_controls(sync)
                fresh = bool(sync.get("fresh")) or sync.get("error") == UNKNOWN_SEQUENCE
                if fresh:
                    # The adapter lost the session (new unit sequence unknown to it): replay the
                    # last pending receipt at this unit's even sequence so its settlement lands.
                    replay = pending_receipt
                    last_eval_row = self._last_eval_row(history_rows)
                    if replay is None and last_eval_row:
                        replay = self._receipt_for(
                            last_eval_row, "", iteration - 1,
                            no_progress_streak=tracker.no_progress_streak,
                        )
                    if replay is not None and iteration > 1:
                        replay = {**replay, "iteration": iteration}
                        sync = emit_receipt(replay, iteration=iteration)
                    pending_receipt = None
                    apply_controls(sync)
                    if sync.get("adapt_due"):
                        complete_adapt(sync)

                prompt = self._prompt_text(task_text, target_name, tracker, parent,
                                           self._last_eval_row(history_rows), iteration, iterations,
                                           staged_files=staged_files, codemode_active=codemode_active,
                                           history_rows=history_rows,
                                           last_overwritten_draft=last_overwritten_draft,
                                           starter_pack=bool(options["starter_pack"]))
                action: dict[str, Any] | None = None
                action_id: str | None = None
                early_stop: dict[str, Any] | None = None
                turn_events: list[dict[str, Any]] = []
                retry_events: list[dict[str, Any]] = []
                fallback_events: list[dict[str, Any]] = []
                try:
                    kernel.send("prompt", message=prompt, response_timeout=60.0)
                    wait_budget = _remaining_turn_budget(wall_limit, started)
                    turn_events = kernel.wait_for_agent_events(
                        timeout=wait_budget,
                        watchdog=watchdog,
                        stop_after_progress_tools={"submit_candidate", "stop_search"},
                    )
                    action, action_id, early_stop = _extract_rpc_outcome(turn_events)
                    if (
                        action is None
                        and early_stop is None
                        and int(getattr(proxy, "upstream_attempts", getattr(proxy, "calls", 0))) < effective_call_limit
                        and not bool(getattr(proxy, "circuit_open", False))
                    ):
                        turn_stop, _, _ = _last_assistant_stop(turn_events)
                        blocked_dup_first = _extract_blocked_duplicate_path(turn_events)
                        if blocked_dup_first is not None:
                            nudge_message = (
                                f"Your previous submit_candidate was blocked as duplicate_submission because {blocked_dup_first} "
                                f"matches an already-evaluated artifact. Do NOT call submit_candidate again on unchanged bytes: "
                                f"make a substantive edit to {target_name} first (or pass allow_retest=true only if retesting noise), "
                                f"then call submit_candidate"
                                + (" or call stop_search." if options["allow_agent_stop"] else ".")
                            )
                        elif turn_stop == "length":
                            nudge_message = (
                                f"Your previous response hit the output token limit (stopReason=length) before emitting a tool call. "
                                f"Keep reasoning brief and call submit_candidate once when {target_name} is ready"
                                + (" or call stop_search." if options["allow_agent_stop"] else ".")
                            )
                        else:
                            nudge_message = (
                                f"No candidate was submitted. Call submit_candidate once when {target_name} is ready"
                                + (" or call stop_search." if options["allow_agent_stop"] else ".")
                            )
                        kernel.send(
                            "prompt",
                            message=nudge_message,
                            response_timeout=60.0,
                        )
                        retry_budget = _remaining_turn_budget(wall_limit, started)
                        retry_events = kernel.wait_for_agent_events(
                            timeout=retry_budget,
                            watchdog=watchdog,
                            stop_after_progress_tools={"submit_candidate", "stop_search"},
                        )
                        action, action_id, early_stop = _extract_rpc_outcome(retry_events)
                        retry_stop, _, _ = _last_assistant_stop(retry_events)
                        if action is None and early_stop is None and retry_stop == "length" and int(getattr(proxy, "upstream_attempts", getattr(proxy, "calls", 0))) < effective_call_limit:
                            if bool(options["lock_reasoning_effort"]):
                                tracker.run_meta["thinking_lock_preserved"] = int(tracker.run_meta.get("thinking_lock_preserved", 0)) + 1
                                thinking_lowered = False
                            else:
                                thinking_lowered = False
                                try:
                                    kernel.send("set_thinking_level", level="off", response_timeout=15.0)
                                    thinking_lowered = True
                                except Exception:  # noqa: BLE001 - older/fake kernels may omit set_thinking_level
                                    pass
                            try:
                                kernel.send(
                                    "prompt",
                                    message=(
                                        f"Your previous response again hit the output token limit (stopReason=length) with no submission. "
                                        f"Thinking is temporarily disabled for this recovery step: if {target_name} is ready, "
                                        f"call submit_candidate now with minimal text"
                                        + (" or call stop_search." if options["allow_agent_stop"] else ".")
                                    ),
                                    response_timeout=60.0,
                                )
                                fallback_budget = _remaining_turn_budget(wall_limit, started)
                                fallback_events = kernel.wait_for_agent_events(
                                    timeout=fallback_budget,
                                    watchdog=watchdog,
                                    stop_after_progress_tools={"submit_candidate", "stop_search"},
                                )
                                action, action_id, early_stop = _extract_rpc_outcome(fallback_events)
                            finally:
                                if thinking_lowered:
                                    try:
                                        kernel.send("set_thinking_level", level=configured_thinking or "medium", response_timeout=15.0)
                                    except Exception:  # noqa: BLE001 - best-effort restore
                                        pass
                except Exception:  # noqa: BLE001 - Pi crash/timeout: restart preserving state
                    try:
                        kernel.abort()
                    except Exception:  # noqa: BLE001
                        pass
                    try:
                        kernel.close()
                    except Exception:  # noqa: BLE001
                        pass
                    restart_count += 1
                    tracker.run_meta["pi_restarts"] = restart_count
                    try:
                        launch()
                    except Exception:  # noqa: BLE001
                        kernel = None
                if kernel is None:
                    break
                # Reap any lingering background/orphaned child processes spawned by bash
                # (including reparented nohup processes matching run_scope) before official
                # evaluation starts so CPUs are uncontested.
                exclude_markers = ("pi_task_python_kernel.py",) if bool(options["enable_python_tool"]) else ()
                cleaned = cleanup_descendant_processes(
                    getattr(getattr(kernel, "process", None), "pid", None),
                    run_scope=run_scope,
                    exclude_cmdline_substrings=exclude_markers,
                )
                if cleaned:
                    tracker.run_meta["orphan_processes_cleaned"] = int(tracker.run_meta.get("orphan_processes_cleaned", 0)) + cleaned

                evaluated_before = int(getattr(tracker, "evaluated_candidates", 0) or 0)
                entry: dict[str, Any] | None = None
                if early_stop is not None:
                    tracker.finish("stop_search", str(early_stop.get("reason") or "agent_stopped"), completed=True)
                    break
                if action is None:
                    all_turn_events = [*turn_events, *retry_events, *fallback_events]
                    blocked_dup_rel = _extract_blocked_duplicate_path(all_turn_events)
                    dup_file = (workspace / blocked_dup_rel) if blocked_dup_rel else workspace_target
                    if blocked_dup_rel is not None and dup_file.is_file():
                        dup_code = dup_file.read_text(encoding="utf-8", errors="replace")
                        dup_sha = _sha256_text(dup_code)
                        candidate_path = candidates_dir / f"candidate_{iteration:03d}{initial.suffix}"
                        candidate_path.write_text(dup_code, encoding="utf-8")
                        record = {"sha256": dup_sha, "candidate_path": str(candidate_path),
                                  "candidate": str(candidate_path), "parent": parent.get("parent")}
                        plan = tracker.note_submission(record)
                        entry = self._skip_entry(iteration, plan, record, candidate_path)
                        history_rows.append(entry)
                        dup_sync = emit_receipt({
                            "status": "rejected", "duplicate": True,
                            "duplicate_kind": plan.get("duplicate_kind") or "duplicate:byte",
                            "no_progress_streak": tracker.no_progress_streak,
                            "summary": str(plan.get("reason") or "duplicate_submission"),
                            "decision": entry["decision"], "valid": False,
                            "diagnostic": entry.get("validation_diagnostic", ""), "improved": False,
                            "elapsed_ms": 0.0, "episode_complete": True, "run_complete": False,
                            "final": False, "iteration": iteration,
                            "submitted": True, "evaluated": False,
                        }, iteration=iteration)
                        pending_receipt = None
                        consecutive_infra_errors = 0
                        apply_controls(dup_sync)
                        if dup_sync.get("adapt_due") and not tracker.stop_reason:
                            complete_adapt(dup_sync)
                    else:
                        turn_failed_delta = max(0, int(getattr(proxy, "upstream_errors", 0)) - upstream_errors_before)
                        infra_err, infra_detail = _is_provider_infra_error(all_turn_events, failed_delta=turn_failed_delta)
                        no_sub_summary, no_sub_diag = _format_no_submission_summary(all_turn_events)
                        if infra_err and not no_sub_diag:
                            no_sub_diag = infra_detail
                        if infra_err:
                            consecutive_infra_errors += 1
                            no_sub_entry = tracker.note_infra_error(
                                iteration, no_sub_summary, no_sub_diag, parent_selection=parent
                            )
                            history_rows.append(no_sub_entry)
                            none_payload: dict[str, Any] = {
                                "status": "environment_error", "infra_error": True,
                                "summary": no_sub_summary,
                                "no_progress_streak": tracker.no_progress_streak,
                                "valid": False, "improved": False, "episode_complete": True,
                                "run_complete": False, "final": False, "iteration": iteration,
                                "submitted": False, "evaluated": False,
                            }
                        else:
                            consecutive_infra_errors = 0
                            no_sub_entry = tracker.note_no_submission(
                                iteration, no_sub_summary, no_sub_diag, parent_selection=parent
                            )
                            history_rows.append(no_sub_entry)
                            none_payload = {
                                "status": "unknown", "summary": no_sub_summary,
                                "no_progress_streak": tracker.no_progress_streak,
                                "valid": False, "improved": False, "episode_complete": True,
                                "run_complete": False, "final": False, "iteration": iteration,
                                "submitted": False, "evaluated": False,
                            }
                        if no_sub_diag:
                            none_payload["diagnostic"] = no_sub_diag
                        none_sync = emit_receipt(none_payload, iteration=iteration)
                        apply_controls(none_sync)
                        if infra_err and not tracker.stop_reason:
                            if max_consec_provider_err > 0 and consecutive_infra_errors >= max_consec_provider_err:
                                tracker.finish(
                                    "provider_error_circuit_open",
                                    f"consecutive_infra_errors={consecutive_infra_errors}; detail={infra_detail}",
                                    completed=False,
                                )
                            elif bool(getattr(proxy, "circuit_open", False)):
                                cooldown_until = float(getattr(proxy, "_circuit_open_until", 0.0) or 0.0)
                                wait_s = max(0.0, cooldown_until - time.monotonic())
                                wait_cap = min(60.0, max(0.0, wall_limit - (time.monotonic() - started)))
                                wait_s = min(wait_s, wait_cap)
                                if wait_s > 0:
                                    time.sleep(wait_s + 0.5)
                        if none_sync.get("adapt_due") and not tracker.stop_reason:
                            complete_adapt(none_sync)
                else:
                    consecutive_infra_errors = 0
                    current_sha = _sha256_text(action["code"])
                    candidate_path = candidates_dir / f"candidate_{iteration:03d}{initial.suffix}"
                    candidate_path.write_text(action["code"], encoding="utf-8")
                    parent_text = parent_path.read_text(encoding="utf-8", errors="replace") if parent_path.exists() else None
                    diff_added, diff_removed = self._diff_line_counts(parent_text, action["code"])
                    code_bytes = len(action["code"].encode("utf-8"))
                    hypothesis = str(action.get("decision") or "").strip()[:120]
                    cur_struct = _structure_snapshot(action["code"], suffix=initial.suffix)
                    parent_struct = _structure_snapshot(parent_text, suffix=initial.suffix) if parent_text is not None else None
                    delta = _structure_delta(parent_struct, cur_struct, diff_added, diff_removed)
                    archive_file = _archive_relative(candidate_path.name)
                    review_pin_ref = parent.get("review_pin_ref") if isinstance(parent, dict) else None
                    record = {"sha256": current_sha, "candidate_path": str(candidate_path),
                              "candidate": str(candidate_path), "parent": parent.get("parent")}
                    if hypothesis:
                        record["hypothesis"] = hypothesis
                    if action.get("allow_retest") is True:
                        record["retest_reason"] = str(action.get("decision") or "allow_retest")
                    record["structure"] = cur_struct
                    record["structure_delta"] = delta
                    record["archive_file"] = archive_file
                    record["parent_iter"] = parent.get("iteration") if isinstance(parent, dict) else None
                    record["parent_score"] = parent.get("score") if isinstance(parent, dict) else None
                    if review_pin_ref:
                        record["review_pin_ref"] = review_pin_ref
                    plan = tracker.note_submission(record)
                    if plan.get("action") == "evaluate":
                        entry = tracker.record_evaluation(record, self._evaluate(task, candidate_path))
                        entry["code_bytes"] = code_bytes
                        entry["diff_added"] = diff_added
                        entry["diff_removed"] = diff_removed
                        entry["structure"] = cur_struct
                        entry["structure_delta"] = delta
                        entry["archive_file"] = archive_file
                        entry["parent_iter"] = record["parent_iter"]
                        entry["parent_score"] = record["parent_score"]
                        if review_pin_ref:
                            entry["review_pin_ref"] = review_pin_ref
                        history_rows.append(entry)
                        while tracker.has_confirmation():
                            entry = tracker.record_evaluation(record, self._evaluate(task, candidate_path))
                            entry["code_bytes"] = code_bytes
                            entry["diff_added"] = diff_added
                            entry["diff_removed"] = diff_removed
                            entry["structure"] = cur_struct
                            entry["structure_delta"] = delta
                            entry["archive_file"] = archive_file
                            entry["parent_iter"] = record["parent_iter"]
                            entry["parent_score"] = record["parent_score"]
                            if review_pin_ref:
                                entry["review_pin_ref"] = review_pin_ref
                            history_rows.append(entry)
                        if hypothesis:
                            if isinstance(entry, dict) and entry.get("kind") != "adapt_review":
                                entry["hypothesis"] = hypothesis
                            if history_rows and history_rows[-1] is not entry and isinstance(history_rows[-1], dict):
                                history_rows[-1]["hypothesis"] = hypothesis
                        record = entry if isinstance(entry, dict) else record
                        receipt = self._receipt_for(
                            entry or {}, current_sha, iteration,
                            no_progress_streak=tracker.no_progress_streak,
                        )
                        if hypothesis:
                            receipt["hypothesis"] = hypothesis
                        if action_id:
                            receipt["action_id"] = action_id
                        pending_retest = tracker.pending_retest()
                        if pending_retest is not None and pending_retest.get("sha256") == current_sha:
                            receipt["resubmit"] = True
                            receipt["retest_reason"] = pending_retest.get("reason", "validation_retest")
                    else:
                        entry = self._skip_entry(iteration, plan, record, candidate_path)
                        history_rows.append(entry)
                        dup_hypothesis = str(action.get("decision") or "").strip()[:120]
                        if dup_hypothesis and isinstance(entry, dict) and entry.get("kind") != "adapt_review":
                            entry["hypothesis"] = dup_hypothesis
                        receipt = {"status": "rejected", "duplicate": True,
                                   "duplicate_kind": plan.get("duplicate_kind") or "duplicate:byte",
                                   "sha256": current_sha,
                                   "no_progress_streak": tracker.no_progress_streak,
                                   "summary": str(plan.get("reason") or "duplicate"),
                                   "decision": entry["decision"], "valid": False,
                                   "diagnostic": entry.get("validation_diagnostic", ""), "improved": False,
                                   "elapsed_ms": 0.0, "episode_complete": True, "run_complete": False,
                                   "final": False, "iteration": iteration,
                                   "submitted": True, "evaluated": False}
                        if dup_hypothesis:
                            receipt["hypothesis"] = dup_hypothesis
                        if action_id:
                            receipt["action_id"] = action_id
                    # Sequence 2k: the receipt.
                    sync = emit_receipt(receipt, iteration=iteration)
                    # If the adapter reports this sequence as fresh it never saw the receipt's
                    # unit: queue the receipt to replay at the next unit's even sequence.
                    pending_receipt = receipt if sync.get("fresh") else None
                    apply_controls(sync)
                    if sync.get("adapt_due") and not tracker.stop_reason:
                        complete_adapt(sync)
                sync_proxy_accounting()
                if entry is not None and tracker.evaluate_stop(entry):
                    break
                if tracker.stop_reason:
                    break
                mirror_archive(candidates_dir, archive_dir)
            if not tracker.stop_reason:
                tracker.finish("iterations_exhausted", "", completed=True)
        except Exception as error:  # noqa: BLE001 - record failures in the run artifacts, then re-raise
            try:
                tracker.finish("error", f"{type(error).__name__}: {error}", completed=False)
            except Exception:  # noqa: BLE001
                pass
            raise
        finally:
            if kernel is not None:
                try:
                    kernel.close()
                except Exception:  # noqa: BLE001
                    pass
            try:
                cleanup_descendant_processes(None, run_scope=run_scope)
            except Exception:  # noqa: BLE001
                pass
            try:
                sync_proxy_accounting()
            except Exception:  # noqa: BLE001
                pass
            try:
                proxy.stop()
            except Exception:  # noqa: BLE001
                pass

    def _skip_entry(self, iteration: int, plan: dict[str, Any], record: dict[str, Any],
                    candidate_path: Path) -> dict[str, Any]:
        return {
            "iteration": iteration,
            "candidate": str(candidate_path),
            "sha256": record.get("sha256"),
            "parent": record.get("parent"),
            "metrics": {},
            "valid": False,
            "decision": plan.get("reason") or "duplicate_submission",
            "duplicate_of": plan.get("duplicate_of"),
            "duplicate_kind": plan.get("duplicate_kind") or "duplicate:byte",
            "evaluation_source": "precheck_rejection",
            "validation_diagnostic": f"duplicate of {plan.get('duplicate_of')}",
            "artifact_sha256": record.get("sha256"),
            "score": None,
            "relative_score": None,
            "improved": False,
            "no_progress_streak": (plan.get("record") or {}).get("no_progress_streak"),
            "structure": record.get("structure"),
            "structure_delta": record.get("structure_delta"),
            "archive_file": record.get("archive_file"),
        }


def _register() -> None:
    try:
        from frontier_eval.registry_algorithms import _ALGORITHMS

        _ALGORITHMS[CognitivePiAlgorithm.NAME] = CognitivePiAlgorithm
    except Exception:  # noqa: BLE001 - registry is optional at import time
        pass


_register()

