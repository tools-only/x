"""Sealed Evaluator for OpenRSI Qwen3-TTS 0.6B dual-mode serving on Ascend 910B3."""

from __future__ import annotations

import argparse
import hashlib
import http.client
import json
import math
import os
import statistics
from contextlib import nullcontext
from dataclasses import asdict, fields
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

from ..audio_metrics import (
    ASRJudge,
    compute_wer_counts, compute_corpus_wer, compute_c50, compute_max_playback_underrun_s, inspect_wav_metadata,
    LocalASRJudge,
    NullASRJudge,
    NullSpeakerJudge,
    SpeakerJudge,
    check_audio_integrity,
    compute_cer,
    compute_wer,
    cosine_similarity,
    decode_audio_to_pcm16,
    encode_wav_pcm16,
    extract_acoustic_fingerprint,
    percentile,
)
from ..contracts import (
    EvalResult,
    GateComparison, ContentionSummary, RepetitionRecord,
    EvalThresholds,
    ModeMetrics,
    PromptSample,
    QualityReport,
    RequestMeasurement,
    RpsStepResult,
    StageProfileSummary,
)
from .. import protocol
from ..datasets.sample_prompts import DEV_PROMPTS, SEALED_DEFAULT_PROMPTS, load_prompts_jsonl


def _parse_base_url(base_url: str) -> tuple[str, int, str]:
    parsed = urlparse(base_url)
    host = parsed.hostname or "127.0.0.1"
    port = parsed.port or (443 if parsed.scheme == "https" else 80)
    prefix = parsed.path.rstrip("/")
    return host, port, prefix


def _http_get_json(base_url: str, endpoint: str, timeout_sec: float = 10.0) -> dict[str, Any]:
    host, port, prefix = _parse_base_url(base_url)
    cls = http.client.HTTPSConnection if urlparse(base_url).scheme == "https" else http.client.HTTPConnection
    conn = cls(host, port, timeout=timeout_sec)
    try:
        conn.request("GET", f"{prefix}{endpoint}")
        resp = conn.getresponse()
        raw = resp.read()
        if resp.status != 200:
            raise RuntimeError(f"GET {endpoint} returned HTTP {resp.status}: {raw.decode('utf-8', 'replace')}")
        return json.loads(raw.decode("utf-8"))
    finally:
        conn.close()


def _send_request(base_url, sample, thresholds, timeout_sec=30.0, *, mode="non_streaming", api_style="native", seed=42, model="Qwen/Qwen3-TTS-12Hz-0.6B-Base"):
    import base64
    host, port, prefix = _parse_base_url(base_url)
    streaming = mode == "streaming"
    reference = sample.ref_audio_b64
    if reference is None and sample.ref_audio_path:
        reference = base64.b64encode(Path(sample.ref_audio_path).read_bytes()).decode("ascii")
    payload = {"seed": seed, "max_new_tokens": protocol.MAX_NEW_TOKENS}
    if api_style == "sglang_omni":
        endpoint = "/v1/audio/speech"
        payload.update(model=model, input=sample.text, stream=streaming, response_format="pcm" if streaming else "wav")
        if reference:
            payload["references"] = [{"audio": reference, "text": sample.ref_text or ""}]
    else:
        endpoint = "/v1/tts/stream" if streaming else "/v1/tts"
        payload.update(text=sample.text, language=sample.language, ref_audio_b64=reference, ref_audio_path=sample.ref_audio_path, ref_text=sample.ref_text)
    started = time.perf_counter()
    connection_cls = http.client.HTTPSConnection if urlparse(base_url).scheme == "https" else http.client.HTTPConnection
    conn = connection_cls(host, port, timeout=timeout_sec)
    measurement = RequestMeasurement(sample.id, mode, False, 0, None, 0.0, 0.0, [], 0, 0.0, 0, 0.0, "", [])
    try:
        conn.request("POST", prefix + endpoint, json.dumps(payload).encode(), {"Content-Type": "application/json"})
        response = conn.getresponse()
        measurement.http_status = response.status
        if response.status != 200:
            raise ValueError(f"HTTP {response.status}")
        sr = int(response.getheader("X-Sample-Rate", "24000"))
        chunks, arrivals = [], []
        if streaming and response.chunked:
            # Parse transfer chunks explicitly; read1 may split or merge payloads.
            response.chunked = False
            while True:
                line = response.fp.readline(65537)
                if not line:
                    raise ValueError("incomplete_chunked_response")
                size = int(line.split(b";", 1)[0].strip(), 16)
                if size == 0:
                    while response.fp.readline().strip():
                        pass
                    break
                data = response.fp.read(size)
                if len(data) != size or response.fp.read(2) != b"\r\n":
                    raise ValueError("truncated_transfer_chunk")
                chunks.append(data)
                arrivals.append(time.perf_counter())
        elif streaming:
            while True:
                data = response.read1(65536)
                if not data:
                    break
                chunks.append(data)
                arrivals.append(time.perf_counter())
        else:
            chunks = [response.read()]
            arrivals = [time.perf_counter()]
        raw = b"".join(chunks)
        pcm, sr, channels, subtype, duration = inspect_wav_metadata(raw, sr)
        size = len(pcm)
        integrity = check_audio_integrity(pcm, sample.text, sr, thresholds.min_audio_duration_sec, thresholds.min_rms)
        measurement.ok, measurement.error = integrity["ok"], integrity["reason"]
        measurement.sample_rate, measurement.channels, measurement.audio_subtype = sr, channels, subtype
        measurement.total_ms = (time.perf_counter() - started) * 1000
        measurement.ttfa_ms = (arrivals[0] - started) * 1000 if arrivals else measurement.total_ms
        measurement.chunk_intervals_ms = [(b-a)*1000 for a,b in zip(arrivals, arrivals[1:])]
        # PCM is requested for streaming. WAV headers cannot count as audio payload.
        durations = [len(piece) / (sr * channels * 2) for piece in chunks]
        if raw.startswith(b"RIFF"):
            remaining_header = len(raw) - size
            payload_sizes = []
            for piece in chunks:
                skipped = min(remaining_header, len(piece))
                remaining_header -= skipped
                payload_sizes.append(len(piece) - skipped)
            durations = [n / (sr * channels * 2) for n in payload_sizes if n]
        measurement.audio_chunk_count = len(durations)
        measurement.chunk_audio_durations_s = durations
        measurement.first_audio_payload_bytes = int(durations[0] * sr * channels * 2) if durations else 0
        if abs(sum(durations) - duration) > 5e-4 * (len(durations) + 1):
            measurement.ok, measurement.error = False, "chunk_duration_conservation"
        measurement.max_playback_underrun_s = compute_max_playback_underrun_s(durations, [v / 1000 for v in measurement.chunk_intervals_ms]) if streaming else None
        measurement.audio_bytes, measurement.duration_sec = size, duration
        measurement.leading_silence_ms = integrity["leading_silence_ms"]
        measurement.pcm_sha256 = hashlib.sha256(pcm).hexdigest()
        measurement.acoustic_fingerprint = extract_acoustic_fingerprint(pcm, sr) if thresholds.enable_extra_acoustic_guards else []
        return measurement, pcm
    except (OSError, ValueError, http.client.HTTPException) as exc:
        measurement.ok = False
        measurement.error = str(exc)[:240]
        measurement.total_ms = (time.perf_counter() - started) * 1000
        return measurement, b""
    finally:
        conn.close()


