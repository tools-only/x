import json
import subprocess
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path


class EmptyTruncatedResponseTest(unittest.TestCase):
    def test_empty_length_response_without_remaining_calls_reports_truncation(self):
        self.check_truncation("")

    def test_partial_json_without_remaining_calls_reports_truncation(self):
        self.check_truncation('{"changes":[{"kind":"memory"},')

    def check_truncation(self, content):
        replies = iter([{"finish_reason": "length", "message": {"content": content, "reasoning_content": "unfinished"}}])

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):
                self.rfile.read(int(self.headers["Content-Length"]))
                body = json.dumps({"choices": [next(replies)], "usage": {"total_tokens": 3}}).encode()
                self.send_response(200)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *_args):
                pass

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            repo = Path(__file__).resolve().parents[1]
            with tempfile.TemporaryDirectory() as root:
                runtime = repo / "integrations/frontier_engineering/runtime.ts"
                payload = {"op": "evolve", "root": root, "task": "test", "history": "", "model": "scripted",
                    "api_base": f"http://127.0.0.1:{server.server_port}", "max_tokens": 32,
                    "remaining_model_calls": 1, "max_turns": 1}
                result = subprocess.run(["node", "--experimental-transform-types", str(runtime)],
                    input=json.dumps(payload), text=True, capture_output=True, timeout=20)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("model output truncated", result.stderr)
                self.assertIn("finish_reason=length", result.stderr)
                self.assertNotIn("Expected ',' or ']'", result.stderr)
                events = [json.loads(line) for line in (Path(root) / "harness/process-evidence.jsonl").read_text().splitlines()]
                failure = next(event for event in events if event.get("type") == "protocol_error")
                self.assertEqual(failure["reason"], "output_truncated")
                self.assertEqual(failure["model_calls_remaining"], 0)
                attempt = json.loads((Path(root) / "harness/runtime-attempt.json").read_text())
                self.assertEqual(attempt["model_calls"], 1)
        finally:
            server.shutdown()
            server.server_close()
            thread.join()


if __name__ == "__main__":
    unittest.main()
