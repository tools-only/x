"""Frontier cognitive-Pi evaluation infrastructure: budget proxy, task staging,
and the paired-evaluation tracker.

This module is self-contained (no ``frontier_eval`` import at module scope) so it
can be unit-tested offline; the host package is imported lazily inside
:func:`extract_task_bundle`.

Public API
----------
``StreamingBudgetProxy(upstream_base, api_key, *, max_model_calls, deadline, ...)``
    Context manager (``with StreamingBudgetProxy(...) as proxy:``) starting a
    ``ThreadingHTTPServer`` on ``127.0.0.1:0``.  Every model request is
    counted atomically and checked against ``calls < max_model_calls`` and
    ``time.monotonic() < deadline``; exhausted requests get HTTP 429 JSON and
    never reach the upstream.  Streaming requests (``stream: true``) are TRUE
    SSE passthrough: each upstream line is forwarded and flushed immediately
    (latency preserved), ``stream_options.include_usage`` is injected when the
    client did not ask for usage (stripped and retried once if the upstream
    rejects it with 400), and ``usage`` objects in SSE chunks or non-streaming
    JSON bodies are recorded as the authoritative usage ledger.  The real API
    key only ever appears in the ``Authorization`` header sent upstream.
    Attributes: ``url``, ``port``, ``calls``, ``rejected``, ``usage`` (list of
    upstream usage dicts), ``usage_totals``, ``stream_requests``,
    ``non_stream_requests``, ``upstream_errors``, ``injected_usage_failed``.
    Cassette record/replay is enabled by ``FRONTIER_CASSETTE_DIR`` together
    with ``FRONTIER_CASSETTE_MODE=record|replay``.  Replay never contacts the
    upstream and matches by request arrival index, not content; the first
    request that differs from the recording beyond clock noise is written to
    ``first_divergence.json`` and ``FRONTIER_CASSETTE_ON_DIVERGENCE=stop|continue``
    (default ``stop``) decides whether recorded responses are still served.
    Cassettes contain full prompts and responses.
``extract_task_bundle(cfg, repo_root, *, workspace_target_name=None) -> TaskBundle``
    Loads the ``unified`` task spec (``load_unified_task_spec``), resolves the
    agent-visible files (``Task.md`` first, then ``spec.agent_files``), and
    validates each path is inside ``spec.benchmark_dir`` (no ``..``, no
    symlink escape, no absolute path, no authorized-list violation).  Stores
    the files in memory together with ``constraints_text`` and
    ``summarize_task_md``.
``stage_workspace(bundle, workspace_dir) -> Path``
    Writes the bundle to ``<workspace>/task_files/`` and sets every file and
    directory read-only.
``sync_parent_to_workspace(parent_path, workspace_target) -> Path``
    Copies a parent archive file into the workspace, overwriting ONLY that
    target (never deleting agent-created files); the overwrite is allowed even
    when the target is read-only (the read-only bit is restored afterwards).
``mirror_archive(candidates_dir, archive_dir) -> Path``
    Read-only snapshot of ``candidates_dir`` into ``archive_dir``.
``FrontierEvalTracker``
    Re-implementation of the ``algorithm.py`` Step 1–2 evaluation rule for the
    Pi route, with historical-compat state:
    * ``paired_evaluation``: each candidate is scored as the median of
      ``baseline_before`` and ``baseline_after`` paired evaluations, relative
      score ``candidate / baseline``.
    * ``best_confirmation_evaluations``: a strictly-improving score is
      confirmed by re-evaluating it that many total times; the median is the
      authoritative score; a conflicting confirmation rejects the candidate.
    * ``max_artifact_retests`` / ``max_retests_per_artifact``: budget for
      re-evaluating ONE cached artifact after a non-improving, non-evaluator
      rejection (validation/schema mutation or infra sample); a rejected
      retest is recorded and the original rejection stands.
    * ``same_artifact_scores`` / ``best_confidence``: per-artifact score
      spread observations and the confirmation record of the best artifact.
    * ``plateau_switch_after``: after that many consecutive non-improving
      scored evaluations, parent selection switches to a cycling root /
      archive parent instead of the best.
    * ``no_progress_stop_rounds``: stop once that many consecutive scored
      evaluations show no improvement and no noise/saturation signal.
    * ``initial_hash``: the first evaluated artifact hash is pinned in
      ``run_meta.json`` and re-checked (integrity) before every confirmation.
    Outputs (``algorithm.py`` compatible): ``history.jsonl`` (per-candidate
    decision records + ``kind`` events), ``result.json``, ``run_meta.json``.
    All writes are done by :class:`FrontierEvalTracker`.
"""

from __future__ import annotations

import copy
import difflib
import hashlib
import http.client
import json
import math
import os
import re
import shutil
import socket
import stat
import threading
import time
from dataclasses import dataclass, field
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Iterable, Mapping
from urllib.parse import urlsplit


# ---------------------------------------------------------------------------
# StreamingBudgetProxy
# ---------------------------------------------------------------------------

_USAGE_KEYS = ("prompt_tokens", "completion_tokens", "total_tokens", "input_tokens",
               "output_tokens", "cache_read_input_tokens", "cache_creation_input_tokens")


def _structure_features(snapshot: Mapping[str, Any]) -> set[str]:
    """Comparable AST features; ignore line numbers, body hashes and scalar values."""
    features = {f"import:{name}" for name in snapshot.get("imports", []) if isinstance(name, str)}
    features.update(f"constant:{name}" for name in snapshot.get("constants", {}) if isinstance(name, str))
    for symbol in snapshot.get("symbols", []):
        if not isinstance(symbol, Mapping):
            continue
        kind, name = symbol.get("kind"), symbol.get("name")
        if isinstance(kind, str) and isinstance(name, str):
            features.add(f"symbol:{kind}:{name}:{symbol.get('sig', '')}")
            if kind == "class":
                features.update(f"method:{name}:{method}" for method in symbol.get("methods", []) if isinstance(method, str))
    return features


def _cfg_get(obj: Any, key: str, default: Any = None) -> Any:
    if obj is None:
        return default
    if isinstance(obj, Mapping):
        value = obj.get(key, default)
    else:
        value = getattr(obj, key, default)
    return default if value is None else value


def _percentile(values: list[float], pct: float) -> float | None:
    if not values:
        return None
    ordered = sorted(values)
    if len(ordered) == 1:
        return round(ordered[0], 2)
    rank = (pct / 100.0) * (len(ordered) - 1)
    low = int(math.floor(rank))
    high = int(math.ceil(rank))
    if low == high:
        return round(ordered[low], 2)
    weight = rank - low
    return round(ordered[low] + (ordered[high] - ordered[low]) * weight, 2)


def _is_timeout_error(error: BaseException) -> bool:
    return isinstance(error, (TimeoutError, socket.timeout)) or "timed out" in str(error).lower()


_RETRYABLE_UPSTREAM_STATUSES = frozenset({502, 503, 504})
_MAX_LATENCY_SAMPLES = 500
_CASSETTE_COUNTERS = ("calls", "rejected", "refunded_calls", "upstream_attempts", "upstream_errors",
                      "upstream_timeouts", "upstream_5xx", "upstream_retries", "stream_requests",
                      "non_stream_requests")
_NUMBER = r"-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?"
# Quotes may be backslash-escaped (JSON inside prompt text); the replacement must keep the body parseable.
_VOLATILE_PATTERNS = (
    ("time_number_json",
     re.compile(r'(?P<key>"(?:remaining_wall_seconds|remaining_wall_s|last_official_eval_s|top_eval_s|eval_s|'
                r'elapsed_seconds|elapsed_median_s|elapsed_ms|elapsed_s|wall_s|eval_timeout_s|latest_budget_pct|'
                r'eval_budget_pct|top_budget_pct|budget_pct|headroom_s)(?P<quote>\\*")\s*:\s*)' + _NUMBER),
     r"\g<key>\g<quote><t>\g<quote>"),
    ("time_number_kv",
     re.compile(r"(?:(?<![A-Za-z0-9_])|(?<=\\[nrt])|(?<=\\u[0-9a-f]{4}))"
                r"(?P<key>(?:remaining_wall_seconds|remaining_wall_s|last_official_eval_s|top_eval_s|eval_s|"
                r"elapsed_seconds|elapsed_ms|elapsed_s|wall_left_s|task_tool_wall_s|"
                r"latest_budget_pct|eval_budget_pct|top_budget_pct|budget_pct|headroom_s)=)" + _NUMBER),
     r"\g<key><t>"),
    ("host_load_array",
     re.compile(r'(?P<key>"host_load(?P<quote>\\*")\s*:\s*\[)\s*(?:null|' + _NUMBER + r")\s*,\s*(?:null|"
                + _NUMBER + r")\s*\]"),
     r"\g<key>\g<quote><t>\g<quote>]"),
    ("iso_timestamp",
     re.compile(r"\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?"),
     "<timestamp>"),
)
_MAX_VOLATILE_SAMPLES = 50


class _AttemptBudgetExhausted(Exception):
    pass


