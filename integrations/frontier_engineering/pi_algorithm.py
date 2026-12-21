"""Frontier algorithm entry for the Pi-native CodeAct arm (``cognitive_pi``).

Each iteration runs one Pi RPC turn against the staged workspace.  The
L1-L5 micro-kernel lives in the Frontier Pi extension (``pi_extension.ts``):
the Python side pushes objective facts with ``_cognitive_sync`` and lets the
host decide when an ADAPT review is due (``adapt_due``), then calls
``_cognitive_adapt``.  Submission freshness, paired evaluation, confirmation,
retests, plateau switching and no-progress stops are routed through
:class:`FrontierEvalTracker`, which writes ``history.jsonl`` / ``result.json``
/ ``run_meta.json``.
"""

from __future__ import annotations

import ast
import asyncio
import difflib
import hashlib
import json
import math
import os
import subprocess
import sys
import threading
import time
from pathlib import Path
from typing import Any

from frontier_eval.algorithms.base import Algorithm
from frontier_eval.tasks.base import Task

from .algorithm import _metrics

EXTENSION_PATH = Path(__file__).resolve().with_name("pi_extension.ts")
QUERY_MARKER = "## Current task query"
PROVIDER = "frontier-pi"
UNKNOWN_SEQUENCE = "unknown public event sequence"
_TERMINAL_TYPES = frozenset({"agent_settled", "agent_end"})
DEFAULT_MAX_TOKENS = 16384
WALL_SETTLE_GRACE_S = 45.0


def _remaining_turn_budget(wall_limit: float, started: float, *, now: float | None = None) -> float:
    if not math.isfinite(wall_limit):
        return math.inf
    elapsed = (time.monotonic() if now is None else now) - started
    remaining = wall_limit - elapsed
    if wall_limit > 120.0:
        return max(15.0, remaining - WALL_SETTLE_GRACE_S)
    return max(30.0, remaining)

#: Defaults per docs/plans/2026-12-16-frontier-cognitive-pi-route-a.md (Phase 3).
DEFAULTS: dict[str, Any] = {
    "evolution_arm": "full",
    "max_turns_per_iteration": 25,
    "isolation_mode": "container",
    "enable_python_tool": False,
    "enable_codemode": True,
    "advisory_trials": True,
    "trial_window": 2,
    "best_confirmation_evaluations": 1,
    "max_artifact_retests": 1,
    "max_retests_per_artifact": 1,
    "max_consecutive_duplicates": 3,
    "plateau_switch_after": 2,
    "max_keep_draft_without_improvement": 3,
    "allow_agent_stop": False,
    "no_progress_stop_rounds": 0,
    "max_wall_seconds": None,
    "bash_timeout_seconds": 120,
    "max_bash_timeout_seconds": 300,
}

EVOLUTION_ARMS: dict[str, list[str]] = {
    "fixed": [],
    "l1_l3": ["L1", "L2", "L3"],
    "l1_l4": ["L1", "L2", "L3", "L4"],
    "l1_l5": ["L1", "L2", "L3", "L5"],
    "full": ["L1", "L2", "L3", "L4", "L5"],
}


def _extract_rpc_outcome(events: list[dict[str, Any]]) -> tuple[dict[str, Any] | None, str | None, dict[str, Any] | None]:
    """Extract committed submit_candidate action, action_id, and early_stop from Pi RPC events."""
    action: dict[str, Any] | None = None
    action_id: str | None = None
    early_stop: dict[str, Any] | None = None
    for event in events:
        if event.get("type") != "tool_execution_end" or event.get("isError", False):
            continue
        tool_name = event.get("toolName")
        result = event.get("result") if isinstance(event.get("result"), dict) else {}
        details = result.get("details") if isinstance(result.get("details"), dict) else {}
        if tool_name == "submit_candidate":
            candidate = details.get("frontier_pi_candidate")
            if isinstance(candidate, dict) and isinstance(candidate.get("code"), str):
                action = candidate
                raw_id = details.get("action_id")
                action_id = raw_id if isinstance(raw_id, str) else None
        elif tool_name == "stop_search":
            stop_info = details.get("early_stop")
            if isinstance(stop_info, dict):
                early_stop = stop_info
    return action, action_id, early_stop


def _extract_blocked_duplicate_path(events: list[dict[str, Any]]) -> str | None:
    """If the turn aborted/ended after submit_candidate was blocked as duplicate_submission, return its path."""
    for event in reversed(events):
        if event.get("type") != "tool_execution_end" or event.get("toolName") != "submit_candidate":
            continue
        if not event.get("isError"):
            continue
        result = event.get("result") if isinstance(event.get("result"), dict) else {}
        content = result.get("content") if isinstance(result.get("content"), list) else []
        text = " ".join(str(part.get("text") or "") for part in content if isinstance(part, dict))
        if "duplicate_submission" in text:
            args = event.get("args") if isinstance(event.get("args"), dict) else {}
            raw_path = args.get("path")
            return str(raw_path).strip() if isinstance(raw_path, str) and raw_path.strip() else ""
    return None


def _resolve_model_max_tokens(cfg: Any) -> int:
    for container in (getattr(cfg, "algorithm", None), getattr(cfg, "llm", None)):
        if container is None:
            continue
        raw = container.get("max_tokens") if isinstance(container, dict) else getattr(container, "max_tokens", None)
        if raw is None and hasattr(container, "get"):
            try:
                raw = container.get("max_tokens")
            except Exception:  # noqa: BLE001
                raw = None
        if isinstance(raw, (int, float)) and not isinstance(raw, bool) and int(raw) > 0:
            return int(raw)
    return DEFAULT_MAX_TOKENS


def _last_assistant_stop(events: list[dict[str, Any]]) -> tuple[str | None, str | None, int | None]:
    """Return (stop_reason, error_message, output_tokens) for the last assistant message in RPC events."""
    def _extract_msg(msg: Any) -> tuple[str | None, str | None, int | None] | None:
        if not isinstance(msg, dict) or msg.get("role") != "assistant":
            return None
        stop_reason = msg.get("stopReason") or msg.get("stop_reason")
        err_msg = msg.get("errorMessage") or msg.get("error_message")
        usage = msg.get("usage") if isinstance(msg.get("usage"), dict) else {}
        raw_out = usage.get("output") if usage.get("output") is not None else usage.get("completion_tokens")
        out_tokens = int(raw_out) if isinstance(raw_out, (int, float)) and not isinstance(raw_out, bool) else None
        return (
            str(stop_reason) if stop_reason else None,
            str(err_msg).strip() if err_msg else None,
            out_tokens,
        )

    for event in reversed(events):
        if not isinstance(event, dict):
            continue
        etype = event.get("type")
        if etype in ("message_end", "turn_end"):
            extracted = _extract_msg(event.get("message"))
            if extracted is not None:
                return extracted
        elif etype == "agent_end":
            msgs = event.get("messages")
            if isinstance(msgs, list):
                for msg in reversed(msgs):
                    extracted = _extract_msg(msg)
                    if extracted is not None:
                        return extracted
    return None, None, None


def _format_no_submission_summary(events: list[dict[str, Any]]) -> tuple[str, str]:
    """Return factual (summary, diagnostic) for a turn that ended without submit_candidate."""
    stop_reason, err_msg, out_tokens = _last_assistant_stop(events)
    if stop_reason == "length":
        detail = f"stopReason=length, output_tokens={out_tokens}" if out_tokens is not None else "stopReason=length"
        return f"turn ended without a submission ({detail})", detail
    if stop_reason == "error" and err_msg:
        detail = f"stopReason=error: {err_msg[:160]}"
        return f"turn ended without a submission ({detail})", detail
    return "turn ended without a submission", ""


