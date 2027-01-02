"""Domain-agnostic CodeAct experiment context helper for Pi task workspaces.

Reads host-maintained read-only official state snapshots from disk and manages
an append-only local experiment ledger (strictly tagged ``source="local_agent"``)
plus resumable workspace branch discovery and plateau summary views.

Pure Python stdlib; safe to import from bash scripts, codemode calls, or
persistent Python sessions whenever ``.harness_tools`` is on ``PYTHONPATH``.
"""
from __future__ import annotations

import ast
import datetime as _dt
import difflib
import functools as _functools
import hashlib
import importlib.util
import inspect
import json
import os
import re as _re
import shlex as _shlex
import statistics as _statistics
import subprocess as _subprocess
import sys as _sys
import tempfile as _tempfile
import time as _time
from pathlib import Path
from typing import Any

ALLOWED_VERDICTS = frozenset({"improved", "regressed", "invalid", "inconclusive", "refuted"})
_SKIP_DIRS = frozenset({"__pycache__", ".git", "node_modules", ".pytest_cache"})
_CODE_SUFFIXES = frozenset({
    ".py", ".js", ".ts", ".mjs", ".cjs", ".sh", ".ps1",
    ".c", ".cc", ".cpp", ".h", ".hpp", ".rs", ".go", ".java",
    ".cu", ".cuh", ".sql", ".json", ".toml", ".yaml", ".yml", ".md", ".txt",
})
_DEFAULT_LEDGER_NAME = "experiment_ledger.jsonl"
_DEFAULT_CACHE_NAME = ".harness_cache"
_MAX_DIFF_BYTES = 512 * 1024
_SAFE_PART_RE = _re.compile(r"^[A-Za-z0-9._-]+$")
_SDK_LOG_DEPTH = 0


def _in_isolated_consult() -> bool:
    return bool((os.environ.get("HARNESS_ISOLATED_DIR") or "").strip())


def _sdk_use_log_path() -> Path | None:
    raw = os.environ.get("HARNESS_SDK_USE_LOG") or ""
    return Path(raw.strip()) if raw.strip() else None


def _sdk_tracked(fn_name: str):
    def _wrap(fn):
        @_functools.wraps(fn)
        def _inner(*args: Any, **kwargs: Any):
            global _SDK_LOG_DEPTH
            is_top = _SDK_LOG_DEPTH == 0
            _SDK_LOG_DEPTH += 1
            if is_top:
                try:
                    lp = _sdk_use_log_path()
                    if lp is not None:
                        lp.parent.mkdir(parents=True, exist_ok=True)
                        row = {
                            "fn": fn_name,
                            "ts": int(_time.time() * 1000),
                            "actor": "task_child" if _in_isolated_consult() else "task",
                        }
                        with lp.open("a", encoding="utf-8") as fh:
                            fh.write(json.dumps(row, ensure_ascii=False) + "\n")
                except Exception:  # noqa: BLE001 - best-effort telemetry only
                    pass
            try:
                return fn(*args, **kwargs)
            finally:
                _SDK_LOG_DEPTH -= 1
        return _inner
    return _wrap


def _workspace_dir() -> Path:
    raw = os.environ.get("HARNESS_WORKSPACE") or os.getcwd()
    return Path(raw).resolve()


def _state_file_path() -> Path | None:
    raw = os.environ.get("HARNESS_STATE_FILE") or ""
    if raw.strip():
        return Path(raw.strip())
    return None


def _branches_dir() -> Path:
    raw = os.environ.get("HARNESS_BRANCHES_DIR") or ""
    if raw.strip():
        return Path(raw.strip())
    return _workspace_dir() / "work"


def _ledger_file_path() -> Path:
    raw = os.environ.get("HARNESS_LEDGER_FILE") or ""
    if raw.strip():
        return Path(raw.strip())
    return _branches_dir() / _DEFAULT_LEDGER_NAME


def _best_file_path() -> Path | None:
    raw = os.environ.get("HARNESS_BEST_FILE") or ""
    if raw.strip():
        return Path(raw.strip())
    return None


def _current_iteration() -> int | None:
    raw = os.environ.get("HARNESS_ITERATION")
    if raw is not None and raw.strip() != "":
        try:
            return int(raw.strip())
        except ValueError:
            pass
    snap = state()
    val = snap.get("iteration")
    if isinstance(val, int) and not isinstance(val, bool):
        return val
    return None


def _sha12_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()[:12]


def _relative_posix(path: Path, base: Path) -> str:
    try:
        return path.resolve().relative_to(base.resolve()).as_posix()
    except ValueError:
        return path.as_posix()


def _probe_publish_request_path() -> Path | None:
    raw = os.environ.get("HARNESS_PUBLISH_REQUESTS_FILE") or ""
    return Path(raw.strip()) if raw.strip() else None


def _probe_reflect_request_path() -> Path | None:
    raw = os.environ.get("HARNESS_REFLECT_REQUESTS_FILE") or ""
    return Path(raw.strip()) if raw.strip() else None


