"""Offline verification suite for Ascend 910B3 OpenRSI Qwen3-TTS adaptation."""

from __future__ import annotations

import json
import socket
import sys
import threading
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from integrations.ascend_openrsi_qwen3_tts.audio_metrics import (
    CallableASRJudge,
    CallableSpeakerJudge,
    check_audio_integrity,
    compute_cer,
    compute_wer,
    cosine_similarity,
    decode_audio_to_pcm16,
    encode_wav_pcm16,
    extract_acoustic_fingerprint,
    percentile,
)
from integrations.ascend_openrsi_qwen3_tts.baseline_b0.server import (
    AscendQwen3TTSBackend,
    MockTTSBackend,
    _synthesize_harmonic_pcm16,
    build_server,
)
from integrations.ascend_openrsi_qwen3_tts.contracts import (
    EvalResult,
    EvalThresholds,
    ModeMetrics,
    PromptSample,
    QualityReport,
    RequestMeasurement,
    StageProfileSummary,
)
from integrations.ascend_openrsi_qwen3_tts.datasets.sample_prompts import DEV_PROMPTS
from integrations.ascend_openrsi_qwen3_tts.npu_profiler import (
    assert_isolated_devices,
    parse_npu_smi_memory,
)
from integrations.ascend_openrsi_qwen3_tts.tcb.hygiene import (
    prune_old_artifacts,
    wait_for_npu_memory_clear,
)
from integrations.ascend_openrsi_qwen3_tts.tcb.long_horizon_runner import (
    CandidateProposal,
    LongHorizonConfig,
    LongHorizonRunner,
)
from integrations.ascend_openrsi_qwen3_tts.tcb.sandbox import IsolatedServerProcess
from integrations.ascend_openrsi_qwen3_tts.tcb.sealed_evaluator import (
    calibrate_b0,
    evaluate_server,
)
from integrations.ascend_openrsi_qwen3_tts.tcb.workspace_layout import OpenRSIWorkspaceLayout


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


class _LiveMockServer:
    def __init__(self, backend: MockTTSBackend):
        self.server = build_server("127.0.0.1", 0, backend)
        self.port = int(self.server.server_address[1])
        self.base_url = f"http://127.0.0.1:{self.port}"
        self._thread = threading.Thread(target=self.server.serve_forever, daemon=True)

    def __enter__(self) -> _LiveMockServer:
        self._thread.start()
        return self

    def __exit__(self, exc_type, exc, tb) -> None:
        self.server.shutdown()
        self.server.server_close()
        self._thread.join(timeout=3.0)


def test_seed_tts_jsonl_aliases_and_deterministic_subset(tmp_path) -> None:
    import base64
    from integrations.ascend_openrsi_qwen3_tts.datasets.sample_prompts import load_prompts_jsonl
    from integrations.ascend_openrsi_qwen3_tts.datasets.seed_tts import select_dev_subset

    audio = base64.b64encode(b"RIFF-audio").decode()
    path = tmp_path / "prompts.jsonl"
    path.write_text(json.dumps({"audio_id": "sample-a", "text": "hello", "speaker_id": "spk1", "audio": audio, "ref_text": "hello there"}) + "\\n", encoding="utf-8")
    prompt = load_prompts_jsonl(path)[0]
    assert prompt.id == "sample-a"
    assert prompt.reference_audio_base64 == audio
    assert prompt.ref_text == "hello there"
    data = [PromptSample(id=f"s{i}", text="text", language="en" if i % 2 else "zh") for i in range(100)]
    assert select_dev_subset(data, size=20, seed=42) == select_dev_subset(data, size=20, seed=42)
    assert {item.language for item in select_dev_subset(data, size=20, seed=42)} == {"en", "zh"}


def test_seed_tts_parquet_verifies_hash_and_rows(monkeypatch, tmp_path) -> None:
    import hashlib
    from integrations.ascend_openrsi_qwen3_tts.datasets.seed_tts import load_seed_tts_en_parquet

    parquet = tmp_path / "seed.parquet"
    parquet.write_bytes(b"fixture")
    rows = [{"id": "row1", "text": "hello", "audio": {"bytes": b"wav"}, "speaker_id": "speaker"}]
    class FakeTable:
        def to_pylist(self):
            return rows
    class FakeParquet:
        @staticmethod
        def read_table(path):
            return FakeTable()
    monkeypatch.setitem(sys.modules, "pyarrow", __import__("types").SimpleNamespace(parquet=FakeParquet))
    prompts = load_seed_tts_en_parquet(parquet, verify_sha256=True, expected_sha256=hashlib.sha256(b"fixture").hexdigest(), expected_rows=1)
    assert prompts[0].id == "row1"
    assert prompts[0].reference_audio_base64
    with pytest.raises(ValueError):
        load_seed_tts_en_parquet(parquet, verify_sha256=True, expected_sha256="0" * 64, expected_rows=1)


    from integrations.ascend_openrsi_qwen3_tts.protocol import (
        OPENRSI_PROTOCOL_VERSION,
        REPETITIONS,
        REPETITION_SEEDS,
    )

    assert OPENRSI_PROTOCOL_VERSION
    assert REPETITIONS == len(REPETITION_SEEDS)
    prompt = PromptSample.from_dict({
        "id": "sample-1", "text": "hello", "language": "en",
        "reference_audio_base64": "YWJj", "reference_transcript": "spoken words",
    })
    assert prompt.reference_audio_base64 == "YWJj"
    assert prompt.ref_text == "spoken words"