def _sha256_text(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


class _PiRpcKernelMixin:
    """PiKernel adapter: spawn the launcher's isolated command and close the
    whole process group on close."""

    isolated_command: Any = None

    def start(self):  # type: ignore[override]
        if self.process is not None:  # type: ignore[attr-defined]
            return self
        command = self.isolated_command
        if command is not None:
            kwargs: dict[str, Any] = {
                "cwd": str(command.cwd), "env": dict(command.env),
                "stdin": subprocess.PIPE, "stdout": subprocess.PIPE, "stderr": subprocess.PIPE,
                "text": True, "encoding": "utf-8", "errors": "replace", "bufsize": 1,
            }
            if getattr(command, "use_process_group", True) and hasattr(command, "popen_kwargs"):
                kwargs.update(command.popen_kwargs())
            self.process = subprocess.Popen(list(command.argv), **kwargs)  # type: ignore[attr-defined]
        else:
            self.process = subprocess.Popen(  # type: ignore[attr-defined]
                self.command, cwd=self.cwd, env={**os.environ, **(self.env or {})},  # type: ignore[attr-defined]
                stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                text=True, encoding="utf-8", errors="replace", bufsize=1,
                start_new_session=os.name != "nt")
        self._reader_thread = threading.Thread(target=self._read_stdout, daemon=True)  # type: ignore[attr-defined]
        self._reader_thread.start()
        self._stderr_thread = threading.Thread(target=self._read_stderr, daemon=True)  # type: ignore[attr-defined]
        self._stderr_thread.start()
        return self

    def close(self) -> None:  # type: ignore[override]
        from .pi_launcher import kill_process_group

        process = self.process  # type: ignore[attr-defined]
        if process is not None and process.poll() is None:
            kill_process_group(process)
        try:
            super().close()  # type: ignore[misc]
        except Exception:  # noqa: BLE001 - best-effort cleanup
            pass


def _make_kernel_class() -> type:
    from autoresearch_pi.pi_kernel import PiKernel

    class FrontierPiKernel(_PiRpcKernelMixin, PiKernel):
        pass

    return FrontierPiKernel


class CognitivePiAlgorithm(Algorithm):
    NAME = "cognitive_pi"

    def _option(self, key: str) -> Any:
        return self.cfg.algorithm.get(key, DEFAULTS[key])

    async def run(self, task: Task) -> None:
        await asyncio.to_thread(self._run_sync, task)

    # -- host bridge -------------------------------------------------------
    def _sync_dict(self, kernel: Any, sequence: int) -> dict[str, Any]:
        """Sync one public event into the host and return its *ack* payload
        (the on-disk ``sync-<n>.json`` written by the host handler)."""
        path = self._state_dir() / f"sync-{sequence}.json"
        try:
            if path.exists():
                path.unlink()
        except OSError:
            pass
        response = self._command(kernel, "_cognitive_sync", str(sequence), timeout=180)
        deadline = time.monotonic() + 20.0
        while time.monotonic() < deadline:
            if path.exists():
                try:
                    return json.loads(path.read_text(encoding="utf-8"))
                except (OSError, json.JSONDecodeError):
                    pass
            time.sleep(0.02)
        details = response.get("details") if isinstance(response, dict) else None
        if isinstance(details, dict):
            return details
        return response if isinstance(response, dict) else {"ok": False}

    # -- state plumbing -----------------------------------------------------
    @property
    def output_dir(self) -> Path:
        return getattr(self, "_output_dir", None) or Path(str(self.cfg.run.output_dir)).resolve()

    @output_dir.setter
    def output_dir(self, value: Path) -> None:
        self._output_dir = Path(value)

    def _state_dir(self) -> Path:
        return Path(self.output_dir) / "harness_pi"

    def _append_public_events(self, events: list[dict[str, Any]]) -> None:
        path = self._state_dir() / "public-events.jsonl"
        with path.open("a", encoding="utf-8") as handle:
            for event in events:
                handle.write(json.dumps(event, ensure_ascii=False, default=str) + "\n")

    def _command(self, kernel: Any, name: str, argument: str, *, timeout: float) -> dict[str, Any]:
        """Invoke a Pi extension command through a ``prompt`` RPC.

        Pi's RPC mode only executes commands registered by extensions when they
        are sent as a prompt whose message is ``/<name> <args>``; the reply is
        the wrapped command's return value (already the host JSON payload).
        """
        try:
            message = f"/{name} {argument}".rstrip()
            response = kernel.send("prompt", message=message, response_timeout=timeout)
        except Exception as error:  # noqa: BLE001 - Pi may have exited between turns
            return {"ok": False, "error": f"{type(error).__name__}: {error}"}
        if isinstance(response, dict) and response.get("success") is False:
            return {"ok": False, "error": str(response.get("error", "command failed"))}
        data = response.get("data") if isinstance(response, dict) else None
        if isinstance(data, dict):
            return data
        return response if isinstance(response, dict) else {"ok": True, "raw": response}

    def _sync(self, kernel: Any, sequence: int) -> dict[str, Any]:
        path = self._state_dir() / f"sync-{sequence}.json"
        if path.exists():
            try:
                path.unlink()
            except OSError:
                pass
        response = self._command(kernel, "_cognitive_sync", str(sequence), timeout=180)
        if path.exists():
            try:
                return json.loads(path.read_text(encoding="utf-8"))
            except (OSError, json.JSONDecodeError):
                pass
        return response

    def _complete_adapt(self, kernel: Any, sync_out: dict[str, Any], iteration: int) -> dict[str, Any]:
        """Run the host's model-driven ADAPT review for a pending episode.

        Invokes the ``_cognitive_adapt`` extension command through Pi RPC; the
        host runs ADAPT against the same model (tools include
        ``finish_evolution``), publishes any revised components and writes
        ``evolution-latest.json`` / ``adapt-ack.json``.  The review is recorded
        as a history row so later prompts and artifacts see it.
        """
        timeout = float(sync_out.get("adapt_timeout_seconds") or 120.0)
        ack = self._adapt(kernel, timeout)
        review: dict[str, Any] = {}
        latest = self._state_dir() / "evolution-latest.json"
        if latest.exists():
            try:
                review = json.loads(latest.read_text(encoding="utf-8"))
            except (OSError, json.JSONDecodeError):
                review = {}
        changed = review.get("changed_components") or []
        raw_decision = str(review.get("decision") or "").strip()
        if raw_decision == "incomplete":
            decision = "incomplete"
        elif changed:
            decision = "evolved"
        else:
            decision = raw_decision or "no_change"
        incomplete_with_mutations = bool(decision == "incomplete" and changed)
        controls = ack.get("controls") if isinstance(ack, dict) and isinstance(ack.get("controls"), dict) else {}
        out: dict[str, Any] = {
               "decision": decision,
               "incomplete_with_mutations": incomplete_with_mutations,
               "note": str(review.get("note") or ""),
               "mutations": [str(m) for m in (review.get("mutations") or [])],
               "changed_components": changed,
               "controls": controls,
               "iteration": iteration, "sequence": review.get("sequence"), "ack": ack}
        if review.get("termination_reason") is not None:
            out["termination_reason"] = review.get("termination_reason")
        if review.get("incomplete_tracks") is not None:
            out["incomplete_tracks"] = list(review.get("incomplete_tracks") or [])
        try:
            (self._state_dir() / "adapt-handoff.json").write_text(json.dumps(out, ensure_ascii=False, default=str), encoding="utf-8")
            (self._state_dir() / "adapt-ack.json").write_text(json.dumps({"ok": True, "decision": out["decision"]}), encoding="utf-8")
        except OSError:
            pass
        rows = getattr(self, "_adapt_history_rows", None)
        summary: dict[str, Any] = {"iteration": iteration, "round": 0, "kind": "adapt_review",
                   "decision": out["decision"], "incomplete_with_mutations": incomplete_with_mutations,
                   "note": out["note"], "changed_components": changed, "components": changed}
        if "termination_reason" in out:
            summary["termination_reason"] = out["termination_reason"]
        if "incomplete_tracks" in out:
            summary["incomplete_tracks"] = out["incomplete_tracks"]
        if isinstance(rows, list):
            rows.append(summary)
        tracker = getattr(self, "_adapt_tracker", None)
        if tracker is not None:
            try:
                tracker.write_history(summary)
            except Exception:  # noqa: BLE001 - history mirror is best effort
                pass
        return out

    def _adapt(self, kernel: Any, timeout: float) -> dict[str, Any]:
        ack = self._state_dir() / "adapt-ack.json"
        if ack.exists():
            try:
                ack.unlink()
            except OSError:
                pass
        wait_seconds = max(float(timeout), 30.0)
        response = self._command(kernel, "_cognitive_adapt", "", timeout=wait_seconds)
        if isinstance(response, dict) and response.get("ok") is False and response.get("error"):
            return response
        deadline = time.monotonic() + wait_seconds
        while time.monotonic() < deadline:
            if ack.exists():
                try:
                    return json.loads(ack.read_text(encoding="utf-8"))
                except (OSError, json.JSONDecodeError):
                    pass
            time.sleep(0.02)
        return response

    def _latest_submission(self, sequence: int) -> dict[str, Any] | None:
        """Return the action recorded for the latest ``submission`` event of
        ``sequence`` (if any)."""
        events_path = self._state_dir() / "public-events.jsonl"
        if not events_path.exists():
            return None
        action: dict[str, Any] | None = None
        for line in events_path.read_text(encoding="utf-8").splitlines():
            try:
                row = json.loads(line)
            except json.JSONDecodeError:
                continue
            if row.get("type") == "submission" and row.get("sequence") == sequence:
                candidate = row.get("action")
                if isinstance(candidate, dict) and isinstance(candidate.get("code"), str):
                    action = candidate
        return action

    # -- dynamic workspace state & prompt -----------------------------------
    @staticmethod
    def _list_staged_files(task_files: Path, *, limit: int = 20) -> list[str]:
        if not task_files.is_dir():
            return []
        entries: list[str] = []
        for root, dirs, files in os.walk(task_files):
            dirs[:] = sorted(d for d in dirs if d not in (".git", "__pycache__", "node_modules"))
            for name in sorted(files):
                rel = (Path(root) / name).relative_to(task_files).as_posix()
                entries.append(rel)
                if len(entries) >= limit:
                    return entries
        return entries

    @staticmethod
    def _diff_line_counts(old_text: str | None, new_text: str | None) -> tuple[int, int]:
        if old_text is None or new_text is None:
            return (0, 0)
        added = removed = 0
        for line in difflib.unified_diff(old_text.splitlines(), new_text.splitlines(), n=0):
            if line.startswith("+++") or line.startswith("---") or line.startswith("@@"):
                continue
            if line.startswith("+"):
                added += 1
            elif line.startswith("-"):
                removed += 1
        return (added, removed)

    @staticmethod
    def _compact_eval_summary(history_row: dict[str, Any] | None) -> dict[str, Any] | None:
        if not isinstance(history_row, dict) or not history_row:
            return None
        metrics_raw = history_row.get("metrics")
        metrics_compact: dict[str, Any] = {}
        if isinstance(metrics_raw, dict):
            for key, value in list(metrics_raw.items())[:24]:
                if isinstance(value, (int, float, bool, str)) or value is None:
                    metrics_compact[str(key)] = value[:200] if isinstance(value, str) else value
        diagnostic = str(history_row.get("validation_diagnostic") or history_row.get("diagnostic") or "")[:1000]
        out: dict[str, Any] = {
            "iteration": history_row.get("iteration"),
            "valid": history_row.get("valid"),
            "decision": history_row.get("decision"),
            "score": history_row.get("score"),
            "relative_score": history_row.get("relative_score"),
            "improved": history_row.get("improved"),
            "metrics": metrics_compact,
            **({"validation_diagnostic": diagnostic} if diagnostic else {}),
        }
        for extra_key in ("sha256", "code_bytes", "diff_added", "diff_removed"):
            if history_row.get(extra_key) is not None:
                out[extra_key] = history_row[extra_key]
        return out

    @staticmethod
    def _last_eval_row(history_rows: list[dict[str, Any]] | None) -> dict[str, Any] | None:
        for row in reversed(history_rows or []):
            if isinstance(row, dict) and row.get("kind") != "adapt_review":
                return row
        return None

    @staticmethod
    def _format_official_ledger(history_rows: list[dict[str, Any]] | None, *, limit: int = 6) -> list[str]:
        rows = [row for row in (history_rows or []) if isinstance(row, dict) and row.get("kind") != "adapt_review"]
        if not rows:
            return []
        lines: list[str] = []
        prev_score: float | None = None
        for row in rows[-limit:]:
            it = row.get("iteration", "?")
            sha = str(row.get("sha256") or row.get("artifact_sha256") or "")[:8] or "--------"
            raw_score = row.get("relative_score", row.get("score"))
            score_val = float(raw_score) if isinstance(raw_score, (int, float)) else None
            if score_val is not None:
                delta_str = "" if prev_score is None else f" (Δ{score_val - prev_score:+.4g})"
                score_str = f"{score_val:.6g}{delta_str}"
                prev_score = score_val
            else:
                score_str = f"invalid({row.get('decision') or 'err'})"
            elapsed = (row.get("metrics") or {}).get("elapsed_s") if isinstance(row.get("metrics"), dict) else None
            eval_str = f"{float(elapsed):.1f}s" if isinstance(elapsed, (int, float)) else "?"
            size_bytes = row.get("code_bytes")
            size_str = f"{size_bytes / 1024:.1f}KB" if isinstance(size_bytes, (int, float)) and size_bytes > 0 else "?"
            added = row.get("diff_added")
            removed = row.get("diff_removed")
            diff_str = f" (+{added}/-{removed})" if isinstance(added, int) and isinstance(removed, int) else ""
            lines.append(f"it{it}: sha={sha} | score={score_str} | eval={eval_str} | {size_str}{diff_str}")
        return lines

    def _eval_timeout_seconds(self) -> float | None:
        cfg = getattr(self, "cfg", None)
        containers: list[Any] = []
        for section in ("task", "algorithm"):
            if cfg is None:
                continue
            try:
                value = cfg.get(section) if isinstance(cfg, dict) else getattr(cfg, section, None)
            except (AttributeError, KeyError):
                value = None
            if value is not None:
                containers.append(value)
        for container in containers:
            for key in ("eval_timeout_s", "evaluation_timeout_s", "timeout_s", "timeout", "candidate_timeout_s"):
                try:
                    raw = container.get(key) if isinstance(container, dict) else getattr(container, key, None)
                except (AttributeError, KeyError):
                    raw = None
                if isinstance(raw, (int, float)) and raw > 0:
                    return float(raw)
        for env_key in ("FRONTIER_EVAL_TIMEOUT_S", "EVAL_TIMEOUT_S"):
            raw_env = os.environ.get(env_key)
            if raw_env:
                try:
                    val = float(raw_env)
                    if val > 0:
                        return val
                except ValueError:
                    pass
        return None

    @staticmethod
    def _host_hardware_facts() -> dict[str, Any]:
        cpus: int | None = None
        try:
            if hasattr(os, "sched_getaffinity"):
                cpus = len(os.sched_getaffinity(0))
        except OSError:
            cpus = None
        if not cpus:
            cpus = os.cpu_count()
        ram_gb: float | None = None
        try:
            meminfo = Path("/proc/meminfo")
            if meminfo.is_file():
                for line in meminfo.read_text(encoding="utf-8", errors="ignore").splitlines():
                    if line.startswith("MemTotal:"):
                        kb = int(line.split()[1])
                        ram_gb = round(kb / (1024 * 1024), 1)
                        break
            elif hasattr(os, "sysconf"):
                pages = os.sysconf("SC_PHYS_PAGES")
                page_size = os.sysconf("SC_PAGE_SIZE")
                if isinstance(pages, int) and isinstance(page_size, int) and pages > 0 and page_size > 0:
                    ram_gb = round((pages * page_size) / (1024 ** 3), 1)
        except (OSError, ValueError):
            ram_gb = None
        return {
            **({"host_cpus": int(cpus)} if cpus else {}),
            **({"host_ram_gb": ram_gb} if ram_gb is not None else {}),
        }

    def _build_runtime_env(
        self, *, workspace: Path, target_name: str, task_files: Path, archive_dir: Path,
        state_file: Path, staged_files: list[str], tracker: Any,
        history_row: dict[str, Any] | None, iteration: int,
    ) -> dict[str, str]:
        status = tracker.status()
        best = status.get("best_score")
        eval_summary = self._compact_eval_summary(history_row)
        hw = self._host_hardware_facts()
        target_path = workspace / target_name
        target_sha = ""
        try:
            if target_path.is_file():
                target_sha = _sha256_text(target_path.read_text(encoding="utf-8", errors="replace"))[:12]
        except OSError:
            target_sha = ""
        ws_resolved = workspace.resolve()
        branches_dir = ws_resolved / "work"
        ledger_file = branches_dir / "experiment_ledger.jsonl"
        harness_tools_dir = ws_resolved / ".harness_tools"
        best_file_resolved = (archive_dir / ("best" + Path(target_name).suffix)).resolve()
        existing_py_path = [p for p in os.environ.get("PYTHONPATH", "").split(os.pathsep) if p]
        tools_str = str(harness_tools_dir)
        merged_py_path = [tools_str, *[p for p in existing_py_path if p != tools_str]]
        env: dict[str, str] = {
            "FRONTIER_WORKSPACE": str(ws_resolved),
            "FRONTIER_TARGET_FILE": str(target_path.resolve()),
            "FRONTIER_TARGET_SHA": target_sha,
            "FRONTIER_TASK_FILES_DIR": str(task_files.resolve()),
            "FRONTIER_ARCHIVE_DIR": str(archive_dir.resolve()),
            "FRONTIER_BEST_FILE": str(best_file_resolved),
            "FRONTIER_STATE_FILE": str(state_file.resolve()),
            "FRONTIER_STAGED_FILES": json.dumps(staged_files, ensure_ascii=False),
            "FRONTIER_ITERATION": str(iteration),
            "FRONTIER_NO_PROGRESS_STREAK": str(status.get("no_progress_streak", 0)),
            "FRONTIER_PLATEAU_ACTIVE": "true" if status.get("plateau_active") else "false",
            "FRONTIER_BEST_SCORE": "" if best is None else str(best),
            "FRONTIER_LAST_SCORE": "" if not eval_summary or eval_summary.get("relative_score", eval_summary.get("score")) is None
            else str(eval_summary.get("relative_score", eval_summary.get("score"))),
            "FRONTIER_LAST_VALID": "" if not eval_summary or eval_summary.get("valid") is None else str(bool(eval_summary.get("valid"))).lower(),
            "FRONTIER_LAST_DECISION": "" if not eval_summary or not eval_summary.get("decision") else str(eval_summary.get("decision")),
            "FRONTIER_LAST_EVAL_JSON": json.dumps(eval_summary or {}, ensure_ascii=False, default=str)[:4000],
            "HARNESS_WORKSPACE": str(ws_resolved),
            "HARNESS_STATE_FILE": str(state_file.resolve()),
            "HARNESS_LEDGER_FILE": str(ledger_file),
            "HARNESS_BRANCHES_DIR": str(branches_dir),
            "HARNESS_BEST_FILE": str(best_file_resolved),
            "HARNESS_ITERATION": str(iteration),
            "PYTHONPATH": os.pathsep.join(merged_py_path),
        }
        if "host_cpus" in hw:
            env["FRONTIER_HOST_CPUS"] = str(hw["host_cpus"])
        if "host_ram_gb" in hw:
            env["FRONTIER_HOST_RAM_GB"] = str(hw["host_ram_gb"])
        eval_timeout = self._eval_timeout_seconds()
        if eval_timeout is not None:
            env["FRONTIER_EVAL_TIMEOUT_S"] = str(eval_timeout)
        host_root = os.environ.get("FRONTIER_ENGINEERING_ROOT")
        if host_root:
            env["FRONTIER_ENGINEERING_ROOT"] = host_root
        return env

    @staticmethod
    def _trajectory_rows(history_rows: list[dict[str, Any]] | None) -> list[dict[str, Any]]:
        """Compact per-iteration trajectory rows for the strategy-l4-l5 review brief."""
        rows: list[dict[str, Any]] = []
        best: float | None = None
        for row in history_rows or []:
            if not isinstance(row, dict) or row.get("kind") == "adapt_review" or row.get("iteration") is None:
                continue
            sha = str(row.get("sha256") or "")
            score = row.get("relative_score", row.get("score"))
            if not isinstance(score, (int, float)) or isinstance(score, bool):
                score = None
            delta: float | None = None
            if row.get("valid") and score is not None:
                delta = None if best is None else round(float(score) - best, 6)
                if best is None or float(score) > best:
                    best = float(score)
            metrics = row.get("metrics") if isinstance(row.get("metrics"), dict) else {}
            eval_s = metrics.get("elapsed_s")
            rows.append({
                "iter": row.get("iteration"),
                "parent": row.get("parent"),
                "sha8": sha[:8],
                "valid": bool(row.get("valid")),
                "score": score,
                "delta_best": delta,
                "eval_s": round(float(eval_s), 2) if isinstance(eval_s, (int, float)) else None,
                "code_bytes": row.get("code_bytes"),
                "diff_added": row.get("diff_added"),
                "diff_removed": row.get("diff_removed"),
                "hypothesis": row.get("hypothesis") or None,
                "decision": row.get("decision"),
            })
        return rows

    @staticmethod
    def _pareto_anchors(history_rows: list[dict[str, Any]] | None) -> list[dict[str, Any]]:
        """Up to three anchors: best score, fastest high score, smallest high score."""
        valid: list[dict[str, Any]] = []
        for row in history_rows or []:
            if not isinstance(row, dict) or row.get("kind") == "adapt_review":
                continue
            score = row.get("relative_score", row.get("score"))
            if row.get("valid") is not True or not isinstance(score, (int, float)) or isinstance(score, bool):
                continue
            metrics = row.get("metrics") if isinstance(row.get("metrics"), dict) else {}
            eval_s = metrics.get("elapsed_s")
            valid.append({"iter": row.get("iteration"), "sha": str(row.get("sha256") or "")[:8],
                          "score": float(score),
                          "eval_s": float(eval_s) if isinstance(eval_s, (int, float)) else None,
                          "code_kb": round(float(row.get("code_bytes") or 0) / 1024.0, 1)
                          if isinstance(row.get("code_bytes"), (int, float)) else None})
        if not valid:
            return []
        anchors: list[dict[str, Any]] = []

        def add(anchor: dict[str, Any], label: str) -> None:
            if any(a["iter"] == anchor["iter"] for a in anchors):
                return
            anchors.append({**anchor, "label": label})

        best = max(valid, key=lambda item: (item["score"], -(item["eval_s"] or 10**9)))
        add(best, "best_score")
        if best["eval_s"] is not None:
            fast = [item for item in valid if item["eval_s"] is not None
                    and item["eval_s"] <= 0.6 * best["eval_s"]]
            if fast:
                add(max(fast, key=lambda item: (item["score"], -(item["eval_s"] or 0))), "fast_high_score")
        if best["code_kb"] is not None:
            compact = [item for item in valid if item["code_kb"] is not None
                       and item["code_kb"] <= 0.85 * best["code_kb"]]
            if compact:
                add(max(compact, key=lambda item: (item["score"], -(item["code_kb"] or 0))), "compact_high_score")
        return anchors

    @staticmethod
    def _branches_explored(rows: list[dict[str, Any]]) -> int:
        parents = {str(row.get("parent")) for row in rows if row.get("parent") not in (None, "")}
        return len(parents)

    @staticmethod
    def _workspace_differs_from_best(target_path: Path, best_path: Path) -> bool:
        try:
            if not target_path.is_file() or not best_path.is_file():
                return False
            return _sha256_text(target_path.read_text(encoding="utf-8", errors="replace")) != \
                _sha256_text(best_path.read_text(encoding="utf-8", errors="replace"))
        except OSError:
            return False

    def _write_state_snapshot(
        self, state_file: Path, *, workspace: Path, target_name: str, archive_dir: Path,
        staged_files: list[str], tracker: Any, parent: dict[str, Any],
        history_row: dict[str, Any] | None, history_rows: list[dict[str, Any]] | None,
        iteration: int, iterations: int,
        remaining_model_calls: int | None = None,
        remaining_wall_s: float | None = None,
    ) -> None:
        status = tracker.status()
        eval_rows = [row for row in (history_rows or []) if isinstance(row, dict) and row.get("kind") != "adapt_review"]
        latest_eval = eval_rows[-1] if eval_rows else history_row
        hw = self._host_hardware_facts()
        target_path = workspace / target_name
        target_sha = ""
        try:
            if target_path.is_file():
                target_sha = _sha256_text(target_path.read_text(encoding="utf-8", errors="replace"))[:12]
        except OSError:
            target_sha = ""
        eval_timeout = self._eval_timeout_seconds()
    @staticmethod
    def _workspace_branch_and_draft_summary(
        workspace: Path, archive_dir: Path,
    ) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
        """Compact summary of resumable ./work branches and ./.archive/last_draft_iter* backups."""
        branches: list[dict[str, Any]] = []
        work_dir = workspace / "work"
        code_suffixes = {".py", ".js", ".ts", ".mjs", ".sh", ".ps1", ".c", ".cc", ".cpp", ".h", ".rs", ".go", ".cu", ".json"}
        if work_dir.is_dir():
            candidates: list[tuple[float, Path]] = []
            for root, dirs, files in os.walk(work_dir):
                dirs[:] = [d for d in dirs if d not in ("__pycache__", ".git", "node_modules") and not d.startswith(".")]
                root_path = Path(root)
                if len(root_path.relative_to(work_dir).parts) >= 2:
                    dirs[:] = []
                for fname in files:
                    if fname.startswith(".") or fname == "experiment_ledger.jsonl":
                        continue
                    fpath = root_path / fname
                    if fpath.suffix.lower() not in code_suffixes:
                        continue
                    try:
                        candidates.append((fpath.stat().st_mtime, fpath))
                    except OSError:
                        continue
            candidates.sort(key=lambda pair: -pair[0])
            for _mtime, fpath in candidates[:12]:
                try:
                    data = fpath.read_bytes()
                    branches.append({
                        "path": fpath.relative_to(workspace).as_posix(),
                        "sha12": hashlib.sha256(data).hexdigest()[:12],
                        "bytes": len(data),
                    })
                except OSError:
                    continue
        drafts: list[dict[str, Any]] = []
        if archive_dir.is_dir():
            draft_files: list[tuple[float, Path]] = []
            for fpath in archive_dir.glob("last_draft_iter*"):
                if fpath.is_file():
                    try:
                        draft_files.append((fpath.stat().st_mtime, fpath))
                    except OSError:
                        continue
            draft_files.sort(key=lambda pair: -pair[0])
            for _mtime, fpath in draft_files[:5]:
                try:
                    data = fpath.read_bytes()
                    drafts.append({
                        "path": f"./.archive/{fpath.name}",
                        "sha12": hashlib.sha256(data).hexdigest()[:12],
                        "bytes": len(data),
                    })
                except OSError:
                    continue
        return branches, drafts

    @staticmethod
    def _artifact_digest(path: Path) -> dict[str, Any]:
        """Pure structural AST digest of the target file (no domain interpretation)."""
        if not path.is_file():
            return {"path": path.name, "missing": True}
        try:
            raw = path.read_bytes()
        except OSError:
            return {"path": path.name, "missing": True}
        sha12 = hashlib.sha256(raw).hexdigest()[:12]
        text = raw[:256 * 1024].decode("utf-8", errors="replace")
        lines = text.count("\n") + (1 if text and not text.endswith("\n") else 0)
        base: dict[str, Any] = {
            "path": path.name,
            "lines": lines,
            "bytes": len(raw),
            "sha12": sha12,
        }
        if path.suffix.lower() != ".py":
            return base
        try:
            tree = ast.parse(text)
        except SyntaxError as err:
            base["parse_error"] = f"{err.msg} (line {err.lineno})"[:160]
            return base
        imports: list[str] = []
        constants: list[str] = []
        symbols: list[str] = []
        for node in tree.body:
            if isinstance(node, ast.Import):
                for alias in node.names:
                    if alias.name not in imports and len(imports) < 16:
                        imports.append(alias.name)
            elif isinstance(node, ast.ImportFrom):
                mod = node.module or ""
                if mod and mod not in imports and len(imports) < 16:
                    imports.append(mod)
            elif isinstance(node, ast.Assign):
                for tgt in node.targets:
                    if isinstance(tgt, ast.Name) and tgt.id.isupper() and len(constants) < 12:
                        if tgt.id not in constants:
                            constants.append(tgt.id)
            elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                if len(symbols) < 24:
                    args = [a.arg for a in node.args.args[:6]]
                    symbols.append(f"def {node.name}({', '.join(args)})")
            elif isinstance(node, ast.ClassDef):
                if len(symbols) < 24:
                    methods = [
                        n.name for n in node.body
                        if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef))
                    ][:6]
                    suffix = f" [{', '.join(methods)}]" if methods else ""
                    symbols.append(f"class {node.name}{suffix}")
        base["imports"] = imports
        if constants:
            base["constants"] = constants
        base["symbols"] = symbols
        return base

    @staticmethod
    def _workspace_inventory(workspace: Path, task_files: Path, archive_dir: Path) -> dict[str, Any]:
        """Compact factual count/listing of workspace files (no content dump)."""
        top_files: list[str] = []
        scripts: list[str] = []
        if workspace.is_dir():
            for entry in sorted(workspace.iterdir(), key=lambda p: p.name):
                if entry.name.startswith(".") or not entry.is_file():
                    continue
                if len(top_files) < 16:
                    top_files.append(entry.name)
                if entry.suffix.lower() in (".py", ".sh", ".ps1", ".js", ".ts") and len(scripts) < 12:
                    scripts.append(entry.name)
        work_branches = 0
        work_dir = workspace / "work"
        if work_dir.is_dir():
            for fpath in work_dir.rglob("*"):
                if fpath.is_file() and fpath.name != "experiment_ledger.jsonl" and not fpath.name.startswith("."):
                    if "__pycache__" not in fpath.parts:
                        work_branches += 1
        task_count = sum(1 for p in task_files.rglob("*") if p.is_file()) if task_files.is_dir() else 0
        archive_count = sum(1 for p in archive_dir.rglob("*") if p.is_file()) if archive_dir.is_dir() else 0
        return {
            "top_files": top_files,
            "scripts": scripts,
            "work_branches": work_branches,
            "task_files": task_count,
            "archive_files": archive_count,
        }

    @staticmethod
    def _run_health_summary(tracker: Any, history_rows: list[dict[str, Any]] | None) -> dict[str, Any]:
        """Objective run-health counters derived from tracker and history rows."""
        rows = [r for r in (history_rows or []) if isinstance(r, dict)]
        eval_rows = [r for r in rows if r.get("kind") != "adapt_review"]
        adapt_rows = [r for r in rows if r.get("kind") == "adapt_review"]
        valid_evals = sum(1 for r in eval_rows if r.get("valid") is True)
        no_subs = sum(1 for r in eval_rows if r.get("decision") == "no_submission")
        duplicates = sum(1 for r in eval_rows if r.get("decision") == "duplicate_submission")
        invalid_evals = sum(
            1 for r in eval_rows
            if r.get("valid") is False and r.get("decision") not in ("no_submission", "duplicate_submission")
        )
        incomplete_reviews = sum(1 for r in adapt_rows if r.get("decision") == "incomplete")
        incomplete_with_mut = sum(
            1 for r in adapt_rows
            if r.get("decision") == "incomplete" and bool(r.get("incomplete_with_mutations"))
        )
        run_meta = getattr(tracker, "run_meta", {}) or {}
        return {
            "total_evals": len(eval_rows),
            "valid_evals": valid_evals,
            "invalid_evals": invalid_evals,
            "duplicates": duplicates,
            "no_submissions": no_subs,
            "adapt_reviews": len(adapt_rows),
            "incomplete_reviews": incomplete_reviews,
            "incomplete_with_mutations": incomplete_with_mut,
            "plateau_switches": int(getattr(tracker, "plateau_switches", 0) or 0),
            "orphan_processes_cleaned": int(run_meta.get("orphan_processes_cleaned", 0) or 0),
            "pi_restarts": int(run_meta.get("pi_restarts", 0) or 0),
        }

    def _write_state_snapshot(
        self, state_file: Path, *, workspace: Path, target_name: str, archive_dir: Path,
        staged_files: list[str], tracker: Any, parent: dict[str, Any],
        history_row: dict[str, Any] | None, history_rows: list[dict[str, Any]] | None,
        iteration: int, iterations: int,
        remaining_model_calls: int | None = None,
        remaining_wall_s: float | None = None,
        last_overwritten_draft: str | None = None,
    ) -> None:
        status = tracker.status()
        eval_rows = [row for row in (history_rows or []) if isinstance(row, dict) and row.get("kind") != "adapt_review"]
        latest_eval = eval_rows[-1] if eval_rows else history_row
        hw = self._host_hardware_facts()
        target_path = workspace / target_name
        target_sha = ""
        try:
            if target_path.is_file():
                target_sha = _sha256_text(target_path.read_text(encoding="utf-8", errors="replace"))[:12]
        except OSError:
            target_sha = ""
        eval_timeout = self._eval_timeout_seconds()
        workspace_branches, draft_backups = self._workspace_branch_and_draft_summary(workspace, archive_dir)
        snapshot = {
            "iteration": iteration,
            "iterations": iterations,
            "workspace": str(workspace.resolve()),
            "target_file": str(target_path.resolve()),
            "target_sha": target_sha,
            "best_file": str((archive_dir / ("best" + Path(target_name).suffix)).resolve()),
            "staged_files": staged_files,
            "frontier_engineering_root": os.environ.get("FRONTIER_ENGINEERING_ROOT") or None,
            **hw,
            **({"eval_timeout_s": eval_timeout} if eval_timeout is not None else {}),
            "best_score": status.get("best_score"),
            "no_progress_streak": status.get("no_progress_streak", 0),
            "plateau_switch_after": status.get("plateau_switch_after", 0),
            "plateau_active": bool(status.get("plateau_active", False)),
            "plateau_switches": status.get("plateau_switches", 0),
            "keep_draft_no_improve_streak": status.get("keep_draft_no_improve_streak", 0),
            **({"plateau_keep_draft_released": True}
               if isinstance(parent, dict) and parent.get("plateau_keep_draft_released") else {}),
            **({"plateau_suppressed_by": parent["plateau_suppressed_by"]}
               if isinstance(parent, dict) and parent.get("plateau_suppressed_by") else {}),
            "evaluated": status.get("evaluated", 0),
            "parent": parent,
            "last_eval": self._compact_eval_summary(latest_eval),
            "ledger_lines": self._format_official_ledger(eval_rows, limit=8),
            "history_tail": [self._compact_eval_summary(row) for row in eval_rows[-8:]],
            "remaining_units": max(0, int(iterations) - int(iteration)),
            **({"remaining_model_calls": max(0, int(remaining_model_calls))} if remaining_model_calls is not None else {}),
            **({"remaining_wall_s": max(0, int(remaining_wall_s))} if remaining_wall_s is not None else {}),
            "workspace_branches": workspace_branches,
            "draft_backups": draft_backups,
            **({"last_overwritten_draft": last_overwritten_draft} if last_overwritten_draft else {}),
            "artifact_digest": self._artifact_digest(target_path),
            "workspace_inventory": self._workspace_inventory(workspace, workspace / "task_files", archive_dir),
            "run_health": self._run_health_summary(tracker, history_rows),
            "official_eval_budget": {
                k: v for k, v in {
                    "eval_timeout_s": eval_timeout,
                    "last_official_eval_s": (
                        (self._compact_eval_summary(latest_eval) or {}).get("metrics", {}).get("elapsed_s")
                        if isinstance((self._compact_eval_summary(latest_eval) or {}).get("metrics"), dict) else None
                    ),
                    "remaining_wall_s": max(0, int(remaining_wall_s)) if remaining_wall_s is not None else None,
                    "remaining_units": max(0, int(iterations) - int(iteration)),
                    "remaining_model_calls": max(0, int(remaining_model_calls)) if remaining_model_calls is not None else None,
                    "host_cpus": hw.get("host_cpus"),
                    "host_ram_gb": hw.get("host_ram_gb"),
                }.items() if v is not None
            },
        }
        rows = self._trajectory_rows(history_rows)
        snapshot["trajectory_rows"] = rows
        snapshot["pareto_anchors"] = self._pareto_anchors(history_rows)
        snapshot["branches_explored"] = self._branches_explored(rows)
        snapshot["workspace_draft_differs_from_best"] = self._workspace_differs_from_best(
            workspace / target_name, archive_dir / ("best" + Path(target_name).suffix))
        snapshot["candidate_ids"] = sorted({str(entry.get("sha256")) for entry in (history_rows or [])
                                            if entry and entry.get("sha256") and entry.get("kind") != "adapt_review"})[:32]
        try:
            if state_file.exists():
                os.chmod(state_file, 0o644)
        except OSError:
            pass
        state_file.write_text(json.dumps(snapshot, ensure_ascii=False, indent=2, default=str), encoding="utf-8")
        try:
            os.chmod(state_file, 0o444)
        except OSError:
            pass

    def _prompt_text(self, task_text: str, target_name: str, tracker: Any, parent: dict[str, Any],
                     history_row: dict[str, Any] | None, iteration: int, iterations: int,
                     *, staged_files: list[str] | None = None,
                     frontier_root: str | None = None,
                     codemode_active: bool = False,
                     history_rows: list[dict[str, Any]] | None = None,
                     last_overwritten_draft: str | None = None) -> str:
        status = tracker.status()
        best = status.get("best_score")
        last_score = (history_row or {}).get("relative_score", (history_row or {}).get("score"))
        hw = self._host_hardware_facts()
        eval_timeout = self._eval_timeout_seconds()
        facts = [
            f"iteration={iteration}/{iterations}",
            f"target_file={target_name}",
            f"parent={parent.get('candidate') or parent.get('parent') or 'initial'} "
            f"(requested={parent.get('requested', 'best')}, applied={parent.get('applied', 'best')})",
            f"best_relative_score={best if best is not None else 'none'}",
            f"last_relative_score={last_score if last_score is not None else 'none'}",
            f"no_progress_streak={status.get('no_progress_streak', 0)}",
            f"evaluated={status.get('evaluated', 0)}",
        ]
        if status.get("plateau_active"):
            facts.append("plateau_active=true")
            if isinstance(parent, dict) and parent.get("plateau_suppressed_by"):
                facts.append(f"plateau_suppressed_by={parent['plateau_suppressed_by']}")
        if isinstance(parent, dict) and parent.get("plateau_keep_draft_released"):
            facts.append("plateau_keep_draft_released=true")
        if "host_cpus" in hw:
            facts.append(f"host_cpus={hw['host_cpus']}")
        if "host_ram_gb" in hw:
            facts.append(f"host_ram_gb={hw['host_ram_gb']}")
        if eval_timeout is not None:
            facts.append(f"eval_timeout_s={eval_timeout:g}")
        staged = list(staged_files or [])
        staged_desc = ", ".join(staged) if staged else "(none)"
        has_root = bool(frontier_root if frontier_root is not None else os.environ.get("FRONTIER_ENGINEERING_ROOT"))
        access_line = (
            "Host root: os.environ['FRONTIER_ENGINEERING_ROOT']."
            if has_root else
            "Only workspace and ./task_files/ are accessible."
        )
        batch_hint = (
            "Use `codemode` to batch tool calls, then call `submit_candidate` separately."
            if codemode_active else
            "Batch related checks/benchmarks in one script."
        )
        eval_summary = self._compact_eval_summary(history_row)
        ledger_lines = self._format_official_ledger(history_rows, limit=3)
        parts = [
            QUERY_MARKER,
            task_text.strip(),
            "Facts: " + " | ".join(facts),
        ]
        if last_overwritten_draft:
            parts.append(f"Previous draft preserved at {last_overwritten_draft}.")
        if ledger_lines:
            parts.append("Recent official ledger:\n" + "\n".join(ledger_lines))
        if eval_summary is not None:
            compact_prev: dict[str, Any] = {
                k: eval_summary[k]
                for k in ("iteration", "valid", "decision", "score", "relative_score")
                if k in eval_summary and eval_summary[k] is not None
            }
            metrics = eval_summary.get("metrics") if isinstance(eval_summary.get("metrics"), dict) else {}
            if "elapsed_s" in metrics and metrics["elapsed_s"] is not None:
                compact_prev["elapsed_s"] = metrics["elapsed_s"]
            diag = str(eval_summary.get("validation_diagnostic") or "").strip()
            if diag:
                compact_prev["diagnostic"] = diag[:200]
            parts.append("Previous official evaluation: " + json.dumps(compact_prev, ensure_ascii=False, default=str)[:480])
        parts.append(
            f"Target: {target_name} | ./task_files/: {staged_desc} | Best: ./.archive/best{Path(target_name).suffix}. {access_line}\n"
            "CodeAct state: `import harness_ctx as ctx` (`ctx.state()`, `ctx.log_experiment(...)`, `ctx.branches()`, `ctx.plateau_view()`). "
            "Env: FRONTIER_TARGET_FILE, FRONTIER_STATE_FILE (`json.load` for full history/metrics). "
            "Keep multi-step rewrites in `./work/<branch>.py` so failed attempts survive parent switches. "
            f"{batch_hint} call submit_candidate once before budget runs out."
        )
        return "\n\n".join(parts)

    # -- config consumed by pi_extension.ts ---------------------------------
    def _write_config(self, config_path: Path, *, state_dir: Path, workspace: Path, task_files: Path,
                      archive_dir: Path, harness_tools: Path, output: Path, target_name: str,
                      task_text: str, tracker: Any, parent: dict[str, Any],
                      history_row: dict[str, Any] | None, options: dict[str, Any],
                      history_rows: list[dict[str, Any]] | None = None,
                      iteration: int = 0, iterations: int = 1,
                      staged_files: list[str] | None = None,
                      codemode_active: bool | None = None,
                      remaining_model_calls: int | None = None,
                      remaining_wall_s: float | None = None,
                      last_overwritten_draft: str | None = None) -> dict[str, str]:
        status = tracker.status()
        feedback = dict(tracker.best_metrics or {})
        if history_row:
            for key in ("relative_score", "score", "valid", "validation_diagnostic", "sha256", "decision"):
                if key in history_row:
                    feedback[key] = history_row[key]
        arm = str(options["evolution_arm"])
        if arm not in EVOLUTION_ARMS:
            raise ValueError(f"unknown evolution_arm: {arm}")
        raw_carriers = self.cfg.algorithm.get("allowed_carriers")
        allowed_carriers = list(raw_carriers) if isinstance(raw_carriers, list) else None
        staged = list(staged_files) if staged_files is not None else self._list_staged_files(task_files)
        state_file = workspace / ".frontier_state.json"
        self._write_state_snapshot(
            state_file, workspace=workspace, target_name=target_name, archive_dir=archive_dir,
            staged_files=staged, tracker=tracker, parent=parent, history_row=history_row,
            history_rows=history_rows, iteration=iteration, iterations=iterations,
            remaining_model_calls=remaining_model_calls, remaining_wall_s=remaining_wall_s,
            last_overwritten_draft=last_overwritten_draft,
        )
        runtime_env = self._build_runtime_env(
            workspace=workspace, target_name=target_name, task_files=task_files,
            archive_dir=archive_dir, state_file=state_file, staged_files=staged,
            tracker=tracker, history_row=history_row, iteration=iteration,
        )
        configured_wall = self.cfg.algorithm.get("max_wall_seconds", DEFAULTS["max_wall_seconds"])
        max_wall_s = float(configured_wall) if configured_wall is not None and math.isfinite(float(configured_wall)) else None
        max_model_calls_cfg = int(self.cfg.algorithm.get("max_model_calls") or 500)
        raw_bash_timeout = options.get("bash_timeout_seconds")
        bash_timeout_s = float(raw_bash_timeout) if isinstance(raw_bash_timeout, (int, float)) and not isinstance(raw_bash_timeout, bool) and raw_bash_timeout > 0 else None
        raw_max_bash_timeout = options.get("max_bash_timeout_seconds")
        max_bash_timeout_s = float(raw_max_bash_timeout) if isinstance(raw_max_bash_timeout, (int, float)) and not isinstance(raw_max_bash_timeout, bool) and raw_max_bash_timeout > 0 else None
        payload = {
            "root": str(state_dir),
            "workspace_root": str(workspace),
            "task_files": str(task_files),
            "archive": str(archive_dir),
            "harness_tools": str(harness_tools),
            "state_file": str(state_file),
            "runtime_env": runtime_env,
            "output_dir": str(output),
            "target_name": target_name,
            "task_prompt": task_text[:4000],
            "candidate_ids": sorted({str(entry.get("sha256")) for entry in (history_rows or [])
                                      if entry and entry.get("sha256")})[:32],
            "max_turns_per_iteration": int(options["max_turns_per_iteration"]),
            "max_wall_seconds": max_wall_s,
            "max_model_calls": max_model_calls_cfg,
            "bash_timeout_seconds": bash_timeout_s,
            "max_bash_timeout_seconds": max_bash_timeout_s,
            "remaining_wall_s": float(remaining_wall_s) if remaining_wall_s is not None and math.isfinite(remaining_wall_s) else None,
            "remaining_model_calls": int(remaining_model_calls) if remaining_model_calls is not None else None,
            "evolution_arm": arm,
            "allowed_evolution_layers": EVOLUTION_ARMS[arm],
            **({"allowed_carriers": allowed_carriers} if allowed_carriers is not None else {}),
            "seed_method_skill": bool(self.cfg.algorithm.get("seed_method_skill", True)),
            "reasoning_projection": bool(self.cfg.algorithm.get("reasoning_projection", False)),
            "enforce_usage_for_revise": str(self.cfg.algorithm.get("enforce_usage_for_revise", "off")),
            "allow_agent_stop": bool(options["allow_agent_stop"]),
            "no_progress_stop_rounds": int(options["no_progress_stop_rounds"]),
            "evaluated_hashes": dict(tracker.evaluated_artifact_hashes()),
            "retested_hashes": list(tracker.retest_budget_summary().get("retested_artifact_hashes", [])),
            "llm_api_base": str(getattr(getattr(self, "cfg", None), "llm", None).api_base if getattr(self, "cfg", None) is not None and getattr(getattr(self, "cfg", None), "llm", None) is not None else "http://127.0.0.1:0"),
            "llm_api_key": "local-proxy",
            "llm_model": str(getattr(getattr(self, "cfg", None), "llm", None).model if getattr(self, "cfg", None) is not None and getattr(getattr(self, "cfg", None), "llm", None) is not None else "mock-model"),
            "export_tools_dir": str(harness_tools),
            "advisory_trials": bool(options["advisory_trials"]),
            "trial_window": int(options["trial_window"]),
            "enable_python_tool": bool(options["enable_python_tool"]),
            "enable_codemode": bool(options["enable_codemode"]) if codemode_active is None else bool(codemode_active),
            "enable_consult": True,
            "public_metrics": dict(tracker.best_metrics or {}),
            "evaluated_history": "",
            "feedback": feedback,
            "latest_failure": {"diagnostic": str(feedback.get("validation_diagnostic", "")),
                               "parent": parent.get("parent") if isinstance(parent, dict) else None,
                               "no_progress_streak": status.get("no_progress_streak", 0)},
        }
        config_path.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
        return runtime_env

    # -- evaluation ---------------------------------------------------------
    @staticmethod
    def _extract_evaluation_diagnostic(raw: Any, metrics: dict[str, Any], valid: bool) -> str:
        clean = lambda s: "".join(ch for ch in s if ord(ch) >= 32 or ch in "\n\t")
        metric_diag = metrics.get("validation_diagnostic") or metrics.get("diagnostic")
        if isinstance(metric_diag, str) and metric_diag.strip():
            return clean(metric_diag.strip())[:3000]
        artifacts = getattr(raw, "artifacts", None)
        if isinstance(artifacts, dict):
            primary = str(
                artifacts.get("error_message")
                or artifacts.get("failure_summary")
                or artifacts.get("error")
                or ""
            ).strip()[:600]
            detail = ""
            for key in ("user_artifact::validate_detail", "validate_detail", "traceback", "stderr", "baseline_stderr"):
                val = artifacts.get(key)
                if isinstance(val, str) and val.strip():
                    detail = val.strip()
                    break
            if not detail and not valid:
                for key in ("stdout", "baseline_stdout"):
                    val = artifacts.get(key)
                    if isinstance(val, str) and val.strip():
                        detail = val.strip()[-1500:]
                        break
            combined = f"{primary}\n{detail}".strip() if (primary and detail) else (primary or detail)
            if combined:
                return clean(combined)[:3000]
        if not valid:
            parts: list[str] = []
            for key in ("baseline_failures", "benchmark_returncode", "timeout", "runtime_s", "timeout_budget_s"):
                val = metrics.get(key)
                if isinstance(val, (int, float)) and not isinstance(val, bool) and math.isfinite(val):
                    rendered = str(int(val)) if float(val).is_integer() else f"{float(val):.2f}"
                    parts.append(f"{key}={rendered}")
            if parts:
                return f"invalid ({', '.join(parts)})"
        return ""

    def _evaluate(self, task: Task, candidate: Path) -> dict[str, Any]:
        started = time.monotonic()
        try:
            raw = task.evaluate_program(candidate)
            metrics = _metrics(raw)
        except Exception as error:  # noqa: BLE001 - an evaluator failure is an infra fault
            return {"valid": False, "score": None, "baseline": None,
                    "evaluation_source": "infra_fault", "outcome": "infra_fault",
                    "diagnostic": f"evaluator error: {error}", "metrics": {"elapsed_s": time.monotonic() - started}}
        elapsed = time.monotonic() - started
        score = metrics.get("combined_score", metrics.get("score", metrics.get("relative_score")))
        valid = bool(metrics.get("valid", score is not None)) and score is not None
        diagnostic = self._extract_evaluation_diagnostic(raw, metrics, valid)
        return {"valid": valid,
                "score": score, "baseline": metrics.get("baseline_score", metrics.get("baseline")),
                "evaluation_source": "frontier_evaluator",
                "outcome": None if valid else "evaluator",
                "decision": "evaluated" if valid else "invalid_candidate",
                "diagnostic": diagnostic,
                "metrics": {**metrics, "elapsed_s": elapsed},
                "noise": bool(metrics.get("noise", False)), "saturation": bool(metrics.get("saturation", False))}

    def _receipt_for(self, entry: dict[str, Any], sha256: str, iteration: int | None = None,
                     *, no_progress_streak: int | None = None) -> dict[str, Any]:
        valid = bool(entry.get("valid"))
        decision = str(entry.get("decision") or "")
        improved = bool(entry.get("improved")) or decision in ("accepted", "confirmed")
        score = entry.get("relative_score", entry.get("score"))
        diagnostic = str(entry.get("validation_diagnostic") or entry.get("diagnostic") or "")[:1500]
        if valid and score is not None:
            summary = f"valid candidate: relative_score={score} ({decision or 'evaluated'})"
            if diagnostic:
                summary += f"; diagnostic={diagnostic[:300]}"
        elif valid:
            summary = f"valid candidate without a numeric score ({decision or 'evaluated'})"
        else:
            summary = f"invalid candidate ({decision or 'validation'}): {diagnostic[:300] or 'no diagnostic'}"
        elapsed = float(((entry.get("metrics") or {}).get("elapsed_s")) or 0.0)
        # The iteration travels at the top level so the Pi adapter can correlate
        # this receipt with the input of the same unit (unitId = iteration).
        receipt: dict[str, Any] = {"status": "executed" if valid else "rejected", "score": score,
                "improved": bool(improved and valid), "valid": valid, "decision": decision,
                "sha256": sha256, "summary": summary, "diagnostic": diagnostic,
                "elapsed_ms": round(elapsed * 1000.0, 1), "metrics": dict(entry.get("metrics") or {}),
                "episode_complete": True, "run_complete": False, "final": False}
        if no_progress_streak is not None:
            receipt["no_progress_streak"] = int(no_progress_streak)
        if iteration is not None:
            receipt["iteration"] = iteration
        for extra_key in ("code_bytes", "diff_added", "diff_removed"):
            if entry.get(extra_key) is not None:
                receipt[extra_key] = entry[extra_key]
        return receipt

    # -- wiring helpers -----------------------------------------------------
    def _ensure_relative_package(self) -> None:
        """Register this module package for ``from .x import ...`` under a
        top-level entrypoint, where ``__package__`` is empty."""
        import sys
        module = sys.modules.get(__name__)
        pkg = getattr(module, "__package__", "") or ""
        if pkg:
            return
        pkg = getattr(module, "_HARNESS_PACKAGE", "frontier_engineering")
        if module is not None:
            try:
                module.__package__ = pkg
            except Exception:  # noqa: BLE001 - synthetic stubs may reject assignment
                pass

    # -- main loop ----------------------------------------------------------
    def _run_sync(self, task: Task) -> None:
        self._ensure_relative_package()
        from .eval_state import (FrontierEvalTracker, StreamingBudgetProxy, backup_workspace_draft,
                                 extract_task_bundle, mirror_archive, stage_workspace,
                                 sync_parent_to_workspace, write_best_anchor)
        from .pi_launcher import (_configured_thinking, build_isolated_command, cleanup_descendant_processes,
                                  pi_base_command, resolve_pi_cli)

        output = Path(self.output_dir)
        output.mkdir(parents=True, exist_ok=True)
        state_dir = self._state_dir()
        candidates_dir = output / "candidates"
        workspace = output / "workspace"
        task_files = workspace / "task_files"
        archive_dir = workspace / ".archive"
        harness_tools = workspace / ".harness_tools"
        agent_dir = state_dir / ".pi-agent"
        for directory in (candidates_dir, state_dir / "components", task_files, archive_dir, harness_tools, agent_dir, workspace / "work"):
            directory.mkdir(parents=True, exist_ok=True)
        config_path = state_dir / "frontier-pi-config.json"
        for stale in (config_path, state_dir / "public-events.jsonl", state_dir / "adapt-ack.json"):
            if stale.exists():
                stale.unlink()

        initial = Path(task.initial_program_path()).resolve()
        target_name = initial.name
        workspace_target = workspace / target_name
        if not workspace_target.exists():
            workspace_target.write_text(initial.read_text(encoding="utf-8"), encoding="utf-8")
        task_text = ""
        try:
            bundle = extract_task_bundle(self.cfg, Path(self.repo_root), workspace_target_name=target_name)
            stage_workspace(bundle, workspace, target_name=target_name)
            task_text = bundle.task_doc_bytes.decode("utf-8", "replace")
            if getattr(bundle, "constraints_text", ""):
                task_text += "\n\n" + bundle.constraints_text
        except Exception as error:  # noqa: BLE001 - retain the initial-program fallback
            task_text = "Public task bundle could not be staged for this run. Use the initial program and the files available in the workspace."
            print(f"Frontier public task staging failed ({type(error).__name__}): {error}", file=sys.stderr)
        initial_copy = candidates_dir / f"candidate_{0:03d}{initial.suffix}"
        initial_copy.write_text(workspace_target.read_text(encoding="utf-8"), encoding="utf-8")

        options = {key: self._option(key) for key in DEFAULTS}
        iterations = max(1, int(self.cfg.algorithm.get("iterations") or 3))
        configured_wall = self.cfg.algorithm.get("max_wall_seconds", DEFAULTS["max_wall_seconds"])
        wall_limit = math.inf if configured_wall is None else float(configured_wall)
        call_limit = int(self.cfg.algorithm.get("max_model_calls") or 500)
        model = str(self.cfg.llm.model)
        selection = "best"

        tracker = FrontierEvalTracker(
            output, repo_root=Path(self.repo_root), target_score=self.cfg.algorithm.get("target_score"),
            paired_evaluation=bool(self.cfg.algorithm.get("paired_evaluation", True)),
            best_confirmation_evaluations=int(options["best_confirmation_evaluations"]),
            max_artifact_retests=int(options["max_artifact_retests"]),
            max_retests_per_artifact=int(options["max_retests_per_artifact"]),
            max_consecutive_duplicates=int(options["max_consecutive_duplicates"]),
            plateau_switch_after=int(options["plateau_switch_after"]),
            max_keep_draft_without_improvement=int(options["max_keep_draft_without_improvement"]),
            no_progress_stop_rounds=int(options["no_progress_stop_rounds"]),
            initial_artifact=initial_copy, model=model,
            evolution_arm=str(options["evolution_arm"]), iterations=iterations,
            run_meta={"frontier_pi": True, "max_turns_per_iteration": int(options["max_turns_per_iteration"]),
                      "enable_python_tool": bool(options["enable_python_tool"]),
                      "enable_codemode": bool(options["enable_codemode"]),
                      "advisory_trials": bool(options["advisory_trials"]),
                      "trial_window": int(options["trial_window"]), "target": target_name})
        # Enabling. L5 primitives: keep ./.archive/best<ext> in sync with every committed best
        # (fresh, not restricted to mirror_archive's final snapshot).
        tracker.archive_dir = archive_dir
        tracker.target_name = target_name

        started = time.monotonic()
        proxy = StreamingBudgetProxy(
            upstream_base=str(self.cfg.llm.api_base), api_key=str(self.cfg.llm.api_key),
            max_model_calls=call_limit,
            deadline=(started + wall_limit) if math.isfinite(wall_limit) else None)
        proxy.start()
        kernel: Any = None
        isolated: Any = None
        restart_count = 0
        try:
            (agent_dir / "models.json").write_text(json.dumps({"providers": {PROVIDER: {
                "baseUrl": proxy.url, "api": "openai-completions", "apiKey": "local-proxy",
                "models": [{"id": model, "name": model, "reasoning": True, "contextWindow": 128000,
                            "maxTokens": _resolve_model_max_tokens(self.cfg)}]}}}), encoding="utf-8")
            configured_thinking = _configured_thinking(self.cfg, None)
            (agent_dir / "settings.json").write_text(json.dumps({"compaction": {"enabled": False}}),
                                                      encoding="utf-8")

            from .pi_launcher import CODEMODE_VERSION

            cli = resolve_pi_cli(
                self.cfg, Path(self.repo_root), prefer_codemode=bool(options["enable_codemode"]),
            )
            codemode_active = bool(options["enable_codemode"]) and cli.at_least(CODEMODE_VERSION)
            staged_files = self._list_staged_files(task_files)
            latest_runtime_env: dict[str, str] = {}

            def config_args(parent: dict[str, Any], history_row: dict[str, Any] | None,
                            *, rows: list[dict[str, Any]] | None = None, iteration: int = 0,
                            last_overwritten_draft: str | None = None) -> None:
                nonlocal latest_runtime_env
                latest_runtime_env = self._write_config(
                    config_path, state_dir=state_dir, workspace=workspace, task_files=task_files,
                    archive_dir=archive_dir, harness_tools=harness_tools, output=output,
                    target_name=target_name, task_text=task_text, tracker=tracker, parent=parent,
                    history_row=history_row, options=options, history_rows=rows,
                    iteration=iteration, iterations=iterations, staged_files=staged_files,
                    codemode_active=codemode_active,
                    remaining_model_calls=max(0, call_limit - int(getattr(proxy, "calls", 0))),
                    remaining_wall_s=(max(0.0, wall_limit - (time.monotonic() - started))
                                      if math.isfinite(wall_limit) else None),
                    last_overwritten_draft=last_overwritten_draft,
                )

            def refresh_snapshot() -> None:
                # Refresh FRONTIER_STATE_FILE before the ADAPT pass so reviewBrief sees the
                # settled unit that triggered it (the per-iteration write happens before the unit).
                config_args(parent, self._last_eval_row(history_rows), rows=history_rows, iteration=iteration)

            def complete_adapt(sync_out: dict[str, Any]) -> None:
                refresh_snapshot()
                apply_controls(self._complete_adapt(kernel, sync_out, iteration))

            def launch() -> Any:
                nonlocal kernel, isolated
                if isolated is None:
                    base = pi_base_command(cli, state_dir=state_dir, extension_path=EXTENSION_PATH,
                                           provider=PROVIDER, model=model, cfg=self.cfg,
                                           enable_codemode=codemode_active)
                    isolated = build_isolated_command(
                        base, cli_info=cli, repo_root=Path(self.repo_root), workspace_dir=workspace,
                        state_dir=state_dir, agent_dir=agent_dir, config_path=config_path,
                        task_files_dir=task_files, archive_dir=archive_dir, harness_tools_dir=harness_tools,
                        isolation_mode=str(options["isolation_mode"]),
                        extra_rw_binds=[state_dir],
                        extra_env=latest_runtime_env)
                    metadata = getattr(isolated, "metadata", {}) or {}
                    tracker.run_meta.update({"proxy_port": proxy.url,
                                             "pi_version": metadata.get("pi_version"),
                                             "codemode_active": codemode_active,
                                             "isolation_mode_requested": metadata.get("isolation_mode_requested"),
                                             "isolation_mode_effective": metadata.get("isolation_mode_effective")})
                kernel = _make_kernel_class()(isolated.argv)
                kernel.isolated_command = isolated
                kernel.start()
                return kernel

            def sync_run_meta() -> None:
                tracker.run_meta["scripted_tool_calls"] = {"scheduler": True, "has_early_stop": True}

            config_args(tracker.plan_parent(0, selection=selection), None, iteration=0)
            launch()

            # Iteration 0: official baseline of the initial copy.
            root_text = initial_copy.read_text(encoding="utf-8")
            root_sha = _sha256_text(root_text)
            root_record = {"sha256": root_sha, "candidate_path": str(initial_copy),
                           "candidate": str(initial_copy)}
            tracker.note_submission(root_record)
            baseline_row = tracker.record_evaluation(root_record, self._evaluate(task, initial_copy))
            baseline_row["code_bytes"] = len(root_text.encode("utf-8"))
            history_rows: list[dict[str, Any]] = [baseline_row]
            self._adapt_history_rows = history_rows
            self._adapt_tracker = tracker
            model_calls_before = int(getattr(proxy, "calls", 0))
            usage_before = len(getattr(proxy, "usage", []))
            sequence = 0
            pending_receipt: dict[str, Any] | None = None

            def apply_controls(sync_out: dict[str, Any]) -> None:
                nonlocal selection
                if not isinstance(sync_out, dict) or not isinstance(sync_out.get("controls"), dict):
                    return
                controls = sync_out["controls"]
                raw_sel = controls.get("parentSelection")
                if isinstance(raw_sel, str) and raw_sel.strip():
                    selection = raw_sel.strip()
                else:
                    selection = "best"

            def select_parent_for_control(iteration_idx: int) -> dict[str, Any]:
                plateau_active = tracker.is_plateau_active()
                if iteration_idx > 1 and selection == "root":
                    result: dict[str, Any] = {
                        "parent": None, "reason": "root", "applied": "root",
                        "candidate": None, "score": None,
                        "no_progress_streak": tracker.no_progress_streak, "requested": "root",
                        "plateau_active": plateau_active,
                    }
                    if plateau_active:
                        result["plateau_suppressed_by"] = "root"
                    return result
                if iteration_idx > 1 and selection not in ("best", "diverse", "root", "keep_draft", "latest"):
                    matched_sha: str | None = None
                    if selection in tracker.artifact_records:
                        matched_sha = selection
                    elif len(selection) >= 7:
                        hits = [sha for sha in tracker.artifact_records if sha.startswith(selection)]
                        if len(hits) == 1:
                            matched_sha = hits[0]
                    if matched_sha is not None:
                        record = tracker.artifact_records.get(matched_sha) or {}
                        result = {
                            "parent": matched_sha, "reason": "selected", "applied": "archive",
                            "candidate": record.get("candidate") or matched_sha,
                            "score": record.get("score"),
                            "no_progress_streak": tracker.no_progress_streak,
                            "requested": selection,
                            "plateau_active": plateau_active,
                        }
                        if plateau_active:
                            result["plateau_suppressed_by"] = "explicit_parent"
                        return result
                return tracker.select_parent_for_submission(iteration_idx, selection=selection)

            def resolve_parent_path(parent_info: dict[str, Any]) -> Path:
                if parent_info.get("applied") == "root" or parent_info.get("parent") is None:
                    return initial_copy
                if selection not in ("best", "diverse", "root", "keep_draft", "latest"):
                    if len(selection) >= 7:
                        hits = [sha for sha in tracker.artifact_records if sha.startswith(selection)]
                        if len(hits) == 1:
                            rec = tracker.artifact_records.get(hits[0]) or {}
                            cand = rec.get("candidate")
                            if cand and Path(str(cand)).exists():
                                return Path(str(cand))
                    for candidate_file in sorted(candidates_dir.glob(f"*{initial.suffix}")):
                        if candidate_file.stem == selection:
                            return candidate_file
                parent_ref = str(parent_info.get("parent") or "")
                record = tracker.artifact_records.get(parent_ref)
                if isinstance(record, dict) and record.get("candidate"):
                    candidate_file = Path(str(record["candidate"]))
                    if candidate_file.exists():
                        return candidate_file
                candidate_str = parent_info.get("candidate")
                if candidate_str and candidate_str != "root":
                    candidate_file = Path(str(candidate_str))
                    if candidate_file.exists():
                        return candidate_file
                best = Path(str(tracker.best_candidate)) if tracker.best_candidate else initial_copy
                return best if best.exists() else initial_copy

            def next_sequence() -> int:
                nonlocal sequence
                sequence += 1
                return sequence

            def emit_receipt(receipt: dict[str, Any], *, iteration: int | None = None) -> dict[str, Any]:
                seq = next_sequence()
                # A receipt for iteration N must land at sequence 2N so the Pi
                # adapter's unitId (derived from the top-level iteration) matches
                # the input event of the same unit.
                if iteration is not None and seq != 2 * iteration:
                    raise RuntimeError(
                        f"receipt sequence {seq} does not match iteration {iteration} (expected {2 * iteration})"
                    )
                row = {"sequence": seq, "type": "receipt", **receipt}
                self._append_public_events([row])
                return self._sync_dict(kernel, seq)

            from autoresearch_pi.pi_kernel import AgentLoopWatchdog

            watchdog = AgentLoopWatchdog(
                read_only_tools=frozenset({"read", "grep", "find", "ls", "read_component", "search_components"}),
                progress_tools=frozenset({"submit_candidate", "stop_search", "edit", "write", "bash", "python", "codemode"}),
            )

            for iteration in range(1, iterations + 1):
                wall_remaining = wall_limit - (time.monotonic() - started)
                if math.isfinite(wall_limit) and wall_limit > 120.0 and wall_remaining <= WALL_SETTLE_GRACE_S:
                    tracker.finish("wall_time_exhausted", "reserved settle grace window", completed=True)
                    break
                if wall_remaining <= 0 or int(getattr(proxy, "calls", 0)) >= call_limit:
                    break
                if tracker.stop_reason:
                    break
                parent = select_parent_for_control(iteration)
                parent_path = resolve_parent_path(parent)
                keep_draft = parent.get("applied") in ("keep_draft", "latest")
                last_overwritten_draft: str | None = None
                if not keep_draft and parent_path.exists():
                    # Preserve an unfinished workspace draft before a parent switch overwrites it.
                    try:
                        if workspace_target.exists() and workspace_target.read_bytes() != parent_path.read_bytes():
                            backed_up = backup_workspace_draft(workspace_target, archive_dir, iteration)
                            if backed_up is not None:
                                last_overwritten_draft = f"./.archive/{backed_up.name}"
                    except OSError:
                        pass
                    sync_parent_to_workspace(parent_path, workspace_target)
                if iteration == 1 and not (archive_dir / ("best" + initial.suffix)).exists():
                    # Before the first commit the best verified candidate is the initial copy.
                    try:
                        write_best_anchor(archive_dir, target_name, initial_copy)
                    except OSError:
                        pass
                sync_run_meta()
                config_args(
                    parent, self._last_eval_row(history_rows), rows=history_rows,
                    iteration=iteration, last_overwritten_draft=last_overwritten_draft,
                )

                # Sequence 2k-1: task input.
                input_seq = next_sequence()
                self._append_public_events([{
                    "sequence": input_seq, "type": "input",
                    "task": {"prompt": task_text[:2000], "iteration": iteration,
                             "facts": {"best_score": tracker.status().get("best_score"),
                                       "parent": parent.get("candidate") or parent.get("parent")}},
                }])
                sync = self._sync_dict(kernel, input_seq)
                apply_controls(sync)
                fresh = bool(sync.get("fresh")) or sync.get("error") == UNKNOWN_SEQUENCE
                if fresh:
                    # The adapter lost the session (new unit sequence unknown to it): replay the
                    # last pending receipt at this unit's even sequence so its settlement lands.
                    replay = pending_receipt
                    last_eval_row = self._last_eval_row(history_rows)
                    if replay is None and last_eval_row:
                        replay = self._receipt_for(
                            last_eval_row, "", iteration - 1,
                            no_progress_streak=tracker.no_progress_streak,
                        )
                    if replay is not None and iteration > 1:
                        replay = {**replay, "iteration": iteration}
                        sync = emit_receipt(replay, iteration=iteration)
                    pending_receipt = None
                    apply_controls(sync)
                    if sync.get("adapt_due"):
                        complete_adapt(sync)

                prompt = self._prompt_text(task_text, target_name, tracker, parent,
                                           self._last_eval_row(history_rows), iteration, iterations,
                                           staged_files=staged_files, codemode_active=codemode_active,
                                           history_rows=history_rows,
                                           last_overwritten_draft=last_overwritten_draft)
                action: dict[str, Any] | None = None
                action_id: str | None = None
                early_stop: dict[str, Any] | None = None
                turn_events: list[dict[str, Any]] = []
                retry_events: list[dict[str, Any]] = []
                fallback_events: list[dict[str, Any]] = []
                try:
                    kernel.send("prompt", message=prompt, response_timeout=60.0)
                    wait_budget = _remaining_turn_budget(wall_limit, started)
                    turn_events = kernel.wait_for_agent_events(
                        timeout=wait_budget,
                        watchdog=watchdog,
                        stop_after_progress_tools={"submit_candidate", "stop_search"},
                    )
                    action, action_id, early_stop = _extract_rpc_outcome(turn_events)
                    if action is None and early_stop is None and int(getattr(proxy, "calls", 0)) < call_limit:
                        turn_stop, _, _ = _last_assistant_stop(turn_events)
                        if turn_stop == "length":
                            nudge_message = (
                                f"Your previous response hit the output token limit (stopReason=length) before emitting a tool call. "
                                f"Keep reasoning brief and call submit_candidate once when {target_name} is ready"
                                + (" or call stop_search." if options["allow_agent_stop"] else ".")
                            )
                        else:
                            nudge_message = (
                                f"No candidate was submitted. Call submit_candidate once when {target_name} is ready"
                                + (" or call stop_search." if options["allow_agent_stop"] else ".")
                            )
                        kernel.send(
                            "prompt",
                            message=nudge_message,
                            response_timeout=60.0,
                        )
                        retry_budget = _remaining_turn_budget(wall_limit, started)
                        retry_events = kernel.wait_for_agent_events(
                            timeout=retry_budget,
                            watchdog=watchdog,
                            stop_after_progress_tools={"submit_candidate", "stop_search"},
                        )
                        action, action_id, early_stop = _extract_rpc_outcome(retry_events)
                        retry_stop, _, _ = _last_assistant_stop(retry_events)
                        if action is None and early_stop is None and retry_stop == "length" and int(getattr(proxy, "calls", 0)) < call_limit:
                            thinking_lowered = False
                            try:
                                kernel.send("set_thinking_level", level="off", response_timeout=15.0)
                                thinking_lowered = True
                            except Exception:  # noqa: BLE001 - older/fake kernels may omit set_thinking_level
                                pass
                            try:
                                kernel.send(
                                    "prompt",
                                    message=(
                                        f"Your previous response again hit the output token limit (stopReason=length) with no submission. "
                                        f"Thinking is temporarily disabled for this recovery step: if {target_name} is ready, "
                                        f"call submit_candidate now with minimal text"
                                        + (" or call stop_search." if options["allow_agent_stop"] else ".")
                                    ),
                                    response_timeout=60.0,
                                )
                                fallback_budget = _remaining_turn_budget(wall_limit, started)
                                fallback_events = kernel.wait_for_agent_events(
                                    timeout=fallback_budget,
                                    watchdog=watchdog,
                                    stop_after_progress_tools={"submit_candidate", "stop_search"},
                                )
                                action, action_id, early_stop = _extract_rpc_outcome(fallback_events)
                            finally:
                                if thinking_lowered:
                                    try:
                                        kernel.send("set_thinking_level", level=configured_thinking or "medium", response_timeout=15.0)
                                    except Exception:  # noqa: BLE001 - best-effort restore
                                        pass
                except Exception:  # noqa: BLE001 - Pi crash/timeout: restart preserving state
                    try:
                        kernel.abort()
                    except Exception:  # noqa: BLE001
                        pass
                    try:
                        kernel.close()
                    except Exception:  # noqa: BLE001
                        pass
                    restart_count += 1
                    tracker.run_meta["pi_restarts"] = restart_count
                    try:
                        launch()
                    except Exception:  # noqa: BLE001
                        kernel = None
                if kernel is None:
                    break
                # Reap any lingering background/orphaned child processes spawned by bash
                # before official evaluation starts so CPUs are uncontested.
                cleaned = cleanup_descendant_processes(getattr(getattr(kernel, "process", None), "pid", None))
                if cleaned:
                    tracker.run_meta["orphan_processes_cleaned"] = int(tracker.run_meta.get("orphan_processes_cleaned", 0)) + cleaned

                evaluated_before = int(getattr(tracker, "evaluated_candidates", 0) or 0)
                entry: dict[str, Any] | None = None
                if early_stop is not None:
                    tracker.finish("stop_search", str(early_stop.get("reason") or "agent_stopped"), completed=True)
                    break
                if action is None:
                    all_turn_events = [*turn_events, *retry_events, *fallback_events]
                    blocked_dup_rel = _extract_blocked_duplicate_path(all_turn_events)
                    dup_file = (workspace / blocked_dup_rel) if blocked_dup_rel else workspace_target
                    if blocked_dup_rel is not None and dup_file.is_file():
                        dup_code = dup_file.read_text(encoding="utf-8", errors="replace")
                        dup_sha = _sha256_text(dup_code)
                        candidate_path = candidates_dir / f"candidate_{iteration:03d}{initial.suffix}"
                        candidate_path.write_text(dup_code, encoding="utf-8")
                        record = {"sha256": dup_sha, "candidate_path": str(candidate_path),
                                  "candidate": str(candidate_path), "parent": parent.get("parent")}
                        plan = tracker.note_submission(record)
                        entry = self._skip_entry(iteration, plan, record, candidate_path)
                        history_rows.append(entry)
                        dup_sync = emit_receipt({
                            "status": "rejected", "duplicate": True,
                            "no_progress_streak": tracker.no_progress_streak,
                            "summary": str(plan.get("reason") or "duplicate_submission"),
                            "decision": entry["decision"], "valid": False,
                            "diagnostic": entry.get("validation_diagnostic", ""), "improved": False,
                            "elapsed_ms": 0.0, "episode_complete": True, "run_complete": False,
                            "final": False, "iteration": iteration,
                        }, iteration=iteration)
                        pending_receipt = None
                        apply_controls(dup_sync)
                        if dup_sync.get("adapt_due") and not tracker.stop_reason:
                            complete_adapt(dup_sync)
                    else:
                        no_sub_summary, no_sub_diag = _format_no_submission_summary(all_turn_events)
                        no_sub_entry = tracker.note_no_submission(
                            iteration, no_sub_summary, no_sub_diag, parent_selection=parent
                        )
                        history_rows.append(no_sub_entry)
                        none_payload: dict[str, Any] = {
                            "status": "unknown", "summary": no_sub_summary,
                            "no_progress_streak": tracker.no_progress_streak,
                            "valid": False, "improved": False, "episode_complete": True,
                            "run_complete": False, "final": False, "iteration": iteration,
                        }
                        if no_sub_diag:
                            none_payload["diagnostic"] = no_sub_diag
                        none_sync = emit_receipt(none_payload, iteration=iteration)
                        apply_controls(none_sync)
                        if none_sync.get("adapt_due") and not tracker.stop_reason:
                            complete_adapt(none_sync)
                else:
                    current_sha = _sha256_text(action["code"])
                    candidate_path = candidates_dir / f"candidate_{iteration:03d}{initial.suffix}"
                    candidate_path.write_text(action["code"], encoding="utf-8")
                    parent_text = parent_path.read_text(encoding="utf-8", errors="replace") if parent_path.exists() else None
                    diff_added, diff_removed = self._diff_line_counts(parent_text, action["code"])
                    code_bytes = len(action["code"].encode("utf-8"))
                    hypothesis = str(action.get("decision") or "").strip()[:120]
                    record = {"sha256": current_sha, "candidate_path": str(candidate_path),
                              "candidate": str(candidate_path), "parent": parent.get("parent")}
                    if hypothesis:
                        record["hypothesis"] = hypothesis
                    if action.get("allow_retest") is True:
                        record["retest_reason"] = str(action.get("decision") or "allow_retest")
                    plan = tracker.note_submission(record)
                    if plan.get("action") == "evaluate":
                        entry = tracker.record_evaluation(record, self._evaluate(task, candidate_path))
                        entry["code_bytes"] = code_bytes
                        entry["diff_added"] = diff_added
                        entry["diff_removed"] = diff_removed
                        history_rows.append(entry)
                        while tracker.has_confirmation():
                            entry = tracker.record_evaluation(record, self._evaluate(task, candidate_path))
                            entry["code_bytes"] = code_bytes
                            entry["diff_added"] = diff_added
                            entry["diff_removed"] = diff_removed
                            history_rows.append(entry)
                        if hypothesis:
                            if isinstance(entry, dict) and entry.get("kind") != "adapt_review":
                                entry["hypothesis"] = hypothesis
                            if history_rows and history_rows[-1] is not entry and isinstance(history_rows[-1], dict):
                                history_rows[-1]["hypothesis"] = hypothesis
                        receipt = self._receipt_for(
                            entry or {}, current_sha, iteration,
                            no_progress_streak=tracker.no_progress_streak,
                        )
                        if hypothesis:
                            receipt["hypothesis"] = hypothesis
                        if action_id:
                            receipt["action_id"] = action_id
                        pending_retest = tracker.pending_retest()
                        if pending_retest is not None and pending_retest.get("sha256") == current_sha:
                            receipt["resubmit"] = True
                            receipt["retest_reason"] = pending_retest.get("reason", "validation_retest")
                    else:
                        entry = self._skip_entry(iteration, plan, record, candidate_path)
                        history_rows.append(entry)
                        dup_hypothesis = str(action.get("decision") or "").strip()[:120]
                        if dup_hypothesis and isinstance(entry, dict) and entry.get("kind") != "adapt_review":
                            entry["hypothesis"] = dup_hypothesis
                        receipt = {"status": "rejected", "duplicate": True,
                                   "sha256": current_sha,
                                   "no_progress_streak": tracker.no_progress_streak,
                                   "summary": str(plan.get("reason") or "duplicate"),
                                   "decision": entry["decision"], "valid": False,
                                   "diagnostic": entry.get("validation_diagnostic", ""), "improved": False,
                                   "elapsed_ms": 0.0, "episode_complete": True, "run_complete": False,
                                   "final": False, "iteration": iteration}
                        if dup_hypothesis:
                            receipt["hypothesis"] = dup_hypothesis
                        if action_id:
                            receipt["action_id"] = action_id
                    # Sequence 2k: the receipt.
                    sync = emit_receipt(receipt, iteration=iteration)
                    # If the adapter reports this sequence as fresh it never saw the receipt's
                    # unit: queue the receipt to replay at the next unit's even sequence.
                    pending_receipt = receipt if sync.get("fresh") else None
                    apply_controls(sync)
                    if sync.get("adapt_due") and not tracker.stop_reason:
                        complete_adapt(sync)
                calls_now = int(getattr(proxy, "calls", 0))
                proxy_usages = list(getattr(proxy, "usage", []))
                new_usages = proxy_usages[usage_before:]
                usage_before = len(proxy_usages)
                if calls_now > model_calls_before or new_usages:
                    if new_usages:
                        for idx_u, u_item in enumerate(new_usages):
                            tracker.record_model_usage(
                                calls=(calls_now - model_calls_before) if idx_u == 0 else 0,
                                usage=u_item if isinstance(u_item, dict) else None,
                            )
                    else:
                        tracker.record_model_usage(calls=calls_now - model_calls_before)
                    model_calls_before = calls_now
                    if callable(getattr(tracker, "_write_result", None)):
                        tracker._write_result()
                if entry is not None and tracker.evaluate_stop(entry):
                    break
                if tracker.stop_reason:
                    break
                mirror_archive(candidates_dir, archive_dir)
            if not tracker.stop_reason:
                tracker.finish("iterations_exhausted", "", completed=True)
        except Exception as error:  # noqa: BLE001 - record failures in the run artifacts, then re-raise
            try:
                tracker.finish("error", f"{type(error).__name__}: {error}", completed=False)
            except Exception:  # noqa: BLE001
                pass
            raise
        finally:
            if kernel is not None:
                try:
                    kernel.close()
                except Exception:  # noqa: BLE001
                    pass
            try:
                proxy.stop()
            except Exception:  # noqa: BLE001
                pass

    def _skip_entry(self, iteration: int, plan: dict[str, Any], record: dict[str, Any],
                    candidate_path: Path) -> dict[str, Any]:
        return {
            "iteration": iteration,
            "candidate": str(candidate_path),
            "sha256": record.get("sha256"),
            "parent": record.get("parent"),
            "metrics": {},
            "valid": False,
            "decision": plan.get("reason") or "duplicate_submission",
            "evaluation_source": "precheck_rejection",
            "validation_diagnostic": f"duplicate of {plan.get('duplicate_of')}",
            "artifact_sha256": record.get("sha256"),
            "score": None,
            "relative_score": None,
            "improved": False,
            "no_progress_streak": (plan.get("record") or {}).get("no_progress_streak"),
        }


def _register() -> None:
    try:
        from frontier_eval.registry_algorithms import _ALGORITHMS

        _ALGORITHMS[CognitivePiAlgorithm.NAME] = CognitivePiAlgorithm
    except Exception:  # noqa: BLE001 - registry is optional at import time
        pass


_register()

