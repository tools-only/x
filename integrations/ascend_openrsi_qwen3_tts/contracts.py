"""Typed contracts for Ascend OpenRSI Qwen3-TTS 0.6B evaluation and diagnostics."""

from __future__ import annotations

from dataclasses import asdict, dataclass, field
from typing import Any

from . import protocol


@dataclass
class EvalThresholds:
    """Hard guardrail and improvement thresholds aligned with OpenRSI-AI-Infra-Bench."""

    enable_extra_acoustic_guards: bool = False
    require_asr_judge: bool = True
    require_strict_dual_improvement: bool = True
    require_exact_audio_format: bool = True
    sample_rate: int = 24000
    max_wer_regression: float = 0.01
    max_similarity_drop: float = 0.02
    max_ttfa_p99_ratio: float = 1.03
    max_itl_p99_ratio: float = 1.03
    max_underrun_rate: float = 0.0
    min_integrity_pass_rate: float = 1.0
    min_speedup_for_improvement: float = 1.0
    min_audio_duration_sec: float = 0.15
    min_rms: float = 1e-4
    max_speaker_similarity_drop: float = 0.02
    min_speaker_similarity: float | None = None

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> EvalThresholds:
        known = {f for f in cls.__dataclass_fields__}
        return cls(**{k: v for k, v in data.items() if k in known})


@dataclass
class PromptSample:
    """Single prompt sample for dual-mode TTS evaluation."""

    id: str
    text: str
    language: str
    ref_audio_path: str | None = None
    ref_text: str | None = None
    ref_audio_b64: str | None = None
    reference_audio_base64: str | None = None

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> PromptSample:
        return cls(
            id=str(data.get("id", data.get("sample_id", ""))),
            text=str(data.get("text", data.get("target_text", ""))),
            language=str(data.get("language", "en")),
            ref_audio_path=data.get("ref_audio_path"),
            ref_text=data.get("ref_text"),
            ref_audio_b64=data.get("ref_audio_b64"),
            reference_audio_base64=data.get("reference_audio_base64", data.get("audio")),
        )


@dataclass
class RequestMeasurement:
    """Per-request timing, streaming cadence, integrity, and acoustic fingerprint."""

    sample_id: str
    mode: str
    ok: bool
    http_status: int
    error: str | None
    ttfa_ms: float
    total_ms: float
    chunk_intervals_ms: list[float]
    audio_bytes: int
    duration_sec: float
    underruns: int
    leading_silence_ms: float
    pcm_sha256: str
    acoustic_fingerprint: list[float]
    audio_chunk_count: int = 1
    chunk_audio_durations_s: list[float] = field(default_factory=list)
    first_audio_payload_bytes: int = 0
    max_playback_underrun_s: float | None = None
    sample_rate: int = 24000
    channels: int = 1
    audio_subtype: str = "PCM_16"
    wer_substitutions: int | None = None
    wer_deletions: int | None = None
    wer_insertions: int | None = None
    wer_hits: int | None = None
    transcript: str | None = None
    wer: float | None = None
    cer: float | None = None

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> RequestMeasurement:
        return cls(**data)


