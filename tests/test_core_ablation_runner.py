"""Fee-free unit and dry-run wiring tests for ACL 2027 core ablations."""

from __future__ import annotations

import json
import os
import sys
import types
from pathlib import Path
from unittest import mock

import pytest

ROOT = Path(__file__).resolve().parents[1]
for path in (ROOT / "src", ROOT / "integrations", ROOT / "tools"):
    if str(path) not in sys.path:
        sys.path.insert(0, str(path))


def _stub_frontier_eval() -> None:
    if "frontier_eval.algorithms.base" in sys.modules:
        return
    fe = types.ModuleType("frontier_eval")
    algs = types.ModuleType("frontier_eval.algorithms")
    algs_base = types.ModuleType("frontier_eval.algorithms.base")
    tasks = types.ModuleType("frontier_eval.tasks")
    tasks_base = types.ModuleType("frontier_eval.tasks.base")

    class Algorithm:
        pass

    class Task:
        pass

    algs_base.Algorithm = Algorithm
    tasks_base.Task = Task
    sys.modules["frontier_eval"] = fe
    sys.modules["frontier_eval.algorithms"] = algs
    sys.modules["frontier_eval.algorithms.base"] = algs_base
    sys.modules["frontier_eval.tasks"] = tasks
    sys.modules["frontier_eval.tasks.base"] = tasks_base


def _stub_clbench_src() -> None:
    if "src.interface" in sys.modules:
        return
    pkg = types.ModuleType("src")
    iface = types.ModuleType("src.interface")
    reg = types.ModuleType("src.registry")
    usage = types.ModuleType("src.usage")
    pydantic_mod = types.ModuleType("pydantic")

    class ValidationError(Exception):
        pass

    class ContinualLearningSystem:
        pass

    iface.ContinualLearningSystem = ContinualLearningSystem
    iface.Observation = dict
    iface.Query = dict
    iface.Response = dict
    iface.observation_marks_instance_complete = lambda obs: False
    reg.register_system = lambda name: (lambda cls: cls)
    usage.build_usage_event = lambda **kwargs: types.SimpleNamespace(**kwargs)
    pydantic_mod.ValidationError = ValidationError

    sys.modules.setdefault("pydantic", pydantic_mod)
    sys.modules["src"] = pkg
    sys.modules["src.interface"] = iface
    sys.modules["src.registry"] = reg
    sys.modules["src.usage"] = usage


def test_frontier_evolution_arms_and_write_config(tmp_path: Path) -> None:
    _stub_frontier_eval()
    import importlib

    pi_alg = importlib.import_module("integrations.frontier_engineering.pi_algorithm")
    expected_arms = {
        "fixed",
        "static_matched",
        "l1_l3",
        "l1_l4",
        "l1_l5",
        "no_auto_binding",
        "periodic_adaptation",
        "rolling_summary",
        "full",
    }
    assert expected_arms.issubset(set(pi_alg.EVOLUTION_ARMS))

    class FakeTracker:
        best_metrics: dict[str, object] = {}

        def status(self) -> dict[str, object]:
            return {"no_progress_streak": 0}

        def evaluated_artifact_hashes(self) -> dict[str, str]:
            return {}

        def retest_budget_summary(self) -> dict[str, object]:
            return {"retested_artifact_hashes": []}

    algo = object.__new__(pi_alg.CognitivePiAlgorithm)
    algo.output_dir = str(tmp_path)
    algo.cfg = types.SimpleNamespace(
        algorithm={"evolution_arm": "full", "max_model_calls": 100},
        llm=types.SimpleNamespace(api_base="http://127.0.0.1:0", model="mock"),
    )

    ws = tmp_path / "ws"
    task_files = tmp_path / "tf"
    archive = tmp_path / "ar"
    htools = tmp_path / "ht"
    for d in (ws, task_files, archive, htools):
        d.mkdir(parents=True)
    cfg_path = tmp_path / "frontier-pi-config.json"

    for arm in ("static_matched", "l1_l3", "no_auto_binding", "periodic_adaptation", "rolling_summary", "full"):
        options = {**pi_alg.DEFAULTS, "evolution_arm": arm}
        algo._write_config(
            cfg_path,
            state_dir=tmp_path,
            workspace=ws,
            task_files=task_files,
            archive_dir=archive,
            harness_tools=htools,
            output=tmp_path,
            target_name="solver.py",
            task_text="test",
            tracker=FakeTracker(),
            parent={},
            history_row=None,
            options=options,
        )
        payload = json.loads(cfg_path.read_text(encoding="utf-8"))
        assert payload["evolution_arm"] == arm
        if arm == "static_matched":
            assert payload["allow_component_publication"] is False
            assert payload["auto_bind"] is False
            assert payload["seed_method_skill"] is False
        elif arm == "l1_l3":
            assert payload["allowed_evolution_layers"] == ["L1", "L2", "L3"]
            assert payload["seed_method_skill"] is False
        elif arm == "no_auto_binding":
            assert payload["auto_bind"] is False
        elif arm == "periodic_adaptation":
            assert payload["periodic_every_n"] == 4
            assert payload["continuity_max_chars"] == 4608
        elif arm == "rolling_summary":
            assert payload["continuity_mode"] == "rolling_summary"


