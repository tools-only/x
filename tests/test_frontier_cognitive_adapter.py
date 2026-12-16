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


def legacy_algorithm(**kwargs: object) -> AttrDict:
    return AttrDict({
        "python_workspace": False,
        "paired_evaluation": False,
        "reasoning_projection": False,
        "evolution_schedule": "periodic",
        "allow_agent_stop": True,
        "max_turns": 4,
        **kwargs,
    })


class FrontierCognitiveAdapterTest(unittest.TestCase):
    def test_seed_method_skill_reaches_propose_and_evolve_runtime_payloads(self):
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
            initial.write_text("baseline")
            runner = algorithm.CognitiveHarnessAlgorithm.__new__(algorithm.CognitiveHarnessAlgorithm)
            runner.repo_root = root
            runner.cfg = AttrDict(run=AttrDict(output_dir=str(root / "run")),
                algorithm=legacy_algorithm(seed_method_skill=False, iterations=2, max_model_calls=10, max_wall_seconds=30),
                llm=AttrDict(api_key="scripted", model="scripted", max_tokens=256, timeout=5,
                    api_base="http://127.0.0.1:1"))
            task = types.SimpleNamespace(NAME="scripted", initial_program_path=lambda: initial,
                evaluate_program=lambda path: {"valid": 1, "combined_score": 1})
            payloads = []
            def fake_runtime(payload, _env):
                if payload["op"] in {"propose", "evolve"}:
                    payloads.append(payload)
                    return {"code": "candidate"} if payload["op"] == "propose" else {"changes": [], "review_schedule": {"scheduled": False}}
                if payload["op"] == "settle":
                    return {"applied": [], "review_schedule": {"scheduled": True}}
                return {}
            with patch.object(runner, "_runtime", side_effect=fake_runtime), patch.object(algorithm, "RUNTIME", Path("runtime.ts")):
                asyncio.run(runner.run(task))
            self.assertEqual({payload["op"] for payload in payloads}, {"propose", "evolve"})
            self.assertTrue(all(payload["seed_method_skill"] is False for payload in payloads))

    def test_use_workflow_reaches_propose_and_evolve_runtime_payloads(self):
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
            initial.write_text("baseline")
            runner = algorithm.CognitiveHarnessAlgorithm.__new__(algorithm.CognitiveHarnessAlgorithm)
            runner.repo_root = root
            runner.cfg = AttrDict(run=AttrDict(output_dir=str(root / "run")),
                algorithm=legacy_algorithm(use_workflow=True, iterations=2, max_model_calls=10, max_wall_seconds=30),
                llm=AttrDict(api_key="scripted", model="scripted", max_tokens=256, timeout=5,
                    api_base="http://127.0.0.1:1"))
            task = types.SimpleNamespace(NAME="scripted", initial_program_path=lambda: initial,
                evaluate_program=lambda path: {"valid": 1, "combined_score": 1})
            payloads = []
            def fake_runtime(payload, _env):
                if payload["op"] in {"propose", "evolve"}:
                    payloads.append(payload)
                    return {"code": "candidate"} if payload["op"] == "propose" else {"changes": [], "review_schedule": {"scheduled": False}}
                if payload["op"] == "settle":
                    return {"applied": [], "review_schedule": {"scheduled": True}}
                return {}
            with patch.object(runner, "_runtime", side_effect=fake_runtime), patch.object(algorithm, "RUNTIME", Path("runtime.ts")):
                asyncio.run(runner.run(task))
            self.assertTrue(any(payload["op"] == "propose" for payload in payloads))
            self.assertTrue(any(payload["op"] == "evolve" for payload in payloads))
            self.assertTrue(all(payload["use_workflow"] is True for payload in payloads))

    def test_precheck_infrastructure_failure_is_recorded_but_official_evaluation_runs(self):
        import importlib
        from unittest.mock import patch
        base = types.ModuleType("frontier_eval.algorithms.base")
        base.Algorithm = type("Algorithm", (), {})
        task_base = types.ModuleType("frontier_eval.tasks.base")
        task_base.Task = type("Task", (), {})
        with patch.dict(sys.modules, {"frontier_eval.algorithms.base": base, "frontier_eval.tasks.base": task_base}):
            algorithm = importlib.import_module("integrations.frontier_engineering.algorithm")
        evaluations = []
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            initial = root / "baseline.py"
            initial.write_text("baseline")
            runner = algorithm.CognitiveHarnessAlgorithm.__new__(algorithm.CognitiveHarnessAlgorithm)
            runner.repo_root = root
            runner.cfg = AttrDict(run=AttrDict(output_dir=str(root / "run")),
                algorithm=legacy_algorithm(python_workspace=False, evolution_schedule="periodic", iterations=2, max_model_calls=10, max_wall_seconds=30),
                llm=AttrDict(api_key="scripted", model="scripted", max_tokens=256, timeout=5,
                    api_base="http://127.0.0.1:1"))
            task = types.SimpleNamespace(NAME="scripted", initial_program_path=lambda: initial,
                evaluate_program=lambda path: (evaluations.append(path.read_text()) or {"valid": 1, "combined_score": 2}))
            replies = iter([{"code": "candidate"}, {"stop": True, "reason": "done"}])
            def fake_runtime(payload, _env):
                if payload["op"] in {"propose", "evolve"}:
                    return {**next(replies), "process_request_id": "request"}
                if payload["op"] == "precheck":
                    raise RuntimeError("WASI worker failed to start")
                if payload["op"] in {"settle", "refresh_policy"}:
                    return {"applied": [], "domain_policy": {"controls": {"precheckTools": ["guard"]}}}
                return {}
            with patch.object(runner, "_runtime", side_effect=fake_runtime), patch.object(algorithm, "RUNTIME", Path("runtime.ts")):
                asyncio.run(runner.run(task))
            result = json.loads((root / "run/result.json").read_text())
            self.assertEqual(evaluations, ["baseline", "candidate"])
            self.assertEqual(result["evaluated_candidates"], 1)
            rows = [json.loads(line) for line in (root / "run/history.jsonl").read_text().splitlines()]
            candidate = next(row for row in rows if row.get("iteration") == 1)
            self.assertEqual(candidate["evaluation_source"], "infra_fault")
            self.assertIn("WASI worker failed to start", candidate["validation_diagnostic"])

    def test_null_limits_reach_provider_without_output_cap_or_watchdog(self):
        import importlib
        from unittest.mock import patch
        base = types.ModuleType("frontier_eval.algorithms.base")
        base.Algorithm = type("Algorithm", (), {})
        task_base = types.ModuleType("frontier_eval.tasks.base")
        task_base.Task = type("Task", (), {})
        with patch.dict(sys.modules, {"frontier_eval.algorithms.base": base, "frontier_eval.tasks.base": task_base}):
            algorithm = importlib.import_module("integrations.frontier_engineering.algorithm")
        requests = []

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):
                requests.append(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
                body = json.dumps({"choices": [{"message": {"content": '{"code":"candidate"}'}}]}).encode()
                self.send_response(200)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *_args):
                pass

        with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server, tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            initial = root / "baseline.py"
            initial.write_text("baseline")
            runner = algorithm.CognitiveHarnessAlgorithm.__new__(algorithm.CognitiveHarnessAlgorithm)
            runner.repo_root = root
            runner.cfg = AttrDict(run=AttrDict(output_dir=str(root / "run")),
                algorithm=legacy_algorithm(iterations=1, max_model_calls=None, max_wall_seconds=None,
                    evolution_schedule="in_task"),
                llm=AttrDict(api_key="scripted", model="scripted", max_tokens=None, timeout=None,
                    api_base=f"http://127.0.0.1:{server.server_port}"))
            task = types.SimpleNamespace(NAME="scripted", initial_program_path=lambda: initial,
                evaluate_program=lambda path: {"valid": 1, "combined_score": 1})
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                asyncio.run(runner.run(task))
            finally:
                server.shutdown()
                thread.join()
            self.assertEqual(len(requests), 1)
            self.assertNotIn("max_tokens", requests[0])
            result = json.loads((root / "run/result.json").read_text())
            self.assertTrue(result["completed"])
            self.assertEqual(result["evaluated_candidates"], 1)
            self.assertIsNone(runner._runtime_timeout({"op": "propose", "timeout_ms": None}))

    def test_history_projection_keeps_latest_oversized_decision_and_complete_records(self):
        import importlib
        from unittest.mock import patch
        base = types.ModuleType("frontier_eval.algorithms.base")
        base.Algorithm = type("Algorithm", (), {})
        task_base = types.ModuleType("frontier_eval.tasks.base")
        task_base.Task = type("Task", (), {})
        with patch.dict(sys.modules, {"frontier_eval.algorithms.base": base, "frontier_eval.tasks.base": task_base}):
            algorithm = importlib.import_module("integrations.frontier_engineering.algorithm")
        with tempfile.TemporaryDirectory() as temporary:
            path = Path(temporary) / "history.jsonl"
            latest = {"iteration": 2, "valid": False, "decision": "excluded witness " * 600,
                "action_receipts": [{"action": {"code": "duplicate script" * 1000}}]}
            path.write_text(json.dumps({"iteration": 1, "valid": True}) + "\n" + json.dumps(latest) + "\n", encoding="utf-8")
            view = algorithm._history_context(path)
            records = [json.loads(line) for line in view.splitlines()]
            self.assertEqual(records[-1]["decision"], latest["decision"])
            self.assertFalse(records[-1]["valid"])
            self.assertNotIn("duplicate script", view)
            self.assertEqual(json.loads(path.read_text(encoding="utf-8").splitlines()[-1]), latest)

    def test_paired_evaluator_receipt_reaches_next_proposal(self):
        import importlib
        from unittest.mock import patch
        base = types.ModuleType("frontier_eval.algorithms.base")
        base.Algorithm = type("Algorithm", (), {})
        task_base = types.ModuleType("frontier_eval.tasks.base")
        task_base.Task = type("Task", (), {})
        with patch.dict(sys.modules, {"frontier_eval.algorithms.base": base, "frontier_eval.tasks.base": task_base}):
            algorithm = importlib.import_module("integrations.frontier_engineering.algorithm")
        requests = []
        replies = iter([{"code": "1"}, {"stop": True, "reason": "measurement complete"}])
        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):
                requests.append(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
                body = json.dumps({"choices": [{"message": {"content": json.dumps(next(replies))}}]}).encode()
                self.send_response(200); self.send_header("Content-Length", str(len(body))); self.end_headers(); self.wfile.write(body)
            def log_message(self, *_args): pass
        with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server, tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            initial = root / "baseline.py"
            initial.write_text("0")
            runner = algorithm.CognitiveHarnessAlgorithm.__new__(algorithm.CognitiveHarnessAlgorithm)
            runner.repo_root = root
            runner.cfg = AttrDict(run=AttrDict(output_dir=str(root / "run")),
                algorithm=legacy_algorithm(iterations=2, max_candidate_attempts=2, max_model_calls=2,
                    evolution_schedule="in_task", paired_evaluation=True),
                llm=AttrDict(api_key="scripted", model="scripted", api_base=f"http://127.0.0.1:{server.server_port}", max_tokens=500))
            task = types.SimpleNamespace(NAME="scripted", initial_program_path=lambda: initial,
                evaluate_program=lambda path: {"valid": 1, "combined_score": 80 if path.read_text() == "1" else 100})
            thread = threading.Thread(target=server.serve_forever, daemon=True); thread.start()
            try:
                asyncio.run(runner.run(task))
            finally:
                server.shutdown(); thread.join()
            current = next(m["content"] for m in requests[-1]["messages"] if m["content"].startswith("Task:"))
            self.assertIn("Latest authoritative evaluator feedback:\n", current)
            text = current.split("Latest authoritative evaluator feedback:\n", 1)[1]
            receipt, _ = json.JSONDecoder().raw_decode(text)
            self.assertEqual(receipt["relative_score"], 0.8)
            self.assertEqual(receipt["paired"]["baseline_before"]["combined_score"], 100)
            self.assertEqual(receipt["evaluation_source"], "evaluator")
            self.assertEqual(receipt["candidate"].split("candidate_")[-1], "001.py")
            self.assertFalse(receipt["improved"])
            self.assertNotIn("action_receipts", receipt)

    def test_evaluator_failure_evidence_reaches_next_proposal_without_raw_artifacts(self):
        import importlib
        from unittest.mock import patch
        base = types.ModuleType("frontier_eval.algorithms.base")
        base.Algorithm = type("Algorithm", (), {})
        task_base = types.ModuleType("frontier_eval.tasks.base")
        task_base.Task = type("Task", (), {})
        with patch.dict(sys.modules, {"frontier_eval.algorithms.base": base, "frontier_eval.tasks.base": task_base}):
            algorithm = importlib.import_module("integrations.frontier_engineering.algorithm")
        requests = []
        replies = iter([{"code": "1"}, {"changes": []},
            {"action": {"op": "read_process_evidence", "source": "failed_candidate", "offset": 0, "limit": 20}},
            {"code": "2"}])

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):
                requests.append(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
                body = json.dumps({"choices": [{"message": {"content": json.dumps(next(replies))}}]}).encode()
                self.send_response(200); self.send_header("Content-Length", str(len(body))); self.end_headers(); self.wfile.write(body)

            def log_message(self, *_args):
                pass

        with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server, tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            initial = root / "baseline.py"
            initial.write_text("0")
            runner = algorithm.CognitiveHarnessAlgorithm.__new__(algorithm.CognitiveHarnessAlgorithm)
            runner.repo_root = root
            runner.cfg = AttrDict(run=AttrDict(output_dir=str(root / "run")),
                algorithm=legacy_algorithm(iterations=2, max_model_calls=4, max_candidate_attempts=2, evolution_schedule="events"),
                llm=AttrDict(api_key="scripted", model="scripted", api_base=f"http://127.0.0.1:{server.server_port}", max_tokens=500))

            def evaluate(path):
                value = int(path.read_text())
                return types.SimpleNamespace(metrics={"valid": int(value != 1), "combined_score": value}, artifacts={
                    "failure_summary": "Public check failed",
                    "user_artifact::validate_detail": "first example\x00\nsecond example differs",
                    "benchmark_stderr_full": "PRIVATE_EVALUATOR_TRACE"} if value == 1 else {})

            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                task = types.SimpleNamespace(NAME="scripted", initial_program_path=lambda: initial, evaluate_program=evaluate)
                asyncio.run(runner.run(task))
            finally:
                server.shutdown(); thread.join()
            self.assertEqual(len(requests), 4)
            for received in requests[1:]:
                current = next(message["content"] for message in received["messages"]
                    if message["content"].startswith(("Task:", "Evolve Briefing")))
                self.assertIn("Public check failed", current)
                self.assertIn("second example differs", current)
                self.assertIn("candidate_001.py", current)
                self.assertNotIn("PRIVATE_EVALUATOR_TRACE", json.dumps(received))
            next_proposal = next(m["content"] for m in requests[-1]["messages"] if m["content"].startswith("Task:"))
            self.assertIn("Latest failed evaluation", next_proposal)
            failure_payload = next_proposal.split("Latest failed evaluation (may differ from the current edit base):\n", 1)[1]
            failure, _end = json.JSONDecoder().raw_decode(failure_payload)
            self.assertEqual(failure["candidate"], "candidate_001.py")
            import hashlib
            self.assertEqual(failure["sha256"], hashlib.sha256(b"1").hexdigest())
            self.assertNotIn("\x00", failure["validation_diagnostic"])
            self.assertEqual(failure["metrics"]["valid"], 0)
            self.assertNotIn("candidate_000.py", json.dumps(failure))
            receipt_text = requests[-1]["messages"][-1]["content"].split("Action receipt: ", 1)[1].split("\n", 1)[0]
            receipt = json.loads(receipt_text)
            fields = {row["field"]: row.get("text", row.get("value")) for row in receipt["records"]}
            self.assertEqual(fields["code"], "1")
            self.assertEqual(fields["sha256"], failure["sha256"])
            self.assertEqual(fields["candidate"], "candidate_001.py")

    def test_propose_can_reflect_and_read_components_without_separate_review(self):
        requests = []
        replies = iter([
            {"action": {"op": "reflect_component", "changes": [
                {"op": "add", "kind": "skill", "name": "validate", "layer": "L3", "body": "Check the public result before submitting.", "summary": "Validate before submission", "rationale": "test fixture add of validate", "use_when": "test fixture uses validate", "expectation": "test fixture expects the change to apply"},
                {"op": "add", "kind": "tool", "name": "identity", "body": "def identity(args): return args", "summary": "Return input", "rationale": "test fixture add of identity", "use_when": "test fixture uses identity", "expectation": "test fixture expects the change to apply"}]}},
            {"action": {"op": "read_component", "kind": "skill", "name": "validate"}},
            {"action": {"op": "reflect_component", "changes": [{"op": "retire", "kind": "skill", "name": "validate", "rationale": "test fixture retire of validate"}]}},
            {"action": {"op": "read_component", "kind": "skill", "name": "validate"}},
            {"code": "candidate"},
        ])
        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):
                requests.append(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
                body = json.dumps({"choices": [{"message": {"content": json.dumps(next(replies))}}]}).encode()
                self.send_response(200); self.send_header("Content-Length", str(len(body))); self.end_headers(); self.wfile.write(body)
            def log_message(self, *_args): pass
        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True); thread.start()
        try:
            with tempfile.TemporaryDirectory() as temporary:
                runtime = Path(__file__).resolve().parents[1] / "integrations/frontier_engineering/runtime.ts"
                response = subprocess.run(["node", "--experimental-transform-types", str(runtime)],
                    input=json.dumps({"op": "propose", "root": temporary, "task": "test", "history": "", "code": "base",
                        "model": "scripted", "api_base": f"http://127.0.0.1:{server.server_port}", "max_tokens": 500,
                        "max_turns": 5, "remaining_model_calls": 5}), text=True, capture_output=True, timeout=20)
                self.assertEqual(response.returncode, 0, response.stderr)
                output = json.loads(response.stdout)
                self.assertEqual(output["receipts"][0]["receipt"]["applied"][0]["version"], 1)
                self.assertNotIn("body", output["receipts"][0]["receipt"]["activated"][0])
                self.assertIn("skill/validate@v1", output["used"])
                self.assertNotIn("tool/identity@v1", output["used"])
                evidence = [json.loads(line) for line in (Path(temporary)/"harness/process-evidence.jsonl").read_text().splitlines()]
                activation = next(row for row in evidence if row.get("type") == "exposure" and row.get("source") == "reflect_component")
                self.assertEqual(next(ref for ref in activation["components"] if ref["kind"] == "tool")["name"], "identity")
                self.assertNotIn("skill/validate@v1", next(row for row in evidence if row.get("type") == "action")["used"])
                self.assertNotIn("Check the public result", requests[1]["messages"][-1]["content"])
                self.assertNotIn("Check the public result", json.dumps(output["receipts"][0]["receipt"]))
                self.assertIn("Check the public result", json.dumps(requests[2]))
                self.assertEqual(output["receipts"][2]["receipt"]["applied"][0]["version"], 2)
                self.assertEqual(output["receipts"][3]["receipt"]["error"], "component unavailable")
                self.assertEqual(output["code"], "candidate")
                settlement = subprocess.run(["node", "--experimental-transform-types", str(runtime)],
                    input=json.dumps({"op": "settle", "root": temporary, "task": "test", "history": "",
                        "feedback": {"valid": True, "score": 1},
                        "pass_result": {"pass": 1, "executed": 1, "failures": 0, "new_states": 1,
                            "completed": False, "no_progress": False, "surprises": 0, "facts": []}}),
                    text=True, capture_output=True, timeout=20)
                self.assertEqual(settlement.returncode, 0, settlement.stderr)
                facts = json.loads(settlement.stdout)["settlement"]["components"]
                skill = next(ref for ref in facts if ref["kind"] == "skill" and ref["version"] == 1)
                self.assertEqual(skill["interventions"], 1)
                self.assertTrue(skill["shown"])
                evidence = [json.loads(line) for line in (Path(temporary)/"harness/process-evidence.jsonl").read_text().splitlines()]
                self.assertEqual(next(row for row in evidence if row.get("type") == "settlement")["components"], facts)
        finally:
            server.shutdown(); server.server_close(); thread.join()

    @unittest.skipIf(sys.platform == "win32" and not os.environ.get("FRONTIER_CHECK_WSL_DISTRO"),
        "sandboxed workspace requires WSL on Windows")
    def test_reflected_tool_is_callable_and_retires_within_same_request(self):
        replies = iter([
            {"action": {"op": "reflect_component", "changes": [{"op": "add", "kind": "tool", "name": "increment", "body": "def increment(args): return args['value'] + 1", "summary": "Increment input", "rationale": "test fixture add of increment", "use_when": "test fixture uses increment", "expectation": "test fixture expects the change to apply"}]}},
            {"action": {"op": "run_tool", "name": "increment", "args": {"value": 6}}},
            {"action": {"op": "reflect_component", "changes": [{"op": "revise", "kind": "tool", "name": "increment", "body": "def increment(args): return args['value'] + 2", "summary": "Increment by two", "rationale": "test fixture revise of increment", "use_when": "test fixture uses increment", "expectation": "test fixture expects the change to apply"}]}},
            {"action": {"op": "python_eval", "code": "increment({'value': 6})"}},
            {"action": {"op": "reflect_component", "changes": [{"op": "retire", "kind": "tool", "name": "increment", "rationale": "test fixture retire of increment"}]}},
            {"action": {"op": "run_tool", "name": "increment", "args": {"value": 6}}},
            {"action": {"op": "python_eval", "code": "increment({'value': 6})"}},
            {"code": "candidate"},
        ])
        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):
                self.rfile.read(int(self.headers["Content-Length"]))
                body = json.dumps({"choices": [{"message": {"content": json.dumps(next(replies))}}]}).encode()
                self.send_response(200); self.send_header("Content-Length", str(len(body))); self.end_headers(); self.wfile.write(body)
            def log_message(self, *_args): pass
        with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server, tempfile.TemporaryDirectory() as temporary:
            thread = threading.Thread(target=server.serve_forever, daemon=True); thread.start()
            try:
                runtime = Path(__file__).resolve().parents[1] / "integrations/frontier_engineering/runtime.ts"
                result = subprocess.run(["node", "--experimental-transform-types", str(runtime)],
                    input=json.dumps({"op": "propose", "root": temporary, "task": "test", "history": "", "code": "base",
                        "python_workspace": True, "model": "scripted", "api_base": f"http://127.0.0.1:{server.server_port}",
                        "max_tokens": 500, "max_turns": 8, "remaining_model_calls": 8}),
                    text=True, capture_output=True, timeout=30)
                self.assertEqual(result.returncode, 0, result.stderr)
                output = json.loads(result.stdout)
                self.assertEqual(output["receipts"][1]["receipt"].get("value"), 7)
                self.assertEqual(output["receipts"][3]["receipt"]["text"], "8")
                self.assertEqual(output["receipts"][5]["receipt"]["error"], "tool unavailable")
                self.assertIn("NameError", output["receipts"][6]["receipt"]["error"])
                self.assertIn("tool/increment@v1", output["used"])
                self.assertIn("tool/increment@v2", output["used"])
                self.assertNotIn("tool/increment@v3", output["used"])
                events = [json.loads(line) for line in (Path(temporary) / "harness/process-evidence.jsonl").read_text().splitlines()]
                calls = [event for event in events if event.get("type") == "bound_use"]
                self.assertEqual([(event["component"]["version"], event["ok"]) for event in calls], [(1, True), (2, True)])
            finally:
                server.shutdown(); thread.join()

    def test_in_task_reflection_keeps_atomicity_and_carrier_permissions(self):
        replies = iter([
            {"action": {"op": "reflect_component", "changes": [
                {"op": "add", "kind": "skill", "name": "partial", "body": "procedure", "summary": "procedure", "rationale": "test fixture add of partial", "use_when": "test fixture uses partial", "expectation": "test fixture expects the change to apply"},
                {"op": "add", "kind": "skill", "name": "invalid", "body": "procedure", "rationale": "test fixture add of invalid", "use_when": "test fixture uses invalid", "expectation": "test fixture expects the change to apply"}]}},
            {"action": {"op": "read_component", "kind": "skill", "name": "partial"}},
            {"action": {"op": "reflect_component", "changes": [
                {"op": "add", "kind": "tool", "name": "blocked", "body": "def blocked(args): return args", "rationale": "test fixture add of blocked", "use_when": "test fixture uses blocked", "expectation": "test fixture expects the change to apply"}]}},
            {"code": "candidate"},
        ])
        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):
                self.rfile.read(int(self.headers["Content-Length"]))
                body = json.dumps({"choices": [{"message": {"content": json.dumps(next(replies))}}]}).encode()
                self.send_response(200); self.send_header("Content-Length", str(len(body))); self.end_headers(); self.wfile.write(body)
            def log_message(self, *_args): pass
        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True); thread.start()
        try:
            with tempfile.TemporaryDirectory() as temporary:
                runtime = Path(__file__).resolve().parents[1] / "integrations/frontier_engineering/runtime.ts"
                response = subprocess.run(["node", "--experimental-transform-types", str(runtime)],
                    input=json.dumps({"op": "propose", "root": temporary, "task": "test", "history": "", "code": "base",
                        "model": "scripted", "api_base": f"http://127.0.0.1:{server.server_port}", "max_tokens": 500,
                        "allowed_carriers": ["skill"], "max_turns": 4, "remaining_model_calls": 4}), text=True, capture_output=True, timeout=20)
                self.assertEqual(response.returncode, 0, response.stderr)
                receipts = json.loads(response.stdout)["receipts"]
                self.assertIn("skill needs a one-line summary", receipts[0]["receipt"]["error"])
                self.assertEqual(receipts[1]["receipt"]["error"], "component unavailable")
                self.assertIn("carrier disabled: tool", receipts[2]["receipt"]["error"])
                self.assertFalse((Path(temporary)/"harness/components-staging").exists())
                head_path = Path(temporary)/"harness/components/HEAD.json"
                heads = json.loads(head_path.read_text()) if head_path.exists() else {}
                self.assertEqual(heads, {})
        finally:
            server.shutdown(); server.server_close(); thread.join()

    def test_reflect_component_uses_next_request_context_and_records_lifecycle(self):
        replies = iter([
            {"action": {"op": "reflect_component", "changes": [{"op": "add", "kind": "memory", "name": "note", "body": "remember this", "summary": "note", "layer": "L2", "rationale": "test fixture add of note", "use_when": "test fixture uses note", "expectation": "test fixture expects the change to apply"}]}},
            {"code": "candidate"},
            {"action": {"op": "reflect_component", "changes": [{"op": "retire", "kind": "memory", "name": "note", "rationale": "test fixture retire of note"}]}},
            {"code": "next candidate"},
            {"code": "final candidate"},
        ])
        prompts = []
        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):
                prompts.append(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
                body=json.dumps({"choices":[{"message":{"content":json.dumps(next(replies))}}]}).encode()
                self.send_response(200); self.send_header("Content-Length",str(len(body))); self.end_headers(); self.wfile.write(body)
            def log_message(self,*args): pass
        server=ThreadingHTTPServer(("127.0.0.1",0),Handler); thread=threading.Thread(target=server.serve_forever,daemon=True); thread.start()
        try:
            with tempfile.TemporaryDirectory() as temporary:
                runtime=Path(__file__).resolve().parents[1]/"integrations/frontier_engineering/runtime.ts"
                result=subprocess.run(["node","--experimental-transform-types",str(runtime)],input=json.dumps({"op":"propose","root":temporary,"task":"test","history":"","code":"base","model":"scripted","api_base":f"http://127.0.0.1:{server.server_port}","max_tokens":500,"max_turns":2,"remaining_model_calls":2}),text=True,capture_output=True,timeout=20)
                self.assertEqual(result.returncode,0,result.stderr); output=json.loads(result.stdout)
                self.assertEqual(output["code"],"candidate")
                self.assertTrue(any(x.get("type")=="publication" for x in map(json.loads,(Path(temporary)/"harness/process-evidence.jsonl").read_text().splitlines())))
                self.assertIn("remember this", output["receipts"][0]["receipt"]["activated"][0]["body"])
                self.assertNotIn("memory/note", output["shown"])
                self.assertIn("memory/note@v1", output["used"])
                evidence = [json.loads(line) for line in (Path(temporary)/"harness/process-evidence.jsonl").read_text().splitlines()]
                activation = [row for row in evidence if row.get("type") == "exposure" and row.get("source") == "reflect_component"]
                self.assertEqual(activation[0]["components"][0]["name"], "note")
                self.assertEqual(activation[0]["components"][0]["version"], 1)
                payload = {"op":"propose","root":temporary,"task":"test","history":"","code":"candidate","model":"scripted","api_base":f"http://127.0.0.1:{server.server_port}","max_tokens":500,"max_turns":2,"remaining_model_calls":2}
                second = subprocess.run(["node","--experimental-transform-types",str(runtime)],input=json.dumps(payload),text=True,capture_output=True,timeout=20)
                self.assertEqual(second.returncode, 0, second.stderr)
                self.assertIn("memory/note", json.loads(second.stdout)["shown"])
                second_task_input = next(message["content"] for message in prompts[2]["messages"] if message["role"] == "user" and message["content"].startswith("Task:"))
                self.assertIn("remember this", second_task_input)
                self.assertIn("memory/note v1", second_task_input)
                third = subprocess.run(["node","--experimental-transform-types",str(runtime)],input=json.dumps(payload),text=True,capture_output=True,timeout=20)
                self.assertEqual(third.returncode, 0, third.stderr)
                self.assertNotIn("memory/note", json.loads(third.stdout)["shown"])
                third_task_input = next(message["content"] for message in prompts[4]["messages"] if message["role"] == "user" and message["content"].startswith("Task:"))
                self.assertNotIn("memory/note v", third_task_input)
                # Retired definitions can remain in historical exchanges; check the new active panel, not the entire transcript.
        finally: server.shutdown(); server.server_close(); thread.join()

    def test_review_can_retrieve_prior_process_and_candidate_evidence(self):
        self._check_process_evidence_access("evolve")

    def test_proposal_can_retrieve_prior_process_and_candidate_evidence(self):
        self._check_process_evidence_access("propose")

    def _check_process_evidence_access(self, operation):
        requests = []
        replies = iter([
            {"action": {"op": "read_process_evidence", "source": "process", "offset": 0, "limit": 1}},
            {"action": {"op": "read_process_evidence", "source": "candidate", "offset": 0, "limit": 20}},
            {"action": {"op": "read_process_evidence", "source": "components", "offset": 0, "limit": 20}},
            {"action": {"op": "read_process_evidence", "source": "../../private", "offset": 0, "limit": 1}},
            {"action": {"op": "read_process_evidence", "source": "feedback", "offset": 0, "limit": 20}},
            {"changes": []} if operation == "evolve" else {"code": "replacement-source"},
        ])
        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):
                requests.append(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
                body = json.dumps({"choices": [{"message": {"content": json.dumps(next(replies))}}]}).encode()
                self.send_response(200)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
            def log_message(self, *_args): pass
        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            with tempfile.TemporaryDirectory() as temporary:
                root = Path(temporary)
                (root / "harness").mkdir()
                (root / "harness/process-evidence.jsonl").write_text(json.dumps({
                        "sequence": 1, "request_id": "proposal-1", "type": "action", "operation": "propose", "action": {"op": "python_eval", "code": "check_candidate()"},
                    "receipt": {"error": "local validation failed", "text": "comparison witness retained", "published": [], "metrics": {"compute_ms": 42}}}) + "\n" + json.dumps({"sequence": 2, "type": "exposure", "operation": "propose", "request_id": "proposal-1",
                    "components": [{"kind": "skill", "name": "validate", "version": 1, "hash": "exact-hash"}]}) + "\n" + json.dumps({"type": "bound_use", "operation": "propose", "request_id": "proposal-1", "component": {"kind": "tool", "name": "new_check", "version": 1, "hash": "new-exact-hash"}, "ok": True}) + "\n", encoding="utf-8")
                (root / "history.jsonl").write_text(json.dumps({"kind": "protocol_failure", "error": "earlier submission truncated"}) + "\n" + json.dumps({
                    "iteration": 1, "process_request_id": "proposal-1", "valid": False, "score": 0,
                    "sha256": "artifact", "components_used": ["skill/validate@v1"]}) + "\n", encoding="utf-8")
                runtime = Path(__file__).resolve().parents[1] / "integrations/frontier_engineering/runtime.ts"
                result = subprocess.run(["node", "--experimental-transform-types", str(runtime)],
                    input=json.dumps({"root": str(root), "op": operation, "task": "test", "history": "",
                        "code": "replacement-source", "candidate_evidence": {"parent_sha256": "parent-ref", "diff": "-old-source\n+replacement-source"},
                        "feedback": {"action_receipts": [{"action": {"code": "REPEATED_SOURCE" * 600}}], "valid": False, "score": 0, "validation_diagnostic": "authoritative diagnostic after long receipts", "latest_failure": {"candidate": "failed.py", "sha256": "failed-hash", "validation_diagnostic": "line mismatch"}}, "model": "scripted", "api_base": f"http://127.0.0.1:{server.server_port}",
                        "max_tokens": 1000, "remaining_model_calls": 6, "max_turns": 6}),
                    text=True, capture_output=True, timeout=25)
                self.assertEqual(result.returncode, 0, result.stderr)
                output = json.loads(result.stdout)
                self.assertIn("process_evidence", requests[0]["messages"][-1]["content"])
                if operation == "evolve":
                    live = requests[0]["messages"][-1]["content"]
                    self.assertIn("authoritative diagnostic after long receipts", live)
                    self.assertNotIn("REPEATED_SOURCE", live)
                index_text = requests[0]["messages"][-1]["content"].split("process_evidence:\n", 1)[1]
                index, _ = json.JSONDecoder().raw_decode(index_text)
                activity = index["recent_actions"][0]
                self.assertEqual(activity["request_id"], "proposal-1")
                self.assertEqual(activity["output"], "comparison witness retained")
                self.assertEqual(activity["compute_ms"], 42)
                self.assertNotIn("code", activity)
                self.assertEqual(activity["published"], [])
                self.assertIn("check_candidate()", requests[1]["messages"][-1]["content"])
                self.assertEqual(output["receipts"][0]["receipt"]["next_offset"], 1)
                self.assertIn("replacement-source", requests[2]["messages"][-1]["content"])
                self.assertIn("parent-ref", requests[2]["messages"][-1]["content"])
                self.assertIn("component_outcomes", requests[0]["messages"][-1]["content"])
                self.assertIn("exact-hash", requests[0]["messages"][-1]["content"])
                associations = output["receipts"][2]["receipt"]["records"]
                self.assertEqual(next(row for row in associations if row["name"] == "validate")["explicitUseAttempts"], 1)
                self.assertEqual(next(row for row in associations if row["name"] == "validate")["validAttempts"], 0)
                self.assertEqual(len(associations), 2)
                created = next(row for row in associations if row["name"] == "new_check")
                self.assertEqual(created["shownRequests"], 0)
                self.assertEqual(created["explicitUseAttempts"], 1)
                self.assertEqual(created["hash"], "new-exact-hash")
                self.assertIn("unknown evidence source", requests[4]["messages"][-1]["content"])
                fragments = output["receipts"][4]["receipt"]["records"]
                restored = json.loads("".join(row["json_fragment"] for row in fragments))
                self.assertEqual(restored["action_receipts"][0]["action"]["code"], "REPEATED_SOURCE" * 600)
                self.assertEqual(restored["validation_diagnostic"], "authoritative diagnostic after long receipts")
        finally:
            server.shutdown()
            server.server_close()
            thread.join()

    @unittest.skipIf(sys.platform == "win32" and not os.environ.get("FRONTIER_CHECK_WSL_DISTRO"),
        "sandboxed workspace requires WSL on Windows")
    def test_failed_workspace_cell_is_locally_repairable(self):
        requests = []
        replies = iter([
            {"action": {"op": "python_eval", "code": "answer = (41 + 1"}},
            {"action": {"op": "python_eval", "code": "exec(last_failed_cell['code'] + ')')\nanswer"}},
            {"code": "candidate"},
        ])
        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):
                requests.append(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
                body = json.dumps({"choices": [{"message": {"content": json.dumps(next(replies))}}]}).encode()
                self.send_response(200); self.send_header("Content-Length", str(len(body))); self.end_headers(); self.wfile.write(body)
            def log_message(self, *_args): pass
        with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server, tempfile.TemporaryDirectory() as temporary:
            thread = threading.Thread(target=server.serve_forever, daemon=True); thread.start()
            try:
                runtime = Path(__file__).resolve().parents[1] / "integrations/frontier_engineering/runtime.ts"
                response = subprocess.run(["node", "--experimental-transform-types", str(runtime)],
                    input=json.dumps({"op": "propose", "root": temporary, "task": "test", "history": "", "code": "base",
                        "python_workspace": True, "model": "scripted", "api_base": f"http://127.0.0.1:{server.server_port}",
                        "max_tokens": 500, "remaining_model_calls": 3, "max_turns": 3}),
                    text=True, capture_output=True, timeout=25)
                self.assertEqual(response.returncode, 0, response.stderr)
                output = json.loads(response.stdout)
                self.assertIn("SyntaxError", output["receipts"][0]["receipt"]["error"])
                self.assertEqual(output["receipts"][1]["receipt"]["text"], "42")
                self.assertIsNone(output["receipts"][1]["receipt"]["error"])
                self.assertFalse(output["receipts"][1]["receipt"]["kernel_fresh"])
                self.assertIn("last_failed_cell holds {code,error}", requests[0]["messages"][0]["content"])
                self.assertEqual(output["code"], "candidate")
            finally:
                server.shutdown(); thread.join()

    def test_scratch_submission_runtime_preserves_exact_bytes(self):
        import hashlib
        raw = b"// utf8\r\nint main() {}\r\n"
        digest = hashlib.sha256(raw).hexdigest()
        declared = {"path": "candidate.cpp", "sha256": digest}
        requests = []
        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):
                requests.append(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
                reply = {"action": {"op": "read_component", "kind": "skill", "name": "absent"}} if len(requests) == 1 else {"action": {"op": "submit_scratch", **declared}}
                body=json.dumps({"choices":[{"message":{"content":json.dumps(reply)}}]}).encode()
                self.send_response(200); self.send_header("Content-Length",str(len(body))); self.end_headers(); self.wfile.write(body)
            def log_message(self,*args): pass
        server=ThreadingHTTPServer(("127.0.0.1",0),Handler)
        thread=threading.Thread(target=server.serve_forever,daemon=True); thread.start()
        try:
            with tempfile.TemporaryDirectory() as temporary:
                root=Path(temporary); scratch=root/"harness/python-scratch";scratch.mkdir(parents=True)
                (scratch/"candidate.cpp").write_bytes(raw)
                runtime=Path(__file__).resolve().parents[1]/"integrations/frontier_engineering/runtime.ts"
                payload={"op":"propose","root":str(root),"task":"test","history":"","code":"old","edit_mode":"patch",
                    "python_workspace":True,"model":"scripted","api_base":f"http://127.0.0.1:{server.server_port}",
                    "max_tokens":1000,"remaining_model_calls":2,"max_turns":1}
                def invoke():
                    return subprocess.run(["node","--experimental-transform-types",str(runtime)], input=json.dumps(payload),
                        text=True,capture_output=True,timeout=20)
                response=invoke()
                self.assertEqual(response.returncode,0,response.stderr)
                result=json.loads(response.stdout)
                instructions = requests[0]["messages"][0]["content"]
                self.assertLess(instructions.index('Candidate JSON: {"artifact_ref"'), instructions.index('{"edits"'))
                self.assertLess(instructions.index('{"submit_scratch"'), instructions.index('{"edits"'))
                self.assertIn("Do not print the full file merely to transfer it", instructions)
                self.assertIn("Cite the host-issued artifact ref", requests[1]["messages"][-1]["content"])
                self.assertEqual(result["code"].encode("utf-8"),raw)
                self.assertEqual(result["submission"]["sha256"],digest)
                self.assertEqual(result["submission"]["validation"],"hash_matched")
                payload["remaining_model_calls"]=1
                declared["sha256"]="0"*64
                rejected=invoke()
                self.assertNotEqual(rejected.returncode,0)
                self.assertIn("hash mismatch",rejected.stderr)
                declared["sha256"]=digest
                payload["python_workspace"]=False
                disabled=invoke()
                self.assertNotEqual(disabled.returncode,0)
                self.assertIn("requires python_workspace",disabled.stderr)
                events=[json.loads(line) for line in (root/"harness/process-evidence.jsonl").read_text().splitlines()]
                self.assertEqual(len([row for row in events if row.get("validation")=="rejected"]),2)
        finally:
            server.shutdown();server.server_close();thread.join()

    @unittest.skipIf(sys.platform == "win32" and not os.environ.get("FRONTIER_CHECK_WSL_DISTRO"),
        "sandboxed workspace requires WSL on Windows")
    def test_workspace_persists_across_reviews_and_recovers_tools(self) -> None:
        requests = []
        replies = iter([
            {"action": {"op": "python_eval", "code": "scratch_value = public_metrics['score'] + 2\n@tool(layer='L3', scope='run')\ndef doubled(args):\n    return args['x'] * 2"}},
            {"changes": []},
            {"action": {"op": "python_eval", "code": "(scratch_value, doubled({'x': 4}), candidate_code, failed_candidate_code, latest_failure.get('candidate'))"}},
            {"action": {"op": "run_tool", "name": "doubled", "args": {"x": 9}}},
            {"code": "candidate2"},
            {"action": {"op": "python_eval", "code": "import os\nos._exit(1)"}},
            {"action": {"op": "python_eval", "code": "(doubled({'x': 5}), failed_candidate_code, latest_failure)"}},
            {"code": "candidate3"},
            {"action": {"op": "python_eval", "code": "import os\n(open('/scratch/note', 'w').write('kept'), os.path.exists(private_path), os.path.exists(baseline_path))"}},
            {"code": "candidate4"},
        ])

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self) -> None:
                requests.append(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
                reply = next(replies)
                action = reply.get("action", {})
                if "private_path" in action.get("code", ""):
                    action["code"] = f"private_path, baseline_path = {guest_paths!r}\n" + action["code"]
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
        process = None
        try:
            with tempfile.TemporaryDirectory() as temporary:
                private = Path(temporary) / "evaluator-private.py"
                baseline = Path(temporary) / "baseline.py"
                for path in (private, baseline):
                    path.write_text("sentinel", encoding="utf-8")
                guest_paths = [str(path).replace("\\", "/") for path in (private, baseline)]
                if sys.platform == "win32":
                    guest_paths = [subprocess.check_output(["wsl.exe", "-d", os.environ["FRONTIER_CHECK_WSL_DISTRO"],
                        "--", "wslpath", "-a", "-u", path], stderr=subprocess.DEVNULL, text=True).strip() for path in guest_paths]
                runtime = Path(__file__).resolve().parents[1] / "integrations/frontier_engineering/runtime.ts"
                base = {"root": temporary, "task": "test", "history": "", "code": "candidate1", "model": "scripted",
                    "api_base": f"http://127.0.0.1:{server.server_port}", "max_tokens": 500,
                    "remaining_model_calls": 5, "max_turns": 4, "python_workspace": True,
                    "feedback": {"metrics": {"score": 5}}}
                process = subprocess.Popen(["node", "--experimental-transform-types", str(runtime), "--serve"],
                    stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, encoding="utf-8")

                def invoke(op, **extra):
                    process.stdin.write(json.dumps({**base, "op": op, **extra}) + "\n")
                    process.stdin.flush()
                    response = process.stdout.readline()
                    self.assertTrue(response, "persistent runtime closed unexpectedly")
                    result = json.loads(response)
                    self.assertNotIn("runtime_error", result)
                    return result

                evolved = invoke("evolve")
                self.assertEqual(evolved["receipts"][0]["receipt"]["published"], ["doubled"])
                proposed = invoke("propose", failed_candidate_code="exact failed bytes",
                    feedback={"metrics": {"score": 5}, "latest_failure": {"candidate": "failed-version", "validation_diagnostic": "public failure"}})
                self.assertIn("(7, 8, 'candidate1', 'exact failed bytes', 'failed-version')", proposed["receipts"][0]["receipt"]["text"])
                self.assertEqual(proposed["receipts"][1]["receipt"]["value"], 18)
                recovered = invoke("propose")
                self.assertIn("error", recovered["receipts"][0]["receipt"])
                self.assertEqual(recovered["receipts"][1]["receipt"]["text"], "(10, None, {})")
                isolated = invoke("propose")
                self.assertIn("False, False", isolated["receipts"][0]["receipt"]["text"])
                self.assertEqual((Path(temporary) / "harness" / "python-scratch" / "note").read_text(), "kept")
                self.assertIn("tool/doubled@v1", proposed["used"])
                self.assertTrue(any("python_eval" in p["messages"][0]["content"] for p in requests))
                evidence = [json.loads(line) for line in (Path(temporary) / "harness" / "model-trace.jsonl").read_text().splitlines()]
                self.assertTrue(any(row.get("kind") == "workspace_publication" and row.get("layer") == "L3" for row in evidence))
                self.assertEqual({row["source"] for row in evidence if row.get("kind") == "tool_invocation"
                    and row.get("name") == "doubled" and row.get("version") == 1 and row.get("ok")}, {"python_eval", "run_tool"})
                self.assertEqual(private.read_text(encoding="utf-8"), "sentinel")
                self.assertEqual(baseline.read_text(encoding="utf-8"), "sentinel")
        finally:
            if process:
                process.stdin.close()
                try:
                    process.wait(timeout=10)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait()
            server.shutdown()
            server.server_close()
            thread.join()

    def test_semantic_summary_enters_next_request_and_survives_restart(self) -> None:
        requests: list[dict] = []

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self) -> None:
                payload = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                requests.append(payload)
                summary = payload["messages"][0]["content"].startswith("Summarize the supplied history")
                content = ("Current State & Goal\nContinue.\nFalsified Assumptions & Dead Ends\n"
                    "Constant model failed negative input at receipt#1.\nOpen Questions & Next Test\nTest a varying model."
                    if summary else json.dumps({"code": "candidate"}))
                body = json.dumps({"choices": [{"message": {"content": content}}]}).encode()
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
                root = Path(temporary)
                harness = root / "harness"
                harness.mkdir()
                (harness / "runtime-state.json").write_text(json.dumps({"histories": {"propose": [
                    {"role": "user", "content": "old experiment " * 900, "cycle_id": "candidate-0"},
                    {"role": "assistant", "content": json.dumps({"decision": "Constant model failed negative input"}),
                        "cycle_id": "candidate-0"}], "evolve": []}}), encoding="utf-8")
                runtime = Path(__file__).resolve().parents[1] / "integrations/frontier_engineering/runtime.ts"
                base = {"op": "propose", "root": temporary, "task": "test", "history": "", "code": "x" * 18000,
                    "model": "scripted", "api_base": f"http://127.0.0.1:{server.server_port}",
                    "max_tokens": 500, "remaining_model_calls": 2, "max_turns": 1, "context_window_tokens": 10000,
                    "json_response": True}
                for code in [base["code"], "current"]:
                    process = subprocess.run(["node", "--experimental-transform-types", str(runtime)],
                        input=json.dumps({**base, "code": code}), text=True, capture_output=True, timeout=20)
                    self.assertEqual(process.returncode, 0, process.stderr)
                self.assertEqual(len(requests), 3)
                self.assertNotIn("response_format", requests[0])
                self.assertEqual(requests[0]["model"], requests[1]["model"])
                for payload in requests[1:]:
                    view = json.dumps(payload["messages"])
                    self.assertIn("Constant model failed negative input at receipt#1", view)
                    self.assertEqual(view.count("Current State & Goal"), 1)
                trace = (harness / "model-trace.jsonl").read_text(encoding="utf-8")
                self.assertIn('"mode":"semantic"', trace)
        finally:
            server.shutdown()
            server.server_close()
            thread.join()

    @unittest.skipIf(sys.platform == "win32" and not os.environ.get("FRONTIER_CHECK_WSL_DISTRO"),
        "sandboxed checks on Windows require FRONTIER_CHECK_WSL_DISTRO")
    def test_memory_counterexample_survives_context_compaction_in_next_request(self) -> None:
        requests: list[dict] = []
        replies = [
            {"changes": [
                {"op": "add", "kind": "tool", "name": "validate", "layer": "L3",
                 "body": "def validate(args):\n return {'status':'counterexample','witness':'negative input disproves monotonicity'}", "rationale": "test fixture add of validate", "use_when": "test fixture uses validate", "expectation": "test fixture expects the change to apply"},
                {"op": "add", "kind": "memory", "name": "claim", "layer": "L3", "body": "monotonicity hypothesis",
                 "verify": {"valid": {"kind": "tool_check", "tool": "validate"}}, "rationale": "test fixture add of claim", "use_when": "test fixture uses claim", "expectation": "test fixture expects the change to apply"}]},
            {"code": "candidate", "decision": "Excluded constant model because negative input failed"},
            {"code": "candidate2"},
        ]

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self) -> None:
                requests.append(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
                body = json.dumps({"choices": [{"message": {"content": json.dumps(replies[len(requests) - 1])}}]}).encode()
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
                base = {"root": temporary, "task": "test", "history": "", "code": "initial", "model": "scripted",
                    "api_base": f"http://127.0.0.1:{server.server_port}", "max_tokens": 500,
                    "remaining_model_calls": 1, "max_turns": 1}

                def invoke(op: str, **fields: object) -> dict:
                    response = subprocess.run(["node", "--experimental-transform-types", str(runtime)],
                        input=json.dumps({**base, "op": op, **fields}), text=True, capture_output=True, timeout=20)
                    self.assertEqual(response.returncode, 0, response.stderr)
                    return json.loads(response.stdout)

                invoke("evolve", feedback={})
                invoke("propose", code="x" * 30000)
                invoke("settle", feedback={"valid": True, "score": 1},
                    pass_result={"pass": 1, "executed": 1, "failures": 0, "new_states": 1,
                        "no_progress": False, "completed": False, "surprises": 0, "facts": ["score=1"]})
                state_path = Path(temporary) / "harness/runtime-state.json"
                state = json.loads(state_path.read_text(encoding="utf-8"))
                state["histories"]["propose"].insert(0, {"role": "user", "content": "old experiment " * 4000,
                    "cycle_id": "candidate-0"})
                state_path.write_text(json.dumps(state), encoding="utf-8")
                invoke("propose", context_window_tokens=9000)
                view = json.dumps(requests[-1]["messages"])
                self.assertIn("contradicted", view)
                self.assertIn("negative input disproves monotonicity", view)
                self.assertIn("Excluded constant model because negative input failed", view)
                trace = (Path(temporary) / "harness/model-trace.jsonl").read_text(encoding="utf-8")
                self.assertIn('"kind":"compaction"', trace)
                self.assertIn('"mode":"structured"', trace)
        finally:
            server.shutdown()
            server.server_close()
            thread.join()

    def test_event_review_schedule_preserves_settlement_and_agent_override(self) -> None:
        import importlib
        from unittest.mock import patch

        base = types.ModuleType("frontier_eval.algorithms.base")
        base.Algorithm = type("Algorithm", (), {})
        task_base = types.ModuleType("frontier_eval.tasks.base")
        task_base.Task = type("Task", (), {})
        with patch.dict(sys.modules, {"frontier_eval.algorithms.base": base, "frontier_eval.tasks.base": task_base}):
            algorithm = importlib.import_module("integrations.frontier_engineering.algorithm")
        for schedule, policy, decisions, expected in [
            ("events", None, [False, False, True, False, True, False], [2, 4]),
            ("in_task", None, [False] * 6, []),
            ("in_task", {"everyNUnits": 1}, [True, True, True, True, True, False], [0, 1, 2, 3, 4]),
            ("periodic", None, [True, True, True, True, True, False], [0, 1, 2, 3, 4]),
            ("events", {"everyNUnits": 1}, [True, True, True, True, True, False], [0, 1, 2, 3, 4]),
            ("events", {"everyNUnits": 0}, [False] * 6, []),
            ("in_task", None, [False, False, True, False, False, False], [2]),
        ]:
            with self.subTest(schedule=schedule, policy=policy), tempfile.TemporaryDirectory() as temporary:
                root = Path(temporary)
                initial = root / "baseline.py"
                initial.write_text("0")
                runner = algorithm.CognitiveHarnessAlgorithm.__new__(algorithm.CognitiveHarnessAlgorithm)
                runner.repo_root = root
                runner.cfg = AttrDict(run=AttrDict(output_dir=str(root / "run")),
                    algorithm=legacy_algorithm(iterations=5, max_model_calls=20, evolution_schedule=schedule),
                    llm=AttrDict(api_key="scripted", model="scripted", api_base="http://unused", max_tokens=100))
                calls = []
                proposals = 0

                def runtime(payload, _env):
                    nonlocal proposals
                    calls.append(dict(payload))
                    if payload["op"] == "settle":
                        index = payload["feedback"]["iteration"]
                        return {"domain_policy": {"evolution": policy}, "review_schedule": {
                            "scheduled": decisions[index], "due": decisions[index], "source": "scripted_core",
                            "matched_events": ["invalid"] if index == 2 else ["no_progress"] if index == 4 else []}}
                    if payload["op"] == "refresh_policy":
                        return {"domain_policy": {"controls": {"editMode": "rewrite"}}}
                    attempt = root / "run/harness/runtime-attempt.json"
                    attempt.parent.mkdir(parents=True, exist_ok=True)
                    attempt.write_text(json.dumps({"model_calls": 1, "usage": []}))
                    if payload["op"] == "evolve":
                        return {}
                    proposals += 1
                    return {"code": str(proposals), "decision": "excluded alternative witness",
                        "receipts": [{"action": {"code": "DUPLICATE_SCRIPT" * 1000}}]}

                # Baseline 0; improvement 1; invalid 2; two stalled attempts 3/4;
                # improvement 5 is final and must settle without another review.
                def evaluate(path):
                    number = int(path.read_text())
                    return {"valid": int(number != 2), "combined_score": [0, 1, 0, 1, 1, 2][number]}

                task = types.SimpleNamespace(NAME="scripted", initial_program_path=lambda: initial, evaluate_program=evaluate)
                with patch.object(runner, "_runtime", side_effect=runtime):
                    asyncio.run(runner.run(task))
                self.assertEqual([c["feedback"]["iteration"] for c in calls if c["op"] == "evolve"], expected)
                self.assertEqual([c["feedback"]["iteration"] for c in calls if c["op"] == "refresh_policy"], expected)
                for index, call in enumerate(calls):
                    if call["op"] == "refresh_policy":
                        next_proposal = next(c for c in calls[index + 1:] if c["op"] == "propose")
                        self.assertEqual(next_proposal["edit_mode"], "rewrite")
                for review in [c for c in calls if c["op"] == "evolve" and c["feedback"]["iteration"] == 2]:
                    self.assertEqual(review.get("failed_candidate_code"), "2")
                self.assertEqual([c["feedback"]["iteration"] for c in calls if c["op"] == "settle"], list(range(6)))
                second_input = [c for c in calls if c["op"] == "propose"][1]["history"]
                projected = [json.loads(line) for line in second_input.splitlines()]
                self.assertNotIn("DUPLICATE_SCRIPT", second_input)
                self.assertTrue(any(row.get("decision") == "excluded alternative witness" for row in projected))
                raw = (root / "run/history.jsonl").read_text()
                self.assertIn("DUPLICATE_SCRIPT", raw)

                if schedule == "in_task" and policy is None and not expected:
                    self.assertEqual(len([c for c in calls if c["op"] == "propose"]), 5)
                    self.assertTrue(all(c["allowed_evolution_layers"] for c in calls if c["op"] == "propose"))
                if schedule == "events" and policy is None:
                    rows = [json.loads(line) for line in (root / "run/history.jsonl").read_text().splitlines()]
                    decisions = [row for row in rows if row.get("kind") == "review_schedule"]
                    self.assertEqual([r["scheduled"] for r in decisions], [False, False, True, False, True, False])
                    self.assertEqual(decisions[2]["matched_events"], ["invalid"])
                    self.assertEqual(decisions[4]["matched_events"], ["no_progress"])
                    # Scheduling facts enter the next actual proposal input.
                    proposal_inputs = [c for c in calls if c["op"] == "propose"]
                    self.assertIn('"kind": "review_schedule"', proposal_inputs[0]["history"])

    def test_duplicate_score_variation_does_not_reset_artifact_progress(self):
        import importlib
        from unittest.mock import patch
        base=types.ModuleType("frontier_eval.algorithms.base");base.Algorithm=type("Algorithm",(),{})
        task_base=types.ModuleType("frontier_eval.tasks.base");task_base.Task=type("Task",(),{})
        with patch.dict(sys.modules,{"frontier_eval.algorithms.base":base,"frontier_eval.tasks.base":task_base}):
            algorithm=importlib.import_module("integrations.frontier_engineering.algorithm")
        with tempfile.TemporaryDirectory() as temporary:
            root=Path(temporary);initial=root/"baseline.py";initial.write_text("0")
            runner=algorithm.CognitiveHarnessAlgorithm.__new__(algorithm.CognitiveHarnessAlgorithm)
            runner.repo_root=root
            runner.cfg=AttrDict(run=AttrDict(output_dir=str(root/"run")),
                algorithm=legacy_algorithm(iterations=4,max_model_calls=10,evolution_schedule="events"),
                llm=AttrDict(api_key="scripted",model="scripted",api_base="http://unused",max_tokens=100))
            calls=[];evaluations=[]
            def runtime(payload,_env):
                calls.append(dict(payload))
                if payload["op"]=="settle":
                    return {"review_schedule": {"scheduled": payload["feedback"]["iteration"] == 3}}
                if payload["op"]=="precheck": self.fail("exact duplicate must bypass checker")
                attempt=root/"run/harness/runtime-attempt.json";attempt.parent.mkdir(parents=True,exist_ok=True)
                attempt.write_text(json.dumps({"model_calls":1,"usage":[]}))
                if payload["op"]=="evolve": return {"continue_evolution":False}
                return {"code":"1"}
            scores=iter([1,10,11,12,13])
            def evaluate(path):
                evaluations.append(path.read_bytes())
                return {"valid":1,"combined_score":next(scores)}
            task=types.SimpleNamespace(NAME="scripted",initial_program_path=lambda:initial,evaluate_program=evaluate)
            with patch.object(runner,"_runtime",side_effect=runtime): asyncio.run(runner.run(task))
            self.assertEqual(evaluations,[b"0",b"1",b"1",b"1",b"1"])
            history=[json.loads(line) for line in (root/"run/history.jsonl").read_text().splitlines()]
            candidates=[row for row in history if "score" in row]
            duplicate=candidates[2]
            self.assertTrue(duplicate["valid"])
            self.assertEqual(duplicate["duplicate_of"],"candidate_001.py")
            self.assertFalse(duplicate["improved"])
            self.assertTrue(duplicate["score_record_improved"])
            self.assertEqual(duplicate["same_artifact_scores"],{"observations":2,"min":10.0,"max":11.0})
            self.assertEqual([call["feedback"]["iteration"] for call in calls if call["op"]=="evolve"],[3])
            review=next(call for call in calls if call["op"]=="evolve")
            self.assertIn('"same_artifact_scores"',review["history"])
            result=json.loads((root/"run/result.json").read_text())
            self.assertEqual(result["evaluated_candidates"],4)
            self.assertEqual(result["best_score"],13)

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
                algorithm=legacy_algorithm(iterations=2, max_model_calls=3, evolution_arm="full"),
                llm=AttrDict(api_key="scripted", model="scripted", api_base="http://unused", max_tokens=100))
            calls: list[dict] = []
            evaluations: list[str] = []

            def runtime(payload: dict, _env: dict) -> dict:
                calls.append(dict(payload))
                if payload["op"] == "settle":
                    first = len([call for call in calls if call["op"] == "settle"]) == 1
                    return {"domain_policy": {"controls": {"parentSelection": "root", "editMode": "patch",
                        **({} if first else {"precheckTools": ["guard"]})},
                        "guards": {"preflightTools": [{"name": "guard"}]} if first else {}, "evolution": {"everyNUnits": 0}}}
                if payload["op"] == "precheck":
                    return {"error": "unsafe candidate" if payload["code"] == "2" else "", "checks": [{"name": "guard", "version": 1}], "precheck_request_id": "check-" + payload["code"]}
                if payload["op"] == "evolve":
                    self.fail("disabled evolution should not consume a model call")
                attempt = root / "run/harness/runtime-attempt.json"
                attempt.parent.mkdir(parents=True, exist_ok=True)
                attempt.write_text(json.dumps({"model_calls": 1, "usage": []}))
                return {"code": str(len([call for call in calls if call["op"] == "propose"])), "process_request_id": "proposal-fixture"}

            def evaluate(path: Path) -> dict:
                evaluations.append(path.read_text())
                return {"valid": 1, "combined_score": float(path.read_text())}

            task = types.SimpleNamespace(NAME="scripted", initial_program_path=lambda: initial, evaluate_program=evaluate)
            with patch.object(runner, "_runtime", side_effect=runtime):
                asyncio.run(runner.run(task))
            self.assertEqual(evaluations, ["0", "1"])
            self.assertEqual([call["code"] for call in calls if call["op"] == "propose"], ["0", "0"])
            self.assertEqual([call["edit_mode"] for call in calls if call["op"] == "propose"], ["patch", "patch"])
            self.assertEqual([call["code"] for call in calls if call["op"] == "precheck"], ["1", "2"])
            self.assertTrue(all(call["prime_p1"] for call in calls if call["op"] == "precheck"))
            self.assertEqual([call.get("process_request_id") for call in calls if call["op"] == "precheck"], ["proposal-fixture", "proposal-fixture"])
            self.assertEqual([call["feedback"].get("precheck_request_id") for call in calls if call["op"] == "settle"], [None, "check-1", "check-2"])
            result = json.loads((root / "run/result.json").read_text())
            self.assertEqual(result["model_calls"], 2)
            self.assertEqual(result["best_score"], 1)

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
                algorithm=legacy_algorithm(iterations=2, max_model_calls=2, evolution_arm="fixed"),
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

    def test_agent_stop_preserves_best_and_does_not_score_new_candidate(self):
        import importlib
        from unittest.mock import patch
        base = types.ModuleType("frontier_eval.algorithms.base")
        base.Algorithm = type("Algorithm", (), {})
        task_base = types.ModuleType("frontier_eval.tasks.base")
        task_base.Task = type("Task", (), {})
        with patch.dict(sys.modules, {"frontier_eval.algorithms.base": base, "frontier_eval.tasks.base": task_base}):
            algorithm = importlib.import_module("integrations.frontier_engineering.algorithm")
        for phase in ("propose", "evolve"):
            with self.subTest(phase=phase), tempfile.TemporaryDirectory() as temporary:
                root = Path(temporary)
                initial = root / "baseline.py"
                initial.write_text("1")
                runner = algorithm.CognitiveHarnessAlgorithm.__new__(algorithm.CognitiveHarnessAlgorithm)
                runner.repo_root = root
                runner.cfg = AttrDict(run=AttrDict(output_dir=str(root / "run")),
                    algorithm=legacy_algorithm(iterations=3, max_model_calls=4, evolution_arm="fixed" if phase == "propose" else "full"),
                    llm=AttrDict(api_key="scripted", model="scripted", api_base="http://unused", max_tokens=100))
                def runtime(payload, _env):
                    if payload["op"] == "settle": return {"review_schedule": {"scheduled": payload["review_available"]}}
                    attempt = root / "run/harness/runtime-attempt.json"
                    attempt.parent.mkdir(exist_ok=True)
                    attempt.write_text(json.dumps({"model_calls": 1, "usage": [{"total_tokens": 7}]}))
                    return {"stop": True, "reason": "enough evidence", "evidence": ["receipt#0"]}
                evaluations = []
                def evaluate(path):
                    evaluations.append(path)
                    return {"valid": 1, "combined_score": 1}
                task = types.SimpleNamespace(NAME="scripted", initial_program_path=lambda: initial, evaluate_program=evaluate)
                with patch.object(runner, "_runtime", side_effect=runtime): asyncio.run(runner.run(task))
                result = json.loads((root / "run/result.json").read_text())
                self.assertEqual(result["stop_reason"], "agent_stopped")
                self.assertEqual(result["stop_detail"]["reason"], "enough evidence")
                self.assertEqual(result["model_calls"], 1)
                self.assertEqual(len(evaluations), 1)
                self.assertEqual(result["best_score"], 1)

    def test_http_stop_is_validated_and_duplicate_resubmission_is_scored(self):
        import importlib
        from unittest.mock import patch
        base = types.ModuleType("frontier_eval.algorithms.base")
        base.Algorithm = type("Algorithm", (), {})
        task_base = types.ModuleType("frontier_eval.tasks.base")
        task_base.Task = type("Task", (), {})
        with patch.dict(sys.modules, {"frontier_eval.algorithms.base": base, "frontier_eval.tasks.base": task_base}):
            CognitiveHarnessAlgorithm = importlib.import_module("integrations.frontier_engineering.algorithm").CognitiveHarnessAlgorithm
        for phase in ("propose", "evolve", "policy"):
            requests = []
            policy = '// loop-policy-ts-v1\nexport function initialState(){return null;}\nexport function reduce():import("@harness/orchestration").PolicyResult{return {state:null,policy:{use:{},flow:{onSettle:"stop"}}};}'
            stop = {"stop": True, "reason": "plateau", "evidence": ["receipt#1"]}
            replies = iter(([{"stop": True, "reason": ""}, {"code": "1"}, stop] if phase == "propose" else
                [{"changes": []}, {"code": "1"}, stop] if phase == "evolve" else
                [{"changes": [{"op": "add", "kind": "orchestration", "name": "finish", "body": policy, "rationale": "test fixture add of finish", "use_when": "test fixture uses finish", "expectation": "test fixture expects the change to apply"}]}, {"code": "1"}]))
            class Handler(BaseHTTPRequestHandler):
                def do_POST(self):
                    requests.append(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
                    body = json.dumps({"choices": [{"message": {"content": json.dumps(next(replies))}}], "usage": {"total_tokens": 7}}).encode()
                    self.send_response(200)
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                def log_message(self, *_args): pass
            server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                with self.subTest(phase=phase), tempfile.TemporaryDirectory() as temporary:
                    root = Path(temporary)
                    initial = root / "baseline.py"
                    initial.write_text("1")
                    runner = CognitiveHarnessAlgorithm.__new__(CognitiveHarnessAlgorithm)
                    runner.repo_root = root
                    runner.cfg = AttrDict(run=AttrDict(output_dir=str(root / "run")),
                        algorithm=legacy_algorithm(iterations=4, max_model_calls=6, max_turns=2, evolution_arm="fixed" if phase == "propose" else "full"),
                        llm=AttrDict(api_key="scripted", model="scripted", api_base=f"http://127.0.0.1:{server.server_port}", max_tokens=1000))
                    evaluations = []
                    def evaluate(path):
                        evaluations.append(path)
                        return {"valid": 1, "combined_score": 1}
                    task = types.SimpleNamespace(NAME="scripted", initial_program_path=lambda: initial, evaluate_program=evaluate)
                    asyncio.run(runner.run(task))
                    result = json.loads((root / "run/result.json").read_text())
                    trace = root / "run/harness/model-trace.jsonl"
                    policy_errors = [json.loads(line) for line in trace.read_text().splitlines()
                        if json.loads(line).get("kind") == "orchestration_error"] if trace.exists() else []
                    self.assertEqual(result["stop_reason"], "agent_stopped", (phase, policy_errors))
                    self.assertEqual(len(evaluations), 2)
                    self.assertEqual(result["model_calls"], len(requests))
                    self.assertEqual(result["usage"]["total_tokens"], len(requests) * 7)
                    history = [json.loads(line) for line in (root / "run/history.jsonl").read_text().splitlines()]
                    duplicate = next(row for row in history if row.get("iteration") == 1 and "score" in row)
                    self.assertEqual(duplicate["duplicate_of"], "candidate_000.py")
                    self.assertTrue(any(row.get("kind") == "agent_stop" for row in history))
                    if phase == "propose":
                        self.assertIn("format feedback", requests[1]["messages"][-1]["content"])
            finally:
                server.shutdown()
                server.server_close()
                thread.join()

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
                    algorithm=legacy_algorithm(iterations=2, max_model_calls=10, evolution_arm="fixed"),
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
                algorithm=legacy_algorithm(iterations=2, max_model_calls=2, evolution_arm="fixed"),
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
            self.assertEqual(rows[1]["kind"], "protocol_failure")
            self.assertEqual(rows[1]["error"], "action_exhausted")
            self.assertEqual(rows[1]["receipts"][0]["action"]["op"], "read_component")
            result = json.loads((root / "run/result.json").read_text())
            self.assertEqual(result["evaluated_candidates"], 1)
            self.assertEqual(result["best_score"], 1)
            self.assertEqual(result["failed_model_calls"], 1)

    def test_candidate_attempt_budget_counts_failures_without_scoring_them(self) -> None:
        import importlib
        from unittest.mock import patch

        base = types.ModuleType("frontier_eval.algorithms.base")
        base.Algorithm = type("Algorithm", (), {})
        task_base = types.ModuleType("frontier_eval.tasks.base")
        task_base.Task = type("Task", (), {})
        with patch.dict(sys.modules, {"frontier_eval.algorithms.base": base, "frontier_eval.tasks.base": task_base}):
            algorithm = importlib.import_module("integrations.frontier_engineering.algorithm")
        for failure in ("model", "protocol", "none"):
            with self.subTest(failure=failure), tempfile.TemporaryDirectory() as temporary:
                root = Path(temporary)
                initial = root / "baseline.py"
                initial.write_text("0")
                runner = algorithm.CognitiveHarnessAlgorithm.__new__(algorithm.CognitiveHarnessAlgorithm)
                runner.repo_root = root
                runner.cfg = AttrDict(run=AttrDict(output_dir=str(root / "run")),
                    algorithm=legacy_algorithm(iterations=6, max_candidate_attempts=2, max_model_calls=10,
                        max_consecutive_failures=10, evolution_arm="fixed"),
                    llm=AttrDict(api_key="scripted", model="scripted", api_base="http://unused", max_tokens=100))
                proposals = []
                evaluations = []

                def runtime(payload, _env):
                    if payload["op"] == "settle":
                        return {}
                    proposals.append(payload)
                    attempt = root / "run/harness/runtime-attempt.json"
                    attempt.parent.mkdir(parents=True, exist_ok=True)
                    attempt.write_text('{"model_calls":1,"usage":[]}')
                    if failure == "model":
                        raise RuntimeError("provider unavailable")
                    if failure == "protocol":
                        return {"error": "action_exhausted"}
                    return {"code": str(len(proposals))}

                def evaluate(path):
                    evaluations.append(path)
                    return {"valid": 1, "combined_score": int(path.read_text())}

                task = types.SimpleNamespace(NAME="scripted", initial_program_path=lambda: initial, evaluate_program=evaluate)
                with patch.object(runner, "_runtime", side_effect=runtime):
                    asyncio.run(runner.run(task))
                result = json.loads((root / "run/result.json").read_text())
                self.assertEqual(len(proposals), 2)
                self.assertEqual(result["attempted_iterations"], 2)
                self.assertEqual(result["max_candidate_attempts"], 2)
                self.assertEqual(result["stop_reason"], "candidate_attempt_budget_exhausted")
                self.assertEqual(result["evaluated_candidates"], 2 if failure == "none" else 0)
                self.assertEqual(len(evaluations), 3 if failure == "none" else 1)
                self.assertEqual(result["model_calls"], 2)
                self.assertFalse(result["completed"])

        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            initial = root / "baseline.py"
            initial.write_text("0")
            runner = algorithm.CognitiveHarnessAlgorithm.__new__(algorithm.CognitiveHarnessAlgorithm)
            runner.repo_root = root
            runner.cfg = AttrDict(run=AttrDict(output_dir=str(root / "run")),
                algorithm=legacy_algorithm(iterations=6, max_candidate_attempts=0, max_model_calls=10, evolution_arm="fixed"),
                llm=AttrDict(api_key="scripted", model="scripted", api_base="http://unused", max_tokens=100))
            def unexpected_runtime(payload, _env):
                if payload["op"] == "settle":
                    return {}
                raise AssertionError(f"no provider call expected: {payload['op']}")
            task = types.SimpleNamespace(NAME="scripted", initial_program_path=lambda: initial,
                evaluate_program=lambda path: {"valid": 1, "combined_score": 0})
            with patch.object(runner, "_runtime", side_effect=unexpected_runtime):
                asyncio.run(runner.run(task))
            result = json.loads((root / "run/result.json").read_text())
            self.assertEqual(result["attempted_iterations"], 0)
            self.assertEqual(result["stop_reason"], "candidate_attempt_budget_exhausted")
            self.assertFalse(result["completed"])

    @unittest.skipIf(sys.platform == "win32" and not os.environ.get("FRONTIER_CHECK_WSL_DISTRO"),
        "sandboxed checks require WSL on Windows")
    def test_fixed_arm_preserves_python_but_cannot_publish_components(self):
        requests = []
        replies = iter([
            {"action": {"op": "python_eval", "code": "scratch_value = 6\nscratch_value + 1"}},
            {"action": {"op": "python_eval", "code": '@tool(layer="L3")\ndef identity(args):\n    return args'}},
            {"action": {"op": "reflect_component", "changes": [
                {"op": "add", "kind": "memory", "name": "note", "body": "claim", "summary": "claim", "rationale": "test fixture add of note", "use_when": "test fixture uses note", "expectation": "test fixture expects the change to apply"}]}},
            {"action": {"op": "python_eval", "code": "scratch_value + 2"}},
            {"code": "candidate"},
        ])
        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):
                requests.append(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
                body = json.dumps({"choices": [{"message": {"content": json.dumps(next(replies))}}]}).encode()
                self.send_response(200); self.send_header("Content-Length", str(len(body))); self.end_headers(); self.wfile.write(body)
            def log_message(self, *_args): pass
        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True); thread.start()
        try:
            with tempfile.TemporaryDirectory() as temporary:
                runtime = Path(__file__).resolve().parents[1] / "integrations/frontier_engineering/runtime.ts"
                response = subprocess.run(["node", "--experimental-transform-types", str(runtime)],
                    input=json.dumps({"op": "propose", "root": temporary, "task": "test", "history": "", "code": "base",
                        "python_workspace": True, "allowed_evolution_layers": [], "model": "scripted",
                        "api_base": f"http://127.0.0.1:{server.server_port}", "max_tokens": 500,
                        "max_turns": 5, "remaining_model_calls": 5}), text=True, capture_output=True, timeout=30)
                self.assertEqual(response.returncode, 0, response.stderr)
                output = json.loads(response.stdout)
                receipts = [row["receipt"] for row in output["receipts"]]
                self.assertEqual(receipts[0]["text"], "7")
                self.assertIn("evolution layer disabled", receipts[1]["error"])
                self.assertEqual(receipts[1]["published"], [])
                self.assertIn("no allowed layers", receipts[2]["error"])
                self.assertEqual(receipts[3]["text"], "8")
                self.assertEqual(output["code"], "candidate")
                evidence = [json.loads(line) for line in (Path(temporary)/"harness/process-evidence.jsonl").read_text().splitlines()]
                self.assertFalse(any(row["type"] == "publication" for row in evidence))
        finally:
            server.shutdown(); server.server_close(); thread.join()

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
                algorithm=legacy_algorithm(iterations=1, max_model_calls=3, evolution_arm="full"),
                llm=AttrDict(api_key="scripted", model="scripted", api_base="http://unused", max_tokens=256))
            receipt = {"action": {"op": "read_component", "name": "missing"},
                "receipt": {"error": "component unavailable"}}

            def runtime(payload: dict, _env: dict) -> dict:
                if payload["op"] == "settle":
                    return {"review_schedule": {"scheduled": payload["review_available"]}}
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
                    if len(requests) <= 4 else {"code": "usable candidate"})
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
                self.assertEqual(proposal["model_calls"], 5)
                self.assertEqual(len(proposal["receipts"]), 4)
                self.assertIn("Action receipt:", requests[4]["messages"][-2]["content"])
                budget_receipt = requests[4]["messages"][-2]["content"]
                self.assertIn('"model_calls_left":1', budget_receipt.replace(" ", ""))
                self.assertIn('"action_turns_left":0', budget_receipt.replace(" ", ""))
                self.assertIn("candidate", requests[4]["messages"][-1]["content"].lower())
                # Four action replies plus the existing final submission slot: after
                # action 3, both one more action and submission are still available.
                earlier = requests[3]["messages"][-1]["content"]
                self.assertIn('"action_turns_left":1', earlier.replace(" ", ""))
                self.assertIn('"submission_calls_left":1', earlier.replace(" ", ""))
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
                self.assertEqual(len(failure["receipts"]), 4)
                self.assertEqual(failure["model_calls"], 4)
                self.assertEqual(len(requests), 4)
                first_budget = requests[1]["messages"][-1]["content"]
                self.assertIn('"submission_calls_left":0', first_budget.replace(" ", ""))
        finally:
            server.shutdown()
            server.server_close()
            thread.join()

    def test_invalid_final_submission_uses_reserved_slot_within_budget(self) -> None:
        requests = []
        always_invalid = False

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):
                requests.append(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
                reply = {"submit_scratch": {"path": "candidate.py", "sha256": "PLACEHOLDER"}} if always_invalid or len(requests) == 1 else {"code": "repaired"}
                body = json.dumps({"choices": [{"message": {"content": json.dumps(reply)}}]}).encode()
                self.send_response(200)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *_args):
                pass

        with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                for budget, turns, always_invalid in ((2, 1, False), (1, 1, False), (3, 1, True), (9, 8, True)):
                    with self.subTest(budget=budget, turns=turns), tempfile.TemporaryDirectory() as temporary:
                        requests.clear()
                        runtime = Path(__file__).resolve().parents[1] / "integrations/frontier_engineering/runtime.ts"
                        response = subprocess.run(["node", "--experimental-transform-types", str(runtime)],
                            input=json.dumps({"op": "propose", "root": temporary, "task": "test", "history": "",
                                "code": "baseline", "python_workspace": True, "model": "scripted",
                                "api_base": f"http://127.0.0.1:{server.server_port}", "max_tokens": 256,
                                "max_turns": turns, "remaining_model_calls": budget}),
                            text=True, capture_output=True, timeout=20)
                        if not always_invalid and budget == 2:
                            self.assertEqual(response.returncode, 0, response.stderr)
                            self.assertEqual(json.loads(response.stdout)["code"], "repaired")
                            self.assertEqual(len(requests), 2)
                            self.assertIn("scratch sha256", requests[1]["messages"][-1]["content"])
                        else:
                            self.assertNotEqual(response.returncode, 0)
                            self.assertEqual(len(requests), min(budget, turns + (turns < 8)))
            finally:
                server.shutdown()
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
                algorithm=legacy_algorithm(iterations=1, max_model_calls=1, evolution_arm="fixed"),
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
                self.assertGreater(run.call_args.kwargs["timeout"], 300)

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
                    self.assertGreaterEqual(run.call_args.kwargs["timeout"], 300 * 6 + 30)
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
                    (legacy_algorithm(iterations=1, max_model_calls=2, evolution_arm="full"), 300000),
                    (legacy_algorithm(iterations=1, max_model_calls=2, evolution_arm="full", evolution_timeout=450), 450000),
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
                        return {"review_schedule": {"scheduled": payload["review_available"]}}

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
                self.assertIn("WorldStateSnapshot:", requests[-1]["messages"][-1]["content"])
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
                    "remaining_model_calls": 1}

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
                ambiguous = invoke("propose", code="return 2; return 2;")
                self.assertNotEqual(ambiguous.returncode, 0)
                self.assertIn("match exactly once", ambiguous.stderr)
                missing = invoke("propose", code="int main() { return 2; }")
                self.assertNotEqual(missing.returncode, 0)
                self.assertIn("match exactly once", missing.stderr)
                failure = invoke("propose", code="int main() { return 2; }")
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
                "body": "def calculate(args):\n    return args['value'] * 2", "summary": "calculate", "layer": "L1", "rationale": "test fixture add of calculate", "use_when": "test fixture uses calculate", "expectation": "test fixture expects the change to apply"}]},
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
            {"changes": [{"op": "add", "kind": "memory", "name": "hypothesis", "body": "keep interface", "summary": "test", "layer": "L2", "rationale": "test fixture add of hypothesis", "use_when": "test fixture calls hypothesis", "expectation": "test fixture expects the path to work"}]},
            {"action": {"op": "read_component", "kind": "memory", "name": "hypothesis"}},
            {"code": "candidate 1"},
            {"changes": [{"op": "add", "kind": "subagent", "name": "reviewer", "body": "Review independently", "summary": "test", "layer": "L4", "rationale": "test fixture add of reviewer", "use_when": "test fixture calls reviewer", "expectation": "test fixture expects the path to work"}]},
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
                self.assertIn("verification=unverified", requests[1]["messages"][-1]["content"])
                memory_receipt = first["receipts"][0]["receipt"]
                self.assertEqual(memory_receipt["verification"], "unverified")
                self.assertEqual(memory_receipt["status"], "active")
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
                self.assertIn("Decision facts in the review input show whether such a pattern is currently observed",
                    requests[0]["messages"][0]["content"])
                self.assertIn("Decision facts: pass=1/4; phase=EXPLOIT; no_progress_streak=0; "
                    "remaining_model_calls=10; remaining_wall_seconds=unmetered", requests[0]["messages"][-1]["content"])
                self.assertIn("Decision facts: pass=3/4; phase=REFRAME; no_progress_streak=2; "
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
                "summary": "review", "layer": "L3", "rationale": "test fixture add of review", "use_when": "test fixture uses review", "expectation": "test fixture expects the change to apply"}]},
            {"action": {"op": "read_component", "kind": "skill", "name": "review"}},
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
                self.assertEqual(proposal["used"], ["skill/review@v1", "skill/review@v1"])
                self.assertEqual(proposal["receipts"][0]["receipt"]["body"], "Review the candidate")
                self.assertEqual(proposal["receipts"][1]["receipt"], {"answer": "Review result"})
                self.assertNotIn("Review the candidate", json.dumps(requests[1]))
                self.assertIn("skill/review", json.dumps(requests[1]))
                self.assertIn("Review the candidate", json.dumps(requests[2]))
                self.assertEqual(requests[3]["messages"][0]["content"], "Review the candidate")
                self.assertNotIn("CHILD_PRIVATE_SKILL", json.dumps(requests[4]))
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
                self.assertIn("reasoning_content", requests[-1]["messages"][1])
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
                self.assertIn("reasoning_content", requests[-1]["messages"][1])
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
                "summary": "two attempts per pass", "layer": "L5", "rationale": "test fixture add of current", "use_when": "test fixture uses current", "expectation": "test fixture expects the change to apply"}]},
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
                self.assertEqual(history[-1]["components_shown"], ["orchestration/current"])
                self.assertEqual(len(model_inputs), 6)
                self.assertIn("preserve validity", model_inputs[1])
                self.assertIn("max_actions_per_pass", model_inputs[1])
        finally:
            server.shutdown()
            server.server_close()
            thread.join()

    @unittest.skipIf(sys.platform == "win32" and not os.environ.get("FRONTIER_CHECK_WSL_DISTRO"),
        "sandboxed workspace requires WSL on Windows")
    def test_workspace_driver_uses_run_scoped_worker(self) -> None:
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
            {"action": {"op": "python_eval", "code": "persisted = 11"}},
            {"changes": [{"op": "add", "kind": "orchestration", "name": "current",
                "body": '{"goal":"improve score","max_actions_per_pass":2,"no_progress_after":2}',
                "summary": "two evaluations per pass", "layer": "L5", "rationale": "test fixture add of current", "use_when": "test fixture uses current", "expectation": "test fixture expects the change to apply"}]},
            {"action": {"op": "python_eval", "code": "from pathlib import Path\nPath('/scratch/final.py').write_bytes(bytes([50,13,10]))\npersisted + 1"}},
            {"code": "1"},
            {"changes": []},
            {"submit_scratch": {"path": "final.py", "sha256": "df4e26a04a444901b95afef44e4a96cfae34690fff2ad2c66389c70079cdff2b"}},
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
                    algorithm=legacy_algorithm(iterations=2, python_workspace=True, max_model_calls=6),
                    llm=AttrDict(api_key="scripted", api_base=f"http://127.0.0.1:{server.server_port}",
                        model="scripted", max_tokens=1024))

                class Task:
                    NAME = "scripted"

                    def initial_program_path(self) -> Path:
                        return script

                    def evaluate_program(self, program_path: Path) -> dict[str, float]:
                        if program_path.name == "candidate_002.py":
                            assert program_path.read_bytes() == b"2\r\n"
                        return {"valid": 1.0, "combined_score": float(program_path.read_text(encoding="utf-8"))}

                asyncio.run(CognitiveHarnessAlgorithm(cfg, root).run(Task()))
                result = json.loads((root / "run" / "result.json").read_text(encoding="utf-8"))
                self.assertEqual(result["best_score"], 2.0)
                self.assertEqual((root / "run/candidates/candidate_002.py").read_bytes(), b"2\r\n")
                self.assertEqual(result["model_calls"], 6)
                history = [json.loads(line) for line in (root / "run" / "history.jsonl").read_text(encoding="utf-8").splitlines()]
                self.assertEqual(len([row for row in history if row.get("kind") == "harness_evolution"]), 2)
                self.assertEqual(history[-1]["components_shown"], ["orchestration/current"])
                self.assertEqual(history[-1]["submission"]["sha256"], history[-1]["sha256"])
                candidate_event = next(row for row in history if row.get("iteration") == 1 and row.get("action_receipts"))
                self.assertEqual(candidate_event["action_receipts"][0]["receipt"]["text"], "12")
                process = [json.loads(line) for line in (root / "run/harness/process-evidence.jsonl").read_text().splitlines()]
                action = next(row for row in process if row.get("request_id") == candidate_event["process_request_id"] and row.get("type") == "action")
                self.assertEqual(action["receipt"]["text"], "12")
                exposures = [row for row in process if row.get("operation") == "evolve" and row.get("type") == "exposure"]
                self.assertEqual(exposures[-1]["candidate"]["candidate"], "candidate_001.py")
                self.assertNotEqual(exposures[-1]["candidate"]["sha256"], exposures[-1]["candidate"]["parent_sha256"])
        finally:
            server.shutdown()
            server.server_close()
            thread.join()

    @unittest.skipIf(sys.platform == "win32" and not os.environ.get("FRONTIER_CHECK_WSL_DISTRO"),
        "sandboxed checks require WSL on Windows")
    def test_declared_workspace_checker_guards_submission_without_orchestration(self):
        import importlib
        from unittest.mock import patch
        base = types.ModuleType("frontier_eval.algorithms.base")
        base.Algorithm = type("Algorithm", (), {})
        task_base = types.ModuleType("frontier_eval.tasks.base")
        task_base.Task = type("Task", (), {})
        with patch.dict(sys.modules, {"frontier_eval.algorithms.base": base, "frontier_eval.tasks.base": task_base}):
            algorithm = importlib.import_module("integrations.frontier_engineering.algorithm")
        requests = []
        replies = iter([
            {"action": {"op": "python_eval", "code": 'def accepted(value):\n    return value.strip() != "1"\n@tool(layer="L3", role="checker")\ndef nonempty_result(args):\n    from pathlib import Path\n    import subprocess\n    Path("/scratch/input.txt").write_text(args["code"])\n    observed = subprocess.run(["/usr/bin/cat", "/scratch/input.txt"], capture_output=True, text=True, check=True).stdout\n    return {"ok": accepted(observed), "error": "rejected test value"}'}},
            {"code": "1"},
            {"action": {"op": "run_tool", "name": "nonempty_result", "args": {"code_ref": "scratch:input.txt"}}},
            {"action": {"op": "python_eval", "code": "nonempty_result({'code': failed_candidate_code})"}},
            {"code": "2"},
        ])
        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):
                requests.append(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
                body = json.dumps({"choices": [{"message": {"content": json.dumps(next(replies))}}]}).encode()
                self.send_response(200)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
            def log_message(self, *_args): pass
        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            with tempfile.TemporaryDirectory() as temporary:
                root = Path(temporary)
                initial = root / "baseline.py"
                initial.write_text("0")
                runner = algorithm.CognitiveHarnessAlgorithm.__new__(algorithm.CognitiveHarnessAlgorithm)
                runner.repo_root = root
                runner.cfg = AttrDict(run=AttrDict(output_dir=str(root / "run")),
                    algorithm=legacy_algorithm(iterations=2, max_model_calls=5, python_workspace=True, evolution_schedule="in_task"),
                    llm=AttrDict(api_key="scripted", model="scripted", api_base=f"http://127.0.0.1:{server.server_port}", max_tokens=2000))
                scored = []
                def evaluate(path):
                    code = path.read_text()
                    scored.append(code)
                    self.assertNotEqual(code, "1", "rejected program reached evaluator")
                    return {"valid": 1, "combined_score": float(code)}
                task = types.SimpleNamespace(NAME="scripted", initial_program_path=lambda: initial, evaluate_program=evaluate)
                asyncio.run(runner.run(task))
                self.assertEqual(scored, ["0", "2"])
                rows = [json.loads(line) for line in (root / "run/history.jsonl").read_text().splitlines()]
                rejected = next(row for row in rows if row.get("iteration") == 1 and "valid" in row)
                self.assertFalse(rejected["valid"])
                self.assertEqual(rejected["evaluation_source"], "agent_precheck")
                self.assertIsNone(rejected["score"])
                self.assertNotIn("combined_score", rejected["metrics"])
                self.assertEqual(rejected["precheck_checks"][0]["version"], 1)
                self.assertEqual(rejected["precheck_checks"][0]["ok"], False)
                self.assertEqual(rejected["precheck_checks"][0]["trigger"], "automatic")
                self.assertEqual(rejected["precheck_checks"][0]["via"], "precheck")
                self.assertTrue(any(item.get("name") == "nonempty_result" and item.get("via") == "precheck"
                    and item.get("trigger") == "automatic" and item.get("ok") is False for item in rejected["components_auto"]))
                self.assertFalse(any(item.get("name") == "nonempty_result" for item in rejected["components_used"]))
                self.assertIn("rejected test value", rejected["validation_diagnostic"])
                self.assertIn("rejected test value", json.dumps(requests[2]["messages"]))
                accepted = next(row for row in rows if row.get("iteration") == 2 and "valid" in row)
                self.assertTrue(accepted["precheck_checks"][0]["ok"])
                self.assertEqual(accepted["evaluation_source"], "evaluator")
                self.assertEqual(accepted["score"], 2)
                self.assertTrue(any(item.get("name") == "nonempty_result" and item.get("via") == "precheck"
                    and item.get("trigger") == "automatic" and item.get("ok") is True for item in accepted["components_auto"]))
                self.assertIn('"evaluation_source":"agent_precheck"', requests[2]["messages"][-1]["content"])
                self.assertGreaterEqual(accepted["precheck_checks"][0]["elapsed_ms"], 0)
                self.assertGreaterEqual(rejected["precheck_checks"][0]["elapsed_ms"], 0)
                outcomes = requests[2]["messages"][-1]["content"]
                self.assertIn('"timedChecks":1', outcomes)
                self.assertIn('"precheckElapsedMs":' + str(rejected["precheck_checks"][0]["elapsed_ms"]), outcomes)
                error_receipt = requests[3]["messages"][-1]["content"]
                self.assertIn("checker expects args.code to be a string", error_receipt)
                self.assertIn("failed_candidate_code", error_receipt)
                actions = accepted["action_receipts"]
                self.assertIn("checker expects args.code to be a string", actions[0]["receipt"]["error"])
                self.assertIn("'ok': False", actions[1]["receipt"]["text"])
                events = [json.loads(line) for line in (root / "run/harness/process-evidence.jsonl").read_text().splitlines()]
                self.assertFalse(any(event.get("type") == "bound_use" and event.get("request_id") == accepted["process_request_id"]
                    and event.get("sequence") < next(event["sequence"] for event in events
                        if event.get("type") == "action" and event.get("action", {}).get("op") == "run_tool") for event in events))
                kernel_events = [json.loads(line) for line in (root / "run/harness/events.jsonl").read_text().splitlines()]
                outcomes = [event for event in kernel_events if event["kind"] == "unit_outcome"]
                blocked = next(event for event in outcomes if event["payload"]["provenance"] == "agent_precheck")
                checker_facts = next(ref for ref in blocked["payload"]["domainFacts"]["components"] if ref["name"] == "nonempty_result")
                self.assertEqual(checker_facts["interventions"], 1)
                self.assertTrue(checker_facts["changed_action"])
                self.assertEqual(len(requests), 5)
                runtime = Path(__file__).resolve().parents[1] / "integrations/frontier_engineering/runtime.ts"
                for overrides in [{"prime_p1": False}, {"allowed_carriers": ["memory"]}, {"precheck_tools": []}]:
                    result = subprocess.run(["node", "--experimental-transform-types", str(runtime)],
                        input=json.dumps({"op": "precheck", "root": str(root / "run"), "python_workspace": True,
                            "code": "1", **overrides}), capture_output=True, text=True, timeout=20)
                    self.assertEqual(result.returncode, 0, result.stderr)
                    self.assertEqual(json.loads(result.stdout), {"error": "", "checks": []})
                # Retirement removes the automatic call point without needing a policy.
                retire = "import {LayeredComponents} from './packages/cognitive-harness/src/arc_layered_components.ts'; const c=new LayeredComponents(process.argv[1]); c.reflect('retire','tool','nonempty_result');"
                result = subprocess.run(["node", "--experimental-transform-types", "--input-type=module", "-e", retire,
                    str(root / "run/harness/components")], capture_output=True, text=True)
                self.assertEqual(result.returncode, 0, result.stderr)
                runtime = Path(__file__).resolve().parents[1] / "integrations/frontier_engineering/runtime.ts"
                result = subprocess.run(["node", "--experimental-transform-types", str(runtime)],
                    input=json.dumps({"op": "precheck", "root": str(root / "run"), "python_workspace": True, "code": "1"}),
                    capture_output=True, text=True, timeout=20)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(json.loads(result.stdout), {"error": "", "checks": []})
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
                "summary": "two evaluations per pass", "layer": "L5", "rationale": "test fixture add of current", "use_when": "test fixture uses current", "expectation": "test fixture expects the change to apply"}]},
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
                    algorithm=legacy_algorithm(iterations=2),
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
                self.assertEqual(history[-1]["components_shown"], ["orchestration/current"])
        finally:
            server.shutdown()
            server.server_close()
            thread.join()

    def test_strategy_and_loop_revisions_reach_later_candidates(self) -> None:
        replies = iter([
            {"changes": [{"op": "add", "kind": "memory", "name": "strategy",
                "body": "Test one change and preserve the public interface", "summary": "candidate strategy", "layer": "L4", "rationale": "test fixture add of strategy", "use_when": "test fixture uses strategy", "expectation": "test fixture expects the change to apply"}]},
            {"code": "candidate one"},
            {"changes": [{"op": "add", "kind": "orchestration", "name": "current",
                "body": '// workflow-ts-v1\nimport type { WorkflowCtx } from "@harness/workflow";\nexport async function solveStep(ctx: WorkflowCtx) { return ctx.submit((await ctx.step()).value); } // test a different bottleneck',
                "summary": "reframe the next pass", "layer": "L5", "rationale": "test fixture add of current", "use_when": "test fixture uses current", "expectation": "test fixture expects the change to apply"}]},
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
                self.assertEqual(first["applied"], [{"kind": "memory", "name": "strategy", "version": 1}])
                self.assertIn("Authoritative evaluator:", prompts[0])
                self.assertIn("Active workflow", prompts[0])
                invoke("propose", code="base")
                self.assertIn("Test one change", prompts[1])
                second = invoke("evolve", feedback={**feedback, "iteration": 1, "improved": False})
                self.assertEqual(second["applied"], [{"kind": "orchestration", "name": "current", "version": 1}])
                proposal = invoke("propose", code="candidate one")
                self.assertEqual(proposal["code"], "candidate two")
                self.assertIn("orchestration/current v1", prompts[-1])
                self.assertIn("reframe the next pass", prompts[-1])
                self.assertIn("Active harness:", prompts[-1])
        finally:
            server.shutdown()
            server.server_close()
            thread.join()

    def test_evolution_infers_tool_layer_when_full_arm_allows_it(self) -> None:
        replies = iter([{"changes": [{"op": "add", "kind": "tool", "name": "sample_count",
            "body": "def sample_count(args):\n    return len(args['samples'])", "summary": "Count samples", "rationale": "test fixture add of sample_count", "use_when": "test fixture uses sample_count", "expectation": "test fixture expects the change to apply"}]}])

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
                    input=json.dumps({"op": "evolve", "root": temporary, "task": "test", "history": "",
                        "model": "scripted", "api_base": f"http://127.0.0.1:{server.server_port}",
                        "max_tokens": 100, "remaining_model_calls": 1,
                        "allowed_evolution_layers": ["L1", "L2", "L3", "L4", "L5"],
                        "feedback": {"valid": True, "score": 1}}),
                    text=True, capture_output=True, timeout=20)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(json.loads(result.stdout)["applied"],
                    [{"kind": "tool", "name": "sample_count", "version": 1}])
        finally:
            server.shutdown()
            server.server_close()
            thread.join()

    def test_evolution_arm_blocks_disallowed_layer_before_publication(self) -> None:
        replies = iter([{"changes": [{"op": "add", "kind": "memory", "name": "strategy",
            "body": "try another path", "summary": "strategy", "layer": "L4", "rationale": "test fixture add of strategy", "use_when": "test fixture uses strategy", "expectation": "test fixture expects the change to apply"}]}])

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
                    input=json.dumps({"op": "evolve", "root": temporary, "task": "test", "history": "",
                        "model": "scripted", "api_base": f"http://127.0.0.1:{server.server_port}",
                        "max_tokens": 100, "remaining_model_calls": 1,
                        "allowed_evolution_layers": ["L1", "L2", "L3"],
                        "feedback": {"valid": True, "score": 1}}),
                    text=True, capture_output=True, timeout=20)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("evolution layer disabled: L4", result.stderr)
                self.assertFalse((Path(temporary) / "harness" / "components" / "memory" / "strategy").exists())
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
                sections = ["Goal:", "Review inputs:", "Output:", "Optimization targets:", "Evolution path:", "Effect review:"]
                for layers, extra, expected_layers, expected_carriers in [
                    (all_layers, {}, all_layers, {"prompt": "L3", "memory": "L2", "skill": "L3", "tool": "L1", "subagent": "L4", "orchestration": "L5"}),
                    (["L1", "L2", "L3", "L5"], {}, ["L1", "L2", "L3", "L5"],
                     {"prompt": "L3", "memory": "L2", "skill": "L3", "tool": "L1", "subagent": "L1", "orchestration": "L5"}),
                    (["L1", "L2", "L3"], {}, ["L1", "L2", "L3"],
                     {"prompt": "L3", "memory": "L2", "skill": "L3", "tool": "L1", "subagent": "L1", "orchestration": "L1"}),
                    (all_layers, {"prime_p1": False, "prime_p2": False, "prime_p3": False},
                     all_layers, {"prompt": "L3", "subagent": "L4"}),
                    (all_layers, {"allowed_carriers": ["tool", "memory"]},
                     all_layers, {"memory": "L2", "tool": "L1"}),
                ]:
                    result = subprocess.run(["node", "--experimental-transform-types", str(runtime)],
                        input=json.dumps({"op": "evolve", "root": temporary, "task": "test", "history": "",
                            "model": "scripted", "api_base": f"http://127.0.0.1:{server.server_port}",
                            "max_tokens": 100, "remaining_model_calls": 1,
                            "allowed_evolution_layers": layers, "feedback": {"valid": True, "score": 1}, **extra}),
                        text=True, capture_output=True, timeout=20)
                    self.assertEqual(result.returncode, 0, result.stderr)
                    prompt_lines = prompts[-1].splitlines()
                    self.assertEqual([line for line in prompt_lines if line in sections], sections)
                    self.assertIn("paired relative scores when available", prompts[-1])
                    self.assertIn("whether the expected action changed", prompts[-1])
                    self.assertIn("Any enabled carrier may implement any allowed layer", prompts[-1])
                    examples = [json.loads(line)["changes"][0] for line in prompt_lines
                        if line.startswith('{"changes":[{')]
                    self.assertEqual([line[:2] for line in prompt_lines if line[:2] in all_layers], expected_layers)
                    self.assertEqual([(item["kind"], item["layer"]) for item in examples], list(expected_carriers.items()))
                    for kind in expected_carriers:
                        self.assertTrue(any(line.startswith(f"{kind}: ") for line in prompt_lines))
                    if "skill" in expected_carriers:
                        self.assertIn("local strategy", prompts[-1])
                    if "subagent" in expected_carriers:
                        self.assertIn("separate context", prompts[-1])
                    self.assertIn('{"changes":[]} keeps the current harness', prompts[-1])
                    self.assertIn('"continue":true', prompts[-1])
                    self.assertNotIn("Only use", prompts[-1])
                    self.assertNotIn("Do not edit", prompts[-1])
                    if "orchestration" in expected_carriers:
                        orchestration = next(item for item in examples if item["kind"] == "orchestration")
                        self.assertEqual(orchestration["name"], "current")
                        self.assertTrue(orchestration["body"].startswith("// workflow-ts-v1"))
                        self.assertIn("solveStep(ctx: WorkflowCtx)", orchestration["body"])
        finally:
            server.shutdown()
            server.server_close()
            thread.join()

    def test_evolution_allows_cross_layer_carrier_combinations(self) -> None:
        replies = iter([
            {"changes": [
                {"op": "add", "kind": "tool", "name": "surrogate_check", "body": "def surrogate_check(args):\n    return args", "summary": "L3 tool", "layer": "L3", "rationale": "test fixture add of surrogate_check", "use_when": "test fixture uses surrogate_check", "expectation": "test fixture expects the change to apply"},
                {"op": "add", "kind": "tool", "name": "search_planner", "body": "def search_planner(args):\n    return args", "summary": "L4 tool", "layer": "L4", "rationale": "test fixture add of search_planner", "use_when": "test fixture uses search_planner", "expectation": "test fixture expects the change to apply"},
                {"op": "add", "kind": "memory", "name": "search_policy", "body": "Vary one parameter per trial.", "summary": "L4 memory", "layer": "L4", "rationale": "test fixture add of search_policy", "use_when": "test fixture uses search_policy", "expectation": "test fixture expects the change to apply"},
                {"op": "add", "kind": "prompt", "name": "meta_rhythm", "body": "Stop narrowing when score plateaus.", "summary": "L5 prompt", "layer": "L5", "rationale": "test fixture add of meta_rhythm", "use_when": "test fixture uses meta_rhythm", "expectation": "test fixture expects the change to apply"},
            ]},
            {"changes": [{"op": "add", "kind": "tool", "name": "blocked_tool", "body": "def blocked_tool(args):\n    return args", "summary": "blocked", "layer": "L1", "rationale": "test fixture add of blocked_tool", "use_when": "test fixture calls blocked_tool", "expectation": "test fixture expects the path to work"}]},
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
            with tempfile.TemporaryDirectory() as temporary:
                runtime = Path(__file__).resolve().parents[1] / "integrations" / "frontier_engineering" / "runtime.ts"
                published = subprocess.run(["node", "--experimental-transform-types", str(runtime)],
                    input=json.dumps({"op": "evolve", "root": temporary, "task": "test", "history": "",
                        "model": "scripted", "api_base": f"http://127.0.0.1:{server.server_port}",
                        "max_tokens": 100, "remaining_model_calls": 1,
                        "allowed_evolution_layers": ["L1", "L2", "L3", "L4", "L5"],
                        "feedback": {"valid": True, "score": 1}}),
                    text=True, capture_output=True, timeout=20)
                self.assertEqual(published.returncode, 0, published.stderr)
                components_dir = Path(temporary) / "harness" / "components"
                for kind, name, expected_layer in [
                    ("tool", "surrogate_check", "L3"),
                    ("tool", "search_planner", "L4"),
                    ("memory", "search_policy", "L4"),
                    ("prompt", "meta_rhythm", "L5"),
                ]:
                    data = json.loads((components_dir / kind / name / "v1.json").read_text(encoding="utf-8"))
                    self.assertEqual(data["layer"], expected_layer)

                blocked = subprocess.run(["node", "--experimental-transform-types", str(runtime)],
                    input=json.dumps({"op": "evolve", "root": temporary, "task": "test", "history": "",
                        "model": "scripted", "api_base": f"http://127.0.0.1:{server.server_port}",
                        "max_tokens": 100, "remaining_model_calls": 1,
                        "allowed_evolution_layers": ["L1", "L2", "L3", "L4", "L5"],
                        "allowed_carriers": ["memory", "skill"],
                        "feedback": {"valid": True, "score": 1}}),
                    text=True, capture_output=True, timeout=20)
                self.assertNotEqual(blocked.returncode, 0)
                self.assertIn("component carrier disabled: tool", blocked.stderr)
                self.assertFalse((components_dir / "tool" / "blocked_tool").exists())
        finally:
            server.shutdown()
            server.server_close()
            thread.join()

    def test_evolution_strategy_feedback_and_limited_child_consults(self) -> None:
        prompts: list[str] = []
        replies = iter([
            {"changes": [{"op": "add", "kind": "subagent", "name": "reviewer",
                "body": "Review hypotheses independently", "summary": "review", "layer": "L4", "rationale": "test fixture add of reviewer", "use_when": "test fixture uses reviewer", "expectation": "test fixture expects the change to apply"}]},
            {"action": {"op": "consult", "name": "reviewer", "question": "First hypothesis?"}},
            None,
            {"action": {"op": "consult", "name": "reviewer", "question": "Second hypothesis?"}},
            {"changes": []},
        ])

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self) -> None:
                request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                prompts.append(request["messages"][0]["content"])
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
                    "max_turns": 4, "remaining_model_calls": 4, "max_consults_per_evolution": 1,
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
                self.assertEqual(result["receipts"][1]["receipt"],
                    {"error": "subagent consult limit reached for this evolution review"})
                self.assertIn("separate a correctness repair", prompts[0])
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
            {"changes": [{"op": "add", "kind": "memory", "name": "strategy", "body": "Check the next candidate",
                "summary": "strategy", "layer": "L4", "rationale": "test fixture add of strategy", "use_when": "test fixture uses strategy", "expectation": "test fixture expects the change to apply"}]},
            {"code": "1"},
            {"changes": [{"op": "add", "kind": "orchestration", "name": "current",
                "body": '{"goal":"test a new path","mode":"REFRAME","max_actions_per_pass":2}',
                "summary": "change cadence", "layer": "L5", "rationale": "test fixture add of current", "use_when": "test fixture uses current", "expectation": "test fixture expects the change to apply"}]},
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
                    algorithm=legacy_algorithm(iterations=3, max_model_calls=6),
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
                self.assertEqual([row["applied"][0]["kind"] for row in changes[:2]], ["memory", "orchestration"])
                self.assertEqual(history[-1]["components_shown"], ["memory/strategy", "orchestration/current"])
                self.assertIn("Current phase: REFRAME", prompts[3])
                self.assertEqual(len(prompts), 6)
        finally:
            server.shutdown()
            server.server_close()
            thread.join()

    def test_evolution_can_publish_l4_and_l5_together(self) -> None:
        replies = iter([{"changes": [
            {"op": "add", "kind": "memory", "name": "strategy", "body": "test a smaller input",
                "summary": "strategy", "layer": "L4", "rationale": "test fixture add of strategy", "use_when": "test fixture uses strategy", "expectation": "test fixture expects the change to apply"},
            {"op": "add", "kind": "orchestration", "name": "current",
                "body": '{"goal":"test a smaller input","mode":"REFRAME"}',
                "summary": "reframe", "layer": "L5", "rationale": "test fixture add of current", "use_when": "test fixture uses current", "expectation": "test fixture expects the change to apply"}]}, {"code": "candidate"}])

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
                    [("memory", 1), ("orchestration", 1)])
                proposal = invoke("propose", code="initial")
                self.assertEqual(proposal["shown"], ["memory/strategy", "orchestration/current"])
                self.assertEqual(proposal["code"], "candidate")
        finally:
            server.shutdown()
            server.server_close()
            thread.join()

    def test_invalid_second_change_does_not_publish_first(self) -> None:
        replies = iter([{"changes": [
            {"op": "add", "kind": "memory", "name": "strategy", "body": "test a smaller input",
                "summary": "strategy", "layer": "L4", "rationale": "test fixture add of strategy", "use_when": "test fixture uses strategy", "expectation": "test fixture expects the change to apply"},
            {"op": "add", "kind": "memory", "name": "Invalid Name", "body": "bad",
                "summary": "bad", "layer": "L4", "rationale": "test fixture add of Invalid Name", "use_when": "test fixture uses Invalid Name", "expectation": "test fixture expects the change to apply"}]}])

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
        replies = iter([{"changes": [{"op": "add", "kind": "L2", "name": "strategy", "rationale": "test fixture add of strategy", "use_when": "test fixture calls strategy", "expectation": "test fixture expects the path to work"}]},
            {"changes": [{"op": "add", "kind": "memory", "name": "strategy",
                "body": "compare the next result", "summary": "retain evidence", "layer": "L2", "rationale": "test fixture add of strategy", "use_when": "test fixture uses strategy", "expectation": "test fixture expects the change to apply"}]}])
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
            {"changes": [{"op": "add", "kind": "memory", "name": "strategy", "body": "test a smaller input",
                "summary": "strategy", "layer": "L4", "rationale": "test fixture add of strategy", "use_when": "test fixture uses strategy", "expectation": "test fixture expects the change to apply"}], "continue": True},
            {"changes": [{"op": "add", "kind": "orchestration", "name": "current",
                "body": '{"goal":"test a smaller input","mode":"REFRAME"}',
                "summary": "reframe", "layer": "L5", "rationale": "test fixture add of current", "use_when": "test fixture uses current", "expectation": "test fixture expects the change to apply"}]},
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
                    algorithm=legacy_algorithm(iterations=1, max_model_calls=3),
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
                self.assertEqual([row["applied"][0]["kind"] for row in changes], ["memory", "orchestration"])
                self.assertEqual(history[-1]["components_shown"], ["memory/strategy", "orchestration/current"])
                self.assertEqual(json.loads((root / "run" / "result.json").read_text())["model_calls"], 3)
        finally:
            server.shutdown()
            server.server_close()
            thread.join()

    def test_evolution_batch_failure_preserves_previous_heads(self) -> None:
        replies = iter([{"changes": [{"op": "add", "kind": "memory", "name": "strategy",
            "body": "use evidence", "layer": "L4", "rationale": "test fixture add of strategy", "use_when": "test fixture uses strategy", "expectation": "test fixture expects the change to apply"}, {"op": "add", "kind": "orchestration",
            "name": "current", "body": "", "layer": "L5", "rationale": "test fixture add of current", "use_when": "test fixture uses current", "expectation": "test fixture expects the change to apply"}]}])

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

    def test_multiple_evolution_rounds_before_candidate(self) -> None:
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

        replies = iter([{"changes": [{"op": "add", "kind": "memory", "name": "strategy",
            "body": "test another route", "layer": "L4", "rationale": "test fixture add of strategy", "use_when": "test fixture uses strategy", "expectation": "test fixture expects the change to apply"}], "continue": True},
            {"changes": [{"op": "add", "kind": "orchestration", "name": "current",
                "body": '{"goal":"new route","mode":"REFRAME"}', "layer": "L5", "rationale": "test fixture add of current", "use_when": "test fixture uses current", "expectation": "test fixture expects the change to apply"}], "continue": True},
            {"changes": []}, {"code": "1"}])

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
                    algorithm=legacy_algorithm(iterations=1, max_model_calls=4),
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
                self.assertEqual([row["round"] for row in rows if row.get("kind") == "harness_evolution"], [1, 2, 3])
                self.assertEqual(rows[-1]["components_shown"], ["memory/strategy", "orchestration/current"])
                self.assertEqual(json.loads((root / "run" / "result.json").read_text())["model_calls"], 4)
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
                    algorithm=legacy_algorithm(iterations=1, max_model_calls=1, max_wall_seconds=40,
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

    def test_propose_receives_cooperation_and_evolution_handoff(self) -> None:
        requests: list[dict] = []
        replies = iter([
            {"finish_reason": "stop", "message": {"content": json.dumps({"code": "base_1"})}},
            {"finish_reason": "stop", "message": {"content": json.dumps({"changes": [
                {"op": "add", "kind": "tool", "name": "my_tool", "body": 'def my_tool(args):\n    return {"ok": True}', "summary": "Validate candidate fast", "layer": "L4", "rationale": "test fixture add of my_tool", "use_when": "test fixture uses my_tool", "expectation": "test fixture expects the change to apply"},
                {"op": "add", "kind": "skill", "name": "my_skill", "body": "Run checks carefully.", "summary": "Check before submit", "layer": "L3", "rationale": "test fixture add of my_skill", "use_when": "test fixture uses my_skill", "expectation": "test fixture expects the change to apply"},
            ]})}},
            {"finish_reason": "stop", "message": {"content": json.dumps({"code": "base_2"})}},
        ])

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self) -> None:
                requests.append(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
                body = json.dumps({"choices": [next(replies)], "usage": {"total_tokens": 5}}).encode()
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
                    "api_base": f"http://127.0.0.1:{server.server_port}", "max_tokens": 2048,
                    "python_workspace": True, "remaining_model_calls": 4, "max_turns": 3}

                def invoke(**payload: object) -> dict:
                    result = subprocess.run(["node", "--experimental-transform-types", str(runtime)],
                        input=json.dumps({**base, **payload}), text=True, capture_output=True, timeout=20)
                    self.assertEqual(result.returncode, 0, result.stderr)
                    return json.loads(result.stdout)

                invoke(op="propose", code="baseline", allowed_evolution_layers=[])
                self.assertNotIn("self-evolution review share one goal", requests[0]["messages"][0]["content"])

                invoke(op="evolve", feedback={"valid": True, "score": 1},
                    pass_result={"pass": 1, "max_iterations": 2, "executed": 1, "new_states": 1,
                        "failures": 0, "surprises": 0, "completed": False, "no_progress": False, "facts": ["valid"]})
                self.assertIn("Latest evolution handoff", requests[1]["messages"][0]["content"])

                invoke(op="propose", code="baseline", allowed_evolution_layers=["L1", "L2", "L3", "L4", "L5"])
                propose_system = requests[2]["messages"][0]["content"]
                propose_user = requests[2]["messages"][-1]["content"]
                self.assertIn("self-evolution review share one goal", propose_system)
                self.assertIn('role="digest" tool receives {raw,sequence,receipt?}', propose_system)
                self.assertIn("Latest evolution handoff", propose_user)
                self.assertIn("tool/my_tool@v1: Validate candidate fast", propose_user)
                self.assertIn("skill/my_skill@v1: Check before submit", propose_user)
                self.assertIn("callable as my_tool(args) in python_eval or run_tool", propose_user)
                self.assertIn("index only; read_component or run_skill on demand", propose_user)
        finally:
            server.shutdown()
            server.server_close()
            thread.join()

    @unittest.skipIf(sys.platform == "win32" and not os.environ.get("FRONTIER_CHECK_WSL_DISTRO"),
        "sandboxed workspace requires WSL on Windows")
    def test_executable_policy_inherits_workspace_checker_unless_precheck_overridden(self) -> None:
        replies = iter([
            {"finish_reason": "stop", "message": {"content": json.dumps({"action": {"op": "python_eval", "code": '@tool(layer="L4", role="checker")\ndef guard(args):\n    return {"ok": "bad" not in args["code"], "error": "rejected bad"}'}})}},
            {"finish_reason": "stop", "message": {"content": json.dumps({"code": "good"})}},
            {"finish_reason": "stop", "message": {"content": json.dumps({"changes": [{"op": "add", "kind": "orchestration", "name": "policy", "layer": "L5", "body": '// loop-policy-ts-v1\nimport type {LoopEvent,LoopView,PolicyResult} from "@harness/orchestration";\nexport function initialState(){return null;}\nexport function reduce(_event:LoopEvent,state:null,_view:LoopView):PolicyResult{return {state,policy:{use:{},flow:{onSettle:"inherit"}}};}', "rationale": "test fixture add of policy", "use_when": "test fixture uses policy", "expectation": "test fixture expects the change to apply"}]})}},
            {"finish_reason": "stop", "message": {"content": json.dumps({"changes": [{"op": "revise", "kind": "orchestration", "name": "policy", "layer": "L5", "body": '// loop-policy-ts-v1\nimport type {LoopEvent,LoopView,PolicyResult} from "@harness/orchestration";\nexport function initialState(){return null;}\nexport function reduce(_event:LoopEvent,state:null,_view:LoopView):PolicyResult{return {state,policy:{use:{},flow:{onSettle:"inherit"},controls:{precheckTools:[]}}};}', "rationale": "test fixture revise of policy", "use_when": "test fixture uses policy", "expectation": "test fixture expects the change to apply"}]})}},
        ])

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self) -> None:
                _ = self.rfile.read(int(self.headers["Content-Length"]))
                body = json.dumps({"choices": [next(replies)], "usage": {"total_tokens": 5}}).encode()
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
                base = {"root": temporary, "task": "test", "history": "", "model": "scripted",
                    "api_base": f"http://127.0.0.1:{server.server_port}", "max_tokens": 2048,
                    "python_workspace": True, "remaining_model_calls": 4, "max_turns": 3}

                def invoke(**payload: object) -> dict:
                    result = subprocess.run(["node", "--experimental-transform-types", str(runtime)],
                        input=json.dumps({**base, **payload}), text=True, capture_output=True, timeout=20)
                    self.assertEqual(result.returncode, 0, result.stderr)
                    return json.loads(result.stdout)

                invoke(op="propose", code="baseline")
                pass_one = {"pass": 1, "max_iterations": 2, "executed": 1, "new_states": 1,
                    "failures": 0, "surprises": 0, "completed": False, "no_progress": False, "facts": []}
                invoke(op="evolve", feedback={"valid": True, "score": 1}, pass_result=pass_one)
                settled = invoke(op="settle", feedback={"valid": True, "score": 1}, pass_result=pass_one)
                self.assertEqual(settled["domain_policy"]["source"], "policy")

                inherited = invoke(op="precheck", code="bad")
                self.assertEqual(inherited["error"], "rejected bad")
                self.assertEqual(inherited["checks"][0]["name"], "guard")

                pass_two = {**pass_one, "pass": 2}
                invoke(op="evolve", feedback={"valid": True, "score": 1}, pass_result=pass_two)
                invoke(op="settle", feedback={"valid": True, "score": 1}, pass_result=pass_two)
                disabled = invoke(op="precheck", code="bad")
                self.assertEqual(disabled["error"], "")
                self.assertEqual(disabled["checks"], [])
        finally:
            server.shutdown()
            server.server_close()
            thread.join()

    def test_allow_agent_stop_false_omits_stop_instruction_and_rejects_early_stop(self) -> None:
        requests: list[dict] = []
        replies = iter([
            {"finish_reason": "stop", "message": {"content": json.dumps({"stop": True, "reason": "done", "evidence": ["x"]})}},
            {"finish_reason": "stop", "message": {"content": json.dumps({"code": "candidate_1"})}},
        ])

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self) -> None:
                requests.append(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
                body = json.dumps({"choices": [next(replies)], "usage": {"total_tokens": 5}}).encode()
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
                result = subprocess.run(["node", "--experimental-transform-types", str(runtime)],
                    input=json.dumps({"op": "propose", "root": temporary, "task": "test", "history": "", "code": "base",
                        "model": "scripted", "api_base": f"http://127.0.0.1:{server.server_port}",
                        "max_tokens": 1024, "max_turns": 3, "remaining_model_calls": 3, "allow_agent_stop": False}),
                    text=True, capture_output=True, timeout=20)
                self.assertEqual(result.returncode, 0, result.stderr)
                output = json.loads(result.stdout)
                self.assertEqual(output["code"], "candidate_1")
                self.assertNotIn('You may end the whole search with {"stop":true', requests[0]["messages"][0]["content"])
                self.assertIn("early search stop is disabled for this run", requests[1]["messages"][-1]["content"])
        finally:
            server.shutdown()
            server.server_close()
            thread.join()

    def test_algorithm_defaults_use_real_run_configuration(self) -> None:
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
            initial.write_text("1", encoding="utf-8")
            runner = algorithm.CognitiveHarnessAlgorithm.__new__(algorithm.CognitiveHarnessAlgorithm)
            runner.repo_root = root
            runner.cfg = AttrDict(
                run=AttrDict(output_dir=str(root / "run")),
                algorithm=AttrDict(iterations=1),
                llm=AttrDict(api_key="scripted", model="scripted", api_base="http://unused", max_tokens=100),
            )
            seen: list[dict[str, object]] = []
            replies: list[bytes] = []

            class FakeStdin:
                def write(self, data: bytes) -> None:
                    payload = json.loads(data.decode("utf-8"))
                    seen.append(payload)
                    if payload["op"] == "precheck":
                        reply = {"error": "", "checks": []}
                    elif payload["op"] == "settle":
                        reply = {"review_schedule": {"scheduled": False}}
                    else:
                        reply = {"code": "2", "usage": [], "shown": [], "used": [], "receipts": []}
                    replies.append((json.dumps(reply) + "\n").encode("utf-8"))

                async def drain(self) -> None:
                    return None

                def close(self) -> None:
                    return None

            class FakeStdout:
                async def readline(self) -> bytes:
                    return replies.pop(0) if replies else b""

            class FakeProcess:
                def __init__(self) -> None:
                    self.stdin = FakeStdin()
                    self.stdout = FakeStdout()
                    self.returncode = 0

                async def wait(self) -> int:
                    return 0

                def kill(self) -> None:
                    return None

            async def fake_exec(*_args: object, **_kwargs: object) -> FakeProcess:
                return FakeProcess()

            eval_calls = 0

            def evaluate(_path: Path) -> dict[str, int]:
                nonlocal eval_calls
                eval_calls += 1
                return {"valid": 1, "combined_score": 2}

            task = types.SimpleNamespace(
                NAME="scripted",
                initial_program_path=lambda: initial,
                evaluate_program=evaluate,
            )
            with patch.object(asyncio, "create_subprocess_exec", side_effect=fake_exec):
                asyncio.run(runner.run(task))
            propose_payload = next(p for p in seen if p["op"] == "propose")
            self.assertTrue(propose_payload["python_workspace"])
            self.assertTrue(propose_payload["reasoning_projection"])
            self.assertEqual(propose_payload["max_turns"], 6)
            self.assertEqual(propose_payload["max_reasoning_chars"], 48000)
            self.assertTrue(propose_payload["allow_consult"])
            self.assertFalse(propose_payload["allow_agent_stop"])
            settle_payload = next(p for p in seen if p["op"] == "settle")
            self.assertEqual(settle_payload["default_evolution"]["mode"], "on_events")
            self.assertEqual(settle_payload["default_evolution"]["maxRounds"], 2)
            self.assertEqual(settle_payload["max_reasoning_chars"], 20000)
            # paired_evaluation defaults to False: 1 eval for baseline + 1 eval for candidate = 2 total (not 4).
            self.assertEqual(eval_calls, 2)

    def test_provider_vllm_context_error_calibrates_and_retries_with_null_max_tokens(self) -> None:
        requests: list[dict] = []

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self) -> None:
                request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                requests.append(request)
                max_tokens = request.get("max_tokens")
                accepted = max_tokens is not None and 76799 + max_tokens <= 102400
                body = (json.dumps({"choices": [{"message": {"content": '{"code":"candidate"}'}}],
                    "usage": {"prompt_tokens": 76799, "completion_tokens": 12}}) if accepted else
                    json.dumps({"error": {"message": "This model's maximum context length is 102400 tokens. "
                        "However, you requested 25602 output tokens and your prompt contains at least 76799 input tokens."}})).encode()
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
                    "code": "x" * 180000, "model": "scripted",
                    "api_base": f"http://127.0.0.1:{server.server_port}", "max_tokens": None,
                    "context_window_tokens": 102400, "remaining_model_calls": 2, "max_turns": 1}
                result = subprocess.run(["node", "--experimental-transform-types", str(runtime)],
                    input=json.dumps(payload), text=True, capture_output=True, timeout=20)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(json.loads(result.stdout)["code"], "candidate")
                self.assertEqual(len(requests), 2)
                self.assertNotIn("max_tokens", requests[0])
                self.assertLessEqual(requests[1]["max_tokens"], 24577)
        finally:
            server.shutdown()
            server.server_close()
            thread.join()

    def test_run_writes_revision_fingerprint_run_meta_json(self) -> None:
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
            initial.write_text("baseline", encoding="utf-8")
            runner = algorithm.CognitiveHarnessAlgorithm.__new__(algorithm.CognitiveHarnessAlgorithm)
            runner.repo_root = root
            runner.cfg = AttrDict(
                run=AttrDict(output_dir=str(root / "run")),
                algorithm=legacy_algorithm(iterations=0, evolution_arm="full"),
                llm=AttrDict(api_key="", model="scripted", max_tokens=1024, timeout=30, api_base="http://127.0.0.1:1"),
            )
            task = types.SimpleNamespace(
                NAME="scripted",
                initial_program_path=lambda: initial,
                evaluate_program=lambda _path: {"valid": 1, "combined_score": 1},
            )
            asyncio.run(runner.run(task))
            run_meta_path = root / "run" / "run_meta.json"
            self.assertTrue(run_meta_path.is_file())
            meta = json.loads(run_meta_path.read_text(encoding="utf-8"))
            for key in ("git_head", "git_branch", "git_dirty", "runtime_path", "model", "evolution_arm", "started_at"):
                self.assertIn(key, meta)
            self.assertEqual(meta["runtime_path"], str(algorithm.RUNTIME))
            self.assertEqual(meta["model"], "scripted")
            self.assertEqual(meta["evolution_arm"], "full")
            self.assertIsInstance(meta["git_head"], str)
            self.assertEqual(len(meta["git_head"]), 40)

    def test_evolve_effort_not_forced_medium_and_result_reports_unique_candidates(self) -> None:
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
            initial.write_text("0", encoding="utf-8")
            runner = algorithm.CognitiveHarnessAlgorithm.__new__(algorithm.CognitiveHarnessAlgorithm)
            runner.repo_root = root
            runner.cfg = AttrDict(
                run=AttrDict(output_dir=str(root / "run")),
                algorithm=legacy_algorithm(iterations=3, max_model_calls=10, evolution_arm="full", python_workspace=True),
                llm=AttrDict(api_key="scripted", model="scripted", api_base="http://unused", max_tokens=100),
            )
            seen_payloads: list[dict] = []
            replies: list[bytes] = []
            propose_replies = iter(["1", "1", "2"])

            def fake_runtime(payload: dict, _env: dict) -> dict:
                seen_payloads.append(dict(payload))
                if payload["op"] in {"settle", "refresh_policy"}:
                    return {"review_schedule": {"scheduled": payload.get("feedback", {}).get("iteration") == 1}}
                if payload["op"] == "precheck":
                    return {"error": "", "checks": []}
                attempt = root / "run/harness/runtime-attempt.json"
                attempt.parent.mkdir(parents=True, exist_ok=True)
                attempt.write_text(json.dumps({"model_calls": 1, "usage": []}))
                if payload["op"] == "evolve":
                    return {"applied": [], "continue_evolution": True}
                return {"code": next(propose_replies)}

            class FakeStdin:
                def write(self, data: bytes) -> None:
                    payload = json.loads(data.decode("utf-8"))
                    replies.append((json.dumps(fake_runtime(payload, {})) + "\n").encode("utf-8"))

                async def drain(self) -> None:
                    return None

                def close(self) -> None:
                    return None

            class FakeStdout:
                async def readline(self) -> bytes:
                    return replies.pop(0) if replies else b""

            class FakeProcess:
                def __init__(self) -> None:
                    self.stdin = FakeStdin()
                    self.stdout = FakeStdout()
                    self.returncode = 0

                async def wait(self) -> int:
                    return 0

                def kill(self) -> None:
                    return None

            async def fake_exec(*_args: object, **_kwargs: object) -> FakeProcess:
                return FakeProcess()

            task = types.SimpleNamespace(
                NAME="scripted",
                initial_program_path=lambda: initial,
                evaluate_program=lambda path: {"valid": 1, "combined_score": float(path.read_text())},
            )
            with patch.object(asyncio, "create_subprocess_exec", side_effect=fake_exec):
                asyncio.run(runner.run(task))

            propose_calls = [p for p in seen_payloads if p["op"] == "propose"]
            evolve_calls = [p for p in seen_payloads if p["op"] == "evolve"]
            self.assertEqual(len(propose_calls), 3)
            self.assertTrue(len(evolve_calls) >= 1)
            self.assertIsNone(evolve_calls[0]["reasoning_effort"])
            self.assertIn("evaluated_artifact_hashes", propose_calls[0])
            self.assertEqual(len(propose_calls[1]["evaluated_artifact_hashes"]), 2)
            result = json.loads((root / "run" / "result.json").read_text(encoding="utf-8"))
            self.assertEqual(result["evaluated_candidates"], 3)
            self.assertEqual(result["unique_evaluated_candidates"], 2)
            self.assertEqual(result["duplicate_evaluated_candidates"], 1)

    def test_duplicate_plateau_circuit_breaker_stops_after_consecutive_duplicates(self) -> None:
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
            initial.write_text("0", encoding="utf-8")
            runner = algorithm.CognitiveHarnessAlgorithm.__new__(algorithm.CognitiveHarnessAlgorithm)
            runner.repo_root = root
            runner.cfg = AttrDict(
                run=AttrDict(output_dir=str(root / "run")),
                algorithm=legacy_algorithm(iterations=10, max_model_calls=20, evolution_arm="fixed", python_workspace=True),
                llm=AttrDict(api_key="scripted", model="scripted", api_base="http://unused", max_tokens=100),
            )
            replies: list[bytes] = []

            def fake_runtime(payload: dict, _env: dict) -> dict:
                if payload["op"] in {"settle", "refresh_policy"}:
                    return {"review_schedule": {"scheduled": False}}
                if payload["op"] == "precheck":
                    return {"error": "", "checks": []}
                attempt = root / "run/harness/runtime-attempt.json"
                attempt.parent.mkdir(parents=True, exist_ok=True)
                attempt.write_text(json.dumps({"model_calls": 1, "usage": []}))
                return {"code": "0"}

            class FakeStdin:
                def write(self, data: bytes) -> None:
                    payload = json.loads(data.decode("utf-8"))
                    replies.append((json.dumps(fake_runtime(payload, {})) + "\n").encode("utf-8"))

                async def drain(self) -> None:
                    return None

                def close(self) -> None:
                    return None

            class FakeStdout:
                async def readline(self) -> bytes:
                    return replies.pop(0) if replies else b""

            class FakeProcess:
                def __init__(self) -> None:
                    self.stdin = FakeStdin()
                    self.stdout = FakeStdout()
                    self.returncode = 0

                async def wait(self) -> int:
                    return 0

                def kill(self) -> None:
                    return None

            async def fake_exec(*_args: object, **_kwargs: object) -> FakeProcess:
                return FakeProcess()

            task = types.SimpleNamespace(
                NAME="scripted",
                initial_program_path=lambda: initial,
                evaluate_program=lambda path: {"valid": 1, "combined_score": float(path.read_text())},
            )
            with patch.object(asyncio, "create_subprocess_exec", side_effect=fake_exec):
                asyncio.run(runner.run(task))

            result = json.loads((root / "run" / "result.json").read_text(encoding="utf-8"))
            self.assertEqual(result["stop_reason"], "duplicate_plateau_circuit_breaker")
            self.assertEqual(result["evaluated_candidates"], 3)
            self.assertEqual(result["duplicate_evaluated_candidates"], 3)
            self.assertEqual(result["unique_evaluated_candidates"], 0)
            self.assertEqual(result["stop_detail"]["consecutive_duplicates"], 3)


if __name__ == "__main__":
    unittest.main()
