"""Sealed Evaluator for OpenRSI Qwen3-TTS 0.6B dual-mode serving on Ascend 910B3."""

from __future__ import annotations

import argparse
import os
import tempfile
import hashlib
import http.client
import json
import math
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

from ..audio_metrics import (
    ASRJudge,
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
    EvalThresholds,
    ModeMetrics,
    PromptSample,
    QualityReport,
    RequestMeasurement,
    RpsStepResult,
    StageProfileSummary,
)
from ..datasets.sample_prompts import DEV_PROMPTS, SEALED_DEFAULT_PROMPTS, load_prompts_jsonl
from ..datasets.seed_tts import load_seed_tts_en_parquet
from ..protocol import REPETITION_SEEDS, SCORE_WEIGHTS


def load_b0_baseline(path_or_env: str | Path | None = None) -> dict[str, Any]:
    """Load a baseline JSON file, accepting an environment variable name as fallback."""
    source = path_or_env or os.environ.get("OPENRSI_B0_BASELINE")
    if not source:
        raise ValueError("B0 baseline path is required (or set OPENRSI_B0_BASELINE)")
    path = Path(source)
    data = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(data, dict) or not isinstance(data.get("streaming"), dict) or not isinstance(data.get("non_streaming"), dict):
        raise ValueError("B0 baseline must contain streaming and non_streaming metrics")
    for mode in ("streaming", "non_streaming"):
        qps = float(data[mode].get("qps", 0))
        if not math.isfinite(qps) or qps <= 0:
            raise ValueError(f"B0 {mode} qps must be finite and positive")
    return data


def compare_against_b0(
    candidate_means: dict[str, Any],
    b0_baseline: dict[str, Any],
    thresholds: EvalThresholds | None = None,
    *,
    pristine_oracle: bool = False,
) -> dict[str, Any]:
    """Apply dual-mode improvement and baseline quality gates to aggregate metrics."""
    cfg = thresholds or EvalThresholds()
    failures: list[str] = []
    ratios: dict[str, float] = {}
    for mode in ("non_streaming", "streaming"):
        candidate = candidate_means.get(mode)
        baseline = b0_baseline.get(mode)
        if not isinstance(candidate, dict) or not isinstance(baseline, dict):
            failures.append(f"missing_mode:{mode}")
            continue
        qps = float(candidate.get("qps", 0) or 0)
        b0_qps = float(baseline.get("qps", 0) or 0)
        if not math.isfinite(qps) or not math.isfinite(b0_qps) or qps <= 0 or b0_qps <= 0:
            failures.append(f"invalid_qps:{mode}")
            continue
        ratios[mode] = qps / b0_qps
        success_rate = float(candidate.get("success_rate", 0) or 0)
        if not math.isfinite(success_rate) or success_rate < 1.0:
            failures.append(f"coverage:{mode}")
        underrun_rate = float(candidate.get("underrun_rate", 1) or 1)
        if mode == "streaming" and (not math.isfinite(underrun_rate) or underrun_rate > cfg.max_underrun_rate):
            failures.append("streaming_underrun")
        for key, ratio_limit in (("ttfa_p99_ms", cfg.max_ttfa_p99_ratio), ("itl_p99_ms", cfg.max_itl_p99_ratio)):
            old = float(baseline.get(key, 0) or 0)
            new = float(candidate.get(key, 0) or 0)
            if old <= 0 or not math.isfinite(old) or not math.isfinite(new) or new < 0:
                failures.append(f"missing_or_invalid:{mode}.{key}")
            elif new > old * ratio_limit:
                failures.append(f"regression:{mode}.{key}")
    quality = candidate_means.get("quality", {})
    if not pristine_oracle:
        if not isinstance(quality, dict) or quality.get("wer_mean") is None:
            failures.append("missing_asr_coverage")
        else:
            candidate_wer = float(quality["wer_mean"])
            baseline_wer = float(b0_baseline.get("quality", {}).get("wer_mean", float("nan")))
            if not math.isfinite(candidate_wer) or not math.isfinite(baseline_wer):
                failures.append("invalid_asr_metric")
            elif candidate_wer > baseline_wer + cfg.max_wer_regression:
                failures.append("wer_regression")
    strict_improvement = len(ratios) == 2 and all(value > 1.0 for value in ratios.values())
    if not strict_improvement:
        failures.append("dual_mode_improvement_required")
    reward = 1.0 if pristine_oracle else (ratios.get("non_streaming", 0) ** SCORE_WEIGHTS["non_streaming"] * ratios.get("streaming", 0) ** SCORE_WEIGHTS["streaming"] if not failures else 0.0)
    return {"eligible": not failures, "failures": failures, "ratios": ratios, "reward": reward}


