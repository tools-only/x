import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { TextDecoder } from "node:util";
import { createHash } from "node:crypto";

export const MAX_SCRATCH_CANDIDATE_BYTES = 1024 * 1024;

export function readScratchSubmission(root: string, input: { path: unknown; sha256: unknown }) {
  if (typeof input.path !== "string" || !input.path || input.path.includes("\\") || input.path.includes(":")
      || isAbsolute(input.path) || input.path.split(/[\/]/).some(part => !part || part === "." || part === ".."))
    throw Error("scratch path must be a normalized relative path");
  if (typeof input.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(input.sha256))
    throw Error("scratch sha256 must be 64 lowercase hexadecimal characters");
  const scratch = resolve(root, "harness", "python-scratch");
  const path = resolve(scratch, input.path);
  const rel = relative(scratch, path);
  if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw Error("scratch path escapes workspace");
  let prefix = scratch;
  for (const part of input.path.split("/")) {
    prefix = resolve(prefix, part);
    if (lstatSync(prefix).isSymbolicLink()) throw Error("scratch path must not contain symlinks");
  }
  const stat = lstatSync(path);
  if (stat.isSymbolicLink() || !stat.isFile()) throw Error("scratch path must be a regular file without symlinks");
  if (realpathSync(path) !== path || !realpathSync(path).startsWith(realpathSync(scratch) + sep))
    throw Error("scratch path resolves outside workspace");
  if (stat.size > MAX_SCRATCH_CANDIDATE_BYTES) throw Error("scratch candidate exceeds size limit");
  const bytes = readFileSync(path);
  if (bytes.length > MAX_SCRATCH_CANDIDATE_BYTES) throw Error("scratch candidate exceeds size limit");
  const actual = createHash("sha256").update(bytes).digest("hex");
  if (actual !== input.sha256) {
    const listing = readdirSync(scratch).filter(name => lstatSync(resolve(scratch, name)).isFile())
      .slice(0, 12).map(name => {
        try { return `${name}=${createHash("sha256").update(readFileSync(resolve(scratch, name))).digest("hex").slice(0, 12)}`; }
        catch { return null; }
      }).filter(Boolean);
    throw Error(`scratch candidate hash mismatch: path ${input.path} currently hashes to ${actual.slice(0, 12)}, declared ${String(input.sha256).slice(0, 12)}. Re-hash the file immediately before submitting; earlier hashes go stale after you overwrite files in /scratch. Current /scratch hashes: ${listing.join(", ")}`);
  }
  let code: string;
  try { code = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); }
  catch { throw Error("scratch candidate must be valid UTF-8"); }
  if (!code.trim()) throw Error("scratch candidate is empty");
  return { code, sha256: actual, path: input.path, bytes };
}
