"""Pure-stdlib audio integrity checks, acoustic fingerprinting, WER/CER, and ASR judge adapters."""

from __future__ import annotations

import math
import re
import struct
from typing import Any, Callable, Protocol


def encode_wav_pcm16(pcm_bytes: bytes, sample_rate: int = 24000, channels: int = 1) -> bytes:
    """Wrap raw PCM16LE bytes into a canonical RIFF/WAVE header."""
    bits_per_sample = 16
    byte_rate = sample_rate * channels * (bits_per_sample // 8)
    block_align = channels * (bits_per_sample // 8)
    data_size = len(pcm_bytes)
    riff_size = 36 + data_size
    header = struct.pack(
        "<4sI4s4sIHHIIHH4sI",
        b"RIFF",
        riff_size,
        b"WAVE",
        b"fmt ",
        16,
        1,
        channels,
        sample_rate,
        byte_rate,
        block_align,
        bits_per_sample,
        b"data",
        data_size,
    )
    return header + pcm_bytes


def decode_audio_to_pcm16(raw: bytes, default_sample_rate: int = 24000) -> tuple[bytes, int]:
    """Extract PCM16LE payload and sample rate from WAV bytes or raw PCM bytes."""
    if len(raw) >= 12 and raw[:4] == b"RIFF" and raw[8:12] == b"WAVE":
        pos = 12
        sample_rate = default_sample_rate
        while pos + 8 <= len(raw):
            chunk_id = raw[pos : pos + 4]
            chunk_size = struct.unpack_from("<I", raw, pos + 4)[0]
            pos += 8
            if chunk_id == b"fmt " and chunk_size >= 16 and pos + 16 <= len(raw):
                sample_rate = struct.unpack_from("<I", raw, pos + 4)[0]
            elif chunk_id == b"data":
                return raw[pos : pos + chunk_size], sample_rate
            pos += chunk_size + (chunk_size & 1)
    return raw, default_sample_rate


def pcm16_to_floats(pcm_bytes: bytes) -> list[float]:
    """Decode little-endian signed 16-bit PCM bytes into normalized [-1.0, 1.0] floats."""
    if not pcm_bytes:
        return []
    aligned = len(pcm_bytes) - (len(pcm_bytes) % 2)
    count = aligned // 2
    if count == 0:
        return []
    samples = struct.unpack(f"<{count}h", pcm_bytes[:aligned])
    return [s / 32768.0 for s in samples]


def _frame_rms(samples: list[float]) -> float:
    if not samples:
        return 0.0
    return math.sqrt(sum(x * x for x in samples) / len(samples))


def check_audio_integrity(
    pcm_bytes: bytes,
    text: str,
    sample_rate: int = 24000,
    min_duration_sec: float = 0.15,
    min_rms: float = 1e-4,
) -> dict[str, Any]:
    """Validate PCM16 audio non-emptiness, finite energy, duration bounds, and leading silence."""
    if not pcm_bytes:
        return {
            "ok": False,
            "reason": "empty_audio",
            "duration_sec": 0.0,
            "rms": 0.0,
            "leading_silence_ms": 0.0,
        }
    if len(pcm_bytes) % 2 != 0:
        return {
            "ok": False,
            "reason": "unaligned_pcm16_bytes",
            "duration_sec": 0.0,
            "rms": 0.0,
            "leading_silence_ms": 0.0,
        }
    samples = pcm16_to_floats(pcm_bytes)
    if not samples or any(not math.isfinite(x) for x in samples):
        return {
            "ok": False,
            "reason": "non_finite_samples",
            "duration_sec": 0.0,
            "rms": 0.0,
            "leading_silence_ms": 0.0,
        }
    duration_sec = len(samples) / float(sample_rate)
    rms = _frame_rms(samples)
    peak = max(abs(x) for x in samples)
    frame_len = max(1, int(sample_rate * 0.01))
    silence_thresh = max(min_rms, peak * 0.02)
    leading_silence_ms = duration_sec * 1000.0
    for idx in range(0, len(samples), frame_len):
        if _frame_rms(samples[idx : idx + frame_len]) >= silence_thresh:
            leading_silence_ms = (idx / float(sample_rate)) * 1000.0
            break

    if duration_sec < min_duration_sec:
        return {
            "ok": False,
            "reason": f"audio_too_short:{duration_sec:.3f}s",
            "duration_sec": duration_sec,
            "rms": rms,
            "leading_silence_ms": leading_silence_ms,
        }
    if rms < min_rms:
        return {
            "ok": False,
            "reason": f"audio_silent:rms={rms:.6g}",
            "duration_sec": duration_sec,
            "rms": rms,
            "leading_silence_ms": leading_silence_ms,
        }
    # Guard against grossly truncated outputs on longer prompts while allowing fast speech.
    stripped = re.sub(r"\s+", "", text)
    if len(stripped) >= 12:
        min_expected = min(1.2, max(min_duration_sec, len(stripped) * 0.025))
        if duration_sec < min_expected:
            return {
                "ok": False,
                "reason": f"audio_truncated_for_text:{duration_sec:.3f}s<{min_expected:.3f}s",
                "duration_sec": duration_sec,
                "rms": rms,
                "leading_silence_ms": leading_silence_ms,
            }
    return {
        "ok": True,
        "reason": None,
        "duration_sec": duration_sec,
        "rms": rms,
        "leading_silence_ms": leading_silence_ms,
    }


def _goertzel_power(frame: list[float], sample_rate: int, target_hz: float) -> float:
    n = len(frame)
    if n == 0:
        return 0.0
    omega = (2.0 * math.pi * target_hz) / float(sample_rate)
    coeff = 2.0 * math.cos(omega)
    s_prev = 0.0
    s_prev2 = 0.0
    for x in frame:
        s = x + coeff * s_prev - s_prev2
        s_prev2 = s_prev
        s_prev = s
    power = s_prev2 * s_prev2 + s_prev * s_prev - coeff * s_prev * s_prev2
    return max(0.0, power) / float(n * n)


def extract_acoustic_fingerprint(
    pcm_bytes: bytes,
    sample_rate: int = 24000,
    num_frames: int = 32,
) -> list[float]:
    """Compute a normalized multi-segment energy, ZCR, and spectral-band fingerprint."""
    samples = pcm16_to_floats(pcm_bytes)
    if not samples:
        return []
    bins = max(4, num_frames)
    step = max(1, len(samples) // bins)
    features: list[float] = []
    raw_rms: list[float] = []
    seg_meta: list[tuple[float, float, float, float]] = []
    # Capture envelope shape, zero-crossing rate, and 3-band spectral energy distribution.
    for i in range(bins):
        start = i * step
        end = len(samples) if i == bins - 1 else min(len(samples), (i + 1) * step)
        seg = samples[start:end]
        if not seg:
            raw_rms.append(0.0)
            seg_meta.append((0.0, 0.0, 0.0, 0.0))
            continue
        rms = _frame_rms(seg)
        raw_rms.append(math.log1p(rms * 50.0))
        zcr = sum(1 for j in range(1, len(seg)) if (seg[j - 1] >= 0) != (seg[j] >= 0)) / max(1, len(seg) - 1)
        sub = seg[: min(len(seg), 512)]
        p_low = math.sqrt(_goertzel_power(sub, sample_rate, 300.0))
        p_mid = math.sqrt(_goertzel_power(sub, sample_rate, 1200.0))
        p_high = math.sqrt(_goertzel_power(sub, sample_rate, 3600.0))
        band_sum = p_low + p_mid + p_high + 1e-8
        seg_meta.append((zcr * 2.5, p_low / band_sum, p_mid / band_sum, p_high / band_sum))
    mean_rms = sum(raw_rms) / max(1, len(raw_rms))
    for log_r, (zcr_scaled, b_low, b_mid, b_high) in zip(raw_rms, seg_meta):
        # Mean-center frame energy so global loudness does not mask spectral/ZCR mismatches.
        features.extend([(log_r - mean_rms) * 2.0, zcr_scaled, b_low, b_mid, b_high])
    duration_sec = len(samples) / float(sample_rate)
    features.append(math.log1p(duration_sec) * 0.5)
    norm = math.sqrt(sum(v * v for v in features))
    if norm <= 1e-12:
        return [0.0 for _ in features]
    return [v / norm for v in features]


def cosine_similarity(vec_a: list[float], vec_b: list[float]) -> float:
    """Cosine similarity between two equal-length vectors."""
    if not vec_a or not vec_b or len(vec_a) != len(vec_b):
        return 0.0
    dot = sum(a * b for a, b in zip(vec_a, vec_b))
    na = math.sqrt(sum(a * a for a in vec_a))
    nb = math.sqrt(sum(b * b for b in vec_b))
    if na <= 1e-12 or nb <= 1e-12:
        return 0.0
    return max(-1.0, min(1.0, dot / (na * nb)))


def _levenshtein(seq_a: list[str], seq_b: list[str]) -> int:
    if not seq_a:
        return len(seq_b)
    if not seq_b:
        return len(seq_a)
    prev = list(range(len(seq_b) + 1))
    for i, item_a in enumerate(seq_a, start=1):
        curr = [i]
        for j, item_b in enumerate(seq_b, start=1):
            cost = 0 if item_a == item_b else 1
            curr.append(min(curr[-1] + 1, prev[j] + 1, prev[j - 1] + cost))
        prev = curr
    return prev[-1]


def _normalize_text(text: str) -> str:
    cleaned = re.sub(r"[^\w\u4e00-\u9fff]+", " ", text.lower())
    return re.sub(r"\s+", " ", cleaned).strip()


def _tokenize_words(text: str) -> list[str]:
    norm = _normalize_text(text)
    if not norm:
        return []
    tokens: list[str] = []
    for part in norm.split(" "):
        # Split CJK characters individually while keeping ASCII/alphanumeric words intact.
        buf = ""
        for ch in part:
            if "\u4e00" <= ch <= "\u9fff":
                if buf:
                    tokens.append(buf)
                    buf = ""
                tokens.append(ch)
            else:
                buf += ch
        if buf:
            tokens.append(buf)
    return tokens


def compute_wer(ref: str, hyp: str) -> float:
    """Compute Word Error Rate supporting both English words and CJK characters."""
    ref_tokens = _tokenize_words(ref)
    hyp_tokens = _tokenize_words(hyp)
    if not ref_tokens:
        return 0.0 if not hyp_tokens else 1.0
    return _levenshtein(ref_tokens, hyp_tokens) / float(len(ref_tokens))


def compute_cer(ref: str, hyp: str) -> float:
    """Compute Character Error Rate ignoring whitespace and punctuation."""
    ref_chars = list(re.sub(r"\s+", "", _normalize_text(ref)))
    hyp_chars = list(re.sub(r"\s+", "", _normalize_text(hyp)))
    if not ref_chars:
        return 0.0 if not hyp_chars else 1.0
    return _levenshtein(ref_chars, hyp_chars) / float(len(ref_chars))


class ASRJudge(Protocol):
    """Protocol for independent ASR back-transcription used by the WER guardrail."""

    name: str

    def transcribe(self, pcm_bytes: bytes, sample_rate: int, language: str) -> str | None:
        ...


class NullASRJudge:
    """No-op ASR judge when offline/fast mode skips ASR back-transcription."""

    name = "disabled"

    def transcribe(self, pcm_bytes: bytes, sample_rate: int, language: str) -> str | None:
        return None


class CallableASRJudge:
    """Deterministic callable wrapper for unit tests and custom server judges."""

    def __init__(self, fn: Callable[[bytes, int, str], str], name: str = "callable"):
        self._fn = fn
        self.name = name

    def transcribe(self, pcm_bytes: bytes, sample_rate: int, language: str) -> str | None:
        return self._fn(pcm_bytes, sample_rate, language)


class LocalASRJudge:
    """Lazy-loading local ASR judge supporting faster-whisper or transformers pipelines."""

    def __init__(self, model_path: str, backend: str = "auto", device: str = "cpu"):
        self.model_path = model_path
        self.backend = backend
        self.device = device
        self.name = f"local:{backend}:{model_path}"
        self._engine: Any = None
        self._engine_kind: str | None = None

    def _ensure_loaded(self) -> None:
        if self._engine is not None:
            return
        if self.backend in ("auto", "faster_whisper"):
            try:
                from faster_whisper import WhisperModel  # type: ignore

                compute_type = "int8" if self.device == "cpu" else "float16"
                self._engine = WhisperModel(self.model_path, device=self.device, compute_type=compute_type)
                self._engine_kind = "faster_whisper"
                return
            except ImportError:
                if self.backend == "faster_whisper":
                    raise
        from transformers import pipeline  # type: ignore

        self._engine = pipeline("automatic-speech-recognition", model=self.model_path, device=self.device)
        self._engine_kind = "transformers"

    def transcribe(self, pcm_bytes: bytes, sample_rate: int, language: str) -> str | None:
        import os
        import tempfile

        self._ensure_loaded()
        wav_bytes = encode_wav_pcm16(pcm_bytes, sample_rate=sample_rate)
        fd, tmp_path = tempfile.mkstemp(suffix=".wav")
        try:
            with os.fdopen(fd, "wb") as handle:
                handle.write(wav_bytes)
            if self._engine_kind == "faster_whisper":
                lang = "zh" if language.startswith("zh") else ("en" if language.startswith("en") else None)
                segments, _info = self._engine.transcribe(tmp_path, language=lang, beam_size=1)
                return " ".join(seg.text.strip() for seg in segments).strip()
            result = self._engine(tmp_path)
            if isinstance(result, dict):
                return str(result.get("text", "")).strip()
            return str(result).strip()
        finally:
            try:
                os.remove(tmp_path)
            except OSError:
                pass


class SpeakerJudge(Protocol):
    """Protocol for speaker-embedding / voice-consistency similarity verification."""

    name: str

    def similarity(self, cand_pcm: bytes, ref_pcm: bytes, sample_rate: int) -> float | None:
        ...


class NullSpeakerJudge:
    """No-op speaker judge when neural speaker verification is disabled."""

    name = "disabled"

    def similarity(self, cand_pcm: bytes, ref_pcm: bytes, sample_rate: int) -> float | None:
        return None


class CallableSpeakerJudge:
    """Deterministic callable wrapper for tests and custom speaker similarity judges."""

    def __init__(self, fn: Callable[[bytes, bytes, int], float], name: str = "callable"):
        self._fn = fn
        self.name = name

    def similarity(self, cand_pcm: bytes, ref_pcm: bytes, sample_rate: int) -> float | None:
        return float(self._fn(cand_pcm, ref_pcm, sample_rate))


class LocalSpeakerJudge:
    """Lazy-loading neural speaker embedding judge (ModelScope CAM++ or SpeechBrain ECAPA)."""

    def __init__(
        self,
        model_id: str = "iic/speech_campplus_sv_zh-cn_16k-common",
        backend: str = "auto",
        device: str = "cpu",
    ):
        self.model_id = model_id
        self.backend = backend
        self.device = device
        self.name = f"local:{backend}:{model_id}"
        self._engine: Any = None
        self._engine_kind: str | None = None

    def _ensure_loaded(self) -> None:
        if self._engine is not None:
            return
        if self.backend in ("auto", "modelscope"):
            try:
                from modelscope.pipelines import pipeline  # type: ignore

                self._engine = pipeline(task="speaker-verification", model=self.model_id, device=self.device)
                self._engine_kind = "modelscope"
                return
            except ImportError:
                if self.backend == "modelscope":
                    raise
        from speechbrain.inference.speaker import EncoderClassifier  # type: ignore

        self._engine = EncoderClassifier.from_hparams(source=self.model_id, run_opts={"device": self.device})
        self._engine_kind = "speechbrain"

    def similarity(self, cand_pcm: bytes, ref_pcm: bytes, sample_rate: int) -> float | None:
        import os
        import tempfile

        self._ensure_loaded()
        cand_wav = encode_wav_pcm16(cand_pcm, sample_rate=sample_rate)
        ref_wav = encode_wav_pcm16(ref_pcm, sample_rate=sample_rate)
        fd1, p1 = tempfile.mkstemp(suffix=".wav")
        fd2, p2 = tempfile.mkstemp(suffix=".wav")
        try:
            with os.fdopen(fd1, "wb") as h1:
                h1.write(cand_wav)
            with os.fdopen(fd2, "wb") as h2:
                h2.write(ref_wav)
            if self._engine_kind == "modelscope":
                out = self._engine([p1, p2])
                if isinstance(out, dict) and "score" in out:
                    return float(out["score"])
                return float(out[0])
            import torch  # type: ignore
            import torchaudio  # type: ignore

            w1, _ = torchaudio.load(p1)
            w2, _ = torchaudio.load(p2)
            e1 = self._engine.encode_batch(w1).squeeze()
            e2 = self._engine.encode_batch(w2).squeeze()
            score = torch.nn.functional.cosine_similarity(e1.unsqueeze(0), e2.unsqueeze(0)).item()
            return float(score)
        finally:
            for p in (p1, p2):
                try:
                    os.remove(p)
                except OSError:
                    pass


def percentile(values: list[float], p: float) -> float:
    """Linear-interpolated percentile over [0, 100]; returns 0.0 for empty input."""
    if not values:
        return 0.0
    ordered = sorted(values)
    if len(ordered) == 1:
        return float(ordered[0])
    rank = (max(0.0, min(100.0, p)) / 100.0) * (len(ordered) - 1)
    low = int(math.floor(rank))
    high = int(math.ceil(rank))
    if low == high:
        return float(ordered[low])
    frac = rank - low
    return float(ordered[low] * (1.0 - frac) + ordered[high] * frac)


def inspect_wav_metadata(raw: bytes, default_sample_rate: int = 24000) -> tuple[bytes, int, int, str, float]:
    """Return PCM payload bytes and decoded format; reject malformed WAV boundaries."""
    if not raw.startswith(b"RIFF"):
        if len(raw) % 2:
            raise ValueError("unaligned_pcm16_bytes")
        return raw, default_sample_rate, 1, "PCM_16", len(raw) / (default_sample_rate * 2)
    if len(raw) < 12 or raw[8:12] != b"WAVE":
        raise ValueError("invalid_wave_header")
    pos, fmt, payload = 12, None, None
    while pos + 8 <= len(raw):
        kind, size = struct.unpack_from("<4sI", raw, pos)
        pos += 8
        if pos + size > len(raw):
            raise ValueError("truncated_wave_chunk")
        if kind == b"fmt ":
            if size < 16:
                raise ValueError("invalid_wave_fmt")
            tag, channels, rate, byte_rate, alignment, bits = struct.unpack_from("<HHIIHH", raw, pos)
            subtype = f"PCM_{bits}" if tag == 1 else ("FLOAT_32" if tag == 3 and bits == 32 else f"WAVE_{tag}_{bits}")
            if not rate or not channels or alignment != channels * bits // 8 or byte_rate != rate * alignment:
                raise ValueError("invalid_wave_format")
            fmt = (rate, channels, subtype, alignment)
        elif kind == b"data":
            payload = raw[pos:pos + size]
        pos += size + (size & 1)
    if fmt is None or payload is None or len(payload) % fmt[3]:
        raise ValueError("missing_or_unaligned_wave_data")
    rate, channels, subtype, alignment = fmt
    return payload, rate, channels, subtype, len(payload) / (rate * alignment)


def compute_max_playback_underrun_s(chunk_durations_s: list[float], inter_chunk_s: list[float]) -> float | None:
    if len(chunk_durations_s) <= 1:
        return None
    if len(inter_chunk_s) != len(chunk_durations_s) - 1:
        raise ValueError("chunk_interval_count_mismatch")
    buffer_s, maximum = chunk_durations_s[0], 0.0
    for gap, duration in zip(inter_chunk_s, chunk_durations_s[1:]):
        if gap > buffer_s:
            maximum = max(maximum, gap - buffer_s)
            buffer_s = duration
        else:
            buffer_s = buffer_s - gap + duration
    return maximum


def compute_c50(underruns_s: list[float | None], threshold_ms: float = 50.0) -> tuple[float | None, int, int]:
    values = [u for u in underruns_s if u is not None]
    return (sum(u <= threshold_ms / 1000 for u in values) / len(values) if values else None, len(values), len(underruns_s) - len(values))


def compute_wer_counts(ref: str, hyp: str) -> dict[str, int]:
    a, b = _tokenize_words(ref), _tokenize_words(hyp)
    dp = [list(range(len(b) + 1))]
    for i, token in enumerate(a, 1):
        row = [i]
        for j, other in enumerate(b, 1):
            row.append(min(dp[i-1][j] + 1, row[j-1] + 1, dp[i-1][j-1] + (token != other)))
        dp.append(row)
    counts = dict(substitutions=0, deletions=0, insertions=0, hits=0)
    i, j = len(a), len(b)
    while i or j:
        if i and j and dp[i][j] == dp[i-1][j-1] + (a[i-1] != b[j-1]):
            counts["hits" if a[i-1] == b[j-1] else "substitutions"] += 1
            i, j = i-1, j-1
        elif i and dp[i][j] == dp[i-1][j] + 1:
            counts["deletions"] += 1
            i -= 1
        else:
            counts["insertions"] += 1
            j -= 1
    return counts


def compute_corpus_wer(counts_list: list[dict[str, int]]) -> float:
    errors = sum(c["substitutions"] + c["deletions"] + c["insertions"] for c in counts_list)
    words = sum(c["substitutions"] + c["deletions"] + c["hits"] for c in counts_list)
    return errors / words if words else (float("inf") if errors else 0.0)


def redact_asr_hypotheses(log_text: str, hypotheses: list[str]) -> str:
    for hypothesis in sorted(set(hypotheses), key=len, reverse=True):
        if hypothesis:
            log_text = log_text.replace(hypothesis, "[withheld ASR hypothesis]")
    return log_text


class OpenAIASRHttpJudge:
    """Independent frozen ASR server, loaded without ML client dependencies."""

    name = "http:Qwen/Qwen3-ASR-1.7B"

    def __init__(self, base_url: str, model: str = "Qwen/Qwen3-ASR-1.7B", concurrency: int = 32, warmup: int = 64):
        self.base_url = base_url.rstrip("/")
        self.model, self.concurrency, self.warmup = model, concurrency, warmup

    def transcribe(self, pcm_bytes: bytes, sample_rate: int, language: str) -> str:
        import json
        from urllib.request import Request, urlopen
        request = Request(self.base_url + "/v1/audio/transcriptions", data=encode_wav_pcm16(pcm_bytes, sample_rate), headers={"Content-Type": "audio/wav", "X-Language": language, "X-Model": self.model})
        with urlopen(request, timeout=180) as response:
            return str(json.load(response)["text"])

    def asr_warmup(self, pcm_bytes: bytes, sample_rate: int, language: str) -> None:
        from concurrent.futures import ThreadPoolExecutor
        with ThreadPoolExecutor(max_workers=self.concurrency) as pool:
            list(pool.map(lambda _: self.transcribe(pcm_bytes, sample_rate, language), range(self.warmup)))

    def transcribe_batch(self, audio: list[tuple[bytes, int, str]]) -> list[str]:
        from concurrent.futures import ThreadPoolExecutor
        if audio:
            self.asr_warmup(*audio[0])
        with ThreadPoolExecutor(max_workers=self.concurrency) as pool:
            return list(pool.map(lambda item: self.transcribe(*item), audio))
