import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { readScratchSubmission } from "../integrations/frontier_engineering/scratch_submission.ts";

test("scratch submission returns the hashed UTF-8 bytes and rejects escapes and mismatches", () => {
  const root = mkdtempSync(join(tmpdir(), "scratch-submit-"));
  try {
    const scratch = join(root, "harness", "python-scratch");
    mkdirSync(scratch, { recursive: true });
    const bytes = Buffer.from("// \u03b1\r\nint main() {}\r\n", "utf8");
    writeFileSync(join(scratch, "candidate.cpp"), bytes);
    mkdirSync(join(scratch, "nested"));
    writeFileSync(join(scratch, "nested", "candidate.cpp"), bytes);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const submission = readScratchSubmission(root, { path: "candidate.cpp", sha256 });
    assert.equal(submission.code, bytes.toString("utf8"));
    assert.equal(submission.sha256, sha256);
    assert.equal(readScratchSubmission(root, { path: "nested/candidate.cpp", sha256 }).code, submission.code);
    for (const path of ["../candidate.cpp", "/scratch/candidate.cpp", "C:\\candidate.cpp", "a/../candidate.cpp", "candidate.cpp:stream"])
      assert.throws(() => readScratchSubmission(root, { path, sha256 }), /path/);
    assert.throws(() => readScratchSubmission(root, { path: "candidate.cpp", sha256: "0".repeat(64) }), (error: unknown) => {
      const message = String((error as Error).message);
      assert.match(message, /hash mismatch/);
      assert.match(message, /candidate\.cpp currently hashes to [0-9a-f]{12}/);
      assert.match(message, /declared 000000000000/);
      assert.match(message, /Current \/scratch hashes: candidate\.cpp=[0-9a-f]{12}/);
      assert.match(message, /stale/);
      return true;
    });
    assert.throws(() => readScratchSubmission(root, { path: "candidate.cpp", sha256: "invalid" }), /sha256/);
    writeFileSync(join(scratch, "invalid.cpp"), Buffer.from([0xff]));
    assert.throws(() => readScratchSubmission(root, { path: "invalid.cpp", sha256: createHash("sha256").update(Buffer.from([0xff])).digest("hex") }), /UTF-8/);
    writeFileSync(join(scratch, "large.cpp"), Buffer.alloc(1024 * 1024 + 1));
    assert.throws(() => readScratchSubmission(root, { path: "large.cpp", sha256 }), /size/);
    assert.throws(() => readScratchSubmission(root, { path: "missing.cpp", sha256 }));
    if (process.platform !== "win32") {
      symlinkSync(join(scratch, "candidate.cpp"), join(scratch, "link.cpp"));
      assert.throws(() => readScratchSubmission(root, { path: "link.cpp", sha256 }), /symlink/);
      symlinkSync(join(scratch, "nested"), join(scratch, "directory-link"));
      assert.throws(() => readScratchSubmission(root, { path: "directory-link/candidate.cpp", sha256 }), /symlink/);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});