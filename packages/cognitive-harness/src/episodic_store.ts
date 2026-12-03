import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/** Domain-neutral, bounded index of settled episodes; full receipts remain in the source log. */
export interface EpisodeRecord { sequence: number; inputSequence: number; receiptSequence: number;
  input: string; receipt: string; outcome: string; important: boolean }
export class EpisodeStore {
  private entries: EpisodeRecord[];
  constructor(readonly filePath: string, readonly limit = 24) {
    this.entries = existsSync(filePath) ? JSON.parse(readFileSync(filePath, "utf8")) : [];
  }
  append(entry: EpisodeRecord): void {
    if (this.entries.some(item => item.receiptSequence === entry.receiptSequence)) return;
    this.entries.push(entry);
    const important = this.entries.filter(item => item.important).slice(-Math.floor(this.limit / 2));
    const recent = this.entries.slice(-this.limit);
    this.entries = [...new Map([...important, ...recent].map(item => [item.receiptSequence, item])).values()]
      .sort((a, b) => a.receiptSequence - b.receiptSequence).slice(-this.limit);
    mkdirSync(dirname(this.filePath), { recursive: true });
    writeFileSync(this.filePath + ".tmp", JSON.stringify(this.entries));
    renameSync(this.filePath + ".tmp", this.filePath);
  }
  list(): EpisodeRecord[] { return [...this.entries]; }
  render(maxChars = 1600): string {
    const lines = this.entries.slice(-6).map(item =>
      `#${item.sequence} input@${item.inputSequence}: ${item.input} | receipt@${item.receiptSequence}: ${item.receipt} | ${item.outcome}`);
    return lines.length ? `RECENT SETTLED EPISODES (full public-events.jsonl retained):\n${lines.join("\n")}`.slice(0, maxChars) : "";
  }
}
