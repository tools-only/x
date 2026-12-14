"""Owned process lifecycle with bounded cleanup and standby selection."""

from __future__ import annotations

import os
import json
import shutil
import signal
import subprocess
import tempfile
import sys
import threading
import time
from pathlib import Path
from typing import Sequence
from urllib.request import urlopen

from ..npu_profiler import CpuContentionMonitor, assert_isolated_devices, select_non_smt_physical_cores
from .hygiene import wait_for_npu_memory_clear


def verify_overlay_imports(python_executable: str, candidate_dir: str | Path, packages: Sequence[str]) -> tuple[bool, dict[str, str]]:
    candidate = Path(candidate_dir).resolve()
    env = dict(os.environ, PYTHONPATH=os.pathsep.join(filter(None, (str(candidate), os.environ.get("PYTHONPATH", "")))), PYTHONDONTWRITEBYTECODE="1")
    script = """import importlib.util, json, sys
result = {}
for name in sys.argv[1:]:
    spec = importlib.util.find_spec(name)
    result[name] = str(spec.origin) if spec and spec.origin else 'missing'
print(json.dumps(result))
"""
    proc = subprocess.run([python_executable, "-B", "-c", script, *packages], env=env, capture_output=True, text=True, check=True)
    origins = json.loads(proc.stdout)
    return all(Path(origin).resolve().is_relative_to(candidate) for origin in origins.values()), origins


