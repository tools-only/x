"""Unit tests for the domain-agnostic CodeAct helper packages/cognitive-harness/src/harness_ctx.py."""
from __future__ import annotations

import importlib.util
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
CTX_PATH = ROOT / "packages" / "cognitive-harness" / "src" / "harness_ctx.py"


def _load_ctx():
    spec = importlib.util.spec_from_file_location("harness_ctx_under_test", CTX_PATH)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = mod
    spec.loader.exec_module(mod)
    return mod


def test_harness_ctx_state_ledger_branches_and_plateau(tmp_path, monkeypatch):
    ctx = _load_ctx()
    ws = tmp_path / "ws"
    work = ws / "work"
    archive = ws / ".archive"
    work.mkdir(parents=True)
    archive.mkdir(parents=True)
    state_file = ws / ".frontier_state.json"
    ledger_file = work / "experiment_ledger.jsonl"
    best_file = archive / "best.py"
    best_file.write_text("def solve():\n    return 1\n", encoding="utf-8")

    branch_file = work / "inc_eval_v2.py"
    branch_file.write_text("def solve():\n    x = 2\n    return x\n", encoding="utf-8")

    state_file.write_text(
        json.dumps(
            {
                "iteration": 4,
                "no_progress_streak": 3,
                "plateau_active": True,
                "plateau_switch_after": 2,
                "plateau_switches": 1,
                "plateau_suppressed_by": "keep_draft",
                "trajectory_rows": [
                    {"iter": 1, "valid": True, "score": 10.0},
                    {"iter": 2, "valid": True, "score": 12.0},
                ],
                "draft_backups": [
                    {"path": "./.archive/last_draft_iter3.py", "sha12": "deadbeef1234", "bytes": 42}
                ],
            }
        ),
        encoding="utf-8",
    )
    # Seed one malformed line to ensure defensive parsing.
    ledger_file.write_text("{not valid json\n", encoding="utf-8")

    monkeypatch.setenv("HARNESS_WORKSPACE", str(ws))
    monkeypatch.setenv("HARNESS_STATE_FILE", str(state_file))
    monkeypatch.setenv("HARNESS_LEDGER_FILE", str(ledger_file))
    monkeypatch.setenv("HARNESS_BRANCHES_DIR", str(work))
    monkeypatch.setenv("HARNESS_BEST_FILE", str(best_file))
    monkeypatch.setenv("HARNESS_ITERATION", "4")

    assert ctx.state()["iteration"] == 4
    off = ctx.official_ledger()
    assert len(off) == 2
    assert all(row["source"] == "official" for row in off)

    # Attempting to pass source='official' or unknown verdict must be sanitized.
    r1 = ctx.log_experiment(
        hypothesis="incremental delta estimator",
        artifact="work/inc_eval_v2.py",
        lever_class="incremental_eval",
        metrics={"speedup": 3.2},
        verdict="bogus_status",
        source="official",
        conclusion="prefix bound drifted on case 12",
    )
    assert r1["source"] == "local_agent"
    assert r1["verdict"] == "inconclusive"
    assert r1["artifact_ref"] == "work/inc_eval_v2.py"
    assert isinstance(r1["artifact_sha"], str) and len(r1["artifact_sha"]) == 12
    assert r1["iteration"] == 4

    r2 = ctx.log_experiment(
        hypothesis="random single swap without restart",
        lever_class="neighborhood",
        verdict="refuted",
        conclusion="stalled on local optimum",
    )
    assert r2["source"] == "local_agent"
    assert r2["refuted"] is True

    # Duplicate refuted hypothesis should deduplicate in refuted_directions().
    ctx.log_experiment(
        hypothesis="random single swap without restart",
        lever_class="neighborhood",
        refuted=True,
        conclusion="repeated stall",
    )

    assert len(ctx.local_ledger()) == 3
    assert len(ctx.local_ledger(lever_class="incremental_eval")) == 1
    assert len(ctx.ledger(source="official")) == 2
    assert len(ctx.ledger(source="local_agent")) == 3
    assert len(ctx.ledger()) == 5

    refuted = ctx.refuted_directions()
    assert len(refuted) == 1
    assert refuted[0]["hypothesis"] == "random single swap without restart"

    branches = ctx.branches()
    ws_branches = [b for b in branches if b["kind"] == "workspace_branch"]
    backups = [b for b in branches if b["kind"] == "draft_backup"]
    assert len(ws_branches) == 1
    assert ws_branches[0]["path"] == "work/inc_eval_v2.py"
    assert ws_branches[0]["diff_vs_best"] == {"added": 2, "removed": 1}
    assert ws_branches[0]["last_experiment"]["experiment_id"] == r1["experiment_id"]
    assert len(backups) == 1
    assert backups[0]["path"] == "./.archive/last_draft_iter3.py"

    pv = ctx.plateau_view()
    assert pv["official_no_improve_streak"] == 3
    assert pv["plateau_active"] is True
    assert pv["plateau_suppressed_by"] == "keep_draft"
    assert pv["local_experiments_count"] == 3
    assert pv["tried_lever_classes"] == ["incremental_eval", "neighborhood"]
    assert len(pv["refuted_directions"]) == 1
    assert len(pv["active_branches"]) == 1
    assert len(pv["official_recent"]) == 2
    monkeypatch.setenv("HARNESS_STARTER_PACK", "1")
    assert "log_experiment" in ctx.help()

    # Slice 4: artifact_digest (direct AST parse + snapshot) and run_health().
    branch_file.write_text(
        "import math\nLIMIT = 10\nclass Solver:\n    def run(self, x):\n        return x\ndef helper(a, b):\n    return math.hypot(a, b)\n",
        encoding="utf-8",
    )
    dig = ctx.artifact_digest("work/inc_eval_v2.py")
    assert dig["path"] == "work/inc_eval_v2.py"
    assert "math" in dig["imports"]
    assert "LIMIT" in dig["constants"]
    assert any(s.startswith("class Solver [run]") for s in dig["symbols"])
    assert any(s.startswith("def helper(a, b)") for s in dig["symbols"])
    assert ctx.run_health() == {}