class StreamingBudgetProxy:
    """Local OpenAI-compatible proxy that enforces model-call and wall-clock budgets.

    The proxy is intentionally an HTTP/1.1 streaming pass-through: it never
    buffers a response body before forwarding, so the client sees chunks with
    the upstream latency, while usage chunks are parsed on the fly.
    """

    def __init__(
        self,
        upstream_base: str,
        api_key: str,
        *,
        max_model_calls: int = 0,
        max_upstream_attempts: int = 0,
        deadline: float | None = None,
        host: str = "127.0.0.1",
        timeout: float = 120.0,
        connect_timeout: float | None = None,
        max_retries: int = 0,
        retry_backoff_base: float = 1.5,
        circuit_breaker_threshold: int = 0,
        circuit_breaker_cooldown: float = 30.0,
        inject_stream_usage: bool = True,
        upstream_headers: Mapping[str, str] | None = None,
    ) -> None:
        self.upstream_base = str(upstream_base).rstrip("/")
        parsed = urlsplit(self.upstream_base)
        if parsed.scheme not in ("http", "https") or not parsed.hostname:
            raise ValueError(f"invalid upstream_base {upstream_base!r}")
        self._api_key = str(api_key)
        self.max_model_calls = int(max_model_calls) if max_model_calls is not None else 0
        self.deadline = float(deadline) if deadline is not None else float("inf")
        self.host = host
        self.timeout = float(timeout)
        self.connect_timeout = (
            min(15.0, self.timeout) if connect_timeout is None else max(0.5, float(connect_timeout))
        )
        self.max_retries = max(0, int(max_retries))
        self.retry_backoff_base = max(0.0, float(retry_backoff_base))
        self.circuit_breaker_threshold = max(0, int(circuit_breaker_threshold))
        self.circuit_breaker_cooldown = max(0.0, float(circuit_breaker_cooldown))
        self.inject_stream_usage = bool(inject_stream_usage)
        self.upstream_headers = dict(upstream_headers or {})

        self._lock = threading.Lock()
        self.calls = 0
        self.max_upstream_attempts = max(0, int(max_upstream_attempts))
        self.upstream_attempts = 0
        self.reserved = 0
        self.rejected = 0
        self.refunded_calls = 0
        self.bytes_upstream = 0
        self.bytes_client = 0
        self.usage: list[dict[str, Any]] = []
        self.stream_requests = 0
        self.non_stream_requests = 0
        self.upstream_errors = 0
        self.upstream_timeouts = 0
        self.upstream_5xx = 0
        self.upstream_retries = 0
        self.consecutive_upstream_errors = 0
        self._circuit_open_until = 0.0
        self.call_latencies: list[dict[str, Any]] = []
        self.injected_usage_failed = False
        self._usage_lock = threading.Lock()
        self._server: ThreadingHTTPServer | None = None
        self._thread: threading.Thread | None = None
        self.port: int = 0
        self.last_reject_reason: str | None = None
        self._init_cassette()

    # -- lifecycle ---------------------------------------------------------
    def start(self) -> "StreamingBudgetProxy":
        proxy = self

        class Handler(_ProxyHandler):
            pass

        Handler.proxy = proxy  # type: ignore[attr-defined]
        server = ThreadingHTTPServer((self.host, 0), Handler)
        server.daemon_threads = True
        self._server = server
        self.port = int(server.server_address[1])
        self._thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.05},
                                        name="frontier-budget-proxy", daemon=True)
        self._thread.start()
        return self

    def stop(self) -> None:
        server, thread = self._server, self._thread
        self._server = None
        self._thread = None
        if server is not None:
            try:
                server.shutdown()
            except Exception:  # noqa: BLE001
                pass
            try:
                server.server_close()
            except Exception:  # noqa: BLE001
                pass
        if thread is not None:
            thread.join(timeout=5)
        if self.cassette_mode == "record":
            # Handler threads are daemons; let them finish writing their entries.
            with self._cassette_idle:
                self._cassette_idle.wait_for(lambda: self._cassette_inflight == 0, timeout=5)

    def __enter__(self) -> "StreamingBudgetProxy":
        return self.start()

    def __exit__(self, *exc: Any) -> None:
        self.stop()

    # -- state -------------------------------------------------------------
    @property
    def url(self) -> str:
        return f"http://{self.host}:{self.port}"

    @property
    def usage_totals(self) -> dict[str, int]:
        totals = {key: 0 for key in ("prompt_tokens", "completion_tokens", "total_tokens", "calls")}
        for item in list(self.usage):
            totals["calls"] += 1
            for key in ("prompt_tokens", "completion_tokens", "total_tokens"):
                value = item.get(key)
                if isinstance(value, (int, float)):
                    totals[key] += int(value)
        return totals

    @property
    def budget_exhausted(self) -> bool:
        return self.last_reject_reason is not None

    def _try_acquire(self) -> tuple[bool, str | None]:
        with self._lock:
            if time.monotonic() >= self.deadline:
                self.rejected += 1
                self.last_reject_reason = "wall_clock_budget_exhausted"
                self._note("rejected")
                self._note("reject_reason", self.last_reject_reason)
                return False, self.last_reject_reason
            if self.max_model_calls and self.calls >= self.max_model_calls:
                self.rejected += 1
                self.last_reject_reason = "model_call_budget_exhausted"
                self._note("rejected")
                self._note("reject_reason", self.last_reject_reason)
                return False, self.last_reject_reason
            self.calls += 1
            self.reserved += 1
            self._note("calls")
            return True, None

    def _release(self) -> None:
        with self._lock:
            self.reserved = max(0, self.reserved - 1)

    def _reserve_upstream_attempt(self) -> None:
        with self._lock:
            if time.monotonic() >= self.deadline:
                reason = "wall_clock_budget_exhausted"
            elif self.max_upstream_attempts and self.upstream_attempts >= self.max_upstream_attempts:
                reason = "upstream_attempt_budget_exhausted"
            else:
                self.upstream_attempts += 1
                self._note("upstream_attempts")
                return
            self.rejected += 1
            self.last_reject_reason = reason
            self._note("rejected")
            self._note("reject_reason", reason)
            raise _AttemptBudgetExhausted(reason)

    def _refund_call(self) -> None:
        with self._lock:
            self.calls = max(0, self.calls - 1)
            self.refunded_calls += 1
            self._note("calls", -1)
            self._note("refunded_calls")

    def _record_upstream_success(self) -> None:
        with self._lock:
            self.consecutive_upstream_errors = 0
            self._circuit_open_until = 0.0

    def _record_upstream_failure(self, *, is_timeout: bool = False, is_5xx: bool = False) -> None:
        with self._lock:
            self.upstream_errors += 1
            self._note("upstream_errors")
            if is_timeout:
                self.upstream_timeouts += 1
                self._note("upstream_timeouts")
            if is_5xx:
                self.upstream_5xx += 1
                self._note("upstream_5xx")
            self.consecutive_upstream_errors += 1
            if (
                self.circuit_breaker_threshold > 0
                and self.consecutive_upstream_errors >= self.circuit_breaker_threshold
            ):
                self._circuit_open_until = time.monotonic() + self.circuit_breaker_cooldown

    @property
    def circuit_open(self) -> bool:
        with self._lock:
            return time.monotonic() < self._circuit_open_until

    def _record_usage(self, usage: Any) -> None:
        if not isinstance(usage, dict):
            return
        with self._usage_lock:
            self.usage.append(dict(usage))
        self._note("usage", dict(usage))

    def _record_latency(self, entry: Mapping[str, Any]) -> None:
        with self._usage_lock:
            self.call_latencies.append(dict(entry))
            if len(self.call_latencies) > _MAX_LATENCY_SAMPLES:
                del self.call_latencies[:-_MAX_LATENCY_SAMPLES]
        self._note("latency", dict(entry))

    def telemetry_summary(self) -> dict[str, Any]:
        with self._usage_lock:
            samples = list(self.call_latencies)
        ttfb_vals = [
            float(item["ttfb_ms"]) for item in samples
            if isinstance(item.get("ttfb_ms"), (int, float)) and math.isfinite(float(item["ttfb_ms"]))
        ]
        total_vals = [
            float(item["total_ms"]) for item in samples
            if isinstance(item.get("total_ms"), (int, float)) and math.isfinite(float(item["total_ms"]))
        ]
        with self._lock:
            return {
                "calls": self.calls,
                "upstream_attempts": self.upstream_attempts,
                "max_upstream_attempts": self.max_upstream_attempts,
                "rejected": self.rejected,
                "refunded_calls": self.refunded_calls,
                "upstream_errors": self.upstream_errors,
                "upstream_timeouts": self.upstream_timeouts,
                "upstream_5xx": self.upstream_5xx,
                "upstream_retries": self.upstream_retries,
                "stream_requests": self.stream_requests,
                "non_stream_requests": self.non_stream_requests,
                "circuit_open": time.monotonic() < self._circuit_open_until,
                "latency_samples": len(samples),
                "ttfb_ms_p50": _percentile(ttfb_vals, 50.0),
                "ttfb_ms_p90": _percentile(ttfb_vals, 90.0),
                "total_ms_p50": _percentile(total_vals, 50.0),
                "total_ms_p90": _percentile(total_vals, 90.0),
            }

    # -- cassette ----------------------------------------------------------
    def _init_cassette(self) -> None:
        mode = os.environ.get("FRONTIER_CASSETTE_MODE") or None
        directory = os.environ.get("FRONTIER_CASSETTE_DIR") or None
        self.cassette_mode: str | None = mode
        self.first_divergence: dict[str, Any] | None = None
        self._cassette_tls = threading.local()
        self._cassette_next_index = 0
        self._cassette_inflight = 0
        self._cassette_idle = threading.Condition()
        if mode is None and directory is None:
            return
        if mode not in ("record", "replay") or directory is None:
            raise ValueError("cassette needs FRONTIER_CASSETTE_DIR and FRONTIER_CASSETTE_MODE=record|replay; "
                             f"got dir={directory!r} mode={mode!r}")
        self._cassette_dir = Path(directory).resolve()
        if mode == "record":
            self._cassette_dir.mkdir(parents=True, exist_ok=True)
            if any(self._cassette_dir.glob("request_*.json")):
                raise ValueError(f"refusing to record over an existing cassette: {self._cassette_dir}")
            return
        self._cassette_on_divergence = os.environ.get("FRONTIER_CASSETTE_ON_DIVERGENCE") or "stop"
        if self._cassette_on_divergence not in ("stop", "continue"):
            raise ValueError("FRONTIER_CASSETTE_ON_DIVERGENCE must be stop|continue, "
                             f"got {self._cassette_on_divergence!r}")
        self._cassette_entries: dict[int, dict[str, Any]] = {}
        for file in self._cassette_dir.glob("request_*.json"):
            entry = json.loads(file.read_text(encoding="utf-8"))
            self._cassette_entries[entry["request_index"]] = entry
        if not self._cassette_entries:
            raise ValueError(f"no cassette to replay in {self._cassette_dir}")
        (self._cassette_dir / "first_divergence.json").unlink(missing_ok=True)
        (self._cassette_dir / "volatile_differences.json").unlink(missing_ok=True)
        self._cassette_volatile: dict[str, Any] = {"volatile_only_requests": 0, "pattern_hits": {}, "requests": []}

    def _next_request_index(self) -> int:
        with self._lock:
            index = self._cassette_next_index
            self._cassette_next_index += 1
            return index

    def _cassette_capture(self) -> dict[str, Any] | None:
        """The entry being recorded on this handler thread, if any."""
        return getattr(self._cassette_tls, "capture", None)

    def _note(self, key: str, value: Any = 1) -> None:
        capture = self._cassette_capture()
        if capture is None:
            return
        if key in ("usage", "latency"):
            capture[key].append(value)
        elif key == "reject_reason":
            capture[key] = value
        else:
            capture["counters"][key] = capture["counters"].get(key, 0) + value

    def _begin_record(self, method: str, path: str, body: bytes) -> None:
        with self._cassette_idle:
            self._cassette_inflight += 1
        self._cassette_tls.capture = {
            "request_index": self._next_request_index(),
            "method": method,
            "path": path,
            "request_body": body.decode("utf-8", "surrogateescape"),
            "status_code": None,
            "content_type": None,
            # str: length-delimited body; list: SSE lines in forwarding order.
            "response": "",
            "usage": [],
            "latency": [],
            "counters": {},
            "reject_reason": None,
        }

    def _commit_record(self) -> None:
        capture = self._cassette_tls.capture
        self._cassette_tls.capture = None
        try:
            self._write_cassette_file(f"request_{capture['request_index']:06d}.json", capture)
        finally:
            with self._cassette_idle:
                self._cassette_inflight -= 1
                self._cassette_idle.notify_all()

    def _write_cassette_file(self, name: str, data: Mapping[str, Any]) -> None:
        target = self._cassette_dir / name
        temporary = target.with_name(f"{name}.tmp")
        temporary.write_text(json.dumps(data, indent=1), encoding="utf-8")
        os.replace(temporary, target)

    def _replay_entry(self, method: str, path: str, body: bytes) -> tuple[dict[str, Any] | None, str]:
        """Return ``(recorded entry, "")`` or ``(None, refusal message)``."""
        index = self._next_request_index()
        entry = self._cassette_entries.get(index)
        current = body.decode("utf-8", "surrogateescape")
        if entry is None:
            self._report_divergence(index, "no_recorded_response", None, (method, path, current))
            return None, f"cassette_has_no_response_for_request_{index}"
        recorded = (entry["method"], entry["path"], entry["request_body"])
        canonical, recorded_canonical = self._canonical_body(current), self._canonical_body(recorded[2])
        if ((method, path) != recorded[:2]
                or self._normalize_volatile(canonical) != self._normalize_volatile(recorded_canonical)):
            self._report_divergence(index, "request_changed", recorded, (method, path, current))
        elif canonical != recorded_canonical:
            self._report_volatile(index, recorded_canonical, canonical)
        with self._lock:
            diverged = self.first_divergence
            if (self._cassette_on_divergence == "stop" and diverged is not None
                    and index >= diverged["request_index"]):
                return None, f"cassette_diverged_at_request_{diverged['request_index']}"
            for key, delta in entry["counters"].items():
                if key in _CASSETTE_COUNTERS:
                    setattr(self, key, getattr(self, key) + delta)
            if entry["reject_reason"]:
                self.last_reject_reason = entry["reject_reason"]
        for usage in entry["usage"]:
            self._record_usage(usage)
        for latency in entry["latency"]:
            self._record_latency(latency)
        return entry, ""

    def _report_divergence(self, index: int, reason: str, recorded: tuple[str, str, str] | None,
                           current: tuple[str, str, str]) -> None:
        def lines(request: tuple[str, str, str] | None) -> list[str]:
            if request is None:
                return []
            method, path, body = request
            if recorded is not None:
                body = self._normalize_volatile(self._canonical_body(body))
            try:
                value = json.loads(body)
            except ValueError:
                value = body
            return [f"{method} {path}", *self._diff_lines(value, "body")]

        diff = "\n".join(difflib.unified_diff(lines(recorded), lines(current), "recorded", "current",
                                              lineterm=""))
        with self._lock:
            if self.first_divergence is not None and self.first_divergence["request_index"] <= index:
                return
            self.first_divergence = {
                "request_index": index,
                "reason": reason,
                "on_divergence": self._cassette_on_divergence,
                "volatile_only_before": self._cassette_volatile["volatile_only_requests"],
                "normalized": recorded is not None,
                "diff": diff,
            }
            self._write_cassette_file("first_divergence.json", self.first_divergence)

    def _report_volatile(self, index: int, recorded: str, current: str) -> None:
        fired = [name for name, pattern, _ in _VOLATILE_PATTERNS
                 if [m.group(0) for m in pattern.finditer(recorded)] != [m.group(0) for m in pattern.finditer(current)]]
        with self._lock:
            ledger = self._cassette_volatile
            ledger["volatile_only_requests"] += 1
            for name in fired:
                ledger["pattern_hits"][name] = ledger["pattern_hits"].get(name, 0) + 1
            if len(ledger["requests"]) < _MAX_VOLATILE_SAMPLES:
                ledger["requests"].append({"request_index": index, "patterns": fired})
            self._write_cassette_file("volatile_differences.json", ledger)

    @staticmethod
    def _normalize_volatile(body: str) -> str:
        for _, pattern, replacement in _VOLATILE_PATTERNS:
            body = pattern.sub(replacement, body)
        return body

    @staticmethod
    def _canonical_body(body: str) -> str:
        try:
            return json.dumps(json.loads(body), sort_keys=True)
        except ValueError:
            return body

    @staticmethod
    def _diff_lines(value: Any, where: str) -> list[str]:
        """One line per leaf, and per text line inside strings, so a prompt edit diffs narrowly."""
        if isinstance(value, dict) and value:
            return [line for key in sorted(value)
                    for line in StreamingBudgetProxy._diff_lines(value[key], f"{where}.{key}")]
        if isinstance(value, list) and value:
            return [line for position, item in enumerate(value)
                    for line in StreamingBudgetProxy._diff_lines(item, f"{where}[{position}]")]
        if isinstance(value, str):
            return [f"{where}: {part}" for part in value.split("\n")]
        return [f"{where} = {json.dumps(value)}"]

    # -- upstream ----------------------------------------------------------
    def _remaining_seconds(self) -> float:
        if not math.isfinite(self.deadline):
            return self.timeout
        return self.deadline - time.monotonic()

    def _open_upstream(self, method: str, path: str, headers: Mapping[str, str],
                       body: bytes, *, max_wait: float | None = None) -> http.client.HTTPConnection:
        self._reserve_upstream_attempt()
        parsed = urlsplit(self.upstream_base)
        connection_cls = http.client.HTTPSConnection if parsed.scheme == "https" else http.client.HTTPConnection
        remaining = self._remaining_seconds()
        budget = remaining if max_wait is None else min(remaining, max_wait)
        eff_connect = max(0.5, min(self.connect_timeout, budget)) if budget > 0 else 0.5
        eff_read = max(1.0, min(self.timeout, budget)) if budget > 0 else 1.0
        connection = connection_cls(
            parsed.hostname,
            parsed.port or (443 if parsed.scheme == "https" else 80),
            timeout=eff_connect,
        )
        try:
            connection.connect()
            if connection.sock is not None:
                connection.sock.settimeout(eff_read)
            prefix = parsed.path.rstrip("/")
            connection.putrequest(method, f"{prefix}{path}", skip_host=True)
            forward_headers = {
                "Host": parsed.netloc,
                "Content-Length": str(len(body)),
                **self.upstream_headers,
            }
            for name, value in headers.items():
                lower = name.lower()
                if lower in ("host", "authorization", "content-length", "accept-encoding", "connection"):
                    continue
                forward_headers[name] = value
            if self._api_key:
                forward_headers["Authorization"] = f"Bearer {self._api_key}"
            for name, value in forward_headers.items():
                connection.putheader(name, value)
            connection.endheaders()
            if body:
                connection.send(body)
            return connection
        except Exception:
            try:
                connection.close()
            except Exception:  # noqa: BLE001
                pass
            raise


