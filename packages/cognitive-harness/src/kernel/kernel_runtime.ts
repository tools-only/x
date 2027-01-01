import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import { EventLog, type KernelEvent } from "./event_log.ts";
import { ContinuityStateStore } from "./continuity_state.ts";
import { FactLedger } from "../fact_ledger.ts";
import { EpisodeStore } from "../episodic_store.ts";
import { LayeredComponents, type Component, type Kind, type ProofResult } from "../arc_layered_components.ts";
import { EvolutionGate, type EvolutionGateOptions, type PublishCandidate } from "./evolution_gate.ts";
import { TrialController, type PredicateEvaluation, type ProvisionalComparison, type SuccessPredicate, type TrialState } from "./trial_controller.ts";
import { PolicyEngine, type PolicyEvent } from "./policy_engine.ts";
import { defaultPolicy } from "./default_policy.ts";
import { evaluateDomainPolicy, isExecutablePolicy } from "../domain_policy.ts";
import { resolvePolicy, isAutoRole, isInvariantRole, isSensorRole, isWorkflowSource, type Policy, type EffectivePolicy, type HostBounds, type LoopView } from "../layered_orchestration_contract.ts";
import { diagnosticSnapshot, renderDiagnosticSummary } from "./diagnostic_snapshot.ts";
import { frictionCounts, type FrictionCount } from "./friction_counts.ts";
import { CAPABILITY_LAYERS, CARRIER_KINDS, type CapabilityLayer, type CarrierKind } from "../capability_model.ts";
import { workspaceToolCandidate, type WorkspaceToolRequest } from "../workspace_tool_bridge.ts";
import type { TaskPythonRuntime } from "../pi_task_python.ts";
import type { DomainAdapter } from "./domain_adapter.ts";
import type { HostPort } from "./host_port.ts";
import { dryRunPolicyCandidate, dryRunToolCandidate, dryRunWorkflowCandidate, extractHistoricalSamples, type DryRunReport, type DryRunSample } from "./dry_run_verifier.ts";
import { ControlPlane, type ControlBudgets } from "./control_plane.ts";
import { matchesWhen, projectWorldState, type WorldStateCheck, type WorldStateSnapshot } from "./world_state.ts";
import { DEFAULT_WORKFLOW_V0, DEFAULT_WORKFLOW_WITHOUT_METHOD, compileWorkflow, executeWorkflow, type WorkflowHandlers, type WorkflowSnapshot } from "./workflow_runtime.ts";
import type { SettleOutcome, WorkflowComponentRef } from "./workflow_abi.ts";
import { compareWorkflowCandidate, type WorkflowReplayResult, type WorkflowReplaySample, type WorkflowTrialDecision } from "./workflow_trial.ts";
import { seedMethodSkill } from "./method_skill.ts";
export type { DomainAdapter, UnitOutcome } from "./domain_adapter.ts";
export type CheckVerdict = { status: "supported" | "counterexample" | "unknown"; witness?: string; explicit: boolean; note?: string };
const VERDICT_SYNONYMS: Record<string, "supported" | "counterexample" | "unknown"> = {
  supported: "supported", support: "supported", pass: "supported", passed: "supported", ok: "supported", true: "supported", holds: "supported", confirmed: "supported",
  counterexample: "counterexample", counter_example: "counterexample", fail: "counterexample", failed: "counterexample", false: "counterexample",
  refuted: "counterexample", contradicted: "counterexample", violated: "counterexample", broken: "counterexample",
  unknown: "unknown", inconclusive: "unknown", error: "unknown", indeterminate: "unknown", pending: "unknown",
};
/**
 * Postel normalization for checker verdicts: a checker answering `{status: "pass"}`,
 * `{result: "failed", reason: ...}` or `{ok: true, witness: ...}` states the same conclusion under
 * another spelling, so the host folds it onto the three-word vocabulary the world state records.
 * A bare `ok` without a witness stays a local signal rather than a conclusion: a verdict has to say
 * what was observed, otherwise the falsifiability of the bound memory would depend on the tool
 * deciding to say "true".
 */
