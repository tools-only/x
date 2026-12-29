import { spawnSync } from "node:child_process";
import type { ServeRequest } from "../../packages/cognitive-harness/src/kernel/host_serve.ts";
import type { DomainAdapter, PublishCandidate, UnitOutcome } from "../../packages/cognitive-harness/src/kernel/domain_adapter.ts";
import { frontierEvidence } from "./env_adapter.ts";

// The three roles this gate covers do not share one contract. The host validates {'done': bool} for a
// checker (host_pi.ts runRole) and {'ok': bool} for preflight/invariant, and only the precheck is handed
// {'code': <source>} -- a checker receives {task, draft, sequence}. Demanding 'code' and 'ok' from all
// three rejected every checker written to the contract the reflect_component description states.
const CHECKER_CONTRACT_AST_SCRIPT = `import ast, json, sys
fn_name = sys.argv[1]
role = sys.argv[2] if len(sys.argv) > 2 else ""
contract_key = "done" if role == "checker" else "ok"
try:
    tree = ast.parse(sys.stdin.read())
except SyntaxError:
    sys.exit(0)
entries = [node for node in tree.body if isinstance(node, ast.FunctionDef) and node.name == fn_name]
if not entries:
    sys.exit(0)
fn = entries[0]
pos = list(fn.args.posonlyargs) + list(fn.args.args)
if not pos:
    sys.exit(0)
param = pos[0].arg

accessed = []
returns = []

def walk(node):
    if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda)) and node is not fn:
        return
    if isinstance(node, ast.Subscript) and isinstance(node.value, ast.Name) and node.value.id == param:
        sl = node.slice
        if isinstance(sl, ast.Constant) and isinstance(sl.value, str) and sl.value not in accessed:
            accessed.append(sl.value)
    elif isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute) and node.func.attr == "get":
        if isinstance(node.func.value, ast.Name) and node.func.value.id == param and node.args:
            arg0 = node.args[0]
            if isinstance(arg0, ast.Constant) and isinstance(arg0.value, str) and arg0.value not in accessed:
                accessed.append(arg0.value)
    elif isinstance(node, ast.Compare) and len(node.ops) == 1 and isinstance(node.ops[0], (ast.In, ast.NotIn)):
        if isinstance(node.comparators[0], ast.Name) and node.comparators[0].id == param:
            if isinstance(node.left, ast.Constant) and isinstance(node.left.value, str) and node.left.value not in accessed:
                accessed.append(node.left.value)
    elif isinstance(node, ast.Return):
        returns.append(node.value)
    for child in ast.iter_child_nodes(node):
        walk(child)

for stmt in fn.body:
    walk(stmt)

def static_non_ok_return(expr):
    if expr is None:
        return True
    if isinstance(expr, (ast.Constant, ast.List, ast.Tuple, ast.Set, ast.Compare)):
        return True
    if isinstance(expr, ast.UnaryOp) and isinstance(expr.op, ast.Not):
        return True
    if isinstance(expr, ast.Call) and isinstance(expr.func, ast.Name) and expr.func.id in {"bool", "int", "float", "str", "list", "tuple", "set", "len"}:
        return True
    if isinstance(expr, ast.Dict):
        if any(key is None for key in expr.keys):
            return False
        if any(not (isinstance(key, ast.Constant) and isinstance(key.value, str)) for key in expr.keys):
            return False
        return not any(isinstance(key, ast.Constant) and key.value == contract_key for key in expr.keys)
    return False

if role != "checker" and accessed and "code" not in accessed:
    print(json.dumps({"ok": False, "reason": f"preflight/invariant tool {fn_name} accessed args keys {accessed} without reading 'code'; automatic precheck passes {{'code': <source>}}, so read args['code'] or args.get('code', '')" }))
    sys.exit(0)
if returns and all(static_non_ok_return(expr) for expr in returns):
    example = "{'done': False}" if contract_key == "done" else "{'ok': True}"
    print(json.dumps({"ok": False, "reason": f"{role or 'preflight'} tool {fn_name} must return a JSON object containing boolean '{contract_key}' (e.g. {example} or {{'{contract_key}': False, 'error': '...'}})" }))
    sys.exit(0)
print(json.dumps({"ok": True}))
`;

