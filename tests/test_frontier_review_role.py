"""Check authoritative candidate budgets and the model-visible review boundary."""
import json
from pathlib import Path
import re
import subprocess
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

ROOT = Path(__file__).resolve().parents[1]
RUNTIME = ROOT / "integrations/frontier_engineering/runtime.ts"


def run_runtime(payload):
    result = subprocess.run(["node", "--experimental-transform-types", str(RUNTIME)],
                            input=json.dumps(payload), capture_output=True, text=True, timeout=35)
    if result.returncode:
        raise AssertionError(result.stderr)
    return json.loads(result.stdout)


class FrontierReviewRoleTest(unittest.TestCase):
    def test_decision_survives_publication_repair_and_templates_still_inject(self):
        requests = []
        template = "def reusable_template(value):\n    return value + 1"
        replies = []
        for replacement in (None, "Updated suggestion."):
            replies.append({"changes": [{"op": "revise", "kind": "prompt", "name": "template", "body": template}],
                            "decision": "Try one parameter change."})
            repair = {"repairs": {"1": {"op": "add", "kind": "prompt", "name": "template", "body": template}}}
            if replacement is not None:
                repair["decision"] = replacement
            replies.extend([repair, {"code": "1"}])
        responses = iter(replies)

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):
                requests.append(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
                body = json.dumps({"choices": [{"message": {"content": json.dumps(next(responses))}}]}).encode()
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
            for replacement in (None, "Updated suggestion."):
                with self.subTest(replacement=replacement), tempfile.TemporaryDirectory() as root:
                    payload = {"root": root, "task": "Compare public candidates", "code": "0", "model": "scripted",
                               "api_base": f"http://127.0.0.1:{server.server_port}", "max_tokens": 100,
                               "allowed_evolution_layers": ["L1", "L2", "L3", "L4"]}
                    evolved = run_runtime({**payload, "op": "evolve", "remaining_model_calls": 2, "max_turns": 2})
                    expected = replacement or "Try one parameter change."
                    self.assertEqual(evolved["decision"], expected)
                    proposed = run_runtime({**payload, "op": "propose", "remaining_model_calls": 1})
                    self.assertIn(f"Last review decision: {expected}", requests[-1]["messages"][-1]["content"])
                    self.assertIn(template, requests[-1]["messages"][0]["content"])
                    self.assertEqual(proposed["component_usage"][0]["uses"], ["live_injection"])
                    self.assertEqual(proposed["component_usage"][0]["changed_action"], "unknown")
        finally:
            server.shutdown()
            server.server_close()
            thread.join()

    def test_global_evaluated_budget_drives_settlement(self):
        for unit, evaluated, target, expected in (
            (1, 0, 100, "continue"),
            (4, 3, 100, "continue"),
            (120, 99, 100, "continue"),
            (121, 100, 100, "brake"),
        ):
            with self.subTest(unit=unit), tempfile.TemporaryDirectory() as root:
                output = run_runtime({"op": "settle", "root": root, "task": "Compare public candidates",
                    "feedback": {"valid": True, "improved": True},
                    "candidate_budget": {"evaluated": evaluated, "target": target},
                    "pass_result": {"pass": unit, "max_iterations": target, "executed": 1,
                                    "new_states": 1, "failures": 0, "surprises": 0,
                                    "completed": False, "no_progress": False, "facts": []}})
                settlement = output["settlement"]
                self.assertEqual(settlement["decision"]["kind"], expected)
                self.assertEqual(settlement["result"]["pass"], unit)
                self.assertEqual(settlement["candidate_budget"]["evaluated"], evaluated)
                if expected == "brake":
                    self.assertEqual(settlement["decision"]["reason"], "max_iterations")

    def test_policy_view_uses_evaluated_count_after_precheck_rejections(self):
        with tempfile.TemporaryDirectory() as root:
            output = run_runtime({"op": "test_policy", "root": root,
                "candidate_budget": {"evaluated": 99, "target": 100},
                "feedback": {"valid": True}, "pass_result": {"pass": 120, "max_iterations": 100},
                "policy_body": '''// loop-policy-ts-v1
import type {LoopEvent,LoopView,PolicyResult} from "@harness/orchestration";
export function initialState(){return null;}
export function reduce(e:LoopEvent,s:null,v:LoopView):PolicyResult {
 return {state:s,policy:{use:{},flow:{onSettle:"inherit"},stage:{name:"observed",directive:JSON.stringify({count:v.domainFacts?.candidateCount,target:v.domainFacts?.candidateTarget})}}};
}'''})
            self.assertNotIn("error", output)
            self.assertEqual(json.loads(output["effective"]["stage"]["directive"]), {"count": 99, "target": 100})

    def test_review_guidance_decision_handoff_and_legal_l5_example(self):
        requests = []
        replies = iter([
            {"changes": [], "decision": "Try one parameter change."}, {"code": "1"},
            {"changes": [], "decision": "Try one parameter change."}, {"code": "1"},
            {"changes": [
                {"op": "add", "kind": "tool", "name": "checker",
                 "body": 'def checker(args):\n    return {"ok": True}'},
                {"op": "add", "kind": "subagent", "name": "reviewer", "body": "Compare the hypotheses."},
            ]},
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
                payload = {"task": "Compare public candidates", "code": "def candidate_reference():\n    return 3",
                    "model": "scripted", "api_base": f"http://127.0.0.1:{server.server_port}", "max_tokens": 100,
                    "remaining_model_calls": 1, "candidate_budget": {"evaluated": 3, "target": 100},
                    "feedback": {"valid": True, "improved": True}, "history": "scored evidence",
                    "component_feedback": {"recent": "read receipts"},
                    "pass_result": {"pass": 4, "max_iterations": 100, "executed": 1, "new_states": 1,
                                    "failures": 0, "surprises": 0, "completed": False, "no_progress": False, "facts": []}}
                example = ""
                for layers in (["L1", "L2", "L3", "L4", "L5"], ["L1", "L2", "L3", "L4"]):
                    root = Path(temporary) / str(len(layers))
                    run_runtime({**payload, "op": "evolve", "root": str(root), "allowed_evolution_layers": layers})
                    system = requests[-1]["messages"][0]["content"]
                    user = requests[-1]["messages"][-1]["content"]
                    self.assertIn("next-candidate edits or parameter suggestions in decision", system)
                    for kind in ("tool", "memory", "prompt", "skill", "subagent"):
                        self.assertIn(f"\n{kind} ", system)
                    self.assertIn("evaluated_candidates=3/100", user)
                    self.assertIn("scored_unit_index=4", user)
                    self.assertNotIn('"max_iterations":3', user)
                    self.assertNotIn('"kind":"brake"', user)
                    self.assertLess(user.index("Candidate component feedback"), user.index("Current public candidate"))
                    self.assertIn(payload["code"], user)
                    if "L5" in layers:
                        self.assertIn("\norchestration ", system)
                        self.assertLessEqual(len(system), 4500)
                        example = re.search(r"```ts\n(// loop-policy-ts-v1.*?)\n```", system, re.S).group(1)
                    else:
                        self.assertNotIn("orchestration", system)
                        self.assertNotIn("LoopSpec", user)
                        self.assertLessEqual(len(system), 3400)
                    run_runtime({**payload, "op": "propose", "root": str(root), "allowed_evolution_layers": layers})
                    self.assertIn("Last review decision: Try one parameter change.", requests[-1]["messages"][-1]["content"])
                seeded = Path(temporary) / "example"
                run_runtime({**payload, "op": "evolve", "root": str(seeded)})
                preview = run_runtime({**payload, "op": "test_policy", "root": str(seeded),
                                       "policy_body": example, "remaining_model_calls": 3})
                self.assertNotIn("error", preview)
                policy = preview["effective"]
                self.assertEqual(policy["pipeline"]["precheck"]["tools"][0]["name"], "checker")
                self.assertEqual(policy["pipeline"]["consult"]["ref"]["name"], "reviewer")
                self.assertEqual(policy["stage"]["name"], "VERIFY")
        finally:
            server.shutdown()
            server.server_close()
            thread.join()


if __name__ == "__main__":
    unittest.main()
