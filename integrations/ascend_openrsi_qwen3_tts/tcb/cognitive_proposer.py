"""Persistent JSONL bridge from the OpenRSI runner to the shared cognitive kernel."""

from __future__ import annotations

import json
import os
import queue
import subprocess
import threading
from pathlib import Path

from .long_horizon_runner import CandidateProposal
from .public_feedback import failure_family


class OpenRSICognitiveProposer:
    def __init__(self, *, model: str, api_base: str, scope_profile: str, target_python: str,
                 max_tokens: int = 4096, max_calls_per_round: int = 12, timeout_sec: int = 300,
                 node_command: list[str] | None = None, max_model_calls: int | None = None):
        self.model, self.api_base, self.scope_profile = model, api_base, scope_profile
        self.target_python = target_python
        self.max_tokens, self.max_calls_per_round, self.timeout_sec = max_tokens, max_calls_per_round, timeout_sec
        self.max_model_calls = max_model_calls
        runtime = Path(__file__).resolve().parents[1] / "cognitive_runtime.ts"
        self.command = node_command or ["node", "--no-warnings", "--experimental-transform-types", str(runtime), "--serve"]
        self.process: subprocess.Popen | None = None
        self.settled_round = 0
        self.failed_usage: dict[str, int] = {}

    def close(self) -> None:
        if self.process is not None:
            self.process.terminate()
            try:
                self.process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                self.process.kill()
                self.process.wait()
            self.process = None

    def __enter__(self):
        return self

    def __exit__(self, *_):
        self.close()

    def _exchange(self, request: dict) -> dict:
        if self.process is None:
            self.process = subprocess.Popen(self.command, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL, text=True, bufsize=1,
                env={**os.environ, "PYTHONDONTWRITEBYTECODE": "1"})
        proc = self.process
        if proc.poll() is not None:
            raise RuntimeError(f"cognitive runtime exited: {proc.returncode}")
        assert proc.stdin and proc.stdout
        proc.stdin.write(json.dumps(request, ensure_ascii=False) + "\n")
        proc.stdin.flush()
        response: queue.Queue[str] = queue.Queue(maxsize=1)
        threading.Thread(target=lambda: response.put(proc.stdout.readline()), daemon=True).start()
        try:
            line = response.get(timeout=self.timeout_sec)
        except queue.Empty:
            self.close()
            raise TimeoutError("cognitive runtime response timed out")
        if not line:
            raise RuntimeError(f"cognitive runtime closed output (exit={proc.poll()})")
        result = json.loads(line)
        if "runtime_error" in result:
            raise RuntimeError(f"cognitive runtime: {result['runtime_error']}")
        return result

    def propose(self, ledger, layout, continuation_hint):
        self.failed_usage = {"model_calls": 0, "input_tokens": 0, "output_tokens": 0}
        round_idx = ledger.rounds_completed + 1
        round_dir = layout.artifacts_dir / f"round_{round_idx:04d}"
        round_dir.mkdir(parents=True, exist_ok=True)
        feedback = ledger.public_feedback
        manifest = json.loads(layout.stack_manifest_path.read_text(encoding="utf-8"))
        if manifest["scope_profile"] != self.scope_profile:
            raise ValueError("cognitive scope profile differs from workspace manifest")
        base = {
            "root": str(layout.root_dir), "task": "Optimize Qwen3-TTS throughput under OpenRSI quality and latency gates. "
                "Inspect stack_manifest.json and public feedback; use only controlled workspace actions. "
                "Preserve ASR, judge, benchmarks, tests, and protected devices 0-3.",
            "history": json.dumps({"last_public_feedback": feedback, "best_sealed_speedup": ledger.best_sealed_speedup}),
            "round_idx": round_idx,
            "model": self.model, "api_base": self.api_base, "max_tokens": self.max_tokens,
            "max_turns": self.max_calls_per_round, "remaining_model_calls": self.max_calls_per_round,
            "timeout_ms": self.timeout_sec * 1000, "max_wall_ms": self.timeout_sec * 1000,
            "working_repo_dir": str(layout.working_repo_dir), "target_python": self.target_python,
            "scope_profile": self.scope_profile, "python_workspace": False,
            "candidate_evidence": {"stack_manifest_path": str(layout.stack_manifest_path),
                "editable_hotspots": {name: data.get("detected_hotspots", []) for name, data in manifest["editable_packages"].items()},
                "profile_summary": ledger.latest_profile, "continuation_hint": continuation_hint,
                "public_feedback": feedback},
        }
        usage = {"model_calls": 0, "input_tokens": 0, "output_tokens": 0}
        remaining = self.max_calls_per_round
        if self.max_model_calls is not None:
            remaining = min(remaining, self.max_model_calls - ledger.cost_accounting.get("model_calls", 0))

        def exchange(op, **kwargs):
            nonlocal remaining
            if op != "settle" and remaining <= 0:
                raise RuntimeError("cognitive model call budget exhausted before proposal")
            attempt_path = layout.root_dir / "harness" / "runtime-attempt.json"
            if op != "settle":
                attempt_path.unlink(missing_ok=True)
            try:
                result = self._exchange({**base, "op": op, "remaining_model_calls": remaining, "max_turns": remaining, **kwargs})
            except Exception:
                if op != "settle" and attempt_path.is_file():
                    attempt = json.loads(attempt_path.read_text(encoding="utf-8"))
                    entries = attempt.get("usage", [])
                    self.failed_usage["model_calls"] += usage["model_calls"] + int(attempt.get("model_calls", 0))
                    self.failed_usage["input_tokens"] += usage["input_tokens"]
                    self.failed_usage["output_tokens"] += usage["output_tokens"]
                    for entry in entries:
                        if isinstance(entry, dict):
                            self.failed_usage["input_tokens"] += int(entry.get("prompt_tokens", entry.get("input_tokens", 0)) or 0)
                            self.failed_usage["output_tokens"] += int(entry.get("completion_tokens", entry.get("output_tokens", 0)) or 0)
                else:
                    self.failed_usage = usage.copy()
                raise
            usage["model_calls"] += int(result.get("model_calls", 0))
            remaining -= int(result.get("model_calls", 0))
            for entry in result.get("usage", []):
                if isinstance(entry, dict):
                    usage["input_tokens"] += int(entry.get("prompt_tokens", entry.get("input_tokens", 0)) or 0)
                    usage["output_tokens"] += int(entry.get("completion_tokens", entry.get("output_tokens", 0)) or 0)
            return result

        if ledger.rounds_completed > self.settled_round:
            experiments = layout.load_experiments()
            last = next((item for item in reversed(experiments) if item.round_id == ledger.rounds_completed), None)
            if last is None:
                raise RuntimeError("missing experiment for unsettled round")
            retained = feedback.get("retained") is True
            measured = (feedback.get("sealed") or feedback.get("dev") or feedback).get("unit_outcome_compat", {})
            result = exchange("settle", feedback={
                "iteration": ledger.rounds_completed - 1, "round_idx": ledger.rounds_completed,
                "candidate": last.diff_hash, "valid": measured.get("valid", False),
                "improved": retained, "score_record_improved": retained,
                "score": measured.get("score", 0.0),
                "relative_score": last.sealed_speedup if retained else 0.0,
                "unit_outcome_compat": measured,
                "metrics": {"dev": feedback.get("dev"), "sealed": feedback.get("sealed"),
                            "profile_summary": ledger.latest_profile},
                "validation_diagnostic": feedback.get("failure_signature") or ("promoted" if retained else "no_speedup"),
                "failure_signature": measured.get("failureSignature") or feedback.get("failure_signature"),
            }, pass_result={"pass": ledger.rounds_completed, "max_iterations": ledger.max_rounds,
                "executed": 1, "new_states": int(retained), "failures": int(not measured.get("valid", False)),
                "surprises": 0, "completed": False, "no_progress": not retained,
                "facts": [f"retained={retained}", f"failure={failure_family(last.failure_signature)}"]})
            if result.get("review_schedule", {}).get("scheduled") and remaining > 1:
                exchange("evolve", feedback={"valid": retained, "score_record_improved": retained,
                    "score": last.sealed_speedup if retained else 0,
                    "metrics": {"dev": feedback.get("dev"), "sealed": feedback.get("sealed"),
                                "profile_summary": ledger.latest_profile},
                    "validation_diagnostic": feedback.get("failure_signature")},
                    pass_result={"pass": ledger.rounds_completed, "max_iterations": ledger.max_rounds,
                        "executed": 1, "new_states": int(retained), "failures": int(not retained),
                        "surprises": 0, "completed": False, "no_progress": not retained, "facts": []})
            self.settled_round = ledger.rounds_completed
        result = exchange("propose")
        (round_dir / "cognitive_response.json").write_text(json.dumps({"decision": result.get("decision"),
            "shown": result.get("shown"), "used": result.get("used"), "receipts": result.get("receipts"),
            "usage": usage}, indent=2) + "\n", encoding="utf-8")
        if result.get("stop"):
            return CandidateProposal(hypothesis=str(result.get("reason", "stop")), request_stop=True,
                stop_reason=str(result.get("reason", "stop")), usage=usage)
        if result.get("code") != "workspace-edits" or result.get("error"):
            raise RuntimeError(f"cognitive proposal failed: {result.get('error', result)}")
        return CandidateProposal(hypothesis=str(result.get("decision") or "workspace optimization"),
            reproduction={"cognitive_round": round_idx, "model": self.model}, usage=usage)
