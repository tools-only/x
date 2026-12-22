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
import re as _re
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
                    # Scenario 3 publishes a preflight tool through python_inspect during ADAPT; the
                    # native python tool is the path that does the publication and the current
                    # default leaves it off (see pi_algorithm.DEFAULTS["enable_python_tool"]).
                    "enable_python_tool": True,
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


def _write_candidate(value: str) -> str:
    """Deterministic candidate write. Unlike edit(oldText, newText) this does not depend on
    what the previous unit left in the workspace, so it survives the keep_draft policy
    switching the parent from the best candidate to the workspace draft."""
    return f"printf 'def solve():\\n    return {value}\\n' > baseline.py"


def _adapt_dossier(request: dict[str, Any]) -> dict[str, Any]:
    """The ADAPT dossier is the second message (system prompt only mentions field names)."""
    content = request["messages"][1]["content"]
    text = content if isinstance(content, str) else "".join(
        part.get("text", "") for part in content if isinstance(part, dict))
    return json.loads(text[text.find("{"):])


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
        ids = [m.get("tool_call_id") or m.get("toolCallId") for m in tool_msgs]
        if "a_policy" not in ids:
            # Adopt keep_draft + a wider unit budget in the same review (Wave 2). The
            # executable L5 policy returns both controls on every unit_closed event.
            policy = (
                "// loop-policy-ts-v1\n"
                "import type { PolicyResult } from \"@harness/orchestration\";\n"
                "export function initialState() { return null; }\n"
                "export function reduce(): PolicyResult {\n"
                "  return { state: null, policy: { use: {}, flow: { onSettle: \"inherit\" }, "
                "evolution: { everyNUnits: 0, maxRounds: 2 }, "
                "controls: { parentSelection: \"keep_draft\", unitTurnBudget: 6 } } };\n"
                "}"
            )
            return _tool_turn("a_policy", "reflect_component", {
                "op": "define", "kind": "orchestration", "name": "keep_draft_policy",
                "body": policy, "summary": "keep the workspace draft and widen the unit budget"})
        return _tool_turn("a_finish", "finish_evolution", {
            "decision": "evolved", "note": "published reject_forbidden preflight and keep_draft policy"})

    # TASK phase: iterations 1-6 produce 1, 42, 3, 4, (blocked FORBIDDEN then 42), 6, i.e. the
    # scores 0.25, 1.0, 0.25, 0.25, duplicate, 0.25. `improved` is not in DEFAULT_ON_EVENTS, so
    # iteration 2's breakthrough does not interrupt momentum; the two consecutive no_progress
    # results after it reach the threshold at boundary 4 and fire ADAPT on the strategy track.
    # Iteration 5's FORBIDDEN submission is stopped by the freshly published preflight and its
    # clean rewrite repeats iteration 2's bytes, so it is recorded as a duplicate instead of
    # being evaluated twice.
    m = _re.search(r"iteration=(\d+)/", prompt)
    iteration = m.group(1) if m else ""
    seen_ids = {m.get("tool_call_id") or m.get("toolCallId") for m in tool_msgs}
    plain = {"1": "1", "2": "42", "3": "3", "4": "4", "6": "6"}
    if iteration in plain:
        if f"t{iteration}_write" not in seen_ids:
            return _tool_turn(f"t{iteration}_write", "bash", {"command": _write_candidate(plain[iteration])})
        return _tool_turn(f"t{iteration}_sub", "submit_candidate", {"path": "baseline.py", "decision": f"iter{iteration}"})

    if iteration == "5":
        if not _seen(body, "preflight blocked FORBIDDEN token"):
            if "t5_bad_write" not in seen_ids:
                return _tool_turn("t5_bad_write", "bash", {"command": _write_candidate("42  # FORBIDDEN")})
            if "t5_bad_sub" not in seen_ids:
                return _tool_turn("t5_bad_sub", "submit_candidate", {"path": "baseline.py", "decision": "should fail preflight"})
        if "t5_good_write" not in seen_ids:
            return _tool_turn("t5_good_write", "bash", {"command": _write_candidate("42")})
        if "t5_good_sub" not in seen_ids:
            return _tool_turn("t5_good_sub", "submit_candidate", {"path": "baseline.py", "decision": "clean after preflight"})
        return _text_turn("done")

    return _text_turn("done")


def _plateau_responder(body):
    """Every iteration submits a non-winning candidate, so the run never improves and ADAPT
    fires on the `no_progress` signal alone."""
    tools = _tool_names(body)
    tool_msgs = _tool_messages(body)
    prompt = _prompt_blob(body)
    if "finish_evolution" in tools:
        return _text_turn("no change")
    seen_ids = {m.get("tool_call_id") or m.get("toolCallId") for m in tool_msgs}
    m = _re.search(r"iteration=(\d+)/", prompt)
    iteration = m.group(1) if m else ""
    if iteration:
        if f"p{iteration}_write" not in seen_ids:
            return _tool_turn(f"p{iteration}_write", "bash", {"command": _write_candidate(iteration)})
        return _tool_turn(f"p{iteration}_sub", "submit_candidate", {"path": "baseline.py", "decision": f"flat{iteration}"})
    return _text_turn("done")


