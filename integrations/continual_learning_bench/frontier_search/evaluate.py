"""Score one Frontier candidate on CL-Bench development rollouts."""

from __future__ import annotations

import argparse
import ast
import json
import math
import os
import statistics
import sys
import time
from pathlib import Path


def read_max_tokens(candidate: Path) -> int:
    statements = ast.parse(candidate.read_text(encoding="utf-8")).body
    match statements:
        case [ast.Assign(targets=[ast.Name(id="MAX_TOKENS")], value=ast.Constant(value=value))]:
            if type(value) is int and 1024 <= value <= 32768:
                return value
    raise ValueError("expected one MAX_TOKENS assignment with an integer in [1024, 32768]")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--candidate", type=Path, required=True)
    parser.add_argument("--print-max-tokens", action="store_true", help="print the selected native ICL limit")
    args = parser.parse_args()
    output = Path.cwd()

    try:
        max_tokens = read_max_tokens(args.candidate)
    except (SyntaxError, ValueError) as exc:
        if args.print_max_tokens:
            parser.error(str(exc))
        (output / "metrics.json").write_text(
            json.dumps({"valid": 0}), encoding="utf-8"
        )
        (output / "artifacts.json").write_text(
            json.dumps({"error_message": f"Invalid candidate: {exc}"}), encoding="utf-8"
        )
        return
    if args.print_max_tokens:
        print(max_tokens)
        return

    clbench = Path(os.environ["CLBENCH_ROOT"]).resolve()
    config = json.loads(Path(os.environ["CLBENCH_DEV_CONFIG"]).read_text(encoding="utf-8"))
    rollouts = config["rollouts"]
    if not isinstance(rollouts, list) or not rollouts or any(
        not isinstance(params, dict) or not params or "schedule" in params
        for params in rollouts
    ):
        raise ValueError("provide explicit development task parameters without named schedules")
    system_params = config.get("system", {})
    if {"max_tokens", "system_prompt"} & system_params.keys():
        raise ValueError("use the native ICL prompt and supply max_tokens through the candidate")

    sys.path.insert(0, str(clbench))
    from src.interface import run_task
    from src.registry import get_system_class, get_task_class

    system_class = get_system_class("icl")
    task_class = get_task_class(config["task"])
    os.chdir(clbench)
    scores = []
    evidence = []
    started = time.monotonic()
    for params in rollouts:
        task = task_class(**params)
        system = system_class(**system_params, max_tokens=max_tokens)
        result = run_task(task, system, show_progress=False)
        if len(result.instance_outcomes) < 2 or not math.isfinite(result.score):
            raise RuntimeError("each development rollout must score at least two instances")
        scores.append(result.score)
        evidence.append({
            "mean_reward": result.score,
            "instances": len(result.instance_outcomes),
        })

    (output / "metrics.json").write_text(json.dumps({
        "valid": 1,
        "combined_score": statistics.mean(scores),
        "rollout_count": len(scores),
        "elapsed_seconds": time.monotonic() - started,
    }), encoding="utf-8")
    (output / "artifacts.json").write_text(json.dumps({
        "max_tokens": max_tokens,
        "rollouts": evidence,
    }), encoding="utf-8")


if __name__ == "__main__":
    main()
