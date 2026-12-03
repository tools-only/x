"""Provider-free regressions for layered launch budgets and deadline cleanup."""

import json
import math
import sys
import time
from types import SimpleNamespace

import pytest

from autoresearch_pi import arc_layered_e2e as runner
from tools import run_arc_layered_real as launcher


@pytest.fixture
def runner_rig(monkeypatch, tmp_path):
    clock = SimpleNamespace(now=100.0)
    monkeypatch.setattr(runner, "time", SimpleNamespace(
        monotonic=lambda: clock.now, time=time.time, strftime=time.strftime, gmtime=time.gmtime,
    ))
    state = {"state": "NOT_FINISHED", "levels_completed": 0, "win_levels": 2,
             "action_budget": {"total_used": 0, "total_maximum": 3, "used": 0, "maximum": 3}}
    observed = SimpleNamespace(kernels=[], bridge_limits=[], bridge_closed=False, stopped=None, waits=0)
    root = tmp_path / "run"

    def start_bridge(*args, **kwargs):
        observed.bridge_limits.append(kwargs["max_actions"])
        return object(), object(), "test-launch", "test-action-token"

    def close_bridge(*args, **kwargs):
        observed.bridge_closed = True
        return {}

    monkeypatch.setattr(runner, "load_project_dotenv", lambda root: {})
    monkeypatch.setattr(runner, "_start_bridge", start_bridge)
    monkeypatch.setattr(runner, "_wait_for_bridge", lambda *args, **kwargs: {"port": 12345})
    monkeypatch.setattr(runner, "_resolve_pi_cli", lambda: ("unused-node", "unused-pi-cli"))
    monkeypatch.setattr(runner, "_bridge_state", lambda *args, **kwargs: state)
    monkeypatch.setattr(runner, "_post_json", close_bridge)
    monkeypatch.setattr(runner, "_stop_bridge", lambda *args: setattr(observed, "stopped", args[-1]))
    # The run-end snapshot would invoke git; no external processes belong in these tests.
    monkeypatch.setattr(runner, "_git_snapshot", lambda root: None)
    monkeypatch.setattr("autoresearch_pi.arc_layered_support._get_json", lambda *args, **kwargs: {"status": "ready"})

    def run(*, stage="progress", auto_compaction=False, **budgets):
        class FakeKernel:
            stderr_tail = ""

            def __init__(self, command, **kwargs):
                self.deadline = self.initial_deadline = kwargs["deadline"]
                self.env = kwargs["env"]
                self.aborted = False
                self.closed = False
                self.prompts = []
                observed.kernels.append(self)

            def start(self):
                return self

            def send(self, command):
                assert command == "get_state"
                return {"data": {"autoCompactionEnabled": auto_compaction, "model": {"contextWindow": 102400}}}

            def prompt(self, prompt, **kwargs):
                self.aborted = False
                self.prompts.append(prompt)
                if stage == "prompt":
                    clock.now = self.deadline
                    raise TimeoutError("prompt acknowledgement exceeded deadline")

            def wait_for_agent_events(self, **kwargs):
                if self.aborted:
                    return [{"type": "agent_settled"}]
                observed.waits += 1
                if stage == "events":
                    clock.now = self.deadline
                    raise TimeoutError("event collection exceeded deadline")
                if stage == "idle":
                    clock.now += 1
                    raise TimeoutError("no events")
                clock.now += 4000 if stage == "progress" else 6
                if math.isfinite(self.deadline) and clock.now >= self.deadline:
                    raise TimeoutError("event collection exceeded deadline")
                used = 1 if observed.waits == 1 else 3
                state["action_budget"].update(total_used=used, used=used)
                reason = "level_change" if stage == "rotate" and used == 1 else "action"
                with (root / "harness" / "layered.jsonl").open("a", encoding="utf-8") as sink:
                    sink.write(json.dumps({"kind": "segment_end", "reason": reason, "actions": used}) + "\n")
                return [{"type": "agent_settled"}]

            def abort(self):
                self.aborted = True

            def close(self):
                self.closed = True

        path = runner.run_arc_layered_e2e(
            root, game="fixture", arc_root=tmp_path / "unused-sdk", pi_provider="fixture", pi_model="fixture",
            provider_extension=tmp_path / "unused-provider.ts", kernel_class=FakeKernel, **budgets,
        )
        return json.loads(path.read_text(encoding="utf-8")), json.loads((root / "run-config.json").read_text(encoding="utf-8"))

    return run, observed