@pytest.mark.skipif(not _HAS_PI_ALGO, reason="Phase 3 pi_algorithm.py not present yet")
def test_scenario_3b_submit_candidate_workspace_draft_path(tmp_path):
    """submit_candidate(path=...) accepts any workspace draft and hashes the submitted bytes."""
    def responder(body):
        prompt = _prompt_blob(body)
        tool_msgs = _tool_messages(body)
        seen_ids = {m.get("tool_call_id") or m.get("toolCallId") for m in tool_msgs}
        if "finish_evolution" in _tool_names(body):
            return _text_turn("no change")
        if "iteration=1/" in prompt:
            if "t1_write" not in seen_ids:
                return _tool_turn("t1_write", "bash", {"command": "printf 'def solve():\\n    return 42\\n' > draft_v2.py"})
            return _tool_turn("t1_sub", "submit_candidate", {"path": "draft_v2.py", "decision": "draft v2"})
        return _text_turn("done")

    result = run_algorithm(tmp_path, evolution_arm="full", iterations=1, responder=responder)
    out = result["out"]
    events = out / "harness_pi" / "events.jsonl"
    rows = [json.loads(line) for line in events.read_text(encoding="utf-8").splitlines() if line.strip()]
    submissions = [row["payload"] for row in rows if row.get("kind") == "action"
                   and row.get("payload", {}).get("tool") == "submit_candidate"]
    assert submissions, "submit_candidate should be recorded"
    details = submissions[-1].get("result", {}).get("details", {})
    action = details.get("frontier_pi_candidate", {})
    assert action.get("path", "").endswith("draft_v2.py")
    assert "return 42" in action.get("code", "")
    import hashlib
    assert action.get("sha256") == hashlib.sha256(action["code"].encode("utf-8")).hexdigest()
    receipt = json.loads((out / "harness_pi" / "public-events.jsonl").read_text(encoding="utf-8").splitlines()[-1])
    assert receipt["type"] == "receipt" and receipt.get("sha256") == action["sha256"]
    assert receipt.get("score") == 1.0