class ServerLifecycleManager:
    def __init__(self, cmd, *, base_url, device_id=5, cwd=None, startup_timeout_sec=180.0, clear_fn=wait_for_npu_memory_clear, cores=None, pythonpath_prepend: Sequence[str | Path] = (), extra_env: dict[str, str] | None = None, verify_overlay_packages: Sequence[str] = ()):
        assert_isolated_devices(str(device_id))
        self.cmd, self.base_url, self.device_id = list(cmd), base_url, device_id
        self.host_device_id = int(os.environ["OPENRSI_ISOLATED_CONTAINER_HOST_NPU"]) if device_id == 0 else device_id
        self.cwd, self.startup_timeout_sec = cwd, startup_timeout_sec
        self.pythonpath_prepend = tuple(Path(p).resolve() for p in pythonpath_prepend)
        self.extra_env = extra_env or {}
        self.verify_overlay_packages = tuple(verify_overlay_packages)
        if "ASCEND_RT_VISIBLE_DEVICES" in self.extra_env:
            raise ValueError("extra_env cannot override ASCEND_RT_VISIBLE_DEVICES")
        self.clear_fn = clear_fn
        self.cores = select_non_smt_physical_cores() if cores is None else cores
        self.states, self.errors = [], []
        self.proc = None
        self.cache = None
        self.log = None
        self.monitor = CpuContentionMonitor(self.cores, owned_ticks_reader=self._owned_ticks)
        self.stopped = threading.Event()
        self.thread = None
        self.measuring = False
        self._monitor_lock = threading.Lock()

    def _owned_ticks(self):
        if self.proc is None or os.name != "posix":
            return {}
        own = {}
        for path in Path("/proc").glob("[0-9]*/task/[0-9]*/stat"):
            try:
                text = path.read_text()
                values = text[text.rfind(")") + 2:].split()
                if int(values[2]) == self.proc.pid:
                    cpu = int(values[36])
                    own[cpu] = own.get(cpu, 0) + int(values[11]) + int(values[12])
            except (OSError, ValueError, IndexError):
                continue
        return own

    @property
    def contention(self):
        return self.monitor.summary()

    def begin_measurement(self):
        with self._monitor_lock:
            self.monitor.values.clear()
            self.monitor.previous = None
            self.monitor.previous_owned_by_cpu = {}
            self.monitor.errors = 0
            self.monitor.sample()
            self.measuring = True

    def end_measurement(self):
        with self._monitor_lock:
            self.monitor.sample()
            self.measuring = False

    def profile_summary(self):
        from ..npu_profiler import parse_stage_profile_log
        self.log.flush()
        return parse_stage_profile_log((self.cache / "server.log").read_text(encoding="utf-8", errors="replace"))

    def _clear(self):
        ok, info = self.clear_fn(self.host_device_id, max_used_mb=256)
        if not ok:
            raise InfrastructureError("PRE_CLEAN", f"card {self.device_id} did not clear: {info}")

    def __enter__(self):
        if self.verify_overlay_packages:
            if not self.pythonpath_prepend:
                raise ValueError("overlay verification requires pythonpath_prepend")
            executable = self.cmd[0] if Path(self.cmd[0]).name.startswith("python") else sys.executable
            ok, origins = verify_overlay_imports(executable, self.pythonpath_prepend[0], self.verify_overlay_packages)
            if not ok:
                raise InfrastructureError("SPAWN", f"overlay import mismatch: {origins}")
        self.states.append("PRE_CLEAN")
        self._clear()
        self.states.append("SPAWN")
        self.cache = Path(tempfile.mkdtemp(prefix="openrsi-cache-"))
        self.log = open(self.cache / "server.log", "wb")
        env = dict(os.environ, **self.extra_env, ASCEND_RT_VISIBLE_DEVICES=str(self.device_id), PYTHONDONTWRITEBYTECODE="1", TORCHINDUCTOR_CACHE_DIR=str(self.cache / "inductor"), TRITON_CACHE_DIR=str(self.cache / "triton"), ASCEND_CACHE_PATH=str(self.cache / "ascend"))
        if self.pythonpath_prepend:
            env["PYTHONPATH"] = os.pathsep.join(filter(None, (*map(str, self.pythonpath_prepend), env.get("PYTHONPATH", ""))))
        cmd = self.cmd
        if os.name == "posix" and self.cores:
            cmd = ["taskset", "-c", ",".join(map(str, self.cores)), *cmd]
        kwargs = {"start_new_session": True} if os.name == "posix" else {"creationflags": subprocess.CREATE_NEW_PROCESS_GROUP}
        try:
            self.proc = subprocess.Popen(cmd, cwd=self.cwd, env=env, stdout=self.log, stderr=self.log, **kwargs)
        except OSError as exc:
            self.log.close()
            shutil.rmtree(self.cache)
            raise InfrastructureError("SPAWN", str(exc)) from exc
        self.states.append("WAIT_READY")
        deadline = time.monotonic() + self.startup_timeout_sec
        try:
            while time.monotonic() < deadline:
                if self.proc.poll() is not None:
                    raise InfrastructureError("WAIT_READY", "server exited during startup")
                try:
                    with urlopen(self.base_url + "/health", timeout=1.0) as response:
                        if response.status == 200:
                            break
                except OSError:
                    pass
                self.stopped.wait(0.1)
            else:
                raise InfrastructureError("WAIT_READY", "server readiness timeout")
            self.states.append("MONITORED_RUN")
            self.thread = threading.Thread(target=self._watch, daemon=True)
            self.thread.start()
            return self
        except BaseException:
            self.__exit__(None, None, None)
            raise

    def _watch(self):
        while not self.stopped.wait(1.0):
            with self._monitor_lock:
                if self.measuring:
                    self.monitor.sample()
            if self.proc.poll() is not None or (self.cache / "server.log").stat().st_size > 256 * 1024 * 1024:
                self.errors.append("server_dead_or_log_limit")
                self._terminate_group()
                return
            try:
                with urlopen(self.base_url + "/health", timeout=2.0) as response:
                    if response.status != 200:
                        self.errors.append("server_stalled")
                        self._terminate_group()
                        return
            except OSError:
                self.errors.append("server_stalled")
                self._terminate_group()
                return

    def _terminate_group(self):
        if self.proc is None:
            return
        if os.name == "posix":
            try:
                os.killpg(self.proc.pid, signal.SIGTERM)
                self.proc.wait(timeout=5)
                # A leader can exit before its descendants; kill the owned group too.
                try:
                    os.killpg(self.proc.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
            except subprocess.TimeoutExpired:
                os.killpg(self.proc.pid, signal.SIGKILL)
                self.proc.wait(timeout=5)
            except ProcessLookupError:
                pass
        elif self.proc.poll() is None:
            self.proc.terminate()
            try:
                self.proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                self.proc.kill()
                self.proc.wait(timeout=5)

    def __exit__(self, *_):
        self.stopped.set()
        if self.thread:
            self.thread.join(timeout=8.0)
        self.states.append("TEARDOWN")
        self._terminate_group()
        if self.log:
            self.log.close()
        self.states.append("POST_VERIFY")
        try:
            self._clear()
        finally:
            if self.cache:
                shutil.rmtree(self.cache)
        if self.errors:
            raise InfrastructureError("MONITORED_RUN", ";".join(self.errors))


def record_device_failure(ledger):
    ledger.consecutive_hw_failures += 1
    if ledger.active_sealed_device == 5 and ledger.consecutive_hw_failures >= 2:
        ledger.quarantined_devices.append(5)
        ledger.active_sealed_device = 7
        ledger.consecutive_hw_failures = 0


class InfrastructureError(RuntimeError):
    def __init__(self, phase: str, message: str | None = None):
        self.phase = phase
        super().__init__(message or phase)


class FailoverLifecycleFactory:
    """Creates a fresh isolated manager, retries card 7 once after card 5 infrastructure failures."""
    retry_failed_repetitions = True
    def __init__(self, cmd, *, base_url, ledger, manager_factory=ServerLifecycleManager, **kwargs):
        self.cmd, self.base_url, self.ledger = list(cmd), base_url, ledger
        self.manager_factory, self.kwargs = manager_factory, kwargs

    def __call__(self, repetition, seed, mode):
        del repetition, seed, mode
        from contextlib import contextmanager

        @contextmanager
        def run():
            # Only startup can be retried by a context manager. Mid-run failures
            # invalidate the repetition and propagate to the evaluator.
            for attempt in range(3):
                device = self.ledger.active_sealed_device
                manager = self.manager_factory(cmd=self.cmd, base_url=self.base_url, device_id=device, **self.kwargs)
                try:
                    manager.__enter__()
                except InfrastructureError:
                    record_device_failure(self.ledger)
                    if device != 5 or attempt == 2:
                        raise
                    continue
                break
            try:
                yield manager
            except BaseException as exc:
                try:
                    manager.__exit__(type(exc), exc, exc.__traceback__)
                except InfrastructureError:
                    record_device_failure(self.ledger)
                    raise
                if isinstance(exc, InfrastructureError):
                    record_device_failure(self.ledger)
                raise
            else:
                try:
                    manager.__exit__(None, None, None)
                except InfrastructureError:
                    record_device_failure(self.ledger)
                    raise
                self.ledger.consecutive_hw_failures = 0
        return run()
