"""Ascend 910B3 device isolation guards, npu-smi parser, and 3-stage pipeline profiler."""

from __future__ import annotations

import re
import subprocess
import threading
import os
import sys
from collections import Counter
from typing import Any

from .contracts import StageProfileSummary

PROTECTED_DEFAULT_DEVICES: tuple[int, ...] = (0, 1, 2, 3)


def parse_visible_devices(env_value: str | None) -> list[int]:
    """Parse ASCEND_RT_VISIBLE_DEVICES / NPU device list into integer device IDs."""
    if env_value is None:
        return []
    raw = env_value.strip()
    if not raw:
        return []
    devices: list[int] = []
    for part in raw.split(","):
        token = part.strip()
        if not token:
            continue
        if not re.fullmatch(r"\d+", token):
            raise ValueError(f"Invalid NPU device ID token: {token!r}")
        devices.append(int(token))
    return devices


def assert_isolated_devices(
    visible_devices: str | None,
    protected: tuple[int, ...] = PROTECTED_DEFAULT_DEVICES,
    allow_protected: bool = False,
    *,
    containerized: bool = False,
    host_device_id: int | None = None,
    exposed_device_nodes: int | None = None,
) -> list[int]:
    """Ensure Ascend execution targets explicit non-protected NPU devices."""
    devices = parse_visible_devices(visible_devices)
    if containerized:
        if host_device_id is None or exposed_device_nodes != 1 or host_device_id in protected:
            raise PermissionError("container must expose exactly one explicit non-protected host NPU device")
        if devices != [0]:
            raise PermissionError("single-device container must address its device as logical NPU 0")
        return devices
    if not devices:
        raise PermissionError(
            "ASCEND_RT_VISIBLE_DEVICES must explicitly list isolated NPU card(s) (e.g. '7' or '4,5,6,7')."
        )
    if not allow_protected:
        overlap = sorted(set(devices).intersection(protected))
        if overlap:
            raise PermissionError(
                f"Refusing to touch protected NPU device(s) {overlap}; isolated evaluation only allows non-protected cards."
            )
    return devices


def select_non_smt_physical_cores(*, cpu_root: str | os.PathLike[str] = "/sys/devices/system/cpu", override: str | None = None) -> list[int]:
    """Choose one logical CPU per core, excluding sibling SMT threads when possible."""
    if override:
        values = [int(x.strip()) for x in override.split(",") if x.strip()]
        if not values or any(value < 0 for value in values):
            raise ValueError("CPU override must contain non-negative integer IDs")
        return sorted(set(values))
    if not sys.platform.startswith("linux"):
        return []
    root = os.fspath(cpu_root)
    groups: dict[str, list[int]] = {}
    for name in os.listdir(root):
        if not re.fullmatch(r"cpu\d+", name):
            continue
        cpu = int(name[3:])
        topology = os.path.join(root, name, "topology")
        try:
            with open(os.path.join(topology, "core_id"), encoding="ascii") as handle:
                core = handle.read().strip()
            with open(os.path.join(topology, "physical_package_id"), encoding="ascii") as handle:
                package = handle.read().strip()
        except OSError:
            core, package = str(cpu), "0"
        groups.setdefault(f"{package}:{core}", []).append(cpu)
    return sorted(min(values) for values in groups.values())


def parse_npu_smi_processes(npu_smi_output: str, device_id: int | None = None) -> list[dict[str, int]]:
    """Parse process rows from npu-smi output without depending on driver formatting."""
    processes: list[dict[str, int]] = []
    current_device: int | None = None
    for line in npu_smi_output.splitlines():
        device = re.search(r"(?:NPU|Device)\s*[:|]?\s*(\d+)", line, re.I)
        if device:
            current_device = int(device.group(1))
        match = re.search(r"\b(\d{2,})\b.*?\b(\d+)\s*(?:MB|MiB)\b", line, re.I)
        if match and current_device is not None and (device_id is None or current_device == device_id):
            processes.append({"device_id": current_device, "pid": int(match.group(1)), "memory_mb": int(match.group(2))})
    return processes


def parse_npu_smi_memory(npu_smi_output: str, device_id: int) -> dict[str, int] | None:
    """Extract HBM used_mb and total_mb for a given NPU ID from `npu-smi info` output."""
    lines = npu_smi_output.splitlines()
    for idx, line in enumerate(lines):
        # Match header row: "| 7     910B3               | OK            | ..."
        head_match = re.match(r"^\|\s*(\d+)\s+[A-Za-z0-9_-]+\s*\|", line)
        if not head_match or int(head_match.group(1)) != device_id:
            continue
        # Process detail row typically follows immediately on the next line.
        search_block = "\n".join(lines[idx : idx + 3])
        matches = re.findall(r"(\d+)\s*/\s*(\d+)", search_block)
        if matches:
            # In Huawei npu-smi info, the last `used / total` pair on the chip status line is HBM-Usage (MB).
            used_str, total_str = matches[-1]
            return {"device_id": device_id, "used_mb": int(used_str), "total_mb": int(total_str)}
    return None


