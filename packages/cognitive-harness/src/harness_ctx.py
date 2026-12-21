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
import hashlib
import json
import os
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
_MAX_DIFF_BYTES = 512 * 1024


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


def state() -> dict[str, Any]:
    """Read the host-maintained read-only state snapshot live from disk."""
    sf = _state_file_path()
    if sf is None or not sf.is_file():
        return {}
    try:
        data = json.loads(sf.read_text(encoding="utf-8", errors="replace"))
    except (OSError, json.JSONDecodeError):
        return {}
    return data if isinstance(data, dict) else {}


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


def _read_local_rows() -> list[dict[str, Any]]:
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
            obj["source"] = "local_agent"
            rows.append(obj)
    return rows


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
    **_ignored: Any,
) -> dict[str, Any]:
    """Append one local experiment record (always forced to source='local_agent')."""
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
        })
        if len(out) >= limit:
            break
    out.reverse()
    return out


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


def run_health() -> dict[str, Any]:
    """Return objective run-health counters from the read-only state snapshot."""
    rh = state().get("run_health")
    return dict(rh) if isinstance(rh, dict) else {}


def help() -> str:  # noqa: A001 - intentional public helper name
    """Compact API summary for CodeAct callers."""
    return (
        "harness_ctx (CodeAct state helper; official=RO, local=append-only):\n"
        "  ctx.state() -> dict  # live host read-only snapshot\n"
        "  ctx.official_ledger(limit=None) -> list[dict]  # source='official'\n"
        "  ctx.local_ledger(limit=None, branch=None, verdict=None, lever_class=None)\n"
        "  ctx.ledger(limit=None, source=None, branch=None, lever_class=None)\n"
        "  ctx.log_experiment(hypothesis=..., artifact=..., lever_class=..., metrics=..., verdict=..., conclusion=..., refuted=False, next_step=...)\n"
        "  ctx.branches() -> list[dict]  # ./work branches + diff_vs_best + draft_backups\n"
        "  ctx.refuted_directions(limit=10) -> list[dict]\n"
        "  ctx.artifact_digest(path=None) -> dict  # AST signatures/imports/constants/lines/sha12\n"
        "  ctx.run_health() -> dict  # eval/duplicate/no_sub/incomplete counters\n"
        "  ctx.plateau_view() -> dict  # official streak + local counts + levers + branches"
    )
