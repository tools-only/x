# TypeScript Native-loop Orchestration Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让同一 Pi Agent 以 TypeScript 编写并发布自己的 orchestration，真实改变五类组件装配与原生续行策略，不增加外层主 Agent。

**Architecture:** TypeScript 源码作为 orchestration 的版本化 body 发布，经有界编译和隔离求值生成策略。独立 coordinator 管理候选、精确依赖、事件幂等和显式状态；薄 Pi adapter 将有效策略接入 context、工具与 settle 边界。原有 LoopSpec 在未激活新格式时保持默认行为。

**Tech Stack:** 现有 Node ESM/TypeScript、Pi 0.87.0、Node test、Python WASI bridge；拟新增固定版本 `typescript` 与 `quickjs-emscripten`（安装可用性和隔离验证先行，不以宿主 eval 替代）。

**Spec:** [L5 原生 loop 策略设计](../../plans/2026-12-01-l5-phase-contract-orchestration.md)。该文档继续作为唯一变更/实验记录；本文仅规定实施顺序和验收。

## Global Constraints

- 用户已认可设计并指定 TypeScript；本轮只编写计划，不是实施授权。不安装依赖、不改 runtime、不提交、不运行付费实验。
- 同一 Agent/session，Pi 保有模型请求、工具协议、取消和事件顺序；无 `call_agent`/外层主循环。
- Pi 0.87.0 保持 pinned；所有工作在当前 worktree，不切回主 checkout。不得破坏 node_modules junction。
- 六种组件不增加第七种；源码归 orchestration，不通过 @tool 冒充编排。
- 编译器不是安全边界；拒绝宿主 eval/new Function/import Agent 模块；仅允许 ABI 的 type-only import。
- 新格式 `loop-policy-ts-v1`；源码候选上限 12 KiB UTF-8，JSON 状态上限 8 KiB；旧 orchestration 800 字符上限不变。
- 最外层权限、取消、终态、预算、迭代和 idle 限制优先；continue 不可绕过硬停止。
- 保留 completion_check → 完成/进展归一化 → evaluateLoopChecks 的顺序。
- 同模型 consult，首版仅 offer、无自动子代理 schedule；不增加自动 state_tool/completion_check 计算。
- 不读游戏源码，不加入游戏名/颜色/坐标/角色/玩法规则或对应预期；既有 canonical observation 不因策略裁剪消失。
- gameplay runner 保持 `--no-context-files`；本计划和 repository AGENTS.md 不进任务上下文。
- 免费诊断/脚本 provider 只证明功能与接线；自主采用和收益分别需要预算授权后的真实 provider。父及所有 child 的失败/pending 成本均计入。
- 提交仅在用户另行授权后进行；各任务末保存可审阅差异，不将技能中的“commit”步骤视为提交许可。

## Review Focus

1. 非 ASCII 源码/状态：按 UTF-8 字节执行上限，不误用 JS length；Task 1 的字节边界测试负责。
2. 隐藏分支引入新依赖：首次输出出现未解析的强引用不得执行半套策略；Task 3 的运行期依赖测试负责。
3. 批内修订/撤销与旧函数别名：在途调用固定旧版本，未来调用受新限制；Task 4 的 alias/revocation 测试负责。
4. context 重入与重启：投影不重复推进状态、不重复触发动作/consult；Task 3/5 的幂等与恢复测试负责。
5. 取消、length/error 与待激活候选：不能在停止后激活并复活续行；Task 5 的终态矩阵负责。

---

## File Structure / Dependencies

新增文件均为拟议路径，实施前遇到已有同名文件先读后合并，不覆盖未知内容。

| 文件 | 单一职责 |
| --- | --- |
| `demo/layered_orchestration_contract.ts` | ABI、JSON 校验、精确引用、权限/预算归一化；不触碰 Pi |
| `demo/layered_orchestration_abi.d.ts` | Agent 可见的虚拟模块类型声明；与上面导出类型保持一致 |
| `demo/layered_orchestration_compiler.ts` | 受限 TS program、诊断、确定性编译产物/hash |
| `demo/layered_orchestration_worker.ts` | 编译/QuickJS 求值的可终止 worker；无游戏/主模型调用 |
| `demo/layered_orchestration_evaluator.ts` | worker 生命周期、取消/超时、JSON 入出、资源统计 |
| `demo/layered_orchestration_coordinator.ts` | 候选、原子状态、依赖解析、幂等、恢复和熔断 |
| `demo/layered_orchestration_projection.ts` | 有效策略→prompt/skill/memory/目录投影计划；不做状态迁移 |
| `demo/prompts/layered_orchestration_typescript.md` | 按需契约/通用示例，不作为常驻全文 |
| `tests/layered_orchestration_*.test.ts` | 每个模块的 Node 功能/负例测试 |
| `tests/fixtures/layered_orchestration_provider.ts` | 免费 scripted provider，检查真实后续 payload |
| `tools/run_layered_orchestration_smoke.py` | 实际 layered runner/Pi/bridge 的脚本接线检查 |

