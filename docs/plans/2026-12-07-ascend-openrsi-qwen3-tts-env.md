# Meta-harness 变更记录：昇腾 910B3 OpenRSI `Qwen3-TTS 0.6B` 运行环境与 Sealed Evaluator 适配

日期：2026-12-07（Asia/Shanghai）。状态：离线底座实现与验证；910B3 实机基线标定与 Agent 接入待下一阶段执行。
按 [开发流程](../development-workflow.md) 维护。

## 问题与命题

- 真实失败/机会及材料：当前 `kernel_self_evolution_rsi` 仓库仅有抽象认知内核与文本/代码类评测适配，缺少在华为昇腾 910B3（CANN 9.1.0，线上 `0-3` 卡运行 `Qwen 3.8-27B`）上对齐 `OpenRSI-AI-Infra-Bench` 的生产级多阶段 TTS 服务基线（`Qwen3-TTS 0.6B` 双模式）、物理隔离安全壳与不可作弊的 Sealed Evaluator。
- 窄命题：在绝对不触碰系统 CANN/`vllm_ascend` 安装及 `0-3` 线上卡的前提下，基于 Python 3.10+ 标准库构建独立的双模式（Streaming + Non-Streaming）基线服务、进程组/卡位隔离安全壳与三层防作弊 Sealed Evaluator（含三阶段耗时与 NPU profiler 摘要及 `UnitOutcome` 兼容输出），可在零外部依赖的本地离线模拟测试中稳定完成 $B_0$ 3 轮标定、正例加速比结算，并 100% 拦截截断、静音、尾延迟超标与 ASR WER 退化四类作弊/退化候选。
- 减少的负担：用确定性自动化脚本替代手工启动压测、手工对比音频完整性与人工看延迟分位数，并为后续接入 `integrate_arc_frontier_features` 自进化 Agent 预先打通安全隔离边界与 `unit_outcome_compat` 数据契约。
- 适用条件、合理不使用条件与推翻条件：适用于 `Qwen3-TTS 0.6B` 双模式 HTTP/1.1 服务的离线回归验证与昇腾单卡隔离评测。不直接用于多机 MoE 或破坏 `0-3` 保护规则的共享卡跑法。若本地离线单测中出现流式分块时序塌缩、保护卡位绕过放行、或负例未能触发 `valid=false` 门禁，则命题被推翻。
- 范围及非目标：仅新增 `integrations/ascend_openrsi_qwen3_tts/`、`tests/test_ascend_openrsi_qwen3_tts.py` 与本变更记录；不修改 `packages/cognitive-harness/`、`demo/` 或其余 `integrations/`，本次不接线 TypeScript `DomainAdapter`，也不在无 910B3 硬件权限下宣称实机加速比或 Agent 自主进化收益。

## 设计与成本

- 选择与取舍：核心模块（HTTP/1.1 chunked 服务端与客户端、音频完整性与多频段声学指纹、WER/CER 评测、`npu-smi` 解析与进程组沙箱）全部采用 Python 标准库实现，只在 Ascend 推理路径与本地 ASR 裁判路径懒加载 `torch`、`torch_npu`、`qwen_tts`、`faster_whisper`/`transformers`，避免污染宿主机环境且保证离线开发单测零成本快速执行。
- 生命周期：Tier 0 3 样本冒烟门禁 → Non-Streaming & Streaming 并发批测 → 波形完整性、声学指纹相似度、可选 ASR WER 与 `TTFA_p99`/`ITL_p99`/`underrun_rate` 硬门禁判定 → `/profile` 三阶段剖析采集 → 输出 `EvalResult` 与 `unit_outcome_compat`。
- 首次获益路径：在 910B3 隔离卡（如卡 7）拉起 $B_0$ 服务并完成 3 轮 `calibrate-b0` 生成 `B0_baseline.json`，即可作为后续任何代码优化候选的客观裁判与诊断来源。
- 新增与移除：新增 `integrations/ascend_openrsi_qwen3_tts/` 独立领域包与测试；未修改任何既有核心框架或运行时提示/schema。
- 权限/版本/环境边界：`assert_isolated_devices` 默认拒绝未配置 `ASCEND_RT_VISIBLE_DEVICES` 或包含 `0,1,2,3` 保护卡的启动请求；`IsolatedServerProcess` 仅跟踪并终止自有 `pgid`。
- 放弃与恢复：`IsolatedServerProcess` 异常退出自动清理子进程并可选读取目标隔离卡 `npu-smi` 显存；`GitPatchSandbox` 支持隔离工作区 `git reset --hard`。

## 运行前实验协议

