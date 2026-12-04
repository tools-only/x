"""A native Pi comparison arm, scored only by Frontier's frozen evaluator."""

from __future__ import annotations

import asyncio
import hashlib
import json
import math
import os
import shutil
import subprocess
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

from frontier_eval.algorithms.base import Algorithm
from frontier_eval.tasks.base import Task

from .algorithm import _metrics


class BarePiAlgorithm(Algorithm):
    NAME = "bare_pi"

    async def run(self, task: Task) -> None:
        output = Path(str(self.cfg.run.output_dir)).resolve()
        output.mkdir(parents=True, exist_ok=True)
        workspace = output / "pi-workspace"
        workspace.mkdir(exist_ok=True)
        candidates = output / "candidates"
        candidates.mkdir(exist_ok=True)
        initial = task.initial_program_path().resolve()
        target = workspace / initial.name
        shutil.copy2(initial, target)
        initial_hash = hashlib.sha256(target.read_bytes()).hexdigest()
        paired_evaluation = bool(self.cfg.algorithm.get("paired_evaluation", False))
        task_text = ""
        if task.NAME == "unified":
            from frontier_eval.tasks.unified.spec import load_unified_task_spec

            spec = load_unified_task_spec(task_cfg=self.cfg.task, repo_root=self.repo_root)
            source = spec.benchmark_dir / "Task.md"
            if source.is_file():
                task_text = source.read_text(encoding="utf-8")[:12000]
            if spec.constraints_text:
                task_text += "\n" + spec.constraints_text[:3000]
        else:
            source = initial.parent.parent / "Task.md"
            if source.is_file():
                task_text = source.read_text(encoding="utf-8")[:12000]

        key = str(self.cfg.llm.api_key or "")
        iterations = max(0, int(self.cfg.algorithm.iterations))
        if iterations and not key:
            raise ValueError("OPENAI_API_KEY is required for bare Pi")
        cli = Path(str(self.cfg.algorithm.get("pi_cli", Path(__file__).resolve().parents[2] /
            "node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js"))).resolve()
        package = cli.parents[2] / "package.json"
        if iterations and (not package.is_file() or json.loads(package.read_text())["version"] != "0.87.0"):
            raise RuntimeError("bare Pi requires the pinned 0.87.0 CLI; set algorithm.pi_cli to the local installation")
        configured_calls = self.cfg.algorithm.get("max_model_calls")
        call_limit = math.inf if configured_calls is None else int(configured_calls)
        configured_wall = self.cfg.algorithm.get("max_wall_seconds")
        wall_limit = math.inf if configured_wall is None else float(configured_wall)
        if wall_limit <= 0 or call_limit < 0:
            raise ValueError("invalid bare Pi budget")
        gateway = str(self.cfg.llm.api_base).rstrip("/")
        counters: dict[str, object] = {"calls": 0, "usage": [], "rejected": 0, "failures": 0}
        deadline = None if not math.isfinite(wall_limit) else time.monotonic() + wall_limit
        lock = threading.Lock()

        class Proxy(BaseHTTPRequestHandler):
            def do_POST(self) -> None:
                if self.path != "/chat/completions":
                    self.send_error(404)
                    return
                with lock:
                    if int(counters["calls"]) >= call_limit or deadline is not None and time.monotonic() >= deadline:
                        counters["rejected"] = int(counters["rejected"]) + 1
                        self.send_error(429, "model budget exhausted")
                        return
                    counters["calls"] = int(counters["calls"]) + 1
                body = self.rfile.read(int(self.headers["Content-Length"]))
                request = Request(f"{gateway}/chat/completions", body,
                    {"Content-Type": "application/json", "Authorization": f"Bearer {key}"}, method="POST")
                try:
                    timeout = self.cfg_timeout
                    wall_left = None if deadline is None else max(0.001, deadline - time.monotonic())
                    if wall_left is not None:
                        timeout = wall_left if timeout is None else min(timeout, wall_left)
                    with urlopen(request, timeout=timeout) as response:
                        payload = response.read()
                        status = response.status
                except HTTPError as error:
                    payload, status = error.read(), error.code
                except (URLError, TimeoutError):
                    payload, status = b'{"error":"upstream request failed"}', 502
                if status != 200:
                    with lock:
                        counters["failures"] = int(counters["failures"]) + 1
                if status == 200:
                    try:
                        counters["usage"].append(json.loads(payload).get("usage"))
                    except (ValueError, TypeError):
                        counters["usage"].append(None)
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)

            def log_message(self, *_args: object) -> None:
                pass

        configured_timeout = self.cfg.llm.get("timeout")
        Proxy.cfg_timeout = None if configured_timeout is None else float(configured_timeout)
        server = ThreadingHTTPServer(("127.0.0.1", 0), Proxy)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        agent_dir = output / "pi-config"
        agent_dir.mkdir(exist_ok=True)
        provider = "frontier-bare"
        model = str(self.cfg.llm.model)
        (agent_dir / "models.json").write_text(json.dumps({"providers": {provider: {
            "baseUrl": f"http://127.0.0.1:{server.server_port}", "api": "openai-completions",
            "apiKey": "local-proxy", "models": [{"id": model, "name": model, "reasoning": True,
                "contextWindow": 128000, "maxTokens": int(self.cfg.llm.max_tokens)}]}}}))
        (agent_dir / "settings.json").write_text(json.dumps({"compaction": {"enabled": False}}))
        started = time.monotonic()
        best_score: float | None = None
        best_path = candidates / f"candidate_000{initial.suffix}"
        failures = 0
        evaluated_candidates = 0
        stop_reason = "iterations_exhausted"
        feedback = ""
        try:
            for index in range(iterations + 1):
                candidate = candidates / f"candidate_{index:03d}{initial.suffix}"
                if index:
                    remaining = wall_limit - (time.monotonic() - started)
                    if remaining <= 0 or int(counters["calls"]) >= call_limit:
                        stop_reason = "wall_budget_exhausted" if remaining <= 0 else "model_budget_exhausted"
                        break
                    prompt = (f"{task_text}\n\nEdit only {target.name} in the current directory. "
                        "The evaluator and benchmark files are inaccessible. Do not change the interface. "
                        f"Previous evaluator feedback: {feedback}")
                    command = ["bwrap", "--die-with-parent", "--unshare-pid", "--ro-bind", "/usr", "/usr",
                        "--ro-bind", "/opt", "/opt", "--ro-bind", "/etc", "/etc",
                        "--ro-bind", "/bin", "/bin", "--ro-bind", "/lib", "/lib",
                        "--ro-bind", "/lib64", "/lib64",
                        "--ro-bind", str(cli.parents[4]), "/node_modules",
                        "--tmpfs", "/tmp", "--dir", "/root", "--dir", "/workspace",
                        "--bind", str(workspace), "/workspace", "--bind", str(agent_dir), "/root/.pi",
                        "--dev-bind", "/dev", "/dev", "--proc", "/proc", "--chdir", "/workspace",
                        "--setenv", "HOME", "/root", "--setenv", "PI_CODING_AGENT_DIR", "/root/.pi",
                        "node", str(Path("/node_modules") / cli.relative_to(cli.parents[4])),
                        "--print", "--mode", "json", "--no-session", "--no-extensions", "--no-skills",
                        "--no-prompt-templates", "--no-context-files", "--provider", provider,
                        "--model", model, "--thinking", str(self.cfg.llm.get("reasoning_effort", "low")), prompt]
                    try:
                        pi_env = {name: value for name, value in os.environ.items()
                            if name not in {"OPENAI_API_KEY", "OPENAI_API_BASE", "COGNITIVE_MODEL_API_KEY"}}
                        completed = subprocess.run(command, capture_output=True, text=True,
                            env={**pi_env, "PI_CODING_AGENT_DIR": "/root/.pi"},
                            timeout=remaining if math.isfinite(remaining) else None)
                        (output / f"pi-{index:03d}.jsonl").write_text(completed.stdout)
                        if completed.returncode:
                            failures += 1
                            stop_reason = "pi_failure"
                            break
                    except subprocess.TimeoutExpired:
                        failures += 1
                        stop_reason = "wall_budget_exhausted"
                        break
                    if not target.is_file():
                        failures += 1
                        stop_reason = "candidate_missing"
                        break
                shutil.copy2(target, candidate)
                before = after = None
                if paired_evaluation and index:
                    baseline = candidates / f"candidate_000{initial.suffix}"
                    if hashlib.sha256(baseline.read_bytes()).hexdigest() != initial_hash:
                        raise RuntimeError("initial program changed during the experiment")
                    before = _metrics(await asyncio.to_thread(task.evaluate_program, baseline))
                result = await asyncio.to_thread(task.evaluate_program, candidate)
                metrics = _metrics(result)
                evaluated_candidates += int(index > 0)
                if paired_evaluation and index:
                    after = _metrics(await asyncio.to_thread(task.evaluate_program, baseline))
                artifacts = getattr(result, "artifacts", None)
                valid = float(metrics.get("valid", 0)) > 0
                score = float(metrics.get("combined_score", float("-inf")))
                reference = (float(before.get("combined_score", 0)) + float(after.get("combined_score", 0))) / 2 if before and after else None
                relative_score = (score / reference if valid and reference and reference > 0 and all(float(item.get("valid", 0)) > 0 for item in (before, after)) else None) if index and paired_evaluation else 1.0 if paired_evaluation and valid else score
                improved = valid and relative_score is not None and math.isfinite(relative_score) and (best_score is None or relative_score > best_score)
                if improved:
                    best_score, best_path = relative_score, candidate
                diagnostic = ""
                if not valid and isinstance(artifacts, dict):
                    diagnostic = str(artifacts.get("error_message", ""))[:500]
                    detail = str(artifacts.get("user_artifact::validate_detail", "") or artifacts.get("validate_detail", ""))
                    if detail:
                        diagnostic = (diagnostic + "\n" + detail.splitlines()[0])[:1000]
                feedback = json.dumps({"valid": valid, "score": score, "relative_score": relative_score, "metrics": metrics,
                    "validation_diagnostic": diagnostic}, default=str)[:8000]
                with (output / "history.jsonl").open("a", encoding="utf-8") as sink:
                    sink.write(json.dumps({"kind": "baseline" if index == 0 else "candidate_evaluation", "iteration": index, "candidate": str(candidate), "valid": valid,
                        "score": score, "relative_score": relative_score,
                        "baseline_before": before, "baseline_after": after, "validation_diagnostic": diagnostic,
                        "improved": improved, "model_calls": counters["calls"]}) + "\n")
        finally:
            server.shutdown()
            server.server_close()
            thread.join()
        (output / "result.json").write_text(json.dumps({"best_candidate": str(best_path),
            "best_score": best_score, "baseline_evaluated": True, "planned_iterations": iterations,
            "evaluated_candidates": evaluated_candidates, "completed": evaluated_candidates == iterations,
            "stop_reason": stop_reason, "model_calls": counters["calls"], "usage": counters["usage"],
            "budget_rejections": counters["rejected"], "failed_model_calls": counters["failures"], "failed_runs": failures,
            "elapsed_seconds": time.monotonic() - started}, indent=2))
