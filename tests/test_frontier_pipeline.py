"""Real driver → Node → bwrap wiring, with a scripted HTTP model and mock scorer."""
from __future__ import annotations

import hashlib
import asyncio
import importlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import types
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from unittest.mock import patch


class Config(dict):
    __getattr__ = dict.__getitem__


@unittest.skipUnless(sys.platform == "linux", "requires the production bwrap tool executor")
class FrontierPipelineTest(unittest.TestCase):
    def test_real_driver_repairs_and_settles_checker_receipts(self):
        base = types.ModuleType("frontier_eval.algorithms.base")
        base.Algorithm = type("Algorithm", (), {})
        task_base = types.ModuleType("frontier_eval.tasks.base")
        task_base.Task = type("Task", (), {})
        with patch.dict(sys.modules, {"frontier_eval.algorithms.base": base, "frontier_eval.tasks.base": task_base}):
            algorithm = importlib.import_module("integrations.frontier_engineering.algorithm")
        requests, evaluated = [], []

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_args):
                pass

            def do_POST(self):
                requests.append(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
                response = {"edits": [{"find": "1", "replace": "4"}]} if len(requests) == 2 else {"code": "1"}
                self.send_response(200)
                self.end_headers()
                self.wfile.write(json.dumps({"choices": [{"message": {"content": json.dumps(response)}}]}).encode())

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            with tempfile.TemporaryDirectory() as temporary:
                root = Path(temporary)
                initial = root / "initial.py"
                initial.write_text("0")
                output = root / "run"
                module = Path(__file__).resolve().parents[1] / "packages/cognitive-harness/src/arc_layered_components.ts"
                policy = """// loop-policy-ts-v1
import type {LoopView,PolicyResult} from "@harness/orchestration";
export function initialState(){return null;}
export function reduce(_e:unknown,s:null,v:LoopView):PolicyResult{
 const r=v.outputs["precheck/guard"] as {status?:string}|undefined;
 return {state:s,policy:{use:{},flow:{onSettle:"inherit"},evolution:{everyNUnits:0},
 stage:{name:r?.status==="passed"?"EXPLOIT":"VERIFY",directive:"use public checks"},
 pipeline:{precheck:{tools:["guard"]}}}};
}"""
                seed = f"""import {{LayeredComponents}} from {json.dumps(module.as_uri())};
const c=new LayeredComponents({json.dumps(str(output / "harness/components"))});
c.reflect("add","tool","guard","def guard(args):\\n    return {{'ok': args['code']=='4', 'error':'increase public value'}}");
c.reflect("add","orchestration","pipeline",{json.dumps(policy)});"""
                subprocess.run(["node", "--experimental-transform-types", "--input-type=module", "-e", seed],
                               check=True, capture_output=True, text=True)
                runner = algorithm.CognitiveHarnessAlgorithm.__new__(algorithm.CognitiveHarnessAlgorithm)
                runner.repo_root = root
                runner.cfg = Config(run=Config(output_dir=str(output)),
                    algorithm=Config(iterations=1, max_model_calls=2, evolution_arm="fixed"),
                    llm=Config(api_key="scripted", model="scripted",
                        api_base=f"http://127.0.0.1:{server.server_port}", max_tokens=1024, retries=0))

                def evaluate(path):
                    evaluated.append(path.read_text())
                    return {"valid": 1, "combined_score": float(evaluated[-1]), "public_detail": 17}

                task = types.SimpleNamespace(NAME="scripted", initial_program_path=lambda: initial,
                                             evaluate_program=evaluate)
                asyncio.run(runner.run(task))
                self.assertEqual(evaluated, ["0", "4"])
                self.assertEqual(len(requests), 2)
                self.assertIn("increase public value", json.dumps(requests[1]))
                result = json.loads((output / "result.json").read_text())
                self.assertEqual(result["model_calls"], 2)
                state = json.loads((output / "harness/runtime-state.json").read_text())
                self.assertEqual(state["activeUse"]["stage"]["name"], "EXPLOIT")
                events = [json.loads(line) for line in (output / "history.jsonl").read_text().splitlines()]
                last = next(event for event in reversed(events) if "orchestration_outputs" in event)
                check = last["orchestration_outputs"]["precheck/guard"]
                self.assertEqual(check["status"], "passed")
                self.assertEqual(check["firstCheck"]["status"], "rejected")
                self.assertEqual(last["orchestration"]["next_action"]["code_hash"], hashlib.sha256(b"4").hexdigest())
                self.assertEqual(last["orchestration"]["next_action"]["proposal_code_hash"], hashlib.sha256(b"1").hexdigest())
        finally:
            server.shutdown()
            server.server_close()
            thread.join()


if __name__ == "__main__":
    unittest.main()
