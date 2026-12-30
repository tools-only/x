import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as core from "../packages/cognitive-harness/src/index.ts";

function seedHistory(log: core.EventLog) {
  log.append({ unitId: 1, actor: "system", kind: "input", payload: { artifact: "good_impl(); // bounds ok" } });
  log.append({
    unitId: 1, actor: "system", kind: "unit_outcome", provenance: "evaluator",
    payload: { unitId: 1, valid: true, done: false, failures: 0, artifactHash: "h1", summary: "ok" },
  });
  log.append({ unitId: 2, actor: "system", kind: "input", payload: { artifact: "bad_impl(); // UNSAFE_BUG" } });
  log.append({
    unitId: 2, actor: "system", kind: "unit_outcome", provenance: "evaluator",
    payload: { unitId: 2, valid: false, done: false, failures: 1, artifactHash: "h2", summary: "crash on negative index" },
  });
}

test("dryRunToolCandidate returns counterexample on false positive and missed failure, passes when discriminating", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dry-run-tool-"));
  const log = new core.EventLog(join(dir, "events.jsonl"));

  // Cold start (no history) passes cleanly.
  const cold = await core.dryRunToolCandidate({
    candidate: { kind: "tool", name: "guard", body: "def guard(a): return {'ok': True}", scope: "run", host: { auto_scope: { role: "preflight" } } },
    log,
    runTool: async () => ({ ok: false }),
  });
  assert.equal(cold.ok, true);
  assert.equal(cold.samplesTested, 0);

  seedHistory(log);

  // Overly strict checker triggers false_positive counterexample pointing to unit #1.
  const strict = await core.dryRunToolCandidate({
    candidate: { kind: "tool", name: "strict", body: "def strict(a): return {'ok': False}", scope: "run", host: { auto_scope: { role: "preflight" } } },
    log,
    runTool: async () => ({ ok: false, error: "too strict" }),
  });
  assert.equal(strict.ok, false);
  assert.equal(strict.counterexample?.kind, "false_positive");
  assert.equal(strict.counterexample?.unitId, 1);
  assert.match(strict.reason ?? "", /false positive on historical valid unit #1/);

  // No-op guard misses historical failure unit #2: published without veto, with advisory report.
  // The role was "checker" and is now "preflight": the subject is the missed-failure analysis, which
  // is role-independent, and this file already uses "checker" as prose for any guard (the
  // discriminating case below is commented "checker" while carrying role=preflight). A real checker
  // returns {'done': bool} and cannot veto a submission, so it is no longer in this analysis's scope.
  const noop = await core.dryRunToolCandidate({
    candidate: { kind: "tool", name: "noop", body: "def noop(a): return {'ok': True}", scope: "run", host: { auto_scope: { role: "preflight" } } },
    log,
    runTool: async () => ({ ok: true }),
  });
  assert.equal(noop.ok, true);
  assert.equal(noop.positivesTested, 1);
  assert.equal(noop.negativesTested, 1);
  assert.equal(noop.caughtFailures, 0);
  assert.equal(noop.missedFailures, 1);
  assert.equal(noop.counterexample?.kind, "missed_failure");
  assert.equal(noop.counterexample?.unitId, 2);
  assert.equal(typeof noop.latencyMs, "number");
  assert.match(noop.advisory ?? "", /replay_advisory.*caught 0\/1 historical failure/);

  // Discriminating checker passes both historical valid and invalid units.
  const good = await core.dryRunToolCandidate({
    candidate: { kind: "tool", name: "check_bug", body: "def check_bug(a): return {'ok': 'UNSAFE_BUG' not in a.get('code', '')}", scope: "run", host: { auto_scope: { role: "preflight" } } },
    log,
    runTool: async (_item, args) => ({ ok: !String((args as { code?: string }).code ?? "").includes("UNSAFE_BUG") }),
  });
  assert.equal(good.ok, true);
  assert.equal(good.samplesTested, 2);
  assert.equal(good.caughtFailures, 1);
  assert.equal(good.missedFailures, 0);
  assert.equal(typeof good.latencyMs, "number");
});

