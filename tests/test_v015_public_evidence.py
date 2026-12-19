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
