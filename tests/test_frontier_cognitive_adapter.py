"""Exercise the Frontier algorithm contract with a local scripted model and scorer."""

from __future__ import annotations

import asyncio
import json
import os
import subprocess
import sys
import tempfile
import threading
import types
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path


class AttrDict(dict):
    __getattr__ = dict.__getitem__


class FrontierCognitiveAdapterTest(unittest.TestCase):
    def test_domain_policy_controls_cadence_parent_and_precheck(self) -> None:
        import importlib
        from unittest.mock import patch

        base = types.ModuleType("frontier_eval.algorithms.base")
        base.Algorithm = type("Algorithm", (), {})
        task_base = types.ModuleType("frontier_eval.tasks.base")
        task_base.Task = type("Task", (), {})
        with patch.dict(sys.modules, {"frontier_eval.algorithms.base": base, "frontier_eval.tasks.base": task_base}):
            algorithm = importlib.import_module("integrations.frontier_engineering.algorithm")
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            initial = root / "baseline.py"
            initial.write_text("0")
            runner = algorithm.CognitiveHarnessAlgorithm.__new__(algorithm.CognitiveHarnessAlgorithm)
            runner.repo_root = root
            runner.cfg = AttrDict(run=AttrDict(output_dir=str(root / "run")),
                algorithm=AttrDict(evolution_every_n_units=1, iterations=2, max_model_calls=3, evolution_arm="full"),
                llm=AttrDict(api_key="scripted", model="scripted", api_base="http://unused", max_tokens=100))
            calls: list[dict] = []
            evaluations: list[str] = []

            def runtime(payload: dict, _env: dict) -> dict:
                calls.append(dict(payload))
                if payload["op"] == "settle":
                    return {"domain_policy": {"controls": {"parentSelection": "root", "editMode": "patch",
                        "precheckTools": ["guard"]}, "evolution": {"everyNUnits": 0}}}
                if payload["op"] == "precheck":
                    return {"error": "unsafe candidate" if payload["code"] == "2" else ""}
                if payload["op"] == "evolve":
                    self.fail("disabled evolution should not consume a model call")
                attempt = root / "run/harness/runtime-attempt.json"
                attempt.parent.mkdir(parents=True, exist_ok=True)
                attempt.write_text(json.dumps({"model_calls": 1, "usage": []}))
                return {"code": str(len([call for call in calls if call["op"] == "propose"]))}

            def evaluate(path: Path) -> dict:
                evaluations.append(path.read_text())
                return {"valid": 1, "combined_score": float(path.read_text())}

            task = types.SimpleNamespace(NAME="scripted", initial_program_path=lambda: initial, evaluate_program=evaluate)
            with patch.object(runner, "_runtime", side_effect=runtime):
                asyncio.run(runner.run(task))
            self.assertEqual(evaluations, ["0", "1", "3"])
            self.assertEqual([call["code"] for call in calls if call["op"] == "propose"], ["0", "0", "0"])
            self.assertEqual([call["edit_mode"] for call in calls if call["op"] == "propose"], ["patch", "patch", "patch"])
            self.assertEqual([call["code"] for call in calls if call["op"] == "precheck"], ["1", "2", "3"])
            self.assertTrue(all(call["prime_p1"] for call in calls if call["op"] == "precheck"))
            result = json.loads((root / "run/result.json").read_text())
            self.assertEqual(result["model_calls"], 3)
            self.assertEqual(result["best_score"], 3)
            self.assertEqual(result["evaluated_candidates"], 2)
            self.assertEqual(result["precheck_rejections"], 1)
            self.assertTrue(result["baseline_evaluated"])

    def test_failed_candidate_attempt_continues_and_reports_incomplete_run(self) -> None:
        import importlib
        from unittest.mock import patch

        base = types.ModuleType("frontier_eval.algorithms.base")
        base.Algorithm = type("Algorithm", (), {})
        task_base = types.ModuleType("frontier_eval.tasks.base")
        task_base.Task = type("Task", (), {})
        with patch.dict(sys.modules, {"frontier_eval.algorithms.base": base, "frontier_eval.tasks.base": task_base}):
            algorithm = importlib.import_module("integrations.frontier_engineering.algorithm")
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            initial = root / "baseline.py"
            initial.write_text("0")
            runner = algorithm.CognitiveHarnessAlgorithm.__new__(algorithm.CognitiveHarnessAlgorithm)
            runner.repo_root = root
            runner.cfg = AttrDict(run=AttrDict(output_dir=str(root / "run")),
                algorithm=AttrDict(evolution_every_n_units=1, iterations=2, max_model_calls=2, evolution_arm="fixed"),
                llm=AttrDict(api_key="scripted", model="scripted", api_base="http://unused", max_tokens=100))
            attempts = 0

            def runtime(payload: dict, _env: dict) -> dict:
                nonlocal attempts
                if payload["op"] == "settle":
                    return {}
                attempts += 1
                attempt = root / "run/harness/runtime-attempt.json"
                attempt.parent.mkdir(exist_ok=True)
                attempt.write_text(json.dumps({"model_calls": 1, "usage": [{"total_tokens": 7}]}))
                if attempts == 1:
                    raise RuntimeError("finish_reason=length")
                return {"code": "1"}

            task = types.SimpleNamespace(NAME="scripted", initial_program_path=lambda: initial,
                evaluate_program=lambda path: {"valid": 1, "combined_score": int(path.read_text())})
            with patch.object(runner, "_runtime", side_effect=runtime):
                asyncio.run(runner.run(task))
            result = json.loads((root / "run/result.json").read_text())
            self.assertEqual(result["best_score"], 1)
            self.assertEqual(result["model_calls"], 2)
            self.assertEqual(result["usage"]["total_tokens"], 14)
            self.assertEqual(result["evaluated_candidates"], 1)
            self.assertEqual(result["attempted_iterations"], 2)
            self.assertFalse(result["completed"])
            self.assertEqual(result["stop_reason"], "model_budget_exhausted")

    def test_retries_preserve_candidate_target_and_bound_repeated_failures(self) -> None:
        import importlib
        from unittest.mock import patch

        base = types.ModuleType("frontier_eval.algorithms.base")
        base.Algorithm = type("Algorithm", (), {})
        task_base = types.ModuleType("frontier_eval.tasks.base")
        task_base.Task = type("Task", (), {})
        with patch.dict(sys.modules, {"frontier_eval.algorithms.base": base, "frontier_eval.tasks.base": task_base}):
            algorithm = importlib.import_module("integrations.frontier_engineering.algorithm")
        for permanent in (False, True):
            with self.subTest(permanent=permanent), tempfile.TemporaryDirectory() as temporary:
                root = Path(temporary)
                initial = root / "baseline.py"
                initial.write_text("0")
                runner = algorithm.CognitiveHarnessAlgorithm.__new__(algorithm.CognitiveHarnessAlgorithm)
                runner.repo_root = root
                runner.cfg = AttrDict(run=AttrDict(output_dir=str(root / "run")),
                    algorithm=AttrDict(evolution_every_n_units=1, iterations=2, max_model_calls=None, evolution_arm="fixed"),
                    llm=AttrDict(api_key="scripted", model="scripted", api_base="http://unused", max_tokens=100))
                proposals = []
                settlements = []

                def runtime(payload: dict, _env: dict) -> dict:
                    if payload["op"] == "settle":
                        settlements.append(payload)
                        return {}
                    proposals.append(payload)
                    attempt = root / "run/harness/runtime-attempt.json"
                    attempt.parent.mkdir(parents=True, exist_ok=True)
                    attempt.write_text('{"model_calls":1,"usage":[]}')
                    if permanent or len(proposals) == 1:
                        raise RuntimeError("temporary model failure")
                    return {"code": str(len(proposals))}

                task = types.SimpleNamespace(NAME="scripted", initial_program_path=lambda: initial,
                    evaluate_program=lambda path: {"valid": 1, "combined_score": int(path.read_text()),
                        "public_measure": 17.25, "nested": {"private": 1}, "nonfinite": float("nan")})
                with patch.object(runner, "_runtime", side_effect=runtime):
                    asyncio.run(runner.run(task))
                result = json.loads((root / "run/result.json").read_text())
                self.assertEqual(len(proposals), 3)
                self.assertEqual(result["completed"], not permanent)
                self.assertEqual(result["evaluated_candidates"], 0 if permanent else 2)
                self.assertEqual(result["stop_reason"], "consecutive_failures_exhausted" if permanent else "iterations_exhausted")
                event = json.loads((root / "run/history.jsonl").read_text().splitlines()[0])
                self.assertEqual(event["metrics"], {"valid": 1, "combined_score": 0, "public_measure": 17.25})
                self.assertIn('"public_measure": 17.25', proposals[0]["history"])
                self.assertIn('"public_measure": 17.25', settlements[0]["pass_result"]["facts"][-1])

    def test_driver_records_action_exhaustion_then_scores_next_candidate(self) -> None:
        import importlib
        from unittest.mock import patch

        base = types.ModuleType("frontier_eval.algorithms.base")
        base.Algorithm = type("Algorithm", (), {})
        task_base = types.ModuleType("frontier_eval.tasks.base")
        task_base.Task = type("Task", (), {})
        with patch.dict(sys.modules, {"frontier_eval.algorithms.base": base, "frontier_eval.tasks.base": task_base}):
            algorithm = importlib.import_module("integrations.frontier_engineering.algorithm")
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            initial = root / "initial.py"
            initial.write_text("0")
            runner = algorithm.CognitiveHarnessAlgorithm.__new__(algorithm.CognitiveHarnessAlgorithm)
            runner.repo_root = root
            runner.cfg = AttrDict(run=AttrDict(output_dir=str(root / "run")),
                algorithm=AttrDict(evolution_every_n_units=1, iterations=2, max_model_calls=2, evolution_arm="fixed"),
                llm=AttrDict(api_key="scripted", model="scripted", api_base="http://unused", max_tokens=256))
            attempts = 0

            def runtime(payload: dict, _env: dict) -> dict:
                nonlocal attempts
                if payload["op"] == "settle":
                    return {}
                attempts += 1
                attempt = root / "run/harness/runtime-attempt.json"
                attempt.parent.mkdir(parents=True, exist_ok=True)
                attempt.write_text('{"model_calls":1,"usage":[]}')
                if attempts == 1:
                    return {"code": None, "error": "action_exhausted", "receipts": [{"action":
                        {"op": "read_component", "name": "old"}, "receipt": {"error": "component unavailable"}}]}
                return {"code": "1"}

            task = types.SimpleNamespace(NAME="scripted", initial_program_path=lambda: initial,
                evaluate_program=lambda path: {"valid": 1, "combined_score": int(path.read_text())})
            with patch.object(runner, "_runtime", side_effect=runtime):
                asyncio.run(runner.run(task))
            rows = [json.loads(line) for line in (root / "run/history.jsonl").read_text().splitlines()]
            rows = [row for row in rows if row.get("kind") != "orchestration.cadence"]
            self.assertEqual(rows[1]["kind"], "protocol_failure")
            self.assertEqual(rows[1]["error"], "action_exhausted")
            self.assertEqual(rows[1]["receipts"][0]["action"]["op"], "read_component")
            result = json.loads((root / "run/result.json").read_text())
            self.assertEqual(result["evaluated_candidates"], 1)
            self.assertEqual(result["best_score"], 1)
            self.assertEqual(result["failed_model_calls"], 1)

    def test_driver_records_exhausted_evolution_actions(self) -> None:
        import importlib
        from unittest.mock import patch

        base = types.ModuleType("frontier_eval.algorithms.base")
        base.Algorithm = type("Algorithm", (), {})
        task_base = types.ModuleType("frontier_eval.tasks.base")
        task_base.Task = type("Task", (), {})
        with patch.dict(sys.modules, {"frontier_eval.algorithms.base": base, "frontier_eval.tasks.base": task_base}):
            algorithm = importlib.import_module("integrations.frontier_engineering.algorithm")
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            initial = root / "baseline.py"
            initial.write_text("0")
            runner = algorithm.CognitiveHarnessAlgorithm.__new__(algorithm.CognitiveHarnessAlgorithm)
            runner.repo_root = root
            runner.cfg = AttrDict(run=AttrDict(output_dir=str(root / "run")),
                algorithm=AttrDict(evolution_every_n_units=1, iterations=1, max_model_calls=3, evolution_arm="full"),
                llm=AttrDict(api_key="scripted", model="scripted", api_base="http://unused", max_tokens=256))
            receipt = {"action": {"op": "read_component", "name": "missing"},
                "receipt": {"error": "component unavailable"}}

            def runtime(payload: dict, _env: dict) -> dict:
                if payload["op"] == "settle":
                    return {}
                attempt = root / "run/harness/runtime-attempt.json"
                attempt.parent.mkdir(parents=True, exist_ok=True)
                attempt.write_text('{"model_calls":1,"usage":[]}')
                if payload["op"] == "propose":
                    return {"code": "1"}
                return {"error": "action_exhausted", "applied": [],
                    "continue_evolution": False, "receipts": [receipt]}

            task = types.SimpleNamespace(NAME="scripted", initial_program_path=lambda: initial,
                evaluate_program=lambda path: {"valid": 1, "combined_score": int(path.read_text())})
            with patch.object(runner, "_runtime", side_effect=runtime):
                asyncio.run(runner.run(task))
            rows = [json.loads(line) for line in (root / "run/history.jsonl").read_text().splitlines()]
            rows = [row for row in rows if row.get("kind") != "orchestration.cadence"]
            failures = [row for row in rows if row.get("kind") == "protocol_failure"]
            self.assertEqual(len(failures), 1)
            self.assertEqual(failures[0]["operation"], "evolve")
            self.assertEqual(failures[0]["error"], "action_exhausted")
            self.assertEqual(failures[0]["receipts"], [receipt])
            self.assertEqual(json.loads((root / "run/result.json").read_text())["model_calls"], 2)

    def test_length_recovery_keeps_current_receipts_and_archives_settled_reasoning(self) -> None:
        requests: list[dict] = []
        replies = iter([
            {"finish_reason": "length", "message": {"content": "", "reasoning_content": "unfinished" * 1000}},
            {"finish_reason": "stop", "message": {"content": json.dumps({"code": "candidate", "decision": "Test hypothesis A"}), "reasoning_content": "candidate reasoning" * 1000}},
            {"finish_reason": "length", "message": {"content": '{"changes":[', "reasoning_content": "unfinished review" * 1000}},
            {"finish_reason": "stop", "message": {"content": '{"changes":[]}', "reasoning_content": "review reasoning" * 1000}},
        ])

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self) -> None:
                requests.append(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
                body = json.dumps({"choices": [next(replies)], "usage": {"total_tokens": 7}}).encode()
                self.send_response(200)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *_args: object) -> None:
                pass

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            with tempfile.TemporaryDirectory() as temporary:
                runtime = Path(__file__).resolve().parents[1] / "integrations/frontier_engineering/runtime.ts"
                base = {"root": temporary, "task": "test", "history": "valid baseline", "model": "scripted",
                    "api_base": f"http://127.0.0.1:{server.server_port}", "max_tokens": 32768,
                    "remaining_model_calls": 2, "max_turns": 2, "reasoning_projection": True, "reasoning_effort": "high"}

                def invoke(**payload: object) -> dict:
                    result = subprocess.run(["node", "--experimental-transform-types", str(runtime)],
                        input=json.dumps({**base, **payload}), text=True, capture_output=True, timeout=20)
                    self.assertEqual(result.returncode, 0, result.stderr)
                    return json.loads(result.stdout)

                proposed = invoke(op="propose", code="baseline")
                self.assertEqual(proposed["code"], "candidate")
                self.assertEqual(proposed["model_calls"], 2)
                self.assertEqual(len(proposed["usage"]), 2)
                self.assertEqual(requests[0]["reasoning_effort"], "high")
                self.assertEqual(requests[1]["reasoning_effort"], "low")
                self.assertIn("minimal edits JSON", requests[1]["messages"][-1]["content"])
                self.assertIn("unfinished", json.dumps(requests[1]))
                evolved = invoke(op="evolve", feedback={"valid": True, "score": 2, "decision": proposed["decision"]},
                    pass_result={"pass": 1, "max_iterations": 2, "executed": 1, "new_states": 1,
                        "failures": 0, "surprises": 0, "completed": False, "no_progress": False, "facts": ["valid"]})
                self.assertEqual(evolved["model_calls"], 2)
                self.assertEqual(evolved["projected_chars"], 0)
                for request in requests[2:]:
                    self.assertIn("Test hypothesis A", json.dumps(request))
                    self.assertNotIn("candidate reasoning", json.dumps(request))
                self.assertEqual(requests[2]["reasoning_effort"], "high")
                self.assertEqual(requests[3]["reasoning_effort"], "low")
                self.assertIn("unfinished review", json.dumps(requests[3]))
                archive = (Path(temporary) / "harness/model-trace.jsonl").read_text()
                self.assertIn("candidate reasoning", archive)
        finally:
            server.shutdown()
            server.server_close()
            thread.join()

    def test_large_candidate_reserves_context_for_output_before_model_call(self) -> None:
        requests: list[dict] = []

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self) -> None:
                request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                requests.append(request)
                total = 69633 + request["max_tokens"]
                accepted = total <= 102400
                body = (json.dumps({"choices": [{"finish_reason": "stop",
                    "message": {"content": '{"code":"candidate"}'}}]}) if accepted else
                    json.dumps({"error": {"message": "maximum context length is 102400 tokens; "
                        "69633 in the messages, 32768 in the completion"}})).encode()
                self.send_response(200 if accepted else 400)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *_args: object) -> None:
                pass

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            with tempfile.TemporaryDirectory() as temporary:
                runtime = Path(__file__).resolve().parents[1] / "integrations/frontier_engineering/runtime.ts"
                program = "x" * 209000
                response = subprocess.run(["node", "--experimental-transform-types", str(runtime)],
                    input=json.dumps({"op": "propose", "root": temporary, "task": "test", "history": "",
                        "code": program, "model": "scripted", "api_base": f"http://127.0.0.1:{server.server_port}",
                        "max_tokens": 32768, "context_window_tokens": 102400,
                        "remaining_model_calls": 1, "max_turns": 1}),
                    text=True, capture_output=True, timeout=20)
                self.assertEqual(response.returncode, 0, response.stderr)
                self.assertEqual(json.loads(response.stdout)["code"], "candidate")
                self.assertEqual(len(requests), 1)
                self.assertIn(program, requests[0]["messages"][-1]["content"])
                self.assertLessEqual(requests[0]["max_tokens"], 31743)
        finally:
            server.shutdown()
            server.server_close()
            thread.join()

    def test_repeated_large_candidates_keep_current_source_and_drop_old_exchanges(self) -> None:
        requests: list[dict] = []
        source = "x" * 209000

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self) -> None:
                request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                requests.append(request)
                input_tokens = len(json.dumps(request["messages"], separators=(",", ":"))) // 3
                accepted = input_tokens + request["max_tokens"] <= 102400
                body = (json.dumps({"choices": [{"message": {"content": json.dumps({"code": source})}}]})
                    if accepted else json.dumps({"error": {"message": "maximum context length 102400"}})).encode()
                self.send_response(200 if accepted else 400)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *_args: object) -> None:
                pass

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            with tempfile.TemporaryDirectory() as temporary:
                runtime = Path(__file__).resolve().parents[1] / "integrations/frontier_engineering/runtime.ts"
                base = {"root": temporary, "task": "test", "history": "score=1", "code": source,
                    "model": "scripted", "api_base": f"http://127.0.0.1:{server.server_port}",
                    "max_tokens": 32768, "context_window_tokens": 102400,
                    "remaining_model_calls": 1, "max_turns": 1, "reasoning_projection": False}

                def invoke(op: str, **fields: object) -> dict:
                    process = subprocess.run(["node", "--experimental-transform-types", str(runtime)],
                        input=json.dumps({**base, "op": op, **fields}), text=True, capture_output=True, timeout=20)
                    self.assertEqual(process.returncode, 0, process.stderr)
                    return json.loads(process.stdout)

                self.assertEqual(invoke("propose")["code"], source)
                invoke("settle", feedback={"iteration": 1, "valid": True, "score": 1, "improved": True},
                    pass_result={"pass": 1, "max_iterations": 2, "executed": 1, "new_states": 1,
                        "failures": 0, "surprises": 0, "completed": False, "no_progress": False, "facts": ["score=1"]})
                saved = json.loads((Path(temporary) / "harness/runtime-state.json").read_text())
                self.assertIn("settled_content", saved["histories"]["propose"][0])
                self.assertEqual(invoke("propose")["code"], source)
                self.assertEqual(len(requests), 2)
                self.assertIn(source, requests[1]["messages"][-1]["content"])
                self.assertFalse(any(source in message["content"] for message in requests[1]["messages"][:-1]))
                self.assertTrue(any("Settlement receipt:" in message["content"]
                    for message in requests[1]["messages"][:-1]),
                    [(message["role"], message["content"][:120]) for message in requests[1]["messages"][:-1]])
        finally:
            server.shutdown()
            server.server_close()
            thread.join()

    def test_provider_context_rejection_calibrates_next_attempt(self) -> None:
        requests: list[dict] = []

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self) -> None:
                request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                requests.append(request)
                accepted = 85000 + request["max_tokens"] <= 102400
                body = (json.dumps({"choices": [{"message": {"content": '{"code":"candidate"}'}}],
                    "usage": {"prompt_tokens": 85000}}) if accepted else
                    json.dumps({"error": {"message": "maximum context length 102400; "
                        "85000 tokens in the messages"}})).encode()
                self.send_response(200 if accepted else 400)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *_args: object) -> None:
                pass

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            with tempfile.TemporaryDirectory() as temporary:
                runtime = Path(__file__).resolve().parents[1] / "integrations/frontier_engineering/runtime.ts"
                payload = {"op": "propose", "root": temporary, "task": "test", "history": "",
                    "code": "x" * 200000, "model": "scripted",
                    "api_base": f"http://127.0.0.1:{server.server_port}", "max_tokens": 32768,
                    "context_window_tokens": 102400, "remaining_model_calls": 2, "max_turns": 1}
                first = subprocess.run(["node", "--experimental-transform-types", str(runtime)],
                    input=json.dumps(payload), text=True, capture_output=True, timeout=20)
                self.assertEqual(first.returncode, 0, first.stderr)
                self.assertEqual(json.loads(first.stdout)["model_calls"], 2)
                self.assertEqual(len(requests), 2)
                self.assertLessEqual(requests[1]["max_tokens"], 16376)
                second = subprocess.run(["node", "--experimental-transform-types", str(runtime)],
                    input=json.dumps({**payload, "remaining_model_calls": 1}),
                    text=True, capture_output=True, timeout=20)
                self.assertEqual(second.returncode, 0, second.stderr)
                self.assertEqual(json.loads(second.stdout)["code"], "candidate")
                self.assertEqual(len(requests), 3)
                self.assertLessEqual(requests[2]["max_tokens"], 16376)
        finally:
            server.shutdown()
            server.server_close()
            thread.join()

    def test_final_action_receipt_gets_one_bounded_candidate_submission(self) -> None:
        requests: list[dict] = []

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self) -> None:
                request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                requests.append(request)
                reply = ({"action": {"op": "read_component", "kind": "memory", "name": "missing"}}
                    if len(requests) <= 2 else {"code": "usable candidate"})
                body = json.dumps({"choices": [{"finish_reason": "stop",
                    "message": {"content": json.dumps(reply)}}], "usage": {"total_tokens": 3}}).encode()
                self.send_response(200)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *_args: object) -> None:
                pass

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            with tempfile.TemporaryDirectory() as temporary:
                runtime = Path(__file__).resolve().parents[1] / "integrations/frontier_engineering/runtime.ts"
                response = subprocess.run(["node", "--experimental-transform-types", str(runtime)],
                    input=json.dumps({"op": "propose", "root": temporary, "task": "test", "history": "",
                        "code": "baseline", "model": "scripted", "api_base": f"http://127.0.0.1:{server.server_port}",
                        "max_tokens": 256, "remaining_model_calls": 5, "max_turns": 4}),
                    text=True, capture_output=True, timeout=20)
                self.assertEqual(response.returncode, 0, response.stderr)
                proposal = json.loads(response.stdout)
                self.assertEqual(proposal["code"], "usable candidate")
                self.assertEqual(proposal["model_calls"], 3)
                self.assertEqual(len(proposal["receipts"]), 2)
                self.assertIn("Action receipt:", requests[2]["messages"][-1]["content"])
                self.assertIn("Submit now", requests[2]["messages"][-1]["content"])
        finally:
            server.shutdown()
            server.server_close()
            thread.join()

    def test_action_without_submission_budget_returns_receipts_instead_of_crashing(self) -> None:
        requests: list[dict] = []

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self) -> None:
                requests.append(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
                reply = {"action": {"op": "read_component", "kind": "memory", "name": "missing"}}
                body = json.dumps({"choices": [{"message": {"content": json.dumps(reply)}}]}).encode()
                self.send_response(200)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *_args: object) -> None:
                pass

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            with tempfile.TemporaryDirectory() as temporary:
                runtime = Path(__file__).resolve().parents[1] / "integrations/frontier_engineering/runtime.ts"
                response = subprocess.run(["node", "--experimental-transform-types", str(runtime)],
                    input=json.dumps({"op": "propose", "root": temporary, "task": "test", "history": "",
                        "code": "baseline", "model": "scripted", "api_base": f"http://127.0.0.1:{server.server_port}",
                        "max_tokens": 256, "remaining_model_calls": 4, "max_turns": 4}),
                    text=True, capture_output=True, timeout=20)
                self.assertEqual(response.returncode, 0, response.stderr)
                failure = json.loads(response.stdout)
                self.assertIsNone(failure["code"])
                self.assertEqual(failure["error"], "action_exhausted")
                self.assertEqual(len(failure["receipts"]), 3)
                self.assertEqual(failure["model_calls"], 3)
                self.assertEqual(len(requests), 3)
        finally:
            server.shutdown()
            server.server_close()
            thread.join()

    def test_driver_passes_configured_context_window_to_propose(self) -> None:
        import importlib
        from unittest.mock import patch

        base = types.ModuleType("frontier_eval.algorithms.base")
        base.Algorithm = type("Algorithm", (), {})
        task_base = types.ModuleType("frontier_eval.tasks.base")
        task_base.Task = type("Task", (), {})
        with patch.dict(sys.modules, {"frontier_eval.algorithms.base": base, "frontier_eval.tasks.base": task_base}):
            algorithm = importlib.import_module("integrations.frontier_engineering.algorithm")
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            initial = root / "initial.py"
            initial.write_text("0")
            runner = algorithm.CognitiveHarnessAlgorithm.__new__(algorithm.CognitiveHarnessAlgorithm)
            runner.repo_root = root
            runner.cfg = AttrDict(run=AttrDict(output_dir=str(root / "run")),
                algorithm=AttrDict(evolution_every_n_units=1, iterations=1, max_model_calls=1, evolution_arm="fixed"),
                llm=AttrDict(api_key="scripted", model="scripted", api_base="http://unused",
                    max_tokens=32768, context_window_tokens=102400))
            proposals: list[dict] = []

            def runtime(payload: dict, _env: dict) -> dict:
                if payload["op"] == "propose":
                    proposals.append(payload)
                    attempt = root / "run/harness/runtime-attempt.json"
                    attempt.parent.mkdir(parents=True, exist_ok=True)
                    attempt.write_text('{"model_calls":1,"usage":[]}')
                    return {"code": "1"}
                return {}

            task = types.SimpleNamespace(NAME="scripted", initial_program_path=lambda: initial,
                evaluate_program=lambda path: {"valid": 1, "combined_score": int(path.read_text())})
            with patch.object(runner, "_runtime", side_effect=runtime):
                asyncio.run(runner.run(task))
            self.assertEqual(len(proposals), 1)
            self.assertEqual(proposals[0]["context_window_tokens"], 102400)
            self.assertEqual(json.loads((root / "run/result.json").read_text())["evaluated_candidates"], 1)

    def test_policy_checker_repairs_once_before_evaluation(self) -> None:
        import importlib
        from unittest.mock import patch

        base = types.ModuleType("frontier_eval.algorithms.base")
        base.Algorithm = type("Algorithm", (), {})
        task_base = types.ModuleType("frontier_eval.tasks.base")
        task_base.Task = type("Task", (), {})
        with patch.dict(sys.modules, {"frontier_eval.algorithms.base": base, "frontier_eval.tasks.base": task_base}):
            algorithm = importlib.import_module("integrations.frontier_engineering.algorithm")
        for repaired_ok in (True, False):
            with self.subTest(repaired_ok=repaired_ok), tempfile.TemporaryDirectory() as temporary:
                root = Path(temporary)
                initial = root / "initial.py"
                initial.write_text("0")
                runner = algorithm.CognitiveHarnessAlgorithm.__new__(algorithm.CognitiveHarnessAlgorithm)
                runner.repo_root = root
                runner.cfg = AttrDict(run=AttrDict(output_dir=str(root / "run")),
                    algorithm=AttrDict(evolution_every_n_units=1, iterations=1, max_model_calls=2, evolution_arm="fixed"),
                    llm=AttrDict(api_key="scripted", model="scripted", api_base="http://unused", max_tokens=512))
                evaluated, checked, settled = [], [], []

                def runtime(payload, _env):
                    if payload["op"] == "settle":
                        settled.append(payload)
                        return {"domain_policy": {"pipeline": {"precheck": {
                            "tools": [{"name": "guard"}], "maxRepairs": 1}}}}
                    if payload["op"] == "precheck":
                        checked.append(payload["code"])
                        ok = payload["code"] == "2" and repaired_ok
                        return {"error": "" if ok else "fix draft", "repairable": not ok,
                            "outputs": {"precheck/guard": {"ref": {"kind": "tool", "name": "guard", "version": 1, "hash": "guard-v1"}, "summary": "" if ok else "fix draft", "status": "passed" if ok else "rejected"}}}
                    attempt = root / "run/harness/runtime-attempt.json"
                    attempt.parent.mkdir(parents=True, exist_ok=True)
                    attempt.write_text('{"model_calls":1,"usage":[]}')
                    if payload.get("repair_diagnostic"):
                        self.assertEqual(payload["repair_diagnostic"], "fix draft")
                        self.assertEqual(payload["remaining_model_calls"], 1)
                        return {"code": "2"}
                    return {"code": "1"}

                def evaluate(path):
                    evaluated.append(path.read_text())
                    return {"valid": 1, "combined_score": int(evaluated[-1])}

                task = types.SimpleNamespace(NAME="scripted", initial_program_path=lambda: initial,
                    evaluate_program=evaluate)
                with patch.object(runner, "_runtime", side_effect=runtime):
                    asyncio.run(runner.run(task))
                self.assertEqual(checked, ["1", "2"])
                self.assertEqual(evaluated, ["0", "2"] if repaired_ok else ["0"])
                output = settled[-1]["prior_outputs"]["precheck/guard"]
                self.assertEqual(output["firstCheck"]["status"], "rejected")
                self.assertEqual(output["status"], "passed" if repaired_ok else "rejected")

    def test_stage_shift_wakes_review_without_periodic_evolution(self) -> None:
        import importlib
        from unittest.mock import patch

        base = types.ModuleType("frontier_eval.algorithms.base")
        base.Algorithm = type("Algorithm", (), {})
        task_base = types.ModuleType("frontier_eval.tasks.base")
        task_base.Task = type("Task", (), {})
        with patch.dict(sys.modules, {"frontier_eval.algorithms.base": base, "frontier_eval.tasks.base": task_base}):
            algorithm = importlib.import_module("integrations.frontier_engineering.algorithm")
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            initial = root / "initial.py"
            initial.write_text("0")
            runner = algorithm.CognitiveHarnessAlgorithm.__new__(algorithm.CognitiveHarnessAlgorithm)
            runner.repo_root = root
            runner.cfg = AttrDict(run=AttrDict(output_dir=str(root / "run")),
                algorithm=AttrDict(evolution_every_n_units=1, iterations=2, max_model_calls=4, evolution_arm="full"),
                llm=AttrDict(api_key="scripted", model="scripted", api_base="http://unused", max_tokens=512))
            reviews = []

            def runtime(payload, _env):
                if payload["op"] == "settle":
                    return {"domain_policy": {"stage": {"name": "EXPLORE" if payload["pass_result"]["pass"] == 1 else "VERIFY"},
                        "evolution": {"everyNUnits": 0, "onEvents": ["stage_shift"]}}}
                attempt = root / "run/harness/runtime-attempt.json"
                attempt.parent.mkdir(parents=True, exist_ok=True)
                attempt.write_text('{"model_calls":1,"usage":[]}')
                if payload["op"] == "evolve":
                    reviews.append(payload["pass_result"]["pass"])
                    return {"applied": [], "continue_evolution": False}
                return {"code": "1"}

            task = types.SimpleNamespace(NAME="scripted", initial_program_path=lambda: initial,
                evaluate_program=lambda path: {"valid": 1, "combined_score": float(path.read_text())})
            with patch.object(runner, "_runtime", side_effect=runtime):
                asyncio.run(runner.run(task))
            self.assertEqual(reviews, [2])

    def test_review_overrides_skip_baseline_and_preserve_candidate_budget(self) -> None:
        import importlib
        from unittest.mock import patch

        base = types.ModuleType("frontier_eval.algorithms.base")
        base.Algorithm = type("Algorithm", (), {})
        task_base = types.ModuleType("frontier_eval.tasks.base")
        task_base.Task = type("Task", (), {})
        with patch.dict(sys.modules, {"frontier_eval.algorithms.base": base, "frontier_eval.tasks.base": task_base}):
            algorithm = importlib.import_module("integrations.frontier_engineering.algorithm")
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            initial = root / "initial.py"
            initial.write_text("0")
            runner = algorithm.CognitiveHarnessAlgorithm.__new__(algorithm.CognitiveHarnessAlgorithm)
            runner.repo_root = root
            runner.cfg = AttrDict(run=AttrDict(output_dir=str(root / "run")),
                algorithm=AttrDict(evolution_every_n_units=1, iterations=2, max_model_calls=None, evolution_arm="full",
                    evolution_start_after=1, evolution_max_tokens=4096,
                    evolution_reasoning_effort="low", evolution_timeout=90),
                llm=AttrDict(api_key="scripted", model="scripted", api_base="http://unused",
                    max_tokens=8192, reasoning_effort="medium", timeout=180))
            reviews, proposals = [], []

            def runtime(payload, _env):
                if payload["op"] == "settle":
                    return {}
                attempt = root / "run/harness/runtime-attempt.json"
                attempt.parent.mkdir(parents=True, exist_ok=True)
                attempt.write_text('{"model_calls":1,"usage":[]}')
                if payload["op"] == "evolve":
                    reviews.append(dict(payload))
                    return {"loop": {}, "applied": [], "continue_evolution": False}
                proposals.append(dict(payload))
                return {"code": str(len(proposals))}

            task = types.SimpleNamespace(NAME="scripted", initial_program_path=lambda: initial,
                evaluate_program=lambda path: {"valid": 1, "combined_score": float(path.read_text())})
            with patch.object(runner, "_runtime", side_effect=runtime):
                asyncio.run(runner.run(task))
            self.assertEqual([item["pass_result"]["pass"] for item in reviews], [2])
            self.assertEqual(reviews[0]["max_tokens"], 4096)
            self.assertEqual(reviews[0]["reasoning_effort"], "low")
            self.assertEqual(reviews[0]["timeout_ms"], 90000)
            self.assertEqual([item["max_tokens"] for item in proposals], [8192, 8192])
            self.assertEqual([item["reasoning_effort"] for item in proposals], ["medium", "medium"])
            self.assertTrue(json.loads((root / "run/result.json").read_text())["completed"])

    def test_review_returns_to_candidate_on_empty_changes_or_round_limit(self) -> None:
        import importlib
        from unittest.mock import patch

        base = types.ModuleType("frontier_eval.algorithms.base")
        base.Algorithm = type("Algorithm", (), {})
        task_base = types.ModuleType("frontier_eval.tasks.base")
        task_base.Task = type("Task", (), {})
        with patch.dict(sys.modules, {"frontier_eval.algorithms.base": base, "frontier_eval.tasks.base": task_base}):
            algorithm = importlib.import_module("integrations.frontier_engineering.algorithm")
        for publish, policy_limit, expected in [(False, None, [True]), (True, None, [True, False]),
                                               (True, 1, [False]), (True, 0, []), (True, 5, [True, False])]:
            with self.subTest(publish=publish, policy_limit=policy_limit), tempfile.TemporaryDirectory() as temporary:
                root = Path(temporary)
                initial = root / "initial.py"
                initial.write_text("0")
                runner = algorithm.CognitiveHarnessAlgorithm.__new__(algorithm.CognitiveHarnessAlgorithm)
                runner.repo_root = root
                runner.cfg = AttrDict(run=AttrDict(output_dir=str(root / "run")),
                    algorithm=AttrDict(evolution_every_n_units=1, iterations=2, max_model_calls=None, evolution_start_after=1),
                    llm=AttrDict(api_key="scripted", model="scripted", api_base="http://unused", max_tokens=512))
                model_ops, continuation = [], []

                def runtime(payload, _env):
                    op = payload["op"]
                    if op == "settle":
                        return {"domain_policy": {"evolution": {"maxRounds": policy_limit}}} if policy_limit is not None else {}
                    attempt = root / "run/harness/runtime-attempt.json"
                    attempt.parent.mkdir(parents=True, exist_ok=True)
                    attempt.write_text('{"model_calls":1,"usage":[]}')
                    model_ops.append(op)
                    if op == "evolve":
                        self.assertLess(len(continuation), len(expected), "review consumed another candidate's time")
                        continuation.append(payload.get("allow_evolution_continue"))
                        return {"loop": {}, "applied": [{"kind": "memory"}] if publish else [],
                                "continue_evolution": True, "continuation_evidence": [{"op": "test_tool"}], "decision": "evaluate before reviewing again"}
                    return {"code": str(model_ops.count("propose"))}

                task = types.SimpleNamespace(NAME="scripted", initial_program_path=lambda: initial,
                    evaluate_program=lambda path: {"valid": 1, "combined_score": float(path.read_text())})
                with patch.object(runner, "_runtime", side_effect=runtime):
                    asyncio.run(runner.run(task))
                self.assertEqual(model_ops, ["propose", *["evolve"] * len(expected), "propose"])
                self.assertEqual(continuation, expected)
                self.assertTrue(json.loads((root / "run/result.json").read_text())["completed"])

    def test_runtime_timeout_exceeds_configured_model_timeout(self) -> None:
        import importlib
        from unittest.mock import patch

        base = types.ModuleType("frontier_eval.algorithms.base")
        base.Algorithm = type("Algorithm", (), {})
        task_base = types.ModuleType("frontier_eval.tasks.base")
        task_base.Task = type("Task", (), {})
        modules = {"frontier_eval": types.ModuleType("frontier_eval"),
            "frontier_eval.algorithms": types.ModuleType("frontier_eval.algorithms"),
            "frontier_eval.algorithms.base": base,
            "frontier_eval.tasks": types.ModuleType("frontier_eval.tasks"),
            "frontier_eval.tasks.base": task_base}
        with patch.dict(sys.modules, modules):
            algorithm = importlib.import_module("integrations.frontier_engineering.algorithm")
            with patch.object(algorithm.subprocess, "run", return_value=types.SimpleNamespace(returncode=0, stdout="{}", stderr="")) as run:
                algorithm.CognitiveHarnessAlgorithm._runtime({"op": "settle", "timeout_ms": 300000}, {})
                self.assertIsNone(run.call_args.kwargs["timeout"])

    def test_evolve_runtime_timeout_accounts_for_finalization_and_consult_and_driver_default(self) -> None:
        import importlib
        from unittest.mock import patch

        base = types.ModuleType("frontier_eval.algorithms.base")
        base.Algorithm = type("Algorithm", (), {})
        task_base = types.ModuleType("frontier_eval.tasks.base")
        task_base.Task = type("Task", (), {})
        modules = {"frontier_eval": types.ModuleType("frontier_eval"),
            "frontier_eval.algorithms": types.ModuleType("frontier_eval.algorithms"),
            "frontier_eval.algorithms.base": base,
            "frontier_eval.tasks": types.ModuleType("frontier_eval.tasks"),
            "frontier_eval.tasks.base": task_base}
        with patch.dict(sys.modules, modules):
            algorithm = importlib.import_module("integrations.frontier_engineering.algorithm")
            with tempfile.TemporaryDirectory() as temporary:
                with patch.object(algorithm.subprocess, "run", return_value=types.SimpleNamespace(returncode=0, stdout="{}", stderr="")) as run:
                    algorithm.CognitiveHarnessAlgorithm._runtime({
                        "op": "evolve", "root": temporary, "timeout_ms": 300000, "max_turns": 4, "max_consults_per_evolution": 1, "retries": 0,
                    }, {})
                    self.assertIsNone(run.call_args.kwargs["timeout"])
                    algorithm.CognitiveHarnessAlgorithm._runtime({
                        "op": "evolve", "root": temporary, "timeout_ms": 300000, "max_turns": 4, "max_consults_per_evolution": 1, "retries": 0, "max_wall_ms": 45000,
                    }, {})
                    self.assertAlmostEqual(run.call_args.kwargs["timeout"], 75.0)
                root = Path(temporary)
                initial = root / "initial.py"
                initial.write_text("0")
                task = types.SimpleNamespace(NAME="scripted", initial_program_path=lambda: initial,
                    evaluate_program=lambda path: {"valid": 1, "combined_score": int(path.read_text())})
                for configured_algo, expected_timeout_ms in (
                    (AttrDict(evolution_every_n_units=1, iterations=1, max_model_calls=2, evolution_arm="full"), 60000),
                    (AttrDict(evolution_every_n_units=1, iterations=1, max_model_calls=2, evolution_arm="full", evolution_timeout=450), 450000),
                ):
                    runner = algorithm.CognitiveHarnessAlgorithm.__new__(algorithm.CognitiveHarnessAlgorithm)
                    runner.repo_root = root
                    runner.cfg = AttrDict(run=AttrDict(output_dir=str(root / f"run-{expected_timeout_ms}")),
                        algorithm=configured_algo,
                        llm=AttrDict(api_key="scripted", model="scripted", api_base="http://unused", max_tokens=4096, timeout=60))
                    seen_evolve = []

                    def runtime(payload: dict, _env: dict) -> dict:
                        if payload["op"] == "evolve":
                            seen_evolve.append(payload)
                            attempt = Path(payload["root"]) / "harness/runtime-attempt.json"
                            attempt.parent.mkdir(parents=True, exist_ok=True)
                            attempt.write_text('{"model_calls":1,"usage":[]}')
                            return {"applied": [], "continue_evolution": False}
                        if payload["op"] == "propose":
                            attempt = Path(payload["root"]) / "harness/runtime-attempt.json"
                            attempt.parent.mkdir(parents=True, exist_ok=True)
                            attempt.write_text('{"model_calls":1,"usage":[]}')
                            return {"code": "1"}
                        return {}

                    with patch.object(runner, "_runtime", side_effect=runtime):
                        asyncio.run(runner.run(task))
                    self.assertTrue(seen_evolve)
                    self.assertEqual(seen_evolve[0]["timeout_ms"], expected_timeout_ms)

    def test_runtime_clears_previous_attempt_before_next_request(self) -> None:
        import importlib
        from unittest.mock import patch

        base = types.ModuleType("frontier_eval.algorithms.base")
        base.Algorithm = type("Algorithm", (), {})
        task_base = types.ModuleType("frontier_eval.tasks.base")
        task_base.Task = type("Task", (), {})
        modules = {"frontier_eval": types.ModuleType("frontier_eval"),
            "frontier_eval.algorithms": types.ModuleType("frontier_eval.algorithms"),
            "frontier_eval.algorithms.base": base,
            "frontier_eval.tasks": types.ModuleType("frontier_eval.tasks"),
            "frontier_eval.tasks.base": task_base}
        with patch.dict(sys.modules, modules):
            algorithm = importlib.import_module("integrations.frontier_engineering.algorithm")
            with tempfile.TemporaryDirectory() as temporary:
                attempt = Path(temporary) / "harness" / "runtime-attempt.json"
                attempt.parent.mkdir()
                attempt.write_text('{"model_calls":2,"usage":[{"total_tokens":10}]}')
                with patch.object(algorithm.subprocess, "run", side_effect=subprocess.TimeoutExpired("node", 1)):
                    with self.assertRaisesRegex(RuntimeError, "timed out"):
                        algorithm.CognitiveHarnessAlgorithm._runtime({"op": "propose", "root": temporary, "timeout_ms": 1000}, {})
                self.assertFalse(attempt.exists())

    def test_failed_multi_turn_attempt_records_all_calls_and_usage(self) -> None:
        replies = iter([
            {"choices": [{"message": {"content": json.dumps({"action": {"op": "read_component", "kind": "memory", "name": "missing"}})}}],
                "usage": {"total_tokens": 9}},
            {"choices": [{"finish_reason": "length", "message": {"content": "", "reasoning_content": "reasoning"}}],
                "usage": {"total_tokens": 11}},
        ])

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self) -> None:
                self.rfile.read(int(self.headers["Content-Length"]))
                body = json.dumps(next(replies)).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *_args: object) -> None:
                pass

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            with tempfile.TemporaryDirectory() as temporary:
                runtime = Path(__file__).resolve().parents[1] / "integrations" / "frontier_engineering" / "runtime.ts"
                result = subprocess.run(["node", "--experimental-transform-types", str(runtime)],
                    input=json.dumps({"op": "evolve", "root": temporary, "task": "test", "history": "",
                        "model": "scripted", "api_base": f"http://127.0.0.1:{server.server_port}",
                        "max_tokens": 100, "max_turns": 2, "remaining_model_calls": 2,
                        "feedback": {"valid": True, "score": 1}}), text=True, capture_output=True, timeout=20)
                self.assertNotEqual(result.returncode, 0)
                attempt = json.loads((Path(temporary) / "harness" / "runtime-attempt.json").read_text())
                self.assertEqual(attempt["model_calls"], 2)
                self.assertEqual([item["total_tokens"] for item in attempt["usage"]], [9, 11])
        finally:
            server.shutdown()
            server.server_close()
            thread.join()

    def test_settled_failure_survives_in_actual_next_provider_input(self) -> None:
        requests: list[dict] = []

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self) -> None:
                requests.append(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
                content = '{"changes":[]}' if requests[-1]["messages"][0]["content"].startswith("Goal:") else '{"code":"next"}'
                body = json.dumps({"choices": [{"message": {"content": content}}]}).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *_args: object) -> None:
                pass

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            with tempfile.TemporaryDirectory() as temporary:
                runtime = Path(__file__).resolve().parents[1] / "integrations/frontier_engineering/runtime.ts"
                base = {"root": temporary, "task": "test", "history": "", "model": "scripted",
                    "api_base": f"http://127.0.0.1:{server.server_port}", "max_tokens": 256,
                    "remaining_model_calls": 1}

                def invoke(op: str, **fields: object) -> dict:
                    result = subprocess.run(["node", "--experimental-transform-types", str(runtime)],
                        input=json.dumps({**base, "op": op, **fields}), text=True, capture_output=True, timeout=20)
                    self.assertEqual(result.returncode, 0, result.stderr)
                    return json.loads(result.stdout)

                feedback = {"iteration": 0, "candidate": "candidate_000.py", "valid": False,
                    "score": None, "metrics": {"public_measure": 17.25},
                    "validation_diagnostic": "syntax error at line 7", "improved": False}
                pass_result = {"pass": 1, "max_iterations": 2, "executed": 1, "new_states": 0,
                    "failures": 1, "surprises": 0, "completed": False, "no_progress": True, "facts": ["invalid"]}
                invoke("settle", feedback=feedback, pass_result=pass_result)
                invoke("settle", feedback=feedback, pass_result=pass_result)
                invoke("propose", code="current source")
                view = requests[-1]["messages"][-1]["content"]
                self.assertIn("syntax error at line 7", view)
                self.assertIn("candidate_000.py", view)
                self.assertIn("current source", view)
                self.assertNotIn("full public-events.jsonl retained", view)
                ledger = json.loads((Path(temporary) / "harness/fact-ledger.json").read_text())
                episodes = json.loads((Path(temporary) / "harness/episode-index.json").read_text())
                self.assertEqual(len(ledger), 1)
                self.assertEqual(len(episodes), 1)
                self.assertEqual(json.loads(episodes[0]["receipt"])["metrics"], {"public_measure": 17.25})
                self.assertIn("17.25", view)
                invoke("evolve", feedback=feedback, pass_result=pass_result)
                self.assertIn("syntax error at line 7", requests[-1]["messages"][-1]["content"])
                self.assertIn("history.jsonl retained", requests[-1]["messages"][-1]["content"])
        finally:
            server.shutdown()
            server.server_close()
            thread.join()

    def test_compact_candidate_edit_and_empty_reply_diagnostics(self) -> None:
        requests: list[dict] = []
        replies = iter([
            {"changes": []},
            {"edits": [{"find": "return 1;", "replace": "return 2;"}]},
            {"edits": [{"find": "return 2;", "replace": "return 3;"}]},
            {"edits": [{"find": "not present", "replace": "return 3;"}]},
            None,
        ])

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self) -> None:
                requests.append(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
                reply = next(replies)
                content = json.dumps({"choices": [{"finish_reason": "length", "message": {
                    "content": json.dumps(reply) if reply is not None else "",
                    "reasoning_content": "thinking" * 100 if reply is None else ""}}],
                    "usage": {"total_tokens": 10}}).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(content)))
                self.end_headers()
                self.wfile.write(content)

            def log_message(self, *_args: object) -> None:
                pass

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            with tempfile.TemporaryDirectory() as temporary:
                runtime = Path(__file__).resolve().parents[1] / "integrations" / "frontier_engineering" / "runtime.ts"
                base = {"root": temporary, "task": "test", "history": "", "model": "scripted",
                    "api_base": f"http://127.0.0.1:{server.server_port}", "max_tokens": 1024,
                    "remaining_model_calls": 3}

                def invoke(op: str, **kwargs: object) -> subprocess.CompletedProcess[str]:
                    return subprocess.run(["node", "--experimental-transform-types", str(runtime)],
                        input=json.dumps({**base, "op": op, **kwargs}), text=True, capture_output=True, timeout=20)

                self.assertEqual(invoke("evolve", feedback={"valid": True, "score": 1}).returncode, 0)
                proposal = invoke("propose", code="int main() { return 1; }", reasoning_effort="low", json_response=True)
                self.assertEqual(proposal.returncode, 0, proposal.stderr)
                self.assertEqual(json.loads(proposal.stdout)["code"], "int main() { return 2; }")
                self.assertIn("edits", requests[1]["messages"][0]["content"])
                self.assertEqual(requests[1]["reasoning_effort"], "low")
                self.assertEqual(requests[1]["response_format"], {"type": "json_object"})
                ambiguous = invoke("propose", code="return 2; return 2;", max_turns=1)
                self.assertNotEqual(ambiguous.returncode, 0)
                self.assertIn("match exactly once", ambiguous.stderr)
                missing = invoke("propose", code="int main() { return 2; }", max_turns=1)
                self.assertNotEqual(missing.returncode, 0)
                self.assertIn("match exactly once", missing.stderr)
                failure = invoke("propose", code="int main() { return 2; }", max_turns=1)
                self.assertNotEqual(failure.returncode, 0)
                self.assertIn("finish_reason=length", failure.stderr)
                self.assertIn("reasoning_chars=800", failure.stderr)
        finally:
            server.shutdown()
            server.server_close()
            thread.join()

    def test_candidate_format_repair_within_model_budget(self) -> None:
        requests: list[dict] = []
        replies = iter([
            '{"edits":[{"find":"return 1;","replace":"return 2;"}]}',
            '{"edits":[{"find":"int main() { return 1; }","replace":"int main() { return 2; }"}]}',
            '{"code":"unterminated',
            '{"edits":[{"find":"int main() { return 1; }","replace":"int main() { return 3; }"}]}',
        ])

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self) -> None:
                requests.append(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
                body = json.dumps({"choices": [{"message": {"content": next(replies)}}],
                    "usage": {"total_tokens": 5}}).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *_args: object) -> None:
                pass

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            with tempfile.TemporaryDirectory() as temporary:
                runtime = Path(__file__).resolve().parents[1] / "integrations" / "frontier_engineering" / "runtime.ts"

                def invoke() -> dict:
                    result = subprocess.run(["node", "--experimental-transform-types", str(runtime)],
                        input=json.dumps({"op": "propose", "root": temporary, "task": "test", "history": "",
                            "code": "int main() { return 1; } return 1;", "model": "scripted",
                            "api_base": f"http://127.0.0.1:{server.server_port}", "max_tokens": 256,
                            "remaining_model_calls": 2, "max_turns": 2}),
                        text=True, capture_output=True, timeout=20)
                    self.assertEqual(result.returncode, 0, result.stderr)
                    return json.loads(result.stdout)

                first = invoke()
                self.assertEqual(first["code"], "int main() { return 2; } return 1;")
                self.assertEqual(first["model_calls"], 2)
                second = invoke()
                self.assertEqual(second["code"], "int main() { return 3; } return 1;")
                self.assertEqual(second["model_calls"], 2)
                self.assertEqual(len(requests), 4)
                self.assertIn("format", requests[1]["messages"][-1]["content"].lower())
                self.assertIn("format", requests[3]["messages"][-1]["content"].lower())
        finally:
            server.shutdown()
            server.server_close()
            thread.join()

    def test_transport_failure_reports_underlying_cause_without_secrets(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            runtime = Path(__file__).resolve().parents[1] / "integrations" / "frontier_engineering" / "runtime.ts"
            with ThreadingHTTPServer(("127.0.0.1", 0), BaseHTTPRequestHandler) as server:
                port = server.server_port
            result = subprocess.run(["node", "--experimental-transform-types", str(runtime)],
                input=json.dumps({"op": "propose", "root": temporary, "task": "test", "history": "",
                    "code": "return 1;", "model": "scripted", "api_base": f"http://127.0.0.1:{port}/v1",
                    "max_tokens": 64, "remaining_model_calls": 1}), text=True, capture_output=True,
                env={**os.environ, "COGNITIVE_MODEL_API_KEY": "secret-marker"}, timeout=20)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("ECONNREFUSED", result.stderr)
            self.assertNotIn("secret-marker", result.stderr)

    def test_connect_timeout_retries_once_within_shared_budget(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            runtime = Path(__file__).resolve().parents[1] / "integrations" / "frontier_engineering" / "runtime.ts"
            class Handler(BaseHTTPRequestHandler):
                calls = 0

                def do_POST(self) -> None:
                    self.rfile.read(int(self.headers["Content-Length"]))
                    Handler.calls += 1
                    body = (b'try again' if Handler.calls == 1 else
                        json.dumps({"choices": [{"message": {"content": '{"code":"return 2;"}'}}],
                            "usage": {"total_tokens": 7}}).encode())
                    self.send_response(503 if Handler.calls == 1 else 200)
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)

                def log_message(self, *_args: object) -> None:
                    pass

            server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                payload = {"op": "propose", "root": temporary, "task": "test", "history": "",
                    "code": "return 1;", "model": "scripted", "api_base": f"http://127.0.0.1:{server.server_port}/v1",
                    "max_tokens": 64, "remaining_model_calls": 2, "max_turns": 1, "max_wall_ms": 30000,
                    "retries": 1, "retry_delay_ms": 0}
                command = ["node", "--experimental-transform-types", str(runtime)]
                result = subprocess.run(command, input=json.dumps(payload), text=True, capture_output=True, timeout=20)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(json.loads(result.stdout)["model_calls"], 2)
                attempt = json.loads((Path(temporary) / "harness" / "runtime-attempt.json").read_text())
                self.assertEqual(attempt["model_calls"], 2)
                self.assertEqual(attempt["usage"][0]["total_tokens"], 7)

                Handler.calls = 0
                payload["remaining_model_calls"] = 1
                exhausted = subprocess.run(command, input=json.dumps(payload), text=True, capture_output=True, timeout=20)
                self.assertNotEqual(exhausted.returncode, 0)
                self.assertIn("model HTTP 503", exhausted.stderr)
            finally:
                server.shutdown()
                server.server_close()
                thread.join()

    @unittest.skipUnless(sys.platform.startswith("linux"), "isolated tool execution requires Linux bubblewrap")
    def test_p1_tool_invocation_is_isolated_and_counted(self) -> None:
        replies = iter([
            {"changes": [{"op": "add", "kind": "tool", "name": "calculate",
                "body": "def calculate(args):\n    return args['value'] * 2", "summary": "calculate", "layer": "L1"}]},
            {"action": {"op": "run_tool", "name": "calculate", "args": {"value": 7}}},
            {"code": "14"},
        ])

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self) -> None:
                self.rfile.read(int(self.headers["Content-Length"]))
                content = json.dumps({"choices": [{"message": {"content": json.dumps(next(replies))}}]}).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(content)))
                self.end_headers()
                self.wfile.write(content)

            def log_message(self, *_args: object) -> None:
                pass

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            with tempfile.TemporaryDirectory() as temporary:
                runtime = Path(__file__).resolve().parents[1] / "integrations" / "frontier_engineering" / "runtime.ts"
                base = {"root": temporary, "task": "test", "history": "", "model": "scripted",
                    "api_base": f"http://127.0.0.1:{server.server_port}", "max_tokens": 100,
                    "max_turns": 3, "remaining_model_calls": 3}

                def invoke(op: str, **kwargs: object) -> dict:
                    result = subprocess.run(["node", "--experimental-transform-types", str(runtime)],
                        input=json.dumps({**base, "op": op, **kwargs}), text=True, capture_output=True, timeout=20)
                    self.assertEqual(result.returncode, 0, result.stderr)
                    return json.loads(result.stdout)

                invoke("evolve", feedback={"iteration": 0, "valid": True, "score": 1, "improved": True})
                proposal = invoke("propose", code="0")
                self.assertEqual(proposal["code"], "14")
                self.assertEqual(proposal["used"], ["tool/calculate@v1"])
                self.assertEqual(proposal["receipts"][0]["receipt"], {"value": 14})
                stats = json.loads((Path(temporary) / "harness" / "components" / "stats.json").read_text())
                self.assertEqual(stats["tool/calculate"]["total"]["ok"], 1)
        finally:
            server.shutdown()
            server.server_close()
            thread.join()

    def test_runtime_settlement_reads_consult_and_reasoning_projection(self) -> None:
        reasoning = "prior reasoning " * 1100
        replies = iter([
            {"changes": [{"op": "add", "kind": "memory", "name": "hypothesis", "body": "keep interface", "summary": "test", "layer": "L2"}]},
            {"action": {"op": "read_component", "kind": "memory", "name": "hypothesis"}},
            {"code": "candidate 1"},
            {"changes": [{"op": "add", "kind": "subagent", "name": "reviewer", "body": "Review independently", "summary": "test", "layer": "L4"}]},
            {"action": {"op": "consult", "name": "reviewer", "question": "What next?"}},
            None,
            {"changes": []},
            {"code": "candidate 2"},
            {"code": "candidate 3"},
            {"code": "candidate 4"},
            {"code": "candidate 5"},
        ])
        requests: list[dict] = []

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self) -> None:
                request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                requests.append(request)
                reply = next(replies)
                content = json.dumps({"choices": [{"message": {"content": "independent view" if reply is None else json.dumps(reply),
                    "reasoning_content": reasoning if reply is not None else "CHILD_PRIVATE_CONSULT"}}], "usage": {"total_tokens": 3}}).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(content)))
                self.end_headers()
                self.wfile.write(content)

            def log_message(self, *_args: object) -> None:
                pass

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            with tempfile.TemporaryDirectory() as temporary:
                runtime = Path(__file__).resolve().parents[1] / "integrations" / "frontier_engineering" / "runtime.ts"
                base = {"root": temporary, "task": "test", "history": "", "model": "scripted",
                    "api_base": f"http://127.0.0.1:{server.server_port}", "max_tokens": 100,
                    "reasoning_projection": True, "max_turns": 4, "remaining_model_calls": 10}

                def invoke(op: str, **kwargs: object) -> dict:
                    result = subprocess.run(["node", "--experimental-transform-types", str(runtime)],
                        input=json.dumps({**base, "op": op, **kwargs}), text=True, capture_output=True, timeout=20)
                    self.assertEqual(result.returncode, 0, result.stderr)
                    return json.loads(result.stdout)

                feedback = {"iteration": 0, "candidate": "candidate_000", "valid": True, "score": 1, "improved": True}
                pass_result = {"pass": 1, "max_iterations": 4, "executed": 1, "new_states": 1,
                    "failures": 0, "surprises": 0, "completed": False, "no_progress": False, "facts": ["valid"]}
                invoke("evolve", feedback=feedback, pass_result=pass_result)
                first = invoke("propose", code="candidate 0")
                self.assertEqual(first["code"], "candidate 1")
                self.assertEqual(first["used"], ["memory/hypothesis@v1"])
                self.assertEqual(first["model_calls"], 2)
                feedback = {"iteration": 1, "candidate": "candidate_001", "valid": True, "score": 1, "improved": False}
                pass_result = {**pass_result, "pass": 2, "new_states": 0, "no_progress": True}
                evolved = invoke("evolve", feedback=feedback, pass_result=pass_result)
                self.assertEqual(evolved["settlement"]["result"]["no_progress"], True)
                self.assertEqual(evolved["settlement"]["phase"], "REFRAME")
                second = invoke("evolve", feedback={**feedback, "iteration": 2},
                    pass_result={**pass_result, "pass": 3})
                self.assertEqual(second["model_calls"], 3)
                self.assertEqual(second["used"], ["subagent/reviewer@v1"])
                self.assertIn("independent view", requests[6]["messages"][-1]["content"])
                self.assertEqual(second["settlement"]["result"]["no_progress"], True)
                self.assertEqual(json.loads((Path(temporary) / "harness" / "runtime-state.json").read_text())["noProgress"], 2)
                self.assertIn("Decision facts in the review input",
                    requests[0]["messages"][0]["content"])
                self.assertIn("Decision facts: scored_unit_index=1; phase=EXPLOIT; no_progress_streak=0; "
                    "remaining_model_calls=10; remaining_wall_seconds=unmetered", requests[0]["messages"][-1]["content"])
                self.assertIn("Decision facts: scored_unit_index=3; phase=REFRAME; no_progress_streak=2; "
                    "remaining_model_calls=10; remaining_wall_seconds=unmetered", requests[4]["messages"][-1]["content"])
                final = invoke("propose", code="candidate 1")
                self.assertEqual(final["code"], "candidate 2")
                self.assertEqual(final["projected_chars"], 0)
                self.assertTrue(any(message.get("reasoning_content") for message in requests[-1]["messages"]))
                self.assertNotIn("CHILD_PRIVATE_CONSULT", json.dumps(requests[6:]))
                self.assertIn("CHILD_PRIVATE_CONSULT", (Path(temporary) / "harness/model-trace.jsonl").read_text())

                for pass_number, valid in [(4, False), (5, True), (6, True)]:
                    invoke("settle", feedback={**feedback, "valid": valid},
                        pass_result={**pass_result, "pass": pass_number, "failures": int(not valid)})
                    projected = invoke("propose", code="current best")
                    self.assertEqual(projected["projected_chars"], 2 * len(reasoning) if pass_number == 6 else 0)
                self.assertEqual(projected["code"], "candidate 5")
                first_action, first_submission, invalid_submission, retry_submission, recent_submission = [
                    message for message in requests[-1]["messages"] if message["role"] == "assistant"]
                self.assertIn("read_component", first_action["content"])
                self.assertNotIn("reasoning_content", first_action)
                self.assertNotIn("candidate 1", first_submission["content"])
                for message in [invalid_submission, retry_submission, recent_submission]:
                    self.assertIn("reasoning_content", message)
        finally:
            server.shutdown()
            server.server_close()
            thread.join()

    def test_p2_skill_invocation_and_failed_candidate_does_not_anchor_projection(self) -> None:
        reasoning = "old reasoning " * 1100
        replies = iter([
            {"changes": [{"op": "add", "kind": "skill", "name": "review", "body": "Review the candidate",
                "summary": "review", "layer": "L3"}]},
            {"action": {"op": "run_skill", "name": "review", "input": "Find an improvement"}},
            None,
            {"code": "candidate"},
            {"code": "next candidate"},
            {"changes": []},
            {"code": "settled candidate"},
        ])
        requests: list[dict] = []

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self) -> None:
                request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                requests.append(request)
                reply = next(replies)
                content = json.dumps({"choices": [{"message": {
                    "content": "Review result" if reply is None else json.dumps(reply),
                    "reasoning_content": reasoning if reply is not None else "CHILD_PRIVATE_SKILL"}}]}).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(content)))
                self.end_headers()
                self.wfile.write(content)

            def log_message(self, *_args: object) -> None:
                pass

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            with tempfile.TemporaryDirectory() as temporary:
                runtime = Path(__file__).resolve().parents[1] / "integrations" / "frontier_engineering" / "runtime.ts"
                base = {"root": temporary, "task": "test", "history": "", "model": "scripted",
                    "api_base": f"http://127.0.0.1:{server.server_port}", "max_tokens": 100,
                    "reasoning_projection": True, "max_turns": 4, "remaining_model_calls": 5}

                def invoke(op: str, **kwargs: object) -> dict:
                    result = subprocess.run(["node", "--experimental-transform-types", str(runtime)],
                        input=json.dumps({**base, "op": op, **kwargs}), text=True, capture_output=True, timeout=20)
                    self.assertEqual(result.returncode, 0, result.stderr)
                    return json.loads(result.stdout)

                invoke("evolve", feedback={"iteration": 0, "valid": True, "score": 1})
                proposal = invoke("propose", code="old candidate")
                self.assertEqual(proposal["code"], "candidate")
                self.assertEqual(proposal["used"], ["skill/review@v1"])
                self.assertEqual(proposal["receipts"][0]["receipt"], {"answer": "Review result"})
                self.assertEqual(requests[2]["messages"][0]["content"], "Review the candidate")
                self.assertNotIn("CHILD_PRIVATE_SKILL", json.dumps(requests[3]))
                self.assertIn("CHILD_PRIVATE_SKILL", (Path(temporary) / "harness/model-trace.jsonl").read_text())
                stats = json.loads((Path(temporary) / "harness" / "components" / "stats.json").read_text())
                self.assertEqual(stats["skill/review"]["total"]["ok"], 1)

                failed = {"pass": 2, "max_iterations": 3, "executed": 1, "new_states": 0,
                    "failures": 1, "surprises": 0, "completed": False, "no_progress": True, "facts": ["invalid"]}
                state_path = Path(temporary) / "harness" / "runtime-state.json"
                state = json.loads(state_path.read_text())
                state["histories"]["propose"] = []
                for index in range(5):
                    state["histories"]["propose"].append({"role": "assistant", "content": "seed",
                        "cycle_id": "candidate-1", "reasoning_content": reasoning})
                state_path.write_text(json.dumps(state))
                result = invoke("propose", code="candidate")
                self.assertEqual(result["projected_chars"], 0)
                self.assertTrue(any("reasoning_content" in message for message in requests[-1]["messages"] if message["role"] == "assistant"))
                state_path.write_text(json.dumps(state))
                evolved = invoke("evolve", feedback={"iteration": 1, "valid": False, "score": None},
                    pass_result=failed)
                self.assertEqual(evolved["projected_chars"], 0)
                settled = json.loads(state_path.read_text())["histories"]["propose"][-1]
                self.assertFalse(settled["valid"])
                self.assertEqual(settled["executed"], 0)
                before = len(requests)
                skipped = invoke("settle", feedback={"iteration": 2, "valid": True, "score": 2},
                    pass_result={**failed, "pass": 3, "failures": 0, "new_states": 1})
                self.assertEqual(skipped["model_calls"], 0)
                self.assertEqual(len(requests), before)
                projected = invoke("propose", code="candidate")
                self.assertEqual(projected["code"], "settled candidate")
                self.assertEqual(projected["projected_chars"], 0)
                self.assertTrue(any("reasoning_content" in message for message in requests[-1]["messages"] if message["role"] == "assistant"))
                self.assertEqual(len(requests), before + 1)
        finally:
            server.shutdown()
            server.server_close()
            thread.join()

    @unittest.skipUnless(os.environ.get("FRONTIER_ENGINEERING_ROOT"), "set FRONTIER_ENGINEERING_ROOT for the real runner")
    def test_real_frontier_runner_with_scripted_provider(self) -> None:
        frontier_root = Path(os.environ["FRONTIER_ENGINEERING_ROOT"]).resolve()
        initial = frontier_root / "benchmarks" / "Cryptographic" / "SHA-256" / "baseline" / "SHA-256.cpp"
        self.assertTrue(initial.is_file())
        replies = iter([
            {"changes": [{"op": "add", "kind": "orchestration", "name": "current",
                "body": '{"goal":"preserve validity","max_actions_per_pass":2,"no_progress_after":2}',
                "summary": "two attempts per pass", "layer": "L5"}]},
            {"code": initial.read_text(encoding="utf-8")},
            {"changes": []},
            {"code": initial.read_text(encoding="utf-8")},
            {"changes": []},
            {"code": initial.read_text(encoding="utf-8")},
        ])
        model_inputs: list[str] = []

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self) -> None:
                request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                model_inputs.append(request["messages"][-1]["content"])
                content = json.dumps({"choices": [{"message": {"content": json.dumps(next(replies))}}],
                                      "usage": {"total_tokens": 3}}).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(content)))
                self.end_headers()
                self.wfile.write(content)

            def log_message(self, *_args: object) -> None:
                pass

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            with tempfile.TemporaryDirectory() as temporary:
                root = Path(temporary)
                harness_root = Path(__file__).resolve().parents[1]
                process = subprocess.run([sys.executable, "-m", "integrations.frontier_engineering",
                    "task=unified", "task.benchmark=Cryptographic/SHA-256", "algorithm=openevolve",
                    "algorithm.name=cognitive_harness", "algorithm.iterations=3",
                    f"paths.repo_root={frontier_root}", f"run.output_dir={root / 'run'}",
                    f"llm.api_base=http://127.0.0.1:{server.server_port}", "llm.api_key=scripted",
                    "llm.model=scripted", "llm.max_tokens=8192"], cwd=frontier_root,
                    env={**os.environ, "PYTHONPATH": os.pathsep.join((str(harness_root), str(frontier_root)))},
                    capture_output=True, text=True, timeout=180)
                self.assertEqual(process.returncode, 0, process.stdout + process.stderr)
                result = json.loads((root / "run" / "result.json").read_text(encoding="utf-8"))
                self.assertIsNotNone(result["best_score"])
                self.assertEqual(result["model_calls"], 6)
                history = [json.loads(line) for line in (root / "run" / "history.jsonl").read_text(encoding="utf-8").splitlines()]
                self.assertEqual(len([row for row in history if row.get("valid")]), 4)
                self.assertEqual([row["after_iteration"] for row in history if row.get("kind") == "harness_evolution"], [0, 1, 2])
                self.assertEqual(next(row for row in reversed(history) if row.get("candidate"))["components_shown"], ["orchestration/current"])
                self.assertEqual(len(model_inputs), 6)
                self.assertIn("preserve validity", model_inputs[1])
                self.assertIn("max_actions_per_pass", model_inputs[1])
        finally:
            server.shutdown()
            server.server_close()
            thread.join()

    def test_score_feedback_changes_next_harness_pass(self) -> None:
        base = types.ModuleType("frontier_eval.algorithms.base")
        base.Algorithm = type("Algorithm", (), {"__init__": lambda self, cfg, repo_root: setattr(self, "cfg", cfg) or setattr(self, "repo_root", repo_root)})
        task_base = types.ModuleType("frontier_eval.tasks.base")
        task_base.Task = type("Task", (), {})
        sys.modules.update({"frontier_eval": types.ModuleType("frontier_eval"),
            "frontier_eval.algorithms": types.ModuleType("frontier_eval.algorithms"),
            "frontier_eval.algorithms.base": base, "frontier_eval.tasks": types.ModuleType("frontier_eval.tasks"),
            "frontier_eval.tasks.base": task_base})
        from integrations.frontier_engineering.algorithm import CognitiveHarnessAlgorithm

        replies = iter([
            {"changes": [{"op": "add", "kind": "orchestration", "name": "current",
                "body": '{"goal":"improve score","max_actions_per_pass":2,"no_progress_after":2}',
                "summary": "two evaluations per pass", "layer": "L5"}]},
            {"code": "1"},
            {"changes": []},
            {"code": "2"},
        ])

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self) -> None:
                content = json.dumps({"choices": [{"message": {"content": json.dumps(next(replies))}}],
                                      "usage": {"total_tokens": 3}}).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(content)))
                self.end_headers()
                self.wfile.write(content)

            def log_message(self, *_args: object) -> None:
                pass

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            with tempfile.TemporaryDirectory() as temporary:
                root = Path(temporary)
                script = root / "task" / "scripts" / "init.py"
                script.parent.mkdir(parents=True)
                script.write_text("0", encoding="utf-8")
                cfg = AttrDict(run=AttrDict(output_dir=str(root / "run")),
                    algorithm=AttrDict(evolution_every_n_units=1, iterations=2),
                    llm=AttrDict(api_key="scripted", api_base=f"http://127.0.0.1:{server.server_port}",
                        model="scripted", max_tokens=1024))

                class Task:
                    NAME = "scripted"

                    def initial_program_path(self) -> Path:
                        return script

                    def evaluate_program(self, program_path: Path) -> dict[str, float]:
                        return {"valid": 1.0, "combined_score": float(program_path.read_text(encoding="utf-8"))}

                asyncio.run(CognitiveHarnessAlgorithm(cfg, root).run(Task()))
                result = json.loads((root / "run" / "result.json").read_text(encoding="utf-8"))
                self.assertEqual(result["best_score"], 2.0)
                self.assertEqual(result["model_calls"], 4)
                history = [json.loads(line) for line in (root / "run" / "history.jsonl").read_text(encoding="utf-8").splitlines()]
                self.assertEqual(len([row for row in history if row.get("kind") == "harness_evolution"]), 2)
                self.assertEqual(next(row for row in reversed(history) if row.get("candidate"))["components_shown"], ["orchestration/current"])
        finally:
            server.shutdown()
            server.server_close()
            thread.join()

    def test_strategy_and_loop_revisions_reach_later_candidates(self) -> None:
        replies = iter([
            {"changes": [{"op": "add", "kind": "prompt", "name": "strategy",
                "body": "Test one change and preserve the public interface", "summary": "candidate strategy", "layer": "L4"}]},
            {"code": "candidate one"},
            {"changes": [{"op": "add", "kind": "orchestration", "name": "current",
                "body": '{"goal":"test a different bottleneck","mode":"REFRAME","max_actions_per_pass":2}',
                "summary": "reframe the next pass", "layer": "L5"}]},
            {"code": "candidate two"},
        ])
        prompts: list[str] = []

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self) -> None:
                request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                prompts.append(request["messages"][-1]["content"])
                content = json.dumps({"choices": [{"message": {"content": json.dumps(next(replies))}}]}).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(content)))
                self.end_headers()
                self.wfile.write(content)

            def log_message(self, *_args: object) -> None:
                pass

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            with tempfile.TemporaryDirectory() as temporary:
                runtime = Path(__file__).resolve().parents[1] / "integrations" / "frontier_engineering" / "runtime.ts"
                base = {"root": temporary, "task": "test", "history": "", "model": "scripted",
                    "api_base": f"http://127.0.0.1:{server.server_port}", "max_tokens": 1024,
                    "remaining_model_calls": 1}

                def invoke(op: str, **kwargs: object) -> dict:
                    result = subprocess.run(["node", "--experimental-transform-types", str(runtime)],
                        input=json.dumps({**base, "op": op, **kwargs}), text=True, capture_output=True, timeout=20)
                    self.assertEqual(result.returncode, 0, result.stderr)
                    return json.loads(result.stdout)

                feedback = {"valid": True, "score": 1, "improved": True}
                first = invoke("evolve", feedback=feedback)
                self.assertEqual([{key: value for key, value in item.items() if key != "hash"} for item in first["applied"]], [{"kind": "prompt", "name": "strategy", "version": 1}])
                self.assertIn("Latest authoritative evaluator details", prompts[0])
                self.assertIn("Current LoopSpec", prompts[0])
                invoke("propose", code="base")
                self.assertIn("Test one change", prompts[1])
                second = invoke("evolve", feedback={**feedback, "iteration": 1, "improved": False})
                self.assertEqual([{key: value for key, value in item.items() if key != "hash"} for item in second["applied"]], [{"kind": "orchestration", "name": "current", "version": 1}])
                proposal = invoke("propose", code="candidate one")
                self.assertEqual(proposal["code"], "candidate two")
                self.assertIn("test a different bottleneck", prompts[-1])
                self.assertIn("Current phase: REFRAME", prompts[-1])
        finally:
            server.shutdown()
            server.server_close()
            thread.join()

    def test_evolution_arm_blocks_disallowed_layer_before_publication(self) -> None:
        replies = iter([
            {"changes": [{"op": "add", "kind": "prompt", "name": "strategy",
                "body": "try another path", "summary": "strategy", "layer": "L4"}]},
            {"changes": [{"op": "add", "kind": "orchestration", "name": "scheduler",
                "body": '{"max_iterations": 5}', "summary": "scheduler", "layer": "L5"}]},
        ])

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self) -> None:
                self.rfile.read(int(self.headers["Content-Length"]))
                body = json.dumps({"choices": [{"message": {"content": json.dumps(next(replies))}}]}).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *_args: object) -> None:
                pass

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            for layers, disabled, error in [
                (["L1", "L2", "L3"], "L4", "evolution layer disabled: L4"),
                (["L1", "L2", "L3", "L4"], "L5", "evolution disabled for orchestration"),
            ]:
                with self.subTest(disabled=disabled), tempfile.TemporaryDirectory() as temporary:
                    runtime = Path(__file__).resolve().parents[1] / "integrations" / "frontier_engineering" / "runtime.ts"
                    result = subprocess.run(["node", "--experimental-transform-types", str(runtime)],
                        input=json.dumps({"op": "evolve", "root": temporary, "task": "test", "history": "",
                            "model": "scripted", "api_base": f"http://127.0.0.1:{server.server_port}",
                            "max_tokens": 100, "remaining_model_calls": 1,
                            "allowed_evolution_layers": layers,
                            "feedback": {"valid": True, "score": 1}}),
                        text=True, capture_output=True, timeout=20)
                    self.assertNotEqual(result.returncode, 0)
                    self.assertIn(error, result.stderr)
                    heads = Path(temporary) / "harness/components/HEAD.json"
                    self.assertFalse(heads.exists())
        finally:
            server.shutdown()
            server.server_close()
            thread.join()

    def test_publication_repair_reports_batch_errors_and_preserves_order(self) -> None:
        memory = {"op": "add", "kind": "memory", "name": "strategy", "body": "compare candidates"}
        tool = {"op": "add", "kind": "tool", "name": "count_items",
                "body": "def count_items(args):\n    return len(args)"}
        evidence = {"op": "add", "kind": "memory", "name": "headroom_evidence", "body": "retain public evidence"}
        prompt = {"op": "add", "kind": "prompt", "name": "next_candidate_hypothesis", "body": "choose a testable edit"}
        revision = {**memory, "op": "revise", "body": "revise the staged memory"}
        requests = []
        storage_during_repair = []

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self) -> None:
                requests.append(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
                if len(requests) == 2:
                    storage_during_repair.append((
                        (root / "components" / "memory" / "strategy").exists(),
                        (root / "components-staging").exists(),
                    ))
                changes = ([{**evidence, "name": "headroom-evidence"}, {**tool, "layer": "L3"},
                            {**prompt, "op": "revise"}, memory, revision] if len(requests) == 1
                           else [evidence, tool, prompt, memory, revision])
                body = json.dumps({"choices": [{"message": {"content": json.dumps({"changes": changes} if len(requests) == 1 else {"repairs": {"1": evidence, "2": tool, "3": prompt}})}}]}).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *_args: object) -> None:
                pass

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            with tempfile.TemporaryDirectory() as temporary:
                root = Path(temporary) / "harness"
                runtime = Path(__file__).resolve().parents[1] / "integrations" / "frontier_engineering" / "runtime.ts"
                result = subprocess.run(["node", "--experimental-transform-types", str(runtime)],
                    input=json.dumps({"op": "evolve", "root": temporary, "task": "test", "history": "",
                        "model": "scripted", "api_base": f"http://127.0.0.1:{server.server_port}",
                        "max_tokens": 1024, "remaining_model_calls": 2, "max_turns": 2,
                        "feedback": {"valid": True, "score": 1}}),
                    text=True, capture_output=True, timeout=20)
                self.assertEqual(result.returncode, 0, result.stderr)
                evolved = json.loads(result.stdout)
                self.assertEqual(evolved["model_calls"], 2)
                self.assertEqual(storage_during_repair, [(False, False)])
                feedback = requests[1]["messages"][-1]["content"]
                for detail in ("change #1 (memory/headroom-evidence)", "component name",
                               "change #2 (tool/count_items)", "L3", "L1",
                               "change #3 (prompt/next_candidate_hypothesis)", "component does not exist; use add"):
                    self.assertIn(detail, feedback)
                self.assertNotIn("change #4", feedback)
                self.assertNotIn("change #5", feedback)
                self.assertEqual([(item["kind"], item["name"], item["version"]) for item in evolved["applied"]],
                                 [("memory", "headroom_evidence", 1), ("tool", "count_items", 1),
                                  ("prompt", "next_candidate_hypothesis", 1), ("memory", "strategy", 1),
                                  ("memory", "strategy", 2)])
                versions = [json.loads(path.read_text(encoding="utf-8"))
                            for path in (root / "components" / "tool" / "count_items").glob("v*.json")]
                self.assertEqual([item["layer"] for item in versions], ["L1"])
        finally:
            server.shutdown()
            server.server_close()
            thread.join()

    def test_evolution_prompt_describes_layers_and_component_carriers(self) -> None:
        prompts: list[str] = []

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self) -> None:
                request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                prompts.append(request["messages"][0]["content"])
                body = json.dumps({"choices": [{"message": {"content": '{"changes":[]}'}}]}).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *_args: object) -> None:
                pass

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            with tempfile.TemporaryDirectory() as temporary:
                runtime = Path(__file__).resolve().parents[1] / "integrations" / "frontier_engineering" / "runtime.ts"
                all_layers = ["L1", "L2", "L3", "L4", "L5"]
                sections = ["Goal:", "Review inputs:", "Output:", "Evolution path:", "Effect review:"]
                base_carriers = {"prompt": "L3", "memory": "L2", "skill": "L3", "tool": "L1"}
                for layers, prime, expected_layers, expected_carriers in [
                    (all_layers, {}, all_layers, {**base_carriers, "subagent": "L4", "orchestration": "L5"}),
                    (["L1", "L2", "L3", "L5"], {}, ["L1", "L2", "L3", "L5"], {**base_carriers, "orchestration": "L5"}),
                    (["L1", "L2", "L3"], {}, ["L1", "L2", "L3"], base_carriers),
                    (all_layers, {"prime_p1": False, "prime_p2": False, "prime_p3": False},
                     ["L3", "L4"], {"prompt": "L3", "subagent": "L4"}),
                ]:
                    result = subprocess.run(["node", "--experimental-transform-types", str(runtime)],
                        input=json.dumps({"op": "evolve", "root": temporary, "task": "test", "history": "",
                            "model": "scripted", "api_base": f"http://127.0.0.1:{server.server_port}",
                            "max_tokens": 100, "remaining_model_calls": 1,
                            "allowed_evolution_layers": layers, "feedback": {"valid": True, "score": 1}, **prime}),
                        text=True, capture_output=True, timeout=20)
                    self.assertEqual(result.returncode, 0, result.stderr)
                    prompt_lines = prompts[-1].splitlines()
                    self.assertEqual([line for line in prompt_lines if line in sections], sections)
                    self.assertIn("paired relative scores when available", prompts[-1])
                    self.assertIn("whether the expected action changed", prompts[-1])
                    self.assertLessEqual(len(prompts[-1]), 4500 if "L5" in expected_layers else 3400)
                    self.assertIn("read_context", prompts[-1])
                    for kind, layer in expected_carriers.items():
                        self.assertIn(f"{kind}={layer}", prompts[-1])
                    self.assertIn("guide/components", prompts[-1])
                    self.assertIn('{"changes":[]} ends this review', prompts[-1])
                    self.assertIn('"continue":true', prompts[-1])
                    self.assertNotIn("Only use", prompts[-1])
                    self.assertNotIn("Do not edit", prompts[-1])
                    if "orchestration" in expected_carriers:
                        self.assertIn("// loop-policy-ts-v1", prompts[-1])
                        self.assertIn("guide/orchestration", prompts[-1])
        finally:
            server.shutdown()
            server.server_close()
            thread.join()

    def test_evolution_strategy_feedback_and_limited_child_consults(self) -> None:
        prompts: list[str] = []
        dynamic_prompts: list[str] = []
        replies = iter([
            {"changes": [{"op": "add", "kind": "subagent", "name": "reviewer",
                "body": "Review hypotheses independently", "summary": "review", "layer": "L4"}]},
            {"action": {"op": "consult", "name": "reviewer", "question": "First hypothesis?"}},
            None,
            {"action": {"op": "consult", "name": "reviewer", "question": "Second hypothesis?"}},
            {"changes": []},
        ])

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self) -> None:
                request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                prompts.append(request["messages"][0]["content"])
                dynamic_prompts.append(request["messages"][-1]["content"])
                reply = next(replies)
                content = json.dumps({"choices": [{"message": {"content":
                    "one independent view" if reply is None else json.dumps(reply)}}]}).encode()
                self.send_response(200)
                self.send_header("Content-Length", str(len(content)))
                self.end_headers()
                self.wfile.write(content)

            def log_message(self, *_args: object) -> None:
                pass

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            with tempfile.TemporaryDirectory() as temporary:
                runtime = Path(__file__).resolve().parents[1] / "integrations" / "frontier_engineering" / "runtime.ts"
                base = {"op": "evolve", "root": temporary, "task": "test", "history": "", "model": "scripted",
                    "api_base": f"http://127.0.0.1:{server.server_port}", "max_tokens": 100,
                    "max_turns": 4, "remaining_model_calls": 5, "max_consults_per_evolution": 1,
                    "feedback": {"valid": False, "improved": False, "validation_diagnostic": "incorrect output"}}

                def invoke() -> dict:
                    result = subprocess.run(["node", "--experimental-transform-types", str(runtime)],
                        input=json.dumps(base), text=True, capture_output=True, timeout=20)
                    self.assertEqual(result.returncode, 0, result.stderr)
                    return json.loads(result.stdout)

                invoke()
                result = invoke()
                self.assertEqual(result["model_calls"], 4)
                self.assertEqual(len(result["receipts"]), 2)
                self.assertEqual(result["receipts"][1]["receipt"]["error"],
                    "subagent consult limit reached for this evolution review")
                self.assertIn("separate a correctness repair", dynamic_prompts[0])
                self.assertEqual(prompts.count("Review hypotheses independently"), 1)
        finally:
            server.shutdown()
            server.server_close()
            thread.join()

    def test_l4_change_keeps_evolution_boundary_until_l5_change(self) -> None:
        base = types.ModuleType("frontier_eval.algorithms.base")
        base.Algorithm = type("Algorithm", (), {"__init__": lambda self, cfg, repo_root: setattr(self, "cfg", cfg) or setattr(self, "repo_root", repo_root)})
        task_base = types.ModuleType("frontier_eval.tasks.base")
        task_base.Task = type("Task", (), {})
        sys.modules.update({"frontier_eval": types.ModuleType("frontier_eval"),
            "frontier_eval.algorithms": types.ModuleType("frontier_eval.algorithms"),
            "frontier_eval.algorithms.base": base,
            "frontier_eval.tasks": types.ModuleType("frontier_eval.tasks"),
            "frontier_eval.tasks.base": task_base})
        from integrations.frontier_engineering.algorithm import CognitiveHarnessAlgorithm

        replies = iter([
            {"changes": [{"op": "add", "kind": "prompt", "name": "strategy", "body": "Check the next candidate",
                "summary": "strategy", "layer": "L4"}]},
            {"code": "1"},
            {"changes": [{"op": "add", "kind": "orchestration", "name": "current",
                "body": '{"goal":"test a new path","mode":"REFRAME","max_actions_per_pass":2}',
                "summary": "change cadence", "layer": "L5"}]},
            {"code": "2"},
            {"changes": []},
            {"code": "3"},
        ])

        prompts: list[str] = []

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self) -> None:
                request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                prompts.append(request["messages"][-1]["content"])
                content = json.dumps({"choices": [{"message": {"content": json.dumps(next(replies))}}]}).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(content)))
                self.end_headers()
                self.wfile.write(content)

            def log_message(self, *_args: object) -> None:
                pass

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            with tempfile.TemporaryDirectory() as temporary:
                root = Path(temporary)
                script = root / "task" / "scripts" / "init.py"
                script.parent.mkdir(parents=True)
                script.write_text("0", encoding="utf-8")
                cfg = AttrDict(run=AttrDict(output_dir=str(root / "run")),
                    algorithm=AttrDict(evolution_every_n_units=1, iterations=3, max_model_calls=6),
                    llm=AttrDict(api_key="scripted", api_base=f"http://127.0.0.1:{server.server_port}",
                        model="scripted", max_tokens=1024))

                class Task:
                    NAME = "scripted"

                    def initial_program_path(self) -> Path:
                        return script

                    def evaluate_program(self, program_path: Path) -> dict[str, float]:
                        return {"valid": 1.0, "combined_score": float(program_path.read_text(encoding="utf-8"))}

                asyncio.run(CognitiveHarnessAlgorithm(cfg, root).run(Task()))
                history = [json.loads(line) for line in (root / "run" / "history.jsonl").read_text().splitlines()]
                changes = [row for row in history if row.get("kind") == "harness_evolution"]
                self.assertEqual([row["after_iteration"] for row in changes], [0, 1, 2])
                self.assertEqual([row["applied"][0]["kind"] for row in changes[:2]], ["prompt", "orchestration"])
                self.assertEqual(next(row for row in reversed(history) if row.get("candidate"))["components_shown"], ["prompt/strategy", "orchestration/current"])
                self.assertIn("Current phase: REFRAME", prompts[3])
                self.assertEqual(len(prompts), 6)
        finally:
            server.shutdown()
            server.server_close()
            thread.join()

    def test_evolution_can_publish_l4_and_l5_together(self) -> None:
        replies = iter([{"changes": [
            {"op": "add", "kind": "prompt", "name": "strategy", "body": "test a smaller input",
                "summary": "strategy", "layer": "L4"},
            {"op": "add", "kind": "orchestration", "name": "current",
                "body": '{"goal":"test a smaller input","mode":"REFRAME"}',
                "summary": "reframe", "layer": "L5"}]}, {"code": "candidate"}])

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self) -> None:
                self.rfile.read(int(self.headers["Content-Length"]))
                content = json.dumps({"choices": [{"message": {"content": json.dumps(next(replies))}}]}).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(content)))
                self.end_headers()
                self.wfile.write(content)

            def log_message(self, *_args: object) -> None:
                pass

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            with tempfile.TemporaryDirectory() as temporary:
                runtime = Path(__file__).resolve().parents[1] / "integrations" / "frontier_engineering" / "runtime.ts"
                base = {"root": temporary, "task": "test", "history": "", "model": "scripted",
                    "api_base": f"http://127.0.0.1:{server.server_port}", "max_tokens": 1024,
                    "remaining_model_calls": 1}

                def invoke(op: str, **kwargs: object) -> dict:
                    result = subprocess.run(["node", "--experimental-transform-types", str(runtime)],
                        input=json.dumps({**base, "op": op, **kwargs}), text=True, capture_output=True, timeout=20)
                    self.assertEqual(result.returncode, 0, result.stderr)
                    return json.loads(result.stdout)

                evolved = invoke("evolve", feedback={"valid": True, "score": 1})
                self.assertEqual([(item["kind"], item["version"]) for item in evolved["applied"]],
                    [("prompt", 1), ("orchestration", 1)])
                proposal = invoke("propose", code="initial")
                self.assertEqual(proposal["shown"], ["prompt/strategy", "orchestration/current"])
                self.assertEqual(proposal["code"], "candidate")
        finally:
            server.shutdown()
            server.server_close()
            thread.join()

    def test_invalid_second_change_does_not_publish_first(self) -> None:
        replies = iter([{"changes": [
            {"op": "add", "kind": "prompt", "name": "strategy", "body": "test a smaller input",
                "summary": "strategy", "layer": "L4"},
            {"op": "add", "kind": "prompt", "name": "Invalid Name", "body": "bad",
                "summary": "bad", "layer": "L4"}]}])

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self) -> None:
                self.rfile.read(int(self.headers["Content-Length"]))
                content = json.dumps({"choices": [{"message": {"content": json.dumps(next(replies))}}]}).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(content)))
                self.end_headers()
                self.wfile.write(content)

            def log_message(self, *_args: object) -> None:
                pass

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            with tempfile.TemporaryDirectory() as temporary:
                runtime = Path(__file__).resolve().parents[1] / "integrations" / "frontier_engineering" / "runtime.ts"
                result = subprocess.run(["node", "--experimental-transform-types", str(runtime)],
                    input=json.dumps({"op": "evolve", "root": temporary, "task": "test", "history": "",
                        "model": "scripted", "api_base": f"http://127.0.0.1:{server.server_port}",
                        "max_tokens": 1024, "remaining_model_calls": 1,
                        "feedback": {"valid": True, "score": 1}}),
                    text=True, capture_output=True, timeout=20)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("component name", result.stderr)
                component_root = Path(temporary) / "harness" / "components"
                self.assertFalse((component_root / "memory" / "strategy").exists())
                self.assertFalse((Path(temporary) / "harness" / "components-staging").exists())
        finally:
            server.shutdown()
            server.server_close()
            thread.join()

    def test_evolution_format_feedback_recovers_within_shared_budget(self) -> None:
        replies = iter([{"changes": [{"op": "add", "kind": "L2", "name": "strategy"}]},
            {"repairs": {"1": {"op": "add", "kind": "memory", "name": "strategy",
                "body": "compare the next result", "summary": "retain evidence", "layer": "L2"}}}])
        requests = []

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self) -> None:
                requests.append(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
                body = json.dumps({"choices": [{"message": {"content": json.dumps(next(replies))}}]}).encode()
                self.send_response(200)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *_args: object) -> None:
                pass

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            with tempfile.TemporaryDirectory() as temporary:
                runtime = Path(__file__).resolve().parents[1] / "integrations" / "frontier_engineering" / "runtime.ts"
                result = subprocess.run(["node", "--experimental-transform-types", str(runtime)],
                    input=json.dumps({"op": "evolve", "root": temporary, "task": "test", "history": "",
                        "model": "scripted", "api_base": f"http://127.0.0.1:{server.server_port}",
                        "max_tokens": 100, "max_turns": 2, "remaining_model_calls": 2,
                        "feedback": {"valid": True, "score": 1}}),
                    text=True, capture_output=True, timeout=20)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(json.loads(result.stdout)["model_calls"], 2)
                self.assertIn("invalid component kind", requests[1]["messages"][-1]["content"])
                self.assertTrue((Path(temporary) / "harness" / "components" / "memory" / "strategy").exists())
        finally:
            server.shutdown()
            server.server_close()
            thread.join()

    def test_agent_can_continue_evolving_before_next_candidate(self) -> None:
        base = types.ModuleType("frontier_eval.algorithms.base")
        base.Algorithm = type("Algorithm", (), {"__init__": lambda self, cfg, repo_root: setattr(self, "cfg", cfg) or setattr(self, "repo_root", repo_root)})
        task_base = types.ModuleType("frontier_eval.tasks.base")
        task_base.Task = type("Task", (), {})
        sys.modules.update({"frontier_eval": types.ModuleType("frontier_eval"),
            "frontier_eval.algorithms": types.ModuleType("frontier_eval.algorithms"),
            "frontier_eval.algorithms.base": base, "frontier_eval.tasks": types.ModuleType("frontier_eval.tasks"),
            "frontier_eval.tasks.base": task_base})
        from integrations.frontier_engineering.algorithm import CognitiveHarnessAlgorithm

        replies = iter([
            {"action": {"op": "test_policy", "body": '// loop-policy-ts-v1\nimport type {PolicyResult} from "@harness/orchestration";\nexport function initialState(){return null;}\nexport function reduce():PolicyResult{return {state:null,policy:{use:{},flow:{onSettle:"inherit"}}};}'}},
            {"changes": [{"op": "add", "kind": "prompt", "name": "strategy", "body": "test a smaller input",
                "summary": "strategy", "layer": "L4"}], "continue": True},
            {"changes": [{"op": "add", "kind": "orchestration", "name": "current",
                "body": '{"goal":"test a smaller input","mode":"REFRAME"}',
                "summary": "reframe", "layer": "L5"}]},
            {"code": "1"},
        ])

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self) -> None:
                self.rfile.read(int(self.headers["Content-Length"]))
                content = json.dumps({"choices": [{"message": {"content": json.dumps(next(replies))}}]}).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(content)))
                self.end_headers()
                self.wfile.write(content)

            def log_message(self, *_args: object) -> None:
                pass

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            with tempfile.TemporaryDirectory() as temporary:
                root = Path(temporary)
                script = root / "task" / "scripts" / "init.py"
                script.parent.mkdir(parents=True)
                script.write_text("0", encoding="utf-8")
                cfg = AttrDict(run=AttrDict(output_dir=str(root / "run")),
                    algorithm=AttrDict(evolution_every_n_units=1, iterations=1, max_model_calls=4),
                    llm=AttrDict(api_key="scripted", api_base=f"http://127.0.0.1:{server.server_port}",
                        model="scripted", max_tokens=1024))

                class Task:
                    NAME = "scripted"

                    def initial_program_path(self) -> Path:
                        return script

                    def evaluate_program(self, program_path: Path) -> dict[str, float]:
                        return {"valid": 1.0, "combined_score": float(program_path.read_text(encoding="utf-8"))}

                asyncio.run(CognitiveHarnessAlgorithm(cfg, root).run(Task()))
                history = [json.loads(line) for line in (root / "run" / "history.jsonl").read_text().splitlines()]
                changes = [row for row in history if row.get("kind") == "harness_evolution"]
                self.assertEqual([row["after_iteration"] for row in changes], [0, 0])
                self.assertEqual([row["applied"][0]["kind"] for row in changes], ["prompt", "orchestration"])
                self.assertEqual(next(row for row in reversed(history) if row.get("candidate"))["components_shown"], ["prompt/strategy", "orchestration/current"])
                self.assertEqual(json.loads((root / "run" / "result.json").read_text())["model_calls"], 4)
        finally:
            server.shutdown()
            server.server_close()
            thread.join()

    def test_evolution_batch_failure_preserves_previous_heads(self) -> None:
        replies = iter([{"changes": [{"op": "add", "kind": "prompt", "name": "strategy",
            "body": "use evidence", "layer": "L4"}, {"op": "add", "kind": "orchestration",
            "name": "current", "body": "", "layer": "L5"}]}])

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self) -> None:
                self.rfile.read(int(self.headers["Content-Length"]))
                body = json.dumps({"choices": [{"message": {"content": json.dumps(next(replies))}}]}).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *_args: object) -> None:
                pass

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            with tempfile.TemporaryDirectory() as temporary:
                runtime = Path(__file__).resolve().parents[1] / "integrations" / "frontier_engineering" / "runtime.ts"
                result = subprocess.run(["node", "--experimental-transform-types", str(runtime)],
                    input=json.dumps({"root": temporary, "op": "evolve", "task": "test", "history": "",
                        "model": "scripted", "api_base": f"http://127.0.0.1:{server.server_port}",
                        "max_tokens": 100, "remaining_model_calls": 1, "feedback": {"valid": True}}),
                    text=True, capture_output=True, timeout=20)
                self.assertNotEqual(result.returncode, 0)
                head = Path(temporary) / "harness" / "components" / "HEAD.json"
                self.assertFalse(head.exists())
        finally:
            server.shutdown()
            server.server_close()
            thread.join()

    def test_two_evolution_rounds_then_next_candidate(self) -> None:
        base = types.ModuleType("frontier_eval.algorithms.base")
        base.Algorithm = type("Algorithm", (), {"__init__": lambda self, cfg, repo_root:
            setattr(self, "cfg", cfg) or setattr(self, "repo_root", repo_root)})
        task_base = types.ModuleType("frontier_eval.tasks.base")
        task_base.Task = type("Task", (), {})
        sys.modules.update({"frontier_eval": types.ModuleType("frontier_eval"),
            "frontier_eval.algorithms": types.ModuleType("frontier_eval.algorithms"),
            "frontier_eval.algorithms.base": base, "frontier_eval.tasks": types.ModuleType("frontier_eval.tasks"),
            "frontier_eval.tasks.base": task_base})
        from integrations.frontier_engineering.algorithm import CognitiveHarnessAlgorithm

        replies = iter([
            {"action": {"op": "test_policy", "body": '// loop-policy-ts-v1\nimport type {PolicyResult} from "@harness/orchestration";\nexport function initialState(){return null;}\nexport function reduce():PolicyResult{return {state:null,policy:{use:{},flow:{onSettle:"inherit"}}};}'}},{"changes": [{"op": "add", "kind": "prompt", "name": "strategy",
            "body": "test another route", "layer": "L4"}], "continue": True},
            {"changes": [{"op": "add", "kind": "orchestration", "name": "current",
                "body": '{"goal":"new route","mode":"REFRAME"}', "layer": "L5"}], "continue": True},
            {"code": "1"}])

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self) -> None:
                self.rfile.read(int(self.headers["Content-Length"]))
                body = json.dumps({"choices": [{"message": {"content": json.dumps(next(replies))}}],
                    "usage": {"total_tokens": 3}}).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *_args: object) -> None:
                pass

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            with tempfile.TemporaryDirectory() as temporary:
                root = Path(temporary)
                initial = root / "task" / "init.py"
                initial.parent.mkdir()
                initial.write_text("0")
                cfg = AttrDict(run=AttrDict(output_dir=str(root / "run")),
                    algorithm=AttrDict(evolution_every_n_units=1, iterations=1, max_model_calls=None),
                    llm=AttrDict(api_key="scripted", api_base=f"http://127.0.0.1:{server.server_port}",
                        model="scripted", max_tokens=1024))

                class Task:
                    NAME = "scripted"

                    def initial_program_path(self) -> Path:
                        return initial

                    def evaluate_program(self, path: Path) -> dict[str, float]:
                        return {"valid": 1.0, "combined_score": float(path.read_text())}

                asyncio.run(CognitiveHarnessAlgorithm(cfg, root).run(Task()))
                rows = [json.loads(line) for line in (root / "run" / "history.jsonl").read_text().splitlines()]
                reviews = [row for row in rows if row.get("kind") == "harness_evolution"]
                self.assertEqual([row["round"] for row in reviews], [1, 2])
                self.assertEqual(reviews[-1]["continuation_stop"], "round_limit")
                self.assertEqual(next(row for row in reversed(rows) if row.get("candidate"))["components_shown"], ["prompt/strategy", "orchestration/current"])
                result = json.loads((root / "run" / "result.json").read_text())
                self.assertTrue(result["completed"])
                self.assertEqual(result["model_calls"], 4)
        finally:
            server.shutdown()
            server.server_close()
            thread.join()

    @unittest.skipUnless(sys.platform.startswith("linux"), "bare Pi requires Linux bubblewrap")
    def test_bare_pi_native_cli_and_frozen_evaluator(self) -> None:
        from unittest.mock import patch
        import importlib

        base = types.ModuleType("frontier_eval.algorithms.base")
        base.Algorithm = type("Algorithm", (), {"__init__": lambda self, cfg, repo_root:
            setattr(self, "cfg", cfg) or setattr(self, "repo_root", repo_root)})
        task_base = types.ModuleType("frontier_eval.tasks.base")
        task_base.Task = type("Task", (), {})
        modules = {"frontier_eval": types.ModuleType("frontier_eval"),
            "frontier_eval.algorithms": types.ModuleType("frontier_eval.algorithms"),
            "frontier_eval.algorithms.base": base, "frontier_eval.tasks": types.ModuleType("frontier_eval.tasks"),
            "frontier_eval.tasks.base": task_base}
        with patch.dict(sys.modules, modules):
            bare = importlib.import_module("integrations.frontier_engineering.bare_pi")

        requests: list[dict] = []

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self) -> None:
                requests.append(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
                reply = {"id": "scripted", "object": "chat.completion", "created": 0, "model": "scripted",
                    "choices": [{"index": 0, "finish_reason": "stop", "message": {"role": "assistant",
                        "content": "I will leave the baseline unchanged."}}],
                    "usage": {"prompt_tokens": 10, "completion_tokens": 8, "total_tokens": 18}}
                body = json.dumps(reply).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *_args: object) -> None:
                pass

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            with tempfile.TemporaryDirectory() as temporary:
                root = Path(temporary)
                initial = root / "benchmark" / "baseline" / "program.py"
                initial.parent.mkdir(parents=True)
                initial.write_text("original")

                class Task:
                    NAME = "scripted"

                    def initial_program_path(self) -> Path:
                        return initial

                    def evaluate_program(self, path: Path) -> dict:
                        self.assertTrue(path.is_relative_to(root / "run" / "candidates"))
                        return {"valid": 1.0, "combined_score": 1.0}

                    assertTrue = self.assertTrue

                cfg = AttrDict(run=AttrDict(output_dir=str(root / "run")),
                    algorithm=AttrDict(evolution_every_n_units=1, iterations=1, max_model_calls=1, max_wall_seconds=40,
                        pi_cli=str(Path(__file__).resolve().parents[1] / "node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js")),
                    llm=AttrDict(api_key="scripted", api_base=f"http://127.0.0.1:{server.server_port}",
                        model="scripted", max_tokens=100, timeout=10, reasoning_effort="low"))
                asyncio.run(bare.BarePiAlgorithm(cfg, root).run(Task()))
                result = json.loads((root / "run" / "result.json").read_text())
                self.assertEqual(result["model_calls"], 1)
                self.assertEqual(result["failed_runs"], 0)
                self.assertEqual(result["usage"][0]["total_tokens"], 18)
                self.assertEqual(len(requests), 1)
                self.assertEqual(initial.read_text(), "original")
                self.assertEqual(len((root / "run" / "history.jsonl").read_text().splitlines()), 2)
        finally:
            server.shutdown()
            server.server_close()
            thread.join()


if __name__ == "__main__":
    unittest.main()