def _setup_ctx_ws(tmp_path, monkeypatch, state=None):
    ctx = _load_ctx()
    ws = tmp_path / "ws5"
    work = ws / "work"
    archive = ws / ".archive"
    work.mkdir(parents=True)
    archive.mkdir(parents=True)
    state_file = ws / ".frontier_state.json"
    state_file.write_text(json.dumps(state or {}), encoding="utf-8")
    monkeypatch.setenv("HARNESS_WORKSPACE", str(ws))
    monkeypatch.setenv("HARNESS_STATE_FILE", str(state_file))
    monkeypatch.setenv("HARNESS_BRANCHES_DIR", str(work))
    monkeypatch.setenv("HARNESS_LEDGER_FILE", str(work / "experiment_ledger.jsonl"))
    return ctx, ws, work, archive


def _seed_solutions(ws, archive, work):
    (archive / "candidate_000.py").write_text(
        "import math\n\nK = 1\n\n@deco\ndef solve():\n    return math.floor(K)\n",
        encoding="utf-8",
    )
    (archive / "candidate_001.py").write_text(
        "import math\n\nK = 2\n\n@deco\ndef solve():\n    x = math.floor(K)\n    return x\n",
        encoding="utf-8",
    )
    (archive / "candidate_002.py").write_text(
        "import math\n\nK = 3\n\ndef helper(a):\n    return a + 1\n\ndef solve():\n    return helper(math.floor(K))\n",
        encoding="utf-8",
    )
    (work / "branch.py").write_text(
        "import math\n\nK = 9\n\ndef solve():\n    return math.floor(K)\n",
        encoding="utf-8",
    )
    return {
        "iteration": 3,
        "solutions": [
            {"iter": 1, "sha8": "11111111", "parent": None, "parent_iter": None, "archive_file": ".archive/candidate_000.py",
             "valid": True, "score": 1.0, "delta_best": 1.0, "eval_s": 5.0, "eval_budget_pct": 10.0, "code_bytes": 60,
             "diff_added": 3, "diff_removed": 0, "structure": {"symbols": ["solve"], "constants": {"K": "1"}},
             "structure_delta": {"change_kind": "initial", "added_symbols": ["solve"], "removed_symbols": [], "changed_symbols": [], "changed_constants": {}},
             "change_kind": "initial", "pareto_tags": ["fast_high"], "hypothesis": "h1", "review_pin_ref": "it1"},
            {"iter": 2, "sha8": "22222222", "parent": None, "parent_iter": 1, "archive_file": ".archive/candidate_001.py",
             "valid": True, "score": 2.0, "delta_best": 1.0, "eval_s": 20.0, "eval_budget_pct": 40.0, "code_bytes": 80,
             "diff_added": 1, "diff_removed": 1, "structure": {"symbols": ["solve"], "constants": {"K": "2"}},
             "structure_delta": {"change_kind": "constants_only", "added_symbols": [], "removed_symbols": [], "changed_symbols": [], "changed_constants": {"K": ["1", "2"]}},
             "change_kind": "constants_only", "pareto_tags": ["compact_high"], "hypothesis": "h2", "review_pin_ref": "it2"},
            {"iter": 3, "sha8": "33333333", "parent": None, "parent_iter": 2, "archive_file": ".archive/candidate_002.py",
             "valid": True, "score": 3.0, "delta_best": 1.0, "eval_s": 30.0, "eval_budget_pct": 80.0, "code_bytes": 100,
             "diff_added": 4, "diff_removed": 2, "structure": {"symbols": ["helper", "solve"], "constants": {"K": "3"}},
             "structure_delta": {"change_kind": "structural_edit", "added_symbols": ["helper"], "removed_symbols": [], "changed_symbols": ["solve"], "changed_constants": {}},
             "change_kind": "structural_edit", "pareto_tags": ["distinct_branch"], "hypothesis": "h3", "review_pin_ref": "it3"},
        ],
        "trajectory_rows": [{"iter": 1, "valid": True, "score": 1.0}, {"iter": 2, "valid": True, "score": 2.0}, {"iter": 3, "valid": True, "score": 3.0}],
    }