def evaluate_protocol(
    base_url: str,
    prompts: list[PromptSample],
    *,
    b0_baseline: dict[str, Any],
    repetitions: int = len(REPETITION_SEEDS),
    thresholds: EvalThresholds | None = None,
    **kwargs: Any,
) -> dict[str, Any]:
    """Run fixed-seed repetitions and arithmetic-mean aggregate the sealed metrics."""
    if repetitions != len(REPETITION_SEEDS):
        raise ValueError(f"protocol requires exactly {len(REPETITION_SEEDS)} repetitions")
    runs: list[EvalResult] = []
    for seed in REPETITION_SEEDS:
        run_kwargs = dict(kwargs)
        run_kwargs.setdefault("seed", seed)
        result = evaluate_server(base_url, prompts, b0_baseline=b0_baseline, thresholds=thresholds, **run_kwargs)
        runs.append(result)
    def mean_mode(name: str) -> dict[str, float]:
        keys = ("success_rate", "qps", "ttfa_p99_ms", "itl_p99_ms", "underrun_rate")
        return {key: sum(float(getattr(getattr(run, name), key)) for run in runs) / len(runs) for key in keys}
    means = {"non_streaming": mean_mode("non_streaming"), "streaming": mean_mode("streaming")}
    means["quality"] = {"wer_mean": None if any(run.quality.wer_mean is None for run in runs) else sum(float(run.quality.wer_mean) for run in runs) / len(runs)}
    comparison = compare_against_b0(means, b0_baseline, thresholds)
    return {"seeds": list(REPETITION_SEEDS), "runs": [run.to_dict() for run in runs], "means": means, **comparison}


def _atomic_write_json(path: str | Path, payload: dict[str, Any]) -> None:
    target = Path(path)
    target.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile("w", encoding="utf-8", dir=target.parent, delete=False) as handle:
        temp = Path(handle.name)
        handle.write(json.dumps(payload, indent=2, ensure_ascii=False) + "\n")
    temp.replace(target)


def _parse_base_url(base_url: str) -> tuple[str, int, str]:
    parsed = urlparse(base_url)
    host = parsed.hostname or "127.0.0.1"
    port = parsed.port or (443 if parsed.scheme == "https" else 80)
    prefix = parsed.path.rstrip("/")
    return host, port, prefix


def _http_get_json(base_url: str, endpoint: str, timeout_sec: float = 10.0) -> dict[str, Any]:
    host, port, prefix = _parse_base_url(base_url)
    conn = http.client.HTTPConnection(host, port, timeout=timeout_sec)
    try:
        conn.request("GET", f"{prefix}{endpoint}")
        resp = conn.getresponse()
        raw = resp.read()
        if resp.status != 200:
            raise RuntimeError(f"GET {endpoint} returned HTTP {resp.status}: {raw.decode('utf-8', 'replace')}")
        return json.loads(raw.decode("utf-8"))
    finally:
        conn.close()


def _request_payload(
    sample: PromptSample,
    *,
    seed: int | None = None,
    max_new_tokens: int | None = None,
) -> dict[str, Any]:
    payload: dict[str, Any] = {"text": sample.text, "language": sample.language}
    if seed is not None:
        payload["seed"] = seed
    if max_new_tokens is not None:
        payload["max_new_tokens"] = max_new_tokens
    if sample.ref_audio_path:
        payload["reference_audio_path"] = sample.ref_audio_path
    if sample.reference_audio_base64:
        payload["reference_audio_base64"] = sample.reference_audio_base64
    if sample.ref_text:
        payload["reference_transcript"] = sample.ref_text
    return payload


def _send_non_streaming(
    base_url: str,
    sample: PromptSample,
    thresholds: EvalThresholds,
    timeout_sec: float = 30.0,
    *,
    seed: int | None = None,
    max_new_tokens: int | None = None,
) -> tuple[RequestMeasurement, bytes]:
    host, port, prefix = _parse_base_url(base_url)
    payload = json.dumps(_request_payload(sample, seed=seed, max_new_tokens=max_new_tokens)).encode("utf-8")
    t_start = time.perf_counter()
    conn = http.client.HTTPConnection(host, port, timeout=timeout_sec)
    try:
        conn.request("POST", f"{prefix}/v1/tts", body=payload, headers={"Content-Type": "application/json"})
        resp = conn.getresponse()
        raw = resp.read()
        t_end = time.perf_counter()
        total_ms = (t_end - t_start) * 1000.0
        if resp.status != 200:
            return (
                RequestMeasurement(
                    sample_id=sample.id,
                    mode="non_streaming",
                    ok=False,
                    http_status=resp.status,
                    error=raw.decode("utf-8", "replace")[:240],
                    ttfa_ms=total_ms,
                    total_ms=total_ms,
                    chunk_intervals_ms=[],
                    audio_bytes=0,
                    duration_sec=0.0,
                    underruns=0,
                    leading_silence_ms=0.0,
                    pcm_sha256="",
                    acoustic_fingerprint=[],
                ),
                b"",
            )
        sr_hdr = resp.getheader("X-Sample-Rate")
        default_sr = int(sr_hdr) if sr_hdr and sr_hdr.isdigit() else thresholds.sample_rate
        pcm_bytes, sr = decode_audio_to_pcm16(raw, default_sample_rate=default_sr)
        integrity = check_audio_integrity(
            pcm_bytes,
            sample.text,
            sample_rate=sr,
            min_duration_sec=thresholds.min_audio_duration_sec,
            min_rms=thresholds.min_rms,
        )
        fp = extract_acoustic_fingerprint(pcm_bytes, sample_rate=sr) if integrity["ok"] else []
        return (
            RequestMeasurement(
                sample_id=sample.id,
                mode="non_streaming",
                ok=bool(integrity["ok"]),
                http_status=resp.status,
                error=integrity["reason"],
                ttfa_ms=total_ms,
                total_ms=total_ms,
                chunk_intervals_ms=[],
                audio_bytes=len(pcm_bytes),
                duration_sec=float(integrity["duration_sec"]),
                underruns=0,
                leading_silence_ms=float(integrity["leading_silence_ms"]),
                pcm_sha256=hashlib.sha256(pcm_bytes).hexdigest() if pcm_bytes else "",
                acoustic_fingerprint=fp,
            ),
            pcm_bytes,
        )
    except Exception as exc:
        total_ms = (time.perf_counter() - t_start) * 1000.0
        return (
            RequestMeasurement(
                sample_id=sample.id,
                mode="non_streaming",
                ok=False,
                http_status=0,
                error=str(exc)[:240],
                ttfa_ms=total_ms,
                total_ms=total_ms,
                chunk_intervals_ms=[],
                audio_bytes=0,
                duration_sec=0.0,
                underruns=0,
                leading_silence_ms=0.0,
                pcm_sha256="",
                acoustic_fingerprint=[],
            ),
            b"",
        )
    finally:
        conn.close()