修改 `package.json`/`package-lock.json`、`demo/arc_layered_components.ts`、`demo/arc_layered_extension.ts`、`demo/arc_layered_python.ts`、`demo/arc_layered_prelude.py` 及对应既有测试；`src/autoresearch_pi/arc_layered_e2e.py` 只增加证据汇总，不另造调度循环。

顺序 Task 1 → 2 → 3 → 4 → 5 → 6。各任务是同一变化的依赖链，不适合拆成各自独立落地的 sessions。模块内部只读核查或测试可交给 subagent，不能并发写 extension。

## Task 1: Typed ABI and versioned TypeScript source

**Files:**
- Create: `demo/layered_orchestration_contract.ts`, `demo/layered_orchestration_abi.d.ts`
- Modify: `demo/arc_layered_components.ts:5-47,258-264,294-344`
- Test: `tests/layered_orchestration_contract.test.ts`, `tests/arc_layered_components.test.ts`

**Interfaces:** Produces the following contract. JSON input is always checked as unknown; TypeScript typing alone never authorizes runtime values.

```typescript
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type ComponentKind = "memory" | "skill" | "prompt" | "tool" | "subagent" | "orchestration";
export type ExactRef = { kind: ComponentKind; name: string; version: number; hash: string };
export type LoopEvent = { id: number; kind: "activated" | "tools_completed" | "pass_closed" | "level_changed" };
export type PassFacts = { failures: number; no_progress: boolean; new_states: number; completed: boolean };
export type LoopView = {
  level: number; pass: number;
  lastPass: PassFacts; // 首次无 pass 时为显式零值，不伪造完成
  budget: { actionsLeft: number; passActionsLeft: number; timeLeftMs: number };
  components: ExactRef[];
  outputs: Record<string, Json>; // 只含已有、已授权的组件结果
};
export type Policy = {
  use: {
    prompt?: string[]; skill?: string[]; memory?: string[];
    tools?: { nativeAllow?: string[]; componentAllow?: string[]; prefer?: string[] };
    subagent?: { offer?: string[] };
  };
  flow: { onSettle: "inherit" | "continue" | "settle"; maxActionsPerPass?: number };
};
export type PolicyResult<S = Json> = { state: S; policy: Policy };
export type HostBounds = {
  nativeAllowed: string[]; nativeRequired: string[]; componentsAllowed: string[];
  maxActionsPerPass: number; maxActionsPerCall: number; remainingPassActions: number;
};
export type EffectivePolicy = {
  use: { prompt: ExactRef[]; skill: ExactRef[]; memory: ExactRef[];
    tools: { nativeAllow: string[]; componentAllow: ExactRef[]; prefer: ExactRef[] };
    subagent: { offer: ExactRef[] } };
  flow: { onSettle: Policy["flow"]["onSettle"]; maxActionsPerPass: number; maxActionsPerCall: number };
  warnings: string[];
};
export function validateResult(raw: unknown): PolicyResult<Json>;
export function resolvePolicy(p: Policy, index: ExactRef[], bounds: HostBounds): EffectivePolicy;
```

`resolvePolicy` consumes only eligible exact refs produced by the host. Required prompt/skill/memory/componentAllow references fail closed when absent; optional prefer/offer omissions produce warning. No implicit name→latest refresh after activation. `nativeRequired` must itself be inside `nativeAllowed`, otherwise host configuration error. Omitted allow inherits host bounds; empty allow closes optional items, preserving required native tools. Unknown keys, duplicate names, non-finite numbers, prototype keys and out-of-range integers are errors. Result state/policy must be JSON without cycles, getters or functions.

- [ ] **Step 1: Write failing tests for UTF-8 limits, missing-vs-empty, immutable bounds and reference resolution.**