def test_clbench_system_ablation_metadata(tmp_path: Path) -> None:
    _stub_clbench_src()
    import importlib

    cl_sys = importlib.import_module("integrations.continual_learning_bench.qwen_cognitive.system")
    with mock.patch.object(cl_sys, "load_project_dotenv", return_value={}), mock.patch.object(
        cl_sys, "resolve_model_settings", return_value={"model": "mock-model", "base_url": "http://127.0.0.1:0", "api_key": "k"}
    ):
        system = cl_sys.QwenCognitiveSystem(
            project_root=str(ROOT),
            ablation_arm="static_matched",
            thinking="high",
            lock_thinking=True,
            continuity_max_chars=4096,
        )
        assert system.ablation_arm == "static_matched"
        assert system.evolution_enabled is False
        assert system.lock_thinking is True
        artifacts = system.get_run_artifacts()
        assert artifacts["ablation_arm"] == "static_matched"
        assert artifacts["lock_thinking"] is True
        assert artifacts["thinking"] == "high"
        assert artifacts["continuity_max_chars"] == 4096


def test_run_core_ablations_dry_run_and_budget_gate(tmp_path: Path) -> None:
    import run_core_ablations as runner

    fe_out = tmp_path / "fe-dry"
    rc = runner.main([
        "--benchmark", "frontier", "--wave", "wave1",
        "--tasks", "Cryptographic/SHA-256", "--repeats", "2",
        "--dry-run", "--output", str(fe_out),
    ])
    assert rc == 0
    manifest = json.loads((fe_out / "manifest.json").read_text(encoding="utf-8"))
    commands = json.loads((fe_out / "plan_commands.json").read_text(encoding="utf-8"))
    assert manifest["total_runs"] == 6
    assert len(commands) == 6
    assert {c["ablation_arm"] for c in commands} == {"full", "static_matched", "l1_l3"}

    cl_out = tmp_path / "cl-dry"
    rc2 = runner.main([
        "--benchmark", "clbench", "--wave", "rq5",
        "--tasks", "blind_spectrum_monitoring", "--repeats", "1",
        "--effort-e0", "low", "--effort-e1", "high",
        "--dry-run", "--output", str(cl_out),
    ])
    assert rc2 == 0
    cl_cmds = json.loads((cl_out / "plan_commands.json").read_text(encoding="utf-8"))
    assert len(cl_cmds) == 2
    assert all(c["lock_effort"] is True and c["effort"] == "high" for c in cl_cmds)

    with pytest.raises(SystemExit):
        runner.main([
            "--benchmark", "frontier", "--wave", "wave1",
            "--tasks", "Cryptographic/SHA-256", "--execute", "--output", str(tmp_path / "blocked"),
        ])


def test_probe_reasoning_effort_dry_run(tmp_path: Path) -> None:
    import probe_reasoning_effort as probe

    out = tmp_path / "probe.json"
    rc = probe.main(["--model", "glm-5.3-flash", "--levels", "low,high", "--dry-run", "--output", str(out)])
    assert rc == 0
    data = json.loads(out.read_text(encoding="utf-8"))
    assert data["mode"] == "dry_run"
    assert [r["reasoning_effort"] for r in data["requests"]] == ["low", "high"]


