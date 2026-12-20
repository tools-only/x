# V0.1.5 符号回归 demo 运行手册

本文说明当前入口，不表示工程全部完成或付费验收完成。设计基线为 [06-v015-method-evolution.md](../plans/2026-12-19-online-self-evolution/06-v015-method-evolution.md)；正式结果、偏离、反例和决定只续写 [04-evaluation.md 第 7 节](../plans/2026-12-19-online-self-evolution/04-evaluation.md)，本文不另设验收真值源。

## 1. 当前范围

- prepare 复制源码快照、生成静态合成资产和 manifest，不调用模型。
- run 在校验及付费准入后启动冻结源码 runner。当前 AZ 完整费用上界未知，真实付费仍阻断。
- audit 只读重建日志，不调用模型、不自动裁定自主采用或因果收益。零运行输出不等于完成实验。
- BC 三对调度已实现；B/C 子臂须有 S 的实际公开方法包、独立资格审阅、冻结来源和双路径预检。当前无真实 S，故不具备正式启动条件。R 入口仍拒绝，不能换成 S 标签绕过。
- 当前任务是有限模板及随机系数的合成先导，不是 SRBench 排名复现，不保证出现 L4/L5。

## 2. 无费用复现

以下 Linux shell 命令在仓库根目录使用已有依赖，不下载软件、不提供真实密钥。输出目录必须不存在或为空。

~~~sh
export PYTHONPATH=src:.
python -m pytest -q tests/test_v015_symbolic_regression.py tests/test_v015_isolation.py tests/test_v015_experiment.py
python -m experiments.v015.symbolic_regression.task prepare --out /tmp/v015-sr-assets --seed 73418 --count 2 --tier light
~~~

private 资产含真值，只供外部开发评测。要求 Linux runtime 的测试可能跳过，跳过不算该层通过。

将下列未授权 spec 存为 /tmp/v015-offline-spec.json，不填推测的 AZ 价格：

~~~json
{
  "batch_id": "offline-prepare-01",
  "mode": "S",
  "model": "glm-5.3-flash",
  "endpoint": "https://az.gptplus5.com/v1",
  "credential_env": "V015_AZ_API_KEY",
  "real_run_authorized": false,
  "isolation_verified": false,
  "spend_cap": 200,
  "seed": 73418,
  "units": 2,
  "tier": "light",
  "max_model_calls": 40,
  "max_wall_seconds": 900,
  "sampling": {},
  "order": ["S"],
  "initial_components": [],
  "pricing": null
}
~~~

~~~sh
python tools/v015_experiment.py prepare --spec /tmp/v015-offline-spec.json --out /tmp/v015-offline-01
python -c 'from pathlib import Path; from tools.v015_experiment import verify_manifest; verify_manifest(Path("/tmp/v015-offline-01/manifest.json")); print("frozen files verified")'
python tools/v015_audit.py --manifest /tmp/v015-offline-01/manifest.json --out /tmp/v015-offline-01-audit
~~~

prepare 需要本地可解析的 Pi CLI；找不到时在 spec 填 algorithm.pi_cli，不伪造版本。本例没有 runtime，仅供准备/校验，不能证明全部依赖已冻结。sampling 当前只支持 thinking；温度等未配置字段采用 Pi/provider 默认值，不得声称固定。

可选负例：以下命令应在付费请求前以未授权失败。补齐条件后用新 spec、新目录重新 prepare，不直接修改冻结 manifest 放行。

~~~sh
python tools/v015_experiment.py run --manifest /tmp/v015-offline-01/manifest.json
~~~

## 3. Linux runtime staging

正式 runner 要求 Linux、可用 bubblewrap、Node、内外 Python 的 NumPy/SciPy 和冻结 Pi 依赖。下例复制已有安装，不授权安装升级。runtime 须是仓库、输出及 Agent 工作区以外的新目录。

~~~sh
export V015_RUNTIME_ROOT=/tmp/v015-runtime-01
mkdir -p "$V015_RUNTIME_ROOT/bin" "$V015_RUNTIME_ROOT/packages/cognitive-harness" "$V015_RUNTIME_ROOT/integrations/v015"
cp -a packages/cognitive-harness/src "$V015_RUNTIME_ROOT/packages/cognitive-harness/"
cp integrations/v015/pi_extension.ts "$V015_RUNTIME_ROOT/integrations/v015/"
cp package.json "$V015_RUNTIME_ROOT/package.json"
cp -a node_modules "$V015_RUNTIME_ROOT/node_modules"
cp -L "$(command -v node)" "$V015_RUNTIME_ROOT/bin/node"
"$V015_RUNTIME_ROOT/bin/node" --version
/usr/bin/python3 -c 'import sys,numpy,scipy; print(sys.version); print(numpy.__version__,scipy.__version__)'
python -c 'import sys,numpy,scipy; print(sys.version); print(numpy.__version__,scipy.__version__)'
python -m pytest -q tests/test_v015_experiment.py -k 'real_pi_local_sse_smoke or controlled_workflow_and_native_evaluator_equivalent'
~~~

两个测试使用本地脚本 SSE，不调用 AZ，只证明 Pi 接线；命令列在本文不等于已执行或真实 provider 自主采用。

runtime 根 package.json 必须保留 `type: module`，否则 Workflow worker 会按 CommonJS 加载而发布失败；依赖必须包括锁定的 TypeScript 5.9.3，不能只复制 Pi CLI 的部分依赖。这两项缺失已在实际接线检查中触发明确初始化失败，原始轨迹保留。

staging 后核查：