@pytest.mark.parametrize("budgets, scope", [
    ({"max_reported_tokens": 0}, None),
    ({"max_reported_tokens": -1}, None),
    ({"max_reported_tokens": 20000}, "parent_provider_requests"),
])
def test_semantic_compaction_rejects_unavailable_budget_path_before_bridge(runner_rig, monkeypatch, budgets, scope):
    run, observed = runner_rig
    monkeypatch.setattr(runner, "load_project_dotenv", lambda root: (
        {"PI_ARC_NO_LEVEL_CHECKPOINT_SCOPE": scope} if scope else {}))
    with pytest.raises(ValueError, match="semantic compaction"):
        run(extension_env={"ARC_LAYERED_COMPACTION_MODE": "semantic"}, **budgets)
    assert observed.bridge_limits == []
    assert observed.kernels == []


def test_semantic_compaction_checks_effective_checkpoint_override_before_bridge(runner_rig):
    run, observed = runner_rig
    with pytest.raises(ValueError, match="semantic compaction"):
        run(max_reported_tokens=20000, extension_env={"ARC_LAYERED_COMPACTION_MODE": "semantic",
            "PI_ARC_NO_LEVEL_CHECKPOINT_SCOPE": "parent_provider_requests"})
    assert observed.bridge_limits == []


def test_semantic_compaction_refuses_disabled_native_setting_without_gameplay(runner_rig):
    run, observed = runner_rig
    summary, _ = run(max_reported_tokens=20000,
                     extension_env={"ARC_LAYERED_COMPACTION_MODE": "semantic"})
    assert summary["stop_reason"] == "runner_error"
    assert "semantic compaction" in summary["error"]
    assert observed.kernels[0].prompts == []
    assert observed.kernels[0].closed


def test_semantic_compaction_allows_measured_enabled_native_path(runner_rig):
    run, observed = runner_rig
    summary, _ = run(wall_seconds=None, max_reported_tokens=20000, auto_compaction=True,
                     extension_env={"ARC_LAYERED_COMPACTION_MODE": "semantic"})
    assert summary["stop_reason"] == "budget_exhausted"
    assert observed.kernels[0].prompts
    agent_dir = observed.kernels[0].env["PI_CODING_AGENT_DIR"]
    from pathlib import Path
    assert json.loads((Path(agent_dir) / "settings.json").read_text(encoding="utf-8"))["compaction"]["enabled"] is True


@pytest.mark.parametrize("benchmark_only", [False, True])
def test_semantic_compaction_allows_uncapped_native_path(runner_rig, benchmark_only):
    run, observed = runner_rig
    summary, config = run(wall_seconds=None, max_reported_tokens=None, auto_compaction=True,
                          benchmark_only=benchmark_only,
                          extension_env={"ARC_LAYERED_COMPACTION_MODE": "semantic"})
    assert summary["stop_reason"] == "budget_exhausted"
    assert observed.kernels[0].prompts
    assert "PI_PROVIDER_MAX_REPORTED_TOKENS" not in observed.kernels[0].env
    assert config["benchmark_only"] is benchmark_only
    from pathlib import Path
    setting = Path(observed.kernels[0].env["PI_CODING_AGENT_DIR"]) / "settings.json"
    assert json.loads(setting.read_text(encoding="utf-8"))["compaction"]["enabled"] is True


def test_clean_runner_defaults_are_explicit_and_keep_experiment_overrides(runner_rig):
    run, observed = runner_rig
    _, config = run(profile="qwen27b")
    launched = observed.kernels[0].env
    assert launched["ARC_LAYERED_EVOLUTION"] == "0"
    assert launched["ARC_LAYERED_ORCHESTRATION_TS"] == "0"
    assert launched["ARC_LAYERED_FOLD_AFTER"] == "0"
    assert config["max_output_tokens"] == 12000


@pytest.mark.parametrize("stage", ["prompt", "events"])
def test_overall_deadline_has_same_reason_and_cleanup_during_prompt_or_events(runner_rig, stage):
    run, observed = runner_rig
    summary, config = run(stage=stage, wall_seconds=10)
    assert summary["stop_reason"] == "deadline"
    assert "error" not in summary
    assert "exceeded deadline" in summary["timeout"]
    assert config["wall_seconds"] == 10
    assert observed.kernels[0].aborted
    assert observed.kernels[0].closed
    assert observed.bridge_closed and observed.stopped is True


def test_no_wall_limit_retains_explicit_action_and_token_budgets(runner_rig):
    run, observed = runner_rig
    summary, config = run(wall_seconds=None, max_actions=3, max_reported_tokens=12345)
    assert summary["stop_reason"] == "budget_exhausted"
    assert summary["wall_seconds"] == 8000
    assert observed.waits == 2
    assert observed.bridge_limits == [3]
    assert math.isinf(observed.kernels[0].deadline)
    assert observed.kernels[0].env["PI_PROVIDER_MAX_REPORTED_TOKENS"] == "12345"
    assert config["wall_seconds"] is None
    assert config["benchmark_only"] is False
    assert config["max_actions"] == 3 and config["max_reported_tokens"] == 12345


