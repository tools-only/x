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
    const recent = this.entries.filter(item => !important.includes(item)).slice(-(this.limit - important.length));
    this.entries = [...important, ...recent].sort((a, b) => a.receiptSequence - b.receiptSequence);
    mkdirSync(dirname(this.filePath), { recursive: true });
    writeFileSync(this.filePath + ".tmp", JSON.stringify(this.entries));
    renameSync(this.filePath + ".tmp", this.filePath);
  }
  list(): EpisodeRecord[] { return [...this.entries]; }
  render(maxChars = 1600, sourceLog = "public-events.jsonl"): string {
    const important = this.entries.filter(item => item.important).slice(-2);
    const selected = [...new Map([...important, ...this.entries.slice(-4)]
      .map(item => [item.receiptSequence, item])).values()];
    if (!selected.length) return "";
    const heading = `RECENT SETTLED EPISODES (full ${sourceLog} retained):\n`;
    // Reserve space for each selected receipt so a long early episode cannot erase
    // the latest receipt or an older contradiction from the live context.
    const perEntry = Math.max(0, Math.floor((maxChars - heading.length - selected.length) / selected.length));
    const lines = selected.sort((a, b) => a.receiptSequence - b.receiptSequence).map(item =>
      `#${item.sequence} input@${item.inputSequence}: ${item.input} | receipt@${item.receiptSequence}: ${item.receipt} | ${item.outcome}`.slice(0, perEntry));
    return (heading + lines.join("\n")).slice(0, maxChars);
  }
}
