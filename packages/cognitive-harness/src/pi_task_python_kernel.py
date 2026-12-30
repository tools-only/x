"""Trusted host for one live Python kernel: a native CPython process that keeps its namespace between cells.

The guest program (the session prelude) runs on a worker thread of this process with the host's full library
ecosystem available. The channel back to the parent and its lifetime are unchanged from the WASI version:
  - The guest asks the host something by calling `_rpc`, which writes one event line to the real stdout and
    blocks until the parent's answer arrives on stdin. This is how a cell waits for an action without being
    restarted and replayed.
  - The process lives across cells. A cell's compute time is limited by a watchdog; time spent waiting for
    the parent does not count. Exceeding it ends the kernel: the next cell starts a new one, which restores
    the session's checkpoint. File descriptor 1 is pointed at devnull so stray prints cannot corrupt the
    protocol; only the host's duplicated handle reaches the parent.

Protocol with the parent process (one JSON object per line):
  parent -> host: {"type": "cell", "request": {...}} after "ready" or "done"; {"type": "reply", "data": {...}} after a
                  "request" event; {"type": "shutdown"}.
  host -> parent: {"event": "ready"}; {"event": "request", "data": {...}}; {"event": "done", "result": {...},
                  "metrics": {...}}; {"event": "dead", "error": str} (then the host exits).
"""
from __future__ import annotations

import importlib.util
import ctypes
import json
import os
from pathlib import Path
import queue
import sys
import threading
import time


