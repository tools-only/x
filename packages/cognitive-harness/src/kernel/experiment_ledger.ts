import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { extname, join, resolve } from "node:path";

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
  maxChars?: number;
};

export type LocalExperimentEntry = {
  experiment_id?: string;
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

export type ExperimentLedgerSummary = {
  local_count: number;
  active_branches: Array<{ path: string; last_verdict?: string; last_conclusion?: string }>;
  recent_local: Array<{ id?: string; verdict: string; lever_class?: string; hypothesis: string; conclusion?: string }>;
  refuted_directions: Array<{ hypothesis: string; lever_class?: string; conclusion?: string }>;
  draft_backups: DraftBackupSummary[];
};

const clip = (value: unknown, limit: number): string => {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  return text.length <= limit ? text : `${text.slice(0, Math.max(0, limit - 3))}...`;
};

function readLocalRows(ledgerPath: string | undefined): LocalExperimentEntry[] {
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
  const out: Array<{ hypothesis: string; lever_class?: string; conclusion?: string }> = [];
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

export function summarizeExperimentLedger(options: ExperimentLedgerOptions): ExperimentLedgerSummary {
  const rows = readLocalRows(options.ledgerPath);
  const snap = readStateSnapshot(options.stateFilePath);
  const branches = scanBranches(options.branchesDir, options.ledgerPath, rows);
  const drafts = extractDraftBackups(snap);
  const refuted = uniqueRefuted(rows, 5);
  return {
    local_count: rows.length,
    active_branches: branches.slice(0, 5).map(b => ({
      path: b.path,
      ...(b.lastVerdict ? { last_verdict: b.lastVerdict } : {}),
      ...(b.lastConclusion ? { last_conclusion: b.lastConclusion } : {}),
    })),
    recent_local: rows.slice(-4).map(row => ({
      ...(row.experiment_id ? { id: String(row.experiment_id) } : {}),
      verdict: String(row.verdict ?? "inconclusive"),
      ...(row.lever_class ? { lever_class: clip(row.lever_class, 32) } : {}),
      hypothesis: clip(row.hypothesis, 80),
      ...(row.conclusion ? { conclusion: clip(row.conclusion, 72) } : {}),
    })),
    refuted_directions: refuted,
    draft_backups: drafts,
  };
}

export function renderExperimentStateCard(options: ExperimentLedgerOptions): string {
  const rows = readLocalRows(options.ledgerPath);
  const snap = readStateSnapshot(options.stateFilePath);
  const plateauActive = snap.plateau_active === true;
  const maxChars = Math.max(180, Math.floor(options.maxChars ?? (plateauActive ? 820 : 700)));
  const branches = scanBranches(options.branchesDir, options.ledgerPath, rows);
  const drafts = extractDraftBackups(snap);
  const refuted = uniqueRefuted(rows, 3);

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
    return `PLATEAU(streak=${streak}${suppressed}${levers}): keep ./.archive/best; run ctx.plateau_view(); switch structural route in ./work/<new>.py, fix a verified branch defect, or stop with evidence — avoid minor repeats/guards.`;
  };

  if (rows.length === 0 && branches.length === 0 && drafts.length === 0 && !plateauActive) {
    const empty = "[Experiment State] empty; use `import harness_ctx as ctx` (ctx.state(), ctx.log_experiment(...), ctx.branches(), ctx.plateau_view()) and keep multi-step rewrites in ./work/.";
    return empty.length <= maxChars ? empty : empty.slice(0, maxChars);
  }

  const lines: string[] = ["[Experiment State (CodeAct: import harness_ctx as ctx)]"];
  if (branches.length > 0) {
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
  if (refuted.length > 0) {
    const refText = refuted.map(item => clip(item.hypothesis, 44)).join("; ");
    lines.push(`refuted: ${refText}`);
  }
  if (plateauActive) {
    lines.push(buildPlateauLine());
  }
  const joined = lines.join("\n");
  if (joined.length <= maxChars) return joined;
  return `${joined.slice(0, Math.max(0, maxChars - 3)).trimEnd()}...`;
}
