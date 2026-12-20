from concurrent.futures import ThreadPoolExecutor
import json
import threading
import pytest
from integrations.v015.budget import AmountBudgetProxy
from integrations.v015.request_correlation import request_digest,correlate_requests,CorrelatedConnection

def pricing():
    return dict(currency="USD",verified_source="fixture",complete_upper_bound_verified=True,billing_group="fixture",model_limits_source="fixture",input_usd_per_million=1,output_usd_per_million=1,cache_read_usd_per_million=1,cache_write_usd_per_million=1,context_limit=100,max_output=10)

class Response:
    status=200
    def getheaders(self): return [("X-Request-ID","public-id"),("Set-Cookie","private"),("Authorization","secret")]
    def read(self): raise AssertionError("correlation must never read response body")
class Connection:
    def getresponse(self): return Response()
    def close(self): pass

def test_concurrent_transport_indices_and_response_headers(monkeypatch):
    monkeypatch.setattr("integrations.frontier_engineering.eval_state.StreamingBudgetProxy._open_upstream",lambda *a:Connection())
    proxy=AmountBudgetProxy("http://fixture","",pricing=pricing(),cap_usd=1)
    def forward(index):
        connection=proxy._open_upstream("POST","/chat/completions",{},json.dumps({"model":"fixture","messages":[{"role":"user","content":str(index)}],"max_tokens":10}).encode())
        connection.getresponse()
    with ThreadPoolExecutor(max_workers=8) as pool: list(pool.map(forward,range(30)))
    assert sorted(r["request_index"] for r in proxy.forwarded_requests)==list(range(1,31))
    assert len({r["local_request_id"] for r in proxy.forwarded_requests})==30
    assert all(r["response_headers"]=={"x-request-id":"public-id"} for r in proxy.forwarded_requests)
    assert all(r["response_stream_completion"].startswith("unknown") for r in proxy.forwarded_requests)

def test_payload_duplicates_are_ambiguous_never_latest():
    payload={"model":"fixture","messages":[{"role":"user","content":"same"}]}
    digest=request_digest(payload)
    hooks=[{"request_sequence":1,"request":payload},{"request_sequence":2,"request":payload}]
    forwards=[{"local_request_id":"a","hook_payload_sha256":digest},{"local_request_id":"b","hook_payload_sha256":digest}]
    result=correlate_requests(hooks,forwards)
    assert all(r["status"]=="ambiguous" and r["local_request_id"] is None for r in result)
    assert correlate_requests(hooks[:1],forwards[:1])[0]["status"]=="unique"
    assert correlate_requests(hooks[:1],[])[0]["status"]=="unknown"

def test_getresponse_error_is_local_fact_only():
    class Broken:
        def getresponse(self): raise TimeoutError("private error text")
    row={}; wrapper=CorrelatedConnection(Broken(),row,threading.Lock())
    with pytest.raises(TimeoutError): wrapper.getresponse()
    assert row["response_error_type"]=="TimeoutError"
    assert "private" not in json.dumps(row)