def _workspace_tool_ast():
    # By path: a workspace file of the same name must not shadow the host's validator.
    path = Path(__file__).with_name("workspace_tool_ast.py")
    spec = importlib.util.spec_from_file_location("workspace_tool_ast", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _append_request(path: Path, rec: dict[str, Any]) -> None:
    # NaN/Infinity would be a line the host cannot parse, dropping the request without a word.
    line = json.dumps(rec, ensure_ascii=True, allow_nan=False)
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("a", encoding="utf-8") as fh:
        fh.write(line + "\n")


def _is_tool_decorator(expr: ast.expr, namespace: dict[str, Any]) -> bool:
    # Resolved against the probe's own globals, so every import alias counts.
    if isinstance(expr, ast.Call):
        expr = expr.func
    if isinstance(expr, ast.Name):
        return namespace.get(expr.id) is tool
    return isinstance(expr, ast.Attribute) and isinstance(expr.value, ast.Name) \
        and getattr(namespace.get(expr.value.id), expr.attr, None) is tool


def tool(fn=None, *extra, scope="run", layer=None, role=None, **unknown):
    """Publish fn as a reusable versioned tool when called from inside a python_probe. Usage: `import
    harness_ctx as ctx` then `@ctx.tool` (or `@ctx.tool(scope=..., layer=..., role=...)`) on a top-level
    `def name(args): ...`. The candidate is built and validated as the persistent kernel's @tool does it
    (same-cell helpers bundled, unresolved dependencies raise here), then passes the same
    publishWorkspace gate host-side; gate rejections surface in the probe's tool result. Outside a probe
    this is inert and returns fn unchanged."""
    if extra or (fn is not None and not callable(fn)):
        # Deferred to the function application, so the rejection is recorded under its name.
        fn, unknown = None, {**unknown, "positional": True}
    if fn is None:
        return lambda f: tool(f, scope=scope, layer=layer, role=role, **unknown)
    log_path = _probe_publish_request_path()
    source_raw = os.environ.get("HARNESS_PROBE_SOURCE_FILE") or ""
    if log_path is None or not source_raw.strip():
        if _in_isolated_consult():
            raise RuntimeError("@ctx.tool works only in the parent run's python_probe, not inside an isolated consult")
        return fn
    try:
        if unknown:
            raise ValueError("@tool accepts only scope, layer and role keywords")
        code = Path(source_raw.strip()).read_text(encoding="utf-8")
        tree = ast.parse(code)
        # co_firstlineno is the first decorator's line, node.lineno the def line. The probe runs from stdin.
        target = getattr(inspect.unwrap(fn), "__code__", None)
        node = next((n for n in tree.body if isinstance(n, ast.FunctionDef) and target is not None
                     and target.co_filename == "<stdin>" and n.name == target.co_name
                     and min(item.lineno for item in [n, *n.decorator_list]) == target.co_firstlineno), None)
        if node is None:
            raise ValueError(f"@tool {fn.__name__!r}: could not find its own top-level def in the probe source")
        stacked = sum(_is_tool_decorator(item, inspect.unwrap(fn).__globals__) for item in node.decorator_list) > 1
        name, source, scope, layer, role = _workspace_tool_ast()._workspace_tool_candidate(
            tree, code, node, tool, scope, layer, role, stacked=stacked)
    except Exception as error:
        _append_request(log_path, {"t": "publish_rejected", "name": fn.__name__,
                                   "error": f"{type(error).__name__}: {error}"})
        raise
    _append_request(log_path, {"t": "publish_tool", "name": name, "source": source, "scope": scope, "layer": layer, "role": role})
    return fn


_REFLECT_FIELDS = frozenset({
    "body", "source_path", "summary", "role", "readonly", "pure", "equivalence_key", "reuse",
    "when", "test_args", "success_predicate", "layer", "scope", "diagnostic_ref",
})


def _request_reflect(op: str, kind: str, name: str, fields: dict[str, Any], **required: Any) -> None:
    # A misspelled success_predicate passed through would publish with no trial, silently.
    unknown = sorted(set(fields) - _REFLECT_FIELDS)
    if unknown:
        raise TypeError(f"unknown component field(s): {', '.join(unknown)}")
    log_path = _probe_reflect_request_path()
    if log_path is None:
        raise RuntimeError("ctx.revise/restore/retire work only in the parent run's python_probe, not inside an isolated consult")
    publish_path = _probe_publish_request_path()
    # Where this call falls among the @ctx.tool publications, so the host applies both in call order.
    after = publish_path.stat().st_size if publish_path is not None and publish_path.exists() else 0
    _append_request(log_path, {"t": "reflect", "after_publish": after,
                               "args": {"op": op, "kind": kind, "name": name, **required, **fields}})


def revise(kind: str, name: str, **fields: Any) -> None:
    """Define or redefine a component from inside a python_probe, e.g. ctx.revise("tool", "x", body=source,
    success_predicate={"metric": "score", "direction": "increase"}). Takes reflect_component's fields.
    Applied after the probe exits, through the same handler; the probe result reports the outcome."""
    _request_reflect("upsert", kind, name, fields)


def restore(kind: str, name: str, version: int, **fields: Any) -> None:
    """Restore an earlier version of a component; applied after the python_probe exits."""
    _request_reflect("restore", kind, name, fields, version=version)


def retire(kind: str, name: str) -> None:
    """Retire a component; applied after the python_probe exits."""
    _request_reflect("retire", kind, name, {})


@_sdk_tracked("state")
def state() -> dict[str, Any]:
    """Read the host-maintained read-only state snapshot live from disk."""
    sf = _state_file_path()
    if sf is None:
        cand = _workspace_dir() / ".frontier_state.json"
        sf = cand if cand.is_file() else None
    if sf is None or not sf.is_file():
        return {}
    try:
        data = json.loads(sf.read_text(encoding="utf-8", errors="replace"))
    except (OSError, json.JSONDecodeError):
        return {}
    return data if isinstance(data, dict) else {}


@_sdk_tracked("task_state")
def task_state() -> dict[str, Any]:
    """Read the host-maintained owner-layered shared task state (read-only)."""
    raw = os.environ.get("HARNESS_TASK_STATE_FILE") or ""
    if not raw.strip():
        return {}
    path = Path(raw.strip())
    if not path.is_file():
        return {}
    try:
        data = json.loads(path.read_text(encoding="utf-8", errors="replace"))
    except (OSError, json.JSONDecodeError):
        return {}
    return data if isinstance(data, dict) else {}


def proposals(*, active_only: bool = False) -> list[dict[str, Any]]:
    """Read latest proposal record per id from HARNESS_PROPOSALS_FILE (read-only)."""
    raw = os.environ.get("HARNESS_PROPOSALS_FILE") or ""
    if not raw.strip():
        return []
    path = Path(raw.strip())
    if not path.is_file():
        return []
    latest: dict[str, dict[str, Any]] = {}
    try:
        for line in path.read_text(encoding="utf-8", errors="replace").splitlines():
            s = line.strip()
            if not s:
                continue
            try:
                rec = json.loads(s)
            except json.JSONDecodeError:
                continue
            if not isinstance(rec, dict):
                continue
            pid = rec.get("id")
            if isinstance(pid, str) and pid:
                latest[pid] = rec
    except OSError:
        return []
    rows = list(latest.values())
    if active_only:
        rows = [r for r in rows if r.get("status") in {"proposed", "deferred", "accepted"}]
    return rows


@_sdk_tracked("official_ledger")
def official_ledger(limit: int | None = None) -> list[dict[str, Any]]:
    """Return official evaluation rows from the read-only state snapshot."""
    snap = state()
    raw_rows = snap.get("trajectory_rows")
    if not isinstance(raw_rows, list) or not raw_rows:
        raw_rows = snap.get("history_tail")
    if not isinstance(raw_rows, list):
        return []
    rows: list[dict[str, Any]] = []
    for item in raw_rows:
        if not isinstance(item, dict):
            continue
        entry = dict(item)
        entry["source"] = "official"
        rows.append(entry)
    if limit is not None and limit >= 0:
        return rows[-limit:] if limit > 0 else []
    return rows


def _read_local_rows(*, include_needs: bool = False) -> list[dict[str, Any]]:
    lp = _ledger_file_path()
    if not lp.is_file():
        return []
    rows: list[dict[str, Any]] = []
    try:
        text = lp.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return []
    for line in text.splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            obj = json.loads(line)
        except json.JSONDecodeError:
            continue
        if isinstance(obj, dict):
            if not include_needs and obj.get("entry_type") == "task_need":
                continue
            obj["source"] = "local_agent"
            rows.append(obj)
    return rows


def note_need(
    summary: str,
    *,
    kind: str = "friction",
    scope: str = "engineering",
) -> dict[str, Any]:
    """Append an optional task-side friction/need fact to the local ledger."""
    text = str(summary or "").strip()[:240]
    if not text:
        raise ValueError("note_need requires a non-empty summary")
    norm_scope = scope if scope in ("engineering", "strategy") else "engineering"
    norm_kind = str(kind or "friction").strip()[:48] or "friction"
    existing_needs = [
        r for r in _read_local_rows(include_needs=True)
        if r.get("entry_type") == "task_need"
    ]
    iteration = _current_iteration()
    iter_tag = str(iteration) if iteration is not None else "0"
    row: dict[str, Any] = {
        "id": f"need-{iter_tag}-{len(existing_needs) + 1}",
        "source": "local_agent",
        "entry_type": "task_need",
        "need_kind": norm_kind,
        "scope": norm_scope,
        "summary": text,
        "iteration": iteration,
        "ts": _dt.datetime.now(tz=_dt.timezone.utc).isoformat(timespec="seconds"),
    }
    lp = _ledger_file_path()
    lp.parent.mkdir(parents=True, exist_ok=True)
    with lp.open("a", encoding="utf-8") as fh:
        fh.write(json.dumps(row, ensure_ascii=False) + "\n")
    return row


def _resolved_need_ids(rows: list[dict[str, Any]] | None = None) -> set[str]:
    resolved: set[str] = set()
    for r in (rows if rows is not None else _read_local_rows(include_needs=True)):
        if r.get("entry_type") == "task_need":
            continue
        for key in ("resolved_need", "resolves_need", "need_ref"):
            val = r.get(key)
            if isinstance(val, str) and val.strip():
                resolved.add(val.strip())
    return resolved


def needs(limit: int = 5) -> list[dict[str, Any]]:
    """Return recent unresolved optional task_need entries from the local ledger."""
    all_rows = _read_local_rows(include_needs=True)
    resolved = _resolved_need_ids(all_rows)
    rows = [
        r for r in all_rows
        if r.get("entry_type") == "task_need"
        and not r.get("resolved")
        and str(r.get("id") or "").strip() not in resolved
    ]
    if limit >= 0:
        return rows[-limit:] if limit > 0 else []
    return rows


@_sdk_tracked("local_ledger")
def local_ledger(
    limit: int | None = None,
    *,
    branch: str | None = None,
    verdict: str | None = None,
    lever_class: str | None = None,
) -> list[dict[str, Any]]:
    """Return local agent-logged experiments, strictly tagged source='local_agent'."""
    rows = _read_local_rows()
    if branch is not None:
        rows = [r for r in rows if r.get("branch") == branch or r.get("artifact_ref") == branch]
    if verdict is not None:
        v = str(verdict).strip().lower()
        rows = [r for r in rows if str(r.get("verdict") or "").lower() == v]
    if lever_class is not None:
        lc = str(lever_class).strip()
        rows = [r for r in rows if str(r.get("lever_class") or "") == lc]
    if limit is not None and limit >= 0:
        return rows[-limit:] if limit > 0 else []
    return rows


def ledger(
    limit: int | None = None,
    *,
    source: str | None = None,
    branch: str | None = None,
    lever_class: str | None = None,
) -> list[dict[str, Any]]:
    """Merged view of official + local experiment rows without conflating sources."""
    src_filter = source.strip().lower() if isinstance(source, str) and source.strip() else None
    rows: list[dict[str, Any]] = []
    if src_filter in (None, "official"):
        off = official_ledger()
        if branch is not None:
            off = [r for r in off if r.get("branch") == branch or r.get("artifact_ref") == branch]
        if lever_class is not None:
            lc = str(lever_class).strip()
            off = [r for r in off if str(r.get("lever_class") or "") == lc]
        rows.extend(off)
    if src_filter in (None, "local_agent"):
        rows.extend(local_ledger(branch=branch, lever_class=lever_class))
    if limit is not None and limit >= 0:
        return rows[-limit:] if limit > 0 else []
    return rows


def _resolve_parent_sha(parent_sha: str) -> dict[str, Any]:
    """Fields saying whether parent_sha names an official solution; none if there is nothing to check."""
    # Records a fact about the claim; any failure here must not cost the caller the ledger row.
    try:
        snap = state()
        wanted = parent_sha.strip().lower()
        is_sha = _re.fullmatch(r"[0-9a-f]{8,64}", wanted) is not None
        known = False
        for key in ("solutions", "trajectory_rows", "history_tail"):
            rows = snap.get(key)
            if not isinstance(rows, list):
                continue
            for row in rows:
                if not isinstance(row, dict):
                    continue
                full = str(row.get("sha256") or "").strip().lower()
                sha8 = str(row.get("sha8") or "").strip().lower() or full[:8]
                if len(sha8) != 8:
                    continue
                known = True
                if is_sha and wanted.startswith(sha8) and (not full or full.startswith(wanted)):
                    found: dict[str, Any] = {"parent_sha_resolved": True, "parent_sha8": sha8}
                    iteration = row.get("iter", row.get("iteration"))
                    if iteration is not None:
                        found["parent_iter"] = iteration
                    return found
        return {"parent_sha_resolved": False} if known else {}
    except Exception:  # noqa: BLE001
        return {}


def log_experiment(
    *,
    hypothesis: str,
    artifact: str | None = None,
    branch: str | None = None,
    lever_class: str | None = None,
    metrics: dict[str, Any] | None = None,
    verdict: str = "inconclusive",
    conclusion: str = "",
    refuted: bool = False,
    next_step: str = "",
    parent_sha: str | None = None,
    resolved_need: str | None = None,
    **_ignored: Any,
) -> dict[str, Any]:
    """Append one local experiment record (always forced to source='local_agent')."""
    if _in_isolated_consult():
        raise RuntimeError(
            "ctx.log_experiment() is disabled inside an isolated consult so child experiments cannot pollute the parent ledger"
        )
    lp = _ledger_file_path()
    lp.parent.mkdir(parents=True, exist_ok=True)
    ws = _workspace_dir()

    norm_verdict = str(verdict or "inconclusive").strip().lower()
    if norm_verdict not in ALLOWED_VERDICTS:
        norm_verdict = "inconclusive"
    is_refuted = bool(refuted) or norm_verdict == "refuted"

    artifact_ref: str | None = None
    artifact_sha: str | None = None
    if isinstance(artifact, str) and artifact.strip():
        raw_art = Path(artifact.strip())
        candidate = raw_art if raw_art.is_absolute() else (ws / raw_art)
        if candidate.is_file():
            artifact_ref = _relative_posix(candidate, ws)
            try:
                artifact_sha = _sha12_file(candidate)
            except OSError:
                artifact_sha = None
        else:
            artifact_ref = artifact.strip().replace("\\", "/")

    existing_count = len(_read_local_rows())
    iteration = _current_iteration()
    iter_tag = str(iteration) if iteration is not None else "0"
    exp_id = f"loc-{iter_tag}-{existing_count + 1}"

    resolved_branch = branch.strip().replace("\\", "/") if isinstance(branch, str) and branch.strip() else artifact_ref
    clean_metrics = dict(metrics) if isinstance(metrics, dict) else {}

    record: dict[str, Any] = {
        "experiment_id": exp_id,
        "source": "local_agent",
        "iteration": iteration,
        "timestamp": _dt.datetime.now(_dt.timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z"),
        "hypothesis": str(hypothesis or "")[:240],
        "artifact_ref": artifact_ref,
        "artifact_sha": artifact_sha,
        "branch": resolved_branch,
        "lever_class": str(lever_class).strip()[:64] if lever_class else None,
        "parent_sha": str(parent_sha).strip()[:40] if parent_sha else None,
        "metrics": clean_metrics,
        "verdict": norm_verdict,
        "refuted": is_refuted,
        "conclusion": str(conclusion or "")[:240],
        "next_step": str(next_step or "")[:200],
    }
    if parent_sha and str(parent_sha).strip():
        record.update(_resolve_parent_sha(str(parent_sha)))
    if isinstance(resolved_need, str) and resolved_need.strip():
        record["resolved_need"] = resolved_need.strip()[:64]
    if _ignored.get("bench") is not None:
        record["bench"] = _ignored["bench"]
        record["auto_logged"] = True
        clean_metrics["auto_logged"] = True
    with lp.open("a", encoding="utf-8") as fh:
        fh.write(json.dumps(record, ensure_ascii=False, default=str) + "\n")
    return record


def _diff_counts_vs_best(path: Path, best_lines: list[str] | None) -> dict[str, int] | None:
    if best_lines is None:
        return None
    try:
        if path.stat().st_size > _MAX_DIFF_BYTES:
            return None
        cur_lines = path.read_text(encoding="utf-8", errors="replace").splitlines()
    except OSError:
        return None
    added = 0
    removed = 0
    for line in difflib.unified_diff(best_lines, cur_lines, lineterm="", n=0):
        if line.startswith("+++") or line.startswith("---") or line.startswith("@@"):
            continue
        if line.startswith("+"):
            added += 1
        elif line.startswith("-"):
            removed += 1
    return {"added": added, "removed": removed}


@_sdk_tracked("branches")
def branches() -> list[dict[str, Any]]:
    """List persistent workspace branches in HARNESS_BRANCHES_DIR plus read-only draft backups."""
    ws = _workspace_dir()
    bdir = _branches_dir()
    lp = _ledger_file_path().resolve()
    local_rows = _read_local_rows()

    latest_by_ref: dict[str, dict[str, Any]] = {}
    for row in local_rows:
        for key in (row.get("artifact_ref"), row.get("branch")):
            if isinstance(key, str) and key:
                latest_by_ref[key] = row

    best_lines: list[str] | None = None
    best_path = _best_file_path()
    if best_path is not None and best_path.is_file():
        try:
            if best_path.stat().st_size <= _MAX_DIFF_BYTES:
                best_lines = best_path.read_text(encoding="utf-8", errors="replace").splitlines()
        except OSError:
            best_lines = None

    items: list[dict[str, Any]] = []
    if bdir.is_dir():
        found: list[Path] = []
        for root, dirs, files in os.walk(bdir):
            dirs[:] = sorted(d for d in dirs if d not in _SKIP_DIRS and not d.startswith("."))
            root_path = Path(root)
            rel_depth = len(root_path.relative_to(bdir).parts)
            if rel_depth >= 2:
                dirs[:] = []
            for fname in sorted(files):
                if fname.startswith("."):
                    continue
                fpath = root_path / fname
                try:
                    if fpath.resolve() == lp:
                        continue
                except OSError:
                    continue
                if fpath.suffix.lower() not in _CODE_SUFFIXES:
                    continue
                found.append(fpath)
        for fpath in found:
            rel = _relative_posix(fpath, ws)
            try:
                st = fpath.stat()
                sha12 = _sha12_file(fpath)
            except OSError:
                continue
            entry: dict[str, Any] = {
                "kind": "workspace_branch",
                "path": rel,
                "sha12": sha12,
                "bytes": st.st_size,
                "mtime": round(st.st_mtime, 2),
            }
            diff = _diff_counts_vs_best(fpath, best_lines)
            if diff is not None:
                entry["diff_vs_best"] = diff
            last = latest_by_ref.get(rel) or latest_by_ref.get(fpath.name)
            if last is not None:
                entry["last_experiment"] = {
                    "experiment_id": last.get("experiment_id"),
                    "verdict": last.get("verdict"),
                    "refuted": bool(last.get("refuted")),
                    "conclusion": last.get("conclusion", ""),
                    "metrics": last.get("metrics") or {},
                }
            trend_rows: list[float] = []
            trend_seconds: list[float | None] = []
            for row in local_rows:
                if row.get("artifact_ref") == rel or row.get("branch") == rel:
                    m = row.get("metrics") if isinstance(row.get("metrics"), dict) else {}
                    val = m.get("score", m.get("median", row.get("score")))
                    if isinstance(val, (int, float)) and not isinstance(val, bool):
                        trend_rows.append(float(val))
                        w = m.get("wall_s", m.get("elapsed_s", m.get("elapsed_median_s")))
                        trend_seconds.append(float(w) if isinstance(w, (int, float)) and not isinstance(w, bool) else None)
            if trend_rows:
                entry["local_trend"] = {
                    "n": min(len(trend_rows), 3),
                    "scores": [round(v, 2) for v in trend_rows[-3:]],
                    "latest_s": next((round(s, 1) for s in reversed(trend_seconds) if s is not None), None),
                }
            if best_lines is not None:
                try:
                    cur_lines = fpath.read_text(encoding="utf-8", errors="replace").splitlines()
                except OSError:
                    cur_lines = None
                if cur_lines is not None:
                    same = sum(1 for a, b in zip(best_lines, cur_lines) if a == b)
                    denom = max(1, len(best_lines) + len(cur_lines) - same)
                    entry["structure_delta_vs_best"] = {
                        "kind": "same" if cur_lines == best_lines else "changed",
                        "similarity": round(same / denom, 2),
                    }
            items.append(entry)

    items.sort(key=lambda x: -float(x.get("mtime") or 0.0))

    snap = state()
    drafts = snap.get("draft_backups")
    if isinstance(drafts, list):
        for d in drafts:
            if not isinstance(d, dict) or not d.get("path"):
                continue
            items.append({
                "kind": "draft_backup",
                "path": str(d["path"]),
                "sha12": d.get("sha12"),
                "bytes": d.get("bytes"),
            })
    return items


@_sdk_tracked("refuted_directions")
def refuted_directions(limit: int = 10) -> list[dict[str, Any]]:
    """Deduplicated list of refuted local experiments."""
    seen: set[tuple[str, str]] = set()
    out: list[dict[str, Any]] = []
    for row in reversed(_read_local_rows()):
        if not row.get("refuted") and str(row.get("verdict") or "").lower() != "refuted":
            continue
        hyp = str(row.get("hypothesis") or "").strip()
        lc = str(row.get("lever_class") or "").strip()
        key = (hyp.lower(), lc.lower())
        if key in seen:
            continue
        seen.add(key)
        out.append({
            "hypothesis": hyp,
            "lever_class": lc or None,
            "conclusion": str(row.get("conclusion") or ""),
            "artifact_ref": row.get("artifact_ref"),
            "iteration": row.get("iteration"),
            "id": str(row.get("experiment_id") or "").strip() or None,
            "branch": str(row.get("branch") or "").strip() or None,
        })
        if len(out) >= limit:
            break
    out.reverse()
    return out


@_sdk_tracked("plateau_view")
def plateau_view() -> dict[str, Any]:
    """Structured diagnostic combining official plateau facts with local experiments and branches."""
    snap = state()
    local_rows = _read_local_rows()
    verdict_counts: dict[str, int] = {}
    tried_levers: list[str] = []
    seen_levers: set[str] = set()
    for row in local_rows:
        v = str(row.get("verdict") or "inconclusive").lower()
        verdict_counts[v] = verdict_counts.get(v, 0) + 1
        lc = row.get("lever_class")
        if isinstance(lc, str) and lc.strip() and lc.strip() not in seen_levers:
            seen_levers.add(lc.strip())
            tried_levers.append(lc.strip())

    all_branches = branches()
    active_branches = [b for b in all_branches if b.get("kind") == "workspace_branch"][:8]
    return {
        "official_no_improve_streak": int(snap.get("no_progress_streak") or 0),
        "plateau_active": bool(snap.get("plateau_active", False)),
        "plateau_switch_after": int(snap.get("plateau_switch_after") or 0),
        "plateau_switches": int(snap.get("plateau_switches") or 0),
        "plateau_suppressed_by": snap.get("plateau_suppressed_by"),
        "local_experiments_count": len(local_rows),
        "local_verdict_counts": verdict_counts,
        "tried_lever_classes": tried_levers,
        "refuted_directions": refuted_directions(limit=10),
        "active_branches": active_branches,
        "official_recent": official_ledger(limit=5),
        "edit_mix": snap.get("edit_mix") if isinstance(snap.get("edit_mix"), dict) else {},
        "radar_frontier": snap.get("radar_frontier") if isinstance(snap.get("radar_frontier"), dict) else {},
        "cost_gain_summary": {
            "latest_budget_pct": (snap.get("radar_frontier") or {}).get("top_budget_pct") if isinstance(snap.get("radar_frontier"), dict) else None,
            "headroom_s": (snap.get("radar_frontier") or {}).get("headroom_s") if isinstance(snap.get("radar_frontier"), dict) else None,
        },
    }


def artifact_digest(path: str | None = None) -> dict[str, Any]:
    """Return a pure structural AST digest of target or specified workspace file."""
    if path is None:
        cached = state().get("artifact_digest")
        if isinstance(cached, dict) and cached:
            return dict(cached)
        target_env = os.environ.get("HARNESS_TARGET_FILE") or os.environ.get("FRONTIER_TARGET_FILE") or ""
        if not target_env.strip():
            return {}
        target = Path(target_env.strip())
    else:
        raw = Path(path.strip())
        target = raw if raw.is_absolute() else (_workspace_dir() / raw)
    if not target.is_file():
        return {"path": _relative_posix(target, _workspace_dir()), "missing": True}
    try:
        data = target.read_bytes()
    except OSError:
        return {"path": _relative_posix(target, _workspace_dir()), "missing": True}
    text = data[:256 * 1024].decode("utf-8", errors="replace")
    out: dict[str, Any] = {
        "path": _relative_posix(target, _workspace_dir()),
        "lines": text.count("\n") + (1 if text and not text.endswith("\n") else 0),
        "bytes": len(data),
        "sha12": hashlib.sha256(data).hexdigest()[:12],
    }
    if target.suffix.lower() != ".py":
        return out
    try:
        tree = ast.parse(text)
    except SyntaxError as err:
        out["parse_error"] = f"{err.msg} (line {err.lineno})"[:160]
        return out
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
                if isinstance(tgt, ast.Name) and tgt.id.isupper() and tgt.id not in constants and len(constants) < 12:
                    constants.append(tgt.id)
        elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            if len(symbols) < 24:
                args = [a.arg for a in node.args.args[:6]]
                symbols.append(f"def {node.name}({', '.join(args)})")
        elif isinstance(node, ast.ClassDef):
            if len(symbols) < 24:
                methods = [n.name for n in node.body if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef))][:6]
                suffix = f" [{', '.join(methods)}]" if methods else ""
                symbols.append(f"class {node.name}{suffix}")
    out["imports"] = imports
    if constants:
        out["constants"] = constants
    out["symbols"] = symbols
    return out


