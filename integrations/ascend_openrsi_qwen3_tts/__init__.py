"""Ascend 910B3 OpenRSI-AI-Infra-Bench adaptation for Qwen3-TTS 0.6B dual-mode serving."""

from .contracts import (
    EvalResult,
    EvalThresholds,
    ModeMetrics,
    PromptSample,
    QualityReport,
    RequestMeasurement,
    StageProfileSummary,
)
from .protocol import OPENRSI_PROTOCOL_VERSION, REPETITIONS, REPETITION_SEEDS

__version__ = "0.1.0"

__all__ = [
    "__version__",
    "EvalResult",
    "EvalThresholds",
    "ModeMetrics",
    "PromptSample",
    "QualityReport",
    "RequestMeasurement",
    "StageProfileSummary",
    "OPENRSI_PROTOCOL_VERSION",
    "REPETITIONS",
    "REPETITION_SEEDS",
]
