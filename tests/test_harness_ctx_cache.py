"""Unit tests for harness_ctx derived cache (atomic, run-scoped, provenance, TTL)."""

from __future__ import annotations

import importlib.util
import sys
import time
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
CTX_PATH = ROOT / "packages" / "cognitive-harness" / "src" / "harness_ctx.py"
for _p in (ROOT / "src", ROOT / "integrations"):
    if str(_p) not in sys.path:
        sys.path.insert(0, str(_p))


def _load_ctx():
    spec = importlib.util.spec_from_file_location("harness_ctx_cache_test", CTX_PATH)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def test_execution_identity_reuse_key_and_cache_reuse(tmp_path, monkeypatch):
    ctx = _load_ctx()
    monkeypatch.setenv("HARNESS_WORKSPACE", str(tmp_path))
    monkeypatch.setenv("HARNESS_CACHE_DIR", str(tmp_path / ".harness_cache"))

    assert ctx.execution_identity(artifact_hash="sha-bytes", equivalence_key="eq-program") == "eq-program"
    assert ctx.execution_identity(artifact_hash="sha-bytes") == "sha-bytes"
    assert ctx.execution_identity() is None

    base = dict(input_version="v1", params={"b": 2, "a": 1}, seed=7,
                env_version="env-1", evaluator_version="eval-1", scope="set-a")
    key = ctx.reuse_key("eq-program", **base)
    assert ctx.reuse_key("eq-program", **{**base, "params": {"a": 1, "b": 2}}) == key
    for change in ({"seed": 8}, {"params": {"a": 1, "b": 3}}, {"scope": "set-b"},
                   {"input_version": "v2"}, {"env_version": "env-2"}, {"evaluator_version": "eval-2"}):
        assert ctx.reuse_key("eq-program", **{**base, **change}) != key

    calls = {"n": 0}

    def compute():
        calls["n"] += 1
        return {"value": 42}

    first = ctx.cache_reuse("eq-program", compute, input_version="v1", params={"a": 1}, seed=7, scope="set-a")
    assert first["hit"] is False and first["reuse_hit"] is False and calls["n"] == 1
    assert first["value"] == {"value": 42}
    assert first["result_ref"] == f"reuse:{first['key']}"
    second = ctx.cache_reuse("eq-program", compute, input_version="v1", params={"a": 1}, seed=7, scope="set-a")
    assert second["hit"] is True and second["reuse_hit"] is True
    assert second["value"] == {"value": 42}
    assert calls["n"] == 1
    miss = ctx.cache_reuse("eq-program", compute, input_version="v1", params={"a": 1}, seed=8, scope="set-a")
    assert miss["hit"] is False and calls["n"] == 2
    got = ctx.cache_get("reuse", ctx.reuse_key("eq-program", input_version="v1", params={"a": 1}, seed=7, scope="set-a"))
    assert got["hit"] is True
    assert got["meta"]["boundary"] == "ctx.cache_reuse"
    assert got["meta"]["execution_identity"] == "eq-program"


def test_cache_key_deterministic():
    ctx = _load_ctx()
    assert ctx.cache_key({"b": 2, "a": 1}) == ctx.cache_key({"a": 1, "b": 2})
    assert ctx.cache_key("abc") == ctx.cache_key(b"abc")
    assert ctx.cache_key({"a": 1}) != ctx.cache_key({"a": 2})