test("createSelfEvolutionSystem publishes future-facing preflight without veto and without fake supported proof", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dry-run-future-preflight-"));
  const system = core.createSelfEvolutionSystem({
    adapter: {
      domainId: "mock",
      describe: () => ({ taskPrompt: "mock", nativeTools: [], unitName: "unit", budgets: {} }),
      onInput: () => [],
      onReceipt: () => [],
      closeUnit: (u: any) => ({ unitId: u, valid: true, done: false, failures: 0, provenance: "evaluator", summary: "ok" }),
    } as any,
    runDir: dir,
    runTool: async () => ({ ok: true }),
    dryRun: { enabled: true },
  });
  seedHistory(system.log);
  const item = await system.publish({
    kind: "tool",
    name: "future_guard",
    body: "def future_guard(a): return {'ok': True}",
    scope: "run",
    host: { auto_scope: { role: "preflight" } },
  });
  assert.equal(item.name, "future_guard");
  const report = system.lastDryRunReport("tool", "future_guard");
  assert.equal(report?.ok, true);
  assert.equal(report?.caughtFailures, 0);
  assert.equal(report?.missedFailures, 1);
  assert.match(report?.advisory ?? "", /published without veto/);
  // Must NOT record a supported dryRunProof when 0 historical failures were caught.
  const mem = await system.publish({
    kind: "memory",
    name: "unverified_mem",
    body: "Some claim\ncheck:tool:future_guard\n",
    scope: "run",
  });
  assert.notEqual(mem._host?.proof?.outcome, "supported");
});

// Full publish path, not just the verifier in isolation. The end-to-end assembly test publishes its
// checker before any unit has settled, so samplesTested is 0 there and the veto path is never
// reached; with history present it was, and the publish failed.
test("a documented checker survives the whole publish path once history exists", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dry-run-checker-publish-"));
  const system = core.createSelfEvolutionSystem({
    adapter: {
      domainId: "mock",
      describe: () => ({ taskPrompt: "mock", nativeTools: [], unitName: "unit", budgets: {} }),
      onInput: () => [],
      onReceipt: () => [],
      closeUnit: (u: any) => ({ unitId: u, valid: true, done: false, failures: 0, provenance: "evaluator", summary: "ok" }),
    } as any,
    runDir: dir,
    runTool: async () => ({ done: false }),
    dryRun: { enabled: true },
  });
  seedHistory(system.log);
  const item = await system.publish({
    kind: "tool",
    name: "draft_done",
    body: "def draft_done(args):\n    return {'done': False}",
    scope: "run",
    host: { auto_scope: { role: "checker" } },
  });
  assert.equal(item.name, "draft_done");
  assert.equal(item._host?.auto_scope?.role, "checker");
  assert.equal(system.store.current("tool", "draft_done")?.version, item.version);
  // Skipped, not passed: a checker is never replayed, so it must not carry a historical verdict.
  assert.equal(system.lastDryRunReport("tool", "draft_done")?.samplesTested, 0);
});

