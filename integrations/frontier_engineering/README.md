# Frontier 消融配置

三个版本共用候选生成、公开评测反馈和宿主上下文管理。

| 配置中的 `arm` | 可进化层级 | 用途 |
| --- | --- | --- |
| `full` | L1–L5 | 完整自进化，包含模型编写的编排策略 |
| `l1_l4` | L1–L4 | 移除 L5 编排组件，保留默认宿主调度 |
| `fixed` | 无 | 固定 harness，继续根据评测反馈优化候选程序 |

`l1_l4` 保留工具、记忆、prompt/skill 和 subagent。每个版本从官方初始程序和独立空组件目录开始。已有 driver 的其他历史实验臂仍可通过 Hydra 使用。

去 L5 同时关闭编排组件发布、读取、策略预览及执行绑定，模型输入中的编排示例、ABI 指南、`test_policy`、`Current LoopSpec`、阶段/绑定方法提示和 pipeline 编排回执一并移除。宿主的候选评测、历史和默认复盘调度继续运行。

## 选择配置

共享预设位于 [`config/frontier-energy-az-qwen38-27b.json`](../../config/frontier-energy-az-qwen38-27b.json)。更改其中的 `arm` 即可选版本，也可用 `--arm` 覆盖。支持只含需要修改字段的 JSON 文件，例如：

```json
{"arm": "l1_l4", "iterations": 100}
```

优先级为共享预设、`--config` 文件、`--arm`。字段名拼写错误会在执行前报告。

在 checkout 根目录检查配置，默认仅打印配置与命令：

```sh
python tools/run_frontier_ablation.py --arm full
python tools/run_frontier_ablation.py --arm l1_l4
python tools/run_frontier_ablation.py --arm fixed
```

使用实际 Frontier Linux 环境启动指定版本：

```sh
/root/fe-lean/bin/python tools/run_frontier_ablation.py --arm l1_l4 --output runs/energy-no-l5-r1 --execute
/root/fe-lean/bin/python tools/run_frontier_ablation.py --arm fixed --output runs/energy-fixed-r1 --execute
```

Windows 可先进入 `wsl -d ExoCLI` 并切到对应 `/mnt/d/...` checkout。命令在前台运行，可由调用方安排后台日志。每次运行使用一个新的输出目录，`--execute` 会发起付费模型请求。配置文件可通过 `--config path/to/config.json` 指定。

## 参数与记录

默认预设与当前 Qwen full 实验对齐，使用 AZ `qwen3.8-27b`、EnergyStorage/BatteryFastChargingProfile、100 次候选评估和单列初始基线。evaluator-invalid 候选计入评估数。候选输出上限 32768、medium 推理；复盘 8192、low 推理。propose/evolve 最多 4/6 轮。默认每三个已评候选复盘并响应既有错误/停滞事件，L5 可在 full 中调整其调度。

模型调用总量、总时间、模型请求超时和工具超时为 `null`，表示无限。显式有限值继续生效。官方 evaluator 的每候选限制及宿主连续失败、consult、复盘次数和输出完整性检查继续生效。`fixed` 不发起组件进化模型请求。

后续运行的共同基线还将候选级建议通过已有 `decision` 交给下一次 propose，组件正文用于可复用的知识、方法、代码模板或控制过程。复盘先看到公开评测与使用回执，再看到完整候选源码。宿主传入实际已评候选数/目标数，结算与 L5 视图采用同一计数，预检拒绝和初始基线单列。单次复盘的 Remaining turns 独立显示。L5 示例和用途提示按实验臂过滤。

每次执行保存冻结源码、文件 hash、`manifest.json`、`resolved-config.yaml`、模型 trace、`history.jsonl` 和 `result.json`。执行中的运行使用自己的快照。配置检查失败时保留错误文件。比较时同时报告最佳有效分数、已评候选数、父子总成本、失败请求和时间。已存在的 full 运行与新启动版本的源码 hash 和参数应一并核对。当前只验证配置与功能，消融净收益需真实独立对照。