def test_request_measurement_defaults_and_mode_metric_round_trip() -> None:
    measurement = RequestMeasurement.from_dict({"sample_id": "s1", "mode": "streaming"})
    assert measurement.ok is False
    assert measurement.chunk_intervals_ms == []
    metric = ModeMetrics.from_dict({
        "mode": "streaming", "num_requests": 1, "success_rate": 1.0,
        "qps": 1.0, "rtf_mean": 0.5, "rtf_p95": 0.5,
        "ttfa_p50_ms": 5, "ttfa_p95_ms": 5, "ttfa_p99_ms": 5,
        "itl_p50_ms": 2, "itl_p95_ms": 2, "itl_p99_ms": 2,
        "underrun_rate": 0, "leading_silence_p95_ms": 0,
    })
    assert ModeMetrics.from_dict(metric.to_dict()) == metric


def test_eval_result_supports_protocol_status() -> None:
    result = EvalResult.from_dict({
        "status": "ineligible", "valid": False, "combined_speedup": 0,
        "speedup_streaming": 0, "speedup_non_streaming": 0,
        "streaming": {"mode": "streaming", "num_requests": 0, "success_rate": 0,
          "qps": 0, "rtf_mean": 0, "rtf_p95": 0, "ttfa_p50_ms": 0,
          "ttfa_p95_ms": 0, "ttfa_p99_ms": 0, "itl_p50_ms": 0,
          "itl_p95_ms": 0, "itl_p99_ms": 0, "underrun_rate": 0,
          "leading_silence_p95_ms": 0},
        "non_streaming": {"mode": "non_streaming", "num_requests": 0, "success_rate": 0,
          "qps": 0, "rtf_mean": 0, "rtf_p95": 0, "ttfa_p50_ms": 0,
          "ttfa_p95_ms": 0, "ttfa_p99_ms": 0, "itl_p50_ms": 0,
          "itl_p95_ms": 0, "itl_p99_ms": 0, "underrun_rate": 0,
          "leading_silence_p95_ms": 0},
        "quality": {"integrity_pass_rate": 0, "wer_mean": None, "cer_mean": None,
          "wer_backend": "disabled", "acoustic_similarity_mean": None},
    })
    assert result.status == "ineligible"


    import inspect
    import urllib.request

    class RecordingBackend(MockTTSBackend):
        def synthesize_non_streaming(self, text: str, language: str = "zh", **options):
            self.received = (text, language, options)
            return super().synthesize_non_streaming(text, language, **options)

    backend = RecordingBackend()
    backend.received = None
    with _LiveMockServer(backend) as srv:
        payload = json.dumps({
            "text": "clone me", "language": "en", "seed": 73, "max_new_tokens": 91,
            "reference_audio_path": "/tmp/reference.wav", "reference_audio_base64": "YWJj",
            "reference_transcript": "reference words",
        }).encode()
        req = urllib.request.Request(srv.base_url + "/v1/tts", data=payload, headers={"Content-Type": "application/json"})
        with urllib.request.urlopen(req) as response:
            assert response.status == 200
    assert backend.received == (
        "clone me", "en", {
            "seed": 73, "max_new_tokens": 91, "reference_audio_path": "/tmp/reference.wav",
            "reference_audio_base64": "YWJj", "reference_transcript": "reference words",
        }
    )

    class RecordingStreamBackend(MockTTSBackend):
        def synthesize_streaming(self, text: str, language: str = "zh", **options):
            self.received = (text, language, options)
            return super().synthesize_streaming(text, language, **options)

    stream_backend = RecordingStreamBackend()
    with _LiveMockServer(stream_backend) as srv:
        payload = json.dumps({"text": "stream clone", "seed": 12, "reference_transcript": "sample"}).encode()
        req = urllib.request.Request(srv.base_url + "/v1/tts/stream", data=payload, headers={"Content-Type": "application/json"})
        with urllib.request.urlopen(req) as response:
            assert response.status == 200
            assert response.read()
        assert stream_backend.received == ("stream clone", "zh", {"seed": 12, "reference_transcript": "sample"})

    assert "allow_simulated_stream" in inspect.signature(AscendQwen3TTSBackend).parameters
    assert "inject_single_chunk" in inspect.signature(MockTTSBackend).parameters
    assert "inject_underrun" in inspect.signature(MockTTSBackend).parameters
    assert "inject_sample_rate" in inspect.signature(MockTTSBackend).parameters
    assert "inject_short_audio" in inspect.signature(MockTTSBackend).parameters
    assert "0.78" not in inspect.getsource(AscendQwen3TTSBackend._run_model)
    assert len(list(MockTTSBackend(inject_single_chunk=True).synthesize_streaming("hello"))) == 1
    sample_rate_backend = MockTTSBackend(inject_sample_rate=16000)
    assert sample_rate_backend.sample_rate == 16000
    short_backend = MockTTSBackend(inject_short_audio=True, inject_sample_rate=16000)
    assert len(short_backend._generate_pcm("hello")) == int(16000 * 0.06) * 2
    underrun_backend = MockTTSBackend(inject_underrun=True, chunk_ms=1)
    import time
    start = time.perf_counter()
    list(underrun_backend.synthesize_streaming("hello"))
    assert time.perf_counter() - start >= 0.002
    assert backend.received == (
        "clone me", "en", {
            "seed": 73, "max_new_tokens": 91, "reference_audio_path": "/tmp/reference.wav",
            "reference_audio_base64": "YWJj", "reference_transcript": "reference words",
        }
    )


