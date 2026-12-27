import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export type RollingSummaryEntry = {
  unitId: number;
  inputPreview: string;
  outcomePreview?: string;
  status?: string;
  score?: number | null;
};

type RollingSummaryState = {
  version: number;
  entries: RollingSummaryEntry[];
  lastChars: number;
  lastMaxChars: number;
};

const MAX_PREVIEW_CHARS = 360;

function compactText(raw: string, limit = MAX_PREVIEW_CHARS): string {
  const normalized = raw.replace(/\s+/g, " ").trim();
  if (normalized.length <= limit) return normalized;
  return `${normalized.slice(0, Math.max(0, limit - 3))}...`;
}

/**
 * Domain-agnostic FIFO rolling text summary used by the A5 (rolling_summary) ablation.
 * Intentionally omits counterexample priority sorting, FactLedger pinning, open-question
 * tracking, and version-linked component verification tags so it isolates structured
 * task-state continuity against a plain bounded rolling summary under the same budget.
 */
export class RollingSummaryStore {
  private state: RollingSummaryState;
  private readonly auditPath: string;

  constructor(readonly filePath: string, private readonly defaultMaxChars = 8192) {
    this.auditPath = filePath.replace(/\.json$/i, ".jsonl");
    if (existsSync(filePath)) {
      try {
        const parsed = JSON.parse(readFileSync(filePath, "utf8")) as RollingSummaryState;
        this.state = {
          version: Number(parsed?.version ?? 1),
          entries: Array.isArray(parsed?.entries) ? parsed.entries : [],
          lastChars: Number(parsed?.lastChars ?? 0),
          lastMaxChars: Number(parsed?.lastMaxChars ?? defaultMaxChars),
        };
      } catch {
        this.state = { version: 1, entries: [], lastChars: 0, lastMaxChars: defaultMaxChars };
      }
    } else {
      this.state = { version: 1, entries: [], lastChars: 0, lastMaxChars: defaultMaxChars };
    }
  }

  private save(): void {
    mkdirSync(dirname(this.filePath), { recursive: true });
    writeFileSync(`${this.filePath}.tmp`, JSON.stringify(this.state));
    renameSync(`${this.filePath}.tmp`, this.filePath);
  }

  private appendAudit(record: Record<string, unknown>): void {
    mkdirSync(dirname(this.auditPath), { recursive: true });
    writeFileSync(this.auditPath, JSON.stringify(record) + "\n", { flag: "a" });
  }

  recordInput(unitId: number, promptText: string): void {
    const inputPreview = compactText(String(promptText ?? ""));
    const existing = this.state.entries.find(entry => entry.unitId === unitId && entry.outcomePreview === undefined);
    if (existing) {
      existing.inputPreview = inputPreview;
    } else {
      this.state.entries.push({ unitId, inputPreview });
    }
    this.save();
    this.appendAudit({ type: "input", unitId, chars: inputPreview.length, entry_count: this.state.entries.length });
  }

  recordReceipt(
    unitId: number,
    summary: { status?: string; valid?: boolean; score?: number | null; feedback?: string },
  ): void {
    const status = String(summary.status ?? (summary.valid === true ? "executed" : summary.valid === false ? "rejected" : "unknown"));
    const score = typeof summary.score === "number" && Number.isFinite(summary.score) ? summary.score : null;
    const outcomePreview = compactText(String(summary.feedback ?? ""));
    const target = [...this.state.entries].reverse().find(entry => entry.unitId === unitId && entry.outcomePreview === undefined);
    if (target) {
      target.status = status;
      target.score = score;
      target.outcomePreview = outcomePreview;
    } else {
      this.state.entries.push({ unitId, inputPreview: "", status, score, outcomePreview });
    }
    this.save();
    this.appendAudit({ type: "receipt", unitId, status, score, chars: outcomePreview.length, entry_count: this.state.entries.length });
  }

  render(maxChars = this.defaultMaxChars): string {
    const cap = Math.max(64, Math.floor(maxChars));
    const header = "[Rolling Task Summary]";
    const lines: string[] = [];
    let used = header.length;
    for (let i = this.state.entries.length - 1; i >= 0; i--) {
      const entry = this.state.entries[i];
      const scorePart = typeof entry.score === "number" ? ` score=${entry.score}` : "";
      const statusPart = entry.status ? ` status=${entry.status}` : "";
      const parts = [
        `unit ${entry.unitId}:${statusPart}${scorePart}`,
        entry.inputPreview ? `in=${entry.inputPreview}` : "",
        entry.outcomePreview ? `out=${entry.outcomePreview}` : "",
      ].filter(Boolean);
      const line = `- ${parts.join(" | ")}`;
      const nextUsed = used + 1 + line.length;
      if (nextUsed > cap) {
        if (lines.length === 0) {
          const room = Math.max(0, cap - header.length - 1);
          lines.push(line.slice(0, room));
          used = header.length + 1 + lines[0].length;
        }
        break;
      }
      lines.unshift(line);
      used = nextUsed;
    }
    const omitted = Math.max(0, this.state.entries.length - lines.length);
    const title = omitted > 0 ? `${header} (oldest ${omitted} entries omitted)` : header;
    let body = lines.length ? `${title}\n${lines.join("\n")}` : `${title}\n(no entries yet)`;
    if (body.length > cap) body = body.slice(0, cap);
    this.state.lastChars = body.length;
    this.state.lastMaxChars = cap;
    this.save();
    return body;
  }

  stats(): { entryCount: number; lastChars: number; maxChars: number } {
    return {
      entryCount: this.state.entries.length,
      lastChars: this.state.lastChars,
      maxChars: this.state.lastMaxChars,
    };
  }
}
