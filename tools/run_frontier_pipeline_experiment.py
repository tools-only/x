"""Freeze Frontier harness sources and run one authorized, auditable full arm."""
from __future__ import annotations

import argparse
import hashlib
from importlib.util import find_spec
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import time


def main() -> None:
    repo = Path(__file__).resolve().parents[1]
    frontier = Path("/root/frontier-engineering")
    benchmark = "EnergyStorage/BatteryFastChargingProfile"
    parser = argparse.ArgumentParser()
    parser.add_argument("--profile", choices=("matched", "throughput", "context-v4"), default="throughput")
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()
    throughput = args.profile == "throughput"
    context_v4 = args.profile == "context-v4"
    default_run = ("fe-energy-glm53-flash-full-20261204-context-v4" if context_v4
                   else f"fe-energy-glm53-flash-full-20261203-l5-{args.profile}")
    output = (args.output or repo / "runs" / default_run).resolve()
    if context_v4:
        tokens, timeout = 8192, 300
        review_tokens, review_timeout = 4096, 300
    else:
        tokens, timeout = (8192, 180) if throughput else (32768, 1200)
        review_tokens, review_timeout = (4096, 90) if throughput else (32768, 1200)
    review_start = 1 if throughput or context_v4 else 0
    review_effort = "low" if review_start else None
    if output.exists():
        raise RuntimeError(f"output already exists: {output}")
    if find_spec("hydra") is None:
        raise RuntimeError("use the Frontier driver environment: /root/fe-lean/bin/python")
    env = os.environ.copy()
    credentials = Path("/mnt/d/agent/.codex/worktrees/arc-adapt-self-harness/autoresearch_pi_project/.env")
    for line in credentials.read_text(encoding="utf-8-sig").splitlines():
        if line.startswith(("OPENAI_API_KEY=", "OPENAI_API_BASE=")):
            name, value = line.split("=", 1)
            env[name] = value.strip().strip('"').strip("'")
    secret = env.get("OPENAI_API_KEY", "")
    if not secret or env.get("OPENAI_API_BASE", "").rstrip("/") != "https://az.gptplus5.com/v1":
        raise RuntimeError("expected AZ credentials are unavailable")
    # Windows worktree .git files contain a native absolute gitdir; Git in WSL
    # needs the mounted path even though it can read all working-tree sources.
    gitdir = (repo / ".git").read_text().strip().removeprefix("gitdir: ")
    if len(gitdir) > 2 and gitdir[1] == ":":
        gitdir = subprocess.check_output(["wslpath", "-u", gitdir], text=True).strip()
    git = ["git", f"--git-dir={gitdir}", f"--work-tree={repo}"]
    branch = subprocess.check_output([*git, "branch", "--show-current"], cwd=repo, text=True).strip()
    commit = subprocess.check_output([*git, "rev-parse", "HEAD"], cwd=repo, text=True).strip()

    output.mkdir(parents=True)
    source = output / "source"
    source.mkdir()
    for relative in ("integrations/frontier_engineering", "packages/cognitive-harness/src"):
        shutil.copytree(repo / relative, source / relative, ignore=shutil.ignore_patterns("__pycache__", "*.pyc"))
    shutil.copy2(repo / "package.json", source / "package.json")
    (source / "node_modules").symlink_to((repo / "node_modules").resolve(), target_is_directory=True)
    sources = {str(path.relative_to(source)): hashlib.sha256(path.read_bytes()).hexdigest()
               for path in source.rglob("*") if path.is_file() and "node_modules" not in path.parts}
    env.update(PYTHONPATH=f"{source}:{frontier}", PYTHONUNBUFFERED="1")
    baseline = frontier / "benchmarks" / benchmark / "baseline/solution.py"
    reference_run = ("fe-energy-glm53-flash-full-20261204-context-v3" if context_v4
                     else "fe-energy-glm53-flash-full-20261203-32k")
    reference = repo / "runs" / reference_run / "full/result.json"
    manifest = {
        "purpose": "ordinary full-arm real-provider adoption and outcome probe; no seeded components",
        "authorization": "user requested real Frontier validation; prior unlimited-request preference retained",
        "branch": branch,
        "base_commit": commit,
        "benchmark": benchmark,
        "benchmark_revision": subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=frontier, text=True).strip(),
        "initial_source_sha256": hashlib.sha256(baseline.read_bytes()).hexdigest(),
        "harness_sources_sha256": sources,
        "provider": "AZ OpenAI-compatible", "model": "glm-5.3-flash", "arm": "full",
        "python_executable": sys.executable,
        "profile": args.profile,
        "planned_iterations": 4, "max_model_calls": None, "max_wall_seconds": 1800,
        "model_parameters": {"temperature": 0.7, "max_tokens": tokens, "timeout_seconds": timeout,
                             "reasoning_effort": "low" if throughput else None,
                             "evolution_max_tokens": review_tokens, "evolution_timeout_seconds": review_timeout,
                             "evolution_reasoning_effort": review_effort,
                             "evolution_start_after": review_start,
                             "retries": 0, "max_turns": 4, "json_response": True,
                             "max_consults_per_evolution": 1},
        "comparison": {
            "reference_run": reference_run,
            "reference_result": json.loads(reference.read_text()) if reference.exists() else None,
            "primary_measures": ["best valid raw score", "valid candidates", "parent+child tokens",
                                 "wall time", "actual pipeline selection/execution/result consumption"],
            "interpretation": "exploratory independent full run; throughput profile also changes scheduling and model budgets; no isolated pipeline causality",
        },
        "run": None,
    }
    manifest_path = output / "manifest.json"
    manifest_path.write_text(json.dumps(manifest, indent=2), encoding="utf-8")
    command = [
        sys.executable, "-u", "-m", "integrations.frontier_engineering",
        "task=unified", f"task.benchmark={benchmark}",
        "algorithm=openevolve", "algorithm.name=cognitive_harness",
        "algorithm.iterations=4", "+algorithm.max_model_calls=null",
        "+algorithm.max_wall_seconds=1800", "+algorithm.max_turns=4",
        "+algorithm.max_consults_per_evolution=1", "+algorithm.evolution_arm=full",
        f"+algorithm.evolution_start_after={review_start}",
        f"+algorithm.evolution_max_tokens={review_tokens}",
        f"+algorithm.evolution_timeout={review_timeout}",
        "+algorithm.reasoning_projection=true", "+llm.json_response=true",
        "llm.model=glm-5.3-flash", f"llm.max_tokens={tokens}", f"llm.timeout={timeout}",
        "llm.temperature=0.7", "llm.retries=0", "llm.retry_delay=0",
        f"paths.repo_root={frontier}", f"run.output_dir={output / 'full'}",
    ]
    if throughput:
        command.append("+llm.reasoning_effort=low")
    if review_effort:
        command.append(f"+algorithm.evolution_reasoning_effort={review_effort}")
    print(f"Starting frozen-source full arm: {output}", flush=True)
    started = time.monotonic()
    with (output / "driver-stdout.log").open("w", encoding="utf-8") as stdout, \
         (output / "driver-stderr.log").open("w", encoding="utf-8") as stderr:
        process = subprocess.Popen(command, cwd=frontier, env=env, stdout=subprocess.PIPE,
                                   stderr=stderr, text=True, bufsize=1)
        manifest["pid"] = process.pid
        manifest_path.write_text(json.dumps(manifest, indent=2), encoding="utf-8")
        assert process.stdout is not None
        for line in process.stdout:
            stdout.write(line.replace(secret, "***REDACTED***"))
            stdout.flush()
            try:
                event = json.loads(line)
            except json.JSONDecodeError:
                continue
            if isinstance(event, dict) and "iteration" in event and "score" in event:
                print(json.dumps({key: event.get(key) for key in
                    ("iteration", "score", "best_score", "valid", "improved", "model_calls")}), flush=True)
        returncode = process.wait()
    result_path = output / "full/result.json"
    result = json.loads(result_path.read_text()) if result_path.exists() else {}
    initial_copy = output / "full/candidates/candidate_000.py"
    if initial_copy.exists():
        manifest["evaluated_initial_sha256"] = hashlib.sha256(initial_copy.read_bytes()).hexdigest()
    manifest["run"] = {"returncode": returncode, "wall_seconds": time.monotonic() - started, **result}
    manifest_path.write_text(json.dumps(manifest, indent=2), encoding="utf-8")
    print(json.dumps(manifest["run"]), flush=True)
    if returncode:
        raise SystemExit(returncode)


if __name__ == "__main__":
    main()
