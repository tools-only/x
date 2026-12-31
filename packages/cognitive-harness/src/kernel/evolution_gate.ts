import { resolveEvolutionLayer, type CapabilityLayer, type CarrierKind, type ScopeInput } from "../capability_model.ts";
import { validatePythonTool, workspaceToolCandidate, type WorkspaceToolRequest } from "../workspace_tool_bridge.ts";
import { taskPythonRuntimeIdentity, type TaskPythonRuntime } from "../pi_task_python.ts";
import { toCanonicalScope } from "../capability_model.ts";
import { LayeredComponents, normalizeComponentName, withoutOpenedBy, type HostBindingMeta, type Component, type Kind, type VerifyRuleInput, type ProofResult, type PublishingPass, normalizeVerifyExpr } from "../arc_layered_components.ts";
import { componentBodyHash } from "../arc_layered_components.ts";
import { compilePolicy } from "../layered_orchestration_compiler.ts";
import { POLICY_FORMAT, WORKFLOW_FORMAT, TOOL_ROLES, isWorkflowSource } from "../layered_orchestration_contract.ts";
import { reviewPolicy } from "./legacy_review_policy.ts";
import { parseLoopSpec } from "../layered_loop.ts";
import { applyWorkflowPatch, compileWorkflow, DEFAULT_WORKFLOW_V0 } from "./workflow_runtime.ts";
import { validateWhenExpr } from "./world_state.ts";

export type PublishCandidate = { kind: Kind; name: string; body: string; layer?: CapabilityLayer; scope: ScopeInput; summary?: string; verify?: Record<string, string>; when?: string; host?: HostBindingMeta; legacyOrchestration?: boolean; restoring?: boolean; changeMeta?: ChangeMetadata };
export type ChangeOp = "add" | "revise" | "retire" | "restore";
export type ChangeMetadataField = "rationale" | "use_when" | "expectation";
export const METADATA_FIELD_DESCRIPTIONS: Record<ChangeMetadataField, string> = {
  rationale: "why this component exists",
  use_when: "when the model should reach for it",
  expectation: "what observable outcome it predicts",
};
export type ChangeMetadata = Partial<Record<ChangeMetadataField, string>>;
export const METADATA_FIELD_LIMITS: Record<ChangeMetadataField, number> = { rationale: 260, use_when: 220, expectation: 280 };
export const REQUIRED_METADATA: Record<ChangeOp, readonly ChangeMetadataField[]> = {
  add: ["rationale", "use_when", "expectation"],
  revise: ["rationale", "use_when", "expectation"],
  retire: ["rationale"],
  restore: ["rationale"],
};
export function formatMetadataSchemaHint(): string {
  const fullOps = (Object.keys(REQUIRED_METADATA) as ChangeOp[]).filter(op => REQUIRED_METADATA[op].length === 3).join("/");
  const fullFields = REQUIRED_METADATA.add.map(f => `"${f}" (${METADATA_FIELD_DESCRIPTIONS[f]})`).join(", ");
  const exemptOps = (Object.keys(REQUIRED_METADATA) as ChangeOp[]).filter(op => REQUIRED_METADATA[op].length < 3).join("/");
  return `Required per-change metadata: ${fullOps} require ${fullFields}; ${exemptOps}/[] do not require all three (${REQUIRED_METADATA.retire.join(", ")} only for ${exemptOps}).`;
}
export type ChangeValidationIssue = { index: number; op?: string; kind?: string; name?: string; error: string };
export type EvolutionGateOptions = { allowedLayers: readonly CapabilityLayer[]; allowedCarriers: readonly CarrierKind[]; level?: number;
  objectiveCompleted?: () => boolean;
  componentUsage?: (kind: Kind, name: string) => { uses: number; shown: number };
  enforceUsageForRevise?: "always" | "after_exposure" | "off";
  maxUnverifiedMemoryRevisions?: number;
  /** The review pass in flight, if any. Only the host knows; a candidate cannot supply it. */
  openedBy?: () => PublishingPass | undefined;
  validate?: (candidate: PublishCandidate) => { ok: boolean; reason?: string; dryRunProof?: ProofResult } | Promise<{ ok: boolean; reason?: string; dryRunProof?: ProofResult }> };

