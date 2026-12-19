import copy
import json
from integrations.v015.public_evidence import public_evidence


def test_synthetic_nested_rpc_and_provider_sentinels():
    value = {'type': 'message_update', 'assistantMessageEvent': {
        'type': 'thinking_delta', 'delta': 'PRIVATE_SENTINEL_DELTA',
        'partial': {'content': [{'type': 'text', 'text': 'PRIVATE_SENTINEL_PARTIAL'}]}},
        'message': {'role': 'assistant', 'content': [
            {'type': 'thinking', 'thinking': 'PRIVATE_SENTINEL_THINKING'},
            {'type': 'reasoning_summary_text', 'text': 'PRIVATE_SENTINEL_SUMMARY'},
            {'type': 'text', 'text': 'public text'},
            {'type': 'toolCall', 'name': 'fit', 'arguments': {'expression': 'x0'}}],
            'reasoning': 'PRIVATE_SENTINEL_REASONING', 'analysis': 'PRIVATE_SENTINEL_ANALYSIS',
            'thoughtSignature': 'PRIVATE_SENTINEL_SIGNATURE'},
        'headers': {'Authorization': 'PRIVATE_SENTINEL_KEY'},
        'reasoning_effort': 'high', 'usage': {'input': 10, 'output': 2},
        'transport': {'request_id': 'req-1'}}
    before = copy.deepcopy(value)
    result = public_evidence(value)
    assert value == before
    assert 'PRIVATE_SENTINEL' not in json.dumps(result)
    assert result['message']['content'] == [
        {'type': 'text', 'text': 'public text'},
        {'type': 'toolCall', 'name': 'fit', 'arguments': {'expression': 'x0'}}]
    assert result['reasoning_effort'] == 'high'
    assert result['usage'] == {'input': 10, 'output': 2}
    assert result['transport'] == {'request_id': 'req-1'}
    assert 'assistantMessageEvent' not in result


def test_root_events_channel_and_case_variants():
    for value in [
        {'type': 'thinking_end', 'text': 'PRIVATE_SENTINEL'},
        {'type': 'response.reasoning_text.delta', 'delta': 'PRIVATE_SENTINEL'},
        {'channel': 'analysis', 'text': 'PRIVATE_SENTINEL'},
    ]:
        assert public_evidence(value) is None
    value = {'messages': [{'content': [{'type': 'text', 'text': 'ok'}],
        'Reasoning_Content': 'PRIVATE_SENTINEL', 'thought_signature': 'PRIVATE_SENTINEL',
        'encryptedContent': 'PRIVATE_SENTINEL', 'API-Key': 'PRIVATE_SENTINEL',
        'Proxy-Authorization': 'PRIVATE_SENTINEL'}]}
    assert public_evidence(value) == {'messages': [{'content': [{'type': 'text', 'text': 'ok'}]}]}


def test_budget_records_only_sanitized_copy(monkeypatch):
    from integrations.v015.budget import AmountBudgetProxy
    from integrations.frontier_engineering.eval_state import StreamingBudgetProxy
    proxy = object.__new__(AmountBudgetProxy)
    proxy.pricing = {'max_output': 50}
    proxy.forwarded_requests = []
    import threading
    proxy._transport_lock = threading.Lock()
    sent = []
    monkeypatch.setattr(StreamingBudgetProxy, '_open_upstream',
        lambda self, method, path, headers, body: sent.append(json.loads(body)))
    payload = {'model': 'synthetic', 'reasoning_effort': 'low', 'messages': [
        {'role': 'assistant', 'content': 'public', 'reasoning': 'PRIVATE_SENTINEL',
         'thoughtSignature': 'PRIVATE_SENTINEL'}]}
    proxy._open_upstream('POST', '/chat/completions', {'Authorization': 'PRIVATE_SENTINEL'}, json.dumps(payload).encode())
    assert sent[0]['messages'][0]['reasoning'] == 'PRIVATE_SENTINEL'
    evidence = proxy.forwarded_requests[0]
    assert 'PRIVATE_SENTINEL' not in json.dumps(evidence)
    assert evidence['payload']['reasoning_effort'] == 'low'


def test_runner_sink_skips_private_root_without_writing_null():
    import ast
    from pathlib import Path
    # Execute the actual sink without constructing a provider session.
    source=Path(__file__).resolve().parents[1]/'integrations/v015/runner.py'
    tree=ast.parse(source.read_text(encoding='utf-8-sig'))
    sink=next(node for node in ast.walk(tree) if isinstance(node,ast.FunctionDef) and node.name=='public_event')
    records=[]
    scope={'public_evidence':public_evidence,'output':Path('/synthetic'),
           'append':lambda path,event:records.append(event)}
    exec(compile(ast.Module(body=[sink],type_ignores=[]),str(source),'exec'),scope)
    raw={'type':'thinking_delta','delta':'PRIVATE_SENTINEL'}
    before=copy.deepcopy(raw)
    scope['public_event'](raw)
    scope['public_event']({'type':'tool_execution_end','toolName':'fit','result':{'text':'ok'}})
    assert raw==before
    assert len(records)==1 and records[0].get('toolName')=='fit'
    assert all(isinstance(row,dict) for row in records)
