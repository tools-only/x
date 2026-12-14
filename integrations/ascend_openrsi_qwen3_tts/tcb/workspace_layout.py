"""OpenRSI-aligned 3-directory workspace layout and mandatory 4-file research memory."""

from __future__ import annotations

import hashlib
import json
import sys
import shutil
import subprocess
from pathlib import Path
from typing import Any, Sequence

from ..contracts import ExperimentRecord
from ..protocol import SCOPE_PROFILES


def _ignore_copy(_dir: str, names: list[str]) -> set[str]:
    ignored = {"__pycache__", "runs"}
    return {n for n in names if n.startswith(".") or n in ignored or n.endswith((".pyc", ".pyo", ".egg-info"))}


def discover_package_sources(package_names: Sequence[str], *, python_executable: str | None = None) -> dict[str, Path]:
    script = """import importlib.util, json, pathlib, sys
result = {}
for name in sys.argv[1:]:
    spec = importlib.util.find_spec(name)
    if spec and spec.origin and spec.origin != 'namespace':
        result[name] = str(pathlib.Path(spec.origin).resolve().parent)
print(json.dumps(result))
"""
    proc = subprocess.run([python_executable or sys.executable, "-B", "-c", script, *package_names],
                          check=True, capture_output=True, text=True)
    return {name: Path(path) for name, path in json.loads(proc.stdout).items()}


def discover_package_versions(package_names: Sequence[str], *, python_executable: str | None = None) -> dict[str, str | None]:
    script = """import importlib.metadata as metadata, json, sys
mapping = metadata.packages_distributions()
result = {}
for name in sys.argv[1:]:
    distributions = mapping.get(name, [])
    result[name] = metadata.version(distributions[0]) if distributions else None
print(json.dumps(result))
"""
    proc = subprocess.run([python_executable or sys.executable, "-B", "-c", script, *package_names],
                          check=True, capture_output=True, text=True)
    return json.loads(proc.stdout)


def _atomic_write_text(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f"{path.name}.tmp")
    tmp.write_text(text, encoding="utf-8")
    tmp.replace(path)


