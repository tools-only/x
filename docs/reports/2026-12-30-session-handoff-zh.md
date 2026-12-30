# 会话交接：cassette 确定性闸门与 B5 六维回执契约

2026-12-30 · 分支 `tesla-pure-meta` · 交接时 HEAD `c85a2cd`

唯一执行口径仍是[ICML 收敛主计划](../plans/2026-12-30-icml-master-plan-zh.md)。本文只记**本会话改了什么、还剩什么、以及接手前必须先处理的分支风险**。

---

## 0. 接手前先读这一节：分支处于不干净状态

### 0.1 有两个会话在同一分支上并发写，已经造成过一次事故

本会话的 cassette 实现（`eval_state.py` +304 行，已测通）曾被另一个会话的 `git stash` 整个卷走，工作树与 HEAD 双双无痕，24 个测试转红。已从 `stash@{0}` **外科式恢复**（只 checkout 属于本会话的文件，stash 条目完整保留）并提交。

**`stash@{0}` 现在只剩另一会话的在途工作，不要 drop。** 它含 `diagnostic_snapshot.ts`、`host_pi.ts`、`host_serve.ts`、`tests/kernel_diagnostic_snapshot.test.ts`——看形状是蓝图 L2（token 三件套进 TASK 提示、零值抑制与硬编码定性标签）。工作树里同名文件现已有未暂存改动，与 stash 内容大概率重叠，**pop 前先 diff**。

**建议：同一时刻只让一个会话写这个分支。** 本次代价是险些丢失一份已验证的工作。

### 0.2 B5 的内核半边被并进了一个名不符实的提交

`b14f3bd`（消息只写 "a checker reports, it does not intervene (J2a)"）里**同时包含** B5 的 `trial_controller.ts`（`isVerdict`）与 `kernel_runtime.ts`（转发四个新维度）。做代码考古时按消息找不到它。本会话的 `c85a2cd` 在提交体里记了这件事。

### 0.3 HEAD 本身不过 `tsc`，且有 14 个 TS 测试预存在失败

**与本会话的改动无关，已实测排除**：把本会话的两个 TS 文件回退到 HEAD 版本后重跑 `clbench_extension.test.ts`，仍是 19 passed / 9 failed，与带改动时逐字相同。

- `npx tsc -p tsconfig.harness.json` 报 5 处，含 `kernel_runtime.ts:303,354` 的 `success_predicate` 不在 `HostBindingMeta` 上（像是 J0 的收尾缺口）、`host_serve.ts:2862` 的 `request_control`、`policy_engine.ts:15` 的 `explicitOnEventsBackoffOff`。
- 9 个测试文件合计 176 tests / 162 pass / **14 fail**，分布在 `clbench_extension`、`kernel_host_pi_codeact`、`frontier_domain_policy` 等。
- `node tools/check_core_boundaries.mjs` 报 4 处 `best_score` 领域耦合——这是主计划 §4 第 1.8 条的已知项，不是新增。

**C1 退出闸门要求 `tsc` 与 `check:boundaries` 归零，当前两项都不满足，且欠账不在本会话名下。** 接手者应先把 HEAD 修绿，否则后续任何改动的回归信号都不可读。

---

## 1. 本会话已完成

### 1.1 `59e7e2a` cassette 录制/回放 + 确定性闸门

`StreamingBudgetProxy`（`integrations/frontier_engineering/eval_state.py`）新增录制/回放，回放时按**三分类**判请求：

- **相同** —— 规范化后逐字节一致
- **`volatile_only`** —— 归一化掉已声明的主机测量字段后一致。**不算分歧**，回放继续，差异记入 `volatile_differences.json`
- **`request_changed`** —— 真分歧，默认停机，写 `first_divergence.json`（含归一化后的 unified diff 与此前的 volatile 计数）

归一化只作用于回放侧比较，**不改任何生产者**。模式表 `_VOLATILE_PATTERNS` 是单一真值源。**刻意排除**的键：`model_calls_left`、`unit_tool_calls_left`、`consecutive_*`、`configured_max_wall_s`、`default_wall_s`、`timeout`——它们是机制后果，正是回放必须能看见的分歧，已有测试钉住这条排除。

`tests/test_frontier_determinism.py` 把闸门变成一条命令：用 `tests/test_frontier_cognitive_pi.py:202` 的 `run_algorithm`（真算法 + 真 `host_pi.ts` + `MockSSEServer` 确定性假模型，**无需任何 provider**）同配置跑两遍，离线逐请求比对。约 13 秒。

实测：8 条请求，5 条逐字节相同，3 条仅差两处 ISO 时间戳与 `wall_left_s=179 vs 180`，**真分歧 0 条**。

### 1.2 `c85a2cd` B5 六维正交回执契约

`{submitted, evaluated, valid, infra_error, duplicate, noisy}` 端到端贯通。详见主计划 §3.1。要点：内核侧管道早已存在，是 `_receipt_for` 没发字段；`evaluated` 必须显式（超时是真判决，异常不是）；消费侧用 `isVerdict` 同时管住窗口递减与 `invalidStreak`。`tests/kernel_receipt_contract.test.ts` 覆盖八类回执。

