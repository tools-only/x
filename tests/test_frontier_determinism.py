import difflib
import gc
import json
import os
import shutil
import stat
import time

import pytest

from test_frontier_cognitive_pi import _HAS_PI_ALGO, run_algorithm
from test_frontier_pi_infra import eval_state


def _clear_readonly(func, path, exc_info):
    os.chmod(path, stat.S_IWRITE)
    func(path)


def _rmtree_retry(path, attempts=10, delay=0.5):
    # Windows: .archive/ files are 0o444, and handles can outlive the run briefly.
    gc.collect()
    for attempt in range(attempts):
        try:
            shutil.rmtree(path, onerror=_clear_readonly)
            return
        except PermissionError:
            if attempt == attempts - 1:
                raise
            time.sleep(delay)


def _record(monkeypatch, workspace, cassette):
    if workspace.exists():
        _rmtree_retry(workspace)
    workspace.mkdir()
    monkeypatch.setenv("FRONTIER_CASSETTE_DIR", str(cassette.resolve()))
    monkeypatch.setenv("FRONTIER_CASSETTE_MODE", "record")
    run_algorithm(root=workspace, evolution_arm="full", iterations=3)
    entries = [json.loads(file.read_text(encoding="utf-8")) for file in cassette.glob("request_*.json")]
    return {entry["request_index"]: entry for entry in entries}


def _lines(body):
    try:
        return eval_state.StreamingBudgetProxy._diff_lines(json.loads(body), "body")
    except ValueError:
        return body.split("\n")


def _divergence(index, a, b):
    bodies = [eval_state.StreamingBudgetProxy._canonical_body(entry["request_body"]) for entry in (a, b)]
    na, nb = (eval_state.StreamingBudgetProxy._normalize_volatile(body) for body in bodies)
    if na == nb and (a["method"], a["path"]) == (b["method"], b["path"]):
        return None
    fired = [name for name, pattern, _ in eval_state._VOLATILE_PATTERNS
             if [m.group(0) for m in pattern.finditer(bodies[0])]
             != [m.group(0) for m in pattern.finditer(bodies[1])]]
    diff = list(difflib.unified_diff(_lines(na), _lines(nb), "A", "B", lineterm=""))[:40]
    return "\n".join([f"request {index}: A={a['method']} {a['path']} B={b['method']} {b['path']}; "
                      f"volatile patterns also differing: {', '.join(fired) or '-'}", *diff])


@pytest.mark.skipif(not _HAS_PI_ALGO, reason="Phase 3 pi_algorithm.py not present yet")
def test_request_stream_is_deterministic_after_volatile_normalization(tmp_path, monkeypatch):
    workspace = tmp_path / "workspace"
    first = _record(monkeypatch, workspace, tmp_path / "A")
    second = _record(monkeypatch, workspace, tmp_path / "B")

    assert first and len(first) == len(second), f"request count: run A={len(first)}, run B={len(second)}"

    real = {index: report for index in sorted(first)
            if (report := _divergence(index, first[index], second[index]))}
    assert not real, "\n\n".join([f"{len(real)} of {len(first)} requests really diverged: {list(real)}",
                                  *list(real.values())[:3]])