def test_slice5a_solutions_views_diff_extract(tmp_path, monkeypatch):
    ctx, ws, work, archive = _setup_ctx_ws(tmp_path, monkeypatch, {})
    state = _seed_solutions(ws, archive, work)
    (ws / ".frontier_state.json").write_text(json.dumps(state), encoding="utf-8")

    sols = ctx.solutions()
    assert [s["iter"] for s in sols] == [1, 2, 3]
    assert sols[0]["archive_file"] == ".archive/candidate_000.py"
    assert ctx.solutions(valid_only=True, limit=2)[0]["iter"] == 2
    view = ctx.solution_view("best")
    assert view["iter"] == 3 and view["lines"] >= 4 and view["chars"] > 0
    view2 = ctx.solution_view("it2")
    assert view2["iter"] == 2 and view2["archive_file"] == ".archive/candidate_001.py"
    fast = ctx.solution_view("fast")
    assert fast["iter"] == 1
    compact = ctx.solution_view("compact")
    assert compact["iter"] == 2
    distinct = ctx.solution_view("distinct")
    assert distinct["iter"] == 3
    sha = ctx.solution_view("33333333")
    assert sha["iter"] == 3

    # read_solution basic + truncation
    text = ctx.read_solution("it1")
    assert "def solve():" in text and "K = 1" in text
    assert ctx.read_solution("it1", max_chars=10).endswith("chars]")

    # path escape blocked: explicit .. path inside workspace? a file outside workspace should raise
    outside = tmp_path / "outside.py"
    outside.write_text("x = 1\n", encoding="utf-8")
    try:
        ctx.read_solution(str(outside))
        raise AssertionError("expected ValueError for outside-workspace ref")
    except ValueError:
        pass

    # diff_solutions summary / symbols / unified / symbol
    summary = ctx.diff_solutions("it1", "best")
    assert summary["mode"] == "summary"
    assert summary["a"]["iter"] == 1 and summary["b"]["iter"] == 3
    assert "helper" in summary["added_symbols"]
    sym = ctx.diff_solutions("it1", "it2", mode="symbols")
    assert sym["added_symbols"] == [] and sym["removed_symbols"] == []
    assert any(c["name"] == "solve" for c in sym["changed_symbols"])
    unified = ctx.diff_solutions("it1", "best", mode="unified")
    assert "def helper" in unified and "@@ " in unified or "+++ " in unified
    only_solve = ctx.diff_solutions("it1", "best", mode="unified", symbol="solve", max_lines=50)
    assert "def solve" in only_solve and "def helper" not in only_solve
    try:
        ctx.diff_solutions("it1", "best", mode="unified", symbol="nope")
        raise AssertionError("expected KeyError for missing symbol")
    except KeyError:
        pass

    # extract_symbol includes decorator and errors on missing
    ext = ctx.extract_symbol("it1", "solve")
    assert "@deco" in ext and "def solve" in ext
    h = ctx.extract_symbol("best", "helper")
    assert h.startswith("def helper")
    try:
        ctx.extract_symbol("it1", "missing")
        raise AssertionError("expected KeyError")
    except KeyError:
        pass

    # cost_gain_view / branches / plateau_view still work
    cg = ctx.cost_gain_view()
    assert isinstance(cg, dict)
    br = ctx.branches()
    assert any(b["path"] == "work/branch.py" for b in br)
    pv = ctx.plateau_view()
    assert isinstance(pv, dict)
    monkeypatch.setenv("HARNESS_STARTER_PACK", "1")
    assert "solutions" in ctx.help() and "diff_solutions" in ctx.help()