const VALIDATE_ROLLBACK = Symbol("validate_rollback");
export const POLICY_JSON_FORMAT = "loop-policy-json-v1";
const ALLOWED_DECLARATIVE_POLICY_KEYS = new Set(["use", "flow", "guards", "controls", "evolution"]);

export function compileDeclarativePolicyJson(rawBody: string): string {
  const jsonSource = rawBody.trimStart().replace(/^\/\/\s*loop-policy-json-v1\b[^\r\n]*(?:\r?\n)?/, "").trim();
  if (!jsonSource) throw new Error("loop-policy-json-v1 body requires a JSON policy object");
  const parsed: unknown = JSON.parse(jsonSource);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("loop-policy-json-v1 must be a plain JSON object");
  }
  const obj = parsed as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!ALLOWED_DECLARATIVE_POLICY_KEYS.has(key)) {
      throw new Error(`unsupported loop-policy-json-v1 field "${key}"`);
    }
  }
  const normalized: Record<string, unknown> = {
    use: obj.use ?? {},
    flow: obj.flow ?? { onSettle: "inherit" },
    ...(obj.guards !== undefined ? { guards: obj.guards } : {}),
    ...(obj.controls !== undefined ? { controls: obj.controls } : {}),
    ...(obj.evolution !== undefined ? { evolution: obj.evolution } : {}),
  };
  return [
    `// ${POLICY_FORMAT}`,
    'import type { LoopEvent, LoopView, PolicyResult } from "@harness/orchestration";',
    "export function initialState() { return null; }",
    "export function reduce(_event: LoopEvent, state: null, _view: LoopView): PolicyResult {",
    `  return { state, policy: ${JSON.stringify(normalized)} };`,
    "}",
  ].join("\n");
}

function describeRawChange(raw: unknown): { op?: string; kind?: string; name?: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const record = raw as Record<string, unknown>;
  return {
    ...(typeof record.op === "string" ? { op: record.op } : {}),
    ...(typeof record.kind === "string" ? { kind: record.kind } : {}),
    ...(typeof record.name === "string" ? { name: record.name } : {}),
  };
}

function detectSimulatedStopMaxIterations(body: string): boolean {
  const trimmed = body.trim();
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      if (parsed.max_iterations !== undefined) {
        const value = Number(parsed.max_iterations);
        if (Number.isFinite(value) && value <= 0) return true;
      }
    } catch { /* validated below */ }
  }
  const match = /^\s*max_iterations\s*[:=]\s*(-?\d+)\b/mi.exec(trimmed);
  if (match && Number(match[1]) <= 0) return true;
  return false;
}

const UNVERIFIED_COMPLETION_PATTERNS: RegExp[] = [
  /\btask\s+complete(?:d)?\b/i,
  /\b(?:no\s+new\s+candidates?\s+needed|no\s+further\s+(?:candidates?|exploration|search|edits?|changes?)\s+needed|stop\s+proposing|nothing\s+(?:left|more)\s+to\s+(?:improve|optimize|do)|search\s+(?:is\s+)?complete(?:d)?)\b/i,
  /\b(?:score\s+[\d.]+\s+is\s+(?:the\s+)?(?:maximum|max|optimal|ceiling)|reached\s+(?:the\s+)?(?:maximum|theoretical\s+maximum|global\s+optimum|ceiling)|already\s+(?:at\s+)?(?:the\s+)?(?:global\s+)?(?:maximum|optimal))\b/i,
];

function detectUnverifiedCompletionClaim(body: string, summary?: string): string | null {
  const texts: string[] = [];
  if (summary) texts.push(summary);
  const trimmed = body.trim();
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      for (const key of ["goal", "note", "handoff", "completion_check"]) {
        if (typeof parsed[key] === "string") texts.push(parsed[key] as string);
      }
    } catch { texts.push(trimmed); }
  } else {
    texts.push(trimmed);
  }
  for (const text of texts) {
    for (const pattern of UNVERIFIED_COMPLETION_PATTERNS) {
      const match = pattern.exec(text);
      if (match) return match[0];
    }
  }
  return null;
}

export class EvolutionGate {
  private readonly batchDryRunProofs: Map<string, ProofResult>;
  constructor(private readonly store: LayeredComponents, private readonly options: EvolutionGateOptions,
    sharedProofs?: Map<string, ProofResult>) {
    this.batchDryRunProofs = sharedProofs ?? new Map<string, ProofResult>();
  }

