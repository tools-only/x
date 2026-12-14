import contextlib
import io
import json
import os
import pickle
import sys
import time
import traceback


def emit(message):
    sys.stdout.write(json.dumps(message, ensure_ascii=True, allow_nan=False) + "\n")
    sys.stdout.flush()


_start = json.loads(sys.stdin.readline())
_frames = []
_replies = []


def rpc(frame):
    _frames.append({"event": "request", "data": frame})
    return _replies.pop(0) if _replies else {"error": "kernel shutting down"}


_STATE_PATH = "/kernel/state.pkl"


try:
    _host_ns = {"__name__": "__main__", "_rpc": rpc, "input": None}
    exec(compile(_start["source"], "<workspace>", "exec"), _host_ns)
    _host_ns.pop("input", None)
    _cell_ns = _host_ns.get("_namespace")
    if isinstance(_cell_ns, dict) and os.path.exists(_STATE_PATH):
        try:
            with open(_STATE_PATH, "rb") as _fh:
                _saved = pickle.load(_fh)
            if isinstance(_saved, dict):
                for _k, _v in _saved.items():
                    if _k not in {"__name__", "tool", "harness"}:
                        _cell_ns[_k] = _v
        except BaseException:
            pass
    emit({"event": "ready"})
    for _line in sys.stdin:
        _message = json.loads(_line)
        if _message.get("type") == "shutdown":
            break
        if _message.get("type") == "reply":
            _replies.append(_message.get("data", {}))
            continue
        if _message.get("type") != "cell":
            continue
        _frames = []
        _replies = []
        _output = io.StringIO()
        _start_time = time.monotonic()
        with contextlib.redirect_stdout(_output), contextlib.redirect_stderr(_output):
            _result = _host_ns["_cell"](_message["request"])
        _elapsed = round((time.monotonic() - _start_time) * 1000)
        if isinstance(_cell_ns, dict):
            _to_save = {}
            for _k, _v in _cell_ns.items():
                if _k.startswith("_") or _k in {"__name__", "tool", "harness"}:
                    continue
                try:
                    pickle.dumps(_v)
                    _to_save[_k] = _v
                except BaseException:
                    pass
            try:
                with open(_STATE_PATH, "wb") as _fh:
                    pickle.dump(_to_save, _fh)
            except BaseException:
                pass
        _result["text"] = _output.getvalue()[:64000] + _result.get("text", "")
        emit({"event": "done", "result": _result, "metrics": {"wall_ms": _elapsed, "wait_ms": 0, "compute_ms": _elapsed}, "requests": _frames})
except BaseException as _error:
    emit({"event": "dead", "error": "".join(traceback.format_exception_only(type(_error), _error)).strip()[:1200]})