def _resolve_solution_ref(ref: Any) -> dict[str, Any] | None:
    """Resolve an official solution ref: iter int/'itN', best/top, fast/compact/distinct, sha prefix, or safe path."""
    solutions = _solutions_internal()
    if not solutions:
        return None
    text = str(ref).strip() if ref is not None else "best"
    low = text.lower()
    if low in ("best", "top"):
        valid = [s for s in solutions if s.get("valid") is True and isinstance(s.get("score"), (int, float))]
        if valid:
            return max(valid, key=lambda s: (float(s["score"]), -(s.get("eval_s") or 10**9)))
        return solutions[-1]
    if low in ("fast", "compact", "distinct"):
        tag = {"fast": "fast_high", "compact": "compact_high", "distinct": "distinct_branch"}[low]
        for s in solutions:
            if tag in (s.get("pareto_tags") or []):
                return s
        for s in solutions:
            if low == "distinct" and isinstance(s.get("sym_jaccard_dist"), (int, float)) and s["sym_jaccard_dist"] > 0:
                return s
        return None
    if isinstance(ref, int) and not isinstance(ref, bool):
        for s in solutions:
            if s.get("iter") == ref:
                return s
        return None
    import re as _re
    m = _re.fullmatch(r"it(\d+)", low)
    if m:
        for s in solutions:
            if s.get("iter") == int(m.group(1)):
                return s
        return None
    if _re.fullmatch(r"[0-9a-f]{7,12}", low):
        for s in solutions:
            sha = str(s.get("sha8") or "")
            if sha and sha.startswith(low):
                return s
        return None
    # path ref: must stay within the workspace and must exist
    ws = _workspace_dir()
    raw = Path(text)
    candidate = raw if raw.is_absolute() else (ws / raw)
    try:
        resolved = candidate.resolve()
        resolved.relative_to(ws.resolve())
    except (ValueError, OSError):
        raise ValueError(f"ref not allowed (outside workspace): {text}")
    if not resolved.is_file():
        raise FileNotFoundError(f"solution file not found: {text}")
    rel = _relative_posix(resolved, ws)
    for s in solutions:
        if str(s.get("archive_file") or "").replace("\\", "/") == rel:
            return dict(s, _resolved_path=rel)
    return {"iter": None, "sha8": None, "archive_file": rel, "_resolved_path": rel}


