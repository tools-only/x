"""Lazy, fail-closed loaders for the official SeedTTS English dataset."""

from __future__ import annotations

import base64
import hashlib
import random
import re
from pathlib import Path
from typing import Any, Iterable

from ..contracts import PromptSample
from ..protocol import DATASET_ROW_COUNT, DATASET_SHA256

_SAFE_ID = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$")


def _audio_bytes(value: Any) -> bytes:
    if isinstance(value, (bytes, bytearray, memoryview)):
        return bytes(value)
    if isinstance(value, dict):
        for key in ("bytes", "data", "audio"):
            if key in value:
                return _audio_bytes(value[key])
    if isinstance(value, str) and value:
        try:
            return base64.b64decode(value, validate=True)
        except Exception as exc:
            raise ValueError("embedded audio must be base64") from exc
    raise ValueError("row is missing embedded audio bytes")


def _prompt_from_row(row: dict[str, Any], index: int) -> PromptSample:
    sample_id = row.get("id", row.get("audio_id"))
    if sample_id is None:
        sample_id = f"sample_{index:04d}"
    sample_id = str(sample_id)
    if not _SAFE_ID.fullmatch(sample_id) or ".." in sample_id:
        raise ValueError(f"unsafe sample id: {sample_id!r}")
    text = str(row.get("text", "")).strip()
    if not text:
        raise ValueError(f"sample {sample_id!r} has empty text")
    raw_audio = row.get("audio", row.get("reference_audio", row.get("audio_bytes")))
    encoded = base64.b64encode(_audio_bytes(raw_audio)).decode("ascii")
    return PromptSample.from_dict({
        "id": sample_id,
        "text": text,
        "language": row.get("language", "en"),
        "reference_audio_base64": encoded,
        "ref_text": row.get("ref_text", row.get("reference_transcript")),
    })


def load_seed_tts_en_parquet(
    parquet_path: str | Path,
    *,
    verify_sha256: bool = True,
    expected_sha256: str | None = None,
    expected_rows: int | None = DATASET_ROW_COUNT,
) -> list[PromptSample]:
    """Load and validate SeedTTS English Parquet without importing pyarrow early."""
    path = Path(parquet_path)
    if not path.is_file():
        raise FileNotFoundError(path)
    expected_sha256 = expected_sha256 or DATASET_SHA256 or None
    if verify_sha256 and expected_sha256:
        actual = hashlib.sha256(path.read_bytes()).hexdigest()
        if actual != expected_sha256.lower():
            raise ValueError(f"SeedTTS SHA-256 mismatch: {actual} != {expected_sha256}")
    elif verify_sha256 and expected_rows == DATASET_ROW_COUNT:
        raise ValueError("official SeedTTS SHA256 is not configured; pass an explicit expected_sha256")
    try:
        import pyarrow  # type: ignore[import-not-found]
        parquet = pyarrow.parquet
    except ImportError as exc:
        raise RuntimeError("pyarrow is required to load SeedTTS Parquet") from exc
    table = parquet.read_table(path)
    rows = table.to_pylist()
    if expected_rows is not None and len(rows) != expected_rows:
        raise ValueError(f"SeedTTS row count mismatch: {len(rows)} != {expected_rows}")
    prompts = [_prompt_from_row(row, index) for index, row in enumerate(rows, start=1)]
    ids = [prompt.id for prompt in prompts]
    if len(ids) != len(set(ids)):
        raise ValueError("SeedTTS contains duplicate sample ids")
    return prompts


def select_dev_subset(prompts: Iterable[PromptSample], *, size: int = 64, seed: int = 42) -> list[PromptSample]:
    """Select a deterministic, language-stratified development subset."""
    if size < 1:
        raise ValueError("size must be >= 1")
    items = list(prompts)
    if size >= len(items):
        return items.copy()
    groups: dict[str, list[PromptSample]] = {}
    for prompt in items:
        groups.setdefault(prompt.language, []).append(prompt)
    rng = random.Random(seed)
    for group in groups.values():
        rng.shuffle(group)
    selected: list[PromptSample] = []
    ordered_groups = sorted(groups.values(), key=lambda group: group[0].language)
    while len(selected) < size:
        progressed = False
        for group in ordered_groups:
            if group and len(selected) < size:
                selected.append(group.pop())
                progressed = True
        if not progressed:
            break
    return selected