```typescript
import test from "node:test";
import assert from "node:assert/strict";
import { validateResult, resolvePolicy } from "../demo/layered_orchestration_contract.ts";
const bounds = { nativeAllowed: ["python_inspect", "read_component"], nativeRequired: ["read_component"],
  componentsAllowed: [], maxActionsPerPass: 12, maxActionsPerCall: 8, remainingPassActions: 3 };
test("empty allow closes optional tools; hard required remains", () => {
  const r = resolvePolicy({ use: { tools: { nativeAllow: [] } }, flow: { onSettle: "continue", maxActionsPerPass: 99 } }, [], bounds);
  assert.deepEqual(r.use.tools.nativeAllow, ["read_component"]);
  assert.equal(r.flow.maxActionsPerPass, 12);
  assert.equal(r.flow.maxActionsPerCall, 3);
});
test("nonfinite state and executable values fail", () => {
  assert.throws(() => validateResult({ state: { n: Infinity }, policy: { use: {}, flow: { onSettle: "inherit" } } }));
  assert.throws(() => validateResult({ state: { f: () => 1 }, policy: { use: {}, flow: { onSettle: "inherit" } } }));
});
test("strong missing reference never silently disappears", () => {
  assert.throws(() => resolvePolicy({ use: { skill: ["absent"] }, flow: { onSettle: "inherit" } }, [], bounds));
});
```

Add state tests at 8192 UTF-8 bytes and 8193; use multibyte characters only to test encoding, not task concepts. Add component roundtrip tests using existing temporary-root pattern: old body limit unchanged; new format accepts source at 12288 bytes, rejects 12289; restore retains format; changing format with unchanged body invalidates new-format integrity.

- [ ] **Step 2: Run the focused Node tests and record RED.**

```powershell
node --experimental-transform-types --test --test-concurrency=1 tests/layered_orchestration_contract.test.ts tests/arc_layered_components.test.ts
```

Expected first failure: missing contract module or new-format support; record actual output, do not manufacture RED if environment fails before test loading.

- [ ] **Step 3: Implement contract and versioned storage changes.**

Extend `Component`/reflect metadata with `format?: "loop-policy-ts-v1"`. Reject format on other kinds. Preserve legacy digest exactly; new-format digest includes format as well as body/verify. Use `Buffer.byteLength(body,"utf8")` for new byte limits. Propagate format through restore/promote/retire, schema and read-integrity logic. Only host `_host` annotations are excluded from integrity. Keep version body immutable after publication.

```typescript
const digestPayload = format === "loop-policy-ts-v1"
  ? `${format}\0${body}\0${JSON.stringify(sortedVerifyEntries)}`
  : legacyDigestPayload;
```

Generate Agent ABI declaration from the contract's public subset or test its declarations against it; no duplicated unchecked hand-written ABI. Declaration exports `LoopEvent`, `LoopView`, `PolicyResult`, `Json`; no runtime exports.

- [ ] **Step 4: Run focused tests, then existing layered component/loop regressions; inspect diff.**

```powershell
node --experimental-transform-types --test --test-concurrency=1 tests/layered_orchestration_contract.test.ts tests/arc_layered_components.test.ts tests/layered_loop.test.ts
```

Checkpoint: typed contract and version compatibility only; no new runtime behavior. Commit only if separately authorized.

## Task 2: Bounded TypeScript compilation and isolated evaluation

**Files:**
- Create: `demo/layered_orchestration_compiler.ts`, `demo/layered_orchestration_worker.ts`, `demo/layered_orchestration_evaluator.ts`
- Modify: `package.json`, `package-lock.json`
- Test: `tests/layered_orchestration_evaluator.test.ts`

**Interfaces:** Consumes Task 1 ABI and unknown-result validator. Produces:

```typescript
export type CompiledPolicy = { sourceHash: string; artifactHash: string; abi: "loop-policy-ts-v1";
  compilerVersion: string; javascript: string };
export type Evaluation = { result: import("./layered_orchestration_contract.ts").PolicyResult;
  elapsedMs: number; sourceHash: string; artifactHash: string };
export function compilePolicy(source: string, signal?: AbortSignal): Promise<CompiledPolicy>;
export function evaluatePolicy(input: { compiled: CompiledPolicy; event: LoopEvent;
  state: Json | null; initialize: boolean; view: LoopView }, signal?: AbortSignal): Promise<Evaluation>;
```

When initialize=true, run `initialState()` then `reduce`; otherwise JSON state is required. New QuickJS context per evaluation prevents hidden mutable global state surviving events. No module imports, host callbacks, timers, fetch, file/network/process API or Date/random access. Getter/toJSON execution and output serialization remain inside the same execution deadline.

- [ ] **Step 1: Establish dependency feasibility before product integration.**

Use published package metadata/local declarations to select actual compatible releases; record exact versions and licenses in the change record, install with exact pins and lockfile. Do not invent unpublished versions. Do not copy unverified QuickJS API names into product code; consult the selected package's declarations/examples. Run on this Windows/Node environment; if unavailable or interruption/cleanup cannot be demonstrated, stop Task 2 with evidence. No fallback to vm/eval or an unrestricted child interpreter.