def test_cache_put_get_list_delete_summary_and_provenance(tmp_path, monkeypatch):
    ctx = _load_ctx()
    cache_dir = tmp_path / ".harness_cache"
    monkeypatch.setenv("HARNESS_WORKSPACE", str(tmp_path))
    monkeypatch.setenv("HARNESS_CACHE_DIR", str(cache_dir))
    monkeypatch.setenv("HARNESS_ITERATION", "3")

    missing = ctx.cache_get("schedules", "missing", default="fallback")
    assert missing["hit"] is False
    assert missing["expired"] is False
    assert missing["value"] == "fallback"

    key = ctx.cache_key({"instance": "abz7", "seed": 1})
    put = ctx.cache_put(
        "schedules",
        key,
        {"makespan": 656, "ops": [1, 2, 3]},
        meta={"solver": "cp_sat", "valid_local": True},
        ledger_ref="exp-003",
        receipt_ref="iter-3",
        source_artifact="work/cp_sat_abz7.py",
        version=2,
    )
    assert put["ok"] is True
    assert put["scope"] == "run"
    assert put["provenance"]["ledger_ref"] == "exp-003"
    assert put["provenance"]["receipt_ref"] == "iter-3"
    assert put["provenance"]["iteration"] == 3

    got = ctx.cache_get("schedules", key)
    assert got["hit"] is True
    assert got["value"] == {"makespan": 656, "ops": [1, 2, 3]}
    assert got["meta"]["solver"] == "cp_sat"
    created_at = got["created_at"]

    # Overwrite keeps created_at and replaces value atomically.
    ctx.cache_put("schedules", key, {"makespan": 654, "ops": [1, 3, 2]}, meta={"solver": "cp_sat"})
    got2 = ctx.cache_get("schedules", key)
    assert got2["hit"] is True
    assert got2["value"]["makespan"] == 654
    assert got2["created_at"] == created_at

    listed = ctx.cache_list("schedules", prefix=key[:8])
    assert len(listed) == 1
    assert "value" not in listed[0]
    assert listed[0]["key"] == key
    assert listed[0]["expired"] is False

    summary = ctx.cache_summary()
    assert summary["namespaces"] == ["schedules"]
    assert summary["total_entries"] == 1
    assert summary["expired_entries"] == 0
    assert summary["last_updated_at"] is not None

    assert ctx.cache_delete("schedules", key) is True
    assert ctx.cache_delete("schedules", key) is False
    assert ctx.cache_get("schedules", key)["hit"] is False


def test_cache_ttl_expiration(tmp_path, monkeypatch):
    ctx = _load_ctx()
    monkeypatch.setenv("HARNESS_WORKSPACE", str(tmp_path))
    monkeypatch.setenv("HARNESS_CACHE_DIR", str(tmp_path / ".harness_cache"))

    ctx.cache_put("trials", "short", {"x": 1}, ttl_s=0.05)
    assert ctx.cache_get("trials", "short")["hit"] is True
    time.sleep(0.08)
    expired = ctx.cache_get("trials", "short", default=None)
    assert expired["hit"] is False
    assert expired["expired"] is True
    assert expired["value"] is None
    assert ctx.cache_list("trials") == []
    assert len(ctx.cache_list("trials", include_expired=True)) == 1
    assert ctx.cache_summary()["expired_entries"] == 1


def test_cache_rejects_path_traversal(tmp_path, monkeypatch):
    ctx = _load_ctx()
    monkeypatch.setenv("HARNESS_WORKSPACE", str(tmp_path))
    monkeypatch.setenv("HARNESS_CACHE_DIR", str(tmp_path / ".harness_cache"))

    for bad_ns in ("", "../escape", "a/b", "a\\b"):
        with pytest.raises(ValueError):
            ctx.cache_put(bad_ns, "k", 1)
    for bad_key in ("", "../escape", "a/b", "a\\b"):
        with pytest.raises(ValueError):
            ctx.cache_put("ns", bad_key, 1)


def test_clean_slate_stub_preserves_harness_cache(tmp_path, monkeypatch):
    from integrations.frontier_engineering import eval_state

    ctx = _load_ctx()
    cache_dir = tmp_path / ".harness_cache"
    monkeypatch.setenv("HARNESS_WORKSPACE", str(tmp_path))
    monkeypatch.setenv("HARNESS_CACHE_DIR", str(cache_dir))

    ctx.cache_put("solutions", "best_sub", {"score": 126.0124}, source_artifact="work/quant_result.json")
    init_file = tmp_path / "init.py"
    init_file.write_text('def solve(x):\n    """Solve problem."""\n    return x + 42\n', encoding="utf-8")

    stub = eval_state.build_clean_slate_stub(init_file)
    assert "def solve(x):" in stub
    assert "42" not in stub
    got = ctx.cache_get("solutions", "best_sub")
    assert got["hit"] is True
    assert got["value"]["score"] == 126.0124


