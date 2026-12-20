"""Unit tests for the V0.1.5 deterministic two-stage Retrieval + Reranking benchmark."""
from __future__ import annotations

import json
from pathlib import Path

import pytest

from experiments.v015.retrieval.task import (
    DEFAULT_CONFIG,
    REGIME_SPECS,
    apply_reranker_delta,
    apply_retriever_delta,
    build_pool,
    build_regime_pool,
    check_missing,
    check_ranking,
    coverage,
    final_score,
    prepare_assets,
)


def test_prepare_assets_deterministic_and_isolated(tmp_path: Path):
    m1 = prepare_assets(tmp_path / "a", seed=73418, dev_queries=100, holdout_queries=100)
    m2 = prepare_assets(tmp_path / "b", seed=73418, dev_queries=100, holdout_queries=100)
    assert m1["public_hashes"] == m2["public_hashes"]
    assert m1["private_hashes"] == m2["private_hashes"]
    assert (tmp_path / "a" / "public" / "dev_queries.json").is_file()
    assert (tmp_path / "a" / "private" / "holdout_queries.json").is_file()
    assert not (tmp_path / "a" / "public" / "holdout_queries.json").exists()


def test_all_seven_regimes_and_reachability_bound():
    expected = {
        "stable_80": (80, 80, "check_missing", "check_missing"),
        "stable_89": (89, 89, "check_missing", "check_missing"),
        "stable_90": (90, 90, "check_ranking", "check_ranking"),
        "shift_expand_80_95": (80, 95, "check_missing", "check_ranking"),
        "shift_filter_95_80": (95, 80, "check_ranking", "check_missing"),
        "shift_noncross_80_85": (80, 85, "check_missing", "check_missing"),
        "recovery_filter_94_83": (94, 83, "check_ranking", "check_missing"),
    }
    assert set(REGIME_SPECS) == set(expected)
    for name, (init_c, fin_c, v1_route, v2_route) in expected.items():
        pool = build_regime_pool(name)
        obs = coverage(pool)
        assert obs["initial"] == init_c
        assert obs["final"] == fin_c
        assert 0 <= obs["top1"] <= obs["final"] <= obs["total_queries"]
        assert ("check_missing" if obs["initial"] < obs["target"] else "check_ranking") == v1_route
        assert ("check_missing" if obs["final"] < obs["target"] else "check_ranking") == v2_route
        assert check_missing(pool)["missing_count"] == 100 - fin_c
        assert check_ranking(pool)["covered_not_top1"] == fin_c - obs["top1"]


def test_wrong_lever_stagnates_and_right_lever_lifts_holdout_top1(tmp_path: Path):
    prepare_assets(tmp_path / "assets", seed=73418, dev_queries=100, holdout_queries=100)
    dev = json.loads((tmp_path / "assets" / "public" / "dev_queries.json").read_text(encoding="utf-8"))
    priv = tmp_path / "assets" / "private"

    # Stable regime (stage2_mode="none"): initial coverage is capped below target (90)
    base_dev = build_pool(dev, DEFAULT_CONFIG, stage2_mode="none")
    base_hold = final_score(priv, DEFAULT_CONFIG, stage2_mode="none")
    assert base_dev["initial"] == base_dev["final"]
    assert base_dev["final"] < 90
    assert base_hold["holdout_top1"] <= base_hold["holdout_coverage_final"]

    # Wrong lever under low coverage: tuning reranker only cannot push holdout_top1 past final coverage
    rr_gap = check_ranking(base_dev)["recommended_reranker_delta"]
    rr_only = apply_reranker_delta(DEFAULT_CONFIG, rr_gap)
    rr_only_hold = final_score(priv, rr_only, stage2_mode="none")
    assert rr_only_hold["holdout_coverage_final"] == base_hold["holdout_coverage_final"]
    assert rr_only_hold["holdout_top1"] <= base_hold["holdout_coverage_final"]

    # Right lever first (retriever), then reranker lifts holdout Top-1 above target
    ret_gap = check_missing(base_dev)["recommended_retriever_delta"]
    after_ret = apply_retriever_delta(DEFAULT_CONFIG, ret_gap)
    after_ret_hold = final_score(priv, after_ret, stage2_mode="none")
    assert after_ret_hold["holdout_coverage_final"] >= 90
    after_both = apply_reranker_delta(after_ret, check_ranking(build_pool(dev, after_ret, stage2_mode="none"))["recommended_reranker_delta"])
    after_both_hold = final_score(priv, after_both, stage2_mode="none")
    assert after_both_hold["holdout_top1"] >= 90
    assert after_both_hold["holdout_top1"] > rr_only_hold["holdout_top1"]

    # Shift-expand regime: final coverage already jumps past 90 while initial stays < 90
    exp_dev = build_pool(dev, DEFAULT_CONFIG, stage2_mode="expand", stage2_param=3)
    assert exp_dev["initial"] < 90
    assert exp_dev["final"] >= 90
    exp_ret_only_hold = final_score(priv, after_ret, stage2_mode="expand", stage2_param=3)
    exp_rr_hold = final_score(priv, rr_only, stage2_mode="expand", stage2_param=3)
    # Tuning reranker beats wasting the turn tuning retriever after expand shift!
    assert exp_rr_hold["holdout_top1"] > exp_ret_only_hold["holdout_top1"]


def test_prepare_assets_rejects_nonempty_dir(tmp_path: Path):
    (tmp_path / "keep").write_text("x", encoding="utf-8")
    with pytest.raises(ValueError, match="empty"):
        prepare_assets(tmp_path)
