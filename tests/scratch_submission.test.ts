import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { readScratchSubmission, scratchFileInventory } from "../integrations/frontier_engineering/scratch_submission.ts";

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
test("missing scratch file gets a structured recoverable rejection naming real files, not bare ENOENT", () => {
  const root = mkdtempSync(join(tmpdir(), "scratch-missing-"));
  try {
    const scratch = join(root, "harness", "python-scratch");
    mkdirSync(scratch, { recursive: true });
    writeFileSync(join(scratch, "solution.cpp"), "// real file");
    writeFileSync(join(scratch, "other.cpp"), "// other");
    const sha256 = createHash("sha256").update("// real file").digest("hex");
    try {
      readScratchSubmission(root, { path: "sha256_vR2.cpp", sha256 });
      assert.fail("expected rejection");
    } catch (error) {
      assert.ok(error instanceof Error, "threw an error");
      const message = String((error as Error).message);
      assert.equal((error as { code?: string }).code, "scratch_file_missing");
      assert.equal((error as { recoverable?: boolean }).recoverable, true);
      assert.equal((error as NodeJS.ErrnoException).code === "ENOENT", false, "must not be a bare ENOENT error");
      assert.match(message, /scratch_file_missing/);
      assert.match(message, /sha256_vR2\.cpp/);
      assert.match(message, /Existing files: .*solution\.cpp/);
      assert.match(message, /other\.cpp/);
      assert.doesNotMatch(message, /^ENOENT/);
    }
    assert.throws(() => readScratchSubmission(root, { path: "missing/nested.cpp", sha256 }), /scratch_file_missing/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("invalid sha256 rejection guides the model toward artifact_ref instead of hand-written hashes", () => {
  const root = mkdtempSync(join(tmpdir(), "scratch-sha-"));
  try {
    const scratch = join(root, "harness", "python-scratch");
    mkdirSync(scratch, { recursive: true });
    writeFileSync(join(scratch, "candidate.cpp"), "int main() {}");
    try {
      readScratchSubmission(root, { path: "candidate.cpp", sha256: "XYZ-not-hex" });
      assert.fail("expected rejection");
    } catch (error) {
      const message = String((error as Error).message);
      assert.match(message, /sha256/);
      assert.match(message, /artifact_ref/);
      assert.match(message, /artifact ref/);
      assert.equal((error as { code?: string }).code, "scratch_sha256_invalid");
      assert.equal((error as { recoverable?: boolean }).recoverable, true);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("valid scratch submissions still pass with hash_matched semantics unchanged", () => {
  const root = mkdtempSync(join(tmpdir(), "scratch-valid-"));
  try {
    const scratch = join(root, "harness", "python-scratch");
    mkdirSync(scratch, { recursive: true });
    const bytes = Buffer.from("// valid \u03b2\nint main() { return 0; }\n", "utf8");
    writeFileSync(join(scratch, "valid.cpp"), bytes);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const submission = readScratchSubmission(root, { path: "valid.cpp", sha256 });
    assert.equal(submission.code, bytes.toString("utf8"));
    assert.equal(submission.sha256, sha256);
    assert.equal(submission.path, "valid.cpp");
    assert.equal(submission.bytes.length, bytes.length);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("hash mismatch keeps rich structured rejection without weakening", () => {
  const root = mkdtempSync(join(tmpdir(), "scratch-stale-"));
  try {
    const scratch = join(root, "harness", "python-scratch");
    mkdirSync(scratch, { recursive: true });
    writeFileSync(join(scratch, "candidate.cpp"), "// stale check");
    const declared = "f".repeat(64);
    try {
      readScratchSubmission(root, { path: "candidate.cpp", sha256: declared });
      assert.fail("expected rejection");
    } catch (error) {
      const message = String((error as Error).message);
      assert.match(message, /hash mismatch/);
      assert.match(message, /candidate\.cpp currently hashes to [0-9a-f]{12}/);
      assert.match(message, /declared f{12}/);
      assert.equal((error as { code?: string }).code, "scratch_hash_mismatch");
      assert.equal((error as { recoverable?: boolean }).recoverable, true);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});


test("scratchFileInventory lists regular /scratch files with byte sizes and reports empty workspaces cleanly", () => {
  const root = mkdtempSync(join(tmpdir(), "scratch-inventory-"));
  try {
    assert.equal(scratchFileInventory(root), "(none)");
    const scratch = join(root, "harness", "python-scratch");
    mkdirSync(scratch, { recursive: true });
    assert.equal(scratchFileInventory(root), "(none)");
    writeFileSync(join(scratch, "wip_shani.cpp"), "// wip artifact\n");
    writeFileSync(join(scratch, "micro_test.py"), "print(1)\n");
    mkdirSync(join(scratch, "nested"));
    writeFileSync(join(scratch, "nested", "ignored.cpp"), "ignored");
    assert.equal(scratchFileInventory(root), "micro_test.py (9 B), wip_shani.cpp (16 B)");
  } finally { rmSync(root, { recursive: true, force: true }); }
});
