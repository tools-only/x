"""Run the bounded Frontier cognitive-harness comparison in WSL."""

from __future__ import annotations

import hashlib
import argparse
import json
import os
import subprocess
import sys
from pathlib import Path


REPO = Path(__file__).resolve().parents[1]
FRONTIER = Path("/root/frontier-engineering")
OUTPUT = Path("/tmp/fe-cognitive-matrix-20261201")
ENV_FILE = Path("/mnt/d/autoresearch_pi_project/.env")
ARMS = ("bare_pi", "fixed", "l1_l3", "l1_l4", "l1_l5", "full")
SOURCES = (
    "demo/arc_layered_extension.ts",
    "demo/layered_env_adapter.ts",
    "demo/layered_cognitive_core.ts",
    "integrations/frontier_engineering/algorithm.py",
    "integrations/frontier_engineering/bare_pi.py",
    "integrations/frontier_engineering/__main__.py",
    "integrations/frontier_engineering/runtime.ts",
    "packages/cognitive-harness/src/kernel/reasoning_projection.ts",
    "packages/cognitive-harness/src/kernel/host_serve.ts",
    "demo/arc_layered_reasoning.ts",
)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--benchmark-sha256-full", action="store_true")
    parser.add_argument("--full-formatfix", action="store_true")
    parser.add_argument("--preflight", action="store_true")
    parser.add_argument("--execute-paid-precheck", action="store_true")
    parser.add_argument("--confirm-budget", action="store_true")
    parser.add_argument("--formal-block", type=int, choices=(1, 2, 3))
    parser.add_argument("--output", type=Path)
    parser.add_argument("--reasoning-effort", choices=("low", "high", "max"))
    args = parser.parse_args()
    if not args.preflight and not (args.execute_paid_precheck and args.confirm_budget):
        parser.error("paid run requires --execute-paid-precheck --confirm-budget; use --preflight for free checks")
    benchmark_full = args.benchmark_sha256_full
    output = args.output or (
        Path("/tmp/fe-cognitive-sha256-v1-100-full-20261201-r7") if benchmark_full else
        Path("/tmp/fe-cognitive-full-formatfix-20261201-r1") if args.full_formatfix else OUTPUT
    )
    if benchmark_full and (args.full_formatfix or args.formal_block or args.preflight):
        parser.error("benchmark-sha256-full cannot be combined with other run modes")
    if args.formal_block and args.full_formatfix:
        parser.error("formal block cannot be combined with full-formatfix")
    arms = ("full",) if args.full_formatfix or benchmark_full else ARMS
    if args.formal_block == 2:
        arms = tuple(reversed(arms))
    elif args.formal_block == 3:
        arms = arms[2:] + arms[:2]
    env = os.environ.copy()
    secret = ""
    if not args.preflight:
        for line in ENV_FILE.read_text(encoding="utf-8-sig").splitlines():
            if line.startswith(("OPENAI_API_BASE=", "OPENAI_API_KEY=")):
                key, value = line.split("=", 1)
                env[key] = value.strip().strip('"').strip("'")
        secret = env.get("OPENAI_API_KEY", "")
        if not secret:
            raise RuntimeError("OPENAI_API_KEY is missing")
    else:
        env.pop("OPENAI_API_KEY", None)
    env["PYTHONPATH"] = f"{REPO}:{FRONTIER}"
    output.mkdir(exist_ok=True)
    manifest = {
        "frontier_revision": subprocess.check_output(
            ["git", "rev-parse", "HEAD"], cwd=FRONTIER, text=True
        ).strip(),
        "source_hashes": {
            source: hashlib.sha256((REPO / source).read_bytes()).hexdigest()
            for source in SOURCES
        },
        "model": "glm-5.3-flash",
        "arms": arms, "phase": "benchmark_aligned_single_task" if benchmark_full else "preflight" if args.preflight else "confirmation" if args.formal_block else "exploration",
        "block": args.formal_block, "paired_evaluation": bool(args.formal_block),
        "benchmark": "Cryptographic/SHA-256",
        "initial_sha256": hashlib.sha256((FRONTIER / "benchmarks/Cryptographic/SHA-256/baseline/SHA-256.cpp").read_bytes()).hexdigest(),
        "max_model_calls_per_arm": 3200 if benchmark_full else 4,
        "max_wall_seconds_per_arm": None if benchmark_full else 240,
        "candidate_iterations_per_arm": 100 if benchmark_full else 2,
        "model_parameters": {"temperature": 0.7, "max_tokens": 32768, "timeout_seconds": 1200,
                             "retries": 3, "retry_delay_seconds": 5, "max_turns": 4} if benchmark_full else
                            {"temperature": 0.7, "max_tokens": 4096, "timeout_seconds": 90, "reasoning_effort": "low"},
        "runs": [],
    }
    if (output / "manifest.json").exists():
        raise RuntimeError(f"experiment output already exists: {output}")
    if args.reasoning_effort:
        manifest["model_parameters"]["reasoning_effort"] = args.reasoning_effort
    (output / "manifest.json").write_text(json.dumps(manifest, indent=2), encoding="utf-8")
    for position, arm in enumerate(arms, 1):
        run = output / f"{position:02d}-{arm}"
        command = [
            "/root/fe-lean/bin/python", "-m", "integrations.frontier_engineering",
            "task=unified", "task.benchmark=Cryptographic/SHA-256",
            "algorithm=openevolve", f"algorithm.name={'bare_pi' if arm == 'bare_pi' else 'cognitive_harness'}",
            f"algorithm.iterations={0 if args.preflight else (100 if benchmark_full else 2)}",
            f"+algorithm.max_model_calls={0 if args.preflight else (3200 if benchmark_full else 5 if args.full_formatfix else 4)}",
            f"+algorithm.paired_evaluation={'true' if args.formal_block else 'false'}",
            "+algorithm.reasoning_projection=true", "+algorithm.prime_p1=true",
            "+algorithm.prime_p2=true", "+algorithm.prime_p3=true",
            "+algorithm.prime_p4=true", "llm.model=glm-5.3-flash",
            f"llm.max_tokens={32768 if benchmark_full else 4096}",
            f"llm.timeout={1200 if benchmark_full else 90}", "llm.temperature=0.7",
            "llm.retries=3", "llm.retry_delay=5",
            "+algorithm.max_turns=4", "+llm.json_response=true",
            f"paths.repo_root={FRONTIER}", f"run.output_dir={run}",
        ]
        if arm != "bare_pi":
            command.append(f"+algorithm.evolution_arm={arm}")
        else:
            command.append("+algorithm.pi_cli=/mnt/d/layered-harness/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js")
        if args.reasoning_effort:
            command.append(f"+llm.reasoning_effort={args.reasoning_effort}")
        print(f"Starting {position}/{len(arms)} {arm}", flush=True)
        try:
            process = subprocess.run(command, cwd=FRONTIER, env=env, text=True,
                                     capture_output=True, timeout=None if benchmark_full else 300)
            status = {"position": position, "arm": arm,
                      "returncode": process.returncode}
            stdout, stderr = process.stdout, process.stderr
        except subprocess.TimeoutExpired as error:
            status = {"position": position, "arm": arm, "timeout": True}
            stdout = error.stdout or b""
            stderr = error.stderr or b""
            if isinstance(stdout, bytes):
                stdout = stdout.decode("utf-8", errors="replace")
            if isinstance(stderr, bytes):
                stderr = stderr.decode("utf-8", errors="replace")
        run.mkdir(exist_ok=True)
        (run / "driver-stdout.log").write_text(stdout.replace(secret, "***REDACTED***") if secret else stdout, encoding="utf-8")
        (run / "driver-stderr.log").write_text(stderr.replace(secret, "***REDACTED***") if secret else stderr, encoding="utf-8")
        result = run / "result.json"
        if result.exists():
            data = json.loads(result.read_text(encoding="utf-8"))
            status.update({key: data.get(key) for key in (
                "best_score", "model_calls", "failed_model_calls", "usage", "elapsed_seconds",
                "planned_iterations", "attempted_iterations", "evaluated_candidates", "completed", "stop_reason")})
        manifest["runs"].append(status)
        (output / "manifest.json").write_text(json.dumps(manifest, indent=2), encoding="utf-8")
        print(json.dumps(status), flush=True)
    print(f"Finished: {output / 'manifest.json'}", flush=True)


if __name__ == "__main__":
    main()
