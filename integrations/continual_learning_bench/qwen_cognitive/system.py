"""CL-Bench system adapter for the project's Pi-backed cognitive harness."""

from __future__ import annotations

import json
import os
import time
import tempfile
from pathlib import Path
from typing import Any

from pydantic import ValidationError
from src.interface import (
    ContinualLearningSystem,
    Observation,
    Query,
    Response,
    observation_marks_instance_complete,
)
from src.registry import register_system
from src.usage import build_usage_event

import autoresearch_pi
from autoresearch_pi.arc_agi_3_adapter import resolve_model_settings
from autoresearch_pi.arc_layered_support import _pi_cli_version, _write_models_json
from autoresearch_pi.pi_kernel import PiKernel, PiTurnIdleTimeout
from autoresearch_pi.project import load_project_dotenv


PROMPT_PATH = Path(__file__).resolve().parent / "system_prompt.md"


def _query_prompt(
    query: Query,
    workspace: Path,
    base_prompt: str,
    fallback_feedback: str | None,
    *,
    include_base_prompt: bool,
) -> str:
    pieces = [base_prompt] if include_base_prompt else []
    feedback = query.feedback.content if query.feedback else fallback_feedback
    if feedback:
        pieces.extend(["## Feedback from the task", feedback])
    pieces.extend([
        "## Current task query",
        query.prompt or "(empty task query)",
        "## Required response schema",
        json.dumps(query.response_schema.model_json_schema(), ensure_ascii=False, sort_keys=True),
        "Submit exactly one object through `submit_response` whose `action` matches the required schema. "
        "Use `python(code)` for persistent analysis and `@tool` for reusable Python functions when useful; choosing neither is valid.",
    ])
    return "\n\n".join(pieces)


def _submitted_actions(events: list[dict[str, Any]]) -> list[Any]:
    actions = []
    for event in events:
        if (
            event.get("type") == "tool_execution_end"
            and event.get("toolName") == "submit_response"
            and not event.get("isError", False)
        ):
            result = event.get("result") if isinstance(event.get("result"), dict) else {}
            details = result.get("details") if isinstance(result.get("details"), dict) else {}
            action = details.get("clbench_action")
            if isinstance(action, dict):
                actions.append(action)
    return actions


def _submitted_action_id(events: list[dict[str, Any]]) -> str | None:
    latest = None
    for event in events:
        if (event.get("type") == "tool_execution_end"
                and event.get("toolName") == "submit_response"
                and not event.get("isError", False)):
            result = event.get("result") if isinstance(event.get("result"), dict) else {}
            details = result.get("details") if isinstance(result.get("details"), dict) else {}
            if isinstance(details.get("action_id"), str):
                latest = details["action_id"]
    return latest


def _usage_events(events: list[dict[str, Any]], *, model: str, provider: str) -> list[Any]:
    usage_events = []
    for event in events:
        message = event.get("message")
        if event.get("type") not in {"message_end", "message_end_event"} or not isinstance(message, dict):
            continue
        if message.get("role") != "assistant":
            continue
        usage = message.get("usage") if isinstance(message.get("usage"), dict) else {}
        input_tokens = usage.get("input", usage.get("input_tokens"))
        output_tokens = usage.get("output", usage.get("output_tokens"))
        usage_events.append(build_usage_event(
            model=model,
            provider=provider,
            input_tokens=input_tokens,
            output_tokens=output_tokens,
            total_tokens=usage.get("totalTokens", usage.get("total_tokens")),
            reasoning_tokens=usage.get("reasoning", usage.get("reasoning_tokens")),
            cached_input_tokens=usage.get("cacheRead", usage.get("cached_input_tokens")),
            cache_creation_input_tokens=usage.get("cacheWrite", usage.get("cache_creation_input_tokens")),
            call_type="completion",
            raw_usage=usage,
        ))
    return usage_events


