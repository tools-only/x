# OpenRSI Qwen3-TTS Alignment Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Align the Ascend Qwen3-TTS evaluator with the specified OpenRSI dual-mode sealed protocol while preserving offline standard-library testing and protected 910B3 device isolation.

**Architecture:** Add a frozen protocol module and upgrade contracts/audio metrics first, then data loading, serving, and the sealed evaluation engine. Implement anti-cheat and hardware hygiene as independent modules, adapt the long-horizon runner last, and finish with documentation plus full offline verification. Keep heavyweight runtime dependencies lazy-loaded and preserve compatibility only where existing code/tests require it.

**Tech Stack:** Python 3.10+ standard library; pytest; optional lazy-loaded pyarrow, torch/torch_npu, qwen_tts, transformers; Node boundary checker.

**Spec:** User-provided OpenRSI-AI-Infra-Bench alignment design in the conversation (2026-12-08). No design document is created because user scope explicitly limits modified files.

## Global Constraints

- Only modify `integrations/ascend_openrsi_qwen3_tts/**`, `tests/test_ascend_openrsi_qwen3_tts.py`, and `docs/plans/2026-12-07-ascend-openrsi-qwen3-tts-env.md`.
- Do not modify `packages/cognitive-harness/`, `demo/`, or other `integrations/*/`.
- Core evaluation, metrics, anti-cheat, sandbox, and offline tests use Python 3.10+ standard library only; heavyweight libraries are lazy-loaded.
- Protect physical NPU devices `0-3`; local offline tests must require no NPU or external service.
- Report only functional correctness and offline Mock reachability; do not claim 910B3 calibration or real speedup.
- Keep official sealed data as SeedTTS English 1,088 rows; synthetic prompts are allowed only for explicit smoke tests.

## Review Focus

- Malformed/unsupported WAV and PCM responses must fail format checks, not be silently interpreted; pin this in WAV parsing tests.
- Missing, non-finite, or zero-denominator metric data must not accidentally produce eligible results; pin at the gate-comparison boundary.
- Partial ASR or sample coverage must not be treated as a complete corpus; pin missing-transcript and coverage failure cases.
- Invalid parquet metadata, duplicate/traversal sample IDs, or absent embedded audio must fail closed; pin dataset loader tests with a generated minimal fixture.
- Non-Linux platforms and unsupported NPU tooling must report monitoring as unsupported without false infrastructure failures; pin the injected monitor and Windows-compatible behavior.

---

## File Map

- Create `integrations/ascend_openrsi_qwen3_tts/protocol.py`: frozen protocol constants and official thresholds.
- Modify `integrations/ascend_openrsi_qwen3_tts/contracts.py`: protocol-aligned thresholds, prompt/request/mode metrics, comparisons and result serialization.
- Modify `integrations/ascend_openrsi_qwen3_tts/audio_metrics.py`: WAV metadata, continuity/C50, corpus WER and ASR judge adapters/redaction.
- Create `integrations/ascend_openrsi_qwen3_tts/datasets/seed_tts.py`; modify `datasets/sample_prompts.py`: verified SeedTTS loading, deterministic dev subset, prompt aliases.
- Modify `baseline_b0/server.py`: request passthrough, true-streaming enforcement, measured profiling, negative-test injection controls.
- Modify `tcb/sealed_evaluator.py`: API adapters, repetition protocol, baseline loading, gates, oracle/status/reward, CLI.
- Create `tcb/anti_cheat.py`: candidate inventory/scope, research artifacts, manifest verification.
- Modify `npu_profiler.py` and `tcb/hygiene.py`: CPU pinning/contention, process parsing, memory/process clearance, container-aware isolation.
- Modify `docker/docker_sealed_eval.sh`: safe single-card container mapping and sealed arguments.
- Modify `tcb/long_horizon_runner.py`: Dev/Sealed boundaries and fixed initial baseline promotion rules.
- Modify package exports, `README.md`, `tests/test_ascend_openrsi_qwen3_tts.py`, and the permitted environment plan record.