### 1.3 文档

主计划新增 §5.1（cassette 实测与**撤回**我此前"逐字节闸门结构上不可达"的错误断言）、§3.1（B5 设计记录）；B5 行结项；`score_direction` 拆为新待决项 **D-DIR**；**G-CLOCK 结为 (a)**（归一化即可，不给生产者加确定性模式）。

---

## 2. 还没做

### 2.1 确定性闸门的三个缺口

1. **Linux 未复跑。** `host_load` 在 Windows 上根本不出现（`pi_algorithm.py:331` 明写 `os.getloadavg` 缺失时为 None），所以 `host_load_array` 模式**敏感性未经检验**——逐个摘除模式的检查中，只有它摘掉后测试仍通过。须与本就待办的 Linux `bwrap` 核验同批复跑。
2. **这是单向闸门。** 炸了一定说明请求流变了；通过**不**证明模式表被充分行使。别把绿读成"模式表已验证"。
3. **截断位移未触发 ≠ 不存在。** `pi_algorithm.py:2070` 的 `[:1050]` 硬截在 `elapsed_s`（`:2056` 全精度）之后。真实长运行下可能触发。若触发，廉价处置是对齐生产者自身的不一致（`:1253`/`:1392` 已 `round(...,2)` 而 `:2056` 没有）。现在不做，无证据。

另：另一会话的 `host_pi.ts` 在途改动往 `[Unit Economics]` 加了 `unit_tokens=`/`cumulative_tokens=`/`adapt_token_share=`。它们落地后**须复跑确定性测试**——token 计数在假模型下应当确定，但没验过。

### 2.2 C1 收敛清单剩余项（主计划 §3）

| # | 项 | 备注 |
| :---: | --- | --- |
| B1 | 五环漏斗统一归因 | 待决项 G-ATTR 的倾向是五环漏斗；`5af57ed` 的消息提到 G-ATTR，**接手前先确认它做到哪一步** |
| B2 | 单审视通道 + `G-FOLD` 4.8× 折叠 | 未动 |
| B3 | 渲染顺序统一 + 反证保底 | `world_state.ts:322` 前缀硬截仍在 |
| B4 | 单一组件投影 | 未动 |
| B7 | `layer_source` 标注 + 测量显式声明率 | 未动；结果决定 G-LAYER |
| 2.6 | MWLE 使用资格 | **可能已由 `b68c3e4`(J2b) 完成**（消息："stop paying a layer for a gain it was never invoked to produce"），须确认 |
| 3.2 | `isVerifiedMemory` 严判 | **可能已由 `2a10562`(J4) 完成**，须确认 |
| — | `latestRoleOutputs.clear()` 跨单元清空观察 | 可能同属 J4 |

> 标"可能已完成"的三项都来自另一会话的提交消息，**本会话未核实**。按本仓库的证据纪律，确认前不得当作已完成。

### 2.3 待拍板（主计划 §10）

- **D-λ** —— Alg. 1 补 $\lambda>0$ 形态，还是降为 $\lambda=0$ 退化情形。**阻塞 C2 范围。**
- **G-LAYER** —— 自动赋层是否取消（待 B7 的测量）。
- **C2-OWN** —— 多编排所有权规则，倾向单调 `activated_seq` 替 `live().at(-1)`。
- **D-TASK** —— 是否为"分数突破"另选任务族。
- **D-DIR**（本会话新提）—— 分数极性。TS 有 `task_signals.ts:433-436` 的 `score_direction`（默认 `max`），**Python 完全没有**，`improved` 由 `eval_state.py:2722,2754` 的 `>` 写死。后果：**最小化类任务（如 JobShop makespan）的 MWLE 奖励符号是反的**。刻意未与 B5 捆绑——正交性与极性是两件事，捆了难评审难回滚。

---

## 3. 复核命令

```bash
# 本会话的工作（应全绿）
node --experimental-transform-types --test \
  tests/kernel_receipt_contract.test.ts tests/kernel_trial_controller.test.ts \
  tests/kernel_unit_settlement.test.ts tests/kernel_success_predicate_math.test.ts   # 36 passed
python -m pytest tests/test_frontier_cassette.py tests/test_frontier_determinism.py \
  tests/test_frontier_pi_recovery.py -q                                             # 65 passed

# HEAD 的预存在欠账（当前为红，不在本会话名下）
npx tsc -p tsconfig.harness.json          # 5 errors
node tools/check_core_boundaries.mjs      # 4 violations
node --experimental-transform-types --test tests/clbench_extension.test.ts  # 19/9
```

注意：裸 `pytest` 在本机会解析到崩溃的 Anaconda 安装，**一律用 `python -m pytest`**。

---

## 4. 证据层级声明

按[开发工作流](../development-workflow.md) §3。本文 ★ 为本会话源码亲自核实，◆ 为可执行核实（测试实跑、探针实测）。§2.2 标"可能已完成"的三项是转述另一会话的提交消息，**未核实，不构成任何层级的验收**。cassette 确定性闸门属"全链路可达"层且**仅限 Windows**；Linux 未跑。真实 provider 配对对照未进行。
