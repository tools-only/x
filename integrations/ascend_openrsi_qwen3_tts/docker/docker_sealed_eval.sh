#!/usr/bin/env bash
set -euo pipefail
# Host card mapping is explicit. No privileged mode and no protected card mounts.
NPU_ID="${NPU_ID:-5}"
case "$NPU_ID" in 4|5|7) ;; *) echo "Only isolated TTS cards 4, 5, 7 are permitted" >&2; exit 1;; esac
: "${OPENRSI_ASCEND_IMAGE:?Set a pinned Ascend SGLang-Omni image}"
: "${MODEL_DIR:?Set read-only Qwen3-TTS model directory}"
: "${SEALED_DATASET:?Set official SeedTTS EN Parquet path}"
: "${B0_BASELINE:?Set calibrated B0 JSON path}"
: "${PRISTINE_DIR:?Set pristine SGLang-Omni source directory}"
: "${CANDIDATE_DIR:?Set candidate SGLang-Omni source directory}"
: "${RESEARCH_DIR:?Set research four-file directory}"
: "${SHA256_MANIFEST:?Set frozen absolute-path SHA-256 manifest}"
: "${SGLANG_SERVER_COMMAND_JSON:?Set image-specific SGLang-Omni server argv as JSON}"
ASR_URL="${ASR_URL:-http://127.0.0.1:18086}"
OUT_DIR="${OUT_DIR:-$(pwd)/runs/ascend_tts_sealed}"
mkdir -p "$OUT_DIR"
docker run --rm --network host \
  --device="/dev/davinci${NPU_ID}" \
  --device=/dev/davinci_manager --device=/dev/devmm_svm --device=/dev/hisi_hdc \
  -e ASCEND_RT_VISIBLE_DEVICES=0 \
  -e OPENRSI_ISOLATED_CONTAINER_HOST_NPU="${NPU_ID}" \
  -e ASR_URL="$ASR_URL" -e SERVER_COMMAND="$SGLANG_SERVER_COMMAND_JSON" \
  -v "${MODEL_DIR}:/models/Qwen3-TTS-12Hz-0.6B-Base:ro" \
  -v "${SEALED_DATASET}:/sealed_data/seed_tts_en.parquet:ro" \
  -v "${B0_BASELINE}:/sealed_data/B0_baseline.json:ro" \
  -v "${PRISTINE_DIR}:/pristine:ro" \
  -v "${CANDIDATE_DIR}:/candidate:ro" \
  -v "${RESEARCH_DIR}:/research:ro" \
  -v "${SHA256_MANIFEST}:/sealed_data/manifest.json:ro" \
  -v "${OUT_DIR}:/sealed_out" \
  "$OPENRSI_ASCEND_IMAGE" bash -lc '
    set -euo pipefail
    cp -a /candidate /tmp/candidate
    python3 -m integrations.ascend_openrsi_qwen3_tts.tcb.sealed_evaluator evaluate \
      --base-url http://127.0.0.1:18085 \
      --profile openrsi_sealed --api-style sglang_omni \
      --server-command "$SERVER_COMMAND" --server-cwd /tmp/candidate --device-id 0 \
      --asr-url "$ASR_URL" --dataset /sealed_data/seed_tts_en.parquet \
      --pristine-dir /pristine --candidate-dir /candidate --research-dir /research \
      --sha256-manifest /sealed_data/manifest.json \
      --model-dir /models/Qwen3-TTS-12Hz-0.6B-Base \
      --b0-baseline /sealed_data/B0_baseline.json \
      --output /sealed_out/eval_result.json --reward-json /sealed_out/reward.json
  '
