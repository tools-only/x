import contextlib
import io
import json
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


try:
    _namespace = {"__name__": "__main__", "_rpc": rpc}
    exec(compile(_start["source"], "<workspace>", "exec"), _namespace)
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
            _result = _namespace["_cell"](_message["request"])
        _elapsed = round((time.monotonic() - _start_time) * 1000)
        _result["text"] = _output.getvalue()[:64000] + _result.get("text", "")
        emit({"event": "done", "result": _result, "metrics": {"wall_ms": _elapsed, "wait_ms": 0, "compute_ms": _elapsed}, "requests": _frames})
except BaseException as _error:
    emit({"event": "dead", "error": "".join(traceback.format_exception_only(type(_error), _error)).strip()[:1200]})