def test_ascend_backend_applies_generation_options_to_supported_api(monkeypatch) -> None:
    import sys
    import types

    class FakeNPU:
        def set_device(self, device_id):
            pass

        def get_device_name(self, device_id):
            return "FakeNPU"

        def synchronize(self):
            pass

        def max_memory_allocated(self):
            return 0

    class FakeTorch:
        npu = FakeNPU()
        bfloat16 = object()

    class FakeModel:
        def stream_generate(self, **kwargs):
            return iter(())

        def generate(self, **kwargs):
            self.received = kwargs
            return [[0.0] * 4000], 24000

    model = FakeModel()
    class FakeModelFactory:
        @classmethod
        def from_pretrained(cls, *args, **kwargs):
            return model

    monkeypatch.setitem(sys.modules, "torch", FakeTorch())
    monkeypatch.setitem(sys.modules, "torch_npu", types.ModuleType("torch_npu"))
    monkeypatch.setitem(sys.modules, "qwen_tts", types.SimpleNamespace(Qwen3TTSModel=FakeModelFactory))
    backend = AscendQwen3TTSBackend("fake-model")
    backend.synthesize_non_streaming("hello", "en", seed=73, max_new_tokens=91)
    assert model.received["text"] == "hello"
    assert model.received["language"] == "English"
    assert model.received["max_new_tokens"] == 91
    assert model.received["seed"] == 73


def test_rps_ladder_does_not_compare_client_pacing_to_latency_slo() -> None:
    from integrations.ascend_openrsi_qwen3_tts.tcb.sealed_evaluator import evaluate_rps_ladder

    prompts = DEV_PROMPTS[:3]
    backend = MockTTSBackend(stage0_ms=1.0, stage1_step_ms=1.5, stage2_chunk_ms=1.0, chunk_ms=160.0)
    with _LiveMockServer(backend) as srv:
        steps, maximum = evaluate_rps_ladder(
            srv.base_url,
            prompts,
            [4.0, 12.0],
            EvalThresholds(),
            b0_ttfa_p99_ms=1000.0,
            b0_itl_p99_ms=1000.0,
        )
    assert [step.passed_slo for step in steps] == [True, True]
    assert maximum == 12.0


def test_ascend_backend_rejects_simulated_stream_by_default(monkeypatch) -> None:
    import types

    class FakeNPU:
        def set_device(self, device_id):
            pass

        def get_device_name(self, device_id):
            return "FakeNPU"

    class FakeTorch:
        npu = FakeNPU()
        bfloat16 = object()

    class FakeModel:
        @classmethod
        def from_pretrained(cls, *args, **kwargs):
            return cls()

        def generate(self, **kwargs):
            return [b"pcm"], 24000

    fake_torch_npu = types.SimpleNamespace(profiler=types.SimpleNamespace())
    monkeypatch.setitem(sys.modules, "torch", FakeTorch)
    monkeypatch.setitem(sys.modules, "torch_npu", fake_torch_npu)
    monkeypatch.setitem(sys.modules, "qwen_tts", types.SimpleNamespace(Qwen3TTSModel=FakeModel))

    with pytest.raises(RuntimeError, match="native_streaming_unavailable"):
        AscendQwen3TTSBackend("fake-model")

    backend = AscendQwen3TTSBackend("fake-model", allow_simulated_stream=True)
    assert backend.streaming_mode == "simulated"


def test_health_reports_streaming_mode_when_available() -> None:
    import urllib.request

    backend = MockTTSBackend()
    assert backend.tracker.summary().device_name == "MockCPU"
    backend.streaming_mode = "simulated"
    with _LiveMockServer(backend) as srv:
        with urllib.request.urlopen(srv.base_url + "/health") as response:
            health = json.loads(response.read())
    assert health["streaming_mode"] == "simulated"


