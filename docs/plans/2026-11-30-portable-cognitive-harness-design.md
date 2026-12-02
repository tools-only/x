# Qwen cognitive harness 的通用打包与跨 benchmark 迁移设计

## 2026-12-01 第三轮超时诊断与当前复测

上一失败样本的最后脱敏事件是第三轮 `toolResult`，随后 300 秒内没有 `agent_settled`；仍无法分辨慢 provider 与 Pi 阻塞。为保留可证伪的下一证据，CL adapter 每五秒最多记录一次 `message_update` 心跳累计数，不保存内容，并在失败产物记最后脱敏事件；以前会丢弃全部流式更新。`system.timeout` 由 runner 明确传入，当前复测值 600 秒，外层仍为 3600 秒；这改变等待预算，不是声称修复 provider 延迟。定向 Python 测试 7/7 通过，安装后的 dry-run 确认参数生效；`git diff --check` 通过。

真实运行 `cognitive-20261201-144430-8b3aa769` 在 449.063 秒正常结束。控制台/manifest 位于 `D:\clbench-qwen-cognitive-https\results\blind_spectrum_monitoring\bounded\cognitive-20261201-144430-8b3aa769\`，完整 trace/artifact 在相同任务的 `traces\cognitive-20261201-144430-8b3aa769\`。六次 stateful 与六次 stateless baseline 全部完成；stateful reward +1.6970、score 0.2828，baseline +1.2814，单次 gain +0.4156。它是本地非官方六 scan 诊断，不是官方 default 成绩；单次正 gain 不证明净收益。父子 artifact 记 22 次完成调用、input 62992、output 5703（reasoning 1360 已包含）、未知用量 1 次；CL 输出 172631+ tokens（部分）与估价 `$-0.008142`，不得当作 provider 账单或与 artifact 口径相减。

ADAPT 一次定义 memory，两次 no_change，两次 incomplete（一次明确 provider Request timed out）；TASK 四次 `reflect_component`、六次 `submit_response`，仍**没有自主发布或调用可执行 Python tool**。reasoning projection 开启但事件数 0/effective=false；结算六次可达。由此四层分别是：定向功能通过；真实 task/receipt/memory/ADAPT 链路可达但两次 ADAPT 未完整；可执行自进化自主采用失败；净收益未验证。提示补齐角色合同并未让本诊断机会形成 Python 工具，下一步应检查 TASK 是否将重复数据处理视为值得编码，以及模型实际可见的工具表面与成本，而不把提高 timeout 当作自主创作修复。A/C/D 延后事项继续开放。

## 2026-12-01 长公开提示修复后的真实诊断（失败样本）

固定 `D:\autoresearch_pi_project\.env`、真实 `gpt-5.6-sol`/medium、reasoning projection、action-cycle settlement、Prime P1–P4、ADAPT；在非官方 `blind_spectrum_monitoring/cognitive_diagnostic_six` 上运行六 scan stateful 加六实例 baseline，单 worker、3600 秒外层上限。`cognitive-20261201-141815-3f89263e` 在 827.265 秒以退出码 1 结束；第三次 `respond` 等待 Pi turn 超过 adapter 的 300 秒上限。`D:\clbench-qwen-cognitive-https\results\blind_spectrum_monitoring\bounded\cognitive-20261201-141815-3f89263e\manifest.json` 和相邻 `console.log` 保存终态；`results\blind_spectrum_monitoring\live\cognitive-20261201-141815-3f89263e\run_1.json` 只有前两次互动；`results\blind_spectrum_monitoring\artifacts\failed_cognitive_diagnostic_six_cognitive-20261201-141815-3f89263e_run0_20261201_142531\artifacts.json` 保存失败时的脱敏事件时间线。无完整任务结果或 gain，不能把本次当成负分。

此前对 ADAPT dossier 的修复保留完整当前公开 task/receipt，只截短 recent events 里重复的 prompt/feedback；长 prompt 回归与相关 Node 定向测试 20/20、Python adapter 测试 6/6 通过。复测中公开 receipt、同模型 ADAPT、memory 修订和结算在头两次互动可达；ADAPT 两次读取 memory 后 `no_change`。第三轮 Pi 最后记录 assistant `toolUse`、工具结果以及后续 `toolResult`，没有终局 `agent_settled`；进程当时未退出，stderr 未见内容。既可能是 provider 请求等待，也可能是 turn 内其他阻塞，现有脱敏时间线不能归因。失败 artifact 记父子完成调用 8 次、input 11347、output 1268（reasoning 163 已包含）、未完成/未知用量至少一次。零 Python 发布与语义调用，不能称核心可执行自进化机制已由真实模型采用；projection 仍无 effective 事件。

为使已有 Agent 自主角色接口可发现，在 CL task prompt 补上 `@tool(role="digest"|"checker")` 的入参、产物与边界，以及 probation 试用语义；保留“不创建组件”作为有效选择，不新增强制门禁。这项提示发生在上述失败**之后**，只有安装与定向测试证据，尚无真实 provider 效果。本轮不因失败就提高 300 秒超时或重跑付费实验；下一窄检查需保留 Pi 请求阶段和暂停时长的脱敏诊断，辨别第三 turn 是否为外部请求超时，再在相同上限内检查自主发布/后续调用/公开反证修订。四层：功能定向通过；全链路头两次互动通过但整段失败；自主采用 executable tool 未观察；净收益未验证。A/C/D 延后事项保持开放。

## 2026-12-01 公开动作证据路由后的真实复测

同一安装 checkout 的非官方 `blind_spectrum_monitoring/cognitive_diagnostic_six`，使用 `D:\autoresearch_pi_project\.env`、真实 `gpt-5.6-sol`/medium、单 worker，六次 stateful scan 加六次 stateless baseline，3600 秒外层限时。运行 `cognitive-20261201-140048-4ea4f281` 退出 0、耗时 372.906 秒。控制台与 manifest：`D:\clbench-qwen-cognitive-https\results\blind_spectrum_monitoring\bounded\cognitive-20261201-140048-4ea4f281\`；轨迹与组件产物：同任务 `traces\cognitive-20261201-140048-4ea4f281\`。六次结构化提交均得到 `executed` 公开回执；stateful reward +1.6970、score 0.2828、baseline +1.2814、gain +0.4156。它不是官方 default 成绩，也不是独立重复对照的净收益估计。

新路由在真实响应中携带已提交 action，并与下一公开 receipt 配对；此前定向测试覆盖 `submitted_action` 及 pending 清理。本次 ADAPT 在四个边界读取同一 memory 后自主选择 `no_change`，第五个边界 provider 请求超时，记录 `error`、`incomplete` 与未知 usage；因此不能把五个 ADAPT 全部视为正常审阅。TASK 自主定义/修订 `memory/band_scan_0822_persistent_map`，四次跨 scan read；`pi_tool_calls` 为 `reflect_component` 6 次、`submit_response` 6 次，**无 Python 工具发布或调用，也无 digest/checker 试用**。memory read 不证明决策因它而改变。action-cycle settlement 实际生效；reasoning projection 与 Prime P1–P4 开启，但 projection 事件仍为零、effective=false。

CL-Bench 报 23 calls、至少 189682 tokens，定价部分缺失（`$0.000000+` 不是零费用）；artifact 父子口径为 23 calls、已知 input 75318、output 5180（其中 reasoning 1060 已包含），另有一次 ADAPT incomplete usage。不能把该次未知请求记作零，也不能把两种统计口径相减作为节省。公开 action 缺口补齐后仍没有可执行组件，下一步应定位模型为何将跨 scan 匹配保留为文本记忆，而非假定角色接线已产生自主采用；不强迫发布以冒充自进化。

四层结论：定向功能与之前 mock 接线已通过；真实 provider 的任务、公开结算、ADAPT 和 memory 生命周期可达，最后一次 ADAPT 超时；自主采用仅证实 memory 创建/修订和读取，**可执行组件闭环尚未跑通**；净收益未验证。A（跨 adapter 边界）、C（父子总成本）、D（投影后的认知连续性）、通用 EvidenceRecord、独立 bundle 和 ARC/CL 同核生命周期仍开放。此次只变更公开证据路由这一主要因素，没有依据单次正 gain 宣称优化有效。

## 2026-12-01 频谱任务真实诊断与公开动作证据

先前 poker 负收益且零 Python 工具；本轮改用有重复观测与累积估计机会的 blind spectrum monitoring，检查“机会→Agent 自主发布可执行组件→跨 scan 使用→反馈修订”。判别条件是普通运行中自主发布和语义调用（不能以 memory 创建代替）；六次短诊断不验证官方 90-scan 泛化或净收益。预算为同一 `.env`、真实 `gpt-5.6-sol`/medium、单 worker、最长 3600 秒、stateful 六 scan + 六次 stateless baseline；无 token 上限。负例允许仅记忆或不创作，公开反馈不提供单次正确性，不能从分数倒推给 Agent。

本机官方 `default` 冻结 corpus 缺失。没有制造或读取其隐藏真值；在 CL-Bench 安装 checkout 单独加 `cognitive_diagnostic_six` 本地 schedule（`five_ch_wide`、seed 42、六 scan、无 corpus），经 dry-run 和真实 task.reset() 检查。它是非官方诊断，不能拿分数对比 `default`。同时将有界 runner 的 artifact 路径改为按任务归档。

真实 provider run `cognitive-20261201-133910-cef3e813` 正常结束，414.89 秒；控制台/manifest 在 `D:\clbench-qwen-cognitive-https\results\blind_spectrum_monitoring\bounded\cognitive-20261201-133910-cef3e813\`，trace/artifact 在同任务的 `traces\cognitive-20261201-133910-cef3e813\`。六次提交均有 executed settlement；stateful reward 1.5925、score 0.2654，六次 stateless baseline reward 1.2814，gain +0.3111。CL-Bench 报 20 calls、196273 tokens、系统估价 $0.153162；artifact 父子口径另记 20 calls、input 91903、output 6834、reasoning 1082（reasoning 已含在 output）、未知用量 0。两口径统计不同，不能相减推断节省。

五次同模型 ADAPT 自主创建及反复修订 `memory/persistent_band_occupancy`，后续记录 14 次 read；没有发布或调用 Python 工具，`pi_tool_calls` 只有六次 `submit_response`。ADAPT 日志自述缺少自己上一轮提交 payload、反馈无单次 reward；前者是我们公开证据路由的真实缺口，后者是 benchmark 设计。reasoning projection 开关和 P1–P4 均开启，projection effective=false/事件 0；不能称其发挥作用。本运行单样本正 gain 也不能证明净收益。

针对证据缺口，`qwen_cognitive/system.py` 在已验证动作之后将 Agent 自己的 `model_dump` 纳入匹配的 public receipt，终局和下一轮同步均可见；不加入 task metadata、隐藏真值或评分。定向测试验证 receipt 及 pending 清理。新行为是在真实 run **之后**修改并重装，不能倒填那次运行结果。下一次可证伪实验应检查同模型 ADAPT 能否以自己提交的结构化 action 对比公开新 scan，是否自主把重复匹配沉淀为 Python 函数并实际复用；没有对照前不声称提升。

四层状态：功能，短 schedule 任务实例化及新 receipt 定向测试通过；全链路，旧 receipt 的真实六 scan 通过，新 receipt 尚待真实 provider 验证；自主采用，memory 修订已观察、可执行工具未观察；净收益，未验证。A（跨 adapter 边界）、C（父子总成本）与 D（压缩后认知连续性）仍开放。通用 EvidenceRecord、独立包、ARC/CL 同核生命周期和 P4 硬预算未因本次诊断完成。

## 2026-12-01 有界提交恢复与完整复测

上一探索运行 `cognitive-20261201-123759-7db1b149` 的 stateful 五手已完成（reward -3），但第五个 stateless baseline 在正常 Pi 轮次没有提交 `submit_response` 后失败，610.375 秒退出。前四 baseline 已完成；这不是完整 cumulative gain。失败产物位于 `D:\clbench-qwen-cognitive-https\results\exploitable_poker\bounded\cognitive-20261201-123759-7db1b149\`，部分 live trace 保留。修复仅针对**正常结束且零提交**的轮次给一次明确的 `submit_response`/schema 纠正机会；第二次仍无提交明确失败，多动作和非对象仍拒绝，超时/provider 失败不重试。没有代替 Agent 生成动作。定向 Python 4/4、Node 18/18、mock Pi 两步 smoke、`git diff --check` 和安装后 dry-run 通过。

使用 `D:\autoresearch_pi_project\.env`、真实 `gpt-5.6-sol`/medium、`exploitable_poker/quick_test`、单 worker 和 1200 秒上限，完整复测 `cognitive-20261201-125518-92255f5c` 在 511.672 秒成功结束。控制台与 manifest 在 `D:\clbench-qwen-cognitive-https\results\exploitable_poker\bounded\cognitive-20261201-125518-92255f5c\`，完整 trace 和组件 artifact 在同 benchmark 的 `traces\cognitive-20261201-125518-92255f5c\`。stateful 5/5 手、20 次合法提交和 20 次 executed settlement；stateful reward +1.5、baseline +3、cumulative gain -1.5。CL-Bench 报 27 calls、282,610 tokens、估价 `System compute: $-0.419756`，不是已核实 provider 账单。组件 artifact 父子口径另记 27 calls、input 61,797、output 5,423、reasoning 2,461；两口径不能相减推断成本节约。本次零 response validation errors，故没有实际触发新增的零提交重试。

四次 ADAPT 依次 no_change、no_change、创建 memory、修订 memory；该 memory 记录 17 次 read，但没有工具发布或调用，无法证明正文改变后续动作。reasoning projection 配置开启但事件为空、effective=false；不能称其在此次输入上发挥作用。P1–P4 与 action-cycle settlement 配置开启，后者有执行回执。功能正确：上述定向与 mock 检查通过；真实链路：任务、公开结算、ADAPT、memory 创建修订可达，角色自动绑定仍只有 fixture 证据；自主采用：memory 创作已观察，可执行组件与角色未采用；净收益：未证实，单次 gain 为负。该样本是探索复测，不能作为与旧版本的同预算独立重复因果比较。下一窄检查应评估可执行组件的适用机会及成本，若没有可复用的计算/检查任务，不强迫创作；A/C/D 延后事项继续开放。

## 2026-12-01 ADAPT 角色发布与跨手复核入口

诊断：上一真实五手运行的 ADAPT 自主创建、修订 memory，但没有执行 Python 工具；角色绑定仅由 TASK 中 `python(code)` 路径保存，ADAPT 的 `python_inspect` 发布丢弃 `@tool(role=...)` 的角色与 episode scope。跨手 probation memory 不进入后续任务正文，现有索引又排除 memory；即使作者想复核旧规则，也没有可见名字。真实轨迹未证明重复程序化分析机会，因此零 Python 使用本身不是故障证据。

窄命题：保持 Agent 选择是否创作，修复 ADAPT 角色元数据，并只把 probation/反证组件的名字与状态列入复核索引，可让 Agent 从公共证据回看、修订或放弃，而不把未经跨手确认的正文当有效规则。若 ADAPT 发布的 digest 在下一公开输入没有执行、probation memory 正文仍自动进入上下文、或复核索引不可见，则命题被推翻。复用同一组件存储、持久 kernel 和现有 `read_component`；不增加 worker、强制创作、评分推断或动作门禁。新增常驻索引成本随待复核组件数增长，后续需测量。

实施：ADAPT 发布与 TASK 发布保存相同角色、scope 和 Python 指纹；`before_agent_start` 对 probation/contradicted/semantic_suspect 给出状态与按需读取入口，不注入 memory body。现有跨 episode 自动角色试用仍要求成功才确认；无角色工具不自动执行。负例：旧 memory 未经验证不可用于自动方法；缺乏可复用计算时允许 no_change。定向测试在 ADAPT 角色发布→下一 input 执行、跨手索引→正文隔离路径复现先失败后通过，Node 18/18。真实行为及收益尚未重新验证。

复测协议（探索，不作净收益确认）：使用 `D:\autoresearch_pi_project\.env`、真实 `gpt-5.6-sol`/medium、`exploitable_poker/quick_test` 五手 stateful 加五实例 stateless baseline，单 worker、最长 1200 秒；reasoning projection、action-cycle settlement、P1–P4、ADAPT 均开启。与 `cognitive-20261201-121048-6b5ef2a5` 比较，仅把本次断链修复作为主要源码差异，单次随机运行不可作因果或净收益结论。预看指标：完整执行/合法回执、Agent 自主发布与调用 Python tool、ADAPT 角色跨手实际试用、probation 复核或合理不使用、父子用量/墙钟、reward 与 baseline。超时、失败和未知 usage 保留；若仍只创作 memory，则转向机会/接口诊断，不强迫创作或继续盲目付费。

## 2026-12-01 CL-Bench 增量对齐（实验状态）

### 完整真实任务复测（2026-12-01）

在上一轮失败后，增加仅记录 Pi 事件类型、工具名、粗时间及停止原因的脱敏时间线，并在失败 artifact 保留轮次、进程退出码和最新 200 条事件；不保存 prompt、参数、消息正文或 stderr 内容。定向超时/脱敏测试 2/2 通过，重新安装 adapter 后本地 mock Pi + CL-Bench smoke 通过。该诊断改动本身不是超时修复。

使用 `D:\autoresearch_pi_project\.env`、真实 `gpt-5.6-sol`、`medium`、`exploitable_poker/quick_test` 重跑，先做真实 provider 两步 smoke（59.953 秒，通过），再做普通五实例 stateful rollout 加五实例 stateless baseline（单 worker、1800 秒墙钟上限）。运行 ID `cognitive-20261201-121048-6b5ef2a5`，649.766 秒正常结束。控制台与 manifest 位于 `D:\clbench-qwen-cognitive-https\results\exploitable_poker\bounded\cognitive-20261201-121048-6b5ef2a5\`；完整 trace 与组件 artifact 位于同项目 `results\exploitable_poker\traces\cognitive-20261201-121048-6b5ef2a5\`。此为前次失败后的探索性复测，不是独立重复确认。

五手全部完成，20 次合法 `submit_response` 和 20 次 authoritative executed settlement；stateful reward 0，stateless baseline reward +2.5，cumulative gain -2.5。CL-Bench 输出总计 30 calls / 318,640 tokens，`System compute: $-0.480849` 为 benchmark 估价而非 provider 账单。stateful artifact 另记父子合计 30 calls、input 64,208、output 7,554、reasoning 3,538；两种 token 口径含缓存与统计范围差异，不可直接相减当作节省。四次边界 ADAPT 依次 no_change、创建 memory、两次修订 memory；`memory/poker_tom_calling_profile` 后续记录 26 次 read，但轨迹尚不能证明它改变了行动。Agent 没有发布或语义调用 Python 组件，也没有自主声明 digest/checker 或 L5 编排；不能称可执行自进化闭环已被真实模型采用。reasoning projection 已开启但事件数为零，不能称其在此次任务中生效。

四层状态：功能正确，定向测试与 mock smoke 通过；真实全链路，任务/结算/ADAPT/memory 创建修订可达，Python 自动发布与角色绑定仍只有 fixture 证据；自主采用，memory 创建修订已观察，后续行动归因与可执行组件采用未证；净收益未证且本次单样本相对 baseline 为负。下一窄检查是保留相同公开序列及预算，诊断 Python 创作机会和模型选择、不采用的理由，并核对 memory 注入与后续决策；之后才进行预注册同预算重复对照。A（adapter 边界）、C（父子总成本）与 D（跨压缩认知连续性）仍开放。

### 真实任务运行（2026-12-01）

使用 `D:\autoresearch_pi_project\.env`、`gpt-5.6-sol`、`medium` thinking、`exploitable_poker/quick_test` 启动一次普通 stateful rollout 与五实例 stateless baseline，`--runs 1 --max-workers 1`，整体墙钟上限 3600 秒；runner 明确开启 reasoning projection、action-cycle settlement、Prime P1–P4 和 ADAPT。配置 dry-run 通过。运行 ID `cognitive-20261201-092330-cab615b2`；有界运行在 930.578 秒后以退出码 1 失败，非 3600 秒期限触发。控制台产物 `D:\clbench-qwen-cognitive-https\results\exploitable_poker\bounded\cognitive-20261201-092330-cab615b2\console.log` 和同目录 `manifest.json` 记录 `TimeoutError: timed out waiting for Pi agent turn`，发生在第三次 `system.respond` 等待 `submit_response` 时。前两次 `respond → step → observe` 成功，公开动作状态均为 executed；live partial trace `D:\clbench-qwen-cognitive-https\results\exploitable_poker\live\cognitive-20261201-092330-cab615b2\run_1.json` 保留两次交互。其已记录的两次父模型完成共 input 11,292、output 207、reasoning 55 tokens；trace 的 LiteLLM 估价 $0.049308 不是 provider 账单。未完成模型请求及 baseline 成本不能据该部分轨迹当作零。没有完成任何一手 poker，也没有形成有效 task score；本次不评价净收益。超时根因（provider 长延迟、Pi 内部状态或其他等待）仅凭此产物尚不能确定。未修改 timeout 或重试配置来掩盖该失败；下一步先取得 Pi 事件和 provider 侧该请求诊断，再预注册重复运行及完整成本口径。

四层状态：定向功能测试 18/18 与 mock-provider 两步 smoke 通过；真实全链路只证明前两次行动，整段任务失败；自主角色工具创作/使用未观测到；净收益未验证。运行在任务完成前失败，不将失败样本剔除或称作 benchmark 负分。

源分支 `codex/qwen27b-cognitive-harness` 当前为 `8a5a4634`，`git merge-base` 证实它已是目标 `codex/clbench-cognitive-harness` 的 `edebe903` 的祖先；目标合并提交的第二父为后续 `f4fd082`，无需重复合并源头。目标工作树有既存 staged/unstaged/untracked 修改；本轮只增量修改 CL adapter、其 Python prelude、测试和文档，不重置现有工作。

实际机会：上一轮五实例探索 stateful -1、baseline +5.5；没有自主发布 Python 组件。既有 `@tool` 能发布却不能声明自动 `digest`/`checker`；run-scope 组件切 episode 时标为 probation，但旧记忆仍进正文；公开反例也没有退出正文。命题：显式角色绑定和 probation 的真实准入能让作者的可执行读数进入下一个决策，防止已反证旧记忆继续被注入。反证条件：下一公开输入没有新角色读数、probation 旧记忆仍被注入、或已反证记忆仍可作为活跃上下文。直接复用现有 kernel、组件存储和 receipt，同模型 ADAPT 不增 worker；角色每个公开边界额外执行一次，需在真实预算测量执行耗时与收益。

本轮实现：`@tool(role="digest"|"checker")` 把 Agent 的显式角色意图记录在现有工具绑定元数据；host 在已同步的公开输入/receipt 上运行 digest，在提交前以公开 task 和 draft 运行 checker。失败及结构错误写 `role-checks.jsonl`；probation 的角色工具只有成功试用后才 confirmed，失败标 semantic_suspect；普通无角色工具不自动试用。checker 只提示作者的读数，仍由 benchmark 结算。run-scope memory 的 probation 不进入正文；作者 check 给 supported 才恢复，counterexample 立刻 contradicted。scope/版本恢复沿用现有库。当前实现没有通用 EvidenceRecord、重框/退化恢复状态机、跨四域共同 core，不能据此称整个附件 roadmap 完成。

免费验证：Node 定向测试覆盖角色声明、公开输入 digest、提交前 checker、跨 episode probation 和旧记忆退出正文；原有 P1–P4 与结算测试仍运行。测试只能证明功能接线，provider 自主采用和净收益未验证。下一项可证伪检查：在预定同模型、同任务序列、父子总 token/墙钟预算下比较旧版与新版，核实角色是否由 Agent 自主创建，下一动作是否实际利用结果及旧规则误用率。A（环境/Agent 边界）、C（父子总成本）与 D（跨压缩语义连续性）的待办仍开放。

日期：2026-11-30（Asia/Shanghai）。状态：详细设计与进行中的 CL-Bench 迁移；已完成一次有界真实 provider 探索运行。第 1–11 节保留设计时的基线和取舍，第 12–20 节给出接口、状态与验收合同。文中的「拟议」接口仍需逐项核对实施记录，不能当作已交付 API。

按 [开发流程](../development-workflow.md) 维护。本文是该项工作的唯一设计与变更记录。

## 1. 问题与命题

用户目标：将面向 ARC 的 `codex/qwen27b-cognitive-harness` 核心能力打包，使 Agent 面对不同任务时都默认拥有同一个持久 Python session，可以在其中分析、演化并使用可执行组件。新 benchmark 不需要重新实现或配置任务专用 Python session。

### 核对基线

- 设计时记录的源 revision `4e6bf3f75c1fcc244790bbf2430d2a18a182d5b2` 在当前本地仓库无法解析；2026-11-30 再核对源分支 `codex/qwen27b-cognitive-harness` 为 `8a5a4634`，是 CL-Bench checkout `59232782` 的祖先。早期所述 `fd569ea1` 到 `4e6bf3f` 增量不能在此 checkout 独立复核；以现行源头及实际工作树逐文件验收。
- `demo/pi_task_python_kernel.ts`、`.py` 已提供跨 cell 的 CPython 进程、RPC、串行执行、超时和重启通知。无需另造内核进程。
- `demo/arc_layered_prelude.py` 将命名空间、函数提取、harness 门面与 frame/history、动作、世界模型等能力混在一起。
- `demo/arc_layered_extension.ts` 的 `installLayered` 同时拥有组件发布、skill 链接、memory 验证、consult、编排、上下文投影及 ARC 状态处理。`LayeredEnvAdapter` 当前主要提供 system prompt 与 loop signals，不足以把整个核心从 ARC 分离。
- `demo/arc_layered_components.ts`、`demo/layered_loop.ts`、`demo/arc_layered_reasoning.ts` 有可复用实现，但仍带 `level/game`、固定阶段、`details.acted.executed` 等约定，需明确迁移映射。
- `demo/pi_runtime_layer.ts` 已有 compaction/continuation/memory 接线，但尚不是统一 session owner。必须复用适用接口，不能再引入第二个互相同步的记忆库。
- CL-Bench 现适配使用一次性 Python 工具执行，缺失持久探索→发布→调用路径。已跑的 quick_test 未创建组件；该观察不能单独归因为内核缺失，也不能证明加内核一定提高分数。

窄命题：在不改 Agent 的 Python 使用方式、不增加组件发布表单的条件下，同一运行时包能在 ARC 和 CL-Bench 完成“分析→编写→测试→自动发布→实际调用→动作→公开反馈→修订/恢复”，benchmark 只负责公开环境 I/O 与生命周期边界。

减少的负担：免除每个 benchmark 重写 Python session、代码字符串复制发布、任务间丢失变量、重复装配组件和重复维护版本/用量逻辑。

适用：多步分析、跨实例复用、可执行检查和按反馈修订。合理不使用：单步任务或投入不值得的场景。推翻条件：迁移仍需修改 kernel/core，调用流程增加、状态边界失效，或同等预算下任务质量退化而无成本改善。

## 2. 选择与结构

三个选项：

| 选项 | 取舍 |
| --- | --- |
| 抽出已有 kernel 和自进化服务，ARC 回接，CL-Bench 共用 | 推荐；沿用经过验证的进程和版本库，切断实际依赖 |
| 在每个 benchmark 复制 ARC extension/prelude | 短期快，但再次形成不同发布、恢复、验证语义 |
| 重写为全新 Python Agent/服务平台 | 会同时更换 Pi、provider、编排和计量，无法判断迁移带来的变化，超出范围 |

第一版保留 Pi/TypeScript 宿主与 CPython worker；新 benchmark 的连接器可以是 Python，整个运行时通过受控子进程协议启动。无需新的常驻远程服务。

```text
benchmark runner                         Agent runtime package
┌───────────────────────┐              ┌─────────────────────────────────┐
│ ARC connector         │              │ Pi session / provider / budget  │
│ CL-Bench system       │──public I/O──▶│ cycle settlement / projection   │
│ other connector       │◀──response───│ components / binding / consult  │
└───────────────────────┘              │ persistent Python + harness API │
                                       └─────────────────────────────────┘
