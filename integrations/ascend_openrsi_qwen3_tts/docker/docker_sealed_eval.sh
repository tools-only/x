#!/usr/bin/env bash
set -euo pipefail

# Clean single-card Sealed Evaluator launcher for Ascend 910B3.
# Never maps protected NPU devices 0-3.

NPU_ID="${NPU_ID:-7}"
case "${NPU_ID}" in
  0|1|2|3)
    echo "Refusing protected NPU device ${NPU_ID}; use an isolated card (4-7)." >&2
    exit 1
    ;;
esac

IMAGE="${OPENRSI_ASCEND_IMAGE:-openrsi-ascend-qwen3-tts:latest}"
MODEL_DIR="${MODEL_DIR:-/data/models/Qwen3-TTS-12Hz-0.6B}"
SEALED_DATASET="${SEALED_DATASET:-/data/sealed/qwen3_tts_prompts.jsonl}"
B0_BASELINE="${B0_BASELINE:-$(pwd)/runs/ascend_tts_b0/B0_baseline.json}"
DIFF_PATH="${DIFF_PATH:-$(pwd)/runs/ascend_tts_run/research/source.diff}"
OUT_DIR="${OUT_DIR:-$(pwd)/runs/ascend_tts_sealed}"
ASR_DIR="${ASR_DIR:-}"

DOCKER_EXTRA_ARGS=()
if [[ -n "${ASR_DIR}" ]]; then
  DOCKER_EXTRA_ARGS+=( -v "${ASR_DIR}:/models/asr:ro" )
fi

mkdir -p "${OUT_DIR}"

docker run --rm \
  --cpus="${SEALED_CPUS:-8}" \
  --device="/dev/davinci${NPU_ID}" \
  --device=/dev/davinci_manager \
  --device=/dev/devmm_svm \
  --device=/dev/hisi_hdc \
  -e ASCEND_RT_VISIBLE_DEVICES=0 \
  -v "${MODEL_DIR}:/models/Qwen3-TTS-12Hz-0.6B:ro" \
  -v "${SEALED_DATASET}:/sealed_data/prompts.jsonl:ro" \
  -v "${B0_BASELINE}:/sealed_data/B0_baseline.json:ro" \
  -v "${DIFF_PATH}:/sealed_data/source.diff:ro" \
  -v "${OUT_DIR}:/sealed_out" \
  "${DOCKER_EXTRA_ARGS[@]}" \
  "${IMAGE}" bash -lc '
    set -euo pipefail
    cp -r /opt/rsi-source /tmp/sealed_repo
    cd /tmp/sealed_repo
    if [ -s /sealed_data/source.diff ]; then
      git init -q && git add -A && git -c user.name=openrsi -c user.email=openrsi@local commit -q -m "b0"
      git apply /sealed_data/source.diff
    fi
    PYTHONPATH=/tmp/sealed_repo python3 -m integrations.ascend_openrsi_qwen3_tts.baseline_b0.server \
      --backend ascend --model-path /models/Qwen3-TTS-12Hz-0.6B --host 127.0.0.1 --port 18080 --enable-profiler &
    SRV_PID=$!
    trap "kill -9 ${SRV_PID} 2>/dev/null || true" EXIT
    for i in $(seq 1 60); do
      if curl -fsS http://127.0.0.1:18080/health >/dev/null 2>&1; then break; fi
      sleep 1
    done
    PYTHONPATH=/tmp/sealed_repo python3 -m integrations.ascend_openrsi_qwen3_tts.tcb.sealed_evaluator evaluate \
      --base-url http://127.0.0.1:18080 \
      --b0-baseline /sealed_data/B0_baseline.json \
      --dataset /sealed_data/prompts.jsonl \
      --rps-ladder 1,2,4,8 \
      --output /sealed_out/eval_result.json
  '