@pytest.mark.skipif(not _HAS_PI_ALGO, reason="Phase 3 pi_algorithm.py not present yet")
def test_scenario_3_meta_evolution_full_triggers_adapt(tmp_path):
    result = run_algorithm(tmp_path, evolution_arm="full", iterations=6, responder=_adapt_and_preflight_responder)
    adapt_reqs = [r for r in result["sse"].requests if "finish_evolution" in _tool_names(r)]
    assert adapt_reqs, "evolution_arm=full must send an ADAPT request"
    dossiers = [_adapt_dossier(r) for r in adapt_reqs]
    tracks = [d.get("reflect_track") for d in dossiers]
    # One subscription (kernel/unit_settlement.ts DEFAULT_ON_EVENTS) drives every boundary, and
    # `improved` is excluded so gains keep running until stall or milestone: the first review
    # fires at boundary 4 on `no_progress` (unified track by default) after iterations 3-4 stall.
    assert tracks[0] == "unified", tracks
    assert "no_progress" in (dossiers[0].get("trigger_signals") or []), dossiers[0].get("trigger_signals")
    assert "improved" not in (dossiers[0].get("trigger_signals") or []), dossiers[0].get("trigger_signals")
    unified = [d for d in dossiers if d.get("reflect_track") == "unified"]
    assert unified, tracks
    for dossier in unified:
        for required in ("components", "trajectory_ledger", "control_surface", "objective_facts"):
            assert required in dossier, f"unified ADAPT dossier missing {required}"
        assert "task_demands" not in dossier, "unified track must not carry host task_demands routing labels"

    out = result["out"]
    task_reqs = [r for r in result["sse"].requests if "finish_evolution" not in _tool_names(r)]
    assert any("Latest ADAPT handoff" in _prompt_blob(r) for r in task_reqs), "task prompt missing Latest ADAPT handoff"
    assert any(_seen(r, "preflight blocked FORBIDDEN token") for r in task_reqs), "preflight tool did not auto-block bad submission"

    # Wave 2: the ADAPT review's orchestration policy (keep_draft + unitTurnBudget=6) must be
    # reported by the host sync and take effect: the iteration after the review starts from the
    # workspace draft (parent=workspace, applied=keep_draft) instead of the best candidate.
    assert "keep_draft_policy" in json.dumps(result["sse"].requests, ensure_ascii=False), \
        "ADAPT did not publish the keep_draft orchestration policy"
    sync_files = sorted((out / "harness_pi").glob("sync-*.json"), key=lambda f: int(f.stem.split("-")[1]))
    sync_controls = [json.loads(f.read_text(encoding="utf-8")).get("controls", {}) for f in sync_files]
    applied = [c for c in sync_controls if c.get("parentSelection") == "keep_draft" and c.get("unitTurnBudget") == 6]
    assert applied, sync_controls
    first_apply = sync_controls.index(applied[0])
    # The boundary-4 review closes with iteration 4's receipt (sync-8), so the controls are already
    # reported by sync-9 (index 8) and iteration 5 starts from the kept draft.
    assert first_apply == 8, (first_apply, sync_controls)
    prompts5 = [q for q in (_prompt_blob(r) for r in result["sse"].requests) if "iteration=5/" in q]
    assert prompts5 and "parent=workspace" in prompts5[0] and "applied=keep_draft" in prompts5[0], prompts5[:1]
    prompts6 = [q for q in (_prompt_blob(r) for r in result["sse"].requests) if "iteration=6/" in q]
    assert prompts6 and "parent=workspace" in prompts6[0] and "applied=keep_draft" in prompts6[0], prompts6[:1]
    # iteration 6's prompt tells the model to submit the kept draft; the workspace must still
    # hold that draft (not the best candidate) and the submitted bytes are recorded in the log.
    assert "call submit_candidate once" in prompts6[0]
    events6 = [json.loads(l) for l in (out / "harness_pi" / "events.jsonl").read_text(encoding="utf-8").splitlines() if l.strip()]
    submitted6 = [e for e in events6 if e.get("unitId") == 6 and e.get("kind") == "action"
                  and e.get("payload", {}).get("tool") == "submit_candidate"]
    assert submitted6, "iteration-6 submit_candidate was not recorded"
    assert submitted6[0]["payload"]["result"]["details"]["frontier_pi_candidate"]["code"].strip().endswith("return 6")

    payload = json.loads((out / "result.json").read_text(encoding="utf-8"))
    assert payload["best_score"] == 1.0
    # The official evaluator sees baseline (iter0), iter1 (0.25), iter2 (1.0), iter3 (0.25),
    # iter4 (0.25) and iter6 (0.25). Iteration 5's FORBIDDEN submission is stopped by the
    # preflight before the evaluator, and its clean rewrite repeats iteration 2's bytes, so it is
    # recorded as a duplicate submission instead of being evaluated twice.
    evaluated = [f.name for f in result["task"].evaluations]
    assert evaluated == ["candidate_000.py", "candidate_001.py", "candidate_002.py",
                         "candidate_003.py", "candidate_004.py", "candidate_006.py"], evaluated
    assert "FORBIDDEN" not in "".join(
        f.read_text(encoding="utf-8") for f in result["task"].evaluations), "blocked submission reached the evaluator"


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


# ---------------------------------------------------------------------------
# Scenario 6: native contract + ADAPT review log
# ---------------------------------------------------------------------------


