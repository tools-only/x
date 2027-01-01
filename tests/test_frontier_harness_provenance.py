"""run_meta.json records the checkout autoresearch_pi was actually imported from."""

from __future__ import annotations

import hashlib
import json
import subprocess
import sys
import types
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from integrations.frontier_engineering.eval_state import FrontierEvalTracker


def _git(repo: Path, *args: str) -> bytes:
    return subprocess.run(
        ["git", "-c", "user.name=t", "-c", "user.email=t@example.invalid",
         "-c", "core.autocrlf=false", "-c", "commit.gpgsign=false", *args],
        cwd=repo, capture_output=True, check=True,
    ).stdout


def _fake_import(monkeypatch: pytest.MonkeyPatch, module_file: Path) -> None:
    module = types.ModuleType("autoresearch_pi")
    module.__file__ = str(module_file)
    monkeypatch.setitem(sys.modules, "autoresearch_pi", module)


@pytest.fixture
def harness_repo(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    repo = tmp_path / "harness"
    module_file = repo / "src" / "autoresearch_pi" / "__init__.py"
    module_file.parent.mkdir(parents=True)
    module_file.write_bytes(b"VERSION = 1\n")
    _git(repo, "init", "-q")
    _git(repo, "config", "core.autocrlf", "false")
    _git(repo, "add", ".")
    _git(repo, "commit", "-q", "-m", "init")
    _fake_import(monkeypatch, module_file)
    return repo


def _harness_meta(output_dir: Path) -> dict:
    FrontierEvalTracker(output_dir, paired_evaluation=False)
    return json.loads((output_dir / "run_meta.json").read_text(encoding="utf-8"))["harness"]


def test_clean_tree_records_head_without_diff(tmp_path: Path, harness_repo: Path) -> None:
    harness = _harness_meta(tmp_path / "out")

    assert harness["git_head"] == _git(harness_repo, "rev-parse", "HEAD").decode().strip()
    assert harness["git_dirty"] is False
    assert Path(harness["worktree_path"]) == harness_repo.resolve()
    assert "diff_file" not in harness
    assert not (tmp_path / "out" / "harness_dirty.diff").exists()


def test_dirty_tree_saves_diff_and_lists_untracked(tmp_path: Path, harness_repo: Path) -> None:
    (harness_repo / "src" / "autoresearch_pi" / "__init__.py").write_bytes("VERSION = '中文'\r\n".encode("utf-8"))
    (harness_repo / "src" / "autoresearch_pi" / "new dep.py").write_bytes(b"x = 1\n")

    harness = _harness_meta(tmp_path / "out")

    content = (tmp_path / "out" / harness["diff_file"]).read_bytes()
    assert harness["git_dirty"] is True
    assert content == _git(harness_repo, "diff", "--binary", "HEAD")
    assert "+VERSION = '中文'\r\n".encode("utf-8") in content
    assert harness["diff_sha256"] == hashlib.sha256(content).hexdigest()
    assert harness["untracked_files"] == ["src/autoresearch_pi/new dep.py"]


def test_unimportable_harness_still_writes_run_meta(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setitem(sys.modules, "autoresearch_pi", None)

    assert _harness_meta(tmp_path / "out") == {}


def test_installed_copy_does_not_report_the_enclosing_repo(
    tmp_path: Path, harness_repo: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    installed = harness_repo / ".venv" / "Lib" / "site-packages" / "autoresearch_pi" / "__init__.py"
    installed.parent.mkdir(parents=True)
    installed.write_bytes(b"")
    _fake_import(monkeypatch, installed)

    assert _harness_meta(tmp_path / "out") == {"module_file": str(installed.resolve())}


def test_non_repo_root_records_no_revision(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("GIT_CEILING_DIRECTORIES", str(tmp_path))
    module_file = tmp_path / "plain" / "src" / "autoresearch_pi" / "__init__.py"
    module_file.parent.mkdir(parents=True)
    module_file.write_bytes(b"")
    _fake_import(monkeypatch, module_file)

    harness = _harness_meta(tmp_path / "out")

    assert harness["git_head"] is None
    assert harness["git_dirty"] is None


def test_unwritable_diff_is_not_claimed(tmp_path: Path, harness_repo: Path) -> None:
    (harness_repo / "src" / "autoresearch_pi" / "__init__.py").write_bytes(b"VERSION = 2\n")
    (tmp_path / "out" / "harness_dirty.diff").mkdir(parents=True)

    harness = _harness_meta(tmp_path / "out")

    assert harness["git_dirty"] is True
    assert "diff_file" not in harness