def test_step1_evolution_policy_config_and_runner(tmp_path: Path) -> None:
    import run_core_ablations as runner

    cfg = ROOT / "config" / "ablations" / "step1_evolution_policy.json"
    assert cfg.is_file()

    fe_out = tmp_path / "step1-fe"
    rc = runner.main([
        "--config", str(cfg),
        "--benchmark", "frontier",
        "--wave", "stage1a_frontier",
        "--tasks", "JobShop/abz",
        "--repeats", "1",
        "--no-block-randomize",
        "--dry-run",
        "--output", str(fe_out),
    ])
    assert rc == 0
    fe_manifest = json.loads((fe_out / "manifest.json").read_text(encoding="utf-8"))
    assert "config/ablations/step1_evolution_policy.json" in fe_manifest["source_hashes"]
    fe_cmds = {c["arm_id"]: c for c in json.loads((fe_out / "plan_commands.json").read_text(encoding="utf-8"))}
    assert list(fe_cmds.keys()) == ["S0", "P1", "P2", "P0"]
    assert "+algorithm.review_mode=dual_track" in fe_cmds["P0"]["command"]
    assert "+algorithm.evolution_policy_mode=none" in fe_cmds["P0"]["command"]
    assert "+algorithm.evolution_policy_mode=none" in fe_cmds["P1"]["command"]
    assert "+algorithm.review_mode=unified" in fe_cmds["P1"]["command"]
    assert "+algorithm.evolution_policy_mode=mwle" in fe_cmds["P2"]["command"]
    assert "+algorithm.policy_eta=0.7" in fe_cmds["P2"]["command"]
    assert "+algorithm.fail_fast_on_error=true" in fe_cmds["P2"]["command"]
    for cid in ("S0", "P0", "P1", "P2"):
        assert "+algorithm.enforce_escalation_guard=false" in fe_cmds[cid]["command"]
        assert "+algorithm.token_lambda=0.0" in fe_cmds[cid]["command"]
        assert "+algorithm.consistency_mode=full" in fe_cmds[cid]["command"]

    cl_out = tmp_path / "step1-cl"
    rc2 = runner.main([
        "--config", str(cfg),
        "--benchmark", "clbench",
        "--wave", "stage1a_clbench",
        "--tasks", "blind_spectrum_monitoring,database_exploration",
        "--repeats", "1",
        "--no-block-randomize",
        "--dry-run",
        "--output", str(cl_out),
    ])
    assert rc2 == 0
    cl_cmds = json.loads((cl_out / "plan_commands.json").read_text(encoding="utf-8"))
    assert len(cl_cmds) == 6
    assert {c["task"] for c in cl_cmds} == {"blind_spectrum_monitoring", "database_exploration"}
    assert {c["arm_id"] for c in cl_cmds} == {"S0", "P1", "P2"}

    fine_out = tmp_path / "step1-fine"
    rc3 = runner.main([
        "--config", str(cfg),
        "--benchmark", "clbench",
        "--wave", "fine_ablation",
        "--tasks", "blind_spectrum_monitoring",
        "--repeats", "1",
        "--no-block-randomize",
        "--dry-run",
        "--output", str(fine_out),
    ])
    assert rc3 == 0
    fine_cmds = {c["arm_id"]: c for c in json.loads((fine_out / "plan_commands.json").read_text(encoding="utf-8"))}
    assert list(fine_cmds.keys()) == ["P1", "P2a", "P2"]
    assert fine_cmds["P2a"]["ablation_arm"] == "mwle_frozen"
    assert fine_cmds["P2a"]["env_overrides"]["CLBENCH_POLICY_ETA"] == "0.0"
    assert "--system.policy-eta" in fine_cmds["P2a"]["command"]
    assert "0.0" in fine_cmds["P2a"]["command"]
    assert fine_cmds["P2a"]["env_overrides"]["CLBENCH_FAIL_FAST_ON_ERROR"] == "1"
    assert fine_cmds["P2a"]["env_overrides"]["CLBENCH_ENFORCE_ESCALATION_GUARD"] == "0"
    assert fine_cmds["P2"]["env_overrides"]["CLBENCH_POLICY_ETA"] == "0.7"

    r3_fe_out = tmp_path / "step1-fe-r3"
    rc4 = runner.main([
        "--config", str(cfg),
        "--benchmark", "frontier",
        "--wave", "mechanism_frontier_r3",
        "--tasks", "JobShop/abz",
        "--repeats", "1",
        "--no-block-randomize",
        "--dry-run",
        "--output", str(r3_fe_out),
    ])
    assert rc4 == 0
    r3_fe_cmds = {c["arm_id"]: c for c in json.loads((r3_fe_out / "plan_commands.json").read_text(encoding="utf-8"))}
    assert list(r3_fe_cmds.keys()) == ["S0", "P1", "P2a", "P2", "P2g"]
    assert "+algorithm.enforce_escalation_guard=false" in r3_fe_cmds["P2"]["command"]
    assert "+algorithm.enforce_escalation_guard=true" in r3_fe_cmds["P2g"]["command"]
    assert "+algorithm.policy_eta=0.7" in r3_fe_cmds["P2g"]["command"]

    r3_cl_out = tmp_path / "step1-cl-r3"
    rc5 = runner.main([
        "--config", str(cfg),
        "--benchmark", "clbench",
        "--arms", "P2,P2g",
        "--tasks", "blind_spectrum_monitoring",
        "--repeats", "1",
        "--no-block-randomize",
        "--dry-run",
        "--output", str(r3_cl_out),
    ])
    assert rc5 == 0
    r3_cl_cmds = {c["arm_id"]: c for c in json.loads((r3_cl_out / "plan_commands.json").read_text(encoding="utf-8"))}
    assert r3_cl_cmds["P2"]["env_overrides"]["CLBENCH_ENFORCE_ESCALATION_GUARD"] == "0"
    assert r3_cl_cmds["P2g"]["env_overrides"]["CLBENCH_ENFORCE_ESCALATION_GUARD"] == "1"
    idx = r3_cl_cmds["P2g"]["command"].index("--system.enforce-escalation-guard")
    assert r3_cl_cmds["P2g"]["command"][idx + 1] == "true"