def _solutions_internal() -> list[dict[str, Any]]:
    snap = state()
    raw = snap.get("solutions")
    if isinstance(raw, list) and raw:
        return [dict(item) for item in raw if isinstance(item, dict)]
    out: list[dict[str, Any]] = []
    for row in official_ledger():
        out.append({
            "iter": row.get("iteration"),
            "sha8": str(row.get("sha256") or "")[:8],
            "parent": row.get("parent"),
            "parent_iter": row.get("parent_iter"),
            "archive_file": row.get("archive_file"),
            "valid": row.get("valid"),
            "decision": row.get("decision"),
            "score": row.get("relative_score", row.get("score")),
            "delta_best": row.get("delta_best"),
            "eval_s": row.get("eval_s"),
            "eval_budget_pct": row.get("eval_budget_pct"),
            "code_bytes": row.get("code_bytes"),
            "diff_added": row.get("diff_added"),
            "diff_removed": row.get("diff_removed"),
            "structure": row.get("structure"),
            "structure_delta": row.get("structure_delta"),
            "change_kind": row.get("change_kind"),
            "pareto_tags": list(row.get("pareto_tags") or []),
            "hypothesis": row.get("hypothesis"),
            "review_pin_ref": row.get("review_pin_ref"),
        })
    return out


@_sdk_tracked("solutions")
def solutions(limit: int | None = None, valid_only: bool = False) -> list[dict[str, Any]]:
    """Official evaluated solution lineage from the read-only state snapshot."""
    rows = _solutions_internal()
    if valid_only:
        rows = [r for r in rows if r.get("valid") is True]
    if limit is not None and limit >= 0:
        return rows[-limit:] if limit > 0 else []
    return rows


def _solution_text(ref: Any) -> tuple[dict[str, Any], str]:
    sol = _resolve_solution_ref(ref)
    if sol is None:
        raise KeyError(f"solution ref not found: {ref}")
    rel = sol.get("_resolved_path") or sol.get("archive_file") or ""
    if not rel:
        raise KeyError(f"solution {ref} has no archive_file")
    ws = _workspace_dir()
    path = (ws / str(rel)).resolve()
    try:
        path.relative_to(ws.resolve())
    except (ValueError, OSError):
        raise ValueError(f"solution path outside workspace: {rel}")
    if not path.is_file():
        raise FileNotFoundError(f"solution archive missing: {rel}")
    return sol, path.read_text(encoding="utf-8", errors="replace")


@_sdk_tracked("solution_view")
def solution_view(ref: int | str = "best") -> dict[str, Any]:
    """Metadata for one solution ref (solution lineage row + file stats)."""
    sol = _resolve_solution_ref(ref)
    if sol is None:
        raise KeyError(f"solution ref not found: {ref}")
    out = {k: v for k, v in sol.items() if k != "_resolved_path"}
    try:
        _s, text = _solution_text(ref)
        out["lines"] = text.count("\n") + (1 if text and not text.endswith("\n") else 0)
        out["chars"] = len(text)
    except (KeyError, FileNotFoundError, ValueError) as err:
        out["error"] = str(err)
    return out


@_sdk_tracked("read_solution")
def read_solution(ref: int | str = "best", *, max_chars: int = 200000) -> str:
    """Read solution source (workspace-relative archive file only)."""
    try:
        _s, text = _solution_text(ref)
    except FileNotFoundError:
        raise
    if max_chars and len(text) > max_chars:
        return text[:max_chars] + f"\n... [truncated at {max_chars} chars]"
    return text


def _top_symbols(text: str) -> list[str]:
    try:
        tree = ast.parse(text)
    except SyntaxError:
        return []
    names: list[str] = []
    for node in tree.body:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            names.append(node.name)
    return names


def _symbol_ranges(text: str) -> dict[str, tuple[int, int]]:
    try:
        tree = ast.parse(text)
    except SyntaxError:
        return {}
    out: dict[str, tuple[int, int]] = {}
    for node in tree.body:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            start = min([node.lineno] + [d.lineno for d in getattr(node, "decorator_list", [])])
            out[node.name] = (start, int(getattr(node, "end_lineno", node.lineno) or node.lineno))
    return out


@_sdk_tracked("diff_solutions")
def diff_solutions(
    ref_a: int | str,
    ref_b: int | str = "best",
    *,
    mode: str = "summary",
    symbol: str | None = None,
    max_lines: int = 200,
) -> dict[str, Any] | str:
    """Compare two official solutions: summary metrics, symbol list, or unified diff."""
    sol_a = _resolve_solution_ref(ref_a)
    sol_b = _resolve_solution_ref(ref_b)
    if sol_a is None:
        raise KeyError(f"solution ref not found: {ref_a}")
    if sol_b is None:
        raise KeyError(f"solution ref not found: {ref_b}")
    _sa, text_a = _solution_text(ref_a)
    _sb, text_b = _solution_text(ref_b)
    syms_a = _top_symbols(text_a)
    syms_b = _top_symbols(text_b)
    added = [s for s in syms_b if s not in syms_a]
    removed = [s for s in syms_a if s not in syms_b]
    changed: list[dict[str, Any]] = []
    ra, rb = _symbol_ranges(text_a), _symbol_ranges(text_b)
    lines_a, lines_b = text_a.splitlines(), text_b.splitlines()
    for name in syms_b:
        if name in ra and name in rb:
            a0, a1 = ra[name]
            b0, b1 = rb[name]
            seg_a = "\n".join(lines_a[a0 - 1:a1])
            seg_b = "\n".join(lines_b[b0 - 1:b1])
            if seg_a != seg_b:
                changed.append({"name": name, "a_lines": [a0, a1], "b_lines": [b0, b1], "delta_lines": (b1 - b0) - (a1 - a0)})
    if mode == "symbols":
        return {"a": sol_a.get("iter") or sol_a.get("sha8"), "b": sol_b.get("iter") or sol_b.get("sha8"),
                "added_symbols": added, "removed_symbols": removed, "changed_symbols": changed}
    if mode == "unified":
        def _seg(text: str, ranges: dict[str, tuple[int, int]]) -> str:
            if not symbol:
                return text
            if symbol not in ranges:
                raise KeyError(f"symbol {symbol} not found; available: {sorted(ranges)[:12]}")
            s0, s1 = ranges[symbol]
            return "\n".join(text.splitlines()[s0 - 1:s1])
        a_seg = _seg(text_a, ra)
        b_seg = _seg(text_b, rb)
        diff_lines = list(difflib.unified_diff(
            a_seg.splitlines(), b_seg.splitlines(),
            fromfile=f"a:{sol_a.get('archive_file') or sol_a.get('iter')}",
            tofile=f"b:{sol_b.get('archive_file') or sol_b.get('iter')}", lineterm=""))
        if max_lines and len(diff_lines) > max_lines:
            diff_lines = diff_lines[:max_lines] + [f"... [truncated at {max_lines} lines]"]
        return "\n".join(diff_lines)
    metrics = ["iter", "sha8", "archive_file", "valid", "decision", "score", "delta_best", "eval_s",
               "eval_budget_pct", "code_bytes", "change_kind", "pareto_tags", "hypothesis"]
    return {
        "mode": "summary",
        "a": {k: sol_a.get(k) for k in metrics},
        "b": {k: sol_b.get(k) for k in metrics},
        "added_symbols": added,
        "removed_symbols": removed,
        "changed_symbols": changed,
        "change_kind": sol_b.get("change_kind"),
        "structure_delta": sol_b.get("structure_delta"),
        "structure_delta_summary": sol_b.get("structure_delta_summary"),
    }


@_sdk_tracked("extract_symbol")
def extract_symbol(ref: int | str, symbol_name: str) -> str:
    """Extract one top-level def/async def/class (decorators included) from an official solution."""
    _s, text = _solution_text(ref)
    try:
        tree = ast.parse(text)
    except SyntaxError as err:
        raise ValueError(f"solution not parseable: {err}")
    names = [node.name for node in tree.body if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef))]
    target = None
    for node in tree.body:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)) and node.name == symbol_name:
            target = node
            break
    if target is None:
        raise KeyError(f"symbol {symbol_name!r} not found; available: {names}")
    lines = text.splitlines()
    start = min([target.lineno] + [d.lineno for d in getattr(target, "decorator_list", [])])
    end = int(getattr(target, "end_lineno", target.lineno) or target.lineno)
    return "\n".join(lines[start - 1:end]) + "\n"


@_sdk_tracked("cost_gain_view")
def cost_gain_view() -> dict[str, Any]:
    """Cost/gain summary across official solution lineage + local evidence."""
    snap = state()
    sols = _solutions_internal()
    per_iter = [{
        "iter": s.get("iter"), "score": s.get("score"), "delta_vs_parent": s.get("delta_vs_parent"),
        "eval_s": s.get("eval_s"), "eval_budget_pct": s.get("eval_budget_pct"),
        "gain_per_100s": s.get("gain_per_100s"), "change_kind": s.get("change_kind"),
        "eval_host_load": s.get("eval_host_load"),
    } for s in sols]
    edit_mix = snap.get("edit_mix") if isinstance(snap.get("edit_mix"), dict) else {}
    anchors = snap.get("pareto_anchors") if isinstance(snap.get("pareto_anchors"), list) else []
    radar = snap.get("radar_frontier") if isinstance(snap.get("radar_frontier"), dict) else {}
    latest_public = next((s.get("public_breakdown") for s in reversed(sols) if s.get("public_breakdown")), None)
    local_rows = _read_local_rows()
    spreads = []
    for row in local_rows[-8:]:
        m = row.get("metrics") if isinstance(row.get("metrics"), dict) else {}
        if isinstance(m.get("spread"), (int, float)):
            spreads.append({"experiment_id": row.get("experiment_id"), "spread": m.get("spread"),
                            "score_median": m.get("score_median")})
    return {
        "per_iter": per_iter,
        "edit_mix": edit_mix,
        "pareto_anchors": anchors,
        "public_breakdown_latest": latest_public,
        "local_spread_recent": spreads,
        "radar_frontier": radar,
    }


def run_health() -> dict[str, Any]:
    """Return objective run-health counters from the read-only state snapshot."""
    rh = state().get("run_health")
    return dict(rh) if isinstance(rh, dict) else {}


def _file_sha256(path: Path) -> str | None:
    """Return SHA-256 hex digest of an existing file, or None if unavailable."""
    try:
        if not path.is_file():
            return None
        h = hashlib.sha256()
        with path.open("rb") as f:
            for chunk in iter(lambda: f.read(65536), b""):
                h.update(chunk)
        return h.hexdigest()
    except OSError:
        return None


def _normalize_bench_command(target: Any) -> list[str] | None:
    """Normalize a string or sequence benchmark target into an argv list for subprocess execution."""
    if callable(target):
        return None
    if isinstance(target, (list, tuple)):
        return [str(x) for x in target]
    if not isinstance(target, str):
        return None
    text = target.strip()
    if not text:
        return []
    if Path(text).is_file() or not any(ch.isspace() for ch in text):
        return [_sys.executable, text]
    parts = _shlex.split(text)
    if parts and parts[0].endswith(".py"):
        return [_sys.executable, *parts]
    return parts


