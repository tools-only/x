# Meta-harness 变更记录：Slice 2 — CodeAct `harness_ctx` 实验台账、可续分支与纯文本上下文瘦身

日期：2026-12-21（Asia/Shanghai）。状态：实现（功能验证通过；真实 run 未验证）。
按 [开发流程](../development-workflow.md) 使用；本记录对应三切片路线图中的 Slice 2（依赖已完成的 Slice 1：`docs/plans/2026-12-21-p0-stability-timebox-incomplete-plateau.md`；后续 Slice 3 为强制 Plateau 切换协议与 ADAPT 冷却节流）。

## 问题与命题

- 真实失败/机会及材料（基于 `opt6`/`opt7` 实跑复盘与 `HEAD` 代码审阅）：
  1. **任务侧实验状态无法跨轮续接**：TASK 在本地跑的 benchmark、单实例对比、失败不变量与半成品草稿缺少持久化结构化台账；上下文折叠或触发 review 后全部蒸发，默认 `parentSelection="best"` 下 `sync_parent_to_workspace` 还会静默覆写 `init.py`，而 `.archive/last_draft_iter*` 备份不对 TASK 显式暴露。
  2. **纯文本上下文严重重复膨胀**：同一状态同时出现在 `systemPrompt`、`user prompt`（`Recent official ledger` 6 行 + `Previous official evaluation` 2400 字符大 JSON + 整段 `FRONTIER_*` 与 `codemode` 说明）、`.frontier_state.json` 与 `os.environ` 中；`host_pi.ts` 的 `before_agent_start` 还将无 `when` 的 memory 和 probation memory 每条最多 1800 字符全文内联。
  3. **持久 Python session 不适合承载动态同步状态**：Frontier Pi 默认 `enable_python_tool=False`、`enable_codemode=True` + `bash` 子进程；若把动态台账放进持久内核内存或直接塞进 `os.environ`，会遇到容量上限、子进程无法回传 Host、重启丢状态等问题。
- 窄命题：采用“**热指针（Prompt） + 磁盘单一真值（JSON/JSONL） + 极薄 CodeAct Python 模块（`harness_ctx.py`）**”分层，提供领域无关的本地实验台账追加/查询、工作分支 diff 与 `plateau_view()`，并将重复纯文本历史与长 memory 正文迁入按需代码读取面，则 TASK 可在跑本地基准的同一脚本末尾零额外回合沉淀实验结论、跨轮续接 `./work/` 分支，同时显著压缩常驻纯文本上下文。
- 减少的负担：消除重复粘贴环境变量说明与大段官方 JSON、消除跨轮重复试错已证伪方向、无需额外模型回合填写重型实验表单。
- 适用条件、合理不使用条件与推翻条件：适用 —— 所有配置 `exportToolsDir` / `experimentLedgerPath` / `branchesDir` 的 Pi 运行（默认覆盖 Frontier）。合理不使用 —— 未配置相关路径时不挂载或仅返回紧凑空态指针；单轮即可完成的小修改无需创建 `./work/` 分支。推翻条件 —— 若真实 run 中 `harness_ctx` 零使用且瘦身后的热提示导致关键官方错误或约束被模型漏读。
- 范围及非目标：新增 `packages/cognitive-harness/src/harness_ctx.py` 与 `packages/cognitive-harness/src/kernel/experiment_ledger.ts`，最小接线 `host_pi.ts`、`host_pi_compact_dossier.ts`、`pi_extension.ts`、`pi_algorithm.py` 与测试。不修改 `arc_action` / `submit_candidate` 协议，不强制启用持久 `python` tool，不实现 Slice 3 的强制 Plateau 切换或 ADAPT 冷却，不启动付费真实 provider 运行。

## 设计与成本