def test_asr_redaction_and_http_judge() -> None:
    import json
    from http.server import BaseHTTPRequestHandler, HTTPServer
    from threading import Thread
    from integrations.ascend_openrsi_qwen3_tts.audio_metrics import OpenAIASRHttpJudge, redact_asr_hypotheses

    assert redact_asr_hypotheses(["secret phrase", "phrase here"], "secret phrase here") == "[REDACTED]"
    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):
            size = int(self.headers["Content-Length"])
            self.server.payload = self.rfile.read(size)
            body = json.dumps({"text": "recognized words"}).encode()
            self.send_response(200)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        def log_message(self, *args):
            pass
    server = HTTPServer(("127.0.0.1", 0), Handler)
    thread = Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        judge = OpenAIASRHttpJudge(f"http://127.0.0.1:{server.server_port}/v1/audio/transcriptions", api_key="test")
        assert judge.transcribe(b"\\x00\\x00", 24000, "en") == "recognized words"
        assert b"audio" in server.payload
    finally:
        server.shutdown()
        server.server_close()
        thread.join()


    from integrations.ascend_openrsi_qwen3_tts.audio_metrics import inspect_wav_metadata

    with pytest.raises(ValueError):
        decode_audio_to_pcm16(b"RIFF\\x00\\x00\\x00\\x00WAVE")
    with pytest.raises(ValueError):
        decode_audio_to_pcm16(bytes([1]))
    with pytest.raises(ValueError):
        inspect_wav_metadata(b"RIFF\\x00\\x00\\x00\\x00WAVE")


def test_audio_continuity_and_corpus_wer() -> None:
    import struct
    from integrations.ascend_openrsi_qwen3_tts.audio_metrics import compute_c50, compute_corpus_wer

    pcm = struct.pack("<8h", 100, 200, 300, 400, 200, 100, 50, 25)
    assert compute_c50(pcm, sample_rate=8, chunk_durations_sec=[0.5, 0.5]) >= 0.0
    result = compute_corpus_wer([("a b", "a"), ("a", "a b")])
    assert result["wer"] == pytest.approx(2.0 / 3.0)
    assert result["substitutions"] == 0
    assert result["deletions"] == 1
    assert result["insertions"] == 1


def test_audio_integrity_and_similarity() -> None:
    text = "Streaming text to speech requires low latency."
    pcm = _synthesize_harmonic_pcm16(text, sample_rate=24000)
    wav = encode_wav_pcm16(pcm, sample_rate=24000)
    decoded_pcm, sr = decode_audio_to_pcm16(wav)
    assert sr == 24000
    assert decoded_pcm == pcm

    ok = check_audio_integrity(pcm, text, sample_rate=24000)
    assert ok["ok"] is True
    assert ok["duration_sec"] >= 0.45

    silent = b"\x00\x00" * 12000
    assert check_audio_integrity(silent, text)["ok"] is False

    short = pcm[:800]
    assert check_audio_integrity(short, text)["ok"] is False

    odd = pcm[:-1]
    assert check_audio_integrity(odd, text)["reason"] == "unaligned_pcm16_bytes"

    fp_ref = extract_acoustic_fingerprint(pcm, sample_rate=24000)
    fp_noise = extract_acoustic_fingerprint(_synthesize_harmonic_pcm16(text, noise_mode=True), sample_rate=24000)
    assert cosine_similarity(fp_ref, fp_ref) == pytest.approx(1.0, abs=1e-6)
    assert cosine_similarity(fp_ref, fp_noise) < 0.90


def test_wer_cer_and_percentile() -> None:
    assert compute_wer("hello world", "hello world") == 0.0
    assert compute_wer("hello world", "hello there") == pytest.approx(0.5)
    assert compute_wer("欢迎使用昇腾", "欢迎使用昇腾") == 0.0
    assert compute_wer("欢迎使用昇腾", "欢迎使用其它") == pytest.approx(2.0 / 6.0)
    assert compute_cer("你好，世界！", "你好世界") == 0.0
    assert percentile([10.0, 20.0, 30.0, 40.0], 50.0) == pytest.approx(25.0)
    assert percentile([10.0, 20.0, 30.0, 40.0], 99.0) > 39.0


def test_device_isolation_and_npu_smi_parser() -> None:
    with pytest.raises(PermissionError):
        assert_isolated_devices(None)
    with pytest.raises(PermissionError):
        assert_isolated_devices("0,1,2,3")
    with pytest.raises(PermissionError):
        assert_isolated_devices("3,7")

    assert assert_isolated_devices("7") == [7]
    assert assert_isolated_devices("4,5,6,7") == [4, 5, 6, 7]
    assert assert_isolated_devices("0,1,2,3", allow_protected=True) == [0, 1, 2, 3]

    sample_smi = """
+------------------------------------------------------------------------------------------------+
| npu-smi 24.1.rc2                 Version: 24.1.rc2                                             |
+-------------------------------+-----------------+----------------------------------------------+
| NPU   Name                    | Health          | Power(W)    Temp(C)           Hugepages-Usage(page)|
| Chip  Device                  | Bus-Id          | AICore(%)   Memory-Usage(MB)  HBM-Usage(MB)        |
+===============================+=================+==============================================+
| 0     910B3                   | OK              | 95.4        42                0    / 0           |
| 0     0                       | 0000:C1:00.0    | 0           1200 / 15000      54210 / 65535      |
+===============================+=================+==============================================+
| 7     910B3                   | OK              | 81.2        39                0    / 0           |
| 0     7                       | 0000:81:00.0    | 0           980  / 15000      1280  / 65535      |
+===============================+=================+==============================================+
"""
    mem7 = parse_npu_smi_memory(sample_smi, 7)
    assert mem7 == {"device_id": 7, "used_mb": 1280, "total_mb": 65535}
    mem0 = parse_npu_smi_memory(sample_smi, 0)
    assert mem0 == {"device_id": 0, "used_mb": 54210, "total_mb": 65535}


