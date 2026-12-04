"""Exercise Frontier publication to candidate scoring to review through the production driver."""

from __future__ import annotations

import asyncio
import importlib
import json
import sys
import threading
import types
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from unittest.mock import patch


class Config(dict):
    __getattr__ = dict.__getitem__


def test_published_versions_reach_next_review_with_evaluator_evidence(tmp_path):
    base = types.ModuleType("frontier_eval.algorithms.base")
    base.Algorithm = type("Algorithm", (), {})
    task_base = types.ModuleType("frontier_eval.tasks.base")
    task_base.Task = type("Task", (), {})
    with patch.dict(sys.modules, {base.__name__: base, task_base.__name__: task_base}):
        algorithm = importlib.import_module("integrations.frontier_engineering.algorithm")
    initial = tmp_path / "initial.py"
    initial.write_text("0")
    output = tmp_path / "run"
    candidate_inputs = []
    proposals = 0
    reviews = []
    evaluated = []

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_args):
            pass

        def do_POST(self):
            nonlocal proposals
            payload = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            messages = payload["messages"]
            if "Maintain reusable harness components" in messages[0]["content"]:
                reviews.append((list(evaluated), messages))
                if len(reviews) == 1:
                    response = {"changes": [
                        {"op": "add", "kind": "memory", "name": "trial_note", "body": "MEMORY_WITNESS"},
                        {"op": "add", "kind": "prompt", "name": "next_trial", "body": "PROMPT_WITNESS"},
                        {"op": "add", "kind": "skill", "name": "local_method", "summary": "Inspect public evidence", "body": "Inspect public evidence before trying the next value."},
                        {"op": "add", "kind": "tool", "name": "unused", "body": "def run(args):\n    return 27"},
                    ], "continue": True}
                else:
                    response = {"changes": [{"op": "retire", "kind": "memory", "name": "trial_note"}]}
            elif proposals == 3 and not any("Action receipt:" in msg.get("content", "") for msg in messages[-2:]):
                response = {"action": {"op": "read_component", "kind": "skill", "name": "local_method"}}
            else:
                proposals += 1
                candidate_inputs.append(messages)
                response = {"code": str(proposals)}
            self.send_response(200)
            self.end_headers()
            self.wfile.write(json.dumps({"choices": [{"message": {"content": json.dumps(response)}}]}).encode())

    def evaluate(path):
        value = int(path.read_text())
        evaluated.append(value)
        return types.SimpleNamespace(metrics={"valid": int(value not in (4, 5)), "combined_score": value,
            "public_detail": value + 77}, artifacts={"error_message": "candidate rejected by public check"})

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        runner = algorithm.CognitiveHarnessAlgorithm.__new__(algorithm.CognitiveHarnessAlgorithm)
        runner.repo_root = tmp_path
        runner.cfg = Config(run=Config(output_dir=str(output)), algorithm=Config(iterations=7),
            llm=Config(api_key="scripted", model="scripted", api_base=f"http://127.0.0.1:{server.server_port}",
                max_tokens=1024, retries=0))
        task = types.SimpleNamespace(NAME="scripted", initial_program_path=lambda: initial, evaluate_program=evaluate)
        asyncio.run(runner.run(task))
    finally:
        server.shutdown()
        server.server_close()
        thread.join()

    assert evaluated == list(range(8))
    assert [values[-1] for values, _ in reviews] == [3, 4]
    rows = [json.loads(line) for line in (output / "history.jsonl").read_text().splitlines()]
    candidate = next(row for row in rows if row.get("iteration") == 4 and row.get("candidate"))
    assert set(candidate["components_used"]) == {"memory/trial_note@v1", "prompt/next_trial@v1", "skill/local_method@v1"}
    assert "tool/unused" in candidate["components_shown"]
    review = reviews[1][1][-1]["content"]
    assert all(text in review for text in ("history/4", "public_detail", "81", "tool/unused@v1",
        "memory/trial_note@v1", "prompt/next_trial@v1", "skill/local_method@v1", "unknown"))
    assert any("MEMORY_WITNESS" in message["content"] for message in candidate_inputs[3])
    assert not any("MEMORY_WITNESS" in message["content"] for message in candidate_inputs[4])
    assert any(row.get("continuation_stop") == "no_new_evidence" for row in rows)

