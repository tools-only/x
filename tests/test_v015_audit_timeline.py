import json
from tools.v015_audit import audit


def test_timeline_preserves_exact_boundaries_and_no_semantic_inference(tmp_path):
    (tmp_path / 'manifest.json').write_text(json.dumps({'batch_id': 'diagnostic'}))
    state = tmp_path / 'runs/U/harness_pi'
    state.mkdir(parents=True)
    sources = {
        'public-events.jsonl': [
            {'type': 'input', 'sequence': 1},
            {'type': 'receipt', 'sequence': 2},
            {'type': 'input', 'sequence': 3},
        ],
        'process-evidence.jsonl': [
            {'type': 'workflow_tool_call', 'sequence': 1, 'input_sequence': 1,
             'component': 'method', 'version': 1, 'hash': 'old',
             'workflow_call': 1, 'op_index': 1, 'phase': 'start'},
            {'type': 'workflow_feedback_review', 'sequence': 2,
             'input_sequence': 1, 'version': 1, 'review_state': 'delivered'},
            {'type': 'workflow_tool_call', 'sequence': 3, 'input_sequence': 3,
             'component': 'method', 'version': 2, 'hash': 'new',
             'workflow_call': 1, 'op_index': 1, 'phase': 'complete', 'ok': True},
            {'type': 'tool', 'summary': 'successfully revised and used V2'},
        ],
        'task-requests.jsonl': [
            {'input_sequence': 1, 'request_sequence': 1, 'request': {'opaque': 'not copied'}},
            {'input_sequence': 3, 'request_sequence': 2},
        ],
        'adapt-requests.jsonl': [{'boundary_sequence': 2, 'round': 1, 'request': {'opaque': 'not copied'}}],
    }
    for name, rows in sources.items():
        (state / name).write_text(chr(10).join(map(json.dumps, rows)))
    output = tmp_path / 'audit'
    opportunities = audit(tmp_path / 'manifest.json', output)
    timeline = [json.loads(row) for row in (output / 'lifecycle-timeline.jsonl').read_text().splitlines()]
    assert len(opportunities) == len(timeline) == 2
    assert all(set(row['verdict'].values()) == {'unknown'} for row in opportunities)
    first, second = [row['events'] for row in timeline]
    assert any(row.get('event_type') == 'workflow_feedback_review' for row in first)
    assert {row['version'] for row in first if 'version' in row} == {1}
    assert {row['version'] for row in second if 'version' in row} == {2}
    assert any(row['event_type'] == 'adapt_request' and row['line'] == 1 for row in first)
    assert not any(row.get('line') == 4 and row['source'] == 'process-evidence.jsonl' for row in first + second)
    assert all(row['semantic_verdict'] == 'unknown' for row in timeline)
    assert 'not copied' not in (output / 'lifecycle-timeline.jsonl').read_text()


def test_planned_unstarted_runs_remain_in_summary(tmp_path):
    import csv
    (tmp_path/'manifest.json').write_text(json.dumps({'batch_id':'unstarted','order':['U1','U2','U3']}))
    output=tmp_path/'audit'
    assert audit(tmp_path/'manifest.json',output)==[]
    with (output/'pairs.csv').open() as stream:
        rows=list(csv.DictReader(stream))
    assert [row['run'] for row in rows]==['U1','U2','U3']
    assert all(row['status']=='not_run' and row['calls']=='' and row['actual_billed_usd']=='' for row in rows)