def _resolve_cache_identity(
    kind: str,
    target: Any,
    *,
    extra_params: dict[str, Any],
    artifact: str | None = None,
    cwd: str | Path | None = None,
) -> tuple[str, str] | None:
    """Compute (execution_identity, reuse_key) for script/command targets.

    Callables return None so in-memory closures with mutable state are never auto-cached.
    """
    if callable(target):
        return None
    base_dir = Path(cwd) if cwd is not None else _workspace_dir()
    normalized = _normalize_bench_command(target) if kind == "ctx.run_bench" else None
    parts: list[str] = (
        normalized
        if normalized is not None
        else [str(x) for x in target] if isinstance(target, (list, tuple)) else [str(target)]
    )
    script_hashes: list[dict[str, Any]] = []
    for part in parts:
        cand = Path(part)
        if not cand.is_absolute():
            cand = base_dir / cand
        if cand.suffix == ".py" and cand.is_file():
            digest = _file_sha256(cand)
            if digest:
                script_hashes.append({"path": str(part), "sha256": digest})
    target_hash: str | None = None
    target_ref = artifact or os.environ.get("FRONTIER_TARGET_FILE") or os.environ.get("HARNESS_TARGET_FILE")
    if target_ref:
        tpath = Path(str(target_ref))
        if not tpath.is_absolute():
            tpath = _workspace_dir() / tpath
        target_hash = _file_sha256(tpath)
    exec_id = cache_key({
        "kind": kind,
        "parts": parts,
        "scripts": script_hashes,
        "target_sha256": target_hash,
    })
    rkey = reuse_key(exec_id, params=extra_params, scope="run")
    return exec_id, rkey


@_sdk_tracked("profile")
def profile(target: Any, *args: Any, top_n: int = 12, sort_by: str = "cumtime",
            timeout_s: float = 60.0, cwd: str | Path | None = None,
            use_cache: bool = True) -> dict[str, Any]:
    """Pure-stdlib runtime profiling of a callable or a Python script.

    Callable: profiled in-process with ``cProfile.Profile``.
    Command: ``list[str]`` or a ``str``/``.py`` path; launched with
    ``sys.executable -m cProfile -o <tmp.prof> -s <sort_by>`` under a timeout.
    Returns ``{ok, wall_s, cpu_s, cpu_wall_ratio, host_cpus, top_functions}``.
    """
    import cProfile
    import pstats

    cache_id = _resolve_cache_identity(
        "ctx.profile",
        target,
        extra_params={"args": [str(x) for x in args], "top_n": int(top_n), "sort_by": str(sort_by), "cwd": str(cwd) if cwd is not None else None},
        cwd=cwd,
    ) if use_cache else None
    if cache_id is not None:
        _, _rkey = cache_id
        try:
            _hit = cache_get("reuse", _rkey)
            if _hit.get("hit") and isinstance(_hit.get("value"), dict):
                return {**_hit["value"], "cache_hit": True, "reuse_key": _rkey, "result_ref": f"reuse:{_rkey}"}
        except Exception:  # noqa: BLE001 - cache lookup must not break profiling
            pass

    wall_started = _time.perf_counter()
    cpu_started = _time.process_time()
    out_path: Path | None = None
    ok = True
    error: str | None = None
    try:
        if callable(target):
            prof = cProfile.Profile()
            prof.enable()
            try:
                target(*args)
            finally:
                prof.disable()
            fd, name = _tempfile.mkstemp(suffix=".prof")
            os.close(fd)
            out_path = Path(name)
            prof.dump_stats(str(out_path))
        else:
            fd, name = _tempfile.mkstemp(suffix=".prof")
            os.close(fd)
            out_path = Path(name)
            if isinstance(target, (list, tuple)):
                _exes = {str(_sys.executable).lower(), "python", "python3", "py"}
                _parts = [str(x) for x in target]
                _probe = Path(_parts[0]).name.lower() if _parts else ""
                if _probe == "python" or _probe == "python3" or _probe == "py" or _probe.endswith(".exe"):
                    _rest = _parts[1:]
                elif len(_parts) >= 2 and _parts[1] == "-m":
                    _script = (_parts[2] if len(_parts) > 2 else "")
                    if not _script.endswith(".py"):
                        raise ValueError("profile command must run a .py script (python <script.py> [args])")
                    _rest = [_script, *_parts[3:]]
                elif len(_parts) >= 2 and (_parts[1].endswith(".py") or Path(_parts[1]).exists()):
                    _rest = _parts[1:]
                else:
                    _rest = _parts
                cmd = [_sys.executable, "-m", "cProfile", "-o", str(out_path), "-s", sort_by] + _rest
            else:
                target_path = Path(str(target))
                if not target_path.exists() and (cwd is None or not (Path(cwd) / target_path).exists()):
                    raise FileNotFoundError(f"profile target not found: {target}")
                cmd = [_sys.executable, "-m", "cProfile", "-o", str(out_path), "-s", sort_by, str(target_path)] + [str(x) for x in args]
            proc = _subprocess.run(cmd, capture_output=True, text=True, timeout=timeout_s, cwd=str(cwd) if cwd else None)
            if proc.returncode != 0:
                ok = False
                error = (proc.stderr or proc.stdout or f"exit {proc.returncode}")[:300]
        top: list[dict[str, Any]] = []
        if ok and out_path is not None and out_path.exists():
            stats = pstats.Stats(str(out_path))
            entries = []
            for (filename, lineno, func), (cc, nc, tt, ct, _callers) in stats.stats.items():
                entries.append({
                    "func": func, "file": filename, "line": lineno,
                    "calls": int(nc), "tottime_s": round(float(tt), 4), "cumtime_s": round(float(ct), 4),
                })
            if sort_by == "tottime":
                entries.sort(key=lambda e: e["tottime_s"], reverse=True)
            else:
                entries.sort(key=lambda e: e["cumtime_s"], reverse=True)
            total_ct = sum(e["cumtime_s"] for e in entries) or 1.0
            for e in entries[:max(1, int(top_n))]:
                e["pct_cum"] = round(e["cumtime_s"] / total_ct * 100.0, 1)
                top.append(e)
        wall = round(_time.perf_counter() - wall_started, 4)
        cpu = round(max(0.0, _time.process_time() - cpu_started), 4)
        cpus = None
        try:
            cpus = int(os.cpu_count()) if os.cpu_count() else None
        except Exception:  # noqa: BLE001
            cpus = None
        ratio = round(cpu / wall, 3) if cpu and wall > 0 else None
        out_dict = {
            "ok": ok, "wall_s": wall, "cpu_s": cpu, "cpu_wall_ratio": ratio,
            "host_cpus": cpus, "top_functions": top, **({"error": error} if error else {}),
        }
        if ok and cache_id is not None:
            _exec_id, _rkey = cache_id
            try:
                cache_put("reuse", _rkey, dict(out_dict), meta={"source": "ctx.profile", "execution_identity": _exec_id})
            except Exception:  # noqa: BLE001 - cache write must not break profiling
                pass
            out_dict.update({"cache_hit": False, "reuse_key": _rkey, "result_ref": f"reuse:{_rkey}"})
        return out_dict
    except _subprocess.TimeoutExpired:
        return {"ok": False, "wall_s": round(_time.perf_counter() - wall_started, 4), "cpu_s": None,
                "cpu_wall_ratio": None, "host_cpus": None, "top_functions": [],
                "error": f"timeout after {timeout_s}s"}
    except Exception as err:  # noqa: BLE001
        return {"ok": False, "wall_s": round(_time.perf_counter() - wall_started, 4), "cpu_s": None,
                "cpu_wall_ratio": None, "host_cpus": None, "top_functions": [], "error": str(err)[:300]}
    finally:
        try:
            if out_path is not None and out_path.exists():
                out_path.unlink()
        except OSError:
            pass


def _structure_snapshot(text: str, *, suffix: str = ".py") -> dict[str, Any]:
    """Pure-stdlib AST structure snapshot for lineage comparison."""
    raw = text or ""
    out: dict[str, Any] = {
        "lines": raw.count("\n") + (1 if raw and not raw.endswith("\n") else 0),
        "bytes": len(raw.encode("utf-8", errors="replace")),
    }
    if suffix and suffix != ".py":
        return out
    try:
        tree = ast.parse(raw)
    except SyntaxError as err:
        out["parse_error"] = str(err)[:120]
        return out
    imports: list[str] = []
    for node in tree.body:
        if isinstance(node, ast.Import):
            for alias in node.names:
                name = alias.name.split(".")[0]
                if name and name not in imports:
                    imports.append(name)
        elif isinstance(node, ast.ImportFrom) and node.module:
            name = node.module.split(".")[0]
            if name and name not in imports:
                imports.append(name)
    constants: dict[str, str] = {}
    for node in tree.body:
        if isinstance(node, ast.Assign) and len(node.targets) == 1 and isinstance(node.targets[0], ast.Name):
            name = node.targets[0].id
            if name.isupper() and len(constants) < 12:
                val = node.value
                if isinstance(val, ast.Constant) and isinstance(val.value, (int, float, bool, str)) or (isinstance(val, ast.Constant) and val.value is None):
                    if isinstance(val.value, str) and len(val.value) > 24:
                        continue
                    constants[name] = repr(val.value)
    symbols: list[dict[str, Any]] = []
    for node in tree.body:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)) and len(symbols) < 24:
            body_dump = ast.dump(node, include_attributes=False)
            symbols.append({
                "kind": "class" if isinstance(node, ast.ClassDef) else "def",
                "name": node.name,
                "sig": "(" + ", ".join(a.arg for a in node.args.args) + ")" if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) else node.name,
                "lines": [node.lineno, getattr(node, "end_lineno", node.lineno)],
                "body_hash": hashlib.sha256(body_dump.encode("utf-8")).hexdigest()[:8],
            })
    out.update({"imports": imports, "constants": constants, "symbols": symbols})
    return out


def _compute_structure_delta(parent_struct: dict[str, Any] | None, cur_struct: dict[str, Any] | None,
                             diff_added: int | None = None, diff_removed: int | None = None) -> dict[str, Any]:
    """Domain-agnostic change classification: initial/constants_only/body_edit/structural_edit."""
    cur = cur_struct if isinstance(cur_struct, dict) else {}
    parent = parent_struct if isinstance(parent_struct, dict) else None
    cur_syms = {str(s.get("name")): s for s in (cur.get("symbols") or []) if isinstance(s, dict)}
    if not parent or not parent.get("symbols"):
        return {"change_kind": "initial", "added_symbols": sorted(cur_syms), "removed_symbols": [],
                "changed_symbols": [], "changed_constants": {}, "added_imports": list(cur.get("imports") or []),
                "diff_added": diff_added, "diff_removed": diff_removed}
    parent_syms = {str(s.get("name")): s for s in (parent.get("symbols") or []) if isinstance(s, dict)}
    added = sorted(k for k in cur_syms if k not in parent_syms)
    removed = sorted(k for k in parent_syms if k not in cur_syms)
    changed = sorted(k for k in cur_syms if k in parent_syms and cur_syms[k].get("body_hash") != parent_syms[k].get("body_hash"))
    pconst = parent.get("constants") or {}
    cconst = cur.get("constants") or {}
    changed_constants: dict[str, list[Any]] = {}
    for key in sorted(set(pconst) | set(cconst)):
        if pconst.get(key) != cconst.get(key):
            changed_constants[key] = [pconst.get(key), cconst.get(key)]
    pimports = set(parent.get("imports") or [])
    added_imports = [i for i in (cur.get("imports") or []) if i not in pimports]
    total_diff = int(diff_added or 0) + int(diff_removed or 0)
    parent_lines = max(1, int(parent.get("lines") or 0))
    if added or removed or added_imports or (len(changed) >= 2 and total_diff / parent_lines >= 0.25):
        kind = "structural_edit"
    elif not changed and not changed_constants:
        kind = "body_edit"
    elif not changed:
        kind = "constants_only"
    else:
        kind = "body_edit"
    return {"change_kind": kind, "added_symbols": added[:12], "removed_symbols": removed[:12],
            "changed_symbols": changed[:12], "changed_constants": dict(list(changed_constants.items())[:8]),
            "added_imports": added_imports[:12], "diff_added": diff_added, "diff_removed": diff_removed}


