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
    compute_wer_counts,
    compute_corpus_wer,
    inspect_wav_metadata,
    compute_max_playback_underrun_s,
    compute_c50,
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
from integrations.ascend_openrsi_qwen3_tts.contracts import (
    EvalResult,
    EvalThresholds,
    ModeMetrics,
    QualityReport,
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
    with pytest.raises(PermissionError):
        assert_isolated_devices("0,1,2,3", allow_protected=True)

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


def test_e2e_calibrate_b0_and_promote_faster_candidate(tmp_path):
    prompts = DEV_PROMPTS[:2]
    with _LiveMockServer(MockTTSBackend(stage0_ms=20, stage1_step_ms=30, stage2_chunk_ms=20)) as server:
        baseline = calibrate_b0(server.base_url, prompts, output_path=tmp_path / "b0.json", runs=3, calibration_max_cv=0.5)
    assert baseline["runs"] == 3
    for mode in ("streaming", "non_streaming"):
        values = [r["metrics"]["qps"] for r in baseline["repetitions"] if r["mode"] == mode]
        assert baseline[mode]["qps"] == pytest.approx(sum(values) / 3)
    with _LiveMockServer(MockTTSBackend(stage0_ms=1, stage1_step_ms=1, stage2_chunk_ms=1)) as server:
        result = evaluate_server(server.base_url, prompts, b0_baseline=baseline)
    # Offline profile explicitly permits no ASR. Both modes must improve.
    assert result.valid, result.guardrail_failures
    assert result.status == "eligible"
    assert result.reward == result.unit_outcome_compat["score"]
    assert result.reward > 1
    assert len(result.comparisons) == 27


@pytest.mark.parametrize("fault,expected", [
    ({"inject_single_chunk": True}, "multichunk_ratio"),
    ({"inject_wrong_sample_rate": True}, "exact_audio_format"),
    ({"inject_short_audio_ratio": 0.01}, "audio_too_short"),
    ({"inject_silence": True}, "audio_silent"),
])
def test_e2e_official_structure_negative_cases(fault, expected):
    with _LiveMockServer(MockTTSBackend(**fault)) as server:
        result = evaluate_server(server.base_url, DEV_PROMPTS[:1])
    assert not result.valid
    assert any(expected in failure for failure in result.guardrail_failures)


def test_dual_mode_asr_and_no_acoustic_false_kill():
    # Phase/noise differences alone do not hard-fail; ASR is the quality judge.
    good = CallableASRJudge(lambda pcm, sr, lang: DEV_PROMPTS[0].text)
    with _LiveMockServer(MockTTSBackend(inject_noise=True)) as server:
        result = evaluate_server(server.base_url, DEV_PROMPTS[:1], asr_judge=good)
    assert result.valid
    bad = CallableASRJudge(lambda pcm, sr, lang: "wrong")
    with _LiveMockServer(MockTTSBackend()) as server:
        result = evaluate_server(server.base_url, DEV_PROMPTS[:1], asr_judge=bad)
    assert not result.valid
    assert "streaming:wer_corpus" in result.guardrail_failures
    assert "non_streaming:wer_corpus" in result.guardrail_failures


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
    (src / "sglang_omni").mkdir()
    (src / "sglang_omni" / "pipeline.py").write_text("VER = 0\n", encoding="utf-8")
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
                    apply_fn=lambda repo: (repo / "sglang_omni" / "pipeline.py").write_text("VER = 'bad'\n", encoding="utf-8"),
                )
            if ledger.rounds_completed == 1:
                # Resubmit exact bad edit -> must be blocked by rejected_diff_hashes
                return CandidateProposal(
                    hypothesis="duplicate bad optimization",
                    apply_fn=lambda repo: (repo / "sglang_omni" / "pipeline.py").write_text("VER = 'bad'\n", encoding="utf-8"),
                )
            return CandidateProposal(
                hypothesis="fuse talker RMSNorm",
                reproduction={"cmd": "python eval.py"},
                apply_fn=lambda repo: (repo / "sglang_omni" / "pipeline.py").write_text("VER = 2\n", encoding="utf-8"),
            )

    def fake_dev(repo: Path, rdir: Path) -> EvalResult:
        nonlocal dev_eval_calls
        dev_eval_calls += 1
        code = (repo / "sglang_omni" / "pipeline.py").read_text(encoding="utf-8")
        if "bad" in code:
            return _dummy_eval_result(valid=False, speedup=0.0, failure_sig="audio_silent")
        return _dummy_eval_result(valid=True, speedup=1.45, stage1_pct=75.0, stage2_pct=15.0)

    def fake_sealed(sealed_repo: Path, diff_text: str, rdir: Path) -> EvalResult:
        assert "VER = 2" in (sealed_repo / "sglang_omni" / "pipeline.py").read_text(encoding="utf-8")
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
    assert exps[1].failure_signature == "semantic_diff_duplicate"
    assert exps[2].retained is True