@dataclass
class ModeMetrics:
    """Aggregated performance and tail-latency metrics for one serving mode."""

    mode: str
    num_requests: int
    success_rate: float
    qps: float
    rtf_mean: float
    rtf_p95: float
    ttfa_p50_ms: float
    ttfa_p95_ms: float
    ttfa_p99_ms: float
    itl_p50_ms: float
    itl_p95_ms: float
    itl_p99_ms: float
    underrun_rate: float
    leading_silence_p95_ms: float
    audio_throughput_s_per_s: float = 0.0
    latency_mean_s: float = 0.0
    latency_median_s: float = 0.0
    latency_p95_s: float = 0.0
    latency_p99_s: float = 0.0
    rtf_median: float = 0.0
    rtf_p99: float = 0.0
    wer_corpus: float | None = None
    audio_ttfp_mean_s: float = 0.0
    audio_ttfp_median_s: float = 0.0
    audio_ttfp_p95_s: float = 0.0
    audio_ttfp_p99_s: float = 0.0
    c50: float | None = None
    multichunk_ratio: float = 0.0
    playback_continuity_requests: int = 0
    playback_continuity_na_requests: int = 0
    observed_sample_rates: list[int] = field(default_factory=list)
    observed_audio_formats: list[list[Any]] = field(default_factory=list)

    @property
    def throughput_qps(self) -> float:
        return self.qps

    def to_dict(self) -> dict[str, Any]:
        return {**asdict(self), "throughput_qps": self.qps}

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> ModeMetrics:
        data = dict(data)
        data["qps"] = data.pop("throughput_qps", data.get("qps", 0.0))
        return cls(**data)


@dataclass
class QualityReport:
    """Aggregated audio integrity, ASR WER/CER, and acoustic consistency metrics."""

    integrity_pass_rate: float
    wer_mean: float | None
    cer_mean: float | None
    wer_backend: str
    acoustic_similarity_mean: float | None
    speaker_similarity_mean: float | None = None
    speaker_backend: str = "disabled"
    failed_samples: list[dict[str, Any]] = field(default_factory=list)

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> QualityReport:
        known = {f for f in cls.__dataclass_fields__}
        return cls(**{k: v for k, v in data.items() if k in known})


@dataclass
class StageProfileSummary:
    """Three-stage pipeline timing breakdown and Ascend NPU operator profile summary."""

    stage0_frontend_pct: float
    stage1_talker_pct: float
    stage2_vocoder_pct: float
    host_dispatch_gap_pct: float
    top_ops: list[dict[str, Any]]
    peak_hbm_mb: float | None
    device_name: str
    profiler_source: str

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> StageProfileSummary:
        return cls(**data)


@dataclass
class EvalResult:
    """Sealed evaluation output plus DomainAdapter.closeUnit()-compatible summary."""

    valid: bool
    combined_speedup: float
    speedup_streaming: float
    speedup_non_streaming: float
    streaming: ModeMetrics
    non_streaming: ModeMetrics
    quality: QualityReport
    guardrail_failures: list[str]
    failure_signature: str | None
    profile_summary: StageProfileSummary | None
    b0_reference: dict[str, Any] | None
    unit_outcome_compat: dict[str, Any]
    status: str = "eligible"
    reward: float = 0.0
    pristine_oracle: bool = False
    repetitions: list[Any] = field(default_factory=list)
    comparisons: list[Any] = field(default_factory=list)
    guards: dict[str, Any] = field(default_factory=dict)
    contention: Any = None
    rps_ladder: list[dict[str, Any]] | None = None
    max_sustainable_rps: float | None = None

    def to_dict(self) -> dict[str, Any]:
        data = asdict(self)
        data["streaming"] = self.streaming.to_dict()
        data["non_streaming"] = self.non_streaming.to_dict()
        for record in data["repetitions"]:
            record["metrics"]["throughput_qps"] = record["metrics"]["qps"]
        return data

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> EvalResult:
        return cls(
            status=data.get("status", "eligible" if data["valid"] else "candidate_invalid"),
            reward=data.get("reward", 0.0),
            pristine_oracle=data.get("pristine_oracle", False),
            repetitions=[RepetitionRecord(**{**r, "metrics": ModeMetrics.from_dict(r["metrics"]), "contention": ContentionSummary(**r["contention"])}) for r in data.get("repetitions", [])],
            comparisons=[GateComparison(**c) for c in data.get("comparisons", [])],
            guards=data.get("guards", {}),
            contention=ContentionSummary(**data["contention"]) if data.get("contention") else None,
            valid=bool(data["valid"]),
            combined_speedup=float(data["combined_speedup"]),
            speedup_streaming=float(data["speedup_streaming"]),
            speedup_non_streaming=float(data["speedup_non_streaming"]),
            streaming=ModeMetrics.from_dict(data["streaming"]),
            non_streaming=ModeMetrics.from_dict(data["non_streaming"]),
            quality=QualityReport.from_dict(data["quality"]),
            guardrail_failures=list(data.get("guardrail_failures", [])),
            failure_signature=data.get("failure_signature"),
            profile_summary=StageProfileSummary.from_dict(data["profile_summary"])
            if data.get("profile_summary")
            else None,
            b0_reference=data.get("b0_reference"),
            unit_outcome_compat=dict(data.get("unit_outcome_compat", {})),
            rps_ladder=data.get("rps_ladder"),
            max_sustainable_rps=data.get("max_sustainable_rps"),
        )