- 目标证据层级：本轮目标为 **功能正确**（本地离线单测全通过、Repo 边界检查通过）与 **部分全链路接线可达**（完整 HTTP/1.1 双模式客户端↔服务端↔评估器↔`unit_outcome_compat` 离线闭环）；**910B3 实机行为、自主采用、净收益** 保留为未验证。
- 主要变量与比较器：Mock `B0` 基线 vs Mock 加速候选 vs 4 类故意注入缺陷的负例候选。
- 模型/环境与预算：Windows 本地 Python pytest + Node boundary check（零 GPU/NPU 与零付费 LLM 调用）。
- 负例：保护卡 `0-3` 访问拦截、截断音频、全静音音频、注入 `120ms` 延迟击穿 P99/underrun、ASR 乱译触发 WER 门禁。

## 实现与验证

- 改动入口及实际行为：
  - 新增 `integrations/ascend_openrsi_qwen3_tts/`：`contracts.py`、`audio_metrics.py`（WAV/PCM16 编解码、完整性校验、去中心化声学指纹、中英 WER/CER、`ASRJudge` 与 `SpeakerJudge` 协议）、`npu_profiler.py`（`0-3` 保护卡位拦截、`npu-smi` 解析、`StageTimingTracker`）、`datasets/sample_prompts.py`、`baseline_b0/server.py`（HTTP/1.1 双模式服务端，含 `MockTTSBackend` 与懒加载 `AscendQwen3TTSBackend`）、`tcb/sandbox.py`（进程组与 Git 补丁隔离）、`tcb/sealed_evaluator.py`（Tier 0 + 双模式压测 + `evaluate_rps_ladder` 阶梯寻峰 + 质量/音色/SLO 硬门禁 + `calibrate-b0` / `evaluate` CLI + `unit_outcome_compat`）、`tcb/workspace_layout.py`（`pristine_b0`/`working_repo`/`research/` 4 文件契约）、`tcb/hygiene.py`（24h HBM 清零等待、旧产物滚动清理、瓶颈转移诊断）、`tcb/long_horizon_runner.py`（断点 `resume`、防早退 `ContinuationLedger`、Dev→Sealed 双级棘轮与失败哈希去重），以及 `docker/Dockerfile.ascend`、`docker/docker_sealed_eval.sh`。
  - 新增 `tests/test_ascend_openrsi_qwen3_tts.py`：覆盖单测、端到端标定/提速、5 类防作弊负例、阶梯 RPS + 音色门禁、三目录+4交付件布局、长周期防早退+Dev/Sealed 棘轮、断点续跑及 24h 卫生守卫（运行结果见下表）。
- 功能/相关回归检查：
  - 本次最终编辑后复跑 `python -m pytest tests/test_ascend_openrsi_qwen3_tts.py -v`、`node tools/check_core_boundaries.mjs`、`git diff --check`。

| 证据层级 | 状态 | Provider / environment | 产物及结论边界 |
| --- | --- | --- | --- |
| 功能正确 | 已验证（本地离线） | Windows Python 3.12 + pytest + Node | `tests/test_ascend_openrsi_qwen3_tts.py`（11/11 通过）与 `check_core_boundaries.mjs` 通过 |
| 全链路可达 | 已验证（本地 Mock 闭环） | 本地 Mock HTTP/1.1 双模式 + Git 临时仓 | 覆盖 `calibrate_b0`、阶梯 RPS、音色/WER/延迟/波形门禁、防早退、Dev→Sealed 棘轮与断点 `resume` |
| 自主采用 | 未验证 | 未接入 Agent（`7ebca74` 留待第二阶段） | 长周期编排器已就绪，待接入 `integrate_arc_frontier_features` Agent |
| 净收益 | 未验证 | 未在 910B3 实机运行 | 待服务器实机部署与 `B0` 标定后测量 |

## 交付决定

- 已支持和未支持的声明：已支持本地零外部依赖的 `Qwen3-TTS 0.6B` 双模式运行框架、设备隔离保护、三层 Sealed Evaluator（含阶梯 RPS 与 `SpeakerJudge` 接口）、以及对标 OpenRSI 的长周期迭代底座（三目录 `research/` 4 文件、`ContinuationLedger` 断点续跑、防早退、Dev→Sealed 双级棘轮与 24h 卫生守卫）的离线验证；尚未在真实 910B3 硬件上验证 `AscendQwen3TTSBackend` 启动、`B0` 实机方差标定及真实加速比收益。
- 决定与依据：保留当前离线适配底座与长周期对齐实现，进入 910B3 服务器 Stage A 实机冒烟与 `B0` 标定。
- 剩余验证与下一可证伪检查：在 910B3 隔离卡（如 `ASCEND_RT_VISIBLE_DEVICES=7`）运行 `baseline_b0.server --backend ascend` 与 `sealed_evaluator calibrate-b0 --runs 3 --rps-ladder 1,2,4,8`，核对 `0-3` 卡零干扰、实机 QPS 方差及三阶段 `torch_npu.profiler` 热点输出。
- 关联 backlog：暂未接线 `DomainAdapter`，待 910B3 实机 `B0` 标定通过后接入 `integrate_arc_frontier_features`。


