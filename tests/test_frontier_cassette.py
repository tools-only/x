import json

import pytest

from test_frontier_pi_infra import MockUpstream, _SequenceUpstream, _post, eval_state

PATH = "/v1/chat/completions"
DEAD_UPSTREAM = "http://127.0.0.1:9"
STREAM = {"model": "m", "stream": True, "messages": [{"role": "user", "content": "line one\nline two"}]}
PLAIN = {"model": "m", "messages": [{"role": "user", "content": "plain"}]}
STATE = ("calls", "rejected", "refunded_calls", "upstream_attempts", "upstream_errors", "upstream_5xx",
         "upstream_retries", "stream_requests", "non_stream_requests", "usage", "call_latencies",
         "last_reject_reason")


@pytest.fixture(autouse=True)
def _clean_env(monkeypatch):
    for name in ("FRONTIER_CASSETTE_DIR", "FRONTIER_CASSETTE_MODE", "FRONTIER_CASSETTE_ON_DIVERGENCE"):
        monkeypatch.delenv(name, raising=False)


def _cassette(monkeypatch, directory, mode, on_divergence=None):
    monkeypatch.setenv("FRONTIER_CASSETTE_DIR", str(directory))
    monkeypatch.setenv("FRONTIER_CASSETTE_MODE", mode)
    if on_divergence:
        monkeypatch.setenv("FRONTIER_CASSETTE_ON_DIVERGENCE", on_divergence)


def _run(upstream_base, requests, **kwargs):
    with eval_state.StreamingBudgetProxy(upstream_base, "sk-secret-key", **kwargs) as proxy:
        responses = [_post(proxy.port, PATH, request)[:2] for request in requests]
    return responses, proxy


def _forbid_upstream(monkeypatch):
    def fail(*args, **kwargs):
        raise AssertionError("replay contacted the upstream")

    monkeypatch.setattr(eval_state.StreamingBudgetProxy, "_open_upstream", fail)


def _state(proxy):
    return {name: getattr(proxy, name) for name in STATE}


def test_record_then_replay_is_identical_without_upstream(tmp_path, monkeypatch):
    requests = [STREAM, PLAIN, STREAM]
    with MockUpstream() as upstream:
        _cassette(monkeypatch, tmp_path, "record")
        recorded, record_proxy = _run(upstream.base, requests)
        assert len(upstream.requests) == 3

        entries = [json.loads(file.read_text(encoding="utf-8"))
                   for file in sorted(tmp_path.glob("request_*.json"))]
        assert [entry["request_index"] for entry in entries] == [0, 1, 2]
        assert json.loads(entries[0]["request_body"]) == STREAM
        assert isinstance(entries[0]["response"], list) and isinstance(entries[1]["response"], str)
        assert "".join(entries[0]["response"]).encode() == recorded[0][1]
        assert entries[1]["status_code"] == 200 and entries[1]["usage"] == [upstream.usage]
        assert not any("sk-secret-key" in file.read_text(encoding="utf-8") for file in tmp_path.iterdir())

        _cassette(monkeypatch, tmp_path, "replay")
        _forbid_upstream(monkeypatch)
        replayed, replay_proxy = _run(upstream.base, requests)
        assert len(upstream.requests) == 3

    assert replayed == recorded
    assert _state(replay_proxy) == _state(record_proxy)
    assert replay_proxy.first_divergence is None
    assert not (tmp_path / "first_divergence.json").exists()


def test_replay_restores_retries_errors_and_budget_rejections(tmp_path, monkeypatch):
    requests = [PLAIN] * 4
    options = {"max_model_calls": 2, "max_retries": 1, "retry_backoff_base": 0.0,
               "circuit_breaker_threshold": 1, "circuit_breaker_cooldown": 0.0}
    with _SequenceUpstream([502, 502, 502, 200, 200]) as upstream:
        _cassette(monkeypatch, tmp_path, "record")
        recorded, record_proxy = _run(upstream.base, requests, **options)
    assert [status for status, _ in recorded] == [502, 200, 200, 429]

    _cassette(monkeypatch, tmp_path, "replay")
    _forbid_upstream(monkeypatch)
    replayed, replay_proxy = _run(DEAD_UPSTREAM, requests, **options)

    assert replayed == recorded
    assert _state(replay_proxy) == _state(record_proxy)
    assert replay_proxy.upstream_attempts == 5 and replay_proxy.budget_exhausted
    assert replay_proxy.circuit_open is False


def _record_three(tmp_path, monkeypatch):
    requests = [STREAM, PLAIN, STREAM]
    with MockUpstream() as upstream:
        _cassette(monkeypatch, tmp_path, "record")
        recorded, _ = _run(upstream.base, requests)
    changed = {**PLAIN, "messages": [{"role": "user", "content": "plain, now changed"}]}
    _forbid_upstream(monkeypatch)
    return recorded, [STREAM, changed, STREAM]