def test_omitted_wall_limit_still_enforces_one_hour(runner_rig):
    run, observed = runner_rig
    summary, config = run()
    assert config["wall_seconds"] == 3600
    assert summary["stop_reason"] == "deadline"
    assert observed.kernels[0].initial_deadline == 3700
    assert observed.waits == 1


def test_zero_wall_limit_is_not_treated_as_disabled(runner_rig):
    run, observed = runner_rig
    summary, config = run(wall_seconds=0)
    assert summary["stop_reason"] == "deadline"
    assert config["wall_seconds"] == 0
    assert observed.kernels[0].prompts == []


def test_new_level_session_keeps_original_overall_deadline(runner_rig):
    run, observed = runner_rig
    summary, config = run(stage="rotate", wall_seconds=10, fresh_level_session=True)
    assert summary["stop_reason"] == "deadline"
    assert [kernel.initial_deadline for kernel in observed.kernels] == [110, 110]
    assert observed.kernels[1].prompts
    assert all(kernel.closed for kernel in observed.kernels)


def test_no_wall_limit_keeps_idle_timeout_stop(runner_rig):
    run, observed = runner_rig
    summary, _ = run(stage="idle", wall_seconds=None, idle_timeout=2)
    assert summary["stop_reason"] == "idle_timeout"
    assert summary["provider_stalls"] == 3
    assert observed.waits == 3
    assert observed.kernels[0].closed and observed.bridge_closed


@pytest.fixture
def module_cli(monkeypatch, tmp_path):
    captured = {}
    summary = tmp_path / "summary.json"
    summary.write_text("{}", encoding="utf-8")

    def capture(root, **kwargs):
        captured.update(kwargs)
        return summary

    monkeypatch.setattr(runner, "run_arc_layered_e2e", capture)

    def run(*options):
        monkeypatch.setattr(sys, "argv", ["arc-layered", str(tmp_path / "run"), "--game", "fixture",
                                         "--provider", "fixture", "--model", "fixture", *options])
        runner.main()
        return captured

    return run


@pytest.mark.parametrize("options, expected_wall", [([], 3600), (["--no-wall-limit"], None), (["--wall-seconds", "17"], 17)])
def test_module_cli_forwards_wall_mode_and_matches_api_segment_default(module_cli, options, expected_wall):
    captured = module_cli(*options)
    assert captured["wall_seconds"] == expected_wall
    assert captured["segment_seconds"] == 1_000_000


def test_module_cli_rejects_conflicting_wall_modes(module_cli):
    with pytest.raises(SystemExit) as exc:
        module_cli("--no-wall-limit", "--wall-seconds", "17")
    assert exc.value.code == 2


@pytest.fixture
def preset_cli(monkeypatch, tmp_path):
    captured = []
    for name in ("ARC_OPENAI_API_BASE", "ARC_OPENAI_API_KEY", "ARC_PI_API", "ARC_PI_THINKING_FORMAT"):
        monkeypatch.setenv(name, "test-original")
    monkeypatch.setattr(launcher, "load_project_dotenv", lambda *args, **kwargs: {"OPENAI_API_KEY": "test-only"})

    def capture(root, **kwargs):
        captured.append(kwargs)
        return root / "summary.json"

    monkeypatch.setattr(launcher, "run_arc_layered_e2e", capture)

    def run(**options):
        preset = {"game": "fixture", "arc_root": str(tmp_path / "unused-sdk"), "provider": "fixture",
                  "base_url": "http://unused.invalid/v1", "api_key_env": "OPENAI_API_KEY", "model": "fixture",
                  "api": "openai-completions", "thinking": "medium", "thinking_format": "qwen",
                  "profile": "qwen27b-harness", "config": "api-research", "benchmark_only": False,
                  "extension_env": {}, **options}
        path = tmp_path / "preset.json"
        path.write_text(json.dumps(preset), encoding="utf-8")
        monkeypatch.setattr(sys, "argv", ["run_arc_layered_real", "--root", str(tmp_path / "run"), "--preset", str(path)])
        launcher.main()
        return captured[-1]

    return run, captured


@pytest.mark.parametrize("wall_seconds", [17, None])
def test_preset_forwards_explicit_budgets_and_runtime_controls(preset_cli, wall_seconds):
    run, _ = preset_cli
    captured = run(wall_seconds=wall_seconds, max_actions=7, max_reported_tokens=900, segment_seconds=5,
                   segment_tokens=800, idle_continuations=6, idle_timeout=19, max_output_tokens=1111,
                   count_cache=True, fresh_level_session=True)
    assert captured["wall_seconds"] == wall_seconds
    assert captured["max_actions"] == 7
    assert captured["max_reported_tokens"] == 900
    assert captured["segment_seconds"] == 5 and captured["segment_tokens"] == 800
    assert captured["idle_continuations"] == 6 and captured["idle_timeout"] == 19
    assert captured["max_output_tokens"] == 1111
    assert captured["count_cache"] is True and captured["fresh_level_session"] is True
    assert captured["benchmark_only"] is False


