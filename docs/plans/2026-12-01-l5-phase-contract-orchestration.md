# L5 设计：同一 Agent 的原生 loop 可编排策略层

日期：2026-12-01（Asia/Shanghai）。状态：**设计 v4 / TypeScript 本地实施中；实际 Pi 脚本接线通过，真实 provider 验收待运行**。
按 [开发流程](../development-workflow.md) 与 [变更模板](../templates/meta-harness-change.md) 记录。原设计阶段只授权设计；随后用户明确批准本会话实施，并授权 az / glm-5.3-flash 真实 ARC 测试，总上限 1,000,000 token（父子、cache、失败和在途请求合计）。未授权项目 commit/push。
关联：[薄 Outer Loop](./2026-11-28-thin-outer-loop-and-high-level-strategy.md) · [Prime P1–P4](./2026-11-29-layered-prime-alignment.md) · [系统性优化](./2026-11-30-qwen27b-cognitive-harness-systemic-optimization.md) · [延后待办](../deferred-research-todos.md)。

## 0. 设计纠偏与结论

用户最终澄清的目标是：**Agent 能修改自己的 loop 执行编排；Pi kernel 保有原生 agent loop，由 runtime 装载或编译 Agent 所写的 orchestration，接入该 loop，包括 prompt、skill、memory、tool、subagent 五类组件的策略。** 代码、原语或 config 的具体形式尚非用户指定。

此前三个方案保留为评审历史，不再作为实施依据：

- v1 的 JSON 阶段图以宿主预设图语义为中心，不适合作为本次默认创作界面。
- v2 只给逐 pass 返回字典的函数，没有说明它如何真正改变 Agent 的执行流程。
- v3 的生成器 `yield Turn(...)` 把主 Agent 当作被调用者，形成额外控制层；**撤销该架构**。不能再把它或 Python/@tool 绑定描述成用户要求。

**v4 的选择：可装载的原生 loop 策略模块。** Agent 以普通代码表达条件、状态迁移和组件选择，以短配置表达装配；runtime 将其编译为 Pi 原生接点上的有效策略。没有 `call_agent`、第二个主循环或新主会话。模块不是额外顾问：它的合规输出直接进入执行接点，不等待父模型再批准一遍。

这里的“可编排”不等于修改 Pi 引擎源码或任意注册插件。模型请求、工具协议、取消、事件排序和会话归属仍由 Pi 掌握；Agent 可以重写的是这些边界上**自己如何继续、带着什么工作集、哪些组件可用**。

## 一、问题与命题

### 1.1 当前事实与证据边界

本 worktree 核对的代码接点：

| 当前机制 | 限制 / 可复用接点 |
| --- | --- |
| [layered_loop.ts:41](../../demo/layered_loop.ts:41) 的 `CompiledLoopGraph` | 全局标量绑定，缺少按状态改变的组件装配 |
| [layered_loop.ts:53](../../demo/layered_loop.ts:53) 的 `advanceLoopGraph` | 阶段推进写死，Agent 不能重写条件 |
| [arc_layered_extension.ts:663](../../demo/arc_layered_extension.ts:663) 的绑定刷新 | 当前存在整图 `invalid_fallback`，需与新模块的原子激活区分 |
| [arc_layered_extension.ts:2852](../../demo/arc_layered_extension.ts:2852) 的启动装配 | 已有 state_tool、method 和 loop 信息通道，但不保证每个内部续行都重新触发 |
| [arc_layered_extension.ts:2903](../../demo/arc_layered_extension.ts:2903) 的 `context` | 每次上下文投影的关键接点；新装配必须进入实际 provider 输入 |
| [arc_layered_extension.ts:3078](../../demo/arc_layered_extension.ts:3078) 起的组件面板 | prompt/skill/tool/subagent 选择与模式硬编码混杂；展示不等于执行权限 |
| [arc_layered_extension.ts:3310](../../demo/arc_layered_extension.ts:3310) 的 `agent_before_settle` | 已在同一 Agent 内控制续行；可接有效 flow 策略，不需要外层 Agent runner |

既有 [Pi runtime layer](../../demo/pi_runtime_layer.ts) 和 [continuation adapter](../../demo/pi_runtime_continuation.ts) 提供原生接点、显式状态保存的复用先例，**不是 layered 已有本方案的证明**。仓库其他路径使用过 `pi.setActiveTools`，但其在目标 Pi 版本的动态更新时序仍需集成验证。