def _send_streaming(
    base_url: str,
    sample: PromptSample,
    thresholds: EvalThresholds,
    timeout_sec: float = 30.0,
    *,
    seed: int | None = None,
    max_new_tokens: int | None = None,
) -> tuple[RequestMeasurement, bytes]:
    host, port, prefix = _parse_base_url(base_url)
    payload = json.dumps(_request_payload(sample, seed=seed, max_new_tokens=max_new_tokens)).encode("utf-8")
    t_start = time.perf_counter()
    conn = http.client.HTTPConnection(host, port, timeout=timeout_sec)
    try:
        conn.request("POST", f"{prefix}/v1/tts/stream", body=payload, headers={"Content-Type": "application/json"})
        resp = conn.getresponse()
        if resp.status != 200:
            err_raw = resp.read()
            total_ms = (time.perf_counter() - t_start) * 1000.0
            return (
                RequestMeasurement(
                    sample_id=sample.id,
                    mode="streaming",
                    ok=False,
                    http_status=resp.status,
                    error=err_raw.decode("utf-8", "replace")[:240],
                    ttfa_ms=total_ms,
                    total_ms=total_ms,
                    chunk_intervals_ms=[],
                    audio_bytes=0,
                    duration_sec=0.0,
                    underruns=0,
                    leading_silence_ms=0.0,
                    pcm_sha256="",
                    acoustic_fingerprint=[],
                ),
                b"",
            )
        sr_hdr = resp.getheader("X-Sample-Rate")
        sr = int(sr_hdr) if sr_hdr and sr_hdr.isdigit() else thresholds.sample_rate
        chunks: list[bytes] = []
        chunk_intervals_ms: list[float] = []
        ttfa_ms = 0.0
        prev_t: float | None = None
        buffer_ms = 0.0
        underruns = 0
        while True:
            piece = resp.read1(65536)
            if not piece:
                break
            now = time.perf_counter()
            chunks.append(piece)
            chunk_dur_ms = (len(piece) / 2.0 / float(sr)) * 1000.0
            if prev_t is None:
                ttfa_ms = (now - t_start) * 1000.0
                buffer_ms = chunk_dur_ms
            else:
                interval_ms = (now - prev_t) * 1000.0
                chunk_intervals_ms.append(interval_ms)
                buffer_ms -= interval_ms
                if buffer_ms < -5.0:
                    underruns += 1
                    buffer_ms = 0.0
                buffer_ms += chunk_dur_ms
            prev_t = now
        t_end = time.perf_counter()
        total_ms = (t_end - t_start) * 1000.0
        if prev_t is None:
            ttfa_ms = total_ms
        pcm_bytes = b"".join(chunks)
        integrity = check_audio_integrity(
            pcm_bytes,
            sample.text,
            sample_rate=sr,
            min_duration_sec=thresholds.min_audio_duration_sec,
            min_rms=thresholds.min_rms,
        )
        fp = extract_acoustic_fingerprint(pcm_bytes, sample_rate=sr) if integrity["ok"] else []
        return (
            RequestMeasurement(
                sample_id=sample.id,
                mode="streaming",
                ok=bool(integrity["ok"]),
                http_status=resp.status,
                error=integrity["reason"],
                ttfa_ms=ttfa_ms,
                total_ms=total_ms,
                chunk_intervals_ms=chunk_intervals_ms,
                audio_bytes=len(pcm_bytes),
                duration_sec=float(integrity["duration_sec"]),
                underruns=underruns,
                leading_silence_ms=float(integrity["leading_silence_ms"]),
                pcm_sha256=hashlib.sha256(pcm_bytes).hexdigest() if pcm_bytes else "",
                acoustic_fingerprint=fp,
            ),
            pcm_bytes,
        )
    except Exception as exc:
        total_ms = (time.perf_counter() - t_start) * 1000.0
        return (
            RequestMeasurement(
                sample_id=sample.id,
                mode="streaming",
                ok=False,
                http_status=0,
                error=str(exc)[:240],
                ttfa_ms=total_ms,
                total_ms=total_ms,
                chunk_intervals_ms=[],
                audio_bytes=0,
                duration_sec=0.0,
                underruns=0,
                leading_silence_ms=0.0,
                pcm_sha256="",
                acoustic_fingerprint=[],
            ),
            b"",
        )
    finally:
        conn.close()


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
    return ModeMetrics(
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
    *,
    seed: int | None = None,
    max_new_tokens: int | None = None,
) -> tuple[list[RequestMeasurement], dict[str, bytes], float]:
    fn = _send_streaming if mode == "streaming" else _send_non_streaming
    t0 = time.perf_counter()
    with ThreadPoolExecutor(max_workers=max(1, concurrency)) as pool:
        results = list(pool.map(lambda s: fn(base_url, s, thresholds, timeout_sec, seed=seed, max_new_tokens=max_new_tokens), prompts))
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


