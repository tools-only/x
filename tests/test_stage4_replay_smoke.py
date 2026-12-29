from test_frontier_cognitive_pi import run_algorithm, _tool_turn, _text_turn, _tool_names, _tool_messages, _write_candidate
import json


def test_stage4_replay_reaches_next_model_request_and_submission(tmp_path):
    submissions = []
    replay_results = []
    seen = set()

    def respond(body):
        ids = {m.get('tool_call_id') for m in _tool_messages(body)}
        seen.update(ids)
        if 'submit_candidate' not in _tool_names(body):
            return _text_turn('unexpected tool surface')
        if 'stage4-first-submit' not in submissions:
            if 'stage4-first-write' not in seen:
                return _tool_turn('stage4-first-write', 'bash', {'command': _write_candidate('1')})
            submissions.append('stage4-first-submit')
            return _tool_turn('stage4-first-submit', 'submit_candidate', {'decision': 'seed score'})
        if 'stage4-replay' not in ids:
            return _tool_turn('stage4-replay', 'replay_history', {'source': 'receipts', 'predicate': 'r => r.score >= 1'})
        message = next(m for m in _tool_messages(body) if m.get('tool_call_id') == 'stage4-replay')
        content = message['content']
        if isinstance(content, list):
            content = next(part['text'] for part in content if part['type'] == 'text')
        report, _ = json.JSONDecoder().raw_decode(content.lstrip())
        if report.get('counterexamples') != 1:
            return _text_turn('missing replay counterexample')
        replay_results.append(report)
        if 'stage4-next-write' not in ids:
            return _tool_turn('stage4-next-write', 'bash', {'command': _write_candidate('42')})
        submissions.append('stage4-next-submit')
        return _tool_turn('stage4-next-submit', 'submit_candidate', {'decision': f"replay receipt {report['counterexample_refs'][0]}"})

    run = run_algorithm(tmp_path, evolution_arm='pure_meta', iterations=2, responder=respond,
                        extra_algorithm={'historical_trace_replay': True, 'best_confirmation_evaluations': 1})
    assert replay_results, ([m for b in run['sse'].requests for m in _tool_messages(b)])
    assert submissions == ['stage4-first-submit', 'stage4-next-submit']
    assert any('return 42' in path.read_text(encoding='utf-8') for path in run['task'].evaluations)
