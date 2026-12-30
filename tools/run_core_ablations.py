"""Ready-to-run launcher for ACL 2027 core ablations (Frontier Eng Lite & CL Bench).

Safety gate: defaults to --dry-run (writes manifest.json and plan_commands.json
with zero API calls). Passing --execute ALSO requires --confirm-budget.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import os
import random
import subprocess
import sys
import tempfile
import time
import types
from pathlib import Path
from typing import Any

REPO = Path(__file__).resolve().parents[1]
CONFIG_PATH = REPO / "config" / "ablations" / "core_ablations.json"
TRACKED_FILES = (
    "packages/cognitive-harness/src/kernel/host_pi.ts",
    "packages/cognitive-harness/src/kernel/ablation_presets.ts",
    "packages/cognitive-harness/src/kernel/rolling_summary.ts",
    "packages/cognitive-harness/src/kernel/evolution_policy.ts",
    "packages/cognitive-harness/src/kernel/evolution_economics.ts",
    "packages/cognitive-harness/src/kernel/trial_controller.ts",
    "integrations/frontier_engineering/pi_extension.ts",
    "integrations/frontier_engineering/pi_algorithm.py",
    "integrations/continual_learning_bench/extension.ts",
    "integrations/continual_learning_bench/qwen_cognitive/system.py",
    "config/ablations/core_ablations.json",
)


def _load_matrix(path: Path) -> dict[str, Any]:
    return json.loads(path.read_text(encoding="utf-8"))


def _git_head() -> str:
    try:
        return subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=REPO, text=True).strip()
    except Exception:  # noqa: BLE001
        return "unknown"


def _source_hashes(config_path: Path | None = None) -> dict[str, str]:
    hashes: dict[str, str] = {}
    for rel in TRACKED_FILES:
        file_path = REPO / rel
        if file_path.is_file():
            hashes[rel] = hashlib.sha256(file_path.read_bytes()).hexdigest()
    if config_path is not None and config_path.is_file():
        try:
            key = str(config_path.resolve().relative_to(REPO)).replace("\\", "/")
        except ValueError:
            key = str(config_path.resolve())
        hashes[key] = hashlib.sha256(config_path.read_bytes()).hexdigest()
    return hashes


def _resolve_arms(matrix: dict[str, Any], wave: str, explicit_arms: str | None) -> list[str]:
    variants = matrix["variants"]
    if explicit_arms:
        arms = [item.strip() for item in explicit_arms.split(",") if item.strip()]
    else:
        waves = matrix["waves"]
        if wave not in waves:
            raise ValueError(f"unknown wave: {wave!r} (available: {sorted(waves)})")
        arms = list(waves[wave])
    unknown = [arm for arm in arms if arm not in variants]
    if unknown:
        raise ValueError(f"unknown ablation variant IDs: {unknown} (allowed: {sorted(variants)})")
    return arms


def _build_schedule(
    tasks: list[str],
    arms: list[str],
    repeats: int,
    seed: int,
    block_randomize: bool,
) -> list[dict[str, Any]]:
    rng = random.Random(seed)
    entries: list[dict[str, Any]] = []
    for repeat_idx in range(repeats):
        for task in tasks:
            order = list(arms)
            if block_randomize:
                rng.shuffle(order)
            for arm_id in order:
                entries.append({
                    "repeat_idx": repeat_idx,
                    "task": task,
                    "arm_id": arm_id,
                })
    return entries


def _periodic_every_n_for(variant: dict[str, Any], arm_key: str, cli_value: int) -> int | None:
    # The CLI value stays off other arms so their undeclared "no periodic floor" baseline survives.
    if str(variant.get(arm_key)) == "periodic_adaptation":
        return cli_value
    declared = variant.get("periodic_every_n")
    return int(declared) if declared is not None else None


def _build_frontier_command(
    entry: dict[str, Any],
    variant: dict[str, Any],
    *,
    run_dir: Path,
    frontier_root: Path,
    model: str,
    effort: str,
    iterations: int,
    max_model_calls: int,
    max_wall_seconds: int | None,
    periodic_every_n: int,
    max_adapt_reviews: int,
    continuity_max_chars: int,
) -> tuple[list[str], dict[str, str]]:
    cmd = [
        sys.executable, "-m", "integrations.frontier_engineering",
        "task=unified",
        f"task.benchmark={entry['task']}",
        "algorithm=openevolve",
        "algorithm.name=cognitive_pi",
        f"algorithm.iterations={iterations}",
        f"+algorithm.max_model_calls={max_model_calls}",
        f"+algorithm.evolution_arm={variant['frontier_arm']}",
        f"+algorithm.thinking={effort}",
        f"+algorithm.lock_reasoning_effort={'true' if variant.get('lock_effort') else 'false'}",
        f"+algorithm.continuity_max_chars={continuity_max_chars}",
        f"llm.model={model}",
        f"paths.repo_root={frontier_root}",
        f"run.output_dir={run_dir}",
    ]
    if max_wall_seconds is not None and max_wall_seconds > 0:
        cmd.append(f"+algorithm.max_wall_seconds={max_wall_seconds}")
    realized_periodic = _periodic_every_n_for(variant, "frontier_arm", periodic_every_n)
    if realized_periodic is not None:
        cmd.append(f"+algorithm.periodic_every_n={realized_periodic}")
    if max_adapt_reviews > 0:
        cmd.append(f"+algorithm.max_adapt_reviews={max_adapt_reviews}")
    for key in ("review_mode", "evolution_policy_mode", "consistency_mode"):
        if variant.get(key) is not None:
            cmd.append(f"+algorithm.{key}={variant[key]}")
    for key in ("policy_eta", "token_lambda"):
        if variant.get(key) is not None:
            cmd.append(f"+algorithm.{key}={float(variant[key])}")
    if variant.get("max_keep_draft_without_improvement") is not None:
        cmd.append(f"+algorithm.max_keep_draft_without_improvement={int(variant['max_keep_draft_without_improvement'])}")
    for key in ("fail_fast_on_error", "enforce_escalation_guard", "starter_pack", "auto_bind", "job_execution_facts", "historical_trace_replay"):
        if variant.get(key) is not None:
            cmd.append(f"+algorithm.{key}={'true' if variant[key] else 'false'}")
    return cmd, {}


def _build_clbench_command(
    entry: dict[str, Any],
    variant: dict[str, Any],
    *,
    run_id: str,
    clbench_root: Path,
    model: str,
    effort: str,
    system_timeout: int,
    max_wall_seconds: int,
    periodic_every_n: int,
    max_adapt_reviews: int,
    continuity_max_chars: int,
    schedule: str,
) -> tuple[list[str], dict[str, str]]:
    arm_name = str(variant["clbench_arm"])
    env_overrides = {
        "CLBENCH_ABLATION_ARM": arm_name,
        "CLBENCH_EVOLUTION": "0" if arm_name in {"static_matched", "pure_reason"} else "1",
        "CLBENCH_LOCK_THINKING": "1" if variant.get("lock_effort") else "0",
        "CLBENCH_CONTINUITY_MAX_CHARS": str(continuity_max_chars),
    }
    realized_periodic = _periodic_every_n_for(variant, "clbench_arm", periodic_every_n)
    if realized_periodic is not None:
        env_overrides["CLBENCH_PERIODIC_EVERY_N"] = str(realized_periodic)
    if variant.get("starter_pack") is not None:
        sp_flag = "1" if variant["starter_pack"] else "0"
        env_overrides["CLBENCH_STARTER_PACK"] = sp_flag
        env_overrides["HARNESS_STARTER_PACK"] = sp_flag
    if max_adapt_reviews > 0:
        env_overrides["CLBENCH_MAX_ADAPT_REVIEWS"] = str(max_adapt_reviews)
    for key, env_key in (
        ("evolution_policy_mode", "CLBENCH_EVOLUTION_POLICY_MODE"),
        ("consistency_mode", "CLBENCH_CONSISTENCY_MODE"),
    ):
        if variant.get(key) is not None:
            env_overrides[env_key] = str(variant[key])
    for key, env_key in (
        ("policy_eta", "CLBENCH_POLICY_ETA"),
        ("token_lambda", "CLBENCH_TOKEN_LAMBDA"),
    ):
        if variant.get(key) is not None:
            env_overrides[env_key] = str(float(variant[key]))
    for key, env_key in (
        ("fail_fast_on_error", "CLBENCH_FAIL_FAST_ON_ERROR"),
        ("enforce_escalation_guard", "CLBENCH_ENFORCE_ESCALATION_GUARD"),
    ):
        if variant.get(key) is not None:
            env_overrides[env_key] = "1" if variant[key] else "0"
    cmd = [
        sys.executable,
        str(REPO / "tools" / "run_clbench_bounded.py"),
        "--clbench-root", str(clbench_root),
        "--seconds", str(max(0, max_wall_seconds)),
        "--run-id", run_id,
        "run", entry["task"],
        "--system", "qwen_cognitive",
        "--schedule", schedule,
        "--runs", "1",
        "--max-workers", "1",
        "--system.model", model,
        "--system.thinking", effort,
        "--system.timeout", str(system_timeout),
        "--system.ablation_arm", arm_name,
        "--system.lock_thinking", "true" if variant.get("lock_effort") else "false",
        "--system.continuity_max_chars", str(continuity_max_chars),
    ]
    if realized_periodic is not None:
        cmd.extend(["--system.periodic_every_n", str(realized_periodic)])
    if max_adapt_reviews > 0:
        cmd.extend(["--system.max_adapt_reviews", str(max_adapt_reviews)])
    for key in ("evolution_policy_mode", "consistency_mode"):
        if variant.get(key) is not None:
            cmd.extend([f"--system.{key}", str(variant[key])])
    for key in ("policy_eta", "token_lambda"):
        if variant.get(key) is not None:
            cmd.extend([f"--system.{key}", str(float(variant[key]))])
    for key in ("fail_fast_on_error", "enforce_escalation_guard"):
        if variant.get(key) is not None:
            cmd.extend([f"--system.{key}", "true" if variant[key] else "false"])
    cmd = [arg.replace("_", "-") if arg.startswith("--system.") else arg for arg in cmd]
    return cmd, env_overrides


def _import_frontier_algorithm() -> Any:
    for path in (str(REPO), str(REPO / "src")):
        if path not in sys.path:
            sys.path.append(path)
    try:
        import frontier_eval.algorithms.base  # noqa: F401
        import frontier_eval.tasks.base  # noqa: F401
    except ImportError:
        # Only the base classes are needed to reach the integration's config resolution.
        for name in ("frontier_eval", "frontier_eval.algorithms", "frontier_eval.algorithms.base",
                     "frontier_eval.tasks", "frontier_eval.tasks.base"):
            sys.modules.setdefault(name, types.ModuleType(name))
        sys.modules["frontier_eval.algorithms.base"].Algorithm = type("Algorithm", (), {})
        sys.modules["frontier_eval.tasks.base"].Task = type("Task", (), {})
    from integrations.frontier_engineering import pi_algorithm

    return pi_algorithm


def _frontier_effective_config(command: list[str]) -> dict[str, Any]:
    """Resolve a command's flags through the integration's own code, so the report cannot drift from a run."""
    pi_algorithm = _import_frontier_algorithm()
    overrides: dict[str, Any] = {}
    for token in command:
        name, separator, raw = token.lstrip("+").partition("=")
        if separator and name.startswith("algorithm."):
            try:
                overrides[name.removeprefix("algorithm.")] = json.loads(raw)
            except json.JSONDecodeError:
                overrides[name.removeprefix("algorithm.")] = raw
    algorithm = object.__new__(pi_algorithm.CognitivePiAlgorithm)
    algorithm.cfg = types.SimpleNamespace(
        algorithm=overrides, llm=types.SimpleNamespace(api_base="http://127.0.0.1:0", model="unused"),
    )
    options = {key: algorithm._option(key) for key in pi_algorithm.DEFAULTS}
    tracker = types.SimpleNamespace(
        best_metrics={},
        status=lambda: {"no_progress_streak": 0},
        evaluated_artifact_hashes=lambda: {},
        retest_budget_summary=lambda: {"retested_artifact_hashes": []},
    )
    with tempfile.TemporaryDirectory() as scratch_dir:
        scratch = Path(scratch_dir)
        algorithm.output_dir = scratch_dir
        config_path = scratch / "frontier-pi-config.json"
        algorithm._write_config(
            config_path, state_dir=scratch, workspace=scratch, task_files=scratch, archive_dir=scratch,
            harness_tools=scratch, output=scratch, target_name="solver.py", task_text="",
            tracker=tracker, parent={}, history_row=None, options=options,
        )
        payload = json.loads(config_path.read_text(encoding="utf-8"))
    return {key: payload.get(key, options[key]) for key in pi_algorithm.DEFAULTS}


def _scored_evaluations(run_dir: Path) -> int | None:
    """History rows that produced a number, excluding iteration 0: the root is given, not attempted."""
    history_path = run_dir / "history.jsonl"
    if not history_path.is_file():
        return None
    scored = 0
    for line in history_path.read_text(encoding="utf-8").split("\n"):
        if not line.strip():
            continue
        try:
            row = json.loads(line)
        except json.JSONDecodeError:
            return None
        if not isinstance(row, dict) or int(row.get("iteration") or 0) == 0:
            continue
        score = row.get("regular_score")
        if isinstance(score, (int, float)) and not isinstance(score, bool) and math.isfinite(score):
            scored += 1
    return scored


def _normalize_frontier_summary(run_dir: Path, entry: dict[str, Any], variant: dict[str, Any], model: str, effort: str, git_head: str) -> dict[str, Any]:
    result_path = run_dir / "result.json"
    data = json.loads(result_path.read_text(encoding="utf-8")) if result_path.is_file() else {}
    usage = data.get("usage") if isinstance(data.get("usage"), dict) else {}
    # result.json has never carried valid_rate, so the field was None in every row ever written.
    # Both terms exist, so derive it and ship the terms beside the ratio.
    attempted = data.get("attempted_iterations")
    attempted = attempted if isinstance(attempted, int) and not isinstance(attempted, bool) else None
    scored = _scored_evaluations(run_dir)
    measurable = scored is not None and attempted is not None and attempted > 0 and scored <= attempted
    valid_rate = scored / attempted if measurable else None
    basis = ("scored_evaluations / attempted_iterations; a scored evaluation is a history row after the "
             "root that carries a finite regular_score")
    if not measurable:
        basis += "; not measured here: " + (
            "no history.jsonl" if scored is None
            else "no attempted_iterations in result.json" if attempted is None
            else "attempted_iterations is 0" if attempted <= 0
            else "more scored rows than attempted iterations")
    return {
        "run_id": run_dir.name,
        "git_head": git_head,
        "benchmark": "frontier_eng_lite",
        "task_id": entry["task"],
        "repeat_idx": entry["repeat_idx"],
        "method": f"layered_harness:{entry['arm_id']}",
        "ablation_arm": variant["frontier_arm"],
        "backbone": model,
        "reasoning_effort": effort,
        "primary_score": data.get("best_score"),
        "stateless_score": None,
        "valid_rate": valid_rate,
        "scored_evaluations": scored,
        "attempted_iterations": attempted,
        "valid_rate_basis": basis,
        "eval_calls": data.get("evaluated_candidates"),
        "total_tokens": usage.get("total_tokens"),
        "reasoning_tokens": usage.get("reasoning_tokens"),
        "wall_seconds": data.get("elapsed_seconds"),
        "failure_flag": not bool(data.get("completed", False)),
        "cost_breakdown": usage,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--benchmark", required=True, choices=("frontier", "clbench"))
    parser.add_argument("--wave", default="wave1", help="Wave name defined in --config.")
    parser.add_argument("--arms", default=None, help="Explicit comma-separated variant IDs (e.g. F,A1,A2).")
    parser.add_argument("--tasks", required=True, help="Comma-separated benchmark task IDs.")
    parser.add_argument("--repeats", type=int, default=3)
    parser.add_argument("--seed", type=int, default=42)
    parser.add_argument("--no-block-randomize", action="store_true")
    parser.add_argument("--model", default="glm-5.3-flash")
    parser.add_argument("--effort-e0", default=None)
    parser.add_argument("--effort-e1", default=None)
    parser.add_argument("--frontier-root", type=Path, default=Path("/root/frontier-engineering"))
    parser.add_argument("--clbench-root", type=Path, default=Path("D:/clbench-qwen-cognitive-https"))
    parser.add_argument("--schedule", default="default")
    parser.add_argument("--iterations", type=int, default=20)
    parser.add_argument("--max-model-calls", type=int, default=400)
    parser.add_argument("--max-wall-seconds", type=int, default=0)
    parser.add_argument("--system-timeout", type=int, default=600)
    parser.add_argument("--periodic-every-n", type=int, default=None)
    parser.add_argument("--max-adapt-reviews", type=int, default=None)
    parser.add_argument("--continuity-max-chars", type=int, default=None)
    parser.add_argument("--config", type=Path, default=CONFIG_PATH)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--dry-run", action="store_true", help="Write manifest and commands without launching runs (default).")
    parser.add_argument("--execute", action="store_true", help="Execute live runs (requires --confirm-budget).")
    parser.add_argument("--confirm-budget", action="store_true", help="Explicit confirmation for paid live execution.")
    parser.add_argument(
        "--print-effective-config", action="store_true",
        help="Frontier only: print each arm's resolved flags against the direct-run defaults, then exit.",
    )
    args = parser.parse_args(argv)

    if args.print_effective_config and (args.execute or args.benchmark != "frontier"):
        parser.error("--print-effective-config requires --benchmark frontier and cannot be combined with --execute")
    if args.execute and not args.confirm_budget:
        parser.error("paid run requires --execute --confirm-budget; omit --execute for dry-run")
    if args.execute and args.dry_run:
        parser.error("choose either --dry-run or --execute")
    if args.repeats < 1:
        parser.error("--repeats must be >= 1")

    matrix = _load_matrix(args.config)
    defaults = matrix["defaults"]
    arms = _resolve_arms(matrix, args.wave, args.arms)
    if args.benchmark != "frontier" and any("clbench_arm" not in matrix["variants"][arm] for arm in arms):
        parser.error("the selected arms include a Frontier-only variant")
    for arm in arms:
        supported = matrix["variants"][arm].get("benchmarks")
        if supported is not None and args.benchmark not in supported:
            parser.error(f"variant {arm} is declared for benchmarks {supported} only, not {args.benchmark!r}")
    arm_key = "frontier_arm" if args.benchmark == "frontier" else "clbench_arm"
    if args.periodic_every_n is not None and not any(
        matrix["variants"][arm].get(arm_key) == "periodic_adaptation" for arm in arms
    ):
        parser.error(
            "--periodic-every-n only reaches the periodic_adaptation arm, and none is selected; "
            "other arms use their own declared periodic_every_n, so set that per-variant field in the config"
        )
    tasks = [item.strip() for item in args.tasks.split(",") if item.strip()]
    if not tasks:
        parser.error("--tasks must list at least one task")

    effort_e0 = args.effort_e0 or str(defaults["effort_e0"])
    effort_e1 = args.effort_e1 or str(defaults["effort_e1"])
    periodic_every_n = args.periodic_every_n if args.periodic_every_n is not None else int(
        defaults["periodic_every_n_frontier"] if args.benchmark == "frontier" else defaults["periodic_every_n_clbench"]
    )
    max_adapt_reviews = args.max_adapt_reviews if args.max_adapt_reviews is not None else int(defaults["max_adapt_reviews"])
    continuity_max_chars = args.continuity_max_chars if args.continuity_max_chars is not None else int(defaults["continuity_max_chars"])
    periodic_every_n_by_arm = {
        arm: _periodic_every_n_for(matrix["variants"][arm], arm_key, periodic_every_n) for arm in arms
    }

    def build(entry: dict[str, Any], run_id: str, run_dir: Path) -> tuple[list[str], dict[str, str], str, str]:
        variant = matrix["variants"][entry["arm_id"]]
        effort = effort_e1 if variant["effort_tier"] == "E1" else effort_e0
        if args.benchmark == "frontier":
            cmd, env_overrides = _build_frontier_command(
                entry,
                variant,
                run_dir=run_dir,
                frontier_root=args.frontier_root,
                model=args.model,
                effort=effort,
                iterations=args.iterations,
                max_model_calls=args.max_model_calls,
                max_wall_seconds=args.max_wall_seconds or None,
                periodic_every_n=periodic_every_n,
                max_adapt_reviews=max_adapt_reviews,
                continuity_max_chars=continuity_max_chars,
            )
            cwd = str(args.frontier_root)
        else:
            cmd, env_overrides = _build_clbench_command(
                entry,
                variant,
                run_id=run_id,
                clbench_root=args.clbench_root,
                model=args.model,
                effort=effort,
                system_timeout=args.system_timeout,
                max_wall_seconds=args.max_wall_seconds,
                periodic_every_n=periodic_every_n,
                max_adapt_reviews=max_adapt_reviews,
                continuity_max_chars=continuity_max_chars,
                schedule=args.schedule,
            )
            cwd = str(REPO)
        return cmd, env_overrides, cwd, effort

    def probe(arm: str) -> tuple[list[str], dict[str, str]]:
        entry = {"arm_id": arm, "task": tasks[0], "repeat_idx": 0}
        return build(entry, "probe", output / "probe")[:2]

    output = args.output.resolve()
    distinct_arms = list(dict.fromkeys(arms))
    # Probing the builders, not a hand-kept field list: whatever they drop cannot distinguish two arms.
    if len(distinct_arms) > 1 and len({json.dumps(probe(arm), sort_keys=True) for arm in distinct_arms}) == 1:
        variants = [matrix["variants"][arm] for arm in distinct_arms]
        dropped = sorted(
            key for key in set().union(*variants) - {"label", "rq", "benchmarks"}
            if len({json.dumps(variant.get(key), sort_keys=True) for variant in variants}) > 1
        )
        parser.error(
            f"arms {', '.join(distinct_arms)} are indistinguishable on benchmark {args.benchmark!r}: "
            f"they generate identical commands and env; differing variant fields not forwarded: "
            f"{', '.join(dropped) or '(none differ)'}"
        )

    if args.print_effective_config:
        direct = _frontier_effective_config([])
        report: dict[str, Any] = {
            "note": "null means the Python side sets nothing and pi_extension.ts applies its own default",
            "direct_run": direct,
            "arms": {},
        }
        for arm in distinct_arms:
            effective = _frontier_effective_config(probe(arm)[0])
            report["arms"][arm] = {
                "effective": effective,
                "differs_from_direct_run": {
                    key: {"direct_run": direct[key], "arm": value}
                    for key, value in effective.items() if value != direct[key]
                },
            }
        print(json.dumps(report, indent=2, sort_keys=True, ensure_ascii=False))
        return 0

    git_head = _git_head()
    schedule_entries = _build_schedule(tasks, arms, args.repeats, args.seed, not args.no_block_randomize)
    output.mkdir(parents=True, exist_ok=True)

    planned: list[dict[str, Any]] = []
    for index, entry in enumerate(schedule_entries, 1):
        variant = matrix["variants"][entry["arm_id"]]
        slug = entry["task"].replace("/", "__").replace("\\", "__")
        run_id = f"{index:03d}-{entry['arm_id']}-r{entry['repeat_idx']}-{slug}"
        run_dir = output / run_id
        cmd, env_overrides, cwd, effort = build(entry, run_id, run_dir)
        planned.append({
            "index": index,
            "run_id": run_id,
            "task": entry["task"],
            "repeat_idx": entry["repeat_idx"],
            "arm_id": entry["arm_id"],
            "ablation_arm": variant["frontier_arm"] if args.benchmark == "frontier" else variant["clbench_arm"],
            "effort_tier": variant["effort_tier"],
            "effort": effort,
            "lock_effort": bool(variant.get("lock_effort")),
            "periodic_every_n": periodic_every_n_by_arm[entry["arm_id"]],
            "cwd": cwd,
            "env_overrides": env_overrides,
            "command": cmd,
            "run_dir": str(run_dir),
        })

    manifest = {
        "schema_version": 1,
        "mode": "execute" if args.execute else "dry_run",
        "git_head": git_head,
        "source_hashes": _source_hashes(args.config),
        "benchmark": args.benchmark,
        "wave": args.wave if not args.arms else "custom",
        "arms": arms,
        "tasks": tasks,
        "repeats": args.repeats,
        "seed": args.seed,
        "block_randomized": not args.no_block_randomize,
        "model": args.model,
        "effort_e0": effort_e0,
        "effort_e1": effort_e1,
        "periodic_every_n": periodic_every_n,
        "periodic_every_n_by_arm": periodic_every_n_by_arm,
        "max_adapt_reviews": max_adapt_reviews,
        "continuity_max_chars": continuity_max_chars,
        "total_runs": len(planned),
        "created_at": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
    }
    (output / "manifest.json").write_text(json.dumps(manifest, indent=2, ensure_ascii=False), encoding="utf-8")
    (output / "plan_commands.json").write_text(json.dumps(planned, indent=2, ensure_ascii=False), encoding="utf-8")

    if not args.execute:
        print(json.dumps({
            "status": "dry_run_ok",
            "output": str(output),
            "manifest": str(output / "manifest.json"),
            "plan_commands": str(output / "plan_commands.json"),
            "total_runs": len(planned),
            "arms": arms,
            "tasks": tasks,
        }, indent=2, ensure_ascii=False))
        return 0

    summary_path = output / "summary.jsonl"
    for item in planned:
        env = os.environ.copy()
        # An ambient value would hand a review cadence to arms the manifest records as having none.
        env.pop("CLBENCH_PERIODIC_EVERY_N", None)
        env.update(item["env_overrides"])
        if args.benchmark == "frontier":
            existing_pp = env.get("PYTHONPATH", "")
            env["PYTHONPATH"] = f"{REPO}{os.pathsep}{args.frontier_root}" + (f"{os.pathsep}{existing_pp}" if existing_pp else "")
        started = time.monotonic()
        proc = subprocess.run(item["command"], cwd=item["cwd"], env=env, check=False)
        elapsed = round(time.monotonic() - started, 3)
        variant = matrix["variants"][item["arm_id"]]
        if args.benchmark == "frontier":
            row = _normalize_frontier_summary(Path(item["run_dir"]), item, variant, args.model, item["effort"], git_head)
            row["returncode"] = proc.returncode
            row["wall_seconds"] = row["wall_seconds"] or elapsed
        else:
            row = {
                "run_id": item["run_id"],
                "git_head": git_head,
                "benchmark": "cl_bench",
                "task_id": item["task"],
                "repeat_idx": item["repeat_idx"],
                "method": f"layered_harness:{item['arm_id']}",
                "ablation_arm": item["ablation_arm"],
                "backbone": args.model,
                "reasoning_effort": item["effort"],
                "returncode": proc.returncode,
                "wall_seconds": elapsed,
                "failure_flag": proc.returncode != 0,
            }
        with summary_path.open("a", encoding="utf-8") as stream:
            stream.write(json.dumps(row, ensure_ascii=False) + "\n")
        print(json.dumps(row, ensure_ascii=False), flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
