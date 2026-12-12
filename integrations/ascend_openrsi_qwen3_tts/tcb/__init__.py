"""Trusted Computing Base (TCB): isolated sandbox, workspace layout, hygiene, evaluator, and runner."""

from .hygiene import describe_bottleneck_shift, detect_dominant_bottleneck, prune_old_artifacts, wait_for_npu_memory_clear
from .anti_cheat import tree_inventory, validate_candidate_scope, verify_sha256_manifest
from .long_horizon_runner import CandidateProposal, LongHorizonConfig, LongHorizonRunner
from .sandbox import GitPatchSandbox, IsolatedServerProcess
from .sealed_evaluator import calibrate_b0, compare_against_b0, evaluate_protocol, evaluate_rps_ladder, evaluate_server, load_b0_baseline
from .workspace_layout import OpenRSIWorkspaceLayout

__all__ = [
    "CandidateProposal",
    "GitPatchSandbox",
    "IsolatedServerProcess",
    "LongHorizonConfig",
    "LongHorizonRunner",
    "OpenRSIWorkspaceLayout",
    "calibrate_b0",
    "compare_against_b0",
    "evaluate_protocol",
    "load_b0_baseline",
    "describe_bottleneck_shift",
    "detect_dominant_bottleneck",
    "evaluate_rps_ladder",
    "evaluate_server",
    "prune_old_artifacts",
    "wait_for_npu_memory_clear",
    "tree_inventory",
    "validate_candidate_scope",
    "verify_sha256_manifest",
]