def _send_non_streaming(base_url, sample, thresholds, timeout_sec=30.0):
    return _send_request(base_url, sample, thresholds, timeout_sec)


def _send_streaming(base_url, sample, thresholds, timeout_sec=30.0):
    return _send_request(base_url, sample, thresholds, timeout_sec, mode="streaming")


def _aggregate_mode(mode: str, items: list[RequestMeasurement], wall_sec: float) -> ModeMetrics:
    n = len(items)
    ok_items = [m for m in items if m.ok]
    success_rate = len(ok_items) / float(n) if n else 0.0
    qps = len(ok_items) / max(1e-6, wall_sec) if ok_items else 0.0
    rtfs = [(m.total_ms / 1000.0) / max(1e-6, m.duration_sec) for m in ok_items if m.duration_sec > 0]
    ttfas = [m.ttfa_ms for m in ok_items]
    itls = [iv for m in ok_items for iv in m.chunk_intervals_ms]
    underrun_reqs = sum(1 for m in ok_items if m.underruns > 0)
    underrun_rate = underrun_reqs / float(len(ok_items)) if ok_items else (1.0 if n > 0 else 0.0)
    lead_silences = [m.leading_silence_ms for m in ok_items]
    latencies = [m.total_ms / 1000 for m in ok_items]
    c50, continuity_n, continuity_na = compute_c50([m.max_playback_underrun_s for m in items])
    return ModeMetrics(
        audio_throughput_s_per_s=sum(m.duration_sec for m in ok_items) / max(wall_sec, 1e-6),
        latency_mean_s=statistics.mean(latencies) if latencies else 0.0,
        latency_median_s=percentile(latencies, 50),
        latency_p95_s=percentile(latencies, 95),
        latency_p99_s=percentile(latencies, 99),
        rtf_median=percentile(rtfs, 50), rtf_p99=percentile(rtfs, 99),
        audio_ttfp_mean_s=statistics.mean(ttfas) / 1000 if ttfas else 0.0,
        audio_ttfp_median_s=percentile(ttfas, 50) / 1000,
        audio_ttfp_p95_s=percentile(ttfas, 95) / 1000,
        audio_ttfp_p99_s=percentile(ttfas, 99) / 1000,
        c50=c50, multichunk_ratio=sum(m.audio_chunk_count > 1 for m in items) / max(n, 1),
        playback_continuity_requests=continuity_n, playback_continuity_na_requests=continuity_na,
        observed_sample_rates=sorted({m.sample_rate for m in items}),
        observed_audio_formats=[list(fmt) for fmt in sorted({(m.sample_rate, m.channels, m.audio_subtype) for m in items})],
        mode=mode,
        num_requests=n,
        success_rate=round(success_rate, 6),
        qps=round(qps, 6),
        rtf_mean=round(sum(rtfs) / len(rtfs), 6) if rtfs else 0.0,
        rtf_p95=round(percentile(rtfs, 95), 6),
        ttfa_p50_ms=round(percentile(ttfas, 50), 3),
        ttfa_p95_ms=round(percentile(ttfas, 95), 3),
        ttfa_p99_ms=round(percentile(ttfas, 99), 3),
        itl_p50_ms=round(percentile(itls, 50), 3),
        itl_p95_ms=round(percentile(itls, 95), 3),
        itl_p99_ms=round(percentile(itls, 99), 3),
        underrun_rate=round(underrun_rate, 6),
        leading_silence_p95_ms=round(percentile(lead_silences, 95), 3),
    )


