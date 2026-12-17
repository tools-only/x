# Meta-harness 变更记录：Wave 2 使能型 L4/L5 原语与 ADAPT 协议同步

日期：2026-12-17（Asia/Shanghai）。状态：实现（mock 验证）。依据：[2026-12-17-frontier-native-codeact-and-enabling-l4l5.md](2026-12-17-frontier-native-codeact-and-enabling-l4l5.md) Wave 2 节；按 [development-workflow.md](../development-workflow.md) 填写。未授权任何付费 A/B。

## 问题与命题

- 真实失败/机会及材料：ADAPT 评审原先只有 `parentSelection` ∈ best|diverse|root 与周期/事件触发，面对平台期只能改写 prose 或增加 verifyBeforeSubmit 门禁诱导；submit_candidate 只能提交目标文件本身，工作区里未被评估的草稿在父代切换时被覆盖丢失；ADAPT 提示词仍在描述已不存在的 `in-process Python tool` / `publish_tool` / `open_findings` / `decision: changed`。
- 窄命题：让 ADAPT 能通过已接线控制原语（keep_draft/root/diverse、unitTurnBudget）与任意合法工作区草稿（submit_candidate path）做结构性的探索调整，并以只读 best 锚点 + 草稿备份保证祖先可对比，可减少“平台期改写文本/加门禁”的低效动作。
- 减少的负担：父代（求解器）不必在受限步幅门禁下工作；草稿不再因切换父代丢失；ADAPT 的改动可直接进入下一次迭代，无需额外管理轮。
- 适用条件、合理不使用条件与推翻条件：当 ADAPT 发出 `keep_draft` 且 `unitTurnBudget` 在 `[默认, 2*默认]` 内时生效；无平台期时默认 `on_events:[invalid,no_progress], minNoProgressStreak:2, noProgressCooldown:3, maxRounds:2` 不触发评审；若真实运行中 ADAPT 从未采用这些原语或采用后没有可观察的改善或成本上升，则命题被推翻。
- 范围及非目标：仅 Wave 2 的六个设计文件与测试（host_pi.ts, pi_extension.ts, pi_algorithm.py, pi_launcher.py, eval_state.py, pi_adapt_prompt.md）加 control_plane.ts（unitTurnBudget 字段）。不含 L1-L3 复用仪表、bwrap /dev/shm 之外的沙箱变更、真实模型付费评估。wave0/wave1 由另外两个进程实现，本 worktree 未发现其改动，未合并。

## 设计与成本

- 选择与取舍：新增 `unitTurnBudget` 作为 `ScientificControls` 字段在 host_pi `effectiveMaxToolCalls` 夹取为 `[1, 2*maxToolCallsPerUnit]`；keep_draft 作为 `parentSelection` 取值在 eval_state 返回 `{applied:"keep_draft", candidate:"workspace"}`，pi_algorithm 跳过父代同步；submit_candidate(path) 在 pi_extension `withinWorkspace`（realpath 防逃逸）内解析并读文件计算 sha256；best 锚点复用既有 `write_best_anchor`，在 `_commit_best` 通过 `_publish_best_anchor` 刷新（先 `tracker.archive_dir/target_name` 在 `_run_sync` 注入），切换父代前 `backup_workspace_draft`；ADAPT 提示词重写为实际工具集与可执行 `// loop-policy-ts-v1` 策略发布 controls 的方式。
- 生命周期：ADAPT 在 sync 边界触发 → 发布 orchestration 组件（executable policy）或工具 → 下一次 `unit_closed` sync 的 `evaluatePolicy` 产出 controls → `_sync_dict` 下发 controls，pi_algorithm `apply_controls` 读取 parentSelection，host_pi `effectiveMaxToolCalls` 读取 unitTurnBudget → 下一迭代 prompt facts 显示 `applied=keep_draft`。
- 首次获益路径：无新的中间决策层，ADAPT 自己决定是否发布策略。
- 新增与移除：新增两个控件（unitTurnBudget 字段 + keep_draft 取值），新增一个 `backup_workspace_draft` 归档文件；提示词中移除了不存在的工具名。
- 权限/版本/环境边界：submit_candidate 的路径检查保留 archive/task_files/harness_tools/candidates 与 run root 拒绝，并拒绝 symlink 逃逸；readonly best 锚点仍只读；不削弱隔离。
- 放弃与恢复：若 ADAPT 不发布策略则默认调度不变；archive 由现有 mirror 流程保留。

