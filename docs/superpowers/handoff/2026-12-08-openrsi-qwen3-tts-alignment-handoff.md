# OpenRSI Qwen3-TTS Alignment Handoff

- 日期：2026-12-08
- 项目：Ascend OpenRSI Qwen3-TTS 0.6B 评估与优化
- 当前分支：`tools-only/rsi-infra-2`
- 状态：部分实现，尚未完成最终验收

## 1. 背景

本项目用于将 Ascend Qwen3-TTS 0.6B 的评估与优化流程对齐 OpenRSI-AI-Infra-Bench 的双模式 sealed protocol。目标运行环境为 Ascend 910B3，但离线开发和单元测试必须能够在没有 NPU、模型权重、外部 ASR 服务和可选 Python 依赖的环境中运行。

当前实现已经覆盖部分协议契约、音频指标、ASR 适配器、服务边界和 RPS 相关能力，但整体仍处于增量开发阶段。代码中已经实现的功能不等于已经完成真实 910B3 校准或 sealed 评估验收；硬件相关结论必须以实际设备运行证据为准。

## 2. 总体目标

原始目标是完成以下能力：

1. 固化 OpenRSI Qwen3-TTS sealed protocol，包括版本、重复次数、固定种子、数据集规模、评分权重和质量门槛。
2. 支持 non-streaming 与 streaming 两种评估模式，并严格区分原生 streaming 和诊断用 simulated streaming。
3. 使用官方 SeedTTS English 数据集进行 sealed 评估，同时保留明确标记的 synthetic/dev smoke 测试数据。
4. 采集 TTFA、ITL、RTF、QPS、尾延迟、音频完整性、连续性、C50、WER/CER 和 speaker similarity 等指标。
5. 对候选实现执行基线比较、质量门控、奖励计算、反作弊检查和研究产物校验。
6. 在 Ascend 910B3 上保护物理设备 0–3，避免 CPU/NPU 争用和错误的设备暴露。
7. 将 Dev 快速筛选、Sealed 评估和长时运行优化流程连接起来，同时保持 sealed 基线固定。
8. 在离线环境完成标准库测试、边界检查、文档验证和修改范围审计。

## 3. 原始设计方案路径

主实施计划：

- `docs/superpowers/plans/2026-12-08-openrsi-qwen3-tts-alignment.md`

相关设计和环境记录：

- OpenRSI 对齐设计：由 2026-12-08 会话中的用户提供，实施计划注明该设计为权威规格来源。
- 环境计划记录：`docs/plans/2026-12-07-ascend-openrsi-qwen3-tts-env.md`
- Task brief 工作目录：`.superpowers/sdd/2026-12-08-openrsi-qwen3-tts-alignment/`
- 主测试文件：`tests/test_ascend_openrsi_qwen3_tts.py`
- 实现目录：`integrations/ascend_openrsi_qwen3_tts/`

原始计划的十个任务是：

1. 固化协议和扩展 contracts。
2. 实现官方音频和 ASR 指标。
3. 实现 SeedTTS 和 prompt 加载。
4. 完成 baseline service protocol 和 true streaming。
5. 完成 repetition evaluator、基线加载和官方 gates。
6. 完成 candidate anti-cheat validation。
7. 完成 CPU/NPU isolation 和 hygiene。
8. 完成 Dev-to-Sealed long-horizon integration。
9. 完成 public exports 和 documentation。
10. 完成全量验证和边界审计。

## 4. 当前已完成内容

### 4.1 Task 1：协议和 contracts（部分实现）

已添加或更新：

- `integrations/ascend_openrsi_qwen3_tts/protocol.py`
  - OpenRSI protocol version。
  - 固定重复次数和重复种子。
  - warmup、concurrency、数据集行数、评分权重等常量。
  - streaming/non-streaming 权重及部分质量阈值。