## Task 1: Freeze Protocol and Upgrade Contracts

**Files:**
- Create: `integrations/ascend_openrsi_qwen3_tts/protocol.py`
- Modify: `integrations/ascend_openrsi_qwen3_tts/contracts.py`
- Test: `tests/test_ascend_openrsi_qwen3_tts.py`

**Interfaces:**
- Produce protocol constants `OPENRSI_PROTOCOL_VERSION`, `REPETITIONS`, `REPETITION_SEEDS`, concurrency/warmup constants, dataset hash/row count, score weights, quality/continuity/format thresholds.
- Produce extended `EvalThresholds`, `PromptSample`, `RequestMeasurement`, `ModeMetrics`, `ContentionSummary`, `GateComparison`, `RepetitionRecord`, and `EvalResult` serialization contracts.
- Retain existing diagnostic contracts and `qps` read compatibility where needed by current callers.

- [ ] Add tests for protocol constants, prompt aliases/base64, measurement defaults/validation, mode metric JSON round trips, and new result statuses.
- [ ] Run `python -m pytest tests/test_ascend_openrsi_qwen3_tts.py -q` and confirm new tests fail before implementation.
- [ ] Implement protocol constants and contracts with finite/range invariants at external-data boundaries.
- [ ] Run the focused tests, then the existing suite; adapt existing constructors only within allowed files.

## Task 2: Official Audio and ASR Metrics

**Files:**
- Modify: `integrations/ascend_openrsi_qwen3_tts/audio_metrics.py`
- Modify: `tests/test_ascend_openrsi_qwen3_tts.py`

**Interfaces:**
- Produce `inspect_wav_metadata(raw, default_sample_rate=24000)`, `compute_max_playback_underrun_s`, `compute_c50`, `compute_wer_counts`, and `compute_corpus_wer`.
- Produce `OpenAIASRHttpJudge` and `redact_asr_hypotheses`; preserve existing judge interfaces and lazy-load optional local ASR backends.

- [ ] Add tests for PCM WAV metadata, invalid RIFF chunks, odd-length raw PCM, C50 single/multichunk and boundary cases, and chunk-duration consistency inputs.
- [ ] Add micro-WER tests for substitutions/deletions/insertions/hits and unequal-length corpus aggregation.
- [ ] Add ASR redaction tests covering overlapping hypotheses and empty hypotheses; add HTTP judge request/warmup tests using a local fake HTTP server.
- [ ] Implement metrics and judge adapters; ensure HTTP/network errors are surfaced as judge/infrastructure failures rather than silently producing zero WER.
- [ ] Run the focused metric tests and complete evaluator test file.

## Task 3: SeedTTS and Prompt Loading

**Files:**
- Create: `integrations/ascend_openrsi_qwen3_tts/datasets/seed_tts.py`
- Modify: `integrations/ascend_openrsi_qwen3_tts/datasets/sample_prompts.py`
- Modify: `integrations/ascend_openrsi_qwen3_tts/datasets/__init__.py`
- Modify: `tests/test_ascend_openrsi_qwen3_tts.py`

**Interfaces:**
- Produce `load_seed_tts_en_parquet(parquet_path, *, verify_sha256=True, expected_sha256=...)` and deterministic `select_dev_subset(prompts, *, size=64, seed=42)`.
- JSONL loader accepts official field aliases and embedded reference audio without requiring pyarrow for JSONL.

- [ ] Add JSONL alias/embedded-audio tests and a generated parquet fixture test that skips only when pyarrow is unavailable.
- [ ] Test verified hash/row-count behavior, unique safe IDs, non-empty text/audio, and deterministic stratified subset selection.
- [ ] Implement lazy pyarrow loading and validation; keep synthetic constants explicitly marked as smoke/dev-only.
- [ ] Run dataset tests and verify importing the package does not import pyarrow.

## Task 4: Baseline Service Protocol and True Streaming