def test_run_bench_and_profile_auto_reuse_cache(tmp_path, monkeypatch):
    ctx = _load_ctx()
    cache_dir = tmp_path / ".harness_cache"
    monkeypatch.setenv("HARNESS_WORKSPACE", str(tmp_path))
    monkeypatch.setenv("HARNESS_CACHE_DIR", str(cache_dir))

    target_file = tmp_path / "solver.py"
    target_file.write_text("VALUE = 1\n", encoding="utf-8")
    monkeypatch.setenv("FRONTIER_TARGET_FILE", str(target_file))

    counter_file = tmp_path / "count.txt"
    counter_file.write_text("0", encoding="utf-8")
    script = tmp_path / "bench.py"
    script.write_text(
        "import json\n"
        "from pathlib import Path\n"
        f"cpath = Path({str(counter_file)!r})\n"
        "n = int(cpath.read_text(encoding='utf-8')) + 1\n"
        "cpath.write_text(str(n), encoding='utf-8')\n"
        "print(json.dumps({'score': 10.0 + n}))\n",
        encoding="utf-8",
    )

    b1 = ctx.run_bench(str(script), repeats=1, auto_log=False)
    assert b1["ok"] is True and b1["cache_hit"] is False
    assert b1["score_stats"]["median"] == 11.0
    assert counter_file.read_text(encoding="utf-8") == "1"

    b2 = ctx.run_bench(str(script), repeats=1, auto_log=False)
    assert b2["ok"] is True and b2["cache_hit"] is True
    assert b2["score_stats"]["median"] == 11.0
    assert b2["reuse_key"] == b1["reuse_key"]
    assert counter_file.read_text(encoding="utf-8") == "1"

    # Changing target file invalidates cache automatically.
    target_file.write_text("VALUE = 2\n", encoding="utf-8")
    b3 = ctx.run_bench(str(script), repeats=1, auto_log=False)
    assert b3["ok"] is True and b3["cache_hit"] is False
    assert b3["score_stats"]["median"] == 12.0
    assert counter_file.read_text(encoding="utf-8") == "2"

    # Changing script file invalidates cache automatically.
    script.write_text(script.read_text(encoding="utf-8") + "# changed\n", encoding="utf-8")
    b4 = ctx.run_bench(str(script), repeats=1, auto_log=False)
    assert b4["ok"] is True and b4["cache_hit"] is False
    assert counter_file.read_text(encoding="utf-8") == "3"

    # profile() auto-reuses cached results for identical script/target.
    p1 = ctx.profile(str(script), top_n=5)
    assert p1["ok"] is True and p1["cache_hit"] is False
    assert counter_file.read_text(encoding="utf-8") == "4"
    p2 = ctx.profile(str(script), top_n=5)
    assert p2["ok"] is True and p2["cache_hit"] is True
    assert p2["reuse_key"] == p1["reuse_key"]
    assert counter_file.read_text(encoding="utf-8") == "4"

    script.write_text(script.read_text(encoding="utf-8") + "# changed again\n", encoding="utf-8")
    p3 = ctx.profile(str(script), top_n=5)
    assert p3["ok"] is True and p3["cache_hit"] is False
    assert counter_file.read_text(encoding="utf-8") == "5"


def test_run_bench_string_command_with_flags_caches_and_hits(tmp_path, monkeypatch):
    ctx = _load_ctx()
    monkeypatch.setenv("HARNESS_WORKSPACE", str(tmp_path))
    monkeypatch.setenv("HARNESS_CACHE_DIR", str(tmp_path / ".harness_cache"))

    target_file = tmp_path / "solver.py"
    target_file.write_text("VALUE = 1\n", encoding="utf-8")
    monkeypatch.setenv("FRONTIER_TARGET_FILE", str(target_file))

    counter_file = tmp_path / "flag_count.txt"
    counter_file.write_text("0", encoding="utf-8")
    script = tmp_path / "bench_flag.py"
    script.write_text(
        "import json, sys\n"
        "from pathlib import Path\n"
        f"cpath = Path({str(counter_file)!r})\n"
        "n = int(cpath.read_text(encoding='utf-8')) + 1\n"
        "cpath.write_text(str(n), encoding='utf-8')\n"
        "bonus = 5.0 if '--flag' in sys.argv else 0.0\n"
        "print(json.dumps({'score': 10.0 + bonus}))\n",
        encoding="utf-8",
    )

    cmd = f"{script.as_posix()} --flag"
    b1 = ctx.run_bench(cmd, repeats=2, auto_log=False)
    assert b1["ok"] is True and b1["cache_hit"] is False
    assert b1["score_stats"]["median"] == 15.0
    assert counter_file.read_text(encoding="utf-8") == "2"

    b2 = ctx.run_bench(cmd, repeats=2, auto_log=False)
    assert b2["ok"] is True and b2["cache_hit"] is True
    assert b2["score_stats"]["median"] == 15.0
    assert b2["reuse_key"] == b1["reuse_key"]
    assert counter_file.read_text(encoding="utf-8") == "2"

    b3 = ctx.run_bench(f"{script.as_posix()} --other", repeats=2, auto_log=False)
    assert b3["ok"] is True and b3["cache_hit"] is False
    assert b3["score_stats"]["median"] == 10.0
    assert counter_file.read_text(encoding="utf-8") == "4"