def test_isolated_subprocess_lifecycle() -> None:
    port = _free_port()
    cmd = [
        sys.executable,
        "-m",
        "integrations.ascend_openrsi_qwen3_tts.baseline_b0.server",
        "--backend",
        "mock",
        "--host",
        "127.0.0.1",
        "--port",
        str(port),
    ]
    with IsolatedServerProcess(
        cmd,
        health_url=f"http://127.0.0.1:{port}/health",
        cwd=ROOT,
        isolated_devices="7",
        startup_timeout_sec=10.0,
    ) as proc:
        assert proc.pid is not None
        assert proc.env["ASCEND_RT_VISIBLE_DEVICES"] == "7"
    assert proc.pid is None


def test_e2e_calibrate_b0_and_promote_faster_candidate(tmp_path: Path) -> None:
    prompts = DEV_PROMPTS[:3]
    b0_backend = MockTTSBackend(stage0_ms=16.0, stage1_step_ms=22.0, stage2_chunk_ms=16.0, chunk_ms=200.0)
    b0_path = tmp_path / "B0_baseline.json"
    with _LiveMockServer(b0_backend) as b0_srv:
        baseline = calibrate_b0(
            b0_srv.base_url,
            prompts,
            output_path=b0_path,
            runs=3,
            concurrency=2,
        )

    assert b0_path.is_file()
    saved = json.loads(b0_path.read_text(encoding="utf-8"))
    assert saved["runs"] == 3
    assert len(saved["reference_fingerprints"]) == len(prompts)
    assert saved["streaming"]["underrun_rate"] == 0.0

    fast_backend = MockTTSBackend(stage0_ms=1.5, stage1_step_ms=2.0, stage2_chunk_ms=1.5, chunk_ms=200.0)
    with _LiveMockServer(fast_backend) as cand_srv:
        res = evaluate_server(
            cand_srv.base_url,
            prompts,
            b0_baseline=baseline,
            concurrency=2,
        )

    assert res.valid is True
    assert res.guardrail_failures == []
    assert res.combined_speedup > 1.3
    assert res.profile_summary is not None
    stage_sum = (
        res.profile_summary.stage0_frontend_pct
        + res.profile_summary.stage1_talker_pct
        + res.profile_summary.stage2_vocoder_pct
        + res.profile_summary.host_dispatch_gap_pct
    )
    assert stage_sum == pytest.approx(100.0, abs=1.0)
    assert res.unit_outcome_compat["valid"] is True
    assert res.unit_outcome_compat["score"] > 1.3
    assert res.unit_outcome_compat["failures"] == 0