- `integrations/ascend_openrsi_qwen3_tts/contracts.py`
  - `PromptSample` 支持 reference audio base64。
  - 支持 `ref_audio_path`/`reference_audio_path` 和 `ref_text`/`reference_transcript` 别名。
  - `RequestMeasurement` 支持默认值和默认列表字段。
  - `EvalResult` 支持 `status` 字段序列化和反序列化。

已有针对协议常量、prompt 别名、measurement round trip 和 result status 的测试，曾获得 focused 测试通过。

仍需注意：

- `DATASET_SHA256` 目前仍为空占位值。
- 计划中提到的完整 `ContentionSummary`、`GateComparison`、`RepetitionRecord` 等契约尚未全部补齐。
- contracts 的外部数据有限性、范围和缺失字段校验仍需按原始设计复核。
- Task 1 尚未有正式 progress ledger 完成记录，也需要最终全量验证。

### 4.2 Task 2：音频和 ASR 指标（主要实现已完成，需最终复核）

已更新：

- `integrations/ascend_openrsi_qwen3_tts/audio_metrics.py`

已实现内容包括：

- 严格 WAV/RIFF 元数据检查。
- PCM 采样率、声道数、位深、数据块边界和奇数字节校验。
- 对 malformed WAV 不再静默当作 raw PCM。
- 播放 underrun 计算。
- C50 计算。
- WER 计数和 corpus-level WER 聚合。
- `OpenAIASRHttpJudge` HTTP 适配器。
- ASR hypothesis 脱敏，包括重叠文本区间合并。
- 保留已有 ASR judge 接口和可选依赖的 lazy loading。

已有测试覆盖 malformed audio、odd PCM、C50、corpus WER、ASR redaction 和 HTTP judge。focused 测试曾通过，整个 evaluator 测试文件在 Task 2 变更后曾通过。

仍需注意：

- HTTP multipart 实现需要复核实际 CRLF 字节格式。
- 需要补充计划中要求的 ASR partial coverage、缺失 transcript、非有限指标和零分母 gate 边界测试。
- Task 2 也尚未完成正式 ledger 记录和最终全量验证。

### 4.3 Task 4：服务协议和 streaming（已有较多实现，未正式收尾）

涉及：

- `integrations/ascend_openrsi_qwen3_tts/baseline_b0/server.py`
- `tests/test_ascend_openrsi_qwen3_tts.py`

已有内容包括：

- 请求层传递 seed、token limit、reference audio path/base64 和 reference transcript。
- Ascend backend 的 simulated streaming 开关和默认拒绝行为。
- diagnostic 模式下报告 `streaming_mode=simulated`。
- Mock backend 的 single-chunk、underrun、sample-rate 和 short-audio 注入能力。
- service/subprocess 生命周期和 HTTP 边界测试。
- stage timing 不再依赖固定的 0.78/0.22 分割的测试覆盖。

仍需注意：

- 需要确认 cloning 字段是否真正应用到支持的 Qwen voice-cloning API，而不只是经过 HTTP 边界传递。
- 需要完成所有 service 和 subprocess 测试的正式收尾记录。
- native streaming 的真实 Ascend/Qwen runtime 行为尚未在 910B3 上验证。

### 4.4 RPS 和诊断相关能力

当前代码中已经存在并经过部分测试的能力包括：

- stepped RPS ladder 结果结构。
- 最大可持续 RPS 相关结果字段。
- streaming/non-streaming 测量结构。
- profiler/stage summary 的部分输出。
- mock/diagnostic 路径，用于无 NPU 环境下验证协议 reachability。

这些能力不能被解释为真实硬件吞吐或加速结果。

## 5. 待完成内容

### 5.1 Task 3：SeedTTS 和 prompt loading（当前最优先）

计划文件：

- 新建 `integrations/ascend_openrsi_qwen3_tts/datasets/seed_tts.py`
- 更新 `datasets/sample_prompts.py`
- 更新 `datasets/__init__.py`

需要完成：

