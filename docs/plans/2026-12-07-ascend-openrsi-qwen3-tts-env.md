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

## 2026-12-08 OpenRSI sealed protocol completion follow-up

- Implemented offline in this follow-up: SeedTTS Parquet/JSONL loading boundary and deterministic dev subset, candidate inventory/scope/manifest helpers, additional isolation utilities, evaluator baseline comparison API, atomic result output and public exports.
- Verification is limited to offline tests and local CLI checks. These demonstrate local functional behavior and mock reachability only.
- Still unverified: official dataset SHA256 (protocol constant remains empty pending the authoritative artifact), real 910B3 calibration and native streaming, live `npu-smi` process format, device-container mapping, and real acceleration or net benefit.
- The legacy evaluator retains behavior outside completed focused surfaces. Do not treat this record as a claim that every OpenRSI gate or repeated sealed-run lifecycle is complete until separately reviewed.

## 2026-12-09 Multi-package overlay and CLI follow-up

- Opportunity and falsifiable claim: the existing single-package workspace and manual evaluator wiring could silently run installed code instead of the Agent's edits. A normalized multi-package snapshot, import-origin check, and `run-loop` entry point should make the edited source reachable without writing to the conda installation or touching devices 0–3. The removed burden is manual source copying and per-round Dev/Sealed launch wiring. A failed origin check, protected-path edit accepted, or failed rollback would refute local functional correctness.
- Design and boundary: `full_stack` allows `sglang_omni` including sampling, `sglang`, `qwen_tts`, and `custom_ops`; `strict_omni` remains the default validator. Existing source, AST, research, manifest, and owned-process checks remain. The agent gets the manifest path and previous ledger/profile context; its next edit enters the same runner and is ratcheted or rejected. The CLI is a configurable subprocess bridge, not an autonomous agent implementation. `run-loop` requires the model directory for full SHA-256 coverage; provide `--model-dir` alongside the four example commands. The server command must use the target isolated Python environment.
- Bounded evaluation: local Windows Python 3.12, no Ascend card or paid provider, 57 offline tests including six new groups and rollback/origin negative cases. `node tools/check_core_boundaries.mjs` and `git diff --check` passed. These establish local function and mock wiring only; the real 910B3 launch, active ASR, official dataset/calibration, agent adoption, and speedup remain unverified.
- Next check: on an authorized isolated 910B3 environment, verify the target Python imports from `working_repo`, complete hashed B0 calibration, then run the agent subprocess with explicit wall and round budgets and compare eligible Sealed outcomes with the frozen baseline. Retire this overlay if real import provenance or candidate protection fails; revise one transition at a time.
- Related deferred items: `docs/deferred-research-todos.md` B/C/D still calls for real evidence of research use, parent-child communication, and continuity across restarts. This CLI exposes a ledger and prompt file but does not resolve those items.

## 2026-12-09 Public feedback and bounded ratchet follow-up

- Opportunity and claim: the subprocess agent previously received no prior Dev/Sealed result, and a small measured gain could be promoted without checking the spread of the three sealed repetitions. Public aggregate feedback and a repetition-sensitive promotion check should make the next move responsive to measured failure while preserving the sealed asset boundary. The next real proposal consumes `public_feedback.json` through `agent_prompt.json`; subsequent evaluation replaces that feedback. The cost ledger and optional model-call/NPU budgets retire the loop at exhaustion.
- Implementation: the runner persists summarized Dev/Sealed metrics, stage profile, failure family, B0 coefficient of variation and measured call/elapsed costs. The prompt passes the last public summaries, and the model-call budget requires reported usage. In `full_stack`, small or noisy gains require exactly the frozen three seeds for both modes, full request coverage, per-repetition WER under the absolute limit, and both mean and median throughput above B0. The evaluator's aggregate `valid` remains authoritative for its other gates. Individual repetition records do not contain a complete waveform/latency guard verdict, so this extra check must not be described as per-repetition proof of every hard gate.
- Bounded verification: Windows Python 3.12, 61 OpenRSI offline tests passed, including budget, public-feedback redaction and small-gain negative cases. `node tools/check_core_boundaries.mjs` and `git diff --check` passed. This proves local function and scripted loop wiring only.
- Autonomous adoption and net benefit: unverified. No real provider, 910B3 device, official SeedTTS calibration or measured NPU improvement was run. Next check: compare matched-budget real agent loops with and without the microkernel after isolated B0 calibration, recording prompt consumption, actual edits, gate outcomes and total agent plus NPU cost. Deferred B/C/D continuity and communication questions remain open.

## 2026-12-09 Cognitive microkernel adapter and last-mile verification