@pytest.mark.skipif(not _HAS_PI_ALGO, reason="Phase 3 pi_algorithm.py not present yet")
def test_scenario_6_native_contract_and_adapt_review(tmp_path):
    """The task prompt states the native tool loop (bash/edit/read) and the ADAPT
    run writes evolution-reviews.jsonl with the dossier sequence + elapsed time."""
    # A flat run: no iteration beats the baseline, so no `improved` signal fires and the default
    # on_events subscription reaches the `no_progress` threshold (streak 2) at boundary 2.
    result = run_algorithm(tmp_path, evolution_arm="full", iterations=4, responder=_plateau_responder)
    task_reqs = [r for r in result["sse"].requests if "finish_evolution" not in _tool_names(r)]
    adapt_reqs = [r for r in result["sse"].requests if "finish_evolution" in _tool_names(r)]
    assert task_reqs
    assert adapt_reqs
    dossiers = [_adapt_dossier(r) for r in adapt_reqs]
    assert any(d.get("reflect_track") == "unified" for d in dossiers), [d.get("reflect_track") for d in dossiers]
    unified_dossiers = [d for d in dossiers if d.get("reflect_track") == "unified"]
    for dossier in unified_dossiers:
        assert "no_progress" in (dossier.get("trigger_signals") or []) or "duplicate" in (dossier.get("trigger_signals") or []), \
            dossier.get("trigger_signals")
        assert "control_surface" in dossier
        assert "trajectory_ledger" in dossier, list(dossier)
        assert "search_topology" in dossier, list(dossier)
        assert "objective_facts" in dossier, list(dossier)
        assert "valid_domains" in dossier["control_surface"], list(dossier["control_surface"])
        assert "task_demands" not in dossier, "unified pass must not carry host task_demands routing labels"
        cadence = dossier.get("cadence_and_budget") or {}
        assert "remaining_units" in cadence, cadence
        ledger_text = dossier.get("trajectory_ledger") if isinstance(dossier.get("trajectory_ledger"), str) else "\n".join(dossier.get("trajectory_ledger") or [])
        # The snapshot must be refreshed when ADAPT is triggered: the boundary's own settled iteration
        # has to already appear in the strategy ledger/anchors (no one-iteration lag).
        boundary_iter = int((dossier.get("kernel_cadence") or {}).get("review_boundary") or 0)
        assert boundary_iter >= 1, dossier.get("kernel_cadence")
        assert f"it{boundary_iter} " in ledger_text, f"ledger missing the current settled iteration it{boundary_iter}: {ledger_text[:400]}"
        # A flat run adds no score record, so the anchor set is whatever the trajectory already
        # held; require the shape (an anchor is a settled iteration with its score and eval cost)
        # rather than an ordering, which varies with how many retrievals the reviewer asked for.
        anchors = (dossier.get("search_topology") or {}).get("pareto_anchors") or []
        assert anchors, dossier.get("search_topology")
        for anchor in anchors:
            assert _re.match(r"it\d+\(sha=[0-9a-f]+, score=[-\d.einf]+, eval=[\d.einf]+s, \d+KB\)$", str(anchor)), anchor
    assert dossiers[0].get("reflect_track") == "unified", dossiers[0].get("reflect_track")
    assert "unified" in json.dumps(adapt_reqs[0], ensure_ascii=False)

    prompt = _prompt_blob(task_reqs[0])
    assert "FRONTIER_TARGET_FILE" in prompt and "FRONTIER_STATE_FILE" in prompt
    assert "bash" in prompt and "submit_candidate" in prompt
    assert "Operating contract" not in prompt and "Edit only" not in prompt
    reviews_path = result["out"] / "harness_pi" / "evolution-reviews.jsonl"
    if not reviews_path.is_file():
        candidates = list(result["out"].rglob("evolution-reviews.jsonl"))
        assert candidates, "ADAPT run must write evolution-reviews.jsonl"
        reviews_path = candidates[0]
    rows = [json.loads(line) for line in reviews_path.read_text(encoding="utf-8").splitlines() if line.strip()]
    assert rows and all(isinstance(r.get("sequence"), int) and isinstance(r.get("elapsed_ms"), (int, float)) for r in rows)