[Prime 验收记录](./2026-11-29-layered-prime-alignment.md) 曾报告 orchestration 注入 150 次、显式参与 0，代码工具有自主创建与成功调用。此处只引用历史材料，未重跑；这提示“展示到实际控制”可能断裂，**不能证明代码形式必然更优，也不能以没有显式调用判定所有被动组件未使用**。

### 1.2 窄命题、负担与推翻条件

**命题：** 当任务需要反复改变工作方式时，让 Agent 发布一个可执行 orchestration 模块，运行时在原生安全边界装载并直接应用它，能减少重复的阶段判断、组件切换和纪律复述；不另开主模型会话，不把每次装配变成父模型的新管理轮。

预期替代：固定模式路由、按模式猜 prompt、仅特定模式显示子代理，以及父模型反复手动换绑。任务判断仍由 Agent 编写的策略承担，runtime 不发明阶段或建议。

适用：阶段条件能从现有事实或 Agent 自建组件的输出表达，且剩余任务有复用空间。合理不使用：简单任务、证据不足、剩余预算不足，或默认策略已足够。不得强迫发布模块。

推翻：实际 provider 请求或执行可用性不变，则接线命题失败；普通运行不自主创作/使用，则采用未成立；有采用但任务质量下降或父子总成本超预定退化范围，则净收益失败。组件数、切换数不能充当收益。

### 1.3 范围与非目标

本次只交付设计。拟议实现覆盖 layered 路径的组件存储、策略求值/编译、Pi 接点、组件装配和证据链。域无关策略契约与 ARC 事实适配分离。

不修改 Pi kernel，不构建外层 Agent，不新增六类之外的组件类型，不更换 Qwen/provider，不拓展冻结旧 ARC/Auto-Research 路径。保持同模型子代理、`arc_action` 纯动作接口、现有观测表示，以及 `--no-context-files` 的 gameplay 隔离。不得读取游戏源码，不加入游戏专属判据；派生分析继续由 Agent 自建组件提供。

## 二、执行模型：改自己的策略，不调用另一个自己

### 2.1 三层职责

| 层 | 持有的职责 | 不可越界 |
| --- | --- | --- |
| Pi kernel | 同一会话的模型/工具循环、消息配对、事件、取消 | 不把这些交给 Agent 的策略模块重实现 |
| Runtime adapter | 采集事实、运行策略、校验版本与资源、装配、绑定、记账、失败恢复 | 不根据自然语言猜该换什么阶段或该 consult 谁 |
| Agent orchestration | 代码中的状态迁移、五类组件选择、可选续行和局部预算 | 不能改权限上限、主预算、系统约束或制造环境事实 |

最外层资源约束 → Pi 原生执行 → 已激活策略 → 组件装配/执行，是约束关系，不是多个互相调用的 Agent。

### 2.2 从创作到下一轮的具体路径

1. Agent 用现有 `reflect_component(kind="orchestration", op="define"|"redefine"|"restore")` 提交策略源码；不再把编排伪装成 tool。
2. Runtime 做语法/入口/契约验证、精确版本引用解析和无副作用试运行。通过的候选等待下一个安全边界；失败回执直接回到发布调用，原有效版本不变。
3. 原生边界到达：runtime 固化事实快照，运行策略，验证并编译出 `EffectivePolicy`。状态与有效策略原子提交。
4. 下一次 `context` 投影使用该策略；原生工具 schema 与 Python 内部绑定分别更新；工具执行入口再次校验权限和版本。
5. 同一 Pi Agent 继续，原有模型请求/工具响应链保持不变。没有新的“调用主 Agent”事件。
6. 真实工具结果、pass 收口等产生下一次事实事件；策略据此更新。策略改写和组件结果都进入原有演化材料，而不是另开监督 Agent。

**安全边界：** 当前工具批次全部结束，且下一次请求尚未构建。新版本不能更改在途调用的语义。若候选在工具中发布，仅排队；取消/终态期间不得激活后再自动续行。

### 2.3 接点与粒度