def test_phase3_pure_meta_matrix_dry_run_and_command_isolation(tmp_path: Path) -> None:
    import run_core_ablations as runner

    cfg = ROOT / "config" / "ablations" / "phase3_pure_meta.json"
    matrix = runner._load_matrix(cfg)
    assert runner._resolve_arms(matrix, "phase3_pilot", None) == ["A", "B1", "C"]
    assert runner._resolve_arms(matrix, "phase3_binding", None) == ["B0", "B1"]

    fe_out = tmp_path / "p3-fe"
    rc = runner.main([
        "--config", str(cfg),
        "--benchmark", "frontier",
        "--wave", "phase3_all",
        "--tasks", "JobShop/abz",
        "--repeats", "1",
        "--no-block-randomize",
        "--dry-run",
        "--output", str(fe_out),
    ])
    assert rc == 0
    cmds = {c["arm_id"]: c for c in json.loads((fe_out / "plan_commands.json").read_text(encoding="utf-8"))}
    assert list(cmds.keys()) == ["A", "B0", "B1", "B1_periodic", "C", "D", "L_full"]
    for arm_id in ("A", "B0", "B1"):
        assert "+algorithm.starter_pack=false" in cmds[arm_id]["command"]
        assert "+algorithm.max_keep_draft_without_improvement=0" in cmds[arm_id]["command"]
    for arm_id in ("C", "D", "L_full"):
        assert "+algorithm.starter_pack=true" in cmds[arm_id]["command"]
    for arm_id in ("A", "B0", "B1", "C", "D"):
        assert "+algorithm.evolution_policy_mode=none" in cmds[arm_id]["command"]
        assert "+algorithm.max_keep_draft_without_improvement=0" in cmds[arm_id]["command"]
    assert "+algorithm.auto_bind=false" in cmds["B0"]["command"]
    assert "+algorithm.auto_bind=true" in cmds["B1"]["command"]
    assert "+algorithm.evolution_policy_mode=mwle" in cmds["L_full"]["command"]

    cl_out = tmp_path / "p3-cl"
    rc_cl = runner.main([
        "--config", str(cfg),
        "--benchmark", "clbench",
        "--wave", "phase3_pilot",
        "--tasks", "exploitable_poker",
        "--repeats", "1",
        "--no-block-randomize",
        "--dry-run",
        "--output", str(cl_out),
    ])
    assert rc_cl == 0
    cl_cmds = {c["arm_id"]: c for c in json.loads((cl_out / "plan_commands.json").read_text(encoding="utf-8"))}
    assert cl_cmds["A"]["env_overrides"]["CLBENCH_STARTER_PACK"] == "0"
    assert cl_cmds["B1"]["env_overrides"]["CLBENCH_STARTER_PACK"] == "0"
    assert cl_cmds["B1"]["env_overrides"]["HARNESS_STARTER_PACK"] == "0"
    assert cl_cmds["C"]["env_overrides"]["CLBENCH_STARTER_PACK"] == "1"
    assert cl_cmds["C"]["env_overrides"]["HARNESS_STARTER_PACK"] == "1"

    assert runner._resolve_arms(matrix, "phase4_coldstart", None) == ["B1", "B1_periodic"]
    assert runner._resolve_arms(matrix, "phase4_pilot", None) == ["A", "B1", "B1_periodic", "C"]
    p4_fe = tmp_path / "p4-fe"
    assert runner.main([
        "--config", str(cfg), "--benchmark", "frontier", "--wave", "phase4_coldstart",
        "--tasks", "JobShop/abz", "--repeats", "1", "--no-block-randomize", "--dry-run", "--output", str(p4_fe),
    ]) == 0
    p4_fe_cmds = {c["arm_id"]: c for c in json.loads((p4_fe / "plan_commands.json").read_text(encoding="utf-8"))}
    assert "+algorithm.periodic_every_n=3" in p4_fe_cmds["B1_periodic"]["command"]
    assert not any("periodic_every_n" in tok for tok in p4_fe_cmds["B1"]["command"])

    p4_cl = tmp_path / "p4-cl"
    assert runner.main([
        "--config", str(cfg), "--benchmark", "clbench", "--wave", "phase4_coldstart",
        "--tasks", "exploitable_poker", "--repeats", "1", "--no-block-randomize", "--dry-run", "--output", str(p4_cl),
    ]) == 0
    p4_cl_cmds = {c["arm_id"]: c for c in json.loads((p4_cl / "plan_commands.json").read_text(encoding="utf-8"))}
    assert p4_cl_cmds["B1_periodic"]["env_overrides"]["CLBENCH_PERIODIC_EVERY_N"] == "3"
    assert "--system.periodic-every-n" in p4_cl_cmds["B1_periodic"]["command"]
    assert "CLBENCH_PERIODIC_EVERY_N" not in p4_cl_cmds["B1"]["env_overrides"]

    for wave, arm, flag in [("phase4_jobs", "B1_job_facts", "job_execution_facts"),
                            ("phase4_replay", "B2", "historical_trace_replay")]:
        output = tmp_path / wave
        assert runner.main([
            "--config", str(cfg), "--benchmark", "frontier", "--wave", wave,
            "--tasks", "JobShop/abz", "--no-block-randomize", "--dry-run", "--output", str(output),
        ]) == 0
        planned = {c["arm_id"]: c["command"] for c in json.loads((output / "plan_commands.json").read_text(encoding="utf-8"))}
        assert f"+algorithm.{flag}=true" in planned[arm]
        assert f"+algorithm.{flag}=false" in planned["B1"]
        only_algorithm = lambda cmd: {token for token in cmd if token.startswith("+algorithm.")}
        assert only_algorithm(planned[arm]) - only_algorithm(planned["B1"]) == {f"+algorithm.{flag}=true"}
        assert only_algorithm(planned["B1"]) - only_algorithm(planned[arm]) == {f"+algorithm.{flag}=false"}


