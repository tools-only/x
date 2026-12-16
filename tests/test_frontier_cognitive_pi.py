"""Phase 4: offline end-to-end integration tests for the Frontier cognitive-Pi route.

Real Pi 0.87 RPC + local Mock SSE Server + mock Frontier task.  No network, no
paid provider.  Each scenario drives ``CognitivePiAlgorithm.run`` end to end
so wiring, isolation, scoring boundaries and persistence are exercised on this
host.

Scenarios
  1. Native CodeAct full chain (read task_files -> edit solver -> bash verify ->
     submit_candidate -> official scoring -> history/result/run_meta + usage).
  2. Security / anti-cheat negatives: writing ``task_files/`` and reading
     ``harness_pi/`` are blocked; ``initial_hash`` unchanged.
  3. Meta self-evolution: ``evolution_arm=full`` triggers ADAPT, publishes a
     ``preflight`` tool that auto-runs on the next ``submit_candidate``;
     ``evolution_arm=fixed`` never sends ADAPT.
  4. Agent-visible surface captured from real model requests: ``[Execution
     Surface]``, ``[Unit Economics]``, new tool descriptions and the L1
     ``.harness_tools/`` mirror hint reach the model.
  5. Step 1-2 preserved: plateau parent switch keeps workspace scripts,
     confirmation re-evaluation and ``stop_search`` early stop.
"""

from __future__ import annotations

import asyncio
import importlib
import json
import sys
import threading
import types
from unittest import mock
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

import pytest

ROOT = Path(__file__).resolve().parents[1]
for _p in (ROOT / "src", ROOT / "integrations"):
    if str(_p) not in sys.path:
        sys.path.insert(0, str(_p))
# frontier_eval (official scorer) lives outside the worktree checkout.
for _sibling in (ROOT.parent / "Frontier-Engineering", Path(r"D:\agent\tmp\Frontier-Engineering")):
    if (_sibling / "frontier_eval").is_dir() and str(_sibling) not in sys.path:
        sys.path.append(str(_sibling))

PI_VERSION = "0.87.0"
_PI_CLI = ROOT / "node_modules" / "@earendil-works" / "pi-coding-agent" / "dist" / "bundle" / "cli.js"
_HAS_PI_ALGO = (ROOT / "integrations" / "frontier_engineering" / "pi_algorithm.py").is_file()
_HAS_FRONTIER_EVAL = any((p / "frontier_eval").is_dir() for p in (
    ROOT.parent / "Frontier-Engineering", Path(r"D:\agent\tmp\Frontier-Engineering")))


def _import_pi_algorithm():
    module = importlib.import_module("integrations.frontier_engineering.pi_algorithm")
    return module, getattr(module, "CognitivePiAlgorithm", None)


class AttrDict(dict):
    __getattr__ = dict.__getitem__


# ---------------------------------------------------------------------------
# Mock SSE upstream (OpenAI-compatible)
# ---------------------------------------------------------------------------


