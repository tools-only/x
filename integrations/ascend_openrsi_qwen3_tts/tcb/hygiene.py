"""24-hour hardware/disk hygiene guards and bottleneck-shift diagnostics."""

from __future__ import annotations

import shutil
import time
from pathlib import Path
from typing import Any, Callable

from ..contracts import StageProfileSummary
from ..npu_profiler import parse_npu_smi_processes, query_npu_smi_memory


def wait_for_npu_memory_clear(
    device_id: int,
    *,
    max_used_mb: int = 2048,
    timeout_sec: float = 15.0,
    poll_sec: float = 0.5,
    query_fn: Callable[[int], dict[str, int] | None] = query_npu_smi_memory,
    process_fn: Callable[[int], list[dict[str, int]]] | None = None,
) -> tuple[bool, dict[str, int] | None]:
    """Poll single isolated NPU card HBM until used_mb <= max_used_mb or timeout."""
    deadline = time.monotonic() + max(0.0, timeout_sec)
    last_info: dict[str, int] | None = None
    while True:
        info = query_fn(device_id)
        last_info = info
        processes = process_fn(device_id) if process_fn is not None else []
        if info is not None and int(info.get("used_mb", 0)) <= max_used_mb and not processes:
            return True, info
        if time.monotonic() >= deadline:
            return False, last_info
        time.sleep(max(0.01, poll_sec))


def prune_old_artifacts(
    artifacts_dir: str | Path,
    *,
    keep_recent: int = 10,
    protected_names: set[str] | None = None,
) -> list[str]:
    """Delete oldest round directories beyond keep_recent while preserving protected ones."""
    root = Path(artifacts_dir)
    if not root.is_dir():
        return []
    protected = protected_names or set()
    candidates = [
        entry
        for entry in root.iterdir()
        if entry.is_dir() and entry.name not in protected
    ]
    candidates.sort(key=lambda p: (p.stat().st_mtime, p.name))
    excess = len(candidates) - max(0, keep_recent)
    if excess <= 0:
        return []
    pruned: list[str] = []
    for old_dir in candidates[:excess]:
        shutil.rmtree(old_dir, ignore_errors=True)
        pruned.append(old_dir.name)
    return pruned


def detect_dominant_bottleneck(profile: StageProfileSummary | None) -> tuple[str, float]:
    """Identify the highest-cost pipeline stage from StageProfileSummary."""
    if profile is None:
        return "unknown", 0.0
    stages = {
        "stage0_frontend": float(profile.stage0_frontend_pct),
        "stage1_talker": float(profile.stage1_talker_pct),
        "stage2_vocoder": float(profile.stage2_vocoder_pct),
        "host_dispatch_gap": float(profile.host_dispatch_gap_pct),
    }
    dominant = max(stages.items(), key=lambda kv: kv[1])
    return dominant[0], round(dominant[1], 2)


def describe_bottleneck_shift(
    prev_profile: StageProfileSummary | None,
    next_profile: StageProfileSummary | None,
) -> dict[str, Any]:
    """Compare consecutive profiles and emit actionable focus shift guidance."""
    prev_stage, prev_pct = detect_dominant_bottleneck(prev_profile)
    next_stage, next_pct = detect_dominant_bottleneck(next_profile)
    shifted = prev_stage != "unknown" and next_stage != "unknown" and prev_stage != next_stage
    focus_map = {
        "stage0_frontend": "Optimize Stage 0 text tokenization, speaker feature caching, or CPU thread affinity.",
        "stage1_talker": "Optimize Stage 1 autoregressive Talker LM (ACLGraph, KV layout, fused RMSNorm/Attention).",
        "stage2_vocoder": "Optimize Stage 2 Code2Wav vocoder (chunk streaming overlap, Conv1d fusion, graph capture).",
        "host_dispatch_gap": "Eliminate Python host-device synchronization (.item()/.cpu()), busy waits, and D2H copies.",
        "unknown": "Capture a fresh 3-step stage/NPU profile before proposing architectural edits.",
    }
    return {
        "previous_stage": prev_stage,
        "previous_pct": prev_pct,
        "dominant_stage": next_stage,
        "dominant_pct": next_pct,
        "shifted": shifted,
        "guidance": focus_map.get(next_stage, focus_map["unknown"]),
    }
