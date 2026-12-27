"""Failure artifact contract at the CL-Bench Pi boundary."""

import json
import sys
from pathlib import Path

import pytest

CLBENCH_ROOT = Path(r"D:\clbench-qwen-cognitive-https")
pytestmark = pytest.mark.skipif(not (CLBENCH_ROOT / "src" / "interface.py").is_file(), reason="CL-Bench not installed")
sys.path.insert(0, str(CLBENCH_ROOT))


def test_timed_out_turn_retains_redacted_event_timeline(tmp_path, monkeypatch):
    from pydantic import BaseModel
    from src.interface import Query
    from integrations.continual_learning_bench.qwen_cognitive.system import QwenCognitiveSystem

    class Action(BaseModel):
        answer: int

    monkeypatch.setenv("OPENAI_API_BASE", "http://127.0.0.1:1/v1")
    monkeypatch.setenv("OPENAI_API_KEY", "test-only")
    system = QwenCognitiveSystem(project_root=str(Path(__file__).resolve().parents[1]))
    system.workspace = tmp_path
    (tmp_path / "public-events.jsonl").write_text("", encoding="utf-8")
    secret = "PRIVATE_ACTION_PAYLOAD"
    class FakeKernel:
        process = None
        stderr_tail = ""
        events = []
        def send(self, command):
            return {"data": {"commands": [{"name": "_cognitive_sync", "source": "extension"}]}}
        def prompt(self, message):
            if message.startswith("/_cognitive_sync"):
                (tmp_path / "sync-1.json").write_text('{"sequence":1,"ok":true}', encoding="utf-8")
            return {"success": True}
        def wait_for_agent_events(self, **kwargs):
            (tmp_path / "pi-events.jsonl").write_text(json.dumps({
                "type": "tool_execution_start", "tool": "python", "elapsed_ms": 123,
            }) + "\n", encoding="utf-8")
            raise TimeoutError("timed out waiting for Pi agent turn")
        def drain_events(self):
            return []

    monkeypatch.setattr(system, "_start", lambda: FakeKernel())
    with pytest.raises(TimeoutError):
        system.respond(Query(prompt=secret, response_schema=Action))
    artifact = system.get_run_artifacts()
    assert artifact["turn_failure"]["turn"] == 1
    assert artifact["pi_event_timeline"][-1]["tool"] == "python"
    assert secret not in json.dumps(artifact)


def test_pi_event_sink_records_tool_boundaries_without_arguments(tmp_path, monkeypatch):
    from integrations.continual_learning_bench.qwen_cognitive import system as module

    monkeypatch.setenv("OPENAI_API_BASE", "http://127.0.0.1:1/v1")
    monkeypatch.setenv("OPENAI_API_KEY", "test-only")
    system = module.QwenCognitiveSystem(project_root=str(Path(__file__).resolve().parents[1]))
    system.workspace = tmp_path
    monkeypatch.setattr(module, "_pi_cli_version", lambda _: "0.87.0")
    captured = {}
    monkeypatch.setattr(module, "PiKernel", lambda *args, **kwargs: captured.update(kwargs) or object())
    system._start()
    secret = "PRIVATE_ACTION_PAYLOAD"
    sink = captured["event_sink"]
    sink({"type": "tool_execution_start", "toolName": "python", "args": {"code": secret}})
    sink({"type": "message_end", "message": {"role": "assistant", "content": secret}})
    sink({"type": "message_update", "message": {"content": secret}})
    rows = (tmp_path / "pi-events.jsonl").read_text(encoding="utf-8")
    assert secret not in rows
    assert [row["type"] for row in map(json.loads, rows.splitlines())] == ["tool_execution_start", "message_end", "stream_heartbeat"]


