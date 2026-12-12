"""Frozen OpenRSI Qwen3-TTS dual-mode evaluation protocol."""

from __future__ import annotations

from dataclasses import dataclass

OPENRSI_PROTOCOL_VERSION = "openrsi-qwen3-tts-0.6b-dual-mode-v8"
REPETITIONS = 3
REPETITION_SEEDS = (42, 43, 44)
TTS_CONCURRENCY = 16
TTS_WARMUP = 16
MAX_NEW_TOKENS = 2048
ASR_CONCURRENCY = 32
ASR_WARMUP = 64
SEED_TTS_EN_ROWS = 1088
SEED_TTS_EN_PARQUET_SHA256 = "5849b41b49cae996328c06d2c5791717c3bafc369bddfa1ec4f86761bb8bc0ca"
DATASET_ROW_COUNT = SEED_TTS_EN_ROWS
DATASET_SHA256 = SEED_TTS_EN_PARQUET_SHA256
DATASET_SHA256_VERIFIED = True
REWARD_WEIGHT_STREAMING = 2.0 / 3.0
REWARD_WEIGHT_NON_STREAMING = 1.0 / 3.0
OTHER_PERF_RELATIVE_TOLERANCE = 0.03
WER_ABSOLUTE_MAX = 0.02
ORACLE_WER_FLOOR = 0.05
ORACLE_WER_RATIO = 1.25
CONTINUITY_THRESHOLD_MS = 50.0
MIN_MULTICHUNK_RATIO = 0.95
PEAK_FOREIGN_CORES_MAX = 2.0
CALIBRATION_MAX_CV = 0.03
MAX_NEW_TOKENS = 2048
SCORE_WEIGHTS = {"non_streaming": REWARD_WEIGHT_NON_STREAMING, "streaming": REWARD_WEIGHT_STREAMING}
REQUIRED_AUDIO_FORMAT = (24000, 1, "PCM_16")
EDITABLE_PREFIXES = ("sglang_omni/",)
ALLOWED_MODEL_SUBDIRS = ("qwen3_tts",)
PROTECTED_PREFIXES = ("sglang_omni/sampling/", "sglang_omni/models/qwen3_asr/", "benchmarks/", "tests/")


@dataclass(frozen=True)
class ScopeProfile:
    name: str
    editable_prefixes: tuple[str, ...]
    allowed_model_subdirs: tuple[str, ...]
    protected_prefixes: tuple[str, ...]


SCOPE_PROFILES = {
    "strict_omni": ScopeProfile("strict_omni", EDITABLE_PREFIXES, ALLOWED_MODEL_SUBDIRS, PROTECTED_PREFIXES),
    "full_stack": ScopeProfile(
        "full_stack", ("sglang_omni/", "sglang/", "qwen_tts/", "custom_ops/"),
        ALLOWED_MODEL_SUBDIRS, ("sglang_omni/models/qwen3_asr/", "benchmarks/", "tests/"),
    ),
}


@dataclass(frozen=True)
class EvalProfile:
    name: str
    rows: int | None
    repetitions: int
    seeds: tuple[int, ...]
    concurrency: int
    warmup: int
    requires_asr: bool


EVAL_PROFILES = {
    "openrsi_sealed": EvalProfile("openrsi_sealed", SEED_TTS_EN_ROWS, REPETITIONS, REPETITION_SEEDS, TTS_CONCURRENCY, TTS_WARMUP, True),
    "dev_fast": EvalProfile("dev_fast", 64, 1, (42,), TTS_CONCURRENCY, 8, False),
    "offline_mock": EvalProfile("offline_mock", None, 1, (42,), 2, 0, False),
}