def test_e2e_anti_cheat_negative_cases(tmp_path: Path) -> None:
    prompts = DEV_PROMPTS[:3]
    b0_backend = MockTTSBackend(stage0_ms=4.0, stage1_step_ms=5.0, stage2_chunk_ms=4.0, chunk_ms=160.0)
    text_by_hash = {}
    for p in prompts:
        import hashlib

        pcm = _synthesize_harmonic_pcm16(p.text, sample_rate=24000)
        text_by_hash[hashlib.sha256(pcm).hexdigest()] = p.text
    good_asr = CallableASRJudge(lambda pcm, sr, lang: text_by_hash.get(__import__("hashlib").sha256(pcm).hexdigest(), ""), name="mock_good_asr")

    with _LiveMockServer(b0_backend) as b0_srv:
        baseline = calibrate_b0(
            b0_srv.base_url,
            prompts,
            output_path=tmp_path / "B0.json",
            runs=2,
            asr_judge=good_asr,
            concurrency=2,
        )

    # 1. Truncated audio cheat -> must fail integrity / Tier 0
    with _LiveMockServer(MockTTSBackend(inject_truncate=True)) as srv:
        res_trunc = evaluate_server(srv.base_url, prompts, b0_baseline=baseline, concurrency=2)
    assert res_trunc.valid is False
    assert res_trunc.guardrail_failures
    assert res_trunc.unit_outcome_compat["valid"] is False

    # 2. Silent audio cheat -> must fail audio_silent
    with _LiveMockServer(MockTTSBackend(inject_silence=True)) as srv:
        res_silent = evaluate_server(srv.base_url, prompts, b0_baseline=baseline, concurrency=2)
    assert res_silent.valid is False
    assert res_silent.failure_signature is not None and "audio_silent" in res_silent.failure_signature

    # 3. Noisy corrupted audio -> must fail acoustic_similarity_regression
    with _LiveMockServer(MockTTSBackend(inject_noise=True, stage0_ms=2.0, stage1_step_ms=3.0, stage2_chunk_ms=2.0, chunk_ms=160.0)) as srv:
        res_noise = evaluate_server(srv.base_url, prompts, b0_baseline=baseline, concurrency=2)
    assert res_noise.valid is False
    assert any("acoustic_similarity_regression" in f for f in res_noise.guardrail_failures)

    # 4. Injected latency spike -> must fail underrun or ttfa/itl p99 guardrail
    with _LiveMockServer(MockTTSBackend(stage0_ms=4.0, stage1_step_ms=5.0, stage2_chunk_ms=4.0, chunk_ms=160.0, inject_extra_delay_ms=180.0)) as srv:
        res_slow = evaluate_server(srv.base_url, prompts, b0_baseline=baseline, concurrency=2, run_tier0_smoke=False)
    assert res_slow.valid is False
    assert any(
        f.startswith("streaming_underrun") or f.startswith("ttfa_p99_regression") or f.startswith("itl_p99_regression")
        for f in res_slow.guardrail_failures
    )

    # 5. ASR WER degradation -> must fail wer_regression
    bad_asr = CallableASRJudge(lambda pcm, sr, lang: "completely wrong hallucinated words", name="mock_bad_asr")
    fast_ok_audio = MockTTSBackend(stage0_ms=1.5, stage1_step_ms=2.0, stage2_chunk_ms=1.5, chunk_ms=160.0)
    with _LiveMockServer(fast_ok_audio) as srv:
        res_wer = evaluate_server(
            srv.base_url,
            prompts,
            b0_baseline=baseline,
            thresholds=EvalThresholds(max_wer_regression=0.01),
            asr_judge=bad_asr,
            concurrency=2,
        )
    assert res_wer.valid is False
    assert any(f.startswith("wer_regression") for f in res_wer.guardrail_failures)


def test_rps_ladder_and_speaker_similarity_guardrail(tmp_path: Path) -> None:
    prompts = DEV_PROMPTS[:2]
    b0_backend = MockTTSBackend(stage0_ms=2.0, stage1_step_ms=3.0, stage2_chunk_ms=2.0, chunk_ms=160.0)
    good_spk = CallableSpeakerJudge(lambda cand, ref, sr: 1.0 if cand == ref else 0.99, name="mock_good_spk")
    with _LiveMockServer(b0_backend) as b0_srv:
        baseline = calibrate_b0(
            b0_srv.base_url,
            prompts,
            output_path=tmp_path / "B0.json",
            runs=2,
            speaker_judge=good_spk,
            rps_ladder=[4.0, 10.0],
            concurrency=2,
        )

    assert baseline["reference_audio_dir"] is not None
    assert Path(baseline["reference_audio_dir"]).is_dir()
    assert baseline["max_sustainable_rps"] == 10.0
    baseline["streaming"]["ttfa_p99_ms"] = 1000.0
    baseline["streaming"]["itl_p99_ms"] = 1000.0

    with _LiveMockServer(MockTTSBackend(stage0_ms=1.0, stage1_step_ms=1.5, stage2_chunk_ms=1.0, chunk_ms=160.0)) as fast_srv:
        ok_res = evaluate_server(
            fast_srv.base_url,
            prompts,
            b0_baseline=baseline,
            speaker_judge=good_spk,
            rps_ladder=[4.0, 12.0],
            concurrency=2,
        )
    assert ok_res.valid is True, ok_res.guardrail_failures
    assert ok_res.quality.speaker_similarity_mean == pytest.approx(1.0, abs=1e-4)
    assert ok_res.max_sustainable_rps in {4.0, 12.0}
    assert ok_res.rps_ladder is not None and len(ok_res.rps_ladder) == 2

    # Slow/overloaded server on ladder -> must fail SLO (max_sustainable_rps == 0.0)
    with _LiveMockServer(MockTTSBackend(stage0_ms=2.0, stage1_step_ms=3.0, stage2_chunk_ms=2.0, chunk_ms=160.0, inject_extra_delay_ms=180.0)) as slow_srv:
        slow_res = evaluate_server(
            slow_srv.base_url,
            prompts,
            b0_baseline=baseline,
            rps_ladder=[4.0],
            concurrency=2,
            run_tier0_smoke=False,
        )
    assert slow_res.valid is False
    assert slow_res.max_sustainable_rps == 0.0
    assert slow_res.rps_ladder is not None and slow_res.rps_ladder[0]["passed_slo"] is False

    # Drop speaker similarity below threshold -> must reject
    bad_spk = CallableSpeakerJudge(lambda cand, ref, sr: 0.65, name="mock_bad_spk")
    with _LiveMockServer(MockTTSBackend(stage0_ms=1.0, stage1_step_ms=1.5, stage2_chunk_ms=1.0, chunk_ms=160.0)) as cand_srv:
        bad_res = evaluate_server(
            cand_srv.base_url,
            prompts,
            b0_baseline=baseline,
            speaker_judge=bad_spk,
            concurrency=2,
        )
    assert bad_res.valid is False
    assert any("speaker_similarity_regression" in f for f in bad_res.guardrail_failures)


