"""Cross-arm comparator and the frontier summary's derived valid_rate."""

from __future__ import annotations

import json
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
for path in (ROOT, ROOT / "src", ROOT / "tools"):
    if str(path) not in sys.path:
        sys.path.insert(0, str(path))


def _normalize(run_dir: Path) -> dict:
    import run_core_ablations

    return run_core_ablations._normalize_frontier_summary(
        run_dir, {"task": "t", "repeat_idx": 0, "arm_id": "F"}, {"frontier_arm": "full"}, "m", "low", "head",
    )


def _write_jsonl(path: Path, rows: list[dict]) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("".join(json.dumps(row) + "\n" for row in rows), encoding="utf-8")
    return path


def _row(arm: str, task: str, repeat: int = 0, **values) -> dict:
    return {"method": f"layered_harness:{arm}", "ablation_arm": arm, "task_id": task, "repeat_idx": repeat, **values}


def _metric(comparison: dict, name: str) -> dict:
    return next(item for item in comparison["metrics"] if item["metric"] == name)


def _compare(capsys, *args: object) -> dict:
    import compare_arms

    assert compare_arms.main([*map(str, args), "--json"]) == 0
    return json.loads(capsys.readouterr().out)


def test_frontier_summary_derives_valid_rate(tmp_path: Path) -> None:
    payload = {"best_score": 2.0, "evaluated_candidates": 0, "attempted_iterations": 4, "completed": True}
    (tmp_path / "result.json").write_text(json.dumps(payload), encoding="utf-8")
    _write_jsonl(tmp_path / "history.jsonl", [
        {"iteration": 0, "regular_score": 1.0},
        {"iteration": 1, "regular_score": 2.0},
        {"iteration": 2, "regular_score": None},
        {"iteration": 3, "regular_score": 0.0},
        {"iteration": 4, "decision": "no_submission"},
        {"iteration": 4, "kind": "adapt_review"},
    ])

    row = _normalize(tmp_path)

    assert row["valid_rate"] == pytest.approx(0.5)
    assert row["scored_evaluations"] == 2
    assert row["attempted_iterations"] == 4
    assert row["valid_rate_basis"].startswith("scored_evaluations / attempted_iterations")


def test_valid_rate_from_the_real_tracker_output(tmp_path: Path) -> None:
    from integrations.frontier_engineering.eval_state import FrontierEvalTracker

    tracker = FrontierEvalTracker(tmp_path, iterations=3, paired_evaluation=False)
    for sha, score in (("root", 1.0), ("a", 2.0), ("b", None)):
        tracker.record_evaluation({"sha256": sha}, {
            "metrics": {"valid": float(score is not None)}, "score": score,
            "valid": score is not None, "artifact_sha256": sha,
        })
    tracker.note_no_submission(3, "none")
    tracker.finish("iterations_exhausted")

    row = _normalize(tmp_path)

    assert (row["scored_evaluations"], row["attempted_iterations"]) == (1, 3)
    assert row["valid_rate"] == pytest.approx(1 / 3)


@pytest.mark.parametrize(("payload", "history"), [
    ({"attempted_iterations": 0}, [{"iteration": 0, "regular_score": 1.0}]),
    ({}, [{"iteration": 1, "regular_score": 1.0}]),
    ({"attempted_iterations": 3}, None),
    ({"attempted_iterations": 1}, [{"iteration": 1, "regular_score": 1.0}] * 2),
])
def test_valid_rate_is_none_when_it_cannot_be_measured(tmp_path: Path, payload, history) -> None:
    (tmp_path / "result.json").write_text(json.dumps(payload), encoding="utf-8")
    if history is not None:
        _write_jsonl(tmp_path / "history.jsonl", history)

    row = _normalize(tmp_path)

    assert row["valid_rate"] is None
    assert row["attempted_iterations"] == payload.get("attempted_iterations")
    assert "attempted_iterations" in row["valid_rate_basis"]