def test_slice5b_profile_and_run_bench(tmp_path, monkeypatch):
    ctx, ws, work, archive = _setup_ctx_ws(tmp_path, monkeypatch, {})

    # callable profile
    def _work(n=2000):
        return sum(i * i for i in range(n))

    prof = ctx.profile(_work, 500, top_n=5)
    assert prof["ok"] is True
    assert prof["wall_s"] >= 0 and prof["host_cpus"] >= 1
    assert isinstance(prof["top_functions"], list) and len(prof["top_functions"]) >= 1
    assert any("_work" in str(row) for row in prof["top_functions"])

    # subprocess script profile
    script = ws / "prof_script.py"
    script.write_text("total = sum(i * i for i in range(5000))\nprint(total)\n", encoding="utf-8")
    prof2 = ctx.profile(script)
    assert prof2["ok"] is True
    assert prof2["top_functions"]

    # timeout protection
    slow = ws / "slow_prof.py"
    slow.write_text("import time\ntime.sleep(5)\n", encoding="utf-8")
    prof3 = ctx.profile(slow, timeout_s=0.3)
    assert prof3["ok"] is False and "error" in prof3

    # run_bench callable: median/spread + auto log with structure delta
    state = _seed_solutions(ws, archive, work)
    state["iteration"] = 4
    (ws / ".frontier_state.json").write_text(json.dumps(state), encoding="utf-8")
    res = ctx.run_bench(
        lambda: _work(400),
        repeats=3,
        hypothesis="bench callable",
        artifact="work/branch.py",
        lever_class="incremental_eval",
    )
    assert res["ok"] is True
    assert res["repeats"] == 3
    assert "median" in res["score_stats"] and "spread" in res["score_stats"]
    assert res.get("logged_experiment_id")
    assert "structure_delta_vs_best" in res
    assert res["structure_delta_vs_best"]["change_kind"] in ("initial", "constants_only", "body_edit", "structural_edit")
    rows = ctx.local_ledger()
    assert rows and rows[-1]["auto_logged"] is True
    assert "bench" in rows[-1] and rows[-1]["bench"]["repeats"] == 3

    # run_bench command with per-case output json
    bench_script = ws / "bench_cmd.py"
    bench_script.write_text(
        "import json\nprint(json.dumps({'score': 1.5, 'cases': {'a': {'score': 1.0, 'elapsed_s': 0.01}, 'b': {'score': 2.0, 'elapsed_s': 0.02}}}))\n",
        encoding="utf-8",
    )
    res2 = ctx.run_bench([sys.executable, str(bench_script)], repeats=2, parse_fn=lambda out: json.loads(out.strip().splitlines()[-1]) if out and out.strip() else None)
    assert res2["ok"] is True, res2
    assert "case_stats" in res2
    assert "b" in res2["worst_cases"]
    assert res2["slowest_cases"][0] == "b"  # per-case elapsed_s drives slowest
    assert res2["case_stats"]["b"]["median"] == 2.0

    # timeout -> invalid, auto-logged with error conclusion
    res4 = ctx.run_bench([sys.executable, str(slow)], repeats=1, timeout_s=0.3)
    assert res4["ok"] is False
    assert res4["verdict"] == "invalid"
    assert res4["errors"] and "timeout" in res4["errors"][0]
    _last = ctx.local_ledger()[-1]
    assert "'invalid'" in repr(_last.get("verdict")) or _last.get("verdict") == "invalid"
    assert "error=" in str(_last.get("conclusion") or _last.get("bench") or "")

    # profile + run_bench mentioned in help
    monkeypatch.setenv("HARNESS_STARTER_PACK", "1")
    assert "profile" in ctx.help() and "run_bench" in ctx.help()


