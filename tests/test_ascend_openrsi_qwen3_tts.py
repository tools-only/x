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
    MockTTSBackend,
    _synthesize_harmonic_pcm16,
    build_server,
)
from integrations.ascend_openrsi_qwen3_tts.contracts import EvalThresholds
from integrations.ascend_openrsi_qwen3_tts.datasets.sample_prompts import DEV_PROMPTS
from integrations.ascend_openrsi_qwen3_tts.npu_profiler import (
    assert_isolated_devices,
    parse_npu_smi_memory,
)
from integrations.ascend_openrsi_qwen3_tts.tcb.sandbox import IsolatedServerProcess
from integrations.ascend_openrsi_qwen3_tts.tcb.sealed_evaluator import (
    calibrate_b0,
    evaluate_server,
)


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


class _LiveMockServer:
    def __init__(self, backend: MockTTSBackend):
        self.port = _free_port()
        self.server = build_server("127.0.0.1", self.port, backend)
        self.base_url = f"http://127.0.0.1:{self.port}"
        self._thread = threading.Thread(target=self.server.serve_forever, daemon=True)

    def __enter__(self) -> _LiveMockServer:
        self._thread.start()
        return self

    def __exit__(self, exc_type, exc, tb) -> None:
        self.server.shutdown()
        self.server.server_close()
        self._thread.join(timeout=3.0)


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
    b0_backend = MockTTSBackend(stage0_ms=6.0, stage1_step_ms=8.0, stage2_chunk_ms=6.0, chunk_ms=160.0)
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

    fast_backend = MockTTSBackend(stage0_ms=1.5, stage1_step_ms=2.0, stage2_chunk_ms=1.5, chunk_ms=160.0)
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