def _load_runtime():
    path = Path(__file__).with_name("pi_task_python_runtime.py")
    spec = importlib.util.spec_from_file_location("pi_task_python_runtime", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


RUNTIME = _load_runtime()


def _append_tools_dir():
    tools_dir = os.environ.get("HARNESS_TOOLS_DIR")
    # Append, never prepend: a component named like a stdlib module must not shadow it.
    if tools_dir and os.path.isdir(tools_dir) and tools_dir not in sys.path:
        sys.path.append(tools_dir)


def _preload_harness_ctx():
    if "harness_ctx" in sys.modules:
        return
    if not (os.environ.get("HARNESS_CACHE_DIR") or os.environ.get("HARNESS_WORKSPACE")):
        return
    try:
        path = Path(__file__).with_name("harness_ctx.py")
        if not path.is_file():
            return
        spec = importlib.util.spec_from_file_location("harness_ctx", path)
        if spec is None or spec.loader is None:
            return
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        sys.modules["harness_ctx"] = module
    except Exception:
        pass


class CellTimeoutError(BaseException):
    """Soft compute timeout delivered to the active Python worker thread."""

    def __str__(self):
        return "compute soft-timeout exceeded"


class Kernel:
    def __init__(self, request: dict):
        runtime = RUNTIME.identity()
        if request.get("runtime") != runtime:
            raise RuntimeError("Saved Python runtime changed; publish a new tool version")
        self.limits = request["limits"]
        self.source = request["source"]
        self.incoming: "queue.Queue[dict]" = queue.Queue()
        self.emit_lock = threading.Lock()
        # Keep the protocol channel private: the guest's fd 1 becomes devnull.
        self.parent = os.fdopen(os.dup(1), "w", buffering=1, encoding="utf-8", newline="\n")
        devnull = os.open(os.devnull, os.O_WRONLY)
        os.dup2(devnull, 1)
        os.close(devnull)
        self.timer: threading.Timer | None = None
        self.hard_timer: threading.Timer | None = None
        self.worker_tid: int | None = None
        self.budget = self.limits["timeout_ms"] / 1000
        self.hard_budget = max(0.1, self.limits.get("hard_grace_ms", 5000) / 1000)
        self.soft_timed_out = False
        self.cell_started = None
        self.waited = 0.0
        self.compute_started = None
        self.mirror_generation: str | None = None

    def drop_evolved_modules(self):
        tools_dir = os.environ.get("HARNESS_TOOLS_DIR")
        if not tools_dir:
            return
        try:
            generation = Path(tools_dir, ".mirror_generation").read_text(encoding="utf-8")
        except OSError:
            return
        if generation == self.mirror_generation:
            return
        root = os.path.normcase(os.path.realpath(tools_dir)) + os.sep
        for name, module in list(sys.modules.items()):
            path = getattr(module, "__dict__", {}).get("__file__")
            # harness_ctx is the host's own file, not an evolving component, so it is exempt.
            if name == "harness_ctx" or not isinstance(path, str):
                continue
            if os.path.normcase(os.path.realpath(path)).startswith(root):
                sys.modules.pop(name, None)
        importlib.invalidate_caches()
        self.mirror_generation = generation

    # Compute time is counted only while the guest runs, not while it waits for the parent.
    def resume(self):
        self.compute_started = time.monotonic()
        if self.soft_timed_out:
            self.hard_timer = threading.Timer(max(0.0, self.hard_budget), self.hard_expire)
            self.hard_timer.daemon = True
            self.hard_timer.start()
        else:
            self.timer = threading.Timer(max(0.0, self.budget), self.expire)
            self.timer.daemon = True
            self.timer.start()

    def pause(self):
        if self.timer:
            self.timer.cancel()
            self.timer = None
        if self.hard_timer:
            self.hard_timer.cancel()
            self.hard_timer = None
        if self.compute_started is not None:
            elapsed = time.monotonic() - self.compute_started
            if self.soft_timed_out:
                self.hard_budget -= elapsed
            else:
                self.budget -= elapsed
            self.compute_started = None

    def expire(self):
        # CPython can interrupt Python bytecode without destroying the live namespace.
        if self.worker_tid is None or self.compute_started is None or self.soft_timed_out:
            return
        self.budget -= time.monotonic() - self.compute_started
        self.compute_started = time.monotonic()
        self.soft_timed_out = True
        self.hard_timer = threading.Timer(max(0.0, self.hard_budget), self.hard_expire)
        self.hard_timer.daemon = True
        self.hard_timer.start()
        count = ctypes.pythonapi.PyThreadState_SetAsyncExc(
            ctypes.c_ulong(self.worker_tid), ctypes.py_object(CellTimeoutError))
        if count != 1:
            if count > 1:
                ctypes.pythonapi.PyThreadState_SetAsyncExc(ctypes.c_ulong(self.worker_tid), None)
            self.die("the timed-out worker could not be interrupted")

    def hard_expire(self):
        if self.compute_started is not None and self.soft_timed_out:
            self.die("a cell remained blocked after its soft compute timeout")

    def die(self, error: str):
        self.emit({"event": "dead", "error": error})
        os._exit(0)

    def emit(self, message: dict):
        with self.emit_lock:
            self.parent.write(json.dumps(message, ensure_ascii=True, allow_nan=False) + "\n")

    def next_cell(self):
        return self._next_cell()

    def _next_cell(self):
        message = self.incoming.get()
        if message.get("type") == "cell":
            self.budget = self.limits["timeout_ms"] / 1000
            self.hard_budget = max(0.1, self.limits.get("hard_grace_ms", 5000) / 1000)
            self.soft_timed_out = False
            self.cell_started = time.monotonic()
            self.waited = 0.0
            self.drop_evolved_modules()
            return message["request"]
        return None

    def rpc(self, frame: dict):
        kind = frame.get("t")
        self.pause()
        if kind == "ready":
            self.emit({"event": "ready", "compile_ms": 0})
            reply = self.next_cell()
        elif kind == "done":
            now = time.monotonic()
            self.emit({"event": "done", "result": frame.get("result"),
                       "metrics": {"wall_ms": round((now - self.cell_started) * 1000),
                                   "wait_ms": round(self.waited * 1000),
                                   "compute_ms": round((self.limits["timeout_ms"] / 1000 - self.budget) * 1000)}})
            reply = self.next_cell()
        elif kind in ("act", "file", "review", "harness", "publish_tool"):
            waited = time.monotonic()
            self.emit({"event": "request", "data": frame})
            message = self.incoming.get()
            self.waited += time.monotonic() - waited
            reply = message.get("data") if message.get("type") == "reply" else {"error": "kernel shutting down"}
        else:
            raise ValueError("unknown kernel frame")
        self.resume()
        return reply

    def run(self):
        error = None
        _append_tools_dir()
        _preload_harness_ctx()
        self.worker_tid = threading.get_ident()
        namespace = {"__name__": "__main__", "_rpc": self.rpc}
        rpc = self.rpc
        try:
            namespace["input"] = rpc({"t": "ready"})
            exec(compile(self.source, "<kernel>", "exec"), namespace)
            error = "the kernel exited"
        except SystemExit as stop:
            error = "the kernel exited" if stop.code in (0, None) else "exit code %s" % stop.code
        except BaseException as problem:
            error = "%s: %s" % (type(problem).__name__, str(problem)[:1200])
        finally:
            self.pause()
        self.die(error)


def main() -> None:
    kernel = None
    try:
        start = json.loads(sys.stdin.buffer.readline())
        kernel = Kernel(start)
    except Exception as error:
        print(json.dumps({"event": "dead", "error": str(error)[:1200]}), flush=True)
        sys.exit(1)
    threading.Thread(target=kernel.run, daemon=True).start()
    # Node sends UTF-8 bytes; read them as bytes so a locale decoder cannot corrupt source or inputs.
    for line in sys.stdin.buffer:
        if not line.strip():
            continue
        message = json.loads(line)
        if message.get("type") == "shutdown":
            break
        kernel.incoming.put(message)
    kernel.incoming.put({"type": "shutdown"})
    os._exit(0)


if __name__ == "__main__":
    main()
