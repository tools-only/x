"""Multi-package overlay setup and long-horizon execution."""

from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
from pathlib import Path

from .. import protocol
from ..audio_metrics import OpenAIASRHttpJudge
from ..contracts import EvalResult
from ..datasets.seed_tts import load_seed_tts_en_parquet
from .anti_cheat import validate_manifest_coverage, verify_sha256_manifest
from .lifecycle import FailoverLifecycleFactory, ServerLifecycleManager, verify_overlay_imports
from .long_horizon_runner import CandidateProposal, LongHorizonConfig, LongHorizonRunner
from .sealed_evaluator import evaluate_protocol, load_b0_baseline
from .workspace_layout import OpenRSIWorkspaceLayout, discover_package_sources, discover_package_versions
from .public_feedback import failure_family
from .cognitive_proposer import OpenRSICognitiveProposer


class SubprocessAgentProposer:
    def __init__(self, command: list[str], target_python: str = sys.executable):
        if not command:
            raise ValueError("agent command must be nonempty")
        self.command = command
        self.target_python = target_python

    def propose(self, ledger, layout, continuation_hint):
        round_dir = layout.artifacts_dir / f"round_{ledger.rounds_completed + 1:04d}"
        round_dir.mkdir(parents=True, exist_ok=True)
        prompt_path, output_path = round_dir / "agent_prompt.json", round_dir / "agent_proposal.json"
        experiments = layout.load_experiments()
        prompt = {
            "round_idx": ledger.rounds_completed + 1, "working_repo_dir": str(layout.working_repo_dir),
            "stack_manifest_path": str(layout.stack_manifest_path) if layout.stack_manifest_path.is_file() else None,
            "research_dir": str(layout.research_dir), "current_best_score": ledger.best_sealed_speedup,
            "last_dev_result": ledger.public_feedback.get("dev"),
            "last_sealed_result": ledger.public_feedback.get("sealed"),
            "b0_calibration_cv": ledger.public_feedback.get("b0_calibration_cv"),
            "last_experiment": ({**experiments[-1].to_dict(),
                                 "failure_signature": failure_family(experiments[-1].failure_signature)} if experiments else None),
            "profile_summary": ledger.latest_profile, "continuation_hint": continuation_hint,
        }
        prompt_path.write_text(json.dumps(prompt, indent=2) + "\n", encoding="utf-8")
        env = dict(os.environ, PYTHONDONTWRITEBYTECODE="1", OPENRSI_AGENT_PROMPT=str(prompt_path),
                   OPENRSI_AGENT_PROPOSAL=str(output_path), OPENRSI_WORKING_REPO=str(layout.working_repo_dir),
                   OPENRSI_RESEARCH_DIR=str(layout.research_dir), OPENRSI_STACK_MANIFEST=str(layout.stack_manifest_path))
        subprocess.run(self.command, cwd=layout.working_repo_dir, env=env, check=True)
        data = json.loads(output_path.read_text(encoding="utf-8"))
        usage = data.get("usage", {})
        if not isinstance(usage, dict) or any(type(usage.get(key, 0)) is not int or usage.get(key, 0) < 0
               for key in ("model_calls", "input_tokens", "output_tokens")):
            raise ValueError("invalid agent usage")
        return CandidateProposal(hypothesis=data["hypothesis"], reproduction=data.get("reproduction", {}),
                                 request_stop=data.get("stop_requested", False), stop_reason=data.get("stop_reason"), usage=usage)