```

依赖方向：connector → core 公开接口；core → kernel/组件实现；ARC 可选能力 → core 注册接口。core 不导入 ARC SDK、CL-Bench task、scorer 或其内部状态。通用运行时无需知道任务是哪种游戏或问题范式。

必须区分：**kernel 无需任务适配；benchmark 的 I/O 协议仍需一个薄连接器。**Python 对象、函数调用约定和组件能力在所有连接器中保持一致。

## 3. 通用 Python session

### 3.1 默认存在及生命周期

- 宿主自动启动一个 rollout 级 kernel，Agent 不创建 session、不传 session ID。解释器位置、依赖环境、超时和输出预算属于统一运行配置。
- Python tool 的输入保持 `code`；普通变量、imports、临时函数和分析结果跨 cell 保留。
- Pi turn、action-cycle、实例/关卡切换、ADAPT 和上下文压缩不自动销毁 kernel。
- benchmark 的 reset 新建整个 rollout：会话、kernel、组件和工作区全部隔离；stateless baseline 按 benchmark 要求每实例 reset。
- cell 异常保留已有 Python 状态并返回错误；超时/进程结束使 namespace 失效，宿主报告 `kernel_restarted`，恢复已提交组件。不得承诺任意临时对象可恢复。
- 用进程 generation 和已有生命周期通知区分重启，所有子进程随 run close 关闭。

### 3.2 稳定的 Agent 表面

以下为目标 API 草案，不是现有实现声明：

```python
task.current                 # 当前公开输入及公开 response schema 的只读快照
task.history                 # 本次 rollout 已发生的公开事件，可按引用读取

@tool
def summarize(args):
    return {"count": len(args["values"]), "total": sum(args["values"])}

summarize({"values": [2, 4]})
harness.search("summarize")
harness.save_memory("finding", "An observation with its conditions and uncertainty.")
harness.run_skill("method", values=[2, 4])
harness.consult("reviewer", "Check the evidence", data={"candidate": 6})
```

沿用源分支 `@tool` 作为符合发布契约的具名函数声明，宿主自动验证、版本化、挂载；不再要求在 reflect_component 重填函数正文。普通临时 helper 仍可局部使用。第一版保留源分支零参数/一个 JSON 参数约定，不扩张成任意函数签名系统。

保留 `reflect_component` 管理其他载体及 restore/retire 等生命周期动作。兼容原有工具入口，统一经同一服务执行，不形成两套状态。

Python 内返回值保持原生 Python/可传输 JSON 数据；文本 repr 仅用于模型展示，不把 repr 截取后再当作结构化结果。

## 4. 发布、依赖与全部六类组件

`LayeredComponents` 是组件定义、版本和绑定状态的唯一持久真值；kernel 的已加载模块只是缓存。定义/读取/调用/恢复都从同一版本 head 解析。现有 Pi runtime memory 作为该存储的视图或入口，禁止另建并行 memory writer。

发布不 pickle 整个 namespace。提取函数源、imports 和可解析的组件引用；当前 live 数据留在调用点，不隐式固化为全局。未解析依赖返回短诊断，原函数仍可用于当前探索，但不标为可恢复发布成功。修复后同源重试不增加新版本；修订/恢复保持版本可追溯。

函数发布与环境动作分别提交：已经执行的动作不会因随后发布失败回滚；候选在发布失败时不覆盖最后有效绑定。对具有外部副作用的旧 cell 不自动重放。

同 cell 的候选测试和提交后的 bound invocation 分开记录；当前 cell 测试通过不算已发布版本的成功复用。普通函数闭包/运行变量可以用于探索，只有满足发布及可重建依赖契约的定义进入持久组件库。

| 组件 | 无需再次请求即进入的调用点 | 替代的工作 | 后续反馈与退场 |
| --- | --- | --- | --- |
| tool | 当前 kernel 挂载 + 简短活动索引；可从 Python/具名工具调用 | 重复计算和手写同一流程 | 版本化成功/失败调用；scope 结束或 Agent 修订/retire |
| skill | 索引及 orchestration.method；关联已发布 tool 的 Python 调用入口 | 重新解释和执行同一方法 | 读取与实际执行分开统计；失效引用停用绑定，文本仍可按需读 |
| memory | 后续请求的有界活动记忆；Python search/get；可选 Agent-authored check | 重复整理认识与检查条件 | 按公开事件执行作者的 check，保存 witness/unknown；反证反馈给 Agent 修订 |
| prompt | 后续请求的稳定基础提示之后的可变区 | 重复说明工作原则 | 注入日志与后续动作分别核对；scope 结束或 Agent 撤下 |
| orchestration | 外层状态机及 Python loop_state；method/check 实际调用 | 父模型手动重建下一阶段 | 公开完成/错误与 Agent 检查结果驱动，缺信号保持 unknown；不自行编造成功 |
| subagent | Python consult 及兼容工具，结果直接进入调用变量 | 父模型先收答案再手工转录 | 相同选定模型、child 用量和证据截止点；角色 scope 结束后停用 |

scope 统一为 `episode`（当前实例）与 `run`（本次 rollout），旧 `level/game` 在入口映射。缺省遵守源分支各类已有生命周期，不能把全部组件暗中改为 run 级。跨 rollout 复用不默认开放，避免 baseline 和独立样本相互污染。

Memory 验证拆为通用的“作者 check + 公开事件 + witness”执行器。不能直接将 ARC 的 frame 表达式作为 CL-Bench 验证器；无法在新任务上执行时标 unsupported/unknown，交还 Agent 修订。同理，世界模型和派生分析由 Agent 按需创建。

TASK 内创作与边界 ADAPT 继续共用该 kernel 和组件库。ADAPT 是 runtime 的可选演化回合，消耗同一 run 的父子预算；只读动作权限由宿主执行，恢复 TASK 不需搬运另一份 session。实例结束、真实执行错误及作者 completion_check 可以成为公开触发材料；ARC 的死亡/盘面停滞阈值、按关强制审计和特定策略提示留在 ARC profile，不能作为通用默认。通用提示只说明代码契约、按价值复用与按反证修订；不规定必须创建组件。critic、refiner 和 level review 的独立开关继续保留。

## 5. 一条 RPC 通道与重入边界

复用现有 kernel request/reply 和 host `harness` 通道，第一版使用顺序执行，不加新的 worker 调度层。

- 宿主拥有组件提交、授权、版本、用量与活动绑定；kernel 拥有运行中的 Python 对象。
- Python 内直接调用 bound tool/skill 时，在当前 kernel 栈执行本地绑定，再将版本与结果统计送宿主。
- 宿主不得在处理该 kernel 发来的 RPC、而 kernel 正等待回复时，再调用同一个 kernel 的 `run()`：现有 run 队列会让第二次 cell 等待当前 cell，造成重入等待。
- Python consult 可等待宿主的同模型 child 请求；child 不回调被占用的父 kernel，不拥有父环境动作权，默认使用显式传入的公开证据。
- 宿主需要 kernel 的检查统一排到当前 cell 完成之后。保留失败/取消及已完成动作记录，避免只计成功 child。

现有 handleHarnessRequest/run_skill 路径存在宿主再次 `python.run` 的结构，迁出时必须先补针对性接线测试；本文不将源码检查直接当成已经复现的死锁。

## 6. benchmark 的最小边界

连接器对接 run 的 open/respond/observe/reset/close 和 artifacts；已有 benchmark 回调直接复用，不再新增任务端表单。

内部公开协议仅需：

```text
PublicInput:
  request_id, episode_id, public_observation, public_action_schema