@dataclass
class RpsStepResult:
    """Result of one stepped arrival-rate streaming load probe."""

    target_rps: float
    achieved_qps: float
    success_rate: float
    ttfa_p99_ms: float
    itl_p99_ms: float
    underrun_rate: float
    passed_slo: bool

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> RpsStepResult:
        return cls(**data)


@dataclass
class ExperimentRecord:
    """Single experiment ledger row stored in OpenRSI-style research/experiments.json."""

    round_id: int
    timestamp: str
    parent_commit: str
    candidate_commit: str | None
    diff_hash: str
    hypothesis: str
    dev_valid: bool
    dev_speedup: float
    sealed_triggered: bool
    sealed_valid: bool | None
    sealed_speedup: float | None
    retained: bool
    failure_signature: str | None
    dominant_stage: str | None
    elapsed_sec: float

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> ExperimentRecord:
        return cls(**data)


@dataclass
class ContinuationLedger:
    """Persistent crash-safe state for 24h anti-early-stop long-horizon optimization."""

    run_id: str
    started_at: float
    elapsed_sec: float
    max_wall_sec: float
    max_rounds: int
    rounds_completed: int
    best_commit: str
    best_dev_speedup: float
    best_sealed_speedup: float
    no_progress_streak: int
    consecutive_hw_failures: int
    early_stop_rejections: int
    dominant_bottleneck: str
    bottleneck_history: list[dict[str, Any]] = field(default_factory=list)
    rejected_diff_hashes: list[str] = field(default_factory=list)
    category_stats: dict[str, dict] = field(default_factory=dict)
    semantic_rejected_hashes: list[str] = field(default_factory=list)
    recent_failure_summaries: list[dict] = field(default_factory=list)
    active_sealed_device: int = 5
    quarantined_devices: list[int] = field(default_factory=list)
    latest_profile: dict[str, Any] | None = None
    last_status: str = "initialized"
    halted_reason: str | None = None
    best_sealed_reward: float = 1.0
    last_sealed_status: str | None = None
    last_sealed_reward: float | None = None
    public_feedback: dict[str, Any] = field(default_factory=dict)
    cost_accounting: dict[str, Any] = field(default_factory=dict)
    best_sealed_mode_qps: dict[str, float] = field(default_factory=dict)

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> ContinuationLedger:
        known = {f for f in cls.__dataclass_fields__}
        return cls(**{k: v for k, v in data.items() if k in known})


@dataclass
class ContentionSummary:
    windows: int = 0
    errors: int = 0
    peak_foreign_cores: float = 0.0
    mean_foreign_cores: float = 0.0
    supported: bool = False


@dataclass
class GateComparison:
    mode: str
    metric: str
    baseline: float | None
    candidate: float | None
    delta: float | None
    relative_delta: float | None
    direction: str
    role: str
    threshold: float | None
    comparator: str
    passed: bool
    strict_pass: bool


@dataclass
class RepetitionRecord:
    repetition: int
    seed: int
    mode: str
    metrics: ModeMetrics
    coverage: float
    contention: ContentionSummary
    elapsed_sec: float
    # None denotes an older result with no per-repetition gate evidence.
    guard_failures: list[str] | None = None