def _run_mode_batch(
    base_url: str,
    prompts: list[PromptSample],
    mode: str,
    concurrency: int,
    thresholds: EvalThresholds,
    timeout_sec: float,
) -> tuple[list[RequestMeasurement], dict[str, bytes], float]:
    fn = _send_streaming if mode == "streaming" else _send_non_streaming
    t0 = time.perf_counter()
    with ThreadPoolExecutor(max_workers=max(1, concurrency)) as pool:
        results = list(pool.map(lambda s: fn(base_url, s, thresholds, timeout_sec), prompts))
    wall_sec = max(1e-6, time.perf_counter() - t0)
    measurements = [r[0] for r in results]
    audio_map = {r[0].sample_id: r[1] for r in results}
    return measurements, audio_map, wall_sec


def _fetch_profile_summary(base_url: str) -> StageProfileSummary | None:
    try:
        raw = _http_get_json(base_url, "/profile", timeout_sec=5.0)
        return StageProfileSummary.from_dict(raw)
    except Exception:
        return None


def _build_unit_outcome_compat(
    *,
    valid: bool,
    combined_speedup: float,
    speedup_streaming: float,
    speedup_non_streaming: float,
    streaming: ModeMetrics,
    non_streaming: ModeMetrics,
    quality: QualityReport,
    guardrail_failures: list[str],
    failure_signature: str | None,
    profile_summary: StageProfileSummary | None,
) -> dict[str, Any]:
    score = round(combined_speedup, 6) if valid else 0.0
    summary = (
        f"valid=true combined_speedup={combined_speedup:.3f}x "
        f"(stream={speedup_streaming:.3f}x, non_stream={speedup_non_streaming:.3f}x)"
        if valid
        else f"valid=false guardrails={','.join(guardrail_failures)}"
    )
    domain_facts: dict[str, Any] = {
        "combined_speedup": combined_speedup,
        "speedup_streaming": speedup_streaming,
        "speedup_non_streaming": speedup_non_streaming,
        "streaming_qps": streaming.qps,
        "non_streaming_qps": non_streaming.qps,
        "ttfa_p99_ms": streaming.ttfa_p99_ms,
        "itl_p99_ms": streaming.itl_p99_ms,
        "underrun_rate": streaming.underrun_rate,
        "wer_mean": quality.wer_mean,
        "acoustic_similarity_mean": quality.acoustic_similarity_mean,
    }
    if quality.speaker_similarity_mean is not None:
        domain_facts["speaker_similarity_mean"] = quality.speaker_similarity_mean
    if profile_summary is not None:
        domain_facts.update(
            {
                "stage0_pct": profile_summary.stage0_frontend_pct,
                "stage1_pct": profile_summary.stage1_talker_pct,
                "stage2_pct": profile_summary.stage2_vocoder_pct,
                "host_dispatch_gap_pct": profile_summary.host_dispatch_gap_pct,
            }
        )
    return {
        "valid": valid,
        "score": score,
        "failures": len(guardrail_failures),
        "failureSignature": failure_signature,
        "summary": summary,
        "domainFacts": domain_facts,
    }


def evaluate_rps_ladder(
    base_url: str,
    prompts: list[PromptSample],
    target_rps_list: list[float],
    thresholds: EvalThresholds,
    *,
    b0_ttfa_p99_ms: float | None = None,
    b0_itl_p99_ms: float | None = None,
    timeout_sec: float = 30.0,
) -> tuple[list[RpsStepResult], float]:
    """Probe streaming throughput across ascending arrival rates and find max sustainable RPS."""
    steps: list[RpsStepResult] = []
    max_sustainable = 0.0
    for rps in sorted(float(x) for x in target_rps_list if float(x) > 0):
        interval = 1.0 / rps
        futures = []
        t0 = time.perf_counter()
        with ThreadPoolExecutor(max_workers=max(2, min(32, int(math.ceil(rps * 4))))) as pool:
            for idx, sample in enumerate(prompts):
                target_t = t0 + idx * interval
                delay = target_t - time.perf_counter()
                if delay > 0:
                    time.sleep(delay)
                futures.append(pool.submit(_send_streaming, base_url, sample, thresholds, timeout_sec))
            items = [f.result()[0] for f in futures]
        wall_sec = max(1e-6, time.perf_counter() - t0)
        metrics = _aggregate_mode("streaming", items, wall_sec)
        passed = (
            metrics.success_rate >= 1.0
            and metrics.underrun_rate <= thresholds.max_underrun_rate
            and (b0_ttfa_p99_ms is None or b0_ttfa_p99_ms <= 0 or metrics.ttfa_p99_ms <= b0_ttfa_p99_ms * thresholds.max_ttfa_p99_ratio)
            and (b0_itl_p99_ms is None or b0_itl_p99_ms <= 0 or metrics.itl_p99_ms <= b0_itl_p99_ms * thresholds.max_itl_p99_ratio)
        )
        steps.append(
            RpsStepResult(
                target_rps=rps,
                achieved_qps=metrics.qps,
                success_rate=metrics.success_rate,
                ttfa_p99_ms=metrics.ttfa_p99_ms,
                itl_p99_ms=metrics.itl_p99_ms,
                underrun_rate=metrics.underrun_rate,
                passed_slo=passed,
            )
        )
        if passed:
            max_sustainable = max(max_sustainable, rps)
    return steps, max_sustainable