**Files:**
- Modify: `integrations/ascend_openrsi_qwen3_tts/baseline_b0/server.py`
- Modify: `tests/test_ascend_openrsi_qwen3_tts.py`

**Interfaces:**
- Request handlers accept seed, token limit, reference audio path/base64, and reference transcript.
- `AscendQwen3TTSBackend(..., allow_simulated_stream=False)` reports native/simulated streaming and rejects simulated streaming by default.
- Mock backend supports single-chunk, underrun, sample-rate, and short-audio injections.

- [ ] Add HTTP tests for cloning fields and seed/token passthrough using a recording fake backend.
- [ ] Add tests that default simulated-stream fallback raises and explicit diagnostic mode reports `streaming_mode=simulated`.
- [ ] Add Mock injection tests and assert stage percentages do not use fixed 0.78/0.22 splits.
- [ ] Implement narrowly scoped service/backend updates with lazy Ascend imports.
- [ ] Run all service and subprocess lifecycle tests without NPU dependencies.

## Task 5: Repetition Evaluator, Baseline Loading, and Official Gates

**Files:**
- Modify: `integrations/ascend_openrsi_qwen3_tts/tcb/sealed_evaluator.py`
- Modify: `integrations/ascend_openrsi_qwen3_tts/contracts.py` only if an uncovered serialization field is needed
- Modify: `tests/test_ascend_openrsi_qwen3_tts.py`

**Interfaces:**
- Produce `load_b0_baseline(path_or_env=None)`, `compare_against_b0(candidate_means, b0_baseline, thresholds, *, pristine_oracle=False)`, `evaluate_protocol`, and `calibrate_b0` with fixed repetition seeds and arithmetic-mean aggregation.
- Support `api_style=native|sglang_omni`, full coverage/audio format/multichunk/ASR/contention gates, strict dual improvement, weighted geometric reward, oracle reward 1.0, and CLI commands/options from the supplied design.

- [ ] Add gate unit tests for all 27 metrics, tolerance equality edges, strict dual-mode rejection, C50, streaming WER, audio format, multichunk ratio, missing ASR, and contention infrastructure status.
- [ ] Add aggregation tests with deliberately skewed repetitions proving arithmetic mean and fixed mode order (three non-streaming then three streaming).
- [ ] Add reward formula test `1.25 ** (2/3)` when non-streaming ratio is 1.0; test `R_s=1.5,R_n=0.95` remains ineligible with zero reward.
- [ ] Add WAV hash immutability, chunk timing consistency, simulated-health rejection, baseline env/file parsing, and oracle checks.
- [ ] Implement measurement adapters and repetition lifecycle; ensure all temporary files and service processes clean up on failure.
- [ ] Wire CLI dataset requirements and atomic reward JSON output; preserve explicitly requested legacy `--runs` behavior only as alias to repetitions.
- [ ] Run evaluator and full test file; record any behavior that requires real Linux/NPU validation as unverified.

## Task 6: Candidate Anti-Cheat Validation

**Files:**
- Create: `integrations/ascend_openrsi_qwen3_tts/tcb/anti_cheat.py`
- Modify: `tests/test_ascend_openrsi_qwen3_tts.py`

**Interfaces:**
- Produce `tree_inventory`, `validate_candidate_scope`, and `verify_sha256_manifest` with deterministic reports and fail-closed behavior.

- [ ] Add temporary-tree tests for pristine trees, allowed edits, protected edits, new symlinks, hidden/cache files, special/oversized files, forbidden strings after comment stripping, invalid Python, and all four research deliverables.
- [ ] Add manifest tests for changed/removed files and successful before/after verification.
- [ ] Implement inventory, scope checks, AST parsing, and research artifact validation using only the standard library.
- [ ] Run anti-cheat tests on Windows-compatible paths and symlink capability-gate only platform-specific symlink creation.

## Task 7: CPU/NPU Isolation and Hygiene