@pytest.mark.skipif(not _HAS_PI_ALGO, reason="Phase 3 pi_algorithm.py not present yet")
def test_scenario_7_dynamic_frontier_env_and_attached_eval_feedback(tmp_path):
    """Dynamic FRONTIER_* env vars and Previous official evaluation update live between iterations."""
    def responder(body):
        prompt = _prompt_blob(body)
        tool_msgs = _tool_messages(body)
        seen_ids = {m.get("tool_call_id") for m in tool_msgs}
        if "iteration=1/2" in prompt:
            if "env1" not in seen_ids:
                return _tool_turn(
                    "env1", "bash",
                    {"command": "python -c \"import json, os; print('ENV1', os.environ['FRONTIER_ITERATION'], os.path.isfile(os.environ['FRONTIER_STATE_FILE']), json.loads(os.environ['FRONTIER_STAGED_FILES']))\""},
                )
            if "edit1" not in seen_ids:
                return _tool_turn("edit1", "edit", {"path": "baseline.py", "oldText": "return 0", "newText": "return 42"})
            return _tool_turn("sub1", "submit_candidate", {"path": "baseline.py", "decision": "solve 42"})
        if "iteration=2/2" in prompt:
            if "env2" not in seen_ids:
                return _tool_turn(
                    "env2", "bash",
                    {"command": "python -c \"import json, os; ev = json.loads(os.environ['FRONTIER_LAST_EVAL_JSON']); st = json.load(open(os.environ['FRONTIER_STATE_FILE'])); print('ENV2', os.environ['FRONTIER_ITERATION'], ev.get('valid'), ev.get('score'), st['iteration'])\""},
                )
            if "edit2" not in seen_ids:
                return _tool_turn("edit2", "edit", {"path": "baseline.py", "oldText": "return 42", "newText": "return 43"})
            return _tool_turn("sub2", "submit_candidate", {"path": "baseline.py", "decision": "variant 43"})
        return _text_turn("done")

    result = run_algorithm(tmp_path, evolution_arm="fixed", iterations=2, responder=responder)
    reqs = result["sse"].requests
    iter2_reqs = [r for r in reqs if "iteration=2/2" in _prompt_blob(r)]
    assert iter2_reqs, "expected iteration 2 request"
    prompt2 = _prompt_blob(iter2_reqs[0])
    assert "Previous official evaluation:" in prompt2
    assert "Recent official ledger:" in prompt2
    assert "Staged public files in ./task_files/:" in prompt2
    assert "FRONTIER_TARGET_SHA" in prompt2
    assert "FRONTIER_STATE_FILE" in prompt2 and "json.load" in prompt2
    assert "FRONTIER_LAST_EVAL_JSON" in prompt2 and "json.loads" in prompt2
    state_snapshot = json.loads((result["out"] / "workspace" / ".frontier_state.json").read_text(encoding="utf-8"))
    assert state_snapshot.get("target_sha") and state_snapshot.get("ledger_lines")
    tool_outputs = json.dumps([m for r in reqs for m in _tool_messages(r)], ensure_ascii=False)
    assert "ENV1 1 True" in tool_outputs, f"missing ENV1 output: {tool_outputs[:800]}"
    assert "ENV2 2 True 1.0 2" in tool_outputs, f"missing live updated ENV2 output: {tool_outputs[:800]}"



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

    def codemode_responder(body):
        prompt = _prompt_blob(body)
        tool_msgs = _tool_messages(body)
        seen_ids = {m.get("tool_call_id") for m in tool_msgs}
        if "cm1" not in seen_ids:
            script = (
                "const [src, check] = await Promise.all(["
                "  tools.read({ path: 'baseline.py' }),"
                "  tools.bash({ command: 'python -c \"import os; print(\\'CPUS\\', os.environ.get(\\'FRONTIER_HOST_CPUS\\'))\"' }),"
                "]);"
                "await tools.edit({ path: 'baseline.py', oldText: 'return 0', newText: 'return 42' });"
                "const ver = await tools.bash({ command: 'python -c \"import baseline; print(\\'CM_VERIFY\\', baseline.solve())\"' });"
                "return { srcLen: src.length, check, ver };"
            )
            return _tool_turn("cm1", "codemode", {"code": script})
        return _tool_turn("sub1", "submit_candidate", {"path": "baseline.py", "decision": "batched via codemode"})

    result = run_algorithm(
        tmp_path, evolution_arm="fixed", iterations=1, responder=codemode_responder,
        extra_algorithm={"pi_cli": str(global_cli), "enable_codemode": True, "max_turns_per_iteration": 2},
    )
    meta = json.loads((result["out"] / "run_meta.json").read_text(encoding="utf-8"))
    assert meta.get("pi_version") == info.version
    assert meta.get("codemode_active") is True
    reqs = result["sse"].requests
    assert any("codemode" in _tool_names(r) for r in reqs), "Pi 1.10.0 must expose codemode tool"
    prompt1 = json.dumps(reqs[0], ensure_ascii=False)
    assert "host_cpus=" in prompt1 and "codemode" in prompt1
    assert "codemode=active" in prompt1
    tool_outputs = json.dumps([m for r in reqs for m in _tool_messages(r)], ensure_ascii=False)
    assert "CM_VERIFY 42" in tool_outputs, f"expected batched codemode verification output: {tool_outputs[:800]}"
    assert len(result["task"].evaluations) >= 2


