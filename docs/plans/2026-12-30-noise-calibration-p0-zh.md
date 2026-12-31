# P0 · 噪声标定（σ）：方法、数据可得性与交付物（2026-12-30）

上游文档：`2026-12-30-self-evolution-mechanism-positioning-zh.md`（本文是其 §5.1 P0 与 S1 的展开）。

**一句话**：判决器当前在零真实效应下仍放行 74.6%，根因之一是没有噪声基线可依。

> **2026-12-30 更正（已执行核查，推翻本文原定前提）**：本文原先声称这是一条「纯离线、不花预算」的路径，因为「原料已经在 `history.jsonl` 里」。**该前提不成立。**
> - 仓库内**没有 `runs/` 目录**；全部历史只有 `tmp/` 下 13 个 mock 审计运行、合计 **62 行**。
> - **0 行携带 `paired`** —— 我原先指认的 σ_eval 主来源（`baseline_before`/`baseline_after`）**一条数据都没有**。
> - 43 行有 `same_artifact_scores`，但 `evaluation_source` 是 **mock** evaluator，分数是脚本写死的，据此估出的 σ 没有意义。
>
> **因此 P0 必须跑真实 provider 的配对评测，属付费运行。** 本文第 2–3 节的方法仍然成立，但它们是**拿到真实数据之后**的分析方案，不是现在就能跑的脚本。
>
> **这笔运行的阻塞点见 §10，不要按本段推断**：我当时写的是「需先授权预算」，而 2026-12-31 的核实表明预算已授权、真正缺的是一台能跑 `frontier_eval` 的 Linux 机器。本段只保留「样本为零」这个仍然成立的事实。
>
> **连带后果**：B 线（P0 → P2 → S8-A → S9）整条待解。A 线与 CodeAct 底座迁移不受影响。

---

## 1. 先澄清一个我自己搞错过的地方：有两个 σ，用途不同

最初的说法是「从 paired 的 `before`/`after` 估 σ」。进一步推敲后，那个量**不是判决门需要的那个**。两者必须分开：

| | 定义 | 怎么测 | 服务于 |
|---|---|---|---|
| **σ_eval** | 对**同一个程序**重复评测的离散度 | paired 的 `baseline_before` vs `baseline_after`；`same_artifact_scores` | V4 代理模型保真度、单个 artifact 分数可信度、S7 provenance 判断 |
| **σ_unit** | 载体不变时，**单元之间**得分的离散度 | 无组件激活/试炼期间，连续 `iteration` 的 `score` 分布 | **判决门（P2 / `min_delta`）** |

关键区别：trial 窗口里的 3 个观测来自**三个不同单元、三份不同候选程序**，差异主要来自工作本身而非评测器抖动。所以 σ_unit ≫ σ_eval，而门面对的是 σ_unit。

> 这也解释了为何探针里的 74.6% 与 σ 无关：对任意连续同分布，P(3 次最大 > 1 次抽样) 恒为 3/4。σ 决定的不是**是否**有假阳性，而是 **`min_delta` 要设多大**才能把它压下去。

## 2. 数据可得性：字段齐备，但样本为零（已核实）

**字段层面齐备**（`algorithm.py:643-689`），**样本层面为空**。实测覆盖率：

| 项 | 实测 |
|---|---|
| `runs/` 目录 | **不存在** |
| `history.jsonl` 文件数 / 总行数 | 13 个（全在 `tmp/`）／ **62 行** |
| 携带 `paired` 的行 | **0** |
| 携带 `same_artifact_scores` 的行 | 43（但来自 mock evaluator） |
| `evaluation_source` 分布 | `frontier_evaluator` 43、缺失 17、`precheck_rejection` 1、`infra_fault` 1 |

所以下表描述的是**真实运行发生后**可用的字段，不是现有可分析的数据。

每条 `history.jsonl` 记录已包含：

