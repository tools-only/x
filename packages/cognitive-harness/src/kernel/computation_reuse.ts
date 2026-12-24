/** Reusable-computation identity, keys and a small durable result cache.
 *
 * Artifact bytes stay the audit identity (`artifactHash`); the reuse identity is
 * `executionIdentity = equivalenceKey ?? artifactHash`. Reuse is only consulted at explicit
 * execution boundaries chosen by the caller (adapter evaluator submission, an explicitly
 * published pure tool component, or `harness_ctx.cache_*`), never by guessing that two
 * unrelated computations are equivalent. */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

export type DuplicateKind = "duplicate:byte" | "duplicate:semantic";

export type ExecutionIdentityInput = {
  artifactHash?: string;
  equivalenceKey?: string;
};

export type ReuseKeyInput = {
  executionIdentity: string;
  inputVersion?: string | number;
  params?: unknown;
  seed?: string | number;
  envVersion?: string;
  evaluatorVersion?: string;
  scope?: string;
};

export type ReuseKeyFields = {
  execution_identity: string;
  input_version: string | number | null;
  params: unknown;
  seed: string | number | null;
  env_version: string | null;
  evaluator_version: string | null;
  scope: string;
};

const text = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() ? value.trim() : undefined;

/** Reuse identity: an explicit adapter equivalence key wins; otherwise the artifact hash. */
export function executionIdentityOf(input: ExecutionIdentityInput): string | undefined {
  return text(input.equivalenceKey) ?? text(input.artifactHash);
}

const stableValue = (value: unknown): unknown => {
  if (value === undefined || value === null) return null;
  if (Array.isArray(value)) return value.map(stableValue);
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      out[key] = stableValue((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  if (typeof value === "number" && !Number.isFinite(value)) return String(value);
  if (typeof value === "bigint") return value.toString();
  return value;
};

/** Canonical key fields (same shape as harness_ctx.reuse_key in Python). */
export function normalizeReuseKeyFields(input: ReuseKeyInput): ReuseKeyFields {
  return {
    execution_identity: String(input.executionIdentity),
    input_version: input.inputVersion ?? null,
    params: stableValue(input.params),
    seed: input.seed ?? null,
    env_version: input.envVersion ?? null,
    evaluator_version: input.evaluatorVersion ?? null,
    scope: text(input.scope) ?? "run",
  };
}

/** Deterministic reuse key: executionIdentity + input_version + params + seed +
 *  env_version + evaluator_version + scope. Changing any component yields a miss. */
export function reuseKeyOf(input: ReuseKeyInput): string {
  const payload = JSON.stringify(stableValue(normalizeReuseKeyFields(input)));
  return createHash("sha256").update(payload, "utf8").digest("hex");
}

export const reuseResultRef = (reuseKey: string): string => `reuse:${reuseKey}`;

export type ReuseEntry = {
  ns: "reuse";
  key: string;
  reuse_key: string;
  execution_identity: string;
  artifact_hash?: string;
  fields: ReuseKeyFields;
  value: unknown;
  meta: Record<string, unknown>;
  result_ref: string;
  created_at: string;
  updated_at: string;
};

const REUSE_KEY_RE = /^[a-f0-9]{16,128}$/i;

export function reuseEntryPath(cacheDir: string, reuseKey: string): string {
  if (!REUSE_KEY_RE.test(reuseKey)) throw new Error("invalid reuse key");
  return resolve(cacheDir, "reuse", `${reuseKey}.json`);
}

export function readReuseEntry(cacheDir: string, reuseKey: string): { hit: boolean; entry?: ReuseEntry; value?: unknown; result_ref?: string } {
  if (!REUSE_KEY_RE.test(reuseKey)) return { hit: false };
  const path = reuseEntryPath(cacheDir, reuseKey);
  if (!existsSync(path)) return { hit: false };
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as ReuseEntry;
    if (!parsed || typeof parsed !== "object" || parsed.reuse_key !== reuseKey) return { hit: false };
    return { hit: true, entry: parsed, value: parsed.value, result_ref: parsed.result_ref ?? reuseResultRef(reuseKey) };
  } catch {
    return { hit: false };
  }
}

export function writeReuseEntry(
  cacheDir: string,
  input: {
    reuseKey: string;
    executionIdentity: string;
    artifactHash?: string;
    value: unknown;
    meta?: Record<string, unknown>;
    inputVersion?: string | number;
    params?: unknown;
    seed?: string | number;
    envVersion?: string;
    evaluatorVersion?: string;
    scope?: string;
  },
): ReuseEntry {
  if (!REUSE_KEY_RE.test(input.reuseKey)) throw new Error("invalid reuse key");
  const dir = resolve(cacheDir, "reuse");
  mkdirSync(dir, { recursive: true });
  const path = reuseEntryPath(cacheDir, input.reuseKey);
  const now = new Date().toISOString();
  let createdAt = now;
  if (existsSync(path)) {
    try {
      const old = JSON.parse(readFileSync(path, "utf8")) as ReuseEntry;
      if (old && typeof old.created_at === "string") createdAt = old.created_at;
    } catch { /* overwrite malformed entry */ }
  }
  const entry: ReuseEntry = {
    ns: "reuse",
    key: input.reuseKey,
    reuse_key: input.reuseKey,
    execution_identity: input.executionIdentity,
    ...(input.artifactHash ? { artifact_hash: input.artifactHash } : {}),
    fields: stableValue(normalizeReuseKeyFields({
      executionIdentity: input.executionIdentity,
      inputVersion: input.inputVersion,
      params: input.params,
      seed: input.seed,
      envVersion: input.envVersion,
      evaluatorVersion: input.evaluatorVersion,
      scope: input.scope,
    })) as ReuseKeyFields,
    value: input.value,
    meta: input.meta && typeof input.meta === "object" ? { ...input.meta } : {},
    result_ref: reuseResultRef(input.reuseKey),
    created_at: createdAt,
    updated_at: now,
  };
  const tmp = resolve(dir, `.tmp_${input.reuseKey}_${process.pid}_${Date.now()}.json`);
  writeFileSync(tmp, JSON.stringify(entry), "utf8");
  renameSync(tmp, path);
  return entry;
}