def test_pairs_only_the_intersection_and_reports_the_rest(tmp_path: Path, capsys) -> None:
    base = _write_jsonl(tmp_path / "a" / "summary.jsonl", [
        _row("A", "t1", primary_score=1.0), _row("A", "t1", 1, primary_score=5.0),
        _row("A", "t2", primary_score=100.0),
    ])
    _write_jsonl(tmp_path / "b" / "summary.jsonl", [
        _row("B", "t1", 1, primary_score=4.0), _row("B", "t1", primary_score=3.0),
        _row("B", "t3", primary_score=100.0), {"method": "layered_harness:B", "primary_score": 9.0},
    ])

    report = _compare(capsys, base, tmp_path / "b")

    comparison = report["comparisons"][0]
    assert comparison["matched_pairs"] == 2
    assert comparison["unpaired"] == [
        {"arm": "layered_harness:A", "task_id": "t2", "repeat_idx": 0},
        {"arm": "layered_harness:B", "task_id": "t3", "repeat_idx": 0},
    ]
    assert report["unkeyed_rows"][0]["arm"] == "layered_harness:B"
    score = _metric(comparison, "primary_score")
    assert (score["baseline"]["sum"], score["candidate"]["sum"]) == (6.0, 7.0)
    assert score["mean_delta"] == pytest.approx(0.5)
    assert (score["baseline_wins"], score["candidate_wins"], score["ties"]) == (1, 1, 0)


def test_none_values_leave_the_metric_denominator(tmp_path: Path, capsys) -> None:
    path = _write_jsonl(tmp_path / "summary.jsonl", [
        _row("A", "t1", total_tokens=100, failure_flag=False, eval_calls=2),
        _row("B", "t1", total_tokens=50, failure_flag=True, eval_calls=3),
        _row("A", "t2", total_tokens=None), _row("B", "t2", total_tokens=70),
    ])

    comparison = _compare(capsys, path, "--baseline", "layered_harness:A")["comparisons"][0]

    tokens = _metric(comparison, "total_tokens")
    assert comparison["matched_pairs"] == 2
    assert tokens["n_pairs"] == 1
    assert (tokens["baseline"]["n_present"], tokens["candidate"]["n_present"]) == (1, 2)
    assert (tokens["baseline"]["sum"], tokens["candidate"]["sum"]) == (100, 50)
    assert tokens["candidate_wins"] == 1
    assert _metric(comparison, "failure_flag")["baseline_wins"] == 1
    calls = _metric(comparison, "eval_calls")
    assert calls["candidate_wins"] is None and calls["candidate_higher"] == 1
    empty = _metric(comparison, "wall_seconds")
    assert (empty["n_pairs"], empty["baseline"]["mean"], empty["mean_delta"]) == (0, None, None)


def test_zero_denominators_are_none(tmp_path: Path, capsys) -> None:
    values = {"primary_score": 0.0, "total_tokens": 10, "valid_rate": None,
              "scored_evaluations": 0, "attempted_iterations": 0}
    path = _write_jsonl(tmp_path / "summary.jsonl", [_row("A", "t1", **values), _row("B", "t1", **values)])

    comparison = _compare(capsys, path)["comparisons"][0]

    per_point = comparison["tokens_per_score_point"]["baseline"]
    assert per_point == {"total_tokens": 10, "primary_score_sum": 0.0, "ratio": None}
    valid = _metric(comparison, "valid_rate")
    assert valid["baseline"]["mean"] is None and valid["pooled"]["baseline"]["ratio"] is None


def test_table_shows_raw_totals_beside_ratios(tmp_path: Path, capsys) -> None:
    import compare_arms

    values = {"primary_score": 2.0, "valid_rate": 0.5, "total_tokens": 1234567,
              "scored_evaluations": 1, "attempted_iterations": 2, "valid_rate_basis": "the basis"}
    path = _write_jsonl(tmp_path / "summary.jsonl", [_row("A", "t1", **values), _row("B", "t2", **values),
                                                     _row("B", "t1", **values)])

    assert compare_arms.main([str(path)]) == 0
    out = capsys.readouterr().out

    assert "total_tokens=1234567" in out
    assert "1/2 = 0.5" in out
    assert "the basis" in out
    assert "unpaired: layered_harness:B task_id=t2 repeat_idx=0" in out


def test_labels_apply_only_to_rows_without_an_arm(tmp_path: Path, capsys) -> None:
    for name, score in (("x", 1.0), ("y", 2.0)):
        _write_jsonl(tmp_path / name / "summary.jsonl", [{"task_id": "t", "repeat_idx": 0, "primary_score": score}])

    report = _compare(capsys, tmp_path / "x", tmp_path / "y", "--label", "old", "--label", "new")

    assert (report["comparisons"][0]["baseline"], report["comparisons"][0]["candidate"]) == ("old", "new")


def test_ambiguous_input_is_refused(tmp_path: Path, capsys) -> None:
    import compare_arms

    path = _write_jsonl(tmp_path / "summary.jsonl", [_row("A", "t1"), _row("A", "t1"), _row("B", "t1")])

    with pytest.raises(SystemExit):
        compare_arms.main([str(path)])
    assert "duplicate row" in capsys.readouterr().err
