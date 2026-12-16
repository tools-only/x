import { spawnSync } from "node:child_process";
import { serveHost, type ServeRequest } from "../../packages/cognitive-harness/src/kernel/host_serve.ts";
import type { DomainAdapter, PublishCandidate, UnitOutcome } from "../../packages/cognitive-harness/src/kernel/domain_adapter.ts";
import { frontierEvidence } from "./env_adapter.ts";
import { readScratchSubmission, scratchFileInventory } from "./scratch_submission.ts";

const CHECKER_CONTRACT_AST_SCRIPT = `import ast, json, sys
fn_name = sys.argv[1]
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
        return not any(isinstance(key, ast.Constant) and key.value == "ok" for key in expr.keys)
    return False

if accessed and "code" not in accessed:
    print(json.dumps({"ok": False, "reason": f"preflight/checker tool {fn_name} accessed args keys {accessed} without reading 'code'; automatic precheck passes {{'code': <source>}}, so read args['code'] or args.get('code', '')" }))
    sys.exit(0)
if returns and all(static_non_ok_return(expr) for expr in returns):
    print(json.dumps({"ok": False, "reason": f"preflight/checker tool {fn_name} must return a JSON object containing boolean 'ok' (e.g. {{'ok': True}} or {{'ok': False, 'error': '...'}})" }))
    sys.exit(0)
print(json.dumps({"ok": True}))
`;

