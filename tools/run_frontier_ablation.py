"""Configure or execute one independent Frontier full, no-L5, or fixed run."""
from __future__ import annotations

import argparse
from datetime import datetime
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import time

REPO = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(REPO))
from integrations.frontier_engineering.arms import EVOLUTION_LAYERS

PRESET = REPO / "config/frontier-energy-az-qwen38-27b.json"
ARMS = ("full", "l1_l4", "fixed")


def build_command(config: dict, output: Path) -> list[str]:
    command = [config["python"], "-u", "-m", "integrations.frontier_engineering",
               "task=unified", f"task.benchmark={config['benchmark']}",
               "algorithm=openevolve", "algorithm.name=cognitive_harness",
               f"algorithm.iterations={config['iterations']}",
               f"+algorithm.evolution_arm={config['arm']}",
               "+algorithm.reasoning_projection=true", "+llm.json_response=true",
               f"paths.repo_root={config['frontier_root']}", f"run.output_dir={output}"]
    for section, fields in (
        ("algorithm", ("max_model_calls", "max_wall_seconds", "tool_timeout", "evolution_timeout",
                       "propose_max_turns", "evolve_max_turns", "evolution_start_after",
                       "evolution_every_n_units", "max_consults_per_evolution",
                       "evolution_max_tokens", "evolution_reasoning_effort")),
        ("llm", ("model", "api_base", "max_tokens", "timeout", "context_window_tokens",
                 "reasoning_effort", "temperature", "retries", "retry_delay")),
    ):
        for name in fields:
            value = config[name]
            rendered = "null" if value is None else str(value)
            # ++ accepts both existing Hydra defaults and fields supplied by this adapter.
            command.append(f"++{section}.{name}={rendered}")
    return command


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, default=PRESET, help="JSON overrides of the shared preset")
    parser.add_argument("--arm", choices=ARMS, help="Overrides config.arm; l1_l4 removes L5")
    parser.add_argument("--output", type=Path, help="New independent run directory")
    parser.add_argument("--execute", action="store_true", help="Execute the selected real-provider run")
    args = parser.parse_args()
    config = json.loads(PRESET.read_text(encoding="utf-8"))
    overrides = json.loads(args.config.read_text(encoding="utf-8"))
    if not isinstance(overrides, dict):
        parser.error("config must be a JSON object")
    unknown = overrides.keys() - config.keys()
    if unknown:
        parser.error(f"unknown configuration fields: {', '.join(sorted(unknown))}")
    config.update(overrides)
    if args.arm:
        config["arm"] = args.arm
    if config["arm"] not in ARMS:
        parser.error(f"arm must be one of {', '.join(ARMS)}")
    output = (args.output or REPO / "runs" / f"frontier-{config['arm']}-{datetime.now():%Y%m%d-%H%M%S-%f}").resolve()
    command = build_command(config, output)
    layers = EVOLUTION_LAYERS[config["arm"]]
    if not args.execute:
        print(json.dumps({"config": config, "allowed_evolution_layers": layers,
                          "output": str(output), "command": command}, indent=2))
        return
    if sys.platform != "linux":
        parser.error("execute in the Frontier Linux environment, e.g. WSL ExoCLI /root/fe-lean/bin/python")
    frontier = Path(config["frontier_root"])
    env = os.environ.copy()
    if config["credentials_file"]:
        for line in Path(config["credentials_file"]).read_text(encoding="utf-8-sig").splitlines():
            if line.startswith("OPENAI_API_KEY="):
                env["OPENAI_API_KEY"] = line.split("=", 1)[1].strip().strip('"').strip("'")
    secret = env.get("OPENAI_API_KEY", "")
    if not secret:
        parser.error("OPENAI_API_KEY is unavailable")
    env.update(OPENAI_API_BASE=config["api_base"], PYTHONUNBUFFERED="1")
    # No prior run's component heads or candidate archive enter this snapshot.
    output.mkdir(parents=True, exist_ok=False)
    source = output / "source"
    source.mkdir()
    for relative in ("integrations/frontier_engineering", "packages/cognitive-harness/src"):
        shutil.copytree(REPO / relative, source / relative,
                        ignore=shutil.ignore_patterns("__pycache__", "*.pyc"))
    shutil.copy2(REPO / "package.json", source / "package.json")
    (source / "node_modules").symlink_to((REPO / "node_modules").resolve(), target_is_directory=True)
    # Retain the arm definition in the frozen import tree.
    env["PYTHONPATH"] = f"{source}:{frontier}"
    manifest = {
        "config": config, "arm": config["arm"], "allowed_evolution_layers": layers,
        "command": command, "baseline_separate": True,
        "benchmark_revision": subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=frontier, text=True).strip(),
        "source_hashes": {str(p.relative_to(source)): hashlib.sha256(p.read_bytes()).hexdigest()
                          for p in source.rglob("*") if p.is_file() and "node_modules" not in p.parts},
        "status": "configuring",
    }
    manifest_path = output / "manifest.json"
    manifest_path.write_text(json.dumps(manifest, indent=2), encoding="utf-8")
    resolved = subprocess.run([*command, "--cfg", "job"], cwd=frontier, env=env,
                              capture_output=True, text=True)
    (output / "resolved-config.yaml").write_text(resolved.stdout.replace(secret, "REDACTED"), encoding="utf-8")
    if resolved.returncode:
        (output / "config-error.log").write_text(resolved.stderr.replace(secret, "REDACTED"), encoding="utf-8")
        manifest.update(status="configuration_failed", returncode=resolved.returncode)
        manifest_path.write_text(json.dumps(manifest, indent=2), encoding="utf-8")
        raise SystemExit(resolved.returncode)
    started = time.monotonic()
    with (output / "driver-stdout.log").open("w", encoding="utf-8") as stdout, \
         (output / "driver-stderr.log").open("w", encoding="utf-8") as stderr:
        process = subprocess.Popen(command, cwd=frontier, env=env, stdout=stdout, stderr=stderr)
        manifest.update(status="running", pid=process.pid, launcher_pid=os.getpid())
        manifest_path.write_text(json.dumps(manifest, indent=2), encoding="utf-8")
        print(json.dumps({"arm": config["arm"], "pid": process.pid, "output": str(output)}), flush=True)
        returncode = process.wait()
    result_path = output / "result.json"
    manifest.update(status="finished" if returncode == 0 else "failed", returncode=returncode,
                    elapsed_seconds=time.monotonic() - started,
                    result=json.loads(result_path.read_text(encoding="utf-8")) if result_path.exists() else None)
    manifest_path.write_text(json.dumps(manifest, indent=2), encoding="utf-8")
    raise SystemExit(returncode)


if __name__ == "__main__":
    main()