@pytest.mark.parametrize("field, value", [("wall_seconds", 17), ("max_actions", 7), ("max_actions", 0),
                                          ("max_reported_tokens", 900), ("segment_seconds", 5),
                                          ("segment_tokens", 800), ("idle_timeout", 19)])
def test_benchmark_preset_rejects_explicit_budget_it_would_discard(preset_cli, capsys, field, value):
    run, captured = preset_cli
    with pytest.raises(SystemExit) as exc:
        run(benchmark_only=True, **{field: value})
    assert exc.value.code == 2
    assert not captured
    error = capsys.readouterr().err
    assert "benchmark_only" in error and field in error


def test_benchmark_preset_accepts_no_wall_and_preserved_request_controls(preset_cli):
    run, _ = preset_cli
    captured = run(benchmark_only=True, wall_seconds=None, max_output_tokens=1111,
                   idle_continuations=6, count_cache=True, fresh_level_session=True)
    assert captured["benchmark_only"] is True and captured["wall_seconds"] is None
    assert captured["max_output_tokens"] == 1111 and captured["idle_continuations"] == 6
    assert captured["count_cache"] is True and captured["fresh_level_session"] is True


def test_preset_omitted_budgets_keep_runner_defaults(preset_cli):
    run, _ = preset_cli
    captured = run()
    assert "wall_seconds" not in captured
    assert "segment_seconds" not in captured
    assert captured["benchmark_only"] is False


def test_watchdog_wall_time_applies_under_benchmark_only(runner_rig):
    run, observed = runner_rig
    summary, config = run(benchmark_only=True, wall_seconds=None, watchdog_seconds=50)
    assert summary["stop_reason"] == "watchdog_wall_time"
    assert config["benchmark_only"] is True
    assert config["watchdog_seconds"] == 50
    assert observed.kernels[0].aborted and observed.kernels[0].closed
    assert observed.bridge_closed


def test_watchdog_no_progress_applies_under_benchmark_only(runner_rig):
    run, _ = runner_rig
    summary, config = run(benchmark_only=True, wall_seconds=None, watchdog_seconds=None, watchdog_no_level_seconds=100)
    assert summary["stop_reason"] == "watchdog_no_progress"
    assert config["watchdog_no_level_seconds"] == 100


def test_watchdog_tokens_applies_under_benchmark_only(runner_rig, monkeypatch):
    monkeypatch.setattr(runner, "_reported_tokens", lambda harness: 600)
    run, _ = runner_rig
    summary, config = run(benchmark_only=True, wall_seconds=None, watchdog_max_tokens=500)
    assert summary["stop_reason"] == "watchdog_tokens"
    assert config["watchdog_max_tokens"] == 500


def test_module_cli_forwards_watchdog_flags(module_cli):
    run = module_cli
    captured = run("--watchdog-seconds", "120", "--watchdog-max-tokens", "50000", "--watchdog-no-level-seconds", "90")
    assert captured["watchdog_seconds"] == 120
    assert captured["watchdog_max_tokens"] == 50000
    assert captured["watchdog_no_level_seconds"] == 90


@pytest.mark.parametrize("compaction_mode, expected", [
    ("semantic", {"enabled": True, "reserveTokens": 24000, "keepRecentTokens": 20000}),
    ("legacy", {"enabled": False}),
])
def test_semantic_compaction_writes_reserved_and_keep_recent_settings(runner_rig, tmp_path, compaction_mode, expected):
    run, _ = runner_rig
    run(max_reported_tokens=50000, auto_compaction=(compaction_mode == "semantic"),
        extension_env={"ARC_LAYERED_COMPACTION_MODE": compaction_mode})
    settings = json.loads((tmp_path / "run" / ".pi-agent" / "settings.json").read_text(encoding="utf-8"))
    assert settings["compaction"] == expected


def test_runner_sets_image_keep_window_and_evolution_per_level_defaults(runner_rig):
    run, observed = runner_rig
    run(max_reported_tokens=50000, auto_compaction=True, extension_env={"ARC_LAYERED_COMPACTION_MODE": "semantic"})
    env = observed.kernels[0].env
    assert env["ARC_LAYERED_IMAGE_KEEP_WINDOW"] == "6"
    assert env["ARC_LAYERED_EVOLUTION_MAX_PER_LEVEL"] == "2"