class _ProxyHandler(BaseHTTPRequestHandler):
    proxy: StreamingBudgetProxy
    protocol_version = "HTTP/1.1"
    server_version = "FrontierBudgetProxy/1.0"

    def log_message(self, format: str, *args: Any) -> None:  # noqa: A002 - stdlib signature
        return  # never log request lines: headers/keys must not leak

    # -- helpers -----------------------------------------------------------
    def _send_json(self, status: int, payload: Mapping[str, Any]) -> None:
        data = json.dumps(payload).encode("utf-8")
        capture = self.proxy._cassette_capture()
        if capture is not None:
            capture.update(status_code=status, content_type="application/json", response=data.decode("utf-8"))
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Connection", "close")
        self.end_headers()
        try:
            self.wfile.write(data)
            self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError):
            pass
        self.close_connection = True

    def _read_body(self) -> bytes:
        length = self.headers.get("Content-Length")
        if length is not None:
            try:
                return self.rfile.read(int(length))
            except ValueError:
                return b""
        if self.headers.get("Transfer-Encoding", "").lower() == "chunked":
            chunks: list[bytes] = []
            while True:
                line = self.rfile.readline()
                if not line:
                    break
                size = int(line.strip().split(b";", 1)[0] or b"0", 16)
                if size == 0:
                    self.rfile.readline()
                    break
                chunks.append(self.rfile.read(size))
                self.rfile.readline()
            return b"".join(chunks)
        return b""

    def _forward_headers(self, upstream_response: http.client.HTTPResponse,
                         *, streaming: bool, rewritten_length: int | None) -> None:
        self.send_response(upstream_response.status)
        for name, value in upstream_response.getheaders():
            lower = name.lower()
            if lower in ("transfer-encoding", "connection", "content-length", "content-encoding"):
                continue
            self.send_header(name, value)
        if streaming:
            self.send_header("Content-Type", upstream_response.getheader("Content-Type", "text/event-stream"))
            self.send_header("Cache-Control", "no-cache")
            self.send_header("Connection", "close")
        else:
            self.send_header("Content-Length",
                             str(rewritten_length if rewritten_length is not None else len(b"")))
            self.send_header("Connection", "close")
        self.end_headers()
        self.close_connection = True

    # -- verb dispatch -----------------------------------------------------
    def do_GET(self) -> None:
        self._proxy_request("GET")

    def do_POST(self) -> None:
        self._proxy_request("POST")

    def do_PUT(self) -> None:
        self._proxy_request("PUT")

    def do_DELETE(self) -> None:
        self._proxy_request("DELETE")

    def _proxy_request(self, method: str) -> None:
        proxy = self.proxy
        body = self._read_body() if method in ("POST", "PUT") else b""
        payload: dict[str, Any] | None = None
        try:
            parsed = json.loads(body.decode("utf-8")) if body else None
            payload = parsed if isinstance(parsed, dict) else None
        except (UnicodeDecodeError, ValueError):
            payload = None
        streaming = bool(payload and payload.get("stream") is True)

        if proxy.cassette_mode == "replay":
            self._replay(method, body)
        elif proxy.cassette_mode == "record":
            proxy._begin_record(method, self.path, body)
            try:
                self._forward_request(method, body, payload, streaming)
            finally:
                proxy._commit_record()
        else:
            self._forward_request(method, body, payload, streaming)

    def _replay(self, method: str, body: bytes) -> None:
        entry, refusal = self.proxy._replay_entry(method, self.path, body)
        if entry is None:
            # 400 so that OpenAI-style clients do not retry the refusal.
            self._send_json(400, _error_body(refusal, "cassette_divergence", 400))
            return
        self.close_connection = True
        if entry["status_code"] is None:
            return
        response = entry["response"]
        pieces = [response] if isinstance(response, str) else response
        encoded = [piece.encode("utf-8", "surrogateescape") for piece in pieces]
        self.send_response(entry["status_code"])
        if entry["content_type"]:
            self.send_header("Content-Type", entry["content_type"])
        if isinstance(response, str):
            self.send_header("Content-Length", str(len(encoded[0])))
        else:
            self.send_header("Cache-Control", "no-cache")
        self.send_header("Connection", "close")
        self.end_headers()
        try:
            for piece in encoded:
                self.wfile.write(piece)
                self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError):
            pass

    def _forward_request(self, method: str, body: bytes, payload: dict[str, Any] | None,
                         streaming: bool) -> None:
        proxy = self.proxy
        if proxy.circuit_open:
            self._send_json(503, _error_body("upstream_circuit_open", "upstream_error", 503))
            return

        allowed, reason = proxy._try_acquire()
        if not allowed:
            self._send_json(429, _error_body(reason or "budget_exhausted", "rate_limit_exceeded", 429))
            return

        try:
            if streaming:
                proxy.stream_requests += 1
                proxy._note("stream_requests")
                self._handle_streaming(method, payload or {}, body)
            else:
                proxy.non_stream_requests += 1
                proxy._note("non_stream_requests")
                self._handle_non_streaming(method, body)
        except _AttemptBudgetExhausted as error:
            proxy._refund_call()
            try:
                self._send_json(429, _error_body(str(error), "rate_limit_exceeded", 429))
            except (BrokenPipeError, ConnectionResetError):
                pass
        except (BrokenPipeError, ConnectionResetError):
            pass
        finally:
            proxy._release()

    def _open_with_retry(
        self,
        method: str,
        request_body: bytes,
    ) -> tuple[http.client.HTTPConnection | None, http.client.HTTPResponse | None, Exception | None, int, float]:
        proxy = self.proxy
        started = time.monotonic()
        request_deadline = min(proxy.deadline, started + proxy.timeout) if proxy.timeout > 0 else proxy.deadline
        retries_done = 0
        last_error: Exception | None = None
        for attempt in range(proxy.max_retries + 1):
            upstream: http.client.HTTPConnection | None = None
            try:
                per_attempt_budget = max(0.5, request_deadline - time.monotonic()) if math.isfinite(request_deadline) else None
                upstream = proxy._open_upstream(method, self.path, self.headers, request_body, max_wait=per_attempt_budget)
                response = upstream.getresponse()
            except (OSError, http.client.HTTPException) as error:
                if upstream is not None:
                    try:
                        upstream.close()
                    except Exception:  # noqa: BLE001
                        pass
                last_error = error
                if attempt < proxy.max_retries:
                    backoff = min(10.0, proxy.retry_backoff_base * (2 ** attempt))
                    remaining = min(proxy._remaining_seconds(), request_deadline - time.monotonic()) if math.isfinite(request_deadline) else proxy._remaining_seconds()
                    if remaining > backoff + 0.5:
                        if backoff > 0:
                            time.sleep(backoff)
                        with proxy._lock:
                            proxy.upstream_retries += 1
                            proxy._note("upstream_retries")
                        retries_done += 1
                        continue
                break
            ttfb_ms = round((time.monotonic() - started) * 1000.0, 2)
            if response.status in _RETRYABLE_UPSTREAM_STATUSES and attempt < proxy.max_retries:
                backoff = min(10.0, proxy.retry_backoff_base * (2 ** attempt))
                remaining = min(proxy._remaining_seconds(), request_deadline - time.monotonic()) if math.isfinite(request_deadline) else proxy._remaining_seconds()
                if remaining > backoff + 0.5:
                    try:
                        response.read()
                    except Exception:  # noqa: BLE001
                        pass
                    try:
                        upstream.close()
                    except Exception:  # noqa: BLE001
                        pass
                    if backoff > 0:
                        time.sleep(backoff)
                    with proxy._lock:
                        proxy.upstream_retries += 1
                        proxy._note("upstream_retries")
                    retries_done += 1
                    continue
            return upstream, response, None, retries_done, ttfb_ms
        ttfb_ms = round((time.monotonic() - started) * 1000.0, 2)
        return None, None, last_error, retries_done, ttfb_ms

    # -- non-streaming -----------------------------------------------------
    def _handle_non_streaming(self, method: str, body: bytes) -> None:
        proxy = self.proxy
        started = time.monotonic()
        upstream, response, error, retries_done, ttfb_ms = self._open_with_retry(method, body)
        if error is not None or upstream is None or response is None:
            err = error if error is not None else OSError("upstream_unavailable")
            total_ms = round((time.monotonic() - started) * 1000.0, 2)
            proxy._refund_call()
            proxy._record_upstream_failure(is_timeout=_is_timeout_error(err))
            proxy._record_latency({
                "streaming": False, "status": 502, "ttfb_ms": ttfb_ms,
                "total_ms": total_ms, "retries": retries_done, "error": type(err).__name__,
            })
            self._send_json(502, _error_body(f"upstream_unreachable: {type(err).__name__}", "upstream_error", 502))
            return
        try:
            raw = response.read()
        except (OSError, http.client.HTTPException) as read_error:
            total_ms = round((time.monotonic() - started) * 1000.0, 2)
            proxy._refund_call()
            proxy._record_upstream_failure(is_timeout=_is_timeout_error(read_error))
            proxy._record_latency({
                "streaming": False, "status": 502, "ttfb_ms": ttfb_ms,
                "total_ms": total_ms, "retries": retries_done, "error": type(read_error).__name__,
            })
            self._send_json(502, _error_body(f"upstream_unreachable: {type(read_error).__name__}", "upstream_error", 502))
            return
        finally:
            try:
                upstream.close()
            except Exception:  # noqa: BLE001
                pass
        total_ms = round((time.monotonic() - started) * 1000.0, 2)
        if response.status >= 500:
            proxy._refund_call()
            proxy._record_upstream_failure(is_5xx=True)
            proxy._record_latency({
                "streaming": False, "status": response.status, "ttfb_ms": ttfb_ms,
                "total_ms": total_ms, "retries": retries_done, "error": f"http_{response.status}",
            })
        else:
            proxy._record_upstream_success()
            proxy._record_latency({
                "streaming": False, "status": response.status, "ttfb_ms": ttfb_ms,
                "total_ms": total_ms, "retries": retries_done,
            })
        try:
            decoded = json.loads(raw.decode("utf-8")) if raw else None
        except (UnicodeDecodeError, ValueError):
            decoded = None
        if isinstance(decoded, dict) and isinstance(decoded.get("usage"), dict):
            proxy._record_usage(decoded["usage"])
        capture = proxy._cassette_capture()
        if capture is not None:
            capture.update(status_code=response.status, content_type=response.getheader("Content-Type"),
                           response=raw.decode("utf-8", "surrogateescape"))
        self._forward_headers(response, streaming=False, rewritten_length=len(raw))
        try:
            self.wfile.write(raw)
            self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError):
            pass

    # -- streaming ---------------------------------------------------------
    def _handle_streaming(self, method: str, payload: dict[str, Any], raw_body: bytes) -> None:
        proxy = self.proxy
        started = time.monotonic()
        request_body = raw_body
        header_present = False
        if proxy.inject_stream_usage and not proxy.injected_usage_failed:
            options = payload.get("stream_options")
            if not isinstance(options, dict) or not options.get("include_usage"):
                patched = copy.deepcopy(payload)
                options = dict(patched.get("stream_options") or {}) if isinstance(patched.get("stream_options"), dict) else {}
                options["include_usage"] = True
                patched["stream_options"] = options
                request_body = json.dumps(patched).encode("utf-8")
                header_present = True

        attempted = False
        total_retries = 0
        upstream: http.client.HTTPConnection | None = None
        response: http.client.HTTPResponse | None = None
        ttfb_ms = 0.0
        while True:
            attempted = True
            upstream, response, error, retries_done, ttfb_ms = self._open_with_retry(method, request_body)
            total_retries += retries_done
            if error is not None or upstream is None or response is None:
                err = error if error is not None else OSError("upstream_unavailable")
                total_ms = round((time.monotonic() - started) * 1000.0, 2)
                proxy._refund_call()
                proxy._record_upstream_failure(is_timeout=_is_timeout_error(err))
                proxy._record_latency({
                    "streaming": True, "status": 502, "ttfb_ms": ttfb_ms,
                    "total_ms": total_ms, "retries": total_retries, "error": type(err).__name__,
                })
                self._send_json(502, _error_body(f"upstream_unreachable: {type(err).__name__}",
                                                 "upstream_error", 502))
                return
            if response.status == 400 and header_present and not proxy.injected_usage_failed:
                # Upstream rejected stream_options: strip it, remember, retry once.
                try:
                    response.read()
                except Exception:  # noqa: BLE001
                    pass
                try:
                    upstream.close()
                except Exception:  # noqa: BLE001
                    pass
                proxy.injected_usage_failed = True
                request_body = raw_body
                header_present = False
                continue
            break
        if response.status >= 500:
            proxy._refund_call()
            proxy._record_upstream_failure(is_5xx=True)
        else:
            proxy._record_upstream_success()
        stream_failed, stream_error_name = self._stream_response(
            response, upstream, started=started, ttfb_ms=ttfb_ms, retries_done=total_retries,
        )
        if stream_failed and response.status < 500:
            proxy._record_latency({
                "streaming": True, "status": response.status, "ttfb_ms": ttfb_ms,
                "total_ms": round((time.monotonic() - started) * 1000.0, 2),
                "retries": total_retries, "error": stream_error_name,
            })
        else:
            entry: dict[str, Any] = {
                "streaming": True, "status": response.status, "ttfb_ms": ttfb_ms,
                "total_ms": round((time.monotonic() - started) * 1000.0, 2),
                "retries": total_retries,
            }
            if response.status >= 500:
                entry["error"] = f"http_{response.status}"
            proxy._record_latency(entry)
        try:
            upstream.close()
        except Exception:  # noqa: BLE001
            pass
        if not attempted:  # pragma: no cover - defensive
            self._send_json(500, _error_body("streaming_not_attempted", "proxy_error", 500))

    def _stream_response(
        self,
        response: http.client.HTTPResponse,
        upstream: http.client.HTTPConnection,
        *,
        started: float | None = None,
        ttfb_ms: float | None = None,
        retries_done: int = 0,
    ) -> tuple[bool, str]:
        del started, ttfb_ms, retries_done
        proxy = self.proxy
        self.send_response(response.status)
        for name, value in response.getheaders():
            lower = name.lower()
            if lower in ("transfer-encoding", "connection", "content-length", "content-encoding"):
                continue
            self.send_header(name, value)
        self.send_header("Content-Type", response.getheader("Content-Type", "text/event-stream"))
        self.send_header("Cache-Control", "no-cache")
        self.send_header("Connection", "close")
        self.end_headers()
        self.close_connection = True
        capture = proxy._cassette_capture()
        if capture is not None:
            capture.update(status_code=response.status, response=[],
                           content_type=response.getheader("Content-Type", "text/event-stream"))
        if response.status >= 400:
            # Non-stream error body: forward as-is so the client sees the status.
            try:
                remainder = response.read()
            except Exception:  # noqa: BLE001
                remainder = b""
            if capture is not None:
                capture["response"].append(remainder.decode("utf-8", "surrogateescape"))
            try:
                self.wfile.write(remainder)
                self.wfile.flush()
            except (BrokenPipeError, ConnectionResetError):
                pass
            return False, ""
        sse_data_lines: list[str] = []
        got_any_chunk = False
        try:
            while True:
                line = response.readline()
                if not line:
                    break
                got_any_chunk = True
                proxy.bytes_upstream += len(line)
                if capture is not None:
                    capture["response"].append(line.decode("utf-8", "surrogateescape"))
                # Forward immediately, before any parsing, to preserve latency.
                try:
                    self.wfile.write(line)
                    self.wfile.flush()
                except (BrokenPipeError, ConnectionResetError):
                    break
                proxy.bytes_client += len(line)
                stripped = line.strip()
                if stripped.startswith(b"data:"):
                    sse_data_lines.append(stripped[5:].strip().decode("utf-8", "replace"))
                if not stripped:
                    if sse_data_lines:
                        data = "\n".join(sse_data_lines)
                        sse_data_lines = []
                        if data and data != "[DONE]":
                            try:
                                chunk = json.loads(data)
                            except ValueError:
                                chunk = None
                            if isinstance(chunk, dict) and isinstance(chunk.get("usage"), dict):
                                proxy._record_usage(chunk["usage"])
            # Anything left without a trailing blank line.
            if sse_data_lines:
                data = "\n".join(sse_data_lines)
                if data and data != "[DONE]":
                    try:
                        chunk = json.loads(data)
                    except ValueError:
                        chunk = None
                    if isinstance(chunk, dict) and isinstance(chunk.get("usage"), dict):
                        proxy._record_usage(chunk["usage"])
            return False, ""
        except (OSError, http.client.HTTPException) as stream_err:
            if not got_any_chunk:
                proxy._refund_call()
            proxy._record_upstream_failure(is_timeout=_is_timeout_error(stream_err))
            return True, type(stream_err).__name__


def _error_body(message: str, error_type: str, status: int) -> dict[str, Any]:
    return {"error": {"message": message, "type": error_type, "code": str(status)}}


# ---------------------------------------------------------------------------
# Task bundle extraction / staging / sync
# ---------------------------------------------------------------------------

class TaskBundleError(ValueError):
    """Raised when the unified task spec cannot be validated or staged."""


def _safe_resolve_relative(benchmark_dir: Path, relative: str, authorized: list[str]) -> Path:
    """Resolve a task-relative path and reject escapes."""
    if not relative or os.path.isabs(relative) or relative.startswith(("/", "\\")):
        raise TaskBundleError(f"task file path must be relative: {relative!r}")
    candidate = (benchmark_dir / relative).resolve()
    if not candidate.is_relative_to(benchmark_dir):
        raise TaskBundleError(f"task file escapes benchmark_dir: {relative!r} -> {candidate}")
    # Reject raw ``..`` segments even when they happen to resolve inside the
    # benchmark dir (``a/../Task.md``): the authorized list is relative to the
    # benchmark root and must not traverse.
    if ".." in Path(relative.replace("\\", "/")).parts:
        raise TaskBundleError(f"task file path may not contain '..': {relative!r}")
    if authorized:
        normalized = Path(relative).as_posix().lstrip("./") if relative.startswith("./") else Path(relative).as_posix()
        allowed = {Path(item).as_posix().lstrip("./") if item.startswith("./") else Path(item).as_posix()
                   for item in authorized}
        if normalized not in allowed and not any(normalized == f or normalized.startswith(f + "/") for f in allowed):
            raise TaskBundleError(f"task file {relative!r} is not in the authorized agent_files list")
    return candidate


def find_task_doc(directory: Path | str) -> Path | None:
    """Return ``Task.md`` / ``TASK.md`` / ``task.md`` inside *directory* with its real filename."""
    base = Path(directory)
    if not base.is_dir():
        return None
    by_name = {entry.name: entry for entry in base.iterdir() if entry.is_file()}
    for name in ("Task.md", "TASK.md", "task.md"):
        if name in by_name:
            return by_name[name]
    for name in sorted(by_name):
        if name.lower() == "task.md":
            return by_name[name]
    return None


@dataclass
class TaskBundle:
    benchmark_dir: Path
    files: dict[str, bytes]
    constraints_text: str
    summarize_task_md: str
    target_name: str
    task_doc_name: str = "Task.md"

    @property
    def task_doc_bytes(self) -> bytes:
        if self.task_doc_name in self.files:
            return self.files[self.task_doc_name]
        for rel, data in self.files.items():
            if Path(rel).name.lower() == "task.md":
                return data
        return b""

    @property
    def manifest(self) -> list[dict[str, Any]]:
        return [{"path": rel, "size": len(data),
                 "sha256": hashlib.sha256(data).hexdigest()} for rel, data in sorted(self.files.items())]