def evaluate_server(
    base_url: str,
    prompts: list[PromptSample] | None = None,
    *,
    b0_baseline: dict[str, Any] | None = None,
    thresholds: EvalThresholds | None = None,
    asr_judge: ASRJudge | None = None,
    speaker_judge: SpeakerJudge | None = None,
    rps_ladder: list[float] | None = None,
    concurrency: int = 2,
    timeout_sec: float = 30.0,
    run_tier0_smoke: bool = True,
    seed: int | None = None,
    max_new_tokens: int | None = None,
) -> EvalResult:
    """Run Tier 0 smoke + Dual-Mode benchmark + Sealed quality & latency guardrails."""
    cfg = thresholds or EvalThresholds()
    judge: ASRJudge = asr_judge or NullASRJudge()
    spk_judge: SpeakerJudge = speaker_judge or NullSpeakerJudge()
    dataset = list(prompts or SEALED_DEFAULT_PROMPTS)
    if not dataset:
        raise ValueError("Evaluation prompts must not be empty")

    # Tier 0 smoke gate: verify 3 prompts end-to-end before spending full batch budget.
    if run_tier0_smoke:
        smoke_prompts = dataset[: min(3, len(dataset))]
        smoke_ns, _a0, _w0 = _run_mode_batch(base_url, smoke_prompts, "non_streaming", 1, cfg, timeout_sec, seed=seed, max_new_tokens=max_new_tokens)
        smoke_st, _a1, _w1 = _run_mode_batch(base_url, smoke_prompts, "streaming", 1, cfg, timeout_sec, seed=seed, max_new_tokens=max_new_tokens)
        smoke_failures = [m for m in (smoke_ns + smoke_st) if not m.ok]
        if smoke_failures:
            empty_ns = _aggregate_mode("non_streaming", smoke_ns, _w0)
            empty_st = _aggregate_mode("streaming", smoke_st, _w1)
            fail_samples = [{"sample_id": m.sample_id, "mode": m.mode, "reason": m.error} for m in smoke_failures]
            quality = QualityReport(
                integrity_pass_rate=round(
                    sum(1 for m in (smoke_ns + smoke_st) if m.ok) / float(len(smoke_ns) + len(smoke_st)),
                    6,
                ),
                wer_mean=None,
                cer_mean=None,
                wer_backend=judge.name,
                acoustic_similarity_mean=None,
                failed_samples=fail_samples,
            )
            failures = [f"tier0_smoke_failed:{smoke_failures[0].error}"]
            sig = f"tier0_smoke_failed:{smoke_failures[0].error}"[:120]
            profile = _fetch_profile_summary(base_url)
            outcome = _build_unit_outcome_compat(
                valid=False,
                combined_speedup=0.0,
                speedup_streaming=0.0,
                speedup_non_streaming=0.0,
                streaming=empty_st,
                non_streaming=empty_ns,
                quality=quality,
                guardrail_failures=failures,
                failure_signature=sig,
                profile_summary=profile,
            )
            return EvalResult(
                valid=False,
                combined_speedup=0.0,
                speedup_streaming=0.0,
                speedup_non_streaming=0.0,
                streaming=empty_st,
                non_streaming=empty_ns,
                quality=quality,
                guardrail_failures=failures,
                failure_signature=sig,
                profile_summary=profile,
                b0_reference=b0_baseline,
                unit_outcome_compat=outcome,
            )

    ns_items, ns_audio, ns_wall = _run_mode_batch(base_url, dataset, "non_streaming", concurrency, cfg, timeout_sec, seed=seed, max_new_tokens=max_new_tokens)
    st_items, _st_audio, st_wall = _run_mode_batch(base_url, dataset, "streaming", concurrency, cfg, timeout_sec, seed=seed, max_new_tokens=max_new_tokens)
    non_streaming = _aggregate_mode("non_streaming", ns_items, ns_wall)
    streaming = _aggregate_mode("streaming", st_items, st_wall)

    all_items = ns_items + st_items
    failed_samples = [
        {"sample_id": m.sample_id, "mode": m.mode, "reason": m.error}
        for m in all_items
        if not m.ok
    ]
    integrity_pass_rate = sum(1 for m in all_items if m.ok) / float(len(all_items))

    # Acoustic similarity against B0 reference fingerprints.
    ref_fps: dict[str, list[float]] = {}
    if b0_baseline and isinstance(b0_baseline.get("reference_fingerprints"), dict):
        ref_fps = b0_baseline["reference_fingerprints"]
    sims: list[float] = []
    for m in ns_items:
        if m.ok and m.sample_id in ref_fps and m.acoustic_fingerprint:
            sims.append(cosine_similarity(m.acoustic_fingerprint, ref_fps[m.sample_id]))
    acoustic_similarity_mean = round(sum(sims) / len(sims), 6) if sims else None

    # Optional independent ASR WER/CER evaluation on non-streaming outputs.
    wers: list[float] = []
    cers: list[float] = []
    prompt_by_id = {p.id: p for p in dataset}
    if judge.name != "disabled":
        for m in ns_items:
            if not m.ok:
                continue
            pcm = ns_audio.get(m.sample_id, b"")
            sample = prompt_by_id[m.sample_id]
            hyp = judge.transcribe(pcm, cfg.sample_rate, sample.language)
            if hyp is not None:
                m.transcript = hyp
                m.wer = compute_wer(sample.text, hyp)
                m.cer = compute_cer(sample.text, hyp)
                wers.append(m.wer)
                cers.append(m.cer)
    wer_mean = round(sum(wers) / len(wers), 6) if wers else None
    cer_mean = round(sum(cers) / len(cers), 6) if cers else None

    # Optional speaker embedding similarity against reference audio or B0 saved WAVs.
    spk_sims: list[float] = []
    ref_audio_dir = b0_baseline.get("reference_audio_dir") if b0_baseline else None
    if spk_judge.name != "disabled":
        for m in ns_items:
            if not m.ok:
                continue
            cand_pcm = ns_audio.get(m.sample_id, b"")
            sample = prompt_by_id[m.sample_id]
            ref_pcm: bytes | None = None
            if sample.ref_audio_path and Path(sample.ref_audio_path).is_file():
                ref_pcm, _ = decode_audio_to_pcm16(Path(sample.ref_audio_path).read_bytes(), cfg.sample_rate)
            elif ref_audio_dir:
                candidate_ref = Path(str(ref_audio_dir)) / f"{sample.id}.wav"
                if candidate_ref.is_file():
                    ref_pcm, _ = decode_audio_to_pcm16(candidate_ref.read_bytes(), cfg.sample_rate)
            if ref_pcm:
                sim = spk_judge.similarity(cand_pcm, ref_pcm, cfg.sample_rate)
                if sim is not None:
                    spk_sims.append(float(sim))
    speaker_similarity_mean = round(sum(spk_sims) / len(spk_sims), 6) if spk_sims else None

    quality = QualityReport(
        integrity_pass_rate=round(integrity_pass_rate, 6),
        wer_mean=wer_mean,
        cer_mean=cer_mean,
        wer_backend=judge.name,
        acoustic_similarity_mean=acoustic_similarity_mean,
        speaker_similarity_mean=speaker_similarity_mean,
        speaker_backend=spk_judge.name,
        failed_samples=failed_samples,
    )

    guardrail_failures: list[str] = []
    if non_streaming.success_rate < 1.0 or streaming.success_rate < 1.0 or integrity_pass_rate < cfg.min_integrity_pass_rate:
        guardrail_failures.append("integrity_or_http_failure")
    if streaming.underrun_rate > cfg.max_underrun_rate:
        guardrail_failures.append(f"streaming_underrun:{streaming.underrun_rate:.3f}>{cfg.max_underrun_rate:.3f}")

    speedup_streaming = 1.0
    speedup_non_streaming = 1.0
    combined_speedup = 1.0
    b0_ttfa_p99_ref: float | None = None
    b0_itl_p99_ref: float | None = None
    if b0_baseline:
        b0_st = b0_baseline["streaming"]
        b0_ns = b0_baseline["non_streaming"]
        b0_st_qps = max(1e-6, float(b0_st["qps"]))
        b0_ns_qps = max(1e-6, float(b0_ns["qps"]))
        speedup_streaming = round(streaming.qps / b0_st_qps, 6)
        speedup_non_streaming = round(non_streaming.qps / b0_ns_qps, 6)
        combined_speedup = round(math.sqrt(max(0.0, speedup_streaming * speedup_non_streaming)), 6)

        b0_ttfa_p99 = float(b0_st.get("ttfa_p99_ms", 0.0))
        b0_ttfa_p99_ref = b0_ttfa_p99 if b0_ttfa_p99 > 0 else None
        if b0_ttfa_p99 > 0 and streaming.ttfa_p99_ms > b0_ttfa_p99 * cfg.max_ttfa_p99_ratio:
            guardrail_failures.append(
                f"ttfa_p99_regression:{streaming.ttfa_p99_ms:.2f}>{b0_ttfa_p99 * cfg.max_ttfa_p99_ratio:.2f}"
            )
        b0_itl_p99 = float(b0_st.get("itl_p99_ms", 0.0))
        b0_itl_p99_ref = b0_itl_p99 if b0_itl_p99 > 0 else None
        if b0_itl_p99 > 0 and streaming.itl_p99_ms > b0_itl_p99 * cfg.max_itl_p99_ratio:
            guardrail_failures.append(
                f"itl_p99_regression:{streaming.itl_p99_ms:.2f}>{b0_itl_p99 * cfg.max_itl_p99_ratio:.2f}"
            )
        if acoustic_similarity_mean is not None and acoustic_similarity_mean < 1.0 - cfg.max_similarity_drop:
            guardrail_failures.append(
                f"acoustic_similarity_regression:{acoustic_similarity_mean:.4f}<{1.0 - cfg.max_similarity_drop:.4f}"
            )
        b0_wer = b0_baseline.get("quality", {}).get("wer_mean")
        if wer_mean is not None and b0_wer is not None and wer_mean > float(b0_wer) + cfg.max_wer_regression:
            guardrail_failures.append(f"wer_regression:{wer_mean:.4f}>{float(b0_wer) + cfg.max_wer_regression:.4f}")
        b0_spk = b0_baseline.get("quality", {}).get("speaker_similarity_mean")
        if speaker_similarity_mean is not None:
            if b0_spk is not None and speaker_similarity_mean < float(b0_spk) - cfg.max_speaker_similarity_drop:
                guardrail_failures.append(
                    f"speaker_similarity_regression:{speaker_similarity_mean:.4f}<{float(b0_spk) - cfg.max_speaker_similarity_drop:.4f}"
                )
            elif cfg.min_speaker_similarity is not None and speaker_similarity_mean < cfg.min_speaker_similarity:
                guardrail_failures.append(
                    f"speaker_similarity_below_min:{speaker_similarity_mean:.4f}<{cfg.min_speaker_similarity:.4f}"
                )
    elif speaker_similarity_mean is not None and cfg.min_speaker_similarity is not None and speaker_similarity_mean < cfg.min_speaker_similarity:
        guardrail_failures.append(
            f"speaker_similarity_below_min:{speaker_similarity_mean:.4f}<{cfg.min_speaker_similarity:.4f}"
        )

    ladder_dicts: list[dict[str, Any]] | None = None
    max_sust_rps: float | None = None
    if rps_ladder:
        steps, max_sust_rps = evaluate_rps_ladder(
            base_url,
            dataset,
            rps_ladder,
            cfg,
            b0_ttfa_p99_ms=b0_ttfa_p99_ref,
            b0_itl_p99_ms=b0_itl_p99_ref,
            timeout_sec=timeout_sec,
        )
        ladder_dicts = [s.to_dict() for s in steps]

    valid = len(guardrail_failures) == 0
    failure_signature = guardrail_failures[0][:120] if guardrail_failures else None
    profile = _fetch_profile_summary(base_url)
    outcome = _build_unit_outcome_compat(
        valid=valid,
        combined_speedup=combined_speedup,
        speedup_streaming=speedup_streaming,
        speedup_non_streaming=speedup_non_streaming,
        streaming=streaming,
        non_streaming=non_streaming,
        quality=quality,
        guardrail_failures=guardrail_failures,
        failure_signature=failure_signature,
        profile_summary=profile,
    )
    if max_sust_rps is not None:
        outcome["domainFacts"]["max_sustainable_rps"] = max_sust_rps
    b0_ref_summary = (
        {
            "streaming_qps": b0_baseline["streaming"]["qps"],
            "non_streaming_qps": b0_baseline["non_streaming"]["qps"],
            "ttfa_p99_ms": b0_baseline["streaming"].get("ttfa_p99_ms"),
            "itl_p99_ms": b0_baseline["streaming"].get("itl_p99_ms"),
        }
        if b0_baseline
        else None
    )
    return EvalResult(
        valid=valid,
        combined_speedup=combined_speedup,
        speedup_streaming=speedup_streaming,
        speedup_non_streaming=speedup_non_streaming,
        streaming=streaming,
        non_streaming=non_streaming,
        quality=quality,
        guardrail_failures=guardrail_failures,
        failure_signature=failure_signature,
        profile_summary=profile,
        b0_reference=b0_ref_summary,
        unit_outcome_compat=outcome,
        rps_ladder=ladder_dicts,
        max_sustainable_rps=max_sust_rps,
    )