- 选择与取舍：
  - **CodeAct 读取面**：将纯 stdlib、领域无关的 `harness_ctx.py` 镜像到只读 `./.harness_tools/harness_ctx.py` 并前置到 `PYTHONPATH`，兼容 `bash`、`codemode` 与持久 `python`；环境变量仅传稳定路径指针与极小标量（`HARNESS_WORKSPACE` / `HARNESS_STATE_FILE` / `HARNESS_LEDGER_FILE` / `HARNESS_BRANCHES_DIR` / `HARNESS_BEST_FILE` / `HARNESS_ITERATION`）。
  - **真值隔离**：官方快照只读（`source="official"`），本地追加强制打标 `source="local_agent"`，任何情况不混淆官方判定。
  - **热卡片硬上限**：`before_agent_start` 注入的 `[Experiment State]` 严格 `<= 700` chars；空态仅 1 行指针。
  - **瘦身策略**：`user prompt` 将 `Recent official ledger` 缩为 3 行、`Previous official evaluation` 缩为 `<= 480` chars 紧凑摘要、去掉重复的长变量手册；Frontier 下 `compactMemoryInlineMaxChars=600`、`continuity`/`worldState` 同步收敛至 600 chars。
- 生命周期：Host 初始化时镜像 `harness_ctx.py` 并写入 `PYTHONPATH` 与 `HARNESS_*` 指针 → TASK 在脚本末尾调 `ctx.log_experiment(...)` 写入 `work/experiment_ledger.jsonl` 或在 `work/<branch>.py` 保留多步草稿 → 下一轮 `before_agent_start` 与 ADAPT dossier 读取投影（硬上限/按需省略空字段） → 新的官方回执继续写入 `HARNESS_STATE_FILE`。
- 首次获益路径：TASK 直接 `import harness_ctx as ctx` 读取状态或在本地 benchmark 脚本末尾调 `ctx.log_experiment(...)`，下一轮热卡即可见分支与已证伪方向。
- 新增与移除：新增 `harness_ctx.py`、`experiment_ledger.ts`、`HARNESS_*` 指针、硬上限 `[Experiment State]` 卡片、dossier 可选 `task_experiments` 字段；移除 `user prompt` 中的重复大 JSON、多余历史行与长环境变量说明，收紧内联 memory/state 上限。无新工具 schema、无新 worker、无新门禁。
- 权限/版本/环境边界：保留 `check_core_boundaries.mjs` 领域无关约束；`harness_ctx.py` 与 `__init__.py` 一样设只读 `0o444` 且不计入 Agent 创作的 L1 tool 数量；`PYTHONPATH` 合并而非覆盖既有值，继续屏蔽密钥类变量。
- 放弃与恢复：均为向后兼容增量，可按配置字段回退（不传 `experimentLedgerPath`/`branchesDir`/`compactMemoryInlineMaxChars` 即恢复旧行为）。

## 运行前实验协议

- 目标证据层级：功能正确（单元测试 + 核心边界检查 + 本地 Python 子进程 `import harness_ctx` 端到端读写）。全链路可达、自主采用与净收益待真实运行验证。
- 主要变量与比较器：验证 `harness_ctx.py` 单测、TS `experiment_ledger` / `host_pi` 集成单测、Frontier env/snapshot/prompt 瘦身单测及既有回归套件。
- 运行版本与预测：工作树 `layered_harness_gap_analysis`（基于 `fcfef53` + 已完成 Slice 1）。预测：`check_core_boundaries.mjs` 0 违规；新增与既有 Node/pytest 测试全绿；`compact_dual_track` strategy dossier 仍 `<= 6000` chars。
- 模型/provider/推理配置、任务和初态：本轮无付费真实 provider 调用。
- 独立样本与运行顺序：不适用（无真实 run 样本）。
- 总预算与停止规则：仅本地确定性测试，零付费调用。
- 主要指标与判定标准：指定 Node/pytest 套件 0 失败；`check_core_boundaries.mjs` 0 违规。
- 负例：调用方尝试传 `source="official"` 必须被覆盖为 `"local_agent"`；非法 `verdict` 归一化为 `"inconclusive"`；损坏的 JSONL 行不崩溃；无本地实验/分支时 dossier 省略 `task_experiments`；`harness_ctx.py` 不虚增 live L1 tool 计数。
- 遥测及材料：`.harness_tools/harness_ctx.py`、`work/experiment_ledger.jsonl`、`.frontier_state.json` 的 `workspace_branches`/`draft_backups`、热提示 `[Experiment State]`、dossier `task_experiments`。