def extract_task_bundle(cfg: Any, repo_root: Path | str, *, workspace_target_name: str | None = None) -> TaskBundle:
    """Read and validate the agent-visible files of the unified task spec."""
    try:
        from frontier_eval.tasks.unified.spec import load_unified_task_spec  # type: ignore
    except ImportError as error:  # pragma: no cover - host package missing
        raise TaskBundleError(f"frontier_eval is required to load the unified task spec: {error}") from error
    try:
        spec = load_unified_task_spec(task_cfg=cfg.task, repo_root=Path(repo_root))
    except TypeError:
        spec = load_unified_task_spec(cfg.task, Path(repo_root))  # type: ignore[call-arg]
    benchmark_dir = Path(getattr(spec, "benchmark_dir", "") or "").resolve()
    if not benchmark_dir.is_dir():
        raise TaskBundleError(f"benchmark_dir is not a directory: {benchmark_dir}")
    agent_files = [str(item) for item in (getattr(spec, "agent_files", None) or [])]
    relative_files = list(agent_files)
    existing_doc = next(
        (item.replace("\\", "/").lstrip("./")
         for item in relative_files
         if "/" not in item.replace("\\", "/").lstrip("./") and item.replace("\\", "/").lstrip("./").lower() == "task.md"),
        None,
    )
    if existing_doc is not None and (benchmark_dir / existing_doc).is_file():
        task_doc_name = existing_doc
    else:
        found_doc = find_task_doc(benchmark_dir)
        task_doc_name = found_doc.name if found_doc is not None else "Task.md"
        if existing_doc is None:
            relative_files.insert(0, task_doc_name)
        elif existing_doc != task_doc_name:
            relative_files = [task_doc_name if item.replace("\\", "/").lstrip("./") == existing_doc else item for item in relative_files]
    # Task.md (case-insensitive) is always the root entry; other files must be authorized.
    files: dict[str, bytes] = {}
    for relative in relative_files:
        normalized = relative.replace("\\", "/")
        if normalized.startswith("./"):
            normalized = normalized[2:]
        is_task_doc = normalized == task_doc_name
        authorized = [] if is_task_doc else agent_files
        if is_task_doc and ".." in Path(normalized).parts:
            raise TaskBundleError(f"invalid task file path: {relative!r}")
        source = _safe_resolve_relative(benchmark_dir, normalized, authorized)
        if not source.is_file():
            raise TaskBundleError(f"task file does not exist: {normalized} ({source})")
        files[normalized] = source.read_bytes()
    if task_doc_name not in files:
        raise TaskBundleError("Task.md (or TASK.md/task.md) missing from the task bundle")
    constraints_text = str(getattr(spec, "constraints_text", "") or "")
    summarize = getattr(spec, "summarize_task_md", None)
    summarize_text = ""
    if callable(summarize):
        try:
            summarize_text = str(summarize(files[task_doc_name].decode("utf-8", "replace")) or "")
        except Exception:  # noqa: BLE001 - optional helper
            summarize_text = ""
    target_name = workspace_target_name or task_doc_name
    return TaskBundle(benchmark_dir=benchmark_dir, files=files, constraints_text=constraints_text,
                      summarize_task_md=summarize_text, target_name=target_name,
                      task_doc_name=task_doc_name)


def _chmod_readonly(path: Path) -> None:
    try:
        mode = path.stat().st_mode
        os.chmod(path, mode & ~(stat.S_IWUSR | stat.S_IWGRP | stat.S_IWOTH))
    except OSError:
        pass


def stage_workspace(bundle: TaskBundle, workspace_dir: Path | str,
                    *, target_name: str | None = None) -> Path:
    """Write the bundle under ``<workspace>/task_files`` and make it read-only."""
    workspace = Path(workspace_dir).resolve()
    task_files = workspace / "task_files"
    if task_files.exists():
        # Clear prior staging (may contain read-only entries).
        for root, dirs, files in os.walk(task_files, topdown=False):
            for name in files:
                try:
                    os.chmod(Path(root) / name, stat.S_IWUSR)
                except OSError:
                    pass
            for name in dirs:
                try:
                    os.chmod(Path(root) / name, stat.S_IRWXU)
                except OSError:
                    pass
        shutil.rmtree(task_files, ignore_errors=True)
    task_files.mkdir(parents=True, exist_ok=True)
    for relative, data in bundle.files.items():
        destination = task_files / relative
        destination.parent.mkdir(parents=True, exist_ok=True)
        destination.write_bytes(data)
    # Make files read-only, then directories read-only (bottom-up).
    directories: list[Path] = []
    for root, dirs, files in os.walk(task_files):
        for name in files:
            _chmod_readonly(Path(root) / name)
        for name in dirs:
            directories.append(Path(root) / name)
    directories.append(task_files)
    for directory in sorted(directories, key=lambda p: len(p.parts), reverse=True):
        _chmod_readonly(directory)
    root_target = workspace / bundle.target_name
    if not root_target.exists():
        root_target.write_bytes(bundle.task_doc_bytes)
    return task_files


def build_clean_slate_stub(initial_path: Path | str) -> str:
    """Build an interface-only stub from ``initial_path``.

    Extracts only top-level ``def``/``async def``/``class`` signatures (and
    their docstrings) via stdlib ``ast``, stripping incumbent implementation
    bodies, module-level constants/arrays, and incumbent helper imports.
    Falls back to a minimal comment stub for non-Python or unparseable files.
    """
    path = Path(initial_path)
    if path.suffix != ".py" or not path.exists():
        return "# Clean-slate stub: implement a new formulation from the task specification and ./task_files/.\n"
    import ast
    import copy
    try:
        source = path.read_text(encoding="utf-8")
        tree = ast.parse(source)
    except Exception:  # noqa: BLE001
        return "# Clean-slate stub: implement a new formulation from the task specification and ./task_files/.\n"

    stub_nodes: list[ast.stmt] = []

    def _stub_body(orig_body: list[ast.stmt]) -> list[ast.stmt]:
        body: list[ast.stmt] = []
        if orig_body and isinstance(orig_body[0], ast.Expr) and isinstance(orig_body[0].value, ast.Constant) and isinstance(orig_body[0].value.value, str):
            body.append(copy.deepcopy(orig_body[0]))
        body.append(ast.Raise(
            exc=ast.Call(
                func=ast.Name(id="NotImplementedError", ctx=ast.Load()),
                args=[ast.Constant(value="implement clean-slate formulation")],
                keywords=[],
            ),
            cause=None,
        ))
        return body

    for node in tree.body:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            if node.name.startswith("_"):
                continue
            fn_copy = copy.deepcopy(node)
            fn_copy.body = _stub_body(node.body)
            fn_copy.decorator_list = []
            stub_nodes.append(fn_copy)
        elif isinstance(node, ast.ClassDef):
            if node.name.startswith("_"):
                continue
            cls_copy = copy.deepcopy(node)
            cls_copy.decorator_list = []
            cls_body: list[ast.stmt] = []
            if node.body and isinstance(node.body[0], ast.Expr) and isinstance(node.body[0].value, ast.Constant) and isinstance(node.body[0].value.value, str):
                cls_body.append(copy.deepcopy(node.body[0]))
            for item in node.body:
                if isinstance(item, (ast.FunctionDef, ast.AsyncFunctionDef)):
                    if item.name.startswith("_") and not (item.name.startswith("__") and item.name.endswith("__")):
                        continue
                    m_copy = copy.deepcopy(item)
                    m_copy.body = _stub_body(item.body)
                    m_copy.decorator_list = []
                    cls_body.append(m_copy)
            if not cls_body:
                cls_body.append(ast.Pass())
            cls_copy.body = cls_body
            stub_nodes.append(cls_copy)

    if not stub_nodes:
        return "# Clean-slate stub: implement a new formulation from the task specification and ./task_files/.\n"
    header = (
        "# Interface-only clean-slate stub generated from the initial artifact.\n"
        "# Incumbent implementation bodies and constants were intentionally omitted.\n"
        "# Implement a fresh formulation from the task specification and ./task_files/.\n\n"
    )
    return header + ast.unparse(ast.Module(body=stub_nodes, type_ignores=[])) + "\n"


def sync_parent_to_workspace(parent_path: Path | str, workspace_target: Path | str) -> Path:
    """Copy ``parent_path`` onto ``workspace_target`` only (never deletes others)."""
    source = Path(parent_path)
    target = Path(workspace_target)
    if not source.exists():
        raise FileNotFoundError(f"parent artifact not found: {source}")
    target.parent.mkdir(parents=True, exist_ok=True)
    if target.is_dir():
        raise IsADirectoryError(f"workspace target is a directory: {target}")
    if target.exists():
        try:
            os.chmod(target, target.stat().st_mode | stat.S_IWUSR)
        except OSError:
            pass
    if source.is_dir():
        for root, _dirs, files in os.walk(source):
            for name in files:
                src_file = Path(root) / name
                rel = src_file.relative_to(source)
                dst_file = target / rel
                dst_file.parent.mkdir(parents=True, exist_ok=True)
                if dst_file.exists():
                    try:
                        os.chmod(dst_file, dst_file.stat().st_mode | stat.S_IWUSR)
                    except OSError:
                        pass
                shutil.copy2(src_file, dst_file)
    else:
        shutil.copy2(source, target)
    return target


def mirror_archive(candidates_dir: Path | str, archive_dir: Path | str) -> Path:
    """Read-only snapshot of the candidate archive directory."""
    source = Path(candidates_dir)
    target = Path(archive_dir)
    target.mkdir(parents=True, exist_ok=True)
    reenable_archive_methods(target)
    if source.is_dir():
        for root, dirs, files in os.walk(source):
            rel_root = Path(root).relative_to(source)
            destination_root = target / rel_root
            destination_root.mkdir(parents=True, exist_ok=True)
            dirs[:] = [d for d in dirs if d not in ("__pycache__",)]
            for name in files:
                src_file = Path(root) / name
                dst_file = destination_root / name
                if dst_file.exists():
                    try:
                        os.chmod(dst_file, dst_file.stat().st_mode | stat.S_IWUSR)
                    except OSError:
                        pass
                shutil.copy2(src_file, dst_file)
    directories: list[Path] = []
    for root, dirs, files in os.walk(target):
        for name in files:
            _chmod_readonly(Path(root) / name)
        for name in dirs:
            directories.append(Path(root) / name)
    directories.append(target)
    for directory in sorted(directories, key=lambda p: len(p.parts), reverse=True):
        _chmod_readonly(directory)
    return target


def _write_readonly_copy(source: Path | str, target: Path | str) -> Path:
    """Copy ``source`` onto ``target`` and mark the copy read-only.

    An existing read-only target (or a read-only parent directory, e.g. the
    archive snapshot produced by :func:`mirror_archive`) is temporarily made
    writable and restored afterwards; the target file keeps its read-only bit.
    """
    src = Path(source)
    dst = Path(target)
    dst.parent.mkdir(parents=True, exist_ok=True)
    parent_mode = dst.parent.stat().st_mode
    parent_was_readonly = not (parent_mode & stat.S_IWUSR)
    if parent_was_readonly:
        try:
            os.chmod(dst.parent, parent_mode | stat.S_IWUSR)
        except OSError:
            pass
    try:
        if dst.exists():
            try:
                os.chmod(dst, dst.stat().st_mode | stat.S_IWUSR)
            except OSError:
                pass
        shutil.copy2(src, dst)
        _chmod_readonly(dst)
    finally:
        if parent_was_readonly:
            try:
                os.chmod(dst.parent, parent_mode)
            except OSError:
                pass
    return dst


def write_best_anchor(archive_dir: Path | str, target_name: str, candidate_path: Path | str) -> Path:
    """Maintain ``./.archive/best<ext>``: a read-only copy of the best verified candidate."""
    source = Path(candidate_path)
    if not source.exists():
        raise FileNotFoundError(f"best candidate not found: {source}")
    target = Path(archive_dir) / ("best" + Path(target_name).suffix)
    return _write_readonly_copy(source, target)


def backup_workspace_draft(workspace_target: Path | str, archive_dir: Path | str,
                           iteration: int) -> Path | None:
    """Preserve ``workspace_target`` as ``./.archive/last_draft_iter<N><ext>`` before an overwrite."""
    source = Path(workspace_target)
    if not source.exists() or not source.is_file():
        return None
    target = Path(archive_dir) / f"last_draft_iter{int(iteration)}{source.suffix}"
    return _write_readonly_copy(source, target)


def reenable_archive_methods(archive_dir: Path | str) -> None:
    """Restore write permission on archive directories (needed before adding a new anchor file)."""
    archive = Path(archive_dir)
    if not archive.is_dir():
        return
    for root, dirs, _files in os.walk(archive):
        base = Path(root)
        try:
            os.chmod(base, base.stat().st_mode | stat.S_IWUSR)
        except OSError:
            pass
        for name in dirs:
            directory = base / name
            try:
                os.chmod(directory, directory.stat().st_mode | stat.S_IWUSR)
            except OSError:
                pass


# ---------------------------------------------------------------------------
# FrontierEvalTracker
# ---------------------------------------------------------------------------

def summarize_usage_cost(
    usage: Mapping[str, Any],
    *,
    env: Mapping[str, str] | None = None,
) -> dict[str, Any]:
    """Summarize tokens and cost without masquerading unpriced runs as $0.00."""
    source_env = os.environ if env is None else env

    def _num(key: str) -> int:
        val = usage.get(key)
        return int(val) if isinstance(val, (int, float)) and not isinstance(val, bool) and val > 0 else 0

    input_tokens = _num("prompt_tokens") or _num("input_tokens") or _num("input")
    output_tokens = _num("completion_tokens") or _num("output_tokens") or _num("output")
    cached_tokens = _num("cached_tokens") or _num("cache_read_input_tokens") or _num("cacheRead")
    total_tokens = _num("total_tokens") or _num("totalTokens") or (input_tokens + output_tokens)

    raw_reported = usage.get("reported_cost_usd")
    if not (isinstance(raw_reported, (int, float)) and not isinstance(raw_reported, bool) and raw_reported > 0):
        cost_obj = usage.get("cost")
        raw_reported = cost_obj.get("total") if isinstance(cost_obj, Mapping) else usage.get("cost_usd")
    reported_cost = (
        round(float(raw_reported), 6)
        if isinstance(raw_reported, (int, float)) and not isinstance(raw_reported, bool) and raw_reported > 0
        else None
    )

    def _rate(name: str) -> float:
        raw = source_env.get(name)
        if not raw:
            return 0.0
        try:
            val = float(raw)
            return val if val > 0 else 0.0
        except ValueError:
            return 0.0

    in_rate = _rate("HARNESS_INPUT_COST_PER_1M")
    out_rate = _rate("HARNESS_OUTPUT_COST_PER_1M")
    cache_rate = _rate("HARNESS_CACHED_COST_PER_1M")
    estimated_cost: float | None = None
    if reported_cost is not None:
        status = "reported"
        effective_cost: float | None = reported_cost
    elif in_rate > 0 or out_rate > 0 or cache_rate > 0:
        billable_in = max(0, input_tokens - cached_tokens) if cache_rate > 0 else input_tokens
        estimated_cost = round(
            (billable_in * in_rate + cached_tokens * cache_rate + output_tokens * out_rate) / 1_000_000.0, 6
        )
        status = "estimated"
        effective_cost = estimated_cost
    else:
        status = "unpriced"
        effective_cost = None

    return {
        "input_tokens": input_tokens,
        "output_tokens": output_tokens,
        "cached_tokens": cached_tokens,
        "total_tokens": total_tokens,
        "cost_status": status,
        "reported_cost_usd": reported_cost,
        "estimated_cost_usd": estimated_cost,
        "effective_cost_usd": effective_cost,
    }


def _median(values: Iterable[float]) -> float:
    ordered = sorted(float(v) for v in values)
    if not ordered:
        raise ValueError("median of empty values")
    middle = len(ordered) // 2
    if len(ordered) % 2:
        return ordered[middle]
    return (ordered[middle - 1] + ordered[middle]) / 2