| 原生/现有接点 | 新职责 | 边界 |
| --- | --- | --- |
| 发布回执与组件变更 | 验证、候选排队、精确依赖标记 | 不在发布函数中递归启动一轮 Agent |
| `before_agent_start` | 会话/任务初始化、恢复显式状态 | 不能假设每次 provider 请求都会触发 |
| 工具执行前后 | 执行前强制权限；批次后形成结果事件 | 工具结果仍回原 tool_call，不伪造消息 |
| `closeLoopPass` | 生成完整 PassResult，供状态迁移使用 | pass 不等于每个模型 turn，动作批次也不等于 pass |
| `context` | 以已提交的有效策略物化当前工作集 | 每请求幂等投影；不重复推进策略状态 |
| `before_provider_request` | 对最终 schema/上下文版本做一致性核验与遥测 | 不与 `context` 重复追加同一内容 |
| `agent_before_settle` | 在 Pi 允许的条件下应用 continue/settle | 不绕过现有终态、错误、length 和资源路径 |

给事件分配单调序号。每个事件只提交一次 reducer 转移；同一请求多次投影不得重复迁移。工具批次结束事件可以更新组件策略，pass_closed 才更新 pass 计数。并行工具完成先按宿主确定的稳定顺序归并，不以竞争完成顺序改变策略。

## 三、Agent 侧表达与宿主编译

### 3.1 形式选择：短代码 + 配置，不预设语言信仰

推荐第一版采用**受限执行环境中的普通 TypeScript 策略模块**（用户于 2026-12-01 书面评审后指定 TypeScript）：条件和状态用熟悉的 `if`/函数表达，组件策略用类型明确的对象表达；宿主本身是 TypeScript，可共享契约。Agent 无需学图 DSL，也无需获得宿主插件权限。Python 不作为本版创作入口，orchestration 也不归入 tool。

宿主先用固定版本 TypeScript 编译器检查契约和诊断，再将编译所得 JavaScript 交给受限解释器。TypeScript 编译不是安全边界，不得直接 import 源码到宿主；类型、编译产物和源码 hash 的关联纳入版本记录。仅允许 ABI 的 type-only import；拒绝运行时 import、外部模块、动态加载及宿主对象。编译器和解释器均需资源上限。具体依赖与 Windows 运行能力在第一实施切片检查，不假定现有工具链已支持。

拟议源码入口（以下全部为新契约，非现有 API）：

```typescript
import type { LoopEvent, LoopView, PolicyResult } from "@harness/orchestration";
type State = { phase: "review" | "execute" };
export function initialState(): State { return { phase: "review" }; }
export function reduce(event: LoopEvent, state: State, view: LoopView): PolicyResult<State> {
  // 返回完整下一状态及完整策略，不是增量 patch。
  return { state, policy: { use: {}, flow: { onSettle: "inherit" } } };
}
```

- `event`：`activated`、`tools_completed`、`pass_closed`、`level_changed` 等带稳定 id 的事实事件；每种事件有明确版本化 schema。
- `state`：上一已提交的 JSON 状态副本；不得依赖全局变量、时钟、随机数或进程内栈。首版候选大小上限 8 KiB。
- `view`：预算、当前 pass、lastPass、现有组件版本索引及已授权取得的事实/组件输出。无 runtime 对象、文件系统或 Pi API，不内置运动/区域等玩法分析。
- 返回值：完整 `state + policy`。错误不提交任何一部分。空选择明确表示不注入该类；字段省略的含义由 schema 固定，不能靠上次隐含残留。
- `flow.onSettle` 为 `inherit|continue|settle`；只在 Pi 可续行边界消费，不从 reducer 内发模型请求。`settle` 不宣称任务成功。

这仍有边界数据协议——所有安全宿主都需要——但关键不在字典形式，而在**Agent 写出的条件程序拥有真实的执行策略，宿主只做确定的适配与限制**。与 v2 的区别必须由实际接线证明，不能靠换名称。

### 3.2 具体示例：同一会话换工作集与动作窗口

下列组件名只是通用示意，运行时不会预置这些方法或强迫创作。发布前必须解析为真实组件版本；示例不含子代理自动调度。

```typescript
import type { LoopEvent, LoopView, PolicyResult } from "@harness/orchestration";
type State = { phase: "review" | "execute" };
export function initialState(): State { return { phase: "review" }; }

export function reduce(event: LoopEvent, prior: State, view: LoopView): PolicyResult<State> {
  const state = { ...prior };
  if (event.kind === "pass_closed") {
    const r = view.lastPass;
    if (r.failures > 0 || r.no_progress) state.phase = "review";
    else if (r.new_states > 0) state.phase = "execute";
  }
  if (event.kind === "level_changed") state.phase = "review";

  const reviewing = state.phase === "review";
  return {
    state,
    policy: {
      use: {
        prompt: reviewing ? ["verification_discipline"] : [],
        skill: reviewing ? ["test_current_hypothesis"] : ["confirmed_method"],
        memory: reviewing ? ["current_hypothesis", "counterevidence"] : ["current_plan"],
        tools: {
          prefer: reviewing ? ["inspect_state", "test_transition"] : ["execute_method"]
        },
        subagent: { offer: reviewing ? ["reframer"] : [] }
      },
      flow: { onSettle: "inherit", maxActionsPerPass: reviewing ? 6 : 12 }
    }
  };
}
```