def _sample_host_load() -> dict[str, Any]:
    """Cross-platform host load sample (no third-party deps; Windows -> load_1m None)."""
    out: dict[str, Any] = {"load_1m": None, "host_cpus": None}
    try:
        getload = getattr(os, "getloadavg", None)
        if callable(getload):
            try:
                out["load_1m"] = round(float(getload()[0]), 3)
            except Exception:  # noqa: BLE001
                out["load_1m"] = None
    except Exception:  # noqa: BLE001
        pass
    try:
        cpus = os.cpu_count()
        out["host_cpus"] = int(cpus) if cpus else None
    except Exception:  # noqa: BLE001
        out["host_cpus"] = None
    return out


@_sdk_tracked("run_bench")
def run_bench(target: Any, *, repeats: int = 3, timeout_s: float = 60.0,
              parse_fn: Any = None, hypothesis: str = "", artifact: str | None = None,
              branch: str | None = None, lever_class: str | None = None,
              auto_log: bool = True, verdict: str | None = None,
              conclusion: str = "", use_cache: bool = True) -> dict[str, Any]:
    """Repeat a benchmark target N times and summarize score/time statistics.

    Quick usage: ``ctx.run_bench("work/bench.py", repeats=3)`` or
    ``ctx.run_bench("work/bench.py --fast", repeats=3)`` (or pass a command
    ``list[str]`` / callable). Results are automatically cached in
    ``.harness_cache/reuse/`` (``use_cache=True``) keyed by script + target
    SHA-256 + parameters.

    ``target`` is a callable, or a command ``list[str]`` / ``str``. Per-repeat
    results are normalized to ``{"score": float, "elapsed_s": float, "cases": {...}}``:
    int/float -> score; dict with "score" (+ optional "cases"); dict of
    ``{case_id: number | {score, elapsed_s}}``. Subprocess stdout is parsed by
    ``parse_fn`` when given, else as JSON (last line, then whole output).
    Auto-logs to the local ledger (``source="local_agent"``) when ``auto_log``.
    """
    n = max(1, int(repeats or 1))
    cache_id = _resolve_cache_identity(
        "ctx.run_bench",
        target,
        extra_params={"repeats": n, "has_parse_fn": parse_fn is not None},
        artifact=artifact,
    ) if (use_cache and parse_fn is None) else None
    if cache_id is not None:
        _, _rkey = cache_id
        try:
            _hit = cache_get("reuse", _rkey)
            if _hit.get("hit") and isinstance(_hit.get("value"), dict):
                return {**_hit["value"], "cache_hit": True, "reuse_key": _rkey, "result_ref": f"reuse:{_rkey}"}
        except Exception:  # noqa: BLE001 - cache lookup must not break benchmark
            pass
    wall_started = _time.perf_counter()
    cpu_started = _time.process_time()
    if not isinstance(target, str):
        try:
            _inferred_artifact = getattr(target, "__code__", None)
            if artifact is None and _inferred_artifact is not None:
                artifact = _inferred_artifact.co_filename
        except Exception:  # noqa: BLE001
            pass
    sampled = _sample_host_load()
    if callable(target):
        call_fn = lambda: target()  # noqa: E731
        is_cmd = False
    else:
        cmd_argv = _normalize_bench_command(target)
        if not cmd_argv:
            raise ValueError("benchmark target command is empty")
        call_fn = lambda _argv=cmd_argv: _subprocess.run(_argv, capture_output=True, text=True, timeout=timeout_s)  # noqa: E731
        is_cmd = True

    def _normalize(raw: Any, elapsed_s: float) -> dict[str, Any]:
        score: float | None = None
        cases: dict[str, Any] = {}
        if isinstance(raw, bool):
            raise ValueError("benchmark returned bool")
        if isinstance(raw, (int, float)):
            score = float(raw)
        elif isinstance(raw, dict):
            if "score" in raw and isinstance(raw["score"], (int, float)) and not isinstance(raw["score"], bool):
                score = float(raw["score"])
                cases = raw.get("cases") if isinstance(raw.get("cases"), dict) else {}
            else:
                cases = raw
        else:
            raise ValueError(f"unsupported benchmark result type: {type(raw).__name__}")
        norm_cases: dict[str, dict[str, Any]] = {}
        for key, val in cases.items():
            if isinstance(val, (int, float)) and not isinstance(val, bool):
                norm_cases[str(key)] = {"score": float(val), "elapsed_s": elapsed_s}
            elif isinstance(val, dict):
                norm_cases[str(key)] = {
                    "score": float(val["score"]) if isinstance(val.get("score"), (int, float)) and not isinstance(val.get("score"), bool) else None,
                    "elapsed_s": float(val.get("elapsed_s", val.get("elapsed", elapsed_s)) or 0.0) if isinstance(val.get("elapsed_s", val.get("elapsed", elapsed_s)), (int, float)) else elapsed_s,
                }
        return {"score": score, "elapsed_s": elapsed_s, "cases": norm_cases}

    samples: list[dict[str, Any]] = []
    sample_elapsed: list[float] = []
    errors: list[str] = []
    for _ in range(n):
        t0 = _time.monotonic()
        try:
            raw = call_fn()
            elapsed = _time.monotonic() - t0
            if is_cmd:
                if isinstance(raw, _subprocess.CompletedProcess):
                    if raw.returncode != 0:
                        raise RuntimeError((raw.stderr or raw.stdout or f"exit {raw.returncode}")[:300])
                    out = (raw.stdout or "").strip()
                    if parse_fn is not None:
                        raw = parse_fn(out)
                    else:
                        try:
                            raw = json.loads(out.splitlines()[-1]) if out else None
                        except Exception:
                            try:
                                raw = json.loads(out)
                            except Exception:
                                raw = None
                else:
                    raw = parse_fn(raw) if parse_fn is not None else raw
            samples.append(_normalize(raw, elapsed))
            sample_elapsed.append(elapsed)
        except _subprocess.TimeoutExpired:
            errors.append(f"timeout after {timeout_s}s")
        except Exception as err:  # noqa: BLE001
            errors.append(str(err)[:200])
    ok = not errors and bool(samples)
    scores = [s["score"] for s in samples if s.get("score") is not None]
    score_stats: dict[str, Any] = {}
    if scores:
        score_stats = {
            "median": round(_statistics.median(scores), 6),
            "min": min(scores), "max": max(scores),
            "spread": round(max(scores) - min(scores), 6),
            "stdev": round(_statistics.pstdev(scores), 6) if len(scores) > 1 else 0.0,
        }
    per_case: dict[str, list[dict[str, Any]]] = {}
    for s in samples:
        for key, val in (s.get("cases") or {}).items():
            per_case.setdefault(key, []).append(val)
    case_stats: dict[str, Any] = {}
    total_case_time = sum(float(v.get("elapsed_s") or 0.0) for vals in per_case.values() for v in vals) or 1.0
    for key, vals in per_case.items():
        cs = [v["score"] for v in vals if v.get("score") is not None]
        et = [float(v.get("elapsed_s") or 0.0) for v in vals]
        entry: dict[str, Any] = {
            "elapsed_median_s": round(_statistics.median(et), 4) if et else None,
            "time_share_pct": round(sum(et) / total_case_time * 100.0, 1),
        }
        if cs:
            entry.update({"median": round(_statistics.median(cs), 4), "spread": round(max(cs) - min(cs), 4),
                          "min": min(cs), "max": max(cs)})
        case_stats[key] = entry
    scored_cases = [k for k, v in case_stats.items() if isinstance(v.get("median"), (int, float))]
    worst = sorted(scored_cases, key=lambda k: (case_stats[k]["median"], -case_stats[k].get("spread", 0.0)))[:5]
    slowest = sorted(case_stats.keys(), key=lambda k: -(case_stats[k].get("elapsed_median_s") or 0.0))[:5]
    wall = round(_time.perf_counter() - wall_started, 4)
    cpu = round(max(0.0, _time.process_time() - cpu_started), 4)
    cpus = None
    try:
        cpus = int(os.cpu_count()) if os.cpu_count() else None
    except Exception:  # noqa: BLE001
        cpus = None
    result: dict[str, Any] = {
        "ok": ok, "repeats": n, "completed": len(samples),
        "wall_s": wall, "cpu_s": cpu, "host_cpus": cpus,
        "host_load": sampled,
        "score_stats": score_stats,
        "case_stats": case_stats, "worst_cases": worst, "slowest_cases": slowest,
        "samples": [{"score": s["score"], "elapsed_s": round(s["elapsed_s"], 4)} for s in samples],
        "errors": errors,
    }
    if not ok:
        result["verdict"] = "invalid" if verdict is None else verdict
    elif verdict is not None:
        result["verdict"] = verdict
    _error_tail = (errors[-1][:200] if errors else None)
    metrics: dict[str, Any] = {
        "repeats": n, "wall_s": wall,
        "score_median": score_stats.get("median"), "spread": score_stats.get("spread"),
        "host_load": sampled,
        **({"errors": errors[:5]} if errors else {}),
    }
    if artifact is None:
        try:
            artifact = getattr(target, "__code__", None).co_filename
        except Exception:  # noqa: BLE001
            artifact = None
    if artifact is None:
        try:
            artifact = os.environ.get("HARNESS_TARGET_FILE") or os.environ.get("FRONTIER_TARGET_FILE") or None
        except Exception:  # noqa: BLE001
            artifact = None
    if artifact is None and branch:
        artifact = branch
    _structure_delta_best = None
    if artifact:
        try:
            _resolved = _resolve_solution_ref(artifact)
            _p = _resolved.get("_resolved_path") if isinstance(_resolved, dict) else None
            _cur_path = (Path(artifact) if Path(artifact).is_absolute() else (_workspace_dir() / str(artifact))) if _p is None else (_workspace_dir() / str(_p))
            if _cur_path.is_file():
                _text = _cur_path.read_text(encoding="utf-8", errors="replace")
                _snap = _structure_snapshot(_text)
                _best_path = _solution_text("best")[0] if False else None
                try:
                    _best_sol = _resolve_solution_ref("best")
                except Exception:  # noqa: BLE001
                    _best_sol = None
                _best_archive = _best_sol.get("archive_file") if isinstance(_best_sol, dict) else None
                _best_path = (_workspace_dir() / str(_best_archive)) if _best_archive else None
                _parent_snap = _structure_snapshot(_best_path.read_text(encoding="utf-8", errors="replace")) if _best_path is not None and _best_path.is_file() else None
                _structure_delta_best = _compute_structure_delta(_parent_snap, _snap, None, None)
        except Exception:  # noqa: BLE001 - best-effort enrichment only
            _structure_delta_best = None
    if _structure_delta_best is not None:
        result["structure_delta_vs_best"] = _structure_delta_best
        metrics["change_kind"] = _structure_delta_best.get("change_kind")
    if auto_log:
        try:
            row = log_experiment(
                hypothesis=hypothesis or "ctx.run_bench",
                artifact=artifact or (target if isinstance(target, str) else None),
                lever_class=lever_class,
                metrics=metrics,
                verdict=result.get("verdict") or ("inconclusive" if ok and not score_stats else ("improved" if ok and score_stats else "invalid")),
                conclusion=conclusion or (f"ok={ok} median={score_stats.get('median')} spread={score_stats.get('spread')} wall={wall}s"
                                          + (f" error={_error_tail}" if _error_tail else "")),
                refuted=False,
                next_step="",
                branch=branch,
                auto_logged=True,
                bench={k: result[k] for k in ("repeats", "wall_s", "score_stats", "worst_cases", "slowest_cases",
                                               "case_stats", "host_load", "structure_delta_vs_best") if k in result},
            )
            result["logged_experiment_id"] = row.get("experiment_id") if isinstance(row, dict) else None
        except Exception as err:  # noqa: BLE001 - logging must not break the benchmark
            result.setdefault("errors", []).append(f"log_experiment failed: {err}"[:200])
    if ok and cache_id is not None:
        _exec_id, _rkey = cache_id
        try:
            cache_put("reuse", _rkey, dict(result), meta={"source": "ctx.run_bench", "execution_identity": _exec_id})
        except Exception:  # noqa: BLE001 - cache write must not break benchmark
            pass
        result.update({"cache_hit": False, "reuse_key": _rkey, "result_ref": f"reuse:{_rkey}"})
    return result


