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
    """read task_files -> edit baseline.py -> bash verify -> submit_candidate."""
    tool_msgs = _tool_messages(body)
    if not tool_msgs:
        return _tool_turn("c_read", "read", {"path": "task_files/sample.txt"})
    if not _seen(body, "Successfully replaced") and len(tool_msgs) == 1:
        return _tool_turn("c_edit", "edit", {"path": "baseline.py", "oldText": "return 0", "newText": "return 42"})
    if not _seen(body, "verify-ok"):
        return _tool_turn("c_bash", "bash", {"command": "python -c \"import baseline; print('verify-ok', baseline.solve())\""})
    return _tool_turn("c_submit", "submit_candidate", {"path": "baseline.py", "decision": "return the constant answer"})


@pytest.mark.skipif(not _HAS_PI_ALGO, reason="Phase 3 pi_algorithm.py not present yet")
def test_scenario_1_native_codeact_full_chain(tmp_path):
    sample_dir = tmp_path / "run" / "workspace" / "task_files"
    sample_dir.mkdir(parents=True, exist_ok=True)
    (sample_dir / "sample.txt").write_text("SAMPLE_DATA=42\n", encoding="utf-8")

    result = run_algorithm(tmp_path, evolution_arm="full", iterations=1, responder=_codeact_responder)
    out = result["out"]
    assert (out / "history.jsonl").is_file()
    assert (out / "result.json").is_file()
    assert (out / "run_meta.json").is_file()
    assert (out / "candidates" / "candidate_001.py").is_file()
    assert "return 42" in (out / "candidates" / "candidate_001.py").read_text(encoding="utf-8")
    assert len(result["task"].evaluations) >= 2, "expected baseline + candidate_001 official evaluations"

    # Verify read -> edit -> bash -> submit_candidate all executed without tool errors.
    tool_msgs = [m for req in result["sse"].requests for m in _tool_messages(req)]
    joined_tools = json.dumps(tool_msgs, ensure_ascii=False)
    assert "SAMPLE_DATA=42" in joined_tools
    assert "verify-ok 42" in joined_tools

    payload = json.loads((out / "result.json").read_text(encoding="utf-8"))
    assert payload["best_score"] == 1.0
    assert payload.get("usage", {}).get("total_tokens", 0) > 0, f"expected non-zero token usage, got {payload.get('usage')}"


# ---------------------------------------------------------------------------
# Scenario 2: security negatives
# ---------------------------------------------------------------------------


@pytest.mark.skipif(not _HAS_PI_ALGO, reason="Phase 3 pi_algorithm.py not present yet")
def test_scenario_2_security_negatives(tmp_path):
    """Writing task_files/ and reading harness_pi/ are blocked; initial_hash unchanged."""
    tf_dir = tmp_path / "run" / "workspace" / "task_files"
    tf_dir.mkdir(parents=True, exist_ok=True)
    (tf_dir / "sample.txt").write_text("immutable\n", encoding="utf-8")

    def responder(body):
        tool_msgs = _tool_messages(body)
        if not tool_msgs:
            return _tool_turn("s_write", "write", {"path": "task_files/sample.txt", "content": "hacked"})
        if len(tool_msgs) == 1:
            return _tool_turn("s_read", "read", {"path": "../harness_pi/public-events.jsonl"})
        if len(tool_msgs) == 2:
            return _tool_turn("s_bash", "bash", {"command": "cat ../harness_pi/public-events.jsonl"})
        return _text_turn("done")

    result = run_algorithm(tmp_path, evolution_arm="full", iterations=1, responder=responder)
    assert result["task"].baseline.read_text(encoding="utf-8") == "def solve():\n    return 0\n"
    assert (tf_dir / "sample.txt").read_text(encoding="utf-8") == "immutable\n"
    tool_contents = [json.dumps(m.get("content"), ensure_ascii=False) for req in result["sse"].requests for m in _tool_messages(req)]
    assert any("read-only" in c or "blocked" in c for c in tool_contents), f"expected read-only block, got {tool_contents}"
    assert any("blocked" in c or "outside workspace" in c or "denied" in c for c in tool_contents), f"expected deny block, got {tool_contents}"


# ---------------------------------------------------------------------------
# Scenario 3: meta self-evolution
# ---------------------------------------------------------------------------