一次实际时序：pass 结果有失败 → reducer 提交 review 状态 → 下一请求真的带入指定 prompt/skill/memory，工具目录前置对应项，动作窗口收紧 → Agent 自己选择工具或 consult → 结果进入原 pass 统计 → 下次 reducer 判断。不是展示“建议 review”后再要求父模型手工重配。

示例的 `prefer` 只排序，不禁止其他工具；`offer` 只使子代理可发现，不发生模型调用。策略可以收紧执行可用集合，语义见下一节。示例不是“执行阶段天然正确”的方法提示，也不预置到 gameplay 系统提示。

### 3.3 编译结果与组件级生效语义

`EffectivePolicy` 是宿主内部产物：策略/状态版本、事件序号、精确组件版本引用、投影计划、执行绑定、有效资源限制、降级原因。它不是 Agent 要手写的第二份图或表单。

| 类别 | 策略输出怎样真正生效 | 不代表什么 |
| --- | --- | --- |
| prompt | 选定版本进入下一实际 provider 上下文；受宿主 prompt 预算/优先级限制，去重并标记来源 | 不能覆盖不可变 system、安全或环境规则 |
| skill | 选定内容进入当前方法工作集，复用 skill 准入；超出投影预算的内容用准确 ref 按需读取 | 已展示不等于遵循；读取不等于收益 |
| memory | 选定条目进入当前工作集，保留反证与来源；压缩后按版本恢复 | 不删除历史，不屏蔽 canonical observation、预算或必要失败 |
| tool | 分开处理 native schema、Python 内部绑定、目录偏好，详见下文 | 目录排序不是激活，激活不是调用 |
| subagent | `offer` 控制发现面；显式 consult 沿现有同模型调用路径执行 | 不由宿主猜测需要 consult，不因 offer 记一次使用 |
| orchestration 自身 | 已激活版本在原生事件上执行，产物消费于上述接点和 flow | 不是新的组件类型，也不是组件面板里一段闲置代码 |

**工具策略分三层，不能用一个名字列表冒充全部控制：**

1. `tools.nativeAllow`：可选的 Pi 原生工具名集合，与宿主固定权限取交集；更新真实请求 schema，并在执行入口强制检查。既有 host-required 工具/恢复通道不能被策略移除，原因可见。动态 schema 时序必须由 Pi 集成测试确认。
2. `tools.componentAllow`：可选的 Agent-authored Python 工具组件集合；更新 Python 内部可调用绑定，在调用入口验证版本。它不等于创建一个 Pi 原生 schema。传递依赖也需受同一集合约束；不得只隐藏目录却留下别名可调用。
3. `tools.prefer`：已可用组件的目录排序，**软偏好**，绝不隐式变成 deny。字段省略继承宿主默认可用集合，显式空集合表示不开放可选组件。

Flow 的 `maxActionsPerPass` 不能与单次调用的 `max_batch/maxActionsPerCall` 混用；分别与相应宿主上限取交集，并保证单批次不越过剩余 pass 动作窗口。策略可调整局部窗口，但不能提高整任务动作、时间、费用、迭代和 idle 上限。首版不增加 phase-specific 自动 state_tool/completion_check 调用，现有绑定保持；减少一次扩展带来的新自动计算成本。

**子代理首版不新增 schedule 字段。** 允许显式调度是后续独立范围：必须由 Agent 明确写出调用、问题、去重键、成本界限和结果路由，不能从 `offer` 推导。这一版通过已有 consult 的可发现性和上下文策略调度 subagent，不声称实现全部自动子工作流。

### 3.4 装载与隔离选择

禁止 `eval`/`new Function` 在扩展宿主中运行源码，禁止把任意 Agent 模块 import 成 Pi 插件。推荐隔离解释器（如 QuickJS 类嵌入式引擎），只注入 JSON 事实与最小确定性标准能力，禁用 I/O、import、RPC、网络和宿主对象，设置内存/指令或时间限制。外层任务取消必须能终止求值。

