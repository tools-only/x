"""Default bilingual prompts and JSONL loader for OpenRSI Qwen3-TTS evaluation."""

from __future__ import annotations

import json
from pathlib import Path

from ..contracts import PromptSample

DEV_PROMPTS: list[PromptSample] = [
    PromptSample(id="dev_zh_01", language="zh", text="欢迎使用昇腾计算平台进行语音合成性能评测。"),
    PromptSample(id="dev_zh_02", language="zh", text="流式首包时延决定了实时语音交互的响应体验。"),
    PromptSample(id="dev_zh_03", language="zh", text="请核对今天的模型吞吐率、尾延迟与声学一致性指标。"),
    PromptSample(id="dev_zh_04", language="zh", text="算子融合与静态图捕获能够显著减少主机下发气泡。"),
    PromptSample(id="dev_zh_05", language="zh", text="当前语音服务运行在独立隔离的推理沙箱之中。"),
    PromptSample(id="dev_en_01", language="en", text="Streaming text to speech requires low first-packet latency and zero underruns."),
    PromptSample(id="dev_en_02", language="en", text="Measure throughput across both streaming and non-streaming serving paths."),
    PromptSample(id="dev_en_03", language="en", text="Fusing normalization and residual operations reduces memory bandwidth pressure."),
    PromptSample(id="dev_en_04", language="en", text="Independent sealed evaluators prevent reward hacking during automated optimization."),
    PromptSample(id="dev_en_05", language="en", text="Consistent acoustic output ensures speedups never trade away speech intelligibility."),
]

SEALED_DEFAULT_PROMPTS: list[PromptSample] = [
    PromptSample(id="sealed_zh_01", language="zh", text="在生产级推理系统里，首包响应速度与并发吞吐必须同时达标。"),
    PromptSample(id="sealed_zh_02", language="zh", text="语音合成流水线包含文本前端、自回归主干以及波形声码器三个主要阶段。"),
    PromptSample(id="sealed_zh_03", language="zh", text="如果为了追求高吞吐而截断音频，独立质检门禁会立刻拦截此次改动。"),
    PromptSample(id="sealed_zh_04", language="zh", text="请保持九十九分位流式音频间隔平稳，避免播放过程中出现卡顿与欠载。"),
    PromptSample(id="sealed_zh_05", language="zh", text="双模式压测会分别统计流式与非流式路径的每秒请求处理能力。"),
    PromptSample(id="sealed_zh_06", language="zh", text="每一次代码变更都将在干净的隔离工作区中重新打补丁并接受复验。"),
    PromptSample(id="sealed_zh_07", language="zh", text="通过结构化硬件剖析报告，优化器能够准确识别主机同步或算子碎片瓶颈。"),
    PromptSample(id="sealed_zh_08", language="zh", text="零点六亿参数的轻量级语音模型非常适合在单张加速卡上快速迭代优化。"),
    PromptSample(id="sealed_en_01", language="en", text="Production speech serving balances tight tail latency against high request throughput."),
    PromptSample(id="sealed_en_02", language="en", text="Decoupling autoregressive token generation from vocoder decoding enables smooth streaming."),
    PromptSample(id="sealed_en_03", language="en", text="Every candidate patch must pass strict audio integrity and intelligibility gates."),
    PromptSample(id="sealed_en_04", language="en", text="Repeated host synchronization inside the decode loop stalls accelerator utilization."),
    PromptSample(id="sealed_en_05", language="en", text="Geometric mean speedup across dual modes provides a single balanced objective."),
    PromptSample(id="sealed_en_06", language="en", text="Automated baseline calibration checks run-to-run variance before promoting candidates."),
    PromptSample(id="sealed_en_07", language="en", text="Isolated device assignment protects co-located services from experimental faults."),
    PromptSample(id="sealed_en_08", language="en", text="Reliable benchmarks verify both waveform continuity and semantic transcription accuracy."),
]


def load_prompts_jsonl(path: Path) -> list[PromptSample]:
    """Load prompts from a JSONL file where each line has {id, text, language}."""
    prompts: list[PromptSample] = []
    for idx, line in enumerate(path.read_text(encoding="utf-8").splitlines(), start=1):
        stripped = line.strip()
        if not stripped:
            continue
        row = json.loads(stripped)
        if "id" not in row and "sample_id" not in row:
            row["id"] = f"sample_{idx:04d}"
        if "text" not in row and "target_text" in row:
            row["text"] = row["target_text"]
        prompts.append(PromptSample.from_dict(row))
    return prompts
