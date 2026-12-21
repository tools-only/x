# V0.1.5 符号回归任务资产与评分

这是开发侧轻量任务环境。它不包含模型客户端或自动公式搜索，不声称符合 SRBench 原榜单协议。结构模板与随机常数生成独立实例，目标是先检查短任务能否提供方法研究机会。

## 接入

```python
from experiments.v015.symbolic_regression.task import (
    prepare_assets, score_public, fit_constants, final_score,
)
manifest = prepare_assets(output_dir, seed=73418, count=8, tier="standard")
instance = manifest["instances"][0]
development = score_public(instance["public_dir"], "p0*x0+p1*x1", {"p0": 1, "p1": 1})
fitted = fit_constants(instance["public_dir"], "p0*x0+p1*x1", {"p0": 1, "p1": 1})
# Only the external runner may run final_score after selecting a candidate.
final = final_score(instance["private_dir"], selected_expression, selected_parameters)
```

提交格式为 expression 字符串及可选 parameters 对象。变量是 x0..x2，参数是 p0..p3。允许加、减、乘、除、有限字面数幂，以及 sin/cos/exp/log/sqrt/abs 单参数函数。白名单 AST 解释执行，不使用 eval，不接受属性、下标、导入或任意函数。

公开实例只有 input.json、task.json、train.csv、validation.csv。input.json 与 task.json 内容一致，描述变量、算子、公开数据和目标，没有方法答案。每个实例固定 512 训练点、256 开发验证点；外部保存各 4096 IID/OOD 评分点。无噪声档通过阈值为 1e-6，hard 档噪声标准差为训练目标标准差的 0.005，其参考阈值为 4 倍噪声方差比例。该阈值预定在私有元数据，最终选择与验收由 driver 负责。

可选 `compositional` 档保持 hard 的噪声、节点限制、样本数和评分口径，改用固定的非线性变量耦合与嵌套结构。它是独立的任务适用性先导条件，不替换既有档位，也不表示更难的任务已经证明方法进化。生成规则仍只在开发侧；Agent 仅收到匿名变量、数据和既有算子契约。全部实例与顺序在运行前固定，保留一次解出、未采用及失败结果，不按成功轨迹筛选。

## 必须由 runner 保持的隔离

不能把本模块源码、整个资产根目录、manifest.json、private/ 或其他实例挂入任务 Agent 可读目录。本模块包含隐藏函数构造规则，manifest 包含私有路径。只复制当前实例的 public 子目录到任务工作区，并通过已有权限边界限制目录访问。实例切换时保留 Agent 自建组件和公开历史，回收旧实例的当前任务文件，防止未来实例泄漏。

score_public 只允许 train 或 validation，fit_constants 只读取 train。最终隐藏评分必须由外部 runner 在选择候选后执行，不能逐轮回传。该库本身不是权限沙箱，也不限制调用者执行 final_score 的次数，因此不可直接作为全权限 Agent 工具。

每次评分分别返回 valid、NMSE、MSE、节点数和有效点比例。任何点上定义域无效或数值溢出都会使整份候选无效，不能仅在剩余点上计分。有限常数拟合至多 50 次实际残差计算（含差分），五秒检查在每次计算前执行；完整进程硬超时仍由 runner 负责。

## 命令与本地验证

```text
python -m experiments.v015.symbolic_regression.task prepare --out <empty-dir> --seed 73418 --count 8
python -m experiments.v015.symbolic_regression.task score --instance <public-instance> --expression "x0+x1"
python -m experiments.v015.symbolic_regression.task fit --instance <public-instance> --expression "p0*x0+p1*x1" --parameters '{"p0":1,"p1":1}'
python -m pytest -q tests/test_v015_symbolic_regression.py
```

离线测试覆盖语法与越界拒绝、定义域/溢出、复杂度限制、确定性资产、私有标签隔离、IID/OOD 真值评分、噪声参考阈值、拟合只读训练集与评测成本。只证明本环境功能与文件布局，不证明 Pi 完整调用可达、自主发现或净收益。

### Safe public evaluator distribution

`public_eval.py` is the single source for expression validation, numerical scoring and optional bounded constant fitting. It is standalone: the runner may copy that file alone into the task workspace and load it with `importlib.util.spec_from_file_location`. It does not import the private generator or expose templates, seeds, hidden formulas, `prepare_assets` or `final_score`. The existing `task.py` imports/re-exports public functions for library compatibility. Do not copy `task.py`, this package directory, private assets or the asset manifest into the task workspace.
