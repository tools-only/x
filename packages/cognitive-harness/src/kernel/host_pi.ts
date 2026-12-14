import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, relative, resolve, sep } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { LayeredComponents, type Kind } from "../arc_layered_components.ts";
import { createSelfEvolutionSystem } from "./kernel_runtime.ts";
import { renderDiagnosticSummary } from "./diagnostic_snapshot.ts";
import { workspacePythonSource } from "../workspace_tool_bridge.ts";
import { defaultLayerForCarrier } from "../capability_model.ts";
import { SettledReasoningProjection } from "../arc_layered_reasoning.ts";
import { compileLoopGraph, parseLoopSpec, type CompiledLoopGraph } from "../layered_loop.ts";
import { TASK_PYTHON_FORMAT, taskPythonLimits, taskPythonRuntimeIdentity } from "../pi_task_python.ts";
import { PythonKernel, type KernelRequest } from "../pi_task_python_kernel.ts";
import { runEvolutionSession } from "../evolution_session.ts";
import { reviewPolicy, type ReviewPolicy } from "./legacy_review_policy.ts";
import { reviewEvidence, reviseFinding } from "./review_evidence.ts";
import { compilePolicy } from "../layered_orchestration_compiler.ts";
import { evaluateDomainPolicy, isExecutablePolicy } from "../domain_policy.ts";
import { POLICY_FORMAT, WORKFLOW_FORMAT, TOOL_ROLES, isSensorRole, isInvariantRole, isWorkflowSource, type EffectivePolicy, type ExactRef, type LoopView } from "../layered_orchestration_contract.ts";
import { renderWorldState } from "./world_state.ts";
import { EpisodeStore } from "../episodic_store.ts";

const WORK_LIMIT = 128 * 1024;
const FILE_LIMIT = 16 * 1024;
export type PiHostOptions = {
  root: string; adapter: import("./domain_adapter.ts").DomainAdapter; reviewPrompt: string;
  prime: boolean[]; projectionThreshold?: number; projectionEnabled?: boolean; settlementEnabled?: boolean; evolutionEnabled?: boolean;
  submission: { name: string; detailsKey: string }; queryMarker: string;
  validateControls?: (controls: Record<string, unknown>) => void;
  /** Pi declares no success predicate of its own. Without this, every settled outcome counts as
   *  provisional evidence: it never grades a component, so ordinary rejections cannot roll one back
   *  (audit #02). The Serve host reaches the same effect through its `objectiveCompleted` gate. */
  successPredicate?: () => boolean;
};