ActionProposal:
  request_id, action_id, action

ActionReceipt:
  action_id, status, public_feedback, episode_complete, run_complete
  status = executed | rejected | environment_error
```

`request_id`、`action_id` 是宿主记账关联，不要求模型填写；queued/pending 是 runtime 内部状态，不是 executed receipt。reset/边界 ID 从 benchmark runner 的已知状态获取，不从自然语言猜测，不把内部 metadata 整体发给模型。多模态公开输入保留媒体引用及原始内容，不压成一段 text；无可用结构化进展信号时不伪造 new_states/failures。

| 连接点 | ARC | CL-Bench |
| --- | --- | --- |
| 当前公开输入 | SDK 公开观测及原有展示 | Query.prompt、公开 schema、公开 feedback |
| 动作 | bridge 执行后直接得到回执 | 返回 Response；task.step 执行；observe 回传回执 |
| episode 结束 | runner 的关卡边界 | observation_marks_instance_complete |
| run reset | 按 ARC runner 的既有合同；游戏 RESET 动作不等于清空 Agent run | system.reset 清空 session/kernel/组件 |
| 评分 | ARC 环境/runner | benchmark scorer |

CL-Bench 不需要把 `task.step()` 暴露到 kernel：Agent 可以在 Python 分析并得到候选 action，再用现有 `submit_response` 返回。省去重写 benchmark runner；也不必强求所有动作都从 Python 提交。将来如需 Python 提交别名，只能在 cell 结束时产生同一 ActionProposal，不能假装该动作同步执行。

ARC 原有的 cell 内动作 RPC 可保留为连接器能力；动作执行后继续 cell 的行为不被强行改变。

## 7. reasoning projection 与 action-cycle settlement

这两项是 Agent runtime 能力，由通用事件驱动：

1. 输入到达，开始决策；Python 分析与只读调用归入当前周期。
2. 返回 action proposal 时周期进入等待环境状态，尚未结算。
3. 只有关联到该 proposal 的权威 executed receipt 才推进已执行动作序号；rejected/environment_error 分别记账，不冒充执行成功。
4. receipt 持久化后更新公开历史、scope、组件反馈和编排；进入下一模型请求时执行有界投影。
5. reasoning 保留原始 canonical session；沿用成功配对、最近两笔保护与 12,000 字符实验阈值，同时增加“权威已结算 action_id”资格。

当前 CL-Bench 扩展在 `submit_response` 结果上标 `acted.executed=1`，只能证明提交，不能证明环境执行。迁移时用 receipt 关联表纠正资格，不能为复用 ARC 投影而伪造动作执行。

ARC 特有的图像折叠/归档留在可选 renderer；通用 tool 配对、reasoning projection、预算、continuation/compaction 次序由 core 统一拥有。压缩不重启 kernel；kernel 存续也不证明模型记得关键假设，需分别验收。

## 8. 打包与安装

先在当前仓库抽取一个可构建的目录，不立即拆多个仓库/微服务。目标包名暂定 `cognitive-harness`，不声称已有发布：

```text
packages/cognitive-harness/
  src/
    kernel/          # 既有 CPython transport 与通用 cell prelude
    components/      # 定义/版本、绑定、验证、演化统计
    runtime/         # run/session、cycle、context、model/usage
    pi/              # 单一 extension 安装入口
  python/            # 随包携带的 worker/prelude 与 Python connector client
  prompts/           # 通用代码契约和按需能力说明
  package.json
  pyproject.toml

adapters/arc/         # bridge、现有观测展示与 ARC 可选能力
integrations/continual_learning_bench/
```

主产物为包含编译后 Node 宿主、Pi 依赖约束、Python worker/prelude、提示与版本清单的完整 bundle。Python client 作为同一版本 bundle 的薄封装，不维护另一份 runtime。先本地产物验证再决定发布渠道；现有 package.json 仍为 private，不能把 import 路径修改当成发布完成。

包内资源按安装位置解析，不能引用 `../../demo` 或开发 worktree 绝对路径。打包清单固定 source revision、package/协议版本、Pi 版本、Python 兼容范围、lock/hash、feature flags。provider/密钥由 host 注入，记录只含非敏感配置。

CL-Bench 的 `qwen_cognitive` 系统名先保留兼容，内部改为启动 bundle 的 Python client。使用者只选 model/provider、统一预算和 benchmark；kernel 默认启用，无 task-specific session 配置。

执行环境边界与 kernel API 分开：先继承已选原生 CPython 语义；需要禁止读取 benchmark 隐藏文件的评测可在部署层限制挂载，仍用同一个 bundle 和 API。工作目录或 `-I` 不是访问隔离；本设计不将新增容器平台作为实施前置条件，也不声称原生内核有安全隔离。

## 9. 按依赖推进的实施切片

| 切片 | 交付与完成条件 |
| --- | --- |
| 0：固定基线 | 审阅 fd569ea1→4e6bf3f；列出 flags 和实际入口；保留现有 ARC/CL-Bench 行为基线 |
| 1：通用 session | 复用 kernel transport，拆出无 ARC imports 的 cell prelude；变量/函数跨 cell、跨 episode 保留，reset 清空 |
| 2：组件生命周期 | 迁出存储/自动发布/版本绑定/本地调用/恢复；先验证 P1 的同 cell 试用及后续调用，无字符串再发布 |
| 3：P2–P4 与上下文 | memory/check、skill/loop、consult 都通过同一服务和 kernel 门面；修正 receipt 资格及非重入调用 |
| 4：双连接器回接 | ARC 消费同一 core；CL-Bench 适配同一 core；移除一次性 Python 和复制的组件/consult 实现 |
| 5：独立产物验收 | 在无仓库 demo、无共享 node_modules junction 的目录安装 bundle；两连接器跑通；新合成任务无需改 core |

每切片先做免费检查；不把“先让 CL-Bench 可分析，其他六组件将来再说”标为完整迁移。兼容开关用于匹配旧运行，P1–P4 关闭时必须确实关闭对应服务而不只是产物显示 false。原有模型选择、critic/refiner/level-review 独立开关保持独立。

## 10. 运行前实验协议

本轮预算为设计和本地源码核对，真实 provider 请求为 0。以下是实施后的验收协议，不是已执行结果。

### 免费功能与接线

- 两个无 ARC 语义的合成任务用同一 kernel 核对：同 cell 定义并调用、后续 cell 复用、重定义/restore、缺失依赖、历史版本完整性、失败不污染有效绑定。
- 核对跨 episode 变量存续、episode 组件退场、run reset 完全隔离；kernel 超时后明确丢失临时变量且已发布组件恢复，绝不重放环境动作。
- Python 内 skill 调用、consult 返回 Python 变量、child 用量、角色过期及失败；加入 kernel→host→同 kernel 重入的有限超时诊断。
- CL-Bench proposal/observe 延迟、拒绝、异常、schema repair、重复 receipt；未 executed 时 reasoning 不推进。ARC 合法无画面变化动作仍结算。
- 检查最终 provider payload：配对完整、未结算/失败/签名 thinking 保留、可变提示装配位置、压缩续点。fixture 只证明接线。
- 构建产物安装在干净目录；检查没有 demo/ARC 源依赖、没有工作区凭据、两个 connector 的 source/package/feature manifest 一致。

### 真实自主采用与净收益

另行锁定用户授权的时间、父子总 token 和费用预算后执行。模型/provider 先沿用用户指定配置，实验记录必须明确推理级别；不能默认继承未知值。

先以同一模型、同一公共初态/种子作一对探索运行，对比当前 CL-Bench adapter 与通用 kernel 版本，其余提示/组件策略尽量固定，完整披露不可消除差异。补一个“有 kernel、无自动发布”的消融才能区分持久计算与组件演化的贡献。若探索中没有复用机会，不根据零调用断言失败或有效。

确认阶段再预先固定独立配对数量、AB/BA 顺序和未参与开发的任务，预算不因中途结果自动扩大。每臂达到授权时间/动作/父子 token/费用中任一上限即停止，pending/失败调用保留，账单无法核实时费用收益为未知。任务分数、父子成本和延迟一起比较；不以组件数为奖励。

首次语义使用的最低证据：模型普通运行中自行声明组件，后续真实调用得到有效结果，再看到后续动作引用/利用该结果；因果收益仍需对照。prompt/memory 注入本身只算暴露。推翻条件包括质量低于事先阈值、增加成本无对应质量收益、或跨压缩丢失关键反证。数值容差和预算须在正式实验前按具体任务锁定，当前设计不编造已授权金额。

### 必要产物

保留 run manifest、canonical public events、Pi session、组件定义/versions/绑定和 refinement、Python 调用/重启、component shown/read/invoked/outcome、权威 receipt、最终 provider payload 统计、parent+child usage、task score 与停止原因。尽量扩展既有日志，不加 Agent 必填报告。

成本口径明确区分 provider 的总输入/未缓存输入/cache_read 与 output，reasoning 若已含在 output 不重复加。此前 CL-Bench 负成本估算必须在边界修复或标 unknown，不能用于收益比较。

## 11. 设计时验证状态与交付决定

| 证据层级 | 本设计状态 | 环境/结论边界 |
| --- | --- | --- |
| 功能正确 | 未实施、未验证 | 仅核对源分支及现有 adapter，既有单测不证明设计已实现 |
| 全链路可达 | 未验证新架构 | 既有 CL-Bench smoke/真实 quick_test 只证明旧 adapter |
| 自主采用 | 未验证 | 旧 quick_test 无组件创建/使用；内核缺失是可测试因素，不是已证实原因 |
| 净收益 | 未验证 | 旧探索结果为负；没有通用内核的真实对照 |

交付：推荐复用源内核并抽取核心，按切片回接两个 benchmark。此文不授权提交代码、发布包或新增付费运行；不宣称自主采用/净收益达标。

关联 [deferred research A/C/D](../deferred-research-todos.md)：A 的依赖方向与环境边界、C 的父子通信和总成本、D 的压缩/重启连续性均有直接关联。本文只提供边界与验收设计，不勾选这些未验证质量项。

## 12. 模块拆分、所有权与源码迁移表

模块是代码职责，不要求每行成为一个独立 class/service。第一版使用一个 Pi extension、一个 Python worker、现有文件版本库；不引入数据库、消息队列、插件发现平台或远程 kernel 服务。

| 现有入口（源基线 4e6bf3f） | 保留并迁出的职责 | 留在 ARC profile/connector 的职责 | 迁移检查 |
| --- | --- | --- | --- |
| pi_task_python_kernel.ts / .py | 进程、cell 队列、request/reply、超时、中断、generation | 无 | 相同 transport 可加载通用和 ARC 兼容 prelude |
| pi_task_python.ts / pi_task_python_runtime.py | 解释器探测、transport limits、运行身份及输出校验 | 无 | 运行身份补记 prelude 与 API 版本，不能只 pin runner |
| arc_layered_prelude.py | namespace、执行/输出、函数提取、harness 门面、组件 wrapper | Frame、submit_actions、ARC history/展示、原有领域扩展 | 通用 prelude 无需 numeric_grid/new_history 等字段即可执行 |
| arc_layered_python.ts / LayeredPython | kernel 调用/同步、错误与结果路由 | BridgeClient、动作转换、frame metrics、原有 ARC work 接口 | 现有 LayeredPython 成为兼容 facade，不能作为 core 的父类依赖 |
| arc_layered_components.ts / LayeredComponents | 版本定义、head、hash、stats、refinement、生命周期操作 | 旧关卡字段映射；不是再复制一份 store | 所有发布和 reflect 进入同一仓库；旧版本可读 |
| arc_layered_extension.ts / installLayered | 通用组件服务、发布、绑定、consult、context/cycle 控制 | ARC dossier、图像、关卡/死亡/停滞策略及 ARC action 接线 | 从大函数按现有职责逐段迁出，避免一次重写 |
| layered_loop.ts | 编译、引用解析、pass 结算与有界检查 | 各 profile 的初始策略/阈值 | 无领域进展信号时保持 unknown，而非造出 false/0 |
| arc_layered_reasoning.ts / archive.ts | 事务配对、单调投影锚点、可恢复归档 | frame/image 专用缩减策略 | 由真正的 action receipt 驱动裁剪资格 |
| pi_runtime_layer.ts 及 compaction/continuation 接口 | 已有可用 hook 与恢复入口 | ARC 专属调用策略 | 不替换成第二套 session/history/memory |
| src/autoresearch_pi/pi_kernel.py | Pi CLI/RPC 驱动、等待、中断和关闭 | ARC e2e 外层调度 | 去掉对 project checkout 路径和 global Pi 的隐式回退 |
| CL-Bench system.py / extension.ts | system 名与公共接口兼容 | Query/Observation/Response 转换 | 共用 driver/core，删除重复组件及一次性执行实现 |

所有权只有三类：

1. **Run driver**：分配 run ID/目录、解析 provider 与资源配置、启动/关闭 Pi、收发 benchmark 输入/输出、转交用量。Python benchmark 使用 Python driver；已有 ARC runner 复用同一合同。
2. **Pi extension 内的 core**：拥有组件定义/绑定、公开事件接入、动作关联、上下文装配、演化与调用记录；通过 Pi 本身管理 canonical LLM 会话，不维护另一份可编辑聊天真值。
3. **CPython worker**：拥有易失 namespace、实际 callable 和计算执行；从 core 获取当前公开输入与已提交绑定。

benchmark scorer、完整 Query.metadata、隐藏 task state 不属于以上公开运行时状态。

## 13. 宿主配置与跨语言输入协议

### 13.1 拟议 Python facade

```python
class CognitiveAgent:
    def reset(self) -> None: ...
    def respond(self, public_input: PublicInput) -> ProposedResponse: ...
    def observe(self, receipt: PublicReceipt) -> None: ...
    def artifacts(self) -> dict: ...
    def consume_usage(self) -> list[UsageEvent]: ...
    def close(self) -> None: ...
```

这些方法对应现有 benchmark 生命周期，不新增每任务 session 配置。`respond` 期间可以执行多次 Python/组件/consult；返回一个通过公开 schema 校验的 response 后进入等待环境阶段。`observe` 可在 run 的最后一个 response 后调用，不能依赖下一次 respond 才完成持久记账、作用域退场和最终 artifacts。

```typescript
type PublicInput = {
  requestId: string;
  episodeId: string;
  observation: PublicContent[];
  responseSchema: Record<string, unknown>;
};

type PublicReceipt = {
  actionId: string;
  status: "executed" | "rejected" | "environment_error" | "unknown";
  feedback: PublicContent[];
  episodeComplete: boolean;
  runComplete: boolean;
};
```

`PublicContent` 复用 Pi 兼容的 text/image 及授权 artifact 引用表示；Python 侧负责跨进程 JSON 转换。task identity、action ID 和资源引用都由 driver 生成/校验，模型不填。协议携带实际公开内容，不把未授权路径当作内容。

`unknown` 用于 runner 无法确认动作是否发生的情形；此时保留 pending/未知记录，停止自动提交下一动作并沿 runner 既有故障路径处理，不假装成功或自动重试。状态分类基于 runner 的执行结果，不能让 adapter 从 observation 文本猜测。

### 13.2 拟议统一 RunConfig

```text
model/provider + explicit reasoning setting
Python executable / installed environment
run directory
existing time, token, action and cost limits where measurable
features: reasoning_projection, action_cycle_settlement, prime_p1..p4
optional profile: ARC compatibility or generic defaults
```

持久 kernel 是基础设施，默认随 run 创建，不藏在 P1 开关后面。P1 控制组件自动发布与 executable binding，P2 控制 memory 检索/检查能力，P3 控制编排绑定，P4 控制 consult 的 Python 接线与对应证据装配。每项关闭后的实际行为写入 feature manifest，不能只改变产物布尔值；涉及旧版兼容的额外功能用具名 profile 记录。

配置只在 driver 边界解析一次，core 使用规范化类型。任务输入 schema 不与 RunConfig 合并；Agent 的组件声明也不允许覆盖模型、预算或执行环境。

### 13.3 第一版传输选择

继续使用现有 Pi CLI RPC。driver 将规范化 public input 和 receipt 写入 run-local 输入文件/追加事件；core 按序号读取。文件是同一份公开事件的传输存储，不是新的语义 memory。

同步使用一个 extension 内部控制命令，拟名 `/_cognitive_sync <sequence>`。本轮核对了安装的 Pi `agent-session.js` 和 `rpc-mode.js`：RPC `prompt` 会先 dispatch 已注册 extension command，处理后直接返回，不必调用模型。因此可经 `pi.registerCommand` 实现下列路径，不新增未知 RPC method 或中间 Node daemon：

1. 启动后先通过现有 RPC `get_commands` 确认内部命令已注册；缺失则启动失败，不发送会回退到模型的命令文本；
2. driver 等 Pi 当前工具/agent 回合结束，写入公开事件；
3. 通过 RPC prompt 发送仅含 driver 生成序号的内部命令；
4. command handler 读取已提交事件，更新 cycle/scope/组件反馈，必要时执行不调用模型的 kernel 同步 cell；
5. core 写入该序号的 ack 及明确 success/error，driver 有界等待 ack；
6. 之后才发送正常任务 prompt，或返回 artifacts/结束 run。

不能只凭 RPC 的 prompt success 作为业务成功：当前 Pi 的 command handler 异常会被转成 extension error event。driver 必须验证 sync ack 的 sequence 和状态；ack 仅是传输执行完成记录，不是另一份动作真值。命令缺失、未知或未 ack 时停止该控制请求，验收用 mock server 确认控制命令带来 **0 次**模型请求，不能让命令文字回退成任务提示并继续运行。

benchmark 文本始终包在正常任务输入中，不作为顶层 slash command 发送。命令参数不接受模型生成的路径、源码或权限；执行环境/动作权限仍来自既有 run 配置。核心只在父 kernel 空闲时执行同步 cell，不通过该命令绕过非重入限制。机械同步中的宿主权限禁止 consult/模型请求和环境动作；语义 ADAPT 留到有相应预算的正常演化回合，不能隐含在 final flush 中。

外层 `observe/artifacts/close/reset` 都经过有界 sync/flush，故最后一次 observe 无需等下一任务 prompt，也无需发起模型请求。若 Pi 无法响应，从已提交公开事件和 store 生成最终报告，标明尚未应用到 kernel 的事件位置，不能报告完整成功。

Python client 可复用现有 PiKernel 的逻辑，但通用包不得反向 import 仍带 ARC config 的支持模块。以后改 transport 不改变 benchmark facade 或 Agent 的 Python API。

## 14. kernel 执行、发布与恢复的精确语义

### 14.1 状态与绑定同步

```text
NEW → STARTING → IDLE → RUNNING ↔ WAITING_HOST → IDLE
                  ↑                   │
                  └──── RESTARTING ← DEAD
