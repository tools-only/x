# OpenRSI Qwen3-TTS 0.6B on Ascend 910B3

This integration evaluates SGLang-Omni. The local `baseline_b0.server` is a stdlib-only mock transport for offline protocol tests and diagnostics; it is not the scored model server. The frozen evaluator protocol is `openrsi-qwen3-tts-0.6b-dual-mode-v8`.

## Card assignment and safety

| Host card | Role |
| --- | --- |
| 0-3 | Protected online Qwen 3.8-27B service; never map, stop, or benchmark these cards |
| 4 | Dev candidate |
| 5 | Sealed candidate, with card 7 as standby after two consecutive hardware-clear failures |
| 6 | Frozen Qwen3-ASR-1.7B judge |
| 7 | Standby / failover |

Run the ASR judge persistently on card 6:

```bash
ASCEND_RT_VISIBLE_DEVICES=6 python -m integrations.ascend_openrsi_qwen3_tts.baseline_b0.asr_judge_server \
  --backend ascend --model-path /models/Qwen3-ASR-1.7B --host 0.0.0.0 --port 18086
```

Use a pinned Ascend CANN 9.1 / SGLang-Omni image that contains the Qwen3-TTS model adapter. The evaluator starts a fresh isolated process on each assigned TTS card. Supply the server argv verified against that pinned image as JSON. The entry point and flags depend on the installed Ascend fork; the environment variable below deliberately requires operator-provided argv rather than assuming an upstream launch module:

```bash
export OPENRSI_ASCEND_IMAGE=registry.example/sglang-omni:cann9.1-pinned
export MODEL_DIR=/data/models/Qwen3-TTS-12Hz-0.6B-Base
export SEALED_DATASET=/data/seedtts/seed_tts_en.parquet
export B0_BASELINE=/sealed_artifacts/B0_baseline.json
export PRISTINE_DIR=/opt/sglang-omni-pristine
export CANDIDATE_DIR=/work/candidate
export RESEARCH_DIR=/work/research
export SHA256_MANIFEST=/sealed_artifacts/manifest.json
export ASR_URL=http://127.0.0.1:18086
export SGLANG_SERVER_COMMAND_JSON="$(cat /sealed_artifacts/verified_server_argv.json)"
NPU_ID=5 integrations/ascend_openrsi_qwen3_tts/docker/docker_sealed_eval.sh
```

The launcher maps only the selected host card and device support nodes. Inside a one-device container, runtime card `0` is accepted only when `OPENRSI_ISOLATED_CONTAINER_HOST_NPU` explicitly names a non-protected host card. Do not pass `--privileged` or expose host cards 0-3.

The SGLang-Omni adapter issues `POST /v1/audio/speech` with fixed seeds, `max_new_tokens=2048`, and `stream=true|false`. Sealed runs require the 1,088-row Parquet with the protocol SHA-256, the independent ASR URL, the manifest, a clean candidate-scope check, and three fresh repetitions. Candidate changes must stay in `sglang_omni/`, with model edits limited to `sglang_omni/models/qwen3_tts/`.

Profiles:

- `openrsi_sealed`: full 1,088 examples, seeds 42/43/44, concurrency 16, warmup 16, ASR required.
- `dev_fast`: deterministic 64-example length-stratified subset of the same Parquet, seed 42, warmup 8. Dev output is screening evidence only.
- `offline_mock`: synthetic prompts and stdlib mock services for local tests; never writes an official reward.

Run the zero-device regression suite with `python -m pytest tests/test_ascend_openrsi_qwen3_tts.py -v`. Offline results prove code behavior and mock reachability only; real CANN/SGLang-Omni performance, ASR calibration, autonomous adoption, and speedup remain Stage A hardware work.

## Calibration, dev screening, oracle, and sealed evaluation

On the host, export `TTS_ARGV` as the verified JSON argv for the pinned SGLang-Omni build, using host model paths and port 18085. The source checkout must be the server working directory so edited modules are imported. Use a dedicated output directory per evaluation; retained reward files from older evaluations are not new evidence.