1. runtime 不含 experiments、tools、.git、真值、任务资产、实验 manifest、日志、旧 Agent 状态、凭据。依赖自身 package.json 不是实验 manifest。审查符号链接，不能链接回仓库或隐藏资产。
2. 实际 runtime/integrations/v015/pi_extension.ts 和宿主源码必须与同批快照一致；分别有哈希不自动证明内容一致。
3. 新 spec 填 runtime_root 与 runtime 内 algorithm.pi_cli。prepare 记录 runtime_files，run 重算核验；冻结后不升级修改。
4. runtime_files 不覆盖整个 /usr 或父进程 Python。另记录宿主镜像/包版本、Node/Pi/Python/NumPy/SciPy/bubblewrap，并验证内外公共评分一致。仅目录哈希不能证明完整环境冻结。
5. 检查隔离探针与 launch-audit：任务 Python 不能读取 private、生成器、manifest、state/agent；公开资产只读，工作区可写，内层 Python 无网络，Pi 内建 shell/file 工具关闭。失败时修复环境，不放宽权限。

## 4. 真实配置和金额上限

沿用上方字段，补 runtime_root、algorithm.pi_cli。Pi 入口从安装包 package.json 的 bin 确认；当前测试使用 node_modules/@earendil-works/pi-coding-agent/dist/cli.js。授权/隔离字段只按实际检查填写。pricing 需要以下字段，不使用虚构数值：

| 字段 | 要求 |
|---|---|
| currency | USD |
| model / endpoint | 与运行一致 |
| verified_source | 平台证据位置与日期 |
| complete_upper_bound_verified | 完整 group、缓存、模型计费上界核实后才可 true |
| billing_group | 本凭据实际组及倍率证据 |
| model_limits_source | 上下文和输出限制证据 |
| input_usd_per_million / output_usd_per_million | 正有限 USD 上界 |
| cache_read_usd_per_million / cache_write_usd_per_million | 明确有限非负上界，未知不能填零 |
| context_limit / max_output | 已核实整数限制，输出不大于上下文 |

每次独立运行 USD200 是硬上限，合并父子、TASK、ADAPT、失败、重试、预热与在途费用，不滚动到其他任务。共享代理预留只有在价格上界成立、所有付费路径经代理时才有效。预留不是账单，缺 usage/在途费用保留未知；并发账户余额差不能作为本 run 消费。请求数和墙钟不替代金额授权。

用户后续明确豁免金额限制时，在新批次 spec 设置 `amount_limit_waived: true`；该字段传播到每个独立 B/C 子 manifest，批次准备不再强制 USD200。默认未设置、false 或字符串形式均保留原金额保护。显式豁免跳过金额预留及完整单价准入；模型/端点和本地上下文、输出配置仍须一致，运行授权、请求数、墙钟、权限及冻结快照检查继续生效。费用未知不填零；不得修改已经运行的冻结批次。

默认金额模式先解决 [价格阻断](v015-provider-pricing.md)；当前用户显式豁免模式可直接按已冻结协议启动，入口为：

~~~sh
python tools/v015_experiment.py prepare --spec /path/to/verified-spec.json --out /path/to/new-batch
python tools/v015_experiment.py run --manifest /path/to/new-batch/manifest.json
python tools/v015_audit.py --manifest /path/to/new-batch/manifest.json --out /path/to/new-batch-audit
~~~

凭据仅由宿主环境变量 V015_AZ_API_KEY 提供，不写 spec、manifest、命令行、文档或日志。真实执行与故障记录以 04 第7节及独立审阅为准；本节示例自身不构成执行证据。

U 必须 initial_components 为空，独立 Session，无受控方法、答案或组别提示。单运行 runner 仅执行 order[0]；三次 U 使用三个新目录和独立预算。正式 B/C 用批次入口，固定 BC、CB、BC，每臂独立运行与预算；方法包必须有 method_source=S、S_run_id、实际 active_versions 正文及 body_sha256、公开 evidence_refs、dual_path_precheck_refs 和独立 external_review。机制只校验引用与明确审阅，不自动裁定语义资格。

~~~sh
python tools/v015_batch.py prepare --spec /path/to/reviewed-bc-spec.json --out /path/to/new-bc-batch
python tools/v015_batch.py run --batch /path/to/new-bc-batch/batch.json
python tools/v015_batch.py audit --batch /path/to/new-bc-batch/batch.json --out /path/to/new-bc-batch/pairs.csv
~~~

批次 spec 需 mode=BC、method_package 路径、三个独立 pair_seeds 及共用 provider/runtime/价格/预算字段；方法来源包和两臂内容会复制并冻结。当前没有真实 S 方法包，以上不是可直接授权执行的样本。R 继续拒绝，等待真实自主修订和局部对照起点。

## 5. 输出和四层结论

检查 manifest/snapshot/资产/runtime 哈希；history.jsonl、rpc-events.jsonl、harness_pi/process-evidence.jsonl、forwarded-requests.jsonl；cost.json、run_meta.json、final-scores.jsonl。唯一关联失败保留未知，退出或 finished 不等于自主进化。audit 的 opportunities.jsonl、pairs.csv、audit.md 是机械汇总；pairs 文件名不证明可比配对。

| 层次 | 所需证据与边界 |
|---|---|
| 功能正确 | 离线正常/负例、确定性资产、评分/预算检查；以实际日志为准 |
| 全链路可达 | 同环境 Pi 和真实 provider 完整轨迹；本地 SSE 只证明脚本接线 |
| 自主采用 | 普通 U 的 O/D/P/X/T/F/R/X2公开行动、请求、后续使用及独立复核；audit 默认 unknown |
| 净收益 | 固定预算、输入/工具/权限等价对照及独立运行分母；当前没有付费结论 |

保留无提交、失败、未使用、无反例、无修订机会和合理维持。不同实例不是独立 Session 样本。协议修订在新批次前预注册，原因、影响、负结果及下一单因素检查续写 04 第 7 节。