  publishWorkspace(request: WorkspaceToolRequest, runtime: TaskPythonRuntime = taskPythonRuntimeIdentity()) {
    return this.publish(workspaceToolCandidate(request, { runtime }));
  }

  private async applyOneChange(staged: LayeredComponents, gate: EvolutionGate, raw: unknown): Promise<{ item: Component; unchanged: boolean }> {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw Error("invalid component change");
    const change = raw as Record<string, unknown>;
    // Required metadata narrows by operation (W2Q #10): a rationale always explains the entry, but
    // use_when/expectation describe a behavior the entry does not introduce — retire, restore, and an
    // empty changes batch legally end without them. Permissions, atomicity and parameter validation
    // below keep their full strength.
    const op = String(change.op ?? "") as ChangeOp;
    const requiredKeys: readonly ChangeMetadataField[] = Object.hasOwn(REQUIRED_METADATA, op)
      ? REQUIRED_METADATA[op]
      : ["rationale"];
    const missing = requiredKeys.filter(key => typeof change[key] !== "string" || !String(change[key]).trim());
    if (missing.length) {
      const details = missing.map(key => `${key} (${METADATA_FIELD_DESCRIPTIONS[key]})`).join(", ");
      throw Error(`missing required change metadata: ${missing.join(", ")} — ${details}. Resubmit the same change with ${missing.length === 1 ? "this field" : "these fields"}.`);
    }
    const resolved = resolveEvolutionLayer({ kind: change.kind, requestedLayer: change.layer,
      allowedLayers: this.options.allowedLayers, allowedCarriers: this.options.allowedCarriers });
    if (!resolved.ok) throw Error("error" in resolved ? resolved.error : "invalid evolution candidate");
    const { kind, layer } = resolved;
    if (typeof change.name !== "string") throw Error("component name is required");
    // Host-side normalization (Postel): a name that differs only in case or separators expresses the
    // same intent, so it is folded here instead of costing the caller a round.
    const name = normalizeComponentName(change.name);
    if (!name) throw Error("component name is required");
    if (name !== change.name) change.name = name;
    if (Object.hasOwn(change, "role") && (kind !== "tool" || ![null, "", ...TOOL_ROLES].includes(change.role as string | null)))
      throw Error("invalid tool role");
    if (change.op === "retire") {
      if (change.edits !== undefined) throw Error("edits require revise");
      return { item: staged.reflect("retire", kind, change.name), unchanged: false };
    }
    if (!["add", "revise", "restore"].includes(String(change.op))) throw Error("invalid component operation");
    const restored = change.op === "restore" ? staged.read(kind, change.name, Number(change.version)) : undefined;
    if (change.edits !== undefined && (change.op !== "revise" || change.body !== undefined || change.workflow_patch !== undefined))
      throw Error("edits require revise and are mutually exclusive with body/workflow_patch");
    const current = staged.current(kind, change.name);
    let editedBody: string | undefined;
    if (change.edits !== undefined) {
      if (!current || current.retired || !Array.isArray(change.edits) || change.edits.length === 0) throw Error("edits require an active component and nonempty edits");
      editedBody = current.body;
      for (const edit of change.edits) {
        if (!edit || typeof edit !== "object" || typeof edit.find !== "string" || !edit.find || typeof edit.replace !== "string")
          throw Error("invalid edit");
        const first = editedBody.indexOf(edit.find);
        if (first < 0 || editedBody.indexOf(edit.find, first + edit.find.length) >= 0) throw Error("edit find must match exactly once");
        editedBody = editedBody.slice(0, first) + edit.replace + editedBody.slice(first + edit.find.length);
      }
    }
    const rawBody = restored?.body ?? editedBody ?? (kind === "orchestration" && change.workflow_patch !== undefined
      ? (() => {
        if (!change.workflow_patch || typeof change.workflow_patch !== "object" || Array.isArray(change.workflow_patch)
            || change.body !== undefined || change.op === "restore") throw Error("invalid workflow_patch change");
        return applyWorkflowPatch(staged.current(kind, change.name)?.body ?? DEFAULT_WORKFLOW_V0,
          change.workflow_patch as Record<string, unknown>);
      })() : change.body);
    if (typeof rawBody !== "string") throw Error("component body is required");
    const body = kind === "orchestration" && !restored
      && (change.format === POLICY_JSON_FORMAT || rawBody.trimStart().startsWith(`// ${POLICY_JSON_FORMAT}`))
      ? compileDeclarativePolicyJson(rawBody)
      : rawBody;
    const verify = restored?.verify ?? (change.verify === undefined ? undefined : Object.fromEntries(
      Object.entries(change.verify as Record<string, VerifyRuleInput>).map(([key, value]) => [key, normalizeVerifyExpr(value)])));
    const previousHost = restored?._host ?? staged.current(kind, change.name)?._host;
    const role = Object.hasOwn(change, "role") ? change.role || undefined : previousHost?.auto_scope?.role;
    const readonlyFlag = Object.hasOwn(change, "readonly")
      ? (change.readonly === true ? true : undefined)
      : (previousHost?.auto_scope?.readonly === true ? true : undefined);
    const host = kind === "tool" ? (restored?._host
      ? { ...restored._host, auto_scope: { ...restored._host.auto_scope, role, ...(readonlyFlag ? { readonly: true } : {}) } }
      : workspaceToolCandidate({ t: "publish_tool", name: change.name, source: body, scope: "run", layer, role, readonly: readonlyFlag }).host) : restored?._host;
    const when = typeof change.when === "string" ? change.when : restored?.when;
    const published = await gate.admit({ kind, name: change.name, body, layer: restored?.layer ?? layer,
      scope: restored?.scope ?? (change.scope === undefined ? "run" : change.scope as ScopeInput),
      summary: restored?.summary ?? String(change.summary ?? ""), verify, when,
      host,
      restoring: change.op === "restore",
      legacyOrchestration: kind === "orchestration" && !body.trimStart().startsWith(`// ${POLICY_FORMAT}`) && !isWorkflowSource(body) });
    if (kind === "memory" && verify && Object.values(verify).length === 1) {
      const rule = Object.values(verify)[0]!;
      const proof = rule.startsWith("check:tool:") ? gate.batchDryRunProofs.get(rule.slice(11)) : undefined;
      if (proof && !published.unchanged) staged.recordProof(change.name, proof);
    }
    return published;
  }