def test_divergence_stops_by_default_and_names_the_request(tmp_path, monkeypatch):
    recorded, modified = _record_three(tmp_path, monkeypatch)
    _cassette(monkeypatch, tmp_path, "replay")
    replayed, proxy = _run(DEAD_UPSTREAM, modified)

    assert replayed[0] == recorded[0]
    # The unchanged third request is refused too: nothing is served past the divergence.
    for status, body in replayed[1:]:
        assert status == 400
        assert json.loads(body)["error"]["message"] == "cassette_diverged_at_request_1"
    assert proxy.calls == 1

    report = json.loads((tmp_path / "first_divergence.json").read_text(encoding="utf-8"))
    assert report == proxy.first_divergence
    assert report["request_index"] == 1
    assert report["reason"] == "request_changed"
    assert report["on_divergence"] == "stop"
    assert "-body.messages[0].content: plain\n" in report["diff"]
    assert "+body.messages[0].content: plain, now changed" in report["diff"]


def test_divergence_continue_serves_recorded_and_keeps_first_report(tmp_path, monkeypatch):
    recorded, modified = _record_three(tmp_path, monkeypatch)
    modified[2] = {**STREAM, "model": "other"}
    _cassette(monkeypatch, tmp_path, "replay", "continue")
    replayed, proxy = _run(DEAD_UPSTREAM, modified)

    assert replayed == recorded
    assert proxy.first_divergence["request_index"] == 1
    assert "body.model: other" not in proxy.first_divergence["diff"]


@pytest.mark.parametrize("on_divergence", ["stop", "continue"])
def test_request_past_end_of_cassette_is_refused(tmp_path, monkeypatch, on_divergence):
    with MockUpstream() as upstream:
        _cassette(monkeypatch, tmp_path, "record")
        _run(upstream.base, [PLAIN])
    _cassette(monkeypatch, tmp_path, "replay", on_divergence)
    _forbid_upstream(monkeypatch)
    replayed, proxy = _run(DEAD_UPSTREAM, [PLAIN, PLAIN])

    assert [status for status, _ in replayed] == [200, 400]
    assert proxy.first_divergence["request_index"] == 1
    assert proxy.first_divergence["reason"] == "no_recorded_response"