def test_a_periodic_arm_exercises_the_stage4_feedback_features() -> None:
    """Stage 4 feedback was split across arms that have no periodic floor.

    ``B1_periodic`` was the only arm with a floor and it had both Stage 4 features off, while the two
    arms that enabled one of them (``B1_job_facts``, ``B2``) had no floor. Job feedback and historical
    trace replay therefore never ran in a configuration that also reviews on a cadence. This asserts
    the pairing exists so the gap cannot be reintroduced silently.
    """
    matrix = json.loads((ROOT / "config/ablations/phase3_pure_meta.json").read_text(encoding="utf-8"))
    variants = matrix["variants"]

    covered = {
        name
        for name, variant in variants.items()
        if variant.get("periodic_every_n")
        and variant.get("job_execution_facts")
        and variant.get("historical_trace_replay")
    }
    assert covered, "no arm pairs a periodic review floor with the Stage 4 feedback features"

    # The pairing is only interpretable against a floor-only arm differing in nothing else.
    for name in covered:
        variant = variants[name]
        baseline = next(
            (
                other
                for other in variants.values()
                if other.get("periodic_every_n") == variant.get("periodic_every_n")
                and not other.get("job_execution_facts")
                and not other.get("historical_trace_replay")
                and other.get("frontier_arm") == variant.get("frontier_arm")
                and other.get("starter_pack") == variant.get("starter_pack")
            ),
            None,
        )
        assert baseline is not None, f"{name} has no single-factor floor-only counterpart"

    assert any(
        set(arms) & covered for arms in matrix["waves"].values()
    ), "the Stage 4 floor arm is not reachable from any wave"