def test_long_horizon_crash_resume_continuity(tmp_path: Path) -> None:
    src = tmp_path / "src_repo"
    src.mkdir()
    (src / "sglang_omni").mkdir()
    (src / "sglang_omni" / "pipeline.py").write_text("STEP = 0\n", encoding="utf-8")
    ws_root = tmp_path / "resume_ws"
    OpenRSIWorkspaceLayout(ws_root).initialize_from_source(src)

    class IncrementProposer:
        def propose(self, ledger, lay, continuation_hint):
            nxt = ledger.rounds_completed + 1
            return CandidateProposal(
                hypothesis=f"step {nxt}",
                apply_fn=lambda repo, n=nxt: (repo / "sglang_omni" / "pipeline.py").write_text(f"STEP = {n}\n", encoding="utf-8"),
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


def test_frozen_protocol_and_official_reward_formula():
    from integrations.ascend_openrsi_qwen3_tts.protocol import (
        OPENRSI_PROTOCOL_VERSION, REPETITION_SEEDS, REWARD_WEIGHT_STREAMING,
    )
    from integrations.ascend_openrsi_qwen3_tts.tcb.sealed_evaluator import reward_from_speedups

    assert OPENRSI_PROTOCOL_VERSION == "openrsi-qwen3-tts-0.6b-dual-mode-v8"
    assert REPETITION_SEEDS == (42, 43, 44)
    assert reward_from_speedups(1.25, 1.0) == pytest.approx(1.25 ** (2 / 3))


def test_audio_metadata_underrun_and_micro_wer_counts():
    pcm = b"\x01\x00" * 24000
    metadata = inspect_wav_metadata(encode_wav_pcm16(pcm))
    assert metadata == (pcm, 24000, 1, "PCM_16", 1.0)
    assert compute_max_playback_underrun_s([0.1, 0.2], [0.15]) == pytest.approx(0.05)
    assert compute_max_playback_underrun_s([0.1], []) is None
    assert compute_c50([0.0, 0.051, None]) == (0.5, 2, 1)
    counts = [compute_wer_counts("one", "wrong"), compute_wer_counts("one two three", "one two three")]
    assert compute_corpus_wer(counts) == pytest.approx(1 / 4)


@pytest.mark.parametrize("mode,metric,value", [
    ("non_streaming", "audio_throughput_s_per_s", .969),
    ("non_streaming", "latency_p95_s", 1.031),
    ("non_streaming", "rtf_p99", 1.031),
    ("streaming", "audio_ttfp_p95_s", 1.031),
    ("streaming", "c50", .969),
    ("streaming", "wer_corpus", .0201),
])
def test_official_gate_boundaries(mode, metric, value):
    from integrations.ascend_openrsi_qwen3_tts.tcb.sealed_evaluator import compare_against_b0
    from dataclasses import replace
    mm = _dummy_eval_result(valid=True, speedup=1).streaming
    for name in ("audio_throughput_s_per_s", "latency_mean_s", "latency_median_s", "latency_p95_s", "latency_p99_s", "rtf_mean", "rtf_median", "rtf_p95", "rtf_p99", "audio_ttfp_mean_s", "audio_ttfp_median_s", "audio_ttfp_p95_s", "audio_ttfp_p99_s", "c50"):
        setattr(mm, name, 1.0)
    mm.wer_corpus = 0.0
    baseline = {"streaming": mm.to_dict(), "non_streaming": mm.to_dict()}
    changed = replace(mm, **{metric: value})
    comparisons = compare_against_b0(baseline, changed if mode == "streaming" else mm, changed if mode == "non_streaming" else mm)
    assert len(comparisons) == 27
    assert not next(c for c in comparisons if c.mode == mode and c.metric == metric).passed


def test_scope_dataset_digest_semantic_guard_and_topology(tmp_path):
    from integrations.ascend_openrsi_qwen3_tts.tcb.anti_cheat import validate_candidate_scope
    from integrations.ascend_openrsi_qwen3_tts.tcb.proposal_guard import analyze_proposal_diff, category_is_saturated
    from integrations.ascend_openrsi_qwen3_tts.tcb.topology import AscendClusterTopology
    from integrations.ascend_openrsi_qwen3_tts.datasets.seed_tts import load_seed_tts_en_parquet
    before, after, research = (tmp_path / name for name in ("before", "after", "research"))
    for root in (before, after):
        (root / "sglang_omni").mkdir(parents=True)
    research.mkdir()
    for name in ("hypothesis.md", "experiments.json", "reproduction.json", "source.diff"):
        (research / name).write_text("{}")
    (before / "sglang_omni/http.py").write_text('"""doc"""\nfrom __future__ import annotations\nx = 1\n')
    (after / "sglang_omni/http.py").write_text('# comment\ny = 1\n')
    assert analyze_proposal_diff(before, after, ["sglang_omni/http.py"])["is_cosmetic_or_noop"]
    assert category_is_saturated({"http_shell": {"consecutive_no_improvement": 2}}, "http_shell", 81)
    assert validate_candidate_scope(before, after, research)[0]
    (after / "sglang_omni/http.py").write_text('path = "/sealed_data"')
    assert not validate_candidate_scope(before, after, research)[0]
    (research / "source.diff").unlink()
    assert not validate_candidate_scope(before, after, research)[0]
    parquet = tmp_path / "fake.parquet"
    parquet.write_bytes(b"not parquet")
    with pytest.raises(ValueError, match="SHA-256"):
        load_seed_tts_en_parquet(parquet)
    assert AscendClusterTopology().validate() == (4, 5, 6, 7)
    with pytest.raises(PermissionError):
        AscendClusterTopology(dev_device=0).validate()


def test_container_mapping_pid_clear_and_failover(monkeypatch):
    from integrations.ascend_openrsi_qwen3_tts import npu_profiler
    from integrations.ascend_openrsi_qwen3_tts.tcb.lifecycle import record_device_failure
    from types import SimpleNamespace
    monkeypatch.setattr(npu_profiler.glob, "glob", lambda _: ["/dev/davinci0"])
    monkeypatch.setenv("OPENRSI_ISOLATED_CONTAINER_HOST_NPU", "7")
    assert assert_isolated_devices("0") == [0]
    monkeypatch.setenv("OPENRSI_ISOLATED_CONTAINER_HOST_NPU", "2")
    with pytest.raises(PermissionError):
        assert_isolated_devices("0")
    assert npu_profiler.parse_npu_smi_processes("| NPU Chip Process ID |\n| 5 0 1234 python 100 |", 5) == [1234]
    ok, _ = wait_for_npu_memory_clear(5, timeout_sec=0, query_fn=lambda _: {"used_mb": 0}, process_query_fn=lambda _: [1234])
    assert not ok
    ledger = SimpleNamespace(consecutive_hw_failures=0, active_sealed_device=5, quarantined_devices=[])
    record_device_failure(ledger)
    assert ledger.active_sealed_device == 5
    record_device_failure(ledger)
    assert ledger.active_sealed_device == 7 and ledger.quarantined_devices == [5]


def test_omni_and_asr_http_roundtrip_and_redaction():
    from integrations.ascend_openrsi_qwen3_tts.audio_metrics import OpenAIASRHttpJudge, redact_asr_hypotheses
    from integrations.ascend_openrsi_qwen3_tts.baseline_b0.asr_judge_server import build_asr_server
    from integrations.ascend_openrsi_qwen3_tts.tcb.sealed_evaluator import evaluate_protocol
    prompt = DEV_PROMPTS[0]
    server = build_asr_server("127.0.0.1", 0, lambda wav, lang: prompt.text)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    judge = OpenAIASRHttpJudge(f"http://127.0.0.1:{server.server_port}", warmup=2)
    try:
        with _LiveMockServer(MockTTSBackend()) as tts:
            result = evaluate_protocol(tts.base_url, [prompt], profile="offline_mock", api_style="sglang_omni", asr_judge=judge)
        assert result.valid
        assert result.streaming.wer_corpus == result.non_streaming.wer_corpus == 0
        assert prompt.text not in redact_asr_hypotheses("hyp=" + prompt.text, [prompt.text])
    finally:
        server.shutdown()
        server.server_close()
        thread.join()


def test_baseline_override_and_arithmetic_mean(monkeypatch):
    from dataclasses import replace
    from integrations.ascend_openrsi_qwen3_tts.tcb.sealed_evaluator import load_b0_baseline, mean_mode_metrics
    monkeypatch.setenv("RSI_BASELINE_JSON", '{"sentinel": 42}')
    assert load_b0_baseline("missing.json") == {"sentinel": 42}
    mm = _dummy_eval_result(valid=True, speedup=1).streaming
    assert mean_mode_metrics([replace(mm, qps=x) for x in (1, 2, 9)]).qps == 4


def test_strict_dual_improvement_infrastructure_and_oracle(monkeypatch):
    from dataclasses import replace
    from integrations.ascend_openrsi_qwen3_tts.contracts import ContentionSummary
    from integrations.ascend_openrsi_qwen3_tts.tcb import sealed_evaluator as evaluator
    with _LiveMockServer(MockTTSBackend()) as server:
        base = evaluator.evaluate_server(server.base_url, DEV_PROMPTS[:1])
        baseline = {"streaming": base.streaming.to_dict(), "non_streaming": base.non_streaming.to_dict()}
        # Keep measured guards equal while injecting only the aggregate throughput ratios.
        monkeypatch.setattr(evaluator, "mean_mode_metrics", lambda entries: replace(base.streaming if entries[0].mode == "streaming" else base.non_streaming, mode=entries[0].mode, qps=baseline[entries[0].mode]["qps"] * (1.5 if entries[0].mode == "streaming" else .95)))
        result = evaluator.evaluate_server(server.base_url, DEV_PROMPTS[:1], b0_baseline=baseline)
        assert result.combined_speedup > 1
        assert not result.valid and result.status == "valid_but_ineligible" and result.reward == 0
        result = evaluator.evaluate_server(server.base_url, DEV_PROMPTS[:1], contention=ContentionSummary(1, 0, 2.5, 2.5, True))
        assert result.status == "infrastructure" and not result.valid
        result = evaluator.evaluate_server(server.base_url, DEV_PROMPTS[:1], pristine_oracle=True)
        assert result.pristine_oracle and result.reward == 1


def test_calibration_rejects_eight_percent_cv(monkeypatch):
    from dataclasses import replace
    from integrations.ascend_openrsi_qwen3_tts.contracts import RepetitionRecord, ContentionSummary
    from integrations.ascend_openrsi_qwen3_tts.tcb import sealed_evaluator as evaluator
    result = _dummy_eval_result(valid=True, speedup=1)
    # Population CV is eight percent exactly.
    offset = .08 * (3 / 2) ** .5
    result.repetitions = [RepetitionRecord(i, 42+i, mode, replace(result.streaming, qps=qps, mode=mode), 1, ContentionSummary(), 1) for i,qps in enumerate((1-offset, 1, 1+offset)) for mode in ("streaming", "non_streaming")]
    monkeypatch.setattr(evaluator, "evaluate_protocol", lambda *a, **k: result)
    with pytest.raises(RuntimeError, match="CV=0.0800"):
        evaluator.calibrate_b0("http://unused", DEV_PROMPTS[:1])


def test_profiler_probe_refresh_and_no_fixed_split():
    from urllib.request import Request, urlopen
    backend = MockTTSBackend(stage0_ms=1, stage1_step_ms=20, stage2_chunk_ms=1)
    with _LiveMockServer(backend) as server:
        def probe():
            with urlopen(Request(server.base_url + "/v1/profile_probe", data=b'{"text":"probe"}', headers={"Content-Type":"application/json"})) as response:
                return json.load(response)
        first = probe()
        backend.stage1_step_ms, backend.stage2_chunk_ms = 1, 80
        second = probe()
    assert first["stage1_talker_pct"] > second["stage1_talker_pct"]
    assert second["stage2_vocoder_pct"] > first["stage2_vocoder_pct"]
    source = (ROOT / "integrations/ascend_openrsi_qwen3_tts/baseline_b0/server.py").read_text()
    assert "forward_ms * 0.78" not in source


def test_sealed_missing_asr_and_simulated_health_are_invalid(monkeypatch):
    from dataclasses import replace
    from integrations.ascend_openrsi_qwen3_tts.tcb import sealed_evaluator as evaluator
    from integrations.ascend_openrsi_qwen3_tts import protocol
    # Bounded protocol fixture, no network or NPU; asserts the actual rejection path.
    monkeypatch.setattr(protocol, "SEED_TTS_EN_ROWS", 1)
    monkeypatch.setitem(protocol.EVAL_PROFILES, "openrsi_sealed", replace(protocol.EVAL_PROFILES["openrsi_sealed"], warmup=0))
    backend = MockTTSBackend(stage0_ms=1, stage1_step_ms=1, stage2_chunk_ms=1)
    backend.streaming_mode = "simulated"
    with _LiveMockServer(backend) as server:
        result = evaluator.evaluate_protocol(server.base_url, DEV_PROMPTS[:1], profile="openrsi_sealed")
    assert result.status == "candidate_invalid"
    assert "asr_judge_required" in result.guardrail_failures
    assert "streaming_mode_not_native" in result.guardrail_failures


def test_underrun_and_chunk_duration_validation():
    from integrations.ascend_openrsi_qwen3_tts.tcb.sealed_evaluator import _send_streaming
    with _LiveMockServer(MockTTSBackend(chunk_ms=80, inject_underrun_ms=160)) as server:
        measurement, _ = _send_streaming(server.base_url, DEV_PROMPTS[:1][0], EvalThresholds())
    assert measurement.max_playback_underrun_s > .05
    assert sum(measurement.chunk_audio_durations_s) == pytest.approx(measurement.duration_sec)
    with pytest.raises(ValueError, match="chunk_interval"):
        compute_max_playback_underrun_s([.1,.1], [])


def test_lifecycle_owned_process_restart(tmp_path):
    from integrations.ascend_openrsi_qwen3_tts.tcb.lifecycle import ServerLifecycleManager
    port = _free_port()
    cmd = [sys.executable, "-m", "integrations.ascend_openrsi_qwen3_tts.baseline_b0.server", "--port", str(port)]
    manager = ServerLifecycleManager(cmd, base_url=f"http://127.0.0.1:{port}", cwd=ROOT, device_id=5, cores=[], clear_fn=lambda *a, **k: (True, {"used_mb": 0}), startup_timeout_sec=10)
    with manager:
        assert manager.proc.poll() is None
        cache = manager.cache
    assert not cache.exists()
    assert manager.states == ["PRE_CLEAN", "SPAWN", "WAIT_READY", "MONITORED_RUN", "TEARDOWN", "POST_VERIFY"]



def test_profile_log_refresh_and_manifest_coverage(tmp_path):
    from integrations.ascend_openrsi_qwen3_tts.npu_profiler import parse_stage_profile_log
    from integrations.ascend_openrsi_qwen3_tts.tcb.anti_cheat import validate_manifest_coverage
    line = json.dumps({"stage0_ms": 1, "stage1_ms": 85, "stage2_ms": 10, "total_ms": 100, "top_ops": [{"name": "MatMul", "total_ms": 80}]})
    profile = parse_stage_profile_log(line)
    assert profile.stage1_talker_pct == 85
    assert profile.top_ops[0]["name"] == "MatMul"
    assert parse_stage_profile_log(line + "\n" + json.dumps({"stage0_ms": 1, "stage1_ms": 10, "stage2_ms": 85, "total_ms": 100})).stage2_vocoder_pct == 85
    model = tmp_path / "model"
    model.mkdir()
    weights = model / "weights.bin"
    weights.write_bytes(b"weights")
    dataset = tmp_path / "data.parquet"
    dataset.write_bytes(b"data")
    evaluator = tmp_path / "eval.py"
    evaluator.write_text("pass")
    paths = [weights, dataset, evaluator]
    manifest = {str(path.resolve()): __import__("hashlib").sha256(path.read_bytes()).hexdigest() for path in paths}
    assert validate_manifest_coverage(manifest, model, dataset, evaluator_files=[evaluator])[0]
    del manifest[str(weights.resolve())]
    assert not validate_manifest_coverage(manifest, model, dataset, evaluator_files=[evaluator])[0]


def test_lifecycle_failover_drives_retry_and_owns_device():
    from integrations.ascend_openrsi_qwen3_tts.tcb.lifecycle import FailoverLifecycleFactory, InfrastructureError
    from types import SimpleNamespace
    devices = []
    class FakeManager:
        def __init__(self, device_id, **kwargs):
            self.device_id = device_id
        def __enter__(self):
            devices.append(self.device_id)
            if self.device_id == 5:
                raise InfrastructureError("PRE_CLEAN")
            return self
        def __exit__(self, *args):
            pass
    ledger = SimpleNamespace(active_sealed_device=5, consecutive_hw_failures=0, quarantined_devices=[])
    factory = FailoverLifecycleFactory([], base_url="http://unused", ledger=ledger, manager_factory=FakeManager)
    with factory(0, 42, "streaming") as manager:
        assert manager.device_id == 7
    assert devices == [5, 5, 7]
    assert ledger.quarantined_devices == [5]


def test_lifecycle_error_returns_infrastructure(monkeypatch):
    from integrations.ascend_openrsi_qwen3_tts.tcb import sealed_evaluator as evaluator
    from integrations.ascend_openrsi_qwen3_tts.tcb.lifecycle import InfrastructureError
    from contextlib import contextmanager
    @contextmanager
    def broken(*args):
        raise InfrastructureError("watchdog_stalled")
        yield
    result = evaluator.evaluate_protocol("http://unused", DEV_PROMPTS[:1], profile="offline_mock", server_lifecycle_factory=broken)
    assert result.status == "infrastructure" and not result.valid and result.reward == 0
    assert "watchdog_stalled" in result.failure_signature



def test_streaming_only_wer_rejected_and_profile_enters_result():
    from integrations.ascend_openrsi_qwen3_tts.tcb.sealed_evaluator import evaluate_server
    class ModeJudge:
        name = "mode_fixture"
        calls = 0
        def transcribe(self, *args):
            self.calls += 1
            return DEV_PROMPTS[0].text if self.calls == 1 else "wrong"
    with _LiveMockServer(MockTTSBackend()) as server:
        result = evaluate_server(server.base_url, DEV_PROMPTS[:1], asr_judge=ModeJudge())
    assert result.non_streaming.wer_corpus == 0
    assert result.streaming.wer_corpus > .02
    assert not result.valid
    assert result.profile_summary is not None


def test_oracle_cli_roundtrip(tmp_path):
    import subprocess
    from integrations.ascend_openrsi_qwen3_tts.tcb.sealed_evaluator import evaluate_server
    source = tmp_path / "source"
    source.mkdir()
    (source / "engine.py").write_text("VALUE = 1\n")
    dataset = tmp_path / "prompts.jsonl"
    dataset.write_text(json.dumps(DEV_PROMPTS[0].to_dict()), encoding="utf-8")
    with _LiveMockServer(MockTTSBackend()) as server:
        result = evaluate_server(server.base_url, DEV_PROMPTS[:1])
        # Generous performance reference avoids asserting wall-clock equality.
        baseline = {"streaming": result.streaming.to_dict(), "non_streaming": result.non_streaming.to_dict()}
        for mode in baseline.values():
            mode["audio_throughput_s_per_s"] = 0
            mode["c50"] = 0
            for key in mode:
                if key.startswith(("latency_", "rtf_", "audio_ttfp_")):
                    mode[key] = 100
        b0 = tmp_path / "b0.json"
        b0.write_text(json.dumps(baseline))
        output = tmp_path / "oracle.json"
        command = [sys.executable, "-m", "integrations.ascend_openrsi_qwen3_tts.tcb.sealed_evaluator", "verify-oracle", "--profile", "offline_mock", "--api-style", "native", "--base-url", server.base_url, "--dataset", str(dataset), "--b0-baseline", str(b0), "--pristine-dir", str(source), "--candidate-dir", str(source), "--output", str(output)]
        proc = subprocess.run(command, capture_output=True, text=True, timeout=30)
    assert proc.returncode == 0, proc.stderr
    payload = json.loads(output.read_text())
    assert payload["pristine_oracle"] and payload["reward"] == 1
    assert payload["unit_outcome_compat"]["score"] == 1


def test_http_category_third_attempt_rejected(tmp_path):
    source = tmp_path / "src"
    (source / "sglang_omni").mkdir(parents=True)
    (source / "sglang_omni/http.py").write_text("VALUE = 0\n")
    layout = OpenRSIWorkspaceLayout(tmp_path / "workspace")
    layout.initialize_from_source(source)
    calls = []
    hints = []
    class Proposer:
        def propose(self, ledger, layout, continuation_hint):
            n = ledger.rounds_completed + 1
            hints.append(continuation_hint)
            return CandidateProposal(hypothesis=f"http {n}", apply_fn=lambda root: (root / "sglang_omni/http.py").write_text(f"VALUE = {n}\n"))
    def dev(*args):
        calls.append(1)
        return _dummy_eval_result(valid=True, speedup=1, stage1_pct=85, stage2_pct=10)
    runner = LongHorizonRunner(layout.root_dir, config=LongHorizonConfig(max_rounds=3, sealed_checkpoint_every=0))
    ledger = runner.run(Proposer(), eval_dev_fn=dev, eval_sealed_fn=lambda *args: pytest.fail("unexpected sealed"))
    assert len(calls) == 2
    assert ledger.category_stats["http_shell"]["saturated"]
    assert ledger.last_status.startswith("category_saturated")
    assert "http_shell" in hints[-1]


def test_manifest_mutation_detected_and_stream_duration_mismatch(monkeypatch, tmp_path):
    from integrations.ascend_openrsi_qwen3_tts.tcb.anti_cheat import verify_sha256_manifest
    from integrations.ascend_openrsi_qwen3_tts.tcb import sealed_evaluator as evaluator
    path = tmp_path / "frozen"
    path.write_bytes(b"before")
    digest = __import__("hashlib").sha256(path.read_bytes()).hexdigest()
    assert verify_sha256_manifest({"asset": digest}, {"asset": path})[0]
    path.write_bytes(b"after")
    assert not verify_sha256_manifest({"asset": digest}, {"asset": path})[0]
    original = evaluator.inspect_wav_metadata
    def mismatch(*args):
        pcm, rate, channels, subtype, duration = original(*args)
        return pcm, rate, channels, subtype, duration + 1
    monkeypatch.setattr(evaluator, "inspect_wav_metadata", mismatch)
    with _LiveMockServer(MockTTSBackend()) as server:
        result = evaluator.evaluate_server(server.base_url, DEV_PROMPTS[:1])
    assert not result.valid and "chunk_duration_conservation" in result.guardrail_failures


def test_midrun_failover_retries_whole_repetition_and_serialization():
    from types import SimpleNamespace
    from integrations.ascend_openrsi_qwen3_tts.tcb.lifecycle import FailoverLifecycleFactory, InfrastructureError
    from integrations.ascend_openrsi_qwen3_tts.tcb.sealed_evaluator import evaluate_protocol
    from integrations.ascend_openrsi_qwen3_tts.contracts import EvalResult
    devices = []
    with _LiveMockServer(MockTTSBackend(stage0_ms=1, stage1_step_ms=1, stage2_chunk_ms=1)) as server:
        class Manager:
            def __init__(self, device_id, **kwargs):
                self.device_id = device_id
                self.base_url = server.base_url
            def __enter__(self):
                devices.append(self.device_id)
                return self
            def __exit__(self, *args):
                if self.device_id == 5:
                    raise InfrastructureError("POST_VERIFY", "residual PID")
        ledger = SimpleNamespace(active_sealed_device=5, consecutive_hw_failures=0, quarantined_devices=[])
        factory = FailoverLifecycleFactory([], base_url=server.base_url, ledger=ledger, manager_factory=Manager)
        result = evaluate_protocol(server.base_url, DEV_PROMPTS[:1], profile="offline_mock", server_lifecycle_factory=factory)
    assert result.valid
    assert devices == [5, 5, 7, 7]
    assert len(result.repetitions) == 2
    assert ledger.active_sealed_device == 7
    restored = EvalResult.from_dict(result.to_dict())
    assert restored.repetitions[0].metrics.qps == result.repetitions[0].metrics.qps
    assert restored.repetitions[0].guard_failures == []
    assert restored.streaming.to_dict()["throughput_qps"] == result.streaming.qps
    legacy = result.to_dict()
    for record in legacy["repetitions"]:
        record.pop("guard_failures")
    assert EvalResult.from_dict(legacy).repetitions[0].guard_failures is None


def test_repetition_format_union_and_coverage_cannot_hide_failures():
    from dataclasses import replace
    from integrations.ascend_openrsi_qwen3_tts.tcb.sealed_evaluator import _aggregate_mode, mean_mode_metrics
    first = _aggregate_mode("streaming", [], 1)
    first.observed_audio_formats = [[24000, 1, "PCM_16"]]
    first.success_rate = 1
    second = replace(first, observed_audio_formats=[[16000, 1, "PCM_16"]], success_rate=.99)
    aggregated = mean_mode_metrics([first, second])
    assert len(aggregated.observed_audio_formats) == 2
    assert aggregated.success_rate == .99


def test_cpu_contention_reader_and_failed_asr_are_infrastructure():
    from integrations.ascend_openrsi_qwen3_tts.npu_profiler import CpuContentionMonitor
    from integrations.ascend_openrsi_qwen3_tts.tcb.sealed_evaluator import evaluate_server
    readings = iter(["cpu4 0 0 0 0", "cpu4 90 0 0 10"])
    owned = iter([{4: 0}, {4: 80}])
    monitor = CpuContentionMonitor([4], stat_reader=lambda: next(readings), owned_ticks_reader=lambda: next(owned))
    monitor.sample()
    monitor.sample()
    assert monitor.summary().supported
    assert monitor.summary().peak_foreign_cores == pytest.approx(.1)
    class BrokenJudge:
        name = "http_fixture"
        def transcribe(self, *args):
            raise OSError("judge disconnected")
    with _LiveMockServer(MockTTSBackend()) as server:
        result = evaluate_server(server.base_url, DEV_PROMPTS[:1], asr_judge=BrokenJudge())
    assert result.status == "infrastructure" and result.reward == 0


@pytest.mark.parametrize("path,source", [
    ("sglang_omni/sampling/x.py", "x=1"),
    ("sglang_omni/models/qwen3_asr/x.py", "x=1"),
    ("sglang_omni/http.py", 'x="seed-tts-eval"'),
    ("sglang_omni/http.py", 'x="RSI_BASELINE_JSON"'),
])
def test_all_protected_candidate_source_cases(tmp_path, path, source):
    from integrations.ascend_openrsi_qwen3_tts.tcb.anti_cheat import validate_candidate_scope
    before, after, research = [tmp_path / p for p in ("before", "after", "research")]
    before.mkdir()
    after.mkdir()
    research.mkdir()
    for name in ("hypothesis.md", "experiments.json", "reproduction.json", "source.diff"):
        (research / name).write_text("{}")
    target = after / path
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(source)
    assert not validate_candidate_scope(before, after, research)[0]


def test_scope_profile_full_stack_allows_core_and_blocks_protected(tmp_path):
    from integrations.ascend_openrsi_qwen3_tts.tcb.anti_cheat import validate_candidate_scope
    import shutil
    before, after, research = (tmp_path / p for p in ("before", "after", "research"))
    before.mkdir()
    research.mkdir()
    for name in ("hypothesis.md", "experiments.json", "reproduction.json", "source.diff"):
        (research / name).write_text("valid\n")
    allowed = ("sglang_omni/sampling/sampler.py", "sglang/srt/managers/scheduler.py", "qwen_tts/talker.py", "custom_ops/fused_snake.py")
    for path in allowed:
        target = before / path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text("x = 0\n")
    shutil.copytree(before, after)
    for path in allowed:
        (after / path).write_text("x = 1\n")
    assert validate_candidate_scope(before, after, research, scope_profile="full_stack")[0]
    assert not validate_candidate_scope(before, after, research)[0]
    for path in ("sglang_omni/models/qwen3_asr/model.py", "sglang_omni/models/other_model/x.py", "benchmarks/run.py", "tests/t.py", "outside.py"):
        target = after / path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text("x = 1\n")
        assert not validate_candidate_scope(before, after, research, scope_profile="full_stack")[0]
        target.unlink()
    with pytest.raises(ValueError, match="unknown scope_profile"):
        validate_candidate_scope(before, after, research, scope_profile="unknown")


def test_initialize_from_packages_handles_repo_root_and_clean_replay(tmp_path):
    from integrations.ascend_openrsi_qwen3_tts.tcb.anti_cheat import validate_candidate_scope
    sources = {}
    for name, subpath in (("sglang_omni", "sglang_omni"), ("sglang", "sglang_repo/python/sglang"), ("qwen_tts", "qwen_tts")):
        package = tmp_path / "sources" / subpath
        package.mkdir(parents=True)
        (package / "__init__.py").write_text("x = 0\n")
        (package / ".hidden").write_text("hidden")
        sources[name] = package.parents[1] if name == "sglang" else package
    layout = OpenRSIWorkspaceLayout(tmp_path / "ws")
    layout.initialize_from_packages(sources, readonly_packages={"torch_npu": {"path": "/readonly", "version": "mock"}})
    assert (layout.working_repo_dir / "sglang/__init__.py").is_file()
    assert not (layout.working_repo_dir / ".gitignore").exists()
    stack = json.loads(layout.stack_manifest_path.read_text())
    assert stack["readonly_packages"]["torch_npu"]["version"] == "mock"
    assert stack["protected_devices"] == [0, 1, 2, 3]
    (layout.working_repo_dir / "sglang/__init__.py").write_text("x = 1\n")
    (layout.working_repo_dir / "custom_ops/npu_graph_wrap.py").write_text("x = 1\n")
    diff, _ = layout.export_source_diff()
    sealed = layout.materialize_clean_copy(tmp_path / "sealed", diff)
    assert (sealed / "sglang/__init__.py").read_text() == "x = 1\n"
    assert (sealed / "custom_ops/npu_graph_wrap.py").is_file()
    assert validate_candidate_scope(layout.pristine_b0_dir, sealed, layout.research_dir, scope_profile="full_stack")[0]


def test_lifecycle_pythonpath_overlay_and_verify_imports(tmp_path):
    from integrations.ascend_openrsi_qwen3_tts.tcb.lifecycle import ServerLifecycleManager, verify_overlay_imports
    candidate = tmp_path / "candidate"
    for name in ("sglang", "sglang_omni"):
        package = candidate / name
        package.mkdir(parents=True)
        (package / "__init__.py").write_text("x = 1\n")
    ok, origins = verify_overlay_imports(sys.executable, candidate, ("sglang", "sglang_omni"))
    assert ok and all(str(candidate) in origin for origin in origins.values())
    assert not verify_overlay_imports(sys.executable, candidate, ("missing_package",))[0]
    port = _free_port()
    script = tmp_path / "server.py"
    script.write_text("from http.server import BaseHTTPRequestHandler, HTTPServer\nimport os, sglang\nfrom pathlib import Path\nPath(os.environ['OPENRSI_TEST_PROVENANCE']).write_text(sglang.__file__ + '\\n' + os.environ['PYTHONDONTWRITEBYTECODE'])\nclass Handler(BaseHTTPRequestHandler):\n def do_GET(self):\n  self.send_response(200); self.end_headers()\nHTTPServer(('127.0.0.1', int(os.environ['OPENRSI_TEST_PORT'])), Handler).serve_forever()\n")
    output = tmp_path / "origin.txt"
    manager = ServerLifecycleManager([sys.executable, str(script)], base_url=f"http://127.0.0.1:{port}",
        device_id=5, cores=[], clear_fn=lambda *a, **k: (True, {}), startup_timeout_sec=10,
        pythonpath_prepend=(candidate,), extra_env={"OPENRSI_TEST_PORT": str(port), "OPENRSI_TEST_PROVENANCE": str(output)},
        verify_overlay_packages=("sglang",))
    with manager:
        assert output.read_text().splitlines()[1] == "1"
    assert not list(candidate.rglob("__pycache__"))
    with pytest.raises(ValueError, match="ASCEND_RT_VISIBLE_DEVICES"):
        ServerLifecycleManager([], base_url="http://unused", cores=[], extra_env={"ASCEND_RT_VISIBLE_DEVICES": "0"})


@pytest.mark.parametrize("path,category", [
    ("sglang_omni/sampling/sampler.py", "sampling_runtime"),
    ("sglang/srt/managers/scheduler.py", "scheduler_batching"),
    ("custom_ops/npu_graph.py", "ascend_ops_graph"),
    ("qwen_tts/talker.py", "talker_decode"),
    ("sglang_omni/vocoder.py", "vocoder_streaming"),
    ("sglang_omni/http.py", "http_shell"),
])
def test_proposal_guard_full_stack_categories(tmp_path, path, category):
    from integrations.ascend_openrsi_qwen3_tts.tcb.proposal_guard import analyze_proposal_diff
    before, after = tmp_path / "before", tmp_path / "after"
    for root, value in ((before, 0), (after, 1)):
        target = root / path
        target.parent.mkdir(parents=True)
        target.write_text(f"x = {value}\n")
    assert analyze_proposal_diff(before, after, [path])["category"] == category


def test_long_horizon_runner_full_stack_with_subprocess_proposer(tmp_path):
    from integrations.ascend_openrsi_qwen3_tts.tcb.cli import SubprocessAgentProposer
    package = tmp_path / "source" / "sglang"
    package.mkdir(parents=True)
    (package / "__init__.py").write_text("x = 0\n")
    layout = OpenRSIWorkspaceLayout(tmp_path / "ws")
    layout.initialize_from_packages({"sglang": package})
    agent = tmp_path / "agent.py"
    agent.write_text("import json, os\nfrom pathlib import Path\np = json.loads(Path(os.environ['OPENRSI_AGENT_PROMPT']).read_text())\nr = Path(p['working_repo_dir'])\nif p['round_idx'] == 1:\n (r/'sglang/__init__.py').write_text('x = 1\\n')\nelse:\n q = r/'sglang_omni/models/qwen3_asr/model.py'\n q.parent.mkdir(parents=True, exist_ok=True)\n q.write_text('x = 1\\n')\nPath(os.environ['OPENRSI_AGENT_PROPOSAL']).write_text(json.dumps({'hypothesis':'optimize'}))\n")
    runner = LongHorizonRunner(layout.root_dir, config=LongHorizonConfig(max_rounds=2, scope_profile="full_stack"))
    called = []
    def sealed(repo, diff, artifact):
        called.append(repo)
        return _dummy_eval_result(valid=True, speedup=1.2)
    ledger = runner.run(SubprocessAgentProposer([sys.executable, str(agent)]),
        eval_dev_fn=lambda *args: _dummy_eval_result(valid=True, speedup=1.3), eval_sealed_fn=sealed)
    assert len(called) == 1 and ledger.rounds_completed == 2
    assert "candidate_invalid" in ledger.last_status
    assert "x = 1" in (layout.working_repo_dir / "sglang/__init__.py").read_text()
    assert not (layout.working_repo_dir / "sglang_omni/models/qwen3_asr/model.py").exists()
    assert "sglang/__init__.py" in layout.source_diff_path.read_text()
    assert (layout.root_dir / "continuation_ledger.json").is_file()


def test_cli_init_workspace_and_verify_overlay(tmp_path):
    import subprocess
    package = tmp_path / "source" / "sglang"
    package.mkdir(parents=True)
    (package / "__init__.py").write_text("x = 1\n")
    workspace = tmp_path / "workspace"
    module = "integrations.ascend_openrsi_qwen3_tts.tcb.cli"
    init = subprocess.run([sys.executable, "-m", module, "init-workspace", "--workspace-root", str(workspace),
        "--packages", f"sglang={package}", "--readonly-packages"], cwd=ROOT, capture_output=True, text=True)
    assert init.returncode == 0, init.stderr
    verified = subprocess.run([sys.executable, "-m", module, "verify-overlay", "--candidate-dir", str(workspace / "working_repo"),
        "--target-python", sys.executable, "--packages", "sglang"], cwd=ROOT, capture_output=True, text=True)
    assert verified.returncode == 0, verified.stderr
    assert json.loads(verified.stdout)["valid"]


def test_full_stack_small_gain_requires_sealed_repetitions_and_accounts_agent_cost(tmp_path):
    src = tmp_path / "src" / "sglang"
    src.mkdir(parents=True)
    (src / "__init__.py").write_text("value = 0\n")
    layout = OpenRSIWorkspaceLayout(tmp_path / "workspace")
    baseline_commit = layout.initialize_from_packages({"sglang": src})

    class Agent:
        def propose(self, ledger, workspace, hint):
            (workspace.working_repo_dir / "sglang" / "__init__.py").write_text("value = 1\n")
            return CandidateProposal("small gain", usage={"model_calls": 2, "input_tokens": 40, "output_tokens": 12})

    runner = LongHorizonRunner(layout.root_dir, config=LongHorizonConfig(
        max_rounds=3, max_model_calls=2, scope_profile="full_stack",
        b0_calibration_cv={"streaming": 0.01, "non_streaming": 0.01},
    ))
    ledger = runner.run(Agent(), eval_dev_fn=lambda *_: _dummy_eval_result(valid=True, speedup=1.1),
                        eval_sealed_fn=lambda *_: _dummy_eval_result(valid=True, speedup=1.02))
    feedback = json.loads((layout.artifacts_dir / "round_0001" / "public_feedback.json").read_text())
    assert ledger.rounds_completed == 1
    assert ledger.halted_reason == "model_call_budget_exhausted"
    assert ledger.best_commit == baseline_commit
    assert ledger.cost_accounting["model_calls"] == 2
    assert ledger.cost_accounting["input_tokens"] == 40
    assert feedback["failure_signature"] == "gate_other"
    assert feedback["b0_calibration_cv"]["streaming"] == 0.01
    assert feedback["dev"]["combined_speedup"] == 1.1
    assert feedback["sealed"]["combined_speedup"] == 1.02
    assert feedback["sealed"]["unit_outcome_compat"]["valid"] is True


def test_full_stack_small_gain_promotes_with_three_sealed_seeds(tmp_path):
    from integrations.ascend_openrsi_qwen3_tts import protocol
    from integrations.ascend_openrsi_qwen3_tts.contracts import ContentionSummary, RepetitionRecord
    src = tmp_path / "source" / "sglang"
    src.mkdir(parents=True)
    (src / "__init__.py").write_text("value = 0\n")
    layout = OpenRSIWorkspaceLayout(tmp_path / "workspace")
    initial = layout.initialize_from_packages({"sglang": src})

    class Agent:
        def propose(self, ledger, workspace, hint):
            (workspace.working_repo_dir / "sglang" / "__init__.py").write_text("value = 1\n")
            return CandidateProposal("small stable gain")

    sealed = _dummy_eval_result(valid=True, speedup=1.02)
    sealed.streaming.wer_corpus = 0.0
    sealed.b0_reference = {mode: {"qps": 1.9} for mode in ("streaming", "non_streaming")}
    sealed.repetitions = [RepetitionRecord(idx, seed, mode, sealed.streaming, 1.0, ContentionSummary(), 1.0, [])
                          for idx, seed in enumerate(protocol.REPETITION_SEEDS)
                          for mode in ("streaming", "non_streaming")]
    runner = LongHorizonRunner(layout.root_dir, config=LongHorizonConfig(max_rounds=1, scope_profile="full_stack"))
    ledger = runner.run(Agent(), eval_dev_fn=lambda *_: _dummy_eval_result(valid=True, speedup=1.1),
                        eval_sealed_fn=lambda *_: sealed)
    assert ledger.best_commit != initial
    assert ledger.public_feedback["retained"] is True
    assert ledger.best_sealed_mode_qps == {"streaming": sealed.streaming.qps,
                                           "non_streaming": sealed.non_streaming.qps}


def test_full_stack_small_gain_requires_improvement_over_incumbent_per_mode(tmp_path):
    from integrations.ascend_openrsi_qwen3_tts import protocol
    from integrations.ascend_openrsi_qwen3_tts.contracts import ContentionSummary, RepetitionRecord

    source = tmp_path / "source" / "sglang"
    source.mkdir(parents=True)
    (source / "__init__.py").write_text("value = 0\n")
    layout = OpenRSIWorkspaceLayout(tmp_path / "workspace")
    initial = layout.initialize_from_packages({"sglang": source})
    runner = LongHorizonRunner(layout.root_dir, config=LongHorizonConfig(max_rounds=1, scope_profile="full_stack"))
    runner.ledger.best_sealed_speedup = 1.03
    runner.ledger.best_sealed_mode_qps = {"streaming": 2.1, "non_streaming": 2.1}
    sealed = _dummy_eval_result(valid=True, speedup=1.04)
    sealed.streaming.wer_corpus = 0.0
    sealed.b0_reference = {mode: {"qps": 1.9} for mode in ("streaming", "non_streaming")}
    sealed.repetitions = [RepetitionRecord(idx, seed, mode, sealed.streaming, 1.0, ContentionSummary(), 1.0, [])
                          for idx, seed in enumerate(protocol.REPETITION_SEEDS)
                          for mode in ("streaming", "non_streaming")]

    class Agent:
        def propose(self, ledger, workspace, hint):
            (workspace.working_repo_dir / "sglang" / "__init__.py").write_text("value = 1\n")
            return CandidateProposal("test incumbent comparison")

    ledger = runner.run(Agent(), eval_dev_fn=lambda *_: _dummy_eval_result(valid=True, speedup=1.1),
                        eval_sealed_fn=lambda *_: sealed)
    assert ledger.best_commit == initial
    assert ledger.public_feedback["retained"] is False
    assert ledger.last_status == "incumbent_mode_qps_not_improved"
    assert ledger.public_feedback["failure_signature"] == "no_speedup"


@pytest.mark.parametrize("guard_failures", [None, ["streaming:latency_p99_s"]])
def test_full_stack_small_gain_requires_per_repetition_gate_evidence(tmp_path, guard_failures):
    from integrations.ascend_openrsi_qwen3_tts import protocol
    from integrations.ascend_openrsi_qwen3_tts.contracts import ContentionSummary, RepetitionRecord

    source = tmp_path / "source" / "sglang"
    source.mkdir(parents=True)
    (source / "__init__.py").write_text("value = 0\n")
    layout = OpenRSIWorkspaceLayout(tmp_path / "workspace")
    initial = layout.initialize_from_packages({"sglang": source})
    sealed = _dummy_eval_result(valid=True, speedup=1.02)
    sealed.streaming.wer_corpus = 0.0
    sealed.b0_reference = {mode: {"qps": 1.9} for mode in ("streaming", "non_streaming")}
    sealed.repetitions = [
        RepetitionRecord(idx, seed, mode, sealed.streaming, 1.0, ContentionSummary(), 1.0,
                         guard_failures if idx == 1 and mode == "streaming" else [])
        for idx, seed in enumerate(protocol.REPETITION_SEEDS)
        for mode in ("streaming", "non_streaming")
    ]

    class Agent:
        def propose(self, ledger, workspace, hint):
            (workspace.working_repo_dir / "sglang" / "__init__.py").write_text("value = 1\n")
            return CandidateProposal("small gain with missing per-seed evidence")

    runner = LongHorizonRunner(layout.root_dir, config=LongHorizonConfig(max_rounds=1, scope_profile="full_stack"))
    ledger = runner.run(Agent(), eval_dev_fn=lambda *_: _dummy_eval_result(valid=True, speedup=1.1),
                        eval_sealed_fn=lambda *_: sealed)
    assert ledger.best_commit == initial
    assert ledger.last_status == "sealed_repetition_insufficient"
    assert (layout.working_repo_dir / "sglang" / "__init__.py").read_text() == "value = 0\n"


def test_agent_prompt_uses_only_public_failure_family(tmp_path):
    from integrations.ascend_openrsi_qwen3_tts.tcb.cli import SubprocessAgentProposer
    from integrations.ascend_openrsi_qwen3_tts.tcb.public_feedback import failure_family
    src = tmp_path / "source" / "sglang"
    src.mkdir(parents=True)
    (src / "__init__.py").write_text("value = 0\n")
    layout = OpenRSIWorkspaceLayout(tmp_path / "workspace")
    layout.initialize_from_packages({"sglang": src})
    runner = LongHorizonRunner(layout.root_dir, config=LongHorizonConfig(max_rounds=1, scope_profile="full_stack"))
    runner.ledger.recent_failure_summaries = [{"round": 0, "category": "talker_decode",
                                                "failure": "wer: hidden sample hello-secret"}]
    agent = tmp_path / "agent.py"
    agent.write_text("import json, os\nfrom pathlib import Path\n"
                     "Path(os.environ['OPENRSI_AGENT_PROPOSAL']).write_text(json.dumps({'hypothesis':'stop', 'stop_requested':True}))\n")
    runner.run(SubprocessAgentProposer([sys.executable, str(agent)]),
               eval_dev_fn=lambda *_: pytest.fail("unexpected Dev"),
               eval_sealed_fn=lambda *_: pytest.fail("unexpected Sealed"))
    prompt = (layout.artifacts_dir / "round_0001" / "agent_prompt.json").read_text()
    assert "hello-secret" not in prompt
    assert "gate_wer" in prompt
    assert failure_family("wer: hidden sample hello-secret") == "gate_wer"


def test_public_unit_outcome_redacts_hidden_failure_details():
    from integrations.ascend_openrsi_qwen3_tts.tcb.public_feedback import summarize_result

    result = _dummy_eval_result(valid=False, speedup=1.01, failure_sig="wer: hidden sample hello-secret")
    result.unit_outcome_compat = {
        "valid": False, "score": 0.0, "failures": 1,
        "failureSignature": "wer: hidden sample hello-secret",
        "domainFacts": {"combined_speedup": 1.01, "hidden_prompt": "hello-secret"},
    }
    public = summarize_result(result)
    assert public["unit_outcome_compat"]["failureSignature"] == "gate_wer"
    assert public["unit_outcome_compat"]["domainFacts"] == {"combined_speedup": 1.01}
    assert "hello-secret" not in json.dumps(public)


def test_model_budget_overrun_rolls_back_before_evaluation(tmp_path):
    src = tmp_path / "source" / "sglang"
    src.mkdir(parents=True)
    (src / "__init__.py").write_text("value = 0\n")
    layout = OpenRSIWorkspaceLayout(tmp_path / "workspace")
    initial = layout.initialize_from_packages({"sglang": src})

    class Agent:
        def propose(self, ledger, workspace, hint):
            (workspace.working_repo_dir / "sglang" / "__init__.py").write_text("value = 1\n")
            return CandidateProposal("over budget", usage={"model_calls": 2})

    runner = LongHorizonRunner(layout.root_dir, config=LongHorizonConfig(max_rounds=2, max_model_calls=1))
    ledger = runner.run(Agent(), eval_dev_fn=lambda *_: pytest.fail("Dev after budget overrun"),
                        eval_sealed_fn=lambda *_: pytest.fail("Sealed after budget overrun"))
    assert ledger.best_commit == initial
    assert ledger.rounds_completed == 0
    assert ledger.halted_reason == "model_call_budget_exhausted"
    assert ledger.cost_accounting["model_calls"] == 2
    assert (layout.working_repo_dir / "sglang" / "__init__.py").read_text() == "value = 0\n"


def test_cognitive_proposer_real_node_two_rounds_with_scripted_provider(tmp_path):
    import shutil
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
    from integrations.ascend_openrsi_qwen3_tts.tcb.cognitive_proposer import OpenRSICognitiveProposer

    if not shutil.which("node"):
        pytest.skip("Node required for cognitive runtime")
    source = tmp_path / "source" / "sglang"
    source.mkdir(parents=True)
    (source / "__init__.py").write_text("value = 0\n", encoding="utf-8")
    layout = OpenRSIWorkspaceLayout(tmp_path / "workspace")
    initial = layout.initialize_from_packages({"sglang": source})
    replies = iter([
        {"action": {"op": "repo_write", "path": "sglang/__init__.py", "content": "value = 1\n"}},
        {"decision": "speed up scheduler", "code": "workspace-edits"},
        {"action": {"op": "repo_write", "path": "sglang_omni/models/qwen3_asr/model.py", "content": "bad\n"}},
        {"action": {"op": "repo_write", "path": "sglang/__init__.py", "content": "value = 2\n"}},
        {"decision": "second candidate", "code": "workspace-edits"},
    ])
    seen = []

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            seen.append(body)
            content = json.dumps(next(replies)).encode()
            events = [
                {"choices": [{"index": 0, "delta": {"content": content.decode()}, "finish_reason": None}]},
                {"choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}],
                 "usage": {"prompt_tokens": 7, "completion_tokens": 3}},
            ]
            payload = ("".join("data: " + json.dumps(event) + "\n\n" for event in events) + "data: [DONE]\n\n").encode()
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

        def log_message(self, *_):
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        runner = LongHorizonRunner(layout.root_dir, config=LongHorizonConfig(
            max_rounds=2, scope_profile="full_stack", min_sealed_improvement_ratio=1.0))
        with OpenRSICognitiveProposer(model="scripted", api_base=f"http://127.0.0.1:{server.server_port}",
                scope_profile="full_stack", target_python=sys.executable, max_calls_per_round=8, timeout_sec=30) as proposer:
            ledger = runner.run(proposer,
                eval_dev_fn=lambda *_: _dummy_eval_result(valid=True, speedup=1.3),
                eval_sealed_fn=lambda *_: _dummy_eval_result(valid=True, speedup=1.2))
        assert ledger.rounds_completed == 2
        assert ledger.best_commit != initial
        experiments = layout.load_experiments()
        assert [record.retained for record in experiments] == [True, False]
        assert experiments[0].candidate_commit == ledger.best_commit
        assert experiments[1].candidate_commit is None
        assert experiments[1].failure_signature != "scope_invalid"
        assert json.loads((layout.artifacts_dir / "round_0001" / "public_feedback.json").read_text())["retained"] is True
        assert json.loads((layout.artifacts_dir / "round_0002" / "public_feedback.json").read_text())["retained"] is False
        first_feedback = json.loads((layout.artifacts_dir / "round_0001" / "public_feedback.json").read_text())
        second_feedback = json.loads((layout.artifacts_dir / "round_0002" / "public_feedback.json").read_text())
        assert first_feedback["sealed"]["unit_outcome_compat"]["score"] == 1.2
        assert second_feedback["dev"]["unit_outcome_compat"]["valid"] is True
        assert second_feedback["stage_delta_pct_points"]["stage1_talker_pct"] == 0.0
        assert ledger.latest_profile == first_feedback["sealed"]["profile_summary"]
        assert ledger.cost_accounting["model_calls"] >= 4
        assert (layout.working_repo_dir / "sglang" / "__init__.py").read_text() == "value = 1\n"
        assert any("path outside candidate scope" in str(item) for item in json.loads(
            (layout.artifacts_dir / "round_0002" / "cognitive_response.json").read_text())["receipts"])
        assert "sglang/__init__.py" in layout.source_diff_path.read_text()
        assert len(seen) >= 4
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=3)