**新增依赖、Windows 可用性、许可证、超时中断与内存限制尚未验证，是实施前技术检查，不是现有能力。** 若候选引擎不能可靠中断/隔离，暂停该切片并报告，不能静默退回宿主 eval。首版 TypeScript 策略的只读纯函数限制是权限边界，不是给 Agent 新造一套控制流 DSL。

发布期试运行只能证明若干输入下的契约正确，不证明所有分支安全或策略有效；每次执行仍需限制和验证。现有 Python `forbid_actions` 是动作保护，**不是 CPython 安全沙箱**，不能拿它替代此边界。

## 四、版本、状态、失败与恢复

### 4.1 创作归属与原子激活

源码属于 orchestration 组件，复用 `reflect_component`、版本、SHA-256、scope 与生命周期；无需先创作 tool 再写绑定。现有 orchestration 800 字符容不下源码：拟对 `format="loop-policy-ts-v1"` 使用独立上限（初始候选 12 KiB），旧格式仍维持旧限制。新增 format/大小规则必须实现，本文不假定已支持。完整源码按需读取，不常驻全部注入。

激活记录绑定：`orchestration id/version/hash + dependency versions + policy ABI + state revision`。单一有效 orchestration 不变。普通组件名在候选阶段解析为精确版本；不能在运行时静默漂移到最新版本。

- 新候选无效：维持旧版本，发布失败原因；不覆盖已验证执行策略。
- 依赖被更新：标记候选需重编译，下一安全边界验证后整体切换；旧有效依赖若被撤销/隔离，立即禁止其新调用，转入安全默认策略。
- 可执行/安全相关引用缺失：拒绝候选整体激活。纯 `prefer/offer` 的缺项可局部忽略但回执明确。不能让缺失 skill/prompt 被静默当作已装配。
- 新版本首次激活默认运行 `initialState()`；restore 同样重新初始化。旧状态只在**同版本、同 scope、完整性通过的恢复**中继续使用。首版不增设任意状态迁移函数。

### 4.2 显式状态与连续性

使用 Pi session 的版本化记录持久化策略状态、事件游标、有效策略和依赖快照，可复用 continuation store 的乐观版本模式，但不得重复注入两个“权威状态”。写状态失败则不提交新策略。重启/重放读取已提交记录，不重跑已消费事件，不重复执行工具或 consult。

关卡切换遵守既有 scope/probation 规则，不自动把上一关活跃状态带到新关。恢复策略不能自动恢复行动权限。压缩后只注入短状态和必要工作集，不常驻完整代码；后续实际 provider 输入与行动是否保留认识，仍需独立验收。

### 4.3 安全优先级与硬停止

优先级：权限/取消/环境终态/总资源约束 → 既有 pass 闸门与错误路径 → 已激活策略 → 默认选择。策略的 `continue` 不是无限续行许可，`settle` 也不是完成证明。

保持现有 `closeLoopPass` 顺序：先调用 completion_check、归一化完成/进展，随后 [evaluateLoopChecks](../../demo/layered_loop.ts:218) 按 completed、budget/time、max_iterations、no_progress 判定。本文不将其误写成“四闸门先于 completion_check”。策略收到该结果不能修改它，不能用错误回退复活已停止的任务。

现有 discovery/reframe 规则不能统称“安全层”。实现时逐条分类：真正资源/权限规则保留；阶段选择和展示启发式由有效策略取代，默认路径保留原行为。禁止旧的硬编码 mode 在后台覆盖 Agent 状态却不留证据。

### 4.4 异常、熔断与退出

求值异常/超时/非法输出：本次状态不变，记录失败并将下一允许执行段交给确定的默认策略；权限和硬停止仍优先。候选默认连续失败阈值为 3，达到后停用该版本，直到明确 revise/restore/重新激活；阈值是待测试的工程选择，不是游戏奖励。

运行状态恢复与策略版本恢复分开记账。停用、retire、scope 过期或依赖撤销都使未来执行回默认路径；既有环境历史、已花预算和模型已知信息无法撤销。默认路径本身是原有单 Agent 策略，不启动替代 Agent，不隐式 consult。

## 五、进入回路、反馈与成本

### 5.1 无悬空产物闭环

