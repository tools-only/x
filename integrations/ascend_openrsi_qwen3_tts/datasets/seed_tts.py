"""SeedTTS English source loading; PyArrow is imported only on use."""

from __future__ import annotations

import base64
import hashlib
import random
import re
from pathlib import Path

from ..contracts import PromptSample
from ..protocol import SEED_TTS_EN_PARQUET_SHA256, SEED_TTS_EN_ROWS


def load_seed_tts_en_parquet(path: str | Path, *, verify_sha256: bool = True, expected_sha256: str = SEED_TTS_EN_PARQUET_SHA256) -> list[PromptSample]:
    source = Path(path)
    digest = hashlib.sha256(source.read_bytes()).hexdigest()
    if verify_sha256 and digest != expected_sha256:
        raise ValueError(f"SeedTTS SHA-256 mismatch: {digest}")
    try:
        import pyarrow.parquet as pq
    except ImportError as exc:
        raise RuntimeError("Install pyarrow to load SeedTTS parquet") from exc
    table = pq.read_table(source, columns=["sample_id", "target_text", "ref_text", "ref_audio"])
    if table.num_rows != SEED_TTS_EN_ROWS:
        raise ValueError(f"Expected {SEED_TTS_EN_ROWS} SeedTTS rows, got {table.num_rows}")
    prompts = []
    seen = set()
    for row in table.to_pylist():
        sample_id, text, ref_text, audio = row["sample_id"], row["target_text"], row["ref_text"], row["ref_audio"]
        if not isinstance(sample_id, str) or not re.fullmatch(r"[A-Za-z0-9_-]+", sample_id) or sample_id in seen:
            raise ValueError("SeedTTS sample IDs must be unique and safe")
        if not isinstance(text, str) or not text.strip() or not ref_text or not audio:
            raise ValueError(f"SeedTTS row {sample_id} is missing text or reference audio")
        audio_bytes = audio.get("bytes") if isinstance(audio, dict) else audio
        if not isinstance(audio_bytes, bytes) or not audio_bytes:
            raise ValueError(f"SeedTTS row {sample_id} is missing reference audio bytes")
        seen.add(sample_id)
        prompts.append(PromptSample(sample_id, text, "en", ref_text=str(ref_text), ref_audio_b64=base64.b64encode(audio_bytes).decode("ascii")))
    return prompts


def select_dev_subset(prompts: list[PromptSample], *, size: int = 64, seed: int = 42) -> list[PromptSample]:
    if size < 1:
        raise ValueError("subset size must be positive")
    if size >= len(prompts):
        return list(prompts)
    # Equal-count length strata retain the source length distribution, including tails.
    ordered = sorted(enumerate(prompts), key=lambda entry: (len(entry[1].text), entry[0]))
    rng = random.Random(seed)
    indices = set()
    for index in range(size):
        low, high = index * len(ordered) // size, (index + 1) * len(ordered) // size
        indices.add(ordered[rng.randrange(low, high)][0])
    return [prompt for index, prompt in enumerate(prompts) if index in indices]
