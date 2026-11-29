# Layered ARC 对齐 Prime Agent 全组件实绑定架构方案与变更记录

2026-11-29（Asia/Shanghai）· 状态：设计 · 实施基线：`49a7362`

按 [开发流程](../development-workflow.md) 维护，本文兼作 Prime 对齐工作流的唯一变更记录（后续实现与验收结果增量补回本文）。**范围界定**：本文专注 **Prime Agent `rlm.harness` 全组件可执行/可编排绑定对齐**；**不包括** Duck 提示/动作周期对齐及 `reasoning` 上下文裁剪优化（该两项独立留在 [2026-11-29 运行效率实施计划](2026-11-29-layered-arc-runtime-optimization.md)）。

## 问题与命题

### 真实失败/机会及材料

1. **发布与使用之间存在跨周期断点**：
   - Layered ARC 启动时预热 CPython（[内核预热](../../demo/arc_layered_python.ts#L131)），后续 `python` 调用复用持久命名空间 `_S["ns"]`（[持久命名空间](../../demo/arc_layered_prelude.py#L1407)），TASK 内普通函数写完即可复用；但 `harnessProfile` 下 [TASK 发布限制](../../demo/arc_layered_prelude.py#L1166) 与 [publishTools 门禁](../../demo/arc_layered_extension.ts#L1353-L1362) 禁止 TASK 通过 `@tool` 发布持久能力，必须等待 ADAPT 在 `python_inspect` 中重新提取、测试与发布。
   - 真实轨迹中的不同断点：
     - [Qwen r4](../../runs/phase1-az-qwen27b-su15-20261127-r4/harness/layered.jsonl) 在第一关完成后的 ADAPT 复盘超时，整次运行零具名工具发布。
     - [GPT 具名调用](../../runs/arc-env-error-validation-20261128-154610/harness/layered.jsonl) 在第二关成功调用 24 次同一版本具名工具（支持同版本复用），但直到第二关才创建，未覆盖第一关即时沉淀机会；且直接 `python` 占比在不同运行中高达 87/111 与 151/158。
     - [跨关注入轨迹](../../runs/arc-local-su15-20261128-173946/harness/layered.jsonl) 仅证实第一关 `game` 作用域 `memory` 被注入后续请求，无法归因它改变了第二关动作。
2. **其余能力存在“空洞文本 / 断链”**：
   - `skill` 目前仅是自然语言 `body` + `summary`，即便绑入 `LoopSpec.method`，也只是截前 400 字注入提示（[方法装配](../../demo/arc_layered_extension.ts#L2236-L2243)），与可执行 Python 代码脱节。
   - `memory` 虽已有 `verify` 回测与 `witness`（[组件库](../../demo/arc_layered_components.ts#L63-L104)、[prelude 验证](../../demo/arc_layered_prelude.py#L938-L973)），但 TASK 在 Python 内无法程序化检索 `memory` 或读取实时 `verify` 反证来驱动分支，且未覆盖轻量化记录通道。
   - `orchestration`（`LoopSpec`）仅是单阶段扁平参数，且 [parseLoopSpec](../../demo/layered_loop.ts#L54-L136) 在 JSON 解析失败时静默回退 `{}`，对不存在的 `method`/`completion_check` 引用也不做链接校验或降级标记。
   - `subagent` 的 `consult`（[consult 工具](../../demo/arc_layered_extension.ts#L1522-L1620)）孤立于 Python 执行流之外，返回值无法直接回到 Python 变量参与后续代码分支，也未接入编排层异常/卡顿节点。
   - `prompt` 写入后每轮无条件进入上下文面板，缺乏按触发场景自动作用域化与无收益回收标记。
3. **Prime Agent 公开参考基线**：
   - 对照 `PrimeIntellect-ai/prime-agent`（commit `546aacfa`：[rlm/harness.py](https://github.com/PrimeIntellect-ai/prime-agent/blob/546aacfa3ed50e89bea6bd535909b74f2eb2d189/prime-agent-runtime/src/rlm/harness.py)、[rlm/skill.py](https://github.com/PrimeIntellect-ai/prime-agent/blob/546aacfa3ed50e89bea6bd535909b74f2eb2d189/prime-agent-runtime/src/rlm/skill.py)、[rlm/__init__.py](https://github.com/PrimeIntellect-ai/prime-agent/blob/546aacfa3ed50e89bea6bd535909b74f2eb2d189/prime-agent-runtime/src/rlm/__init__.py)、[rlm/repl.md](https://github.com/PrimeIntellect-ai/prime-agent/blob/546aacfa3ed50e89bea6bd535909b74f2eb2d189/prime-agent-runtime/src/rlm/repl.md)）：Prime 在持久 REPL 内暴露统一 `rlm.harness`（`HarnessEntry` + `RefinementEvent`），把能力分别硬绑定到执行层（`skill` 绑定 Python 可调用模块）与编排层（`factory` 编译为多子代理状态机/DAG）。

### 窄命题与两条硬约束

- **窄命题**：在保持基础系统提示不可变、不要求 Agent 填写复杂表单的前提下，在 Layered 持久 CPython 内核中通过宿主 RPC 暴露极简 `harness` 门面，并由宿主自动完成全部 6 类能力（`tool`、`skill`、`memory`、`orchestration`、`subagent`、`prompt`）的**符号绑定、历史回测、状态机编译、证据切片装配、健康打标与演化记账**，从而把“文本组件”转化为**可在 Python 执行流和外层编排状态机中直接调用、验证和退场的可执行资产**，在有复用与纠偏机会时缩短从发现到首次语义使用的路径并减少重复计算。
- **硬约束 1（全组件实绑定）**：不仅打通 TASK `@tool`，6 类组件均须拥有明确的**执行层或编排层调用点**、后续真实反馈路径及停用/回收条件，不留悬挂产物（dangling artifacts）。
- **硬约束 2（Agent 零表单负担，宿主/外部流程兜底）**：一切绑定、引用解析、干跑校验、状态打标（`bound` / `unbound` / `stale_ref` / `confirmed` / `contradicted` / `variant_broken` / `review_due` / `invalid_fallback`）及 `RefinementEvent` 记账**全部由宿主 runtime 或外部 ADAPT/审计流程自动完成**；绝不向 Agent 强制要求手写 JSON schema、`ref` 字典、`when` DSL、校验标记或记账调用。
- **减少的负担**：消除 TASK→ADAPT→TASK 跨周期等待工具发布；消除 Agent 对非核心表单/引用字段的填写税与拒写往返（借鉴历史 `stage45` 教训）；消除纯文本组件在执行层/编排层无法落地的人工转译负担。
- **适用条件、合理不使用条件与推翻条件**：
  - 适用条件：存在跨步/跨关可复用的计算、规则检验、多阶段策略切换或隔离视角重框定机会的任务。
  - 合理不使用条件：简单直觉路径或单步即可求解、无重复计算或局部卡顿的场景（Agent 可只用原生 `python` + `submit_actions`，不强求创建或调用组件）。
  - 推翻条件：引入全组件绑定后，真实对照中出现父子总成本上升而无对应任务收益、任务进展/动作质量退化，或组件长期停留在“可见/自动打标”而未产生实际语义使用与动作改变。
- **范围及非目标**：
  - 范围：Layered ARC 路径的 [arc_layered_components.ts](../../demo/arc_layered_components.ts)、[arc_layered_python.ts](../../demo/arc_layered_python.ts)、[arc_layered_prelude.py](../../demo/arc_layered_prelude.py)、[layered_loop.ts](../../demo/layered_loop.ts)、[arc_layered_extension.ts](../../demo/arc_layered_extension.ts) 及对应 runner/tests。
  - 非目标：不改 Duck 工具契约/无动作周期结算，不改 `reasoning` 上下文裁剪/单调 `foldBand`，不修改冻结的旧 thin/Auto-Research 路径，不将仓库开发规范注入 Pi 游戏上下文，不写入任何游戏名/颜色/坐标等先验。

---

## 设计与成本

### 1. 总体架构与三层接线拓扑

```text
┌────────────────────────────────────────────────────────────────────┐
│  持久 CPython Kernel (demo/arc_layered_prelude.py)                  │
│  - 预热常驻 _S["ns"]                                                │
│  - 暴露极简 `harness` 代理对象（查询 / 执行 / 顺手声明）              │
│  - `@tool` 显式函数声明（不直写受保护存储）                          │
└───────────────────────────────┬────────────────────────────────────┘
                                │ 既有双向 RPC: _rpc({"t": "harness", ...})
                                ▼
┌────────────────────────────────────────────────────────────────────┐
│  宿主 Runtime (demo/arc_layered_python.ts + arc_layered_extension.ts)│
│  1. onRequest("harness") 统一路由（拒绝一切绕过宿主的文件直写）      │
│  2. 自动绑定与校验管线（Agent 写路径无感，非安全问题不拒写卡死）：    │
│     - SymbolLinker: 自动扫描 skill/orchestration 并绑定活跃 tool/组件│
│     - VerifyRunner: 自动规范化/回测 memory 条件并维护 witness       │
│     - LoopCompiler: 将简洁编排意图编译为可执行多阶段状态机           │
│     - EvidencePacker: 为 subagent consult 自动装配受控证据切片       │
│     - RefinementLedger: 自动记录每次演化 trigger/diff/outcome        │
└───────────────────────────────┬────────────────────────────────────┘
                                │ 原子落盘与版本管理
                                ▼
┌────────────────────────────────────────────────────────────────────┐
│  统一版本库 (demo/arc_layered_components.ts: LayeredComponents)     │
│  - HEAD.json + <kind>/<name>/v<N>.json（原子 rename 替换）          │
│  - refinements.jsonl（宿主自动维护的可回滚演化账本）                 │
│  - stats.json（每关/全局调用、成功、行动贡献、连续失败与健康状态）   │
└────────────────────────────────────────────────────────────────────┘
```

### 2. 统一数据模型扩展（复用并扩展 `Component`）

在 [arc_layered_components.ts](../../demo/arc_layered_components.ts#L5-L18) 现有 `Component` 之上，保持 Agent 写入载荷极简，仅在内部增加**完全由宿主维护的 `_host: HostBindingMeta` 与独立演化账本 `RefinementEvent`**：

```ts
export type HostBindingMeta = {
  // 宿主自动解析出的跨组件可执行/编排引用（绝不要求 Agent 手填）
  refs?: Array<{ kind: Kind; name: string; version?: number; callable?: string; resolved: boolean }>;
  // 宿主自动编译/校验结果
  binding_state?: "bound" | "partial" | "unbound" | "stale_ref" | "invalid_fallback";
  binding_note?: string; // 供外部流程/ADAPT 诊断的机器短因
  // 宿主自动推导的条件挂载作用域（用于 prompt / subagent / orchestration）
  auto_scope?: { trigger_mode?: OrchestrationMode; trigger_event?: string; origin_level?: number };
  // 宿主自动编译后的内部状态机/可执行描述符（仅 orchestration / skill 使用）
  compiled?: Record<string, unknown>;
};

export type RefinementEvent = {
  id: string; // refine_0001 ...
  t: string;
  actor: "task" | "adapt" | "host_auto";
  trigger: string; // "inband_tool" | "level_up" | "stall" | "contradicted" | "health_check" | ...
  target: string; // "<kind>/<name>@v<N>"
  op: ReflectOp;
  prev_version: number | null;
  evidence?: string; // 宿主自动截取的 witness / 错误 / PassResult
  outcome?: { // 宿主在后续动作/pass 结算时自动回填
    settled_step?: number;
    used?: boolean;
    changed_action?: boolean;
    delta_summary?: string;
  };
};
```

- **不可见性原则**：`_host` 与 `RefinementEvent` 由宿主独占写入，禁止 Agent 直接写文件修改 `harness/components/` 或 `harness/refinements.jsonl`。
- **回滚语义**：基于 `prev_version` 直接复用 `LayeredComponents.reflect("restore", ...)`（回退版本只影响未来配置，不改变不可回退的环境历史）。

### 3. 内核 `harness` RPC 接口表

在 [arc_layered_python.ts](../../demo/arc_layered_python.ts#L393-L408) 的 `onRequest` 中新增 `req.t === "harness"` 分支，在 [arc_layered_prelude.py](../../demo/arc_layered_prelude.py#L1409-L1418) 初始命名空间注入极简 `harness` 代理对象：

| Python 调用（暴露给 Agent，极简面） | RPC `op` | 宿主行为 |
| --- | --- | --- |
| `harness.overview()` | `"overview"` | 返回紧凑活动能力目录（按需拉取，不强塞常驻上下文） |
| `harness.search(query, kind=None, limit=5)` | `"search"` | 宿主侧轻量化词项/TF-IDF 检索（支持中英文），返回匹配条目及实时状态 |
| `harness.get(kind, name)` | `"get"` | 返回组件完整正文与摘要，宿主自动记录 `recordRead` |
| `harness.loop_state()` | `"loop_state"` | 返回当前编排阶段、目标、`PassResult`、完成度检查结果 |
| `harness.verify_stats()` | `"verify_stats"` | 返回所有活跃 `memory` 验证规则的 `support` / `counter` / `witness` |
| `harness.run_skill(name, **kwargs)` | `"run_skill"` | 宿主解析 `skill` 自动绑定的可执行入口并在内核安全执行 + 联合记账 |
| `harness.consult(name, question, data=None)` | `"consult"` | 宿主自动装配证据切片 + 同模型干净上下文调用子代理，结果回传给 Python 变量 |
| `harness.save(kind, name, content, scope=None)` | `"save"` | 极简统一写入入口（受权限策略开关控制）；宿主自动校验、绑定、打标、版本化并记 `RefinementEvent` |

### 4. 六类组件逐项实绑定规格（Agent 极简输入 × 宿主自动绑定/校验/打标/退场）

| 组件 | Agent 侧只做（零表单负担） | 宿主 & 外部流程自动保证（绑定 + 校验 + 打标 + 退场） |
| --- | --- | --- |
| **`tool`** | 在任意 TASK Python cell 中正常写函数并加 `@tool`（缺省当前关 `level`；可选 `@tool(scope="game")`） | 1. 拆分“提取本 cell 显式 `@tool` 候选”与“禁止 `open()` 直写 `work/lib/`/`components/`”权限；<br>2. 沿用现有 AST 抽取与回滚，执行成功后交宿主 `publishTools(decoratedSet)` 走 hash 去重、只读/依赖检查与原子落盘，立即可调；<br>3. 失败保留上一有效版本并返回单行短错，不回滚已结算动作；<br>4. 跨关对 `game` 工具跑健康检查（区分可加载、带参推迟校验、依约返回 `unknown`、执行报错），失败自动标 `variant_broken` 并从导入路径撤销。 |
| **`skill`** | 只用自然语言/步骤说明何时用、如何操作、顺口提及用到的函数名；**不手填 `ref` JSON** | `SymbolLinker` 自动扫描正文（反引号标识符、`foo(...)`、已挂载 `@tool`/`work/lib/` 同名符号）生成/刷新 `_host.refs`：<br>1. 匹配到唯一/明确入口时自动标 `_host.binding_state = "bound"`，开放 `harness.run_skill(name, **kwargs)`（执行并联合记账 `skill`+`tool`）；<br>2. 提及多个工具时自动把精确调用签名附在面板/`LoopSpec.method` 呈现旁边；<br>3. 未匹配到工具时**绝不拒写卡死 Agent**，静默标 `unbound` 交 ADAPT 后续沉淀或合并；依赖工具失效时级联标 `stale_ref`。 |
| **`memory`** | 只写自然事实、规律或假设；**不强制 `verify` 表达式或状态标记** | `VerifyRunner` 后台工作：<br>1. 有可检验条件时复用 `normalizeVerifyExpr` / `validateMemoryChecks` 在全部历史转移 `_T` 上干跑回测，算好 `support`/`counter`/`witness`；无条件条目照常入库并标 `provisional`；<br>2. 每次真实动作后自动复检 `memoryCheckStats`，`counter > 0` 自动翻转 `contradicted` 并固化 `witness`，跨关 `support >= 3` 且零反证升格 `confirmed`；<br>3. 通过 `harness.search` 与 `harness.verify_stats` 供 TASK Python 代码分支直接消费；高频核心假设由 ADAPT 选择性补写 `verify`。 |
| **`orchestration`** | 只用极简键值或短句表达目标、阶段意图、方法名；**不手拼 DAG/状态机 JSON** | `LoopCompiler` 自动编译为多阶段状态机 `CompiledLoopGraph`（支持单阶段自动包装与 `explore -> verify -> exploit -> reframe` 等多阶段转移）：<br>1. 自动将 `method`/`completion_check`/`on_reframe` 链接到活跃 `skill`/`@tool`/`subagent`；<br>2. **修正 `parseLoopSpec` 静默返回 `{}` 的漏洞**：解析异常或引用失效时保留上一有效字段/安全默认值，同时在 `_host` 记 `binding_state = "invalid_fallback"` 与 `binding_note`；<br>3. 每 pass 结束依真实 `PassResult`、`verify_failed`、`completion_check` 确定性切阶段或刹车，并通过 `harness.loop_state()` 对 Python 可见。 |
| **`subagent`** | 只写角色职责说明；需要时在 Python 写 `harness.consult(name, question)`（可选传 `data`）；**不配置输入/输出 schema** | `EvidencePacker` 自动装配受控证据切片（最新观测摘要、近期失败/停滞步、活跃 `contradicted` witness、活动工具列表 + 截断后的可选 `data`）：<br>1. 使用父任务同模型、干净上下文、只读无动作权限隔离执行，返回值直接回流 Python 变量供代码分支使用；<br>2. 记账父子合计 token、延迟与采纳情况；<br>3. 自动将该角色登记为编排层 `REFRAME` 阶段候选处理节点。 |
| **`prompt`** | 只写简短行为准则（≤600 字符）；**不手写 `when` DSL** | 1. 锁死 base system prompt 不可变；<br>2. 宿主依据创建时上下文（关卡、当前编排模式 `EXPLORE`/`EXPLOIT`/`REFRAME`、触发事件 `surprise`/`contradicted`）自动推导 `_host.auto_scope`，仅在命中条件时于 turn boundary 注入（未命中零常驻 token 税）；<br>3. 连续注入 $K$ 个 pass 无指标改善自动标 `review_due` 交外部淘汰。 |
| **演化账本** | **Agent 完全零感知、零接口调用** | `RefinementLedger` 在每次 `@tool`、`harness.save`、`reflect_component` 或健康停用触发时自动追加 `RefinementEvent` 到 `harness/refinements.jsonl`，并在后续首次使用与 `PassResult` 结算时自动回填 `outcome`。 |

### 5. TASK 与 ADAPT 的权限分工（默认分层 + 全量 In-band 消融开关）

| 策略模式 | TASK（解题中 REPL）权限 | ADAPT（边界复盘）权限 | 适用场景 |
| --- | --- | --- | --- |
| **默认分层模式**（`ARC_LAYERED_PRIME_MODE=layered`） | 全量只读/检索与执行（`overview` / `search` / `get` / `loop_state` / `verify_stats` / `run_skill` / `consult` / `@tool` 调用）+ 低摩擦执行层顺手沉淀（`@tool` 即时发布、`harness.save("memory" \| "skill", ...)`） | 全量读写与跨关治理（演化 `orchestration`、`prompt`、`subagent`；对 `tool`/`skill`/`memory` 做跨关 `promote`/`demote`/`retire`、补齐 `unbound` 绑定与 `unverified` 回测） | 适配 AZ/Qwen 27B 等主力模型，消除发布断点同时避免解题分心 |
| **全量 In-band 消融模式**（`ARC_LAYERED_PRIME_MODE=inband_all`） | 开放全部 6 类 `harness.save(...)`（严格对齐 Prime 全 REPL 自进化） | 仍可作为按需或边界轨迹 `/refine` 管线运行 | 强模型对照实验，比较分层治理 vs 全量 in-band 净收益 |

### 6. 生命周期、首次获益路径、成本与边界

- **首次获益路径**：
  - `@tool`：TASK 写出带 `@tool` 的函数 → 当前 cell 成功返回 → 宿主挂载并在下一决策直接调用同版本（省去 ADAPT 等待与重写）。
  - `skill` / `memory` / `orchestration` / `subagent` / `prompt`：一旦入库即经宿主自动绑定/编译/打标，下一次匹配触发点直接从 Python 执行流（`run_skill` / `search` / `verify_stats` / `consult` / `loop_state`）或边界状态切换生效；`outcomes` 自动回填至 `refinements.jsonl`。
- **新增与移除**：
  - 新增：kernel 侧单个极简 `harness` 代理对象（挂在原有 `python` 工具内核内，**不在 LLM tool schema 表新增一堆工具**）；组件内部宿主元数据 `_host`；`harness/refinements.jsonl`。
  - 保持不增：不新增常驻系统提示手册、不新增必填字段、不新增独立后台 LLM worker、不改变基础系统提示不可变性。
- **权限、版本与环境边界**：
  - 沙箱代码 `open()` 仍严格受限于 `work/`，禁止直接写入 `harness/components/` 或 `work/lib/`（`@tool` 仅通过 AST 提取经宿主提交）；
  - `forbidActions`（边界复盘 / `consult` / `completion_check`）继续禁止任何环境动作提交；
  - `submit_actions` 与环境预算、双 RESET、GAME_OVER 门禁保持完全不变。
- **放弃与恢复**：
  - 任一阶段开关默认关闭；真跑对照若总成本上升或进展退化，保持默认关闭并通过 `restore` 回退到上一版本，保留诊断账本定位断点。

---

## 分阶段实施与运行前实验协议（P1–P4）

严格采用单因素递进，每阶段设独立实验开关（默认关闭）：

| 阶段 | 独立开关与核心内容 | 主要修改文件 | 无费用定位与链路验收重点 |
| --- | --- | --- | --- |
| **P1** | `ARC_LAYERED_PRIME_P1=1`：统一 `harness` RPC 底座 + TASK `@tool` 即时发布 + `skill` 自动符号绑定（`SymbolLinker` + `run_skill`）+ 自动 `RefinementEvent` | [arc_layered_components.ts](../../demo/arc_layered_components.ts)、[arc_layered_python.ts](../../demo/arc_layered_python.ts)、[arc_layered_prelude.py](../../demo/arc_layered_prelude.py)、[arc_layered_extension.ts](../../demo/arc_layered_extension.ts) | `@tool` 同关/跨关发布与停用、直写拒绝、`skill` 自动 `bound`/`unbound`/`stale_ref`、脚本全链路 TASK 发布并立即调用 |
| **P2** | `ARC_LAYERED_PRIME_P2=1`：`memory` REPL 程序化检索（`search` / `verify_stats`）+ TASK 轻量记录 + `VerifyRunner` 自动状态跃迁 | [arc_layered_components.ts](../../demo/arc_layered_components.ts)、[arc_layered_prelude.py](../../demo/arc_layered_prelude.py)、[arc_layered_extension.ts](../../demo/arc_layered_extension.ts) | 中英文检索排序、无条件不拒写、带条件全历史回测、脚本触发反证后下一 Python cell 查 `verify_stats` 改分支 |
| **P3** | `ARC_LAYERED_PRIME_P3=1`：`orchestration` 宿主编译多阶段状态机（`LoopCompiler`）+ 降级打标 `invalid_fallback` + `harness.loop_state()` | [layered_loop.ts](../../demo/layered_loop.ts)、[arc_layered_components.ts](../../demo/arc_layered_components.ts)、[arc_layered_extension.ts](../../demo/arc_layered_extension.ts) | 宽容输入编排编译、坏引用非静默降级、基于 `PassResult`/`verify_failed` 的切阶段与 `loop_state` 读取 |
| **P4** | `ARC_LAYERED_PRIME_P4=1`：`subagent` REPL 程序化 `consult`（`EvidencePacker` 自动切片）+ `prompt` 自动作用域与老化回收 | [arc_layered_extension.ts](../../demo/arc_layered_extension.ts)、[arc_layered_components.ts](../../demo/arc_layered_components.ts) | `consult` 自动切片与返回值进 Python 分支、同模型隔离、条件未命中 `prompt` 零常驻注入与 `review_due` 标记 |

### 运行前实验协议（真跑前须按授权预算锁定）

- **目标证据层级**：先完成“功能正确”与“全链路可达”（无费用），获得用户明确预算授权后逐阶段做“自主采用”与“净收益”对照。
- **主要变量与比较器**：每阶段仅切换当期开关（`P1`..`P4`），基线臂为关闭当期开关的同基线 Layered 配置；`inband_all` 与 `layered` 的对比作为单独消融臂。
- **模型、任务与初态**：真实实验固定相同模型/provider/reasoning 档位（如 AZ/Qwen3.8-27B、medium、Pi 0.87）与相同图像/动作配置；覆盖至少 1 个未用于调参的留出任务；不注入任何解题提示。
- **独立样本与运行顺序**：每阶段先 1 对探索样本确认可判别，再在授权预算内跑至少 3 个独立配对，采用交替顺序（AB、BA、AB）。
- **总预算与停止规则**：启用真实生效的 `benchmark_only=false` 预算口径（合计父 TASK、ADAPT、consult）；真跑前锁定单次动作/时间/父子 token 上限，异常/超时/length 按既定路径停止并完整记账未知请求。
- **主要指标与机会漏斗**：
  - 机会漏斗：**适用机会 → 创建 → 自动绑定/可见 → 真实语义执行（`@tool`/`run_skill`/`consult`/状态机转移/查 witness）→ 影响后续动作 → 修订/停用**；
  - 净收益口径：关卡进展、有效/无效动作率、重复计算与重复探测下降、父子合计 token（区分 uncached 与 cache）与墙钟延迟。
- **负例覆盖**：无适用机会时的合理不使用、纯文本 `skill`/`memory` 保持可用且不卡死 Agent、跨关失效组件及时退出、总成本上升无任务收益时判定为负收益并停止默认启用。
- **遥测材料**：沿用 `run-config.json`、`session.jsonl`、`harness/context.jsonl`、`request-events.jsonl`、`harness/layered.jsonl`、`harness/refinements.jsonl`、`harness/components/stats.json`、`summary.json`；区分直接 Python、绑定工具、内核库与 `run_skill` 调用，避免重复计数。

---

## 实现与验证

- **当前状态（2026-11-29）**：P1、P2 已有工作区实现。P3 已接入独立开关、文本/JSON 阶段解析、编排引用标记、pass 结果驱动阶段更新和 Python `harness.loop_state()`。P4 已接入独立开关、Python `harness.consult()`、复用现有同模型只读 consult 的证据装配和记账，以及 prompt 的关卡/模式作用域与无进展 `review_due` 标记。当前改动未提交。
- **无费用回归验证入口**：
  - Node 定向测试：`node --experimental-transform-types --test --test-concurrency=1 tests/arc_layered_components.test.ts tests/arc_layered_python.test.ts tests/arc_layered_extension.test.ts tests/layered_loop.test.ts`
  - Python 定向测试（`PYTHONPATH=src`）：`python -m pytest tests/test_arc_layered_evolution.py tests/test_arc_layered_experiments.py tests/test_pi_kernel.py -q`
  - 全链路 Scripted Smoke：复用 [scripted provider](../../tools/arc_layered_smoke_provider.ts) + Layered runner（生产 Pi 0.87 + bridge + mock ARC SDK），每次使用独立 `runs/<new>` 目录。

| 证据层级 | 状态 | Provider / environment | 产物及结论边界 |
| --- | --- | --- | --- |
| 功能正确 | 通过 | Node transform-types 定向测试；Python `test_pi_kernel.py` | 覆盖阶段解析、状态读取、失效引用标记、工具发布事务、生命周期与定向 prompt 行为。完整联合回归保留 16 个已知失败，其中 12 个在 `49a7362` 基线复现 |
| 全链路可达 | 通过（脚本 provider） | 生产 Pi 0.87 + layered bridge + mock ARC SDK + scripted provider | 联合 smoke 覆盖 reasoning 投影、动作周期、工具发布、工具调用与后续动作 |
| 自主采用 | 未验证 | 待填写（授权后真实 provider + 真实 ARC） | 需普通运行中的真实自主调用与使用证据 |
| 净收益 | 未验证 | 待填写（授权后配对对照） | 需评估任务质量与父子总成本净差 |

---

## 交付决定与关联待办

- **已支持与未支持的声明**：组件功能与脚本 provider 下的生产 runner 全链路已通过。真实 provider 自主采用与净收益未验证。
- **下一步**：在授权预算内运行一个真实 provider 普通任务，只检查 TASK 对适用机会的自主识别、创建、调用和覆盖；跨关工具健康检查另作单因素验证。
- **关联 backlog**：本方案直接承接 [延后事项](../deferred-research-todos.md) 中的 `## C. 在线研究与父子通信`（`consult` REPL 程序化输入输出与编排协同）与 `## D. 压缩后的认知连续性`（程序化按需检索 `memory` / `verify_stats` 与可追溯演化账本）；代码与 scripted smoke 验收前，C/D 各勾选状态保持未完成。


### 2026-11-29 集成验证

- 集成 A0 动作周期与单调折叠，沿用 Prime 组件绑定。脚本测试覆盖跨轮计数、动作结算、重复投影和会话隔离。
- 功能：Node 扩展 93 项中 89 通过、4 失败。4 项均在 Prime 来源快照复现，其中 same-turn tool mount 和 stuck audits 亦在 49a7362 基线失败。loop 9/9、Python kernel 23/23、layered evolution 4/4。
- 全链路：`runs/integration-smoke-20261129-r2/summary.json` 使用 Pi 0.87、生产 bridge、mock SDK 与 scripted provider，启用 A0 和 P1–P4，执行 10 次动作、7 次 Python 调用，无 Python 或 provider 错误，按预算停止。该脚本没有发布或调用组件，组件联合路径仍未验证。
- 自主采用与净收益：未验证。A1 reasoning 裁剪后续已完成默认关闭的离线实现与脚本接线，真实网关校准仍未验证，见运行效率变更记录。父子通信及压缩后认知连续性待办保持开放。


### 2026-11-29 后续补充

修复 TASK cell 出错时仍可能发布部分候选、启动时未刷新已有 skill 绑定，以及函数调用形式引用和失效引用状态。相关功能回归在 Node/Python test double 下通过。`runs/prime-binding-integration-20261129/` 使用生产 Pi 和 bridge、mock SDK、脚本 provider，显示 TASK 定义工具 v1、下一 cell 获得计算结果并执行环境动作。该样本仅证明这条指定路径可达，跨关失效、其他组件联合路径、自主采用与净收益仍未验证。

`@tool(scope="game")` 现可由 AST 提取并保留作用域，非法值拒绝。`runs/prime-scope-integration-20261129/` 的生产 Pi + bridge、mock SDK、脚本 provider 记录了 game 作用域的组件发布、下一 cell 返回值和一次实际 mock 动作；跨关成功调用及失效恢复仍未测。

跨关健康检查接受 `None` 等有效的未知结果。停用工具从持久 Python 内核的常规名称、导入及已保存的包装调用入口撤下，恢复后可重新加载；局部测试通过。生产 runner 跨关路径与真实 provider 行为尚未验证。

`runs/prime-harness-scope-20261129/` 在 qwen27b-harness、生产 Pi/bridge、mock SDK 和脚本 provider 下覆盖 game 作用域工具发布、下一 cell 调用及环境动作。TASK 的装饰器发布与普通文件写入现使用不同请求，P1 关闭时仍拒绝；文件批次失败回滚，组件发布失败恢复上一文件及版本。此证据限于脚本，不代表自主采用或跨关收益。

设计文档中的 `harness.save` 全组件及 `inband_all` 消融与当前仓库的反射组件契约有冲突：非工具组件由 `reflect_component` 发布。本次按仓库契约保留现有接口，未实现全组件直接写入。

P3 编排图现支持显式 VERIFY 阶段、保持阶段属于已声明集合，并在重启后保留失效修订之前持久化的回退图。Node 定向测试通过，生产 runner 的阶段转换尚未通过脚本链路验收。

TASK 新建工具未指定作用域时默认为 level，显式 game 生效。`runs/prime-harness-scope-20261129-r2/` 在最终发布事务实现下复核了 harness profile 的游戏作用域发布、调用和动作。定向测试覆盖 P1 关闭、写入中途失败回滚、旧版本恢复及停用/恢复。当时完整扩展回归为 101 项中 97 通过，4 项失败均在 Prime 来源快照复现。

发布恢复回归覆盖进程重启时保留已提交版本、恢复旧源码、清理未提交文件，以及多工具写入中途失败回滚。已执行动作的回执在发布失败时保留。四项 Node 定向测试通过；这些测试使用模拟环境，生产 runner 的故障注入仍未验证。


### 2026-11-30 联合集成验收

`runs/joint-integration-20261130/` 使用 qwen27b-harness profile、生产 Pi 0.87 与 layered bridge、mock ARC SDK 和脚本 provider，同时启用 A1 reasoning 投影、Prime P1–P4、单调折叠和动作周期观察上限。运行以 `idle` 停止，执行 6 次动作和 11 次 Python 调用，Python/provider 错误、内核重启和上下文溢出均为 0。

工具生命周期在该联合路径中形成一条完整记录。segment 7 发布 `measure` v1，`tool_published` 记录版本与 hash。下一 Python cell 通过内核库调用该版本，`lib_invocation` 为 `ok=true`、`action_producing=true`、`level=1`、`step=6`，并产生一次经 mock SDK 结算的环境动作。后续 provider 工具列表出现该工具，覆盖 Created → Shown → Called → action。脚本预先指定调用顺序，所以这条证据只支持指定路径可达。

功能正确通过，依据为扩展、Python 桥、reasoning 和 loop 的定向覆盖，以及发布事务和生命周期用例。联合 Node 回归共 197 项，181 通过、16 失败。12 个 Python 失败在 `49a7362` 基线复现；4 个扩展失败来自 Prime 来源假设或过期文本，集中在 `tools.reflect_component` 暴露、same-turn 停用工具和旧 memory 文案，均不改变本次聚焦路径。还有一次 2 个 Python 时限失败在立即重跑后通过，说明执行时序敏感。`runs/joint-integration-20261130/` 是当前脚本链路的最终证据，取代早先“组件未发布或调用”的联合样本结论。

全链路可达通过，限定于生产 Pi/bridge、mock SDK 与脚本 provider。自主采用未验证，因为脚本指定了发布和调用。净收益未验证，因为没有真实 provider 普通运行、独立配对、无机制基线或父子总成本对照。生产 runner 的发布故障注入仍未执行，跨关工具健康检查和跨级依赖行为也未形成运行证据。

设计中的全组件 `harness.save` 和 `inband_all` 模式保持未实现是本次有意的契约选择。非工具组件继续通过 `reflect_component(op="define"|"redefine"|"restore")` 发布，工具通过 TASK 中符合约定的 `@tool` 函数即时发布。若未来确实需要统一写入，必须先解决权限、所有权、版本与反射组件重现语义，不能只在 Python 代理上增加一个绕过接口。

四层结论为：功能正确通过，全链路可达通过（仅脚本 provider/mock SDK），自主采用未验证，净收益未验证。Self-Harness 阶梯最高支持 L0，因为有一个 Agent-authored 工具随后成功调用并产生动作；没有同一版本再次调用，L1 未达到。真实 provider 的跨关组件行为、合理不使用和任务收益仍未验证。下一步只选一个适用工具复用机会，在授权预算内检查真实 provider 是否自发发布、调用同一版本并据此行动。

关联 [延后事项](../deferred-research-todos.md) 的 C（父子通信与在线研究）和 D（压缩后认知连续性）继续保持开放。本次联合 smoke 没有调用 `consult`，没有证明跨压缩恢复，也没有证明组件反馈会改变后续保存或调用选择。

### 2026-11-30 真实 ARC 普通运行验收

`runs/qwen27b-harness-real-arc-20261130/` 在官方 ARC 的 `su15` 上使用真实 AZ provider、`qwen3.8-27b`（medium thinking）、Pi `0.87.0`、生产 layered bridge 和 `qwen27b-harness` profile。`run-config.json` 的 `extension_env` 只记录了 `ARC_LAYERED_EVOLUTION=1` 与 `ARC_LAYERED_MONOTONIC_FOLD=1`。profile 启用了基础 layered components、evolution、consult 和 board inventory，但本次 run-config 未启用或记录显式 A1 reasoning 投影及 P1–P4 开关；下列观察描述实际可达路径，不能归因给这些未记录的显式开关。运行执行 227 个动作和 21 次 reset，耗时 8,509.6 秒，以 `budget_exhausted` 停止，终端状态 `NOT_FINISHED`。关卡动作数为 `17 210 0 0 0 0 0 0 0`，完成 1/9 关，ARC score 为 `2.2222222222222223`。`benchmark_only=true` 关闭 runner 的 token/墙钟上限，实际停止点是第 2 关的 210 动作预算，不能称为 token 预算耗尽。

**TASK 与故障。** 227 个决策中，153 次画面改变、74 次未改变，53 次重复尝试，0 次死亡，1 次升级。Python 调用 185 次，其中 142 次产出动作，4 次响应截断，0 次内核重启。bridge stderr 为空，scorecard 已核验，ID 为 `8bbe72fd-fd5f-4703-8f65-8fe2b4b03014`。Python 共 3 个错误，step 2 的 `UNDO` 触发 `TypeError: 'Frame' object is not subscriptable`，step 17 的 `IndexError` 未产出动作，step 141 的 `MOUSE(x=1,y=1)` 触发 `ValueError: too many values to unpack (expected 2)`。step 17 是唯一非决策 Python 错误。另有 6 个 observe-limit segment 和 10 次 provider 长度截断/10 次 continuation 恢复。step 35 至 step 227 的 47 次 completion check 均因工具名 `current_frame.state != 'NOT_FINISHED'` 找不到而失败，这是本轮最重要的协议偏差，必须单独修正。

**P1 工具生命周期。** `l2_state` v1 在 level 2 step 43 由 Agent 自主创建，记录 Created。随后 1 次绑定调用和 20 次库调用全部成功，记录 Shown → Called，其中 10 次调用产出动作，最后一次使用在 step 155。同一版本被重复使用，支持 Self-Harness **L1**；这仅证明复用，不证明任务收益或 L2。`ball_plan` 在 level 1 step 12 发布 v1，level 2 step 17 的跨关健康检查成功，之后以 v2 退役，但没有任何绑定或库调用，因此没有证明存在可复用机会，不能计入采用。两项结论只针对本次 `su15` 运行。

**P2 与 P3。** `memory/strategy_l2` 依次为 v1（step 140）、v2（step 160）、v3（step 189）。v2 在 step 189 被显式读取，v3 将黄色方块列为主要未测试探针。`MOUSE(x=31,y=4)` 在 step 33 和 step 68 已经各执行过一次，当时均为 0 changed cells，step 223 只是又一次重复测试，同样没有改变任何 cell。这只能说明记忆读取与后续重复尝试存在时间关联，不能证明 v3 导致该动作或改善任务。`orchestration/loop_spec` v1 在 level 2 step 30 创建，live-injected 150 次，但显式调用为 0；注入不等于使用。7 轮 evolution 均成功，边界为 strategy readiness 2、level complete 1、loop brake 1、stall 3，但环路仍以 1/9 关结束。

**P4 与组件反馈。** `subagent/reframer` 在 step 155 创建，一次 consult 成功，耗时 24,986 ms，返回 1,260 字符、thinking 2,673 字符，child token 下界为 2,852。没有证据表明该输出改变了下一动作，因此只能记为一次成功调用，不能记为有效采用。live injection 共 220 次，其中 memory 70 次、orchestration 150 次；archive reads、compactions 和 context overflow 均为 0。3 个 Python 错误中的 1 个非决策错误及全部 47 个 completion-check 协议失败仍需保留在验收记录中。

**成本。** 226 条 usage 记录覆盖 222 个有计量请求。父 Agent 201 次尝试中 197 次完成、4 次失败，evolution 24/24，subagent 1/1。已知 token 为输入 7,834,288、输出 619,310（含 reasoning 560,951）、cache read 1,876,224，合计 10,329,822。cache write 为 0，cache-read rate 为 `1,876,224 / (7,834,288 + 1,876,224) = 19.3216%`。step 19、56、79、138 的失败请求没有成本，故总量是已知 token 下界；输出已经包含 reasoning，不能重复相加。summary 的 fold 计数为 139，实际 `kind=fold` 事件为 92，二者属于不同口径；另有 15 次 eviction，排除估算 3,585,328 token，不能把 eviction 与 fold 等同。

**实际路径与四层证据。** 本次实际路径支持工具创建、绑定调用和同一版本复用，`l2_state` 是唯一有重复调用证据的组件。记忆读取和编排注入均显示了暴露，但没有形成可追溯的行为改变；`reframer` 的 consult 没有证明结果影响下一动作。`ball_plan` 的零调用既可能是机会不足，也可能是代价过高，本轮无法区分，不能计为负收益或失败采用。功能正确沿用既有测试证据，并保留 4 个扩展失败与 12 个在基线复现的 Python 失败。全链路可达通过真实 AZ/Qwen、生产 Pi/bridge、官方 ARC、环境动作、演化、组件发布和绑定工具调用。自主采用仅对 `l2_state` 在该单局单次运行中有限成立，不扩展到其他组件或游戏。净收益未验证，因为缺少控制臂、无机制基线、matched-prefix 比较和独立重复。

Self-Harness 阶梯最高支持 **L1**。L2 需要新的真实 provider 证据证明常驻反馈明确改变了下一轮组件保存、调用或行动选择；当前黄色探针只是时间关联，不足以达到 L2。L3 未验证。下一次单一可证伪检查可采用相近游戏与预算，检查记忆或编排反馈是否在同一局内导致不同的后续保存/调用选择，并同时报告父子总成本和任务结果；该实验需要新的预算授权。C（父子通信与在线研究）和 D（压缩后认知连续性）继续保持开放。本次 `reframer` 调用没有行为改变证据，记忆与折叠也没有证明跨压缩恢复。既有脚本 smoke 的结论保留不变，本次真实运行只补充实际采用边界，不改写早先历史。