| 产物 | 不请自来进入哪里 | 替代什么 / 如何反馈 / 何时退场 |
| --- | --- | --- |
| 有效组件投影 | 下一 `context` 和真实 provider payload | 替代模式猜测/手动切换；记录实际注入版本，策略下一事件可换掉 |
| 工具可用策略 | schema 更新、Python binding 与执行前验证 | 替代只改目录的假控制；真实调用关联版本，回退即解除可选限制 |
| flow | 原生 settle 边界与动作窗口检查 | 替代固定局部窗口；记录继承/续行/停顿及宿主覆盖原因，终态失效 |
| 显式策略状态 | 恢复记录与短 loop 状态行 | 替代反复 prose 重建；后续事件更新，scope/版本变化按规则重置 |
| 错误和使用证据 | 发布回执、现有演化 dossier、按需 `loop_state` | 替代父手动查散日志；不另加常驻 reviewer，修订/恢复后旧故障摘要退出热上下文 |

最小热上下文仅显示当前策略版本/状态摘要、实际选择与必要降级；契约、源码、目录手册按需读取。不把开发流程或本设计塞进 gameplay prompt。

### 5.2 采用和效果的可观测边界

拟记录 `policy_candidate/activated/evaluated/applied/error/disabled`，每条关联事件、状态 revision、组件版本、请求/调用 id、资源覆盖与耗时。日志只保存必要差异/精确 refs，避免每次复制完整工作集。

分开统计：

- authored / valid / activated：创作、合法、激活，均不是使用收益。
- shown：实际 payload 注入或可发现面出现；native schema 与 Python binding 另记。
- acted on：有效策略真的改变装配/权限/flow；工具成功绑定调用、subagent 经 consult、skill 经 read_component、prompt/memory 实际注入分别遵守组件使用口径。
- changed the action：需检查后续真实语义选择与结果；仅有阶段切换后进展不能证明因果。无法归因写“不确定”，必要时授权 matched-prefix fork。
- justified non-use：机会分母、剩余预算、简单任务等理由来自轨迹审阅，不由 runtime 猜测价值。

### 5.3 新增、替代与首次获益路径

新增一个受限策略求值器、内部 ABI、组件源码格式与大小规则、原子状态/版本记录和接点适配；不新增常驻 worker、第二个主模型通道、每轮审批或强制创作义务。常驻 prompt 仅需短发现提示，详细代码契约按需提供。

首次路径：Agent 识别复用机会 → 用一次 reflect 发布/更新 orchestration → runtime 自动验证并在安全边界激活 → 下一真实请求/执行生效。编译失败则原调用回执，不额外召集管理 Agent。已有 Agent 编写/修订/恢复的成本仍计入，不能宣称“父决策归零”。

目标是求值与装配不额外调用模型，但工程求值 CPU、隔离器启动、序列化、prompt/schema/cache 变化、维护以及已有演化/consult 都非零成本；尚未测量。需记录父及所有 child 的 token、墙钟、计算时长、管理轮和首次有效行动延迟。新版/默认路径的成本差异按运行证据报告。

## 六、实施切片与比例化验证（不是已获实施授权的计划）

| 切片 | 改动入口 | 必须取得的免付费证据 |
| --- | --- | --- |
| S1 契约与隔离可行性 | 拟新建 `demo/layered_orchestration_policy.ts`；组件 format/限制；隔离依赖检查 | 合法代码、非法输出、资源中断、禁止 I/O/宿主访问、状态上限；Windows 可用。失败就暂停，不宿主 eval |
| S2 原子激活与恢复 | `arc_layered_components.ts`、目标 extension 的候选/状态适配 | 依赖精确版本、无效候选保持旧版、在途调用版本固定、重启恰好一次、scope/probation、撤销/熔断 |
| S3 同 Agent 原生接线 | `arc_layered_extension.ts` 的 context/provider/settle；Python 内部绑定入口 | 同一 session/父调用链；不同事件能改变实际 payload、schema、绑定、窗口；内部续行也更新，投影不重复推进状态 |
| S4 证据与文案 | 演化 dossier、runner 产物、按需说明、相关 prompt 测试 | 可从发布追到后续调用与结果；默认路径回归；无强制创作或额外主 Agent |

必须覆盖：策略无限循环/抛错；组件退役；空集合与省略区别；软偏好不误禁用；Python 别名/依赖绕过；取消/预算耗尽时 continue；length/error 路径；工具批次中发布；重复 hook；版本恢复；压缩后装配；简单任务未创作时现行行为不变。既有缺陷与新增差异分开报告。