def _cache_dir() -> Path:
    raw = os.environ.get("HARNESS_CACHE_DIR") or ""
    if raw.strip():
        return Path(raw.strip())
    return _workspace_dir() / _DEFAULT_CACHE_NAME


def _safe_cache_part(raw: str, label: str) -> str:
    text = str(raw or "").strip()
    if not text:
        raise ValueError(f"{label} must be a non-empty string")
    if ".." in text or "/" in text or "\\" in text:
        raise ValueError(f"{label} must not contain path separators or '..': {text!r}")
    if _SAFE_PART_RE.match(text) and len(text) <= 96 and text not in (".", ".."):
        return text
    digest = hashlib.sha256(text.encode("utf-8")).hexdigest()[:24]
    prefix = _re.sub(r"[^A-Za-z0-9_-]", "_", text)[:32].strip("_") or label
    return f"{prefix}_{digest}"


def _cache_entry_path(ns: str, key: str) -> Path:
    base = _cache_dir().resolve()
    ns_dir = (base / _safe_cache_part(ns, "namespace")).resolve()
    entry_path = (ns_dir / f"{_safe_cache_part(key, 'key')}.json").resolve()
    if base not in entry_path.parents:
        raise ValueError("cache path escaped cache root")
    return entry_path


def _is_cache_expired(env: dict[str, Any], now_epoch: float | None = None) -> bool:
    ttl = env.get("ttl_s")
    if ttl is None:
        return False
    try:
        ttl_val = float(ttl)
        updated_epoch = float(env.get("updated_epoch", 0.0))
    except (TypeError, ValueError):
        return False
    if ttl_val < 0:
        return False
    now = _time.time() if now_epoch is None else now_epoch
    return (now - updated_epoch) > ttl_val


def cache_key(value: Any) -> str:
    """Compute a deterministic SHA-256 cache key for bytes, str, or JSON data."""
    if isinstance(value, (bytes, bytearray)):
        payload = bytes(value)
    elif isinstance(value, str):
        payload = value.encode("utf-8")
    else:
        payload = json.dumps(
            value, sort_keys=True, separators=(",", ":"), ensure_ascii=False, default=str
        ).encode("utf-8")
    return hashlib.sha256(payload).hexdigest()


def execution_identity(artifact_hash: str | None = None, equivalence_key: str | None = None) -> str | None:
    """Reuse identity: an explicit adapter equivalence key wins; otherwise the artifact hash."""
    eq = str(equivalence_key).strip() if isinstance(equivalence_key, str) else ""
    if eq:
        return eq
    art = str(artifact_hash).strip() if isinstance(artifact_hash, str) else ""
    return art or None


def reuse_key(
    execution_identity_value: str,
    *,
    input_version: Any = None,
    params: Any = None,
    seed: Any = None,
    env_version: Any = None,
    evaluator_version: Any = None,
    scope: str | None = "run",
) -> str:
    """Deterministic key: executionIdentity + input_version + params + seed + env_version
    + evaluator_version + scope. Any changed component yields a different key (a miss)."""
    eid = str(execution_identity_value or "").strip()
    if not eid:
        raise ValueError("execution_identity must be non-empty")
    payload = {
        "execution_identity": eid,
        "input_version": input_version,
        "params": params,
        "seed": seed,
        "env_version": env_version,
        "evaluator_version": evaluator_version,
        "scope": str(scope or "run").strip() or "run",
    }
    return cache_key(payload)


def cache_reuse(
    execution_identity_value: str,
    compute: Any,
    *,
    ns: str = "reuse",
    input_version: Any = None,
    params: Any = None,
    seed: Any = None,
    env_version: Any = None,
    evaluator_version: Any = None,
    scope: str | None = "run",
    meta: dict[str, Any] | None = None,
    ttl_s: float | None = None,
) -> dict[str, Any]:
    """Explicit ctx.cache_* reuse boundary: return a cached result on a reuse-key hit,
    otherwise call ``compute()`` and persist its result. No agent field is required;
    callers opt in by calling this helper instead of recomputing."""
    key = reuse_key(
        execution_identity_value,
        input_version=input_version,
        params=params,
        seed=seed,
        env_version=env_version,
        evaluator_version=evaluator_version,
        scope=scope,
    )
    got = cache_get(ns, key)
    result_ref = f"reuse:{key}"
    if got.get("hit"):
        return {
            "hit": True,
            "reuse_hit": True,
            "ns": ns,
            "key": key,
            "value": got.get("value"),
            "result_ref": result_ref,
            "provenance": got.get("provenance"),
        }
    if not callable(compute):
        raise TypeError("compute must be callable")
    value = compute()
    merged_meta: dict[str, Any] = {
        "boundary": "ctx.cache_reuse",
        "reuse_key": key,
        "execution_identity": str(execution_identity_value),
        "scope": str(scope or "run").strip() or "run",
    }
    if isinstance(meta, dict):
        merged_meta.update(meta)
    put = cache_put(ns, key, value, meta=merged_meta, ttl_s=ttl_s, scope=scope or "run")
    return {
        "hit": False,
        "reuse_hit": False,
        "ns": ns,
        "key": key,
        "value": value,
        "result_ref": result_ref,
        "provenance": put.get("provenance"),
    }


def _cache_event_log_path() -> Path | None:
    """Return the JSONL event log path for fail-open cache put/get telemetry."""
    raw = os.environ.get("HARNESS_CACHE_EVENT_LOG") or ""
    if raw.strip():
        return Path(raw.strip())
    return _cache_dir() / ".cache_events.jsonl"


def _record_cache_event(
    op: str,
    ns: str,
    key: str,
    *,
    hit: bool | None = None,
    expired: bool = False,
    bytes_written: int | None = None,
) -> None:
    """Append a compact cache operation record (fail-open; never breaks callers)."""
    try:
        log_path = _cache_event_log_path()
        if log_path is None:
            return
        explicit = bool((os.environ.get("HARNESS_CACHE_EVENT_LOG") or "").strip())
        if not log_path.parent.is_dir():
            if not explicit:
                return
            log_path.parent.mkdir(parents=True, exist_ok=True)
        rec: dict[str, Any] = {
            "op": str(op),
            "actor": (os.environ.get("HARNESS_ACTOR") or "task").strip() or "task",
            "ns": str(ns),
            "key": str(key),
            "iteration": _current_iteration(),
            "ts_ms": int(_time.time() * 1000),
        }
        if hit is not None:
            rec["hit"] = bool(hit)
        if expired:
            rec["expired"] = True
        if bytes_written is not None:
            rec["bytes"] = int(bytes_written)
        with log_path.open("a", encoding="utf-8") as fh:
            fh.write(json.dumps(rec, ensure_ascii=True) + "\n")
    except Exception:  # noqa: BLE001 - telemetry must be fail-open
        pass


def cache_put(
    ns: str,
    key: str,
    value: Any,
    *,
    meta: dict[str, Any] | None = None,
    ttl_s: float | None = None,
    ledger_ref: str | None = None,
    receipt_ref: str | None = None,
    source_artifact: str | None = None,
    version: str | int | None = None,
    scope: str = "run",
) -> dict[str, Any]:
    """Atomically store a derived cache entry with provenance under HARNESS_CACHE_DIR."""
    if ttl_s is not None and (not isinstance(ttl_s, (int, float)) or isinstance(ttl_s, bool) or ttl_s < 0):
        raise ValueError("ttl_s must be a non-negative number or None")
    entry_path = _cache_entry_path(ns, key)
    entry_path.parent.mkdir(parents=True, exist_ok=True)
    now_epoch = _time.time()
    now_iso = _dt.datetime.fromtimestamp(now_epoch, tz=_dt.timezone.utc).isoformat(timespec="seconds")
    created_at = now_iso
    if entry_path.is_file():
        try:
            old = json.loads(entry_path.read_text(encoding="utf-8", errors="replace"))
            if isinstance(old, dict) and isinstance(old.get("created_at"), str):
                created_at = old["created_at"]
        except (OSError, json.JSONDecodeError):
            pass
    norm_scope = str(scope or "run").strip() or "run"
    provenance = {
        "ledger_ref": ledger_ref,
        "receipt_ref": receipt_ref,
        "source_artifact": source_artifact,
        "version": version,
        "iteration": _current_iteration(),
        "actor": (os.environ.get("HARNESS_ACTOR") or "task").strip() or "task",
    }
    envelope: dict[str, Any] = {
        "ns": str(ns),
        "key": str(key),
        "value": value,
        "meta": dict(meta) if isinstance(meta, dict) else {},
        "scope": norm_scope,
        "provenance": provenance,
        "created_at": created_at,
        "updated_at": now_iso,
        "updated_epoch": now_epoch,
        "ttl_s": float(ttl_s) if ttl_s is not None else None,
    }
    encoded = json.dumps(envelope, ensure_ascii=False, allow_nan=False, default=str).encode("utf-8")
    fd, tmp_name = _tempfile.mkstemp(prefix=".tmp_", suffix=".json", dir=str(entry_path.parent))
    try:
        with os.fdopen(fd, "wb") as fh:
            fh.write(encoded)
            fh.flush()
        os.replace(tmp_name, entry_path)
    except BaseException:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise
    _record_cache_event("put", str(ns), str(key), bytes_written=len(encoded))
    return {
        "ok": True,
        "ns": str(ns),
        "key": str(key),
        "path": _relative_posix(entry_path, _workspace_dir()),
        "scope": norm_scope,
        "meta": envelope["meta"],
        "provenance": provenance,
        "updated_at": now_iso,
        "ttl_s": envelope["ttl_s"],
        "bytes": len(encoded),
    }


