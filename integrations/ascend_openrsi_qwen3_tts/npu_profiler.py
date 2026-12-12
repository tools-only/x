"""Ascend 910B3 device isolation guards, npu-smi parser, and 3-stage pipeline profiler."""

from __future__ import annotations

import re
import os
import glob
import time
from pathlib import Path
import subprocess
import threading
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
) -> list[int]:
    """Ensure Ascend execution targets explicit non-protected NPU devices."""
    devices = parse_visible_devices(visible_devices)
    if not devices:
        raise PermissionError(
            "ASCEND_RT_VISIBLE_DEVICES must explicitly list isolated NPU card(s) (e.g. '7' or '4,5,6,7')."
        )
    overlap = sorted(set(devices).intersection(set(protected) | set(PROTECTED_DEFAULT_DEVICES)))
    host = os.environ.get("OPENRSI_ISOLATED_CONTAINER_HOST_NPU", "")
    nodes = glob.glob("/dev/davinci[0-9]*")
    container_ok = devices == [0] and host.isdigit() and int(host) not in PROTECTED_DEFAULT_DEVICES and len(nodes) == 1
    if overlap and not container_ok:
        raise PermissionError(
            f"Refusing to touch protected NPU device(s) {overlap}; isolated evaluation only allows non-protected cards."
        )
    return devices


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

    def summary(self, top_k: int = 15) -> StageProfileSummary:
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


def parse_npu_smi_processes(npu_smi_output: str, device_id: int) -> list[int]:
    pids = []
    process_table = False
    for line in npu_smi_output.splitlines():
        if "Process id" in line or "Process ID" in line or "PID" in line:
            process_table = True
        if not process_table:
            continue
        match = re.match(r"^\|\s*(\d+)\s+(\d+)\s*\|?\s+(\d+)\s+", line)
        if match and int(match.group(1)) == device_id:
            pids.append(int(match.group(3)))
    return sorted(set(pids))


def select_non_smt_physical_cores(count: int = 16, override_spec: str | None = None) -> list[int]:
    if override_spec:
        result = []
        for part in override_spec.split(","):
            limits = part.split("-")
            result.extend(range(int(limits[0]), int(limits[-1]) + 1))
        return sorted(set(result))
    if os.name != "posix" or not Path("/sys/devices/system/cpu").exists():
        return []
    cores = {}
    available = os.sched_getaffinity(0)
    for cpu in sorted(available):
        topology = Path(f"/sys/devices/system/cpu/cpu{cpu}/topology")
        key = ((topology / "physical_package_id").read_text().strip(), (topology / "core_id").read_text().strip())
        cores.setdefault(key, cpu)
    return list(cores.values())[:count]


class CpuContentionMonitor:
    def __init__(self, cores: list[int], stat_reader=None, owned_ticks_reader=None):
        self.cores = cores
        self.owned_ticks_reader = owned_ticks_reader
        self.previous_owned_ticks = None
        self.previous_owned_by_cpu = {}
        self.supported = stat_reader is not None or os.name == "posix" and Path("/proc/stat").is_file()
        self.stat_reader = stat_reader or (lambda: Path("/proc/stat").read_text())
        self.values = []
        self.errors = 0
        self.previous = None

    def sample(self):
        if not self.supported:
            return
        try:
            current = {}
            for line in self.stat_reader().splitlines():
                parts = line.split()
                if parts and re.fullmatch(r"cpu\d+", parts[0]):
                    nums = [int(x) for x in parts[1:]]
                    current[int(parts[0][3:])] = (sum(nums), nums[3] + (nums[4] if len(nums) > 4 else 0))
            owned_by_cpu = self.owned_ticks_reader() if self.owned_ticks_reader else {}
            if isinstance(owned_by_cpu, int):
                owned_by_cpu = {self.cores[0]: owned_by_cpu} if self.cores else {}
            if self.previous:
                foreign = 0.0
                for cpu, (total, idle) in current.items():
                    if cpu not in self.cores or cpu not in self.previous:
                        continue
                    old_total, old_idle = self.previous[cpu]
                    delta = total - old_total
                    if delta > 0:
                        busy = max(0.0, delta - (idle - old_idle))
                        own = max(0, owned_by_cpu.get(cpu, 0) - self.previous_owned_by_cpu.get(cpu, 0))
                        foreign += max(0.0, busy - own) / delta
                self.values.append(foreign)
            self.previous_owned_by_cpu = owned_by_cpu
            self.previous = current
        except (OSError, ValueError, IndexError):
            self.errors += 1

    def summary(self):
        from .contracts import ContentionSummary
        return ContentionSummary(len(self.values), self.errors, max(self.values, default=0.0), sum(self.values) / len(self.values) if self.values else 0.0, self.supported)


def parse_stage_profile_log(log_text: str) -> StageProfileSummary | None:
    """Parse the latest structured timing record from SGLang-Omni logs."""
    import json
    latest = None
    for line in log_text.splitlines():
        try:
            record = json.loads(line)
        except (ValueError, TypeError):
            continue
        if not all(key in record for key in ("stage0_ms", "stage1_ms", "stage2_ms")):
            continue
        latest = record
    if latest is None:
        return None
    s0, s1, s2 = (max(0.0, float(latest[k])) for k in ("stage0_ms", "stage1_ms", "stage2_ms"))
    total = max(float(latest.get("total_ms", s0 + s1 + s2)), 1e-9)
    ops = latest.get("top_ops", [])
    return StageProfileSummary(s0 / total * 100, s1 / total * 100, s2 / total * 100,
        max(0.0, total - s0 - s1 - s2) / total * 100,
        list(ops)[:15], latest.get("peak_hbm_mb"), str(latest.get("device", "SGLang-Omni")), "sglang_omni_stage_log")


def parse_torch_npu_top_ops(profiler: Any, top_k: int = 15) -> list[dict[str, Any]]:
    values = []
    for event in profiler.key_averages():
        total = float(getattr(event, "npu_time_total", 0) or getattr(event, "self_npu_time_total", 0) or 0) / 1000
        if total > 0:
            values.append((str(getattr(event, "key", "unknown")), total))
    denominator = sum(value for _, value in values) or 1.0
    return [{"name": name, "total_ms": round(value, 3), "share_pct": round(value / denominator * 100, 2)} for name, value in sorted(values, key=lambda pair: pair[1], reverse=True)[:top_k]]