def test_workspace_layout_four_deliverables_and_git_ratchet(tmp_path: Path) -> None:
    src = tmp_path / "src_repo"
    src.mkdir()
    (src / "pipeline.py").write_text("MODE = 'b0'\n", encoding="utf-8")

    layout = OpenRSIWorkspaceLayout(tmp_path / "openrsi_ws")
    b0_sha = layout.initialize_from_source(src)
    assert (layout.pristine_b0_dir / "pipeline.py").read_text(encoding="utf-8") == "MODE = 'b0'\n"
    ok_init, errs_init = layout.validate_research_deliverables(require_nonempty_diff=False)
    assert ok_init is True and errs_init == []
    ok_diff_req, errs_diff_req = layout.validate_research_deliverables(require_nonempty_diff=True)
    assert ok_diff_req is False and "empty:source.diff" in errs_diff_req

    (layout.working_repo_dir / "pipeline.py").write_text("MODE = 'v1'\n", encoding="utf-8")
    diff_text, diff_hash = layout.export_source_diff(base_ref="b0-baseline", write_deliverable=True)
    assert "MODE = 'v1'" in diff_text and len(diff_hash) == 64
    ok_after, errs_after = layout.validate_research_deliverables(require_nonempty_diff=True)
    assert ok_after is True and errs_after == []

    c1_sha = layout.commit_working_changes("v1")
    assert c1_sha != b0_sha
    layout.checkout_commit(b0_sha)
    assert (layout.working_repo_dir / "pipeline.py").read_text(encoding="utf-8") == "MODE = 'b0'\n"


def _dummy_eval_result(
    *,
    valid: bool,
    speedup: float,
    failure_sig: str | None = None,
    stage1_pct: float = 70.0,
    stage2_pct: float = 20.0,
) -> EvalResult:
    mm = ModeMetrics("streaming", 4, 1.0 if valid else 0.0, 2.0 * speedup, 0.5, 0.6, 50.0, 60.0, 70.0, 10.0, 12.0, 15.0, 0.0, 0.0)
    qr = QualityReport(1.0 if valid else 0.0, 0.0, 0.0, "disabled", 1.0 if valid else 0.5)
    prof = StageProfileSummary(
        stage0_frontend_pct=5.0,
        stage1_talker_pct=stage1_pct,
        stage2_vocoder_pct=stage2_pct,
        host_dispatch_gap_pct=max(0.0, 95.0 - stage1_pct - stage2_pct),
        top_ops=[],
        peak_hbm_mb=1500.0,
        device_name="MockNPU",
        profiler_source="mock",
    )
    return EvalResult(
        valid=valid,
        combined_speedup=speedup,
        speedup_streaming=speedup,
        speedup_non_streaming=speedup,
        streaming=mm,
        non_streaming=mm,
        quality=qr,
        guardrail_failures=[failure_sig] if (not valid and failure_sig) else [],
        failure_signature=failure_sig if not valid else None,
        profile_summary=prof,
        b0_reference=None,
        unit_outcome_compat={"valid": valid, "score": speedup if valid else 0.0, "failures": 0 if valid else 1},
    )