class OpenRSIWorkspaceLayout:
    """Manages pristine_b0, mutable working_repo, and research/ 4 deliverables."""

    def __init__(self, root_dir: str | Path):
        self.root_dir = Path(root_dir).resolve()
        self.pristine_b0_dir = self.root_dir / "pristine_b0"
        self.working_repo_dir = self.root_dir / "working_repo"
        self.research_dir = self.root_dir / "research"
        self.artifacts_dir = self.root_dir / "artifacts"
        self.hypothesis_path = self.research_dir / "hypothesis.md"
        self.experiments_path = self.research_dir / "experiments.json"
        self.reproduction_path = self.research_dir / "reproduction.json"
        self.source_diff_path = self.research_dir / "source.diff"
        self.stack_manifest_path = self.root_dir / "stack_manifest.json"

    def initialize_from_packages(self, editable_packages: dict[str, str | Path], *, readonly_packages: dict[str, dict[str, Any]] | None = None, scope_profile: str = "full_stack", create_custom_ops: bool = True) -> str:
        if scope_profile not in SCOPE_PROFILES:
            raise ValueError(f"unknown scope_profile: {scope_profile}")
        profile = SCOPE_PROFILES[scope_profile]
        resolved = {}
        workspace_root = self.root_dir
        for name, source in editable_packages.items():
            if name not in {"sglang_omni", "sglang", "qwen_tts", "custom_ops"} or not f"{name}/" in profile.editable_prefixes:
                raise ValueError(f"package outside editable scope: {name}")
            source_root = Path(source).resolve()
            directory = next((p for p in (source_root, source_root / name, source_root / "python" / name) if (p / "__init__.py").is_file() and p.name == name), None)
            if directory is None:
                raise ValueError(f"package directory not found: {name}: {source_root}")
            if directory.is_symlink() or any(path.is_symlink() for path in directory.rglob("*")):
                raise ValueError(f"source package contains symlinks: {name}")
            if directory == workspace_root or directory.is_relative_to(workspace_root) or workspace_root.is_relative_to(directory):
                raise ValueError(f"workspace and source must be separate: {name}")
            resolved[name] = directory
        if not resolved:
            raise ValueError("at least one editable package is required")
        self.root_dir.mkdir(parents=True, exist_ok=True)
        for target in (self.pristine_b0_dir, self.working_repo_dir):
            if target.exists():
                shutil.rmtree(target)
            target.mkdir()
            for name, directory in resolved.items():
                shutil.copytree(directory, target / name, ignore=_ignore_copy)
            if create_custom_ops and "custom_ops" not in resolved and "custom_ops/" in profile.editable_prefixes:
                (target / "custom_ops").mkdir()
                (target / "custom_ops" / "__init__.py").write_text('"""Overlay custom operators."""\n')
        self.research_dir.mkdir(exist_ok=True)
        self.artifacts_dir.mkdir(exist_ok=True)
        self._git("init")
        (self.working_repo_dir / ".git" / "info" / "exclude").write_text("__pycache__/\n*.pyc\n*.pyo\n")
        self._git("add", "-A")
        self._git("-c", "user.name=openrsi", "-c", "user.email=openrsi@local", "commit", "-m", "Initialize B0 multi-package overlay")
        self._git("tag", "-f", "b0-baseline")
        sha = self.current_commit()
        if not self.hypothesis_path.is_file():
            self.write_hypothesis("# Initial Hypothesis\n\nBaseline B0 initialized; awaiting profiling.\n")
        if not self.experiments_path.is_file():
            _atomic_write_text(self.experiments_path, "[]\n")
        if not self.reproduction_path.is_file():
            self.write_reproduction({"baseline_commit": sha, "status": "initialized"})
        if not self.source_diff_path.is_file():
            _atomic_write_text(self.source_diff_path, "")
        hotspots = ("talker", "code_predictor", "vocoder", "code2wav", "sampl", "schedul", "mem_cache", "attention", "npu_graph")
        manifest = {
            "scope_profile": scope_profile, "baseline_commit": sha,
            "working_repo_dir": str(self.working_repo_dir), "pristine_b0_dir": str(self.pristine_b0_dir),
            "editable_packages": {name: {"working_path": str(self.working_repo_dir / name), "source_origin": str(directory),
                "detected_hotspots": sorted(str(p.relative_to(self.working_repo_dir)).replace("\\", "/") for p in (self.working_repo_dir / name).rglob("*.py") if any(token in p.name.lower() for token in hotspots))} for name, directory in resolved.items()},
            "readonly_packages": readonly_packages or {}, "protected_paths": profile.protected_prefixes,
            "protected_devices": [0, 1, 2, 3],
        }
        _atomic_write_text(self.stack_manifest_path, json.dumps(manifest, indent=2) + "\n")
        return sha

    def clean_bytecode(self) -> None:
        for path in self.working_repo_dir.rglob("*"):
            if ".git" in path.relative_to(self.working_repo_dir).parts:
                continue
            if path.is_file() and path.suffix in (".pyc", ".pyo"):
                path.unlink()
        for path in sorted(self.working_repo_dir.rglob("__pycache__"), key=lambda p: len(p.parts), reverse=True):
            if path.is_dir() and ".git" not in path.relative_to(self.working_repo_dir).parts:
                shutil.rmtree(path)

    def _git(self, *args: str, cwd: Path | None = None, input_text: str | None = None) -> str:
        proc = subprocess.run(
            ["git", *args],
            cwd=str(cwd or self.working_repo_dir),
            input=input_text,
            text=True,
            capture_output=True,
            check=True,
        )
        return proc.stdout

    def initialize_from_source(self, source_dir: str | Path) -> str:
        """Create pristine B0 snapshot, initialize git working_repo, and seed research/."""
        src = Path(source_dir).resolve()
        self.root_dir.mkdir(parents=True, exist_ok=True)
        if self.pristine_b0_dir.exists():
            shutil.rmtree(self.pristine_b0_dir)
        if self.working_repo_dir.exists():
            shutil.rmtree(self.working_repo_dir)
        shutil.copytree(src, self.pristine_b0_dir, ignore=_ignore_copy)
        shutil.copytree(src, self.working_repo_dir, ignore=_ignore_copy)

        self.research_dir.mkdir(parents=True, exist_ok=True)
        self.artifacts_dir.mkdir(parents=True, exist_ok=True)

        self._git("init")
        self._git("add", "-A")
        self._git("-c", "user.name=openrsi", "-c", "user.email=openrsi@local", "commit", "-m", "Initialize B0 baseline")
        self._git("tag", "-f", "b0-baseline")
        head_sha = self.current_commit()

        if not self.hypothesis_path.is_file():
            self.write_hypothesis("# Initial Hypothesis\n\nBaseline B0 initialized; awaiting profiling.\n")
        if not self.experiments_path.is_file():
            _atomic_write_text(self.experiments_path, "[]\n")
        if not self.reproduction_path.is_file():
            self.write_reproduction({"baseline_commit": head_sha, "status": "initialized"})
        if not self.source_diff_path.is_file():
            _atomic_write_text(self.source_diff_path, "")
        return head_sha

    def current_commit(self) -> str:
        return self._git("rev-parse", "HEAD").strip()

    def export_source_diff(
        self,
        base_ref: str = "b0-baseline",
        *,
        write_deliverable: bool = True,
    ) -> tuple[str, str]:
        """Return unified diff relative to base_ref (including untracked files) and its sha256."""
        self._git("add", "-N", ".")
        diff_text = self._git("diff", base_ref)
        diff_hash = hashlib.sha256(diff_text.encode("utf-8")).hexdigest() if diff_text.strip() else ""
        if write_deliverable:
            _atomic_write_text(self.source_diff_path, diff_text)
        return diff_text, diff_hash

    def apply_patch(self, patch_text: str) -> None:
        self._git("apply", "--check", "-", input_text=patch_text)
        self._git("apply", "-", input_text=patch_text)

    def commit_working_changes(self, message: str) -> str:
        self._git("add", "-A")
        status = self._git("status", "--porcelain").strip()
        if status:
            self._git("-c", "user.name=openrsi", "-c", "user.email=openrsi@local", "commit", "-m", message)
        return self.current_commit()

    def checkout_commit(self, commit_sha: str) -> None:
        self._git("reset", "--hard", commit_sha)
        self._git("clean", "-fd")
        # Git intentionally leaves ignored bytecode behind; it must not affect
        # a subsequent candidate or appear in the sealed source inventory.
        self.clean_bytecode()

    def materialize_clean_copy(self, dest_dir: str | Path, diff_text: str = "") -> Path:
        """Create a clean copy from pristine_b0 and optionally apply a unified diff."""
        dest = Path(dest_dir).resolve()
        if dest.exists():
            shutil.rmtree(dest)
        shutil.copytree(self.pristine_b0_dir, dest, ignore=_ignore_copy)
        if diff_text.strip():
            self._git("init", cwd=dest)
            self._git("apply", "--check", "-", cwd=dest, input_text=diff_text)
            self._git("apply", "-", cwd=dest, input_text=diff_text)
            git_dir = dest / ".git"
            if git_dir.resolve().parent != dest:
                raise ValueError("unexpected git directory")
            shutil.rmtree(git_dir)
        return dest

    def materialize_commit_copy(self, dest_dir: str | Path, commit: str) -> Path:
        import io
        import tarfile
        dest = Path(dest_dir).resolve()
        dest.mkdir(parents=True, exist_ok=True)
        archive = subprocess.run(["git", "archive", commit], cwd=self.working_repo_dir, capture_output=True, check=True).stdout
        with tarfile.open(fileobj=io.BytesIO(archive)) as handle:
            for member in handle.getmembers():
                target = (dest / member.name).resolve()
                if not target.is_relative_to(dest):
                    raise ValueError("archive path escapes destination")
                if member.issym() or member.islnk():
                    raise ValueError("archive links are not supported")
            if hasattr(tarfile, "data_filter"):
                handle.extractall(dest, filter="data")
            else:
                # Python 3.10: all member paths and links were checked above.
                handle.extractall(dest)
        return dest

    def write_hypothesis(self, text: str) -> None:
        _atomic_write_text(self.hypothesis_path, text)

    def write_reproduction(self, payload: dict[str, Any]) -> None:
        _atomic_write_text(self.reproduction_path, json.dumps(payload, indent=2, ensure_ascii=False) + "\n")

    def load_experiments(self) -> list[ExperimentRecord]:
        if not self.experiments_path.is_file():
            return []
        raw = json.loads(self.experiments_path.read_text(encoding="utf-8"))
        return [ExperimentRecord.from_dict(item) for item in raw]

    def record_experiment(self, record: ExperimentRecord) -> None:
        items = [r.to_dict() for r in self.load_experiments()]
        items.append(record.to_dict())
        _atomic_write_text(self.experiments_path, json.dumps(items, indent=2, ensure_ascii=False) + "\n")

    def validate_research_deliverables(self, *, require_nonempty_diff: bool = False) -> tuple[bool, list[str]]:
        """Validate OpenRSI mandatory 4-file research/ contract."""
        errors: list[str] = []
        if not self.hypothesis_path.is_file() or not self.hypothesis_path.read_text(encoding="utf-8").strip():
            errors.append("missing_or_empty:hypothesis.md")
        if not self.experiments_path.is_file():
            errors.append("missing:experiments.json")
        else:
            try:
                parsed = json.loads(self.experiments_path.read_text(encoding="utf-8"))
                if not isinstance(parsed, list):
                    errors.append("invalid_type:experiments.json_not_list")
            except Exception as exc:
                errors.append(f"invalid_json:experiments.json:{exc}")
        if not self.reproduction_path.is_file():
            errors.append("missing:reproduction.json")
        else:
            try:
                parsed = json.loads(self.reproduction_path.read_text(encoding="utf-8"))
                if not isinstance(parsed, dict):
                    errors.append("invalid_type:reproduction.json_not_dict")
            except Exception as exc:
                errors.append(f"invalid_json:reproduction.json:{exc}")
        if not self.source_diff_path.is_file():
            errors.append("missing:source.diff")
        elif require_nonempty_diff and not self.source_diff_path.read_text(encoding="utf-8").strip():
            errors.append("empty:source.diff")
        return len(errors) == 0, errors
