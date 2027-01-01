"""harness_ctx ledger rows: refutation keys shared with the host summary, and parent_sha resolution."""
from __future__ import annotations

import importlib.util
import json
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
CTX_PATH = ROOT / "packages" / "cognitive-harness" / "src" / "harness_ctx.py"
FULL_SHA = "abcdef0123456789" * 4


def _load_ctx():
    spec = importlib.util.spec_from_file_location("harness_ctx_ledger_join_test", CTX_PATH)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = mod
    spec.loader.exec_module(mod)
    return mod


def _setup(tmp_path, monkeypatch, snapshot=None):
    ws = tmp_path / "ws"
    work = ws / "work"
    work.mkdir(parents=True)
    state_file = ws / ".frontier_state.json"
    if snapshot is not None:
        state_file.write_text(json.dumps(snapshot), encoding="utf-8")
    ledger_file = work / "experiment_ledger.jsonl"
    monkeypatch.setenv("HARNESS_WORKSPACE", str(ws))
    monkeypatch.setenv("HARNESS_STATE_FILE", str(state_file))
    monkeypatch.setenv("HARNESS_LEDGER_FILE", str(ledger_file))
    monkeypatch.setenv("HARNESS_BRANCHES_DIR", str(work))
    monkeypatch.setenv("HARNESS_ITERATION", "3")
    return _load_ctx(), ledger_file


def _written(ledger_file):
    return [json.loads(line) for line in ledger_file.read_text(encoding="utf-8").splitlines()]


def test_refuted_directions_carries_id_and_branch(tmp_path, monkeypatch):
    ctx, _ = _setup(tmp_path, monkeypatch)
    ctx.log_experiment(hypothesis="swap", lever_class="neigh", refuted=True, branch="work/a.py", conclusion="old")
    ctx.log_experiment(hypothesis="anneal", verdict="refuted")
    ctx.log_experiment(hypothesis="Swap", lever_class="neigh", refuted=True, branch="work/b.py", conclusion="new")

    expected = [
        {"hypothesis": "anneal", "lever_class": None, "conclusion": "", "artifact_ref": None,
         "iteration": 3, "id": "loc-3-2", "branch": None},
        {"hypothesis": "Swap", "lever_class": "neigh", "conclusion": "new", "artifact_ref": None,
         "iteration": 3, "id": "loc-3-3", "branch": "work/b.py"},
    ]
    assert ctx.refuted_directions() == expected
    assert ctx.plateau_view()["refuted_directions"] == expected


@pytest.mark.parametrize("snapshot, expected_iter", [
    ({"solutions": [{"iter": 0, "sha8": "11111111"}, {"iter": 2, "sha8": "abcdef01"},
                    {"iter": 5, "sha8": "abcdef01"}]}, 2),
    ({"trajectory_rows": [{"iter": 0, "sha8": "abcdef01"}]}, 0),
    ({"history_tail": [{"iteration": 4, "sha256": FULL_SHA}]}, 4),
])
@pytest.mark.parametrize("given", ["abcdef01", "  ABCDEF01 ", FULL_SHA, FULL_SHA[:12].upper()])
def test_parent_sha_matching_an_official_solution(tmp_path, monkeypatch, snapshot, expected_iter, given):
    ctx, ledger_file = _setup(tmp_path, monkeypatch, snapshot)
    ctx.log_experiment(hypothesis="child", parent_sha=given)
    [row] = _written(ledger_file)
    assert row["parent_sha"] == given.strip()[:40]
    assert row["parent_sha_resolved"] is True
    assert row["parent_sha8"] == "abcdef01"
    assert row["parent_iter"] == expected_iter


@pytest.mark.parametrize("given", ["deadbeef", "abcdef0", "abcdef01-notes", "my best draft", "abcdef01ffff"])
def test_unmatched_parent_sha_is_kept_verbatim(tmp_path, monkeypatch, given):
    ctx, ledger_file = _setup(tmp_path, monkeypatch, {"history_tail": [{"iteration": 1, "sha256": FULL_SHA}]})
    ctx.log_experiment(hypothesis="child", parent_sha=given)
    [row] = _written(ledger_file)
    assert row["parent_sha"] == given
    assert row["parent_sha_resolved"] is False
    assert "parent_sha8" not in row and "parent_iter" not in row


@pytest.mark.parametrize("content", [None, "{not json", "[]", "{}", '{"solutions": "bad", "history_tail": [1]}'])
def test_log_experiment_without_an_official_ledger(tmp_path, monkeypatch, content):
    ctx, ledger_file = _setup(tmp_path, monkeypatch)
    if content is not None:
        (tmp_path / "ws" / ".frontier_state.json").write_text(content, encoding="utf-8")
    ctx.log_experiment(hypothesis="child", parent_sha="abcdef01")
    [row] = _written(ledger_file)
    assert row["parent_sha"] == "abcdef01"
    assert not {"parent_sha_resolved", "parent_sha8", "parent_iter"} & row.keys()


def test_log_experiment_survives_a_failing_state_read(tmp_path, monkeypatch):
    ctx, ledger_file = _setup(tmp_path, monkeypatch)

    def boom():
        raise PermissionError("state unreadable")

    monkeypatch.setattr(ctx, "state", boom)
    ctx.log_experiment(hypothesis="child", parent_sha="abcdef01")
    [row] = _written(ledger_file)
    assert row["parent_sha"] == "abcdef01"
    assert "parent_sha_resolved" not in row


def test_state_is_read_once_per_call_and_not_without_parent_sha(tmp_path, monkeypatch):
    ctx, ledger_file = _setup(tmp_path, monkeypatch, {"history_tail": [{"iteration": 1, "sha256": FULL_SHA}]})
    real, calls = ctx.state, []
    monkeypatch.setattr(ctx, "state", lambda: calls.append(1) or real())
    ctx.log_experiment(hypothesis="child", parent_sha="deadbeef")
    assert len(calls) == 1
    ctx.log_experiment(hypothesis="root")
    ctx.log_experiment(hypothesis="blank", parent_sha="   ")
    assert len(calls) == 1
    assert all("parent_sha_resolved" not in row for row in _written(ledger_file)[1:])