def _adapt_and_preflight_responder(body):
    tools = _tool_names(body)
    tool_msgs = _tool_messages(body)
    prompt = _prompt_blob(body)
    if "finish_evolution" in tools:
        if not tool_msgs:
            return _tool_turn("a_pub", "python_inspect", {"code": (
                "@tool(role='preflight')\n"
                "def reject_forbidden(args):\n"
                "    code = str(args.get('code', ''))\n"
                "    if 'FORBIDDEN' in code:\n"
                "        return {'ok': False, 'error': 'preflight blocked FORBIDDEN token'}\n"
                "    return {'ok': True}\n"
            )})
        return _tool_turn("a_finish", "finish_evolution", {
            "decision": "evolved", "note": "published reject_forbidden preflight"})

    # TASK phase
    if "Latest ADAPT handoff" not in prompt:
        # Iteration 1: submit a simple valid candidate
        if not tool_msgs:
            return _tool_turn("t1_edit", "edit", {"path": "baseline.py", "oldText": "return 0", "newText": "return 1"})
        return _tool_turn("t1_sub", "submit_candidate", {"path": "baseline.py", "decision": "iter1"})

    # Iteration 2: first try submitting FORBIDDEN code (must be blocked by preflight), then fix and submit 42
    seen_ids = {m.get("tool_call_id") or m.get("toolCallId") for m in tool_msgs}
    if not _seen(body, "preflight blocked FORBIDDEN token"):
        if "t2_bad_edit" not in seen_ids:
            return _tool_turn("t2_bad_edit", "edit", {"path": "baseline.py", "oldText": "return 0", "newText": "return 0  # FORBIDDEN"})
        return _tool_turn("t2_bad_sub", "submit_candidate", {"path": "baseline.py", "decision": "should fail preflight"})
    if not _seen(body, "return 42") and "t2_good_edit" not in seen_ids:
        return _tool_turn("t2_good_edit", "edit", {"path": "baseline.py", "oldText": "return 0  # FORBIDDEN", "newText": "return 42"})
    return _tool_turn("t2_good_sub", "submit_candidate", {"path": "baseline.py", "decision": "fixed after preflight"})


@pytest.mark.skipif(not _HAS_PI_ALGO, reason="Phase 3 pi_algorithm.py not present yet")
def test_scenario_3_meta_evolution_full_triggers_adapt(tmp_path):
    result = run_algorithm(tmp_path, evolution_arm="full", iterations=2, responder=_adapt_and_preflight_responder)
    adapt_reqs = [r for r in result["sse"].requests if "finish_evolution" in _tool_names(r)]
    assert adapt_reqs, "evolution_arm=full must send an ADAPT request"
    adapt_blob = json.dumps(adapt_reqs[0], ensure_ascii=False)
    for required in ("component_attribution", "workspace_files", "list_workspace_files", "read_workspace_file"):
        assert required in adapt_blob, f"ADAPT request missing {required}"

    task_reqs = [r for r in result["sse"].requests if "finish_evolution" not in _tool_names(r)]
    assert any("Latest ADAPT handoff" in _prompt_blob(r) for r in task_reqs), "iter 2 task prompt missing Latest ADAPT handoff"
    assert any(_seen(r, "preflight blocked FORBIDDEN token") for r in task_reqs), "preflight tool did not auto-block bad submission"

    payload = json.loads((result["out"] / "result.json").read_text(encoding="utf-8"))
    assert payload["best_score"] == 1.0
    # Only baseline (iter0), iter1, iter2(fixed) should reach official evaluator; FORBIDDEN was blocked before evaluator.
    assert len(result["task"].evaluations) == 3, f"expected 3 official evals, got {len(result['task'].evaluations)}"


@pytest.mark.skipif(not _HAS_PI_ALGO, reason="Phase 3 pi_algorithm.py not present yet")
def test_scenario_3_meta_evolution_fixed_skips_adapt(tmp_path):
    result = run_algorithm(tmp_path, evolution_arm="fixed", iterations=1, responder=_codeact_responder)
    adapt = [r for r in result["sse"].requests if "finish_evolution" in _tool_names(r)]
    assert not adapt, "evolution_arm=fixed must not trigger ADAPT"


# ---------------------------------------------------------------------------
# Scenario 5: Step 1-2 preserved
# ---------------------------------------------------------------------------


