"""Paired comparison of ablation arms from their summary.jsonl files.

Rows are paired by (task_id, repeat_idx); each arm is compared with the baseline arm over the
keys both have. Deltas are candidate minus baseline. No significance is computed.
"""

from __future__ import annotations

import argparse
import json
import math
from pathlib import Path
from typing import Any

# None: spending more or fewer evaluations is neither a win nor a loss.
METRICS: dict[str, str | None] = {
    "primary_score": "higher",
    "valid_rate": "higher",
    "eval_calls": None,
    "total_tokens": "lower",
    "reasoning_tokens": "lower",
    "wall_seconds": "lower",
    "failure_flag": "lower",
}

Key = tuple[Any, Any]
Arms = dict[str, dict[Key, dict[str, Any]]]


def load_rows(path: Path) -> list[dict[str, Any]]:
    if path.is_dir():
        path = path / "summary.jsonl"
    if not path.is_file():
        raise ValueError(f"no such summary file: {path}")
    rows: list[dict[str, Any]] = []
    for number, line in enumerate(path.read_text(encoding="utf-8").split("\n"), 1):
        if not line.strip():
            continue
        try:
            row = json.loads(line)
        except json.JSONDecodeError as error:
            raise ValueError(f"{path}:{number}: not JSON ({error.msg})") from error
        if not isinstance(row, dict):
            raise ValueError(f"{path}:{number}: not a JSON object")
        rows.append(row)
    return rows


def group_arms(paths: list[Path], labels: list[str]) -> tuple[Arms, list[dict[str, Any]]]:
    if labels and len(labels) != len(paths):
        raise ValueError("give --label once per input path, in the same order, or not at all")
    arms: Arms = {}
    unkeyed: list[dict[str, Any]] = []
    for index, path in enumerate(paths):
        for row in load_rows(path):
            # method carries the variant ID; several variants can share one ablation_arm.
            arm = row.get("method") or row.get("ablation_arm") or (labels[index] if labels else None)
            if not arm:
                raise ValueError(f"{path}: a row has neither method nor ablation_arm; pass --label")
            key = (row.get("task_id"), row.get("repeat_idx"))
            if None in key:
                unkeyed.append({"arm": arm, "source": str(path), "run_id": row.get("run_id")})
                continue
            rows = arms.setdefault(str(arm), {})
            if key in rows:
                raise ValueError(
                    f"duplicate row for arm {arm}, task_id={key[0]}, repeat_idx={key[1]} (second one in {path}); "
                    "remove the rerun you do not want compared"
                )
            rows[key] = row
    return arms, unkeyed


def _number(value: Any) -> float | None:
    if isinstance(value, (int, float)) and math.isfinite(value):
        return float(value)
    return None


def _ratio(numerator: float | None, denominator: float | None) -> float | None:
    if numerator is None or denominator is None or denominator <= 0:
        return None
    return numerator / denominator


def _total(rows: list[dict[str, Any]], field: str) -> float | None:
    """Sum of a field, or None when there is nothing to sum or any row lacks it."""
    values = [_number(row.get(field)) for row in rows]
    if not values or any(value is None for value in values):
        return None
    return sum(values)


def compare_metric(pairs: list[tuple[dict, dict]], metric: str, better: str | None) -> dict[str, Any]:
    values = [(_number(base.get(metric)), _number(cand.get(metric))) for base, cand in pairs]
    usable = [index for index, (base, cand) in enumerate(values) if base is not None and cand is not None]
    deltas = [values[index][1] - values[index][0] for index in usable]
    higher = sum(delta > 0 for delta in deltas)
    lower = sum(delta < 0 for delta in deltas)
    result: dict[str, Any] = {
        "metric": metric,
        "better": better,
        "n_pairs": len(usable),
        "mean_delta": _ratio(sum(deltas), len(deltas)),
        "baseline_higher": lower,
        "candidate_higher": higher,
        "baseline_wins": None if better is None else (lower if better == "higher" else higher),
        "candidate_wins": None if better is None else (higher if better == "higher" else lower),
        "ties": len(deltas) - higher - lower,
        "basis": "unweighted mean over the n_pairs pairs where both arms have a value",
    }
    for side, position in (("baseline", 0), ("candidate", 1)):
        total = sum(values[index][position] for index in usable) if usable else None
        result[side] = {
            "n_present": sum(value[position] is not None for value in values),
            "sum": total,
            "mean": _ratio(total, len(usable)),
        }
    if metric == "failure_flag":
        result["basis"] = "failed runs / n_pairs; sum is the failed-run count"
    if metric == "valid_rate":
        rows = [[pairs[index][position] for index in usable] for position in (0, 1)]
        result["row_basis"] = sorted({
            str(row.get("valid_rate_basis") or "(row states no basis)") for side in rows for row in side
        })
        result["pooled"] = {"basis": "sum(scored_evaluations) / sum(attempted_iterations) over the same pairs"}
        for side, position in (("baseline", 0), ("candidate", 1)):
            result[side]["sum"] = None
            scored = _total(rows[position], "scored_evaluations")
            attempted = _total(rows[position], "attempted_iterations")
            result["pooled"][side] = {
                "scored_evaluations": scored,
                "attempted_iterations": attempted,
                "ratio": _ratio(scored, attempted),
            }
    return result


def tokens_per_score_point(pairs: list[tuple[dict, dict]]) -> dict[str, Any]:
    usable = [
        pair for pair in pairs
        if all(_number(row.get(field)) is not None for row in pair for field in ("total_tokens", "primary_score"))
    ]
    result: dict[str, Any] = {
        "basis": "sum(total_tokens) / sum(primary_score) over the pairs where both arms have both values; "
                 "none when the score sum is not positive",
        "n_pairs": len(usable),
    }
    for side, position in (("baseline", 0), ("candidate", 1)):
        rows = [pair[position] for pair in usable]
        tokens = _total(rows, "total_tokens")
        score = _total(rows, "primary_score")
        result[side] = {"total_tokens": tokens, "primary_score_sum": score, "ratio": _ratio(tokens, score)}
    return result