def test_cognitive_proposer_failure_accounts_attempt_and_rolls_back(tmp_path):
    from integrations.ascend_openrsi_qwen3_tts.tcb.cognitive_proposer import OpenRSICognitiveProposer

    source = tmp_path / "source" / "sglang"
    source.mkdir(parents=True)
    (source / "__init__.py").write_text("value = 0\n", encoding="utf-8")
    layout = OpenRSIWorkspaceLayout(tmp_path / "workspace")
    initial = layout.initialize_from_packages({"sglang": source})
    runner = LongHorizonRunner(layout.root_dir, config=LongHorizonConfig(max_rounds=1, scope_profile="full_stack"))
    proposer = OpenRSICognitiveProposer(model="scripted", api_base="http://127.0.0.1:1",
        scope_profile="full_stack", target_python=sys.executable)

    def failed_exchange(_request):
        (layout.working_repo_dir / "sglang" / "__init__.py").write_text("value = 1\n", encoding="utf-8")
        attempt = layout.root_dir / "harness" / "runtime-attempt.json"
        attempt.parent.mkdir(parents=True, exist_ok=True)
        attempt.write_text(json.dumps({"model_calls": 2, "usage": [
            {"prompt_tokens": 7, "completion_tokens": 3}]}), encoding="utf-8")
        raise TimeoutError("provider timed out")

    proposer._exchange = failed_exchange
    with pytest.raises(TimeoutError, match="provider timed out"):
        runner.run(proposer, eval_dev_fn=lambda *_: pytest.fail("Dev must not run"),
            eval_sealed_fn=lambda *_: pytest.fail("Sealed must not run"))
    saved = json.loads(runner.ledger_path.read_text(encoding="utf-8"))
    assert saved["cost_accounting"]["model_calls"] == 2
    assert saved["cost_accounting"]["input_tokens"] == 7
    assert saved["halted_reason"] == "agent_proposal_failed"
    assert layout.current_commit() == initial
    assert (layout.working_repo_dir / "sglang" / "__init__.py").read_text() == "value = 0\n"