@register_system("qwen_cognitive")
class QwenCognitiveSystem(ContinualLearningSystem):
    """Keep a Pi session and Agent-authored cognitive files for one rollout."""

    supports_baseline = True
    parallel_safe = True

    def __init__(
        self,
        model: str | None = None,
        provider: str = "openai",
        thinking: str | None = None,
        project_root: str | None = None,
        timeout: float = 600.0,
        name: str = "qwen_cognitive",
        evolution: bool | None = None,
    ) -> None:
        self._name = name
        self.provider = provider
        self.thinking = thinking
        self.timeout = timeout
        self.evolution_enabled = (
            evolution
            if evolution is not None
            else os.environ.get("CLBENCH_EVOLUTION", "1").strip().lower() not in {"0", "false", "no", "off"}
        )
        self.project_root = Path(project_root).resolve() if project_root else Path(autoresearch_pi.__file__).resolve().parents[2]
        environment = load_project_dotenv(self.project_root)
        self.settings = resolve_model_settings(environment)
        self.model = model or self.settings["model"]
        if not self.settings.get("base_url") or not self.settings.get("api_key"):
            raise ValueError("Set OPENAI_API_BASE and OPENAI_API_KEY (or the ARC_OPENAI_* equivalents) for Pi")
        self.environment = environment
        self.kernel: PiKernel | None = None
        self.workspace: Path | None = None
        self._temporary: tempfile.TemporaryDirectory[str] | None = None
        self._pending_observation: str | None = None
        self._last_events: list[dict[str, Any]] = []
        self._turn_count = 0
        self._response_errors: list[str] = []
        self._pi_version: str | None = None
        self._work_events: list[dict[str, Any]] = []
        self._tool_calls: dict[str, dict[str, int]] = {}
        self._base_prompt_pending = True
        self._settlement_cycle = 0
        self._base_prompt = PROMPT_PATH.read_text(encoding="utf-8")
        self._event_sequence = 0
        self._pending_action_id: str | None = None
        self._pending_action: dict[str, Any] | None = None
        self._usage_totals = {"input": 0, "output": 0, "reasoning": 0, "calls": 0}
        self._usage_unknown = 0
        self._turn_failure: dict[str, Any] | None = None
        self._pending_adapt_timeout_seconds: float | None = None

    def _stop(self) -> None:
        if self.kernel is not None:
            self.kernel.close()
            self.kernel = None
        if self._temporary is not None:
            self._temporary.cleanup()
            self._temporary = None
        self.workspace = None

    def reset(self) -> None:
        """Start a clean run, including a clean Pi conversation and work/ directory."""
        self._stop()
        self.consume_usage_events()
        self._temporary = tempfile.TemporaryDirectory(prefix="clbench-qwen-cognitive-")
        self.workspace = Path(self._temporary.name).resolve()
        (self.workspace / "work" / "skills").mkdir(parents=True)
        self._pending_observation = None
        self._last_events = []
        self._turn_count = 0
        self._response_errors = []
        self._pi_version = None
        self._work_events = []
        self._tool_calls = {}
        self._base_prompt_pending = True
        self._settlement_cycle = 0
        self._event_sequence = 0
        self._pending_action_id = None
        self._pending_action = None
        self._usage_totals = {"input": 0, "output": 0, "reasoning": 0, "calls": 0}
        self._usage_unknown = 0
        self._turn_failure = None
        self._pending_adapt_timeout_seconds = None
        (self.workspace / "public-events.jsonl").write_text("", encoding="utf-8")

    def _record_completion_usage(self, event: Any) -> None:
        self.record_usage_event(event)
        self._usage_totals["calls"] += 1
        if getattr(event, "input_tokens", None) is None or getattr(event, "output_tokens", None) is None:
            self._usage_unknown += 1
        for key, field in (("input", "input_tokens"), ("output", "output_tokens"),
                           ("reasoning", "reasoning_tokens")):
            value = getattr(event, field, None)
            if isinstance(value, (int, float)):
                self._usage_totals[key] += value

    def _collect_child_usage(self) -> None:
        if self.workspace is None:
            return
        child_usage = self.workspace / "child-usage.jsonl"
        if not child_usage.is_file():
            return
        lines = child_usage.read_text(encoding="utf-8").splitlines()
        child_usage.unlink()
        for line in lines:
            entry = json.loads(line)
            usage = entry["usage"]
            self._record_completion_usage(build_usage_event(
                model=entry["model"], provider=entry["provider"],
                input_tokens=usage.get("input"), output_tokens=usage.get("output"),
                total_tokens=usage.get("totalTokens"), reasoning_tokens=usage.get("reasoning"),
                cached_input_tokens=usage.get("cacheRead"), cache_creation_input_tokens=usage.get("cacheWrite"),
                call_type="completion", raw_usage=usage,
            ))

    def _start(self) -> PiKernel:
        if self.kernel is not None:
            return self.kernel
        assert self.workspace is not None
        agent_dir = self.workspace / ".pi-agent"
        agent_dir.mkdir()
        settings = {**self.settings, "base_url": self.settings["base_url"], "input_modalities": ["text"]}
        _write_models_json(agent_dir, self.provider, self.model, settings)
        environment = dict(self.environment)
        environment.update({
            "OPENAI_API_BASE": str(self.settings["base_url"]),
            "OPENAI_API_KEY": str(self.settings["api_key"]),
            "PI_CODING_AGENT_DIR": str(agent_dir),
            "CLBENCH_RUN_ROOT": str(self.workspace),
            "CLBENCH_REASONING_PROJECTION": "1",
            "CLBENCH_ACTION_CYCLE_SETTLEMENT": "1",
            "CLBENCH_EVOLUTION": "1" if self.evolution_enabled else "0",
            "CLBENCH_EVOLUTION_MODE": os.environ.get("CLBENCH_EVOLUTION_MODE", "on_events"),
            **{f"CLBENCH_PRIME_P{number}": "1" for number in range(1, 5)},
        })
        expected_cli = self.project_root / "node_modules" / "@earendil-works" / "pi-coding-agent" / "dist" / "cli.js"
        if not expected_cli.is_file() or _pi_cli_version(expected_cli) != "0.87.0":
            raise RuntimeError("CL-Bench cognitive run requires the project's pinned Pi 0.87.0")
        node, cli = "node", str(expected_cli)
        self._pi_version = _pi_cli_version(expected_cli)
        command = [
            node, cli, "--mode", "rpc", "--provider", self.provider, "--model", self.model,
            "--session", str(self.workspace / "session.jsonl"), "--no-extensions", "--no-skills",
            "--no-prompt-templates", "--no-context-files", "--no-builtin-tools",
        ]
        if self.thinking:
            command.extend(["--thinking", self.thinking])
        command.extend(["--extension", str(self.project_root / "integrations" / "continual_learning_bench" / "extension.ts")])
        diagnostic_path = self.workspace / "pi-events.jsonl"
        last_stream_sample = 0.0
        stream_updates = 0
        def record_event(event: dict[str, Any]) -> None:
            nonlocal last_stream_sample, stream_updates
            kind = event.get("type")
            if kind == "message_update":
                stream_updates += 1
                now = time.monotonic()
                if now - last_stream_sample < 5:
                    return
                last_stream_sample = now
                record = {"elapsed_ms": round(now * 1000), "type": "stream_heartbeat",
                          "updates": stream_updates}
                with diagnostic_path.open("a", encoding="utf-8") as stream:
                    stream.write(json.dumps(record) + "\n")
                return
            if kind not in {"agent_start", "agent_end", "agent_settled", "message_start", "message_end",
                            "tool_execution_start", "tool_execution_end", "rpc_control"}:
                return
            record = {"elapsed_ms": round(time.monotonic() * 1000), "type": kind}
            if kind in {"tool_execution_start", "tool_execution_end"}:
                record["tool"] = event.get("toolName")
                record["error"] = event.get("isError") is True
            if kind == "rpc_control":
                record["stage"] = event.get("stage")
                record["command"] = event.get("command")
            if kind == "message_end":
                message = event.get("message")
                if isinstance(message, dict):
                    record["role"] = message.get("role")
                    record["stop_reason"] = message.get("stopReason")
            with diagnostic_path.open("a", encoding="utf-8") as stream:
                stream.write(json.dumps(record) + "\n")

        self.kernel = PiKernel(command, cwd=str(self.project_root), env=environment,
                               timeout=self.timeout, event_sink=record_event)
        return self.kernel

    def respond(self, query: Query) -> Response:
        if self.workspace is None:
            self.reset()
        assert self.workspace is not None
        kernel = self._start()
        prompt = _query_prompt(
            query, self.workspace, self._base_prompt, self._pending_observation,
            include_base_prompt=self._base_prompt_pending,
        )
        self._base_prompt_pending = False
        self._pending_observation = None
        self._append_public_event({"type": "input", "task": {"prompt": query.prompt,
            "response_schema": query.response_schema.model_json_schema(),
            "instance_id": query.instance_id, "instance_index": query.instance_index}})
        self._sync_latest_event(kernel)
        events: list[dict[str, Any]] = []
        valid_action = None
        validation_error = None
        prompt_attempts = 0
        try:
            for attempt in range(2):
                prompt_attempts += 1
                if attempt == 0:
                    kernel.prompt(prompt)
                else:
                    kernel.prompt("The last action did not match the required schema. Correct this validation error and submit one replacement action: " + validation_error)
                try:
                    turn_events = kernel.wait_for_agent_events(timeout=self.timeout, stop_after_progress_tools={"submit_response"})
                except PiTurnIdleTimeout as exc:
                    events.extend(exc.events)
                    raise
                except Exception:
                    events.extend(kernel.drain_events())
                    timeline = self.workspace / "pi-events.jsonl"
                    last_event = json.loads(timeline.read_text(encoding="utf-8").splitlines()[-1]) if timeline.is_file() and timeline.stat().st_size else None
                    self._turn_failure = {
                        "turn": self._turn_count + 1,
                        "process_exit_code": kernel.process.poll() if kernel.process else None,
                        "stderr_present": bool(kernel.stderr_tail),
                        "last_event": last_event,
                    }
                    raise
                events.extend(turn_events)
                actions = _submitted_actions(turn_events)
                if not actions:
                    validation_error = "No action was submitted. Call submit_response once with an action matching the required response schema."
                    self._response_errors.append(validation_error)
                    if attempt == 0:
                        continue
                    raise RuntimeError("Pi did not submit an action after one correction attempt")
                if len(actions) != 1 or not isinstance(actions[0], dict):
                    raise RuntimeError(f"expected exactly one committed object action from Pi, received {len(actions)}")
                try:
                    valid_action = query.response_schema.model_validate(actions[0])
                    break
                except ValidationError as exc:
                    validation_error = str(exc)
                    self._response_errors.append(validation_error)
                    rejected_id = _submitted_action_id(turn_events)
                    if not rejected_id:
                        raise RuntimeError("invalid Pi response has no committed action ID") from exc
                    self._append_public_event({"type": "receipt", "receipt": {
                        "action_id": rejected_id, "status": "rejected", "feedback": validation_error,
                        "episode_complete": False, "run_complete": False,
                    }})
                    self._sync_latest_event(kernel)
        finally:
            self._last_events = events
            self._turn_count += 1
            for event in events:
                name = event.get("toolName")
                if not isinstance(name, str):
                    continue
                if event.get("type") == "tool_execution_start":
                    self._tool_calls.setdefault(name, {"started": 0, "succeeded": 0, "failed": 0})["started"] += 1
                    if name == "work":
                        self._work_events.append(dict(event.get("args") or {}))
                elif event.get("type") == "tool_execution_end":
                    outcome = "failed" if event.get("isError") else "succeeded"
                    self._tool_calls.setdefault(name, {"started": 0, "succeeded": 0, "failed": 0})[outcome] += 1
            recorded_usage = _usage_events(events, model=self.model, provider=self.provider)
            for event in recorded_usage:
                self._record_completion_usage(event)
            self._usage_unknown += max(0, prompt_attempts - len(recorded_usage))
            self._collect_child_usage()
        if valid_action is None:
            raise RuntimeError("Pi response failed task schema validation twice: " + str(validation_error))
        self._pending_action_id = _submitted_action_id(events)
        if not self._pending_action_id:
            raise RuntimeError("Pi response has no committed action ID")
        self._pending_action = valid_action.model_dump(mode="json")
        return Response(action=valid_action, metadata={"system": self.name, "turn": self._turn_count,
            "action_id": self._pending_action_id})

    def observe(self, observation: Observation, next_query: Query | None = None) -> None:
        self._pending_observation = observation.content.strip() or None
        if self.workspace is not None:
            action_id = self._pending_action_id
            status = "unknown"
            if action_id and observation.metadata and observation.metadata.get("action_status") in {
                "executed", "rejected", "environment_error"
            }:
                status = observation.metadata["action_status"]
            if status == "executed":
                self._settlement_cycle += 1
            self._append_public_event({"type": "receipt", "receipt": {"action_id": action_id, "status": status,
                "submitted_action": self._pending_action,
                "feedback": observation.content, "episode_complete": observation_marks_instance_complete(observation),
                "run_complete": next_query is None}})
            if self.kernel is not None:
                sync = self._sync_latest_event(self.kernel)
                if observation_marks_instance_complete(observation) and next_query is not None and sync.get("adapt_due", True):
                    raw_adapt_timeout = sync.get("adapt_timeout_seconds")
                    self._pending_adapt_timeout_seconds = (
                        float(raw_adapt_timeout)
                        if isinstance(raw_adapt_timeout, (int, float))
                        and not isinstance(raw_adapt_timeout, bool)
                        and raw_adapt_timeout > 0
                        else None
                    )
                    self._adapt_after_episode(self.kernel)
            self._pending_action_id = None
            self._pending_action = None

    def _adapt_after_episode(self, kernel: PiKernel) -> None:
        assert self.workspace is not None
        ack = self.workspace / "adapt-ack.json"
        ack.unlink(missing_ok=True)
        try:
            response = kernel.prompt("/_cognitive_adapt")
            if response.get("success") is not True:
                raise RuntimeError("Pi rejected cognitive ADAPT command")
            adapt_timeout = self._pending_adapt_timeout_seconds
            self._pending_adapt_timeout_seconds = None
            adapt_wait = (adapt_timeout + 30.0) if adapt_timeout is not None else max(self.timeout, 600.0) + 30.0
            deadline = time.monotonic() + max(self.timeout, adapt_wait)
            while time.monotonic() < deadline:
                if ack.is_file():
                    result = json.loads(ack.read_text(encoding="utf-8"))
                    if result.get("ok") is not True:
                        raise RuntimeError(f"cognitive ADAPT failed: {result}")
                    return
                time.sleep(0.02)
            raise TimeoutError("timed out waiting for cognitive ADAPT acknowledgement")
        finally:
            self._collect_child_usage()

    def _append_public_event(self, event: dict[str, Any]) -> int:
        assert self.workspace is not None
        self._event_sequence += 1
        record = {"sequence": self._event_sequence, **event}
        with (self.workspace / "public-events.jsonl").open("a", encoding="utf-8") as stream:
            stream.write(json.dumps(record, ensure_ascii=False) + "\n")
        return self._event_sequence

    def _sync_latest_event(self, kernel: PiKernel) -> dict[str, Any]:
        sequence = self._event_sequence
        try:
            response = kernel.send("get_commands")
        except RuntimeError as exc:
            raise RuntimeError(f"Pi cognitive extension startup failed: {kernel.stderr_tail[-4000:]}") from exc
        commands = response.get("data", {}).get("commands", [])
        if not any(item.get("name") == "_cognitive_sync" and item.get("source") == "extension" for item in commands):
            raise RuntimeError("Pi cognitive sync extension command is not registered")
        ack = self.workspace / f"sync-{sequence}.json"
        ack.unlink(missing_ok=True)
        response = kernel.prompt(f"/_cognitive_sync {sequence}")
        if response.get("success") is False:
            raise RuntimeError(f"Pi rejected cognitive sync command: {response}")
        if response.get("success") is not True:
            raise RuntimeError("Pi did not acknowledge cognitive sync command")
        deadline = time.monotonic() + min(self.timeout, 20)
        while time.monotonic() < deadline:
            if ack.is_file():
                result = json.loads(ack.read_text(encoding="utf-8"))
                if result.get("sequence") != sequence or result.get("ok") is not True:
                    raise RuntimeError(f"cognitive sync acknowledgement failed: {result}")
                return result
            time.sleep(0.02)
        raise TimeoutError(f"timed out waiting for cognitive sync acknowledgement {sequence}")

    def get_run_artifacts(self) -> dict[str, Any]:
        self._collect_child_usage()
        work = self.workspace / "work" if self.workspace else None
        files = []
        if work and work.is_dir():
            files = [{"path": path.relative_to(work).as_posix(), "bytes": path.stat().st_size,
                      "content": path.read_text(encoding="utf-8")}
                     for path in sorted(work.rglob("*.md")) if path.is_file()]
        return {
            "artifact_type": "qwen_cognitive_workspace",
            "model": self.model,
            "pi_cost_note": "CL-Bench cost is a model-table estimate; gateway billing was not verified",
            "turn_count": self._turn_count,
            "parent_child_usage": dict(self._usage_totals),
            "usage_unknown_attempts": self._usage_unknown,
            "turn_failure": self._turn_failure,
            "pi_event_timeline": [json.loads(line) for line in (self.workspace / "pi-events.jsonl").read_text(encoding="utf-8").splitlines()[-200:]]
                if self.workspace and (self.workspace / "pi-events.jsonl").is_file() else [],
            "work_files": files,
            "work_tool_calls": list(self._work_events),
            "pi_tool_calls": self._tool_calls,
            "evolution_events": [json.loads(line) for line in (self.workspace / "evolution.jsonl").read_text(encoding="utf-8").splitlines()]
                if self.workspace and (self.workspace / "evolution.jsonl").is_file() else [],
            "process_evidence": [json.loads(line) for line in (self.workspace / "process-evidence.jsonl").read_text(encoding="utf-8").splitlines()]
                if self.workspace and (self.workspace / "process-evidence.jsonl").is_file() else [],
            "review_history": [json.loads(line) for line in (self.workspace / "evolution-reviews.jsonl").read_text(encoding="utf-8").splitlines()]
                if self.workspace and (self.workspace / "evolution-reviews.jsonl").is_file() else [],
            "review_findings": [json.loads(line) for line in (self.workspace / "review-findings.jsonl").read_text(encoding="utf-8").splitlines()]
                if self.workspace and (self.workspace / "review-findings.jsonl").is_file() else [],
            "response_validation_errors": len(self._response_errors),
            "pi_version": self._pi_version,
            "source_branch": "codex/clbench-cognitive-harness",
            "settled_cycles": self._settlement_cycle,
            "features": {"reasoning_projection": True, "action_cycle_settlement": True,
                         "boundary_evolution": self.evolution_enabled,
                         **{f"prime_p{number}": True for number in range(1, 5)}},
            "evolution_enabled": self.evolution_enabled,
            "feature_effective": {"executed_settlement": self._settlement_cycle > 0,
                                  "reasoning_projection": bool(self.workspace and (self.workspace / "projection.jsonl").is_file())},
            "receipt_status_source": "observation.metadata.action_status; unknown when absent",
            "component_stats": json.loads((self.workspace / "components" / "stats.json").read_text(encoding="utf-8"))
                if self.workspace and (self.workspace / "components" / "stats.json").is_file() else {},
            "reasoning_projection_events": [json.loads(line) for line in (self.workspace / "projection.jsonl").read_text(encoding="utf-8").splitlines()]
                if self.workspace and (self.workspace / "projection.jsonl").is_file() else [],
            "memory_check_events": [json.loads(line) for line in (self.workspace / "memory-checks.jsonl").read_text(encoding="utf-8").splitlines()]
                if self.workspace and (self.workspace / "memory-checks.jsonl").is_file() else [],
            "loop_check_events": [json.loads(line) for line in (self.workspace / "loop-checks.jsonl").read_text(encoding="utf-8").splitlines()]
                if self.workspace and (self.workspace / "loop-checks.jsonl").is_file() else [],
            "loop_method_events": [json.loads(line) for line in (self.workspace / "loop-methods.jsonl").read_text(encoding="utf-8").splitlines()]
                if self.workspace and (self.workspace / "loop-methods.jsonl").is_file() else [],
            "orchestration_decisions": [json.loads(line) for line in (self.workspace / "orchestration-decisions.jsonl").read_text(encoding="utf-8").splitlines()]
                if self.workspace and (self.workspace / "orchestration-decisions.jsonl").is_file() else [],
        }

    @property
    def name(self) -> str:
        return self._name

