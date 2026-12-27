"""Run CL-Bench with an optional wall-clock deadline and retain traces."""

from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import subprocess
import sys
import time


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--clbench-root", type=Path, required=True)
    parser.add_argument("--seconds", type=int, default=0)
    parser.add_argument("--run-id", required=True)
    parser.add_argument("clbench_args", nargs=argparse.REMAINDER)
    options = parser.parse_args()
    if options.seconds < 0 or not options.clbench_args:
        parser.error("a nonnegative deadline and CL-Bench arguments are required")

    root = options.clbench_root.resolve()
    task = options.clbench_args[1] if len(options.clbench_args) > 1 else "unknown"
    output = root / "results" / task / "bounded" / options.run_id
    output.mkdir(parents=True, exist_ok=False)
    log = output / "console.log"
    command = [str(root / ".venv" / "Scripts" / "python.exe"), "-u", str(Path(__file__).with_name("run_clbench_snapshot.py")), *options.clbench_args]
    started = time.monotonic()
    manifest = {"run_id": options.run_id, "seconds": options.seconds or None, "argv": options.clbench_args,
                "log": str(log), "status": "running"}
    manifest_path = output / "manifest.json"
    manifest_path.write_text(json.dumps(manifest, indent=2), encoding="utf-8")
    with log.open("w", encoding="utf-8") as stream:
        process = subprocess.Popen(command, cwd=root, stdout=stream, stderr=subprocess.STDOUT,
                                   env=os.environ.copy(), creationflags=subprocess.CREATE_NEW_PROCESS_GROUP)
        try:
            exit_code = process.wait(timeout=options.seconds or None)
            manifest["status"] = "completed" if exit_code == 0 else "failed"
        except (subprocess.TimeoutExpired, KeyboardInterrupt) as error:
            interrupted = isinstance(error, KeyboardInterrupt)
            manifest["status"] = "interrupted" if interrupted else "deadline"
            subprocess.run(["taskkill", "/PID", str(process.pid), "/T", "/F"],
                           capture_output=True, check=False, timeout=20)
            process.wait(timeout=20)
            exit_code = 130 if interrupted else 124
    manifest["exit_code"] = exit_code
    manifest["elapsed_seconds"] = round(time.monotonic() - started, 3)
    manifest_path.write_text(json.dumps(manifest, indent=2), encoding="utf-8")
    print(f"CL-Bench {manifest['status']}; elapsed {manifest['elapsed_seconds']}s; artifacts {output}", flush=True)
    return exit_code


if __name__ == "__main__":
    sys.exit(main())