  async validateChanges(changes: unknown[]): Promise<ChangeValidationIssue[]> {
    if (!changes.length) return [];
    const issues: ChangeValidationIssue[] = [];
    try {
      await this.store.transaction(async staged => {
        const gate = new EvolutionGate(staged, this.options);
        for (let index = 0; index < changes.length; index++) {
          const raw = changes[index];
          try {
            await this.applyOneChange(staged, gate, raw);
          } catch (error) {
            issues.push({
              index,
              ...describeRawChange(raw),
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }
        throw VALIDATE_ROLLBACK;
      });
    } catch (error) {
      if (error !== VALIDATE_ROLLBACK) throw error;
    }
    for (const issue of issues) this.recordRejection(changes[issue.index], issue);
    return issues;
  }

  /** Call only outside store.transaction: a rolled-back staging copy would take the record with it. */
  private recordRejection(raw: unknown, issue: Omit<ChangeValidationIssue, "index">): void {
    const body = (raw as { body?: unknown } | null)?.body;
    const kind = (issue.kind ?? "") as Kind, name = issue.name ?? "";
    this.store.recordLineage({ id: `${kind}/${name}@rejected:${componentBodyHash(JSON.stringify([raw, issue.error]))}`,
      kind, name, version: 0, parent_version: null, level: this.options.level ?? 1, step: 0,
      body_hash: typeof body === "string" ? componentBodyHash(body) : "", hypothesis_tag: `${kind}/${name}`,
      verdict: "rejected", note: issue.op ? `${issue.op}: ${issue.error}` : issue.error });
  }

  async applyChanges(changes: unknown[]): Promise<Array<{ item: Component; unchanged: boolean }>> {
    if (!changes.length) return [];
    return this.store.transaction(async staged => {
      const gate = new EvolutionGate(staged, this.options, this.batchDryRunProofs);
      const results: Array<{ item: Component; unchanged: boolean }> = [];
      for (const raw of changes) results.push(await this.applyOneChange(staged, gate, raw));
      return results;
    });
  }

  /** Validate each item independently and commit valid entries immediately; invalid siblings stay repairable. */
  async applyChangesPartial(changes: unknown[]): Promise<{
    applied: Array<{ index: number; item: Component; unchanged: boolean }>;
    issues: ChangeValidationIssue[];
  }> {
    const applied: Array<{ index: number; item: Component; unchanged: boolean }> = [];
    const issues: ChangeValidationIssue[] = [];
    for (let index = 0; index < changes.length; index++) {
      const raw = changes[index];
      try {
        const result = await this.store.transaction(async staged => {
          const gate = new EvolutionGate(staged, this.options, this.batchDryRunProofs);
          return await this.applyOneChange(staged, gate, raw);
        });
        applied.push({ index, ...result });
      } catch (error) {
        const issue = { index, ...describeRawChange(raw), error: error instanceof Error ? error.message : String(error) };
        issues.push(issue);
        this.recordRejection(raw, issue);
      }
    }
    return { applied, issues };
  }

  async publish(candidate: PublishCandidate): Promise<{ item: Component; unchanged: boolean }> {
    try {
      return await this.admit(candidate);
    } catch (error) {
      // A failing record write must not replace the error the caller is owed.
      try {
        this.recordRejection(candidate, { ...describeRawChange(candidate), error: error instanceof Error ? error.message : String(error) });
      } catch {}
      throw error;
    }
  }

  /** publish() minus the rejection record, for staged stores: there the transaction's caller records it. */
  private async admit(candidate: PublishCandidate): Promise<{ item: Component; unchanged: boolean }> {
    const openedBy = this.options.openedBy?.();
    const host = withoutOpenedBy(candidate.host);
    const resolved = resolveEvolutionLayer({ kind: candidate.kind, requestedLayer: candidate.layer,
      allowedLayers: this.options.allowedLayers, allowedCarriers: this.options.allowedCarriers });
    if (!resolved.ok) throw new Error("error" in resolved ? resolved.error : "invalid evolution candidate");
    if (candidate.kind === "orchestration" && !this.store.current(candidate.kind, candidate.name)
        && candidate.body.trimStart().startsWith("{")
        && this.store.list("orchestration").some(item => !item.retired && isWorkflowSource(item.body)))
      throw new Error("static JSON LoopSpec cannot be added while a workflow is active");
    if (!candidate.body.trim()) throw new Error("component body is required");
    if (candidate.kind === "tool") validatePythonTool(candidate.name, candidate.body, candidate.host?.auto_scope?.role as string | undefined);
    if (candidate.when !== undefined) {
      const checkedWhen = validateWhenExpr(candidate.when);
      if (!checkedWhen.ok) throw new Error(`invalid when condition: ${checkedWhen.reason}`);
    }
    const format = candidate.kind === "orchestration"
      ? (isWorkflowSource(candidate.body) ? WORKFLOW_FORMAT : !candidate.legacyOrchestration ? POLICY_FORMAT : undefined)
      : undefined;
    if (candidate.kind === "orchestration") {
      const completed = this.options.objectiveCompleted?.() ?? false;
      if (!completed) {
        if (detectSimulatedStopMaxIterations(candidate.body))
          throw new Error("orchestration cannot set max_iterations <= 0 to simulate stopping without objective completion evidence (completed=true, completion_check passed, or target_score met)");
        const claim = detectUnverifiedCompletionClaim(candidate.body, candidate.summary);
        if (claim)
          throw new Error(`orchestration rejected: free-text completion or score-ceiling claim ("${claim}") requires objective completion evidence (completed=true, completion_check passed, or target_score met); frame plateaus as a "local optimum hypothesis" in memory instead of declaring completion in orchestration`);
      }
    }
    if (candidate.kind === "orchestration" && candidate.legacyOrchestration) {
      if (candidate.body.trimStart().startsWith("{") && ["controls", "guards", "use", "flow", "evolution"].some(key => Object.hasOwn(JSON.parse(candidate.body), key)))
        throw new Error('legacy orchestration top-level controls/guards/use/flow/evolution are unsupported; wrap declarative controls under {"policy": {"controls": {...}}} or use // loop-policy-ts-v1 or // workflow-ts-v1 executable orchestration');
      reviewPolicy(candidate.body); parseLoopSpec(candidate.body);
    }
    if (format === WORKFLOW_FORMAT) {
      await compileWorkflow(candidate.body);
    } else if (format === POLICY_FORMAT) {
      if (!candidate.body.trimStart().startsWith(`// ${format}`)) throw new Error("invalid orchestration format");
      await compilePolicy(candidate.body);
    }
    const validation = await this.options.validate?.(candidate);
    if (validation && !validation.ok) throw new Error(validation.reason ?? "candidate validation rejected");
    if (candidate.kind === "tool") {
      if (validation?.dryRunProof) this.batchDryRunProofs.set(candidate.name, validation.dryRunProof);
      else this.batchDryRunProofs.delete(candidate.name);
    }
    const level = this.options.level ?? 1;
    const rejected = this.store.isCandidateRejected(candidate.kind, candidate.name, candidate.body, level, candidate.verify, format);
    if (rejected) throw new Error("candidate body was previously rejected");
    const current = this.store.current(candidate.kind, candidate.name);
    const bodyHash = componentBodyHash(candidate.body, candidate.verify, format);
    if (current && !current.retired && current.layer === resolved.layer && current.hash === bodyHash
      && toCanonicalScope(current.scope) === toCanonicalScope(candidate.scope)
      && (current.when ?? undefined) === (candidate.when?.trim() || undefined)
      // Who publishes is not part of what is published: a later pass repeating a version writes nothing.
      && JSON.stringify(withoutOpenedBy(current._host)) === JSON.stringify(host)) return { item: current, unchanged: true };
    const reviseMode = this.options.enforceUsageForRevise ?? "off";
    if (current && !current.retired && !candidate.restoring && reviseMode !== "off") {
      if (this.options.componentUsage) {
        const prevRole = current._host?.auto_scope?.role;
        const nextRole = candidate.host?.auto_scope?.role;
        const isManualOnDemand = candidate.kind === "skill"
          || candidate.kind === "subagent"
          || (candidate.kind === "tool" && !prevRole && !nextRole);
        if (isManualOnDemand) {
          const usage = this.options.componentUsage(candidate.kind, candidate.name);
          if (usage.uses === 0 && (reviseMode === "always" || usage.shown > 0)) {
            throw new Error(
              `cannot revise unexercised ${candidate.kind}/${candidate.name} (uses=0, shown=${usage.shown}) without execution feedback; leave it to be exercised, ${candidate.kind === "tool" ? 'attach an automatic role ("preflight"|"checker"|"digest"), ' : ""}retire it, or add a new component for a new issue`,
            );
          }
        }
      }
      if (candidate.kind === "memory") {
        const maxRev = this.options.maxUnverifiedMemoryRevisions ?? 3;
        const isVerified = current.status === "contradicted"
          || current._host?.proof?.outcome === "supported"
          || Boolean(candidate.verify && Object.keys(candidate.verify).length > 0);
        if (maxRev > 0 && !isVerified && current.version >= maxRev) {
          throw new Error(
            `cannot revise unverified memory/${candidate.name} beyond v${maxRev} (current v${current.version}) without verification; attach a verify rule (check:tool:<name>), retire it, keep {"changes":[]}, or publish an executable role="preflight"|"checker"|"digest" tool instead of rewriting prose`,
          );
        }
      }
    }
    const item = this.store.reflect(current ? "revise" : "add", candidate.kind, candidate.name, candidate.body,
      candidate.summary ?? "Agent-authored component", undefined, candidate.verify,
      { format, layer: resolved.layer, scope: candidate.scope, status: "active", ...(candidate.when ? { when: candidate.when } : {}), _host: openedBy ? { ...host, opened_by: openedBy } : host, change_meta: candidate.changeMeta });
    this.store.recordLineage({ id: `${candidate.kind}/${candidate.name}@v${item.version}`, kind: candidate.kind,
      name: candidate.name, version: item.version, parent_version: current?.version ?? null, level, step: 0,
      body_hash: item.hash, hypothesis_tag: `${candidate.kind}/${candidate.name}`, verdict: "trial" });
    return { item, unchanged: false };
  }
}