def test_unset_env_leaves_the_proxy_unchanged(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    monkeypatch.setenv("FRONTIER_CASSETTE_ON_DIVERGENCE", "ignored-when-off")

    def forbidden(*args, **kwargs):
        raise AssertionError("cassette code ran with the cassette off")

    for name in ("_begin_record", "_commit_record", "_replay_entry", "_write_cassette_file"):
        monkeypatch.setattr(eval_state.StreamingBudgetProxy, name, forbidden)

    with MockUpstream() as upstream:
        responses, proxy = _run(upstream.base, [STREAM, PLAIN])
        assert len(upstream.requests) == 2
        assert upstream.requests[0] == {**STREAM, "stream_options": {"include_usage": True}}
        assert upstream.requests[1] == PLAIN

    assert [status for status, _ in responses] == [200, 200]
    assert responses[0][1].endswith(b"data: [DONE]\n\n")
    assert json.loads(responses[1][1])["choices"][0]["message"]["content"] == "hi"
    assert proxy.cassette_mode is None and proxy._cassette_capture() is None
    assert proxy.calls == 2 and proxy.usage == [upstream.usage, upstream.usage]
    assert list(tmp_path.iterdir()) == []


@pytest.mark.parametrize("env", [
    {"FRONTIER_CASSETTE_MODE": "record"},
    {"FRONTIER_CASSETTE_DIR": "cassette"},
    {"FRONTIER_CASSETTE_DIR": "cassette", "FRONTIER_CASSETTE_MODE": "reply"},
    {"FRONTIER_CASSETTE_DIR": "cassette", "FRONTIER_CASSETTE_MODE": "replay"},
])
def test_unusable_cassette_config_fails_instead_of_going_upstream(tmp_path, monkeypatch, env):
    monkeypatch.chdir(tmp_path)
    for name, value in env.items():
        monkeypatch.setenv(name, value)
    with pytest.raises(ValueError):
        eval_state.StreamingBudgetProxy(DEAD_UPSTREAM, "k")


def test_record_refuses_to_overwrite_a_cassette(tmp_path, monkeypatch):
    (tmp_path / "request_000000.json").write_text("{}", encoding="utf-8")
    _cassette(monkeypatch, tmp_path, "record")
    with pytest.raises(ValueError, match="existing cassette"):
        eval_state.StreamingBudgetProxy(DEAD_UPSTREAM, "k")
    assert (tmp_path / "request_000000.json").read_text(encoding="utf-8") == "{}"


def _clocked(wall, stamp, task="solve it"):
    status = json.dumps({"remaining_wall_s": wall, "last_official_eval_s": wall / 7})
    content = f"{task}\nremaining_wall_seconds={wall}; at {stamp}\nStatus: {status}"
    return {"model": "m", "messages": [{"role": "user", "content": content}]}


def _record_then_replay_clocked(tmp_path, monkeypatch, recorded_requests, replayed_requests):
    with MockUpstream() as upstream:
        _cassette(monkeypatch, tmp_path, "record")
        recorded, _ = _run(upstream.base, recorded_requests)
    _cassette(monkeypatch, tmp_path, "replay")
    _forbid_upstream(monkeypatch)
    replayed, proxy = _run(DEAD_UPSTREAM, replayed_requests)
    return recorded, replayed, proxy


def _ledger(directory):
    return json.loads((directory / "volatile_differences.json").read_text(encoding="utf-8"))


def test_clock_noise_is_not_a_divergence_and_is_ledgered(tmp_path, monkeypatch):
    before = _clocked(900, "2026-01-01T00:00:00Z")
    after = _clocked(873, "2026-02-03 04:05:06.789+08:00")
    recorded, replayed, proxy = _record_then_replay_clocked(tmp_path, monkeypatch, [PLAIN, before], [PLAIN, after])

    assert replayed == recorded
    assert proxy.first_divergence is None
    assert not (tmp_path / "first_divergence.json").exists()
    names = ["time_number_json", "time_number_kv", "iso_timestamp"]
    assert _ledger(tmp_path) == {"volatile_only_requests": 1, "pattern_hits": dict.fromkeys(names, 1),
                                 "requests": [{"request_index": 1, "patterns": names}]}


def test_only_remaining_wall_s_differs(tmp_path, monkeypatch):
    before, after = ({**PLAIN, "messages": [{"role": "user", "content": json.dumps({"remaining_wall_s": wall})}]}
                     for wall in (900, 873))
    recorded, replayed, proxy = _record_then_replay_clocked(tmp_path, monkeypatch, [before], [after])

    assert replayed == recorded and proxy.first_divergence is None
    assert _ledger(tmp_path)["requests"] == [{"request_index": 0, "patterns": ["time_number_json"]}]


@pytest.mark.parametrize("key, values, pattern", [
    ("host_load", ([0.52, 0.61], [3.1, None]), "host_load_array"),
    ("eval_budget_pct", (41.7, 63.2), "time_number_json"),
    ("top_eval_s", (12.5, 14.1), "time_number_json"),
    ("fast_anchor", ({"score": 1, "eval_s": 3.5}, {"score": 1, "eval_s": 4.2}), "time_number_json"),
    ("latest_budget_pct", (41.7, 63.2), "time_number_json"),
])
def test_only_host_measurement_differs(tmp_path, monkeypatch, key, values, pattern):
    before, after = ({**PLAIN, "messages": [{"role": "user", "content": "Previous: " + json.dumps({key: value})}]}
                     for value in values)
    recorded, replayed, proxy = _record_then_replay_clocked(tmp_path, monkeypatch, [before], [after])

    assert replayed == recorded and proxy.first_divergence is None
    assert _ledger(tmp_path)["requests"] == [{"request_index": 0, "patterns": [pattern]}]


def _economics(model_left, wall_left):
    content = f"unit_tool_calls_left=3; model_calls_left={model_left}; wall_left_s={wall_left}"
    return {**PLAIN, "messages": [{"role": "user", "content": content}]}


def test_only_wall_left_s_differs(tmp_path, monkeypatch):
    recorded, replayed, proxy = _record_then_replay_clocked(
        tmp_path, monkeypatch, [_economics(7, 400)], [_economics(7, 371)])

    assert replayed == recorded and proxy.first_divergence is None
    assert _ledger(tmp_path)["requests"] == [{"request_index": 0, "patterns": ["time_number_kv"]}]


def test_model_calls_left_change_is_still_a_divergence(tmp_path, monkeypatch):
    _, replayed, proxy = _record_then_replay_clocked(
        tmp_path, monkeypatch, [_economics(7, 400)], [_economics(6, 400)])

    assert replayed[0][0] == 400
    assert proxy.first_divergence["reason"] == "request_changed"


@pytest.mark.parametrize("wall", [900, 873])
def test_real_change_still_stops_with_or_without_clock_noise(tmp_path, monkeypatch, wall):
    stamp = "2026-01-01T00:00:00Z"
    _, replayed, proxy = _record_then_replay_clocked(
        tmp_path, monkeypatch, [_clocked(900, stamp)], [_clocked(wall, stamp, task="solve it differently")])

    assert replayed[0][0] == 400
    assert proxy.first_divergence["reason"] == "request_changed"
    assert proxy.first_divergence["normalized"] is True
    changed = [line for line in proxy.first_divergence["diff"].split("\n")[2:] if line.startswith(("-", "+"))]
    assert changed == ["-body.messages[0].content: solve it", "+body.messages[0].content: solve it differently"]
    assert not (tmp_path / "volatile_differences.json").exists()


def test_first_divergence_counts_volatile_only_requests_before_it(tmp_path, monkeypatch):
    stamp = "2026-01-01T00:00:00Z"
    _, _, proxy = _record_then_replay_clocked(
        tmp_path, monkeypatch, [_clocked(900, stamp), _clocked(800, stamp), PLAIN],
        [_clocked(899, stamp), _clocked(799, stamp), STREAM])

    assert proxy.first_divergence["request_index"] == 2
    assert proxy.first_divergence["volatile_only_before"] == 2