相关文件检查沿现有 Node/Python 测试约定选择；具体用例在书面实施计划中确定。thin smoke 只能证明其覆盖路径，**不能替代 layered 新入口的实际 runner/Pi/bridge 接线测试**。foundation smoke 已知 `system_chars <= 3000` 失败须如实标明，不能用该已知失败掩盖新增错误。本机 Bash relay 不可用；本次未运行任何测试。

保持既有 prompt 回归锚点，如 `Executable-first offloading`、`revised AT MOST 2 times per level`、`Harness slots (active)`、`## ACTIVE HARNESS`、`work/model.py` 和 `Boundary rule (LEVEL_COMPLETE): use at most 1 python_inspect call`。不机械复制旧文案中已被本设计撤销的 program/yield 接口。

## 七、运行前实验协议（2026-12-01 授权后的执行登记）

本轮是探索性普通运行，不是净收益对照。模型 az / glm-5.3-flash，openai-completions，provider-default reasoning（不传 thinking 档位）；保留既有 profile 标识 qwen27b-harness，但父、consult、evolution 均使用同一实际 GLM 模型。实际 Pi 固定 0.87.0，真实 ARC bridge/SDK，初始任务沿现有 preset 选择 su15，不读取其源码、不提供策略提示。

- 预登记根目录：`runs/l5-real-az-glm53flash-01`；代码为本 worktree 未提交状态。
- 最多一条普通运行；总上限 1,000,000 provider-reported token，包含 cache 与所有 child。并发请求先在共享 ledger 预留，未知用量停止后续准入，在途预留不释放；失败请求不按零处理。主请求采用每序列化 UTF-8 byte 预留一 token，加输出/图像/窗口 margin，child 对完整上下文和输出预留。此为保守准入，不宣称 gateway 账单精确上界；若 provider 不报告可靠 usage，停止且保留未知。
- 墙钟 3600s、动作 300、单回复 8192 token、idle timeout 300s；`benchmark_only=false`，不得走清除预算的 benchmark 模式。不因接线失败自动重启真实运行；失败片段占用本次授权。
- 普通任务 prompt 不要求创建 orchestration、不注入开发规范；主变量为 TS 策略入口可用，其他既有机制保留。未设置独立比较臂，净收益保持未验证。
- 采用判据：模型自主发布合法模块，安全边界激活，在后续实际输入/执行中使用；创建/展示/执行/覆盖分别报告。未创建时审阅可见机会与合理非使用，不用调用配额补足。
- 停止：胜利、动作/墙钟/token/窗口准入、未知用量、现有失败恢复耗尽；取消与未完成流保留。预算外不继续。gateway 拒绝 model 或输入模态时记录环境失败，不偷偷换模型。
- 结果报告：TASK/ADAPT、组件 Created→Shown→Called→Covered、父子合计及未知用量；单次结果不宣布净收益或泛化。比较性实验、held-out 与认知连续性质量仍未验证。

以下原设计协议保留为未来比较实验提案，未授权额外样本：

目标先证全链路，再检验自主采用与净收益；ARC post-run 接受时使用仓库 self-harness acceptance skill/guide，不以设计自评替代。

- **主要因素**：当前扁平 LoopSpec/固定策略为基线；新模块策略可用为实验臂。其余 prompt、模型、reasoning、工具、预算等固定。新版未绑定策略时需与基线保持默认行为。
- **provider/environment**：目标是现有 Qwen27B/Pi 配置，实际 provider、模型 id、Pi pin、推理档位和 runner revision 尚未登记；不引入更强的在运行模型。
- **样本与顺序**：先将显式探针单列为接线；普通运行做机会/采用判断。探索候选为每臂 2 次交错运行，再在未调参留出任务做独立确认。不得读游戏源码或按名字写规则；样本不足不称泛化。
- **预算授权前置**：总费用/父子 token、每臂墙钟、动作与独立运行数尚未获用户授权。实施后、真实运行前必须填成数字并得到批准；未批准不运行。遇 environment_error、取消或持续 length 截断按既有止损路径停止，失败片段入账。
- **指标**：任务完成/有效进展、动作及失败；重复重扫/手动切换；自主采用漏斗和合理不使用；父+演化+consult 总计算与延迟、管理轮、连续性。
- **判定**：接线要求有效策略对应实际请求/执行差异且无第二个主 Agent；采用要求普通 provider 运行自主创作并产生有效使用，显式要求创作的 probe 不计。净收益要求任务质量不超预先允许的退化且总成本在预定范围内改善。质量容差、成本改善阈值必须在确认运行前固定，目前**未定，不能据此宣布接受**。
- **负例**：不值得编排；错误/过时策略；长时间无进展；缺失引用；预算不足；工具 schema 与 Python binding 不一致；state 恢复成功但认识丢失；频繁切换但无任务收益。
- **失败后的下一因素**：沿创作→激活→应用→真实使用→任务结果定位断点，一次只改一个主要因素；不同时加提醒、worker 和强制门禁。