| 字段 | 内容 | 用途 |
|---|---|---|
| `sha256` | artifact 哈希 | 识别「同一程序」 |
| `score` | 本次 `combined_score` | 两个 σ 都要 |
| `same_artifact_scores` | 同一 artifact 的历史分数列表 | **σ_eval 直接来源** |
| `artifact_confidence` | 已有的 per-artifact 置信度量 | 交叉校验 |
| `paired` | `{baseline_before, baseline_after, relative_score}` | **σ_eval 第二独立来源**（`algorithm.py:365-368` 对同一 `initial_copy` 评测两次） |
| `valid` / `evaluation_source` | `evaluator` / `precheck_rejection` / `infra_fault` | 过滤非权威行 |
| `duplicate_of` / `retested` | 重复与重测标记 | 过滤 |
| `iteration` / `no_progress_streak` | 序号与停滞计数 | σ_unit 的分段依据 |

另有 `algorithm.py:692-693` 已在 `no_progress_stop` 时计算 `spread = max - min`（按 artifact 分组、observations ≥ 2）。**σ_eval 的原料不但在采，甚至已经有一个一次性汇总**——只是没有被持久化成宿主标定量，也没有喂给任何判决。

**配置前置**：`algorithm.py:181` paired 默认 `False`，`pi_algorithm.py:2411` 默认 `True`。动手前先确认实际跑的是哪条路径，决定 `paired` 字段在历史里的覆盖率。

## 3. 方法

**3.1 σ_eval**
- 主来源：对每个 `sha256`，取 `same_artifact_scores` 中 ≥2 次观测，算组内标准差，再按 artifact 汇总（中位数 + 分位数，不要只给均值）。
- 第二来源：`d = baseline_before − baseline_after`，`σ_eval = sd(d)/√2`。
- **交叉校验**：两条路给出的量级应一致。不一致说明 `initial_copy` 的两次评测之间存在污染或漂移。
- **同时检查 `mean(d) ≈ 0`**。显著非零即存在系统性漂移（预热、缓存、机器负载），这本身是必须报告的发现，而非可忽略的残差。

**3.2 σ_unit（门真正需要的）**
- 取**载体未变动**的区间（无组件激活、无 trial 进行中），收集连续单元的 `score`。
- 报告：离散度、是否随分数水平变化（异方差）、是否随 `iteration` 漂移。
- **不要只给一个全局常数**——σ_unit 很可能依任务、依阶段而变。交付的是**过程与当前估计**，不是一个数字。

**3.3 直接估经验零分布（最省假设，推荐作为主路径）**
绕开分布假设，直接在历史上复现门的统计量：
- 在载体未变动区间，对每组连续 4 个单元计算 `max(s₁,s₂,s₃) − s₀`；
- 该量 > 0 的比例，应接近探针预测的 **74.6%**——**这一步同时是对探针的真实数据验证**；
- 求使该比例降到目标假阳性率（建议 ≤5%）的 `min_delta`，即为推荐默认值；
- 对 `pick` 改 median 的方案重做一遍，对比两者所需的 `min_delta` 与对真阳性的损失。

复用 `tmp/predicate_noise_probe.ts`，把合成分布换成历史经验分布即可。

## 4. 交付物

1. σ_eval 与 σ_unit 的估计（含分位数、异方差与漂移检查），按任务/配置分组。
2. **门统计量的经验零分布**，以及 74.6% 预测与真实数据的对照结论。
3. `min_delta` 的推荐默认值，以及 `max → median` 的收益/代价对比。
4. σ 的**持久化位置与刷新策略**（宿主侧，S1；Agent 只读，见定位文档 §6.3）。
5. 面板呈现形式（§6.6 第 2 条准入线：只报客观量，不排序不标注）。

## 5. 验收

- 两条 σ_eval 路径量级一致，或不一致的原因被定位。
- 经验零分布给出的假阳性率与探针预测在同一量级；若显著偏离，**以真实数据为准并修正探针假设**。
- 推荐的 `min_delta` 在历史数据上同时报告假阳性率与真阳性损失，不得只报前者。

## 6. 风险与注意

- **σ 不是常数**：依任务、依分数水平、依阶段。任何"全局 σ"的写法都要标注适用范围。
- **载体未变动区间可能很少**：若历史中几乎每单元都有组件变动，σ_unit 样本不足。此时退而用「变动但判决为 `inconclusive`」的区间，并标注该近似。
- **幸存者偏差**：`history.jsonl` 只含被提交评测的候选；precheck 拦下的不在内。σ_unit 因此是"已提交候选"的离散度，不是全部尝试的。
- **这不修 P1**：`target` 在有 anchor 时被忽略（`trial_controller.ts:307-313`）是独立缺陷，与 σ 无关，不要合并处理。
- **暴露 `min_delta` 到 schema ≠ 改默认值**：两件事都要做，缺一不可，否则 74.6% 不动。