def _jsonl_append(path: Path, record: Mapping[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("a", encoding="utf-8") as handle:
        handle.write(json.dumps(record, ensure_ascii=False, sort_keys=True) + "\n")


def _write_json(path: Path, payload: Mapping[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = path.with_suffix(path.suffix + ".tmp")
    temp.write_text(json.dumps(payload, ensure_ascii=False, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    temp.replace(path)


def _validate_int_rule(name: str, value: Any, *, positive: bool = False, minimum: int = 0) -> int:
    if isinstance(value, bool) or not isinstance(value, int):
        try:
            converted = int(value)
        except (TypeError, ValueError) as error:
            raise ValueError(f"{name} must be an integer, got {value!r}") from error
        if float(value) != converted:
            raise ValueError(f"{name} must be an integer, got {value!r}")
        value = converted
    if positive and value <= 0:
        raise ValueError(f"{name} must be a positive integer, got {value}")
    if value < minimum:
        raise ValueError(f"{name} must be >= {minimum}, got {value}")
    return value


def _git_revision_meta(repo_root: Path) -> dict[str, Any]:
    """Best-effort git state snapshot for run_meta.json (never raises)."""
    import subprocess

    def run(args: list[str]) -> str | None:
        try:
            completed = subprocess.run(["git", *args], cwd=str(repo_root), capture_output=True,
                                       text=True, timeout=15)
        except (OSError, subprocess.SubprocessError):
            return None
        return completed.stdout.strip() if completed.returncode == 0 else None

    head = run(["rev-parse", "HEAD"])
    branch = run(["rev-parse", "--abbrev-ref", "HEAD"])
    status = run(["status", "--porcelain"])
    return {
        "git_head": head,
        "git_branch": branch,
        "git_dirty": bool(status),
        "worktree_path": str(Path(repo_root).resolve()),
    }


def _harness_revision_meta(output_dir: Path) -> dict[str, Any]:
    """Git state of the checkout ``autoresearch_pi`` was imported from (never raises)."""
    import subprocess

    meta: dict[str, Any] = {}
    try:
        import autoresearch_pi

        module_file = Path(autoresearch_pi.__file__).resolve()
        meta["module_file"] = str(module_file)
        # An installed copy is not a source checkout: walking up would report whatever repo encloses the venv.
        if module_file.parents[1].name != "src":
            return meta
        root = module_file.parents[2]
        revision = _git_revision_meta(root)
        meta.update({key: revision[key] for key in ("git_head", "git_branch", "git_dirty", "worktree_path")})
        if meta["git_head"] is None:
            meta["git_dirty"] = None
        if not meta["git_dirty"]:
            return meta

        def git(*args: str) -> bytes:
            return subprocess.run(["git", *args], cwd=str(root), capture_output=True,
                                  timeout=60, check=True).stdout

        status = git("status", "--porcelain", "-z", "--untracked-files=all")
        meta["untracked_files"] = [entry[3:].decode("utf-8", "replace")
                                   for entry in status.split(b"\0") if entry.startswith(b"?? ")]
        diff = git("diff", "--binary", "--no-ext-diff", "--no-textconv", "HEAD")
        (output_dir / "harness_dirty.diff").write_bytes(diff)
        meta["diff_file"] = "harness_dirty.diff"
        meta["diff_sha256"] = hashlib.sha256(diff).hexdigest()
    except Exception:  # noqa: BLE001
        pass
    return meta


@dataclass
class EvaluationSample:
    """One scored (or rejected) evaluation returned by the evaluator."""

    score: float | None
    baseline: float | None = None
    valid: bool = True
    decision: str | None = None
    evaluation_source: str | None = None
    diagnostic: Any = None
    metrics: dict[str, Any] = field(default_factory=dict)
    evaluator_used: str | None = None
    baseline_before: float | None = None
    baseline_after: float | None = None
    noise: bool = False
    saturation: bool = False
    artifact_sha256: str | None = None
    outcome: str | None = None  # "valid" | "validation" | "infra" | "infra_fault"
    comparison: dict[str, Any] = field(default_factory=dict)
    # optional metadata carried through from the submission record
    candidate: str | None = None
    eval_host_load: dict[str, Any] | None = None
    public_breakdown: dict[str, Any] | None = None

    @classmethod
    def from_mapping(cls, raw: Mapping[str, Any] | Any) -> "EvaluationSample":
        def get(key: str, default: Any = None) -> Any:
            return _cfg_get(raw, key, default)

        return cls(
            score=get("score", None),
            baseline=get("baseline", None),
            valid=bool(get("valid", get("score") is not None)),
            decision=get("decision", None),
            evaluation_source=get("evaluation_source", None),
            diagnostic=get("validation_diagnostic", get("diagnostic", None)),
            metrics=dict(get("metrics", {}) or {}),
            evaluator_used=get("evaluator_used", None),
            baseline_before=get("baseline_before", None),
            baseline_after=get("baseline_after", None),
            noise=bool(get("noise", False)),
            saturation=bool(get("saturation", False)),
            artifact_sha256=get("artifact_sha256", get("sha256", None)),
            outcome=get("outcome", None),
            comparison=dict(get("comparison", None) or get("paired", None) or {}),
            candidate=get("candidate", None),
            eval_host_load=get("eval_host_load", None),
            public_breakdown=get("public_breakdown", None),
        )


class FrontierEvalTracker:
    """Paired-evaluation, confirmation, retest, plateau and stop rules.

    Typical use (all decisions are made before the caller evaluates):

    ``plan = tracker.plan_evaluation(sha256, parent, cached=...)`` returns a
    dict with ``action`` in ``{"evaluate", "skip"}``; for ``evaluate`` the
    caller evaluates each artifact and feeds results back via
    :meth:`record_evaluation(record, sample)` (artifacts keyed by
    ``artifact_sha256``).  A *record* is the submission dict with at least
    ``sha256``; the caller may include ``parent``, ``duplicate_of``,
    ``candidate_bytes``, ``process_request_id``, ``model_calls``, ``usage``
    etc. which are copied into ``history.jsonl``.

    Phase mapping (mirrors ``algorithm.py``):
    1. ``paired_evaluation`` → score = relative score from paired baselines.
    2. ``best_confirmation_evaluations`` → a strictly improving score is
       re-evaluated up to that many total observations under a re-confirmed
       baseline pair; the median is authoritative; a confirmation with score
       ≤ current best rejects the candidate.
    3. ``same_artifact_scores`` / ``best_confidence`` → per-artifact spread
       records and the best artifact confirmation record.
    4. ``artifact_retests`` → one retest per artifact (bounded by total and
       per-artifact limits) after a non-improving, non-evaluator rejection.
    5. ``plateau_switch_after`` → parent selection cycles root + archive while
       the streak of non-improving scored evaluations is at/above the switch.
    6. ``no_progress_stop_rounds`` → stop when the streak is at/above the
       threshold and there is noise or saturation.
    7. ``initial_hash`` integrity → the first evaluated artifact hash is
       pinned in ``run_meta.json`` and re-checked before confirmations.
    """

    def __init__(
        self,
        output_dir: Path | str,
        *,
        repo_root: Path | str | None = None,
        target_score: float | None = None,
        paired_evaluation: bool = True,
        best_confirmation_evaluations: int = 1,
        max_artifact_retests: int = 0,
        max_retests_per_artifact: int = 0,
        plateau_switch_after: int = 2,
        no_progress_stop_rounds: int = 0,
        max_keep_draft_without_improvement: int = 0,
        block_duplicate_submissions: bool = True,
        max_consecutive_duplicates: int | None = None,
        calibration_mode: bool = False,
        initial_artifact: Path | str | None = None,
        model: str | None = None,
        evolution_arm: str = "pure_meta",
        iterations: int | None = None,
        run_meta: Mapping[str, Any] | None = None,
    ) -> None:
        self.output_dir = Path(output_dir)
        self.output_dir.mkdir(parents=True, exist_ok=True)
        self.history_path = self.output_dir / "history.jsonl"
        self.result_path = self.output_dir / "result.json"
        self.run_meta_path = self.output_dir / "run_meta.json"
        self.paired_evaluation = bool(paired_evaluation)
        self.best_confirmation_evaluations = _validate_int_rule(
            "best_confirmation_evaluations", best_confirmation_evaluations, positive=True)
        self.max_artifact_retests = _validate_int_rule("max_artifact_retests", max_artifact_retests)
        self.max_retests_per_artifact = _validate_int_rule("max_retests_per_artifact", max_retests_per_artifact)
        self.plateau_switch_after = _validate_int_rule("plateau_switch_after", plateau_switch_after)
        self.no_progress_stop_rounds = _validate_int_rule("no_progress_stop_rounds", no_progress_stop_rounds)
        self.max_keep_draft_without_improvement = _validate_int_rule(
            "max_keep_draft_without_improvement", max_keep_draft_without_improvement)
        self.block_duplicate_submissions = bool(block_duplicate_submissions)
        self.calibration_mode = bool(calibration_mode)
        explicit_limit_passed = max_consecutive_duplicates is not None
        self.max_consecutive_duplicates = max(0, int(
            max_consecutive_duplicates if max_consecutive_duplicates is not None else 1))
        if calibration_mode and "max_consecutive_duplicates" not in (run_meta or {}) \
                and not explicit_limit_passed:
            # calibration runs record duplicates but never stop on them
            self.max_consecutive_duplicates = 0
        self.target_score = float(target_score) if target_score is not None else None
        self.initial_artifact = Path(initial_artifact).resolve() if initial_artifact else None
        self.evolution_arm = evolution_arm
        self.iterations = iterations
        self.model = model

        # Historical-compat state (attribute names follow algorithm.py).
        self.best_candidate: str | None = None
        self.best_score: float | None = None
        self.best_metrics: dict[str, Any] = {}
        self.best_hash: str | None = None
        self.best_confidence: dict[str, Any] | None = None
        self.initial_hash: str | None = None
        self.initial_hash_ak: Path | None = None
        self.init_integrity_ok = True
        self.init_integrity_detail = ""
        self.model_calls = 0
        self.failed_model_calls = 0
        self.attempted_iterations = 0
        self.evaluated_candidates = 0
        self.unique_evaluated_candidates = 0
        self.duplicate_evaluated_candidates = 0
        self.artifact_retests = 0
        self.confirmation_evaluations = 0
        self.plateau_switches = 0
        self.archive_dir: Path | None = None
        self.target_name: str | None = None
        self.no_progress_streak = 0
        self.keep_draft_no_improve_streak = 0
        self.artifact_scores: dict[str, list[float]] = {}
        self.artifact_relative_scores: dict[str, list[float]] = {}
        self.artifact_records: dict[str, dict[str, Any]] = {}
        self.submissions: dict[str, Any] = {}
        self.semantic_submissions: dict[str, str] = {}
        self.rejected_hashes: set[str] = set()
        self.evaluated_hashes: dict[str, Any] = {}
        self.artifact_retest_counts: dict[str, int] = {}
        self.retests_used: dict[str, int] = {}
        self.usage: dict[str, Any] = {}
        self.started_at = time.time()
        self.stop_reason: str | None = None
        self.stop_detail: str = ""
        self.completed = False
        self.last_candidate_hash: str | None = None
        self.last_candidate: str | None = None
        self.last_candidate_regular_score: float | None = None
        self.last_candidate_has_noise: bool = False
        self._consecutive_duplicates = 0
        self._pending_retest: dict[str, Any] | None = None
        self._pending_confirmation: dict[str, Any] | None = None
        self._pending_retest_hash: str | None = None
        self.pending_parent_relative: float | None = None

        self.run_meta: dict[str, Any] = {
            "measurement_conditions": {
                "paired_evaluation": self.paired_evaluation,
                "block_duplicate_submissions": self.block_duplicate_submissions,
                "max_consecutive_duplicates": self.max_consecutive_duplicates,
                "best_confirmation_evaluations": self.best_confirmation_evaluations,
                "max_artifact_retests": self.max_artifact_retests,
                "max_retests_per_artifact": self.max_retests_per_artifact,
                "no_progress_stop_rounds": self.no_progress_stop_rounds,
                "plateau_switch_after": self.plateau_switch_after,
                "target_score": self.target_score,
            },
            "model": model,
            "evolution_arm": evolution_arm,
            "iterations": iterations,
            "paired_evaluation": self.paired_evaluation,
            "started_at": self.started_at,
        }
        if repo_root is not None:
            try:
                self.run_meta["git"] = _git_revision_meta(Path(repo_root))
            except Exception:  # noqa: BLE001
                self.run_meta["git"] = {}
        self.run_meta["harness"] = _harness_revision_meta(self.output_dir)
        if run_meta:
            self.run_meta.update(dict(run_meta))
        self.run_meta_initial = copy.deepcopy(self.run_meta)
        self._write_run_meta()

    # -- persistence -------------------------------------------------------
    def _write_run_meta(self) -> None:
        meta = dict(self.run_meta)
        meta["initial_hash"] = self.initial_hash
        meta["initial_hash_ak"] = str(self.initial_hash_ak) if self.initial_hash_ak else None
        meta["initial_hash_integrity"] = {"ok": self.init_integrity_ok, "detail": self.init_integrity_detail}
        _write_json(self.run_meta_path, meta)

    def _write_result(self) -> None:
        payload = {
            "best_candidate": self.best_candidate,
            "best_score": self.best_score,
            "best_metrics": self.best_metrics,
            "model_calls": self.model_calls,
            "evolution_arm": self.evolution_arm,
            "planned_iterations": self.iterations,
            "attempted_iterations": self.attempted_iterations,
            "evaluated_candidates": self.evaluated_candidates,
            "unique_evaluated_candidates": self.unique_evaluated_candidates,
            "duplicate_evaluated_candidates": self.duplicate_evaluated_candidates,
            "artifact_retests": self.artifact_retests,
            "confirmation_evaluations": self.confirmation_evaluations,
            "best_confidence": self.best_confidence,
            "plateau_switches": self.plateau_switches,
            "plateau_switch_after": self.plateau_switch_after,
            "plateau_active": self.is_plateau_active(),
            "initial_hash": self.initial_hash,
            "completed": self.completed,
            "stop_reason": self.stop_reason,
            "stop_detail": self.stop_detail,
            "usage": self.usage,
            "cost_summary": summarize_usage_cost(self.usage),
            "failed_model_calls": self.failed_model_calls,
            "elapsed_seconds": round(time.time() - self.started_at, 3),
        }
        _write_json(self.result_path, payload)

    def write_history(self, record: Mapping[str, Any]) -> None:
        _jsonl_append(self.history_path, record)

    def finish(self, stop_reason: str, stop_detail: str = "", *, completed: bool = True) -> dict[str, Any]:
        self.stop_reason = stop_reason
        self.stop_detail = stop_detail
        self.completed = completed
        self._write_result()
        self._write_run_meta()
        return self.snapshot()

    def snapshot(self) -> dict[str, Any]:
        return {
            "best_candidate": self.best_candidate,
            "best_score": self.best_score,
            "best_metrics": self.best_metrics,
            "model_calls": self.model_calls,
            "attempted_iterations": self.attempted_iterations,
            "evaluated_candidates": self.evaluated_candidates,
            "unique_evaluated_candidates": self.unique_evaluated_candidates,
            "duplicate_evaluated_candidates": self.duplicate_evaluated_candidates,
            "artifact_retests": self.artifact_retests,
            "confirmation_evaluations": self.confirmation_evaluations,
            "best_confidence": self.best_confidence,
            "plateau_switches": self.plateau_switches,
            "no_progress_streak": self.no_progress_streak,
            "initial_hash": self.initial_hash,
            "stop_reason": self.stop_reason,
            "completed": self.completed,
        }

    # -- model usage -------------------------------------------------------
    def record_model_usage(self, calls: int = 0, usage: Mapping[str, Any] | None = None,
                           failed: int = 0) -> None:
        self.model_calls += int(calls)
        self.failed_model_calls += int(failed)
        if usage:
            for key, value in usage.items():
                if isinstance(value, (int, float)) and not isinstance(value, bool):
                    if key in ("cost_usd", "total_cost"):
                        if value > 0:
                            self.usage["reported_cost_usd"] = round(
                                float(self.usage.get("reported_cost_usd", 0.0)) + float(value), 6
                            )
                    else:
                        self.usage[key] = int(self.usage.get(key, 0)) + int(value)
            prompt_details = usage.get("prompt_tokens_details")
            if isinstance(prompt_details, Mapping):
                cached = prompt_details.get("cached_tokens")
                if isinstance(cached, (int, float)) and not isinstance(cached, bool):
                    self.usage["cached_tokens"] = int(self.usage.get("cached_tokens", 0)) + int(cached)
            cache_read = usage.get("cache_read_input_tokens")
            if isinstance(cache_read, (int, float)) and not isinstance(cache_read, bool):
                self.usage["cached_tokens"] = int(self.usage.get("cached_tokens", 0)) + int(cache_read)
            cost_obj = usage.get("cost")
            if isinstance(cost_obj, Mapping):
                raw_cost = cost_obj.get("total")
                if isinstance(raw_cost, (int, float)) and not isinstance(raw_cost, bool) and raw_cost > 0:
                    self.usage["reported_cost_usd"] = round(
                        float(self.usage.get("reported_cost_usd", 0.0)) + float(raw_cost), 6
                    )

    # -- rules -------------------------------------------------------------
    def same_artifact_scores(self, artifact_sha256: str) -> dict[str, Any] | None:
        observations = list(self.artifact_scores.get(artifact_sha256, []))
        if not observations:
            return None
        by_score: dict[float, int] = {}
        for score in observations:
            by_score[score] = by_score.get(score, 0) + 1
        return {"observations": len(observations), "min": min(observations),
                "max": max(observations), "scores": by_score}

    def score_median(self, artifact_sha256: str) -> float | None:
        observations = list(self.artifact_scores.get(artifact_sha256, []))
        if not observations:
            return None
        return _median(observations)

    def _score_from_sample(self, sample: EvaluationSample) -> tuple[float | None, float | None]:
        """Return (absolute_score, relative_score) for a valid sample."""
        if sample.score is None:
            return None, None
        score = float(sample.score)
        if not self.paired_evaluation:
            return score, score
        before = sample.baseline_before if sample.baseline_before is not None else sample.baseline
        after = sample.baseline_after if sample.baseline_after is not None else before
        if before is None or after is None:
            return score, score
        baseline = _median([float(before), float(after)])
        if baseline == 0:
            return score, score
        return score, score / baseline

    def plan_evaluation(self, sha256: str, *, cached: bool = False,
                        parent: str | None = None, retest_reason: str = "",
                        equivalence_key: str | None = None) -> dict[str, Any]:
        """Decide what to do with an incoming submission artifact.

        Returns a dict with ``action`` (``"evaluate"`` | ``"skip"``),
        ``reason``, ``kind`` (``"main"`` | ``"retest"`` | ``"duplicate"`` |
        ``"stop"``), ``parent``, ``artifact_sha256`` and, when skipping, a
        ``record`` ready to write to ``history.jsonl``.  This is the pure
        decision (no state mutation): duplicate handling with the explicit
        ``retest_reason`` budget mirrors ``algorithm.py`` (an already
        evaluated hash is a duplicate; an explicit retest reason within the
        retest budget allows the duplicate to be evaluated as a retest).
        ``note_submission`` remains the stateful submission gate and should
        be used together with ``record_evaluation``.
        """
        if self.stop_reason is not None:
            return {"action": "skip", "reason": self.stop_reason, "kind": "stop", "artifact_sha256": sha256}
        reason_text = str(retest_reason or "").strip()[:500]
        duplicate_of = None
        if sha256 in self.submissions or sha256 in self.evaluated_hashes:
            if self._root_hash() != sha256:
                duplicate_of = (self.evaluated_hashes.get(sha256)
                                or self.submissions.get(sha256)
                                or self.best_candidate or sha256)
        if duplicate_of is None:
            semantic_of = None
            eq = str(equivalence_key or "").strip()[:200]
            if eq and eq in self.semantic_submissions and self.semantic_submissions[eq] != sha256:
                semantic_of = self.semantic_submissions[eq]
            return {"action": "evaluate", "reason": "new_submission", "kind": "main",
                    "artifact_sha256": sha256, "parent": parent,
                    **({"duplicate_kind": "duplicate:semantic", "duplicate_of": semantic_of,
                        "semantic_duplicate": True} if semantic_of else {})}
        retest_allowed = bool(reason_text) and self._can_retest(sha256)
        record = {
            "iteration": self.attempted_iterations,
            "candidate": None,
            "sha256": sha256,
            "duplicate_of": duplicate_of,
            "duplicate_kind": "duplicate:byte",
            "parent": parent,
            "valid": False,
            "decision": "duplicate_submission",
            "evaluation_source": "precheck_rejection",
            "retested": retest_allowed,
            **({"retest_reason": reason_text} if retest_allowed else {}),
            **({"retest_rejected": True} if reason_text and not retest_allowed else {}),
            "no_progress_streak": self.no_progress_streak,
        }
        plan: dict[str, Any] = {
            "action": "skip", "reason": "duplicate_submission", "kind": "duplicate",
            "artifact_sha256": sha256, "parent": parent, "duplicate_of": duplicate_of,
            "duplicate_kind": "duplicate:byte",
            "record": record,
        }
        if retest_allowed:
            self.retests_used[sha256] = self.retests_used.get(sha256, 0) + 1
            self.artifact_retest_counts[sha256] = self.artifact_retest_counts.get(sha256, 0) + 1
            self.artifact_retests += 1
            self._pending_retest = {"sha256": sha256, "reason": reason_text, "parent": parent}
            plan["retest_allowed"] = True
            plan["retest_reason"] = reason_text
        return plan

    def retest_budget_summary(self) -> dict[str, Any]:
        """Expose the retest budget to the proposal payload."""
        return {
            "allow_artifact_retest": self.artifact_retests < self.max_artifact_retests,
            "retested_artifact_hashes": [
                sha for sha, count in self.artifact_retest_counts.items()
                if count >= self.max_retests_per_artifact
            ],
            "remaining_artifact_retests": max(0, self.max_artifact_retests - self.artifact_retests),
        }

    def evaluated_artifact_hashes(self) -> dict[str, Any]:
        return dict(self.evaluated_hashes)

    def _can_retest(self, sha256: str) -> bool:
        return (self.max_artifact_retests > 0 and self.max_retests_per_artifact > 0
                and self.artifact_retests < self.max_artifact_retests
                and self.retests_used.get(sha256, 0) < self.max_retests_per_artifact)

    def _reserve_retest(self, sha256: str, reason: str, parent: str | None) -> dict[str, Any]:
        self.retests_used[sha256] = self.retests_used.get(sha256, 0) + 1
        self.artifact_retest_counts[sha256] = self.artifact_retest_counts.get(sha256, 0) + 1
        self.artifact_retests += 1
        context = {"sha256": sha256, "reason": reason, "parent": parent}
        self._pending_retest = context
        return context

    def _pin_initial_hash(self, sha256: str, *, baseline: bool = False) -> None:
        """Pin the baseline artifact hash on the first evaluation.

        Only the *baseline* evaluation (index 0, ``baseline=True``) is subject
        to integrity: the first pinned hash wins, and a different baseline
        evaluation afterwards flags an integrity failure.  Later candidates,
        confirmations and retests naturally carry different hashes.
        """
        if self.initial_hash is None:
            self.initial_hash = sha256
            self._root_hash_cache = sha256
            self._write_run_meta()
            return
        if baseline and sha256 != self.initial_hash:
            # Integrity check: the pinned initial artifact must not be silently replaced.
            self.init_integrity_ok = False
            self.init_integrity_detail = f"initial_hash {self.initial_hash} != current {sha256}"
            self._write_run_meta()

    def best_parent(self) -> str | None:
        return self.best_candidate

    # -- submission lifecycle ---------------------------------------------
    def note_submission(self, record: Mapping[str, Any]) -> dict[str, Any]:
        """Record a submitted candidate before any evaluation.

        Handles duplicate-submission blocking (same sha256 as the previous
        submission, ``block_duplicate_submissions``) or routes the artifact
        to a known pending confirmation / retest.  Returns a plan dict with
        ``action`` in ``{"evaluate", "skip"}``, ``kind`` in ``{"main",
        "confirmation", "retest", "duplicate"}``, ``parent``,
        ``artifact_sha256`` and optionally a history ``record`` for skips.
        """
        sha256 = str(_cfg_get(record, "sha256", ""))
        if not sha256:
            raise ValueError("record needs a sha256")
        if self.stop_reason is not None:
            return {"action": "skip", "reason": self.stop_reason, "kind": "stop", "artifact_sha256": sha256}
        root_sha = self._root_hash()
        retest_reason = str(_cfg_get(record, "retest_reason", "") or "").strip()[:500]
        equivalence_raw = _cfg_get(record, "equivalence_key", None) or _cfg_get(record, "execution_identity", None)
        equivalence_key = str(equivalence_raw).strip()[:200] if equivalence_raw else ""
        execution_identity = equivalence_key or sha256
        semantic_prior = self.semantic_submissions.get(equivalence_key) if equivalence_key else None
        # Pending confirmation / retest of a known artifact first: a re-submitted
        # candidate under confirmation is the confirmation evaluation, not a
        # duplicate.  The root artifact (index 0) is never a "duplicate".
        pending_confirmation = self._pending_confirmation
        if (pending_confirmation is not None and pending_confirmation.get("sha256") == sha256
                and self.best_confirmation_evaluations > 1
                and len(self.artifact_relative_scores.get(sha256, [])) < self.best_confirmation_evaluations):
            self._consecutive_duplicates = 0
            self._pending_confirmation = None
            return {"action": "evaluate", "reason": "confirmation", "kind": "confirmation",
                    "artifact_sha256": sha256, "parent": pending_confirmation.get("parent")}
        pending_retest = self._pending_retest
        if pending_retest is not None and pending_retest.get("sha256") == sha256:
            self._consecutive_duplicates = 0
            # The pending retest is consumed by the evaluation itself (so the
            # evaluation entry is marked retested); do not clear it here.
            explicit_retest = bool(retest_reason)
            retest_plan = {"action": "evaluate", "reason": pending_retest.get("reason", "retest"),
                           "kind": "retest", "artifact_sha256": sha256,
                           "parent": pending_retest.get("parent")}
            if not explicit_retest:
                # A re-submission without an explicit retest reason while a
                # retest is pending is routed once to the retest evaluation.
                self.submissions[sha256] = _cfg_get(record, "candidate_path", sha256)
            return retest_plan
        duplicate_of = self.submissions.get(sha256)
        if duplicate_of is not None and self.attempted_iterations == 0 and not self.artifact_scores and (
            sha256 == root_sha or (self.initial_hash is not None and sha256 == self.initial_hash)
        ):
            duplicate_of = None  # only the first baseline evaluation is exempt
        if duplicate_of is not None:
            self._consecutive_duplicates += 1
            self.duplicate_evaluated_candidates += 1
            retest_allowed = False
            retest_reason_out = ""
            if retest_reason and self._can_retest(sha256):
                retest_allowed = True
                retest_reason_out = retest_reason
                self._reserve_retest(sha256, retest_reason, _cfg_get(record, "parent", None))
            else:
                self.no_progress_streak += 1
            duplicate = {
                "iteration": self.attempted_iterations,
                "candidate": _cfg_get(record, "candidate_path", None) or _cfg_get(record, "candidate", None),
                "submission": _cfg_get(record, "submission", None),
                "process_request_id": _cfg_get(record, "process_request_id", None),
                "sha256": sha256,
                "duplicate_of": duplicate_of,
                "duplicate_kind": "duplicate:byte",
                "candidate_bytes": _cfg_get(record, "candidate_bytes", None),
                "parent": _cfg_get(record, "parent", None),
                "valid": False,
                "decision": "duplicate_submission",
                "evaluation_source": "precheck_rejection",
                "paired": None,
                "retested": retest_allowed,
                **({"retest_reason": retest_reason_out} if retest_allowed else {}),
                **({"retest_rejected": True} if retest_reason and not retest_allowed else {}),
                **({"duplicate_observed": True} if self.calibration_mode else {}),
                "duplicate_streak": self._consecutive_duplicates,
                "no_progress_streak": self.no_progress_streak,
            }
            self.write_history(duplicate)
            stop = (self.max_consecutive_duplicates > 0
                    and self._consecutive_duplicates >= self.max_consecutive_duplicates)
            if stop:
                self.stop_reason = "duplicate_plateau_circuit_breaker"
                self.stop_detail = (f"{self._consecutive_duplicates} consecutive duplicate submissions "
                                    f"of {duplicate_of}")
                self.completed = True
                self._write_result()
            plan = {"action": "skip", "reason": "duplicate_submission_stop" if stop else "duplicate_submission",
                    "kind": "duplicate", "artifact_sha256": sha256, "duplicate_of": duplicate_of,
                    "duplicate_kind": "duplicate:byte",
                    "retest_reason": retest_reason_out or None, "record": duplicate}
            if retest_allowed:
                plan["retest_allowed"] = True
            if stop:
                plan["stop"] = True
            self.semantic_submissions.setdefault(execution_identity, duplicate_of)
            return plan
        self._consecutive_duplicates = 0
        self.submissions[sha256] = _cfg_get(record, "candidate_path", sha256)
        self.semantic_submissions.setdefault(execution_identity, str(self.submissions[sha256]))
        semantic_of = semantic_prior if semantic_prior is not None and semantic_prior != sha256 else None
        return {"action": "evaluate", "reason": "new_submission", "kind": "main",
                "artifact_sha256": sha256, "parent": _cfg_get(record, "parent", None),
                **({"duplicate_kind": "duplicate:semantic", "duplicate_of": semantic_of,
                    "semantic_duplicate": True} if semantic_of else {})}

    def _root_hash(self) -> str | None:
        data = getattr(self, "_root_hash_cache", None)
        if data is not None or self.initial_artifact is None:
            return data
        try:
            data = hashlib.sha256(self.initial_artifact.read_bytes()).hexdigest()
        except OSError:
            data = None
        self._root_hash_cache = data
        return data

    def has_confirmation(self) -> bool:
        return self._pending_confirmation is not None

    def pending_confirmation(self) -> dict[str, Any] | None:
        return dict(self._pending_confirmation) if self._pending_confirmation else None

    def pending_retest(self) -> dict[str, Any] | None:
        return dict(self._pending_retest) if self._pending_retest else None

    def is_plateau_active(self) -> bool:
        return bool(self.plateau_switch_after > 0 and self.no_progress_streak >= self.plateau_switch_after)

    def _update_keep_draft_streak(self, parent_selection: Mapping[str, Any] | None, *, progressed: bool) -> None:
        if progressed:
            self.keep_draft_no_improve_streak = 0
            return
        if not isinstance(parent_selection, Mapping):
            return
        applied = parent_selection.get("applied")
        if applied in ("keep_draft", "latest"):
            self.keep_draft_no_improve_streak += 1
        elif applied not in (None, ""):
            self.keep_draft_no_improve_streak = 0

    def status(self) -> dict[str, Any]:
        return {
            "stop": self.stop_reason,
            "best_score": self.best_score,
            "best_candidate": self.best_candidate,
            "no_progress_streak": self.no_progress_streak,
            "keep_draft_no_improve_streak": self.keep_draft_no_improve_streak,
            "plateau_switch_after": self.plateau_switch_after,
            "plateau_active": self.is_plateau_active(),
            "plateau_switches": self.plateau_switches,
            "evaluated": self.evaluated_candidates,
            "retests": self.artifact_retests,
            "confirmations": self.confirmation_evaluations,
            "model_calls": self.model_calls,
        }

    def _diverse_parent(self, *, plateau_active: bool) -> dict[str, Any] | None:
        """Select an evaluated alternative by structural distance from the best.

        Missing/unparseable snapshots are not treated as novel. The caller
        retains the existing best/plateau behavior if no comparable archive
        candidate exists. This operator only runs when the Agent asks for it.
        """
        best = self.artifact_records.get(self.best_hash or "", {})
        best_struct = best.get("structure")
        if not isinstance(best_struct, Mapping) or "parse_error" in best_struct or "symbols" not in best_struct:
            return None
        best_features = _structure_features(best_struct)
        alternatives = []
        for sha, record in self.artifact_records.items():
            if sha == self.best_hash or record.get("score") is None:
                continue
            struct = record.get("structure")
            if not isinstance(struct, Mapping) or "parse_error" in struct or "symbols" not in struct:
                continue
            features = _structure_features(struct)
            union = features | best_features
            distance = 1 - len(features & best_features) / len(union) if union else 0.0
            if distance > 0:
                alternatives.append((distance, float(record["score"]), sha, record))
        if not alternatives:
            return None
        distance, _, sha, record = sorted(alternatives, key=lambda item: (-item[0], -item[1], item[2]))[0]
        result = {"parent": sha, "reason": "structural_diversity", "requested": "diverse",
                  "applied": "archive", "candidate": record.get("candidate") or sha,
                  "score": record["score"], "structure_distance": round(distance, 3),
                  "no_progress_streak": self.no_progress_streak, "plateau_active": plateau_active,
                  "parent_sha256": sha}
        return result

    def select_parent_for_submission(self, index: int,
                                     *, selection: str | None = "best") -> dict[str, Any]:
        """Parent selection with plateau switching.

        ``index`` is the 1-based submission index (index 1 is the initial
        copy / root).  With ``plateau_switch_after > 0`` and
        ``no_progress_streak >= plateau_switch_after`` the parent rotates
        over the root artifact and the non-best archive entries (highest
        score first, matching ``algorithm.py``'s ``sorted(archive,
        key=lambda e: (-e["score"], e["path"]))`` order minus the current
        best and duplicate hashes).  ``parent_selection`` mirrors
        ``algorithm.py``'s dict: ``reason``, ``requested``, ``applied``,
        ``candidate``, ``score``, ``no_progress_streak``, ``switch_index``.
        """
        plateau_active = self.is_plateau_active()
        if index <= 1:
            return {"parent": None, "reason": "root", "applied": "root", "candidate": None,
                    "score": None, "no_progress_streak": self.no_progress_streak,
                    "plateau_active": plateau_active}
        requested = selection or "best"
        if requested in ("keep_draft", "latest"):
            if (plateau_active and self.max_keep_draft_without_improvement > 0
                    and self.keep_draft_no_improve_streak >= self.max_keep_draft_without_improvement):
                released_streak = self.keep_draft_no_improve_streak
                self.keep_draft_no_improve_streak = 0
                switched = self._plateau_parent(requested)
                switched["plateau_keep_draft_released"] = True
                switched["released_from"] = requested
                switched["keep_draft_no_improve_streak"] = released_streak
                return switched
            # Keep the current workspace draft: no parent sync, the agent keeps
            # building on its own unfinished multi-iteration draft.
            result = {"parent": None, "reason": "keep_draft", "applied": requested,
                      "candidate": "workspace", "score": None,
                      "no_progress_streak": self.no_progress_streak, "requested": requested,
                      "plateau_active": plateau_active}
            if plateau_active:
                result["plateau_suppressed_by"] = requested
            return result
        if requested == "diverse":
            diverse = self._diverse_parent(plateau_active=plateau_active)
            if diverse is not None:
                self.last_parent_selection = dict(diverse)
                return diverse
        if requested in ("best", "diverse") and plateau_active:
            return self._plateau_parent(requested)
        if self.best_candidate is not None:
            return {"parent": self.best_candidate, "reason": "best", "applied": "best",
                    "candidate": self.best_candidate, "score": self.best_score,
                    "no_progress_streak": self.no_progress_streak,
                    "requested": requested,
                    "plateau_active": plateau_active}
        return {"parent": None, "reason": "root", "applied": "root", "candidate": None,
                "score": None, "no_progress_streak": self.no_progress_streak,
                "requested": requested,
                "plateau_active": plateau_active}

    def _plateau_parent(self, requested: str = "best") -> dict[str, Any]:
        candidates: list[dict[str, Any]] = [{"candidate": None, "score": None, "kind": "root"}]
        seen: set[str] = set()
        for sha, record in sorted(self.artifact_records.items(),
                                  key=lambda item: (-(item[1].get("score") or 0.0), item[0])):
            if sha == self.best_hash or sha in seen:
                continue
            seen.add(sha)
            candidates.append({"candidate": sha, "score": record.get("score"), "kind": "archive",
                               "name": record.get("candidate")})
        self.plateau_switches += 1
        chosen = candidates[(self.plateau_switches - 1) % len(candidates)]
        parent = chosen["candidate"]
        name = chosen.get("name") or parent or "root"
        selection = {
            "parent": parent,
            "reason": "plateau_exploration",
            "requested": requested,
            "applied": chosen["kind"],
            "candidate": name if chosen["kind"] == "archive" else "root",
            "score": chosen["score"],
            "no_progress_streak": self.no_progress_streak,
            "switch_index": self.plateau_switches - 1,
            "parent_sha256": parent,
            "plateau_active": True,
        }
        self.last_parent_selection = dict(selection)
        return selection

    def plan_parent(self, index: int, *, selection: str = "best") -> dict[str, Any]:
        """Non-mutating preview of the parent for submission ``index``."""
        plateau_active = self.is_plateau_active()
        if index <= 1:
            return {"parent": None, "reason": "root", "applied": "root", "candidate": None,
                    "score": None, "no_progress_streak": self.no_progress_streak,
                    "plateau_active": plateau_active}
        requested = selection or "best"
        if requested in ("keep_draft", "latest"):
            if (plateau_active and self.max_keep_draft_without_improvement > 0
                    and self.keep_draft_no_improve_streak >= self.max_keep_draft_without_improvement):
                candidates: list[dict[str, Any]] = [{"candidate": None, "score": None, "kind": "root"}]
                for sha, record in sorted(self.artifact_records.items(),
                                          key=lambda item: (-(item[1].get("score") or 0.0), item[0])):
                    if sha == self.best_hash:
                        continue
                    candidates.append({"candidate": sha, "score": record.get("score"), "kind": "archive"})
                switch_index = self.plateau_switches
                chosen = candidates[switch_index % len(candidates)]
                return {"parent": chosen["candidate"], "reason": "plateau_exploration",
                        "requested": requested, "applied": chosen["kind"],
                        "score": chosen["score"], "no_progress_streak": self.no_progress_streak,
                        "switch_index": switch_index, "plateau_active": True,
                        "plateau_keep_draft_released": True, "released_from": requested,
                        "keep_draft_no_improve_streak": self.keep_draft_no_improve_streak}
            result = {"parent": None, "reason": "keep_draft", "applied": requested,
                      "candidate": "workspace", "score": None,
                      "no_progress_streak": self.no_progress_streak, "requested": requested,
                      "plateau_active": plateau_active}
            if plateau_active:
                result["plateau_suppressed_by"] = requested
            return result
        if requested == "diverse":
            diverse = self._diverse_parent(plateau_active=plateau_active)
            if diverse is not None:
                return diverse
        if requested in ("best", "diverse") and plateau_active:
            candidates: list[dict[str, Any]] = [{"candidate": None, "score": None, "kind": "root"}]
            for sha, record in sorted(self.artifact_records.items(),
                                      key=lambda item: (-(item[1].get("score") or 0.0), item[0])):
                if sha == self.best_hash:
                    continue
                candidates.append({"candidate": sha, "score": record.get("score"), "kind": "archive"})
            switch_index = self.plateau_switches
            chosen = candidates[switch_index % len(candidates)]
            return {"parent": chosen["candidate"], "reason": "plateau_exploration",
                    "requested": requested, "applied": chosen["kind"],
                    "score": chosen["score"], "no_progress_streak": self.no_progress_streak,
                    "switch_index": switch_index,
                    "plateau_active": True}
        if self.best_candidate is not None:
            return {"parent": self.best_candidate, "reason": "best", "applied": "best",
                    "candidate": self.best_candidate, "score": self.best_score,
                    "no_progress_streak": self.no_progress_streak, "requested": requested,
                    "plateau_active": plateau_active}
        return {"parent": None, "reason": "root", "applied": "root", "candidate": None,
                "score": None, "no_progress_streak": self.no_progress_streak,
                "requested": requested,
                "plateau_active": plateau_active}

    def record_evaluation(self, record: Mapping[str, Any], sample: EvaluationSample | Mapping[str, Any] | Any,
                          *, parent_selection: Mapping[str, Any] | None = None) -> dict[str, Any]:
        """Record one evaluation sample for ``record`` (submission dict) and
        return the ``history.jsonl`` entry written.

        Semantics mirror ``algorithm.py``:

        * index 0 (first evaluation) is the initial copy: its relative score
          is always 1.0 when paired, it is accepted without confirmation and
          never a duplicate; later evaluations of the same sha256 are
          observations for the artifact's confidence interval.
        * ``best_confirmation_evaluations > 1`` (``k``): an artifact that
          prospectively improves on the best must collect ``k`` relative
          observations; while ``len < k`` the decision is
          ``confirmation_pending`` and the aggregate (median) is not yet
          committed (the previous best stays).  When ``len >= k`` the
          aggregate median is compared to ``best_score``: strictly greater
          commits the artifact (``confirmed`` / ``accepted``).
        * same-artifact observations are bounded: no evaluation is made for
          an artifact that already has ``>= k`` observations unless it is an
          approved retest.
        * a new evaluation of an artifact with positive observations and a
          finite non-improving aggregate increments ``no_progress_streak``;
          any ``improved`` evaluation resets it.
        * ``no_progress_stop_rounds > 0``: once the streak reaches the limit
          the stop fires only when the evidence is noise or saturation
          (``sample.noise`` / ``sample.saturation``, target reached, or two
          identical observations of one artifact / recent valid scores
          within ``1e-9``); otherwise the streak is reset and evolution
          continues.  Fires ``stop_reason = "no_progress_noise_or_saturation"``.
        * a retest consumes the reserved budget in ``pending_retest`` and
          rescues the artifact only if the retest scores.
        """
        if not isinstance(sample, EvaluationSample):
            sample = EvaluationSample.from_mapping(sample)
        sha256 = str(_cfg_get(record, "sha256", "") or sample.artifact_sha256 or "")
        if not sha256:
            raise ValueError("record needs a sha256")
        is_initial = self.attempted_iterations == 0 and self._root_hash() in (None, sha256)
        if not is_initial:
            self.attempted_iterations += 1
        is_retest = self._pending_retest is not None and self._pending_retest.get("sha256") == sha256
        retest_reason = self._pending_retest.get("reason") if is_retest else None
        retest_parent = self._pending_retest.get("parent") if is_retest else None
        if is_retest:
            self._pending_retest = None
        # Only the first evaluation (index 0) is the baseline: it pins the
        # initial hash and is subject to integrity checks.
        self._pin_initial_hash(sha256, baseline=is_initial)

        duplicate_of = self.submissions.get(sha256)
        if duplicate_of is not None and is_initial:
            duplicate_of = None  # only the first baseline evaluation is exempt
        prior_observations = len(self.artifact_scores.get(sha256, []))
        is_confirmation_observation = prior_observations > 0 and not is_retest
        if not is_retest and sha256 not in self.submissions:
            self.submissions[sha256] = _cfg_get(record, "candidate_path", None) or sha256

        entry: dict[str, Any] = {
            "iteration": self.attempted_iterations,
            "candidate": None,
            "submission": _cfg_get(record, "submission", None),
            "process_request_id": _cfg_get(record, "process_request_id", None),
            "sha256": sha256,
            **({"duplicate_of": duplicate_of} if duplicate_of is not None else {}),
            "candidate_bytes": _cfg_get(record, "candidate_bytes", None),
            "parent": self._parent_text(_cfg_get(record, "parent", None)),
            "hypothesis": _cfg_get(record, "hypothesis", None),
            "model_calls": _cfg_get(record, "model_calls", None),
            "proposal_usage": _cfg_get(record, "proposal_usage", None),
            "metrics": dict(sample.metrics or {}),
            "paired": sample.comparison if sample.comparison else None,
            "valid": bool(sample.valid),
            "decision": sample.decision,
            "evaluation_source": sample.evaluation_source,
            "validation_diagnostic": sample.diagnostic,
            "evaluator_used": sample.evaluator_used,
            "artifact_sha256": sha256,
            "score": None,
            "improved": False,
            "score_record_improved": False,
            "best_score_before": self.best_score,
            "best_score_after": self.best_score,
            "retested": is_retest,
            "retest_reason": retest_reason,
            "retest_rejected": False,
            "no_progress_streak": self.no_progress_streak,
        }
        if sample.eval_host_load is not None:
            entry["eval_host_load"] = dict(sample.eval_host_load)
        if sample.public_breakdown is not None:
            entry["public_breakdown"] = dict(sample.public_breakdown)
        entry["candidate"] = (_cfg_get(record, "candidate_path", None)
                              or _cfg_get(record, "candidate", None)
                              or sample.candidate
                              or (self.evaluated_hashes.get(sha256) if not is_initial else None))
        if parent_selection:
            entry["parent_selection"] = dict(parent_selection)
        if is_retest and retest_parent is not None and entry["parent"] is None:
            entry["parent"] = self._parent_text(retest_parent)

        if sample.decision == "precheck_rejection":
            return self._finish_rejected(entry, record, sha256, is_retest, "precheck_rejection")
        if not sample.valid and sample.outcome == "validation" and not is_retest:
            # Validation (schema/precheck) rejection: not a scored sample, but
            # it still earns a retest of the same artifact within budget.
            entry["valid"] = False
            entry["decision"] = entry["decision"] or "rejected"
            entry["evaluation_source"] = entry["evaluation_source"] or "precheck_rejection"
            self.rejected_hashes.add(sha256)
            entry["no_progress_streak"] = self.no_progress_streak
            if (self._can_retest(sha256) and sha256 not in self.retests_used
                    and self.max_retests_per_artifact > 0):
                self._reserve_retest(sha256, "validation_retest",
                                     _cfg_get(record, "parent", None))
            self.evaluate_stop(entry)
            self.write_history(entry)
            self._write_result()
            return entry
        if sample.outcome == "infra_fault" or sample.evaluation_source == "infra_fault":
            entry["decision"] = entry["decision"] or "infra_fault"
            entry["evaluation_source"] = "infra_fault"
            self.failed_model_calls += 1
            self.write_history(entry)
            self._write_result()
            return entry

        valid = (bool(sample.valid) and sample.outcome in (None, "valid")
                 and sample.decision != "precheck_rejection")
        absolute, relative = self._score_from_sample(sample) if valid else (None, None)
        if valid and (absolute is None or relative is None):
            valid = False

        if not valid:
            outcome = sample.outcome or "evaluator"
            entry["decision"] = entry["decision"] or (
                "rejected" if outcome in ("validation", "evaluator") else "evaluator_rejected")
            entry["evaluation_source"] = entry["evaluation_source"] or (
                "precheck_rejection" if outcome == "validation" else "evaluator")
            if is_retest:
                entry["retest_rejected"] = True
                entry["retested"] = True
            self.rejected_hashes.add(sha256)
            if outcome == "validation":
                # Schema/validation rejections never increment the streak.
                entry["no_progress_streak"] = self.no_progress_streak
            elif outcome in ("evaluator",) or sample.outcome is None:
                self.no_progress_streak += 1
                self._update_keep_draft_streak(parent_selection, progressed=False)
                entry["no_progress_streak"] = self.no_progress_streak
            if not is_retest and outcome != "infra_fault" and self._can_retest(sha256) \
                    and sha256 not in self.retests_used:
                self._reserve_retest(sha256, "validation_retest",
                                     _cfg_get(record, "parent", None))
            self._pending_confirmation = None if self._pending_confirmation and \
                self._pending_confirmation.get("sha256") == sha256 else self._pending_confirmation
            self.evaluate_stop(entry)
            self.write_history(entry)
            self._write_result()
            return entry

        assert absolute is not None and relative is not None
        observations = self.artifact_scores.setdefault(sha256, [])
        relative_observations = self.artifact_relative_scores.setdefault(sha256, [])
        observations.append(absolute)
        relative_observations.append(relative)
        is_root = is_initial
        if sha256 not in self.artifact_records:
            self.unique_evaluated_candidates += 1
            self.artifact_records[sha256] = {
                "candidate": entry["candidate"],
                "path": entry["candidate"],
                "score": None,
                "metrics": dict(sample.metrics or {}),
                "sha256": sha256,
                "parent": entry["parent"],
                "structure": _cfg_get(record, "structure", None),
            }
        else:
            self.artifact_records[sha256]["metrics"] = dict(sample.metrics or {})
            if self.artifact_records[sha256].get("structure") is None:
                self.artifact_records[sha256]["structure"] = _cfg_get(record, "structure", None)
        self.evaluated_hashes.setdefault(sha256, entry["candidate"])
        if is_confirmation_observation:
            self.confirmation_evaluations += 1
        if is_retest:
            entry["retested"] = True

        self.last_candidate_hash = sha256
        self.last_candidate = _cfg_get(record, "candidate_path", None) or entry["candidate"] or self.last_candidate
        self.last_candidate_has_noise = bool(sample.noise)
        entry["noise"] = bool(sample.noise)
        entry["saturation"] = bool(sample.saturation)
        entry["regular_score"] = absolute
        entry["relative_score"] = relative
        self._last_unique_hash = sha256
        self._last_duplicate_of = duplicate_of
        self._last_is_retest = is_retest
        self._last_is_confirmation = is_confirmation_observation
        self._last_root_eval = is_root
        self._last_counted_for_streak = False
        entry = self._apply_scored(entry, record, sha256, sample, absolute, relative,
                                   confirmation_kind="retest" if is_retest else None)
        self.write_history(entry)
        self._write_result()
        return entry

    def _parent_text(self, value: Any) -> Any:
        return str(value) if isinstance(value, Path) else value

    def _finish_rejected(self, entry: dict[str, Any], record: Mapping[str, Any], sha256: str,
                         is_retest: bool, reason: str) -> dict[str, Any]:
        entry["valid"] = False
        entry["decision"] = "rejected"
        entry["evaluation_source"] = "precheck_rejection"
        self.rejected_hashes.add(sha256)
        entry["no_progress_streak"] = self.no_progress_streak
        if is_retest:
            entry["retest_rejected"] = True
        else:
            # A validation rejection (schema/precheck, not infra) earns one
            # retest of the same artifact within the retest budgets.
            if (self._can_retest(sha256) and sha256 not in self.retests_used
                    and self.max_retests_per_artifact > 0):
                self._reserve_retest(sha256, "validation_retest",
                                     _cfg_get(record, "parent", None))
        self.evaluate_stop(entry)
        self.write_history(entry)
        self._write_result()
        return entry

    def _apply_scored(self, entry: dict[str, Any], record: Mapping[str, Any], sha256: str,
                      sample: EvaluationSample, absolute: float, relative: float,
                      *, confirmation_kind: str | None) -> dict[str, Any]:
        """Apply ``algorithm.py``'s prospective/confirmation/aggregate rules."""
        observations = self.artifact_scores[sha256]
        relative_observations = self.artifact_relative_scores[sha256]
        k = self.best_confirmation_evaluations
        is_root = bool(getattr(self, "_last_root_eval", False))
        archive = self._archive_entries()
        record_high = False
        aggregate: float | None = None
        confirmed = True
        prospective = False

        if is_root:
            # Baseline artifact: relative score is 1.0 (paired) / absolute when
            # unpaired; accepted as the first best without confirmation.
            aggregate = 1.0 if self.paired_evaluation else absolute
            entry["score"] = aggregate
            record_high = True
            confirmed = True
            self.artifact_records[sha256]["score"] = aggregate
            self._commit_best(entry, sha256, aggregate, sample, relative_observations, k, confirmed)
            entry["decision"] = "accepted"
            entry["improved"] = True
            entry["same_artifact_scores"] = self.same_artifact_scores(sha256)
            entry["artifact_confidence"] = dict(self.best_confidence or {})
            entry["best_score_after"] = self.best_score
            self._reset_last(entry)
            return entry

        # Prospective: a finite relative score above the current best, or the
        # median of the observations so far above it.
        if relative_observations:
            med = _median(relative_observations)
            prospective = (self.best_score is None or relative > self.best_score
                           or (math.isfinite(med) and med > self.best_score))
        aggregate = relative if (len(relative_observations) == 1 or k <= 1) \
            else _median(relative_observations)
        confirmed = len(relative_observations) >= k
        pending_confirmation = self._pending_confirmation
        awaiting = (pending_confirmation is not None
                    and pending_confirmation.get("sha256") == sha256)
        entry["same_artifact_scores"] = self.same_artifact_scores(sha256)
        entry["artifact_confidence"] = {
            "k": len(relative_observations),
            "observations": len(relative_observations),
            "aggregate_score": aggregate,
            "min": min(relative_observations),
            "max": max(relative_observations),
            "spread": max(relative_observations) - min(relative_observations),
            "confirmed": bool(confirmed),
        }

        if prospective and len(relative_observations) < k and (awaiting or k > 1):
            # Collect more observations before committing a new best.
            entry["score"] = aggregate
            entry["decision"] = "confirmation_pending"
            entry["improved"] = False
            self.artifact_records[sha256]["score"] = aggregate
            self._pending_confirmation = {"sha256": sha256, "candidate": entry["candidate"],
                                          "parent": entry["parent"], "parent_relative": None}
            entry["best_score_after"] = self.best_score
            self._reset_last(entry)
            return entry

        self._pending_confirmation = None
        if confirmed and prospective and (self.best_score is None or aggregate > self.best_score):
            record_high = True
            self.artifact_records[sha256]["score"] = aggregate
            self._commit_best(entry, sha256, aggregate, sample, relative_observations, k, confirmed)
            entry["score"] = aggregate
            entry["decision"] = "confirmed" if len(relative_observations) >= k and k > 1 else "accepted"
            entry["improved"] = True
            entry["best_score_after"] = self.best_score
            self._reset_last(entry)
            return entry

        # Not a new best: record the aggregate, update noise/saturation
        # streak bookkeeping.
        if self.artifact_records[sha256].get("score") is None:
            self.artifact_records[sha256]["score"] = aggregate
        entry["score"] = aggregate
        entry["decision"] = "rejected_no_improvement" if confirmed else "confirmation_rejected"
        entry["improved"] = False
        entry["best_score_after"] = self.best_score
        if not is_root and not self._last_counted_for_streak and (confirmed or not prospective):
            self.no_progress_streak += 1
            self._update_keep_draft_streak(entry.get("parent_selection"), progressed=False)
            self._last_counted_for_streak = True
            entry["no_progress_streak"] = self.no_progress_streak
        self.evaluate_stop(entry)
        self._reset_last(entry)
        return entry

    def _archive_entries(self) -> list[dict[str, Any]]:
        """Archive view matching ``algorithm.py``'s list (path, score, sha256)."""
        entries = []
        for sha, record in self.artifact_records.items():
            if record.get("score") is None:
                continue
            entries.append({"path": record.get("path") or record.get("candidate"),
                            "score": record.get("score"), "sha256": sha,
                            "candidate": record.get("candidate")})
        return entries

    def record_failure(self, record: Mapping[str, Any]) -> dict[str, Any]:
        """Record a non-evaluation failure (precheck/schema/agent stop)."""
        sha256 = str(_cfg_get(record, "sha256", "") or "")
        entry: dict[str, Any] = {
            "iteration": self.attempted_iterations,
            "candidate": _cfg_get(record, "candidate_path", None),
            "submission": _cfg_get(record, "submission", None),
            "process_request_id": _cfg_get(record, "process_request_id", None),
            "sha256": sha256 or None,
            "candidate_bytes": _cfg_get(record, "candidate_bytes", None),
            "parent": self._parent_text(_cfg_get(record, "parent", None)),
            "hypothesis": _cfg_get(record, "hypothesis", None),
            "model_calls": _cfg_get(record, "model_calls", None),
            "proposal_usage": _cfg_get(record, "proposal_usage", None),
            "metrics": {},
            "paired": None,
            "valid": False,
            "decision": _cfg_get(record, "decision", "rejected"),
            "evaluation_source": "precheck_rejection",
            "validation_diagnostic": _cfg_get(record, "validation_diagnostic", None),
            "precheck_checks": _cfg_get(record, "precheck_checks", None),
            "precheck_request_id": _cfg_get(record, "precheck_request_id", None),
            "evaluator_used": None,
            "artifact_sha256": sha256 or None,
            "score": None,
            "improved": False,
            "best_score_before": self.best_score,
            "best_score_after": self.best_score,
            "retested": False,
            "retest_reason": None,
            "retest_rejected": False,
            "no_progress_streak": self.no_progress_streak,
        }
        self.attempted_iterations += 1
        self.evaluated_candidates += 1
        if sha256:
            self.rejected_hashes.add(sha256)
        self.evaluate_stop(entry)
        self.write_history(entry)
        return entry

    def note_no_submission(
        self,
        iteration: int,
        summary: str,
        diagnostic: str = "",
        *,
        parent_selection: Mapping[str, Any] | None = None,
    ) -> dict[str, Any]:
        """Record a unit that ended without a submission and advance no-progress accounting."""
        self.attempted_iterations += 1
        self.no_progress_streak += 1
        self._update_keep_draft_streak(parent_selection, progressed=False)
        entry: dict[str, Any] = {
            "iteration": int(iteration),
            "sha256": None,
            "parent": (parent_selection.get("parent") if isinstance(parent_selection, Mapping) else None),
            "decision": "no_submission",
            "valid": False,
            "improved": False,
            "score": None,
            "relative_score": None,
            "best_score_before": self.best_score,
            "best_score_after": self.best_score,
            "no_progress_streak": self.no_progress_streak,
            "plateau_active": self.is_plateau_active(),
            "summary": summary,
            "validation_diagnostic": diagnostic,
        }
        if parent_selection:
            entry["parent_selection"] = dict(parent_selection)
        self.evaluate_stop(entry)
        self.write_history(entry)
        self._write_result()
        return entry

    def note_infra_error(
        self,
        iteration: int,
        summary: str,
        diagnostic: str = "",
        *,
        parent_selection: Mapping[str, Any] | None = None,
    ) -> dict[str, Any]:
        """Record an upstream/provider infra failure without advancing task progress or iteration counters."""
        entry: dict[str, Any] = {
            "iteration": int(iteration),
            "sha256": None,
            "parent": (parent_selection.get("parent") if isinstance(parent_selection, Mapping) else None),
            "decision": "environment_error",
            "infra_error": True,
            "valid": False,
            "improved": False,
            "score": None,
            "relative_score": None,
            "best_score_before": self.best_score,
            "best_score_after": self.best_score,
            "no_progress_streak": self.no_progress_streak,
            "plateau_active": self.is_plateau_active(),
            "summary": summary,
            "validation_diagnostic": diagnostic,
        }
        if parent_selection:
            entry["parent_selection"] = dict(parent_selection)
        self.write_history(entry)
        self._write_result()
        return entry

    def evaluate_stop(self, entry: Mapping[str, Any]) -> bool:
        """Update ``no_progress_stop_rounds`` state and set ``stop_reason``.

        Mirrors ``algorithm.py``: after a non-improving valid evaluation the
        streak is checked against ``no_progress_stop_rounds``; the stop only
        fires when noise or saturation is evidenced, otherwise the streak is
        reset.  Returns True when this call triggered the stop.
        """
        if not self.no_progress_stop_rounds or self.no_progress_streak < self.no_progress_stop_rounds:
            return False
        if self.completed and self.stop_reason == "no_progress_noise_or_saturation":
            return False
        evidence_entry = dict(entry) if isinstance(entry, Mapping) else {}
        if self.last_candidate_has_noise:
            evidence_entry["noise"] = True
        noise_ok, saturation_ok, detail = self._stop_evidence(evidence_entry)
        if not (noise_ok or saturation_ok):
            self.no_progress_streak = 0
            return False
        self.stop_reason = "no_progress_noise_or_saturation"
        self.stop_detail = (f"{detail}; no_progress_streak={self.no_progress_streak}; "
                            f"best_score={self.best_score}")
        self.completed = True
        self.write_history({
            "kind": "bounded_early_stop",
            "reason": "sustained_no_progress_with_noise_or_saturation",
            "detail": self.stop_detail,
            "iteration": self.attempted_iterations,
            "no_progress_streak": self.no_progress_streak,
            "best_score": self.best_score,
            "best_candidate": self.best_candidate,
        })
        self._write_result()
        return True

    def _stop_evidence(self, entry: Mapping[str, Any]) -> tuple[bool, bool, str]:
        noise = bool(entry.get("noise")) if isinstance(entry, Mapping) else False
        saturation = bool(entry.get("saturation")) if isinstance(entry, Mapping) else False
        recent: list[float] = []
        for relative in self.artifact_relative_scores.values():
            recent.extend(relative[-self.no_progress_stop_rounds:])
        # A majority of the last window being repeat observations of the same
        # artifact is the noise/saturation signal (the second observation of a
        # candidate already shows evaluation noise); before confirmations the
        # streak simply resets.
        if recent:
            window = recent[-self.no_progress_stop_rounds:]
            repeated = len(window) - len(set(round(v, 9) for v in window))
            # evidence requires a window whose majority are repeat
            # observations of the SAME artifact (len(window) > repeated * 2)
            if len(window) > repeated * 2 and repeated > 0:
                spread = max(window) - min(window)
                if spread <= 1e-9:
                    saturation = True
                else:
                    # same no-progress plateau but repeated evaluations
                    # fluctuate: evaluation noise evidence.
                    noise = True
        detail = f"noise={noise} saturation={saturation}"
        return noise, saturation, detail

    def _reset_last(self, entry: dict[str, Any]) -> None:
        self._last_root_eval = False
        self._last_unique_hash = None
        self._last_duplicate_of = None
        self._last_is_retest = False
        self._last_is_confirmation = False

    def _commit_best(self, entry: dict[str, Any], sha256: str, aggregate: float,
                     sample: EvaluationSample, relative_observations: list[float],
                     k: int, confirmed: bool) -> None:
        entry["best_score_before"] = self.best_score
        self.best_candidate = entry.get("candidate")
        self.best_hash = sha256
        self.best_score = aggregate
        self.best_metrics = dict(sample.metrics or {})
        self.best_confidence = {
            "k": len(relative_observations),
            "observations": len(relative_observations),
            "aggregate_score": aggregate,
            "min": min(relative_observations),
            "max": max(relative_observations),
            "spread": max(relative_observations) - min(relative_observations),
            "confirmed": bool(confirmed),
        }
        self.artifact_records.setdefault(sha256, {})["score"] = aggregate
        self.artifact_records[sha256]["metrics"] = dict(sample.metrics or {})
        self.no_progress_streak = 0
        self.keep_draft_no_improve_streak = 0
        self._publish_best_anchor(sha256)
        self._write_result()

    def _publish_best_anchor(self, sha256: str) -> None:
        """Keep ``./.archive/best<ext>`` in sync with the committed best candidate."""
        if self.archive_dir is None or not self.target_name:
            return
        record = self.artifact_records.get(sha256) or {}
        candidate_path = record.get("candidate") or self.best_candidate
        if not candidate_path:
            return
        try:
            reenable_archive_methods(self.archive_dir)
            write_best_anchor(self.archive_dir, self.target_name, str(candidate_path))
        except OSError:
            # The anchor is an enabling aid; a copy failure must not abort scoring.
            pass


__all__ = [
    "StreamingBudgetProxy",
    "TaskBundle",
    "TaskBundleError",
    "find_task_doc",
    "extract_task_bundle",
    "stage_workspace",
    "sync_parent_to_workspace",
    "mirror_archive",
    "write_best_anchor",
    "backup_workspace_draft",
    "reenable_archive_methods",
    "EvaluationSample",
    "FrontierEvalTracker",
]