def test_pi_110_max_wall_none_duplicate_and_repeated_adapt(tmp_path):
    """End-to-end on Pi 1.10.0: prefer_codemode auto-selects 1.10.0, max_wall_seconds=None
    works, maxRounds=6 completes 3-round ADAPT (finish_evolution='evolved'), duplicate increments
    no_progress_streak, and ADAPT triggers a second time after L5 orchestration is active."""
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
    if info.version_tuple < (1, 10, 0):
        pytest.skip("global Pi < 1.10.0")

    def responder(body):
        tools = _tool_names(body)
        tool_msgs = _tool_messages(body)
        seen_ids = {m.get("tool_call_id") or m.get("toolCallId") for m in tool_msgs}
        prompt = _prompt_blob(body)
        if "finish_evolution" in tools:
            dossier_blob = json.dumps(body, ensure_ascii=False).replace('\\"', '"')
            last_prompt = next((str(m.get('content') or '') for m in reversed(body.get('messages') or []) if m.get('role') in ('user', 'system')), '')
            if '"trigger_signals"' in last_prompt and 'ADAPT' not in last_prompt[:400]:
                # Round 1: publish tool; Round 2: publish L5 loop-policy-ts-v1; Round 3: finish_evolution.
                if "r_pub" not in seen_ids:
                    return _tool_turn("r_pub", "python_inspect", {"code": "@tool(role='preflight')\ndef check_ok(args):\n    return {'ok': True}\n"})
                if "r_pol" not in seen_ids:
                    policy = (
                        "// loop-policy-ts-v1\n"
                        "import type { PolicyResult } from \"@harness/orchestration\";\n"
                        "export function initialState() { return null; }\n"
                        "export function reduce(): PolicyResult {\n"
                        "  return { state: null, policy: { use: {}, flow: { onSettle: \"inherit\" }, "
                        "evolution: { everyNUnits: 0, maxRounds: 6 }, controls: { unitTurnBudget: 10 } } };\n"
                        "}"
                    )
                    return _tool_turn("r_pol", "reflect_component", {
                        "op": "define", "kind": "orchestration", "name": "ctrl_only",
                        "body": policy, "summary": "controls-only L5 policy"})
            return _tool_turn("r_fin", "finish_evolution", {"decision": "evolved", "note": "completed multi-round review"})
        if "iteration=1/" in prompt:
            if "t1_e" not in seen_ids:
                return _tool_turn("t1_e", "edit", {"path": "baseline.py", "oldText": "return 0", "newText": "return 1"})
            return _tool_turn("t1_s", "submit_candidate", {"path": "baseline.py", "decision": "i1"})
        if "iteration=2/" in prompt:
            if "t2_e" not in seen_ids:
                return _tool_turn("t2_e", "bash", {"command": "printf 'def solve():\\n    return 42\\n' > baseline.py"})
            return _tool_turn("t2_s", "submit_candidate", {"path": "baseline.py", "decision": "i2"})
        if "iteration=3/" in prompt:
            if "t3_e" not in seen_ids:
                return _tool_turn("t3_e", "bash", {"command": "printf 'def solve():\\n    return 3\\n' > baseline.py"})
            return _tool_turn("t3_s", "submit_candidate", {"path": "baseline.py", "decision": "i3"})
        if "iteration=4/" in prompt:
            if "t4_e" not in seen_ids:
                return _tool_turn("t4_e", "bash", {"command": "printf 'def solve():\\n    return 4\\n' > baseline.py"})
            return _tool_turn("t4_s", "submit_candidate", {"path": "baseline.py", "decision": "i4"})
        if "iteration=5/" in prompt:
            # Submit duplicate of i3 (already evaluated bytes -> duplicate_submission block -> ADAPT #2).
            if _seen(body, "duplicate_submission"):
                return _text_turn("duplicate blocked; cannot improve this turn")
            if "t5_w" not in seen_ids:
                return _tool_turn("t5_w", "bash", {"command": "printf 'def solve():\\n    return 3\\n' > dup.py"})
            return _tool_turn("t5_s", "submit_candidate", {"path": "dup.py", "decision": "dup of i3"})
        if "iteration=6/" in prompt:
            if "t6_w" not in seen_ids:
                return _tool_turn("t6_w", "bash", {"command": "printf 'def solve():\\n    return 6\\n' > draft6.py"})
            return _tool_turn("t6_s", "submit_candidate", {"path": "draft6.py", "decision": "i6"})
        return _text_turn("done")

    result = run_algorithm(
        tmp_path, evolution_arm="full", iterations=6, responder=responder,
        extra_algorithm={"enable_codemode": True, "max_wall_seconds": None, "max_model_calls": 60, "max_consecutive_duplicates": 3, "plateau_switch_after": 2},
    )
    out = result["out"]
    meta = json.loads((out / "run_meta.json").read_text(encoding="utf-8"))
    assert meta.get("codemode_active") is True
    assert meta.get("pi_version") == info.version

    reviews = [json.loads(line) for line in (out / "harness_pi" / "evolution-reviews.jsonl").read_text(encoding="utf-8").splitlines() if line.strip()]
    assert len(reviews) >= 2, f"expected >=2 ADAPT reviews (second after L5 policy + duplicate), got {reviews}"
    assert reviews[0]["decision"] == "evolved", f"maxRounds=6 must let 3-round ADAPT finish cleanly: {reviews[0]}"
    assert all(r.get("reflect_track") == "unified" and isinstance(r.get("trigger_signals"), list) for r in reviews)
    adapt_reqs = [r for r in result["sse"].requests if "finish_evolution" in _tool_names(r)]
    adapt_tools = _tool_names(adapt_reqs[0])
    assert "codemode" in adapt_tools, f"native ADAPT on Pi 1.10 must include codemode: {adapt_tools}"
    assert "read" in adapt_tools and "bash" in adapt_tools and "reflect_component" in adapt_tools, adapt_tools
    assert "write" not in adapt_tools and "edit" not in adapt_tools and "submit_candidate" not in adapt_tools, adapt_tools
    adapt_blob = json.dumps(adapt_reqs[0], ensure_ascii=False)
    for field in ("trigger_signals", "reflect_track", "kernel_cadence"):
        assert field in adapt_blob, f"ADAPT request missing {field}"

    hist = [json.loads(line) for line in (out / "history.jsonl").read_text(encoding="utf-8").splitlines() if line.strip()]
    dups = [row for row in hist if row.get("decision") == "duplicate_submission"]
    assert dups and int(dups[0].get("no_progress_streak", 0)) >= 3, f"expected duplicate to advance no_progress_streak: {dups}"