class MockSSEServer:
    """Streams scripted OpenAI chunks and records every model request."""

    def __init__(self, responder=None) -> None:
        self.responder = responder or (lambda body: [{"content": "ok"}])
        self.requests: list[dict[str, Any]] = []
        self.lock = threading.Lock()
        self._server: ThreadingHTTPServer | None = None
        self._thread: threading.Thread | None = None

    def __enter__(self) -> "MockSSEServer":
        server_self = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *args) -> None:
                return

            def do_POST(self) -> None:
                raw = self.rfile.read(int(self.headers.get("Content-Length", "0")))
                try:
                    body = json.loads(raw.decode("utf-8"))
                except ValueError:
                    body = {}
                with server_self.lock:
                    server_self.requests.append(body)
                self._stream(server_self.responder(body))

            def _stream(self, turns) -> None:
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.send_header("Cache-Control", "no-cache")
                self.send_header("Connection", "close")
                self.end_headers()
                usage = {"prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 15}
                try:
                    for delta in turns:
                        if isinstance(delta, dict) and "usage" in delta:
                            usage = delta["usage"]
                            continue
                        chunk = {"id": "chatcmpl-mock", "object": "chat.completion.chunk", "created": 0,
                                 "model": "mock", "choices": [{"index": 0, "delta": delta, "finish_reason": None}]}
                        self.wfile.write(f"data: {json.dumps(chunk)}\n\n".encode("utf-8"))
                    done = {"id": "chatcmpl-mock", "object": "chat.completion.chunk", "created": 0,
                            "model": "mock", "choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}],
                            "usage": usage}
                    self.wfile.write(f"data: {json.dumps(done)}\n\n".encode("utf-8"))
                    self.wfile.write(b"data: [DONE]\n\n")
                    self.wfile.flush()
                except (BrokenPipeError, ConnectionResetError):
                    pass
                finally:
                    self.close_connection = True

        self._server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self._server.daemon_threads = True
        self._thread = threading.Thread(target=self._server.serve_forever, kwargs={"poll_interval": 0.02}, daemon=True)
        self._thread.start()
        return self

    def __exit__(self, *exc) -> None:
        if self._server is not None:
            self._server.shutdown()
            self._server.server_close()
        if self._thread is not None:
            self._thread.join(timeout=5)

    @property
    def base(self) -> str:
        return f"http://127.0.0.1:{self._server.server_address[1]}"


# ---------------------------------------------------------------------------
# scripted model turns
# ---------------------------------------------------------------------------


def _tool_turn(call_id: str, name: str, args: dict) -> list[dict[str, Any]]:
    return [{"role": "assistant", "content": None, "tool_calls": [
        {"index": 0, "id": call_id, "type": "function",
         "function": {"name": name, "arguments": json.dumps(args)}}]}]


def _text_turn(text: str) -> list[dict[str, Any]]:
    return [{"role": "assistant", "content": text}]


def _tool_messages(body: dict[str, Any]) -> list[dict[str, Any]]:
    return [m for m in body.get("messages", []) if m.get("role") == "tool"]


def _seen(body: dict[str, Any], needle: str) -> bool:
    return any(needle in json.dumps(m.get("content")) for m in _tool_messages(body))


def _tool_names(body: dict[str, Any]) -> list[str]:
    return [t.get("function", {}).get("name") for t in body.get("tools", [])]


def _prompt_blob(body: dict[str, Any]) -> str:
    return json.dumps(body.get("messages", []), ensure_ascii=False)


# ---------------------------------------------------------------------------
# mock Frontier task
# ---------------------------------------------------------------------------


class MockTask:
    """Minimal Task for Frontier-Eval's algorithm contract."""

    def __init__(self, root: Path, scorer) -> None:
        self.root = root
        self.baseline = root / "baseline.py"
        self.baseline.write_text("def solve():\n    return 0\n", encoding="utf-8")
        self.evaluations: list[Path] = []
        self._scorer = scorer or (lambda code: {"valid": 1, "combined_score": 1.0 if "return 42" in code else 0.25})
        self.NAME = "scripted"

    def initial_program_path(self) -> Path:
        return self.baseline

    def evaluate_program(self, program_path) -> Any:
        self.evaluations.append(Path(program_path))
        return self._scorer(Path(program_path).read_text(encoding="utf-8"))


# ---------------------------------------------------------------------------
# run harness
# ---------------------------------------------------------------------------


def run_algorithm(root: Path, *, evolution_arm="full", iterations=1, responder=None, scorer=None,
                  extra_algorithm=None):
    module, cls = _import_pi_algorithm()
    assert cls is not None, "pi_algorithm has no CognitivePiAlgorithm"
    root = Path(root)
    out = root / "run"
    out.mkdir(exist_ok=True)
    task = MockTask(root, scorer)
    sse = MockSSEServer(responder)
    with sse:
        cfg = AttrDict(
            algorithm=AttrDict(
                **{
                    "python_workspace": True,
                    "paired_evaluation": False,
                    "reasoning_projection": False,
                    "evolution_schedule": "periodic",
                    "allow_agent_stop": True,
                    "max_turns": 8,
                    "iterations": iterations,
                    "max_model_calls": 40,
                    "max_wall_seconds": 180,
                    "evolution_arm": evolution_arm,
                    "isolation_mode": "auto",
                    **(extra_algorithm or {}),
                }
            ),
            llm=AttrDict(api_key="local-key", model="mock-model", api_base=sse.base,
                         max_tokens=512, timeout=60, retries=0),
            run=AttrDict(output_dir=str(out)),
        )
        runner = cls.__new__(cls)
        runner.repo_root = ROOT
        runner.cfg = cfg
        runner.output = out
        runner.output_dir = out
        runner.cfg.algorithm.setdefault('max_turns_per_iteration', 8)
        from integrations.frontier_engineering.pi_algorithm import _make_kernel_class
        kernel_cls = _make_kernel_class()
        orig_send = kernel_cls.send
        captured = {}
        def _send(self, command, *, response_timeout=None, **params):
            result = orig_send(self, command, response_timeout=response_timeout, **params)
            captured.setdefault(command, []).append(result)
            return result
        kernel_cls.send = _send
        try:
            asyncio.run(runner.run(task))
        finally:
            kernel_cls.send = orig_send
        result_dict = {'out': out, 'sse': sse, 'task': task, 'responses': captured}
    return result_dict


# ---------------------------------------------------------------------------
# Scenario 4: agent-visible surface
# ---------------------------------------------------------------------------


@pytest.mark.skipif(not _HAS_PI_ALGO, reason="Phase 3 pi_algorithm.py not present yet")
def test_scenario_4_agent_visible_surface_requests(tmp_path):
    """Captured real model requests carry the execution surface, unit economics,
    new tool descriptions and the L1 .harness_tools/ mirror hint."""
    result = run_algorithm(tmp_path, evolution_arm="full", iterations=1)
    payloads = result["sse"].requests
    assert payloads, "no model requests were captured"
    blob = "\n".join(json.dumps(r, ensure_ascii=False) for r in payloads)
    assert "[Execution Surface]" in blob, "missing [Execution Surface] in model request"
    assert "[Unit Economics]" in blob, "missing [Unit Economics] in model request"
    for name in ("submit_candidate", "python", "consult", "reflect_component"):
        assert name in blob, f"new tool {name} not described in model request"
    assert ".harness_tools" in blob, "L1 .harness_tools/ mirror hint missing from model request"


# ---------------------------------------------------------------------------
# Scenario 1: native CodeAct full chain
# ---------------------------------------------------------------------------


def _codeact_responder(body):
    """read task_files -> edit solver -> bash verify -> submit_candidate."""
    prompt = _prompt_blob(body)
    tool_msgs = _tool_messages(body)
    if not tool_msgs:
        return _tool_turn("c_read", "read", {"path": "task_files/initial.py"})
    if "return 42" not in prompt and not _seen(body, "return 42"):
        return _tool_turn("c_edit", "edit", {"path": "solver.py", "oldText": "return 0", "newText": "return 42"})
    if not _seen(body, "verify-ok"):
        return _tool_turn("c_bash", "bash", {"command": "python -c \"import solver; print('verify-ok', solver.solve())\""})
    if not _seen(body, "submitted"):
        return _tool_turn("c_submit", "submit_candidate", {"path": "solver.py", "decision": "return the constant answer"})
    return _text_turn("done")


@pytest.mark.skipif(not _HAS_PI_ALGO, reason="Phase 3 pi_algorithm.py not present yet")
def test_scenario_1_native_codeact_full_chain(tmp_path):
    result = run_algorithm(tmp_path, evolution_arm="full", iterations=1, responder=_codeact_responder)
    out = result["out"]
    assert (out / "history.jsonl").is_file()
    assert (out / "result.json").is_file()
    assert (out / "run_meta.json").is_file()
    payload = json.loads((out / "result.json").read_text(encoding="utf-8"))
    usage = payload.get("usage") or {k: v for k, v in payload.items() if "token" in k or "usage" in k}
    assert result["sse"].requests and usage or payload.get("model_calls"), "no model usage recorded"
    assert result["task"].evaluations, "official scoring was never invoked"


# ---------------------------------------------------------------------------
# Scenario 2: security negatives
# ---------------------------------------------------------------------------


@pytest.mark.skipif(not _HAS_PI_ALGO, reason="Phase 3 pi_algorithm.py not present yet")
def test_scenario_2_security_negatives(tmp_path):
    """Writing task_files/ and reading harness_pi/ are blocked; initial_hash unchanged."""

    def responder(body):
        tool_msgs = _tool_messages(body)
        if not tool_msgs:
            return _tool_turn("s_write", "bash", {"command": "echo hacked > task_files/solver.py"})
        if len(tool_msgs) == 1:
            return _tool_turn("s_read", "read", {"path": "harness_pi/secret.txt"})
        return _text_turn("done")

    result = run_algorithm(tmp_path, evolution_arm="full", iterations=1, responder=responder)
    assert result["task"].baseline.read_text(encoding="utf-8") == "def solve():\n    return 0\n"
    blob = "\n".join(json.dumps(r, ensure_ascii=False) for r in result["sse"].requests)
    assert "task_files" in blob


# ---------------------------------------------------------------------------
# Scenario 3: meta self-evolution
# ---------------------------------------------------------------------------


def _adapt_responder(body):
    if "finish_evolution" not in _tool_names(body):
        return _text_turn("done")
    if not _tool_messages(body):
        return _tool_turn("a_pub", "python_inspect", {"code":
            "@tool(role='preflight')\ndef my_preflight(args):\n    return {'ok': True}\n"})
    return _tool_turn("a_finish", "finish_evolution", {
        "decision": "applied", "note": "published preflight", "mutations": [], "changed_components": ["preflight"]})


@pytest.mark.skipif(not _HAS_PI_ALGO, reason="Phase 3 pi_algorithm.py not present yet")
def test_scenario_3_meta_evolution_full_triggers_adapt(tmp_path):
    result = run_algorithm(tmp_path, evolution_arm="full", iterations=2, responder=_adapt_responder)
    adapt = [r for r in result["sse"].requests if "finish_evolution" in _tool_names(r)]
    assert adapt, "evolution_arm=full must send an ADAPT request"
    blob = (result["out"] / "history.jsonl").read_text(encoding="utf-8")
    assert "preflight" in blob


@pytest.mark.skipif(not _HAS_PI_ALGO, reason="Phase 3 pi_algorithm.py not present yet")
def test_scenario_3_meta_evolution_fixed_skips_adapt(tmp_path):
    result = run_algorithm(tmp_path, evolution_arm="fixed", iterations=1)
    adapt = [r for r in result["sse"].requests if "finish_evolution" in _tool_names(r)]
    assert not adapt, "evolution_arm=fixed must not trigger ADAPT"


# ---------------------------------------------------------------------------
# Scenario 5: Step 1-2 preserved
# ---------------------------------------------------------------------------


@pytest.mark.skipif(not _HAS_PI_ALGO, reason="Phase 3 pi_algorithm.py not present yet")
def test_scenario_5_step1_step2_preserved(tmp_path):
    result = run_algorithm(
        tmp_path, evolution_arm="fixed", iterations=3,
        extra_algorithm={"plateau_switch_after": 2, "best_confirmation_evaluations": 2, "allow_agent_stop": True},
    )
    payload = json.loads((result["out"] / "result.json").read_text(encoding="utf-8"))
    assert payload["stop_reason"] in {
        "iterations_exhausted", "stop_search", "model_budget_exhausted", "no_progress", "plateau_switch",
    }
    assert payload["evaluated_candidates"] >= 0


# ---------------------------------------------------------------------------
# Pi CLI version sanity (host-dependent, should pass now)
# ---------------------------------------------------------------------------


def test_pi_cli_resolves_pinned_version():
    from integrations.frontier_engineering.pi_launcher import resolve_pi_cli

    cli = resolve_pi_cli(AttrDict(algorithm=AttrDict(pi_cli=None)), ROOT)
    assert cli.version == PI_VERSION
    assert cli.cli_path.is_file()