def reward_from_speedups(streaming: float, non_streaming: float) -> float:
    return max(0.0, streaming) ** protocol.REWARD_WEIGHT_STREAMING * max(0.0, non_streaming) ** protocol.REWARD_WEIGHT_NON_STREAMING


def mean_mode_metrics(metrics: list[ModeMetrics]) -> ModeMetrics:
    if not metrics:
        raise ValueError("no repetition metrics")
    values = metrics[0].to_dict()
    values.pop("throughput_qps", None)
    for field in fields(ModeMetrics):
        entries = [getattr(m, field.name) for m in metrics]
        if field.name in ("observed_sample_rates", "observed_audio_formats"):
            values[field.name] = sorted({tuple(v) if isinstance(v, list) else v for entry in entries for v in entry})
            if field.name == "observed_audio_formats":
                values[field.name] = [list(v) for v in values[field.name]]
        elif field.name in ("success_rate", "multichunk_ratio"):
            values[field.name] = min(entries)
        elif any(v is None for v in entries):
            values[field.name] = None
        elif all(isinstance(v, (int, float)) and not isinstance(v, bool) for v in entries):
            values[field.name] = statistics.mean(entries)
    return ModeMetrics(**values)


def load_b0_baseline(path=None):
    value = os.environ.get("RSI_BASELINE_JSON")
    if value:
        return json.loads(value) if value.lstrip().startswith("{") else json.loads(Path(value).read_text(encoding="utf-8"))
    if path is None:
        raise ValueError("B0 baseline is required")
    return json.loads(Path(path).read_text(encoding="utf-8"))


def compare_against_b0(baseline, streaming: ModeMetrics, non_streaming: ModeMetrics, *, thresholds=None, pristine_oracle=False):
    comparisons = []
    for mode, metrics in (("non_streaming", non_streaming), ("streaming", streaming)):
        b0 = baseline[mode]
        names = ["throughput_qps", "audio_throughput_s_per_s", "wer_corpus"]
        names += [f"latency_{stat}_s" for stat in ("mean", "median", "p95", "p99")]
        names += [f"rtf_{stat}" for stat in ("mean", "median", "p95", "p99")]
        if mode == "streaming":
            names += [f"audio_ttfp_{stat}_s" for stat in ("mean", "median", "p95", "p99")] + ["c50"]
        for name in names:
            value = getattr(metrics, name)
            reference = b0.get(name, b0.get("qps") if name == "throughput_qps" else None)
            higher = name in ("throughput_qps", "audio_throughput_s_per_s", "c50")
            if name == "wer_corpus":
                limit = max(protocol.ORACLE_WER_FLOOR, protocol.ORACLE_WER_RATIO * reference) if pristine_oracle and reference is not None else protocol.WER_ABSOLUTE_MAX
            elif reference is not None:
                limit = reference * (0.97 if higher else 1.03)
            else:
                limit = None
            passed = value is not None and limit is not None and math.isfinite(value) and (value >= limit if higher else value <= limit)
            delta = value - reference if value is not None and reference is not None else None
            comparisons.append(GateComparison(mode, name, reference, value, delta, delta / reference if delta is not None and reference else None, "higher" if higher else "lower", "objective" if name == "throughput_qps" else "guard", limit, ">=" if higher else "<=", passed, value > reference if higher and value is not None and reference is not None else passed))
    return comparisons