## 实现与验证

- 改动入口及实际行为：
  - `packages/cognitive-harness/src/harness_ctx.py`（新）：纯 stdlib、领域无关 CodeAct 辅助模块，实现 `state()`、`official_ledger()`、`local_ledger()`、`ledger()`、`log_experiment()`（强制 `source="local_agent"`、规范化 `verdict`、自动计算 12 位文件 sha256 与相对路径）、`branches()`（扫描 `./work` + 相对 `HARNESS_BEST_FILE` 行差 + 关联最近实验 + 纳入只读 `draft_backups`）、`refuted_directions()`、`plateau_view()`、`help()`。
  - `packages/cognitive-harness/src/kernel/experiment_ledger.ts`（新）：领域无关 TS 投影器，导出 `summarizeExperimentLedger()` 与 `renderExperimentStateCard()`（硬上限 `<= 700` chars；空态仅 1 行指针；容忍损坏 JSONL 行）。
  - `packages/cognitive-harness/src/kernel/host_pi.ts`：
    - `PiWorkspacePolicy` 新增可选 `experimentLedgerPath`、`branchesDir`、`stateFilePath`、`compactMemoryInlineMaxChars`；
    - 启动时将 `exportToolsDir` 前置到 `PYTHONPATH` 并立即调用 `syncExportTools()` 镜像只读 `harness_ctx.py`（免受过期清理且不计入 live L1 tool 计数），同步 `HARNESS_WORKSPACE` / `HARNESS_STATE_FILE` / `HARNESS_LEDGER_FILE` / `HARNESS_BRANCHES_DIR`；
    - `before_agent_start` 注入紧凑 `[Experiment State]` 热卡片，按 `compactMemoryInlineMaxChars` 收紧内联 memory 正文及 `continuity`/`worldState` 渲染上限；
    - `buildDossier` 透传 `experimentLedger`。
  - `packages/cognitive-harness/src/kernel/host_pi_compact_dossier.ts`：`workspaceDelta` 排除 `__init__.py` 与 `harness_ctx.py`；双轨 dossier 在有本地实验/分支/已证伪方向时输出 `task_experiments`（空态省略）。
  - `integrations/frontier_engineering/pi_extension.ts`：`syncFrontierEnv` 支持 `FRONTIER_` / `HARNESS_` 前缀与 `PYTHONPATH` 安全合并（不覆盖既有值、仍屏蔽密钥）；`buildWorkspacePolicy` 接入 `work/experiment_ledger.jsonl`、`work/`、`state_file`、`compactMemoryInlineMaxChars: 600` 并更新 `runtimeEnvHint`。
  - `integrations/frontier_engineering/pi_algorithm.py`：
    - 初始化创建 `workspace/work`；新增 `_workspace_branch_and_draft_summary()`；
    - `_write_state_snapshot` 写入 `workspace_branches`、`draft_backups` 与条件字段 `last_overwritten_draft`；
    - `_build_runtime_env` 写入 `HARNESS_*` 指针并将 `.harness_tools` 前置到 `PYTHONPATH`；
    - `_prompt_text` 将 `Recent official ledger` 缩为 3 行、`Previous official evaluation` 缩为 `<= 480` chars 紧凑摘要、精简尾部说明并引导 `./work/<branch>.py` + `import harness_ctx as ctx`；若当轮发生草稿备份，附带 1 行 `Previous draft preserved at ...`。
  - 测试：新增 `tests/test_harness_ctx.py`；在 `tests/kernel_host_pi_codeact.test.ts` 与 `tests/test_frontier_pi_recovery.py` 增加镜像/计数/热卡上限/内存截断/`task_experiments`/`workspaceDelta`/env/snapshot/slim prompt/`PYTHONPATH` 子进程端到端测试。