@pytest.mark.skipif(not _HAS_PI_ALGO, reason="Phase 3 pi_algorithm.py not present yet")
def test_declarative_controls_parent_selection_sha_prefix(tmp_path):
    """ADAPT declarative controls with an 8-char sha prefix take effect immediately on the next iteration."""
    import hashlib
    iter1_code = "def solve():\n    return 11\n"
    iter1_prefix = hashlib.sha256(iter1_code.encode("utf-8")).hexdigest()[:8]

    def responder(body):
        tools = _tool_names(body)
        tool_msgs = _tool_messages(body)
        seen_ids = {m.get("tool_call_id") or m.get("toolCallId") for m in tool_msgs}
        prompt = _prompt_blob(body)
        if "finish_evolution" in tools:
            if "p_decl" not in seen_ids:
                return _tool_turn("p_decl", "reflect_component", {
                    "op": "define", "kind": "orchestration", "name": "select_iter1",
                    "body": json.dumps({"policy": {"controls": {"parentSelection": iter1_prefix, "unitTurnBudget": 7}}}),
                    "summary": "select iter1 candidate by sha prefix",
                })
            return _tool_turn("p_fin", "finish_evolution", {"decision": "evolved", "note": "selected iter1 by sha prefix"})
        if "iteration=1/" in prompt:
            if "w1" not in seen_ids:
                return _tool_turn("w1", "bash", {"command": "printf 'def solve():\\n    return 11\\n' > baseline.py"})
            return _tool_turn("s1", "submit_candidate", {"path": "baseline.py", "decision": "c1"})
        if "iteration=2/" in prompt:
            if "w2" not in seen_ids:
                return _tool_turn("w2", "bash", {"command": "printf 'def solve():\\n    return 42\\n' > baseline.py"})
            return _tool_turn("s2", "submit_candidate", {"path": "baseline.py", "decision": "c2 best"})
        if "iteration=3/" in prompt:
            if "w3" not in seen_ids:
                return _tool_turn("w3", "bash", {"command": "printf 'def solve():\\n    return 13\\n' > baseline.py"})
            return _tool_turn("s3", "submit_candidate", {"path": "baseline.py", "decision": "c3"})
        if "iteration=4/" in prompt:
            if "w4" not in seen_ids:
                return _tool_turn("w4", "bash", {"command": "printf 'def solve():\\n    return 14\\n' > baseline.py"})
            return _tool_turn("s4", "submit_candidate", {"path": "baseline.py", "decision": "c4 triggers adapt"})
        if "iteration=5/" in prompt:
            if "e5" not in seen_ids:
                return _tool_turn("e5", "edit", {"path": "baseline.py", "oldText": "return 11", "newText": "return 15"})
            return _tool_turn("s5", "submit_candidate", {"path": "baseline.py", "decision": "branch from iter1 parent"})
        return _text_turn("done")

    result = run_algorithm(tmp_path, evolution_arm="full", iterations=5, responder=responder)
    out = result["out"]
    adapt_reqs = [r for r in result["sse"].requests if "finish_evolution" in _tool_names(r)]
    assert adapt_reqs, "expected ADAPT to run after iteration 4"
    tool_errors = [json.dumps(m) for req in adapt_reqs for m in _tool_messages(req) if m.get("isError") or "invalid" in str(m.get("content", "")).lower()]
    assert not [e for e in tool_errors if "parentSelection" in e], tool_errors
    prompts5 = [_prompt_blob(r) for r in result["sse"].requests if "iteration=5/" in _prompt_blob(r)]
    assert prompts5 and "applied=archive" in prompts5[0], prompts5[:1]
    assert "return 15" in (out / "candidates" / "candidate_005.py").read_text(encoding="utf-8")