```powershell
npm install --save-exact typescript quickjs-emscripten
```

This command is for the authorized implementation stage only. Node worker is a termination/resource boundary, not the security sandbox; QuickJS without host bindings supplies code isolation.

- [ ] **Step 2: Add failing evaluator tests with a truly typed source and forbidden branches.**

```typescript
const source = `import type {LoopEvent,LoopView,PolicyResult} from "@harness/orchestration";
 type S={count:number};
 export function initialState():S{return {count:0};}
 export function reduce(e:LoopEvent,s:S,v:LoopView):PolicyResult<S>{
 return {state:{count:s.count+1},policy:{use:{},flow:{onSettle:"inherit"}}};}`;
test("typed source compiles and globals do not persist", async () => {
  const compiled = await compilePolicy(source);
  const run = () => evaluatePolicy({ compiled, event: { id: 1, kind: "activated" }, state: null,
    initialize: true, view: emptyView });
  assert.deepEqual((await run()).result.state, { count: 1 });
  assert.deepEqual((await run()).result.state, { count: 1 });
});
test("type mismatch is rejected before activation", async () => {
  await assert.rejects(compilePolicy(source.replace("count:0", 'count:"bad"')));
});
test("unbounded module initializer is interruptible", async () => {
  const compiled = await compilePolicy(source + "\nwhile(true){};");
  await assert.rejects(evaluatePolicy({ compiled, event:{id:1,kind:"activated"}, state:null,
    initialize:true, view:emptyView }), /timeout|interrupted/);
});
```

Define `emptyView: LoopView` in this test: level=1/pass=0, zero PassFacts, budget={actionsLeft:20,passActionsLeft:12,timeLeftMs:1000}, components=[], outputs={}. Cover runtime import, dynamic import, require, type-only import from other modules, compile syntax error, async reducer, object getter/serialization loop, bigint, output >8 KiB state, repeated cancellation, memory exhaustion, infinite reducer, and module initializer trying process/fetch/eval escape. Failed attempts must leave no worker/QuickJS handles alive.

- [ ] **Step 3: Run RED, implement bounded compiler/evaluator, run GREEN.**

```powershell
node --experimental-transform-types --test --test-concurrency=1 tests/layered_orchestration_evaluator.test.ts
```

Compiler uses TypeScript `createProgram` with a virtual source/lib/ABI filesystem, strict/noImplicitAny, no emit on diagnostics, no external module resolution. Only `import type ... from "@harness/orchestration"` is permitted. Require exact exported synchronous initialState/reduce contract via generated type-check wrapper. Reject runtime imports, export-from, import-equals, import expressions, async/generator entrypoints. Compile as script with entry exports mechanically removed by AST transform, then append an invocation wrapper; never regex-strip TS or execute compiler output in host.

Compilation runs in a worker with `resourceLimits` and outer deadline (initial 2000 ms); evaluation worker outer deadline initial 250 ms, QuickJS interrupt deadline initial 50 ms, heap 8 MiB. These are technical defaults, not game rewards; record cold-start timings and adjust only with explicit evidence. Check signal before launch, during execution and before resolving; terminate worker on timeout/abort, clean listeners and release context/runtime on every path. Hash emitted bytes, source and ABI/compiler version; validate result again host-side.

- [ ] **Step 4: Re-run Task 1/2 tests and document actual dependency versions and isolation result.**

Checkpoint: isolated typed policy execution only. Zero provider calls. A test double for QuickJS is insufficient to pass the resource/escape suite.

## Task 3: Atomic coordinator, exact dependencies and durable state

**Files:**
- Create: `demo/layered_orchestration_coordinator.ts`
- Test: `tests/layered_orchestration_coordinator.test.ts`
- Reference: `demo/pi_runtime_continuation.ts`, `demo/runtime_continuation_store.ts`

**Interfaces:** Consumes compile/evaluate, validateResult/resolvePolicy and exact eligible component index. Produces:

```typescript
export type PolicyRecord = { revision: number; eventId: number; level: number;
  source: ExactRef; compiled: CompiledPolicy; state: Json; effective: EffectivePolicy;
  dependencies: ExactRef[]; failures: number; disabled: boolean };
export type PolicyPersistence = { load(): PolicyRecord | null;
  commit(expectedRevision: number, next: PolicyRecord): void };
export type Boundary = { safe: boolean; stopped: boolean; level: number };
export type CoordinatorPorts = {
  persistence: PolicyPersistence;
  eligible(): ExactRef[]; bounds(): HostBounds;
  emit(kind: string, data: Record<string, Json>): void;
};
export function createPolicyCoordinator(ports: CoordinatorPorts): {
  prepare(body: string, view: LoopView, signal?: AbortSignal): Promise<PreparedPolicy>;
  stage(source: ExactRef, prepared: PreparedPolicy): void;
  consume(event: LoopEvent, view: LoopView, boundary: Boundary, signal?: AbortSignal): Promise<void>;
  current(): PolicyRecord | null;
  invalidate(ref: ExactRef): void;
  disable(reason: string): void;
};
```

