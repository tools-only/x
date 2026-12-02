"""Pair saved Frontier candidates with nearby baseline evaluations without model calls."""

from __future__ import annotations

import argparse
import hashlib
import json
import math
from pathlib import Path


ARMS = ("bare_pi", "fixed", "l1_l3", "l1_l4", "l1_l5", "full")


def score(task: object, path: Path) -> dict[str, object]:
    result = task.evaluate_program(path)
    metrics = result if isinstance(result, dict) else result.metrics
    valid = float(metrics.get("valid", 0)) > 0
    value = float(metrics.get("combined_score", 0))
    return {"valid": valid, "score": value if math.isfinite(value) else None,
            "metrics": metrics}


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--frontier", type=Path, default=Path("/root/frontier-engineering"))
    parser.add_argument("--repeats", type=int, default=2)
    args = parser.parse_args()
    if args.repeats < 1:
        parser.error("--repeats must be positive")
    if args.output.exists():
        parser.error(f"output already exists: {args.output}")

    from frontier_eval.tasks.unified.spec import load_unified_task_spec
    from frontier_eval.tasks.unified.task import UnifiedTask
    from omegaconf import OmegaConf

    source = args.source.resolve()
    manifest = json.loads((source / "manifest.json").read_text(encoding="utf-8"))
    arms = manifest["arms"]
    if tuple(arms) != ARMS:
        parser.error(f"unexpected arms: {arms}")
    frontier = args.frontier.resolve()
    spec = load_unified_task_spec(task_cfg={"benchmark": "Cryptographic/SHA-256"}, repo_root=frontier)
    initial_hash = hashlib.sha256(spec.initial_program_path.read_bytes()).hexdigest()
    candidates: dict[str, list[Path]] = {}
    for position, arm in enumerate(arms, 1):
        folder = source / f"{position:02d}-{arm}" / "candidates"
        baseline = folder / "candidate_000.cpp"
        if hashlib.sha256(baseline.read_bytes()).hexdigest() != initial_hash:
            parser.error(f"initial code differs: {arm}")
        candidates[arm] = sorted(folder.glob("candidate_*.cpp"))[1:]

    cfg = OmegaConf.create({"task": {"benchmark": "Cryptographic/SHA-256"}})
    task = UnifiedTask(cfg, repo_root=frontier)
    args.output.mkdir(parents=True)
    output = args.output / "paired.jsonl"
    metadata = {"source": str(source), "frontier": str(frontier),
                "frontier_revision": manifest["frontier_revision"],
                "initial_sha256": initial_hash, "repeats": args.repeats,
                "protocol": "serial B-C-B; reversed arm order on alternating repeats; no model calls",
                "candidates": {arm: len(paths) for arm, paths in candidates.items()}}
    (args.output / "protocol.json").write_text(json.dumps(metadata, indent=2) + "\n", encoding="utf-8")
    with output.open("w", encoding="utf-8") as sink:
        for repeat in range(args.repeats):
            order = list(arms if repeat % 2 == 0 else reversed(arms))
            for arm in order:
                for candidate in candidates[arm]:
                    baseline_before = score(task, spec.initial_program_path)
                    measured = score(task, candidate)
                    baseline_after = score(task, spec.initial_program_path)
                    neighbors = (baseline_before, baseline_after)
                    valid = measured["valid"] and all(item["valid"] for item in neighbors)
                    baseline_score = sum(float(item["score"]) for item in neighbors) / 2 if valid else None
                    relative = float(measured["score"]) / baseline_score if valid and baseline_score and baseline_score > 0 else None
                    row = {"repeat": repeat + 1, "arm": arm, "candidate": str(candidate),
                           "candidate_sha256": hashlib.sha256(candidate.read_bytes()).hexdigest(),
                           "baseline_before": baseline_before, "candidate_result": measured,
                           "baseline_after": baseline_after, "relative_score": relative}
                    sink.write(json.dumps(row, default=str) + "\n")
                    sink.flush()
                    print(json.dumps({"repeat": repeat + 1, "arm": arm, "candidate": candidate.name,
                                      "relative_score": relative}), flush=True)


if __name__ == "__main__":
    main()