def test_hypothesis_from_submit_reaches_evaluated_history_row(tmp_path):
    """Slice 3: submit_candidate's decision is recorded on the evaluated history row,
    crossing into the strategy trajectory ledger (hyp:...) and the ADAPT envelope."""
    def responder(body):
        prompt = _prompt_blob(body)
        tool_msgs = _tool_messages(body)
        if "finish_evolution" in _tool_names(body):
            if not tool_msgs:
                return _tool_turn("a_pub", "python_inspect", {"code": "def check_ok(args):\n    return {'ok': True}\n"})
            ids = [m.get("tool_call_id") or m.get("toolCallId") for m in tool_msgs]
            if "a_policy" not in ids:
                return _tool_turn("a_policy", "reflect_component", {
                    "op": "define", "kind": "orchestration", "name": "select_iter1",
                    "body": json.dumps({"policy": {"controls": {"parentSelection": "best", "unitTurnBudget": 7}}}),
                    "summary": "keep best parent",
                })
            return _tool_turn("f1", "finish_evolution", {"decision": "evolved", "note": "reviewed"})
        seen_ids = {m.get("tool_call_id") or m.get("toolCallId") for m in tool_msgs}

        # Each iteration writes a distinct candidate value so every evaluation is fresh
        # (no duplicate short-circuit) and the trajectory ledger grows with hypotheses.
        for idx, (marker, value, decision) in enumerate((
            ("iteration=1/4", "1", "constant 1 should raise relative score"),
            ("iteration=2/4", "2", "constant 2 should raise relative score"),
            ("iteration=3/4", "0", "revert to zero scores 0.25"),
            ("iteration=4/4", "3", "constant 3 should raise relative score"),
        ), start=1):
            if marker not in prompt:
                continue
            write_id = f"h{idx}_w"
            submit_id = f"h{idx}_s"
            if write_id not in seen_ids and not _seen(body, f"return {value}"):
                return _tool_turn(write_id, "bash", {"command": f"printf 'def solve():\\n    return {value}\\n' > baseline.py"})
            if submit_id not in seen_ids:
                return _tool_turn(submit_id, "submit_candidate", {"path": "baseline.py", "decision": decision})
        return _text_turn("done")
    result = run_algorithm(tmp_path, evolution_arm="full", iterations=4, responder=responder)
    hist = [json.loads(l) for l in (result["out"] / "history.jsonl").read_text(encoding="utf-8").splitlines() if l.strip()]
    evaluated = [row for row in hist if row.get("decision") not in ("evolved", "adapt_review") and row.get("iteration") is not None]
    assert evaluated, hist
    hyps = {row.get("hypothesis") for row in evaluated}
    assert "constant 1 should raise relative score" in hyps, hyps
    # The documented prompt schema is "budget_facts", but the compact dossier emits it under
    # "cadence_and_budget"; no dossier may still carry the raw "budget_facts" key.
    assert "budget_facts" not in json.dumps(result["sse"].requests)
    pub = [json.loads(l) for l in next(result["out"].rglob("public-events.jsonl")).read_text(encoding="utf-8").splitlines() if l.strip()]
    assert any(e.get("hypothesis") == "constant 1 should raise relative score" for e in pub if e.get("type") == "receipt"), pub[:2]

    # Independent strategy dossier run: ADAPT must receive the strategy ledger with hyp: lines,
    # pareto anchors, the unfiltered token totals and the current settled iteration in the ledger.
    tmp2 = tmp_path / "strategy"
    tmp2.mkdir()

    def strategy_responder(body):
        prompt = _prompt_blob(body)
        seen_ids = {m.get("tool_call_id") or m.get("toolCallId") for m in _tool_messages(body)}
        if "finish_evolution" in _tool_names(body):
            if "r_pub" not in seen_ids:
                return _tool_turn("r_pub", "reflect_component", {"op": "define", "kind": "orchestration", "name": "keep_draft_policy",
                    "body": json.dumps({"policy": {"controls": {"parentSelection": "keep_draft", "unitTurnBudget": 4}}}),
                    "summary": "keep draft"})
            return _tool_turn("finish_evolution", "finish_evolution", {"decision": "no_change", "note": "ok"})
        for idx, (marker, value, decision) in enumerate((
            ("iteration=1/6", "1", "constant 1 should raise relative score"),
            ("iteration=2/6", "0", "revert to zero"),
            ("iteration=3/6", "2", "constant 2 should raise relative score"),
            ("iteration=4/6", "0", "revert to zero"),
            ("iteration=5/6", "3", "constant 3 should raise relative score"),
            ("iteration=6/6", "0", "revert to zero"),
        ), start=1):
            if marker not in prompt:
                continue
            write_id = f"sr{idx}_w"
            submit_id = f"sr{idx}_s"
            if write_id not in seen_ids and not _seen(body, f"return {value}"):
                return _tool_turn(write_id, "bash", {"command": f"printf 'def solve():\\n    return {value}\\n' > baseline.py"})
            if submit_id not in seen_ids:
                return _tool_turn(submit_id, "submit_candidate", {"path": "baseline.py", "decision": decision})
        return _text_turn("done")

    result2 = run_algorithm(tmp2, evolution_arm="full", iterations=6, responder=strategy_responder)
    ad_blobs = [json.dumps(q, ensure_ascii=False) for q in result2["sse"].requests if "finish_evolution" in _tool_names(q)]
    assert ad_blobs, "full arm must send ADAPT requests"
    hyp_blob = next((blob for blob in ad_blobs if "hyp:" in blob), None)
    assert hyp_blob is not None, "the strategy ledger should surface the hypothesis: " + str([b[:200] for b in ad_blobs])
    assert "early" in hyp_blob and "late" in hyp_blob, "search_topology early/late gain must reach the strategy dossier"
