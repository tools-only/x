"""Process-group and git-worktree sandbox isolation for Ascend 910B3 safety."""

from __future__ import annotations

import http.client
import os
import shutil
import signal
import subprocess
import time
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

from ..npu_profiler import (
    PROTECTED_DEFAULT_DEVICES,
    assert_isolated_devices,
    query_npu_smi_memory,
)


class IsolatedServerProcess:
    """Manages an isolated TTS server subprocess without affecting protected NPU cards."""

    def __init__(
        self,
        cmd: list[str],
        *,
        health_url: str,
        cwd: str | Path | None = None,
        env: dict[str, str] | None = None,
        isolated_devices: str | None = None,
        protected_devices: tuple[int, ...] = PROTECTED_DEFAULT_DEVICES,
        allow_protected: bool = False,
        startup_timeout_sec: float = 30.0,
    ):
        self.cmd = list(cmd)
        self.health_url = health_url
        self.cwd = str(cwd) if cwd is not None else None
        self.startup_timeout_sec = startup_timeout_sec
        self.devices: list[int] = []
        proc_env = dict(os.environ)
        if env:
            proc_env.update(env)
        if isolated_devices is not None:
            self.devices = assert_isolated_devices(
                isolated_devices,
                protected=protected_devices,
                allow_protected=allow_protected,
            )
            proc_env["ASCEND_RT_VISIBLE_DEVICES"] = ",".join(str(d) for d in self.devices)
        self.env = proc_env
        self._proc: subprocess.Popen[str] | None = None
        self._pgid: int | None = None

    @property
    def pid(self) -> int | None:
        return self._proc.pid if self._proc is not None else None

    def start(self) -> None:
        if self._proc is not None:
            raise RuntimeError("IsolatedServerProcess already started")
        kwargs: dict[str, Any] = {
            "cwd": self.cwd,
            "env": self.env,
            "stdout": subprocess.PIPE,
            "stderr": subprocess.PIPE,
            "text": True,
        }
        if os.name == "nt":
            kwargs["creationflags"] = subprocess.CREATE_NEW_PROCESS_GROUP
        else:
            kwargs["start_new_session"] = True
        self._proc = subprocess.Popen(self.cmd, **kwargs)
        if os.name != "nt":
            try:
                self._pgid = os.getpgid(self._proc.pid)
            except OSError:
                self._pgid = self._proc.pid
        self._wait_for_health()

    def _wait_for_health(self) -> None:
        parsed = urlparse(self.health_url)
        host = parsed.hostname or "127.0.0.1"
        port = parsed.port or (443 if parsed.scheme == "https" else 80)
        path = parsed.path or "/health"
        deadline = time.monotonic() + self.startup_timeout_sec
        last_error = ""
        while time.monotonic() < deadline:
            if self._proc is not None and self._proc.poll() is not None:
                stderr = ""
                if self._proc.stderr is not None:
                    stderr = self._proc.stderr.read()[-1000:]
                raise RuntimeError(f"Server exited early with code {self._proc.returncode}: {stderr}")
            try:
                conn = http.client.HTTPConnection(host, port, timeout=1.5)
                conn.request("GET", path)
                resp = conn.getresponse()
                resp.read()
                conn.close()
                if resp.status == 200:
                    return
                last_error = f"HTTP {resp.status}"
            except OSError as exc:
                last_error = str(exc)
            time.sleep(0.1)
        self.stop()
        raise TimeoutError(f"Timed out waiting for {self.health_url}: {last_error}")

    def stop(self, timeout_sec: float = 5.0) -> dict[int, dict[str, int] | None]:
        """Terminate ONLY this tracked process group (never global pkill)."""
        if self._proc is not None:
            try:
                if self._proc.poll() is None:
                    if os.name == "nt":
                        self._proc.terminate()
                        try:
                            self._proc.wait(timeout=timeout_sec)
                        except subprocess.TimeoutExpired:
                            self._proc.kill()
                            self._proc.wait(timeout=timeout_sec)
                    else:
                        target_pgid = self._pgid or self._proc.pid
                        try:
                            os.killpg(target_pgid, signal.SIGTERM)
                        except ProcessLookupError:
                            pass
                        try:
                            self._proc.wait(timeout=timeout_sec)
                        except subprocess.TimeoutExpired:
                            try:
                                os.killpg(target_pgid, signal.SIGKILL)
                            except ProcessLookupError:
                                pass
                            self._proc.wait(timeout=timeout_sec)
            finally:
                if self._proc.stdout is not None:
                    self._proc.stdout.close()
                if self._proc.stderr is not None:
                    self._proc.stderr.close()
                self._proc = None
                self._pgid = None
        memory_status: dict[int, dict[str, int] | None] = {}
        for dev in self.devices:
            memory_status[dev] = query_npu_smi_memory(dev)
        return memory_status

    def __enter__(self) -> IsolatedServerProcess:
        self.start()
        return self

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        self.stop()


class GitPatchSandbox:
    """Applies and reverts candidate Git patches inside a dedicated target repository copy."""

    def __init__(self, target_dir: str | Path):
        self.target_dir = Path(target_dir).resolve()

    def clone_clean(self, source_dir: str | Path) -> Path:
        src = Path(source_dir).resolve()
        if self.target_dir.exists():
            shutil.rmtree(self.target_dir)
        subprocess.run(["git", "clone", "--local", str(src), str(self.target_dir)], check=True, capture_output=True, text=True)
        return self.target_dir

    def apply_patch(self, patch_text: str) -> None:
        subprocess.run(
            ["git", "apply", "--check", "-"],
            cwd=self.target_dir,
            input=patch_text,
            text=True,
            check=True,
            capture_output=True,
        )
        subprocess.run(
            ["git", "apply", "-"],
            cwd=self.target_dir,
            input=patch_text,
            text=True,
            check=True,
            capture_output=True,
        )

    def reset_clean(self) -> None:
        subprocess.run(["git", "reset", "--hard", "HEAD"], cwd=self.target_dir, check=True, capture_output=True, text=True)
        subprocess.run(["git", "clean", "-fd"], cwd=self.target_dir, check=True, capture_output=True, text=True)