def test_slice6_note_need_and_needs_excluded_from_local_ledger(tmp_path, monkeypatch):
    ctx = _load_ctx()
    monkeypatch.setenv("HARNESS_WORKSPACE", str(tmp_path))
    monkeypatch.setenv("HARNESS_LEDGER_FILE", str(tmp_path / "work" / "experiment_ledger.jsonl"))
    monkeypatch.setenv("HARNESS_ITERATION", "3")
    ctx.log_experiment(hypothesis="real exp", verdict="inconclusive", conclusion="ok")
    row = ctx.note_need("local bench variance too wide", kind="noise", scope="engineering")
    assert row["entry_type"] == "task_need"
    assert row["scope"] == "engineering"
    assert row["iteration"] == 3
    assert row["id"].startswith("need-3-")
    needs_list = ctx.needs(limit=5)
    assert len(needs_list) == 1
    assert needs_list[0]["summary"] == "local bench variance too wide"
    # task_need rows must not pollute local_ledger() counts
    local_rows = ctx.local_ledger()
    assert len(local_rows) == 1
    assert local_rows[0]["hypothesis"] == "real exp"
    # A need resolved by a later experiment disappears from active needs.
    second = ctx.note_need("second need", kind="friction", scope="strategy")
    assert second["id"] != row["id"]
    ctx.log_experiment(hypothesis="resolve second", verdict="inconclusive", conclusion="done", resolved_need=second["id"])
    remaining = ctx.needs(limit=5)
    assert [n["id"] for n in remaining] == [row["id"]]
    assert len(ctx.local_ledger()) == 2
    monkeypatch.delenv("HARNESS_STARTER_PACK", raising=False)
    assert "ctx.official_ledger(" in ctx.help()
    assert "ctx.note_need(" not in ctx.help()
    monkeypatch.setenv("HARNESS_STARTER_PACK", "1")
    assert "note_need" in ctx.help()


def test_help_names_the_outer_code_surface_in_both_arms(monkeypatch):
    # The TypeScript WorkflowCtx is reachable from Python only as a body string passed to
    # ctx.revise("orchestration", ...). Nothing in the run announces it, and help() has no host call
    # site, so naming it here is the on-demand channel that costs no resident prompt bytes.
    ctx = _load_ctx()
    members = [
        "ctx.state()", "ctx.components(", "ctx.matched(", "ctx.signals()", "ctx.signal(name)",
        "ctx.incubations()", "ctx.recall()", "ctx.remember(obj)", "ctx.step(", "ctx.deliver(",
        "ctx.runTool(", "ctx.runAgent(", "ctx.evolve(", "ctx.submit(",
    ]
    for starter_pack in ("0", "1"):
        monkeypatch.setenv("HARNESS_STARTER_PACK", starter_pack)
        text = ctx.help()
        assert "// workflow-ts-v1" in text, starter_pack
        assert "solveStep(ctx)" in text and "afterSettle(outcome, ctx)" in text, starter_pack
        for member in members:
            assert member in text, f"{member} missing from help() with starter_pack={starter_pack}"
        # The one trap that silently rejects a publish.
        assert "s.output.fired" in text and "TS2339" in text, starter_pack
