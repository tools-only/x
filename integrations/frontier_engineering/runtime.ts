import { appendFileSync, cpSync, existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import * as http from "node:http";
import * as https from "node:https";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { LayeredComponents, admitSkill, type Component, type Kind } from "../../packages/cognitive-harness/src/arc_layered_components.ts";
import { settleLoopPass } from "../../packages/cognitive-harness/src/layered_cognitive_core.ts";
import { frontierEvidence } from "./env_adapter.ts";
import { projectFrontierHistory, type FrontierMessage, type FrontierProjectionState } from "./reasoning_projection.ts";
import { compileLoopGraph, effectiveLoopSpec, parseLoopSpec, type CompiledLoopGraph, type PassResult } from "../../packages/cognitive-harness/src/layered_loop.ts";
import { compilePolicy } from "../../packages/cognitive-harness/src/layered_orchestration_compiler.ts";
import { evaluateDomainPolicy, isExecutablePolicy } from "../../packages/cognitive-harness/src/domain_policy.ts";
import { advanceDomainTrial, type DomainTrial } from "../../packages/cognitive-harness/src/domain_trial.ts";
import { POLICY_FORMAT, type EffectivePolicy, type ExactRef, type LoopView } from "../../packages/cognitive-harness/src/layered_orchestration_contract.ts";
import { EpisodeStore } from "../../packages/cognitive-harness/src/episodic_store.ts";
import { FactLedger } from "../../packages/cognitive-harness/src/fact_ledger.ts";

type Request = {
  op: "propose" | "evolve" | "settle" | "precheck" | "test_policy";
  root: string;
  task: string;
  code?: string;
  history: string;
  history_format?: "compact-v1";
  context_sources?: Record<string, string>;
  feedback?: Record<string, unknown>;
  model: string;
  api_base: string;
  max_tokens: number;
  context_window_tokens?: number;
  reasoning_effort?: string;
  json_response?: boolean;
  temperature?: number;
  timeout_ms?: number | null;
  tool_timeout_ms?: number | null;
  retries?: number;
  retry_delay_ms?: number;
  reasoning_projection?: boolean;
  prime_p1?: boolean;
  prime_p2?: boolean;
  prime_p3?: boolean;
  prime_p4?: boolean;
  max_turns?: number;
  max_wall_ms?: number | null;
  remaining_model_calls?: number | null;
  max_consults_per_evolution?: number;
  allowed_evolution_layers?: string[];
  candidate_budget?: { evaluated: number; target: number };
  allow_evolution_continue?: boolean;
  pass_result?: PassResult;
  edit_mode?: "patch" | "rewrite";
  allow_consult?: boolean;
  precheck_tools?: string[];
  precheck_refs?: ExactRef[];
  candidate_ids?: string[];
  policy_body?: string;
  unit_id?: number;
  repair_diagnostic?: string;
  prior_outputs?: LoopView["outputs"];
  component_feedback?: Record<string, unknown>;
};

const request = JSON.parse(readFileSync(0, "utf8")) as Request;
const runtimeStarted = Date.now();
const callLimit = request.remaining_model_calls ?? Infinity;
const wallLeft = () => request.max_wall_ms == null ? Infinity : Math.max(0, request.max_wall_ms - (Date.now() - runtimeStarted));
const toolTimeLeft = () => Math.min(request.tool_timeout_ms ?? Infinity, wallLeft());
const toolDeadline = () => {
  const left = toolTimeLeft();
  return Number.isFinite(left) ? left : null;
};
const componentLimits = { limits: { memory: null, skill: null, prompt: null, subagent: null, tool: null, orchestration: null } };
const components = new LayeredComponents(join(request.root, "harness", "components"), componentLimits);
const admitted = (item: Component) => !item.retired && item.status !== "dormant" && item.status !== "quarantined" && item.status !== "semantic_suspect" && item.status !== "variant_broken";
const live = components.list().filter(admitted);
const prime = { p1: request.prime_p1 !== false, p2: request.prime_p2 !== false,
  p3: request.prime_p3 !== false, p4: request.prime_p4 !== false };
const allowedLayers = request.allowed_evolution_layers ?? ["L1", "L2", "L3", "L4", "L5"];
// An empty publication mask freezes existing components. Nonempty masks also define layer ablations.
const l5Enabled = prime.p3 && (allowedLayers.length === 0 || allowedLayers.includes("L5"));
const orchestration = l5Enabled ? live.find(item => item.kind === "orchestration") : undefined;
const loop = effectiveLoopSpec(orchestration && !isExecutablePolicy(orchestration.body) ? parseLoopSpec(orchestration.body) : undefined);
const enabled = (kind: Kind) => kind === "tool" ? prime.p1 : kind === "memory" || kind === "skill" ? prime.p2
  : kind === "orchestration" ? l5Enabled : prime.p4;
const visible = live.filter(item => enabled(item.kind) && (item.kind !== "skill" || admitSkill(item).surface === "active_panel")
  && (item.status !== "probation" || item.kind === "orchestration"));
const toolRunner = `import ast,json,sys
 data=json.load(sys.stdin)
 tree=ast.parse(data['source'])
 allowed={'math','json','re','statistics','itertools','collections','functools','operator','decimal','fractions','typing'}
 for node in tree.body:
     if isinstance(node,(ast.Import,ast.ImportFrom)):
         modules=[item.name.split('.')[0] for item in node.names] if isinstance(node,ast.Import) else [node.module]
         if isinstance(node,ast.ImportFrom) and node.level or any(m not in allowed for m in modules): raise ValueError('unsupported top-level import; use standard calculation modules')
     elif isinstance(node,(ast.Assign,ast.AnnAssign)):
         ast.literal_eval(node.value)
         targets=node.targets if isinstance(node,ast.Assign) else [node.target]
         if not all(isinstance(t,ast.Name) for t in targets): raise ValueError('top-level constants require simple names')
     elif not isinstance(node,ast.FunctionDef): raise ValueError('unsupported top-level statement; use imports, literal constants, and functions')
 functions=[node for node in tree.body if isinstance(node,ast.FunctionDef)]
 name=data['name'] if any(node.name==data['name'] for node in functions) else 'run'
 if name not in [node.name for node in functions]: raise ValueError('tool entry function missing')
 entry=next(node for node in functions if node.name==name)
 if len(entry.args.posonlyargs)+len(entry.args.args)!=1 or entry.args.vararg or entry.args.kwarg or entry.args.kwonlyargs: raise ValueError('tool entry requires one argument')
 namespace={}
 exec(compile(tree,'<agent-tool>','exec'),namespace)
 print(json.dumps(namespace[name](data['args']),allow_nan=False))`.replace(/^ /gm, "");
function executeTool(body: string, name: string, args: unknown) {
  const remaining = toolTimeLeft();
  if (remaining <= 0) return { error: "tool wall budget exhausted" };
  const run = spawnSync("bwrap", ["--unshare-net", "--die-with-parent", "--ro-bind", "/usr", "/usr",
    "--ro-bind", "/bin", "/bin", "--ro-bind", "/lib", "/lib", "--ro-bind", "/lib64", "/lib64",
    "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp", "--chdir", "/tmp", "--",
    "/usr/bin/python3", "-I", "-c", toolRunner], {
    input: JSON.stringify({ source: body, name, args }), encoding: "utf8", ...(Number.isFinite(remaining) ? { timeout: remaining } : {}),
    maxBuffer: 64 * 1024, env: { PATH: "/usr/bin:/bin", HOME: "/tmp" },
  });
  if (run.status !== 0) return { error: (run.stderr || String(run.error || `exit ${run.status}`)).slice(0, 500) };
  try { return { value: JSON.parse(run.stdout) }; }
  catch { return { error: "tool returned invalid JSON" }; }
}
const statePath = join(request.root, "harness", "runtime-state.json");
const episodeStore = new EpisodeStore(join(request.root, "harness", "episode-index.json"));
const factLedger = new FactLedger(join(request.root, "harness", "fact-ledger.json"));
const attemptPath = join(request.root, "harness", "runtime-attempt.json");
const state = existsSync(statePath) ? JSON.parse(readFileSync(statePath, "utf8")) as { graph?: CompiledLoopGraph; pass?: number; noProgress?: number; transcript?: any[]; settled?: any[]; settlement?: Record<string, unknown>; recovery?: string;
  histories?: { propose: FrontierMessage[]; evolve: FrontierMessage[] }; projections?: { propose?: FrontierProjectionState; evolve?: FrontierProjectionState };
  reviewPass?: number; reviewEvidence?: string[]; lastReview?: { ref: string; applied: unknown[]; decision?: string; actions: number };
  cycle?: number; evolutionCycle?: number; evaluatedPass?: number; trialSettledPass?: number; domainTrial?: DomainTrial;
  unitHooks?: { unitId: number; policyHash: string; checks: Record<string, { error: string; repairable: boolean; outputs: LoopView["outputs"] }>; outputs: LoopView["outputs"] };
  policyEvaluation?: { pass: number; hash: string; result: Record<string, unknown> };
  activeUse?: { source: ExactRef; refs: ExactRef[]; stage?: EffectivePolicy["stage"]; pipeline?: EffectivePolicy["pipeline"]; evolution?: EffectivePolicy["evolution"]; controls?: EffectivePolicy["controls"]; allowConsult?: boolean }; contextTokensPerByte?: number } : {};
if (!l5Enabled) {
  delete state.activeUse;
  delete state.domainTrial;
  delete state.policyEvaluation;
  delete state.unitHooks;
  if (state.lastReview?.applied.some(item => (item as { kind: string }).kind === "orchestration")) delete state.lastReview;
}
if (request.op === "precheck") {
  let error = "";
  let repairable = false;
  const outputs: LoopView["outputs"] = {};
  const binding = state.activeUse;
  const activePolicy = binding && components.current("orchestration", binding.source.name);
  const names = request.precheck_refs?.map(ref => ref.name) ?? request.precheck_tools ?? [];
  const policyValid = activePolicy && admitted(activePolicy) && activePolicy.hash === binding?.source.hash && activePolicy.version === binding.source.version;
  const unitId = request.unit_id ?? 0;
  if (!state.unitHooks || state.unitHooks.unitId !== unitId || state.unitHooks.policyHash !== binding?.source.hash)
    state.unitHooks = { unitId, policyHash: binding?.source.hash ?? "", checks: {}, outputs: {} };
  const unit = state.unitHooks;
  const key = createHash("sha256").update(JSON.stringify([names, request.code])).digest("hex");
  for (const name of names) {
    const item = components.current("tool", name);
    const expected = request.precheck_refs?.find(ref => ref.name === name);
    if (!prime.p1 || !item || !admitted(item) || !policyValid || expected && (expected.hash !== item.hash || expected.version !== item.version)
      || !binding?.refs.some(ref => ref.kind === "tool" && ref.name === name && ref.hash === item.hash && ref.version === item.version)) {
      error = `precheck tool unavailable: ${name}`;
      break;
    }
  }
  if (!error && unit.checks[key]) {
    process.stdout.write(JSON.stringify(unit.checks[key]));
    process.exit(0);
  }
  if (!error) for (const name of names) {
    const item = components.current("tool", name)!;
    const result = executeTool(item.body, name, { code: request.code });
    const value = result.value;
    if (result.error) error = result.error;
    else if (value?.ok === false) { error = String(value.error || `precheck ${name} failed`).slice(0, 500); repairable = true; }
    else if (value?.ok !== true) error = `precheck ${name} returned no boolean ok`;
    components.recordInvocation("tool", name, 0, unitId, { ok: !error, witness: error || undefined });
    const previous = unit.outputs[`precheck/${name}`];
    outputs[`precheck/${name}`] = { unitId, ref: { kind: item.kind, name, version: item.version, hash: item.hash },
      status: error ? (repairable ? "rejected" : "error") : "passed", summary: error || "checker passed",
      receiptId: `${unitId}/${name}/${key}`, ...(previous && { firstCheck: previous }) };
    if (error) break;
  }
  const result = { error, repairable, outputs };
  unit.checks[key] = result;
  Object.assign(unit.outputs, outputs);
  writeFileSync(statePath, JSON.stringify(state));
  appendFileSync(join(request.root, "harness", "model-trace.jsonl"), JSON.stringify({ kind: "orchestration.precheck",
    policy: binding?.source, unit: unitId, ...result }) + "\n");
  process.stdout.write(JSON.stringify(result));
  process.exit(0);
}
function boundedOutputs(outputs: LoopView["outputs"]): LoopView["outputs"] {
  const bounded: LoopView["outputs"] = {};
  for (const [key, value] of Object.entries(outputs).slice(-6)) {
    if (Buffer.byteLength(JSON.stringify({ ...bounded, [key]: value })) <= 4096) bounded[key] = value;
  }
  return bounded;
}
async function evaluateFrontierPolicy(body: string, source: ExactRef, preview = false, registry = components) {
  const pass = request.pass_result;
  const feedback = request.feedback;
  if (!pass || !feedback) throw Error("policy evaluation requires a settled unit snapshot");
  const numberOrNull = (value: unknown) => typeof value === "number" && Number.isFinite(value) ? value : null;
  const metrics = Object.fromEntries(Object.entries(feedback.metrics ?? {}).filter(([key, value]) =>
    key.length <= 80 && (typeof value === "boolean" || numberOrNull(value) !== null || typeof value === "string" && value.length <= 100)).slice(0, 24));
  const validate = (effective: EffectivePolicy) => {
    for (const ref of effective.pipeline?.beforeUnit ?? []) {
      if (ref.kind !== "skill") continue;
      const item = registry.current("skill", ref.name)!;
      const bindings = [...item.body.matchAll(/\btool:([a-z][a-z0-9_]*)\b/g)];
      if (admitSkill(item).surface !== "active_panel" || !prime.p1 || bindings.length !== 1
        || !effective.use.tools.componentAllow.some(tool => tool.name === bindings[0][1]))
        throw Error("beforeUnit skill requires one selected tool:name binding");
    }
    if (effective.evolution?.onEvents?.some(event => !["invalid", "no_progress", "budget_low", "stage_shift"].includes(event)))
      throw Error("unsupported Frontier evolution event");
    const controls = effective.controls ?? {};
    if (controls.precheckTools !== undefined && effective.pipeline?.precheck) throw Error("conflicting precheck configurations");
    if (Object.keys(controls).some(key => !["parentSelection", "editMode", "precheckTools", "allowConsult"].includes(key))
      || controls.parentSelection !== undefined && (typeof controls.parentSelection !== "string"
        || !["best", "diverse", "root", ...(request.candidate_ids ?? [])].includes(controls.parentSelection))
      || controls.editMode !== undefined && !["patch", "rewrite"].includes(String(controls.editMode))
      || controls.allowConsult !== undefined && typeof controls.allowConsult !== "boolean"
      || controls.precheckTools !== undefined && (!Array.isArray(controls.precheckTools)
        || controls.precheckTools.some(name => typeof name !== "string" || !effective.use.tools.componentAllow.some(ref => ref.name === name))))
      throw Error("invalid Frontier policy controls");
  };
  const refs: ExactRef[] = registry.list().filter(item => admitted(item) && enabled(item.kind))
    .map(item => ({ kind: item.kind, name: item.name, version: item.version, hash: item.hash }));
  const view: LoopView = { level: 0, pass: pass.pass, unitIndex: pass.pass,
    lastPass: { failures: pass.failures, no_progress: pass.no_progress,
      new_states: pass.new_states, completed: pass.completed },
    budget: { actionsLeft: 0, passActionsLeft: 0, timeLeftMs: Number.isFinite(wallLeft()) ? wallLeft() : null,
      callsLeft: request.remaining_model_calls ?? undefined, wallLeftMs: Number.isFinite(wallLeft()) ? wallLeft() : undefined },
    components: refs, outputs: boundedOutputs(request.prior_outputs ?? {}),
    cadenceFacts: { reviewsCompleted: Number(state.evolutionCycle ?? 1) - 1,
      consecutiveReviewsWithoutChange: 0, consecutiveFailures: feedback.valid === false ? 1 : 0,
      openUncheckedFindings: 0, noProgressStreak: state.noProgress ?? 0 },
    domainFacts: { valid: feedback.valid === true,
      score: numberOrNull(feedback.score), bestScore: numberOrNull(feedback.raw_best_score ?? feedback.best_score),
      improved: feedback.improved === true,
      candidateCount: request.candidate_budget?.evaluated ?? Math.max(0, pass.pass - 1),
      candidateTarget: request.candidate_budget?.target ?? pass.max_iterations,
      metrics, lastFailureKind: typeof feedback.failure_kind === "string" ? feedback.failure_kind.slice(0, 80) : null,
      pairedRatioDelta: feedback.paired_evaluation === true && typeof feedback.relative_score === "number"
        ? feedback.relative_score - 1 : null,
      noProgressStreak: state.noProgress ?? 0 } };
  return evaluateDomainPolicy({ body, source, preview, validate,
    timeoutMs: toolDeadline(),
    eventId: pass.pass, view, statePath: join(request.root, "harness", "domain-policy-state.json"), eligible: refs,
    bounds: { domainHooks: { stage: true, precheck: true, beforeUnit: true, consult: true }, nativeAllowed: [], nativeRequired: [], componentsAllowed: refs.filter(ref => ref.kind === "tool").map(ref => ref.name),
      maxActionsPerPass: 0, maxActionsPerCall: 0, remainingPassActions: 0 } });
}
if (request.op === "test_policy") {
  if (!l5Enabled) {
    process.stdout.write(JSON.stringify({ error: "action unavailable", model_calls: 0 }));
    process.exit(0);
  }
  try {
    const effective = await evaluateFrontierPolicy(request.policy_body ?? "",
      { kind: "orchestration", name: "preview", version: 0, hash: createHash("sha256").update(request.policy_body ?? "").digest("hex") }, true);
    process.stdout.write(JSON.stringify({ effective, model_calls: 0 }));
  } catch (error) {
    process.stdout.write(JSON.stringify({ error: String(error), model_calls: 0 }));
  }
  process.exit(0);
}
const requestId = `${Date.now()}-${process.pid}`;
const tracePath = join(request.root, "harness", "model-trace.jsonl");
const histories = state.histories ?? { propose: [], evolve: [] };
if (!state.histories) {
  if (state.transcript || state.settled) appendFileSync(tracePath, JSON.stringify({ kind: "legacy_state", state }) + "\n");
  for (const [boundary, message] of (state.transcript ?? []).entries()) {
    const owner = message.action_id?.includes("-evolve-") ? "evolve"
      : message.action_id?.includes("-propose-") ? "propose"
      : (state.transcript ?? []).slice(0, boundary).reverse().find((entry: any) => entry.action_id)?.action_id?.includes("-evolve-") ? "evolve" : "propose";
    histories[owner].push({ ...message, cycle_id: "legacy-unsettled" });
  }
}
state.histories = histories;
delete state.transcript;
delete state.settled;
state.projections ??= {};
state.cycle ??= 1;
state.evolutionCycle ??= 1;
if (request.op === "evolve") {
  const pass = request.pass_result?.pass ?? Number(request.feedback?.iteration ?? state.pass ?? 0);
  if (state.reviewPass !== pass) state.reviewEvidence = [];
  if (state.reviewPass !== pass || histories.evolve.some(message => message.role === "cycleResult")) {
    histories.evolve.length = 0;
    delete state.projections.evolve;
  }
  state.reviewPass = pass;
}
let graph = compileLoopGraph(loop, state.graph);
const used: string[] = [];
const receipts: Array<Record<string, unknown>> = [];
let modelCalls = 0;
let consults = 0;
let projectedChars = 0;
const usage: unknown[] = [];
if (request.op !== "settle") writeFileSync(attemptPath, JSON.stringify({ model_calls: 0, usage }));
let settlement = state.settlement;
if (prime.p3 && request.op !== "propose" && request.feedback && Number(request.pass_result?.pass ?? -1) !== state.pass) {
  const feedback = request.feedback;
  const baseResult: PassResult = request.pass_result ?? { pass: Number(feedback.iteration ?? 0) + 1,
    max_iterations: loop.max_iterations ?? 3, executed: 1, new_states: feedback.improved === true ? 1 : 0,
    failures: feedback.valid === false ? 1 : 0, surprises: 0, completed: false, no_progress: feedback.improved !== true,
    facts: [`candidate=${String(feedback.candidate ?? "unknown")}`, `valid=${String(feedback.valid)}`, `score=${String(feedback.score)}`] };
  const evidence = frontierEvidence({ ...feedback, task: request.task }, baseResult.new_states > 0);
  const streak = baseResult.executed ? evidence.progressed ? 0 : (state.noProgress ?? 0) + 1 : state.noProgress ?? 0;
  const result: PassResult = { ...baseResult, max_iterations: baseResult.max_iterations ?? loop.max_iterations!,
    facts: baseResult.facts ?? evidence.facts, no_progress: streak > 0 };
  const budgetResult = request.candidate_budget
    ? { ...result, pass: request.candidate_budget.evaluated, max_iterations: request.candidate_budget.target }
    : result;
  const settled = settleLoopPass(budgetResult, loop, graph, streak, {
    budgetExhausted: request.remaining_model_calls != null && request.remaining_model_calls <= 0,
    timeExhausted: wallLeft() <= 0,
  });
  graph = settled.graph;
  state.graph = graph;
  state.pass = baseResult.pass;
  state.noProgress = streak;
  settlement = { result, decision: settled.decision, phase: graph.phase, evidence,
    ...(request.candidate_budget ? { candidate_budget: request.candidate_budget } : {}) };
  state.settlement = settlement;
}

if (request.op !== "propose" && request.pass_result && state.evaluatedPass !== request.pass_result.pass) {
  const result = request.pass_result;
  const valid = request.feedback?.valid === true && result.failures === 0 && result.executed > 0;
  const pending = histories.propose.some(message => message.cycle_id === `candidate-${state.cycle}` && message.role === "assistant");
  if (pending) {
    histories.propose.push({ role: "cycleResult", cycle_id: `candidate-${state.cycle}`,
      valid, executed: valid ? result.executed : 0, content: JSON.stringify({ metrics: request.feedback?.metrics, facts: result.facts, decision: request.feedback?.decision }) });
    if (valid) state.cycle++;
  }
  if (request.feedback) {
    const candidate = String(request.feedback.candidate ?? "unknown");
    const diagnostic = typeof request.feedback.validation_diagnostic === "string"
      ? request.feedback.validation_diagnostic : "";
    const receipt = JSON.stringify({ candidate, valid: request.feedback.valid,
      score: request.feedback.score, metrics: request.feedback.metrics, diagnostic: diagnostic || undefined, facts: result.facts });
    episodeStore.append({ sequence: result.pass, inputSequence: result.pass * 2 - 1,
      receiptSequence: result.pass * 2, input: candidate, receipt,
      outcome: valid ? "valid" : "invalid", important: !valid });
    if (!valid) factLedger.record({ scope: "frontier", kind: "failure",
      key: `pass-${result.pass}`, step: result.pass,
      text: `${candidate}: ${diagnostic || "invalid candidate; no diagnostic provided"}` });
  }
  state.evaluatedPass = result.pass;
}
writeFileSync(statePath, JSON.stringify(state));
if (request.op === "settle") {
  let domainPolicy: Record<string, unknown> | undefined;
  if (state.domainTrial && request.feedback && request.pass_result && state.trialSettledPass !== request.pass_result.pass
      && request.pass_result.pass > (state.domainTrial.startedPass ?? 0)) {
    const trial = advanceDomainTrial(state.domainTrial, { valid: request.feedback.valid === true,
      progress: typeof request.feedback.relative_score === "number" ? request.feedback.relative_score
        : typeof request.feedback.score === "number" ? request.feedback.score : undefined,
      failures: request.feedback.valid === false ? 1 : 0, contradictions: 0, costCalls: 0 });
    state.trialSettledPass = request.pass_result.pass;
    state.domainTrial = trial.verdict ? undefined : trial.trial;
    if (trial.verdict === "rolled_back") {
      const { source, parentVersion } = trial.trial;
      components.updateLineageVerdict(source.kind, source.name, source.version, "rolled_back", { level: 1, step: request.pass_result.pass });
      if (parentVersion != null) components.reflect("restore", source.kind, source.name, undefined, "", parentVersion);
      else components.reflect("retire", source.kind, source.name);
      delete state.activeUse;
      appendFileSync(tracePath, JSON.stringify({ kind: "orchestration_trial", verdict: "rolled_back", source }) + "\n");
    } else if (trial.verdict) appendFileSync(tracePath, JSON.stringify({ kind: "orchestration_trial", verdict: trial.verdict, source: trial.trial.source }) + "\n");
  }
  const activeOrchestration = l5Enabled ? components.list("orchestration").find(admitted) : undefined;
  if (activeOrchestration && isExecutablePolicy(activeOrchestration.body) && request.feedback && request.pass_result) {
    try {
      if (state.policyEvaluation?.pass === request.pass_result.pass && state.policyEvaluation.hash === activeOrchestration.hash) {
        domainPolicy = state.policyEvaluation.result;
      } else {
      const effective = await evaluateFrontierPolicy(activeOrchestration.body,
        { kind: "orchestration", name: activeOrchestration.name, version: activeOrchestration.version, hash: activeOrchestration.hash });
      const controls = effective.controls ?? {};
      state.activeUse = { source: { kind: "orchestration", name: activeOrchestration.name,
        version: activeOrchestration.version, hash: activeOrchestration.hash },
        stage: effective.stage, pipeline: effective.pipeline, evolution: effective.evolution, controls, allowConsult: controls.allowConsult === true,
        refs: [...effective.use.memory, ...effective.use.skill, ...effective.use.prompt,
          ...effective.use.tools.componentAllow, ...effective.use.subagent.offer] };
      domainPolicy = { evolution: effective.evolution, controls, stage: effective.stage, pipeline: effective.pipeline, source: activeOrchestration.name, version: activeOrchestration.version, ref: state.activeUse.source, resolved: state.activeUse.refs };
      state.policyEvaluation = { pass: request.pass_result.pass, hash: activeOrchestration.hash, result: domainPolicy };
      components.recordInvocation("orchestration", activeOrchestration.name, 0, request.pass_result.pass, { ok: true });
      appendFileSync(tracePath, JSON.stringify({ kind: "orchestration.policy", unit: request.pass_result.pass,
        policy: state.activeUse.source, stage: effective.stage, pipeline: effective.pipeline,
        inputs: boundedOutputs(request.prior_outputs ?? {}), nextAction: "propose" }) + "\n");
      }
    } catch (error) {
      appendFileSync(tracePath, JSON.stringify({ kind: "orchestration_error", error: String(error) }) + "\n");
      delete state.activeUse;
      domainPolicy = { evolution: null, controls: {} };
      state.policyEvaluation = { pass: request.pass_result.pass, hash: activeOrchestration.hash, result: domainPolicy };
    }
  } else delete state.activeUse;
  writeFileSync(statePath, JSON.stringify(state));
  process.stdout.write(JSON.stringify({ settlement, domain_policy: domainPolicy, model_calls: 0 }));
  process.exit(0);
}


const carrierLayers = {
  tool: ["L1"], memory: ["L2"], prompt: ["L3", "L4"], skill: ["L3", "L4"],
  subagent: ["L4"], orchestration: ["L5"],
} as const satisfies Record<Kind, readonly NonNullable<Component["layer"]>[]>;
const kinds = Object.keys(carrierLayers) as Kind[];
const permittedLayers = (kind: Kind) => enabled(kind)
  ? (carrierLayers[kind] as readonly string[]).filter(layer => allowedLayers.includes(layer)) : [];
const carrierPurpose: Record<Kind, string> = {
  tool: "replaces repeated deterministic work with Python; test_tool checks it, run_tool uses it.",
  memory: "retains evidence and excluded hypotheses in later candidates' live context.",
  skill: "saves a reusable procedure; read_component retrieves it and run_skill applies it.",
  subagent: "provides an independent analysis role; consult returns its same-model assessment to the parent.",
  prompt: "keeps reusable guidance or templates in later system context through live injection.",
  orchestration: "selects authored components and arranges checks, consultation, stages and review cadence.",
};
const carrierPurposes = kinds.filter(kind => permittedLayers(kind).length)
  .map(kind => `${kind} ${carrierPurpose[kind]}`).join("\n");
const changeSchema = `Changes: add/revise {op,kind,name,body,summary?,layer?}; retire {op,kind,name}; restore {op,kind,name,version}. Names match [a-z][a-z0-9_]{0,40}; skill needs a one-line summary. Allowed layers (first is default): ${kinds.flatMap(kind => {
  const layers = permittedLayers(kind);
  return layers.length ? [`${kind}=${layers.join("/")}`] : [];
}).join(", ") || "none"}.`;
const strategyReview = request.feedback?.valid === false
  ? "The last candidate was invalid. Use the evaluator diagnostic to separate a correctness repair from a search-strategy change; do not treat its score as evidence of progress."
  : request.feedback?.improved === false
  ? "The last valid candidate did not improve the comparable score. State competing explanations and choose a next experiment whose possible outcomes distinguish them before rewriting strategy prose."
  : "Check which observed result supports the next candidate choice; preserve uncertainty when timing or other changes confound the comparison.";
const carrierGuide = ([
  { kind: "prompt", layer: "L3", use: "Put guidance that applies across turns in system context. The body is text that joins later model instructions.",
    name: "describe_expected_evidence", body: "Frame each candidate around the evidence its result would provide.", summary: "Frame candidate proposals" },
  { kind: "memory", layer: "L2", use: "Carry observations, hypotheses, or decisions into later attempts. The body appears in the active harness context and can be read by name.",
    name: "score_fields", body: "The evaluator reports validity and score separately.", summary: "Record score fields" },
  { kind: "skill", layer: "L3", use: "Package a procedure or a local strategy for a focused part of the task. The body can describe steps and how to choose among them. The candidate turn can apply it to an input via run_skill.",
    name: "compare_trials", body: "Compare valid trials under comparable conditions. When the results reflect several changes at once, propose a follow-up that varies one factor.", summary: "Compare trials and choose a follow-up" },
  { kind: "tool", layer: "L1", use: "Run a deterministic operation from a candidate turn via run_tool. The body is a Python function from a JSON object to a JSON value.",
    name: "sample_count", body: 'def sample_count(args):\n    return len(args["samples"])', summary: "Count samples" },
  { kind: "subagent", layer: "L4", use: "Delegate part of the strategy when a focused question benefits from a separate context, such as independent hypothesis review. The body describes the role and analysis approach. During review, consult passes the task, question, and evaluation history to a separate call to the same model.",
    name: "reviewer", body: "Develop competing explanations from the evaluation history and propose an experiment with a different predicted outcome for each.", summary: "Independently compare hypotheses" },
  { kind: "orchestration", layer: "L5", use: "A JSON LoopSpec describes the plan. For executable scheduling and search controls, publish a // loop-policy-ts-v1 source with initialState() and reduce(event, state, view) returning {state, policy}. Policy requires use and flow:{onSettle:'inherit'}. Read view.components and select component names for the current phase with use.memory/prompt/skill, use.tools.componentAllow, and use.subagent.offer. Omitted selections inherit eligible components; explicit [] disables that selection. L1 checkers require tools.componentAllow and pipeline.precheck:{tools:[name],maxRepairs:1}; controls.precheckTools is the legacy zero-repair path; do not combine them. stage:{name,directive} sets the next unit instruction. pipeline.beforeUnit accepts up to two selected tool/skill items; automatic skills require exactly one tool:name binding and the selected tool. pipeline.consult:{name,question} requests one budgeted same-model call before the parent, and requires controls.allowConsult:true. Read view.outputs for previous exact-version receipts; L4 consult requires an offered role and controls.allowConsult (plus host budget/permission). Memory/prompt enter context, skill/tool/role selection makes them available for explicit use; selection is not invocation. Keep dependent tools selected with their skills. Use public feedback/state to revise the working set and review cadence; no new component is required. evolution sets everyNUnits/onEvents/maxRounds, controls sets parentSelection, editMode, precheckTools, allowConsult. view.budget.callsLeft and view.domainFacts provide public facts.",
    name: "current", body: JSON.stringify({ goal: "Identify a bottleneck, verify it with a focused comparison, then refine the strongest candidate. Reframe when the evidence points elsewhere.",
      phases: ["EXPLORE", "VERIFY", "EXPLOIT", "REFRAME"], mode: "EXPLORE" }), summary: "Plan exploration, verification, and refinement" },
] as const).flatMap(({ kind, use, name, body, summary }) => {
  const [layer] = permittedLayers(kind);
  if (!layer) return [];
  return [`${kind}: ${use}\n${JSON.stringify({ changes: [{ op: "add", kind, name, body, summary, layer }] })}`];
}).join("\n\n");
const sourceExample = Object.keys(request.context_sources ?? {})[0] ?? "guide/components";
const actionExamples = [
  `Read public context: ${JSON.stringify({ action: { op: "read_context", name: sourceExample, offset: 0 } })}. Omit name to list sources.`,
  'Read a component using the exact kind/name/version shown in Active harness: {"action":{"op":"read_component","kind":"memory","name":"<shown name>","version":1}}; version is optional.',
  ...(request.op === "propose" && !request.repair_diagnostic && prime.p1
    ? ['Run a tool for a calculation: {"action":{"op":"run_tool","name":"sample_count","args":{"samples":[10,20]}}}.'] : []),
  ...(request.op === "propose" && !request.repair_diagnostic && prime.p2
    ? ['Apply a skill to a concrete decision: {"action":{"op":"run_skill","name":"compare_trials","input":"Two valid trials scored 10 and 12. The second changed X and Y. What follow-up would separate their effects?"}}.'] : []),
  ...(request.op === "evolve" && prime.p1
    ? [`Try a tool without publishing: ${JSON.stringify({ action: { op: "test_tool", name: "sample_count",
      body: 'def sample_count(args):\n    return len(args["samples"])', args: { samples: [1, 2] } } })}.
Use the same one-object function contract; top-level calculation imports and literal constants are supported.`] : []),
  ...(request.op === "evolve" && l5Enabled && request.pass_result
    ? ['Preview executable orchestration against the current settled unit: {"action":{"op":"test_policy","body":"// loop-policy-ts-v1..."}}.'] : []),
  ...(request.op === "evolve" && prime.p4
    ? ['Consult an active subagent for an independent assessment: {"action":{"op":"consult","name":"reviewer","question":"Which experiment would distinguish the hypotheses?"}}.'] : []),
].join("\n");
const actionGuide = !request.repair_diagnostic && actionExamples ? `\n\nComponent actions (one JSON object per reply):\n${actionExamples}` : "";
const policyExample = `Executable L5 example (optional; use checker/role names you authored; publish after test_policy):
// loop-policy-ts-v1
import type {LoopEvent,LoopView,PolicyResult} from "@harness/orchestration";
export function initialState(){return null;}
export function reduce(_event:LoopEvent,state:null,view:LoopView):PolicyResult {
  const checker = view.components.find(c=>c.kind==="tool" && c.name==="checker");
  const role = view.components.find(c=>c.kind==="subagent");
  const failed = view.lastPass?.failures !== undefined && view.lastPass.failures > 0;
  return {state,policy:{use:{},flow:{onSettle:"inherit"},
    stage:{name:failed?"VERIFY":"EXPLORE",directive:"Use the latest public feedback and pipeline receipts to choose one next experiment."},
    pipeline:{...(checker?{precheck:{tools:[checker.name],maxRepairs:1}}:{}),
      ...(failed && role && (view.budget.callsLeft ?? Infinity)>2?{consult:{name:role.name,question:"Which evidence distinguishes the open explanations?"}}:{})},
    evolution:{everyNUnits:1,maxRounds:1},controls:{allowConsult:true}}};
}
view.domainFacts includes raw score/bestScore, improved, bounded public metrics, candidateCount and lastFailureKind. view.outputs holds actual previous-unit receipts (ref, status, summary, receiptId), including firstCheck after a repair. Inspect those receipts to revise the next working set or disable unhelpful hooks. A selected component is only invoked when its hook or explicit action executes. No pipeline hook is required.`;
const candidateFormat = request.edit_mode === "patch"
  ? 'Candidate JSON: {"edits":[{"find":"exact unique source text","replace":"replacement text"}]} for ordered edits. An optional "decision" string carries the hypothesis.'
  : 'Candidate JSON: {"edits":[{"find":"exact unique source text","replace":"replacement text"}]} for ordered edits, or {"code":"complete replacement program"} for a full submission. An optional "decision" string can carry the hypothesis, expected result, and unresolved questions into later attempts.';
const wallRemainingMs = request.max_wall_ms == null ? null : Math.max(0, request.max_wall_ms - (Date.now() - runtimeStarted));
const decisionFacts = [
  `scored_unit_index=${state.pass ?? 0}`,
  ...(request.candidate_budget ? [`evaluated_candidates=${request.candidate_budget.evaluated}/${request.candidate_budget.target}`] : []),
  ...(l5Enabled ? [`phase=${graph.phase}`] : []),
  `no_progress_streak=${state.noProgress ?? 0}`,
  `remaining_model_calls=${request.remaining_model_calls ?? "unmetered"}`,
  `remaining_wall_seconds=${wallRemainingMs == null ? "unmetered" : Math.floor(wallRemainingMs / 1000)}`,
].join("; ");
const minimalPolicy = l5Enabled ? `
Optional L5 using your authored checker/role (ABI and full example at guide/orchestration):
\x60\x60\x60ts
// loop-policy-ts-v1
import type {LoopEvent,LoopView,PolicyResult} from "@harness/orchestration";
export function initialState(){return null;}
export function reduce(e:LoopEvent,s:null,v:LoopView):PolicyResult {
 const t=v.components.find(c=>c.kind==="tool"&&c.name==="checker");
 const r=v.components.find(c=>c.kind==="subagent");
 return {state:s,policy:{flow:{onSettle:"inherit"},use:{tools:{componentAllow:t?[t.name]:[]},subagent:{offer:r?[r.name]:[]}},
 stage:{name:"VERIFY",directive:"Compare the public evidence before choosing the next edit."},
 pipeline:{...(t?{precheck:{tools:[t.name],maxRepairs:1}}:{}),...(r&&(v.budget.callsLeft??Infinity)>1?{consult:{name:r.name,question:"Which evidence distinguishes the hypotheses?"}}:{})},
 controls:{allowConsult:true},evolution:{everyNUnits:2,maxRounds:1}}};
}
\x60\x60\x60
Checker contract accepts {code}, returns {ok,error}. Omitted use selections inherit; [] deselects. beforeUnit skills require one selected tool:name binding. Host permissions and budgets apply.` : "";
const system = request.op === "propose"
  ? `You are optimizing a candidate program that implements the task interface.\n${candidateFormat}${actionGuide}`
  : `Goal:
Maintain reusable harness components. Put next-candidate edits or parameter suggestions in decision, which reaches the next propose. Component bodies hold reusable knowledge, calculations, procedures, guidance or controls; code and templates are welcome. Keep deliberation brief.
Review inputs:
The fixed task header, compact History, latest details, ${l5Enabled ? "Current LoopSpec and " : ""}active components are public evidence. Read omitted context by its ref.
Output:
{"changes":[]} ends this review. ${changeSchema} Group related changes; optional "decision" preserves a short hypothesis. "continue":true requests one follow-up only after new test or dependency-repair evidence, if the host allows it. One JSON reply per turn.
${actionGuide}
${carrierPurposes}
Read full examples at guide/components. Context also accepts history/N and review/id.
${minimalPolicy}
Evolution path:
Use the observed opportunity and Decision facts in the review input; a component is optional. Choose the smallest reusable change and its next call point.
Effect review:
Compare valid results (paired relative scores when available), total effort, receipts and whether the expected action changed. Exposure alone is not use; keep uncertain conclusions open.`;
const activeUse = orchestration && state.activeUse?.source.hash === orchestration.hash
  && state.activeUse.source.version === orchestration.version ? state.activeUse.refs : undefined;
const selected = request.op === "propose" && activeUse
  ? visible.filter(item => item.kind === "orchestration" || activeUse.some(ref => ref.kind === item.kind
    && ref.name === item.name && ref.version === item.version && ref.hash === item.hash)) : visible;
const exactRef = ({ kind, name, version, hash }: ExactRef): ExactRef => ({ kind, name, version, hash });
const componentUsage = live.filter(item => enabled(item.kind)).map(item => ({
  ref: exactRef(item), shown: selected.includes(item), selected: selected.includes(item), reads: 0,
  uses: [] as string[], failures: [] as string[], changed_action: "unknown",
}));
function recordUse(ref: ExactRef, use?: string, failure?: string, read = false) {
  const entry = componentUsage.find(item => item.ref.kind === ref.kind && item.ref.name === ref.name
    && item.ref.version === ref.version && item.ref.hash === ref.hash);
  if (entry) {
    if (read) entry.reads++;
    if (use && !entry.uses.includes(use)) entry.uses.push(use);
    if (failure && !entry.failures.includes(failure.slice(0, 160))) entry.failures.push(failure.slice(0, 160));
  }
  const id = `${ref.kind}/${ref.name}@v${ref.version}`;
  if (use && !used.includes(id)) used.push(id);
}
const method = l5Enabled && loop.method ? selected.find(item => item.kind === "skill" && item.name === loop.method && admitSkill(item).admissible) : undefined;
const componentText = selected.map(item => `[${item.layer ?? item.kind} ${item.kind}/${item.name} v${item.version}] ${item.body}`).join("\n\n");
const settledContext = request.history ? "" : episodeStore.render(900, "history.jsonl");
const details = request.history_format === "compact-v1" ? {
  decision: request.feedback?.decision, diagnostic: request.feedback?.validation_diagnostic,
  failure_kind: request.feedback?.failure_kind,
  artifacts: JSON.stringify(request.feedback?.artifacts ?? {}).length <= 3000 ? request.feedback?.artifacts : { ref: "feedback" },
  shown: (request.feedback?.components_shown as unknown[] | undefined)?.length ? request.feedback?.components_shown : undefined,
  used: (request.feedback?.components_used as unknown[] | undefined)?.length ? request.feedback?.components_used : undefined,
  receipts: (request.feedback?.action_receipts as unknown[] | undefined)?.length
    ? { ref: "feedback", count: (request.feedback!.action_receipts as unknown[]).length } : undefined,
} : request.feedback;
const useFeedback = request.component_feedback && Object.keys(request.component_feedback).length
  ? `\n\nCandidate component feedback (causal effect unknown; history/N has full receipts):\n${JSON.stringify(request.component_feedback)}` : "";
const { max_iterations: _legacyLoopIterations, ...policySettings } = loop;
const user = request.op === "propose"
  ? `Current best program:\n${request.code}${request.repair_diagnostic ? `\n\nRepair this draft using the selected checker diagnostic; return only the necessary edits: ${request.repair_diagnostic}` : ""}\n\nEvaluated history:\n${request.history || settledContext}\n\nActive harness:\n${componentText}${state.lastReview?.decision ? `\n\nLast review decision: ${state.lastReview.decision}` : ""}${l5Enabled ? `\n\nCurrent phase: ${activeUse && state.activeUse?.stage ? `${state.activeUse.stage.name}: ${state.activeUse.stage.directive}` : graph.phase}; bound method: ${method?.body ?? "none"}.` : ""}`
  : `Latest authoritative evaluator details:\n${JSON.stringify(details)}${useFeedback}\n\nDecision facts: ${decisionFacts}\nCandidate evaluations follow evaluated_candidates/target; scored_unit_index includes baseline and rejected units. Review turns are shown separately in Remaining turns.${l5Enabled ? `\n\nPass settlement:\n${JSON.stringify({ decision: (settlement as any)?.decision })}` : ""}\n\nStrategy review:\n${strategyReview}\n\nHistory:\n${request.history || "history.jsonl retained; read_context retrieves public history/N"}${l5Enabled ? `\n\nPipeline receipts:\n${JSON.stringify(boundedOutputs(request.prior_outputs ?? {}))}` : ""}\n\nActive harness:\n${componentText}${l5Enabled ? `\n\nCurrent LoopSpec settings (candidate limits are owned by the driver):\n${JSON.stringify(policySettings)}` : ""}${state.lastReview ? `\n\nPrevious review outcome: ${JSON.stringify(state.lastReview)}` : ""}${state.recovery ? `\n\nPrevious review failure: ${state.recovery}` : ""}\n\nCurrent public candidate (reference for reusable improvements):\n${request.code ?? "not supplied"}`;
const contextSources: Record<string, string> = { ...request.context_sources, "guide/components": `${changeSchema}\n\n${carrierGuide}`,
  ...(l5Enabled ? { "guide/orchestration": `${readFileSync(new URL("../../packages/cognitive-harness/src/layered_orchestration_abi.d.ts", import.meta.url), "utf8")}\n${policyExample}` } : {}),
  feedback: JSON.stringify(request.feedback ?? {}),
  ledger: JSON.stringify(factLedger.list({ scope: "frontier" })),
  episodes: JSON.stringify(episodeStore.list()),
};

const apiBase = request.api_base.replace(/\/+$/, "");
const promptComponents = prime.p4 ? selected.filter(item => item.kind === "prompt") : [];
const owner = request.op;
const transcript = histories[owner];
const projection = projectFrontierHistory(transcript, state.projections[owner], request.reasoning_projection === true);
state.projections[owner] = projection.state;
projectedChars = projection.metrics.removedChars;
if (projection.metrics.warning) process.stderr.write(`${projection.metrics.warning}\n`);
const cycleId = owner === "propose" ? `candidate-${state.cycle}` : `evolution-${state.evolutionCycle}`;
const systemMessage = { role: "system", content: request.op === "evolve" ? system
  : `${system}\n${promptComponents.map(item => item.body).join("\n")}\n${method?.body ?? ""}\nCarry key hypotheses, excluded alternatives, and the next expected result in a brief decision.` };
const priorMessages = projection.messages.map(({ action_id, ...message }) => message);
const prefix = [systemMessage, { role: "user", content: `Task:\n${request.task}` }];
const messages: FrontierMessage[] = [...prefix, ...priorMessages, { role: "user", content: user }];
const historyStart = messages.length - 1;
let savedMessages = historyStart + 1;
function checkpointHistory() {
  transcript.push(...messages.slice(savedMessages).map(message => ({ ...message, cycle_id: cycleId })));
  savedMessages = messages.length;
  writeFileSync(statePath, JSON.stringify(state));
}
let recoverySubmission = false;
async function callModel(input: typeof messages, scope: string = owner) {
  checkpointHistory();
  let response: { status: number; text: string };
  const retryCount = scope === "pipeline.consult" ? 0 : Math.max(0, request.retries ?? 0);
  const reserveCalls = scope === owner ? 0 : request.op === "evolve" && (request.max_turns ?? 6) > 2 && callLimit >= 3 ? 2 : 1;
  const canRequest = () => modelCalls < callLimit - reserveCalls && wallLeft() > 0;
  const started = Date.now();
  // The byte estimate is a starting point. Successful usage and context errors
  // calibrate it for this provider across the cold-started operations.
  const contextLimit = request.context_window_tokens;
  const reserve = contextLimit == null ? 0 : Math.max(1024, Math.ceil(contextLimit / 100));
  const tokensPerByte = Math.max(1 / 3, state.contextTokensPerByte ?? 0);
  const desiredOutput = Math.min(request.max_tokens, Math.max(2048, Math.floor(request.max_tokens * 0.75)));
  let providerInput = input;
  let omittedExchanges = 0;
  let compactedSources = 0;
  if (contextLimit != null && input === messages) {
    const older = input.slice(prefix.length, historyStart);
    const current = input.slice(historyStart);
    const fits = () => {
      const view = [...prefix, ...older, ...current];
      return Math.ceil(Buffer.byteLength(JSON.stringify(view), "utf8") * tokensPerByte)
        + 8 * view.length + desiredOutput + reserve <= contextLimit;
    };
    if (!fits()) for (let index = 0; index < older.length; index++) {
      const saved = transcript[index];
      if (saved?.role === "assistant" && saved.settled_content !== undefined
          && ![saved.signature, saved.encrypted_content, saved.redacted].some(Boolean)
          && older[index].content !== saved.settled_content) {
        older[index] = { ...older[index], content: saved.settled_content };
        compactedSources++;
      }
    }
    while (older.length && !fits()) {
      const boundary = older.findIndex(message => message.role === "user" && message.content.startsWith("Settlement receipt:"));
      older.splice(0, boundary < 0 ? older.length : boundary + 1);
      omittedExchanges++;
    }
    if (compactedSources || omittedExchanges) providerInput = [...prefix, ...(omittedExchanges ? [{ role: "user",
      content: `${omittedExchanges} earlier scored exchanges omitted to fit context; the latest scored facts remain in Evaluated history.` }] : []),
      ...older, ...current];
  }
  const inputBytes = Buffer.byteLength(JSON.stringify(providerInput), "utf8");
  const inputEstimate = Math.ceil(inputBytes * tokensPerByte) + 8 * providerInput.length;
  let outputLimit = contextLimit == null ? request.max_tokens : Math.min(request.max_tokens,
    Math.max(0, contextLimit - inputEstimate - reserve));
  const minOutput = Math.min(256, request.max_tokens);
  if (outputLimit < minOutput)
    throw Error(`model input exceeds configured context window: estimated_input_tokens=${inputEstimate}, context_window_tokens=${contextLimit}`);
  let contextRetried = false;
  for (let attempt = 0; ; attempt++) {
    if (modelCalls >= callLimit - reserveCalls) throw Error("model call budget exhausted");
    if (wallLeft() <= 0) throw Error("wall time budget exhausted");
    modelCalls++;
    appendFileSync(tracePath, JSON.stringify({ kind: "request", request_id: requestId, call: modelCalls,
      scope, op: request.op, cycle: cycleId, time: new Date().toISOString(), model: request.model,
      messages: providerInput, max_tokens: outputLimit, estimated_input_tokens: inputEstimate,
      omitted_exchanges: omittedExchanges, compacted_sources: compactedSources,
      projection: projection.metrics }) + "\n");
    writeFileSync(attemptPath, JSON.stringify({ model_calls: modelCalls, usage }));
    const started = Date.now();
    const reasoningEffort = recoverySubmission && scope === owner ? "low" : request.reasoning_effort;
    if (request.op === "propose" && scope === owner) {
      for (const item of selected.filter(item => item.kind === "memory" || item.kind === "prompt"))
        recordUse(item, "live_injection");
      if (method) recordUse(method, "live_injection");
      for (const output of Object.values(boundedOutputs(pipelineOutputs))) {
        const receipt = output as { ref: ExactRef; toolRef?: ExactRef; status: string; summary: string };
        if (receipt.status === "ok") {
          recordUse(receipt.ref, receipt.ref.kind === "subagent" ? "consult_parent_received" : receipt.ref.kind === "skill" ? "read" : "bound_invocation");
          if (receipt.toolRef) recordUse(receipt.toolRef, "bound_invocation");
        } else if (receipt.status === "error") recordUse(receipt.toolRef ?? receipt.ref, undefined, receipt.summary);
      }
    }
    try {
      const url = new URL(`${apiBase}/chat/completions`);
      const transport = url.protocol === "https:" ? https : url.protocol === "http:" ? http : undefined;
      if (!transport) throw new Error(`unsupported model API protocol: ${url.protocol}`);
      const timeoutMs = Math.min(request.timeout_ms ?? Infinity, wallLeft());
      const body = JSON.stringify({ model: request.model, messages: providerInput, max_tokens: outputLimit,
          temperature: request.temperature ?? 0.7,
          ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
          ...(request.json_response ? { response_format: { type: "json_object" } } : {}) });
      response = await new Promise((resolve, reject) => {
        const req = transport.request(url, { method: "POST", headers: {
          "Content-Type": "application/json", Authorization: `Bearer ${process.env.COGNITIVE_MODEL_API_KEY ?? ""}`,
          "Content-Length": Buffer.byteLength(body),
        } }, res => {
          const chunks: Buffer[] = [];
          res.on("data", chunk => chunks.push(Buffer.from(chunk)));
          res.on("error", error => { clearTimeout(timer); reject(error); });
          res.on("end", () => {
            clearTimeout(timer);
            resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8") });
          });
        });
        const timer = Number.isFinite(timeoutMs) ? setTimeout(() => {
          const error = new Error(`model request timed out after ${timeoutMs}ms`);
          error.name = "TimeoutError";
          req.destroy(error);
        }, timeoutMs) : undefined;
        req.on("error", error => {
          clearTimeout(timer);
          reject(error);
        });
        req.end(body);
      });
      appendFileSync(tracePath, JSON.stringify({ kind: "response", request_id: requestId, call: modelCalls,
        scope, status: response.status, elapsed_ms: Date.now() - started, body: response.text }) + "\n");
      if (response.status === 400 && contextLimit != null && /context.{0,30}(length|window)/i.test(response.text)) {
        const promptTokens = Number(response.text.match(/(\d{3,})\s+tokens?\s+in\s+(?:the\s+)?(?:messages|prompt|input)/i)?.[1]);
        if (Number.isFinite(promptTokens) && promptTokens > 0) {
          state.contextTokensPerByte = Math.max(state.contextTokensPerByte ?? 0, promptTokens / inputBytes * 1.01);
          writeFileSync(statePath, JSON.stringify(state));
          const nextLimit = Math.min(request.max_tokens, Math.max(0, contextLimit - promptTokens - reserve));
          if (!contextRetried && nextLimit >= minOutput && nextLimit < outputLimit
              && canRequest()) {
            outputLimit = nextLimit;
            contextRetried = true;
            continue;
          }
        }
      }
      if ((response.status === 429 || response.status >= 500) && attempt < retryCount
          && canRequest()) {
        await new Promise(resolve => setTimeout(resolve, Math.min(wallLeft(), Math.max(0, request.retry_delay_ms ?? 5000))));
        continue;
      }
      break;
    } catch (error) {
      const cause = error instanceof Error ? (error as Error & { cause?: unknown }).cause : undefined;
      const code = error && typeof error === "object" && "code" in error && typeof error.code === "string"
        ? error.code : cause && typeof cause === "object" && "code" in cause && typeof cause.code === "string"
        ? cause.code : "unknown";
      const retryable = ["UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT"].includes(code)
        || error instanceof Error && error.name === "TimeoutError";
      appendFileSync(tracePath, JSON.stringify({ kind: "request_error", request_id: requestId, call: modelCalls,
        scope, elapsed_ms: Date.now() - started, name: error instanceof Error ? error.name : "unknown", code }) + "\n");
      if (retryable && attempt < retryCount && canRequest()) {
        await new Promise(resolve => setTimeout(resolve, Math.min(wallLeft(), Math.max(0, request.retry_delay_ms ?? 5000))));
        continue;
      }
      throw Error(`model ${request.op} request failed after ${Date.now() - started}ms (${error instanceof Error ? error.name : "unknown"}, cause_code=${code}); input_chars=${JSON.stringify(input).length}`);
    }
  }
  if (response.status < 200 || response.status >= 300) throw Error(`model HTTP ${response.status}: ${response.text.slice(0, 500)}`);
  const reply = JSON.parse(response.text) as { choices?: Array<{ finish_reason?: string; message?: Partial<FrontierMessage> }>; usage?: unknown };
  usage.push(reply.usage);
  const promptTokens = (reply.usage as { prompt_tokens?: unknown } | undefined)?.prompt_tokens;
  if (typeof promptTokens === "number" && Number.isFinite(promptTokens) && promptTokens > 0 && inputBytes > 0)
    state.contextTokensPerByte = Math.max(state.contextTokensPerByte ?? 0, promptTokens / inputBytes * 1.01);
  writeFileSync(attemptPath, JSON.stringify({ model_calls: modelCalls, usage }));
  if (!reply.choices?.[0]?.message?.content && (reply.choices?.[0]?.finish_reason !== "length" || input !== messages)) {
    const choice = reply.choices?.[0];
    throw Error(`model ${request.op} returned no content (finish_reason=${choice?.finish_reason ?? "unknown"}, reasoning_chars=${choice?.message?.reasoning_content?.length ?? 0}, input_chars=${JSON.stringify(input).length}, elapsed_ms=${Date.now() - started})`);
  }
  return { ...reply.choices[0].message, finish_reason: reply.choices[0].finish_reason };
}
let output: Record<string, unknown> = {};
const pipelineOutputs: LoopView["outputs"] = {};
if (request.op === "propose" && !request.repair_diagnostic && activeUse && state.activeUse?.pipeline) {
  const binding = state.activeUse;
  const unitId = request.unit_id ?? state.cycle;
  if (!state.unitHooks || state.unitHooks.unitId !== unitId || state.unitHooks.policyHash !== binding.source.hash)
    state.unitHooks = { unitId, policyHash: binding.source.hash, checks: {}, outputs: {} };
  const unit = state.unitHooks;
  const hooks = [...(binding.pipeline?.beforeUnit ?? []), ...(binding.pipeline?.consult ? [binding.pipeline.consult.ref] : [])];
  for (const ref of hooks) {
    const key = `${ref.kind}/${ref.name}`;
    const item = components.current(ref.kind, ref.name);
    const current = item && admitted(item) && item.version === ref.version && item.hash === ref.hash;
    if (!current) {
      pipelineOutputs[key] = { unitId, ref, status: "error", summary: "pipeline binding unavailable", receiptId: `${unitId}/${key}/${ref.hash}` };
      continue;
    }
    if (!unit.outputs[key]) {
      let status = "ok";
      let summary = "";
      let toolRef: ExactRef | undefined;
      if (ref.kind === "subagent") {
        if (!prime.p4 || request.allow_consult === false || binding.allowConsult !== true
          || modelCalls + 2 > callLimit) {
          status = "skipped";
          summary = "consult permission or budget unavailable; parent request reserved";
        } else {
          unit.outputs[key] = { unitId, ref, status: "uncertain", summary: "consult dispatch started; do not automatically replay", receiptId: `${unitId}/${key}/${ref.hash}` };
          writeFileSync(statePath, JSON.stringify(state));
          try {
            const answer = await callModel([{ role: "system", content: item.body }, { role: "user",
              content: `${request.task}\n${binding.pipeline?.consult?.question ?? ""}\nPublic parent:\n${request.code}\nSettled evidence:\n${request.history}\nPreparation:\n${JSON.stringify(boundedOutputs(unit.outputs))}` }], "pipeline.consult");
            summary = String(answer.content).slice(0, 512);
            consults++;
          } catch (error) { status = "error"; summary = String(error).slice(0, 512); }
        }
      } else {
        const name = ref.kind === "skill" ? [...item.body.matchAll(/\btool:([a-z][a-z0-9_]*)\b/g)][0]?.[1] : item.name;
        const tool = name && components.current("tool", name);
        const expected = binding.refs.find(value => value.kind === "tool" && value.name === name);
        if (!prime.p1 || !tool || !admitted(tool) || !expected || tool.hash !== expected.hash || tool.version !== expected.version) {
          status = "error"; summary = "preparation tool binding unavailable";
        } else {
          toolRef = expected;
          const result = executeTool(tool.body, tool.name, { code: request.code, history: request.history });
          status = result.error ? "error" : "ok";
          summary = result.error ?? JSON.stringify(result.value).slice(0, 512);
          if (ref.kind === "skill") components.recordInvocation("tool", tool.name, 0, unitId, { ok: !result.error });
        }
      }
      unit.outputs[key] = { unitId, ref, status, summary, receiptId: `${unitId}/${key}/${ref.hash}`, ...(toolRef && { toolRef }) };
      writeFileSync(statePath, JSON.stringify(state));
      appendFileSync(tracePath, JSON.stringify({ kind: "orchestration.hook", policy: binding.source, stage: binding.stage,
        unit: unitId, output: unit.outputs[key] }) + "\n");
      if (ref.kind === "skill") components.recordRead("skill", ref.name, 0, unitId);
      if (status === "ok" || status === "error") components.recordInvocation(ref.kind, ref.name, 0, unitId, { ok: status === "ok", witness: summary });
    }
    pipelineOutputs[key] = unit.outputs[key];
  }
  messages.push({ role: "user", content: `Pipeline receipts: ${JSON.stringify(boundedOutputs(pipelineOutputs))}` });
}
async function publishEvolution(changes: readonly unknown[]) {
  const applied: Array<ExactRef> = [];
  const componentRoot = join(request.root, "harness", "components");
  const staging = join(request.root, "harness", "components-staging");
  const backup = join(request.root, "harness", "components-backup");
  if (existsSync(staging) || existsSync(backup)) throw Error("unfinished component publication");
  const errors: string[] = [];
  const failed: number[] = [];
  const changed = new Map<string, number>();
  let stagedTrial: DomainTrial | undefined;
  let nextLoop: ReturnType<typeof effectiveLoopSpec> | undefined;
  try {
    cpSync(componentRoot, staging, { recursive: true });
    const staged = new LayeredComponents(staging, componentLimits);
    for (const [index, change] of changes.entries()) {
      let description = `change #${index + 1}`;
      try {
        if (!change || typeof change !== "object" || Array.isArray(change))
          throw Error("component change must be an object");
        const item = change as Record<string, unknown>;
        const kind = String(item.kind) as Kind;
        const name = typeof item.name === "string" ? item.name : "";
        description += ` (${kind.slice(0, 40)}/${name.slice(0, 80)})`;
        if (!Object.hasOwn(carrierLayers, kind)) throw Error(`invalid component kind; use ${kinds.join(", ")}`);
        const permitted = permittedLayers(kind);
        if (!permitted.length) throw Error(`evolution disabled for ${kind}; allowed kinds: ${kinds.filter(candidate => permittedLayers(candidate).length).join(", ") || "none"}`);
        const op = item.op;
        if (op !== "add" && op !== "revise" && op !== "retire" && op !== "restore")
          throw Error("invalid component operation");
        const authoring = op === "add" || op === "revise";
        const layer = item.layer ?? permitted[0];
        if (authoring && (typeof layer !== "string" || !permitted.includes(layer)))
          throw Error(`evolution layer disabled: ${layer}; allowed layers for ${kind}: ${permitted.join(", ")}`);
        if (!/^[a-z][a-z0-9_]{0,40}$/.test(name)) throw Error("component name must match [a-z][a-z0-9_]{0,40}");
        if (authoring && typeof item.body !== "string") throw Error("component body must be a string");
        if (item.summary !== undefined && typeof item.summary !== "string") throw Error("summary must be a string");
        if (op === "restore" && (typeof item.version !== "number" || !Number.isSafeInteger(item.version) || item.version < 1))
          throw Error("restore requires a positive integer version");
        const body = authoring ? item.body as string : undefined;
        if (op !== "restore" && item.version !== undefined) throw Error("version only applies to restore");
        const executable = kind === "orchestration" && body !== undefined && isExecutablePolicy(body);
        if (executable) await compilePolicy(body!, undefined, toolDeadline());
        if (kind === "orchestration" && body !== undefined && staged.isCandidateRejected(kind, name, body, 1,
          undefined, executable ? POLICY_FORMAT : undefined)) throw Error("orchestration candidate previously rolled back");
        const current = staged.current(kind, name);
        if (op === "restore" && (!current || (item.version as number) > current.version))
          throw Error(`restore version unavailable; latest version is ${current?.version ?? "none"}`);
        const parentVersion = kind === "orchestration" ? current?.version ?? null : null;
        const next = staged.reflect(op, kind, name, body, (item.summary as string | undefined) ?? "",
          op === "restore" ? item.version as number : undefined, undefined, authoring ? {
            layer: layer as NonNullable<Component["layer"]>,
            ...(executable ? { format: POLICY_FORMAT } : {}),
            scope: item.scope === "local" ? "level" : "game",
          } : undefined);
        changed.set(`${kind}/${next.name}`, index);
        applied.push(exactRef(next));
        if (kind === "orchestration" && !next.retired && authoring && isExecutablePolicy(next.body))
          stagedTrial = { source: { kind, name: next.name, version: next.version }, parentVersion,
            remaining: 2, startedPass: request.pass_result?.pass ?? 0,
            baseline: typeof request.feedback?.best_score === "number" ? request.feedback.best_score : undefined, deltas: [] };
      } catch (error) {
        failed.push(index);
        errors.push(`${description}: ${error instanceof Error ? error.message : String(error)}`.slice(0, 500));
      }
    }
    if (errors.length) return { ok: false as const, errors, failed };
    const dependencyError = (message: string, refs: string[]) => {
      const slots = refs.flatMap(ref => changed.has(ref) ? [changed.get(ref)!] : []);
      if (!slots.length) return;
      failed.push(...slots);
      errors.push(`changes ${slots.map(index => `#${index + 1}`).join(", ")}: ${message}`);
    };
    const stagedLive = staged.list().filter(item => admitted(item) && enabled(item.kind));
    const available = new Set(stagedLive.map(item => `${item.kind}/${item.name}`));
    for (const skill of stagedLive.filter(item => item.kind === "skill")) {
      for (const [, name] of skill.body.matchAll(/\btool:([a-z][a-z0-9_]*)\b/g)) {
        if (!available.has(`tool/${name}`)) dependencyError(`skill/${skill.name} needs tool/${name}`,
          [`skill/${skill.name}`, `tool/${name}`]);
      }
    }
    const orchestrationHeads = l5Enabled ? stagedLive.filter(item => item.kind === "orchestration") : [];
    const activeHead = orchestrationHeads[0];
    for (const current of orchestrationHeads) {
      const spec = !isExecutablePolicy(current.body) ? parseLoopSpec(current.body) : undefined;
      if (spec) {
        for (const [kind, name] of [["skill", spec.method], ["tool", spec.state_tool]] as const) {
          if (name && !available.has(`${kind}/${name}`)) dependencyError(`orchestration/${current.name} needs ${kind}/${name}`,
            [`orchestration/${current.name}`, `${kind}/${name}`]);
        }
      } else if (request.pass_result && request.feedback && changed.size) {
        try {
          const effective = await evaluateFrontierPolicy(current.body,
            { kind: "orchestration", name: current.name, version: current.version, hash: current.hash }, true, staged);
          const unavailable = effective.warnings.filter(value => value.startsWith("Unavailable "));
          if (unavailable.length) throw Error(unavailable.join(", "));
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          const related = [...changed.keys()].filter(ref => ref === `orchestration/${current.name}`
            || message.includes(ref) || message.includes(`reference ${ref.split("/")[1]}`));
          dependencyError(`${current.name}: ${message}`, related.length ? related : [...changed.keys()]);
        }
      }
    }
    if (errors.length) return { ok: false as const, errors, failed: [...new Set(failed)].sort((a, b) => a - b) };
    if (wallLeft() <= 0) throw Error("wall time budget exhausted before publication");
    nextLoop = effectiveLoopSpec(activeHead && !isExecutablePolicy(activeHead.body) ? parseLoopSpec(activeHead.body) : undefined);
  } finally {
    if (!nextLoop) rmSync(staging, { recursive: true, force: true });
  }
  renameSync(componentRoot, backup);
  try {
    renameSync(staging, componentRoot);
  } catch (error) {
    renameSync(backup, componentRoot);
    throw error;
  }
  rmSync(backup, { recursive: true, force: true });
  return { ok: true as const, applied, nextLoop, stagedTrial };
}

let publication: Awaited<ReturnType<typeof publishEvolution>> | undefined;
let pendingChanges: unknown[] | undefined;
let pendingDecision: string | undefined;
let repairSlots: number[] = [];
let submissionRepair = false;
let dependencyRepair = false;
let submitted = false;
const maxTurns = Math.max(1, Math.min(8, request.max_turns ?? (request.op === "evolve" ? 6 : 4)));
for (let turn = 0; turn < maxTurns; turn++) {
  const turnsLeft = Math.min(maxTurns - turn, callLimit - modelCalls);
  if (turnsLeft <= 0 || wallLeft() <= 0) break;
  const reservedTurns = maxTurns === 2 ? 1 : 2;
  const reservedCalls = request.op === "evolve" && maxTurns > 2 && callLimit >= 3 ? 2 : 1;
  const actionsLeft = submissionRepair || request.repair_diagnostic ? 0
    : Math.max(0, Math.min((request.op === "evolve" ? 4 : 6) - turn,
        maxTurns - turn - reservedTurns, callLimit - modelCalls - reservedCalls));
  const turnBudget = `Remaining turns: ${turnsLeft}; exploration actions: ${actionsLeft}; model calls: ${Number.isFinite(callLimit) ? callLimit - modelCalls : "unmetered"}. ${actionsLeft ? "You may submit now." : "Submit now; actions are closed."}`;
  if (messages.at(-1)?.role === "user") messages[messages.length - 1] = {
    ...messages[messages.length - 1], content: `${messages.at(-1)!.content}\n\n${turnBudget}`,
  };
  const reply = await callModel(messages);
  const content = reply.content ?? "";
  const { reasoning_content, reasoning, thinking, signature, encrypted_content, redacted } = reply;
  messages.push({ role: "assistant", content, reasoning_content, reasoning, thinking, signature, encrypted_content, redacted });
  checkpointHistory();
  output = {};
  let formatError = "";
  try {
    const jsonStart = content.indexOf("{");
    const jsonEnd = content.lastIndexOf("}");
    if (jsonStart < 0 || jsonEnd <= jsonStart) throw Error("model returned no JSON object");
    output = JSON.parse(content.slice(jsonStart, jsonEnd + 1)) as Record<string, unknown>;
    if (output.action && (!actionsLeft || reply.finish_reason === "length")) throw Error("exploration closed; submit without an action");
    if (request.repair_diagnostic && output.action) throw Error("repair requires edits, without an action");
    if (request.op === "propose" && !output.action) {
      if (Array.isArray(output.edits)) {
        if (!output.edits.length || typeof request.code !== "string") throw Error("candidate edits missing or empty");
        let code = request.code;
        for (const entry of output.edits) {
          const edit = entry as { find?: unknown; replace?: unknown };
          if (typeof edit.find !== "string" || !edit.find || typeof edit.replace !== "string") throw Error("candidate edit requires nonempty find and string replace");
          const position = code.indexOf(edit.find);
          if (position < 0 || code.indexOf(edit.find, position + edit.find.length) >= 0) throw Error("candidate edit find must match exactly once");
          code = code.slice(0, position) + edit.replace + code.slice(position + edit.find.length);
        }
        output.code = code;
      }
      if (request.edit_mode === "patch" && !Array.isArray(output.edits)) throw Error("patch mode requires edits");
      if (typeof output.code !== "string" || !output.code.trim()) throw Error("candidate code missing");
    }
    if (request.op === "evolve" && !output.action) {
      if (pendingChanges) {
        if (typeof output.decision !== "string" && pendingDecision !== undefined) output.decision = pendingDecision;
        if (!output.repairs || typeof output.repairs !== "object" || Array.isArray(output.repairs))
          throw Error("publication repair requires a repairs object keyed by failed change number");
        const repairs = output.repairs as Record<string, unknown>;
        if (Object.keys(repairs).length !== repairSlots.length || repairSlots.some(index => !Object.hasOwn(repairs, String(index + 1))))
          throw Error(`repair must address exactly changes ${repairSlots.map(index => index + 1).join(", ")}`);
        output.changes = pendingChanges.flatMap((change, index) => {
          const replacement = repairSlots.includes(index) ? repairs[index + 1] : change;
          return replacement === null ? [] : [replacement];
        });
      } else if (!Array.isArray(output.changes)) throw Error("evolution must return a changes array");
    }
  } catch (error) {
    formatError = error instanceof Error ? error.message : "invalid reply format";
  }
  const action = output.action as Record<string, unknown> | undefined;
  if (formatError) {
    if (action && !actionsLeft) {
      receipts.push({ action, receipt: { error: formatError } });
      break;
    }
    if (submissionRepair || turnsLeft < 2 || modelCalls >= callLimit || wallLeft() <= 0)
      throw Error(reply.finish_reason === "length" ? `truncated submission: ${formatError}; finish_reason=length, reasoning_chars=${reply.reasoning_content?.length ?? 0}` : formatError);
    submissionRepair = true;
    recoverySubmission = true;
    messages.push({ role: "user", content: request.op === "propose"
      ? `Candidate format feedback: ${formatError}. ${reply.finish_reason === "length" ? `finish_reason=length, reasoning_chars=${reply.reasoning_content?.length ?? 0}; return minimal edits JSON.` : ""}\n${candidateFormat}`
      : `Evolution format feedback: ${formatError}. Return one JSON object with a changes array. ${changeSchema}` });
    output = {};
    continue;
  }
  if (!action) {
    if (request.op === "evolve") {
      publication = await publishEvolution(output.changes as unknown[]);
      if (!publication.ok) {
        const error = publication.errors.join("\n");
        dependencyRepair = publication.errors.some(error => /\bneeds\b|binding|selected tool/.test(error));
        const retry = !submissionRepair && turnsLeft >= 2 && modelCalls < callLimit && wallLeft() > 0;
        appendFileSync(tracePath, JSON.stringify({ kind: "publication_rejected", request_id: requestId,
          cycle: cycleId, call: modelCalls, error, retry }) + "\n");
        if (!retry) throw Error(error);
        submissionRepair = true;
        pendingChanges = output.changes as unknown[];
        pendingDecision = typeof output.decision === "string" ? output.decision : undefined;
        repairSlots = publication.failed;
        recoverySubmission = true;
        messages.push({ role: "user", content: `Publication rejected; zero changes were published.\n${error}\nKeep validated changes. Return {"repairs":{"N": corrected change or null to withdraw}} for exactly failed change numbers ${repairSlots.map(index => index + 1).join(", ")}.` });
        continue;
      }
    }
    transcript[transcript.length - 1].settled_content = JSON.stringify(request.op === "propose"
      ? { submitted: "candidate", decision: output.decision }
      : { submitted: "component changes", changes: (output.changes as Array<Record<string, unknown>>).map(({ body, ...change }) => change) });
    checkpointHistory();
    submitted = true;
    break;
  }
  let receipt: Record<string, unknown>;
  if (action.op === "read_context") {
    const name = action.name;
    const offset = action.offset ?? 0;
    if (name === undefined) receipt = { sources: Object.keys(contextSources), history: "history/N", reviews: "review/id" };
    else if (typeof name !== "string" || !Number.isInteger(offset) || Number(offset) < 0) receipt = { error: "read_context needs a source name and nonnegative integer offset" };
    else {
      let text = Object.hasOwn(contextSources, name) ? contextSources[name] : undefined;
      if (!text && /^(history\/\d+|review\/[a-zA-Z0-9_-]+)$/.test(name)) {
        const path = join(request.root, "history.jsonl");
        const records = existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];
        const record = name.startsWith("history/") ? records.find(event => event.candidate && event.iteration === Number(name.slice(8)))
          : records.find(event => event.review_id === name.slice(7));
        if (record) text = JSON.stringify(name.startsWith("history/") ? {
          iteration: record.iteration, candidate: record.candidate, valid: record.valid, score: record.score,
          best_score: record.best_score, metrics: record.metrics, paired: record.paired,
          decision: record.decision, diagnostic: record.validation_diagnostic,
          receipts: record.action_receipts, shown: record.components_shown, used: record.components_used,
          component_usage: record.component_usage,
          ...(l5Enabled ? { pipeline_outputs: record.orchestration_outputs, orchestration: record.orchestration } : {}),
        } : { applied: record.applied, decision: record.decision, receipts: record.action_receipts });
      }
      receipt = text === undefined ? { error: "unknown public context source", sources: Object.keys(contextSources), history: "history/N", reviews: "review/id" } : {
        name, text: text.slice(Number(offset), Number(offset) + 6000),
        next_offset: text.length > Number(offset) + 6000 ? Number(offset) + 6000 : null,
      };
    }
  } else if (action.op === "test_tool" && request.op === "evolve" && prime.p1) {
    if (typeof action.body !== "string" || action.body.length > 10000 || typeof action.name !== "string"
      || !/^[a-z][a-z0-9_]{0,40}$/.test(action.name) || !action.args || typeof action.args !== "object" || Array.isArray(action.args))
      receipt = { error: "test_tool requires a name, Python body and JSON object args" };
    else receipt = executeTool(action.body, action.name, action.args);
  } else if (action.op === "test_policy" && request.op === "evolve" && l5Enabled) {
    try {
      const effective = await evaluateFrontierPolicy(String(action.body ?? ""),
        { kind: "orchestration", name: "preview", version: 0, hash: createHash("sha256").update(String(action.body ?? "")).digest("hex") }, true);
      receipt = { effective };
    } catch (error) { receipt = { error: String(error) }; }
  } else if (action.op === "read_component") {
    const kind = String(action.kind);
    if (!["memory", "skill", "prompt", "subagent", "tool", "orchestration"].includes(kind)) receipt = { error: "invalid component kind" };
    else if (!enabled(kind as Kind)) receipt = { error: "component layer disabled" };
    else {
      let item: Component | undefined;
      if (action.version !== undefined) {
        try { item = components.read(kind as Kind, String(action.name), action.version as number); }
        catch { /* The receipt below includes the active exact references. */ }
      } else item = components.current(kind as Kind, String(action.name));
      if (!item || action.version === undefined && !admitted(item)) receipt = { error: "component unavailable",
        available: components.list(kind as Kind).map(({ kind, name, version, retired }) => ({ kind, name, version, retired })) };
      else {
        components.recordRead(item.kind, item.name, 0, Number(state.pass ?? 0));
        recordUse(item, item.kind === "skill" ? "read" : undefined, undefined, true);
        receipt = { kind: item.kind, name: item.name, version: item.version, body: item.body };
      }
    }
  } else if (action.op === "consult" && request.op === "evolve" && prime.p4 && request.allow_consult !== false) {
    const item = components.current("subagent", String(action.name));
    if (!item || item.retired || item.status === "dormant" || item.status === "quarantined") receipt = { error: "subagent unavailable" };
    else if (activeUse && !activeUse.some(ref => ref.kind === "subagent" && ref.name === item.name && ref.version === item.version && ref.hash === item.hash)) receipt = { error: "subagent is not offered by the active policy" };
    else if (consults >= (request.max_consults_per_evolution ?? 1)) receipt = { error: "subagent consult limit reached for this evolution review" };
    else if (modelCalls + reservedCalls + 1 > callLimit) receipt = { error: "model call budget exhausted" };
    else {
      const answer = await callModel([{ role: "system", content: item.body }, { role: "user", content: `${request.task}\n${String(action.question).slice(0, 500)}\n${request.history}` }], "consult");
      consults++;
      components.recordInvocation("subagent", item.name, 0, Number(state.pass ?? 0), { ok: true });
      recordUse(item, "consult_parent_received");
      receipt = { answer: answer.content };
    }
  } else if (action.op === "run_skill" && request.op === "propose" && !request.repair_diagnostic && prime.p2) {
    const item = components.current("skill", String(action.name));
    if (!item || !selected.some(ref => ref.kind === "skill" && ref.id === item.id) || admitSkill(item).surface !== "active_panel") receipt = { error: "skill unavailable" };
    else if (modelCalls + reservedCalls + 1 > callLimit) receipt = { error: "model call budget exhausted" };
    else {
      const answer = await callModel([{ role: "system", content: item.body },
        { role: "user", content: `${request.task}\nCurrent candidate:\n${request.code}\n${String(action.input).slice(0, 1000)}` }], "run_skill");
      components.recordInvocation("skill", item.name, 0, Number(state.pass ?? 0), { ok: true });
      recordUse(item, "run_skill_parent_received");
      receipt = { answer: answer.content };
    }
  } else if (action.op === "run_tool" && request.op === "propose" && !request.repair_diagnostic && prime.p1) {
    const name = String(action.name);
    const item = components.current("tool", name);
    if (!item || !selected.some(ref => ref.kind === "tool" && ref.id === item.id) || item.status === "semantic_suspect") receipt = { error: "tool unavailable" };
    else if (typeof action.args !== "object" || action.args === null || Array.isArray(action.args)) receipt = { error: "args must be a JSON object" };
    else {
      const result = executeTool(item.body, name, action.args);
      const value = result.value;
      const failure = result.error ?? "";
      components.recordInvocation("tool", name, 0, Number(state.pass ?? 0), { ok: !failure, witness: failure || undefined });
      if (failure) { recordUse(item, undefined, failure); receipt = { error: failure }; }
      else {
        recordUse(item, "bound_invocation");
        receipt = { value };
      }
    }
  } else receipt = { error: "unsupported action" };
  if (receipt.error && /unavailable|not offered/.test(String(receipt.error)) && action.op !== "read_component" && action.op !== "read_context") {
    const targetKind = action.op === "consult" ? "subagent" : action.op === "run_skill" ? "skill" : action.op === "run_tool" ? "tool" : undefined;
    if (targetKind) receipt.available = selected.filter(item => item.kind === targetKind).map(({ kind, name, version }) => ({ kind, name, version }));
  }
  const actionItem = action.op === "run_tool" ? components.current("tool", String(action.name))
    : action.op === "run_skill" ? components.current("skill", String(action.name))
    : action.op === "consult" ? components.current("subagent", String(action.name))
    : action.op === "read_component" && ["memory", "skill", "prompt", "subagent", "tool", "orchestration"].includes(String(action.kind))
      ? components.current(action.kind as Kind, String(action.name)) : undefined;
  receipts.push({ action, receipt, ...(actionItem && { ref: exactRef(actionItem) }) });
  messages.push({ role: "user", content: `Action receipt: ${JSON.stringify(receipt)}` });
  checkpointHistory();
}
if (!submitted) {
  checkpointHistory();
  process.stdout.write(JSON.stringify({ ...(request.op === "propose" ? { code: null } : { applied: [], continue_evolution: false }),
    error: "action_exhausted", features: prime, shown: selected.map(item => item.id), used, receipts, component_usage: componentUsage,
    model_calls: modelCalls, projected_chars: projectedChars, usage }));
  process.exit(0);
}
checkpointHistory();

const orchestrationReceipt = request.op === "propose" && l5Enabled ? {
  ...(activeUse && state.activeUse ? { source: state.activeUse.source, resolved: activeUse, stage: state.activeUse.stage, evolution: state.activeUse.evolution, controls: state.activeUse.controls } : {}),
  phase: graph.phase, next_action: { unit: request.unit_id ?? state.cycle, op: "propose", code_hash: createHash("sha256").update(String(output.code)).digest("hex") },
} : undefined;
if (orchestrationReceipt?.source) recordUse(orchestrationReceipt.source, "resolved_candidate");
const continuationEvidence = receipts.flatMap(({ action, receipt }) => {
  const test = action as Record<string, unknown>;
  return ["test_tool", "test_policy"].includes(String(test?.op)) && !(receipt as any)?.error
    ? [{ op: test.op, hash: createHash("sha256").update(JSON.stringify([test, receipt])).digest("hex") }] : [];
});
if (request.op === "evolve" && dependencyRepair && publication?.ok && publication.applied.length)
  continuationEvidence.push({ op: "dependency_repair", hash: createHash("sha256").update(JSON.stringify(publication.applied)).digest("hex") });
const newEvidence = continuationEvidence.filter(item => !state.reviewEvidence?.includes(item.hash));
state.reviewEvidence = [...new Set([...(state.reviewEvidence ?? []), ...newEvidence.map(item => item.hash)])];
if (request.op === "evolve") {
  if (!publication?.ok) throw Error("evolution publication missing");
  const { applied, nextLoop, stagedTrial } = publication;
  if (stagedTrial) {
    if (state.domainTrial) appendFileSync(tracePath, JSON.stringify({ kind: "orchestration_trial", verdict: "superseded", source: state.domainTrial.source }) + "\n");
    state.domainTrial = stagedTrial;
  } else if (applied.some(item => item.kind === "orchestration")) delete state.domainTrial;
  if (applied.some(item => item.kind === "orchestration")) delete state.activeUse;
  if (applied.some(item => item.kind === "orchestration")) delete state.policyEvaluation;
  const continuationStop = !applied.length ? "no_changes"
    : output.continue !== true ? "model_finished"
    : request.allow_evolution_continue === false ? "round_limit"
    : modelCalls >= callLimit
      || (request.max_wall_ms != null && request.max_wall_ms <= Date.now() - runtimeStarted) ? "budget"
    : !newEvidence.length ? "no_new_evidence" : undefined;
  if (continuationStop) {
    transcript.push({ role: "cycleResult", cycle_id: cycleId, valid: true, executed: 1,
      content: JSON.stringify({ applied }) });
    state.evolutionCycle++;
    histories.evolve.length = 0;
    delete state.projections.evolve;
  }
  state.lastReview = { ref: `review/${requestId}`, applied,
    ...(typeof output.decision === "string" ? { decision: output.decision.slice(0, 512) } : {}), actions: receipts.length };
  state.graph = compileLoopGraph(nextLoop, applied.some(item => item.kind === "orchestration" && nextLoop.mode) ? undefined : state.graph);
  delete state.recovery;
  process.stdout.write(JSON.stringify({ applied, review_id: requestId, decision: typeof output.decision === "string" ? output.decision : undefined, continue_evolution: !continuationStop, continuation_stop: continuationStop, continuation_evidence: newEvidence, loop: nextLoop, settlement, features: prime, shown: selected.map(item => item.id), used, receipts, component_usage: componentUsage, pipeline_outputs: boundedOutputs(pipelineOutputs), model_calls: modelCalls, projected_chars: projectedChars, usage }));
} else {
  process.stdout.write(JSON.stringify({ code: output.code, orchestration: orchestrationReceipt, decision: typeof output.decision === "string" ? output.decision : undefined, features: prime, shown: selected.map(item => item.id), used, receipts, component_usage: componentUsage, pipeline_outputs: boundedOutputs(pipelineOutputs), model_calls: modelCalls, projected_chars: projectedChars, usage }));
}
writeFileSync(statePath, JSON.stringify(state));