def test_stream_heartbeat_records_progress_without_message_content(tmp_path, monkeypatch):
    from integrations.continual_learning_bench.qwen_cognitive import system as module

    monkeypatch.setenv("OPENAI_API_BASE", "http://127.0.0.1:1/v1")
    monkeypatch.setenv("OPENAI_API_KEY", "test-only")
    system = module.QwenCognitiveSystem(project_root=str(Path(__file__).resolve().parents[1]))
    system.workspace = tmp_path
    monkeypatch.setattr(module, "_pi_cli_version", lambda _: "0.87.0")
    captured = {}
    monkeypatch.setattr(module, "PiKernel", lambda *args, **kwargs: captured.update(kwargs) or object())
    system._start()
    sink = captured["event_sink"]
    sink({"type": "message_update", "message": {"content": "PRIVATE_STREAM_TEXT"}})
    sink({"type": "message_update", "message": {"content": "PRIVATE_STREAM_TEXT"}})
    rows = (tmp_path / "pi-events.jsonl").read_text(encoding="utf-8")
    assert "PRIVATE_STREAM_TEXT" not in rows
    assert json.loads(rows)["type"] == "stream_heartbeat"
    assert json.loads(rows)["updates"] == 1


def test_spectrum_report_exposes_authoritative_public_settlement():
    from src.interface import Response
    from src.tasks.blind_spectrum_monitoring.task import BlindSpectrumMonitoringTask, ScanReport

    task = BlindSpectrumMonitoringTask(variant="five_ch_wide", num_instances=2)
    task.reset()
    first = task.step(Response(action=ScanReport(transmitters=[])))
    assert first.observation.metadata["action_status"] == "executed"
    assert first.observation.instance_complete
    second = task.step(Response(action=ScanReport(transmitters=[])))
    assert second.observation.metadata["action_status"] == "executed"
    assert second.done

    timed_out = BlindSpectrumMonitoringTask(variant="five_ch_wide", num_instances=1)
    timed_out.reset()
    timeout_result = timed_out._handle_timeout("latency")
    assert timeout_result.observation.metadata["action_status"] == "unknown"


def test_public_receipt_carries_only_the_submitted_action(tmp_path, monkeypatch):
    from src.interface import Observation
    from integrations.continual_learning_bench.qwen_cognitive.system import QwenCognitiveSystem

    monkeypatch.setenv("OPENAI_API_BASE", "http://127.0.0.1:1/v1")
    monkeypatch.setenv("OPENAI_API_KEY", "test-only")
    system = QwenCognitiveSystem(project_root=str(Path(__file__).resolve().parents[1]))
    system.workspace = tmp_path
    (tmp_path / "public-events.jsonl").write_text("", encoding="utf-8")
    system._pending_action_id = "action-1"
    system._pending_action = {"transmitters": [{"center_freq": 12.5}]}
    system.observe(Observation(content="Recorded", instance_complete=True,
                               metadata={"action_status": "executed"}))
    receipt = json.loads((tmp_path / "public-events.jsonl").read_text(encoding="utf-8"))["receipt"]
    assert receipt["submitted_action"] == {"transmitters": [{"center_freq": 12.5}]}
    assert receipt["status"] == "executed"
    assert system._pending_action is None


@pytest.mark.parametrize("due", [True, False])
def test_observe_obeys_author_review_decision(tmp_path, monkeypatch, due):
    from src.interface import Observation
    from integrations.continual_learning_bench.qwen_cognitive.system import QwenCognitiveSystem

    monkeypatch.setenv("OPENAI_API_BASE", "http://127.0.0.1:1/v1")
    monkeypatch.setenv("OPENAI_API_KEY", "test-only")
    system = QwenCognitiveSystem(project_root=str(Path(__file__).resolve().parents[1]))
    system.workspace = tmp_path
    system.kernel = object()
    calls = []
    monkeypatch.setattr(system, "_sync_latest_event", lambda kernel: {"ok": True, "adapt_due": due})
    monkeypatch.setattr(system, "_adapt_after_episode", lambda kernel: calls.append("adapt"))
    system.observe(Observation(content="Recorded", instance_complete=True,
                               metadata={"action_status": "executed"}), next_query=object())
    assert calls == (["adapt"] if due else [])


