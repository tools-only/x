import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export type FactKind = "confirmed" | "failure" | "constraint" | "refuted";
export type FactRecord = {
  scope: string;
  kind: FactKind;
  key: string;
  text: string;
  step: number;
  metadata?: Record<string, unknown>;
};

/** Bounded index of source-attributed facts; the source log remains authoritative. */
export class FactLedger {
  private entries: FactRecord[];
  constructor(readonly filePath: string, readonly limit = 24) {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("fact limit must be positive");
    this.entries = existsSync(filePath) ? JSON.parse(readFileSync(filePath, "utf8")) : [];
  }
  record(entry: FactRecord): void {
    if (!entry.scope || !entry.key || !Number.isSafeInteger(entry.step)) throw new Error("invalid fact reference");
    this.entries = this.entries.filter(item => item.scope !== entry.scope || item.key !== entry.key);
    this.entries.push({ ...entry, text: entry.text.slice(0, 600) });
    const count = this.entries.filter(item => item.scope === entry.scope).length;
    if (count > this.limit) {
      const first = this.entries.findIndex(item => item.scope === entry.scope);
      this.entries.splice(first, count - this.limit);
    }
    mkdirSync(dirname(this.filePath), { recursive: true });
    writeFileSync(this.filePath + ".tmp", JSON.stringify(this.entries));
    renameSync(this.filePath + ".tmp", this.filePath);
  }
  list(options: { scope?: string; kinds?: FactKind[] } = {}): FactRecord[] {
    return this.entries.filter(item => (options.scope === undefined || item.scope === options.scope)
      && (options.kinds === undefined || options.kinds.includes(item.kind))).map(item => ({ ...item }));
  }
  render(options: { scope?: string; kinds?: FactKind[]; maxChars?: number } = {}): string {
    const selected = this.list(options).slice(-4);
    if (!selected.length) return "";
    const maxChars = Math.max(0, options.maxChars ?? 1200);
    const heading = "FACT INDEX (see source receipts for full evidence):\n";
    const perEntry = Math.max(0, Math.floor((maxChars - heading.length - selected.length) / selected.length));
    const lines = selected.map(item =>
      `[${item.kind} ${item.scope}/${item.key} @${item.step}] ${item.text}`.slice(0, perEntry));
    return (heading + lines.join("\n")).slice(0, maxChars);
  }
}
