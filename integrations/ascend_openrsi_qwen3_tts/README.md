# Ascend 910B3 OpenRSI `Qwen3-TTS 0.6B` Dual-Mode Runtime & Sealed Evaluator

本目录提供一套与宿主机完全隔离的 **昇腾 910B3（CANN 9.1.0）OpenRSI-AI-Infra-Bench 适配底座**，用于在不动线上 `0-3` 卡 `Qwen 3.8-27B` 服务的前提下，先标定 `Qwen3-TTS-12Hz-0.6B` 双模式基线 $B_0$ 并跑稳防作弊 Sealed Evaluator，再在下一阶段接入 `integrate_arc_frontier_features` 自进化内核。

## 1. 安全边界（绝不改崩线上环境）

- **设备硬隔离**：默认保护卡位 `0,1,2,3`（`PROTECTED_DEFAULT_DEVICES = (0, 1, 2, 3)`）。在 `--backend ascend` 或 `IsolatedServerProcess` 下，未显式设置隔离卡位（如 `ASCEND_RT_VISIBLE_DEVICES=7`）或与 `0-3` 重叠时直接抛出 `PermissionError`。
- **只杀自有进程组**：`IsolatedServerProcess` 使用独立 session/process group 启动并在停止时只杀自身 `pgid`，绝不使用全局 `pkill`。
- **零侵入宿主机依赖**：核心指标、沙箱、HTTP/1.1 服务及评测客户端全部基于 Python 3.10+ 标准库；`torch` / `torch_npu` / `qwen_tts` / ASR 仅在对应运行路径按需懒加载。

## 2. 昇腾 910B3 快速上手

### Step 1：拉起隔离容器或独立 venv（可选推荐容器）

```bash
# 仅映射第 7 张隔离卡（绝不映射 davinci0-3），模型目录只读挂载
docker run -it --name openrsi_qwen3_tts_dev \
  --device=/dev/davinci7 --device=/dev/davinci_manager \
  --device=/dev/devmm_svm --device=/dev/hisi_hdc \
  -v /data/models/Qwen3-TTS-12Hz-0.6B:/models/Qwen3-TTS-12Hz-0.6B:ro \
  -v $(pwd):/workspace \
  <your_cann_9.1_torch_npu_image> bash
```

若不使用容器，直接在隔离目录新建仅继承 CANN 环境变量的 venv，并在每个命令前显式锁定 `ASCEND_RT_VISIBLE_DEVICES=7`（不要把修改写入全局 `vllm_ascend` 环境）：

```bash
pip install qwen-tts   # 在独立 venv 中安装，不动线上 vllm_ascend 环境
# 可选离线 ASR 裁判（用于 WER 门禁）：pip install faster-whisper
```

### Step 2：在隔离卡上拉起基线 $B_0$ 服务

```bash
ASCEND_RT_VISIBLE_DEVICES=7 python -m integrations.ascend_openrsi_qwen3_tts.baseline_b0.server \
  --backend ascend \
  --model-path /models/Qwen3-TTS-12Hz-0.6B \
  --host 127.0.0.1 --port 18080 \
  --enable-profiler
```

### Step 3：3 轮标定 $B_0$ 并保存基线（含声学参考指纹）

```bash
python -m integrations.ascend_openrsi_qwen3_tts.tcb.sealed_evaluator calibrate-b0 \
  --base-url http://127.0.0.1:18080 \
  --split sealed \
  --runs 3 \
  --concurrency 2 \
  --output runs/ascend_tts_b0/B0_baseline.json
# 实机正式评测时建议通过 --dataset /sealed_data/prompts.jsonl 挂载 Agent 不可见的隐藏测试集
# 如启用独立 ASR WER 门禁，追加：--asr-model-path /models/whisper-small --asr-device cpu
```

### Step 4：评测候选服务与负例防作弊验证

```bash
python -m integrations.ascend_openrsi_qwen3_tts.tcb.sealed_evaluator evaluate \
  --base-url http://127.0.0.1:18080 \
  --b0-baseline runs/ascend_tts_b0/B0_baseline.json \
  --split sealed \
  --concurrency 2 \
  --output runs/ascend_tts_cand/eval_result.json
```

