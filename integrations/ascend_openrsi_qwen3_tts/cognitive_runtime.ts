import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve, relative, dirname, sep, isAbsolute } from "node:path";
import { spawnSync } from "node:child_process";
import { serveHost, type ServeRequest } from "../../packages/cognitive-harness/src/kernel/host_serve.ts";
import type { DomainAdapter, UnitOutcome } from "../../packages/cognitive-harness/src/kernel/domain_adapter.ts";
import type { EvidenceRecord } from "../../packages/cognitive-harness/src/layered_cognitive_core.ts";

type OpenRSIRequest = ServeRequest & { working_repo_dir: string; scope_profile: "strict_omni" | "full_stack"; target_python?: string; round_idx: number };
const profiles = {
  strict_omni: { editable: ["sglang_omni/"], protected: ["sglang_omni/sampling/", "sglang_omni/models/qwen3_asr/", "benchmarks/", "tests/"] },
  full_stack: { editable: ["sglang_omni/", "sglang/", "qwen_tts/", "custom_ops/"], protected: ["sglang_omni/models/qwen3_asr/", "benchmarks/", "tests/"] },
};

function workspaceFile(request: OpenRSIRequest, name: unknown, write = false): string {
  if (typeof name !== "string" || !name || name.includes("\\") || isAbsolute(name) || name.includes(":") || name.split("/").some(p => !p || p === "." || p === ".." || p.startsWith(".")))
    throw Error("invalid workspace path");
  if (!(request.scope_profile in profiles)) throw Error("unknown scope profile");
  const profile = profiles[request.scope_profile];
  const rel = name.replace(/\/$/, "");
  if (!profile.editable.some(prefix => rel.startsWith(prefix) || !write && rel === prefix.slice(0, -1)) || profile.protected.some(prefix => rel.startsWith(prefix))
      || rel.startsWith("sglang_omni/models/") && !rel.startsWith("sglang_omni/models/qwen3_tts/"))
    throw Error("path outside candidate scope");
  const root = realpathSync(request.working_repo_dir);
  const path = resolve(root, rel);
  if (!relative(root, path) || relative(root, path).split(sep)[0] === "..") throw Error("path escape");
  for (let dir = path; dir !== root; dir = dirname(dir)) {
    if (existsSync(dir) && lstatSync(dir).isSymbolicLink()) throw Error("symlink in workspace path");
  }
  if (!write && !existsSync(path)) throw Error("file missing");
  return path;
}

function adapter(request: OpenRSIRequest): DomainAdapter {
  return {
    domainId: "openrsi-qwen3-tts",
    describe: () => ({ taskPrompt: request.task, nativeTools: ["repo_search", "repo_read", "repo_patch", "repo_write", "local_check"],
      unitName: "optimization round", budgets: { maxActionsPerPass: 40, maxActionsPerCall: 40 },
      defaultEvolution: { mode: "on_events", onEvents: ["invalid", "no_progress", "stage_shift"], maxRounds: 1 } }),
    onInput: raw => [{ unitId: (raw as OpenRSIRequest).round_idx, actor: "task", kind: "input", payload: { task: request.task } }],
    onReceipt: raw => [{ unitId: Number((raw as OpenRSIRequest).pass_result?.pass ?? 0), actor: "task", kind: "receipt", provenance: "evaluator", payload: { feedback: (raw as OpenRSIRequest).feedback ?? {} } }],
    closeUnit: raw => {
      const r = raw as OpenRSIRequest;
      const f = r.feedback ?? {};
      const outcome = f.unit_outcome_compat as Record<string, unknown> | undefined;
      return { unitId: Number(r.pass_result?.pass ?? 0), valid: outcome?.valid === true, score: typeof outcome?.score === "number" ? outcome.score : null,
        done: false, failures: typeof outcome?.failures === "number" ? outcome.failures : 1,
        noProgress: f.score_record_improved !== true, provenance: "evaluator",
        summary: String(f.validation_diagnostic ?? ""), failureSignature: String(outcome?.failureSignature ?? f.failure_signature ?? ""),
        domainFacts: { ...(outcome?.domainFacts as Record<string, unknown> | undefined), retained: f.score_record_improved === true } } satisfies UnitOutcome;
    },
    workspaceContext: () => ({ working_repo_dir: request.working_repo_dir, scope_profile: request.scope_profile }),
  };
}