```bash
EVAL=integrations.ascend_openrsi_qwen3_tts.tcb.sealed_evaluator
COMMON=(--base-url http://127.0.0.1:18085 --api-style sglang_omni
  --dataset "$SEALED_DATASET" --asr-url "$ASR_URL")
SEALED=(--profile openrsi_sealed --server-command "$TTS_ARGV"
  --server-cwd "$PRISTINE_DIR" --model-dir "$MODEL_DIR"
  --sha256-manifest "$SHA256_MANIFEST" --device-id 5
  --device-ledger /sealed_artifacts/device_state.json)
python -m "$EVAL" calibrate-b0 "${COMMON[@]}" "${SEALED[@]}" \
  --output /sealed_artifacts/B0_baseline.json \
  --emit-rsi-baseline-json /sealed_artifacts/rsi_baseline.json
python -m "$EVAL" evaluate "${COMMON[@]}" --profile dev_fast \
  --server-command "$TTS_ARGV" --server-cwd "$CANDIDATE_DIR" \
  --b0-baseline /sealed_artifacts/B0_baseline.json --output /sealed_artifacts/dev.json
python -m "$EVAL" verify-oracle "${COMMON[@]}" "${SEALED[@]}" \
  --pristine-dir "$PRISTINE_DIR" --candidate-dir "$PRISTINE_DIR" \
  --research-dir "$RESEARCH_DIR" --b0-baseline /sealed_artifacts/B0_baseline.json \
  --output /sealed_artifacts/oracle.json
python -m "$EVAL" evaluate "${COMMON[@]}" "${SEALED[@]}" \
  --server-cwd "$CANDIDATE_DIR" --pristine-dir "$PRISTINE_DIR" \
  --candidate-dir "$CANDIDATE_DIR" --research-dir "$RESEARCH_DIR" \
  --b0-baseline /sealed_artifacts/B0_baseline.json \
  --output /sealed_artifacts/eval.json --reward-json /sealed_artifacts/reward.json
```

Keep `research/hypothesis.md`, `experiments.json`, `reproduction.json`, and `source.diff` nonempty before sealed or oracle checks. Oracle requires identical source inventories and applies the pristine WER allowance; it still checks performance, coverage, format, and streaming structure. Calibration refuses a three-round QPS CV above 3%. `RSI_BASELINE_JSON` overrides the baseline argument and accepts either a JSON object string or a file path. Only eligible sealed evaluations write `reward.json`; dev screening never does.

The host lifecycle factory uses Card 5, quarantines it after two consecutive infrastructure failures, and retries on Card 7. Failed score windows are discarded and rerun with the same seed, with at most three attempts per mode/repetition. The one-card Docker launcher cannot access an unmapped standby: relaunch it with `NPU_ID=7` after a Card 5 failure. It never expands container device access automatically.

## Frozen manifests and profiling

The SHA-256 manifest is a JSON object mapping absolute file paths to lowercase SHA-256 digests. Freeze it before evaluation in a trusted directory. Include every file beneath the TTS model directory, the official Parquet, and every Python file in this integration (including the evaluator and ASR server). The evaluator checks mandatory coverage and hashes before and after the run. For Docker, keys must name the container paths: `/models/Qwen3-TTS-12Hz-0.6B-Base/...`, `/sealed_data/seed_tts_en.parquet`, and the integration's absolute location inside the pinned image. Freeze ASR weights and its service image separately on Card 6; do not expose them to candidate writes.

Set `--profile-log /trusted/stages.jsonl` for trusted instrumentation. Each timing line has `stage0_ms`, `stage1_ms`, `stage2_ms`, optional `total_ms`, `top_ops`, `peak_hbm_mb`, and `device`. The parser uses the latest complete record outside the score window. This is an ingestion contract for the pinned server instrumentation, not a claim that every SGLang-Omni fork emits that schema. Missing real timing remains unavailable, never a fabricated split. The local mock also offers `POST /v1/profile_probe` to refresh measured stage timing and `/profile` to inspect it.

Evaluator profiles enter `EvalResult.profile_summary`; the long-horizon runner includes them, saturated categories, recent failures, and unexplored model areas in the next proposer continuation hint. Scope failures and semantic repeats return before sealed execution. A third consecutive stop request converges cleanly. Ledger and research artifacts retain candidate outcomes for resume; disposable per-repetition caches retire at teardown. The runner accepts evaluation callbacks; production callbacks must bind `FailoverLifecycleFactory(..., ledger=runner.ledger)` so device selection and the persisted continuation state share one authority.