test("dryRunPolicyCandidate validates executable policies against historical snapshots without polluting live state", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dry-run-policy-"));
  const log = new core.EventLog(join(dir, "events.jsonl"));
  seedHistory(log);

  const badPolicy = `// loop-policy-ts-v1
import type { LoopEvent, LoopView, PolicyResult } from "@harness/orchestration";
export function initialState() { return null; }
export function reduce(_e: LoopEvent, state: null, view: LoopView): PolicyResult {
  if (view.unitIndex === 2) throw new Error("boom in replay");
  return { state, policy: { use: {}, flow: { onSettle: "inherit" } } };
}`;
  const failed = await core.dryRunPolicyCandidate({
    candidate: { kind: "orchestration", name: "bad", body: badPolicy, scope: "run" },
    log,
    eligible: [],
    bounds: { nativeAllowed: [], nativeRequired: [], componentsAllowed: [], maxActionsPerPass: 10, maxActionsPerCall: 10, remainingPassActions: 10 },
    tempDir: dir,
  });
  assert.equal(failed.ok, false);
  assert.equal(failed.counterexample?.kind, "policy_error");
  assert.equal(failed.counterexample?.unitId, 2);
  assert.match(failed.reason ?? "", /boom in replay/);

  const goodPolicy = `// loop-policy-ts-v1
import type { LoopEvent, LoopView, PolicyResult } from "@harness/orchestration";
export function initialState() { return null; }
export function reduce(_e: LoopEvent, state: null, _v: LoopView): PolicyResult {
  return { state, policy: { use: {}, flow: { onSettle: "inherit" }, controls: { phase: "VERIFY", verifyBeforeSubmit: true } } };
}`;
  const passed = await core.dryRunPolicyCandidate({
    candidate: { kind: "orchestration", name: "good", body: goodPolicy, scope: "run" },
    log,
    eligible: [],
    bounds: { nativeAllowed: [], nativeRequired: [], componentsAllowed: [], maxActionsPerPass: 10, maxActionsPerCall: 10, remainingPassActions: 10 },
    tempDir: dir,
  });
  assert.equal(passed.ok, true);
  assert.equal(passed.samplesTested, 2);
});

test("extractHistoricalSamples uses evaluatedArtifact instead of mismatched parent edit base", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dry-run-eval-art-"));
  const log = new core.EventLog(join(dir, "events.jsonl"));
  const parentValid = "int fast_valid() { return 1; }";
  const submittedInvalid = "int broken_kat() { return 0; }";
  const parentHash = createHash("sha256").update(parentValid).digest("hex");
  const invalidHash = createHash("sha256").update(submittedInvalid).digest("hex");

  log.append({ unitId: 1, actor: "system", kind: "input", payload: { artifact: parentValid } });
  log.append({
    unitId: 1, actor: "system", kind: "unit_outcome", provenance: "evaluator",
    payload: { unitId: 1, valid: true, done: false, failures: 0, artifactHash: parentHash, summary: "ok" },
  });
  // Unit 2 proposes from parentValid, but submits submittedInvalid which fails evaluation.
  log.append({ unitId: 2, actor: "system", kind: "input", payload: { artifact: parentValid } });
  log.append({
    unitId: 2, actor: "system", kind: "receipt", provenance: "evaluator",
    payload: { valid: false, evaluatedArtifact: submittedInvalid },
  });
  log.append({
    unitId: 2, actor: "system", kind: "unit_outcome", provenance: "evaluator",
    payload: { unitId: 2, valid: false, done: false, failures: 1, artifactHash: invalidHash, summary: "KAT fail" },
  });
  // Unit 3 also has mismatched input without evaluatedArtifact -> should be skipped rather than mislabeled.
  log.append({ unitId: 3, actor: "system", kind: "input", payload: { artifact: parentValid } });
  log.append({
    unitId: 3, actor: "system", kind: "unit_outcome", provenance: "evaluator",
    payload: { unitId: 3, valid: false, done: false, failures: 1, artifactHash: invalidHash, summary: "mismatched" },
  });

  const { positives, negatives } = core.extractHistoricalSamples(log, 2);
  assert.equal(positives.length, 1);
  assert.equal(negatives.length, 1);
  assert.equal(negatives[0]?.unitId, 2);
  assert.equal(negatives[0]?.input, submittedInvalid);

  // role was "checker", now "preflight" for the same reason as above: the subject is sample
  // extraction over an {'ok': bool} guard, and this candidate returns 'ok', so it was never a
  // checker by the contract runRole enforces.
  const report = await core.dryRunToolCandidate({
    candidate: { kind: "tool", name: "kat_checker", body: "def kat_checker(a): return {'ok': 'broken_kat' not in a['code']}", scope: "run", host: { auto_scope: { role: "preflight" } } },
    log,
    runTool: async (_item, args) => ({ ok: !String((args as { code?: string }).code ?? "").includes("broken_kat") }),
  });
  assert.equal(report.ok, true);
  assert.equal(report.samplesTested, 2);
});

