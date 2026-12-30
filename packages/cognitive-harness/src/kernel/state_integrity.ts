import { createHash } from "node:crypto";
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, relative } from "node:path";

export type StateCheck =
  | { outcome: "verified" | "mismatch"; expected: string; actual: string }
  | { outcome: "no_record"; actual: string }
  | { outcome: "absent" }
  | { outcome: "unchecked" };

export type StateFact =
  | { type: "state_integrity_mismatch"; file: string; expected_sha256: string; actual_sha256: string }
  | { type: "state_integrity_missing"; file: string; expected_sha256: string };

const sha256 = (path: string): string => createHash("sha256").update(readFileSync(path)).digest("hex");

export class StateIntegrity {
  private readonly sidecarPath: string;
  private readonly onFact?: (fact: StateFact) => void;
  private readonly digests = new Map<string, string>();
  private readonly reported = new Map<string, string>();

  constructor(sidecarPath: string, onFact?: (fact: StateFact) => void) {
    this.sidecarPath = sidecarPath;
    this.onFact = onFact;
    if (!existsSync(sidecarPath)) return;
    try {
      for (const [file, digest] of Object.entries(JSON.parse(readFileSync(sidecarPath, "utf8"))))
        if (typeof digest === "string") this.digests.set(file, digest);
    } catch { /* an unparseable sidecar leaves every file at no_record */ }
  }

  // Neither seal nor verify may throw: both sit on the host's write path.
  seal(path: string): void {
    const file = this.key(path);
    this.reported.delete(file);
    // A digest left over from before this write would report the host's own bytes as foreign, so failure forgets it.
    try { this.digests.set(file, sha256(path)); } catch { this.digests.delete(file); }
    // The sidecar is exactly as writable as the data it describes: this catches corruption and careless writes, not a writer who updates both.
    // A process death between the caller's data rename and this sidecar rename shows up as a mismatch on the next verify (no_record if this was the first seal).
    try {
      writeFileSync(`${this.sidecarPath}.tmp`, JSON.stringify(Object.fromEntries(this.digests)), "utf8");
      renameSync(`${this.sidecarPath}.tmp`, this.sidecarPath);
    } catch {
      this.digests.delete(file);
      // The sidecar on disk still holds the old digest; a restart must not load it.
      try { rmSync(this.sidecarPath, { force: true }); } catch { /* nothing left to try */ }
    }
  }

  verify(path: string): StateCheck {
    const file = this.key(path);
    const expected = this.digests.get(file);
    let actual: string;
    // No existsSync first: it answers false for a file it cannot stat, and the file can change before the read.
    try {
      actual = sha256(path);
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      if (code !== "ENOENT" && code !== "ENOTDIR") return { outcome: "unchecked" };
      if (expected !== undefined) this.report({ type: "state_integrity_missing", file, expected_sha256: expected });
      return { outcome: "absent" };
    }
    if (expected === undefined) return { outcome: "no_record", actual };
    if (expected === actual) {
      this.reported.delete(file);
      return { outcome: "verified", expected, actual };
    }
    this.report({ type: "state_integrity_mismatch", file, expected_sha256: expected, actual_sha256: actual });
    return { outcome: "mismatch", expected, actual };
  }

  // Load and the following overwrite can both observe one foreign change; that is one fact, not two.
  private report(fact: StateFact): void {
    const observed = fact.type === "state_integrity_mismatch" ? fact.actual_sha256 : "";
    if (this.reported.get(fact.file) === observed) return;
    this.reported.set(fact.file, observed);
    try { this.onFact?.(fact); } catch { this.reported.delete(fact.file); }
  }

  private key(path: string): string {
    return relative(dirname(this.sidecarPath), path);
  }
}