**Files:**
- Modify: `integrations/ascend_openrsi_qwen3_tts/npu_profiler.py`
- Modify: `integrations/ascend_openrsi_qwen3_tts/tcb/hygiene.py`
- Modify: `integrations/ascend_openrsi_qwen3_tts/docker/docker_sealed_eval.sh`
- Modify: `tests/test_ascend_openrsi_qwen3_tts.py`

**Interfaces:**
- Produce `select_non_smt_physical_cores`, injectable `CpuContentionMonitor`, `parse_npu_smi_processes`, and single-device-container-aware `assert_isolated_devices`.
- `wait_for_npu_memory_clear` requires both low memory and no target-card processes.

- [ ] Test CPU topology grouping, override parsing, unsupported platforms, injected `/proc/stat` readings, sampling errors, and peak foreign-core summary.
- [ ] Test target/non-target process parsing and memory-clear polling that stays blocked while target PID remains.
- [ ] Test container logical device 0 is allowed only for explicit host ID outside 0-3 and exactly one exposed node; host 2/unset/multiple nodes remain rejected.
- [ ] Implement monitors and hygiene without invoking `npu-smi` during offline unit tests (use injected readers).
- [ ] Update sealed Docker invocation to pass isolated host mapping, frozen ASR/data mounts, protocol and reward output; do not broaden device exposure.
- [ ] Run isolation/hygiene tests and inspect shell changes for safe quoting and protected-card exclusions.

## Task 8: Dev-to-Sealed Long-Horizon Integration

**Files:**
- Modify: `integrations/ascend_openrsi_qwen3_tts/tcb/long_horizon_runner.py`
- Modify: `tests/test_ascend_openrsi_qwen3_tts.py`

**Interfaces:**
- Dev evaluator remains a fast non-authoritative screen; sealed candidates are scope-validated and materialized from pristine B0 plus accumulated source diff.
- Promotion compares eligible sealed reward against fixed initial B0 score times configured minimum improvement ratio.

- [ ] Add tests that invalid scope skips sealed NPU evaluation, dev score never updates sealed best, and promotion uses fixed-baseline reward threshold.
- [ ] Add/update resume tests for sealed status/reward persistence and preserve anti-early-stop and rejected-diff deduplication.
- [ ] Implement runner integration through injected callbacks so existing offline tests remain deterministic.
- [ ] Run long-horizon tests and confirm legacy callback compatibility only where exercised.

## Task 9: Public Exports and Documentation

**Files:**
- Modify: `integrations/ascend_openrsi_qwen3_tts/__init__.py`
- Modify: `integrations/ascend_openrsi_qwen3_tts/tcb/__init__.py`
- Modify: `integrations/ascend_openrsi_qwen3_tts/README.md`
- Modify: `docs/plans/2026-12-07-ascend-openrsi-qwen3-tts-env.md`
- Modify: `tests/test_ascend_openrsi_qwen3_tts.py`

- [ ] Add import/export smoke tests for documented public symbols without importing optional heavyweight libraries.
- [ ] Update README CLI examples for official SeedTTS, Dev fast, SGLang-Omni, ASR judge, oracle, and synthetic smoke use; distinguish official metrics from diagnostics.
- [ ] Update the permitted plan record with actual implementation evidence and explicitly unverified hardware claims; do not claim real speedup.
- [ ] Run documentation command examples that can be validated offline with `--help` or synthetic mode.

## Task 10: Full Verification and Boundary Audit

**Files:**
- Test: `tests/test_ascend_openrsi_qwen3_tts.py`
- Verify only: all modified paths

- [ ] Run `python -m pytest tests/test_ascend_openrsi_qwen3_tts.py -v`.
- [ ] Run `node tools/check_core_boundaries.mjs`.
- [ ] Run `git diff --check`.
- [ ] Review changed paths against the allowed-file list; revert no user changes and do not touch forbidden directories.
- [ ] Report offline results and state explicitly that 910B3 hardware calibration, NPU process parsing against the live driver, and real acceleration remain unverified.