任意存活状态 → CLOSING → CLOSED
```

每个 cell 有宿主生成的 cell ID 和 kernel generation。任一时刻只有一个 cell；回复只能应用于发出请求的 generation，旧进程的迟到结果不进入新 namespace。中断后没有自动重试 cell，下一步由 Agent/runner 根据已确认结果决定。

cell 开始前同步：

1. 新 public events 及当前 task 快照；
2. 当前有效组件 head/版本与 retired/dormant 状态；
3. 当前 run 的剩余资源、动作权限与执行模式。

同步不要求把整个公开历史重新复制给模型。Python history 使用本地已接收记录或精确引用；重启后按同一公开事件恢复，不引入 benchmark 内部状态。

### 14.2 @tool 从定义到发布

```text
AST 提取候选 → 当前 cell 执行/试用 → 校验可重建定义
→ 保存不可变版本 → 原子更新 head → 挂载该版本 wrapper
→ 回执列出 published / unchanged / failed
```

第一版按单组件提交，不建立跨 cell 的事务平台。一个 cell 有多个候选时逐项报告；A 发布成功而 B 失败就如实保留 A，不把整 cell 标为全部成功。若用户代码在提交前报错，不发布该 cell 的候选；普通变量的先前修改可能仍在，遵循 CPython 行为，不能承诺 namespace 事务回滚。

候选失败时恢复上一有效的正式绑定，保留短诊断；Agent 无需再填表重试。无变化的有效源码/依赖/运行身份重试返回 unchanged。源码变更、依赖版本变更或 runtime/prelude 契约变更产生新版本或要求重新验证，不能沿用旧“已绑定”状态。

当前源代码的单组件文件和 HEAD 原子 rename 继续使用。存储提交成功但 kernel 挂载失败时，定义保留，绑定状态标 unbound，并显式返回失败；下一同步可重新挂载，不能把写盘成功冒充 callable 可用。

### 14.3 函数与依赖规则

- 同 cell imports、显式已发布组件引用和内置通用 API 可用于构建定义；不推导任意 Python 依赖闭包。
- 跨 cell 的第三方 import 可在定义中重新显式 import，避免依赖未保存的现场变量。
- 任意 dataframe、文件句柄、闭包、生成器和动态类实例可以参与当前分析，但不被自动 pickle 到组件版本。
- 工具之间的已识别引用记录实际版本；调用日志记录实际执行版本，不只记录函数名。失效引用使绑定不可用并返回可修复诊断。
- 调用点从有效 head 解析，当前执行已选择的版本运行至结束；版本切换在后续 cell 边界生效，不在一次函数调用中途换代码。
- 不强制每个函数必须发布；`@tool` 是作者的发布意图。未满足契约的定义不计正式组件采用。

### 14.4 scope 和陈旧引用

兼容缺省映射固定为：源分支 tool/skill/orchestration 的 game → run；memory/prompt/subagent 的 level → episode；显式 scope 优先。新的 generic profile 若要改变默认须作为单独行为变更验收。

已发布函数通过带 name/version/generation 的受控 wrapper 进入调用；scope 结束后下一同步撤下活动绑定，旧 wrapper 调用返回 inactive，不继续累计成功调用。普通 Python 对象可能仍引用旧代码，这是受信任 CPython 的能力，不声称硬隔离；这些原始调用不算当前版本的 bound invocation，也不能通过标准宿主接口恢复动作权限。

### 14.5 恢复表

| 故障或边界 | 恢复内容 | 明确不自动恢复/执行的内容 |
| --- | --- | --- |
| 普通 cell 异常 | 现存 namespace、最后有效正式绑定 | 用户代码的任意变量副作用回滚 |
| kernel 超时/退出 | public events、可加载的组件版本、宿主预算/权限 | 临时变量/对象；已执行 cell 的自动重放 |
| Pi context compaction | 原 kernel、组件库、精确公开证据引用 | 自动假定模型仍记得所有结论 |
| driver/run 中断后显式 resume | package/config 身份一致时恢复持久状态 | 无环境 resume 支持时声称可接着执行 benchmark |
| benchmark reset | 新 run；保存上一个 run 的最终 artifacts | 默认把旧 run memory 带入新 baseline |

任一环境动作是否执行不明时，不因 kernel 重启重复发送。显式恢复还需要 benchmark 能恢复它自己的环境；仅恢复 Agent 不等于恢复环境。

## 15. 六类组件的可执行合同

### 15.1 Tool 与 Skill

Tool 入口为零参数或单 JSON 参数；Python 内可保留原生值，跨宿主边界结果为 JSON 或有界媒体/artifact 引用。对象不能传输时返回类型诊断，禁止静默 stringify 为“成功结果”。

Skill 仍可只有流程文本；但不能将其标为 executable。已有宿主链接器从 Agent 明确提及的 callable/tool 引用解析绑定，不要求 Agent 写宿主 `_host.refs`。单一已解析 callable 可用 `harness.run_skill`；多个引用且无明确入口时返回 partial/ambiguous，保留文本和诊断。宿主不自行选择哪个方法更好。

`run_skill` 在同 kernel 内直接执行绑定函数；函数结果作为真正的 Python 值返回。外层具名 tool 入口只在 kernel 空闲时启动一个 cell。

### 15.2 Memory 与 Verify

沿用 memory 文本及可选 verify，增加领域无关的检查入口合同：

```python
@tool
def check_rule(context):
    # context 只包含截止到指定序号的公开证据
    return {"status": "unknown", "witness": "insufficient evidence"}
```

状态为 supported/counterexample/unknown；运行错误与 unknown 分开。此处只是代码契约示例，宿主不提供任务分析方法。

Agent 指定已有 check 后，runtime 在适用的新公开回执边界执行一次有界检查，按 memory version + event sequence 关联 witness，成本计入 run。旧版本 witness 保留，不能自动当成新版本的证明。源码中的 ARC `verify` 表达式通过 ARC evidence view 兼容，不能跨任务自动翻译。

短反证进入下一次正常任务请求；详细 witness 按引用恢复。是否修订、泛化或撤下规则由 Agent 决定；不从固定支持次数推导跨 benchmark 的“真理”。保留源 profile 的现有门槛用于兼容对照，并明确哪些属于 profile 策略。

### 15.3 Prompt 与 Orchestration

基础系统提示保持稳定，版本化 Prompt 和活动 Memory 在请求后段的专用可变区装配；不把每次变化都重写为首条 system 内容。短索引只含当前可用能力和必要失败，正文按需读取，避免六类组件的完整文档常驻。

编排沿用现有 LoopSpec 和 compiler，第一版不设计新的通用 DAG 平台。阶段、method 和 completion_check 的关联由宿主链接，未绑定引用显示具体原因；不要求 Agent 维护版本引用表。

通用 pass result 只使用明确的 executed 数、公开错误、实例/run 完成信号和作者检查结果。环境没有 new_state/progress 时字段为 unavailable；不能把“没有信号”折算为“没有进展”而强制 REFRAME。作者 completion_check 表示 Agent 的判断，不覆盖 benchmark 的真实 done/score。

### 15.4 Subagent 与 ADAPT

`consult` 输入是保存的角色、问题与明确传入的公开数据/引用，输出为文本/JSON 和 usage；使用父 Agent 已选模型与 provider，不允许角色改为更强模型。child 不拥有父 kernel 的活动 cell 或默认环境动作权。

Python 调用 consult 时 worker 等待宿主，宿主执行 child model 请求并返回，不再运行父 kernel cell；这条链没有 kernel 重入。child 失败、超时或剩余预算不足作为可处理结果返回，所有已发生 usage 保留。不能因 child 没用到新结果再自动启动另一 child。

通用 ADAPT 可以在公开实例边界或 Agent 明确请求时进入，运行在同一 kernel 上但宿主撤销动作接口；完成后回到 TASK。episode 组件已经退场时通过历史 read 访问，不偷偷重新激活。保存 run 级改进供后续实例使用。

ARC 既有 stall/death/level-review 策略保留在 ARC profile；新 bench 只依赖事实边界与通用能力说明，不自动复制 ARC 的长提示和固定调用配额。

## 16. 一个 CL-Bench 决策的时序

```text
CL-Bench runner          run driver / Pi core             Python kernel
      │ Query(public)              │                           │
      ├───────────────────────────▶│ sync input + settled events│
      │                            ├──────────────────────────▶│
      │                            │ model chooses python(code)│
      │                            ├──────────────────────────▶│
      │                            │◀──── analysis + candidates│
      │                            │ commit/bind; model continues
      │                            │ model calls submit_response
      │                            │ validate public schema     │
      │◀──── Response(action) ─────┤ mark proposal pending      │
      │ task.step(action)          │                           │
      │ observe(public receipt)    │                           │
      ├───────────────────────────▶│ persist/settle/lifecycle   │
      │                            │ bounded sync + final logs │
      │ next Query                 │                           │
      ├───────────────────────────▶│ next request projection   │
```

在同一 response 内，模型可以连续分析、发布、调用后再提交；不存在“先到 ADAPT 才能发布”的跨周期等待。`submit_response` 的 schema 纠错在 proposal 对外返回之前完成；失败开始事件不作为成功提交凭据。

模型正常选择不使用 Python 或不创建组件也合法。runtime 不安排一次强制 Python 调用来刷采用率。

最后一个 observe 仍要结算并形成完整 artifacts。不会只在 before_agent_start 处理完结 receipt，导致最后一个实例的退场/反馈在报告中缺失。

## 17. 日志、性能与运行完整性

### 17.1 最小关联字段

复用已有 JSONL/版本文件，内部生成 run/episode/request/cell/generation/action ID 与 component kind/name/version。Agent 只看到适用的短回执，不填写这些记账字段。

调用事件区分 defined、published、mounted、shown、read、invoked_ok、invoked_failed、revised、retired；记录调用者、输入/输出引用、错误、耗时和已知 action 关联。时间上位于某组件调用之后的动作，只算关联，不能自动打 changed_action=true。

用量保留 provider 原始 usage 和一次规范化结果，规范化规则随 provider adapter 固定。未缓存 input 与 cache_read 不重复扣减；未知费用为 unknown，不填负数或 0。benchmark 所需 usage 从 driver 转交，不能父/子重复上报。

### 17.2 性能要求

- 创建 session、自动发布和索引更新不增加额外模型请求；模型请求只由实际任务推理、Agent consult 或已启用演化回合产生。
- 大历史和组件正文按需读取；每个请求不重传整个 Python namespace 或所有源码。
- kernel wait-host 时间、compute 时间、模型请求时间和总墙钟分别统计；child 等待虽然不算 Python compute，仍消耗总 run 时间。
- 单 kernel 顺序执行，单 benchmark response 最多一个待环境确认 proposal。第一版不并行执行同一 namespace 的 cell。
- artifact 导出和 close 有界；失败时仍保存已提交动作和 usage，未知/未完成片段不丢弃。

运行资源上限来自统一 RunConfig。只有 provider 给出可用费用计量/费率时才能承诺费用上限；否则使用授权的时间与 token 止损，并在实验前说明费用不可实时核实。不得默默把“一个 quick_test”当作无限 provider 预算。

### 17.3 运行时身份

run manifest 记录 source commit、package version、protocol version、Pi version、Python identity、prelude hash、功能开关及非敏感配置。恢复或调用旧组件时验证相关身份；解释器或前言变化可能使绑定需重验，不能只凭旧源码 hash 宣称兼容。

同一 bundle 同时包含开发时验证的 worker 和 runtime，不回退到机器上未知的 global Pi。安装依赖和执行环境由部署配置提供，bench 连接器无权改写。

## 18. 分发产物与配置示例

优先交付一个可本地安装的版本化 release 目录：

```text
cognitive-harness-<version>/
  manifest.json
  node/                 # Pi extension 构建产物、资源和锁定依赖
  python/               # worker/prelude + Python facade 安装产物
  examples/             # connector 接线示例