- JSONL 官方字段别名解析。
- JSONL 嵌入式 base64 audio 解析。
- lazy-loaded pyarrow Parquet loader。
- SHA256 校验。
- 行数校验，官方 sealed 数据应为 1,088 行。
- safe、唯一且不可路径穿越的 sample ID。
- 非空 text 和 audio 校验。
- 缺失或非法 parquet metadata fail closed。
- 确定性、按语言分层的 dev subset 选择。
- 确认导入 datasets 包不会提前导入 pyarrow。

当前测试文件中已经加入 JSONL alias/embedded audio 和 parquet hash/row-count 测试，但对应 loader 尚未完成验证。

### 5.2 Task 5：Repetition evaluator、baseline 和官方 gates

主要文件：

- `integrations/ascend_openrsi_qwen3_tts/tcb/sealed_evaluator.py`

需要完成：

- `load_b0_baseline`。
- `compare_against_b0`。
- `evaluate_protocol`。
- `calibrate_b0`。
- 固定 repetition seeds 和固定模式顺序。
- 三次重复的算术平均聚合。
- full coverage、audio format、multichunk、ASR、contention 等 gates。
- strict dual-mode improvement。
- weighted geometric reward。
- oracle reward 1.0。
- native 与 `sglang_omni` API style。
- baseline 文件和环境变量解析。
- atomic reward JSON 输出和 CLI 参数。
- 服务进程和临时文件失败清理。

这是从“协议实现”到“可被正式评分的 sealed evaluator”的关键任务。

### 5.3 Task 6：Anti-cheat validation

主要文件：

- 新建 `integrations/ascend_openrsi_qwen3_tts/tcb/anti_cheat.py`

需要完成：

- candidate tree inventory。
- 允许和禁止修改范围校验。
- 新 symlink、隐藏文件、缓存文件、特殊文件和超大文件检查。
- Python AST 解析和禁止字符串检查。
- 研究产物完整性检查。
- SHA256 manifest 校验。
- changed/removed file 的 fail-closed 行为。
- Windows 兼容路径测试和 symlink capability gate。

### 5.4 Task 7：CPU/NPU isolation 和 hygiene

主要文件：

- `integrations/ascend_openrsi_qwen3_tts/npu_profiler.py`
- `integrations/ascend_openrsi_qwen3_tts/tcb/hygiene.py`
- `integrations/ascend_openrsi_qwen3_tts/docker/docker_sealed_eval.sh`

需要完成：

- 非 SMT 物理 CPU core 选择。
- 可注入的 CPU contention monitor。
- `/proc/stat` 采样和错误状态。
- `npu-smi` 进程解析。
- 目标卡进程存在时禁止认为内存已清空。
- 容器 logical device 0 与 host physical device 的安全映射。
- 禁止 host device 0–3、未设置 device 和多节点暴露。
- sealed Docker 参数、固定 ASR/data mount、protocol/reward 输出。
- 离线单元测试不得实际调用 `npu-smi`。

真实 driver 行为仍需在受控 Linux/Ascend 环境验证。

### 5.5 Task 8：Dev-to-Sealed long-horizon integration

主要文件：

- `integrations/ascend_openrsi_qwen3_tts/tcb/long_horizon_runner.py`

需要完成：

- Dev evaluator 只作为快速、非权威筛选。
- Sealed candidate 必须从 pristine B0 加累计 source diff 物化。
- sealed 前执行 scope validation。
- Dev 分数不能更新 sealed best。
- promotion 使用固定初始 B0 reward 和配置的最小提升比。
- sealed status/reward 持久化和 resume。
- 保留 anti-early-stop 和 rejected-diff 去重逻辑。
- 通过注入 callback 保持离线测试确定性。

### 5.6 Task 9：Public exports 和文档

主要文件：

- `integrations/ascend_openrsi_qwen3_tts/__init__.py`
- `integrations/ascend_openrsi_qwen3_tts/tcb/__init__.py`
- `integrations/ascend_openrsi_qwen3_tts/README.md`
- `docs/plans/2026-12-07-ascend-openrsi-qwen3-tts-env.md`

需要完成：