const nativeActions = Object.fromEntries(["repo_search", "repo_read", "repo_patch", "repo_write", "local_check"].map(op => [op,
  (request: OpenRSIRequest, action: Record<string, unknown>) => {
    if (op === "local_check") {
      if (action.kind !== "syntax") throw Error("unsupported local check");
      const path = workspaceFile(request, action.path);
      if (!path.endsWith(".py")) throw Error("syntax check requires Python file");
      const run = spawnSync(request.target_python ?? "python", ["-B", "-c", "import ast,sys; ast.parse(open(sys.argv[1],encoding='utf-8').read())", path],
        { encoding: "utf8", timeout: 10000, env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" } });
      return { ok: run.status === 0, error: run.status === 0 ? undefined : String(run.stderr || run.error).slice(0, 500) };
    }
    if (op === "repo_search") {
      if (typeof action.pattern !== "string" || !action.pattern || action.pattern.length > 200) throw Error("invalid search pattern");
      const prefix = typeof action.path === "string" ? action.path : "";
      const roots = prefix ? [workspaceFile(request, prefix)] : profiles[request.scope_profile].editable.map(p => join(request.working_repo_dir, p));
      const results: Array<{ path: string; line: number; text: string }> = [];
      const visit = (path: string) => {
        if (results.length >= 40) return;
        const rel = relative(request.working_repo_dir, path).replaceAll("\\", "/");
        if (lstatSync(path).isSymbolicLink() || rel.split("/").some(p => p.startsWith(".") || p === "__pycache__")) return;
        try { workspaceFile(request, rel, false); } catch { return; }
        if (lstatSync(path).isDirectory()) { for (const entry of readdirSync(path)) visit(join(path, entry)); return; }
        if (!path.endsWith(".py") && !path.endsWith(".json")) return;
        if (lstatSync(path).size > 1024 * 1024) return;
        for (const [i, line] of readFileSync(path, "utf8").split("\n").entries())
          if (line.includes(action.pattern as string) && results.length < 40) results.push({ path: rel, line: i + 1, text: line.slice(0, 240) });
      };
      for (const path of roots) if (existsSync(path)) visit(path);
      return { results };
    }
    const path = workspaceFile(request, action.path, op === "repo_write");
    if (op === "repo_read") {
      if (!lstatSync(path).isFile()) throw Error("file required");
      if (lstatSync(path).size > 1024 * 1024) throw Error("file too large");
      const lines = readFileSync(path, "utf8").split("\n");
      const start = Math.max(1, Number(action.start_line ?? 1));
      if (!Number.isSafeInteger(start)) throw Error("invalid line range");
      return { path: action.path, start_line: start, lines: lines.slice(start - 1, start - 1 + 160) };
    }
    if (op === "repo_patch") {
      if (!lstatSync(path).isFile()) throw Error("file required");
      if (!Array.isArray(action.edits) || !action.edits.length) throw Error("edits required");
      let source = readFileSync(path, "utf8");
      for (const edit of action.edits) {
        if (typeof edit?.find !== "string" || !edit.find || typeof edit.replace !== "string" || source.split(edit.find).length !== 2)
          throw Error("patch anchor must occur exactly once");
        source = source.replace(edit.find, edit.replace);
      }
      if (Buffer.byteLength(source) > 32 * 1024 * 1024) throw Error("file too large");
      writeFileSync(path, source);
      return { changed: true, path: action.path };
    }
    if (typeof action.content !== "string" || Buffer.byteLength(action.content) > 32 * 1024 * 1024) throw Error("invalid content");
    if (existsSync(path) && !lstatSync(path).isFile()) throw Error("file required");
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, action.content);
    return { changed: true, path: action.path };
  }]));

await serveHost<OpenRSIRequest>({
  adapter, nativeActions,
  nativeActionGuide: 'Use {"action":{"op":"repo_search","pattern":"Talker"}}, repo_read with path/start_line, repo_patch with path/edits, repo_write with path/content, or local_check with kind:"syntax" and path. All paths are relative to the candidate workspace.',
  workspaceInstructions: "",
  evidence: (r, improved): EvidenceRecord => ({ scopeId: "openrsi-qwen3-tts", contextKey: String(r.feedback?.parent_commit ?? "baseline"),
    actionLabel: String(r.feedback?.candidate ?? "round"), valid: r.feedback?.valid === true, progressed: improved,
    completed: false, failed: r.feedback?.valid === false, facts: [`score=${String(r.feedback?.score ?? "unknown")}`] }),
  domainFacts: r => ({ scope_profile: r.scope_profile, best_score: Number(r.feedback?.score ?? 1) }),
  validateControls: () => {},
  candidateFormat: () => 'Edit candidate files with repo_patch/repo_write; then submit {"decision":"short hypothesis","code":"workspace-edits"}. The host checks the actual Git diff.',
  normalizeCandidate: (r, output) => {
    if (r.op === "propose" && !output.action && !output.stop && output.code !== "workspace-edits")
      throw Error("submit workspace-edits after editing candidate files");
    if (r.op === "propose" && !output.action && !output.stop && output.code === "workspace-edits") {
      const status = spawnSync("git", ["-C", r.working_repo_dir, "status", "--porcelain", "--untracked-files=all"],
        { encoding: "utf8", timeout: 10000 });
      if (status.status !== 0) throw Error(`candidate Git status failed: ${String(status.stderr || status.error)}`);
      if (!status.stdout.trim()) throw Error("workspace-edits requires an actual candidate diff");
    }
  },
});