def evaluate_protocol(base_url, prompts=None, *, b0_baseline=None, thresholds=None, asr_judge=None, profile="openrsi_sealed", api_style="sglang_omni", concurrency=None, timeout_sec=180.0, server_lifecycle_factory=None, repetitions=None, contention=None, pristine_oracle=False, profile_log=None, **compat):
    from ..datasets.seed_tts import select_dev_subset
    cfg, spec = thresholds or EvalThresholds(), protocol.EVAL_PROFILES[profile]
    if profile == "openrsi_sealed":
        cfg.require_asr_judge = True
        cfg.require_strict_dual_improvement = True
        cfg.require_exact_audio_format = True
    dataset = list(prompts or [])
    if not dataset or len({p.id for p in dataset}) != len(dataset):
        raise ValueError("nonempty prompts with unique IDs required")
    if profile == "openrsi_sealed" and len(dataset) != protocol.SEED_TTS_EN_ROWS:
        raise ValueError("openrsi_sealed requires the complete 1088-row SeedTTS dataset")
    if profile == "dev_fast" and len(dataset) != protocol.SEED_TTS_EN_ROWS:
        raise ValueError("dev_fast requires the same full SeedTTS input before subsetting")
    if profile == "dev_fast":
        dataset = select_dev_subset(dataset)
    judge = asr_judge or NullASRJudge()
    count = spec.repetitions if repetitions is None else repetitions
    if count < 1:
        raise ValueError("repetitions must be positive")
    if profile == "openrsi_sealed" and count != 3:
        raise ValueError("sealed repetitions are frozen at three")
    records, failures = [], []
    infrastructure_errors = []
    measured_profile = None
    if profile == "openrsi_sealed" and server_lifecycle_factory is None:
        failures.append("owned_lifecycle_required")
    if profile == "openrsi_sealed" and concurrency not in (None, protocol.TTS_CONCURRENCY):
        raise ValueError("sealed concurrency is frozen at 16")
    if (cfg.require_asr_judge and profile != "offline_mock" or spec.requires_asr) and judge.name == "disabled":
        failures.append("asr_judge_required")
    for repetition in range(count):
        seed = protocol.REPETITION_SEEDS[repetition] if count == 3 else spec.seeds[repetition % len(spec.seeds)]
        for mode in ("non_streaming", "streaming"):
            for attempt in range(3):
                failure_start = len(failures)
                context = server_lifecycle_factory(repetition, seed, mode) if server_lifecycle_factory else nullcontext(None)
                try:
                    with context as lifecycle:
                        url = getattr(lifecycle, "base_url", base_url)
                        health = _http_get_json(url, "/health")
                        if profile == "openrsi_sealed" and health.get("streaming_mode") != "native":
                            failures.append("streaming_mode_not_native")
                        warmup = [dataset[i % len(dataset)] for i in range(spec.warmup)]
                        send = lambda sample: _send_request(url, sample, cfg, timeout_sec, mode=mode, api_style=api_style, seed=seed)
                        with ThreadPoolExecutor(max_workers=concurrency or spec.concurrency) as pool:
                            list(pool.map(send, warmup))
                            if lifecycle is not None and hasattr(lifecycle, "begin_measurement"):
                                lifecycle.begin_measurement()
                            started = time.perf_counter()
                            responses = list(pool.map(send, dataset))
                            elapsed = time.perf_counter() - started
                        if lifecycle is not None and hasattr(lifecycle, "end_measurement"):
                            lifecycle.end_measurement()
                        if profile_log:
                            from ..npu_profiler import parse_stage_profile_log
                            measured_profile = parse_stage_profile_log(Path(profile_log).read_text(encoding="utf-8"))
                        elif lifecycle is not None and hasattr(lifecycle, "profile_summary"):
                            measured_profile = lifecycle.profile_summary()
                        else:
                            measured_profile = _fetch_profile_summary(url)
                        items = [item for item, _ in responses]
                        if judge.name != "disabled":
                            from .lifecycle import InfrastructureError
                            audio = [(pcm, item.sample_rate, sample.language) for (item, pcm), sample in zip(responses, dataset)]
                            hashes = [hashlib.sha256(encode_wav_pcm16(pcm, sr)).hexdigest() for pcm, sr, _ in audio]
                            try:
                                if hasattr(judge, "transcribe_batch"):
                                    hypotheses = judge.transcribe_batch(audio)
                                else:
                                    hypotheses = [judge.transcribe(*entry) for entry in audio]
                            except (OSError, RuntimeError, ValueError) as exc:
                                raise InfrastructureError("ASR", "independent judge failed") from exc
                            if len(hypotheses) != len(dataset):
                                raise InfrastructureError("ASR", "ASR coverage mismatch")
                            for item, sample, hypothesis in zip(items, dataset, hypotheses):
                                if hypothesis is None:
                                    failures.append("asr_coverage_missing")
                                    continue
                                counts = compute_wer_counts(sample.text, hypothesis)
                                for key, value in counts.items():
                                    setattr(item, "wer_" + key, value)
                            if hashes != [hashlib.sha256(encode_wav_pcm16(pcm, sr)).hexdigest() for pcm, sr, _ in audio]:
                                failures.append("audio_sha256_changed")
                        lifecycle_errors = getattr(lifecycle, "errors", []) if lifecycle is not None else []
                        metrics = _aggregate_mode(mode, items, elapsed)
                        counts = [{key: getattr(item, "wer_" + key) for key in ("substitutions", "deletions", "insertions", "hits")} for item in items if item.wer_hits is not None]
                        metrics.wer_corpus = compute_corpus_wer(counts) if len(counts) == len(dataset) else None
                        if lifecycle_errors:
                            failures.extend(lifecycle_errors)
                        for item in items:
                            if not item.ok:
                                failures.append(item.error or "request_failed")
                        if cfg.require_exact_audio_format and metrics.observed_audio_formats != [list(protocol.REQUIRED_AUDIO_FORMAT)]:
                            failures.append("exact_audio_format")
                        if mode == "streaming" and metrics.multichunk_ratio < protocol.MIN_MULTICHUNK_RATIO:
                            failures.append("multichunk_ratio")
                        if metrics.wer_corpus is not None and not pristine_oracle and metrics.wer_corpus > protocol.WER_ABSOLUTE_MAX:
                            failures.append(mode + ":wer_corpus")
                        if cfg.enable_extra_acoustic_guards and b0_baseline:
                            refs = b0_baseline.get("reference_fingerprints", {})
                            for item in items:
                                if item.sample_id in refs and cosine_similarity(item.acoustic_fingerprint, refs[item.sample_id]) < 1 - cfg.max_similarity_drop:
                                    failures.append("acoustic_similarity_regression")
                        cont = getattr(lifecycle, "contention", None) or contention or ContentionSummary()
                        repetition_failures = list(failures[failure_start:])
                        if b0_baseline and not pristine_oracle:
                            per_rep = compare_against_b0(b0_baseline, metrics, metrics, thresholds=cfg)
                            repetition_failures.extend(f"{c.mode}:{c.metric}" for c in per_rep
                                if c.mode == mode and c.role != "objective" and not c.passed)
                        record = RepetitionRecord(repetition, seed, mode, metrics, metrics.success_rate, cont, elapsed,
                            repetition_failures)
                    # Teardown and POST_VERIFY must succeed before accepting a repetition.
                    records.append(record)
                    break
                except Exception as exc:
                    from .lifecycle import InfrastructureError
                    if isinstance(exc, InfrastructureError):
                        if getattr(server_lifecycle_factory, "retry_failed_repetitions", False) and attempt < 2:
                            del failures[failure_start:]
                            continue
                        infrastructure_errors.append(str(exc))
                        break
                    raise

    if not records:
        empty_ns = _aggregate_mode("non_streaming", [], 1.0)
        empty_st = _aggregate_mode("streaming", [], 1.0)
        signature = infrastructure_errors[0] if infrastructure_errors else "no_repetitions"
        return EvalResult(False, 0.0, 0.0, 0.0, empty_st, empty_ns,
            QualityReport(0.0, None, None, judge.name, None), [signature], signature, None, b0_baseline,
            {"valid": False, "score": 0.0, "failures": 1, "failureSignature": signature},
            status="infrastructure", reward=0.0)
    ns_records = [r.metrics for r in records if r.mode == "non_streaming"]
    st_records = [r.metrics for r in records if r.mode == "streaming"]
    ns = mean_mode_metrics(ns_records) if ns_records else _aggregate_mode("non_streaming", [], 1.0)
    st = mean_mode_metrics(st_records) if st_records else _aggregate_mode("streaming", [], 1.0)
    comparisons = compare_against_b0(b0_baseline, st, ns, thresholds=cfg, pristine_oracle=pristine_oracle) if b0_baseline else []
    if profile == "offline_mock" and judge.name == "disabled":
        for comparison in comparisons:
            if comparison.metric == "wer_corpus":
                comparison.passed = True
    failures.extend(f"{c.mode}:{c.metric}" for c in comparisons if not c.passed and c.role != "objective")
    if b0_baseline:
        for mode, metrics in (("streaming", st), ("non_streaming", ns)):
            if metrics.observed_audio_formats != b0_baseline[mode].get("observed_audio_formats"):
                failures.append(mode + ":audio_formats")
    rs = st.qps / b0_baseline["streaming"].get("throughput_qps", b0_baseline["streaming"].get("qps")) if b0_baseline else 1.0
    rn = ns.qps / b0_baseline["non_streaming"].get("throughput_qps", b0_baseline["non_streaming"].get("qps")) if b0_baseline else 1.0
    score = reward_from_speedups(rs, rn)
    cont = ContentionSummary(sum(r.contention.windows for r in records), sum(r.contention.errors for r in records), max((r.contention.peak_foreign_cores for r in records), default=0.0), statistics.mean(r.contention.mean_foreign_cores for r in records), any(r.contention.supported for r in records))
    infrastructure = bool(infrastructure_errors) or any(r.contention.supported and (r.contention.errors or r.contention.peak_foreign_cores > protocol.PEAK_FOREIGN_CORES_MAX) for r in records)
    strict = not b0_baseline or pristine_oracle or not cfg.require_strict_dual_improvement or rs > 1 and rn > 1
    failures.extend(infrastructure_errors)
    status = "infrastructure" if infrastructure else "candidate_invalid" if failures else "valid_but_ineligible" if not strict else "eligible"
    valid = status == "eligible"
    reward = (1.0 if pristine_oracle else score) if valid else 0.0
    quality = QualityReport(min(ns.success_rate, st.success_rate), max(ns.wer_corpus, st.wer_corpus) if ns.wer_corpus is not None and st.wer_corpus is not None else None, None, judge.name, None)
    profile_summary = measured_profile
    guards = {"strict_dual_improvement": strict, "coverage": min(ns.success_rate, st.success_rate) == 1, "asr_enabled": judge.name != "disabled", "profile": profile, "lifecycle_restarts": server_lifecycle_factory is not None}
    return EvalResult(valid, score, rs, rn, st, ns, quality, failures, failures[0] if failures else None, profile_summary, b0_baseline, {"valid": valid, "score": reward if valid else 0.0, "failures": len(failures), "failureSignature": failures[0] if failures else None, "domainFacts": {"protocol": protocol.OPENRSI_PROTOCOL_VERSION}}, guards=guards, status=status, reward=reward, pristine_oracle=pristine_oracle and valid, repetitions=records, comparisons=comparisons, contention=cont)