def main() -> None:
    parser = argparse.ArgumentParser()
    sub = parser.add_subparsers(dest="command", required=True)
    init = sub.add_parser("init-workspace")
    init.add_argument("--workspace-root", required=True)
    init.add_argument("--packages", nargs="+", required=True, help="name=path or name=auto")
    init.add_argument("--readonly-packages", nargs="*", default=["torch_npu", "transformers"])
    init.add_argument("--scope-profile", choices=list(protocol.SCOPE_PROFILES), default="full_stack")
    init.add_argument("--target-python", default=sys.executable)
    verify = sub.add_parser("verify-overlay")
    verify.add_argument("--candidate-dir", required=True)
    verify.add_argument("--target-python", default=sys.executable)
    verify.add_argument("--packages", nargs="+", required=True)
    run = sub.add_parser("run-loop")
    run.add_argument("--workspace-root", required=True)
    run.add_argument("--b0-baseline", required=True)
    run.add_argument("--scope-profile", choices=list(protocol.SCOPE_PROFILES), default="full_stack")
    run.add_argument("--dataset", required=True)
    run.add_argument("--asr-url", required=True)
    run.add_argument("--sha256-manifest", required=True)
    run.add_argument("--model-dir", required=True, help="Frozen model directory covered by the SHA-256 manifest")
    run.add_argument("--base-url", default="http://127.0.0.1:18085")
    run.add_argument("--server-command", required=True)
    run.add_argument("--proposer", choices=("subprocess", "cognitive"), default="subprocess")
    run.add_argument("--agent-command", help="JSON argv for the subprocess proposer")
    run.add_argument("--model", help="Model identifier for the cognitive proposer")
    run.add_argument("--api-base", help="OpenAI-compatible model endpoint for the cognitive proposer")
    run.add_argument("--agent-max-tokens", type=int, default=4096)
    run.add_argument("--agent-calls-per-round", type=int, default=12)
    run.add_argument("--agent-timeout-sec", type=int, default=300)
    run.add_argument("--target-python", default=sys.executable)
    run.add_argument("--server-cwd", help="Server launch directory (defaults to the candidate overlay)")
    run.add_argument("--max-rounds", type=int, default=100)
    run.add_argument("--max-wall-sec", type=float, default=86400)
    run.add_argument("--max-npu-sec", type=float)
    run.add_argument("--max-model-calls", type=int)
    args = parser.parse_args()

    if args.command == "init-workspace":
        requested = dict(item.split("=", 1) for item in args.packages)
        discovered = discover_package_sources([*([k for k, v in requested.items() if v == "auto"]), *args.readonly_packages], python_executable=args.target_python)
        editable = {name: discovered[name] if source == "auto" else Path(source) for name, source in requested.items() if source != "auto" or name in discovered}
        versions = discover_package_versions(args.readonly_packages, python_executable=args.target_python) if args.readonly_packages else {}
        readonly = {name: {"path": str(discovered[name]), "version": versions.get(name)} for name in args.readonly_packages if name in discovered}
        layout = OpenRSIWorkspaceLayout(args.workspace_root)
        sha = layout.initialize_from_packages(editable, readonly_packages=readonly, scope_profile=args.scope_profile)
        print(json.dumps({"baseline_commit": sha, "stack_manifest_path": str(layout.stack_manifest_path), "editable_packages": list(editable)}))
    elif args.command == "verify-overlay":
        ok, origins = verify_overlay_imports(args.target_python, args.candidate_dir, args.packages)
        print(json.dumps({"valid": ok, "origins": origins}))
        if not ok:
            parser.exit(1)
    else:
        layout = OpenRSIWorkspaceLayout(args.workspace_root)
        if not layout.stack_manifest_path.is_file():
            parser.error("run-loop requires an initialized multi-package workspace")
        stack = json.loads(layout.stack_manifest_path.read_text(encoding="utf-8"))
        if stack["scope_profile"] != args.scope_profile:
            parser.error("scope profile differs from initialized workspace")
        if not args.dataset.endswith(".parquet"):
            parser.error("sealed execution requires the official hashed Parquet dataset")
        manifest = json.loads(Path(args.sha256_manifest).read_text(encoding="utf-8"))
        if not manifest or not verify_sha256_manifest(manifest, {key: key for key in manifest})[0]:
            parser.error("invalid sealed SHA-256 manifest")
        covered, missing = validate_manifest_coverage(manifest, args.model_dir, args.dataset,
            evaluator_files=list(Path(__file__).resolve().parents[1].rglob("*.py")))
        if not covered:
            parser.error(";".join(missing))
        prompts = load_seed_tts_en_parquet(args.dataset)
        baseline = load_b0_baseline(args.b0_baseline)
        server_command = json.loads(args.server_command)
        if args.proposer == "subprocess" and not args.agent_command:
            parser.error("--agent-command is required for the subprocess proposer")
        if args.proposer == "cognitive" and (not args.model or not args.api_base):
            parser.error("--model and --api-base are required for the cognitive proposer")
        packages = list(stack["editable_packages"])
        if not packages:
            parser.error("no editable packages in stack manifest")
        if "sglang_omni" not in packages:
            parser.error("run-loop requires an editable sglang_omni package")
        def evaluate(candidate: Path, *, sealed: bool, ledger=None) -> EvalResult:
            valid, errors = verify_sha256_manifest(manifest, {key: key for key in manifest})
            if not valid:
                raise RuntimeError("sealed asset changed: " + ";".join(errors))
            ok, origins = verify_overlay_imports(args.target_python, candidate, packages)
            if not ok:
                raise ValueError(f"overlay import mismatch: {origins}")
            lifecycle = (FailoverLifecycleFactory(server_command, base_url=args.base_url, ledger=ledger,
                pythonpath_prepend=(candidate,), cwd=args.server_cwd or str(candidate)) if sealed else
                lambda repetition, seed, mode: ServerLifecycleManager(server_command, base_url=args.base_url,
                    device_id=4, pythonpath_prepend=(candidate,), cwd=args.server_cwd or str(candidate)))
            result = evaluate_protocol(args.base_url, prompts, b0_baseline=baseline,
                profile="openrsi_sealed" if sealed else "dev_fast", asr_judge=OpenAIASRHttpJudge(args.asr_url) if sealed else None,
                api_style="sglang_omni", server_lifecycle_factory=lifecycle)
            valid, errors = verify_sha256_manifest(manifest, {key: key for key in manifest})
            if not valid:
                raise RuntimeError("sealed asset changed: " + ";".join(errors))
            return result
        runner = LongHorizonRunner(args.workspace_root, config=LongHorizonConfig(
            max_rounds=args.max_rounds, max_wall_sec=args.max_wall_sec, scope_profile=args.scope_profile,
            max_npu_sec=args.max_npu_sec, max_model_calls=args.max_model_calls,
            b0_calibration_cv=baseline.get("cv")))
        if args.proposer == "cognitive":
            proposer = OpenRSICognitiveProposer(model=args.model, api_base=args.api_base,
                scope_profile=args.scope_profile, target_python=args.target_python,
                max_tokens=args.agent_max_tokens, max_calls_per_round=args.agent_calls_per_round,
                timeout_sec=args.agent_timeout_sec, max_model_calls=args.max_model_calls)
        else:
            proposer = SubprocessAgentProposer(json.loads(args.agent_command), args.target_python)
        try:
            ledger = runner.run(proposer,
                eval_dev_fn=lambda candidate, round_dir: evaluate(candidate, sealed=False),
                eval_sealed_fn=lambda candidate, diff, round_dir: evaluate(candidate, sealed=True, ledger=runner.ledger))
        finally:
            if isinstance(proposer, OpenRSICognitiveProposer):
                proposer.close()
        print(json.dumps(ledger.to_dict(), indent=2))


if __name__ == "__main__":
    main()