@pytest.mark.parametrize(
    ("config", "benchmark", "wave"),
    [
        ("phase3_pure_meta.json", "frontier", "phase4_jobs"),
        ("core_ablations.json", "clbench", "wave1"),
    ],
)
def test_periodic_every_n_flag_that_reaches_no_arm_is_rejected(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], config: str, benchmark: str, wave: str
) -> None:
    import run_core_ablations as runner

    out = tmp_path / "rejected"
    with pytest.raises(SystemExit) as excinfo:
        runner.main([
            "--config", str(ROOT / "config" / "ablations" / config),
            "--benchmark", benchmark, "--wave", wave, "--tasks", "t",
            "--periodic-every-n", "3", "--dry-run", "--output", str(out),
        ])
    assert excinfo.value.code != 0
    assert "--periodic-every-n only reaches the periodic_adaptation arm" in capsys.readouterr().err
    assert not out.exists()


@pytest.mark.parametrize("benchmark", ["frontier", "clbench"])
def test_periodic_every_n_flag_reaches_periodic_adaptation_arm_in_mixed_wave(tmp_path: Path, benchmark: str) -> None:
    import run_core_ablations as runner

    out = tmp_path / "mixed"
    assert runner.main([
        "--benchmark", benchmark, "--wave", "wave2", "--tasks", "t", "--repeats", "1",
        "--periodic-every-n", "5", "--dry-run", "--output", str(out),
    ]) == 0
    manifest = json.loads((out / "manifest.json").read_text(encoding="utf-8"))
    cmds = {c["arm_id"]: c for c in json.loads((out / "plan_commands.json").read_text(encoding="utf-8"))}
    assert manifest["periodic_every_n_by_arm"] == {"A3": None, "A4": 5, "A5": None}
    assert {arm: c["periodic_every_n"] for arm, c in cmds.items()} == manifest["periodic_every_n_by_arm"]
    if benchmark == "frontier":
        assert "+algorithm.periodic_every_n=5" in cmds["A4"]["command"]
    else:
        assert cmds["A4"]["env_overrides"]["CLBENCH_PERIODIC_EVERY_N"] == "5"
        command = cmds["A4"]["command"]
        assert command[command.index("--system.periodic-every-n") + 1] == "5"


@pytest.mark.parametrize("benchmark", ["frontier", "clbench"])
def test_manifest_records_realized_periodic_every_n_per_arm(tmp_path: Path, benchmark: str) -> None:
    import run_core_ablations as runner

    out = tmp_path / "coldstart"
    assert runner.main([
        "--config", str(ROOT / "config" / "ablations" / "phase3_pure_meta.json"),
        "--benchmark", benchmark, "--wave", "phase4_coldstart", "--tasks", "t", "--repeats", "1",
        "--dry-run", "--output", str(out),
    ]) == 0
    manifest = json.loads((out / "manifest.json").read_text(encoding="utf-8"))
    planned = json.loads((out / "plan_commands.json").read_text(encoding="utf-8"))
    assert manifest["periodic_every_n_by_arm"] == {"B1": None, "B1_periodic": 3}
    assert {c["arm_id"]: c["periodic_every_n"] for c in planned} == {"B1": None, "B1_periodic": 3}


def test_live_clbench_runs_do_not_inherit_an_ambient_periodic_cadence(tmp_path: Path) -> None:
    """A null cadence in the manifest must mean the run had none, not merely that the runner sent none."""
    import run_core_ablations as runner

    captured: dict[str, dict[str, str]] = {}

    def fake_run(command, **kwargs):
        if "--run-id" in command:
            captured[command[command.index("--run-id") + 1]] = dict(kwargs["env"])
        return types.SimpleNamespace(returncode=0)

    out = tmp_path / "live"
    with mock.patch.dict(os.environ, {"CLBENCH_PERIODIC_EVERY_N": "1"}), \
            mock.patch.object(runner.subprocess, "run", side_effect=fake_run):
        assert runner.main([
            "--config", str(ROOT / "config" / "ablations" / "phase3_pure_meta.json"),
            "--benchmark", "clbench", "--wave", "phase4_coldstart", "--tasks", "t", "--repeats", "1",
            "--no-block-randomize", "--execute", "--confirm-budget", "--output", str(out),
        ]) == 0

    run_ids = {c["arm_id"]: c["run_id"] for c in json.loads((out / "plan_commands.json").read_text(encoding="utf-8"))}
    assert set(run_ids) == {"B1", "B1_periodic"}
    assert "CLBENCH_PERIODIC_EVERY_N" not in captured[run_ids["B1"]]
    assert captured[run_ids["B1_periodic"]]["CLBENCH_PERIODIC_EVERY_N"] == "3"


