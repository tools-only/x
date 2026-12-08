"""Standalone HTTP/1.1 dual-mode Qwen3-TTS 0.6B server for Ascend 910B3 and offline testing."""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import os
import struct
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, Iterator, Protocol

from ..audio_metrics import encode_wav_pcm16
from ..npu_profiler import StageTimingTracker, assert_isolated_devices


class TTSBackend(Protocol):
    """Pluggable dual-mode TTS backend interface."""

    sample_rate: int
    model_id: str
    backend_name: str
    device_label: str
    tracker: StageTimingTracker

    def synthesize_non_streaming(self, text: str, language: str = "zh") -> tuple[bytes, dict[str, float]]:
        ...

    def synthesize_streaming(self, text: str, language: str = "zh") -> Iterator[bytes]:
        ...


def _synthesize_harmonic_pcm16(
    text: str,
    sample_rate: int = 24000,
    duration_sec: float | None = None,
    silent: bool = False,
    noise_mode: bool = False,
) -> bytes:
    """Generate deterministic 24kHz PCM16 speech-like harmonic waveform keyed by text."""
    digest = hashlib.sha256(text.encode("utf-8")).digest()
    if duration_sec is None:
        # Scale duration naturally with character count within [0.45s, 2.4s].
        duration_sec = max(0.45, min(2.4, 0.35 + len(text.strip()) * 0.045))
    num_samples = max(1, int(sample_rate * duration_sec))
    if silent:
        return b"\x00\x00" * num_samples

    f0 = 140.0 + (digest[0] % 90)
    f1 = 550.0 + (digest[1] % 350)
    f2 = 1650.0 + (digest[2] % 900)
    samples: list[int] = []
    if noise_mode:
        state = int.from_bytes(digest[:4], "little") or 1
        for i in range(num_samples):
            state = (1103515245 * state + 12345) & 0x7FFFFFFF
            val = ((state / 0x3FFFFFFF) - 1.0) * 0.25
            samples.append(max(-32767, min(32767, int(val * 32767))))
    else:
        attack = max(1, int(sample_rate * 0.015))
        release = max(1, int(sample_rate * 0.025))
        for i in range(num_samples):
            t = i / float(sample_rate)
            # Slow syllabic modulation + multi-formant harmonics.
            mod = 0.65 + 0.35 * math.sin(2.0 * math.pi * 4.5 * t + (digest[3] % 6))
            env = 1.0
            if i < attack:
                env = i / float(attack)
            elif i > num_samples - release:
                env = max(0.0, (num_samples - i) / float(release))
            wave = (
                0.50 * math.sin(2.0 * math.pi * f0 * t)
                + 0.30 * math.sin(2.0 * math.pi * f1 * t)
                + 0.20 * math.sin(2.0 * math.pi * f2 * t)
            )
            val = wave * mod * env * 0.35
            samples.append(max(-32767, min(32767, int(val * 32767))))
    return struct.pack(f"<{len(samples)}h", *samples)


