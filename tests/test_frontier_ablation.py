"""Check that ablation selection changes capabilities without changing budgets."""
import asyncio
import importlib
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import types
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from unittest.mock import patch

from integrations.frontier_engineering.arms import EVOLUTION_LAYERS
from tools.run_frontier_ablation import ARMS, PRESET, build_command


class AttrDict(dict):
    __getattr__ = dict.__getitem__


class FrontierAblationTest(unittest.TestCase):
    def test_no_l5_hides_guidance_and_blocks_saved_policy_and_preview(self):
        requests = []
        replies = iter([
            {"changes": [{"op": "add", "kind": "orchestration", "name": "old_policy",
                          "body": '{"max_iterations":9}', "summary": "old policy"}]},
            {"action": {"op": "test_policy", "body": "invalid"}},
            {"action": {"op": "read_component", "kind": "orchestration", "name": "old_policy"}},
            {"action": {"op": "read_context", "name": "guide/orchestration"}},
            {"action": {"op": "read_context", "name": "guide/components"}},
            {"changes": [
                {"op": "add", "kind": "prompt", "name": "strategy", "layer": "L4", "body": "Compare public hypotheses."},
                {"op": "add", "kind": "subagent", "name": "reviewer", "body": "Assess competing explanations."},
            ]},
            {"code": "1"},
        ])

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):
                requests.append(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
                body = json.dumps({"choices": [{"message": {"content": json.dumps(next(replies))}}]}).encode()
                self.send_response(200)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *_args):
                pass

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            with tempfile.TemporaryDirectory() as temporary:
                runtime = PRESET.parent.parent / "integrations/frontier_engineering/runtime.ts"
                payload = {"root": temporary, "task": "Compare public candidates", "code": "0",
                           "model": "scripted", "api_base": f"http://127.0.0.1:{server.server_port}", "max_tokens": 100}
                def run(request):
                    result = subprocess.run(["node", "--experimental-transform-types", str(runtime)],
                        input=json.dumps({**payload, **request}), text=True, capture_output=True, timeout=25)
                    self.assertEqual(result.returncode, 0, result.stderr)
                    return json.loads(result.stdout)

                run({"op": "evolve", "remaining_model_calls": 1})
                layers = EVOLUTION_LAYERS["l1_l4"]
                denied = run({"op": "test_policy", "allowed_evolution_layers": layers})
                self.assertIn("error", denied)
                self.assertEqual(len(requests), 1)
                evolved = run({"op": "evolve", "allowed_evolution_layers": layers,
                               "remaining_model_calls": 6, "max_turns": 6,
                               "feedback": {"valid": True}, "pass_result": {"pass": 1, "executed": 1}})
                self.assertEqual([x["kind"] for x in evolved["applied"]], ["prompt", "subagent"])
                receipts = [r["receipt"] for r in evolved["receipts"]]
                self.assertIn("error", receipts[0])
                self.assertIn("error", receipts[1])
                self.assertNotIn("guide/orchestration", receipts[2]["sources"])
                self.assertIn("subagent", receipts[3]["text"])
                self.assertNotIn("orchestration", receipts[3]["text"])
                proposed = run({"op": "propose", "allowed_evolution_layers": layers,
                                "remaining_model_calls": 1, "max_turns": 1})
                self.assertNotIn("orchestration", proposed)
                self.assertIn("subagent/reviewer", proposed["shown"])
                self.assertNotIn("orchestration/old_policy", proposed["shown"])
                for request in (requests[1], requests[-1]):
                    text = "\n".join(m["content"] for m in request["messages"])
                    for forbidden in ("test_policy", "LoopSpec", "guide/orchestration", "loop-policy-ts-v1",
                                      "Pipeline receipts", "Current phase", "bound method", "old_policy"):
                        self.assertNotIn(forbidden, text)
                self.assertIn("loop-policy-ts-v1", requests[0]["messages"][0]["content"])
        finally:
            server.shutdown()
            server.server_close()
            thread.join()

    def test_shared_settings_and_cli_config_precedence(self):
        preset = json.loads(PRESET.read_text(encoding="utf-8"))
        commands = []
        for arm in ARMS:
            config = {**preset, "arm": arm}
            command = build_command(config, Path("independent") / arm)
            self.assertIn("algorithm.iterations=100", command)
            for option in ("++algorithm.max_model_calls=null", "++algorithm.max_wall_seconds=null",
                           "++algorithm.tool_timeout=null", "++llm.timeout=null"):
                self.assertIn(option, command)
            commands.append([arg for arg in command if not arg.startswith(("+algorithm.evolution_arm=", "run.output_dir="))])
        self.assertEqual(commands[0], commands[1])
        self.assertEqual(commands[1], commands[2])
        launcher = PRESET.parent.parent / "tools/run_frontier_ablation.py"
        with tempfile.TemporaryDirectory() as temporary:
            override = Path(temporary) / "config.json"
            override.write_text(json.dumps({"arm": "fixed", "iterations": 12}))
            preview = subprocess.run([sys.executable, str(launcher), "--config", str(override),
                                      "--arm", "l1_l4", "--output", str(Path(temporary) / "run")],
                                     capture_output=True, text=True, check=True)
            actual = json.loads(preview.stdout)
            self.assertEqual(actual["config"]["arm"], "l1_l4")
            self.assertEqual(actual["config"]["iterations"], 12)
            self.assertEqual(actual["allowed_evolution_layers"], ["L1", "L2", "L3", "L4"])
            self.assertFalse((Path(temporary) / "run").exists())
            override.write_text('{"max_model_call": 10}')
            invalid = subprocess.run([sys.executable, str(launcher), "--config", str(override)],
                                     capture_output=True, text=True)
            self.assertNotEqual(invalid.returncode, 0)
            self.assertIn("unknown configuration fields", invalid.stderr)

    def test_production_driver_propagates_layers_and_fixed_skips_evolution(self):
        base = types.ModuleType("frontier_eval.algorithms.base")
        base.Algorithm = type("Algorithm", (), {})
        task_base = types.ModuleType("frontier_eval.tasks.base")
        task_base.Task = type("Task", (), {})
        with patch.dict(sys.modules, {"frontier_eval.algorithms.base": base, "frontier_eval.tasks.base": task_base}):
            algorithm = importlib.import_module("integrations.frontier_engineering.algorithm")
        for arm in ARMS:
            with self.subTest(arm=arm), tempfile.TemporaryDirectory() as temporary:
                root = Path(temporary)
                initial = root / "initial.py"
                initial.write_text("0")
                runner = algorithm.CognitiveHarnessAlgorithm.__new__(algorithm.CognitiveHarnessAlgorithm)
                runner.repo_root = root
                runner.cfg = AttrDict(run=AttrDict(output_dir=str(root / "run")),
                    algorithm=AttrDict(iterations=4, evolution_arm=arm, evolution_every_n_units=3),
                    llm=AttrDict(api_key="scripted", model="scripted", api_base="http://unused", max_tokens=100))
                reviews = []
                proposals = []

                def runtime(payload, _env):
                    if payload["op"] == "settle":
                        return {}
                    attempt = root / "run/harness/runtime-attempt.json"
                    attempt.parent.mkdir(parents=True, exist_ok=True)
                    attempt.write_text('{"model_calls":1,"usage":[]}')
                    if payload["op"] == "evolve":
                        reviews.append(payload)
                        return {"loop": {}, "applied": [], "continue_evolution": False}
                    proposals.append(payload)
                    return {"code": str(len(proposals))}

                task = types.SimpleNamespace(NAME="scripted", initial_program_path=lambda: initial,
                    evaluate_program=lambda path: {"valid": 1, "combined_score": float(path.read_text())})
                with patch.object(runner, "_runtime", side_effect=runtime):
                    asyncio.run(runner.run(task))
                self.assertEqual(len(proposals), 4)
                self.assertTrue(all(p["allowed_evolution_layers"] == EVOLUTION_LAYERS[arm] for p in proposals))
                self.assertEqual([p["candidate_budget"] for p in proposals],
                                 [{"evaluated": i, "target": 4} for i in range(4)])
                self.assertEqual(len(reviews), 0 if arm == "fixed" else 1)
                if reviews:
                    self.assertEqual(reviews[0]["allowed_evolution_layers"], EVOLUTION_LAYERS[arm])
                    self.assertEqual(reviews[0]["candidate_budget"], {"evaluated": 3, "target": 4})
                result = json.loads((root / "run/result.json").read_text())
                self.assertEqual(result["evaluated_candidates"], 4)
                self.assertTrue(result["baseline_evaluated"])
                self.assertTrue(result["completed"])


if __name__ == "__main__":
    unittest.main()