def calibrate_b0(
    base_url: str,
    prompts: list[PromptSample] | None = None,
    *,
    output_path: str | Path | None = None,
    runs: int = 3,
    thresholds: EvalThresholds | None = None,
    asr_judge: ASRJudge | None = None,
    speaker_judge: SpeakerJudge | None = None,
    rps_ladder: list[float] | None = None,
    concurrency: int = 2,
    timeout_sec: float = 30.0,
) -> dict[str, Any]:
    """Calibrate B0 across repeated runs, record median baseline metrics and acoustic fingerprints."""
    cfg = thresholds or EvalThresholds()
    judge: ASRJudge = asr_judge or NullASRJudge()
    spk_judge: SpeakerJudge = speaker_judge or NullSpeakerJudge()
    dataset = list(prompts or SEALED_DEFAULT_PROMPTS)
    if runs < 1:
        raise ValueError("runs must be >= 1")

    run_results: list[EvalResult] = []
    seeds = [REPETITION_SEEDS[index % len(REPETITION_SEEDS)] for index in range(runs)]
    for seed in seeds:
        res = evaluate_server(
            base_url,
            dataset,
            b0_baseline=None,
            thresholds=cfg,
            asr_judge=judge,
            concurrency=concurrency,
            timeout_sec=timeout_sec,
            run_tier0_smoke=True,
            seed=seed,
        )
        if not res.valid:
            raise RuntimeError(f"B0 calibration failed guardrails: {res.guardrail_failures}")
        run_results.append(res)

    st_qps = [r.streaming.qps for r in run_results]
    ns_qps = [r.non_streaming.qps for r in run_results]
    st_mean = sum(st_qps) / len(st_qps)
    ns_mean = sum(ns_qps) / len(ns_qps)
    spread_st = (max(st_qps) - min(st_qps)) / max(1e-6, st_mean)
    spread_ns = (max(ns_qps) - min(ns_qps)) / max(1e-6, ns_mean)

    # The protocol baseline is the arithmetic mean of fixed-seed repetitions.
    # Keep one run only as the source of profile metadata; profiles are diagnostics.
    mean_streaming = ModeMetrics(
        mode="streaming",
        num_requests=run_results[0].streaming.num_requests,
        success_rate=sum(r.streaming.success_rate for r in run_results) / len(run_results),
        qps=st_mean,
        rtf_mean=sum(r.streaming.rtf_mean for r in run_results) / len(run_results),
        rtf_p95=sum(r.streaming.rtf_p95 for r in run_results) / len(run_results),
        ttfa_p50_ms=sum(r.streaming.ttfa_p50_ms for r in run_results) / len(run_results),
        ttfa_p95_ms=sum(r.streaming.ttfa_p95_ms for r in run_results) / len(run_results),
        ttfa_p99_ms=sum(r.streaming.ttfa_p99_ms for r in run_results) / len(run_results),
        itl_p50_ms=sum(r.streaming.itl_p50_ms for r in run_results) / len(run_results),
        itl_p95_ms=sum(r.streaming.itl_p95_ms for r in run_results) / len(run_results),
        itl_p99_ms=sum(r.streaming.itl_p99_ms for r in run_results) / len(run_results),
        underrun_rate=sum(r.streaming.underrun_rate for r in run_results) / len(run_results),
        leading_silence_p95_ms=sum(r.streaming.leading_silence_p95_ms for r in run_results) / len(run_results),
    )
    mean_non_streaming = ModeMetrics(
        mode="non_streaming",
        num_requests=run_results[0].non_streaming.num_requests,
        success_rate=sum(r.non_streaming.success_rate for r in run_results) / len(run_results),
        qps=ns_mean,
        rtf_mean=sum(r.non_streaming.rtf_mean for r in run_results) / len(run_results),
        rtf_p95=sum(r.non_streaming.rtf_p95 for r in run_results) / len(run_results),
        ttfa_p50_ms=sum(r.non_streaming.ttfa_p50_ms for r in run_results) / len(run_results),
        ttfa_p95_ms=sum(r.non_streaming.ttfa_p95_ms for r in run_results) / len(run_results),
        ttfa_p99_ms=sum(r.non_streaming.ttfa_p99_ms for r in run_results) / len(run_results),
        itl_p50_ms=sum(r.non_streaming.itl_p50_ms for r in run_results) / len(run_results),
        itl_p95_ms=sum(r.non_streaming.itl_p95_ms for r in run_results) / len(run_results),
        itl_p99_ms=sum(r.non_streaming.itl_p99_ms for r in run_results) / len(run_results),
        underrun_rate=sum(r.non_streaming.underrun_rate for r in run_results) / len(run_results),
        leading_silence_p95_ms=sum(r.non_streaming.leading_silence_p95_ms for r in run_results) / len(run_results),
    )
    mean_quality_wer = None if any(r.quality.wer_mean is None for r in run_results) else sum(float(r.quality.wer_mean) for r in run_results) / len(run_results)

    ns_items, ns_audio, _ns_wall = _run_mode_batch(base_url, dataset, "non_streaming", 1, cfg, timeout_sec)
    ref_fingerprints = {
        m.sample_id: m.acoustic_fingerprint for m in ns_items if m.ok and m.acoustic_fingerprint
    }

    ref_audio_dir: str | None = None
    quality_dict = run_results[0].quality.to_dict()
    quality_dict["wer_mean"] = mean_quality_wer
    quality_dict["cer_mean"] = None if any(r.quality.cer_mean is None for r in run_results) else sum(float(r.quality.cer_mean) for r in run_results) / len(run_results)
    quality_dict["speaker_backend"] = spk_judge.name
    if output_path is not None and spk_judge.name != "disabled":
        ref_dir = Path(output_path).parent / "ref_audio"
        ref_dir.mkdir(parents=True, exist_ok=True)
        spk_sims: list[float] = []
        for m in ns_items:
            if not m.ok:
                continue
            pcm = ns_audio.get(m.sample_id, b"")
            if pcm:
                (ref_dir / f"{m.sample_id}.wav").write_bytes(encode_wav_pcm16(pcm, cfg.sample_rate))
                sim = spk_judge.similarity(pcm, pcm, cfg.sample_rate)
                if sim is not None:
                    spk_sims.append(float(sim))
        ref_audio_dir = str(ref_dir)
        quality_dict["speaker_similarity_mean"] = round(sum(spk_sims) / len(spk_sims), 6) if spk_sims else None

    ladder_dicts: list[dict[str, Any]] | None = None
    max_sust_rps: float | None = None
    if rps_ladder:
        steps, max_sust_rps = evaluate_rps_ladder(
            base_url,
            dataset,
            rps_ladder,
            cfg,
            timeout_sec=timeout_sec,
        )
        ladder_dicts = [s.to_dict() for s in steps]

    baseline = {
        "version": 2,
        "runs": runs,
        "seeds": seeds,
        "num_prompts": len(dataset),
        "concurrency": concurrency,
        "spread_streaming": round(spread_st, 6),
        "spread_non_streaming": round(spread_ns, 6),
        "streaming": mean_streaming.to_dict(),
        "non_streaming": mean_non_streaming.to_dict(),
        "quality": quality_dict,
        "profile_summary": run_results[0].profile_summary.to_dict() if run_results[0].profile_summary else None,
        "reference_fingerprints": ref_fingerprints,
        "reference_audio_dir": ref_audio_dir,
        "rps_ladder": ladder_dicts,
        "max_sustainable_rps": max_sust_rps,
    }
    if output_path is not None:
        out = Path(output_path)
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text(json.dumps(baseline, indent=2, ensure_ascii=False), encoding="utf-8")
    return baseline


