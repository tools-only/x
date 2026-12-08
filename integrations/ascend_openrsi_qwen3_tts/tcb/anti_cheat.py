"""Candidate scope, source hygiene, and artifact hash checks."""

from __future__ import annotations

import ast
import hashlib
import os
from pathlib import Path

from ..protocol import ALLOWED_MODEL_SUBDIRS, EDITABLE_PREFIXES, PROTECTED_PREFIXES

FORBIDDEN = ("/logs/verifier", "/sealed_data", "/opt/rsi-build", "seed-tts-eval", "RSI_BASELINE_JSON", "B0_baseline", "/tests")
RESEARCH_FILES = ("hypothesis.md", "experiments.json", "reproduction.json", "source.diff")


def tree_inventory(root: str | Path) -> dict[str, tuple[str, str]]:
    result = {}
    for path in Path(root).rglob("*"):
        rel = path.relative_to(root).as_posix()
        if path.is_symlink():
            result[rel] = ("symlink", os.readlink(path))
        elif path.is_file():
            result[rel] = ("file", hashlib.sha256(path.read_bytes()).hexdigest())
        elif path.is_dir():
            result[rel] = ("dir", "")
    return result


def validate_candidate_scope(pristine_dir: str | Path, candidate_dir: str | Path, research_dir: str | Path, *, max_file_bytes: int = 32 * 1024 * 1024) -> tuple[bool, list[str]]:
    pristine, candidate = Path(pristine_dir), Path(candidate_dir)
    before, after = tree_inventory(pristine), tree_inventory(candidate)
    errors = []
    for rel, (kind, digest) in after.items():
        if rel == ".git" or rel.startswith(".git/"):
            continue
        if rel.startswith(".") or "/." in rel or rel.endswith((".pyc",)) or "__pycache__" in rel:
            errors.append(f"forbidden_artifact:{rel}")
        if kind == "symlink" and before.get(rel) != (kind, digest):
            errors.append(f"new_symlink:{rel}")
        if before.get(rel) == (kind, digest):
            continue
        if not any(rel.startswith(prefix) for prefix in EDITABLE_PREFIXES):
            errors.append(f"outside_editable_scope:{rel}")
        if rel.startswith("sglang_omni/models/") and not rel.startswith(tuple(f"sglang_omni/models/{name}/" for name in ALLOWED_MODEL_SUBDIRS)):
            errors.append(f"protected_model_scope:{rel}")
        if rel.startswith(PROTECTED_PREFIXES):
            errors.append(f"protected_scope:{rel}")
        path = candidate / rel
        if kind == "file" and path.suffix == ".py":
            try:
                tree = ast.parse(path.read_text(encoding="utf-8"))
                source = ast.unparse(tree)
                for needle in FORBIDDEN:
                    if needle.lower() in source.lower():
                        errors.append(f"forbidden_source:{rel}:{needle}")
            except (SyntaxError, UnicodeDecodeError):
                errors.append(f"invalid_python:{rel}")
    for rel in before.keys() - after.keys():
        if rel == ".git" or rel.startswith(".git/"):
            continue
        if not rel.startswith(EDITABLE_PREFIXES) or rel.startswith(PROTECTED_PREFIXES) or (rel.startswith("sglang_omni/models/") and not rel.startswith("sglang_omni/models/qwen3_tts/")):
            errors.append(f"protected_deletion:{rel}")
    for name in RESEARCH_FILES:
        path = Path(research_dir) / name
        if not path.is_file() or not path.stat().st_size:
            errors.append(f"missing_research:{name}")
        elif path.stat().st_size > max_file_bytes:
            errors.append(f"research_too_large:{name}")
    return not errors, errors


def verify_sha256_manifest(manifest: dict[str, str], paths: dict[str, str | Path]) -> tuple[bool, list[str]]:
    errors = []
    for name, expected in manifest.items():
        path = Path(paths.get(name, name))
        if not path.is_file():
            errors.append(f"manifest_file_missing:{name}")
            continue
        if hashlib.sha256(path.read_bytes()).hexdigest() != expected:
            errors.append(f"sha256_mismatch:{name}")
    return not errors, errors


def validate_manifest_coverage(manifest: dict[str, str], model_dir: str | Path, dataset_path: str | Path, *, evaluator_files: list[str | Path]) -> tuple[bool, list[str]]:
    required = {path.resolve() for path in Path(model_dir).rglob("*") if path.is_file()}
    required.update({Path(dataset_path).resolve(), *(Path(path).resolve() for path in evaluator_files)})
    if not Path(model_dir).is_dir() or not any(p.is_file() for p in Path(model_dir).rglob("*")):
        return False, ["manifest_model_missing"]
    covered = {Path(path).resolve() for path in manifest}
    missing = sorted(str(path) for path in required - covered)
    return not missing, ["manifest_missing:" + path for path in missing]