def test_adapt_after_episode_respects_sync_adapt_timeout_beyond_legacy_cap(tmp_path, monkeypatch):
    from src.interface import Observation
    from integrations.continual_learning_bench.qwen_cognitive import system as module

    monkeypatch.setenv("OPENAI_API_BASE", "http://127.0.0.1:1/v1")
    monkeypatch.setenv("OPENAI_API_KEY", "test-only")
    instance = module.QwenCognitiveSystem(project_root=str(Path(__file__).resolve().parents[1]))
    instance.workspace = tmp_path
    assert instance.timeout == 600.0

    class FakeKernel:
        def __init__(self) -> None:
            self.prompts = []

        def prompt(self, message):
            self.prompts.append(message)
            (tmp_path / "adapt-ack.json").write_text('{"ok": true}', encoding="utf-8")
            return {"success": True}

    kernel = FakeKernel()
    instance.kernel = kernel
    monkeypatch.setattr(instance, "_sync_latest_event", lambda _kernel: {"ok": True, "adapt_due": True, "adapt_timeout_seconds": 900})
    seen_deadlines = []

    def fake_adapt(active_kernel):
        assert active_kernel is kernel
        adapt_timeout = instance._pending_adapt_timeout_seconds
        seen_deadlines.append((adapt_timeout, max(instance.timeout, (adapt_timeout + 30.0) if adapt_timeout else 0.0)))
        module.QwenCognitiveSystem._adapt_after_episode(instance, active_kernel)

    monkeypatch.setattr(instance, "_adapt_after_episode", fake_adapt)
    instance.observe(Observation(content="Recorded", instance_complete=True,
                                 metadata={"action_status": "executed"}), next_query=object())
    assert seen_deadlines == [(900.0, 930.0)]
    assert instance._pending_adapt_timeout_seconds is None

    # Verify default minimum deadline exceeds legacy 125s cap even without explicit sync timeout.
    now = {"t": 1000.0}
    sleeps = []
    monkeypatch.setattr(module.time, "monotonic", lambda: now["t"])
    monkeypatch.setattr(module.time, "sleep", lambda dt: sleeps.append(dt) or now.__setitem__("t", now["t"] + 1000.0))

    class SlowFakeKernel:
        def prompt(self, _message):
            return {"success": True}

    instance.timeout = 120.0
    instance._pending_adapt_timeout_seconds = None
    try:
        module.QwenCognitiveSystem._adapt_after_episode(instance, SlowFakeKernel())
    except TimeoutError:
        pass
    assert sleeps == [0.02]


def test_text_only_turn_gets_one_bounded_submission_retry(tmp_path, monkeypatch):
    from pydantic import BaseModel
    from src.interface import Query
    from integrations.continual_learning_bench.qwen_cognitive.system import QwenCognitiveSystem

    class Action(BaseModel):
        answer: int

    monkeypatch.setenv("OPENAI_API_BASE", "http://127.0.0.1:1/v1")
    monkeypatch.setenv("OPENAI_API_KEY", "test-only")
    system = QwenCognitiveSystem(project_root=str(Path(__file__).resolve().parents[1]))
    system.workspace = tmp_path
    (tmp_path / "public-events.jsonl").write_text("", encoding="utf-8")

    class FakeKernel:
        process = None
        stderr_tail = ""
        prompts = []

        def send(self, command):
            return {"data": {"commands": [{"name": "_cognitive_sync", "source": "extension"}]}}

        def prompt(self, message):
            self.prompts.append(message)
            if message.startswith("/_cognitive_sync"):
                (tmp_path / "sync-1.json").write_text('{"sequence":1,"ok":true}', encoding="utf-8")
            return {"success": True}

        def wait_for_agent_events(self, **kwargs):
            if len(self.prompts) == 2:
                return [{"type": "message_end", "message": {"role": "assistant", "usage": {"input": 1, "output": 1}}}]
            return [{"type": "tool_execution_end", "toolName": "submit_response", "isError": False,
                     "result": {"details": {"clbench_action": {"answer": 2}, "action_id": "action-1"}}}]

        def drain_events(self):
            return []

    kernel = FakeKernel()
    monkeypatch.setattr(system, "_start", lambda: kernel)
    response = system.respond(Query(prompt="public", response_schema=Action))
    assert response.action.answer == 2
    assert len(kernel.prompts) == 3
    assert "submit_response" in kernel.prompts[-1]
    assert system.get_run_artifacts()["parent_child_usage"]["calls"] == 1


