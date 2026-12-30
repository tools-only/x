import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";

const CODE_EXTS = new Set([
  ".py", ".js", ".ts", ".mjs", ".cjs", ".sh", ".ps1",
  ".c", ".cc", ".cpp", ".h", ".hpp", ".rs", ".go", ".java",
  ".cu", ".cuh", ".sql", ".json", ".toml", ".yaml", ".yml", ".md", ".txt",
]);
const SKIP_DIRS = new Set(["__pycache__", ".git", "node_modules", ".pytest_cache"]);

export type ExperimentLedgerOptions = {
  ledgerPath?: string;
  branchesDir?: string;
  stateFilePath?: string;
  cacheDir?: string;
  maxChars?: number;
};

export type LocalExperimentEntry = {
  experiment_id?: string;
  entry_type?: string;
  id?: string;
  need_kind?: string;
  scope?: string;
  summary?: string;
  resolved?: boolean;
  resolved_need?: string;
  resolves_need?: string;
  need_ref?: string;
  receipt_ref?: string;
  iteration?: number | null;
  hypothesis?: string;
  artifact_ref?: string | null;
  branch?: string | null;
  lever_class?: string | null;
  verdict?: string;
  refuted?: boolean;
  conclusion?: string;
  next_step?: string;
  metrics?: Record<string, unknown>;
};

export type AgentRequestSummary = {
  iteration?: number;
  summary: string;
  kind?: string;
  scope?: string;
  id?: string;
};

export type DerivedCacheEntry = {
  ns: string;
  key: string;
  scope: string;
  meta: Record<string, unknown>;
  provenance: Record<string, unknown>;
  updated_at?: string;
  expired: boolean;
};

export type DerivedCacheSummary = {
  namespaces: string[];
  total_entries: number;
  expired_entries: number;
  last_updated_at: string | null;
  usage?: {
    puts: number;
    reads: number;
    hits: number;
    hit_rate: number | null;
    distinct_hit_keys: number;
    unreferenced_entries: number;
  };
};

export type WorkspaceBranchSummary = {
  path: string;
  bytes: number;
  mtimeMs: number;
  lastVerdict?: string;
  lastConclusion?: string;
};

export type DraftBackupSummary = {
  path: string;
  sha12?: string;
  bytes?: number;
};

export type LocalTrendSummary = {
  n: number;
  trend: string;
  latest_s?: number | null;
};

export type ExperimentLedgerSummary = {
  local_count: number;
  active_branches: Array<{ path: string; last_verdict?: string; last_conclusion?: string; local_trend?: LocalTrendSummary; seconds?: number | null }>;
  recent_local: Array<{ id?: string; verdict: string; lever_class?: string; hypothesis: string; conclusion?: string; next_step?: string }>;
  refuted_directions: Array<{ hypothesis: string; lever_class?: string; conclusion?: string; id?: string; branch?: string }>;
  draft_backups: DraftBackupSummary[];
  agent_requests?: AgentRequestSummary[];
};

const clip = (value: unknown, limit: number): string => {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  return text.length <= limit ? text : `${text.slice(0, Math.max(0, limit - 3))}...`;
};

function readLedgerEntries(ledgerPath: string | undefined): LocalExperimentEntry[] {
  if (!ledgerPath || !existsSync(ledgerPath)) return [];
  let text = "";
  try { text = readFileSync(ledgerPath, "utf8"); } catch { return []; }
  const lines = text.split(/\r?\n/).filter(Boolean).slice(-200);
  const rows: LocalExperimentEntry[] = [];
  for (const line of lines) {
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        rows.push(parsed as LocalExperimentEntry);
      }
    } catch { /* skip malformed line */ }
  }
  return rows;
}

function isCacheEntryExpired(env: Record<string, any>, nowEpochSeconds: number): boolean {
  const ttl = env.ttl_s;
  if (ttl === null || ttl === undefined) return false;
  const ttlVal = Number(ttl);
  const updatedVal = Number(env.updated_epoch ?? 0);
  if (!Number.isFinite(ttlVal) || !Number.isFinite(updatedVal)) return false;
  if (ttlVal < 0) return false;
  return (nowEpochSeconds - updatedVal) > ttlVal;
}

