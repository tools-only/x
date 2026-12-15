import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { createHash } from "node:crypto";
import { isAbsolute, relative, resolve, sep } from "node:path";

export const MAX_SCRATCH_CANDIDATE_BYTES = 1024 * 1024;

/** A pre-submission rejection the model can understand and recover from.
 * Carries `code` and `recoverable` as machine-readable fields; host_serve's
 * format-recovery loop surfaces `message` back to the model, so the message
 * must stay self-sufficient. */
export class ScratchSubmissionError extends Error {
  readonly code: string;
  readonly recoverable: boolean;
  readonly detail: Record<string, unknown>;
  constructor(code: string, message: string, detail: Record<string, unknown> = {}) {
    super(message);
    this.name = "ScratchSubmissionError";
    this.code = code;
    this.recoverable = true;
    this.detail = detail;
  }
}

function realScratchFiles(scratch: string): string[] {
  let names: string[];
  try { names = readdirSync(scratch); }
  catch { return []; }
  return names.filter(name => {
    try { return lstatSync(resolve(scratch, name)).isFile(); }
    catch { return false; }
  }).slice(0, 12);
}

export function scratchFileInventory(root: string): string {
  const scratch = resolve(root, "harness", "python-scratch");
  const files = realScratchFiles(scratch).sort().map(name => {
    try { return `${name} (${lstatSync(resolve(scratch, name)).size} B)`; }
    catch { return name; }
  });
  return files.join(", ") || "(none)";
}

export function readScratchSubmission(root: string, input: { path: unknown; sha256: unknown }) {
  if (typeof input.path !== "string" || !input.path || input.path.includes("\\") || input.path.includes(":")
      || isAbsolute(input.path) || input.path.split(/[\/]/).some(part => !part || part === "." || part === ".."))
    throw new ScratchSubmissionError("scratch_path_invalid", "scratch path must be a normalized relative path");
  if (typeof input.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(input.sha256))
    throw new ScratchSubmissionError("scratch_sha256_invalid", "scratch sha256 must be 64 lowercase hexadecimal characters. Do not hand-write a sha256: instead cite the host-issued artifact ref via {\"artifact_ref\":\"...\"} (the ref is echoed in receipts and feedback as submission.ref), or compute hashlib.sha256(Path('/scratch/<file>').read_bytes()).hexdigest() in a Python cell and paste that exact output.");
  const scratch = resolve(root, "harness", "python-scratch");
  const path = resolve(scratch, input.path);
  const rel = relative(scratch, path);
  if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new ScratchSubmissionError("scratch_path_escapes_workspace", "scratch path escapes workspace");
  let prefix = scratch;
  for (const part of input.path.split("/")) {
    prefix = resolve(prefix, part);
    let prefixStat;
    try { prefixStat = lstatSync(prefix); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT")
        throw new ScratchSubmissionError("scratch_file_missing",
          `scratch_file_missing: file '${input.path}' does not exist in /scratch. Check the exact filename with os.listdir('/scratch') and resubmit with the corrected path. Existing files: ${realScratchFiles(scratch).join(", ") || "(none)"}`);
      throw error;
    }
    if (prefixStat.isSymbolicLink()) throw new ScratchSubmissionError("scratch_path_symlink", "scratch path must not contain symlinks");
  }
  const stat = lstatSync(path);
  if (stat.isSymbolicLink() || !stat.isFile()) throw new ScratchSubmissionError("scratch_not_regular_file", "scratch path must be a regular file without symlinks");
  if (realpathSync(path) !== path || !realpathSync(path).startsWith(realpathSync(scratch) + sep))
    throw new ScratchSubmissionError("scratch_path_outside_workspace", "scratch path resolves outside workspace");
  if (stat.size > MAX_SCRATCH_CANDIDATE_BYTES) throw new ScratchSubmissionError("scratch_candidate_too_large", "scratch candidate exceeds size limit");
  const bytes = readFileSync(path);
  if (bytes.length > MAX_SCRATCH_CANDIDATE_BYTES) throw new ScratchSubmissionError("scratch_candidate_too_large", "scratch candidate exceeds size limit");
  const actual = createHash("sha256").update(bytes).digest("hex");
  if (actual !== input.sha256) {
    const listing = readdirSync(scratch).filter(name => lstatSync(resolve(scratch, name)).isFile())
      .slice(0, 12).map(name => {
        try { return `${name}=${createHash("sha256").update(readFileSync(resolve(scratch, name))).digest("hex").slice(0, 12)}`; }
        catch { return null; }
      }).filter(Boolean);
    throw new ScratchSubmissionError("scratch_hash_mismatch", `scratch candidate hash mismatch: path ${input.path} currently hashes to ${actual.slice(0, 12)}, declared ${String(input.sha256).slice(0, 12)}. Re-hash the file immediately before submitting; earlier hashes go stale after you overwrite files in /scratch. Current /scratch hashes: ${listing.join(", ")}`);
  }
  let code: string;
  try { code = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); }
  catch { throw new ScratchSubmissionError("scratch_not_utf8", "scratch candidate must be valid UTF-8"); }
  if (!code.trim()) throw new ScratchSubmissionError("scratch_empty", "scratch candidate is empty");
  return { code, sha256: actual, path: input.path, bytes };
}