`PreparedPolicy` is `{ compiled: CompiledPolicy; dependencies: ExactRef[] }`. `prepare` compiles/dry-runs using a synthetic activated event in disposable state without moving the live cursor. `stage` pairs that artifact with the exact source ref only after reflect returns a persisted version; verify compiled sourceHash against the persisted body before queuing. `consume` is serialized; no activation if unsafe/stopped. Event ids are monotonic host-assigned and persisted; duplicate or older id never re-evaluates. A pending candidate is host-only until atomically committed. `current()` returns null while disabled/failed this segment, not stale effective policy.

- [ ] **Step 1: Add failing coordinator tests using injected in-memory persistence and real evaluator.**

```typescript
test("failed state commit cannot change effective policy", async () => {
  const h = await makeHarness(); // local test helper builds ports + typed source + view
  await h.activate("first");
  const previous = structuredClone(h.coordinator.current());
  h.persistence.failNext = true;
  await assert.rejects(h.consumePass(2));
  assert.equal(h.coordinator.current(), null);
  assert.deepEqual(h.persistence.load(), previous);
});
test("duplicate event after reconstruction does not run reducer twice", async () => {
  const h = await makeHarness();
  await h.activate("first");
  await h.consumePass(2);
  const saved = structuredClone(h.coordinator.current());
  const recovered = createPolicyCoordinator(h.ports);
  await recovered.consume({id:2,kind:"pass_closed"}, h.view, {safe:true,stopped:false,level:1});
  assert.deepEqual(recovered.current(), saved);
});
```

`makeHarness` uses Task 2 typed counter source and Task 1 bounds, memory persistence with CAS revision, eligible exact refs to real temporary component store, and event collector. Add tests: stage while unsafe leaves old version; invalid candidate leaves old state; changing dependencies between dry-run/activation rejects; reference used only in later branch must resolve before applying; same name updated never silently rebinds; revocation invalidates new calls; three consecutive failures disable; success resets streak; restore resets initialState; same-version same-scope restart resumes; level scope expires, game scope reinitializes and revalidates on level_changed; CAS conflict/persistence corruption fails to default, never auto-replays environment work.

- [ ] **Step 2: Run RED, implement coordinator, run GREEN.**

```powershell
node --experimental-transform-types --test --test-concurrency=1 tests/layered_orchestration_coordinator.test.ts
```

Publish source is component history; active execution head is coordinator record, not component HEAD. Keep former active artifact/ref until candidate activation succeeds. Resolve strong dependencies on every output. For a name first encountered at runtime, compile a complete new effective policy against current eligible exact refs atomically, log newly bound versions; never partially apply. Already bound refs remain pinned until explicit candidate recompile; withdrawn refs fail closed. Durable commit writes one record covering cursor, state and effective policy before publishing in-memory value. On evaluation failure keep saved semantic state, emit error, use default for this segment; persist failure count without advancing semantic state, and mark event as consumed to avoid automatic error replay. Distinguish this from durable storage failure, which disables execution until recovery.

- [ ] **Step 3: Exercise real persistence adapter with temporary Pi-shaped session entries.**

Use one `layered-orchestration-state` custom entry per commit with expected revision and source/artifact integrity. Read via current session manager, not another memory writer. Test partial/corrupt terminal entry rejects active policy visibly. No provider/context injection from store itself; projection owns the single short state line.

Checkpoint: safe state machine, still no Pi behavior change until Task 5. Review CAS/failure behavior before bridging.

## Task 4: Component projection and execution enforcement

**Files:**
- Create: `demo/layered_orchestration_projection.ts`
- Modify: `demo/arc_layered_python.ts:328-487`, `demo/arc_layered_prelude.py:100-180,1694+`
- Test: `tests/layered_orchestration_projection.test.ts`, `tests/arc_layered_python.test.ts`

**Interfaces:** Consumes EffectivePolicy and immutable exact component bodies. Produces:

```typescript
export type Projection = { text: string; refs: ExactRef[]; omitted: ExactRef[] };
export function projectPolicy(input: { policy: EffectivePolicy; read(ref: ExactRef): string;
  maxChars: number; statusLine: string }): Projection;
// Addition on LayeredPython:
// setComponentPolicy(policy: { allow: ExactRef[] | null; maxActionsPerCall: number }): void;
```