def test_repeated_text_only_turn_fails_after_one_retry(tmp_path, monkeypatch):
    from pydantic import BaseModel
    from src.interface import Query
    from integrations.continual_learning_bench.qwen_cognitive.system import QwenCognitiveSystem

    class Action(BaseModel):
        answer: int

    monkeypatch.setenv("OPENAI_API_BASE", "http://127.0.0.1:1/v1")
    monkeypatch.setenv("OPENAI_API_KEY", "test-only")
    system = QwenCognitiveSystem(project_root=str(Path(__file__).resolve().parents[1]))
    system.workspace = tmp_path
    (tmp_path / "public-events.jsonl").write_text("", encoding="utf-8")

    class FakeKernel:
        process = None
        stderr_tail = ""
        prompts = []

        def send(self, command):
            return {"data": {"commands": [{"name": "_cognitive_sync", "source": "extension"}]}}

        def prompt(self, message):
            self.prompts.append(message)
            if message.startswith("/_cognitive_sync"):
                (tmp_path / "sync-1.json").write_text('{"sequence":1,"ok":true}', encoding="utf-8")
            return {"success": True}

        def wait_for_agent_events(self, **kwargs):
            return [{"type": "message_end", "message": {"role": "assistant"}}]

        def drain_events(self):
            return []

    kernel = FakeKernel()
    monkeypatch.setattr(system, "_start", lambda: kernel)
    with pytest.raises(RuntimeError, match="after one correction attempt"):
        system.respond(Query(prompt="public", response_schema=Action))
    assert len(kernel.prompts) == 3
    assert len(system._response_errors) == 2


def test_clbench_evolution_env_switch_forwards_to_pi_and_artifacts(tmp_path, monkeypatch):
    from integrations.continual_learning_bench.qwen_cognitive import system as module

    monkeypatch.setenv("OPENAI_API_BASE", "http://127.0.0.1:1/v1")
    monkeypatch.setenv("OPENAI_API_KEY", "test-only")
    monkeypatch.setattr(module, "_pi_cli_version", lambda _: "0.87.0")

    monkeypatch.setenv("CLBENCH_EVOLUTION", "0")
    off_sys = module.QwenCognitiveSystem(project_root=str(Path(__file__).resolve().parents[1]))
    off_sys.workspace = tmp_path / "off"
    off_sys.workspace.mkdir()
    captured_off = {}
    monkeypatch.setattr(module, "PiKernel", lambda *args, **kwargs: captured_off.update(kwargs) or object())
    off_sys._start()
    assert captured_off["env"]["CLBENCH_EVOLUTION"] == "0"
    off_artifacts = off_sys.get_run_artifacts()
    assert off_artifacts["evolution_enabled"] is False
    assert off_artifacts["features"]["boundary_evolution"] is False

    monkeypatch.setenv("CLBENCH_EVOLUTION", "1")
    on_sys = module.QwenCognitiveSystem(project_root=str(Path(__file__).resolve().parents[1]))
    on_sys.workspace = tmp_path / "on"
    on_sys.workspace.mkdir()
    captured_on = {}
    monkeypatch.setattr(module, "PiKernel", lambda *args, **kwargs: captured_on.update(kwargs) or object())
    on_sys._start()
    assert captured_on["env"]["CLBENCH_EVOLUTION"] == "1"
    on_artifacts = on_sys.get_run_artifacts()
    assert on_artifacts["evolution_enabled"] is True
    assert on_artifacts["features"]["boundary_evolution"] is True