export function readDerivedCacheEntries(cacheDir: string | undefined): DerivedCacheEntry[] {
  if (!cacheDir) return [];
  const base = resolve(cacheDir);
  if (!existsSync(base)) return [];
  let nsDirs: string[] = [];
  try {
    nsDirs = readdirSync(base, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && !String(entry.name).startsWith(".tmp_"))
      .map(entry => String(entry.name))
      .sort();
  } catch { return []; }
  const nowEpochSeconds = Date.now() / 1000;
  const items: DerivedCacheEntry[] = [];
  for (const nsName of nsDirs) {
    const nsPath = join(base, nsName);
    let fileNames: string[] = [];
    try {
      fileNames = readdirSync(nsPath, { withFileTypes: true })
        .filter(entry => entry.isFile() && String(entry.name).endsWith(".json") && !String(entry.name).startsWith(".tmp_"))
        .map(entry => String(entry.name))
        .sort();
    } catch { continue; }
    for (const fileName of fileNames) {
      let env: any;
      try { env = JSON.parse(readFileSync(join(nsPath, fileName), "utf8")); } catch { continue; }
      if (!env || typeof env !== "object" || Array.isArray(env)) continue;
      items.push({
        ns: String(env.ns ?? nsName),
        key: String(env.key ?? fileName.replace(/\.json$/, "")),
        scope: typeof env.scope === "string" ? env.scope : "run",
        meta: env.meta && typeof env.meta === "object" && !Array.isArray(env.meta) ? env.meta : {},
        provenance: env.provenance && typeof env.provenance === "object" && !Array.isArray(env.provenance) ? env.provenance : {},
        ...(typeof env.updated_at === "string" ? { updated_at: env.updated_at } : {}),
        expired: isCacheEntryExpired(env, nowEpochSeconds),
      });
    }
  }
  items.sort((a, b) => (a.ns < b.ns ? -1 : a.ns > b.ns ? 1 : a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  return items;
}

export function summarizeDerivedCache(cacheDir: string | undefined): DerivedCacheSummary {
  const entries = readDerivedCacheEntries(cacheDir);
  const namespaces = Array.from(new Set(entries.map(entry => entry.ns))).sort();
  const expiredEntries = entries.filter(entry => entry.expired).length;
  const timestamps = entries
    .map(entry => entry.updated_at)
    .filter((value): value is string => typeof value === "string");
  const summary: DerivedCacheSummary = {
    namespaces,
    total_entries: entries.length - expiredEntries,
    expired_entries: expiredEntries,
    last_updated_at: timestamps.length ? timestamps.reduce((a, b) => (b > a ? b : a)) : null,
  };
  const logPath = cacheDir ? join(resolve(cacheDir), ".cache_events.jsonl") : undefined;
  if (logPath && existsSync(logPath)) {
    let puts = 0;
    let reads = 0;
    let hits = 0;
    const hitKeys = new Set<string>();
    try {
      const lines = readFileSync(logPath, "utf8").split(/\r?\n/);
      for (const raw of lines) {
        const line = raw.trim();
        if (!line) continue;
        let rec: Record<string, unknown>;
        try { rec = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
        const op = String(rec.op ?? "");
        const ns = String(rec.ns ?? "");
        const key = String(rec.key ?? "");
        if (op === "put") {
          puts++;
        } else if (op === "get") {
          reads++;
          if (rec.hit === true) {
            hits++;
            if (ns && key) hitKeys.add(`${ns}/${key}`);
          }
        }
      }
    } catch { /* ignore unreadable event log */ }
    const activeEntries = entries.filter(entry => !entry.expired);
    const unreferencedEntries = activeEntries.filter(entry => !hitKeys.has(`${entry.ns}/${entry.key}`)).length;
    summary.usage = {
      puts,
      reads,
      hits,
      hit_rate: reads > 0 ? Number((hits / reads).toFixed(4)) : null,
      distinct_hit_keys: hitKeys.size,
      unreferenced_entries: unreferencedEntries,
    };
  }
  return summary;
}

/** Full index of active derived cache entries for TASK prompts (no silent dropping or truncation). */
export function renderDerivedCacheIndex(
  cacheDir: string | undefined,
): { text: string; refs: string[] } {
  const active = readDerivedCacheEntries(cacheDir).filter(entry => !entry.expired);
  if (active.length === 0) return { text: "", refs: [] };
  const explicit = active
    .filter(entry => entry.ns !== "reuse")
    .sort((a, b) => {
      const bTime = b.updated_at ? Date.parse(b.updated_at) : NaN;
      const aTime = a.updated_at ? Date.parse(a.updated_at) : NaN;
      if (Number.isFinite(bTime) && Number.isFinite(aTime) && bTime !== aTime) return bTime - aTime;
      return a.ns < b.ns ? -1 : a.ns > b.ns ? 1 : a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
    });
  const reuseEntries = active.filter(entry => entry.ns === "reuse");
  const lines: string[] = ["[Derived Cache (import harness_ctx as ctx)]"];
  const refs: string[] = [];
  for (const entry of explicit) {
    const ref = `${entry.ns}/${entry.key}`;
    const tags: string[] = [];
    const actor = typeof entry.provenance?.actor === "string" && entry.provenance.actor.trim()
      ? entry.provenance.actor.trim() : "";
    if (actor) tags.push(`by=${actor}`);
    const metaSummary = typeof entry.meta?.summary === "string" && entry.meta.summary.trim()
      ? entry.meta.summary.trim() : "";
    const srcArtifact = typeof entry.provenance?.source_artifact === "string" && entry.provenance.source_artifact.trim()
      ? entry.provenance.source_artifact.trim() : "";
    if (metaSummary) tags.push(metaSummary);
    else if (srcArtifact) tags.push(`src=${srcArtifact}`);
    const tagText = tags.length ? ` [${tags.join("; ")}]` : "";
    lines.push(`- ${ref}${tagText} -> ctx.cache_get(${JSON.stringify(entry.ns)}, ${JSON.stringify(entry.key)})`);
    refs.push(ref);
  }
  if (reuseEntries.length > 0) {
    lines.push(`- reuse: ${reuseEntries.length} auto-cached entries (auto-matched by ctx.run_bench/profile/pure tools; inspect via ctx.cache_list("reuse"))`);
    refs.push("reuse/*");
  }
  return { text: lines.join("\n"), refs };
}

function readStateSnapshot(stateFilePath: string | undefined): Record<string, any> {
  if (!stateFilePath || !existsSync(stateFilePath)) return {};
  try {
    const parsed = JSON.parse(readFileSync(stateFilePath, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch { return {}; }
}

function scanBranches(
  branchesDir: string | undefined,
  ledgerPath: string | undefined,
  rows: LocalExperimentEntry[],
): WorkspaceBranchSummary[] {
  if (!branchesDir || !existsSync(branchesDir)) return [];
  const absLedger = ledgerPath ? resolve(ledgerPath) : undefined;
  const absBranches = resolve(branchesDir);
  const dirName = absBranches.split(/[\\/]/).filter(Boolean).pop() ?? "work";
  const latestByKey = new Map<string, LocalExperimentEntry>();
  for (const row of rows) {
    if (typeof row.artifact_ref === "string" && row.artifact_ref) latestByKey.set(row.artifact_ref, row);
    if (typeof row.branch === "string" && row.branch) latestByKey.set(row.branch, row);
  }
  const found: WorkspaceBranchSummary[] = [];
  const visit = (dir: string, depth: number) => {
    if (depth > 1 || found.length >= 24) return;
    let entries: ReturnType<typeof readdirSync>;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries as any[]) {
      const name = String(entry.name);
      if (name.startsWith(".") || SKIP_DIRS.has(name)) continue;
      const full = join(dir, name);
      if (entry.isDirectory()) {
        visit(full, depth + 1);
      } else if (entry.isFile()) {
        if (absLedger && resolve(full) === absLedger) continue;
        if (!CODE_EXTS.has(extname(name).toLowerCase())) continue;
        let st;
        try { st = statSync(full); } catch { continue; }
        const relInside = resolve(full).slice(absBranches.length).replace(/^[\\/]+/, "").replaceAll("\\", "/");
        const relPath = `${dirName}/${relInside}`;
        const last = latestByKey.get(relPath) ?? latestByKey.get(name);
        found.push({
          path: relPath,
          bytes: st.size,
          mtimeMs: st.mtimeMs,
          ...(last?.verdict ? { lastVerdict: String(last.verdict) } : {}),
          ...(last?.conclusion ? { lastConclusion: clip(last.conclusion, 72) } : {}),
        });
      }
    }
  };
  visit(absBranches, 0);
  found.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return found.slice(0, 8);
}

function uniqueRefuted(rows: LocalExperimentEntry[], limit: number) {
  const seen = new Set<string>();
  const out: Array<{ hypothesis: string; lever_class?: string; conclusion?: string; id?: string; branch?: string }> = [];
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i];
    const verdict = String(row.verdict ?? "").toLowerCase();
    if (!row.refuted && verdict !== "refuted") continue;
    const hyp = clip(row.hypothesis, 80);
    const lc = row.lever_class ? clip(row.lever_class, 32) : "";
    const key = `${hyp.toLowerCase()}|${lc.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      hypothesis: hyp,
      ...(lc ? { lever_class: lc } : {}),
      ...(row.conclusion ? { conclusion: clip(row.conclusion, 72) } : {}),
      ...(row.experiment_id ? { id: String(row.experiment_id) } : {}),
      ...(typeof row.branch === "string" && row.branch ? { branch: clip(row.branch, 48) } : {}),
    });
    if (out.length >= limit) break;
  }
  out.reverse();
  return out;
}

function extractDraftBackups(snap: Record<string, any>): DraftBackupSummary[] {
  const raw = Array.isArray(snap.draft_backups) ? snap.draft_backups : [];
  return raw
    .filter((d: any) => d && typeof d === "object" && typeof d.path === "string" && d.path)
    .slice(0, 5)
    .map((d: any) => ({
      path: String(d.path),
      ...(typeof d.sha12 === "string" ? { sha12: d.sha12 } : {}),
      ...(typeof d.bytes === "number" ? { bytes: d.bytes } : {}),
    }));
}

const _fmt_num = (value: number): string => {
  const rounded = Math.round(value * 100) / 100;
  return String(rounded);
};

/** Recent local score/wall-time trend for one branch (or the whole local ledger). */
export function computeLocalTrend(
  rows: LocalExperimentEntry[],
  branch?: string,
): LocalTrendSummary | undefined {
  const filtered = branch
    ? rows.filter(row => row.artifact_ref === branch || row.branch === branch)
    : rows;
  const picked: number[] = [];
  for (let i = filtered.length - 1; i >= 0 && picked.length < 3; i--) {
    const row = filtered[i];
    const metrics = row.metrics ?? {};
    const candidates = [metrics.score, metrics.median, (row as any).score];
    let value: number | null = null;
    for (const raw of candidates) {
      if (typeof raw === "number" && Number.isFinite(raw)) { value = raw; break; }
    }
    if (value !== null) picked.push(value);
  }
  const recent = picked.reverse();
  if (!recent.length) return undefined;
  const trend = recent.map(_fmt_num).join("->");
  let latestS: number | null = null;
  for (let i = filtered.length - 1; i >= 0; i--) {
    const metrics = filtered[i].metrics ?? {};
    const raw = metrics.wall_s ?? metrics.elapsed_s ?? metrics.elapsed_median_s;
    if (typeof raw === "number" && Number.isFinite(raw)) { latestS = Math.round(raw * 10) / 10; break; }
  }
  return { n: recent.length, trend, latest_s: latestS };
}

/** Compact factual frontier summary (no heuristic anchor tags or advice).
 *  Derives top-score and valid/invalid counts from raw `solutions[]` when
 *  legacy `radar_frontier` is absent. */
function radarSummaryLines(snap: Record<string, any>): string[] {
  const radar = snap.radar_frontier && typeof snap.radar_frontier === "object"
    ? snap.radar_frontier as Record<string, any>
    : null;
  let topIter: unknown;
  let topScore: unknown;
  let topEval: unknown;
  let topBudget: unknown;
  let topSha: unknown;
  let validN = 0;
  let invalidN = 0;
  let headroomRaw: unknown;
  if (radar) {
    topIter = radar.top_iter;
    topScore = radar.top_score;
    topEval = radar.top_eval_s;
    topBudget = radar.top_budget_pct;
    topSha = radar.top_sha8;
    validN = Number(radar.evals_valid ?? 0);
    invalidN = Number(radar.evals_invalid ?? 0);
    headroomRaw = radar.headroom_s;
  } else if (Array.isArray(snap.solutions) && snap.solutions.length > 0) {
    const sols = snap.solutions.filter((s: unknown): s is Record<string, any> => Boolean(s && typeof s === "object"));
    const valid = sols.filter(s => s.valid === true && typeof s.score === "number" && Number.isFinite(s.score));
    validN = sols.filter(s => s.valid === true).length;
    invalidN = sols.length - validN;
    if (valid.length === 0) {
      return [`frontier: evals=${validN}v/${invalidN}i`];
    }
    const top = valid.reduce((best, cur) => {
      if (cur.score > best.score) return cur;
      if (cur.score === best.score && typeof cur.eval_s === "number" && typeof best.eval_s === "number" && cur.eval_s < best.eval_s) return cur;
      return best;
    });
    topIter = top.iter;
    topScore = top.score;
    topEval = top.eval_s;
    topBudget = top.eval_budget_pct;
    topSha = top.sha8;
    if (typeof snap.eval_timeout_s === "number" && snap.eval_timeout_s > 0 && typeof topEval === "number") {
      headroomRaw = Math.max(0, snap.eval_timeout_s - topEval);
    }
  } else {
    return [];
  }
  const topScoreStr = typeof topScore === "number" ? _fmt_num(topScore) : "n/a";
  const topEvalStr = typeof topEval === "number" ? `${Math.round(topEval)}s` : "?s";
  const topBudgetStr = typeof topBudget === "number" ? `${Math.round(topBudget)}%` : "?%";
  const topShaStr = typeof topSha === "string" ? topSha : "?";
  const headroom = typeof headroomRaw === "number" ? ` | headroom=${Math.round(headroomRaw)}s` : "";
  return [`frontier: top=it${topIter}(${topScoreStr}, ${topEvalStr}, budget=${topBudgetStr}, sha=${topShaStr}) | evals=${validN}v/${invalidN}i${headroom}`];
}

function lineageLinesFromSnapshot(snap: Record<string, any>, maxRows: number): string[] {
  const solutions = Array.isArray(snap.solutions) ? snap.solutions : [];
  const picked: string[] = [];
  for (const sol of solutions.slice(-maxRows)) {
    if (!sol || typeof sol !== "object") continue;
    const score = typeof sol.score === "number" ? _fmt_num(sol.score) : "n/a";
    const delta = typeof sol.delta_best === "number" && sol.delta_best > 0
      ? `(+${_fmt_num(sol.delta_best)})` : "";
    const evalPart = typeof sol.eval_s === "number" ? `${Math.round(sol.eval_s)}s` : "?s";
    const budget = typeof sol.eval_budget_pct === "number" ? `(${Math.round(sol.eval_budget_pct)}%)` : "";
    const kind = sol.change_kind ? ` [${String(sol.change_kind)}${sol.structure_delta_summary ? `: ${clip(String(sol.structure_delta_summary).replace(/^\w+: /, ""), 48)}` : ""}]` : "";
    const archiveName = sol.archive_file ? String(sol.archive_file).split(/[\\/]/).pop() : "";
    const archive = archiveName ? ` ${archiveName}` : "";
    picked.push(`  it${sol.iter}<-it${sol.parent_iter ?? "?"} ${score}${delta} ${evalPart}${budget}${kind}${archive}`);
  }
  return picked;
}

function branchTrendLines(snap: Record<string, any>, rows: LocalExperimentEntry[]): { branchLine?: string; workLine?: string } {
  const workRaw = Array.isArray(snap.workspace_branches) ? snap.workspace_branches : [];
  const workBranches: Array<{ path: string; score?: number; count: number; seconds?: number | null; trend?: string }> = [];
  for (const wb of workRaw) {
    if (!wb || typeof wb !== "object" || typeof wb.path !== "string" || !wb.path) continue;
    const trend = computeLocalTrend(rows, wb.path);
    if (trend) workBranches.push({ path: wb.path, count: trend.n, trend: trend.trend, seconds: trend.latest_s ?? null });
  }
  const bestBranch = workBranches[0];
  const branchLine = bestBranch
    ? `work: ${clip(bestBranch.path, 48)} [${bestBranch.trend}, n=${bestBranch.count}${bestBranch.seconds != null ? `, ${bestBranch.seconds}s` : ""}]`
    : undefined;
  return { branchLine, workLine: branchLine };
}

function activeAgentRequests(rawRows: LocalExperimentEntry[], snap: Record<string, any>): AgentRequestSummary[] {
  const resolvedIds = new Set<string>();
  for (const row of rawRows) {
    if (row.entry_type === "task_need") continue;
    for (const key of ["resolved_need", "resolves_need", "need_ref"] as const) {
      const value = row[key];
      if (typeof value === "string" && value.trim()) resolvedIds.add(value.trim());
    }
  }
  const snapIter = Number(snap.iteration);
  const currentIteration = Number.isFinite(snapIter) ? snapIter : undefined;
  const out: AgentRequestSummary[] = [];
  for (const need of rawRows) {
    if (need.entry_type !== "task_need") continue;
    if (need.resolved === true) continue;
    const needId = typeof need.id === "string" ? need.id.trim() : "";
    if (needId && resolvedIds.has(needId)) continue;
    const iter = typeof need.iteration === "number" && Number.isFinite(need.iteration) ? need.iteration : undefined;
    if (currentIteration !== undefined && iter !== undefined && iter < Math.max(0, currentIteration - 1)) continue;
    const summary = clip(need.summary, 160);
    if (!summary) continue;
    out.push({
      ...(iter !== undefined ? { iteration: iter } : {}),
      summary,
      ...(need.need_kind ? { kind: clip(need.need_kind, 24) } : {}),
      ...(need.scope ? { scope: clip(need.scope, 24) } : {}),
      ...(needId ? { id: needId } : {}),
    });
  }
  return out.slice(-2);
}

const normalizeRefPath = (value: unknown): string => {
  return String(value ?? "").trim().replaceAll("\\", "/").replace(/^\.\/+/, "").replace(/\/+/g, "/");
};

function workspaceRelative(value: string, workspaceRoot: string | undefined): string {
  const raw = normalizeRefPath(value);
  if (!raw) return "";
  if (!workspaceRoot) return raw;
  const abs = isAbsolute(value) ? resolve(value) : resolve(workspaceRoot, value);
  const rel = relative(workspaceRoot, abs);
  if (rel && !rel.startsWith("..") && !isAbsolute(rel)) return normalizeRefPath(rel);
  return raw;
}

function cacheSelectionContext(
  snap: Record<string, any>,
  options: ExperimentLedgerOptions,
  rows: LocalExperimentEntry[],
) {
  const workspaceRoot = typeof snap.workspace === "string" && snap.workspace.trim()
    ? resolve(snap.workspace)
    : options.stateFilePath
      ? dirname(resolve(options.stateFilePath))
      : options.branchesDir
        ? dirname(resolve(options.branchesDir))
        : undefined;
  const artifacts = new Set<string>();
  const basenames = new Set<string>();
  const addArtifact = (value: unknown) => {
    if (typeof value !== "string" || !value.trim()) return;
    const raw = normalizeRefPath(value);
    const rel = workspaceRelative(value, workspaceRoot) || raw;
    for (const candidate of [raw, rel]) {
      if (!candidate) continue;
      artifacts.add(candidate.toLowerCase());
      basenames.add(basename(candidate).toLowerCase());
    }
  };
  addArtifact(snap.target_file);
  addArtifact(snap.best_file);
  if (snap.parent && typeof snap.parent === "object") {
    const parent = snap.parent as Record<string, any>;
    addArtifact(parent.candidate);
    addArtifact(parent.archive_file);
    addArtifact(parent.artifact_ref);
    addArtifact(parent.branch);
  }
  if (Array.isArray(snap.staged_files)) {
    for (const file of snap.staged_files) addArtifact(file);
  }
  if (Array.isArray(snap.workspace_branches)) {
    for (const branch of snap.workspace_branches) {
      if (branch && typeof branch === "object") addArtifact((branch as Record<string, any>).path);
    }
  }
  for (const row of rows.slice(-8)) {
    addArtifact(row.artifact_ref);
    addArtifact(row.branch);
  }
  const ledgerRefs = new Set<string>();
  const receiptRefs = new Set<string>();
  const addRef = (target: Set<string>, value: unknown) => {
    if (typeof value === "string" && value.trim()) target.add(value.trim().toLowerCase());
  };
  const addIterationRefs = (target: Set<string>, iteration: number) => {
    addRef(target, String(iteration));
    addRef(target, `it${iteration}`);
    addRef(target, `iter${iteration}`);
    addRef(target, `exp${iteration}`);
  };
  const snapIter = Number(snap.iteration);
  const iteration = Number.isFinite(snapIter) ? snapIter : undefined;
  if (iteration !== undefined) addIterationRefs(ledgerRefs, iteration);
  for (const row of rows.slice(-8)) addRef(ledgerRefs, row.experiment_id);
  addRef(receiptRefs, snap.receipt_ref);
  for (const holder of [snap.last_receipt, snap.last_decision, snap.latest_receipt]) {
    if (holder && typeof holder === "object") {
      const h = holder as Record<string, any>;
      addRef(receiptRefs, h.receipt_ref);
      addRef(receiptRefs, h.receipt_id);
      addRef(receiptRefs, h.action_id);
      addRef(receiptRefs, h.id);
    }
  }
  for (const row of rows.slice(-8)) addRef(receiptRefs, row.receipt_ref);
  return { artifacts, basenames, ledgerRefs, receiptRefs, iteration };
}

function cacheRefScore(entry: DerivedCacheEntry, context: ReturnType<typeof cacheSelectionContext>): number {
  const prov = entry.provenance;
  let score = 0;
  if (typeof prov.source_artifact === "string" && prov.source_artifact.trim()) {
    const src = normalizeRefPath(prov.source_artifact);
    const low = src.toLowerCase();
    if (context.artifacts.has(low)) score += 8;
    else if (context.basenames.has(basename(low))) score += 4;
    else {
      for (const artifact of context.artifacts) {
        if (artifact.endsWith(`/${low}`) || low.endsWith(`/${artifact}`)) {
          score += 5;
          break;
        }
      }
    }
  }
  if (typeof prov.ledger_ref === "string" && context.ledgerRefs.has(prov.ledger_ref.trim().toLowerCase())) score += 6;
  if (typeof prov.receipt_ref === "string" && context.receiptRefs.has(prov.receipt_ref.trim().toLowerCase())) score += 6;
  const provIter = Number(prov.iteration);
  if (Number.isFinite(provIter) && context.iteration !== undefined && provIter === context.iteration) score += 2;
  return score;
}

function selectReusableCacheEntries(
  entries: DerivedCacheEntry[],
  snap: Record<string, any>,
  options: ExperimentLedgerOptions,
  rows: LocalExperimentEntry[],
): DerivedCacheEntry[] {
  const active = entries.filter(entry => !entry.expired);
  if (active.length === 0) return [];
  const context = cacheSelectionContext(snap, options, rows);
  const scored = active.map(entry => ({ entry, score: cacheRefScore(entry, context) }));
  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const bTime = b.entry.updated_at ? Date.parse(b.entry.updated_at) : NaN;
    const aTime = a.entry.updated_at ? Date.parse(a.entry.updated_at) : NaN;
    if (Number.isFinite(bTime) && Number.isFinite(aTime) && bTime !== aTime) return bTime - aTime;
    return a.entry.ns < b.entry.ns ? -1 : a.entry.ns > b.entry.ns ? 1 : a.entry.key < b.entry.key ? -1 : a.entry.key > b.entry.key ? 1 : 0;
  });
  return scored.slice(0, 3).map(item => item.entry);
}

function reusableCacheLine(entry: DerivedCacheEntry): string {
  const prov = entry.provenance;
  // The reference itself must be lossless: cache_get(ns, key) cannot resolve a clipped hash.
  // Metadata can be shortened, and the caller can use cache_list(ns) for other entries.
  const parts = [`${entry.ns}/${entry.key}`];
  if (typeof prov.source_artifact === "string" && prov.source_artifact.trim()) {
    parts.push(`source=${clip(prov.source_artifact, 28)}`);
  }
  if (typeof prov.ledger_ref === "string" && prov.ledger_ref.trim()) {
    parts.push(`exp=${clip(prov.ledger_ref, 18)}`);
  }
  const version = prov.version ?? prov.iteration;
  if (version !== undefined && version !== null && String(version).trim()) {
    parts.push(`v=${clip(version, 12)}`);
  }
  return `- ${parts.join(" | ")}`;
}

export function summarizeExperimentLedger(options: ExperimentLedgerOptions): ExperimentLedgerSummary {
  const rawRows = readLedgerEntries(options.ledgerPath);
  const rows = rawRows.filter(row => row.entry_type !== "task_need");
  const snap = readStateSnapshot(options.stateFilePath);
  const branches = scanBranches(options.branchesDir, options.ledgerPath, rows);
  const drafts = extractDraftBackups(snap);
  const refuted = uniqueRefuted(rows, 5);
  const agentRequests = activeAgentRequests(rawRows, snap);
  return {
    local_count: rows.length,
    active_branches: branches.slice(0, 5).map(b => {
      const trend = computeLocalTrend(rows, b.path);
      return {
        path: b.path,
        ...(b.lastVerdict ? { last_verdict: b.lastVerdict } : {}),
        ...(b.lastConclusion ? { last_conclusion: b.lastConclusion } : {}),
        ...(trend ? { local_trend: trend } : {}),
        ...(trend?.latest_s != null ? { seconds: trend.latest_s } : {}),
      };
    }),
    recent_local: rows.slice(-4).map(row => ({
      ...(row.experiment_id ? { id: String(row.experiment_id) } : {}),
      verdict: String(row.verdict ?? "inconclusive"),
      ...(row.lever_class ? { lever_class: clip(row.lever_class, 32) } : {}),
      hypothesis: clip(row.hypothesis, 80),
      ...(row.conclusion ? { conclusion: clip(row.conclusion, 72) } : {}),
      ...(row.next_step ? { next_step: clip(row.next_step, 100) } : {}),
    })),
    refuted_directions: refuted,
    draft_backups: drafts,
    ...(agentRequests.length > 0 ? { agent_requests: agentRequests } : {}),
  };
}

function resolveCacheDir(options: ExperimentLedgerOptions, snap: Record<string, any>): string | undefined {
  if (typeof options.cacheDir === "string" && options.cacheDir.trim()) return resolve(options.cacheDir);
  const workspaceRoot = typeof snap.workspace === "string" && snap.workspace.trim()
    ? resolve(snap.workspace)
    : options.stateFilePath
      ? dirname(resolve(options.stateFilePath))
      : options.branchesDir
        ? dirname(resolve(options.branchesDir))
        : undefined;
  return workspaceRoot ? join(workspaceRoot, ".harness_cache") : undefined;
}

export function renderExperimentStateCard(options: ExperimentLedgerOptions): string {
  const rawRows = readLedgerEntries(options.ledgerPath);
  const rows = rawRows.filter(row => row.entry_type !== "task_need");
  const snap = readStateSnapshot(options.stateFilePath);
  const plateauActive = snap.plateau_active === true;
  const maxChars = Math.max(180, Math.floor(options.maxChars ?? (plateauActive ? 960 : 850)));
  const branches = scanBranches(options.branchesDir, options.ledgerPath, rows);
  const drafts = extractDraftBackups(snap);
  const refuted = uniqueRefuted(rows, 3);
  const cacheDir = resolveCacheDir(options, snap);
  const cacheEntries = cacheDir ? readDerivedCacheEntries(cacheDir) : [];
  const reusable = selectReusableCacheEntries(cacheEntries, snap, options, rows);
  const agentRequests = activeAgentRequests(rawRows, snap);
  const pendingNextStep = [...rows].reverse().find(row => typeof row.next_step === "string" && row.next_step.trim())?.next_step;

  const triedLevers: string[] = [];
  for (const row of rows) {
    const lc = typeof row.lever_class === "string" ? row.lever_class.trim() : "";
    if (lc && !triedLevers.includes(lc)) {
      triedLevers.push(lc);
      if (triedLevers.length >= 4) break;
    }
  }
  const buildPlateauLine = (): string => {
    const streak = Number(snap.no_progress_streak ?? 0);
    const suppressed = typeof snap.plateau_suppressed_by === "string" && snap.plateau_suppressed_by
      ? `, suppressed_by=${snap.plateau_suppressed_by}` : "";
    const levers = triedLevers.length ? `, tried_levers=[${triedLevers.join(",")}]` : "";
    return `PLATEAU(streak=${streak}${suppressed}${levers})`;
  };

  const solutions = Array.isArray(snap.solutions) ? snap.solutions : [];
  const hasRadar = snap.radar_frontier !== null && typeof snap.radar_frontier === "object"
    && Object.keys(snap.radar_frontier).length > 0 && solutions.length > 0;
  if (rows.length === 0 && branches.length === 0 && drafts.length === 0 && !plateauActive && !hasRadar && solutions.length === 0 && reusable.length === 0 && agentRequests.length === 0) {
    const empty = "[Experiment State] empty; raw ledger API: `import harness_ctx as ctx` (ctx.state(), ctx.official_ledger(), ctx.local_ledger(), ctx.log_experiment(...), ctx.cache_get/put/list(...)).";
    return empty.length <= maxChars ? empty : empty.slice(0, maxChars);
  }

  const lines: string[] = ["[Experiment State (CodeAct: import harness_ctx as ctx)]"];
  for (const line of radarSummaryLines(snap)) lines.push(line);
  if (hasRadar || solutions.length > 0) {
    const lineage = lineageLinesFromSnapshot(snap, 3);
    if (lineage.length) {
      lines.push("lineage:");
      for (const ln of lineage) lines.push(ln);
    }
  }
  const workTrend = branchTrendLines(snap, rows).branchLine;
  if (workTrend) {
    lines.push(workTrend);
  } else if (branches.length > 0) {
    const top = branches.slice(0, 2).map(b => {
      const tail = b.lastVerdict ? ` [${b.lastVerdict}${b.lastConclusion ? `: ${clip(b.lastConclusion, 48)}` : ""}]` : "";
      return `${b.path}${tail}`;
    });
    lines.push(`branches: ${top.join("; ")}${branches.length > 2 ? ` (+${branches.length - 2})` : ""}`);
  }
  if (typeof snap.last_overwritten_draft === "string" && snap.last_overwritten_draft) {
    lines.push(`saved_draft: ${clip(snap.last_overwritten_draft, 80)}`);
  } else if (drafts.length > 0) {
    lines.push(`saved_draft: ${clip(drafts[0].path, 80)}`);
  }
  if (rows.length > 0) {
    for (const row of rows.slice(-2)) {
      const verdict = String(row.verdict ?? "inconclusive");
      const lc = row.lever_class ? `/${clip(row.lever_class, 20)}` : "";
      const hyp = clip(row.hypothesis, 68);
      const conc = row.conclusion ? ` -> ${clip(row.conclusion, 60)}` : "";
      lines.push(`exp: [${verdict}${lc}] ${hyp}${conc}`);
    }
  }
  if (pendingNextStep) lines.push(`next_step: ${clip(pendingNextStep, 110)}`);
  for (const need of agentRequests) {
    lines.push(`agent_need${need.id ? `(${clip(need.id, 30)})` : ""}: ${clip(need.summary, 85)}`);
  }
  if (reusable.length > 0) {
    let refsShown = 0;
    for (const entry of reusable) {
      const ref = `${entry.ns}/${entry.key}`;
      const line = reusableCacheLine(entry);
      // Reserve room for the whole reference before adding optional metadata.
      const capacity = maxChars - lines.join("\n").length - (refsShown ? 1 : "\nreusable:".length) - 1
        - (plateauActive ? buildPlateauLine().length + 1 : 0);
      if (line.length <= capacity) {
        if (!refsShown) lines.push("reusable:");
        lines.push(line);
        refsShown++;
      } else if (ref.length + 2 <= capacity) {
        if (!refsShown) lines.push("reusable:");
        lines.push(`- ${ref}`);
        refsShown++;
      } else break;
    }
  }
  if (refuted.length > 0) {
    const refText = refuted.map(item => {
      const tag = item.id
        ? `[${clip(item.id, 18)}${item.branch ? `@${clip(basename(item.branch), 20)}` : ""}] `
        : "";
      return `${tag}${clip(item.hypothesis, 40)}`;
    }).join("; ");
    const refLine = `refuted: ${clip(refText, 160)}`;
    if (lines.join("\n").length + refLine.length + 1 + (plateauActive ? buildPlateauLine().length + 1 : 0) <= maxChars) lines.push(refLine);
  }
  const plateauLine = plateauActive ? buildPlateauLine() : undefined;
  const bodyBudget = maxChars - (plateauLine ? plateauLine.length + 1 : 0);
  if (bodyBudget <= 0) return plateauLine ? clip(plateauLine, maxChars) : "";
  // Select whole lines so no cache reference or Agent-authored continuation is cut mid-value.
  // Preserve display order after reserving space for the most actionable existing facts.
  const selected = new Set<number>();
  let used = 0;
  const priority = [0, ...lines.map((_, i) => i).filter(i => i > 0 &&
    (lines[i].startsWith("next_step:") || lines[i].startsWith("agent_need"))),
    ...lines.map((_, i) => i).filter(i => i > 0 && lines[i].startsWith("- ")),
    ...lines.map((_, i) => i).filter(i => i > 0 && lines[i] !== "reusable:")];
  for (const i of priority) {
    if (selected.has(i)) continue;
    const refHeader = lines[i].startsWith("- ") ? lines.indexOf("reusable:") : -1;
    const needsHeader = refHeader >= 0 && !selected.has(refHeader);
    const cost = lines[i].length + (selected.size ? 1 : 0) + (needsHeader ? lines[refHeader].length + 1 : 0);
    if (used + cost > bodyBudget) continue;
    if (needsHeader) selected.add(refHeader);
    selected.add(i);
    used += cost;
  }
  const body = lines.filter((_, i) => selected.has(i)).join("\n");
  return plateauLine ? `${body}\n${plateauLine}` : body;
}