## 运行前实验协议

- 目标证据层级：功能 / 接线（本次）；自主采用与净收益未验证。
- 主要变量与比较器：mock SSE 的 6 迭代脚本化运行中，ADAPT 发布 keep_draft+unitTurnBudget 后，iteration 6 prompt 应为 `parent=workspace`/`applied=keep_draft` 且 sync controls 出现这两个值；submit_candidate(path="draft_v2.py") 的 sha 与评估记录一致。
- 运行版本与预测：工作区 frontier-evolution-fixes@433bc33 + 未提交改动；mock provider（测试内 MockSSEServer/MockTask）。
- 模型/provider/推理配置、任务和初态：测试脚本固定；真实运行待授权。
- 独立样本与运行顺序：单测 + 跨模块测试；不做真实 run。
- 总预算与停止规则：仅 fee-free 测试；真实 A/B 需用户授权。
- 主要指标与判定标准：测试通过即功能正确；真实净收益需真实 provider 对照。
- 负例：无效 unitTurnBudget（0、非整数、非数字）被 validateFrontierPiControls 拒绝；submit_candidate 越界路径（../、archive、绝对路径、symlink）返回错误；keep_draft 不覆盖草稿。
- 遥测及材料：harness_pi/sync-*.json controls、prompt facts、process-evidence.jsonl、public-events.jsonl。

## 实现与验证

- 改动入口及实际行为：见上；ADAPT 提示词经 `pi_adapt_prompt.md` 注入，测试断言 prompt 包含 bash/submit_candidate 且不含旧 “Operating contract/Edit only”。
- 功能/相关回归检查：`PYTHONPATH=src python -m pytest tests/test_frontier_cognitive_pi.py tests/test_frontier_pi_infra.py -q` → 50 passed, 2 skipped；`node --experimental-transform-types --test --test-concurrency=1 tests/kernel_host_pi_codeact.test.ts tests/domain_adapters.test.ts tests/kernel_control_plane.test.ts` → 24 pass；`node tools/check_core_boundaries.mjs` → 通过（63 core files, 2 integrations, 3 single-source artifacts）。另跑 `tests/frontier_domain_policy.test.ts` 得 11/12，唯一失败 “Frontier precheck rejects a tool omitted from L5 use”（host_serve 路径，本改动未触碰，判断为既有失败，未在本 worktree 修复）。仅工程诊断，不替代真实 run 验收。
- 真实 run 对照：未做（无授权付费 run）。所有结论来自 mock provider。
- 机会漏斗与断点：未测。
- 语义与连续性：mock run 中 iteration 5 为 ADAPT 行为后的 root 父代，提交 clean rewrite 得 1.0 但被记录为 rejected_no_improvement（与 best 相同），iteration 6 为 keep_draft，workspace 保留 `return 6` 草稿并被评估 0.25。
- 成本与任务结果：仅测试运行时长（约 27s Python + 13s TS），未计真实成本。
- 协议偏离：无付费运行；wave0/wave1 未合并。

| 证据层级 | 状态 | Provider / environment | 产物及结论边界 |
| --- | --- | --- | --- |
| 功能正确 | mock 验证 | mock SSE / Node 22 + Python 3 | 测试见上；仅函数正确性 |
| 全链路可达 | 部分验证 | mock SSE 脚本化 Pi 内核 | sync→controls→next prompt 在 mock 下可达；真实 Pi 进程未验证 |
| 自主采用 | 未验证 | — | 仅脚本化 ADAPT 响应，真实模型是否采用未知 |
| 净收益 | 未验证 | — | 无真实 A/B，未测成本/延迟 |

## 交付决定

- 已支持和未支持的声明：支持“Wave 2 原语在 mock 路径功能正确且接线可达”；不支持“真实模型会采用”或“净收益为正”。
- 决定与依据：保留为实验状态（未合并到主干默认），等待授权真实运行标准。
- 累积结论：功能/接线在 mock 下成立；真实采用与收益未知。
- 剩余验证与下一可证伪检查：授权后以同一任务集跑 ADAPT 启用 vs 禁用 keep_draft/unitTurnBudget 的对照，计父子成本与评分。
- 关联 backlog：docs/deferred-research-todos.md（D. 上下文与连续性相关条目可后续补充）。
