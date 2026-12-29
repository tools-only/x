import threading
from concurrent.futures import ThreadPoolExecutor

from test_frontier_pi_infra import _SequenceUpstream, _post, eval_state


def test_stage4_upstream_attempt_cap_includes_concurrent_retries():
    with _SequenceUpstream([502, 502, 200]) as upstream:
        with eval_state.StreamingBudgetProxy(
            upstream.base, "k", max_model_calls=5, max_upstream_attempts=1,
            max_retries=1, retry_backoff_base=0,
        ) as proxy:
            barrier = threading.Barrier(2)

            def call(role):
                barrier.wait(timeout=5)
                return _post(proxy.port, "/v1/chat/completions", {"messages": [], "user": role})

            with ThreadPoolExecutor(max_workers=2) as executor:
                responses = list(executor.map(call, ["parent", "child"]))
            assert [status for status, _, _ in responses] == [429, 429]
            assert all(b"upstream_attempt_budget_exhausted" in body for _, body, _ in responses)
            assert upstream.calls == proxy.telemetry_summary()["upstream_attempts"] == 1