export function validateFrontierCheckerCandidate(candidate: PublishCandidate): { ok: boolean; reason?: string } {
  if (candidate.kind !== "tool") return { ok: true };
  const role = String(candidate.host?.auto_scope?.role ?? "");
  if (!["checker", "preflight", "invariant"].includes(role)) return { ok: true };
  for (const bin of ["python", "python3"]) {
    const run = spawnSync(bin, ["-I", "-c", CHECKER_CONTRACT_AST_SCRIPT, candidate.name, role],
      { input: candidate.body, encoding: "utf8", timeout: 5000, windowsHide: true });
    if ((run.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") continue;
    if (run.status === 0 && run.stdout.trim()) {
      try {
        const parsed = JSON.parse(run.stdout.trim()) as { ok?: boolean; reason?: string };
        if (parsed.ok === false) return { ok: false, reason: parsed.reason };
      } catch { /* fallback ok */ }
    }
    break;
  }
  return { ok: true };
}

export function normalizeFailureSignature(diagnostic: unknown): string | undefined {
  const line = String(diagnostic ?? "").split(/\r?\n/).map(part => part.trim()).find(Boolean);
  if (!line) return undefined;
  return line.replace(/[0-9a-fA-F]{12,}/g, "<hex>").replace(/\b\d+\b/g, "<n>").slice(0, 120);
}

// A precheck rejection means the self-check refused the candidate before the official evaluator
// ever scored it: its payload is precheck evidence, so it must never be read as evaluator
// counter-evidence. An `infra_fault` is different - the self-check could not start, the candidate
// is released to the official evaluator, and that evaluator's verdict stays authoritative. The
// fault is recorded alongside it instead of replacing it.
export function isPrecheckEvidence(source: unknown): boolean {
  return source === "agent_precheck" || source === "precheck_rejection";
}

export type FrontierRequest = ServeRequest & { edit_mode?: "patch" | "rewrite"; candidate_ids?: string[]; failed_candidate_code?: string | null };

export function frontierHistoryRows(history: string | undefined): Array<Record<string, unknown>> {
  const rows: Array<Record<string, unknown>> = [];
  for (const line of String(history ?? "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      const row = JSON.parse(trimmed) as unknown;
      if (row && typeof row === "object" && !Array.isArray(row)) rows.push(row as Record<string, unknown>);
    } catch { /* history may contain non-JSON diagnostics */ }
  }
  return rows;
}

export class FrontierAdapter implements DomainAdapter {
  readonly domainId = "frontier_engineering";
  constructor(protected request: FrontierRequest) {}
  describe() { return { taskPrompt: this.request.task, nativeTools: [{ name: "submit_scratch" }], unitName: "candidate", budgets: {},
    defaultEvolution: this.request.default_evolution ?? { everyNUnits: 1, maxRounds: 10000 } }; }
  onInput(raw: any) { return [{ unitId: Number(raw.unitId ?? raw.pass_result?.pass ?? 0), requestId: raw.requestId,
    actor: "system" as const, kind: "input" as const,
    payload: { goalSummary: String(raw.task), artifact: raw.code, evidence: raw.candidate_evidence } }]; }
  onReceipt(raw: any) {
    const evaluatedArtifact = typeof raw.code === "string"
      ? raw.code
      : (raw.feedback?.valid === false && typeof raw.failed_candidate_code === "string" ? raw.failed_candidate_code : undefined);
    return [{ unitId: Number(raw.pass_result?.pass ?? 0), requestId: raw.requestId,
      actor: "system" as const, kind: "receipt" as const,
      provenance: isPrecheckEvidence(raw.feedback?.evaluation_source) ? "agent_precheck" as const : "evaluator" as const,
      payload: { ...raw.feedback, summary: String(raw.feedback?.validation_diagnostic ?? ""),
        ...(evaluatedArtifact !== undefined ? { evaluatedArtifact } : {}) } }];
  }
  closeUnit(raw: any): UnitOutcome {
    const feedback = raw.feedback ?? {};
    const source = feedback.evaluation_source;
    // A formal verdict is one the evaluator produced, not a precheck reported for it.
    const evaluatorVerdict = !isPrecheckEvidence(source) && typeof feedback.valid === "boolean";
    return { unitId: Number(raw.pass_result?.pass ?? 0), valid: feedback.valid === true, done: Boolean(raw.pass_result?.completed),
      score: typeof feedback.relative_score === "number" ? feedback.relative_score : typeof feedback.score === "number" ? feedback.score : null,
      failures: Number(raw.pass_result?.failures ?? (feedback.valid === false ? 1 : 0)), noProgress: raw.pass_result?.no_progress === true,
      provenance: isPrecheckEvidence(source) ? "agent_precheck" : evaluatorVerdict ? "evaluator" : "host", summary: String(feedback.validation_diagnostic ?? raw.pass_result?.facts?.join("; ") ?? ""),
      artifactHash: typeof feedback.sha256 === "string" ? feedback.sha256 : undefined,
      checks: Array.isArray(feedback.precheck_checks) ? feedback.precheck_checks : [],
      // A rejection's diagnostic describes the precheck, and an infra fault's describes the crashed
      // self-check harness; neither is a property of the submitted candidate.
      failureSignature: feedback.valid === false && !isPrecheckEvidence(source) && source !== "infra_fault"
        ? normalizeFailureSignature(feedback.validation_diagnostic) : undefined,
      domainFacts: { proposalRequestId: feedback.process_request_id, precheckRequestId: feedback.precheck_request_id,
        artifactRef: typeof feedback.submission?.ref === "string" ? feedback.submission.ref : undefined,
        ...(isPrecheckEvidence(source) ? { precheckSource: source } : {}),
        ...(source === "infra_fault" ? { precheckFault: String(feedback.validation_diagnostic ?? "") } : {}) } };
  }
  workspaceContext() { return { candidate_code: this.request.code ?? "", public_metrics: this.request.feedback?.metrics ?? {}, evaluated_history: this.request.history,
    failed_candidate_code: this.request.failed_candidate_code ?? null, latest_failure: this.request.feedback?.latest_failure ?? {} }; }
  // Consult probes must not see the evaluator history: it would let a probe replay prior
  // outcomes instead of deriving the answer from the candidate it was given.
  objectiveContext() {
    const { evaluated_history: _history, ...rest } = this.workspaceContext();
    return rest;
  }
  reservedMetricKeys() { return ["best_score", "relative_score", "paired", "score"]; }
  evolutionBaseline() {
    const feedback = this.request.feedback ?? {};
    return { relative_score: feedback.relative_score,
      measurement_interval: feedback.measurement_interval ?? feedback.score_interval ?? "unreported" };
  }
  validateCandidate(candidate: PublishCandidate) { return validateFrontierCheckerCandidate(candidate); }
}

export function frontierDomainFacts(request: FrontierRequest, noProgressStreak: number) {
  return { valid: request.feedback?.valid === true, pairedRatioDelta:
    request.feedback?.paired_evaluation === true && typeof request.feedback.relative_score === "number" ? request.feedback.relative_score - 1 : null, noProgressStreak };
}

export function frontierEvidenceFor(request: FrontierRequest, improved: boolean) {
  return frontierEvidence({ ...request.feedback, task: request.task }, improved);
}