def evaluate_server(base_url, prompts=None, **kwargs):
    kwargs.setdefault("profile", "offline_mock")
    kwargs.setdefault("api_style", "native")
    kwargs.pop("run_tier0_smoke", None)
    if kwargs.pop("speaker_judge", None) is not None or kwargs.pop("rps_ladder", None) is not None:
        raise ValueError("speaker/RPS diagnostics are separate from the frozen protocol")
    return evaluate_protocol(base_url, prompts or SEALED_DEFAULT_PROMPTS, **kwargs)


def calibrate_b0(base_url, prompts=None, *, output_path=None, runs=3, calibration_max_cv=protocol.CALIBRATION_MAX_CV, **kwargs):
    kwargs.setdefault("profile", "offline_mock")
    kwargs.setdefault("api_style", "native")
    result = evaluate_protocol(base_url, prompts or SEALED_DEFAULT_PROMPTS, repetitions=runs, **kwargs)
    if not result.valid:
        raise RuntimeError(f"B0 calibration rejected: {result.guardrail_failures}")
    cvs = {}
    for mode in ("streaming", "non_streaming"):
        qps = [r.metrics.qps for r in result.repetitions if r.mode == mode]
        cv = statistics.pstdev(qps) / statistics.mean(qps)
        cvs[mode] = cv
        if cv > calibration_max_cv:
            raise RuntimeError(f"B0 {mode} CV={cv:.4f} exceeds {calibration_max_cv:.4f}")
    baseline = {"protocol_version": protocol.OPENRSI_PROTOCOL_VERSION, "runs": runs, "streaming": result.streaming.to_dict(), "non_streaming": result.non_streaming.to_dict(), "quality": result.quality.to_dict(), "cv": cvs, "repetitions": [asdict(r) for r in result.repetitions]}
    if output_path:
        _atomic_json(Path(output_path), baseline)
    return baseline