def compare(arms: Arms, baseline: str | None = None) -> list[dict[str, Any]]:
    if len(arms) < 2:
        raise ValueError(f"need at least two arms, found {sorted(arms) or 'none'}")
    baseline = baseline or next(iter(arms))
    if baseline not in arms:
        raise ValueError(f"unknown --baseline {baseline!r}; arms are {sorted(arms)}")
    comparisons = []
    for candidate, candidate_rows in arms.items():
        if candidate == baseline:
            continue
        base_rows = arms[baseline]
        matched = [key for key in base_rows if key in candidate_rows]
        pairs = [(base_rows[key], candidate_rows[key]) for key in matched]
        unpaired = [
            {"arm": arm, "task_id": key[0], "repeat_idx": key[1]}
            for arm, rows, other in ((baseline, base_rows, candidate_rows), (candidate, candidate_rows, base_rows))
            for key in rows if key not in other
        ]
        comparisons.append({
            "baseline": baseline,
            "candidate": candidate,
            "matched_pairs": len(pairs),
            "unpaired": unpaired,
            "metrics": [compare_metric(pairs, metric, better) for metric, better in METRICS.items()],
            "tokens_per_score_point": tokens_per_score_point(pairs),
        })
    return comparisons


def _fmt(value: float | None) -> str:
    if value is None:
        return "-"
    if float(value).is_integer():
        return str(int(value))
    return f"{value:.6g}" if abs(value) < 1e6 else f"{value:.1f}"


def format_report(report: dict[str, Any]) -> str:
    lines: list[str] = []
    header = ("metric", "better", "n", "base_n", "base_sum", "base_mean", "cand_n", "cand_sum", "cand_mean",
              "mean_delta", "base_wins", "cand_wins", "ties")
    for comparison in report["comparisons"]:
        lines += [
            f"baseline: {comparison['baseline']}   candidate: {comparison['candidate']}   "
            f"(delta = candidate - baseline)",
            f"matched pairs: {comparison['matched_pairs']}   unpaired rows: {len(comparison['unpaired'])}",
        ]
        table = [header]
        for item in comparison["metrics"]:
            base, cand = item["baseline"], item["candidate"]
            table.append((
                item["metric"], item["better"] or "-", str(item["n_pairs"]),
                str(base["n_present"]), _fmt(base["sum"]), _fmt(base["mean"]),
                str(cand["n_present"]), _fmt(cand["sum"]), _fmt(cand["mean"]),
                _fmt(item["mean_delta"]), _fmt(item["baseline_wins"]), _fmt(item["candidate_wins"]),
                str(item["ties"]),
            ))
        widths = [max(len(row[column]) for row in table) for column in range(len(header))]
        lines += ["  ".join(cell.ljust(width) for cell, width in zip(row, widths)).rstrip() for row in table]
        for item in comparison["metrics"]:
            if item["better"] is None:
                lines.append(f"{item['metric']}: baseline higher in {item['baseline_higher']}, "
                             f"candidate higher in {item['candidate_higher']}, tied in {item['ties']}")
        valid = next(item for item in comparison["metrics"] if item["metric"] == "valid_rate")
        for side in ("baseline", "candidate"):
            pooled = valid["pooled"][side]
            lines.append(f"pooled valid_rate {side}: {_fmt(pooled['scored_evaluations'])}/"
                         f"{_fmt(pooled['attempted_iterations'])} = {_fmt(pooled['ratio'])}")
        per_point = comparison["tokens_per_score_point"]
        for side in ("baseline", "candidate"):
            item = per_point[side]
            lines.append(f"tokens per score point {side}: total_tokens={_fmt(item['total_tokens'])} / "
                         f"primary_score_sum={_fmt(item['primary_score_sum'])} = {_fmt(item['ratio'])} "
                         f"({per_point['n_pairs']} pairs)")
        lines.append("basis:")
        lines.append(f"  means: {comparison['metrics'][0]['basis']}")
        lines.append(f"  failure_flag: {comparison['metrics'][-1]['basis']}")
        lines += [f"  valid_rate (per run): {basis}" for basis in valid["row_basis"]]
        lines.append(f"  pooled valid_rate: {valid['pooled']['basis']}")
        lines.append(f"  tokens per score point: {per_point['basis']}")
        lines += [f"unpaired: {row['arm']} task_id={row['task_id']} repeat_idx={row['repeat_idx']}"
                  for row in comparison["unpaired"]]
        lines.append("")
    lines += [f"dropped, no task_id/repeat_idx: {row['arm']} run_id={row['run_id']} in {row['source']}"
              for row in report["unkeyed_rows"]]
    return "\n".join(lines).rstrip()


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("paths", nargs="+", type=Path, help="summary.jsonl files, or directories containing one.")
    parser.add_argument("--label", action="append", default=[],
                        help="Arm name per path, used only for rows with neither method nor ablation_arm.")
    parser.add_argument("--baseline", help="Arm to compare against (default: the first arm read).")
    parser.add_argument("--json", action="store_true", help="Machine-readable output.")
    args = parser.parse_args(argv)
    try:
        arms, unkeyed = group_arms(args.paths, args.label)
        report = {"comparisons": compare(arms, args.baseline), "unkeyed_rows": unkeyed}
    except ValueError as error:
        parser.error(str(error))
    print(json.dumps(report, indent=2, allow_nan=False) if args.json else format_report(report))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