export function normalizeCheckVerdict(value: unknown): CheckVerdict {
  if (typeof value === "string") {
    const trimmed = value.trim();
    const direct = VERDICT_SYNONYMS[trimmed.toLowerCase()];
    if (direct) return { status: direct, explicit: true, ...(trimmed.toLowerCase() !== direct ? { note: `normalized from ${JSON.stringify(trimmed)}` } : {}) };
    const prefixed = /^([a-z_]+)\s*[:\-]\s*(.+)$/is.exec(trimmed);
    const mapped = prefixed ? VERDICT_SYNONYMS[prefixed[1].toLowerCase()] : undefined;
    if (prefixed && mapped) return { status: mapped, witness: prefixed[2].trim(), explicit: true, note: "normalized from string verdict" };
    return { status: "unknown", explicit: false };
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return { status: "unknown", explicit: false };
  const record = value as Record<string, unknown>;
  const listWitness = (rawList: unknown): string | undefined => {
    if (!Array.isArray(rawList)) return undefined;
    const parts = rawList.filter((item): item is string => typeof item === "string").map(item => item.trim()).filter(Boolean);
    return parts.length ? parts.join("; ") : undefined;
  };
  const witness = typeof record.witness === "string" && record.witness.trim() ? record.witness
    : typeof record.reason === "string" && record.reason.trim() ? record.reason
      : typeof record.error === "string" && record.error.trim() ? record.error
        : listWitness(record.problems) ?? listWitness(record.issues) ?? listWitness(record.violations);
  const raw = record.status ?? record.verdict ?? record.result ?? record.outcome;
  const declared = typeof raw === "string" ? VERDICT_SYNONYMS[raw.trim().toLowerCase()] : undefined;
  if (declared) return { status: declared, witness, explicit: true, ...(typeof raw === "string" && raw.trim().toLowerCase() !== declared ? { note: `normalized from ${JSON.stringify(raw)}` } : {}) };
  if (typeof record.ok === "boolean" && witness)
    return { status: record.ok ? "supported" : "counterexample", witness, explicit: true, note: `normalized from ok=${record.ok}` };
  if (typeof record.ok === "boolean")
    return { status: "unknown", witness: `checker returned only a local boolean (${record.ok ? "true" : "false"})`, explicit: false };
  return { status: "unknown", witness, explicit: false };
}
/** Per-version active sequence windows, one producer for every per-version comparison. */
function publicationWindows(events: readonly KernelEvent[]): Map<string, { startSeq: number; endSeq: number }> {
  // Compute per-version active sequence windows [startSeq, endSeq] from publication events so
  // outcomes occurring after a version is superseded or retired never count toward it.
  const windows = new Map<string, { startSeq: number; endSeq: number }>();
  const openByFamily = new Map<string, string>();
  for (const event of events) {
    if (event.kind !== "publication") continue;
    const p = event.payload as Partial<Component> & { retired?: boolean };
    if (typeof p?.kind !== "string" || typeof p?.name !== "string" || typeof p?.version !== "number") continue;
    const key = `${p.kind}/${p.name}@v${p.version}`;
    const family = `${p.kind}/${p.name}`;
    if (p.retired === true) {
      const win = windows.get(key);
      if (win) win.endSeq = Math.min(win.endSeq, event.seq);
      else windows.set(key, { startSeq: event.seq, endSeq: event.seq });
      const openKey = openByFamily.get(family);
      if (openKey) {
        const openWin = windows.get(openKey);
        if (openWin) openWin.endSeq = Math.min(openWin.endSeq, event.seq);
        openByFamily.delete(family);
      }
    } else {
      const openKey = openByFamily.get(family);
      if (openKey && openKey !== key) {
        const openWin = windows.get(openKey);
        if (openWin) openWin.endSeq = Math.min(openWin.endSeq, event.seq);
      }
      const existing = windows.get(key);
      windows.set(key, { startSeq: existing ? Math.min(existing.startSeq, event.seq) : event.seq, endSeq: existing?.endSeq ?? Infinity });
      openByFamily.set(family, key);
    }
  }
  return windows;
}

export type ComponentAttribution = {
  ref: string; hash?: string; trial_status?: string; shown: number; used_explicit: number; used_automatic: number;
  reads: number; invocations: number; invocations_manual: number; invocations_automatic: number; interventions: number; action_producing: number;
  outcomes_after: number; valid_after: number; baseline_score: number | null; score_first: number | null;
  score_last: number | null; score_delta: number | null;
  best_before: number | null; best_after: number | null; best_delta: number | null;
  rel_best_delta: number | null; rel_score_delta: number | null;
  predicate_declared?: boolean;
  predicate_evaluation?: PredicateEvaluation;
  provisional_comparison?: ProvisionalComparison;
  elapsed_ms: number | null;
  used_units?: Array<{ unit: number; valid: boolean; score: number | null; score_delta: number | null }>;
};

export function createSelfEvolutionSystem(options: {
  adapter: DomainAdapter; host?: HostPort; runDir: string; storeDir?: string; components?: LayeredComponents;
  allowedLayers?: readonly CapabilityLayer[]; allowedCarriers?: readonly CarrierKind[];
  trialWindow?: number; trialBaselineScore?: number; advisoryTrials?: boolean; failFastOnError?: boolean;
  workflowTrial?: { sampleVersion: string; samples: WorkflowReplaySample[]; replay: (workflowSource: string, sample: WorkflowReplaySample) => Promise<WorkflowReplayResult> };
  enforceUsageForRevise?: "always" | "after_exposure" | "off";
  objectiveCompleted?: () => boolean;
  runTool?: (item: Component, args: unknown) => Promise<unknown>;
  /** The host runs sensor/digest tools itself, so running them on input/receipt here would execute each twice. */
  hostRunsSensors?: boolean;
  toolAllowed?: (item: Component) => boolean;
  dryRun?: { enabled?: boolean; buildToolArgs?: (sample: DryRunSample) => unknown; validatePolicy?: (effective: EffectivePolicy) => void };
  controlBudgets?: ControlBudgets;
  /** Optional host-owned EpisodeStore so continuity references the live episode log rather than an unused default path. */
  episodes?: EpisodeStore;
  /** Seeds the fixed, domain-neutral method prior once per run dir (idempotent through component lineage). */
  seedMethodSkill?: boolean;
  /** Host-level on_events schedule (as passed in the request), distinct from the adapter default cadence. */
  onEventsSchedule?: { mode?: string; everyNUnits?: number; onEvents?: string[] };
  /** Grouping key for events appended without a requestId; component attribution drops unkeyed events. */
  unitRequestId?: (unitId: number) => string;
  openedBy?: EvolutionGateOptions["openedBy"];
}) {
  mkdirSync(options.runDir, { recursive: true });
  const log = new EventLog(join(options.runDir, "events.jsonl"));
  const facts = new FactLedger(join(options.runDir, "facts.json"));
  const episodes = options.episodes ?? new EpisodeStore(join(options.runDir, "episodes.json"));
  const continuity = new ContinuityStateStore(join(options.runDir, "continuity-state.json"), { facts, episodes });
  for (const event of log.list()) continuity.fold(event);
  const store = options.components ?? new LayeredComponents(join(options.runDir, "components"));
  const library = options.storeDir ? new LayeredComponents(join(options.storeDir, "components")) : undefined;
  const fresh = !existsSync(join(options.runDir, "trial-state.json"));
  if (fresh && library && library.root !== store.root) library.exportLibraryTo(store);
  // Opt-in fixed prior: the same method contract the default workflow's plan stage asks for, carried as a
  // component so the agent can revise or retire it. Idempotent through lineage, so verdicts survive restarts.
  const seededMethod = options.seedMethodSkill
    && (options.allowedCarriers ?? CARRIER_KINDS).includes("skill")
    && (options.allowedLayers ?? CAPABILITY_LAYERS).includes("L4")
    ? seedMethodSkill(store) : undefined;
  // The only definition of "the host made this use, not the agent": every counter reads it.
  const automaticUse = (payload: Record<string, unknown>) => payload.automatic === true
    || payload.trigger === "automatic"
    || payload.invocation_mode === "automatic"
    || payload.via === "workflow" || payload.via === "workflow_step"
    || (payload.via === "precheck" && payload.trigger !== "requested");
  const componentUsage = (kind: Kind, name: string) => {
    const head = store.current(kind, name);
    let uses = 0, shown = 0, currentUses = 0, currentShown = 0, automaticUses = 0, currentAutomaticUses = 0;
    const refsIn = (event: KernelEvent): Array<Partial<Component>> => {
      const one = event.payload.component as Partial<Component> | undefined;
      const many = event.payload.components as Array<Partial<Component>> | undefined;
      return one ? [one] : Array.isArray(many) ? many : [];
    };
    const isCurrent = (ref: Partial<Component>) => Boolean(head && ref.version === head.version && ref.hash === head.hash);
    for (const event of log.list()) {
      const refs = refsIn(event).filter(ref => ref.kind === kind && ref.name === name);
      if (!refs.length) continue;
      if (event.kind === "component_exposure" && event.actor !== "review") {
        shown++;
        if (refs.some(isCurrent)) currentShown++;
      } else if (
        (kind === "skill" && event.actor !== "review" && (event.kind === "bound_use" || event.kind === "component_read"))
        || ((kind === "tool" || kind === "subagent") && event.kind === "bound_use")
        || (!["skill", "tool", "subagent"].includes(kind) && (event.kind === "bound_use" || (event.kind === "component_read" && event.actor !== "review")))
      ) {
        if (automaticUse(event.payload)) {
          // Automatic workflow/precheck reads are visible usage, not explicit calls.
          automaticUses++;
          if (refs.some(isCurrent)) currentAutomaticUses++;
          if (event.kind !== "component_read") {
            uses++;
            if (refs.some(isCurrent)) currentUses++;
          }
        } else {
          uses++;
          if (refs.some(isCurrent)) currentUses++;
        }
      }
    }
    return { uses, shown, currentUses, currentShown, automaticUses, currentAutomaticUses };
  };
  const control = new ControlPlane({ budgets: options.controlBudgets, log });
  const dryRunReports = new Map<string, DryRunReport>();
  const gate = new EvolutionGate(store, { allowedLayers: options.allowedLayers ?? CAPABILITY_LAYERS,
    allowedCarriers: options.allowedCarriers ?? CARRIER_KINDS,
    componentUsage,
    openedBy: options.openedBy,
    enforceUsageForRevise: options.enforceUsageForRevise ?? "off",
    objectiveCompleted: () => Boolean(options.objectiveCompleted?.()
      || log.list().some(event => event.kind === "unit_outcome" && event.provenance === "evaluator" && event.payload.done === true)),
    validate: async candidate => {
      const reportKey = `${candidate.kind}/${candidate.name}`;
      dryRunReports.delete(reportKey);
      const adapterCheck = await options.adapter.validateCandidate?.(candidate, log);
      if (adapterCheck && !adapterCheck.ok) return adapterCheck;
      if (options.dryRun?.enabled) {
        if (candidate.kind === "tool" && options.runTool) {
          const resolveArtifact = options.adapter.resolveArtifact
            ? (hash: string) => options.adapter.resolveArtifact!(hash)
            : undefined;
          const report = await dryRunToolCandidate({
            candidate,
            log,
            runTool: options.runTool,
            buildArgs: options.dryRun.buildToolArgs,
            resolveArtifact,
          });
          dryRunReports.set(reportKey, report);
          if (!report.ok) return { ok: false, reason: report.reason };
          const historical = extractHistoricalSamples(log, 2, { resolveArtifact });
          if (report.samplesTested > 0 && (report.caughtFailures ?? 0) > 0
            && report.falsePositives === 0 && report.missedFailures === 0
            && historical.positives.length > 0 && historical.negatives.length > 0)
            return { ok: true, dryRunProof: { outcome: "supported" as const,
              evidenceRefs: [...historical.positives, ...historical.negatives].map(sample => sample.sourceRef!),
              witness: `initial dry-run discriminated ${report.samplesTested} historical samples` } };
        } else if (candidate.kind === "orchestration" && isWorkflowSource(candidate.body)) {
          const report = await dryRunWorkflowCandidate({
            candidate,
            snapshot: buildWorkflowSnapshot(),
          });
          dryRunReports.set(reportKey, report);
          if (!report.ok) return { ok: false, reason: report.reason };
        } else if (candidate.kind === "orchestration" && isExecutablePolicy(candidate.body)) {
          const report = await dryRunPolicyCandidate({
            candidate,
            log,
            eligible: live(),
            bounds: bounds(),
            tempDir: options.runDir,
            validateEffective: options.dryRun.validatePolicy,
          });
          dryRunReports.set(reportKey, report);
          if (!report.ok) return { ok: false, reason: report.reason };
        }
      }
      return { ok: true };
    } });
  const trials = new TrialController({ store, window: options.trialWindow, advisoryOnly: options.advisoryTrials, failFastOnError: options.failFastOnError });
  const trialPath = join(options.runDir, "trial-state.json");
  const saved = existsSync(trialPath) ? JSON.parse(readFileSync(trialPath, "utf8")) as { trial?: TrialState; trials?: TrialState[]; pending: Component[]; unused?: Record<string, number> } : undefined;
  trials.hydrate(saved?.trials ?? saved?.trial);
  trials.hydrateUnused(saved?.unused);
  const automaticComponent = (item: Component) => item.kind === "prompt"
    || item.kind === "orchestration"
    || Boolean(item._host?.auto_scope?.role && isAutoRole(item._host.auto_scope.role))
    || (item.kind === "skill" && Boolean(item.when));
  let pending = saved?.pending ?? (fresh ? store.list().filter(item => item.scope === "library" && item.status === "probation" && automaticComponent(item)) : []);
  const persistTrial = () => {
    writeFileSync(`${trialPath}.tmp`, JSON.stringify({ trial: trials.current(), trials: trials.exportTrials(), pending, unused: trials.exportUnused() }));
    renameSync(`${trialPath}.tmp`, trialPath);
  };
  const syncLibraryCounterexample = (item: Component) => {
    if (!library || library.root === store.root || !item._host?.proof?.counterexample) return;
    const durable = library.current(item.kind, item.name);
    if (durable?.version !== item.version || durable.hash !== item.hash) return;
    const counterexample = item._host.proof.counterexample;
    library.recordProof(item.name, { ...counterexample, evidenceRefs: counterexample.evidenceRefs.map(ref =>
      ref.startsWith("events.jsonl#") ? `${resolve(log.filePath)}${ref.slice("events.jsonl".length)}` : ref) });
    library.updateLineageVerdict(item.kind, item.name, item.version, "epistemic_falsified");
  };
  const append = (events: Array<Omit<KernelEvent, "seq" | "ts">>) => events.map(event => {
    const saved = log.append(options.unitRequestId ? { ...event, requestId: event.requestId ?? options.unitRequestId(event.unitId) } : event);
    continuity.fold(saved);
    return saved;
  });
  // Withholding a pending component until the activation boundary is what keeps an automatic one
  // (sensor/digest/preflight/prompt/orchestration/when-skill) from taking effect mid-unit. A component
  // that is pending only because it declares a success_predicate is not auto-mounted by anything, so
  // the same exclusion bought no boundary guarantee and only made it uncallable in the unit that
  // created it — the publisher could not try out what it had just written (P-6).
  const live = () => store.list().filter(item => !["dormant", "contradicted", "quarantined", "variant_broken"].includes(item.status ?? "")
    && !pending.some(ref => ref.kind === item.kind && ref.name === item.name && ref.hash === item.hash
      && automaticComponent(ref)));
  // live() is in the order names were first published, which a revision never moves; recency is only in the log.
  const latestOrchestration = (accepts: (body: string) => boolean): Component | undefined => {
    const candidates = live().filter(item => item.kind === "orchestration" && accepts(item.body));
    if (candidates.length < 2) return candidates[0];
    const events = log.list();
    // Matched by name, not by version: a trial rollback restores through the store directly, so the
    // restored head carries neither event and would otherwise lose its standing to any activated rival.
    // Candidates are one head per name, and live() withholds an unactivated automatic one, so this cannot
    // borrow standing from a version that never took effect.
    const lastSeq = (kind: "activation" | "publication", item: Component) => events.findLast(event => {
      const ref = (kind === "activation" ? event.payload.component : event.payload) as Partial<Component> | undefined;
      return event.kind === kind && ref?.kind === item.kind && ref.name === item.name;
    })?.seq ?? 0;
    return candidates.map(item => ({ item, activated: lastSeq("activation", item), published: lastSeq("publication", item) }))
      .sort((a, b) => a.activated - b.activated || a.published - b.published || a.item.version - b.item.version
        || (a.item.name < b.item.name ? -1 : 1))
      .at(-1)!.item;
  };
  if (seededMethod) append([{ unitId: continuity.snapshot().unitId, actor: "system", kind: "publication", payload: { ...seededMethod } }]);
  const syncCapabilities = () => continuity.setCapabilities(store.list().map(item => ({ kind: item.kind, name: item.name, version: item.version, hash: item.hash,
    layer: item.layer ?? "L1", status: item.status ?? "active", role: item._host?.auto_scope?.role as string | undefined,
    verification: item.kind === "memory" ? item._host?.proof?.counterexample ? "counterexample" : item._host?.proof?.outcome ?? "unverified" : undefined })));
  const buildWorkflowSnapshot = (noProgressStreak?: number): WorkflowSnapshot => {
    const ws = projectWorldState({ log, continuity: continuity.snapshot(), store, phase: control.getControls().phase, noProgressStreak });
    const items = live();
    const refs: WorkflowComponentRef[] = items.map(item => {
      const rawRole = item._host?.auto_scope?.role;
      const role = item.kind === "tool"
        ? (isInvariantRole(rawRole) ? "invariant" : isSensorRole(rawRole) ? "sensor" : "probe")
        : (typeof rawRole === "string" ? rawRole : undefined);
      return {
        kind: item.kind,
        name: item.name,
        version: item.version,
        hash: item.hash,
        ...(item.layer ? { layer: item.layer } : {}),
        ...(role ? { role } : {}),
        ...(item._host?.auto_scope?.readonly === true ? { readonly: true } : {}),
        ...(item.when ? { when: item.when } : {}),
        ...(item.summary ? { summary: item.summary } : {}),
      };
    });
    return {
      state: ws,
      components: refs,
      matched: {
        skill: items.filter(item => item.kind === "skill" && matchesWhen(item.when, ws)).map(item => item.name),
        prompt: items.filter(item => item.kind === "prompt" && matchesWhen(item.when, ws)).map(item => item.name),
      },
    };
  };
  const activate = () => {
    const numericMap = (raw: unknown): Record<string, number> | undefined => {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
      const entries = Object.entries(raw as Record<string, unknown>)
        .filter((e): e is [string, number] => typeof e[1] === "number" && Number.isFinite(e[1]));
      return entries.length > 0 ? Object.fromEntries(entries) : undefined;
    };
    const validOutcomes = log.list()
      .filter(event => event.kind === "unit_outcome" && event.provenance === "evaluator" && event.payload.valid === true);
    const validScores = validOutcomes
      .map(event => event.payload.score)
      .filter((value): value is number => typeof value === "number" && Number.isFinite(value));
    const bestBefore = validScores.length > 0 ? Math.max(...validScores) : undefined;
    const latestValidPayload = validOutcomes.at(-1)?.payload as Record<string, unknown> | undefined;
    const baselineMetrics = numericMap(latestValidPayload?.receiptMetrics);
    const baselineBreakdown = numericMap(latestValidPayload?.publicBreakdown);
    for (const item of pending) {
      const head = store.current(item.kind, item.name);
      if (head?.version !== item.version || head.hash !== item.hash) continue;
      const score = options.trialBaselineScore ?? continuity.snapshot().operational.latestAuthoritativeOutcome?.score;
      const predicate = item._host?.success_predicate as SuccessPredicate | undefined;
      const trial = trials.activate(item, continuity.snapshot().unitId, {
        baselineScore: typeof score === "number" ? score : undefined,
        // The whole prior series, not just its last point: the predicate anchors on as many prior
        // observations as the window will produce, so that it compares like with like. Skipped when
        // a caller pinned trialBaselineScore, whose chosen baseline is not ours to widen.
        ...(options.trialBaselineScore === undefined && validScores.length > 0 ? { baselineScores: validScores } : {}),
        bestBefore,
        ...(baselineMetrics ? { baselineMetrics } : {}),
        ...(baselineBreakdown ? { baselineBreakdown } : {}),
        ...(predicate ? { predicate } : {}),
      });
      append([{ unitId: continuity.snapshot().unitId, actor: "system", kind: "activation", payload: { component: item, superseded: trial.status === "superseded" } }]);
    }
    pending = [];
    persistTrial();
    syncCapabilities();
  };
  const description = options.adapter.describe();
  const nativeNames = description.nativeTools.map(tool => typeof tool === "string" ? tool : String((tool as { name?: string }).name ?? "")).filter(Boolean);
  const bounds = (): HostBounds => ({ nativeAllowed: nativeNames, nativeRequired: [], componentsAllowed: live().filter(item => item.kind === "tool").map(item => item.name),
    maxActionsPerPass: Number(description.budgets.maxActionsPerPass ?? 10000), maxActionsPerCall: Number(description.budgets.maxActionsPerCall ?? 10000),
    remainingPassActions: continuity.snapshot().budgets.actionsLeft ?? Number(description.budgets.maxActionsPerPass ?? 10000) });
  const inherit = (policy: Policy) => ({ ...policy, use: { ...policy.use,
    prompt: policy.use.prompt ?? live().filter(item => item.kind === "prompt").map(item => item.name),
    memory: policy.use.memory ?? live().filter(item => item.kind === "memory").map(item => item.name),
    skill: policy.use.skill ?? live().filter(item => item.kind === "skill").map(item => item.name),
    subagent: { offer: policy.use.subagent?.offer ?? live().filter(item => item.kind === "subagent").map(item => item.name) } } });
  let effective: EffectivePolicy = resolvePolicy(inherit(defaultPolicy), live(), bounds());
  let explicitOnEventsBackoffOff = false;
  let policyEventId = log.list().length;
  let policyContext: { source?: Component; view?: LoopView; bounds?: HostBounds; validate?: (effective: EffectivePolicy) => void } | undefined;
  const policies = new PolicyEngine({ ...defaultPolicy, evolution: description.defaultEvolution }, async event => {
    const source = policyContext?.source ?? latestOrchestration(isExecutablePolicy);
    let policy: Policy = { ...defaultPolicy, evolution: description.defaultEvolution };
    if (source) {
      const state = continuity.snapshot(), outcome = state.operational.latestAuthoritativeOutcome;
      const view: LoopView = { level: state.unitId, pass: state.unitId, unitIndex: state.unitId,
        lastPass: { failures: outcome?.valid === false ? 1 : 0, no_progress: false, new_states: 0, completed: outcome?.valid ?? false },
        budget: { actionsLeft: state.budgets.actionsLeft ?? 10000, passActionsLeft: state.budgets.actionsLeft ?? 10000, timeLeftMs: state.budgets.wallLeftMs ?? 10000 }, components: live(), outputs: {} };
      effective = await evaluateDomainPolicy({ body: source.body, source, eventId: ++policyEventId, eventKind: event.kind,
        view: policyContext?.view ?? view, statePath: join(options.runDir, "policy-state.json"), eligible: live(), bounds: policyContext?.bounds ?? bounds(), onPolicy: value => { policy = value; } });
    } else effective = resolvePolicy(inherit(policy), live(), bounds());
    policyContext?.validate?.(effective);
    const evolution = policy.evolution ?? description.defaultEvolution;
    // The host's default on_events schedule keeps its exponential no_progress cooldown; a caller
    // that supplies its own on_events schedule (request default_evolution) turns backoff off.
    explicitOnEventsBackoffOff = Boolean(evolution?.mode === "on_events" && !source && options.onEventsSchedule === undefined);
    return evolution === undefined ? policy : { ...policy, evolution };
  }, log.list().filter(event => event.kind === "review" && (event.payload.event as PolicyEvent | undefined)?.kind === "unit_closed").length);
  const recordPublication = (result: { item: Component; unchanged: boolean }) => {
    if (result.unchanged) return result.item;
    append([{ unitId: continuity.snapshot().unitId, actor: "system", kind: "publication", payload: { ...result.item } }]);
    if (!result.item.retired && result.item._host?.auto_scope?.role)
      trials.resetUnused(result.item.kind, result.item.name);
    if (!result.item.retired && (automaticComponent(result.item) || Boolean(result.item._host?.success_predicate))) pending.push(result.item);
    if (!result.item.retired && result.item.scope === "library" && !automaticComponent(result.item) && library && library.root !== store.root)
      store.promoteToLibrary(result.item.kind, result.item.name, result.item.version, result.item.hash, library);
    persistTrial(); syncCapabilities();
    return result.item;
  };
  let policySource: Component | undefined;
  const toolAllowed = (item: Component) => (!options.allowedCarriers || options.allowedCarriers.includes("tool"))
    && (options.toolAllowed?.(item) ?? true)
    && (!policySource || store.current(policySource.kind, policySource.name)?.hash !== policySource.hash
      || effective.use.tools.componentAllow.some(ref => ref.name === item.name && ref.version === item.version && ref.hash === item.hash));
  const invoke = async (item: Component, args: unknown, requestId?: string, host?: { automatic: true; standing?: true }) => {
    const started = Date.now();
    let output: unknown, error: string | undefined;
    try {
      const current = live().find(candidate => candidate.kind === item.kind && candidate.name === item.name);
      if (!options.runTool || current?.version !== item.version || current?.hash !== item.hash || !toolAllowed(item))
        throw Error(`tool/${item.name} is unavailable`);
      output = await options.runTool(item, args);
    } catch (caught) { error = String(caught); }
    const [event] = append([{ unitId: continuity.snapshot().unitId, requestId, actor: "system", kind: "bound_use",
      payload: { component: item, ok: !error, output, error, elapsed_ms: Date.now() - started, ...host } }]);
    store.recordInvocation(item.kind, item.name, 0, continuity.snapshot().unitId, { ok: !error, witness: error });
    return { output, error, event };
  };
  const automatic = async (raw: unknown, events: KernelEvent[], verify: boolean) => {
    if (!options.runTool) return events;
    const requestId = raw && typeof raw === "object" && "requestId" in raw && typeof raw.requestId === "string"
      ? raw.requestId : undefined;
    // `receipt` is always present in the call arguments: null on the input phase, the last event
    // payload on the receipt phase. A component that reads args["receipt"] should not have to know
    // which phase it is running in, and `args.get("receipt")` never KeyErrors.
    const args = { ...(raw && typeof raw === "object" ? raw : {}), raw, sequence: continuity.snapshot().unitId,
      receipt: verify ? (events.at(-1)?.payload ?? raw) : null };
    const sensors = options.hostRunsSensors ? []
      : live().filter(item => item.kind === "tool" && isSensorRole(item._host?.auto_scope?.role) && toolAllowed(item));
    for (const item of sensors) {
      const result = await invoke(item, args, requestId, { automatic: true, standing: true });
      if (!result.error && result.output && typeof result.output === "object" && !Array.isArray(result.output)) {
        continuity.recordDigest(`tool/${item.name}@v${item.version}:${item.hash}`, JSON.stringify(result.output), result.event.seq);
        append([
          { unitId: continuity.snapshot().unitId, requestId, actor: "system", kind: "observation", payload: { component: item, output: result.output } },
          { unitId: continuity.snapshot().unitId, requestId, actor: "system", kind: "receipt", payload: { component: item, changed_action: true } },
        ]);
      }
    }
    if (verify && (!options.allowedCarriers || options.allowedCarriers.includes("memory"))) {
      for (const memory of live().filter(item => item.kind === "memory" && Object.keys(item.verify ?? {}).length > 0)) {
        const witnesses: string[] = [], evidenceRefs: string[] = [];
        const checks: WorldStateCheck[] = [];
        for (const check of Object.values(memory.verify!)) {
          const tool = check.startsWith("check:tool:") ? live().find(item => item.kind === "tool" && item.name === check.slice(11) && toolAllowed(item)) : undefined;
          const checker = tool ? `tool/${tool.name}@v${tool.version}:${tool.hash}` : `${check}@unavailable`;
          const target = `memory/${memory.name}@v${memory.version}:${memory.hash}`;
          if (!tool) {
            witnesses.push(`${check} unavailable`);
            // A declared check that never ran is recorded as missing coverage, not as a conclusion.
            checks.push({ checker, target, result: "unknown", witness: `${check} unavailable`,
              coverage: { evidenceRefs: [], complete: false } });
            continue;
          }
          const checkArgs = {
            ...args,
            body: memory.body,
            summary: memory.summary,
            memory: { name: memory.name, version: memory.version, body: memory.body, summary: memory.summary, status: memory.status },
          };
          // Not standing: the call is made on the memory's behalf.
          const result = await invoke(tool, checkArgs, requestId, { automatic: true });
          const ref = `events.jsonl#${result.event.seq}`;
          evidenceRefs.push(ref);
          // Only an explicit conclusion from the checker counts, under whatever spelling it used
          // (`pass`/`failed`/`holds` are the same three-word verdict the world state records). A bare
          // boolean `ok` is a local signal, not a verdict, so it stays `unknown` with its witness.
          const verdict = result.error ? { status: "unknown" as const, witness: String(result.error), explicit: false }
            : normalizeCheckVerdict(result.output);
          const declared = verdict.explicit;
          const status: WorldStateCheck["result"] = verdict.status;
          const witness = String(verdict.witness
            ?? (typeof (result.output as { ok?: boolean } | undefined)?.ok === "boolean"
              ? `checker ${tool.name} returned only a local boolean (${(result.output as { ok: boolean }).ok ? "true" : "false"})`
              : `${tool.name} returned no conclusion`));
          witnesses.push(witness);
          checks.push({ checker, target, result: status, witness,
            coverage: { evidenceRefs: [ref], complete: Boolean(!result.error && declared) } });
        }
        // A verdict needs every declared check to have produced an explicit conclusion with evidence.
        const complete = checks.length > 0 && checks.every(check => check.coverage.complete && check.result !== "unknown");
        const outcome: ProofResult["outcome"] = !complete
          ? "unknown"
          : checks.some(check => check.result === "counterexample") ? "counterexample" : "supported";
        const proof: ProofResult = { outcome, evidenceRefs, witness: witnesses.join("; ") };
        const before = store.current(memory.kind, memory.name)?.status;
        store.recordProof(memory.name, proof);
        const proved = store.current(memory.kind, memory.name);
        if (proved) syncLibraryCounterexample(proved);
        const [event] = append([{ unitId: continuity.snapshot().unitId, requestId, actor: "system", kind: "receipt", provenance: "agent_precheck",
          payload: { component: memory, proof, checks, intervention: evidenceRefs.length > 0,
            changed_action: before !== proved?.status } }]);
        if (outcome === "counterexample") facts.record({ scope: "run", kind: "refuted", key: `memory-${memory.name}`,
          text: proof.witness || "check returned a counterexample", step: event.seq, sourceRef: `events.jsonl#${event.seq}`,
          evidenceRefs, refutes: [`memory/${memory.name}@v${memory.version}:${memory.hash}`] });
      }
    }
    syncCapabilities();
    return events;
  };
  const publishRaw = async (candidate: PublishCandidate) => recordPublication(await gate.publish(candidate));
  const componentAttribution = (limit = 8): ComponentAttribution[] => {
    type Row = ComponentAttribution & { _key: string; _hash: string; _anchorSeq?: number; _endSeq: number; _anchorTs?: number; _lastSeq: number; _baseline?: number; _bestBefore?: number; _bestAfter?: number; _first?: number; _scores: number[];
      _usedUnitIds: Set<number>; _usedUnits: NonNullable<ComponentAttribution["used_units"]> };
    const events = log.list();
    const windows = publicationWindows(events);
    const rows = new Map<string, Row>();
    const rowFor = (ref: Partial<Component>, seq: number, ts: string) => {
      const key = `${String(ref.kind)}/${String(ref.name)}@v${String(ref.version)}`;
      let row = rows.get(key);
      if (!row) {
        const win = windows.get(key);
        row = { _key: key, _hash: String(ref.hash ?? ""), ref: key, shown: 0, used_explicit: 0, used_automatic: 0,
          reads: 0, invocations: 0, invocations_manual: 0, invocations_automatic: 0, interventions: 0, action_producing: 0,
          outcomes_after: 0, valid_after: 0, baseline_score: null, score_first: null, score_last: null, score_delta: null,
          best_before: null, best_after: null, best_delta: null, rel_best_delta: null, rel_score_delta: null,
          elapsed_ms: null, _anchorSeq: win?.startSeq, _endSeq: win?.endSeq ?? Infinity,
          _lastSeq: seq, _scores: [], _usedUnitIds: new Set(), _usedUnits: [] };
        rows.set(key, row);
      }
      if (!row._hash && ref.hash) row._hash = String(ref.hash);
      row._lastSeq = Math.max(row._lastSeq, seq);
      if (row._anchorSeq === undefined || seq < row._anchorSeq) {
        row._anchorSeq = seq;
        row._anchorTs = Date.parse(ts);
      } else if (row._anchorTs === undefined) {
        row._anchorTs = Date.parse(ts);
      }
      return row;
    };
    for (const event of events) {
      if (event.actor === "review") continue;
      const refs = event.payload.component ? [event.payload.component as Partial<Component>]
        : Array.isArray(event.payload.components) ? event.payload.components as Array<Partial<Component>> : [];
      for (const ref of refs) {
        if (!ref || typeof ref !== "object" || typeof ref.kind !== "string" || typeof ref.name !== "string" || typeof ref.version !== "number") continue;
        if (event.kind === "component_exposure") {
          const row = rowFor(ref, event.seq, event.ts);
          row.shown++;
        } else if (event.kind === "component_read") {
          const row = rowFor(ref, event.seq, event.ts);
          row.reads++;
          if (automaticUse(event.payload)) row.used_automatic++;
          else row.used_explicit++;
          if (typeof event.unitId === "number" && Number.isFinite(event.unitId)) row._usedUnitIds.add(event.unitId);
        } else if (event.kind === "bound_use" && event.payload.ok !== false) {
          const row = rowFor(ref, event.seq, event.ts);
          row.invocations++;
          if (automaticUse(event.payload)) { row.invocations_automatic++; row.used_automatic++; }
          else { row.invocations_manual++; row.used_explicit++; }
          if (event.payload.intervened === true || event.payload.action_producing === true) {
            row.interventions++;
            row.action_producing++;
          }
          if (typeof event.unitId === "number" && Number.isFinite(event.unitId)) row._usedUnitIds.add(event.unitId);
        } else if (event.kind === "receipt" && event.payload.control_consumption === true) {
          const row = rowFor(ref, event.seq, event.ts);
          row.invocations++;
          row.invocations_automatic++;
          row.used_automatic++;
          if (event.payload.changed_action === true) {
            row.interventions++;
            row.action_producing++;
          }
          if (typeof event.unitId === "number" && Number.isFinite(event.unitId)) row._usedUnitIds.add(event.unitId);
        }
      }
    }
    let latestValidScore: number | undefined;
    // Only evaluator-provenance outcomes count: host-stamped receipts include ungraded
    // proposals, which would otherwise enter used_units/outcomes as valid:false.
    for (const event of events) {
      if (event.kind !== "unit_outcome" || event.provenance !== "evaluator") continue;
      const payload = event.payload as Record<string, unknown>;
      const score = typeof payload.score === "number" && Number.isFinite(payload.score) ? payload.score : undefined;
      const valid = payload.valid === true;
      const delta = valid && score !== undefined && latestValidScore !== undefined ? Number((score - latestValidScore).toFixed(6)) : null;
      for (const row of rows.values()) {
        if (row._usedUnitIds.has(event.unitId) && event.seq <= row._endSeq) {
          row._usedUnits.push({ unit: event.unitId, valid, score: score ?? null, score_delta: delta });
        }
      }
      if (valid && score !== undefined) latestValidScore = score;
      for (const row of rows.values()) {
        if (row._anchorSeq === undefined) continue;
        if (event.seq < row._anchorSeq) {
          if (score !== undefined) {
            row._baseline = score;
            if (valid) row._bestBefore = row._bestBefore === undefined ? score : Math.max(row._bestBefore, score);
          }
        } else if (event.seq <= row._endSeq) {
          row.outcomes_after++;
          if (valid) row.valid_after++;
          if (score !== undefined) {
            row._scores.push(score);
            if (valid) row._bestAfter = row._bestAfter === undefined ? score : Math.max(row._bestAfter, score);
          }
        }
      }
    }
    const trialByKey = new Map(trials.all().map(trial => [`${trial.kind}/${trial.name}@v${trial.version}`, trial]));
    for (const [key, trial] of trialByKey) {
      const existing = rows.get(key);
      if (existing) {
        existing.trial_status = trial.status;
        if (trial.predicate) existing.predicate_declared = true;
        if (trial.predicateEvaluation) existing.predicate_evaluation = trial.predicateEvaluation;
        if (trial.provisionalComparison) existing.provisional_comparison = trial.provisionalComparison;
      }
    }
    const result = [...rows.values()].filter(row => row.shown > 0 || row.reads > 0 || row.invocations > 0 || row.used_explicit > 0 || row.used_automatic > 0 || row.trial_status)
      .sort((a, b) => b._lastSeq - a._lastSeq).slice(0, Math.max(0, Math.trunc(limit)));
    return result.map(row => {
      const first = row._scores[0] ?? null;
      const last = row._scores.at(-1) ?? null;
      const baseline = row._baseline ?? null;
      const bestBefore = row._bestBefore ?? null;
      const bestAfter = row._bestAfter ?? null;
      const scoreDelta = baseline !== null && last !== null ? Number((last - baseline).toFixed(6)) : null;
      const bestDelta = bestBefore !== null && bestAfter !== null ? Number((bestAfter - bestBefore).toFixed(6)) : null;
      const relScoreDelta = scoreDelta !== null && baseline !== null && baseline !== 0 ? Number((scoreDelta / Math.abs(baseline)).toFixed(6)) : null;
      const relBestDelta = bestDelta !== null && bestBefore !== null && bestBefore !== 0 ? Number((bestDelta / Math.abs(bestBefore)).toFixed(6)) : null;
      const lastEvent = events.find(event => event.seq === row._lastSeq);
      const lastOutcome = [...events].reverse().find(event => event.seq > (row._anchorSeq ?? 0)
        && event.seq <= row._endSeq
        && event.kind === "unit_outcome" && event.provenance === "evaluator");
      const outcomeTs = lastOutcome ? Date.parse(lastOutcome.ts) : lastEvent ? Date.parse(lastEvent.ts) : undefined;
      const elapsed = row._anchorTs !== undefined && outcomeTs !== undefined && Number.isFinite(outcomeTs - row._anchorTs)
        ? Math.max(0, outcomeTs - row._anchorTs) : null;
      return { ref: row.ref, hash: row._hash || undefined, ...(row.trial_status ? { trial_status: row.trial_status } : {}),
        ...(row.predicate_declared ? { predicate_declared: true } : {}),
        ...(row.predicate_evaluation ? { predicate_evaluation: row.predicate_evaluation } : {}),
        ...(row.provisional_comparison ? { provisional_comparison: row.provisional_comparison } : {}),
        shown: row.shown, used_explicit: row.used_explicit, used_automatic: row.used_automatic,
        reads: row.reads, invocations: row.invocations, invocations_manual: row.invocations_manual,
        invocations_automatic: row.invocations_automatic, interventions: row.interventions, action_producing: row.action_producing,
        outcomes_after: row.outcomes_after, valid_after: row.valid_after,
        baseline_score: baseline, score_first: first, score_last: last,
        score_delta: scoreDelta,
        best_before: bestBefore, best_after: bestAfter, best_delta: bestDelta,
        rel_best_delta: relBestDelta, rel_score_delta: relScoreDelta,
        elapsed_ms: elapsed,
        ...(row._usedUnits.length ? { used_units: row._usedUnits.slice(-6) } : {}) };
    });
  };
  const system = {
    adapter: options.adapter, log, continuity, store, trials, policies, gate, control, facts,
    append, activate, live, componentUsage, componentAttribution,
    frictionCounts(): FrictionCount[] {
      const events = log.list();
      return frictionCounts({ events, windows: publicationWindows(events), continuity: continuity.snapshot() });
    },
    lastDryRunReport(kind: Kind, name: string): DryRunReport | undefined {
      return dryRunReports.get(`${kind}/${name}`);
    },
    worldState(extra?: { noProgressStreak?: number }): WorldStateSnapshot {
      return projectWorldState({ log, continuity: continuity.snapshot(), store, phase: control.getControls().phase, noProgressStreak: extra?.noProgressStreak });
    },
    matchedComponents(kind: "skill" | "prompt", state?: WorldStateSnapshot): Component[] {
      const ws = state ?? projectWorldState({ log, continuity: continuity.snapshot(), store, phase: control.getControls().phase });
      return live().filter(item => item.kind === kind && matchesWhen(item.when, ws));
    },
    activeWorkflow(): { component?: Component; name: string; version: number; body: string; isDefault: boolean } {
      const wf = latestOrchestration(isWorkflowSource);
      if (wf) return { component: wf, name: wf.name, version: wf.version, body: wf.body, isDefault: false };
      return { name: "default", version: 0, body: options.seedMethodSkill === false ? DEFAULT_WORKFLOW_WITHOUT_METHOD : DEFAULT_WORKFLOW_V0, isDefault: true };
    },
    async evaluateWorkflowCandidate(candidate?: { name: string; body: string; summary?: string }): Promise<WorkflowTrialDecision> {
      if (!options.workflowTrial) throw new Error("workflow replay is not configured");
      const baseline = system.activeWorkflow();
      let decision: WorkflowTrialDecision;
      try {
        if (candidate) {
          if (!isWorkflowSource(candidate.body)) throw new Error("candidate must be workflow source orchestration");
          const issues = await gate.validateChanges([{ op: "add", kind: "orchestration", name: candidate.name,
            body: candidate.body, summary: candidate.summary, layer: "L5", scope: "run",
            rationale: "Validate a workflow candidate against the pinned replay set",
            use_when: "when evaluating a workflow candidate for publication",
            expectation: "replayed validity and score meet or improve the baseline" }]);
          if (issues.length) throw new Error(issues.map(issue => issue.error).join("; "));
        }
        decision = await compareWorkflowCandidate({ baselineSource: baseline.body, candidateSource: candidate?.body,
          sampleVersion: options.workflowTrial.sampleVersion, samples: options.workflowTrial.samples,
          replay: options.workflowTrial.replay });
        if (decision.decision === "promoted" && candidate) {
          await publishRaw({ kind: "orchestration", name: candidate.name, body: candidate.body, summary: candidate.summary,
            layer: "L5", scope: "run" });
        }
      } catch (error) {
        decision = { decision: "inconclusive", sampleVersion: options.workflowTrial.sampleVersion,
          baselineHash: createHash("sha256").update(baseline.body).digest("hex"), baseline: [],
          reason: error instanceof Error ? error.message : String(error) };
      }
      append([{ unitId: continuity.snapshot().unitId, actor: "system", kind: "workflow_trial", payload: decision as unknown as Record<string, unknown> }]);
      return decision;
    },
    async runWorkflow(entrypoint: "solveStep" | "beforeSubmit" | "afterSettle", opts: {
      handlers: WorkflowHandlers; outcome?: SettleOutcome; candidate?: Record<string, unknown>; noProgressStreak?: number; timeoutMs?: number;
      signal?: AbortSignal; requestId?: string; optional?: boolean;
    }) {
      const active = system.activeWorkflow();
      const compiled = await compileWorkflow(active.body, 15000, opts.signal);
      if (!compiled.entrypoints[entrypoint] && (opts.optional || entrypoint === "afterSettle" || entrypoint === "beforeSubmit")) {
        return { value: { skipped: true, reason: `no ${entrypoint} entrypoint` }, ops: [], compiled, skipped: true, source: active.component };
      }
      const snapshot = buildWorkflowSnapshot(opts.noProgressStreak);
      const res = await executeWorkflow({
        compiled,
        entrypoint,
        snapshot,
        outcome: opts.outcome,
        candidate: opts.candidate,
        handlers: opts.handlers,
        maxOps: control.getMaxWorkflowOpsPerStep(),
        timeoutMs: opts.timeoutMs,
        signal: opts.signal,
      });
      if (active.component) {
        append([{ unitId: snapshot.state.unitId, requestId: opts.requestId, actor: "system", kind: "receipt",
          payload: { component: active.component, entrypoint, ops: res.ops.length, intervention: false, changed_action: false } }]);
        store.recordInvocation("orchestration", active.component.name, 0, snapshot.state.unitId, { ok: true });
      }
      return { ...res, skipped: false, source: active.component };
    },
    async invokeTool(kind: "tool", name: string, args: unknown) {
      const item = live().find(candidate => candidate.kind === kind && candidate.name === name);
      if (!item) throw Error(`tool/${name} is unavailable`);
      const result = await invoke(item, args);
      if (result.error) throw Error(result.error);
      return result.output;
    },
    diagnostics: () => diagnosticSnapshot({ log, continuity: continuity.snapshot(), rejectedLineageHashes: store.lineageFor().filter(entry => entry.verdict === "rolled_back").map(entry => entry.body_hash), gateRejections: store.rejectedCandidates().length }),
    async publish(candidate: PublishCandidate) {
      // An edited active workflow is a method change: with a pinned replay set configured, it must be probed
      // before it can steer the loop. Without a replay set (the serve path today) publication is unchanged.
      if (options.workflowTrial && candidate.kind === "orchestration" && isWorkflowSource(candidate.body)) {
        const baseline = system.activeWorkflow();
        const decision = await compareWorkflowCandidate({ baselineSource: baseline.body, candidateSource: candidate.body,
          sampleVersion: options.workflowTrial.sampleVersion, samples: options.workflowTrial.samples,
          replay: options.workflowTrial.replay });
        if (decision.decision !== "promoted" && decision.decision !== "no_change") {
          append([{ unitId: continuity.snapshot().unitId, actor: "system", kind: "workflow_trial", payload: decision as unknown as Record<string, unknown> }]);
          throw new Error(`workflow replay rejected publication (${decision.decision}): ${decision.reason ?? "no benefit over the active workflow"}`);
        }
        append([{ unitId: continuity.snapshot().unitId, actor: "system", kind: "workflow_trial", payload: decision as unknown as Record<string, unknown> }]);
      }
      return await publishRaw(candidate);
    },
    validateChanges(changes: unknown[]) {
      return gate.validateChanges(changes);
    },
    async applyChanges(changes: unknown[]) {
      return (await gate.applyChanges(changes)).map(recordPublication);
    },
    async applyChangesPartial(changes: unknown[]) {
      const partial = await gate.applyChangesPartial(changes);
      return {
        applied: partial.applied.map(entry => ({ index: entry.index, item: recordPublication({ item: entry.item, unchanged: entry.unchanged }), unchanged: entry.unchanged })),
        issues: partial.issues,
      };
    },
    publishWorkspace(request: WorkspaceToolRequest, runtime?: TaskPythonRuntime) { return system.publish(workspaceToolCandidate(request, { runtime })); },
    input(raw: unknown) { return automatic(raw, append(options.adapter.onInput(raw)), false); },
    receipt(raw: unknown) { return automatic(raw, append(options.adapter.onReceipt(raw)), true); },
    async evaluatePolicy(event: PolicyEvent, context?: typeof policyContext) {
      policyContext = context;
      const previous = JSON.stringify(effective);
      const result = await policies.evaluate(event);
      policyContext = undefined;
      policySource = result.fallback ? undefined : context?.source ?? latestOrchestration(isExecutablePolicy);
      if (result.fallback) effective = resolvePolicy(inherit(defaultPolicy), live(), bounds());
      const source = policySource;
      // The default (source-less) on_events schedule resolves matched event names after the policy
      // is known, so the command path reports the same matched events as the signal-gated due.
      let reviewRounds = result.reviewRounds;
      let due = result.due;
      let matched: string[] | undefined;
      const evolution = effective.evolution ?? (result.policy.evolution ?? result.policy.evolution);
      if (!source && evolution?.mode === "on_events") {
        const signals = (result.signals ?? []) as string[];
        matched = signals.filter(signal => evolution.onEvents?.includes(signal));
        // Event signals express facts (invalid, improved, no_progress...); the default schedule
        // only encodes the default cadence. The host applies the cooldown for no_progress.
        due = matched.length > 0;
        reviewRounds = due ? evolution.maxRounds ?? 1 : 0;
      }
      append([{ unitId: continuity.snapshot().unitId, actor: "system", kind: "review", payload: { event, fallback: result.fallback ?? false, reviewRounds } }]);
      if (source) append([{ unitId: continuity.snapshot().unitId, actor: "system", kind: "receipt",
        payload: { component: source, intervention: true, changed_action: previous !== JSON.stringify(effective) } }]);
      return { ...result, due, reviewRounds, ...(matched ? { matchedEvents: matched } : {}), effective, explicitOnEventsBackoffOff };
    },
    async toolsCompleted(batch: { id: number; signals?: PolicyEvent["signals"] }) {
      activate();
      const result = await system.evaluatePolicy({ kind: "tools_completed", ...batch });
      if (result.reviewRounds && options.host) await options.host.callModelForReview({ context: JSON.stringify(system.diagnostics()), maxRounds: result.reviewRounds });
    },
    close(raw: unknown, beforeSubmitCalls: readonly string[] = []) {
      const outcome = options.adapter.closeUnit(raw);
      const settled = log.list().find(event => event.kind === "unit_outcome" && event.unitId === outcome.unitId);
      if (settled) return settled.payload as unknown as typeof outcome;
      activate();
      // The declared shape predates the split of the merged counter into reads/invocations: the facts
      // built below already carry both and trial settlement reads them back, so omitting them here made
      // the compiler contradict the code at four sites without changing what runs.
      // Carries componentAttribution's manual/automatic split (G-ATTR): the verdict path used to see
      // only a merged `invocations` plus an `interventions` counter with no producer on the manual
      // path, so an agent's own successful call could not reach a promotion decision at all.
      const components = new Map<string, { kind: Component["kind"]; name: string; version: number; hash: string; shown: boolean; reads: number; invocations: number; invocations_manual: number; invocations_automatic: number; invocations_standing: number; interventions: number; changed_action: boolean; trial_invocations?: number }>();
      const proposalRequestId = outcome.domainFacts?.proposalRequestId;
      const precheckRequestId = outcome.domainFacts?.precheckRequestId;
      const sourceEvents = log.list().filter(event => event.actor !== "review" && (
        typeof proposalRequestId === "string"
          ? event.requestId === proposalRequestId || typeof precheckRequestId === "string" && event.requestId === precheckRequestId
          : event.unitId === outcome.unitId));
      // Pi explicitly links its observed attempts within this unit. The external
      // proposal ID remains authoritative for other request-scoped evidence.
      const linkedCalls = new Set(beforeSubmitCalls);
      const beforeSubmitEvents = log.list().filter(event => event.unitId === outcome.unitId
        && event.actor === "system" && event.kind === "bound_use" && event.payload.via === "workflow_before_submit"
        && event.requestId !== undefined && linkedCalls.has(event.requestId));
      const seenBeforeSubmitCalls = new Set<string>();
      for (const event of new Map([...sourceEvents, ...beforeSubmitEvents].map(event => [event.seq, event])).values()) {
        const ref = event.payload.component as Component | undefined;
        if (!ref) continue;
        const key = `${ref.kind}/${ref.name}@v${ref.version}:${ref.hash}`;
        if (event.kind === "bound_use" && event.payload.via === "workflow_before_submit" && event.requestId) {
          const callKey = `${key}:${event.requestId}`;
          if (seenBeforeSubmitCalls.has(callKey)) continue;
          seenBeforeSubmitCalls.add(callKey);
        }
        const activation = log.list().find(entry => {
          const component = entry.payload.component as Component | undefined;
          return entry.kind === "activation" && component?.kind === ref.kind && component.name === ref.name
            && component.version === ref.version && component.hash === ref.hash;
        });
        // A use made in the unit that published the component is the publisher trying out what it
        // just wrote, not adoption. Ordering against the activation event cannot express that on its
        // own: host_pi calls activate() immediately after publish, so the call lands *after*
        // activation there and was scored as adoption (G-P6 / J3). The publication event is what
        // actually marks the boundary, so the use is classified by the unit it was published in, and
        // recorded on its own counter: attributable as a trial, absent from everything trial
        // settlement reads. The window itself is untouched — only this call's classification moves.
        const publisherTrialCall = event.kind === "bound_use" && event.payload.ok === true && (() => {
          const publication = log.list().find(entry => {
            const component = entry.payload as Partial<Component> | undefined;
            return entry.kind === "publication" && component?.kind === ref.kind && component.name === ref.name
              && component.version === ref.version && component.hash === ref.hash;
          });
          return publication !== undefined && publication.unitId === event.unitId && event.seq > publication.seq;
        })();
        // Only the publisher's own call is reclassified. Exposure, reads and receipts in that unit
        // are ordinary evidence and keep their existing treatment.
        const preActivation = Boolean(activation && event.seq < activation.seq) || publisherTrialCall;
        const facts = components.get(key) ?? { kind: ref.kind, name: ref.name, version: ref.version, hash: ref.hash, shown: false, reads: 0, invocations: 0, invocations_manual: 0, invocations_automatic: 0, invocations_standing: 0, interventions: 0, changed_action: false };
        if (preActivation) {
          if (event.kind === "bound_use" && event.payload.ok === true) {
            facts.trial_invocations = (facts.trial_invocations ?? 0) + 1;
            components.set(key, facts);
          }
          continue;
        }
        facts.shown ||= event.kind === "component_exposure";
        if (event.kind === "component_read") facts.reads++;
        if (event.kind === "bound_use" && event.payload.ok === true) {
          facts.invocations++;
          // Same predicate componentAttribution uses, so the two systems cannot disagree on what
          // counts as the agent's own call.
          if (automaticUse(event.payload)) facts.invocations_automatic++;
          else facts.invocations_manual++;
          // A standing call is one the host made because the component is installed, with no
          // per-call decision by the agent or by another component. A workflow calling a tool is
          // automatic but not standing: the credit there belongs to the workflow.
          if (event.payload.standing === true) facts.invocations_standing++;
        }
        if ((event.kind === "bound_use" && event.payload.ok === true && (event.payload.intervened === true || event.payload.action_producing === true))
            || (event.kind === "receipt" && (event.payload.intervened === true || event.payload.intervention === true || event.payload.changed_action === true))) {
          facts.interventions++;
        }
        facts.changed_action ||= event.payload.changed_action === true;
        components.set(key, facts);
      }
      outcome.domainFacts = { ...outcome.domainFacts, components: [...components.values()] };
      append([{ unitId: outcome.unitId, requestId: typeof proposalRequestId === "string" ? proposalRequestId : undefined,
        actor: "system", kind: "unit_outcome", provenance: outcome.provenance, payload: { ...outcome } }]);
      const settledTrials = trials.recordAll(activeTrial => {
        const trialFacts = components.get(`${activeTrial.kind}/${activeTrial.name}@v${activeTrial.version}:${activeTrial.hash}`);
        const interventions = trialFacts?.interventions ?? 0;
        const invocations = trialFacts?.invocations ?? 0;
        const invocationsManual = trialFacts?.invocations_manual ?? 0;
        const invocationsStanding = trialFacts?.invocations_standing ?? 0;
        const reads = trialFacts?.reads ?? 0;
        const shown = trialFacts?.shown ?? false;
        const componentError = log.list().some(event =>
          event.unitId === outcome.unitId
          && event.kind === "bound_use"
          && event.payload.ok === false
          && (event.payload.component as Component | undefined)?.kind === activeTrial.kind
          && (event.payload.component as Component | undefined)?.name === activeTrial.name
          && (event.payload.component as Component | undefined)?.version === activeTrial.version);
        return { unitId: outcome.unitId, valid: outcome.valid, failures: outcome.failures,
          score: outcome.score, authoritative: outcome.provenance === "evaluator", interventions,
          invocations, invocationsManual, invocationsStanding, reads, shown,
          ...(outcome.receiptMetrics ? { receiptMetrics: outcome.receiptMetrics } : {}),
          ...(outcome.publicBreakdown ? { publicBreakdown: outcome.publicBreakdown } : {}),
          ...(outcome.noisy === true ? { noisy: true } : {}),
          ...(outcome.duplicate === true ? { duplicate: true } : {}),
          ...(outcome.infraError === true ? { infraError: true } : {}),
          ...(outcome.submitted !== undefined ? { submitted: outcome.submitted } : {}),
          ...(outcome.evaluated !== undefined ? { evaluated: outcome.evaluated } : {}),
          ...(componentError ? { componentError: true } : {}) };
      });
      for (const trial of settledTrials) {
        const trialFacts = components.get(`${trial.trial.kind}/${trial.trial.name}@v${trial.trial.version}:${trial.trial.hash}`);
        const interventions = trialFacts?.interventions ?? 0;
        append([{ unitId: outcome.unitId, actor: "system", kind: "trial", payload: { verdict: trial.verdict, interventions, ...trial.trial } }]);
        if (trial.verdict === "rolled_back" && library && library.root !== store.root) {
          const { kind, name, version, hash } = trial.trial;
          const durable = library.current(kind, name);
          store.exportHistoryTo(library, kind, name);
          if (durable) {
            if (durable.version === version && durable.hash === hash) {
              const history = store.lineageFor(kind, name);
              const parent = history.find(entry => entry.version === version)?.parent_version;
              if (parent) library.importVersion({ ...store.read(kind, name, parent), scope: "library" }, history.find(entry => entry.version === parent));
              else library.reflect("retire", kind, name);
            }
          } else library.importVersion({ ...store.read(kind, name, version), scope: "library", retired: true },
            store.lineageFor(kind, name).find(entry => entry.version === version));
        }
      }
      control.onUnitSettle({ unitId: outcome.unitId, valid: outcome.valid, score: outcome.score });
      const events = sourceEvents;
      for (const item of live().filter(item => !["prompt", "orchestration", "memory"].includes(item.kind) && !item._host?.auto_scope?.role)) {
        const matches = (event: KernelEvent) => { const ref = event.payload.component as Component | undefined; return ref?.kind === item.kind && ref.name === item.name && ref.version === item.version && ref.hash === item.hash; };
        trials.observeOnDemand(item, {
          shown: events.some(event => event.kind === "component_exposure" && event.actor !== "review" && matches(event)),
          used: events.some(event => matches(event) && (event.kind === "bound_use" || event.kind === "component_read" && event.actor !== "review")),
        });
      }
      persistTrial(); syncCapabilities();
      return outcome;
    },
  };
  syncCapabilities();
  if (options.host) {
    options.host.registerTools([
      { name: "reflect_component", execute: async args => system.publish(args) },
      { name: "read_component", execute: async args => { const item = store.current(args.kind, args.name); if (!item) throw Error("component not found");
        append([{ unitId: continuity.snapshot().unitId, actor: "task", kind: "component_read", payload: { component: item } }]); return item; } },
      { name: "evidence", execute: async args => log.page(args.source, args) },
    ]);
    options.host.onContext(request => {
      const selected = [...effective.use.prompt, ...effective.use.memory];
      const byId = new Map<string, Component>();
      for (const ref of selected) {
        const item = store.current(ref.kind, ref.name);
        if (item?.hash === ref.hash) byId.set(`${item.kind}/${item.name}`, item);
      }
      const ws = system.worldState();
      for (const item of [...system.matchedComponents("skill", ws), ...system.matchedComponents("prompt", ws)]) {
        byId.set(`${item.kind}/${item.name}`, item);
      }
      const injected = [...byId.values()];
      for (const item of live()) append([{ unitId: continuity.snapshot().unitId, actor: "task", kind: "component_exposure", payload: { component: item } }]);
      for (const item of injected) append([{ unitId: continuity.snapshot().unitId, actor: "task", kind: "receipt", payload: { component: item, injected: true, intervention: true } }]);
      return { ...request, systemPrompt: [request.systemPrompt, description.taskPrompt, continuity.render(), renderDiagnosticSummary(system.diagnostics(), "task"), ...injected.map(item => item.body)].filter(Boolean).join("\n\n") };
    });
    options.host.onBeforeTool(async call => {
      const guards = [...live().filter(item => item.kind === "tool" && isInvariantRole(item._host?.auto_scope?.role) && toolAllowed(item)),
        ...(effective.guards?.preflightTools ?? []).map(ref => store.read(ref.kind, ref.name, ref.version))];
      for (const item of [...new Map(guards.map(item => [`${item.kind}/${item.name}@v${item.version}:${item.hash}`, item])).values()]) {
        const invoked = await invoke(item, call.args, undefined, { automatic: true, standing: true });
        const result = invoked.output as { ok?: boolean; reason?: string } | undefined;
        const valid = !invoked.error && result?.ok === true;
        append([{ unitId: continuity.snapshot().unitId, actor: "system", kind: "receipt", provenance: "agent_precheck", payload: { component: item, valid } }]);
        if (!valid) return { block: true as const, reason: invoked.error ?? result?.reason ?? "preflight rejected" };
      }
    });
    options.host.onToolsCompleted(system.toolsCompleted);
    options.host.onBeforeSettle(async () => effective.flow.onSettle);
  }
  return system;
}
export type SelfEvolutionSystem = ReturnType<typeof createSelfEvolutionSystem>;