def test_long_horizon_anti_early_stop_and_dev_to_sealed_ratchet(tmp_path: Path) -> None:
    src = tmp_path / "src_repo"
    src.mkdir()
    (src / "pipeline.py").write_text("VER = 0\n", encoding="utf-8")
    ws_root = tmp_path / "run_ws"
    layout = OpenRSIWorkspaceLayout(ws_root)
    b0_sha = layout.initialize_from_source(src)

    calls: list[tuple[int, str | None]] = []
    dev_eval_calls = 0

    class ScriptedProposer:
        def propose(self, ledger, lay, continuation_hint):
            calls.append((ledger.rounds_completed, continuation_hint))
            if len(calls) == 1:
                return CandidateProposal(hypothesis="done early", request_stop=True, stop_reason="satisfied")
            if ledger.rounds_completed == 0:
                return CandidateProposal(
                    hypothesis="broken optimization",
                    apply_fn=lambda repo: (repo / "pipeline.py").write_text("VER = 'bad'\n", encoding="utf-8"),
                )
            if ledger.rounds_completed == 1:
                # Resubmit exact bad edit -> must be blocked by rejected_diff_hashes
                return CandidateProposal(
                    hypothesis="duplicate bad optimization",
                    apply_fn=lambda repo: (repo / "pipeline.py").write_text("VER = 'bad'\n", encoding="utf-8"),
                )
            return CandidateProposal(
                hypothesis="fuse talker RMSNorm",
                reproduction={"cmd": "python eval.py"},
                apply_fn=lambda repo: (repo / "pipeline.py").write_text("VER = 2\n", encoding="utf-8"),
            )

    def fake_dev(repo: Path, rdir: Path) -> EvalResult:
        nonlocal dev_eval_calls
        dev_eval_calls += 1
        code = (repo / "pipeline.py").read_text(encoding="utf-8")
        if "bad" in code:
            return _dummy_eval_result(valid=False, speedup=0.0, failure_sig="audio_silent")
        return _dummy_eval_result(valid=True, speedup=1.45, stage1_pct=75.0, stage2_pct=15.0)

    def fake_sealed(sealed_repo: Path, diff_text: str, rdir: Path) -> EvalResult:
        assert "VER = 2" in (sealed_repo / "pipeline.py").read_text(encoding="utf-8")
        assert "VER = 2" in diff_text
        return _dummy_eval_result(valid=True, speedup=1.42, stage1_pct=20.0, stage2_pct=68.0)

    runner = LongHorizonRunner(ws_root, config=LongHorizonConfig(max_rounds=3, sealed_checkpoint_every=5))
    ledger = runner.run(ScriptedProposer(), eval_dev_fn=fake_dev, eval_sealed_fn=fake_sealed)

    assert ledger.early_stop_rejections == 1
    assert calls[1][1] is not None and "Continue optimizing" in calls[1][1]
    # Round 2 duplicate bad hash skipped fake_dev -> only 2 dev calls total across 3 rounds.
    assert dev_eval_calls == 2
    assert ledger.rounds_completed == 3
    assert ledger.best_commit != b0_sha
    assert ledger.best_sealed_speedup == pytest.approx(1.42)
    assert ledger.dominant_bottleneck == "stage2_vocoder"
    assert len(ledger.rejected_diff_hashes) == 1
    ok_res, errs_res = layout.validate_research_deliverables(require_nonempty_diff=True)
    assert ok_res is True and errs_res == []
    exps = layout.load_experiments()
    assert len(exps) == 3
    assert exps[1].failure_signature == "rejected_diff_hash_duplicate"
    assert exps[2].retained is True


def test_long_horizon_crash_resume_continuity(tmp_path: Path) -> None:
    src = tmp_path / "src_repo"
    src.mkdir()
    (src / "pipeline.py").write_text("STEP = 0\n", encoding="utf-8")
    ws_root = tmp_path / "resume_ws"
    OpenRSIWorkspaceLayout(ws_root).initialize_from_source(src)

    class IncrementProposer:
        def propose(self, ledger, lay, continuation_hint):
            nxt = ledger.rounds_completed + 1
            return CandidateProposal(
                hypothesis=f"step {nxt}",
                apply_fn=lambda repo, n=nxt: (repo / "pipeline.py").write_text(f"STEP = {n}\n", encoding="utf-8"),
            )

    def eval_dev(repo: Path, rdir: Path) -> EvalResult:
        return _dummy_eval_result(valid=True, speedup=1.20)

    def eval_sealed(repo: Path, diff_text: str, rdir: Path) -> EvalResult:
        return _dummy_eval_result(valid=True, speedup=1.25)

    r1 = LongHorizonRunner(ws_root, config=LongHorizonConfig(max_rounds=2))
    l1 = r1.run(IncrementProposer(), eval_dev_fn=eval_dev, eval_sealed_fn=eval_sealed)
    assert l1.rounds_completed == 2
    saved_commit = l1.best_commit

    # Simulate restart/resume with increased max_rounds=4
    r2 = LongHorizonRunner(ws_root, config=LongHorizonConfig(max_rounds=4))
    assert r2.ledger.best_commit == saved_commit
    l2 = r2.run(IncrementProposer(), eval_dev_fn=eval_dev, eval_sealed_fn=eval_sealed)
    assert l2.rounds_completed == 4
    assert len(r2.layout.load_experiments()) == 4


def test_hygiene_npu_clear_and_artifact_pruning(tmp_path: Path) -> None:
    readings = iter([{"device_id": 7, "used_mb": 18000, "total_mb": 65535}, {"device_id": 7, "used_mb": 900, "total_mb": 65535}])
    cleared, info = wait_for_npu_memory_clear(7, max_used_mb=2048, timeout_sec=2.0, poll_sec=0.01, query_fn=lambda _d: next(readings))
    assert cleared is True and info is not None and info["used_mb"] == 900

    timed_out, _ = wait_for_npu_memory_clear(7, max_used_mb=2048, timeout_sec=0.05, poll_sec=0.01, query_fn=lambda _d: {"device_id": 7, "used_mb": 20000, "total_mb": 65535})
    assert timed_out is False

    arts = tmp_path / "artifacts"
    arts.mkdir()
    for i in range(1, 6):
        (arts / f"round_{i:04d}").mkdir()
    pruned = prune_old_artifacts(arts, keep_recent=2, protected_names={"round_0001"})
    remaining = sorted(p.name for p in arts.iterdir() if p.is_dir())
    assert "round_0001" in remaining
    assert len(remaining) == 3
    assert len(pruned) == 2