Project fixed class order prompt→skill→memory→tools→subagent; preserve order within chosen arrays. Never truncate a component body mid-sentence: if budget insufficient emit exact read ref and reason, record omitted. Canonical observations/resources live outside this optional block. Prefer/offer remain soft discovery, no automatic component call. `allow:null` restores default; `allow:[]` closes optional component functions, not native python execution or host-required recovery.

- [ ] **Step 1: Add failing projection and actual Python binding tests.**

```typescript
test("projection is repeatable and preserves negative evidence", () => {
  const input = fixtureProjection(); // exact memory ref body='Counterevidence: unresolved'
  const a = projectPolicy(input), b = projectPolicy(input);
  assert.deepEqual(a,b);
  assert.match(a.text,/Counterevidence: unresolved/);
  assert.deepEqual(a.refs,input.policy.use.memory);
});
```

In existing WASI Python test harness publish two generic tools `sample_a`/`sample_b`; save alias to sample_a; set allow to sample_b; verify direct sample_a, saved alias and imported dependency alias all refuse before function body runs, sample_b succeeds; null restores default. Retire exact version while an invocation is in-flight: that invocation keeps its snapshot, next invocation rejects. Assert action count unchanged for rejected calls. Do not test by hiding names alone.

- [ ] **Step 2: Run RED and implement guarded bindings using existing inactive_tools path.**

```powershell
node --experimental-transform-types --test --test-concurrency=1 tests/layered_orchestration_projection.test.ts tests/arc_layered_python.test.ts
```

Keep guard on callable invocation wrapper, not only module mounting. Use host-current immutable allow snapshot and version per Python request; aliases must point to guarded callable, dependencies cannot reach raw unguarded export. Pass exact version/hash through request and verify against loaded module binding. Scope claim to component binding integrity: unrestricted Agent-authored Python remains existing computation permission, not a new OS sandbox or a ban on implementing equivalent code.

Action enforcement uses `min(host call cap, configured pass cap minus already executed)` with integer zero rejecting new actions. Restore default caps on disable; do not leave tightened globals stuck. Distinguish the hard resource counters from mere `prefer` order.

- [ ] **Step 3: Run projection, Python and existing tool publication regressions.**

Checkpoint: enforceable internal component surface and pure projection; no schema gating claim without Task 5.

## Task 5: Native Pi integration, publication and lifecycle

**Files:**
- Modify: `demo/arc_layered_extension.ts:615-804,2090-2200,2666-2903,3078-3122,3226+,3310+`
- Test: `tests/arc_layered_extension.test.ts`, `tests/layered_orchestration_native.test.ts`
- Create: `demo/prompts/layered_orchestration_typescript.md`

**Interfaces:** Consumes coordinator, projection and Python policy setter. Host adapter emits facts/events, not semantic decisions. Expose orchestration format in both parent/evolution reflect schemas; all publication paths call same validator. TypeScript compiler/QuickJS features initially opt-in under `ARC_LAYERED_ORCHESTRATION_TS=1` and require layered harness enabled; off leaves baseline behavior unchanged. No silent requirement for another P flag; explicitly adapt P3/P4 legacy paths instead of duplicating their hardcoded routing.

- [ ] **Step 1: Add failing native lifecycle tests to real installLayered test harness.**

Extend fake Pi with `getActiveTools/setActiveTools` and capture exact native tool schema names; do not count fake Pi tests as real-provider evidence. Use real coordinator with dependency injection for evaluator only in these wiring tests, while Task 2 retains real isolation tests.

```typescript
test("context projection does not advance event state", async () => {
  const h = await setupNativePolicy();
  await h.publishTypedPolicy();
  await h.finishToolBatch();
  const revision = h.activeRecord().revision;
  const first = await h.context(), second = await h.context();
  assert.deepEqual(first, second);
  assert.equal(h.activeRecord().revision, revision);
});
test("hard stop rejects continue and pending activation", async () => {
  const h = await setupNativePolicy();
  await h.publishTypedPolicy({onSettle:"continue"});
  h.exhaustBudget();
  const result = await h.settle();
  assert.notEqual(result?.continue,true);
  assert.equal(h.activationCount(),0);
});
```

`setupNativePolicy` is test-local wrapper over existing `setup()`/installLayered with eligible prompt/skill/memory fixtures, session entry persistence, a fake Pi active tool list, Python snapshot, and publish/settle/context helpers. Add tests for: internal continuation without before_agent_start; initializer runs once; queued publish not mid-batch; source type error produces reflect failure before HEAD moves; branch output missing required ref falls back visibly; prompt auto_scope/reframe mode cannot overwrite active selection; required tools survive explicit empty allow; stale native tool call rejected at execute; length/error/abort/terminal matrix; completion_check order; no TS policy default and disabled flag byte-stable relevant payloads; component retire/restore and new level; private gameplay context excluded.

