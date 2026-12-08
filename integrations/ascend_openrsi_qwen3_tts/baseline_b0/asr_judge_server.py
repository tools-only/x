"""Frozen independent Qwen3-ASR HTTP service (mock backend for offline checks)."""

from __future__ import annotations

import argparse
import json
import os
import tempfile
import threading
from email.parser import BytesParser
from email.policy import default
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from ..audio_metrics import inspect_wav_metadata
from ..npu_profiler import assert_isolated_devices


class FrozenASRBackend:
    def __init__(self, model_path: str):
        self.model_path = model_path
        self.engine = None
        self.lock = threading.Lock()

    def transcribe(self, wav: bytes, language: str) -> str:
        with self.lock:
            if self.engine is None:
                import torch
                import torch_npu  # noqa: F401
                from qwen_asr import Qwen3ASRModel

                self.engine = Qwen3ASRModel.from_pretrained(self.model_path, dtype=torch.bfloat16, device_map="npu:0")
            with tempfile.NamedTemporaryFile(suffix=".wav") as audio:
                audio.write(wav)
                audio.flush()
                result = self.engine.transcribe(audio=audio.name, language="English" if language == "en" else language)
                return result[0].text


def build_asr_server(host: str, port: int, transcribe) -> ThreadingHTTPServer:
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass  # Hypotheses are never written to the HTTP log.

        def reply(self, status, payload):
            raw = json.dumps(payload).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def do_GET(self):
            self.reply(200 if self.path == "/health" else 404, {"status": "ready", "model": "Qwen/Qwen3-ASR-1.7B", "frozen": True})

        def do_POST(self):
            if self.path != "/v1/audio/transcriptions":
                self.reply(404, {"error": "unknown endpoint"})
                return
            raw = self.rfile.read(int(self.headers.get("Content-Length", "0")))
            content_type = self.headers.get("Content-Type", "audio/wav")
            language = self.headers.get("X-Language", "en")
            if content_type.startswith("multipart/"):
                message = BytesParser(policy=default).parsebytes(b"Content-Type: " + content_type.encode() + b"\r\n\r\n" + raw)
                parts = {part.get_param("name", header="content-disposition"): part.get_payload(decode=True) for part in message.iter_parts()}
                raw = parts.get("file", b"")
                language = parts.get("language", language.encode()).decode()
            try:
                inspect_wav_metadata(raw)
                text = transcribe(raw, language)
            except (ValueError, OSError):
                self.reply(400, {"error": "invalid audio"})
                return
            self.reply(200, {"text": text})

    return ThreadingHTTPServer((host, port), Handler)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--backend", choices=("mock", "ascend"), default="mock")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=18086)
    parser.add_argument("--model-path", default="Qwen/Qwen3-ASR-1.7B")
    args = parser.parse_args()
    assert_isolated_devices(os.environ.get("ASCEND_RT_VISIBLE_DEVICES"))
    backend = FrozenASRBackend(args.model_path) if args.backend == "ascend" else None
    server = build_asr_server(args.host, args.port, backend.transcribe if backend else lambda audio, language: "mock transcription")
    try:
        server.serve_forever()
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