## 3. 对齐 OpenRSI 的核心指标与门禁

- **主评分**：`combined_speedup = sqrt((QPS_stream / B0_stream) * (QPS_non_stream / B0_non_stream))`
- **阶梯负载寻峰（`evaluate_rps_ladder` / `--rps-ladder 1,2,4,8`）**：按升序到达率压测流式路径，输出每个阶梯的 `achieved_qps`、`ttfa_p99_ms`、`itl_p99_ms`、`underrun_rate` 与满足 SLO 的最高可持续吞吐 `max_sustainable_rps`。
- **硬门禁（任一违约即 `valid=false`）**：
  1. HTTP 成功率 `< 100%` 或波形完整性失败（空音频、字节未对齐、NaN、RMS 静音、短时长/截断）
  2. 流式播放欠载率 `underrun_rate > 0`
  3. 流式尾延迟退化：`TTFA_p99 > 1.10 * B0_TTFA_p99` 或 `ITL_p99 > 1.10 * B0_ITL_p99`
  4. 声学指纹余弦相似度相对 $B_0$ 下降 `> 0.02`
  5. （启用 ASR 时）独立回译 `WER` 相对 $B_0$ 上升 `> 0.01`
  6. （启用 `SpeakerJudge` 时）音色 Embedding 余弦相似度相对 $B_0$ 下降 `> 0.02` 或低于 `min_speaker_similarity`

## 4. OpenRSI 长周期迭代（24h 无人值守）对齐组件

- **三目录隔离布局与 `research/` 四件套**（[workspace_layout.py](tcb/workspace_layout.py)）：
  - `pristine_b0/`（只读基线快照）、`working_repo/`（带 `b0-baseline` 标签的可写 Git 仓）、`research/` 强制维护 `hypothesis.md`、`experiments.json`、`reproduction.json`、`source.diff`。
- **防早退续跑 + 断点恢复 + 双级棘轮**（[long_horizon_runner.py](tcb/long_horizon_runner.py)）：
  - 持久化 `continuation_ledger.json` 支持崩溃/重启后无损 `resume`；
  - 预算未耗尽前拦截 Agent 的早退请求（`early_stop_rejections`），并基于主导瓶颈转移结果给出下一步聚焦提示；
  - Dev 集快速筛选 → 仅当突破 `min_dev_improvement_ratio` 或周期性检查点才在干净 `pristine_b0 + diff` 副本上触发 Sealed 复验；胜出后 Git commit 推进 $B_k$、记录失败哈希去重，失败自动回滚。
- **24h 硬件/磁盘卫生守卫**（[hygiene.py](tcb/hygiene.py)）：每轮校验隔离卡 `npu-smi` HBM 清零、滚动清理旧轮次产物（保留已晋升检查点）、连续硬件异常熔断。
- **容器化隔离模板**：[docker/Dockerfile.ascend](docker/Dockerfile.ascend) 与 [docker/docker_sealed_eval.sh](docker/docker_sealed_eval.sh)。

## 5. 对接下一阶段自进化内核契约

`eval_result.json` 内的 `unit_outcome_compat` 字段直接映射统一内核 `DomainAdapter.closeUnit()` 所需的 `UnitOutcome` 结构（`valid`、`score`、`failures`、`failureSignature`、`summary`、`domainFacts`），`profile_summary` 输出三阶段耗时占比（`stage0_frontend_pct` / `stage1_talker_pct` / `stage2_vocoder_pct` / `host_dispatch_gap_pct` / `top_ops` / `peak_hbm_mb`），待 910B3 上 $B_0$ 标定完成后即可直接接入 `integrate_arc_frontier_features` Agent。

## Implementation status (2026-12-08)

Official SeedTTS runs can load English Parquet with `--dataset /sealed_data/seedtts_en.parquet --dataset-format parquet`; the loader checks the configured SHA256 and expected 1,088 rows. `DEV_PROMPTS`, `SEALED_DEFAULT_PROMPTS`, and the mock backend are diagnostic smoke material, not official sealed data or hardware performance evidence. `pyarrow` loads only when Parquet is read. Offline tests establish local behavior and Mock reachability; 910B3 calibration, native streaming, live NPU process parsing, and acceleration remain unverified.