function validateFrontierCheckerCandidate(candidate: PublishCandidate): { ok: boolean; reason?: string } {
  if (candidate.kind !== "tool") return { ok: true };
  const role = String(candidate.host?.auto_scope?.role ?? "");
  if (!["checker", "preflight", "invariant"].includes(role)) return { ok: true };
  for (const bin of ["python", "python3"]) {
    const run = spawnSync(bin, ["-I", "-c", CHECKER_CONTRACT_AST_SCRIPT, candidate.name],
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

function normalizeFailureSignature(diagnostic: unknown): string | undefined {
  const line = String(diagnostic ?? "").split(/\r?\n/).map(part => part.trim()).find(Boolean);
  if (!line) return undefined;
  return line.replace(/[0-9a-fA-F]{12,}/g, "<hex>").replace(/\b\d+\b/g, "<n>").slice(0, 120);
}
// A precheck rejection means the self-check refused the candidate before the official evaluator
// ever scored it: its payload is precheck evidence, so it must never be read as evaluator
// counter-evidence. An `infra_fault` is different - the self-check could not start, the candidate
// is released to the official evaluator, and that evaluator's verdict stays authoritative. The
// fault is recorded alongside it instead of replacing it.
function isPrecheckEvidence(source: unknown): boolean {
  return source === "agent_precheck" || source === "precheck_rejection";
}
type FrontierRequest = ServeRequest & { edit_mode?: "patch" | "rewrite"; candidate_ids?: string[]; failed_candidate_code?: string | null };
function frontierHistoryRows(history: string | undefined): Array<Record<string, unknown>> {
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
function frontierProposeFacts(request: FrontierRequest): string[] {
  const facts: string[] = [];
  const maxIterations = Number(request.pass_result?.max_iterations ?? request.feedback?.max_iterations ?? 3);
  const passed = Number(request.pass_result?.pass ?? 0);
  facts.push(`iterations_remaining=${Number.isFinite(maxIterations) ? Math.max(0, Math.floor(maxIterations - passed)) : "unknown"}`);
  let consecutive = 0;
  for (const row of frontierHistoryRows(request.history).reverse()) {
    if (row.kind) continue;
    if (row.duplicate_of || row.unchanged === true) consecutive++;
    else break;
  }
  facts.push(`consecutive_unchanged_or_duplicate_submissions=${consecutive}`);
  if (request.python_workspace === true) facts.push(`scratch_files=${scratchFileInventory(request.root)}`);
  return facts;
}
class FrontierAdapter implements DomainAdapter {
  readonly domainId = "frontier_engineering";
  constructor(private request: FrontierRequest) {}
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
    // A formal verdict is one the evaluator produced, not one a precheck reported for it.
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

await serveHost<FrontierRequest>({
  adapter: request => new FrontierAdapter(request),
  policyInstructions: "controls supports parentSelection (best/diverse/root or candidate id), editMode (patch/rewrite), precheckTools (selected checker names), allowConsult, plus universal scientific controls: phase (EXPLORE/VERIFY/EXPLOIT/REFRAME), verifyBeforeSubmit (boolean), compactThresholdRatio (0.5..0.95), diagnosticFocus (array of telemetry lenses: repetition, stagnation, epistemicGaps, capabilityFriction, cognitiveProfile, resourceAndEvolution). Checkers require tools.componentAllow; omitting controls.precheckTools and guards.preflightTools inherits eligible role=\"checker\"/\"preflight\" tools in tools.componentAllow, while explicit controls.precheckTools: [] disables automatic prechecks. Consult obeys carrier permissions, controls.allowConsult, and host budgets. When an active policy restricts component use, named consult requires the exact offered subagent version; outside such a restriction, an unnamed one-time consult does not require publishing a role.",
  latestFailure: request => request.feedback?.latest_failure,
  proposeFacts: request => frontierProposeFacts(request),
  additionalEvidence: request => {
    const failure = request.feedback?.latest_failure;
    if (!["propose", "evolve"].includes(request.op) || !failure || typeof failure !== "object" || typeof request.failed_candidate_code !== "string") return {};
    return { failed_candidate: Object.entries({ ...failure, code: request.failed_candidate_code }).flatMap<Record<string, unknown>>(([field, value]) => {
      if (typeof value !== "string") return [{ field, value }];
      return Array.from({ length: Math.ceil(value.length / 3000) }, (_, index) => ({
        field, char_offset: index * 3000, text: value.slice(index * 3000, (index + 1) * 3000) }));
    }) };
  },
  checkerInputHint: (request, name) => request.python_workspace
    ? ` In python_eval, call ${name}({"code": candidate_code}) for the current edit base, use failed_candidate_code for the last failed submission, or read the desired /scratch file with pathlib.Path.read_text().`
    : " Pass the candidate source in args.code.",
  baselineScore: request => typeof request.feedback?.best_score === "number" ? request.feedback.best_score : undefined,
  evidence: (request, improved) => frontierEvidence({ ...request.feedback, task: request.task }, improved),
  domainFacts: (request, noProgressStreak) => ({ valid: request.feedback?.valid === true, pairedRatioDelta:
    request.feedback?.paired_evaluation === true && typeof request.feedback.relative_score === "number" ? request.feedback.relative_score - 1 : null, noProgressStreak }),
  validateControls(controls, effective, request) {
    const allowedDiagnosticLenses = ["repetition", "stagnation", "epistemicGaps", "capabilityFriction", "cognitiveProfile", "resourceAndEvolution"];
    if (Object.keys(controls).some(key => !["parentSelection", "editMode", "precheckTools", "allowConsult", "phase", "verifyBeforeSubmit", "compactThresholdRatio", "diagnosticFocus"].includes(key))
      || controls.parentSelection !== undefined && (typeof controls.parentSelection !== "string" || !["best", "diverse", "root", ...(request.candidate_ids ?? [])].includes(controls.parentSelection))
      || controls.editMode !== undefined && !["patch", "rewrite"].includes(String(controls.editMode))
      || controls.allowConsult !== undefined && typeof controls.allowConsult !== "boolean"
      || controls.precheckTools !== undefined && (!Array.isArray(controls.precheckTools) || controls.precheckTools.some(name => typeof name !== "string" || !effective.use.tools.componentAllow.some(ref => ref.name === name)))
      || controls.phase !== undefined && !["EXPLORE", "VERIFY", "EXPLOIT", "REFRAME"].includes(String(controls.phase))
      || controls.verifyBeforeSubmit !== undefined && typeof controls.verifyBeforeSubmit !== "boolean"
      || controls.compactThresholdRatio !== undefined && (typeof controls.compactThresholdRatio !== "number" || controls.compactThresholdRatio < 0.5 || controls.compactThresholdRatio > 0.95)
      || controls.diagnosticFocus !== undefined && (!Array.isArray(controls.diagnosticFocus) || controls.diagnosticFocus.some(lens => typeof lens !== "string" || !allowedDiagnosticLenses.includes(lens))))
      throw Error("invalid Frontier policy controls");
  },
  candidateFormat: request => (request.python_workspace
    ? 'Candidate JSON: {"artifact_ref":"host-issued ref"} cites the artifact ref the host issued for unchanged candidate bytes (shown in receipts and feedback as submission.ref) without re-sending the source; {"submit_scratch":{"path":"relative_filename","sha256":"64 lowercase hex characters"}} submits a UTF-8 file from /scratch instead — compute hashlib.sha256(Path("/scratch/relative_filename").read_bytes()).hexdigest() in the writing or validation cell, and re-verify it in the same turn you submit: hashes recorded earlier go stale when you overwrite files in /scratch. Do not print the full file merely to transfer it. Maximum size 1 MiB. Otherwise, '
    : 'Candidate JSON: ') + (request.edit_mode === "patch" ? '{"edits":[{"find":"exact unique source text","replace":"replacement text"}]} for ordered edits.'
      : '{"edits":[{"find":"exact unique source text","replace":"replacement text"}]} or {"code":"complete replacement program"}.') + ' An optional decision string carries the hypothesis. Return the submission as a top-level JSON object without "action".',
  normalizeCandidate(request, output) {
    if (request.op !== "propose") return;
    const action = output.action as Record<string, unknown> | undefined;
    const actionOp = String(action?.op ?? "").toLowerCase();
    if (action && ["submit", "submit_scratch", "submit_code", "submit_edits", "code", "edits", "edit", "patch"].includes(actionOp)) {
      let promoted = false;
      if (action.submit_scratch !== undefined) {
        if (output.submit_scratch !== undefined) throw Error("duplicate submit_scratch declaration");
        output.submit_scratch = action.submit_scratch;
        promoted = true;
      } else if (typeof action.path === "string" || typeof action.sha256 === "string") {
        if (output.submit_scratch !== undefined) throw Error("duplicate submit_scratch declaration");
        output.submit_scratch = { path: action.path, sha256: action.sha256 };
        promoted = true;
      } else if (Array.isArray(action.edits)) {
        if (output.edits !== undefined) throw Error("duplicate edits declaration");
        output.edits = action.edits;
        promoted = true;
      } else if (typeof action.find === "string" && typeof action.replace === "string") {
        if (output.edits !== undefined) throw Error("duplicate edits declaration");
        output.edits = [{ find: action.find, replace: action.replace }];
        promoted = true;
      } else if (typeof action.code === "string") {
        if (output.code !== undefined) throw Error("duplicate code declaration");
        output.code = action.code;
        promoted = true;
      }
      if (promoted) {
        if (output.decision === undefined && typeof action.decision === "string") output.decision = action.decision;
        delete output.action;
      }
    }
    if (output.action || output.stop === true) return;
    if (output.submit_scratch !== undefined) {
      if (!request.python_workspace) throw Error("submit_scratch requires python_workspace");
      if (!output.submit_scratch || typeof output.submit_scratch !== "object" || Array.isArray(output.submit_scratch) || output.code !== undefined || output.edits !== undefined)
        throw Error("submit_scratch must be exclusive with code and edits");
      const submission = readScratchSubmission(request.root, output.submit_scratch as { path: unknown; sha256: unknown });
      output.code = submission.code;
      output.submission = { path: submission.path, sha256: submission.sha256, bytes: submission.bytes.length, validation: "hash_matched" };
    }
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
    if (request.edit_mode === "patch" && output.submit_scratch === undefined && !Array.isArray(output.edits)) throw Error("patch mode requires edits");
    if (output.artifact_ref === undefined && (typeof output.code !== "string" || !output.code.trim())) throw Error("candidate code missing");
  },
  workspaceInstructions: 'Persistent Python: {"action":{"op":"python_eval","code":"..."}} analyzes candidate_code, public_metrics and evaluated_history. Variables survive turns. last_failed_cell holds {code,error} for the latest failed Python cell (null after kernel restart); inspect or locally repair that code without regenerating it. Define @tool(scope="local"|"run", layer="L1".."L5", role="digest"|"checker"|"preflight") on a one-argument JSON function to publish and mount it. Imports must be in the same cell; scratch globals cannot be tool dependencies. /scratch is the only persistent writable workspace. candidate_code, public_metrics and evaluated_history are refreshed public copies. failed_candidate_code is the exact latest failed submission (null when absent); latest_failure carries its public diagnostic. The failed source may differ from candidate_code, the current edit base. Evaluator scripts and host baseline paths are not mounted. Published tools survive kernel restart; scratch variables do not. Tools are callable in Python or run_tool. A role="checker" or role="preflight" tool receives {code} and returns {ok:boolean,error?:string}; it runs automatically before submissions unless a policy explicitly overrides precheckTools or deselects the tool. A role="digest" tool receives {raw,sequence,receipt?} on inputs and receipts and returns a JSON object automatically injected into the settled state digest. Retire a tool or remove its role to stop automatic hooks. When debugging a /scratch file, combine inspect, edit, and verify in one python_eval cell instead of spending separate turns only printing lines.\n',
  wslDistro: process.env.FRONTIER_CHECK_WSL_DISTRO,
});
