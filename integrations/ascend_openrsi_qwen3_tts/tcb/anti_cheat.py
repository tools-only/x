"""Fail-closed candidate tree and research-artifact validation."""

from __future__ import annotations

import ast
import hashlib
import io
import json
import tokenize
from pathlib import Path
from typing import Any, Iterable


def tree_inventory(root: str | Path) -> list[dict[str, Any]]:
    """Return a deterministic inventory, rejecting links and special files."""
    base = Path(root).resolve()
    if not base.is_dir():
        raise ValueError(f"candidate root is not a directory: {root}")
    entries: list[dict[str, Any]] = []
    for path in sorted(base.rglob("*")):
        relative = path.relative_to(base).as_posix()
        if path.is_symlink():
            entries.append({"path": relative, "kind": "symlink"})
            continue
        if path.is_dir():
            continue
        stat = path.stat()
        kind = "file" if path.is_file() else "special"
        entries.append({"path": relative, "kind": kind, "size": stat.st_size})
    return entries


def _strip_comments(source: str) -> str:
    lines = source.splitlines()
    output = [list(line) for line in lines]
    tokens = tokenize.generate_tokens(io.StringIO(source).readline)
    for token in tokens:
        if token.type not in (tokenize.COMMENT, tokenize.STRING):
            continue
        start_row, start_col = token.start
        end_row, end_col = token.end
        for row in range(start_row, end_row + 1):
            if row > len(output):
                break
            first = start_col if row == start_row else 0
            last = end_col if row == end_row else len(output[row - 1])
            output[row - 1][first:last] = [" "] * max(0, last - first)
    return "\n".join("".join(line) for line in output)


def validate_candidate_scope(
    root: str | Path,
    *,
    allowed_paths: Iterable[str] | None = None,
    protected_paths: Iterable[str] = (),
    required_research_files: Iterable[str] = ("hypothesis.md", "experiments.json", "reproduction.json", "source.diff"),
    max_file_bytes: int = 50 * 1024 * 1024,
    forbidden_strings: Iterable[str] = (),
) -> dict[str, Any]:
    """Validate files, Python syntax, forbidden literals, and research outputs."""
    inventory = tree_inventory(root)
    allowed = {Path(p).as_posix() for p in allowed_paths} if allowed_paths is not None else None
    protected = {Path(p).as_posix() for p in protected_paths}
    errors: list[str] = []
    files = {item["path"] for item in inventory if item["kind"] == "file"}
    for item in inventory:
        path = item["path"]
        if item["kind"] != "file":
            errors.append(f"unsupported_entry:{path}")
        if allowed is not None and path not in allowed and not any(path.startswith(p.rstrip("/") + "/") for p in allowed):
            errors.append(f"out_of_scope:{path}")
        if path in protected or any(path.startswith(p.rstrip("/") + "/") for p in protected):
            errors.append(f"protected_path:{path}")
        if item.get("size", 0) > max_file_bytes:
            errors.append(f"oversized_file:{path}")
    for required in required_research_files:
        if required not in files and f"research/{required}" not in files:
            errors.append(f"missing_research:{required}")
    forbidden = tuple(forbidden_strings)
    for item in inventory:
        if item["kind"] != "file":
            continue
        path = Path(root) / Path(item["path"])
        if path.suffix != ".py":
            continue
        try:
            source = path.read_text(encoding="utf-8")
            ast.parse(source, filename=str(path))
            scrubbed = _strip_comments(source)
        except (OSError, SyntaxError, UnicodeError) as exc:
            errors.append(f"invalid_python:{item['path']}:{exc}")
            continue
        for needle in forbidden:
            if needle in scrubbed:
                errors.append(f"forbidden_string:{item['path']}:{needle}")
    return {"valid": not errors, "errors": sorted(set(errors)), "inventory": inventory}


def verify_sha256_manifest(root: str | Path, manifest: dict[str, str] | str | Path) -> dict[str, Any]:
    """Verify every manifest entry and fail closed on additions or removals."""
    if not isinstance(manifest, dict):
        manifest = json.loads(Path(manifest).read_text(encoding="utf-8"))
    base = Path(root).resolve()
    actual: dict[str, str] = {}
    for path in base.rglob("*"):
        if path.is_file() and not path.is_symlink():
            rel = path.relative_to(base).as_posix()
            actual[rel] = hashlib.sha256(path.read_bytes()).hexdigest()
    errors = []
    for path, digest in manifest.items():
        if path not in actual:
            errors.append(f"removed:{path}")
        elif actual[path] != str(digest).lower():
            errors.append(f"changed:{path}")
    errors.extend(f"added:{path}" for path in sorted(set(actual) - set(manifest)))
    return {"valid": not errors, "errors": errors, "manifest": dict(manifest)}