- [ ] **Step 2: Run RED and wire publication before component mutation.**

Call `prepare` to validate and dry-run source before reflect mutates storage. Then publish the immutable version and pass its actual exact ref plus prepared artifact to `stage`; do not predict the next version. Failure before reflect leaves HEAD unchanged. Serialize same-session reflect mutations or compare the current component version again after awaiting `prepare`; reject a stale edit instead of overwriting it. Restore obtains prior format/body, creates new source version and resets state after safe activation. On disk-write failure no candidate activates. Avoid unconditionally `resetLoopCounters()` for every orchestration revision: policy revision must never reset hard iteration/idle/resource counters. Only preserve existing legacy reset behavior in legacy path.

At publication, TypeScript source remains raw body with format metadata, not JSON-wrapped source inside old LoopSpec. Single active orchestration constraint remains. Prevent source body from being rendered as legacy spec or whole active panel.

- [ ] **Step 3: Implement boundary adapter with explicit policy precedence.**

```typescript
// Semantic sketch within existing handlers, not another agent runner:
if (safeBatchBoundary && !hardStopped) {
  await coordinator.consume(event, factsView, {safe:true, stopped:false, level}, signal);
}
const active = coordinator.current();
// context: project active?.effective; never call consume here.
// execution: enforce captured active tool/native snapshots.
// settle: check existing terminal/error/length/resource paths first,
// then apply active?.effective.flow.onSettle or legacy default.
```

Restore Pi host-default active tool set before applying each effective nativeAllow; intersect with permissions, preserve required reflection/read/recovery paths. Detect missing native tool activation support at install: fail TS feature visibly, do not claim preferences as activation. Before provider request verify selection epoch/schema/bindings agree; no extra duplicate message injection.

Classify existing discovery/reframe logic: action/reset integrity remains; semantic mode/panel ordering uses new effective selection only when active; otherwise legacy behavior untouched. Apply effective call cap before each action, including remaining pass window. Maintain completion/evolution event sequence; state updates never schedule consult.

- [ ] **Step 4: Add concise discovery and on-demand TypeScript contract.**

Provide detailed ABI/example via existing read_component discovery path or explicit documented read resource already available; test actual delivery, not a dangling file. First-use response may expose exact ABI text, source example and error locations; no new mandatory “read before act” rule. Evolution and task Agent both can publish one reflect call. Common prompt says only that versioned TypeScript orchestration can change the same Agent's component/flow strategies; complete source and compiler manual stay cold. Keep existing prompt anchors in spec.

- [ ] **Step 5: Run combined tests and inspect no-policy/P1–P4 regressions.**

```powershell
node --experimental-transform-types --test --test-concurrency=1 tests/layered_orchestration_native.test.ts tests/arc_layered_extension.test.ts tests/arc_layered_components.test.ts tests/layered_loop.test.ts tests/arc_layered_python.test.ts
```

Checkpoint: functional Pi-shaped hooks only. Native Pi runtime semantics still need Task 6 actual-process smoke.

## Task 6: Actual layered Pi smoke and four-tier evidence

**Files:**
- Create: `tests/fixtures/layered_orchestration_provider.ts`, `tools/run_layered_orchestration_smoke.py`
- Modify: `src/autoresearch_pi/arc_layered_e2e.py:248-303,525-612`, `tests/test_arc_layered_evolution.py`
- Update: spec's implementation/evidence section; add dated link to `docs/deferred-research-todos.md` without checking A–D complete.

**Interfaces:** Use existing `run_arc_layered_e2e(...provider_extension=..., extension_env=...)`, production extension/Pi/bridge with mock environment, scripted provider and real TS isolation. No real model endpoint/API credentials. Produce run root artifacts `protocol.json`, native session, actual provider payloads, policy JSONL, `summary.json` and `checks.json`.

- [ ] **Step 1: Add failing summary and actual-process smoke checks.**

Scripted provider steps: publish actual prompt/memory/skill plus typed policy via reflect → safe activation → native continuation payload observed → call allowed bound tool → attempt denied old native/component call → induce pass event and verify changed projection → request continue under exhausted budget and observe stop. Include no-policy arm and corrupt-candidate arm. Use same session ids/tool call links, assert no new parent session.