def _atomic_json(path, payload):
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = path.with_suffix(path.suffix + ".tmp")
    temp.write_text(json.dumps(payload, indent=2, allow_nan=False), encoding="utf-8")
    temp.replace(path)


def main() -> None:
    from ..audio_metrics import OpenAIASRHttpJudge
    from ..datasets.seed_tts import load_seed_tts_en_parquet
    parser = argparse.ArgumentParser()
    sub = parser.add_subparsers(dest="cmd", required=True)
    for name in ("calibrate-b0", "evaluate", "verify-oracle"):
        p = sub.add_parser(name)
        p.add_argument("--base-url", required=True)
        p.add_argument("--dataset")
        p.add_argument("--allow-synthetic-prompts", action="store_true")
        p.add_argument("--profile", choices=list(protocol.EVAL_PROFILES), default="openrsi_sealed")
        p.add_argument("--scope-profile", choices=list(protocol.SCOPE_PROFILES), default="strict_omni")
        p.add_argument("--pythonpath-prepend", nargs="*", default=[])
        p.add_argument("--api-style", choices=["sglang_omni", "native"], default="sglang_omni")
        p.add_argument("--asr-url")
        p.add_argument("--server-command", help="JSON argv for a fresh isolated server per mode/repetition")
        p.add_argument("--device-id", type=int, default=5)
        p.add_argument("--server-cwd")
        p.add_argument("--startup-timeout-sec", type=float, default=180.0)
        p.add_argument("--pristine-dir")
        p.add_argument("--candidate-dir")
        p.add_argument("--research-dir")
        p.add_argument("--sha256-manifest", help="JSON mapping absolute paths to frozen SHA-256 values")
        p.add_argument("--model-dir")
        p.add_argument("--profile-log", help="Trusted structured SGLang-Omni stage JSONL, read outside timing")
        p.add_argument("--device-ledger", help="Persistent sealed-device failover state")
        p.add_argument("--evaluator-files", nargs="*", default=[])
        p.add_argument("--output")
        p.add_argument("--b0-baseline")
        p.add_argument("--reward-json")
        p.add_argument("--emit-rsi-baseline-json")
    args = parser.parse_args()
    if not args.dataset and args.profile == "openrsi_sealed" and not args.allow_synthetic_prompts:
        parser.error("openrsi_sealed requires a real --dataset")
    prompts = load_seed_tts_en_parquet(args.dataset) if args.dataset and args.dataset.endswith(".parquet") else load_prompts_jsonl(Path(args.dataset)) if args.dataset else SEALED_DEFAULT_PROMPTS
    options = dict(profile=args.profile, api_style=args.api_style, asr_judge=OpenAIASRHttpJudge(args.asr_url) if args.asr_url else None, profile_log=args.profile_log)
    from .anti_cheat import validate_candidate_scope, verify_sha256_manifest
    if args.profile == "openrsi_sealed":
        if not args.server_command or not args.asr_url or not args.sha256_manifest:
            parser.error("sealed execution requires --server-command, --asr-url and --sha256-manifest")
        if not args.dataset or not args.dataset.endswith(".parquet"):
            parser.error("sealed execution requires the official hashed Parquet dataset")
        if args.cmd == "verify-oracle" and args.candidate_dir:
            pristine, candidate = Path(args.pristine_dir), Path(args.candidate_dir)
            if not pristine.is_dir() or not candidate.is_dir():
                parser.error("oracle source directories are required")
        if args.cmd != "calibrate-b0":
            if not all((args.pristine_dir, args.candidate_dir, args.research_dir)):
                parser.error("sealed evaluation requires pristine/candidate/research directories")
            ok, errors = validate_candidate_scope(args.pristine_dir, args.candidate_dir, args.research_dir, scope_profile=args.scope_profile)
            if not ok:
                parser.error("candidate_invalid: " + ";".join(errors))
    manifest = json.loads(Path(args.sha256_manifest).read_text()) if args.sha256_manifest else {}
    if args.profile == "openrsi_sealed" and not manifest:
        parser.error("sealed SHA-256 manifest must be nonempty")
    if manifest:
        ok, errors = verify_sha256_manifest(manifest, {key: key for key in manifest})
        if not ok:
            parser.error(";".join(errors))
        if args.profile == "openrsi_sealed":
            from .anti_cheat import validate_manifest_coverage
            if not args.model_dir:
                parser.error("sealed manifest coverage requires --model-dir")
            covered, missing = validate_manifest_coverage(manifest, args.model_dir, args.dataset, evaluator_files=list(Path(__file__).resolve().parents[1].rglob("*.py")))
            if not covered:
                parser.error(";".join(missing))
    device_state = None
    if args.server_command:
        from .lifecycle import ServerLifecycleManager, FailoverLifecycleFactory, verify_overlay_imports
        from types import SimpleNamespace
        argv = json.loads(args.server_command)
        overlays = args.pythonpath_prepend or ([args.candidate_dir] if args.candidate_dir else [])
        if overlays and args.scope_profile == "full_stack":
            packages = [name for name in ("sglang_omni", "sglang", "qwen_tts") if (Path(overlays[0]) / name / "__init__.py").is_file()]
            ok, origins = verify_overlay_imports(argv[0], overlays[0], packages)
            if not ok:
                parser.error(f"overlay import mismatch: {origins}")
        if args.profile == "dev_fast" or args.device_id == 0:
            options["server_lifecycle_factory"] = lambda repetition, seed, mode: ServerLifecycleManager(
                argv, base_url=args.base_url, device_id=4 if args.profile == "dev_fast" else 0,
                cwd=args.server_cwd, startup_timeout_sec=args.startup_timeout_sec, pythonpath_prepend=overlays)
        else:
            state = json.loads(Path(args.device_ledger).read_text()) if args.device_ledger and Path(args.device_ledger).exists() else dict(active_sealed_device=args.device_id, consecutive_hw_failures=0, quarantined_devices=[])
            device_state = SimpleNamespace(**state)
            options["server_lifecycle_factory"] = FailoverLifecycleFactory(argv, base_url=args.base_url,
                ledger=device_state, cwd=args.server_cwd, startup_timeout_sec=args.startup_timeout_sec, pythonpath_prepend=overlays)
    if args.cmd == "verify-oracle" and not all((args.pristine_dir, args.candidate_dir)):
        parser.error("verify-oracle requires --pristine-dir and --candidate-dir")
    if args.cmd == "verify-oracle":
        from .anti_cheat import tree_inventory
        if tree_inventory(args.pristine_dir) != tree_inventory(args.candidate_dir):
            parser.error("oracle source differs from pristine source")
    if args.cmd == "calibrate-b0":
        payload = calibrate_b0(args.base_url, prompts, **options)
        payload["scope_profile"] = args.scope_profile
        if manifest:
            ok, errors = verify_sha256_manifest(manifest, {key: key for key in manifest})
            if not ok:
                raise RuntimeError(";".join(errors))
        if args.output:
            _atomic_json(Path(args.output), payload)
        if args.emit_rsi_baseline_json:
            _atomic_json(Path(args.emit_rsi_baseline_json), payload)
    else:
        baseline = load_b0_baseline(args.b0_baseline)
        result = evaluate_protocol(args.base_url, prompts, b0_baseline=baseline, pristine_oracle=args.cmd == "verify-oracle", **options)
        payload = result.to_dict()
        payload["scope_profile"] = args.scope_profile
        if args.cmd == "verify-oracle" and result.valid:
            payload["pristine_oracle"] = True
            payload["reward"] = 1.0
        if manifest:
            ok, errors = verify_sha256_manifest(manifest, {key: key for key in manifest})
            if not ok:
                raise RuntimeError(";".join(errors))
        if args.output:
            _atomic_json(Path(args.output), payload)
        if args.reward_json and args.profile == "openrsi_sealed" and result.status == "eligible":
            _atomic_json(Path(args.reward_json), {"reward": result.reward})
    if device_state is not None and args.device_ledger:
        _atomic_json(Path(args.device_ledger), vars(device_state))
    print(json.dumps(payload, indent=2))


if __name__ == "__main__":
    main()