def test_final_artifacts_include_policy_economics_and_proposal_state(tmp_path, monkeypatch):
    from integrations.continual_learning_bench.qwen_cognitive.system import QwenCognitiveSystem

    monkeypatch.setenv("OPENAI_API_BASE", "http://127.0.0.1:1/v1")
    monkeypatch.setenv("OPENAI_API_KEY", "test-only")
    system = QwenCognitiveSystem(project_root=str(Path(__file__).resolve().parents[1]))
    system.workspace = tmp_path
    policy = {"version": 1, "updates": 2}
    economics = {"version": 1, "ledger": {"adapt_tokens": 1234}}
    proposal = {"id": "prop@1", "status": "evaluated"}
    (tmp_path / "evolution-policy-state.json").write_text(json.dumps(policy), encoding="utf-8")
    (tmp_path / "evolution-economics-state.json").write_text(json.dumps(economics), encoding="utf-8")
    (tmp_path / "proposals.jsonl").write_text(json.dumps(proposal) + "\n", encoding="utf-8")
    artifact = system.get_run_artifacts()
    assert artifact["evolution_policy_state"] == policy
    assert artifact["evolution_economics_state"] == economics
    assert artifact["proposals"] == [proposal]
    (tmp_path / "evolution-policy-state.json").write_text("{broken", encoding="utf-8")
    artifact = system.get_run_artifacts()
    assert artifact["evolution_policy_state"] is None
    assert artifact["evolution_economics_state"] == economics
    assert artifact["artifact_read_errors"][0]["file"] == "evolution-policy-state.json"


def test_final_artifacts_include_adapt_policy_delivery_and_tolerate_malformed_lines(tmp_path, monkeypatch):
    from integrations.continual_learning_bench.qwen_cognitive.system import QwenCognitiveSystem

    monkeypatch.setenv("OPENAI_API_BASE", "http://127.0.0.1:1/v1")
    monkeypatch.setenv("OPENAI_API_KEY", "test-only")
    system = QwenCognitiveSystem(project_root=str(Path(__file__).resolve().parents[1]))
    system.workspace = tmp_path
    dossier_obj = {
        "reflect_track_guidance": "Review all enabled cognitive capability layers (L1-L5).",
        "evolution_policy": {
            "mode": "escalate_higher",
            "eta": 0.7,
            "low_stale_streak": 2,
            "recommended_layers": ["L4", "L5"],
            "layer_weights": {"L1": 0.21, "L2": 0.16, "L3": 0.21, "L4": 0.21, "L5": 0.21},
        },
    }
    rec_round1 = {
        "boundary_sequence": 100,
        "pass": 1,
        "reflect_track": "unified",
        "round": 1,
        "capture_scope": "modelRegistry input",
        "request": {"messages": [{"role": "user", "content": [{"type": "text", "text": json.dumps(dossier_obj)}]}]},
    }
    rec_round2 = {**rec_round1, "round": 2}
    (tmp_path / "adapt-requests.jsonl").write_text(
        "{not-json\n" + json.dumps(rec_round1) + "\n" + json.dumps(rec_round2) + "\n",
        encoding="utf-8",
    )
    artifact = system.get_run_artifacts()
    assert len(artifact["adapt_policy_delivery"]) == 1
    entry = artifact["adapt_policy_delivery"][0]
    assert entry["boundary_sequence"] == 100
    assert entry["evolution_policy_present"] is True
    assert entry["evolution_policy"]["mode"] == "escalate_higher"
    assert entry["evolution_policy"]["recommended_layers"] == ["L4", "L5"]
    assert "L1-L5" in entry["reflect_track_guidance"]
    assert any(err["file"] == "adapt-requests.jsonl:1" for err in artifact["artifact_read_errors"])
