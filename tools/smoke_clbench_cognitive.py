"""Run a local-mock end-to-end wiring check for the CL-Bench cognitive adapter.

This starts a tiny OpenAI-compatible HTTP fixture and drives ``clbench smoke``
against the installed ``qwen_cognitive`` system. The fixture returns a legal
FOLD poker action during TASK and a no-change decision during ADAPT. The check
exercises Pi launch, schema validation, task steps, and the ADAPT prompt on the
HTTP request without any real provider call or cost.
"""

from __future__ import annotations

import json
import argparse
import os
import subprocess
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path


WORKTREE = Path(__file__).resolve().parents[1]


def _fold_action() -> dict[str, object]:
    return {"thinking": "Fold this hand.", "action": "FOLD"}


class MockHandler(BaseHTTPRequestHandler):
    def _log_request(self) -> str:
        length = int(self.headers.get("content-length", "0") or 0)
        body = self.rfile.read(length).decode("utf-8", "replace") if length else ""
        self.server.requests.append((self.command, self.path, body))
        return body

    def do_GET(self) -> None:
        self._log_request()
        payload = {"object": "list", "data": [{"id": "clbench-local", "object": "model", "owned_by": "clbench"}]}
        body = json.dumps(payload).encode("utf-8")
        self.send_response(200)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self) -> None:
        request = json.loads(self._log_request())
        is_adapt = any(tool["function"]["name"] == "finish_evolution" for tool in request.get("tools", []))
        name, args = ("finish_evolution", {"decision": "no_change", "note": "scripted smoke"}) if is_adapt else (
            "submit_response", {"action": _fold_action()}
        )
        if self.server.author_schedule and not self.server.policy_published and not is_adapt:
            name, args = "reflect_component", {"op": "define", "kind": "orchestration", "name": "fixture_schedule",
                "body": "adapt_every: 0\nadapt_on_failure: false", "scope": "game"}
            self.server.policy_published = True
        arguments = json.dumps(args)
        chunks = [
            {
                "choices": [{
                    "index": 0,
                    "delta": {
                        "role": "assistant",
                        "tool_calls": [{
                            "index": 0,
                            "id": "call-1",
                            "type": "function",
                            "function": {"name": name, "arguments": arguments},
                        }],
                    },
                    "finish_reason": None,
                }],
            },
            {
                "choices": [{"index": 0, "delta": {}, "finish_reason": "tool_calls"}],
                "usage": {"prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2},
            },
        ]
        sse = "".join(
            f"data: {json.dumps({'id': 'http-fixture', 'object': 'chat.completion.chunk', 'choices': c['choices'], **({'usage': c['usage']} if 'usage' in c else {})})}\n\n"
            for c in chunks
        ) + "data: [DONE]\n\n"
        encoded = sse.encode("utf-8")
        self.send_response(200)
        self.send_header("content-type", "text/event-stream")
        self.send_header("content-length", str(len(encoded)))
        self.end_headers()
        self.wfile.write(encoded)

    def log_message(self, *args: object) -> None:
        return


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--author-schedule", action="store_true", help="Script an Agent-authored policy and verify ADAPT is skipped")
    options = parser.parse_args()
    clbench_root = Path(os.environ.get("CLBENCH_ROOT", r"D:\clbench-qwen-cognitive-https")).resolve()
    python = clbench_root / ".venv" / "Scripts" / "python.exe"
    if not python.is_file():
        print(f"CL-Bench venv missing: {python}", file=sys.stderr)
        return 2

    receipt_probe = subprocess.run(
        [str(python), "-c", "from src.tasks.exploitable_poker.task import Poker, PokerAction; "
         "from src.interface import Response; task=Poker(schedule='quick_test'); task.reset(); "
         "rejected=task.step(Response(PokerAction(thinking='probe', action='INVALID'))); "
         "executed=task.step(Response(PokerAction(thinking='probe', action='FOLD'))); "
         "assert rejected.observation.metadata['action_status']=='rejected'; "
         "assert executed.observation.metadata['action_status']=='executed'; "
         "assert rejected.next_query is not None and executed.next_query is not None"],
        cwd=str(clbench_root), capture_output=True, text=True, timeout=30,
    )
    if receipt_probe.returncode:
        print("RECEIPT_PROBE_FAILED", receipt_probe.stderr[-2000:], file=sys.stderr)
        return receipt_probe.returncode
    print("RECEIPT_PROBE rejected/executed passed", flush=True)

    server = ThreadingHTTPServer(("127.0.0.1", 0), MockHandler)
    server.requests = []
    server.author_schedule = options.author_schedule
    server.policy_published = False
    port = server.server_address[1]
    threading.Thread(target=server.serve_forever, daemon=True).start()

    env = dict(os.environ)
    env.update({
        "OPENAI_API_BASE": f"http://127.0.0.1:{port}/v1",
        "OPENAI_API_KEY": "local-stub",
        "ARC_PI_API": "openai-completions",
        "ARC_MODEL": "clbench-local",
    })

    command = [
        str(python), "-m", "src.cli", "smoke", "exploitable_poker",
        "--system", "qwen_cognitive", "--schedule", "quick_test", "--verbosity", "2",
    ]
    print("Running:", " ".join(command), flush=True)
    try:
        completed = subprocess.run(
            command, cwd=str(clbench_root), env=env, text=True,
            capture_output=True, timeout=180,
        )
    except subprocess.TimeoutExpired as exc:
        print("SMOKE_TIMEOUT", flush=True)
        print("REQUESTS", len(server.requests), [r[1] for r in server.requests], flush=True)
        print((exc.stdout or "")[-4000:], flush=True)
        print((exc.stderr or "")[-4000:], flush=True)
        return 1
    finally:
        server.shutdown()
        server.server_close()

    print("=" * 72, flush=True)
    print("STDOUT", flush=True)
    print(completed.stdout, flush=True)
    if completed.stderr:
        print("STDERR", flush=True)
        print(completed.stderr[-6000:], flush=True)
    print("=" * 72, flush=True)
    print("MOCK_REQUESTS", len(server.requests), [r[1] for r in server.requests], flush=True)
    if completed.returncode:
        return completed.returncode
    requests = [json.loads(body) for method, _, body in server.requests if method == "POST"]
    reviews = [request for request in requests if any(
        tool["function"]["name"] == "finish_evolution" for tool in request.get("tools", [])
    )]
    if options.author_schedule:
        if reviews or not server.policy_published:
            print("AUTHOR_SCHEDULE_PROBE_FAILED", file=sys.stderr)
            return 1
        print("AUTHOR_SCHEDULE_PROBE passed: authored policy suppressed boundary ADAPT", flush=True)
        return 0
    if not reviews or any(
        not any(message["role"] == "system" and "## Optimization Targets" in message["content"]
                and "## Effect Review" in message["content"] for message in request["messages"])
        for request in reviews
    ):
        print("ADAPT_PROMPT_PROBE_FAILED", file=sys.stderr)
        return 1
    print("ADAPT_PROMPT_PROBE passed", flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