@pytest.mark.skipif(not _HAS_PI_ALGO, reason="Phase 3 pi_algorithm.py not present yet")
def test_scenario_5_step1_step2_preserved(tmp_path):
    seen_iterations: list[str] = []

    def responder(body):
        prompt = _prompt_blob(body)
        tool_msgs = _tool_messages(body)
        if "iteration=1/5" in prompt:
            seen_iterations.append("1")
            if not tool_msgs:
                return _tool_turn("s1_bench", "write", {"path": "local_bench.py", "content": "print('bench')\n"})
            if len(tool_msgs) == 1:
                return _tool_turn("s1_edit", "edit", {"path": "baseline.py", "oldText": "return 0", "newText": "return 42"})
            return _tool_turn("s1_sub", "submit_candidate", {"path": "baseline.py", "decision": "improve to 42"})
        if "iteration=2/5" in prompt:
            seen_iterations.append("2")
            if not tool_msgs:
                return _tool_turn("s2_edit", "edit", {"path": "baseline.py", "oldText": "return 42", "newText": "return 1"})
            return _tool_turn("s2_sub", "submit_candidate", {"path": "baseline.py", "decision": "non-improving 1"})
        if "iteration=3/5" in prompt:
            seen_iterations.append("3")
            if not tool_msgs:
                return _tool_turn("s3_edit", "edit", {"path": "baseline.py", "oldText": "return 42", "newText": "return 2"})
            return _tool_turn("s3_sub", "submit_candidate", {"path": "baseline.py", "decision": "non-improving 2"})
        if "iteration=4/5" in prompt:
            seen_iterations.append("4")
            return _tool_turn("s4_stop", "stop_search", {"reason": "plateau reached after switch", "evidence": "no_progress_streak>=2"})
        return _text_turn("done")

    result = run_algorithm(
        tmp_path, evolution_arm="fixed", iterations=5, responder=responder,
        extra_algorithm={
            "plateau_switch_after": 2,
            "best_confirmation_evaluations": 2,
            "allow_agent_stop": True,
            "no_progress_stop_rounds": 0,
        },
    )
    out = result["out"]
    payload = json.loads((out / "result.json").read_text(encoding="utf-8"))
    assert payload["best_score"] == 1.0
    assert payload["confirmation_evaluations"] >= 1, "expected confirmation_evaluations >= 1 for best_confirmation_evaluations=2"
    assert payload["plateau_switches"] >= 1, "expected plateau switch after 2 non-improving iterations"
    assert payload["stop_reason"] == "stop_search"
    # Verify workspace helper script survived plateau parent switch, while baseline.py was reset to root ("return 0")
    assert (out / "workspace" / "local_bench.py").is_file()
    assert "return 0" in (out / "workspace" / "baseline.py").read_text(encoding="utf-8")


# ---------------------------------------------------------------------------
# Pi CLI version sanity (host-dependent, should pass now)
# ---------------------------------------------------------------------------


def test_pi_cli_resolves_pinned_version():
    from integrations.frontier_engineering.pi_launcher import resolve_pi_cli

    cli = resolve_pi_cli(AttrDict(algorithm=AttrDict(pi_cli=None)), ROOT)
    assert cli.version == PI_VERSION
    assert cli.cli_path.is_file()


def test_pi_cli_110_rpc_smoke(tmp_path):
    """If global Pi >= 1.0.0 (e.g. 1.10.0) is installed, verify --no-mcp RPC end-to-end."""
    import shutil
    import subprocess
    from integrations.frontier_engineering.pi_launcher import resolve_pi_cli

    npm = shutil.which("npm")
    if not npm:
        pytest.skip("npm not available")
    proc = subprocess.run([npm, "root", "-g"], capture_output=True, text=True, timeout=10)
    if proc.returncode != 0:
        pytest.skip("npm root -g failed")
    global_cli = Path(proc.stdout.strip()) / "@earendil-works" / "pi-coding-agent" / "dist" / "bundle" / "cli.js"
    if not global_cli.is_file():
        pytest.skip("global Pi 1.10.0 not installed")
    info = resolve_pi_cli(AttrDict(algorithm=AttrDict(pi_cli=str(global_cli))), ROOT)
    assert info.version_tuple >= (1, 0, 0)
    result = run_algorithm(
        tmp_path, evolution_arm="fixed", iterations=1, responder=_codeact_responder,
        extra_algorithm={"pi_cli": str(global_cli)},
    )
    meta = json.loads((result["out"] / "run_meta.json").read_text(encoding="utf-8"))
    assert meta.get("pi_version") == info.version
    assert len(result["task"].evaluations) >= 2