```python
def test_policy_summary_does_not_claim_adoption():
    from autoresearch_pi.arc_layered_e2e import summarize_orchestration
    report = summarize_orchestration([
        {"kind": "policy_applied", "event_id": 2, "elapsed_ms": 4},
        {"kind": "policy_error", "event_id": 3, "elapsed_ms": 2},
    ])
    assert report["applied"] == 1
    assert report["errors"] == 1
    assert report["elapsed_ms"] == 6
    assert "autonomous_adoption" not in report
```

Define new `summarize_orchestration(rows: list[dict]) -> dict` in runner: counts created/activated/applied/error/disabled, total evaluator elapsed including failures, component/request refs and unavailable timing count; absent timings are unknown, not zero. No automatic changed_action=true inferred from phase switch.

- [ ] **Step 2: Build smoke driver by reusing existing runner and fake SDK conventions.**

Read current foundation smoke fixtures before implementing fake environment/provider signatures; use local scripted provider URL only. Add subprocess deadline and cleanup for runner/Pi/bridge/evaluator. Driver must abort before launching if provider resolves to paid/nonlocal model service. Set `--no-context-files` via existing runner, no new outer loop. Write checks from actual captured provider input and tool receipts, not hand-authored expected JSONL.

```powershell
$env:PYTHONPATH='src'; python -m pytest tests/test_arc_layered_evolution.py -q
```

```powershell
$env:PYTHONPATH='src'; python tools/run_layered_orchestration_smoke.py runs/l5-ts-scripted-acceptance
```

The smoke driver accepts a new output root as its sole argument; refuses existing nonempty root to preserve evidence. Expected checks include typed source compiled in real evaluator; actual next payload has selected prompt and schema; Python allowlist enforced; event state stable across context reentry; flow window enforced; hard stop wins; no second parent session; cleanup succeeds. Exit nonzero for any failed check. Save all failure artifacts.

- [ ] **Step 3: Run related Node and Python regressions and report actual outputs.**

```powershell
node --experimental-transform-types --test --test-concurrency=1 tests/layered_orchestration_contract.test.ts tests/layered_orchestration_evaluator.test.ts tests/layered_orchestration_coordinator.test.ts tests/layered_orchestration_projection.test.ts tests/layered_orchestration_native.test.ts tests/arc_layered_components.test.ts tests/arc_layered_extension.test.ts tests/arc_layered_python.test.ts tests/layered_loop.test.ts
```

No requirement to run frozen original ARC smoke because frozen path is not changed. Existing foundation size assert failure remains separate; if shared adapters are modified also run their regressions and foundation smoke, reporting the known assertion separately from new checks. Commands here are planned, not executed results. Current Bash relay is broken; implementer must obtain a functioning authorized terminal or leave checks explicitly unverified rather than claim success.

- [ ] **Step 4: Record evidence and hand back before any paid run.**

In spec record exact Node/Pi/compiler/QuickJS versions, files, test exits, smoke root and provider=scripted/mock. Functional correctness and full-chain reachability may be marked only to proven scope; adoption and net benefit remain unverified. Link A adapter and D continuity evidence without marking quality complete; B/C automatic child workflow remains out of scope.

No paid experiment in this implementation plan. Next real-provider evaluation requires numeric parent+child budget, provider/model/reasoning config, held-out tasks, fixed thresholds and user approval in the existing spec. Use `.agents/skills/self-harness-test-acceptance/SKILL.md` for ARC post-run acceptance at that stage.

## Plan Self-review / Handoff

- Task 1 covers format/version/integrity/ABI and explicit empty/default distinctions.
- Task 2 covers actual TS checking, compile artifact lineage, no host loading, timeout/cancel/isolation.
- Task 3 covers activation, state+effective atomicity, dependency pinning, persistence/replay, rollback/scope and failure disable.
- Task 4 covers five-class projection and enforceable Python component boundaries; Task 5 covers actual native schema and continuation/permissions.
- Task 6 covers production layered runner/Pi/bridge plus real evaluator and evidence/cost routing; no fixture results promoted to autonomous adoption.
- No automatic child schedule, new gameplay analysis, stronger child model or source-code inspection is hidden in tasks. Detailed language choice is TypeScript throughout; JavaScript exists only as compiler output inside isolation.

**Current status:** plan written, not executed. All task checkboxes remain open. No dependency versions or test successes are fabricated: exact package pins and isolation viability are a blocking first implementation result, not a permission to substitute unsafe execution.

**Recommended execution:** Native in this session with a fresh final reviewer, because all six tasks share ABI/coordinator/extension semantics and sequential integration matters more than independent parallel output. Subagent-driven is also available at higher review/context cost. User review of this plan and execution-method choice precede implementation. Neither choice authorizes commits or paid runs.