## 7. 边界：本轮不做什么

- 不改任何生产代码（纯离线分析）。
- 不跑新评测、不花预算。
- 不动 `pick` 聚合方式——那是 P2，等本文结论出来再改。
- 不碰留出集：本分析只用选择集历史。若发现历史中混有留出评测，**停下来先定架构**（定位文档 §7 的不可逆时序 1）。

## 8. 与其他文档的关系

- 定位文档 §5.1 P0 / S1：本文是其执行方案。
- 定位文档 §7 B 线：P0 是 B 线首项，完成后才轮到 P2 → S8-A → S9。
- A 线（V5 组合边、`unconsumed_signals`、S3 租期等）**不依赖本文**，应并行推进。

## 9. 未核实项

- ~~实际运行用的是 `algorithm.py` 还是 `pi_algorithm.py` 的 paired 默认值~~ → **已核实（2026-12-31）：走 `pi_algorithm.py`，默认 `True`**。见下 §10。
- 现有 `runs/` 下 `history.jsonl` 的实际条数与 `same_artifact_scores` / `paired` 字段覆盖率，未统计。
- `combined_score` 是否对同一程序完全确定（若确定则 σ_eval ≈ 0，但不影响 σ_unit 与门的结论）。
- `artifact_confidence` 的既有定义与计算方式未读，可能与本文的 σ_eval 重复，应先对齐避免造第二套。

## 10. 执行前置（2026-12-31 核实）：预算已授权，真正的卡点是执行环境

**用户已授权**（2026-12-31）：20 轮迭代、不设 token 上限。对应 `--iterations 20 --max-model-calls 0`——`pi_algorithm.py:2411` 的 `call_limit if call_limit > 0 else math.inf` 使 0 即无上限；`--max-wall-seconds` 默认 0，不额外加墙钟限制。

**§9 第一项已解决，且方向有利**：`run_core_ablations.py:132` 固定 `algorithm.name=cognitive_pi`，走的是 `pi_algorithm.py:2417` 的 `paired_evaluation=bool(... , True)`——**默认开**。`algorithm.py:181` 那个 `False` 属旧 openevolve 路径，不在这条线上。所以真实运行会带 `baseline_before`/`baseline_after`，σ_eval 的第二条独立来源与交叉校验成立，这笔钱不会白花。

**应跑的臂是 A1 = `static_matched`**（`config/ablations/core_ablations.json`，"w/o Online Evolution"）：不进化，每个单元载体都未变动，天然就是 §3.2 要的 σ_unit 区间。7 任务 × 3 重复 × 20 轮 ≈ 420 单元 ≈ 100 组 4 连续单元，够估 §3.3 的经验零分布。

```
python tools/run_core_ablations.py --arms A1 --tasks <任务ID> --repeats 3 \
  --iterations 20 --max-model-calls 0 --frontier-root <frontier-engineering 路径> \
  --output runs/p0-sigma --execute --confirm-budget
```
（`--execute` 必须配 `--confirm-budget`，否则 `:403` 直接报错；默认是零 API 调用的 dry-run，可先用它核对 manifest。）

**但本机跑不了，这是比预算更硬的阻塞**（均经实测）：

| 前置 | 实测 |
|---|---|
| `frontier_eval` Python 包 | **未安装** |
| `--frontier-root` 默认 `/root/frontier-engineering` | **不存在**（且是 Linux 路径） |
| `bwrap`（`pi_launcher.py:807` 的沙箱） | **不存在** |
| 平台 | `win32` |

所以「B 线被预算阻塞」这个说法现在**不完整**：预算已授权，缺的是一台装有 frontier-engineering 与 `frontier_eval` 的 Linux 机器。**在环境落实之前不要再向用户索要预算授权**——那不是卡点。另仍缺 `--tasks` 的具体 ID（该参数必填，仓库内无任务清单，`frontier_eval` 未安装故也枚举不出）。