```

Node/Python 是同一版本的组成部分。可以分别生成 npm tarball 和 Python wheel，但发布/安装清单锁定相同协议与资源 hash；不建立两个独立演化的 runtime。第一版用本地 release 目录完成验收，之后再决定 registry 发布。

拟议用户入口：

```python
agent = CognitiveAgent(
    model_config=selected_provider,
    run_config=authorized_limits,
)
```

没有 `arc_session`、`poker_session` 或任务专用 prelude 参数。新 bench 只实现公共输入/动作/反馈转换；其 Python 第三方库可在统一解释器环境安装。

ARC profile 是安装同包后的兼容扩展：增加原有环境动作和观测展示，不重新实现 namespace、版本库、consult 或 context lifecycle。CL-Bench plugin 继续暴露原系统名，将 model/provider/config 传给 facade，避免既有 CLI 失效。

已有组件跨 run 的导入/导出不进入首版：需要另定 benchmark 允许的持久学习边界，不能在打包时把某次 run 学到的状态塞进默认包。

## 19. 可逐项验收的完成清单

| 编号 | 检查 | 完成标准 |
| --- | --- | --- |
| K1 | 通用 session | 无任务 adapter 时执行两 cell，变量/函数相同 namespace；reset 后不存在 |
| K2 | 生命周期 | 跨 episode 保留 kernel，scope 正确；Pi compaction 不清 Python |
| K3 | 恢复 | 超时/中断有 generation 和丢失通知，正式组件可恢复；无动作重放 |
| P1 | 自动发布与调用 | 同 cell 候选测试、正式发布和后续 bound invocation 可区分；相同定义不增版本 |
| P2 | Memory/Verify | 检索、检查、反证与 unknown/error 分开，公开证据截止点正确 |
| P3 | Skill/Loop | 可执行绑定真正返回值并影响作者分支；未绑定和无进展信号不虚报 |
| P4 | Consult | Python 内直接得到 child 答案；同模型、总预算与 usage 完整；无父 kernel 重入 |
| S1 | proposal/receipt | 提交不计执行；拒绝/未知不推进已执行序号；最终 observe 完成落盘 |
| C1 | projection | 未结算、失败、签名思考保留；同周期前缀稳定；按已结算锚点推进 |
| A1 | ARC 回归 | 选定基线的动作、公开观测、生命周期与独立开关兼容；行为变更单独列出 |
| B1 | CL-Bench 接线 | respond/step/observe/reset 走同一 core，无单次工具 runtime 和复制组件服务 |
| D1 | 干净安装 | 脱离源码树运行两连接器；没有 demo import、worktree 路径或 global Pi 回退 |
| G1 | 跨范式 | 至少一项新增合成问题只写 I/O 转换，core/kernel 无代码变更 |

以上是功能/接线标准。自主采用另看普通真实运行；净收益另看预先固定的配对实验。脚本指定必须创建并调用组件的探针只能满足 P1–P4 接线，不能满足自主采用。

实施交付每个切片附：改动文件、实际 flags、免费检查命令/结果、未测路径和下一失败定位点。每切片只推进到已授权证据层级，不为凑“全绿”启动新的付费运行。

### 实施记录：CL-Bench 持久 Python 纵向切片（2026-11-30）

- `integrations/continual_learning_bench/python_prelude.py` 与 extension 接入现有持久 kernel；Python cell 保留变量，`@tool` 自动提交到现有组件存储；具名工具调用从同一 kernel 执行独立绑定的已发布源码，不再使用单次 Python 进程。拒绝未解析的临时全局依赖，同源再次声明不增版本。
- `tests/clbench_extension.test.ts` 的持久状态、同 cell 候选调用、发布、正式调用、依赖失败和重复声明两项测试通过；`node --experimental-transform-types --test tests/clbench_extension.test.ts` 为免费功能证据（2/2）。先前的 fixture 不证明自主采用或收益。
- 尚未完成：kernel 意外重启后的装载反馈与恢复、Python 内 skill/consult 调用、权威 action_id 结算及最后 observe 同步、ARC 回接、从 `demo` 脱钩的独立包；此切片不构成 K1–G1 全部完成。运行中 Pi 的部署副本尚未重装，无新真实 provider 运行。功能局部通过；全链路、自主采用、净收益均未验证。

### 实施记录：CL-Bench 公开回执与 Python 门面（2026-11-30）

- Python `harness.overview/search/get`、单一 `tool:name` skill 的同 kernel 本地执行和同模型 `consult` 已接入 CL-Bench extension；宿主在当前 cell 等待 RPC 时不再次运行该 kernel。child usage 单独写入并由 adapter 收集。P3/P4 的 Python 调用分别检查开关，尚未实现通用 verify runner、权限/预算统一监管。
- `submit_response` 只生成 proposal；公开 `observe` 回执按 ID 结算，拒绝/未知不推进 executed 锚点；实例结束触发 scope 退场，最后 observe 通过内部命令同步。当前 CL-Bench `observe` 回调没有结构化的 task.step 执行状态，因此只能将有已匹配 ID 的正常回调暂标为 executed；无法从回调可靠区分拒绝与环境错误，不能把本地构造的 rejected fixture 说成真实 benchmark 证明。需要 runner 增补明确的公开执行状态才能满足完整 S1。
- 定向功能检查 `node --experimental-transform-types --test tests/clbench_extension.test.ts`：4/4，通过持久 cell、发布/调用、Python skill/consult 返回值和 proposal→rejected/executed 关联；该 fixture 是功能证据。mock Pi/CL-Bench smoke 与实际 provider 尚需本切片重验。P2 generic verify、kernel generation/recovery、ARC 回接、`packages/` 干净分发及跨范式 G1 均未完成。四层状态：功能部分通过；本轮全链路未验证；自主采用未验证；净收益未验证。

### 实施记录：回执真实性与连续性修正（2026-11-30）

- CL-Bench 标准 `Observation` 不携带动作执行状态，`exploitable_poker` 非法动作也会返回普通 `observe()`。适配器现在仅当结构化 `observation.metadata.action_status` 为 `executed` 时推进已执行周期；缺失时保留 `unknown`，且允许 Agent 继续收到公开反馈。拒绝和环境错误同样不推进。原先「有匹配 ID 的正常回调就是 executed」的说法已撤销。上游需要权威状态扩展，才能在普通运行中启用真正的 executed 锚点；设置投影开关本身无法实现此事。
- 同步命令只顺序处理公开事件；错误的 action ID 和跳号不会推进 sync。Python 中的 `task` 在 receipt 同步后仍指向最近一次公开 query，`task_history` 获得已观察的回执。不能从整份日志偷读尚未同步的未来事件。`kernel_generation` 显式返回，但正式组件重载和未完成 cell 恢复仍待做。
- 定向 TypeScript 测试 **5/5**；真实 CL-Bench/Pi 本地 mock `smoke` 两步通过、**2 次 fixture completion，0 次真实 provider 请求**；`git diff --check` 通过。该 smoke 证明调用链可达，不证明自主采用。上游 receipt 缺口、P2 verify、ARC 共用 core 与独立分发仍未完成。四层状态：功能部分通过，全链路 mock 接线部分通过，自主采用未验证，净收益未验证。原先的 quick_test 是旧适配器的探索结果，不作为本次版本的真实模型验收。用户指定的 gpt-5.6-sol 真实运行仍需项目流程要求的明确付费预算。

### 实施记录：公开执行状态接线与共用源码抽取（2026-11-30）

- `tools/install_clbench_cognitive.py` 对现有 poker task 的成功与非法动作路径添加结构化 `Observation.metadata.action_status`，包含普通动作、终局和自动解决下一手的路径；未知源码形状即拒绝安装。`system.py` 仅对明确的 `executed` 推进结算周期；其他任务若未提供权威状态仍保持 `unknown`。安装副本已更新。本地 mock 的两次合法 `FOLD` 已经过 task.step/observe，零真实 provider 请求。
- 五个共用 TypeScript 模块与 Python worker/runtime 已迁至 `packages/cognitive-harness/src/`，旧 `demo/` 导出保留兼容；CL-Bench 的 Python kernel 意外退出后能恢复公开同步边界与正式已发布工具，易失变量不恢复。`feature_effective` 分开记录开关和实际结算/投影。
- 定向测试 `clbench_extension`、`arc_layered_components`、`arc_layered_reasoning`、`layered_loop` 共 **28/28**；CL-Bench/Pi、本地 HTTP mock 的 smoke 通过，**2 次 fixture completion，0 次真实 provider 请求**。`arc_layered_python.test.ts` 为 **61/73**，12 项失败集中于 `harness_state`、claim 和 prediction 的既有输出预期与当前 ARC 输出不符；尚未证明该差异来源，不将 ARC 回归标记为通过。
- 功能：上述定向路径通过，ARC 全部回归未通过。全链路：本地 mock 的两个任务动作通过，真实 provider 未验证。自主采用与净收益：未验证。P2 通用 verify、P4 统一预算与失败 child 用量、ARC 回接同一 core、独立 bundle 的 D1/G1 仍未完成。付费实验的金额/token/时间预算尚未获授权，故 `gpt-5.6-sol` 尚未发起真实请求。

### 实施记录：提交证据与失败用量（2026-11-30）

- 移除从 `tool_execution_start` 推断已提交动作的兼容回退。只有成功的 `tool_execution_end` 携带动作和 action ID 才能发送给 benchmark；schema 拒绝的 proposal 在同一 Pi session 中以 `rejected` 公开回执结算，之后才让模型修复。这避免错误或开始但未完成的调用被当成环境动作。
- `respond` 的父模型与 child usage 收集移至 `finally`，保留超时、未提交或 schema 失败前已经收到的用量；已到达的 child usage 逐条上报。进程在调用中崩溃且没有 usage event 的片段仍无法凭空估计。
- 定向 TS **28/28**、Python **6/6**；重装 CL-Bench 适配器后本地 HTTP mock/Pi 双动作 smoke 通过，receipt probe 的 rejected/executed 均通过，真实 provider 请求 **0**。源代码共用的 ARC 全量测试仍是 61/73 与 106/110 的已知失败，未将其归因为本次抽取，也不改写其预期。`git diff --check` 与 staged diff check 通过。
- P2 通用 verify、P3 完整编排执行、P4 统一硬预算、ARC/CL 共用生命周期 core、独立 bundle 和跨范式 G1 依旧未达成。功能与 mock 接线仅局部通过；自主采用和净收益未验证。真实 `gpt-5.6-sol` 实验等待明确付费预算与止损值；`quick_test` 五实例并非费用上限。

### 实施记录：公开回执上的作者验证（2026-11-30）

- P2 新增有界 `check:tool:<name>` memory 引用：Agent 自行发布同一 kernel 的 Python check 工具；只在同步已公开 receipt 后，以 `task`、当前 `receipt`、`sequence` 为输入运行，产出 supported/counterexample/unknown/error 与短 witness。回执序号和 memory version 写入 `memory-checks.jsonl`，最新结果进入下次正常请求；错误不伪装成 unknown，宿主不内置任务判断。
- CL-Bench 定向 fixture 验证 rejected 回执产生反证并显示在后续上下文。尚未验收未绑定引用诊断、跨版本 witness 聚合、P3 的 method/completion_check 执行与 P4 的统一父子硬预算；P2 此处仅是窄验证切片。

## 20. 关键架构决定（ADR，均为 proposed）

### 实施记录：P3 作者完成检查与 ARC 回归定位（2026-11-30）

- CL-Bench orchestration 的 `completion_check: tool:<name>` 在已公开 receipt 同步后执行 Agent 发布的 Python 工具，输入为 task/receipt/sequence，结果与错误写入 `loop-checks.jsonl` 并在下轮显示。作者给出的 done 不改变 benchmark 的 instance_complete；method 作为作者文本显示，不假装已经自动执行为 skill。
- `system.py` 只取成功 `submit_response` 的 ID；新增父子累计 token/call artifact。现有 `UsageEvent` 为估算计量，不承诺网关账单；无 usage 的失败请求仍未知。
- staged `demo/` 共用模块与抽出的 `packages/cognitive-harness/src/` 内容逐一规范换行比较，七个文件相同。ARC Python 测试当前预期与 ARC 当前行为的 12 项差异不能归于本次纯源码搬迁；ARC 全量回归仍失败，需选定正确历史基线再修复或明确变更。跨范式干净 bundle 与共享生命周期 core 尚未通过 D1/B1/G1。
- 定向 CL-Bench 测试 8/8；真实 provider、自主采用和净收益仍未验证。真实请求前仍需确定时间/token/费用止损。

### 实施记录：固定 Pi、失败计量与运行参数（2026-11-30）

- CL-Bench adapter 启动时要求当前 checkout 的 Pi CLI 为 0.87.0；不再回退到全局 Pi。`respond` 对 assistant 已结束但无 usage 的消息生成未知计量事件，对已提交而未收到完整消息的 prompt attempt 标记未知；child consult 即使抛错或没有 usage，也留下未知记录。已知 token 累计不把未知值填零。CL-Bench 上游 runner 在 `respond` 抛错时不会调用 `consume_usage_events()`，故失败前的事件可能只在 adapter artifact 中汇总，不能宣称 benchmark interaction 用量完整。
- 重新安装 adapter；定向 TS 33/33、Python 6/6；新增失败 child 未知计量 fixture 后 CL-Bench TS 12/12。真实 Pi + CL-Bench + 本地 HTTP fixture 双动作 smoke 通过，两个 fixture 请求，真实 provider 请求 0。`git diff --check` 与 staged check 通过。运行脚本的 dry run 解析为 `gpt-5.6-sol`、`thinking=medium`、poker `quick_test`、五实例、一 run、一 worker；开关在 adapter 启动时显式开启。这个设置不构成父子总费用或 token 硬上限。
- 四层证据：定向功能通过；mock 全链路可达；真实 provider 自主采用未验证；净收益未验证。B1 共享生命周期 core、D1 脱离源码树 bundle、G1 新范式、P4 父子硬预算及 ARC 既有回归仍是开放项。因用户尚未给出具体付费预算和止损条件，本轮继续保持真实 provider 请求 0。`docs/deferred-research-todos.md` A（adapter 边界）、C（父子总成本）、D（投影后的认知连续性）不因上述接线检查而关闭。

### 实施记录：P3 方法执行与实例退场（2026-11-30）

- 当 Agent 明确写 `method: skill:<name>` 时，CL-Bench runtime 在下一公开 receipt 后以当前公开 task、receipt、sequence 调用该 skill 的唯一 Python tool 绑定；结果或失败进入 `loop-methods.jsonl` 和下一轮上下文。普通 method 文本只显示，不自动执行。未绑定 skill 报错；修订 orchestration 清除旧结果；episode scope 在完成回执后退场。此执行路径替代 Agent 在每轮重复手动发起相同的作者方法。下一真实模型行动是否改变仍待轨迹验证。
- CL-Bench 定向 TS 10/10；共用组件、投影与 loop 的定向 TS 合计 32/32；Python 定向 6/6。本地 HTTP mock + 实际 Pi/CL-Bench 两步 smoke 与 receipt probe 通过（2 个 fixture 请求，0 个真实 provider 请求）。适配器已重新安装，`gpt-5.6-sol` 的 quick_test dry run 解析为五实例、一 run、一 worker；`git diff --check` 与 staged check 通过。
- 功能：上述切片通过；ARC 全量回归、跨版本绑定、P4 父子硬预算仍未通过。全链路：mock 接线通过；真实 provider 未验证。自主采用及净收益：未验证。B1 共享生命周期 core、D1 独立 bundle 与 G1 跨范式验收仍未完成。后续需先完成这些设计验收，再在用户给出的付费预算和止损条件内运行真实 `gpt-5.6-sol`；dry run 与 mock 不证明自主创建组件或任务收益。

### 实施记录：Prime 关断负例与安装复核（2026-11-30）

- 修复测试中未显式开启 P1/P2 却依赖其功能的环境隔离问题。新增四个 Prime 开关关闭的负例：`@tool` 自动发布、显式 Python tool 发布、memory 读取与上下文注入、Python search/skill 和 consult 均按相应边界拒绝或不展示；开关不再仅是 manifest 声明。通用 Python cell 仍能执行。
- `node --experimental-transform-types --test --test-concurrency=1 tests/clbench_extension.test.ts tests/cognitive_components.test.ts tests/arc_layered_reasoning.test.ts tests/layered_loop.test.ts` **30/30**；`python -m pytest -q tests/test_task_python_server.py tests/test_arc_layered_evolution.py` **6/6**。重新安装 adapter 后，真实 Pi/CL-Bench 的本地 HTTP fixture 双动作 smoke 与 rejected/executed receipt probe 通过，**2 次本地 fixture 请求、0 次真实 provider 请求**。安装副本来自本 checkout，`.env` 只核对键名，未展示值；`-DryRun` 解析为 gpt-5.6-sol、thinking=medium、五实例、一 run、一 worker。
- 功能：上述定向路径通过；全链路：本地 mock 可达。真实 provider 自主采用、父子总成本及净收益未验证。上游完整 ARC 回归、P4 统一硬预算、B1 共享生命周期、D1 独立 bundle、G1 新范式仍开放。`quick_test` 与每 turn 的 300 秒 timeout 都不是总 token/费用止损；真实运行须先将用户授权的预算和停止规则写进实验协议并接入硬限制。关联待办 A（adapter 边界）、C（父子通信/总成本）、D（投影连续性）保持开放。

### 真实 provider 探索协议（2026-11-30 已授权时间预算）

- 探索运行：`D:\autoresearch_pi_project\.env`；配置 provider `openai`、model `gpt-5.6-sol`、thinking `medium`；`exploitable_poker/quick_test`（seed 42，五个实例），一次 stateful rollout 加一次 CL-Bench stateless baseline，单 worker。reasoning projection、action-cycle settlement、Prime P1–P4 启用。允许 Agent 自主选择不用组件；不得以脚本强迫创建来充当自主采用证据。
- 主要观测：每实例利润、合法/拒绝动作、完成数、组件定义/成功调用、首次实际复用、后续行动、投影事件、父子总已知 input/output/reasoning 与未知片段、墙钟。stateful 与 baseline 的初态/动作历史独立；单次结果只作探索，不能据此判定净收益。负例是模型合理不使用、工具试用失败、拒绝回执、无权威回执或预算先耗尽。
- 停止与资源：用户明确授权 **token 无上限、总墙钟时间上限 1 小时**。`run_clbench_bounded.py` 在外层启动单一 CL-Bench 进程组，整次 baseline 加 rollout 共享 3600 秒；到期终止进程树并记录 exit 124。单 worker 顺序运行，但若超时，部分 live snapshot 仅包含当时已经提交的公开步骤，不能当作完整 task 成绩。父及 child 的已知 token 和未知用量仍分别报告；没有 token 或账单硬上限，成本并不封顶。CLI `--runs 1`、五实例、每次等待 300 秒都不是总时间限额。
- 判定边界：已通过定向功能与本地 mock 接线；真实自主采用与净收益尚无该版证据。确认性对照需另定独立样本数和可接受退化，在探索后另行授权预算。上述配置不因写入协议而代表真实请求已经发起。

### 真实运行结果：gpt-5.6-sol / quick_test（2026-11-30）

- 在授权的 3600 秒墙钟窗口内完成一次 stateful rollout 和五实例 stateless baseline，单 worker、medium thinking。实际退出 0，外层耗时 366.922 秒；模型配置和 1 小时边界见 CL-Bench `results/exploitable_poker/bounded/cognitive-20261130-212510-e0fc0c92/manifest.json` 与同目录 `console.log`。这次通过实际 provider，非本地 fixture。
- Rollout 五实例均完成，20 次任务交互，逐实例奖励 `[-2,+2,-4,+3,-2]`，总奖励 **-3**，score **-0.6**。Baseline 五实例总奖励 **+5**，累计 gain **-8**。各自轨迹见 `results/exploitable_poker/traces/cognitive-20261130-212510-e0fc0c92/run_0000.json` 和 `baseline.json`。这是一组探索样本，不足以估计净收益或因果效果。
- Rollout 的 provider 返回并被 CL-Bench 汇总为 20 calls、218002 total tokens（其中 cached input 186496、uncached input 28378、output 3128、reported reasoning 1252）；baseline 20 calls、123603 total tokens。output 与 reasoning 不叠加。CL-Bench 输出的系统 compute `-$0.4953136` 是价格表估计及该实现的记账符号，非网关账单；baseline 另计。rollout adapter artifact 记录 parent+child 已知 20 calls、未知 0；该次未见 child 采用。账单费用仍未核实。
- Adapter artifact `results/exploitable_poker/traces/cognitive-20261130-212510-e0fc0c92/artifacts/run_0000/artifacts.json` 记录六项 flags 全部启用，`settled_cycles=20`、`feature_effective.executed_settlement=true`；`feature_effective.reasoning_projection=false`，投影事件 0。组件 stats 为空，memory/method 事件 0，work 文件 0。故本次正常任务运行中没有观察到自主创建或调用可复用组件；投影虽启用，历史没有达到实际投影条件，不能宣称发生过压缩。
- 四层结论：定向功能通过；真实 provider 到任务动作、公开回执及结果的全链路可达；自主采用在这一样本中为 **0**；净收益未验证。下一可证伪检查是分析 20 次真实决策中是否存在明确重复计算机会及为何未调用 Python/组件；固定一个主要因素后再预先登记独立对照。B1、D1、G1 与 P4 token 硬预算仍未交付，但本次用户明确不设 token 限制，外层 1 小时停止已生效。

### 真实决策诊断与可观测性修正（2026-11-30）

- 逐条检查同一 `run_0000.json` 的 20 次公开 Query/Response：五手均经过 PREFLOP、FLOP、TURN、RIVER；12 次 CHECK、6 次 RAISE、2 次 CALL，20 次都有 `executed` 回执。Agent 的动作理由多次引用已观察到的对手跟注与宽范围（第 9、10、13、14、16、17、20 步），说明有跨手模式归纳，但这段轨迹无法单凭文字证明需要重复执行同一段可复用计算；未观察到明确的程序化计算瓶颈。`component_stats={}`、work/为空及 memory/method/check 事件为 0，只能确认未发布/使用相应持久组件；原先产物没有按工具名记录普通 `python` 调用，不能以空组件库单独证明 Python 从未调用。
- 修正这个诊断缺口：CL-Bench adapter 今后在 artifact 的 `pi_tool_calls` 按工具统计 started/succeeded/failed，来自同一次 Pi 事件流，不增加 Agent 提示、模型请求或必经门槛。下一普通运行可直接区分是否尝试 Python、发布入口与 submit_response，失败也计入。此次既有轨迹不能倒填该字段，且不因诊断结果立刻追加付费运行。
- `run_0000.json` 的 rollout 汇总为 20 calls、218002 total（28378 uncached input、186496 cached input、3128 output；1252 reasoning 已包含在 output）；baseline 20 calls、123603 total（28007 uncached、92160 cached、3436 output；1630 reasoning 已包含）。两者的 CL-Bench 系统 compute 分别为 `-$0.4953136` 和 `-$0.151028`，均为价格表估算与符号约定，不是可核实网关账单。历史轨迹不能断言同样预算下收益。
- 下一可证伪的单因素检查：在能观察 `pi_tool_calls` 的普通、无强制工具运行中，审阅是否出现多次相同计算及 Agent 对内核入口的识别；若无明确重复任务，零组件是合理选择，不以更多提示强推发布。A 的跨 adapter 统一 core、C 的父子预算、D 的投影后语义连续性仍开放。
- 当前 Git 对照复核：本地 `codex/qwen27b-cognitive-harness` 指向 `8a5a4634`，是本 CL-Bench checkout 提交 `59232782` 的祖先；设计早期写的 `4e6bf3f` 对象现在不可从本地仓库解析，不能再称它为现行分支头。源分支在此前已加入独立的 boundary evolution 审计、同模型工具调用、结束判定与反馈（见源 `demo/arc_layered_extension.ts`），而 CL-Bench extension 当前没有对应自主 ADAPT 调度。它提供 TASK 内自发创作入口，但不等价于已迁入源分支完整自进化闭环。零组件的因果原因仍不确定；跨实例演化审计缺失是明确的功能差距，不能靠一次普通运行推断成模型能力问题。迁移完成仍需抽取领域无关的演化会话并在 ARC、CL 两端验证成本及动作权限。

### 边界 ADAPT 实施与探索协议（2026-11-30）

- 机会和窄命题：此前真实五实例运行在反复公开反馈后没有组件创作，且 CL-Bench 缺少源 ARC 分支的独立演化回合。在已完成且尚有后续实例的公开边界，隔离的同模型审阅可减少 TASK 的创作决策负担；若四次审阅均无可验证的可复用变化、或用量/等待损害任务进展，则不成立。无重复程序化工作、公开证据不足时不创建是合理负例。
- 单一主要因素是增加 ADAPT 回合，复用同一组件库和 kernel，最多三轮、每界 120 秒，最多一次组件修改；无环境动作，下一公开 query 尚不可见。Python 仍是本机执行环境，不是文件系统沙箱。父子 usage 写入同一 benchmark 计量通道，失败/超时无完整 usage 时记 unknown。运行时自动触发边界，Agent 决定是否创作；结果进入下次 TASK 的组件索引/装配及后续调用，实例结束时可再修订或停止。
- 现有用户授权仍是单次总墙钟 3600 秒、token 无上限、无费用上限；同一配置 `gpt-5.6-sol`、medium、五实例 quick_test、stateful 与 stateless baseline，四个 ADAPT 边界均计入时间和已知用量。此次与先前无 ADAPT 的单次探索对照只能说明行为和成本线索，不能证明净收益。停止规则为外层限时或运行失败；检查公开行动、ADAPT 自主决定/发布/调用、用量、奖励、projection 与失败片段。四层状态在运行前：定向功能 32/32 加新跨实例 fixture 通过；本地 mock 链路待重验；该版本真实自主采用与净收益未验证。

### 边界 ADAPT 真实探索结果与决策（2026-11-30）

- `gpt-5.6-sol`、medium、同一 `.env`、五实例 quick_test 与 stateless baseline；四个跨实例 ADAPT 边界，全部 Prime 开关、权威 action-cycle settlement、reasoning projection 开关开启。外层一次 3600 秒 deadline，实际 exit 0，耗时 536.969 秒。证据：`D:\clbench-qwen-cognitive-https\results\exploitable_poker\bounded\cognitive-20261130-220312-b8b6c59d\manifest.json`、同目录 `console.log`，及 `results/exploitable_poker/traces/cognitive-20261130-220312-b8b6c59d/run_0000.json` 与 `artifacts/run_0000/artifacts.json`。真实 provider，不是 fixture。
- 五手均完成、20 次任务动作全部有 executed receipt；reward `[-2,+2,-2,+3,-2]`，总 -1、score -0.2。baseline 总 +5.5，累计 gain -6.5。两条路径有各自独立历史；与先前一次无 ADAPT 的探索（-3）不可作配对因果结论。31 次模型请求、320471 reported total tokens，其中 TASK 20 次/231709，ADAPT 11 次/88762；已知 input 97928、output 9423（其中 reasoning 2782 已包含），cached input 213120；unknown 0。CL-Bench system compute `-$0.187060` 是价格表估算和符号约定，不是网关账单。
- 四次 ADAPT 都自主读取公开证据并定义/修订同一个 game-scoped memory `tom_poker_profile`（v1–v4）；跨手装配与读取统计 35 次。后两次先尝试超长 memory body 被验证拒绝，压缩后成功修改；当第三轮完成修改但未发 finish 调用，原实现记录 `incomplete`，组件仍已提交。这暴露结束判定与实际变更不一致，现已改为有已提交 mutation 且未超时则标 `evolved`，定向测试覆盖；该修复发生在真实运行**之后**，不倒填其原日志。没有 Python 工具或 skill 的发布/调用，`pi_tool_calls` 只有 `submit_response` 20 次；memory 被注入/读取不等于证明改变后续动作。projection 开关启用但实际 0 次，不能声明压缩效果。
- 功能：定向 TS 33/33、Python 6/6；跨实例 fixture 证明 ADAPT 同模型、公开边界、component 版本、下一实例挂载、child usage 和记账；重新安装适配器后的本地 HTTP fixture/Pi/CL-Bench smoke 两任务动作与五次 mock completions 通过，真实 provider 请求 0。真实全链路：上述五手、四次 ADAPT 可达。自主采用：确有 4 次 memory 创作/修订，但没有可执行 Python 组件；后续行动利用与否仍需逐轮语义核对。净收益：未验证，单样本低于本次 baseline 且多 11 次模型调用；不能声称方案已提升成绩。
- 下一步保持实验状态，审阅 memory 的证据准确性、被装配后的后续动作是否真的依赖它，再以预先固定的独立对照检验任务表现和总成本。B1 共用完整生命周期、D1 干净 bundle、G1 新范式及 P4 统一硬预算仍未通过；ARC 完整回归及投影连续性未验证。A/C/D 延后事项仍开放。

| 决定 | 背景与选择 | 收益 | 代价/未选择项 |
| --- | --- | --- | --- |
| ADR-1：复用 Pi + native CPython | 已有进程/RPC、模型与版本实现，抽取而非重写 | 迁移的主要变量可控 | 需要 Node+Python 环境；暂不改纯 Python Agent |
| ADR-2：一个组件持久真值 | 源方案已有 LayeredComponents，其他 memory 入口接同一 store | 避免定义/注入/调用版本分裂 | 需明确 Pi runtime memory 的接管次序 |
| ADR-3：kernel 无领域依赖 | 任务范式通过公开输入与 connector 表达 | 新 bench 不改 kernel | 原有 ARC helper 留在兼容扩展 |
| ADR-4：分析持久、发布显式意图自动提交 | @tool 表达发布，宿主负责版本与绑定 | 减少再次填表、代码复制和跨周期等待 | 不打包任意闭包/现场对象，依赖不明须修正 |
| ADR-5：权威 receipt 结算 | 不同 bench 对动作有同步/异步差异 | projection/反馈不提前，失败可追踪 | CL-Bench 需 observe 关联；未知结果不能自动重试 |
| ADR-6：单 kernel 顺序执行 | 共享 namespace 且已有顺序 transport | 避免同 kernel RPC 重入等待，便于计量 | 不引入并发分析 worker；consult 不共享父活动 cell |
| ADR-7：完整 bundle 先本地验收 | 源仓库资源/依赖路径尚不独立 | 打包可重复安装，不靠开发机偶然环境 | 先做构建/资源清单，registry 发布后续决定 |

### 最新源提交同步记录（2026-12-01）

- 源工作树的 `codex/qwen27b-cognitive-harness` HEAD 为 `f4fd0828310a6bdfc53eca9884889da459a3e18b`；该工作树与目标工作树的本地分支引用并不同步，目标仓库中同名引用仍为较早的 `8a5a4634`。目标 `codex/clbench-cognitive-harness` HEAD 仍为 `59232782cbead86115e421dba7a84e49d5fe1cfd`。目标的 staged、unstaged 与 untracked 迁移工作保留原状；本次同步为目标工作树的代码移植，**尚未将源提交纳入目标 Git 历史**。
- 将该源提交中的 win anatomy、因果像素变化与试验记录、跨关卡工具健康/试用与状态摘要、策略隔离及改写熔断、重复观察 offload、工具效用追踪和压缩前的证据快照接入 ARC 兼容路径；CL-Bench 的公开回执、同一 Python kernel 和边界 ADAPT 保持原边界。证据快照只从已验证 memory 检查、当前工具状态和真实动作构造，不把模型文本当成已验证事实。
- 功能正确：定向 Node 测试 29/29（context、win anatomy、components、CL extension、ADAPT）通过；Python `test_arc_layered_evolution.py` 4/4。ARC extension/Python 旧测试全量为 165/186，21 项仍失败，含旧文本/健康回执断言与旧预测/claim 输出预期；不得宣称 ARC 完整回归通过。`git diff --check` 与 staged check 通过。
- 全链路：本次增量尚未运行完整 ARC 或真实 CL-Bench provider；此前本地 mock 链路和五实例真实探索属于同步前版本。自主采用：本次增量未验证。净收益：未验证；此前单次五实例负收益不能归因于此次未运行的变更。
- 下一可证伪检查是用固定公开回执序列验证压缩后的约束/反证会进入后续模型输入，并在同一提供方、预算和任务上检查工具维护与决策是否降低重复分析成本。延后事项 A（跨 adapter 边界）与 D（压缩认知连续性）仍开放。

设计评审的核心问题：新 benchmark 是否只接公共 I/O；Agent 是否能在同一个 Python 会话自然完成“写、试、用、改”；每项机制是否有后续实际消费点；失败、scope、预算及模型/环境历史是否仍可审计。通过源码拆分或文档评审不能替代运行验收。

### 源分支 Git 历史合并（2026-12-01）

- `codex/clbench-cognitive-harness` 已通过双父提交 `edebe9035d5d7c93552ca41dc89e7b3f1fd59f40` 合并源 HEAD `f4fd0828310a6bdfc53eca9884889da459a3e18b`，因此上文“尚未将源提交纳入目标 Git 历史”仅记录合并前状态。合并提交采用无冲突的历史合并树；CL-Bench 适配及本次代码移植仍作为原有待提交工作保留。
- 合并前的 72 项 staged、unstaged、untracked 工作已恢复：逐项核对工作树 blob 与备份一致、原 staged 文件的 index blob 一致。相对于新 HEAD 的 `git status` 分类及数量变化，不能直接与合并前状态作字面比较。恢复用 stash `2234296ac33f1c21269a8f5dbbd984748e76b59e` 暂留作备份。
- 合并后的定向 Node 29/29、Python `test_arc_layered_evolution.py` 4/4；staged/unstaged `git diff --check` 通过。ARC 全量回归的既有 21 项失败尚未排除，本次没有真实 provider 运行。功能仅限所测切片；CL-Bench 完整真实链路、自主采用和净收益均未因合并提交得到新的证据。

### CL-Bench 可执行组件的修订与跨任务入口（2026-12-01）

- 真实机会：五手 poker 的普通运行已见同模型 ADAPT 自主修订 memory，但没有可执行 Python 工具；短局面缺少明确的重复计算，零工具不能直接归咎于模型。Frontier 参考中的“反馈后修订、下轮装配”是生命周期参考，不是已证实的因果收益。窄命题：当 Agent 自行赋予 Python tool 自动角色后，`reflect_component` 修订或恢复不应使角色绑定丢失；跨任务公开回执应能正确结算已执行的报告。负例：无角色工具不自动执行，超时不结算；自动角色结果形状正确并不证明语义正确。
- 修复 CL extension 的工具版本修订/恢复绑定：继承当前或被恢复版本的 Agent 所选 `digest/checker` 角色，重写已校验源码的 binding fingerprint；下一公开 input 可以实际运行修订版，恢复时运行历史版。没有强制模型创建组件，也没有把自动检查改成任务动作门禁。
- 为 blind spectrum monitoring 的已提交报告在 task 边界标 `action_status=executed`，而超时为 `unknown`；安装器仅识别已知源码形状且幂等。此任务的公开频谱重复归纳更有机会使用 Python，但本机 `default` 的冻结 corpus 尚未安装，dry-run 成功不代表可运行，更不能读取隐藏通道真值补齐它。90 scans 与逐界 ADAPT 在既有一小时窗口下不适合未经单独预算审阅直接启动。
- 费用零的功能证据：角色修订测试先失败（无 `role-checks.jsonl`）后通过；Node `clbench_extension` + `cognitive_evolution` **19/19**；CL venv Python 定向 **7/7**（系统 Python 缺 `litellm` 的 4 项失败为环境依赖，改用安装环境后通过）；`blind_spectrum_monitoring` CLI dry-run 成功，仅验证配置解析。本地 HTTP fixture/Pi/poker smoke 两步通过，5 次本地 fixture completion，0 次真实 provider 请求。安装器已重装到 CL checkout；`git diff --check`（staged 与 unstaged）通过。
- 四层：功能已测切片通过；真实接线只测 poker 本地 fixture，spectrum 没有完整真实链路；真实 provider 的角色修订、跨频谱任务自主采用均未验证；净收益未验证。此前真实 poker 五手的负 gain/零工具仍是独立探索证据。下一检查是准备合法公开 corpus 与有界频谱运行，评估真实机会→自主 Python 创作/调用→跨 scan 修订及总体成本；不把 CLI dry-run 当作任务通过。通用 EvidenceRecord、独立包、ARC/CL 同核生命周期、P4 统一硬预算及 A/C/D 延后事项继续开放。

### 公开历史入口与第二次六 scan 探索（2026-12-01）

- 真实断点：第一次六 scan 普通运行虽有四次 memory 审阅，却没有 Python 或可执行组件调用。单因素假设：ADAPT 中可访问完整、截至当前的公开历史，并在后续 TASK 显示 probation memory 的有限候选正文，可减少重复取证或认知失联；不保证 Agent 必须发布工具。负例是仍只写 memory、候选错误、Python 取证过长或任务质量下降。上一六 scan 的 `cognitive-20261201-144430-8b3aa769` 作为探索性旧版比较器，不构成独立重复对照；时间上限 3600 秒、同模型与六 scan，本机非官方 schedule，父子已知用量及未知片段均计入。
- CL extension 的顺序 sync 与意外重启恢复都把截至当前 sequence 的 `public_events` 送入持久 Python；ADAPT 的 `python_inspect` 使用同一公开状态，不能读取未来输入。TASK 在下一轮看到 probation memory 的截短候选及未确认标签，不把候选直接计为已验证使用。新增 fixture 覆盖跨 episode 截止边界、receipt 反馈和 kernel 重启，Node `clbench_extension` + `cognitive_evolution` 21/21，`git diff --check` 通过。重装到 CL checkout 后 dry-run 成功；这些仍是功能/配置证据。
- 真实 provider：`D:\clbench-qwen-cognitive-https\results\blind_spectrum_monitoring\bounded\cognitive-20261201-151808-4a1e0a84\manifest.json` 与 `console.log` 记录 `gpt-5.6-sol`、medium、`.env` 驱动、六 scan 加六 baseline、一次一 worker，外层完成 exit 0、耗时 701.594 秒。`traces\cognitive-20261201-151808-4a1e0a84\run_0000.json` 得分 0.2654、累计 reward 1.5925；baseline 0.2136、reward 1.2814；gain +0.3111。相同任务种子但 baseline 各自独立历史，单次 gain 不能推断因果或净收益。六次提交均结算；reasoning projection 已开启但实际 0 次。rollout 20 次模型调用、已知父子 input 153252/output 6899（reasoning 897 已含于 output）、unknown 0；CL-Bench 估算 compute $0.653298，非核实账单。
- 自主采用层：五次边界 ADAPT 中四次成功发布/修订 game memory `persistent_spectrum_map` v1–v4，一次 v2 修订尝试因 2400 字符限制失败；ADAPT 在边界 4/6/8/10 使用 `python_inspect` 读取历史，证明公开材料可达。普通 TASK `pi_tool_calls` 只有 `submit_response` 六次，没有 `python` 或 `reflect_component`；组件统计 memory reads 12、invocations 0；没有 `@tool`、digest/checker、skill 的发布或调用。候选被展示/读取的计数不能证明后续动作依据它。一次六 scan 涉及人工检查过的重复归纳机会，但 Agent 仍选择文字 memory，不能说可执行闭环已跑通。
- 原因定位：CL adapter 的通用 kernel、组件装配、边界触发和公开历史入口已经接线；断点在 Agent 的候选→可执行发布→实际复用，而非缺少 Python session。ADAPT 的 `python_inspect` 被用作一次性打印完整长 query（含重复任务简述），而非编写/试用复用函数；两次 memory 超长退回又消耗演化轮。当前六 scan 的有限复用窗口和文本 memory 的低前置成本，亦可能使不写程序合理；不能从单样本把原因归结为模型意愿或 prompt 缺陷。投影阈值没有被有效触发，不能归因为得分变化。
- 四层：功能定向通过；本机非官方 CL-Bench + 真实 provider 的 TASK/ADAPT/receipt 全链路可达；自主可执行组件采用失败（memory 自主创作成立）；净收益未验证。下一可证伪检查应固定一个改变，例如仅缩减 ADAPT 公开历史检索的默认输出，观察是否从冗长回显转向可执行工具试用；随后在重复工作更明确且足够长的合法任务上预定独立对照，评估任务质量及父子总成本。A（共用 adapter 边界）、C（父子总成本）、D（压缩连续性）仍开放；未完成独立 bundle、ARC 同核回接和跨范式冻结。

### ADAPT 创作限制移除（2026-12-01）

- 真实失败：第二次六 scan 中两次 memory 修订被 2400 字符门槛拒绝；原 ADAPT 每回合最多一次组件变化，使 memory、Python 工具及编排无法在同一次审阅组合。窄命题：去掉这两项与语义无关的创作上限，可使 Agent 在一个审阅中完整发布跨层候选而不浪费轮次；如果多项变化的失败率、父子成本或后续任务质量恶化，则不能称有净收益。比较器是旧版探索轨迹，仅用于定位失败，不作为确认性收益对照。
- 共用 component store 的 memory 长度上限移除，非空、版本和其他 kind 原有校验保持；ADAPT 会话与 Python 发布入口允许多次修改及多个 `@tool`，仍受已配置的三轮、120 秒、公开证据、无环境动作和版本检查约束。长 memory 只在 CL-Bench 自动上下文中截短至 1800 字符，保留按需读取完整版本，以免取消存储上限变成无界常驻模型输入。该共用 store 变化也影响 ARC，未将 ARC 真实模型行为认定为通过。
- 功能验证：Node 定向 `clbench_extension` + `cognitive_evolution` 22/22，涵盖同一 review 中两个工具与跨 kind 长 memory，`git diff --check` 通过。真实 provider 未重跑；全链路的多组件审阅、自主组合采用与净收益均未验证。外层 1 小时预算只约束整次运行，三轮/120 秒仍可能成为自主复合修改的限制，暂不擅自移除故障止损。

### ADAPT 限制放宽后的真实探索协议（2026-12-01）

- 用户明确要求启动真实实验。采用 `D:\autoresearch_pi_project\.env`、`gpt-5.6-sol`、medium、`blind_spectrum_monitoring/cognitive_diagnostic_six` 六 scan，普通 stateful 一次及 benchmark 自带 stateless baseline 一次、单 worker。此本机非官方 schedule 可与上次六 scan 探索作诊断比较，不声称独立确认；本次主要变量是 ADAPT memory 长度与单次多组件限制放宽，既有轨迹还包括其他历史变更，不能从分数差异单独归因。
- 外层进程树墙钟上限 3600 秒，系统单次等待 600 秒，ADAPT 保留三轮/120 秒；不设置 token 或金额硬上限，实际费用不能实时核实，失败或超时保留 partial trace。若任务明显无法取到公开输入或 provider 连续失败，则停止，不扩大预算或改协议后混入本样本。
- 预先检查：是否自主创作超过旧上限的 memory、是否一次 ADAPT 多层修改、是否发布并实际调用可执行组件；检查后续任务动作是否利用、公开反证是否修订。负例包括只修订文字 memory、工具零采用、超长上下文增加成本或任务质量下降。记录完成 scan、得分/gain、父子总调用与 token、ADAPT 状态、角色和工具日志、projection 实际事件、耗时及失败。单样本即便高于 baseline 也不宣称净收益，后续确认需固定预算的独立重复对照。

### ADAPT 限制放宽后的真实探索结果（2026-12-01）

- 运行 `cognitive-20261201-155545-ecc78644` exit 0，352.016 秒；配置 dry-run 先通过。真实 `gpt-5.6-sol`/medium，六 scan stateful 与六个 stateless baseline，公开结果与完整轨迹分别见 `D:\clbench-qwen-cognitive-https\results\blind_spectrum_monitoring\bounded\cognitive-20261201-155545-ecc78644\manifest.json`、同目录 `console.log` 及 `D:\clbench-qwen-cognitive-https\results\blind_spectrum_monitoring\traces\cognitive-20261201-155545-ecc78644\run_0000.json`、`artifacts\run_0000\artifacts.json`。六次报告均权威结算，response validation errors 0，未知 usage 尝试 0；运行结果 0.2654（累计 reward 1.5925），baseline 0.2136（1.2814），gain +0.3111。与上一探索运行的分数恰好相同；同 seed 且任务可能高度确定，不能解释为本次改动无效或有收益。
- 本次第一处 ADAPT 在同一 review 连续定义 game memory 与 level skill，两次 `reflect_component` 均成功，证明此前单次修改限制确已在真实 provider 链路解除；memory 后续修订至 v4，五个边界依次 evolved×4、incomplete×1。skill 为 level scope，下一实例已 dormant，仅在 ADAPT 中读取；没有发布 Python `@tool`、角色 digest/checker 或实际 skill 调用。TASK 有 3 次 `python`、1 次 `read_component` 和 6 次 `submit_response`；memory reads 12，skill reads 5，二者语义 invocation 0。未从本次 artifact 确认 memory 是否超过旧 2400 字符，不能声称该限制实际被利用。ADAPT 的 `python_inspect` 仍主要用于翻阅公开历史；最后边界连续检查历史却无 mutation，记为 incomplete。后续动作受 memory 影响程度未作逐轮反事实归因。
- 开关：reasoning projection、action-cycle settlement、Prime P1–P4 均 true；executed settlement 有效，projection 实际事件 0。stateful 父子已知 usage 25 calls、input 136085、output 6585（其中 reasoning 1237，勿重复计入），与 CLI 的总 25 calls/222670 tokens 为不同统计口径；CL-Bench compute $0.388040 为估价，不是 provider 账单。此次相比上次 20 calls/153252 input/6899 output 增加了模型调用而输入口径下降；两次探索不能作受控成本对照。
- 四层：定向功能测试 29/29；真实 TASK→receipt→同模型 ADAPT→多层发布及后续恢复可达；自主多层创作已观察，但可执行工具自主发布/使用未观察，跨实例 skill 也未活跃；净收益未证，单次相对 baseline 的正 gain 不能归因于限制放宽。下一窄检查需确认 skill scope 与任务复用窗口的关系，审阅 memory 正文长度和具体后续 action 利用，再以独立重复/消融验证质量和父子总成本。A/C/D 延后事项仍开放。

### Frontier ADAPT 提示适配（2026-12-01）

- 观察：六 scan 真实轨迹中，文字 memory 持续修订，skill 因 episode scope 休眠，重复 Python 分析未沉淀为工具。原 ADAPT 仅给简短审阅指令，Agent 需要从接口自行推断何处取证和下一轮如何消费组件，尚无证据证明这是未采用的唯一原因。命题是明确「机会→载体→下一轮消费→效果复核」可减少重复取证和只创建不使用。若同预算下仍重复取证、组件仍无后续使用，或得分/父子总成本恶化，提示改写的收益命题不成立。
- 参考本地 `codex/frontier-cognitive-core` 工作树 `integrations/frontier_engineering/runtime.ts` 的目标、输入、输出、L1–L5 可优化对象、进化路径及效果复核。选用 CL 专用 Markdown，由现有演化会话直接发送，复用已有 `reflect_component`、`python_inspect`、`finish_evolution`。逐层机会用于诊断，不新增层级字段、发布门禁、模型轮次或任务提示。动态材料增加组件 scope 及切换后的状态，并在可用时给出当前 loop。长提示的额外输入只出现在 ADAPT 请求，实测 token 差异待后续真实对照。
- 评估：本轮真实 provider 请求为 0。功能验证覆盖调用方 prompt 透传、六部分、五层、scope 和完成协议，旧提示回归先失败，更新后定向 29/29 通过。全链路以 Windows 本机 CL-Bench/Pi 0.87.0 和 HTTP fixture 验证真实任务两步及 ADAPT 请求，fixture 判定 `no_change`。自主采用、净收益未验证。后续对照固定同一任务序列与三轮/120 秒边界预算，比较旧/新提示下的下一行动语义使用、重复工作、质量和父子成本。A 的 adapter 边界、C 的父子成本、D 的压缩连续性仍开放。

#### 新提示真实重跑协议

- 沿用 `D:\autoresearch_pi_project\.env`、`gpt-5.6-sol` / medium、`blind_spectrum_monitoring/cognitive_diagnostic_six`（seed 42，本机诊断 schedule）、一次普通 stateful rollout 与六个 stateless baseline 实例，单 worker。reasoning projection、action-cycle settlement、ADAPT、Prime P1–P4 开启。主要变更为 ADAPT 固定提示及配套 scope/状态/loop 输入，相对上一轮 `cognitive-20261201-155545-ecc78644` 做探索性比较。
- 总墙钟止损 3600 秒，系统等待 600 秒，ADAPT 三轮/120 秒，无 token 或金额硬上限。完成或者失败、超时即结束本次运行，保留对应轨迹。检查六次结算及任务分数、父子用量与耗时，并区分主动发布、后续可见、实际调用及其对下一行动的作用。只写文字、同样反复取证、组件到下一实例休眠都保留为负例；单次同 seed 的差异不判定净收益。

#### 新提示真实重跑结果

- `cognitive-20261201-171802-b61288fc` 在 Windows 本机真实 CL-Bench 与 `gpt-5.6-sol` / medium 上 exit 0，耗时 342.688 秒；方案组、无状态基线均完成 6/6。方案累计 reward 1.6970（平均 0.2828），基线 1.2814（平均 0.2136），gain +0.4156。旧提示轨迹累计 1.5925（平均 0.2654），本次平均高 0.0174，gain 多 0.1045。两次前两扫得分相同；从第三扫开始本次每扫更高。同 seed 单次顺序比较的效果归因未证。
- 五个 ADAPT 均以 `evolved` 结束，主动将 run-scope `memory/spectrum_map_seed42` 从 v1 连续更新至 v5。最后一次复盘明确提到保留第 5 扫新出现的 139.7 MHz 候选；第 6 扫提交仍带该候选并标为不活跃。这与规则在后续动作中发挥作用一致，但 TASK 也保留历史，单次轨迹无法分离来源。ADAPT 的 `python_inspect` 从上轮 5 次降到 1 次，本轮 TASK 只调用 `submit_response` 六次，仍无 `@tool`、skill、orchestration 或自动核验发布/调用。指标的 reads=14 不单独计为语义使用。
- 六份报告均结算，响应校验错 0、未知 usage 0，reasoning projection 实际事件 0。方案父子共 20 次模型调用（TASK 6、ADAPT 14），input 125903、output 5883（含 reasoning 867），旧轮 25 次、136085 input、6585 output。CLI 估价由 $0.388040 升至 $0.471051；未核实网关账单，调用减少与费用下降不能画等号。
- 四层：定向功能 29/29；公开回执、真实 ADAPT 和连续 memory 版本全链路可达；真实自主 memory 维护已观察，可执行组件自主发布及复用仍无观察正例；净收益未验证。源数据位于 `D:\clbench-qwen-cognitive-https\results\blind_spectrum_monitoring\bounded\cognitive-20261201-171802-b61288fc\console.log` 及对应 `traces\cognitive-20261201-171802-b61288fc\run_0000.json`、`artifacts\run_0000\artifacts.json`。A/C/D 仍开放。

#### ADAPT 公开证据完整性修复

- 六扫轨迹的检测数据出现在查询约第 2778 字符之后。旧 dossier 的近期历史每条只取前 600 字符，缺少关键观测。测试还复现了文件中提前写入的未同步事件进入 dossier。修复命题是 model request 中近期记录和上次复盘可按全文核对，且不存在同步边界之后的记录。
- 复用与 Python 同步相同的公开事件集合。最近八条按整条保留，当前查询和回执分别给出以免重复。更早的完整历史经 `python_inspect` 按需读取。上一轮 ADAPT 的 note 保留全文。提示说明证据边界和 Agent 自选改动形式。这一方案避免逐条取证的模型往返，增加 ADAPT 输入的幅度由实际记录长度决定，待真实实验测量。
- 同一回归测试在旧版失败，并在修复后通过，覆盖长查询、长回执和长复盘尾部以及未同步输入隔离。功能定向 29/29。本地 Windows CL-Bench / Pi 与 HTTP fixture 用于链路验证，本次真实模型采用、分数和成本收益待验证。

#### ADAPT 完整公开输入修复后的真实重跑协议

- 用户要求重跑。继续使用 `D:\autoresearch_pi_project\.env`、`gpt-5.6-sol` / medium、`blind_spectrum_monitoring/cognitive_diagnostic_six`（seed 42，本机诊断 schedule）、一次 stateful 方案与六次 stateless baseline、单 worker。reasoning projection、action-cycle settlement、ADAPT、Prime P1–P4 保持开启。主要变更为 ADAPT 可见完整的最近八条已同步公开事件及完整上次复盘，相对 `cognitive-20261201-171802-b61288fc` 只作探索性比较。
- 外层墙钟上限 3600 秒，单次系统等待 600 秒，ADAPT 三轮/120 秒；用户先前授权无 token/金额硬上限。报告六扫结算、得分、父子模型用量、耗时、实际组件创作与下一行动的使用。若仅增加输入成本而仍不发布/调用可执行组件，或质量下降，按负例记录；单次同 seed 差异不证明净收益。

#### ADAPT 完整公开输入修复后的真实重跑结果

- 真实运行 `cognitive-20261201-175036-c97b0183`：Windows 本机 CL-Bench，`gpt-5.6-sol` / medium，外层 exit 0，耗时 304.656 秒。方案与无状态基线均完成 6/6。方案累计 reward 1.6970、均分 0.2828；基线累计 1.2814、均分 0.2136；累计 gain +0.4156。六扫分数及六份提交报告与上一轮 `cognitive-20261201-171802-b61288fc` 完全相同，说明本次没有观察到任务质量变化；同 seed 的单次探索不构成净收益证明。
- 五次 ADAPT 均 `evolved`，Agent 自主将 game-scope `memory/persistent_spectrum_map_seed42` 发布为 v1 并修订至 v5；`read_component` 四次，TASK `submit_response` 六次，未发布 Python `@tool`、skill 或 orchestration，也没有 TASK Python 调用。memory 的 14 次 reads 证明可见性，不单独证明行动因果。已结算动作 6，响应校验错误 0，未知用量 0；reasoning projection 已开启但实际事件 0。Prime P1–P4 均开启。
- 父子合计 20 次模型调用，input 115826、output 6617（其中 reasoning 1336 已含在 output）；CL-Bench 的估算 compute $0.495650，非核实账单。上一轮为 20 次、125903 input、5883 output、估算 $0.471051。虽然本次 ADAPT 不再截取最近公开事件，总 input 反而较少：Agent 未再调用 `python_inspect`，各轮上下文及缓存不同，不能把用量差异归于单一代码改动。新逻辑的完整输入和同步边界已由定向回归验证；本次留存的 trace 不含 ADAPT 请求正文，因此不把真实请求的逐字符完整性冒称为人工逐条核验。
- 四层：功能回归 29/29（前述修复时运行）；真实 provider 的 TASK→公开 receipt→ADAPT→memory 发布/修订→下一 TASK 全链路可达；自主 memory 维护已观察，可执行组件发布/调用仍无正例；净收益未证，任务质量持平而估算费用较高。原始证据：`D:\clbench-qwen-cognitive-https\results\blind_spectrum_monitoring\bounded\cognitive-20261201-175036-c97b0183\console.log`、同任务目录 `traces\cognitive-20261201-175036-c97b0183\run_0000.json` 和 `artifacts\run_0000\artifacts.json`。A/C/D 延后事项继续开放。

### CL-Bench 官方配置对齐（2026-12-01）

- 失败/机会：此前六扫 `cognitive_diagnostic_six` 是本机未跟踪的诊断 schedule，不是官方 benchmark。其仅覆盖第一阶段的一部分，不能验证跨阶段变化。用户要求实验配置与 CL-Bench 对齐。窄命题：使用官方 `default` schedule、冻结语料和运行默认值，可让后续结果覆盖官方三阶段 90 扫而非六扫局部；若任务无法加载语料、没有完成官方 5 个 rollout，或任何任务参数偏离官方配置，则不能称已完成官方实验。
- 上游 `default.json` 定义三阶段各 30 扫，种子 42/43/44，`run_defaults` 为 5 runs、12 max workers、permute。上游 `bsm_mixed_grid_icl.json` 的任务设置是 `schedule=default`、`corpus_id=mixed_grid_lifecycle`、`repeat_instructions=false`。其 `icl`/Claude 系统配置不适用于本项目；保留用户指定的 `qwen_cognitive`、`gpt-5.6-sol`、medium 及既有 ADAPT/Prime 开关。外层 3600 秒止损为实验约束，不是官方任务参数。
- 运行脚本默认改为该任务及 schedule，显式传 corpus 与 repeat-instructions，`runs`/`max_workers` 默认不覆盖官方 schedule；可显式传正数作诊断覆盖。原 CL checkout 使用 sparse checkout 排除了 `configs` 和 `data/blind_spectrum_monitoring`；经 HTTPS promisor 恢复官方目录。Windows `core.autocrlf=true` 将冻结 JSONL 的 90 个 LF 转为 CRLF，导致 metadata SHA-256 不匹配；工作文件恢复为 Git blob 原始字节后，`load_scan_corpus` 验证 90 扫、3 阶段通过。未读取或向 Agent 注入冻结语料隐藏标签。
- 费用零配置证据：CLI dry-run 解析 `num_instances=90`、`schedule=default`、`corpus_id=mixed_grid_lifecycle`、`repeat_instructions=false`、5 runs、12 workers、permute；冻结语料哈希验证通过。真实运行前预计 5×90 次任务回复及基线 90 次，耗时和费用高于六扫诊断；沿用用户此前 1 小时墙钟、无 token/金额硬上限的授权。若 1 小时内不能全部完成，保留 partial trace 并标记官方全套实验未完成。主要指标是每个 rollout 的 90 扫得分/三阶段曲线、相对基线 gain、自主组件创建与后续调用、父子总用量和墙钟；不能用未完成样本推断净收益。
- 用户在运行中明确选择保持 1 小时上限。运行 `cognitive-20261201-180835-ef074838` 的真实 CLI 日志确认 `default`、`mixed_grid_lifecycle`、`repeat_instructions=false`、5 runs、12 workers、permute；官方冻结基线完成 90/90，均分 0.2196。五条方案 rollout 到 deadline 时分别结算 44、42、42、39、37/90 扫，均完成第一阶段并进入第二阶段；第 31 扫的公开实例 ID 已核对从 `five_ch_wide` 切为 `five_plus_four_mixed`。第三阶段均未触及。外层于 3601.984 秒以 124 结束，五条 live trace 状态仍为 running，故没有完整官方方案分数或官方 gain。部分已结算扫描的均分分别为 0.3787、0.3483、0.1855、0.3764、0.4233，样本长度不同且截断在第二阶段，不作官方得分或净收益比较。
- Windows 数据文件原始 LF 字节已从同一 Git blob 恢复，CL checkout 的本地 `.git/info/attributes` 对该 JSONL 设置 `-text`，避免后续 checkout 再次转换换行并破坏官方哈希；语料内容不作为 Agent 提示。`git diff --check`（项目工作树 staged 与 unstaged）通过。四层：配置功能与冻结语料完整性通过；真实 runner、冻结数据、第一→第二阶段链路可达，第三阶段未验证；本次完整任务上的自主组件采用和净收益均未验证。原始证据为 `D:\clbench-qwen-cognitive-https\results\blind_spectrum_monitoring\bounded\cognitive-20261201-180835-ef074838\manifest.json`、`console.log` 与同任务目录 `live\cognitive-20261201-180835-ef074838\run_1.json` 至 `run_5.json`、`baseline.json`。系统模型依用户先前指定仍为 GPT；外层止损是用户预算约束。此次启动命令关闭了 viewer server（不影响任务输入/计分）；脚本随后改为遵循 CL-Bench 默认开启，仅显式 `-NoLiveServer` 才关闭，费用零 dry-run 再次通过。上游示例的 ICL/Claude 系统配置与本项目系统不同。

#### 无外层时间上限的完整官方运行协议

- 用户确认此前 0.2196 属于独立 baseline，并明确取消时间上限，要求运行同配置自进化版本。前次 5 个自进化 rollout 实际已启动，但因 3600 秒止损只到 37–44/90 扫；这次重新运行以取得完整的五条 90 扫轨迹。保持 `default`/冻结 corpus/5 runs/12 workers/permute/`repeat_instructions=false`，以及 `gpt-5.6-sol` medium、ADAPT、reasoning projection、action-cycle settlement、Prime P1–P4。用户此前授权无 token/金额硬上限；单次模型等待 600 秒与 ADAPT 三轮/120 秒是局部故障边界，不是整次运行截止。
- `run_clbench_qwen_cognitive.ps1` 的 `MaxWallSeconds=0` 和 `run_clbench_bounded.py --seconds 0` 现在表示外层无限等待，正数仍可显式设截止；manifest 用 `seconds=null` 明示无截止。费用零 dry-run 再次解析出官方任务与 5/12/permute。真实运行的成功条件是方案 5×90 与基线 90 均完成、产生完整 trace；若 provider 或 benchmark 错误中止，保留失败和部分轨迹，不将它解释为完整官方得分。主要报告总分、阶段曲线、相对基线、父子用量及自主演化/实际使用；单次五 rollout 的关联样本不自动证明净收益。

#### 无时限运行的快照故障及重启

- 首次无时限运行 `cognitive-20261201-192143-08455964` 在 baseline 完成 90/90 后，方案第五条 rollout 第 13 扫后的快照原子替换遇到 Windows `PermissionError/WinError 5`，未完成官方实验。旧 manifest 的 `running` 是非正常退出遗留状态，不代表任务仍在执行；失败日志和部分轨迹保留。
- CL checkout 的 `src/trace_storage.py` 对快照替换的 `PermissionError` 增加最多约一秒的短暂重试，持续错误仍抛出；不改变任务输入、模型策略和计分。此前用 Windows 文件句柄制造约 300 ms 替换锁验证解锁后成功写入，此项仅证明本地故障恢复功能，不证明模型收益。
- 2026-12-01 20:24（Asia/Shanghai）重新启动 `cognitive-20261201-202441-6f286cd9`。manifest 确认 `seconds=null`，真实 CLI 确认官方 5 runs、90-instance baseline、12 workers、permute、default 冻结语料以及 GPT/medium。显式关闭本地 viewer server，保留实时快照；ADAPT、Prime 等策略参数保持不变。无已验证的续跑路径，因此创建新实验，不把旧 partial 轨迹拼接成完整结果。当前仍在运行，得分、采用及收益待完成后核对。

#### L5 调度开放实施（2026-12-02）

- 实际失败：五条真实轨迹未发布 orchestration，宿主逐扫强制 ADAPT；Python 发布误把属性名当全局依赖。窄命题：Agent 修改已有版本化 orchestration 后，下一边界实际按其频率和局部预算执行或跳过 ADAPT，而非只显示 loop 文本。此项证明可达，不预先承诺自主采用或净收益。
- 复用 orchestration 增加 `adapt_every`（0 禁用周期复盘）、`adapt_on_failure`、`adapt_rounds`、`adapt_timeout_seconds`。公开边界按完成实例序号作出决定，并通过同步回执交给 Python。默认保留实施前工作树的行为：每个非最终边界复盘，轮数由 120 秒局部预算限制。Agent 可以设置轮数上限并缩短局部时限。版本修订、恢复、撤下与实例作用域失效都按组件生命周期生效。benchmark 管理环境顺序和完成条件。
- 编排 goal/phases/method/completion_check 复用现有执行路径；调度没有 tool/skill 前置依赖。每个边界的采用/跳过及版本进入审计，当前策略进入 TASK 和 ADAPT 输入；后续回执可供 Agent 调整。只修复工具发布错误和接口说明，不预置候选匹配算法。
- 功能验证：Node 21/21，覆盖下一边界跳过或执行、五轮预算、失败触发、修订、恢复、撤下、scope 失效、非法配置及 Python 属性访问和缺失全局。CL-Bench 虚拟环境 pytest 9/9，覆盖 Python adapter 遵从调度回执。真实 Windows runner、Pi 和本地 HTTP fixture 的 `quick_test` 两步均通过，默认路径发出 ADAPT 请求，`--author-schedule` 路径发布组件后发出零次 ADAPT 请求。自主采用、任务表现及总成本仍待真实模型验证。A/C/D 仍开放。

#### 完整官方配置真实运行结果

#### L5 开放后的真实实验协议（2026-12-02）

##### 修复后的重新测试

- 用户要求重新测试。本次 Node CL extension 与调度测试 22/22、CL-Bench venv Python 测试 9/9 通过；此前 P3 审计字段断言现在通过。Windows 实际 CL-Bench/Pi 与本地 HTTP fixture 的 author-schedule 两步测试通过，确认组件策略抑制边界 ADAPT。
- 从新 run-id 启动真实实验，沿用以下官方 5×90+90 baseline、GPT-5.6-sol/medium、同一 dotenv、无整场时限和原特性开关。不把暂停运行续接或把 Agent 旧组件预装到新运行。主要新增检查是 Agent 修订后，TASK 及 ADAPT Python 是否调用当前版本，以及失败是否正确计量；原始字段适配仍由 Agent 自主完成。普通运行不要求创建特定组件或 L5，保留全部失败。与旧轮仅作探索比较，净收益及 L5 因果仍待证。

##### 用户暂停后的工具失败诊断与修复

- 用户要求暂停，已停止 `cognitive-20261202-003343-9b302f69` 的 runner 进程树，保留五条 partial live trace 与 `bounded/<run-id>/paused-workspaces` 下的完整组件及过程证据；manifest 标为 interrupted。未重新启动，也未宣称可断点续跑。
- 更正此前说明：`spectrum_occupancy_digest` 的首次失败是 TASK 主动调用，不是自动 role 调用。Agent 的 `@tool(scope="run")` 未声明 role；名字含 digest 不等于自动挂载。v1 只认 center_freq/freq 与 bandwidth/width，而实际输入使用 freq_mhz/width_mhz，故失败。Agent 已自主修订出支持原字段的 v2。开发者不修改 Agent 算法、不预置字段别名或匹配工具。
- 已复现宿主缺陷：reflect_component 更新版本存储及绑定，但 persistent Python 的同名函数仍是 v1，后续 python_inspect 重测继续触发旧错误。修复为每次 TASK/ADAPT Python cell 从活动组件同步函数，修订及恢复与当前版本一致，移除不再有效的已绑定名称，保留普通会话变量。另修复过程日志只看外层 isError 而把嵌套工具失败记作 ok=true 的计量错误。
- 原始失败输入离线核验：v1 重现 ValueError，未经开发者改动的 Agent v2 成功处理 3 个当前对象及 8 个历史对象。此为计算诊断，不计真实自主成功调用。回归测试覆盖修订后 Python 调用、历史恢复和嵌套错误归档；提示仅明确原始输入、主动工具与自动 role 的通用契约。

- 用户要求开始实验。沿用已授权的官方 `blind_spectrum_monitoring/default`、冻结 `mixed_grid_lifecycle`、5×90 扫与独立 baseline 90 扫、12 workers、permute、repeat_instructions=false；`D:\autoresearch_pi_project\.env`，GPT-5.6-sol/medium，reasoning projection、action-cycle settlement、Prime P1–P4 开启。无整场墙钟、token 或金额上限，单次系统等待 600 秒；局部 ADAPT 默认 120 秒、当前工作树轮数默认不设上限，可由 Agent 编排缩短。关闭本地 viewer server，保留快照。
- 普通运行，不要求创建编排或任何特定任务工具。主要检查自主 orchestration 发布/修订/恢复、后续边界按组件版本执行或跳过 ADAPT，以及可执行组件创建和实际调用、任务得分、三阶段走势、父子用量、超时与未知计量。全部 5×90 和 baseline 90 完成才报告完整得分，失败保留 partial 轨迹。
- 与上一完整运行 `cognitive-20261201-202441-6f286cd9` 作探索性比较：本轮同时包含 L5 调度开放、工具发布修复及既有未提交工作树改动（含过程证据和默认取消三轮上限），不是单因素 L5 消融；正 gain 或组件增加均不能单独证明 L5 因果净收益。若未采用编排，记录具体机会、尝试和断点，不强制触发。A/C/D 的跨 adapter 采用、父子成本和认知连续性仍开放。

#### 上一完整官方配置真实运行结果（续）

- 本轮于 2026-12-01 22:44（Asia/Shanghai）完成，外层 manifest 为 `completed/exit_code=0`，墙钟 8415.828 秒（约 2 小时 20 分 16 秒）。五份最终 trace 均为 completed，分别包含 90 个互不重复的 instance index；baseline 同样完成 90/90。此前运行中状态由本段最终结果取代。没有把旧失败轨迹接续进本轮。
- Windows 本机真实 CL-Bench/Pi，`gpt-5.6-sol` medium；官方任务 `blind_spectrum_monitoring/default`、冻结 `mixed_grid_lifecycle`、repeat_instructions=false、5 runs/12 workers/permute。五份 artifacts 均确认 reasoning projection、action-cycle settlement、boundary evolution 和 Prime P1–P4 开启，且分别结算 90 个周期。reasoning projection 事件均为 0：开关开启不等于本轮产生投影或验证了投影收益。

| Rollout | 90 扫均分 | 第 1–30 扫 | 第 31–60 扫 | 第 61–90 扫 | 累计 gain 对 baseline |
| --- | ---: | ---: | ---: | ---: | ---: |
| 1 | 0.4196 | 0.34229 | 0.46037 | 0.45604 | +18.0011 |
| 2 | 0.3807 | 0.34866 | 0.37591 | 0.41758 | +14.5049 |
| 3 | 0.4709 | 0.40597 | 0.49580 | 0.51094 | +22.6218 |
| 4 | 0.5485 | 0.36051 | 0.58820 | 0.69688 | +29.6080 |
| 5 | 0.5111 | 0.41154 | 0.52887 | 0.59284 | +26.2378 |
| Baseline | 0.2196 | 0.21907 | 0.21746 | 0.22212 | — |

- 五条平均 0.4662，CLI 标准差 0.0676；相对 baseline 的平均单扫差约 +0.2466（约 +112.3%）。官方最终累计 reward 为五条的平均 41.9544，不是五条总和；baseline 累计 19.7597，平均累计 gain +22.1947。三个阶段的方案均分分别为 0.37379、0.48983、0.53486。所有 rollout 均高于本轮 baseline，但该 baseline 每扫重置，不是同预算的「保持连续上下文但关闭 ADAPT」消融，故不能把全部差异归因于自进化本身。
- 自主采用：每条轨迹均维护一个 memory，第四条另发布 `prompt/spectrum_pre_submit_pruning_gate`（第 4 周期定义，后续记录 reads=167，至第 89 周期仍被消费）；其余四条没有 prompt 组件。memory reads 分别为 247/264/250/290/275，证明注入/可见性，不单独证明行动因果。ADAPT 工具事件共记录成功 reflect_component 406 次、失败 5 次，成功 read_component 508 次；TASK 侧另有主动 reflect/read/search。没有发布可执行 Python tool、skill 或 orchestration 组件，也没有 TASK Python 调用。ADAPT 有 python_inspect 成功 27、失败 22 次，仅为检查，不算 Agent 自创工具调用。因此观察到证据记忆（L2）和一条程序性 prompt（L3）采用，L1 可执行卸载、L4 策略及 L5 编排采用未由这些组件统计证实；不能用组件存储中的 defined_level/updated_level（周期号）冒充 L1–L5 分类。
- ADAPT 共 445 个 finish：evolved 398、no_change 11、incomplete 36；另保留 22 个 error（10 个 ADAPT timeout、2 个 request timeout、10 个 upstream HTTP/2 stream failed），并未因最终 exit 0 而删去。五条 response_validation_errors 为 0/2/1/0/1，最终全部 450 份响应提交成功，turn_failure 均为空；未知用量尝试总计 22，不将其计为零成本。
- 父子总已记录用量：1866 次调用，input 41403332、output 1360458，其中 reasoning 224661 已包含在 output；未知/失败尝试可能造成低估。baseline interaction 汇总 114 次调用，input 255806、cached_input 465664、output 30255、reasoning 9160。双方表内 input/cache 的统计和价格口径需单独核验，不将两个输入数字当成无条件可比总 token。方案 instance_outcomes 的估算费用分别约 $34.0811/$39.2107/$39.8021/$48.1955/$46.4973，合计 $207.7868；baseline 表内约 $0.091192，但单次 usage 甚至存在负估价（首扫 -$0.00222），说明其缓存/定价口径有异常，所有这些费用均非网关账单，不能据此计算可信成本倍数或宣称经济净收益。
- 四层结论：本地快照恢复功能有此前锁测试；本轮真实 TASK→结算→ADAPT→组件→后续 TASK 及三阶段全链路完成；真实 memory 维护和一条 prompt 发布/后续注入已观察，可执行组件卸载仍无正例；对官方无状态 baseline 的任务分数提升已观察，但连续上下文/ADAPT/其他机制的因果贡献、等预算净收益、跨任务泛化未验证。A/C/D 延后事项仍开放。下一窄检查应先审阅现有 prompt 后的真实行动变化及 python_inspect 失败，再设计同连续性、同预算的 ADAPT 消融，而不是预置任务算法或强制创建组件。
- 原始证据根：`D:\clbench-qwen-cognitive-https\results\blind_spectrum_monitoring`；本轮 `bounded\cognitive-20261201-202441-6f286cd9\manifest.json`、`console.log`，`traces\cognitive-20261201-202441-6f286cd9\run_0000.json` 至 `run_0004.json`、`baseline.json` 与 `artifacts\run_0000` 至 `run_0004\artifacts.json`。完整 viewer 为 `viewer_artifact_cognitive-20261201-202441-6f286cd9_20261201_224451.json.gz`。旧失败样本保留在其原 run-id 下。