def test_feedback_is_bounded_and_keeps_exact_use_and_public_results(tmp_path):
    from integrations.frontier_engineering.context import component_feedback
    history = tmp_path / 'history.jsonl'
    ref = {'kind': 'tool', 'name': 'measure', 'version': 2, 'hash': 'exact-hash'}
    rows = [{'iteration': i, 'candidate': f'candidate_{i}.py', 'valid': i != 3, 'score': i,
             'metrics': {'public_detail': i + 77}, 'components_shown': ['tool/measure'],
             'component_usage': [{'ref': ref, 'shown': True, 'selected': True, 'uses': [],
                                  'failures': ['execution failed'] if i == 3 else [], 'changed_action': 'unknown'}],
             'orchestration_outputs': {}, 'decision': 'x' * 20000} for i in range(1, 9)]
    history.write_text('\n'.join(map(json.dumps, rows)))
    feedback = component_feedback(history, after_iteration=2, max_chars=1800)
    assert len(json.dumps(feedback, ensure_ascii=False)) <= 1800
    assert feedback['since'] == 2
    assert feedback['history_refs'] == ['history/3', 'history/4', 'history/5', 'history/6', 'history/7', 'history/8']
    assert any(item['ref']['hash'] == 'exact-hash' and item['failures'] for row in feedback['candidates'] for item in row['components'])
    assert feedback['candidates'][-1]['metrics']['public_detail'] == 85
    assert feedback['omitted'] > 0 or any(row['other_components'] for row in feedback['candidates'])

def test_default_cadence_deduplicates_failures_and_respects_l5(tmp_path):
    base = types.ModuleType("frontier_eval.algorithms.base")
    base.Algorithm = type("Algorithm", (), {})
    task_base = types.ModuleType("frontier_eval.tasks.base")
    task_base.Task = type("Task", (), {})
    with patch.dict(sys.modules, {base.__name__: base, task_base.__name__: task_base}):
        algorithm = importlib.import_module("integrations.frontier_engineering.algorithm")
    cases = [(None, [3, 4, 7]), ({"everyNUnits": 4, "onEvents": [], "maxRounds": 1}, [4]),
             ({"everyNUnits": 0, "onEvents": ["budget_low"], "maxRounds": 1}, []),
             ({"everyNUnits": 1, "maxRounds": 0}, [])]
    cases = [(policy, expected, "invalid") for policy, expected in cases]
    cases.extend([(None, [2, 4, 7], "component_failure"), (None, [3, 6], "stagnation")])
    for case, (policy, expected, scenario) in enumerate(cases):
        root = tmp_path / str(case)
        root.mkdir()
        initial = root / "initial.py"
        initial.write_text("0")
        output = root / "run"
        reviews = []
        proposals = 0
        runner = algorithm.CognitiveHarnessAlgorithm.__new__(algorithm.CognitiveHarnessAlgorithm)
        runner.repo_root = root
        runner.cfg = Config(run=Config(output_dir=str(output)), algorithm=Config(iterations=8),
            llm=Config(api_key="scripted", model="scripted", api_base="http://unused", max_tokens=1024))

        def runtime(payload, _env):
            nonlocal proposals
            if payload["op"] == "settle":
                return {"domain_policy": {"evolution": policy}} if policy is not None else {}
            attempt = output / 'harness/runtime-attempt.json'
            attempt.parent.mkdir(parents=True, exist_ok=True)
            attempt.write_text('{"model_calls":1,"usage":[]}')
            assert payload['max_wall_ms'] is None
            assert payload['remaining_model_calls'] is None
            if payload["op"] == "evolve":
                reviews.append(payload['feedback']['iteration'])
                return {"loop": {}, "applied": [], "continue_evolution": False, "continuation_stop": "no_changes"}
            proposals += 1
            response = {"code": str(proposals)}
            if scenario == "component_failure" and proposals in (2, 3, 4):
                response["component_usage"] = [{"ref": {"kind": "tool", "name": "guard",
                    "version": 1 if proposals < 4 else 2, "hash": "v1" if proposals < 4 else "v2"},
                    "uses": [], "failures": ["execution failed"]}]
            return response

        def evaluate(path):
            value = int(path.read_text())
            return types.SimpleNamespace(metrics={"valid": int(scenario != "invalid" or value not in (4, 5)),
                "combined_score": 0 if scenario == "stagnation" else value},
                artifacts={"error_message": "same invalid diagnostic"})

        task = types.SimpleNamespace(NAME="scripted", initial_program_path=lambda: initial, evaluate_program=evaluate)
        with patch.object(runner, '_runtime', side_effect=runtime):
            asyncio.run(runner.run(task))
        assert reviews == expected