export function installPiHost(pi: ExtensionAPI, options: PiHostOptions) {
  const root = options.root;
  const ADAPT_PROMPT = options.reviewPrompt;
  const workRoot = resolve(root, "work");
  mkdirSync(workRoot, { recursive: true });
  const verifiedOutcome = () => options.successPredicate?.() === true;
  // Pi has no success predicate unless the domain supplies one, so the default is advisory: the
  // outcome keeps its original status but is attributed to the host (unverified) instead of the
  // evaluator, which keeps the trial controller from disposing of a component over a failure the
  // agent never adopted as its own target.
  const baseAdapter = options.adapter;
  const adapter: typeof baseAdapter = {
    domainId: baseAdapter.domainId,
    describe: () => baseAdapter.describe(),
    onInput: raw => baseAdapter.onInput(raw),
    onReceipt: raw => baseAdapter.onReceipt(raw),
    closeUnit: raw => {
      const outcome = baseAdapter.closeUnit(raw);
      return verifiedOutcome() ? outcome : { ...outcome, provenance: "host" as const };
    },
    ...(baseAdapter.workspaceContext ? { workspaceContext: () => baseAdapter.workspaceContext!() } : {}),
    ...(baseAdapter.validateCandidate
      ? { validateCandidate: (candidate: any, log: any) => baseAdapter.validateCandidate!(candidate, log) }
      : {}),
  };
  const system = createSelfEvolutionSystem({ adapter, runDir: root });
  const components = system.store;
  const historyPath = resolve(root, "public-events.jsonl");
  const processPath = resolve(root, "process-evidence.jsonl");
  const reviewsPath = resolve(root, "evolution-reviews.jsonl");
  const findingsPath = resolve(root, "review-findings.jsonl");
  const records = (path: string) => existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];
  const history = () => existsSync(historyPath) ? readFileSync(historyPath, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];
  const episodes = new EpisodeStore(resolve(root, "episode-index.json"));
  const startupHistory = history();
  if (startupHistory.length && (startupHistory.length > 1 || startupHistory[0]?.sequence !== 1 || startupHistory[0]?.type !== "input"))
    throw new Error("domain extension cannot resume an existing run");
  const pythonLimits = taskPythonLimits({ timeout_ms: 10000 });
  const python = new PythonKernel({ format: TASK_PYTHON_FORMAT,
    source: workspacePythonSource(),
    limits: { timeout_ms: 10000 }, effective_limits: pythonLimits, runtime: taskPythonRuntimeIdentity() });
  const projection = new SettledReasoningProjection();
  const projectionThreshold = options.projectionThreshold ?? 12000;
  if (!Number.isSafeInteger(projectionThreshold) || projectionThreshold < 1) throw new Error("invalid reasoning projection threshold");
  const projectionEnabled = options.projectionEnabled;
  const settlementEnabled = options.settlementEnabled;
  const prime = options.prime;
  let cycle = 0;
  let proposalSequence = 0;
  let syncedSequence = 0;
  let lastTask: Record<string, unknown> = {};
  let lastTaskSequence = 0;
  const publicReceipts: unknown[] = [];
  let kernelGeneration = 0;
  let pendingAction: { id: string; cycle: number; toolCallId: string } | undefined;
  const completedActions = new Map<string, { id: string; cycle: number; toolCallId: string }>();
  const settledToolCalls = new Set<string>();
  let loop: CompiledLoopGraph | undefined;
  let loopComponentName: string | undefined;
  let reviewBoundary = 0;
  let activePolicy: EffectivePolicy | undefined;
  let latestCheck: { sequence: number; memory: string; version: number; status: string; witness: string } | undefined;
  let latestCompletion: { sequence: number; tool: string; status: string; progress?: number; error?: string } | undefined;
  let latestMethod: { sequence: number; skill: string; status: string; output?: unknown; error?: string } | undefined;
  let latestRole: { sequence: number; role: string; tool: string; version: number; status: string; output?: unknown; error?: string } | undefined;
  const componentKinds = Type.Union([Type.Literal("memory"), Type.Literal("skill"), Type.Literal("prompt"), Type.Literal("subagent"), Type.Literal("tool"), Type.Literal("orchestration")]);
  const result = (value: unknown, isError = false) => ({ content: [{ type: "text" as const, text: typeof value === "string" ? value : JSON.stringify(value) }], details: {}, isError });
  const mounted = new Set<string>();
  let consultContext: any;
  let evolutionController: AbortController | undefined;
  let pendingEvolution: { sequence: number; task: Record<string, unknown>; receipt: unknown; components: unknown[]; recent: unknown[]; loop?: CompiledLoopGraph; policy: ReviewPolicy } | undefined;
  const recordProcess = (event: Record<string, unknown>) => {
    writeFileSync(processPath, JSON.stringify({ sequence: syncedSequence, actor: evolutionController ? "adapt" : "task", timestamp: Date.now(), ...event }) + "\n", { flag: "a" });
    const kind = event.type === "usage" ? "usage" : event.type === "tool" ? "action"
      : event.type === "component_read" ? "component_read" : event.type === "component_exposure" ? "component_exposure"
      : event.type === "component_injection" ? "receipt" : undefined;
    if (kind) {
      const component = event.kind && event.name && event.version ? components.read(event.kind as Kind, String(event.name), Number(event.version)) : undefined;
      system.append([{ unitId: system.continuity.snapshot().unitId, actor: event.actor === "task_child" ? "task_child" : evolutionController ? "review" : "task",
        kind, payload: { ...event, ...(component ? { component } : {}) } }]);
    }
  };
  const recordBoundUses = (output: { invocations?: Array<{ name: string; source_sha256?: string; ok: boolean }> }) => {
    for (const call of output.invocations ?? []) {
      const entry = components.lineageFor("tool", call.name).find(item => item.body_hash === call.source_sha256);
      const component = entry ? components.read("tool", call.name, entry.version) : undefined;
      if (component) system.append([{ unitId: system.continuity.snapshot().unitId, actor: evolutionController ? "review" : "task", kind: "bound_use", payload: { component, ok: call.ok } }]);
    }
  };
  const runningTools = new Map<string, { started: number; args: unknown; version?: number }>();
  pi.on("tool_execution_start", event => {
    runningTools.set(event.toolCallId, { started: Date.now(), args: event.args, version: components.current("tool", event.toolName)?.version });
  });
  pi.on("tool_execution_end", event => {
    const started = runningTools.get(event.toolCallId);
    runningTools.delete(event.toolCallId);
    recordProcess({ type: "tool", tool: event.toolName, call_id: event.toolCallId,
      args: started?.args, result: event.result, ok: !event.isError && !event.result?.isError,
      component_version: started?.version,
      elapsed_ms: started ? Date.now() - started.started : null });
  });
  pi.on("message_end", event => {
    if (event.message.role === "assistant") recordProcess({ type: "usage", usage: event.message.usage ?? null });
  });
  let pythonTool: any;
  let reflectTool: any;
  let readTool: any;
  const eligible = (item: { retired?: boolean; status?: string } | undefined) => Boolean(item && !item.retired && !["dormant", "contradicted", "quarantined", "semantic_suspect"].includes(item.status ?? ""));
  const toolSelected = (item: { name: string; version: number; hash: string }) => !activePolicy ||
    activePolicy.use.tools.componentAllow.some(ref => ref.name === item.name && ref.version === item.version && ref.hash === item.hash);
  // `probation` means "cross-instance, unverified, not auto-mounted", not "unreachable". When the
  // agent names a component itself, current version, policy selection and scope still decide;
  // retired, dormant, contradicted, quarantined and suspect components stay refused by `eligible`.
  const invokable = (item: { retired?: boolean; status?: string } | undefined) => eligible(item);
  const pythonBindings = () => prime[0] ? components.list("tool").filter(item => invokable(item) && toolSelected(item))
    .map(item => ({ name: item.name, source: item.body })) : [];
  const roleOf = (item: { _host?: { auto_scope?: Record<string, unknown> } }) => item._host?.auto_scope?.role;
  const runRole = async (role: "digest" | "sensor" | "checker" | "invariant", args: Record<string, unknown>, sequence: number) => {
    if (!prime[0]) return;
    latestRole = undefined;
    const wantSensor = isSensorRole(role);
    for (const item of components.list("tool").filter(tool => eligible(tool)
      && (wantSensor ? isSensorRole(roleOf(tool)) : (roleOf(tool) === "checker" || roleOf(tool) === "invariant"))
      && (!activePolicy || activePolicy.use.tools.componentAllow.some(ref => ref.name === tool.name && ref.version === tool.version)))) {
      const checked = await python.run({ invoke: { name: item.name, source: item.body, args } },
        async () => ({ error: "host access is disabled during automatic tool checks" }));
      const output = checked.result.value;
      const valid = !checked.result.error && (wantSensor ? output && typeof output === "object" && !Array.isArray(output)
        : output && typeof output === "object" && typeof output.done === "boolean"
          && (output.progress === undefined || typeof output.progress === "number" && Number.isFinite(output.progress))
          && (output.violations === undefined || Array.isArray(output.violations) && output.violations.every((value: unknown) => typeof value === "string")));
      const error = valid ? "" : String(checked.result.error ?? `invalid ${role} result`);
      components.recordInvocation("tool", item.name, cycle, cycle, { ok: Boolean(valid), witness: error });
      if (!valid && item.status === "probation") components.markStatus("tool", item.name, "semantic_suspect");
      else if (item.status === "probation") components.markStatus("tool", item.name, "confirmed");
      if (valid && wantSensor) {
        const lastSeq = system.log.list().at(-1)?.seq ?? 0;
        system.continuity.recordDigest(`tool/${item.name}@v${item.version}:${item.hash}`, JSON.stringify(output), lastSeq);
        system.append([{ unitId: system.continuity.snapshot().unitId, actor: "system", kind: "observation", payload: { component: item, output } }]);
      }
      latestRole = { sequence, role, tool: item.name, version: item.version, status: valid ? "ok" : "error",
        ...(valid ? { output } : { error }) };
      writeFileSync(resolve(root, "role-checks.jsonl"), JSON.stringify(latestRole) + "\n", { flag: "a" });
    }
  };
  const runPendingEvolution = async (ctx: any) => {
    const boundary = pendingEvolution;
    pendingEvolution = undefined;
    if (!boundary || !ctx?.modelRegistry?.streamSimple || !ctx?.model) return;
    const auditModel = ctx.model;
    const trace = resolve(root, "evolution.jsonl");
    const record = (item: Record<string, unknown>) => {
      writeFileSync(trace, JSON.stringify({ boundary_sequence: boundary.sequence, ...item }) + "\n", { flag: "a" });
      recordProcess({ actor: "adapt", ...item });
      if (item.type === "usage") writeFileSync(resolve(root, "child-usage.jsonl"),
        JSON.stringify({ model: auditModel.id, provider: auditModel.provider, usage: item.usage ?? {} }) + "\n", { flag: "a" });
    };
    const processEvents = records(processPath).filter(event => event.sequence <= boundary.sequence);
    const reviews = records(reviewsPath).filter(event => event.sequence < boundary.sequence);
    const checks = ["memory-checks.jsonl", "role-checks.jsonl", "loop-methods.jsonl", "loop-checks.jsonl", "orchestration-decisions.jsonl"]
      .flatMap(file => records(resolve(root, file)).filter(event => event.sequence <= boundary.sequence).map(event => ({ source: file, ...event })))
      .sort((left, right) => left.sequence - right.sequence);
    let findings = [...new Map(records(findingsPath).filter(item => item.sequence <= boundary.sequence).map(item => [item.id, item])).values()];
    const evidence = reviewEvidence(processEvents, checks, reviews, findings, boundary.sequence);
    let reviewNoChangeStreak = 0;
    for (let index = reviews.length - 1; index >= 0 && reviews[index].decision !== "evolved"; index--) reviewNoChangeStreak++;
    const pastReceipts = history().filter(event => event.type === "receipt" && event.sequence <= boundary.sequence);
    let failedReceiptStreak = 0;
    for (let index = pastReceipts.length - 1; index >= 0; index--) {
      const status = (pastReceipts[index].receipt ?? pastReceipts[index]).status;
      if (status === "rejected" || status === "environment_error") failedReceiptStreak++;
      else break;
    }
    const decisionFacts = {
      reviews_completed: reviews.length,
      reviews_with_changes: reviews.filter(review => review.decision === "evolved").length,
      consecutive_reviews_without_change: reviewNoChangeStreak,
      consecutive_failed_public_receipts: failedReceiptStreak,
      open_findings_without_followup_check: evidence.open_findings.filter(item => item.followup_check_count === 0).length,
      ...(() => {
        const changes = processEvents.filter(event => event.type === "component_change" && event.kind === "memory");
        const last = changes.at(-1);
        if (!last) return {};
        const revisions = changes.slice().reverse().findIndex(event => event.name !== last.name);
        const consecutive = revisions < 0 ? changes.length : revisions;
        const otherMechanisms = processEvents.some(event => event.sequence >= (changes.at(-consecutive)?.sequence ?? 0)
          && event.type === "component_change" && event.kind !== "memory");
        return consecutive >= 3 && !otherMechanisms ? { repeated_state_churn: { name: last.name, revisions_without_mechanism: consecutive } } : {};
      })(),
    };
    const dossier = JSON.stringify({ completed_task: boundary.task, public_receipt: boundary.receipt,
      active_components: boundary.components, current_loop: boundary.loop, review_policy: boundary.policy,
      decision_facts: decisionFacts, recent_public_events: boundary.recent,
      process_evidence: { task_recent: processEvents.filter(event => event.sequence >= lastTaskSequence),
        ...evidence,
        recent_events: processEvents.filter(event => event.sequence < lastTaskSequence).slice(-24)
          .map(({ args, arguments: arguments_, result, ...facts }) => facts), recent_reviews: reviews.slice(-8), recent_checks: checks.slice(-24),
        totals: { process_events: processEvents.length, reviews: reviews.length, checks: checks.length },
        history_access: "read_process_evidence(source, offset, limit); full records, not semantic correctness judgments",
        limitations: "Exposure is not semantic use; author checks are not benchmark scores; unmeasured progress and costs are unknown." },
      previous_review: existsSync(resolve(root, "evolution-latest.json"))
        ? JSON.parse(readFileSync(resolve(root, "evolution-latest.json"), "utf8")) : null });
    const tools = [
      { name: "review_finding", description: "Create or revise your own unresolved finding, or explicitly close it with a reason. Open findings persist across reviews; observations never automatically close them.",
        parameters: Type.Object({ id: Type.String(), statement: Type.Optional(Type.String()),
          status: Type.Optional(Type.Union([Type.Literal("open"), Type.Literal("closed")])),
          evidence_sequences: Type.Optional(Type.Array(Type.Number())), component: Type.Optional(Type.String()),
          next_check: Type.Optional(Type.String()), close_reason: Type.Optional(Type.String()) }),
        execute: async (args: Record<string, any>) => {
          const references = args.evidence_sequences ?? [];
          const sequences = new Set(history().filter(event => event.sequence <= boundary.sequence).map(event => event.sequence));
          if (references.some((sequence: number) => !sequences.has(sequence))) return result("finding evidence must reference synchronized public events", true);
          findings = reviseFinding(findings, args as { id: string }, boundary.sequence);
          const finding = findings.find(item => item.id === args.id)!;
          system.continuity.updateQuestion({ id: finding.id, statement: finding.statement, status: finding.status,
            evidenceRefs: finding.evidence_sequences.map(sequence => `${historyPath}#${sequence}`),
            nextCheck: finding.next_check, componentRef: finding.component, closeReason: finding.close_reason });
          writeFileSync(findingsPath, JSON.stringify(finding) + "\n", { flag: "a" });
          return result(finding);
        } },
      { name: "read_process_evidence", description: "Read complete process, review, check, or synchronized public records by offset. No evaluation files or future inputs.",
        parameters: Type.Object({ source: Type.Union([Type.Literal("process"), Type.Literal("reviews"), Type.Literal("checks"), Type.Literal("public"), Type.Literal("findings")]), offset: Type.Number(), limit: Type.Number() }),
        execute: async (args: Record<string, any>) => {
          if (!Number.isSafeInteger(args.offset) || args.offset < 0 || !Number.isSafeInteger(args.limit) || args.limit < 1)
            return result("offset must be nonnegative and limit positive integers", true);
          const source = args.source === "process" ? processEvents : args.source === "reviews" ? reviews : args.source === "checks" ? checks
            : args.source === "findings" ? records(findingsPath).filter(item => item.sequence <= boundary.sequence)
            : args.source === "public" ? history().filter(event => event.sequence <= boundary.sequence) : undefined;
          const end = args.offset + Math.min(args.limit, 20);
          return source ? result({ total: source.length, next_offset: end < source.length ? end : null,
            records: source.slice(args.offset, end) }) : result("unknown evidence source", true);
        } },
      { name: "read_component", description: readTool.description, parameters: readTool.parameters,
        execute: (args: Record<string, any>) => readTool.execute("adapt-read", args) },
      { name: "reflect_component", description: reflectTool.description, parameters: reflectTool.parameters,
        execute: (args: Record<string, any>) => reflectTool.execute("adapt-reflect", args) },
      { name: "python_inspect", description: "Analyze synchronized inputs and receipts in persistent Python via public_events. Define @tool to publish reusable computation when justified. Environment actions are disabled.",
        parameters: Type.Object({ code: Type.String() }),
        execute: async (args: Record<string, any>) => {
          const before = components.list().map(item => `${item.kind}/${item.name}@${item.version}`).join("|");
          await restorePythonState();
          const cell = await python.run({ code: args.code, bindings: pythonBindings() }, async (request: KernelRequest) => {
            if (request.t === "publish_tool") {
              if (!prime[0]) return { error: "automatic tool publication requires P1" };
              const name = String(request.name);
              try {
                if (reserved.includes(name)) throw new Error("reserved tool name");
                const previous = components.current("tool", name);
                if (previous) throw new Error("revise existing tools with reflect_component in ADAPT");
                const role = request.role == null ? undefined : String(request.role);
                if (role && !(TOOL_ROLES as readonly string[]).includes(role)) throw new Error("invalid tool role");
                const item = await system.publishWorkspace(request);
                components.recordChange("tool", name, cycle, cycle);
                recordProcess({ type: "component_change", kind: "tool", name, version: item.version, op: "define" });
                mountTool(name);
                return { result: { version: item.version } };
              } catch (error) {
                components.recordPublishFailure(name, cycle, cycle, String(error));
                return { error: String(error) };
              }
            }
            if (request.t === "harness" && ["overview", "search", "get"].includes(String(request.op)))
              return handleHarness(request);
            return { error: "host mutation and consult are disabled during ADAPT" };
          }, evolutionController?.signal);
          recordBoundUses(cell.result);
          system.activate();
          const output: ReturnType<typeof result> & { mutated?: boolean } = result(cell.result, Boolean(cell.result.error));
          if (before !== components.list().map(item => `${item.kind}/${item.name}@${item.version}`).join("|")) {
            output.content[0].text += "\n[ADAPT component publication recorded]";
            output.mutated = true;
          }
          return output;
        } },
    ];
    const beforeSnapshot = new Map(components.list().map(item => [`${item.kind}/${item.name}`, { version: item.version, hash: item.hash, retired: Boolean(item.retired) }]));
    evolutionController = new AbortController();
    const started = Date.now();
    let review;
    try {
      review = await runEvolutionSession({ model: auditModel, modelRegistry: ctx.modelRegistry,
        thinking: ctx.thinkingLevel && ctx.thinkingLevel !== "off" ? ctx.thinkingLevel : undefined,
        systemPrompt: ADAPT_PROMPT, dossier, tools, timeoutMs: boundary.policy.adapt_timeout_seconds * 1000, maxRounds: boundary.policy.adapt_rounds, signal: evolutionController.signal, record });
    } finally { evolutionController = undefined; }
    const changedComponents = components.list().flatMap(item => {
      const prior = beforeSnapshot.get(`${item.kind}/${item.name}`);
      if (prior && prior.version === item.version && prior.hash === item.hash && prior.retired === Boolean(item.retired)) return [];
      const role = roleOf(item);
      return [{ kind: item.kind, name: item.name, version: item.version,
        ...(role ? { role: String(role) } : {}),
        summary: (item.summary ?? "").slice(0, 120),
        ...(item.retired ? { retired: true } : {}) }];
    });
    writeFileSync(resolve(root, "evolution-latest.json"), JSON.stringify({ sequence: boundary.sequence, ...review, changed_components: changedComponents }));
    writeFileSync(reviewsPath, JSON.stringify({ sequence: boundary.sequence, elapsed_ms: Date.now() - started, ...review }) + "\n", { flag: "a" });
  };
  const restorePythonState = async () => {
    if (python.alive || !syncedSequence) return false;
    const restored = await python.run({ sync: { sequence: syncedSequence, task: lastTask,
      history: publicReceipts, public_events: history().filter(event => event.sequence <= syncedSequence), components: components.list() } }, async () => ({ error: "host access is disabled during restore" }));
    if (restored.result.error || restored.result.synced !== syncedSequence)
      throw new Error(restored.result.error ?? "kernel restore failed");
    if (restored.fresh) kernelGeneration++;
    return Boolean(restored.previousExit);
  };
  const reserved = ["python", "work", options.submission.name, "reflect_component", "read_component", "search_components", "consult"];
  const active = (kind: Kind, name: string) => {
    if (kind === "memory" && !prime[1]) throw new Error("memory requires P2");
    const item = components.current(kind, name);
    if (kind === "tool" && item && !toolSelected(item)) throw new Error("tool is not selected by the active policy");
    if (!invokable(item)) throw new Error(`${kind}/${name} is not active`);
    return item;
  };
  const consult = async (
    name: string,
    question: string,
    signal?: AbortSignal,
    ctx: any = consultContext,
    slices?: { memories?: string[]; skills?: string[]; tools?: string[] },
  ) => {
    if (!prime[3]) throw new Error("consult requires P4");
    if (activePolicy && !activePolicy.use.subagent.offer.some(ref => ref.name === name)) throw new Error("subagent is not offered by the active policy");
    const role = active("subagent", name);
    if (!ctx?.model) throw new Error("no selected model for consult");
    const sliceTexts: string[] = [];
    for (const mName of slices?.memories ?? []) {
      const m = components.current("memory", mName);
      if (eligible(m) && m) {
        components.recordRead("memory", m.name, cycle, cycle);
        sliceTexts.push(`[SLICED L2 memory/${m.name}@v${m.version}]\n${m.body}`);
      }
    }
    for (const sName of slices?.skills ?? []) {
      const s = components.current("skill", sName);
      if (eligible(s) && s) {
        components.recordRead("skill", s.name, cycle, cycle);
        sliceTexts.push(`[SLICED L3 skill/${s.name}@v${s.version}]\n${s.body}`);
      }
    }
    const slicedPrompt = sliceTexts.length ? `${role.body}\n\n${sliceTexts.join("\n\n")}` : role.body;
    let usageRecorded = false;
    try {
      const reply: any = await ctx.modelRegistry.streamSimple(ctx.model, {
        systemPrompt: slicedPrompt, messages: [{ role: "user", content: [{ type: "text", text: question }], timestamp: Date.now() }], tools: [],
      } as any, { signal } as any).result();
      const answer = (reply.content ?? []).filter((part: any) => part.type === "text").map((part: any) => part.text).join("\n").trim();
      const ok = Boolean(answer) && !["error", "aborted"].includes(reply.stopReason);
      writeFileSync(resolve(root, "child-usage.jsonl"), JSON.stringify({ model: ctx.model.id,
        provider: ctx.model.provider, usage: reply.usage ?? {} }) + "\n", { flag: "a" });
      recordProcess({ type: "usage", actor: "task_child", usage: reply.usage ?? {} });
      usageRecorded = true;
      if (!ok) throw new Error(reply.errorMessage ?? "consult returned no answer");
      components.recordInvocation("subagent", name, cycle, cycle, { ok: true });
      return answer;
    } catch (error) {
      if (!usageRecorded) {
        writeFileSync(resolve(root, "child-usage.jsonl"), JSON.stringify({ model: ctx.model.id,
          provider: ctx.model.provider, usage: {} }) + "\n", { flag: "a" });
        recordProcess({ type: "usage", actor: "task_child", usage: {}, incomplete: true });
      }
      components.recordInvocation("subagent", name, cycle, cycle, { ok: false, witness: String(error) });
      throw error;
    }
  };
  const handleHarness = async (request: KernelRequest) => {
    try {
      const name = String(request.name ?? "");
      if (request.op === "overview") return { result: { cycle, components: components.list().filter(item => eligible(item))
        .map(item => ({ kind: item.kind, name: item.name, version: item.version, summary: item.summary })) } };
      if (request.op === "search") {
        if (!prime[1]) throw new Error("component search requires P2");
        const query = String(request.query ?? "").toLowerCase().trim();
        if (!query) throw new Error("query is required");
        const kind = request.kind ? String(request.kind) as Kind : undefined;
        return { result: components.list(kind).filter(item => eligible(item) &&
          `${item.name} ${item.summary} ${item.body}`.toLowerCase().includes(query)).slice(0, Math.max(1, Math.min(20, Number(request.limit ?? 5))))
          .map(item => ({ kind: item.kind, name: item.name, version: item.version, summary: item.summary })) };
      }
      if (request.op === "get") {
        const item = active(String(request.kind) as Kind, name);
        components.recordRead(item.kind, name, cycle, cycle);
        recordProcess({ type: "component_read", kind: item.kind, name, version: item.version });
        return { result: item };
      }
      if (request.op === "skill_binding") {
        if (!prime[2]) throw new Error("skill execution requires P3");
        const skill = active("skill", name);
        const refs = [...skill.body.matchAll(/\btool:([a-z][a-z0-9_]*)\b/g)].map(match => match[1]);
        if (refs.length !== 1) throw new Error("skill needs exactly one tool:name binding");
        const tool = active("tool", refs[0]);
        return { result: { tool: tool.name, version: tool.version, source: tool.body } };
      }
      if (request.op === "skill_result") {
        const skill = active("skill", name);
        const tool = active("tool", String(request.tool));
        const refs = [...skill.body.matchAll(/\btool:([a-z][a-z0-9_]*)\b/g)].map(match => match[1]);
        if (tool.version !== request.version || refs.length !== 1 || refs[0] !== tool.name) throw new Error("skill binding changed during call");
        const ok = request.ok === true;
        components.recordInvocation("skill", name, cycle, cycle, { ok, witness: String(request.error ?? "").slice(0, 300) });
        components.recordInvocation("tool", tool.name, cycle, cycle, { ok });
        recordProcess({ type: "tool", tool: tool.name, component_version: tool.version, ok, via: "harness.run_skill" });
        recordProcess({ type: "tool", tool: name, component_id: `skill/${name}`, component_version: skill.version, ok, via: "harness.run_skill" });
        return { result: { recorded: true } };
      }
      if (request.op === "consult") {
        if (!prime[3]) throw new Error("consult requires P4");
        const data = request.data == null ? "" : `\nAdditional data: ${JSON.stringify(request.data).slice(0, 1000)}`;
        return { result: await consult(name, `${String(request.question ?? "").slice(0, 500)}${data}`, undefined, consultContext, {
          memories: Array.isArray(request.memories) ? request.memories.map(String) : undefined,
          skills: Array.isArray(request.skills) ? request.skills.map(String) : undefined,
          tools: Array.isArray(request.tools) ? request.tools.map(String) : undefined,
        }) };
      }
      throw new Error(`unknown harness op: ${request.op}`);
    } catch (error) { return { error: String(error) }; }
  };
  const mountTool = (name: string) => {
    if (mounted.has(name)) return;
    mounted.add(name);
    pi.registerTool({
      name, label: name, executionMode: "sequential",
      description: `Agent-authored Python tool ${name}(args). Takes one JSON object and returns a JSON-compatible value.`,
      parameters: Type.Object({ args: Type.Record(Type.String(), Type.Any()) }),
      async execute(_id, args, signal) {
        try {
          if (!prime[0]) throw new Error("bound Python tools require P1");
          const item = components.current("tool", name);
          if (!invokable(item)) throw new Error("tool is not active");
          if (!toolSelected(item)) throw new Error("tool is not selected by the active policy");
          await restorePythonState();
          const output = await python.run({ invoke: { name, source: item.body, args: args.args } },
            async () => ({ error: "bound tools cannot call the host" }), signal);
          if (output.result.error) throw new Error(output.result.error);
          components.recordInvocation("tool", name, cycle, cycle, { ok: true });
          system.control.afterToolCall({ name, op: "run_tool", isLocalVerification: true }, { ok: true });
          return result(output.result.value);
        } catch (error) {
          components.recordInvocation("tool", name, cycle, cycle, { ok: false, witness: String(error).slice(0, 300) });
          system.control.afterToolCall({ name, op: "run_tool", isLocalVerification: true }, { ok: false, error: String(error) });
          return result(String(error), true);
        }
      },
    });
  };
  for (const item of components.list("tool")) mountTool(item.name);

  pythonTool = { name: "python", label: "python", executionMode: "sequential",
    description: "Run Python in the persistent rollout session. Variables survive cells and task instances; @tool functions publish reusable versioned tools.",
    parameters: Type.Object({ code: Type.String() }),
    async execute(_id, args, signal) {
      try {
        const restarted = await restorePythonState();
        const output = await python.run({ code: args.code, bindings: pythonBindings() }, async (request: KernelRequest) => {
          if (request.t === "harness") return handleHarness(request);
          if (request.t !== "publish_tool") return { error: "unsupported kernel request" };
          try {
            if (!prime[0]) throw new Error("automatic tool publication requires P1");
            const name = String(request.name);
            if (reserved.includes(name))
              throw new Error("reserved tool name");
            const previous = components.current("tool", name);
            const item = await system.publishWorkspace(request);
            if (previous?.version === item.version) return { result: { unchanged: true, version: item.version }, unchanged: true };
            components.recordChange("tool", name, cycle, cycle);
            recordProcess({ type: "component_change", kind: "tool", name, version: item.version, op: previous ? "redefine" : "define" });
            mountTool(name);
            return { result: { version: item.version } };
          } catch (error) {
            components.recordPublishFailure(String(request.name), cycle, cycle, String(error));
            return { error: String(error) };
          }
        }, signal);
        recordBoundUses(output.result);
        system.control.afterToolCall(
          { name: "python", op: "python", isLocalVerification: true },
          { ok: !output.result.error, error: output.result.error ? String(output.result.error) : undefined },
        );
        system.activate();
        if (output.fresh) kernelGeneration++;
        return result({ ...output.result, kernel_generation: kernelGeneration,
          kernel_restarted: restarted || output.fresh && Boolean(output.previousExit) }, Boolean(output.result.error));
      } catch (error) { return result(String(error), true); }
    },
  };
  pi.registerTool(pythonTool);

  pi.registerCommand?.("_cognitive_sync", {
    description: "Apply a committed public task event without starting a model turn.",
    handler: async (args: string) => {
      const sequence = Number(args.trim());
      try {
      const events = history();
      const event = events.find(item => item.sequence === sequence);
      if (!event) throw new Error("unknown public event sequence");
      if (sequence !== syncedSequence + 1) throw new Error("public events must sync in sequence");
      if (event.type === "input") {
        system.input(event);
        lastTask = event.task ?? {};
        lastTaskSequence = sequence;
      }
      if (event.type === "input" && prime[1]) {
        const query = String(event.task?.prompt ?? "").toLowerCase();
        const matches = components.list("memory").filter(item => eligible(item) && item.status !== "probation" &&
          item.body.toLowerCase().split(/\W+/).filter(Boolean).some((term: string) => term.length > 3 && query.includes(term)));
        for (const item of matches.slice(0, 4)) components.recordRead("memory", item.name, cycle, cycle);
      }
      if (event.type === "receipt") {
        const receipt = event.receipt ?? event;
        const proposal = [...completedActions.values()].find(item => item.id === receipt.action_id);
        if (!proposal && (pendingAction || receipt.status !== "unknown")) throw new Error("receipt does not match a submitted proposal");
        if (pendingAction && receipt.action_id !== pendingAction.id) throw new Error("receipt does not match the pending proposal");
        if (!["executed", "rejected", "environment_error", "unknown"].includes(receipt.status)) throw new Error("unknown receipt status");
        if (receipt.status === "executed" && proposal) {
          if (settlementEnabled) settledToolCalls.add(proposal.toolCallId);
          cycle++;
        }
        if (proposal) {
          completedActions.delete(proposal.toolCallId);
          if (pendingAction?.toolCallId === proposal.toolCallId) pendingAction = undefined;
        }
        publicReceipts.push(receipt);
        system.receipt(event);
      }
      const publicEvents = events.filter(item => item.sequence <= sequence);
      const sync = await python.run({ sync: { sequence, task: lastTask, history: publicReceipts,
        public_events: publicEvents, components: components.list() } },
        async () => ({ error: "host access is disabled during sync" }));
      if (sync.result.error || sync.result.synced !== sequence) throw new Error(sync.result.error ?? "kernel sync failed");
      if (event.type === "input") await runRole("digest", { task: lastTask, sequence }, sequence);
      if (event.type === "receipt") await runRole("digest", { task: lastTask, receipt: event.receipt ?? event, sequence }, sequence);
      if (event.type === "receipt" && prime[1]) for (const item of components.list("memory").filter(item => eligible(item))) {
        const binding = /(?:^|\n)check:tool:([a-z][a-z0-9_]*)\b/.exec(item.body);
        if (!binding) continue;
        const tool = components.current("tool", binding[1]);
        let status = "error", witness = `tool/${binding[1]} is not active`;
        if (eligible(tool) && tool?.status !== "probation") {
          const checked = await python.run({ invoke: { name: tool.name, source: tool.body,
            args: { task: lastTask, receipt: publicReceipts[publicReceipts.length - 1], sequence } } },
          async () => ({ error: "host access is disabled during memory check" }));
          if (checked.result.error) witness = checked.result.error;
          else if (["supported", "counterexample", "unknown"].includes(checked.result.value?.status)) {
            status = checked.result.value.status;
            witness = String(checked.result.value.witness ?? "");
          } else witness = "check must return supported, counterexample, or unknown";
        }
        const record = { sequence, memory: item.name, version: item.version, status, witness: witness.slice(0, 500) };
        if (status === "counterexample" || latestCheck?.sequence !== sequence) latestCheck = record;
        writeFileSync(resolve(root, "memory-checks.jsonl"), JSON.stringify(record) + "\n", { flag: "a" });
        components.recordInvocation("memory", item.name, cycle, cycle, { ok: status === "supported", witness: `${status}: ${witness}` });
        if (status === "counterexample") components.markStatus("memory", item.name, "contradicted");
        else if (status === "supported" && item.status === "probation") components.markStatus("memory", item.name, "confirmed");
      }
      if (event.type === "receipt" && prime[2] && loop) {
        const receipt = event.receipt ?? event;
        const verified = latestCheck?.sequence === sequence && latestCheck.status === "counterexample";
        let completionDone: boolean | undefined;
        let completionProgress: number | undefined;
        if (loop.method?.startsWith("skill:")) {
          const skillName = /^skill:([a-z][a-z0-9_]*)$/.exec(loop.method)?.[1];
          const skill = skillName && components.current("skill", skillName);
          const refs = skill?.body.match(/\btool:([a-z][a-z0-9_]*)\b/g) ?? [];
          const toolName = refs.length === 1 ? refs[0].slice(5) : undefined;
          const tool = toolName && components.current("tool", toolName);
          let error = !eligible(skill) || skill?.status === "probation" ? `skill/${skillName} is not active`
            : !toolName ? "method skill needs exactly one tool:name binding"
            : !eligible(tool) || tool?.status === "probation" ? `tool/${toolName} is not active` : "";
          let output: unknown;
          if (!error && tool) {
            const run = await python.run({ invoke: { name: tool.name, source: tool.body,
              args: { task: lastTask, receipt, sequence } } },
            async () => ({ error: "host access is disabled during orchestration method" }));
            if (run.result.error) error = run.result.error;
            else output = run.result.value;
            components.recordInvocation("tool", tool.name, cycle, cycle, { ok: !error, witness: error });
          }
          if (skillName && skill) components.recordInvocation("skill", skillName, cycle, cycle, { ok: !error, witness: error });
          latestMethod = { sequence, skill: loop.method, status: error ? "error" : "ok",
            ...(error ? { error } : { output }) };
          writeFileSync(resolve(root, "loop-methods.jsonl"), JSON.stringify({ ...latestMethod,
            component_id: skill ? `skill/${skill.name}` : undefined, version: skill?.version,
            tool: tool ? tool.name : undefined, tool_version: tool ? tool.version : undefined }) + "\n", { flag: "a" });
        }
        if (loop.completion_check) {
          const binding = /^tool:([a-z][a-z0-9_]*)$/.exec(loop.completion_check);
          const tool = binding && components.current("tool", binding[1]);
          let status = "error";
          let error = binding ? `tool/${binding[1]} is not active` : "completion_check must be tool:<name>";
          if (eligible(tool) && tool?.status !== "probation") {
            const checked = await python.run({ invoke: { name: tool.name, source: tool.body,
              args: { task: lastTask, receipt, sequence } } },
            async () => ({ error: "host access is disabled during completion check" }));
            if (checked.result.error) error = checked.result.error;
            else if (checked.result.value && typeof checked.result.value.done === "boolean" &&
              (checked.result.value.progress === undefined || typeof checked.result.value.progress === "number" && Number.isFinite(checked.result.value.progress))) {
              completionDone = checked.result.value.done;
              completionProgress = checked.result.value.progress;
              status = completionDone ? "done" : "pending";
              error = "";
            } else error = "completion check must return {done: boolean, progress?: finite number}";
            components.recordInvocation("tool", tool.name, cycle, cycle, { ok: status !== "error", witness: error });
          }
          latestCompletion = { sequence, tool: loop.completion_check, status,
            ...(completionProgress === undefined ? {} : { progress: completionProgress }), ...(error ? { error } : {}) };
          writeFileSync(resolve(root, "loop-checks.jsonl"), JSON.stringify({ ...latestCompletion,
            component_id: tool ? `tool/${tool.name}` : undefined, version: tool ? tool.version : undefined }) + "\n", { flag: "a" });
        }
        const failed = verified || receipt.status === "rejected" || receipt.status === "environment_error"
          || latestMethod?.sequence === sequence && latestMethod.status === "error"
          || latestCompletion?.sequence === sequence && latestCompletion.status === "error";
        const nextPhase = failed ? "REFRAME" : completionDone === true ? "EXPLOIT" : loop.phase;
        recordProcess({ type: "loop_transition", sequence, from: loop.phase,
          to: loop.phases.includes(nextPhase) ? nextPhase : loop.phase,
          environment_episode_complete: Boolean(receipt.episode_complete),
          author_completion: completionDone ?? null, author_progress: completionProgress ?? null,
          no_progress: null, new_states: null, surprises: null });
        if (loop.phases.includes(nextPhase)) loop = { ...loop, phase: nextPhase };
      }
      if (event.type === "receipt" && latestCheck && components.current("memory", latestCheck.memory)?.version !== latestCheck.version)
        latestCheck = undefined;
      if (event.type === "receipt" && (event.receipt ?? event).episode_complete) {
        const settledReceipt = event.receipt ?? event;
        const settledStatus = String(settledReceipt.status ?? "unknown");
        // Only a receipt that reports a verdict settles a unit. `proposed` and `unknown` still end
        // the instance, but report no success, no failure and no unit verification (audit #05).
        const settled = ["executed", "rejected", "environment_error"].includes(settledStatus);
        system.close(event);
        if (settled) system.control.onUnitSettle({
          unitId: system.continuity.snapshot().unitId,
          valid: settledStatus === "executed",
        });
        const episodeIndex = reviewBoundary + 1;
        episodes.append({ sequence: episodeIndex, inputSequence: lastTaskSequence, receiptSequence: sequence,
          input: JSON.stringify(lastTask).slice(0, 180), receipt: JSON.stringify(settledReceipt).slice(0, 240),
          outcome: String(settledReceipt.status ?? "unknown"),
          important: ["rejected", "environment_error"].includes(String(settledReceipt.status)) || latestCheck?.status === "counterexample" });
        components.onScopeTransition(cycle, cycle + 1);
        latestRole = undefined;
        if (loopComponentName && components.current("orchestration", loopComponentName)?.status === "dormant") {
          loop = undefined;
          loopComponentName = undefined;
          latestCompletion = undefined;
          latestMethod = undefined;
        }
        const candidate = prime[2] && loopComponentName ? components.current("orchestration", loopComponentName) : undefined;
        let orchestration = candidate && eligible(candidate) ? candidate : undefined;
        const receipt = event.receipt ?? event;
        const failed = ["rejected", "environment_error"].includes(receipt.status);
        const contradicted = latestCheck?.sequence === sequence && latestCheck.status === "counterexample";
        const settledTrial = system.trials.current();
        if (settledTrial && settledTrial.status !== "trial") recordProcess({ type: "orchestration_trial", verdict: settledTrial.status,
          kind: settledTrial.kind, name: settledTrial.name, version: settledTrial.version });
        const policy = reviewPolicy(orchestration && !isExecutablePolicy(orchestration.body) && !isWorkflowSource(orchestration.body) ? orchestration.body : "");
        let scheduledRounds: number | undefined;
        reviewBoundary++;
        if (!settled) {
          recordProcess({ type: "orchestration_settle_skipped", status: settledStatus, reason: "receipt carries no verdict" });
        } else if (orchestration && isWorkflowSource(orchestration.body)) {
          try {
            let wfEvolve = false;
            await system.runWorkflow("afterSettle", {
              outcome: {
                unitId: system.continuity.snapshot().unitId,
                valid: !failed && !contradicted,
                score: typeof receipt.score === "number" ? receipt.score : null,
                summary: String(receipt.status ?? ""),
              },
              handlers: {
                runTool: async ({ name, args }) => {
                  const tool = components.current("tool", name);
                  if (!eligible(tool) || !tool) return { ok: false, error: `tool unavailable: ${name}` };
                  const checked = await python.run({ invoke: { name: tool.name, source: tool.body, args } },
                    async () => ({ error: "host access disabled during workflow check" }));
                  return checked.result.error ? { ok: false, error: checked.result.error } : { ok: true, value: checked.result.value };
                },
                runAgent: async opts => {
                  if (!prime[3]) return { ok: false, error: "consult requires P4" };
                  try {
                    const ans = await consult(opts.name, opts.question, undefined, consultContext, {
                      memories: opts.memories, skills: opts.skills, tools: opts.tools,
                    });
                    return { ok: true, value: { answer: ans } };
                  } catch (err) {
                    return { ok: false, error: String(err) };
                  }
                },
                evolve: async () => { wfEvolve = true; return { ok: true, value: { scheduled: true } }; },
              },
            });
            scheduledRounds = wfEvolve ? 1 : 0;
          } catch (error) {
            recordProcess({ type: "orchestration_error", component: orchestration.name, error: String(error) });
          }
        } else if (orchestration && isExecutablePolicy(orchestration.body)) {
          try {
            const refs: ExactRef[] = components.list().filter(item => eligible(item)).map(item => ({
              kind: item.kind, name: item.name, version: item.version, hash: item.hash }));
            const reviews = records(reviewsPath);
            const checks = records(resolve(root, "memory-checks.jsonl"));
            const failures = publicReceipts.slice().reverse().findIndex(item => !["rejected", "environment_error"].includes((item as { status?: string }).status ?? ""));
            const view: LoopView = { level: 0, pass: reviewBoundary, unitIndex: reviewBoundary,
              lastPass: { failures: Number(failed), no_progress: false, new_states: 0, completed: Boolean(receipt.run_complete) },
              budget: { actionsLeft: 0, passActionsLeft: 0, timeLeftMs: 0 }, components: refs, outputs: {},
              cadenceFacts: { reviewsCompleted: reviews.length,
                consecutiveReviewsWithoutChange: reviews.slice().reverse().findIndex(item => item.decision === "evolved") < 0 ? reviews.length : reviews.slice().reverse().findIndex(item => item.decision === "evolved"),
                consecutiveFailures: failures < 0 ? publicReceipts.length : failures,
                openUncheckedFindings: 0, noProgressStreak: 0 },
              domainFacts: { contradictionCount: checks.filter(item => item.status === "counterexample").length,
                digestActive: components.list("tool").some(item => eligible(item) && isSensorRole(roleOf(item))) } };
            const evaluated = await system.evaluatePolicy({ kind: "unit_closed", id: sequence,
              signals: [...(failed ? ["invalid" as const] : []), ...(contradicted ? ["contradiction" as const] : [])] },
              { source: orchestration, view, bounds: { nativeAllowed: [], nativeRequired: [], componentsAllowed: refs.filter(ref => ref.kind === "tool").map(ref => ref.name),
                maxActionsPerPass: 0, maxActionsPerCall: 0, remainingPassActions: 0 } });
            activePolicy = evaluated.effective;
            scheduledRounds = evaluated.reviewRounds;
            system.control.setControls(activePolicy.controls);
            const mode = activePolicy.controls?.phase ?? activePolicy.controls?.mode;
            options.validateControls?.(activePolicy.controls ?? {});
            const evolution = activePolicy.evolution;
            if (evolution) {
              policy.adapt_every = evolution.everyNUnits ?? policy.adapt_every;
              policy.adapt_rounds = evolution.maxRounds ?? scheduledRounds ?? policy.adapt_rounds;
              policy.adapt_on_failure = evolution.onEvents?.includes("invalid") ?? policy.adapt_on_failure;
            }
            if (mode === "EXPLORE" || mode === "VERIFY" || mode === "EXPLOIT" || mode === "REFRAME") {
              if (loop?.phases.includes(mode)) loop = { ...loop, phase: mode };
              recordProcess({ type: "domain_mode", mode, component: orchestration.name });
            }
          } catch (error) {
            activePolicy = undefined;
            system.control.setControls(undefined);
            recordProcess({ type: "orchestration_error", component: orchestration.name, error: String(error) });
          }
        } else {
          activePolicy = undefined;
          system.control.setControls(undefined);
        }
        const due = settled && !receipt.run_complete && options.evolutionEnabled &&
          (scheduledRounds !== undefined ? scheduledRounds > 0
            : policy.adapt_every > 0 && reviewBoundary % policy.adapt_every === 0 || policy.adapt_on_failure && failed);
        const decision = { sequence, cycle, boundary: reviewBoundary, component: orchestration?.name ?? null, version: orchestration?.version ?? null,
          policy, adapt_due: due, settlement: settled ? settledStatus : `skipped:${settledStatus}` };
        writeFileSync(resolve(root, "orchestration-decisions.jsonl"), JSON.stringify(decision) + "\n", { flag: "a" });
        if (orchestration) components.recordInvocation("orchestration", orchestration.name, cycle, cycle, { ok: true, witness: JSON.stringify(decision) });
        pendingEvolution = undefined;
        if (due)
          pendingEvolution = { sequence, task: lastTask, receipt: event.receipt ?? event,
            policy,
            recent: publicEvents.slice(-8).filter(item => item.sequence !== lastTaskSequence && item.sequence !== sequence), loop,
            components: components.list().map(item => ({ kind: item.kind, name: item.name, version: item.version, summary: item.summary, scope: item.scope, status: item.status })) };
      }
      if (sync.fresh) kernelGeneration++;
      syncedSequence = sequence;
      writeFileSync(resolve(root, `sync-${sequence}.json`), JSON.stringify({
        sequence, ok: true, adapt_due: Boolean(pendingEvolution),
        ...(pendingEvolution ? { adapt_timeout_seconds: pendingEvolution.policy.adapt_timeout_seconds } : {}),
      }));
      } catch (error) {
        writeFileSync(resolve(root, `sync-${sequence}.json`), JSON.stringify({ sequence, ok: false, error: String(error) }));
      }
    },
  });

  pi.on("session_shutdown", () => { evolutionController?.abort(); python.close(); });
  pi.registerCommand?.("_cognitive_adapt", {
    description: "Review a completed public episode before the next task input.",
    handler: async (_args: string, ctx: any) => {
      try { await runPendingEvolution(ctx);
        writeFileSync(resolve(root, "adapt-ack.json"), JSON.stringify({ ok: true })); }
      catch (error) { writeFileSync(resolve(root, "adapt-ack.json"), JSON.stringify({ ok: false, error: String(error) })); }
    },
  });

  reflectTool = { name: "reflect_component", label: "reflect_component", executionMode: "sequential",
    description: "Define, revise, or restore a versioned component. Retire an orchestration to resume default scheduling. Tool body: named Python function taking one JSON object (optional role='invariant'|'sensor'|'probe'|'preflight'|'checker'|'digest', readonly=true). Skills/prompts may specify when='invalid_streak>=1'|'no_progress>=2'|'always' for auto-mounting. Orchestration may be // workflow-ts-v1 TypeScript (this Pi host wires afterSettle only, so a solveStep body never runs here), // loop-policy-ts-v1, or declarative policy.",
    parameters: Type.Object({ op: Type.Union([Type.Literal("define"), Type.Literal("redefine"), Type.Literal("restore"), Type.Literal("retire")]),
      kind: componentKinds, name: Type.String(), body: Type.Optional(Type.String()), summary: Type.Optional(Type.String()),
      version: Type.Optional(Type.Number()),
      role: Type.Optional(Type.Union([
        Type.Literal("digest"), Type.Literal("checker"), Type.Literal("preflight"),
        Type.Literal("sensor"), Type.Literal("invariant"), Type.Literal("probe"),
        Type.Literal(""), Type.Null(),
      ])),
      readonly: Type.Optional(Type.Boolean()),
      when: Type.Optional(Type.String()),
      layer: Type.Optional(Type.Union([Type.Literal("L1"), Type.Literal("L2"), Type.Literal("L3"), Type.Literal("L4"), Type.Literal("L5")])),
      scope: Type.Optional(Type.Union([Type.Literal("local"), Type.Literal("run"), Type.Literal("level"), Type.Literal("game")])) }),
    async execute(_id, args) {
      try {
        if (Object.hasOwn(args, "role") && (args.kind !== "tool" || ![null, "", ...TOOL_ROLES].includes(args.role)))
          throw new Error("invalid tool role");
        if (args.op === "retire" && args.kind !== "orchestration") throw new Error("retire is only available for orchestration");
        if (args.kind === "tool" && !prime[0]) throw new Error("Python tool publication requires P1");
        if (args.kind === "tool" && reserved.includes(args.name))
          throw new Error("reserved tool name");
        if (args.kind === "orchestration") {
          if (!prime[2]) throw new Error("orchestration requires P3");
          if (args.op === "retire" && !eligible(components.current("orchestration", args.name))) throw new Error("orchestration is not active");
          const body = args.op === "restore" ? components.read("orchestration", args.name, args.version!).body : args.body ?? "";
          if (isWorkflowSource(body)) {
            await import("./workflow_runtime.ts").then(m => m.compileWorkflow(body));
          } else if (isExecutablePolicy(body)) {
            await compilePolicy(body);
          } else {
            reviewPolicy(body);
          }
          const rejectFormat = isWorkflowSource(body) ? WORKFLOW_FORMAT : isExecutablePolicy(body) ? POLICY_FORMAT : undefined;
          if (args.op !== "restore" && args.op !== "retire" && components.isCandidateRejected("orchestration", args.name, body, 1, undefined, rejectFormat))
            throw new Error("orchestration candidate previously rolled back");
        }
        if (args.kind === "tool") {
          const body = args.op === "restore" ? components.read("tool", args.name, args.version!).body : args.body ?? "";
        }
        const nextLoop = args.kind === "orchestration" && prime[2] && args.op !== "restore" && !isExecutablePolicy(args.body ?? "") && !isWorkflowSource(args.body ?? "")
          ? compileLoopGraph(parseLoopSpec(args.body ?? ""), loop) : undefined;
        const previousOrchestration = args.kind === "orchestration" ? components.current("orchestration", args.name) : undefined;
        const previousTool = args.kind === "tool" ? components.current("tool", args.name) : undefined;
        const restoredTool = args.kind === "tool" && args.op === "restore"
          ? components.read("tool", args.name, args.version!) : undefined;
        const restored = args.op === "restore" ? components.read(args.kind as Kind, args.name, args.version!) : undefined;
        const rawOrchBody = restored?.body ?? args.body ?? "";
        const item = args.op === "retire" ? components.reflect("retire", args.kind as Kind, args.name)
          : await system.publish({ kind: args.kind as Kind, name: args.name, body: rawOrchBody,
            summary: restored?.summary ?? args.summary ?? "", layer: args.layer ?? restored?.layer ?? defaultLayerForCarrier(args.kind as Kind),
            scope: restored?.scope ?? args.scope ?? "run", when: args.when ?? restored?.when, host: restored?._host,
            legacyOrchestration: args.kind === "orchestration" && !isExecutablePolicy(rawOrchBody) && !isWorkflowSource(rawOrchBody) });
        system.activate();
        if (item.kind === "tool") {
          const previousHost = (restoredTool ?? previousTool)?._host;
          const role = Object.hasOwn(args, "role") ? args.role || undefined : roleOf(restoredTool ?? previousTool ?? {});
          const readonlyFlag = Object.hasOwn(args, "readonly")
            ? (args.readonly === true ? true : undefined)
            : previousHost?.auto_scope?.readonly;
          components.refreshHostMeta("tool", item.name, { ...previousHost, binding_state: "bound",
            binding_note: `${item.body}\0${taskPythonRuntimeIdentity().python_version}`,
            auto_scope: { ...previousHost?.auto_scope, role, ...(readonlyFlag ? { readonly: true } : {}) } });
        }
        components.recordChange(item.kind, item.name, cycle, cycle);
        recordProcess({ type: "component_change", kind: item.kind, name: item.name, version: item.version, op: args.op });
        if (item.kind === "memory" && latestCheck?.memory === item.name) latestCheck = undefined;
        if (item.kind === "orchestration" && (!item.retired || loopComponentName === item.name)) {
          latestCompletion = undefined;
          latestMethod = undefined;
          loop = item.retired ? undefined : (isExecutablePolicy(item.body) || isWorkflowSource(item.body)) ? loop : nextLoop ?? compileLoopGraph(parseLoopSpec(item.body), loop);
          loopComponentName = item.retired ? undefined : item.name;
          if (item.retired) activePolicy = undefined;
        }
        if (item.kind === "tool") mountTool(item.name);
        return result(`${item.kind}/${item.name} v${item.version} ${item.retired ? "retired" : "active"}`);
      } catch (error) {
        if (args.kind === "tool") components.recordPublishFailure(args.name, cycle, cycle, String(error));
        return result(String(error), true);
      }
    },
  };
  pi.registerTool(reflectTool);
  pi.registerTool({ name: "search_components", label: "search_components", executionMode: "sequential",
    description: "Find Agent-authored components by terms in their name, summary, and body; read a match for full details.",
    parameters: Type.Object({ query: Type.String(), kind: Type.Optional(componentKinds) }),
    async execute(_id, args) {
      const terms = args.query.toLowerCase().split(/\s+/).filter(Boolean);
      return result(components.list(args.kind as Kind | undefined).filter(item =>
        (prime[1] || item.kind !== "memory") &&
        terms.every(term => `${item.name} ${item.summary} ${item.body}`.toLowerCase().includes(term)))
        .slice(0, 8).map(item => ({ kind: item.kind, name: item.name, version: item.version, summary: item.summary, status: item.status })));
    },
  });
  readTool = { name: "read_component", label: "read_component", executionMode: "sequential",
    description: "Read an active or historical component version, including the full body of a skill. Historical reads do not reactivate dormant components.",
    parameters: Type.Object({ kind: componentKinds, name: Type.String(), version: Type.Optional(Type.Number()) }),
    async execute(_id, args) {
      try {
        if (args.kind === "memory" && !prime[1]) throw new Error("memory requires P2");
        const item = args.version ? components.read(args.kind as Kind, args.name, args.version) : components.current(args.kind as Kind, args.name);
        if (!item || item.retired) throw new Error("component not found");
        components.recordRead(item.kind, item.name, cycle, cycle);
        recordProcess({ type: "component_read", kind: item.kind, name: item.name, version: item.version });
        return result(item);
      } catch (error) { return result(String(error), true); }
    },
  };
  pi.registerTool(readTool);
  pi.registerTool({ name: "consult", label: "consult", executionMode: "sequential",
    description: "Ask the selected model for a single, non-acting clean-context perspective using a saved subagent role and optional Harness slices.",
    parameters: Type.Object({
      name: Type.String(),
      question: Type.String(),
      memories: Type.Optional(Type.Array(Type.String())),
      skills: Type.Optional(Type.Array(Type.String())),
      tools: Type.Optional(Type.Array(Type.String())),
    }),
    async execute(_id, args, signal, _update, ctx) {
      try {
        return result(await consult(args.name, args.question, signal, ctx, {
          memories: args.memories, skills: args.skills, tools: args.tools,
        }));
      } catch (error) { return result(String(error), true); }
    },
  });
  pi.on("before_agent_start", async (event, ctx) => {
    consultContext = ctx;
    const active = components.list();
    const scheduleComponent = prime[2] && loopComponentName ? components.current("orchestration", loopComponentName) : undefined;
    const scheduleContext = `Current review policy: ${JSON.stringify(reviewPolicy(eligible(scheduleComponent) && !isExecutablePolicy(scheduleComponent!.body) && !isWorkflowSource(scheduleComponent!.body) ? scheduleComponent!.body : ""))}`;
    const ws = system.worldState();
    const matchedSkills = system.matchedComponents("skill", ws);
    const matchedPrompts = system.matchedComponents("prompt", ws);
    const matchedIds = new Set([...matchedSkills, ...matchedPrompts].map(item => `${item.kind}/${item.name}`));
    const baseInjected = active.filter(item => (item.kind === "prompt" || prime[1] && item.kind === "memory") && eligible(item) && item.status !== "probation"
      && (!activePolicy || (item.kind === "memory" ? activePolicy.use.memory : activePolicy.use.prompt)
        .some(ref => ref.name === item.name && ref.version === item.version && ref.hash === item.hash)));
    const injectedMap = new Map([...baseInjected, ...matchedSkills, ...matchedPrompts].map(item => [`${item.kind}/${item.name}`, item]));
    const injected = [...injectedMap.values()];
    const inline = scheduleContext + "\n" + injected
      .map(item => {
        const tag = matchedIds.has(`${item.kind}/${item.name}`) && item.when ? ` [auto-mounted when=${item.when}]` : "";
        const body = item.kind === "memory" && item.body.length > 1800 ? `${item.body.slice(0, 1800)}\n[Truncated; read_component for full body]` : item.body;
        return `${item.kind.toUpperCase()} ${item.name} v${item.version}${tag}: ${body}`;
      }).join("\n");
    const candidates = prime[1] ? active.filter(item => item.kind === "memory" && item.status === "probation")
      .map(item => `MEMORY ${item.name} v${item.version} (candidate, verify against current public evidence before use): ${item.body.slice(0, 1800)}${item.body.length > 1800 ? "\n[Truncated; read_component for full body]" : ""}`).join("\n") : "";
    const index = active.filter(item => item.kind !== "memory" && item.kind !== "prompt" && eligible(item))
      .map(item => {
        const role = roleOf(item);
        const probation = item.status === "probation" ? " [probation: cross-instance, unverified; name it to try it]" : "";
        const mode = item.kind === "tool"
          ? (isSensorRole(role) ? " [auto-runs on input/receipt]"
            : isInvariantRole(role) ? " [auto-runs before submission]"
            : " [callable in python]")
          : item.kind === "skill"
            ? (matchedIds.has(`${item.kind}/${item.name}`) ? ` [auto-mounted when=${item.when}]` : " [read_component or harness.run_skill on demand]")
            : "";
        return `${item.kind}/${item.name}@v${item.version}${mode}${probation}: ${item.summary}`;
      }).join("\n");
    const latestAdaptPath = resolve(root, "evolution-latest.json");
    const latestAdapt = existsSync(latestAdaptPath) ? JSON.parse(readFileSync(latestAdaptPath, "utf8")) as {
      sequence?: number; decision?: string; note?: string; mutations?: string[];
      changed_components?: Array<{ kind: string; name: string; version: number; role?: string; summary?: string; retired?: boolean }>;
    } : undefined;
    const adaptChanges = (latestAdapt?.changed_components ?? []).filter(change => change.retired
      || active.some(item => item.kind === change.kind && item.name === change.name && item.version === change.version && eligible(item)));
    const adaptHandoff = latestAdapt && (adaptChanges.length > 0 || (latestAdapt.mutations?.length ?? 0) > 0)
      ? `Latest ADAPT handoff (event ${latestAdapt.sequence ?? "?"}): ${[
        latestAdapt.note ? `note=${latestAdapt.note.slice(0, 120)}` : "",
        ...adaptChanges.map(change => `${change.kind}/${change.name}@v${change.version}${change.role ? `[role=${change.role}]` : ""}${change.retired ? "(retired)" : ""}${change.summary ? `: ${change.summary}` : ""}`),
      ].filter(Boolean).join("; ")}`
      : "";
    const review = active.filter(item => item.status === "probation" || item.status === "contradicted" || item.status === "semantic_suspect")
      .map(item => `${item.kind}/${item.name}@v${item.version}: ${item.status}; read_component for evidence or revision`).join("\n");
    for (const item of injected) {
      components.recordRead(item.kind, item.name, cycle, cycle);
      recordProcess({ type: "component_exposure", kind: item.kind, name: item.name, version: item.version });
      recordProcess({ type: "component_injection", kind: item.kind, name: item.name, version: item.version, injected: true, intervention: true });
    }
    const controls = system.control.getControls();
    const controlHints = [
      controls.phase ? `phase=${controls.phase}` : "",
      controls.verifyBeforeSubmit ? "verifyBeforeSubmit=true" : "",
      controls.effort ? `effort=${controls.effort}` : "",
    ].filter(Boolean);
    const activeWf = system.activeWorkflow();
    const wfLine = `\nActive workflow: ${activeWf.name}@v${activeWf.version}${activeWf.isDefault ? " (default)" : ""}`;
    // Say which workflow entries this host actually runs: a solveStep body is never invoked here.
    const wiringLine = `\nWired by this Pi host: afterSettle only (solveStep is not wired, so a solveStep body never runs here)`;
    return { systemPrompt: `${event.systemPrompt}\n${episodes.render()}\n${system.continuity.render(1200)}\n${renderWorldState(ws, 1200)}\n${renderDiagnosticSummary(system.diagnostics())}\n${inline}${candidates ? `\n${candidates}` : ""}${adaptHandoff ? `\n${adaptHandoff}` : ""}\n${index ? `Available components (read skills on demand):\n${index}` : ""}${review ? `\nComponents needing review (not active):\n${review}` : ""}${prime[2] && loop ? `\nCurrent loop phase: ${controls.phase ?? loop.phase}${loop.goal ? `; goal: ${loop.goal}` : ""}${loop.method ? `; method: ${loop.method}` : ""}` : controls.phase ? `\nCurrent loop phase: ${controls.phase}` : ""}${controlHints.length ? `\nActive loop controls: ${controlHints.join(", ")}` : ""}${wfLine}${wiringLine}${latestCheck ? `\nLatest memory check at public event ${latestCheck.sequence}: ${latestCheck.memory}@v${latestCheck.version} ${latestCheck.status}: ${latestCheck.witness}` : ""}${latestMethod ? `\nAuthor method at public event ${latestMethod.sequence}: ${latestMethod.skill} ${latestMethod.status}${latestMethod.error ? `: ${latestMethod.error}` : `: ${JSON.stringify(latestMethod.output).slice(0, 500)}`}` : ""}${latestCompletion ? `\nAuthor completion check at public event ${latestCompletion.sequence}: ${latestCompletion.tool} ${latestCompletion.status}${latestCompletion.error ? `: ${latestCompletion.error}` : ""}` : ""}${latestRole ? `\n${latestRole.role.toUpperCase()} at public event ${latestRole.sequence}: ${latestRole.tool} ${latestRole.status}${latestRole.error ? `: ${latestRole.error}` : `: ${JSON.stringify(latestRole.output).slice(0, 500)}`}` : ""}` };
  });
  pi.on("context", event => {
    // Only trim at a known public episode boundary. The current query contains the
    // last feedback; the episode index and component evidence remain in the system prompt.
    const settled = episodes.list().at(-1);
    const currentQuery = settled && lastTaskSequence > settled.receiptSequence
      ? event.messages.findLastIndex(message => message.role === "user" &&
          (typeof message.content === "string" ? message.content.includes(options.queryMarker)
            : Array.isArray(message.content) && message.content.some(part =>
              part.type === "text" && part.text.includes(options.queryMarker)))) : -1;
    const source = currentQuery > 0 ? event.messages.slice(currentQuery) : event.messages;
    if (currentQuery > 0) recordProcess({ type: "episode_context_fold", before: event.messages.length,
      after: source.length, settled_receipt: settled?.receiptSequence });
    if (!projectionEnabled) return currentQuery > 0 ? { messages: source } : undefined;
    const messages = source.map(message => {
      const details = message.role === "toolResult" && message.details && typeof message.details === "object"
        && !Array.isArray(message.details) ? message.details : {};
      return message.role === "toolResult" && settledToolCalls.has(message.toolCallId)
        && !message.isError && !("error" in details && details.error)
        && !("environment_error" in details && details.environment_error)
        ? { ...message, details: { ...details, acted: { executed: 1 } } } : message;
    });
    const projected = projection.project(messages, projectionThreshold);
    if (projected.removedChars) writeFileSync(resolve(root, "projection.jsonl"),
      JSON.stringify({ cycle, removed_chars: projected.removedChars }) + "\n", { flag: "a" });
    return { messages: projected.messages };
  });


  const resolveWorkFile = (path: string) => {
    if (typeof path !== "string" || !path || path.includes("\0")) throw new Error("path must be a non-empty work file path");
    const target = resolve(workRoot, path);
    if (target !== workRoot && !target.startsWith(workRoot + sep)) throw new Error("path must stay inside work/");
    if (basename(target).startsWith(".")) throw new Error("hidden work files are not supported");
    return target;
  };

  const workFiles = () => {
    const files: string[] = [];
    const visit = (directory: string) => {
      if (!existsSync(directory)) return;
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const target = resolve(directory, entry.name);
        if (entry.isDirectory()) visit(target);
        else if (entry.isFile() && target.endsWith(".md")) files.push(relative(workRoot, target).replace(/\\/g, "/"));
      }
    };
    visit(workRoot);
    return files.sort();
  };

  pi.registerTool({
    name: "work",
    label: "work",
    description: "Manage your rollout-local cognitive workspace. Use list/read/write/delete for Markdown files under work/. This material survives later task instances in this rollout and is cleared on reset. No files are loaded from the benchmark checkout.",
    executionMode: "sequential",
    parameters: Type.Object({
      op: Type.String({ enum: ["list", "read", "write", "delete"] }),
      path: Type.Optional(Type.String()),
      content: Type.Optional(Type.String()),
    }, { additionalProperties: false }),
    execute: async (_id: string, args: any) => {
      if (args.op === "list") return result({ files: workFiles() });
      const path = resolveWorkFile(args.path);
      if (!path.endsWith(".md")) throw new Error("work files must use the .md extension");
      if (args.op === "read") {
        if (!existsSync(path)) throw new Error("work file not found");
        return result(readFileSync(path, "utf8"));
      }
      if (args.op === "delete") {
        if (!existsSync(path)) throw new Error("work file not found");
        unlinkSync(path);
        return result(`Deleted work/${relative(workRoot, path).replace(/\\/g, "/")}`);
      }
      if (args.op !== "write" || typeof args.content !== "string") throw new Error("write needs string content");
      if (Buffer.byteLength(args.content, "utf8") > FILE_LIMIT) throw new Error(`one work file is limited to ${FILE_LIMIT} bytes`);
      const total = workFiles().reduce((sum, name) => sum + statSync(resolveWorkFile(name)).size, 0);
      const previous = existsSync(path) ? statSync(path).size : 0;
      if (total - previous + Buffer.byteLength(args.content, "utf8") > WORK_LIMIT) throw new Error(`work/ is limited to ${WORK_LIMIT} bytes`);
      mkdirSync(resolve(path, ".."), { recursive: true });
      writeFileSync(path, args.content, "utf8");
      return result(`Saved work/${relative(workRoot, path).replace(/\\/g, "/")}`);
    },
  });

  pi.registerTool({
    name: options.submission.name,
    label: options.submission.name,
    description: "Submit exactly one structured action matching the current task response schema. The task environment executes and scores it.",
    executionMode: "sequential",
    parameters: Type.Object({ action: Type.Record(Type.String(), Type.Any()) }, { additionalProperties: false }),
    execute: async (toolCallId: string, args: any) => {
      if (pendingAction) throw new Error("previous action is awaiting a benchmark receipt");
      const submissionGate = system.control.beforeToolCall({
        name: options.submission.name,
        op: "submit",
        isSubmission: true,
      });
      if (submissionGate.action === "block") {
        return result(submissionGate.reason ?? "verifyBeforeSubmit control requires local verification via python before submission", true);
      }
      const guards = [...components.list("tool").filter(item => (roleOf(item) === "preflight" || roleOf(item) === "invariant") && eligible(item) && item.status !== "probation" && toolSelected(item)),
        ...(activePolicy?.guards?.preflightTools ?? []).map(ref => components.read(ref.kind, ref.name, ref.version))];
      if (guards.length && !prime[0]) return result("preflight requires P1", true);
      for (const guard of [...new Map(guards.map(item => [`${item.kind}/${item.name}@v${item.version}:${item.hash}`, item])).values()]) {
        const current = components.current("tool", guard.name);
        if (!eligible(current) || current.version !== guard.version || current.hash !== guard.hash || !toolSelected(guard))
          return result("preflight tool is not available under the active policy", true);
        const checked = await python.run({ invoke: { name: guard.name, source: guard.body, args: { task: lastTask, draft: args.action, sequence: syncedSequence } } },
          async () => ({ error: "host access is disabled during preflight" }));
        const output = checked.result.value as { ok?: boolean; reason?: string } | undefined;
        const valid = !checked.result.error && output?.ok === true;
        system.append([{ unitId: system.continuity.snapshot().unitId, actor: "system", kind: "bound_use",
          payload: { component: guard, ok: !checked.result.error, output, error: checked.result.error } },
          { unitId: system.continuity.snapshot().unitId, actor: "system", kind: "receipt", provenance: "agent_precheck", payload: { component: guard, valid } }]);
        components.recordInvocation("tool", guard.name, cycle, cycle, { ok: valid, witness: String(checked.result.error ?? output?.reason ?? "") });
        if (!valid) return result(String(checked.result.error ?? output?.reason ?? "preflight rejected"), true);
      }
      await runRole("checker", { task: lastTask, draft: args.action, sequence: syncedSequence }, syncedSequence);
      pendingAction = { id: `action-${++proposalSequence}`, cycle, toolCallId };
      completedActions.set(toolCallId, pendingAction);
      return { content: [{ type: "text", text: "Response submitted. Wait for the next task query and its feedback." }],
        details: { [options.submission.detailsKey]: args.action, action_id: pendingAction.id, acted: { proposed: true } },
        evidence: { arc_action_boundary: true }, terminate: true };
    },
  });
}