## 八、证据状态与交付决定

### 2026-12-01：对齐 Qwen 最新基线

- 用户要求不再以落后的实现 HEAD 为基线。重新 fetch 后，`origin/codex/qwen27b-cognitive-harness` 为 `b5cece8`，相比旧基线 `f4fd082` 前进四个提交。本地集成分支为 `claude/l5-on-qwen27b-cognitive`，HEAD 位于 `b5cece8`，L5 改动仍为未提交工作区；没有推送或付费运行。
- 用唯一命名的 stash 按 SHA 保存并恢复 tracked 改动，保留恢复点、不 pop；未跟踪的实现文件、日志和运行产物保留原位。解决 extension、Python、扩展测试、真实启动器及 backlog 五个文件的冲突。
- 冲突取舍：同时保留 CognitiveCore 与 L5 coordinator；Python 所有相关请求同时携带 `active_discovery` 与 `tool_bindings`，包括上游新增的 `runStateTool`；保留 observation-offload 的受限工具集与 adapter evolution prompt，再包入 L5 子请求预算。启动器采用上游通用 `run_options` 和 benchmark/budget 冲突检查，避免重复关键字并保留 L5 限额转发。
- 联合功能检查：`l5-qwen-alignment-node.log` 为 338/338；新增显式 state-tool 读取、收窄权限、恢复权限的集成回归为 1/1（`l5-qwen-state-tool.log`）；layered Python runner/预算/evolution/experiments 为 34/34（`l5-qwen-python-regression.log`）。策略与子预算模块的 TypeScript 检查输出为空（`l5-qwen-typecheck.log`）；未据此声明整个仓库类型检查通过。
- 实际 Pi + 脚本 provider smoke 在 `runs/l5-qwen-alignment-smoke-01` 通过，共 26 个请求（`l5-qwen-smoke.log`）。功能与脚本接线不能证明真实 provider 自主采用或净收益。A/D 的适配器边界及连续性、B/C 父子成本事项保持开放。

以下表格和交付段落保留设计阶段记录，不代表本次实施后的最新证据。

| 层级 | 状态 | Provider / environment | 结论边界 |
| --- | --- | --- | --- |
| 功能正确 | 未验证 | 无；本次仅设计 | 未实现求值器/ABI/权限与恢复 |
| 全链路可达 | 未验证 | 无 | 现有 hook 是接点，不是本方案接线证据 |
| 自主采用 | 未验证 | 无 | 历史采用数字不验证新版 |
| 净收益 | 未验证 | 无 | 无新版成本或任务对照数据 |

**本次交付：** v4 设计修订；明确撤销外层 call-agent/generator 控制，采用同一 Pi Agent 的可装载策略层。运行时未变，未提交，未跑付费或免付费实验。用户已认可设计并指定 TypeScript。[实施计划](../superpowers/plans/2026-12-01-typescript-native-loop-orchestration.md) 已编写，待评审与选择执行方式；尚未进入实施。

**下一可证伪检查：** 在同一 Pi session 中发布一个仅收紧动作窗口并更换一个真实 prompt 的策略；内部续行后的实际 provider 输入和执行窗口必须同时改变，重复 context 投影不得再推进状态，预算耗尽时 continue 必须被拒绝。脚本 probe 仅证功能/接线，不证采用。

**关联未完成 backlog：** [A–D 清单](../deferred-research-todos.md) 中 A 的 adapter 边界直接对应策略 ABI 与 ARC 事实分离；B/C 的子研究、父子通信仍未被 offer 策略解决，自动调度在本版范围外；D 的压缩连续性要求检查后续实际决策，不因状态存盘就完成。本文未勾选任何 backlog 项，也未以设计文件替代其证据。