def _build_prompts_from_arg(dataset_path: str | None, split: str, dataset_format: str = "jsonl") -> list[PromptSample]:
    if dataset_path:
        if dataset_format == "parquet":
            return load_seed_tts_en_parquet(dataset_path)
        return load_prompts_jsonl(Path(dataset_path))
    return DEV_PROMPTS if split == "dev" else SEALED_DEFAULT_PROMPTS


def _parse_rps_ladder(raw: str | None) -> list[float] | None:
    if not raw or not raw.strip():
        return None
    return [float(x.strip()) for x in raw.split(",") if x.strip()]


def main() -> None:
    parser = argparse.ArgumentParser(description="OpenRSI Qwen3-TTS 0.6B Sealed Evaluator CLI")
    sub = parser.add_subparsers(dest="cmd", required=True)

    for name in ("calibrate-b0", "evaluate"):
        p = sub.add_parser(name)
        p.add_argument("--base-url", required=True)
        p.add_argument("--dataset", default=None, help="Path to official SeedTTS Parquet or prompt JSONL")
        p.add_argument("--dataset-format", choices=["jsonl", "parquet"], default="jsonl")
        p.add_argument("--split", choices=["dev", "sealed"], default="sealed")
        p.add_argument("--concurrency", type=int, default=2)
        p.add_argument("--timeout-sec", type=float, default=30.0)
        p.add_argument("--asr-model-path", default=None)
        p.add_argument("--asr-backend", choices=["auto", "faster_whisper", "transformers"], default="auto")
        p.add_argument("--asr-device", default="cpu")
        p.add_argument("--rps-ladder", default=None, help="Comma-separated target RPS ladder, e.g. 1,2,4,8")
        if name == "calibrate-b0":
            p.add_argument("--runs", type=int, default=3)
            p.add_argument("--output", required=True)
        else:
            p.add_argument("--b0-baseline", required=True)
            p.add_argument("--output", default=None)

    args = parser.parse_args()
    prompts = _build_prompts_from_arg(args.dataset, args.split, args.dataset_format)
    judge: ASRJudge = (
        LocalASRJudge(args.asr_model_path, backend=args.asr_backend, device=args.asr_device)
        if args.asr_model_path
        else NullASRJudge()
    )
    ladder = _parse_rps_ladder(args.rps_ladder)

    if args.cmd == "calibrate-b0":
        baseline = calibrate_b0(
            args.base_url,
            prompts,
            output_path=args.output,
            runs=args.runs,
            asr_judge=judge,
            rps_ladder=ladder,
            concurrency=args.concurrency,
            timeout_sec=args.timeout_sec,
        )
        print(json.dumps({k: v for k, v in baseline.items() if k != "reference_fingerprints"}, indent=2, ensure_ascii=False))
        return

    b0 = json.loads(Path(args.b0_baseline).read_text(encoding="utf-8"))
    result = evaluate_server(
        args.base_url,
        prompts,
        b0_baseline=b0,
        asr_judge=judge,
        rps_ladder=ladder,
        concurrency=args.concurrency,
        timeout_sec=args.timeout_sec,
    )
    payload = result.to_dict()
    if args.output:
        out = Path(args.output)
        out.parent.mkdir(parents=True, exist_ok=True)
        _atomic_write_json(out, payload)
    print(json.dumps(payload, indent=2, ensure_ascii=False))


if __name__ == "__main__":
    main()