- 功能/相关回归检查：
  - `node tools/check_core_boundaries.mjs` → **PASS**（`68 core files, 2 integrations (continual_learning_bench, frontier_engineering), 3 single-source artifacts verified.`）
  - `node --experimental-transform-types --test --test-concurrency=1 tests/kernel_host_pi_codeact.test.ts tests/kernel_unit_settlement.test.ts tests/domain_adapters.test.ts` → 初次 45/46（新测试正则越界匹配了后续 block）；改为直接校验 `renderExperimentStateCard` 返回值（`<= 700` chars 且被 `prompt` 包含）及 `workspaceDelta` 排除 `harness_ctx.py` 后，重跑 `tests/kernel_host_pi_codeact.test.ts` → **27/27 PASS**（合计 **46/46 PASS**，含 `kernel_unit_settlement` 4/4 与 `domain_adapters` 15/15）。
  - `$env:PYTHONPATH='src'; python -m pytest -q tests/test_harness_ctx.py tests/test_frontier_pi_recovery.py tests/test_frontier_pi_infra.py` → **PASS**（`61 passed, 2 skipped in 36.83s`；含真实 Python 子进程经 `PYTHONPATH` 导入 `harness_ctx` 写入并回读 `plateau_view()`）。
- 真实 run 对照：未验证（本轮未授权付费真实 provider 运行）。
- 机会漏斗与断点：Slice 2 建立 TASK 侧 CodeAct 实验台账与可续分支接口；真实模型自主调用率与瘦身收益待实跑观测。
- 语义与连续性：`official`（只读快照）与 `local_agent`（追加台账）严格隔离；草稿被父切换覆写时路径显式透出；已证伪方向在热卡与 `plateau_view()` 均去重可见。
- 成本与任务结果：不适用（本地确定性测试）。
- 协议偏离：无生产逻辑偏离；测试断言两次小修（正则边界、`omitEmpty` 省略空数组以及跳过对已只读 `__init__.py` 的重复写入）。

| 证据层级 | 状态 | Provider / environment | 产物及结论边界 |
| --- | --- | --- | --- |
| 功能正确 | 已验证 | 本地 Node v25.5.0（`--experimental-transform-types`）+ Python 3.12.7 / pytest 7.4.4 | `check_core_boundaries.mjs` PASS；Node 46/46 PASS；pytest 61 passed, 2 skipped, 0 failed（含子进程 `import harness_ctx` 读写）。仅证明局部功能与接线正确 |
| 全链路可达 | 未验证 | — | 需真实 Pi runner + Frontier 评估链路验证 `syncFrontierEnv` 与 `bash`/`codemode` 实际调用 |
| 自主采用 | 未验证 | — | 需真实 provider 普通运行观察模型是否主动使用 `harness_ctx` 与 `./work/` 分支 |
| 净收益 | 未验证 | — | 需配对真实 provider 运行比较上下文 token 成本、重复试错与分数走势 |

## 交付决定

- 已支持和未支持的声明：已支持“领域无关 `harness_ctx.py` 镜像与 `PYTHONPATH` 注入”“官方/本地真值严格隔离的实验台账”“`./work/` 分支与草稿备份投影”“硬上限 700 字符 `[Experiment State]` 热卡与 `user prompt`/内联 memory 瘦身”；不支持任何真实 run 自主采用、提分或成本收益声明。
- 决定与依据：保留 Slice 2 实现，作为 Slice 3（强制 Plateau 切换协议与 ADAPT 冷却节流）的直接数据与控制底座。
- 累积结论：确认 CodeAct 磁盘真值 + 极薄模块可在零核心边界违规的前提下承载实验台账、分支 diff 与上下文瘦身；仍未知真实模型在无强制引导下调用 `ctx.log_experiment(...)` 的频率，以及 `compactMemoryInlineMaxChars=600` 是否会截断有价值的长记忆。
- 剩余验证与下一可证伪检查：完成 Slice 3 后，在受控预算真实 Frontier run 中观测（1）`work/experiment_ledger.jsonl` 与 `./work/` 分支是否被主动使用，（2）上下文 input token 与重复提交率变化，（3）瘦身后是否出现关键约束漏读。
- 关联 backlog：直接承接 `docs/deferred-research-todos.md` D 项（跨压缩/跨轮认知连续性），不勾选真实 provider 质量验收项。