- Opportunity and falsifiable claim: the multi-package overlay and bounded ratchet still needed a domain adapter so the shared cognitive microkernel could inspect and edit the OpenRSI workspace through the same scope and import controls. A real Node JSONL bridge should make `settle -> optional evolve -> propose` reachable, while an actual Git status check should reject a `workspace-edits` submission that produced no candidate diff. The claim is refuted if the bridge edits a protected path, silently runs an installed package, promotes the rejected round, or accepts an empty candidate.
- Implementation: copied the domain-neutral kernel from `integrate_arc_frontier_features` at source SHA `e70a70ae8734f3f4a37ef08ff0ca44fc75a1c2a6`; added `cognitive_runtime.ts` with OpenRSI path policy and native `repo_search`, `repo_read`, `repo_patch`, `repo_write`, and syntax-check actions; added `OpenRSICognitiveProposer` and `run-loop --proposer cognitive`. The proposer passes prior public feedback and profile data, settles the previous round once, bounds cumulative model calls, and records response receipts and usage. Submission now checks actual `git status`, not merely whether an edit action was attempted.
- Bounded verification: Windows Python 3.12, scripted OpenAI-compatible SSE provider, real Node `--serve`, and Python `LongHorizonRunner` completed two rounds. The first `sglang` edit was retained. In the second round, the protected `qwen3_asr` write action was refused; a subsequent allowed edit was submitted but did not improve the incumbent and was rolled back. A failing proposer attempt preserves the model call and token count, records the stop, and restores the incumbent. The full OpenRSI suite passed with 63 tests; 13 focused Node tests passed. Type checking with ES2023 and `allowImportingTsExtensions`, `node tools/check_core_boundaries.mjs`, and `git diff --check` passed. The separate `arc_thin_kernel` test group currently fails on `NativeRuntime.registryComponents` accessing undefined `host.self`, including with the pre-port shared file; no claim of complete Node regression coverage is made.
- Evidence boundary: functional correctness and local full-chain reachability are verified with a scripted provider. Autonomous adoption, official SeedTTS evaluation, 910B3 behavior, and net performance benefit remain unverified. The next authorized experiment is an isolated 910B3 B0 calibration followed by matched-budget runs with and without the cognitive proposer, recording actual edits, gate outcomes, model cost, NPU time, and retained speedup.

### Cognitive proposer startup

Settlement follow-up: the public feedback now carries a bounded, redacted copy of the evaluator's `unit_outcome_compat` into the Node adapter. A measured but unpromoted candidate remains evaluator-valid while `noProgress` records the ratchet decision; a candidate rejected before measurement receives an explicit invalid outcome. Per-round feedback also records the change in stage percentage points when both the incumbent and candidate have a profile. The server log parser currently recognizes only `stage0_ms`, `stage1_ms`, `stage2_ms`, `total_ms`, optional `top_ops`, and `peak_hbm_mb`; it cannot separately attest Code Predictor or Sampling time without instrumentation in the actual SGLang server. On 910B3, inspect the live log and add those measurements before claiming stage-specific benefits. The offline tests and scripted provider validate this wiring, not autonomous adoption or hardware speedup.

Incumbent ratchet follow-up: the small/noisy-gain three-seed check now requires both mean and median throughput to exceed the currently promoted candidate for each mode. The ledger saves the promoted per-mode QPS for resume; a legacy ledger with a promoted incumbent but no per-mode measurement cannot pass this special check until the measurement is recovered. Distinct internal rejection reasons separate missing repetitions, missing incumbent measurement, and per-mode regression; only the public failure family reaches the Agent. This is an offline correctness check, not evidence of statistically significant hardware improvement. The original B0 comparative quality and latency gates remain authoritative.

Profile state follow-up: `latest_profile` now tracks the promoted incumbent only. A rejected Dev or Sealed candidate's profile stays in that round's public feedback, including its delta against the incumbent when available; it no longer overwrites the ledger profile used to guide the next proposal. HTTP-category saturation still uses the current Dev candidate's measured NPU share when recording a failed attempt.

Per-seed promotion follow-up: the evaluator records each repetition's request, waveform, format, multichunk, WER, acoustic, and B0 relative guard failures separately. For small or noisy full-stack gains, promotion requires an explicit empty failure list on each of the frozen seeds; missing per-seed evidence in older serialized results fails this additional check. The aggregate evaluator decision and incumbent comparison remain required. This is offline guard wiring evidence, not a hardware variance or net-benefit claim.

After `init-workspace` and `verify-overlay`, run the cognitive loop with an OpenAI-compatible endpoint:

```bash
python -m integrations.ascend_openrsi_qwen3_tts.tcb.cli run-loop \
  --workspace-root /data/rsi_runs/qwen3_tts_06b_r1 \
  --b0-baseline /data/rsi_runs/qwen3_tts_06b_r1/B0_baseline.json \
  --scope-profile full_stack \
  --dataset /sealed_data/seedtts_en.parquet \
  --asr-url http://127.0.0.1:18086 \
  --sha256-manifest /sealed_data/sha256_manifest.json \
  --model-dir /sealed_models/qwen3_tts_06b \
  --server-command '["<your_sglang_omni_launch_argv>..."]' \
  --proposer cognitive \
  --model <model-id> \
  --api-base http://127.0.0.1:<provider-port> \
  --target-python $(which python) \
  --max-rounds 100 --max-wall-sec 86400 --max-model-calls 240
```

The endpoint must be configured through the normal provider credential mechanism. The server and target Python must use the isolated environment; the runtime injects `PYTHONDONTWRITEBYTECODE=1` and prepends the clean candidate overlay for each evaluation.