def _run_launcher(out: Path, config: Path | str, benchmark: str, *selection: str) -> int:
    import run_core_ablations as runner

    return runner.main([
        "--config", str(ROOT / "config" / "ablations" / config),
        "--benchmark", benchmark, *selection, "--tasks", "t", "--repeats", "1",
        "--no-block-randomize", "--output", str(out),
    ])


@pytest.mark.parametrize(
    ("config", "selection", "expected"),
    [
        (
            "phase3_pure_meta.json",
            ("--wave", "phase4_stage4_floor"),
            "arms B1_periodic, B1_periodic_stage4 are indistinguishable on benchmark 'clbench': they generate "
            "identical commands and env; differing variant fields not forwarded: "
            "historical_trace_replay, job_execution_facts",
        ),
        (
            "step1_evolution_policy.json",
            ("--arms", "P0,P1"),
            "variant P0 is declared for benchmarks ['frontier'] only, not 'clbench'",
        ),
        (
            "step1_evolution_policy.json",
            ("--arms", "P0"),
            "variant P0 is declared for benchmarks ['frontier'] only, not 'clbench'",
        ),
    ],
)
def test_clbench_rejects_uninterpretable_selections(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], config: str, selection: tuple[str, str], expected: str
) -> None:
    out = tmp_path / "rejected"
    with pytest.raises(SystemExit) as excinfo:
        _run_launcher(out, config, "clbench", *selection)
    assert excinfo.value.code != 0
    assert expected in capsys.readouterr().err
    assert not out.exists()


def test_indistinguishable_arms_are_rejected_without_a_benchmarks_declaration(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    matrix = json.loads((ROOT / "config/ablations/step1_evolution_policy.json").read_text(encoding="utf-8"))
    del matrix["variants"]["P0"]["benchmarks"]
    config = tmp_path / "undeclared.json"
    config.write_text(json.dumps(matrix), encoding="utf-8")

    with pytest.raises(SystemExit):
        _run_launcher(tmp_path / "rejected", config, "clbench", "--arms", "P0,P1")
    assert "differing variant fields not forwarded: review_mode" in capsys.readouterr().err


def test_frontier_stage4_floor_still_differs_only_in_the_stage4_flags(tmp_path: Path) -> None:
    out = tmp_path / "floor"
    assert _run_launcher(out, "phase3_pure_meta.json", "frontier", "--wave", "phase4_stage4_floor") == 0
    planned = {
        c["arm_id"]: {token for token in c["command"] if token.startswith("+algorithm.")}
        for c in json.loads((out / "plan_commands.json").read_text(encoding="utf-8"))
    }
    assert planned["B1_periodic_stage4"] - planned["B1_periodic"] == {
        "+algorithm.job_execution_facts=true", "+algorithm.historical_trace_replay=true",
    }
    assert planned["B1_periodic"] - planned["B1_periodic_stage4"] == {
        "+algorithm.job_execution_facts=false", "+algorithm.historical_trace_replay=false",
    }


def test_print_effective_config_exposes_the_direct_run_stage4_discrepancy(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    out = tmp_path / "effective"
    assert _run_launcher(
        out, "phase3_pure_meta.json", "frontier", "--arms", "B1,B1_periodic_stage4", "--print-effective-config",
    ) == 0
    report = json.loads(capsys.readouterr().out)
    b1 = report["arms"]["B1"]["differs_from_direct_run"]
    stage4 = report["arms"]["B1_periodic_stage4"]["differs_from_direct_run"]
    for flag in ("job_execution_facts", "historical_trace_replay"):
        assert b1[flag] == {"direct_run": True, "arm": False}
        assert flag not in stage4
    assert not out.exists()