def cache_get(ns: str, key: str, default: Any = None) -> dict[str, Any]:
    """Read a derived cache entry envelope; expired or missing entries return hit=False."""
    entry_path = _cache_entry_path(ns, key)
    if not entry_path.is_file():
        _record_cache_event("get", str(ns), str(key), hit=False)
        return {
            "hit": False,
            "expired": False,
            "ns": str(ns),
            "key": str(key),
            "value": default,
            "meta": None,
            "provenance": None,
        }
    try:
        env = json.loads(entry_path.read_text(encoding="utf-8", errors="replace"))
    except (OSError, json.JSONDecodeError):
        _record_cache_event("get", str(ns), str(key), hit=False)
        return {
            "hit": False,
            "expired": False,
            "ns": str(ns),
            "key": str(key),
            "value": default,
            "meta": None,
            "provenance": None,
        }
    if not isinstance(env, dict):
        _record_cache_event("get", str(ns), str(key), hit=False)
        return {
            "hit": False,
            "expired": False,
            "ns": str(ns),
            "key": str(key),
            "value": default,
            "meta": None,
            "provenance": None,
        }
    if _is_cache_expired(env):
        _record_cache_event("get", str(env.get("ns", ns)), str(env.get("key", key)), hit=False, expired=True)
        return {
            "hit": False,
            "expired": True,
            "ns": str(env.get("ns", ns)),
            "key": str(env.get("key", key)),
            "value": default,
            "meta": env.get("meta"),
            "provenance": env.get("provenance"),
            "updated_at": env.get("updated_at"),
        }
    _record_cache_event("get", str(env.get("ns", ns)), str(env.get("key", key)), hit=True)
    return {
        "hit": True,
        "expired": False,
        "ns": str(env.get("ns", ns)),
        "key": str(env.get("key", key)),
        "value": env.get("value", default),
        "meta": env.get("meta"),
        "provenance": env.get("provenance"),
        "scope": env.get("scope", "run"),
        "created_at": env.get("created_at"),
        "updated_at": env.get("updated_at"),
        "ttl_s": env.get("ttl_s"),
    }


def cache_list(
    ns: str | None = None,
    *,
    prefix: str | None = None,
    include_expired: bool = False,
) -> list[dict[str, Any]]:
    """List cache entry metadata (without loading values into the result)."""
    base = _cache_dir()
    if not base.is_dir():
        return []
    if ns is not None:
        ns_dirs = [base / _safe_cache_part(ns, "namespace")]
    else:
        ns_dirs = [p for p in sorted(base.iterdir()) if p.is_dir() and not p.name.startswith(".tmp_")]
    now_epoch = _time.time()
    items: list[dict[str, Any]] = []
    for ns_dir in ns_dirs:
        if not ns_dir.is_dir():
            continue
        for fp in sorted(ns_dir.glob("*.json")):
            if fp.name.startswith(".tmp_"):
                continue
            try:
                raw_bytes = fp.stat().st_size
                env = json.loads(fp.read_text(encoding="utf-8", errors="replace"))
            except (OSError, json.JSONDecodeError):
                continue
            if not isinstance(env, dict):
                continue
            entry_ns = str(env.get("ns", ns_dir.name))
            entry_key = str(env.get("key", fp.stem))
            if prefix is not None and not entry_key.startswith(prefix):
                continue
            expired = _is_cache_expired(env, now_epoch)
            if expired and not include_expired:
                continue
            items.append({
                "ns": entry_ns,
                "key": entry_key,
                "meta": env.get("meta") if isinstance(env.get("meta"), dict) else {},
                "provenance": env.get("provenance") if isinstance(env.get("provenance"), dict) else {},
                "scope": env.get("scope", "run"),
                "updated_at": env.get("updated_at"),
                "expired": expired,
                "bytes": raw_bytes,
            })
    items.sort(key=lambda r: (r["ns"], r["key"]))
    return items


def cache_delete(ns: str, key: str) -> bool:
    """Delete a cache entry if present; returns True when removed."""
    entry_path = _cache_entry_path(ns, key)
    if not entry_path.is_file():
        return False
    try:
        entry_path.unlink()
        return True
    except OSError:
        return False


def cache_summary() -> dict[str, Any]:
    """Return a compact summary of the workspace derived cache."""
    entries = cache_list(include_expired=True)
    namespaces = sorted({e["ns"] for e in entries})
    expired_entries = sum(1 for e in entries if e["expired"])
    active_entries = len(entries) - expired_entries
    timestamps = [e["updated_at"] for e in entries if isinstance(e.get("updated_at"), str)]
    return {
        "cache_dir": str(_cache_dir()),
        "namespaces": namespaces,
        "total_entries": active_entries,
        "expired_entries": expired_entries,
        "last_updated_at": max(timestamps) if timestamps else None,
    }


# Mirrors packages/cognitive-harness/src/kernel/workflow_abi.d.ts and the bindings built in
# layered_orchestration_worker.ts. help() has no host call site, so this text reaches the Agent only
# when it asks; the outer-code surface is otherwise invisible from the Python side, which can publish
# an orchestration but cannot execute one.
_WORKFLOW_CTX_REFERENCE = (
    "\nOuter code: ctx.revise('orchestration', name, body=\"// workflow-ts-v1 ...\") publishes a program the host runs\n"
    "around your turns. Export any of solveStep(ctx) / beforeSubmit(candidate, ctx) / afterSettle(outcome, ctx).\n"
    "Its ctx (TypeScript, not this module; types pre-bound, imports rejected):\n"
    "  reads, no op charged: ctx.state() | ctx.components(kind?, {role?, readonly?}) | ctx.matched('skill'|'prompt')\n"
    "    ctx.signals() -> {toolName: {role, version?, sequence?, status, output?, error?, fires?, firedAt?, firedThisUnit?}}\n"
    "    ctx.signal(name) -> bool  # that detector last ran ok and set output.fired === true\n"
    "    ctx.incubations() -> [{input_sequence, dir, seeded, wrote}]  # last 8 isolated consult rounds\n"
    "    ctx.recall() -> object  # what remember() last stored, {} when never written; also readable here as ctx.task_state()['policy_state']\n"
    "  awaited ops, 16 per entrypoint call: ctx.remember(obj) (whole-state replace, <=4096 UTF-8 bytes)\n"
    "    ctx.step({instruction?, feedback?, skills?, prompts?, memories?, tools?, phase?}) and ctx.deliver(value, label?), solveStep only\n"
    "    ctx.runTool(name, args?) | ctx.runAgent(name, {question, isolatedWorkdir?, seedFiles?, readonlyVerify?}) | ctx.evolve({trigger?, focus?}) | ctx.submit(payload)\n"
    "  publish gate: a solveStep that makes no step, deliver or submit call is rejected by the dry run\n"
    "  gotcha: SignalView.output is typed Json, so s.output.fired fails the publish type check (TS2339); read firing via ctx.signal(name)"
)


@_sdk_tracked("help")
def help() -> str:  # noqa: A001 - intentional public helper name
    """Compact API summary for CodeAct callers."""
    if os.environ.get("HARNESS_STARTER_PACK", "0").strip() != "1":
        return (
            "harness_ctx (raw objective data and storage primitives):\n"
            "  ctx.state() -> dict  # live host read-only snapshot\n"
            "  ctx.official_ledger(limit=None) -> list[dict]  # source='official'\n"
            "  ctx.local_ledger(limit=None, branch=None, verdict=None, lever_class=None)\n"
            "  ctx.run_health() -> dict  # objective eval/duplicate/incomplete counters\n"
            "  ctx.solutions(limit=None, valid_only=False) -> list[dict]  # official lineage\n"
            "  ctx.read_solution(ref='best') -> str\n"
            "  @ctx.tool (or @ctx.tool(scope=..., layer=..., role=...)) on a top-level def(args) in a python_probe publishes a reusable versioned tool\n"
            "  ctx.revise(kind, name, body=..., success_predicate=...) / ctx.restore(kind, name, version) / ctx.retire(kind, name) in a python_probe: reflect_component operations, applied after the probe exits\n"
            "  ctx.cache_key(val) / ctx.cache_put(ns, key, val, meta=..., ttl_s=...) / ctx.cache_get(ns, key) / ctx.cache_list(ns=None) / ctx.cache_delete(ns, key) / ctx.cache_summary()\n"
            "  ctx.execution_identity(artifact_hash=..., equivalence_key=...) / ctx.reuse_key(...) / ctx.cache_reuse(execution_identity, compute, ...)"
            + _WORKFLOW_CTX_REFERENCE
        )
    return (
        "harness_ctx (CodeAct state helper; official=RO, local=append-only):\n"
        "  ctx.state() -> dict  # live host read-only snapshot\n"
        "  ctx.task_state() -> dict  # owner-layered shared TASK/ADAPT state (RO)\n"
        "  ctx.proposals(active_only=False) -> list[dict]  # latest ADAPT proposal states (RO)\n"
        "  ctx.official_ledger(limit=None) -> list[dict]  # source='official'\n"
        "  ctx.local_ledger(limit=None, branch=None, verdict=None, lever_class=None)\n"
        "  ctx.ledger(limit=None, source=None, branch=None, lever_class=None)\n"
        "  ctx.log_experiment(hypothesis=..., artifact=..., lever_class=..., metrics=..., verdict=..., conclusion=..., refuted=False, next_step=..., resolved_need=None, parent_sha=None)\n"
        "    parent_sha: the official solution this descends from; matched against ctx.solutions() and recorded as parent_sha_resolved either way\n"
        "  ctx.branches() -> list[dict]  # ./work branches + diff_vs_best + draft_backups\n"
        "  ctx.refuted_directions(limit=10) -> list[dict]\n"
        "  ctx.artifact_digest(path=None) -> dict  # AST signatures/imports/constants/lines/sha12\n"
        "  ctx.run_health() -> dict  # eval/duplicate/no_sub/incomplete counters\n"
        "  ctx.solutions(limit=None, valid_only=False) -> list[dict]  # official lineage\n"
        "  ctx.solution_view(ref='best') / ctx.read_solution(ref='best') -> dict | str\n"
        "  ctx.diff_solutions(a, b='best', mode='summary'|'symbols'|'unified', symbol=None, max_lines=200)\n"
        "  ctx.extract_symbol(ref, symbol_name) -> str\n"
        "  ctx.profile(target, ...) -> dict  # cProfile top functions (callable or command)\n"
        "  ctx.run_bench(target, repeats=3, ...) -> dict  # median/spread + cases, auto-logs\n"
        "  ctx.note_need(summary, kind='friction', scope='engineering'|'strategy') -> row with id; resolve via log_experiment(resolved_need=id) / ctx.needs(limit=5)\n"
        "  ctx.cache_key(val) / ctx.cache_put(ns, key, val, meta=..., ttl_s=..., ledger_ref=..., receipt_ref=...) / ctx.cache_get(ns, key) / ctx.cache_list(ns=None) / ctx.cache_delete(ns, key) / ctx.cache_summary()\n"
        "  ctx.execution_identity(artifact_hash=..., equivalence_key=...) / ctx.reuse_key(execution_identity, input_version=..., params=..., seed=..., env_version=..., evaluator_version=..., scope='run') / ctx.cache_reuse(execution_identity, compute, ...) -> {hit, value, result_ref, ...}\n"
        "  ref: iter int/'itN', 'best'/'top', 'fast'/'compact'/'distinct', sha prefix, or workspace path\n"
        "  (optional legacy helpers: ctx.plateau_view(), ctx.cost_gain_view())"
        + _WORKFLOW_CTX_REFERENCE
    )