def test_cache_put_and_get_record_actor_telemetry(tmp_path, monkeypatch):
    import json

    ctx = _load_ctx()
    cache_dir = tmp_path / ".harness_cache"
    monkeypatch.setenv("HARNESS_WORKSPACE", str(tmp_path))
    monkeypatch.setenv("HARNESS_CACHE_DIR", str(cache_dir))
    monkeypatch.delenv("HARNESS_CACHE_EVENT_LOG", raising=False)

    # ADAPT puts an entry.
    monkeypatch.setenv("HARNESS_ACTOR", "adapt")
    put = ctx.cache_put("diagnostics", "prof_v1", {"hot": "inner"}, meta={"summary": "hot loop"})
    assert put["ok"] is True
    assert put["provenance"]["actor"] == "adapt"

    # TASK reads hit, miss, and expired entries.
    monkeypatch.setenv("HARNESS_ACTOR", "task")
    assert ctx.cache_get("diagnostics", "prof_v1")["hit"] is True
    assert ctx.cache_get("diagnostics", "missing")["hit"] is False

    ctx.cache_put("trials", "tmp_entry", {"x": 1}, ttl_s=0.02)
    time.sleep(0.05)
    exp = ctx.cache_get("trials", "tmp_entry")
    assert exp["hit"] is False and exp["expired"] is True

    log_path = cache_dir / ".cache_events.jsonl"
    assert log_path.is_file()
    events = [json.loads(line) for line in log_path.read_text(encoding="utf-8").splitlines() if line.strip()]
    assert events[0]["op"] == "put" and events[0]["actor"] == "adapt" and events[0]["ns"] == "diagnostics" and events[0]["key"] == "prof_v1"
    assert events[1]["op"] == "get" and events[1]["actor"] == "task" and events[1]["hit"] is True
    assert events[2]["op"] == "get" and events[2]["actor"] == "task" and events[2]["hit"] is False and events[2].get("expired") is None
    assert events[3]["op"] == "put" and events[3]["ns"] == "trials"
    assert events[4]["op"] == "get" and events[4]["hit"] is False and events[4]["expired"] is True


def test_task_state_and_proposals_read_only_helpers(tmp_path, monkeypatch):
    import json

    ctx = _load_ctx()
    ts_path = tmp_path / "task-state.json"
    prop_path = tmp_path / "proposals.jsonl"
    monkeypatch.setenv("HARNESS_TASK_STATE_FILE", str(ts_path))
    monkeypatch.setenv("HARNESS_PROPOSALS_FILE", str(prop_path))

    assert ctx.task_state() == {}
    assert ctx.proposals() == []

    ts_path.write_text(json.dumps({"task": {"hypothesis": "h1"}, "adapt": {"bottlenecks": []}}), encoding="utf-8")
    assert ctx.task_state()["task"]["hypothesis"] == "h1"

    prop_path.write_text("\n".join([
        json.dumps({"id": "prop@2", "status": "proposed", "hypothesis": "first"}),
        json.dumps({"id": "prop@2", "status": "evaluated", "hypothesis": "first"}),
        json.dumps({"id": "prop@4", "status": "proposed", "hypothesis": "second"}),
        json.dumps({"id": "prop@6", "status": "deferred", "hypothesis": "third"}),
    ]) + "\n", encoding="utf-8")
    all_props = ctx.proposals()
    assert [p["id"] for p in all_props] == ["prop@2", "prop@4", "prop@6"]
    assert all_props[0]["status"] == "evaluated"
    active_props = ctx.proposals(active_only=True)
    assert [p["id"] for p in active_props] == ["prop@4", "prop@6"]