def query_npu_smi_memory(device_id: int, timeout_sec: float = 5.0) -> dict[str, int] | None:
    """Run `npu-smi info` safely on Ascend hosts and parse HBM usage for device_id."""
    try:
        proc = subprocess.run(
            ["npu-smi", "info"],
            capture_output=True,
            text=True,
            timeout=timeout_sec,
            check=False,
        )
    except (FileNotFoundError, subprocess.SubprocessError):
        return None
    if proc.returncode != 0:
        return None
    return parse_npu_smi_memory(proc.stdout, device_id)


class StageTimingTracker:
    """Thread-safe rolling tracker for Stage 0/1/2 timings and optional NPU profiler ops."""

    def __init__(self, device_name: str = "Ascend910B3", profiler_source: str = "stage_timer"):
        self._lock = threading.Lock()
        self.device_name = device_name
        self.profiler_source = profiler_source
        self._stage0_ms: list[float] = []
        self._stage1_ms: list[float] = []
        self._stage2_ms: list[float] = []
        self._total_ms: list[float] = []
        self._op_totals_ms: Counter[str] = Counter()
        self._peak_hbm_mb: float | None = None

    def record(
        self,
        stage0_ms: float,
        stage1_ms: float,
        stage2_ms: float,
        total_ms: float | None = None,
        op_timings_ms: dict[str, float] | None = None,
        peak_hbm_mb: float | None = None,
    ) -> None:
        measured_total = total_ms if total_ms is not None else (stage0_ms + stage1_ms + stage2_ms)
        with self._lock:
            self._stage0_ms.append(max(0.0, stage0_ms))
            self._stage1_ms.append(max(0.0, stage1_ms))
            self._stage2_ms.append(max(0.0, stage2_ms))
            self._total_ms.append(max(0.0, measured_total))
            if op_timings_ms:
                for name, val in op_timings_ms.items():
                    self._op_totals_ms[name] += max(0.0, float(val))
            if peak_hbm_mb is not None:
                self._peak_hbm_mb = max(self._peak_hbm_mb or 0.0, float(peak_hbm_mb))

    def record_torch_npu_profiler(self, prof: Any) -> None:
        """Ingest key_averages from a 3-step torch_npu.profiler session if available."""
        try:
            averages = prof.key_averages()
        except Exception:
            return
        op_map: dict[str, float] = {}
        for event in averages:
            name = getattr(event, "key", None)
            if not name:
                continue
            npu_us = float(getattr(event, "npu_time_total", 0.0) or getattr(event, "self_npu_time_total", 0.0) or 0.0)
            cpu_us = float(getattr(event, "cpu_time_total", 0.0) or 0.0)
            us = npu_us if npu_us > 0 else cpu_us
            if us > 0:
                op_map[str(name)] = op_map.get(str(name), 0.0) + (us / 1000.0)
        if op_map:
            with self._lock:
                self.profiler_source = "torch_npu.profiler"
                for k, v in op_map.items():
                    self._op_totals_ms[k] += v

    def summary(self, top_k: int = 5) -> StageProfileSummary:
        with self._lock:
            s0 = sum(self._stage0_ms)
            s1 = sum(self._stage1_ms)
            s2 = sum(self._stage2_ms)
            tot = sum(self._total_ms)
            denom = tot if tot > 1e-9 else max(1e-9, s0 + s1 + s2)
            stage_sum = s0 + s1 + s2
            gap = max(0.0, denom - stage_sum)
            if stage_sum <= 1e-9:
                s0_pct = s1_pct = s2_pct = gap_pct = 0.0
            else:
                s0_pct = round((s0 / denom) * 100.0, 2)
                s1_pct = round((s1 / denom) * 100.0, 2)
                s2_pct = round((s2 / denom) * 100.0, 2)
                gap_pct = round((gap / denom) * 100.0, 2)

            total_op_ms = sum(self._op_totals_ms.values()) or 1.0
            top_ops = [
                {
                    "name": name,
                    "total_ms": round(val, 3),
                    "share_pct": round((val / total_op_ms) * 100.0, 2),
                }
                for name, val in self._op_totals_ms.most_common(top_k)
            ]
            return StageProfileSummary(
                stage0_frontend_pct=s0_pct,
                stage1_talker_pct=s1_pct,
                stage2_vocoder_pct=s2_pct,
                host_dispatch_gap_pct=gap_pct,
                top_ops=top_ops,
                peak_hbm_mb=self._peak_hbm_mb,
                device_name=self.device_name,
                profiler_source=self.profiler_source,
            )