## 2026-12-08 SGLang-Omni v8 alignment update

- **Observed problem:** the prior evaluator scored a geometric mean, selected a median calibration round, permitted disabled ASR, and the legacy Ascend mock/server split model time by a fixed 78/22 ratio. Those behaviors did not implement the frozen dual-mode SeedTTS protocol.
- **Claim:** the stdlib-only evaluator and its offline HTTP doubles enforce the v8 constants, three arithmetic-mean repetitions, dual-mode micro-WER, audio structure/format, protected-device scope, and candidate AST/source constraints before an eligible reward is written.
- **Burden removed:** operators can run deterministic offline protocol checks and use the SGLang-Omni `/v1/audio/speech` adapter with an independent Card 6 ASR service, without using the old shell as a scored inference engine.
- **Evaluation:** 46 targeted pytest cases, including negative cases for simulated streaming, ASR absence, source-scope violations, one-chunk output, wrong sample rate, WER, CV, protected cards, and lifecycle restart. Final repository boundary and diff checks are recorded below.
- **Limits:** offline Python mocks establish function and mock-chain reachability only. No 910B3, CANN 9.1, real SGLang-Omni server, SeedTTS parquet artifact, real ASR model, or performance run was available. Stage A hardware calibration and speedup are pending.

| Evidence layer | Status | Environment / artifact | Boundary |
| --- | --- | --- | --- |
| Functional correctness | Verified offline | Windows Python 3.12; `tests/test_ascend_openrsi_qwen3_tts.py` | Component and negative-case behavior only |
| Full-chain reachability | Verified with local mocks | stdlib HTTP TTS and ASR servers; lifecycle process test | Not a provider/model integration |
| Autonomous adoption | Unverified | No live optimization agent/provider run | No claim of spontaneous candidate discovery or use |
| Net benefit | Unverified | No Stage A run on 910B3 | No real acceleration claim; real-provider evaluation remains next |

**Decision:** keep the offline protocol implementation and mark all Ascend deployment/performance behavior pending Stage A. Run the evaluator in the pinned CANN 9.1 SGLang-Omni image against the official hashed Parquet with Card 6 ASR before treating any score as benchmark evidence.


### 2026-12-08 completion audit

- Added actual profile ingestion into evaluation results and persisted continuation profiles; next proposals receive measured stages/operators, category saturation, recent failure summaries, and unexplored areas without an extra operator prompt.
- Score records now enter the result only after successful teardown/POST_VERIFY. Whole failed repetitions retry with the same seed; the shared lifecycle ledger drives Card 5 -> Card 7 failover. Partial results and independent ASR failures cannot yield a reward.
- Closed empty-manifest and missing model/data/evaluator coverage gaps, checked frozen inputs before and after evaluation, and prevented legacy protected-device override flags from exposing host cards 0-3.
- Added offline tests for startup and midrun failover, CLI oracle source equality, streaming-only WER failure, profile flow, third HTTP-category rejection, manifest mutation, duration conservation, CPU contention ownership, and structured result roundtrips.
- README now includes Card 6 deployment, host calibration/dev/oracle/sealed commands, manifest paths, image-specific startup argv, and the one-card container limitation. Container standby requires a new launcher invocation on Card 7; no extra devices are silently mapped.
- Output lifecycle: evaluator metrics/profile -> runner continuation hint -> next proposal -> dev/sealed comparison -> retained commit or rollback. Research/ledger survive resume; per-repetition cache retires at teardown. No live agent use or benefit was observed in this offline audit.
- Final acceptance commands: `python -m pytest tests/test_ascend_openrsi_qwen3_tts.py -v`, `node tools/check_core_boundaries.mjs`, `git diff --check`. The terminal results for this execution are the evidence; the earlier 11-test prototype record above is historical and does not describe the current engine.
- Stage A remains mandatory: verify pinned Ascend fork startup, actual streamed payload framing, ASR model loading and WER, Linux hardware/CPU isolation and teardown, three-round CV <= 3%, and real weighted dual-mode speedup. No such hardware or provider claims are made here.