- public symbol export smoke tests。
- 官方 SeedTTS、Dev fast、SGLang-Omni、ASR judge、oracle 和 synthetic smoke 的 CLI 示例。
- 清晰区分 official metrics、diagnostic metrics 和 synthetic 结果。
- 记录实际实现证据和未验证的硬件声明。
- 离线可执行的 `--help` 和 synthetic 示例验证。

### 5.7 Task 10：最终验证和边界审计

需要执行并读取完整结果：

```bash
python -m pytest tests/test_ascend_openrsi_qwen3_tts.py -v
node tools/check_core_boundaries.mjs
git diff --check
```

还需完成：

- 检查所有修改路径是否符合允许文件列表。
- 检查没有修改 `packages/cognitive-harness/`、`demo/` 或其他 integration。
- 复核 malformed input、缺失/非有限指标、partial ASR、非法 parquet metadata、路径穿越 ID、unsupported platform 等 review focus。
- 明确报告离线测试结果。
- 明确声明 910B3 校准、实时 NPU process parsing 和真实 acceleration 尚未验证，除非有设备证据。

## 6. 当前测试和验证状态

已知状态：

- 协议和 contracts focused 测试曾通过。
- 音频/ASR focused 测试曾通过。
- Task 2 变更后的 evaluator 测试文件曾通过。
- Task 3 新增的 loader 测试在 handoff 创建前尚未完成实现和验证。
- 尚未完成所有十个任务的完整 pytest、boundary checker、diff check 和 scope audit。
- 当前没有可据此宣称真实 910B3 性能、真实 NPU 加速或完成 sealed calibration 的证据。

测试原则：

- 离线测试不得依赖 NPU、外部 ASR、模型权重或 pyarrow；需要 pyarrow 的测试应 capability-gated。
- 可选 heavyweight dependencies 必须 lazy-load。
- 每个行为变更遵循先写失败测试、确认失败、最小实现、确认通过的 TDD 流程。

## 7. 允许修改范围和重要约束

原始计划规定的允许范围：

- `integrations/ascend_openrsi_qwen3_tts/**`
- `tests/test_ascend_openrsi_qwen3_tts.py`
- `docs/plans/2026-12-07-ascend-openrsi-qwen3-tts-env.md`

不得修改：

- `packages/cognitive-harness/`
- `demo/`
- 其他 `integrations/*/`

重要约束：

- 不得把 synthetic smoke 数据当成官方 sealed 数据。
- 不得把 simulated streaming 当成 native streaming。
- 不得在没有硬件证据时声称 910B3 校准、真实加速或真实吞吐提升。
- 不得为了让测试通过而吞掉 ASR、音频格式、设备隔离或数据完整性错误。
- 不得扩大 NPU device 暴露范围，物理设备 0–3 必须受到保护。

## 8. 建议接手顺序

1. 先实现并验证 Task 3 的 SeedTTS loader，解决当前测试中已经声明但尚不存在的接口。
2. 运行 Task 3 focused 测试，再运行整个 `tests/test_ascend_openrsi_qwen3_tts.py`。
3. 补齐 Task 1/2/4 的遗漏契约和边界测试，并建立可靠的任务完成记录。
4. 实现 Task 5 evaluator gates、baseline、repetition 和 reward，这是正式评分链路的核心。
5. 实现 Task 6 anti-cheat，再实现 Task 7 device isolation/hygiene。
6. 接入 Task 8 long-horizon runner，确保 Dev 与 Sealed 的状态不混淆。
7. 完成 Task 9 文档、exports 和环境记录。
8. 最后执行 Task 10 的全量测试、boundary checker、diff check 和 scope audit。

## 9. 交接结论

当前代码已经具备协议、音频指标、ASR、部分服务协议和诊断加载的基础，但仍不是完整的 OpenRSI sealed evaluator。下一位执行者应从 Task 3 开始，优先恢复测试驱动的 dataset loader 实现，然后按原始计划顺序完成 Task 5–10。任何最终完成声明都必须基于新鲜的全量测试和边界验证结果，并明确区分离线功能验证与真实 Ascend 910B3 硬件验证。