class MockTTSBackend:
    """Deterministic stdlib backend with tunable stage timings and fault injection."""

    def __init__(
        self,
        *,
        sample_rate: int = 24000,
        model_id: str = "Qwen3-TTS-12Hz-0.6B-Mock",
        stage0_ms: float = 8.0,
        stage1_step_ms: float = 12.0,
        stage2_chunk_ms: float = 8.0,
        chunk_ms: float = 80.0,
        inject_truncate: bool = False,
        inject_silence: bool = False,
        inject_extra_delay_ms: float = 0.0,
        inject_noise: bool = False,
        inject_http_error: bool = False,
        inject_single_chunk: bool = False,
        inject_underrun_ms: float = 0.0,
        inject_wrong_sample_rate: bool = False,
        inject_short_audio_ratio: float = 1.0,
        inject_stall_sec: float = 0.0,
    ):
        self.sample_rate = 16000 if inject_wrong_sample_rate else sample_rate
        self.streaming_mode = "native"
        self.inject_single_chunk = inject_single_chunk
        self.inject_underrun_ms = inject_underrun_ms
        self.inject_short_audio_ratio = inject_short_audio_ratio
        self.inject_stall_sec = inject_stall_sec
        self.model_id = model_id
        self.backend_name = "mock"
        self.device_label = "MockCPU"
        self.stage0_ms = stage0_ms
        self.stage1_step_ms = stage1_step_ms
        self.stage2_chunk_ms = stage2_chunk_ms
        self.chunk_ms = chunk_ms
        self.inject_truncate = inject_truncate
        self.inject_silence = inject_silence
        self.inject_extra_delay_ms = inject_extra_delay_ms
        self.inject_noise = inject_noise
        self.inject_http_error = inject_http_error
        self.tracker = StageTimingTracker(device_name="MockCPU", profiler_source="mock_stage_timer")

    def _generate_pcm(self, text: str) -> bytes:
        duration = 0.06 if self.inject_truncate else None
        time.sleep(self.inject_stall_sec)
        pcm = _synthesize_harmonic_pcm16(
            text,
            sample_rate=self.sample_rate,
            duration_sec=duration,
            silent=self.inject_silence,
            noise_mode=self.inject_noise,
        )
        return pcm[:int(len(pcm) * self.inject_short_audio_ratio) // 2 * 2]

    def synthesize_non_streaming(self, text: str, language: str = "zh") -> tuple[bytes, dict[str, float]]:
        del language
        if self.inject_http_error:
            raise RuntimeError("injected_http_error")
        t0 = time.perf_counter()
        time.sleep((self.stage0_ms + self.inject_extra_delay_ms * 0.25) / 1000.0)
        t1 = time.perf_counter()
        pcm = self._generate_pcm(text)
        chunks = max(2, min(6, len(text.strip()) // 6 + 2))
        time.sleep((self.stage1_step_ms * chunks + self.inject_extra_delay_ms * 0.5) / 1000.0)
        t2 = time.perf_counter()
        time.sleep((self.stage2_chunk_ms * chunks + self.inject_extra_delay_ms * 0.25) / 1000.0)
        t3 = time.perf_counter()
        s0 = (t1 - t0) * 1000.0
        s1 = (t2 - t1) * 1000.0
        s2 = (t3 - t2) * 1000.0
        total = (t3 - t0) * 1000.0
        self.tracker.record(
            s0,
            s1,
            s2,
            total_ms=total,
            op_timings_ms={
                "aclnnRmsNorm": s1 * 0.28,
                "aclnnMatMul": s1 * 0.44,
                "aclnnConv1d": s2 * 0.65,
                "aclnnRotaryMul": s1 * 0.16,
                "HostCopyD2H": s2 * 0.20,
            },
            peak_hbm_mb=1480.0,
        )
        return pcm, {"stage0_ms": s0, "stage1_ms": s1, "stage2_ms": s2, "total_ms": total}

    def synthesize_streaming(self, text: str, language: str = "zh") -> Iterator[bytes]:
        del language
        if self.inject_http_error:
            raise RuntimeError("injected_http_error")
        t0 = time.perf_counter()
        time.sleep((self.stage0_ms + self.inject_extra_delay_ms) / 1000.0)
        t1 = time.perf_counter()
        pcm = self._generate_pcm(text)
        bytes_per_chunk = max(2, int((self.chunk_ms / 1000.0) * self.sample_rate) * 2)
        if bytes_per_chunk % 2 != 0:
            bytes_per_chunk += 1
        if self.inject_single_chunk:
            bytes_per_chunk = len(pcm)
        s1_acc = 0.0
        s2_acc = 0.0
        for offset in range(0, len(pcm), bytes_per_chunk):
            if offset and self.inject_underrun_ms:
                time.sleep(self.inject_underrun_ms / 1000)
            c_start = time.perf_counter()
            time.sleep((self.stage1_step_ms + self.inject_extra_delay_ms * 0.5) / 1000.0)
            c_mid = time.perf_counter()
            time.sleep((self.stage2_chunk_ms + self.inject_extra_delay_ms * 0.5) / 1000.0)
            c_end = time.perf_counter()
            s1_acc += (c_mid - c_start) * 1000.0
            s2_acc += (c_end - c_mid) * 1000.0
            yield pcm[offset : offset + bytes_per_chunk]
        t_done = time.perf_counter()
        self.tracker.record(
            (t1 - t0) * 1000.0,
            s1_acc,
            s2_acc,
            total_ms=(t_done - t0) * 1000.0,
            op_timings_ms={
                "aclnnRmsNorm": s1_acc * 0.28,
                "aclnnMatMul": s1_acc * 0.44,
                "aclnnConv1d": s2_acc * 0.65,
                "aclnnRotaryMul": s1_acc * 0.16,
                "HostCopyD2H": s2_acc * 0.20,
            },
            peak_hbm_mb=1520.0,
        )


def _make_handler(backend: TTSBackend) -> type[BaseHTTPRequestHandler]:
    class DualModeTTSHandler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
            return

        def _send_json(self, status: int, payload: dict[str, Any]) -> None:
            body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Connection", "close")
            self.end_headers()
            self.wfile.write(body)
            self.wfile.flush()

        def _read_json_body(self) -> dict[str, Any]:
            length = int(self.headers.get("Content-Length", "0"))
            raw = self.rfile.read(length) if length > 0 else b"{}"
            return json.loads(raw.decode("utf-8"))

        def do_GET(self) -> None:  # noqa: N802
            if self.path == "/health":
                self._send_json(
                    200,
                    {
                        "status": "ok",
                        "streaming_mode": backend.streaming_mode,
                        "backend": backend.backend_name,
                        "device": backend.device_label,
                        "sample_rate": backend.sample_rate,
                        "model_id": backend.model_id,
                    },
                )
                return
            if self.path == "/profile":
                self._send_json(200, backend.tracker.summary().to_dict())
                return
            self._send_json(404, {"error": f"unknown endpoint: {self.path}"})

        def do_POST(self) -> None:  # noqa: N802
            try:
                body = self._read_json_body()
            except Exception as exc:
                self._send_json(400, {"error": f"invalid json: {exc}"})
                return
            if self.path == "/v1/profile_probe":
                backend.synthesize_non_streaming(str(body.get("text", "Profile probe")), "en")
                self._send_json(200, backend.tracker.summary(top_k=15).to_dict())
                return
            text = str(body.get("text", body.get("input", ""))).strip()
            language = str(body.get("language", "zh"))
            if not text:
                self._send_json(400, {"error": "text is required"})
                return

            if self.path == "/v1/tts" or (self.path == "/v1/audio/speech" and not body.get("stream")):
                try:
                    pcm, timings = backend.synthesize_non_streaming(text, language)
                    wav_bytes = encode_wav_pcm16(pcm, sample_rate=backend.sample_rate)
                except Exception as exc:
                    self._send_json(500, {"error": str(exc)})
                    return
                self.send_response(200)
                self.send_header("Content-Type", "audio/wav")
                self.send_header("Content-Length", str(len(wav_bytes)))
                self.send_header("X-Sample-Rate", str(backend.sample_rate))
                self.send_header("X-Stage0-Ms", f"{timings['stage0_ms']:.3f}")
                self.send_header("X-Stage1-Ms", f"{timings['stage1_ms']:.3f}")
                self.send_header("X-Stage2-Ms", f"{timings['stage2_ms']:.3f}")
                self.send_header("Connection", "close")
                self.end_headers()
                self.wfile.write(wav_bytes)
                self.wfile.flush()
                return

            if self.path == "/v1/tts/stream" or (self.path == "/v1/audio/speech" and body.get("stream")):
                try:
                    iterator = iter(backend.synthesize_streaming(text, language))
                    first_chunk = next(iterator, None)
                except Exception as exc:
                    self._send_json(500, {"error": str(exc)})
                    return
                self.send_response(200)
                self.send_header("Content-Type", "audio/pcm")
                self.send_header("Transfer-Encoding", "chunked")
                self.send_header("X-Sample-Rate", str(backend.sample_rate))
                self.send_header("Connection", "close")
                self.end_headers()
                try:
                    if first_chunk:
                        self.wfile.write(f"{len(first_chunk):x}\r\n".encode("ascii") + first_chunk + b"\r\n")
                        self.wfile.flush()
                    for chunk in iterator:
                        if not chunk:
                            continue
                        self.wfile.write(f"{len(chunk):x}\r\n".encode("ascii") + chunk + b"\r\n")
                        self.wfile.flush()
                    self.wfile.write(b"0\r\n\r\n")
                    self.wfile.flush()
                except BrokenPipeError:
                    return
                return

            self._send_json(404, {"error": f"unknown endpoint: {self.path}"})

    return DualModeTTSHandler


def build_server(host: str, port: int, backend: TTSBackend) -> ThreadingHTTPServer:
    """Create a configured ThreadingHTTPServer bound to host:port."""

    class ReusableThreadingHTTPServer(ThreadingHTTPServer):
        allow_reuse_address = True
        daemon_threads = True

    return ReusableThreadingHTTPServer((host, port), _make_handler(backend))


def run_server(args: argparse.Namespace) -> None:
    backend = MockTTSBackend(
        stage0_ms=args.mock_stage0_ms, stage1_step_ms=args.mock_stage1_step_ms,
        stage2_chunk_ms=args.mock_stage2_chunk_ms, chunk_ms=args.chunk_ms,
        inject_truncate=args.inject_truncate, inject_silence=args.inject_silence,
        inject_extra_delay_ms=args.inject_extra_delay_ms, inject_noise=args.inject_noise,
        inject_http_error=args.inject_http_error,
    )
    server = build_server(args.host, args.port, backend)
    print(f"OpenRSI Qwen3-TTS B0 server listening on http://{args.host}:{args.port} (backend={backend.backend_name})", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


def main() -> None:
    parser = argparse.ArgumentParser(description="OpenRSI Qwen3-TTS 0.6B dual-mode baseline server")
    parser.add_argument("--backend", choices=["mock"], default="mock")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=18080)
    parser.add_argument("--model-path", default="")
    parser.add_argument("--speaker", default="")
    parser.add_argument("--visible-devices", default=None)
    parser.add_argument("--allow-protected", action="store_true")
    parser.add_argument("--enable-profiler", action="store_true")
    parser.add_argument("--chunk-ms", type=float, default=80.0)
    parser.add_argument("--mock-stage0-ms", type=float, default=8.0)
    parser.add_argument("--mock-stage1-step-ms", type=float, default=12.0)
    parser.add_argument("--mock-stage2-chunk-ms", type=float, default=8.0)
    parser.add_argument("--inject-truncate", action="store_true")
    parser.add_argument("--inject-silence", action="store_true")
    parser.add_argument("--inject-extra-delay-ms", type=float, default=0.0)
    parser.add_argument("--inject-noise", action="store_true")
    parser.add_argument("--inject-http-error", action="store_true")
    run_server(parser.parse_args())


if __name__ == "__main__":
    main()