// P-7's second half. The publish gate now admits a checker written to the documented
// {'done': bool} contract, but dry-run then vetoed the same component: it scoped itself with
// isInvariantRole (which includes checker) and judged output.ok, so {'done': False} read as a false
// positive on every historically valid unit. A checker runs after the submission and blocks nothing
// — host_pi builds its pre-submission guard set from preflight and invariant only — so the
// would-this-have-vetoed analysis does not apply to it.
test("dry-run does not judge a checker by the veto contract it is not bound by", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dry-run-checker-"));
  const log = new core.EventLog(join(dir, "events.jsonl"));
  seedHistory(log);

  const documented = await core.dryRunToolCandidate({
    candidate: { kind: "tool", name: "draft_done", body: "def draft_done(a):\n    return {'done': False}",
      scope: "run", host: { auto_scope: { role: "checker" } } },
    log,
    runTool: async () => ({ done: false }),
  });
  assert.equal(documented.ok, true, `the documented checker contract must not be vetoed: ${documented.reason}`);
  assert.equal(documented.samplesTested, 0, "a checker must not be replayed against historical units at all");
  assert.equal(documented.counterexample, undefined);

  // The scope change is specific to checker: a guard that really can veto is still analysed, so the
  // false-positive protection preflight and invariant rely on is untouched.
  const guard = await core.dryRunToolCandidate({
    candidate: { kind: "tool", name: "strict_guard", body: "def strict_guard(a): return {'ok': False}",
      scope: "run", host: { auto_scope: { role: "preflight" } } },
    log,
    runTool: async () => ({ ok: false }),
  });
  assert.equal(guard.ok, false);
  assert.equal(guard.counterexample?.kind, "false_positive");
});

test("dryRunToolCandidate passes sha256 and target_sha256 when sample.artifactHash is present", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dry-run-sha-"));
  const log = new core.EventLog(join(dir, "events.jsonl"));
  const goodCode = "def solve(): return 1\n";
  const goodHash = createHash("sha256").update(goodCode).digest("hex");
  const badCode = "def solve(): return -1\n";
  const badHash = createHash("sha256").update(badCode).digest("hex");
  log.append({ unitId: 1, actor: "system", kind: "input", payload: { artifact: goodCode } });
  log.append({
    unitId: 1, actor: "system", kind: "unit_outcome", provenance: "evaluator",
    payload: { unitId: 1, valid: true, done: false, failures: 0, artifactHash: goodHash, summary: "ok" },
  });
  log.append({ unitId: 2, actor: "system", kind: "input", payload: { artifact: badCode } });
  log.append({
    unitId: 2, actor: "system", kind: "unit_outcome", provenance: "evaluator",
    payload: { unitId: 2, valid: false, done: false, failures: 1, artifactHash: badHash, summary: "bad" },
  });
  const seen: Array<Record<string, unknown>> = [];
  const report = await core.dryRunToolCandidate({
    candidate: { kind: "tool", name: "sha_guard", body: "def sha_guard(a): return {'ok': True}", scope: "run", host: { auto_scope: { role: "preflight" } } },
    log,
    runTool: async (_item, args) => {
      const rec = args as Record<string, unknown>;
      seen.push(rec);
      return { ok: rec.sha256 === goodHash && rec.target_sha256 === goodHash };
    },
  });
  assert.equal(report.ok, true);
  assert.equal(seen.length, 2);
  assert.equal(seen[0]?.sha256, goodHash);
  assert.equal(seen[0]?.target_sha256, goodHash);
  assert.equal(seen[1]?.sha256, badHash);
  assert.equal(seen[1]?.target_sha256, badHash);
});
