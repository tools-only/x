import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { isCoordinateFree, LayeredComponents, admitSkill, normalizeVerifyExpr, validatePolicyCandidate, type Kind } from "../demo/arc_layered_components.ts";

test("Phase 1 ACE edits one stable entry and retires without losing history", () => {
  const store = new LayeredComponents(mkdtempSync(join(tmpdir(), "ace-")));
  const first = store.reflect("add", "memory", "probe", "original");
  store.reflect("add", "memory", "other", "independent");
  const revised = store.reflect("revise", "memory", "probe", "revised");
  assert.equal(revised.id, first.id);
  assert.equal(store.read("memory", "probe", 1).body, "original");
  assert.equal(store.current("memory", "other")?.body, "independent");
  store.reflect("retire", "memory", "probe");
  assert.deepEqual(store.list("memory").map(item => item.name), ["other"]);
  assert.equal(store.reflect("restore", "memory", "probe", undefined, undefined, 2).body, "revised");
});

test("a revised head moves to the end of list(), so .at(-1) is the one now in force", () => {
  const root = mkdtempSync(join(tmpdir(), "head-order-"));
  const store = new LayeredComponents(root);
  store.reflect("add", "memory", "first", "a1");
  store.reflect("add", "memory", "second", "b1");
  assert.deepEqual(store.list("memory").map(item => item.name), ["first", "second"]);

  // Map.set keeps an existing key where it was, so without re-inserting the head this still ended
  // with "second": every consumer taking .at(-1) to mean "the latest" kept the older component,
  // while the revision reported success and its trial judged the new version.
  store.reflect("revise", "memory", "first", "a2");
  assert.deepEqual(store.list("memory").map(item => [item.name, item.version]), [["second", 1], ["first", 2]]);

  // The order has to survive HEAD.json, or it would only hold until the next process.
  assert.deepEqual(new LayeredComponents(root).list("memory").map(item => [item.name, item.version]),
    [["second", 1], ["first", 2]]);
});

test("component versions persist and restore without changing old versions", () => {
  const root = mkdtempSync(join(tmpdir(), "layered-components-"));
  const store = new LayeredComponents(root);
  for (const kind of ["memory", "skill", "prompt", "subagent"] as Kind[]) {
    const summary = kind === "skill" ? "one-line method" : "";
    assert.equal(store.reflect("define", kind, "current", "first", summary).version, 1);
    assert.equal(store.reflect("redefine", kind, "current", "second", summary).version, 2);
    assert.equal(store.reflect("restore", kind, "current", undefined, summary, 1).version, 3);
    assert.equal(store.current(kind, "current")?.body, "first");
    assert.equal(store.read(kind, "current", 2).body, "second");
  }
  const reopened = new LayeredComponents(root);
  assert.equal(reopened.current("memory", "current")?.version, 3);
  assert.throws(() => reopened.reflect("define", "memory", "current", "again"), /already exists/);
  assert.throws(() => reopened.reflect("define", "prompt", "long", "x".repeat(601)), /600/);
  assert.throws(() => reopened.read("memory", "current", 100));
  assert.equal(reopened.reflect("restore", "skill", "current", undefined, undefined, 2).summary, "one-line method");
});

test("component lifecycle stats split by level, record witnesses, and persist across restarts", () => {
  const root = mkdtempSync(join(tmpdir(), "layered-stats-"));
  const store = new LayeredComponents(root);
  store.reflect("define", "tool", "scanner", "def scanner():\n  return 1", "scanner()");
  store.recordChange("tool", "scanner", 1, 2);
  store.recordInvocation("tool", "scanner", 1, 3, { ok: true, action_producing: true });
  store.recordInvocation("tool", "scanner", 2, 10, { ok: false, witness: "L2 s10 scanner: ValueError" });
  store.recordInvocation("tool", "scanner", 2, 11, { ok: false, witness: "L2 s11 scanner: KeyError" });
  store.recordPublishFailure("broken_tool", 2, 12, "SyntaxError: invalid syntax");
  store.reflect("define", "skill", "probe", "step1", "probe pattern");
  store.recordChange("skill", "probe", 1, 1);
  store.recordRead("skill", "probe", 1, 4);

  const reopened = new LayeredComponents(root);
  const st = reopened.stats("tool", "scanner")!;
  assert.equal(st.defined_level, 1);
  assert.equal(st.by_level["1"].ok, 1);
  assert.equal(st.by_level["1"].action_producing, 1);
  assert.equal(st.by_level["2"].failures, 2);
  assert.equal(st.total.invocations, 3);
  assert.equal(st.consecutive_failures, 2);
  assert.equal(st.last_failure_witness, "L2 s11 scanner: KeyError");
  assert.equal(reopened.stats("tool", "broken_tool")?.consecutive_publish_failures, 1);
  assert.equal(reopened.stats("skill", "probe")?.total.reads, 1);
});

test("tool utility counters distinguish levels, persist, and preserve invocation outcomes", () => {
  const root = mkdtempSync(join(tmpdir(), "layered-utility-"));
  const store = new LayeredComponents(root);
  store.reflect("add", "tool", "probe", "def probe():\n  return 1", "probe()");
  for (let step = 1; step <= 3; step += 1)
    store.recordInvocation("tool", "probe", 1, step, { ok: true, action_producing: false });
  store.recordToolUtility("probe", 1, 3, { manualRescan: true });
  store.recordToolUtility("probe", 1, 3, { manualRescan: true, semanticAnomaly: true });
  store.recordInvocation("tool", "probe", 2, 4, { ok: false, witness: "unexpected result" });
  store.recordToolUtility("probe", 2, 5, { newState: true });
  const stats = new LayeredComponents(root).stats("tool", "probe")!;
  assert.deepEqual([stats.by_level["1"].invocations, stats.by_level["1"].ok, stats.by_level["1"].action_producing], [3, 3, 0]);
  assert.deepEqual([stats.by_level["1"].post_call_new_states ?? 0, stats.by_level["1"].post_call_manual_rescans, stats.by_level["1"].semantic_anomalies], [0, 2, 1]);
  assert.deepEqual([stats.by_level["2"].invocations, stats.by_level["2"].failures, stats.by_level["2"].post_call_new_states], [1, 1, 1]);
  assert.deepEqual([stats.total.post_call_new_states, stats.total.post_call_manual_rescans, stats.total.semantic_anomalies], [1, 2, 1]);
  assert.equal(stats.total.invocations, 4);
  assert.equal(stats.total.action_producing, 0);
});

test("memory verify validates rules, hashes canonically, and restores prior verify expressions", () => {
  const root = mkdtempSync(join(tmpdir(), "layered-verify-"));
  const store = new LayeredComponents(root);
  const v1 = store.reflect("define", "memory", "rules", "Confirmed: A", "", undefined, {
    b_rule: "t.action == 'UP'",
    a_rule: "diff(t.before_frame, t.after_frame)['count'] > 0",
  });
  assert.deepEqual(Object.keys(v1.verify ?? {}), ["a_rule", "b_rule"]);
  const v2 = store.reflect("redefine", "memory", "rules", "Confirmed: B");
  assert.equal(v2.verify, undefined);
  const v3 = store.reflect("restore", "memory", "rules", undefined, "", 1);
  assert.deepEqual(v3.verify, v1.verify);
  const reopened = new LayeredComponents(root);
  assert.deepEqual(reopened.current("memory", "rules")?.verify, v1.verify);
  assert.throws(() => reopened.reflect("define", "skill", "bad_v", "body", "sum", undefined, { r: "True" }), /memory components only/);
  assert.throws(() => reopened.reflect("redefine", "memory", "rules", "body", "", undefined, { BAD: "True" }), /lowercase/);
  assert.throws(() => reopened.reflect("redefine", "memory", "rules", "body", "", undefined, { ok: "a\nb" }), /one line/);
  assert.throws(() => reopened.reflect("redefine", "memory", "rules", "body", "", undefined,
    { r1: "True", r2: "True", r3: "True", r4: "True", r5: "True", r6: "True", r7: "True" }), /at most 6/);
});

test("normalizeVerifyExpr formats {when, assert} and wraps unscoped action-guard expressions", () => {
  assert.equal(
    normalizeVerifyExpr({ when: "t.action == 'UP'", assert: "t.after_frame.step > 0" }),
    "(t.after_frame.step > 0) if (t.action == 'UP') else None",
  );
  assert.equal(
    normalizeVerifyExpr("t.action and 'MOUSE(x=6,y=57)' in t.action and t.after_frame is not None and len(frame_diff(t.before_frame, t.after_frame).get('moved',[])) > 0"),
    "(t.after_frame is not None and len(frame_diff(t.before_frame, t.after_frame).get('moved',[])) > 0) if (t.action and 'MOUSE(x=6,y=57)' in t.action) else None",
  );
  const scoped = "diff(t.before_frame, t.after_frame)['count'] > 0 if t.action == 'UP' else None";
  assert.equal(normalizeVerifyExpr(scoped), scoped);
});

 test("Phase 2 isolates level scope, proves cross-level priors, merges and preserves history", () => {
  const store = new LayeredComponents(mkdtempSync(join(tmpdir(), "phase2-")));
  store.reflect("add", "memory", "local", "local");
  store.reflect("add", "memory", "rule", "rule", "", undefined, { rule: "True" });
  store.reflect("define", "tool", "scanner", "def scanner():\n  return 1", "scanner()");
  assert.equal(store.current("tool", "scanner")?.scope, "game");
  store.reflect("promote", "memory", "rule", undefined, "", undefined, undefined, { last_promoted_level: 1 });
  store.onLevelTransition(1, 2);
  assert.equal(store.current("memory", "local")?.status, "dormant");
  assert.equal(store.current("memory", "rule")?.status, "probation");
  assert.equal(store.current("tool", "scanner")?.status, "probation");
  store.updateProof("rule", 2, { "1": { support: 4, counter: 0 }, "2": { support: 1, counter: 0 } });
  assert.equal(store.current("memory", "rule")?.status, "probation");
  store.updateProof("rule", 2, { "1": { support: 4, counter: 0 }, "2": { support: 2, counter: 0 } });
  assert.equal(store.current("memory", "rule")?.status, "confirmed");
  store.updateProof("rule", 2, { "2": { support: 3, counter: 1 } });
  assert.equal(store.current("memory", "rule")?.status, "contradicted");
  store.reflect("merge", "memory", "rule", "refined", "", undefined, undefined, { sources: ["local"] });
  assert.equal(store.current("memory", "local")?.retired, true);
  assert.equal(store.current("memory", "rule")?.status, "active");
  assert.equal(store.read("memory", "rule", 1).body, "rule");
 });

test("skill admission suppresses an explicit RESET sequence against a current anti-RESET strategy", () => {
  const store = new LayeredComponents(mkdtempSync(join(tmpdir(), "layered-conflict-")));
  const conflicting = store.reflect("add", "skill", "old_method", "When stuck, UNDO then RESET and retry", "recovery");
  const descriptive = store.reflect("add", "skill", "reset_note", "Record when RESET occurred", "history");
  assert.equal(admitSkill(conflicting, undefined, "Do not RESET while progress continues").reason, "conflicting reset instruction");
  assert.equal(admitSkill(descriptive, undefined, "Do not RESET while progress continues").admissible, true);
});

test("cross-level probation applies to carried tools, skills and memories without replacing their versions", () => {
  const root = mkdtempSync(join(tmpdir(), "layered-probation-"));
  const store = new LayeredComponents(root);
  store.reflect("add", "tool", "probe", "def probe():\n  return 1", "probe()");
  store.reflect("add", "skill", "method", "Use probe() when relevant", "method");
  store.reflect("add", "memory", "prior", "working hypothesis", "", undefined, { rule: "True" }, { scope: "game" });
  store.reflect("add", "memory", "local", "local hypothesis");
  store.reflect("add", "prompt", "global_hint", "short instruction", "", undefined, undefined, { scope: "game" });
  store.onLevelTransition(1, 2);
  const reopened = new LayeredComponents(root);
  for (const kind of ["tool", "skill", "memory"] as Kind[]) {
    const name = kind === "tool" ? "probe" : kind === "skill" ? "method" : "prior";
    const item = reopened.current(kind, name)!;
    assert.equal(item.status, "probation");
    assert.equal(item.version, 1);
    assert.equal(item._host?.auto_scope?.probation_level, 2);
    assert.equal(item.scope, "game");
  }
  assert.equal(reopened.current("memory", "local")?.status, "dormant");
  assert.equal(reopened.current("prompt", "global_hint")?.status, "active");
  reopened.markStatus("tool", "probe", "active");
  reopened.onLevelTransition(2, 2);
  assert.equal(reopened.current("tool", "probe")?.status, "active");
  assert.equal(reopened.current("tool", "probe")?._host?.auto_scope?.probation_level, 2);
});

test("probationary memory needs current-level verify proof; a counterexample stays contradicted", () => {
  const root = mkdtempSync(join(tmpdir(), "layered-memory-proof-"));
  const store = new LayeredComponents(root);
  store.reflect("add", "memory", "verified", "hypothesis", "", undefined, { rule: "True" }, { scope: "game" });
  store.reflect("add", "memory", "plain", "unverified hypothesis", "", undefined, undefined, { scope: "game" });
  store.reflect("add", "memory", "disproved", "another hypothesis", "", undefined, { rule: "True" }, { scope: "game" });
  store.onLevelTransition(1, 2);
  const prior = { "1": { support: 4, counter: 0 } };
  store.updateProof("verified", 1, { ...prior, "2": { support: 4, counter: 0 } });
  assert.equal(store.current("memory", "verified")?.status, "probation");
  store.updateProof("verified", 2, { ...prior, "2": { support: 1, counter: 0 } });
  assert.equal(store.current("memory", "verified")?.status, "probation");
  store.updateProof("plain", 2, { "2": { support: 3, counter: 1 } });
  assert.equal(store.current("memory", "plain")?.status, "probation");
  store.updateProof("disproved", 2, { "2": { support: 0, counter: 1 } });
  assert.equal(store.current("memory", "disproved")?.status, "contradicted");
  store.updateProof("verified", 2, { ...prior, "2": { support: 2, counter: 0 } });
  assert.equal(store.current("memory", "verified")?.status, "confirmed");
  assert.equal(store.current("memory", "verified")?._host?.auto_scope?.probation_level, 2);
  store.updateProof("verified", 2, { ...prior, "2": { support: 2, counter: 1 } });
  assert.equal(store.current("memory", "verified")?.status, "contradicted");
  const version = store.current("memory", "verified")?.version;
  store.updateProof("verified", 2, { ...prior, "2": { support: 3, counter: 0 } });
  assert.equal(new LayeredComponents(root).current("memory", "verified")?.status, "contradicted");
  assert.equal(store.current("memory", "verified")?.version, version);
});

test("orchestration kind defaults to L5 game scope, enforces <=800 chars, and versions/restores cleanly", () => {
  const root = mkdtempSync(join(tmpdir(), "layered-orch-"));
  const store = new LayeredComponents(root);
  const v1 = store.reflect("add", "orchestration", "rhythm", "mode: EXPLORE\nhandoff: read skill -> probe\nbatch_hint: 1-2 steps\nreframe_after_deaths: 2");
  assert.equal(v1.version, 1);
  assert.equal(v1.scope, "game");
  assert.equal(v1.layer, "L5");
  assert.throws(() => store.reflect("revise", "orchestration", "rhythm", "x".repeat(801)), /800/);
  const v2 = store.reflect("revise", "orchestration", "rhythm", "mode: EXPLOIT\nhandoff: tool -> batch");
  assert.equal(v2.version, 2);
  const v3 = store.reflect("restore", "orchestration", "rhythm", undefined, "", 1);
  assert.equal(v3.version, 3);
  assert.match(v3.body, /mode: EXPLORE/);
  store.reflect("retire", "orchestration", "rhythm");
  assert.deepEqual(store.list("orchestration"), []);
});

test("compliance ledger tracks guard blocks and overrides separately from epistemic validity", () => {
  const root = mkdtempSync(join(tmpdir(), "layered-compliance-"));
  const store = new LayeredComponents(root);
  store.reflect("add", "tool", "guard_a", "def guard_a(f, a):\n    # role: preflight\n    return {'allow': True}", "guard_a(frame,action)");
  store.recordGuardEvent("tool", "guard_a", 1, 2, { outcome: "blocked" });
  store.recordGuardEvent("tool", "guard_a", 1, 3, { outcome: "overridden", overrideResult: "new_state" });
  assert.equal(store.isGuardOverlyStrict("tool", "guard_a", 1), false);
  store.recordGuardEvent("tool", "guard_a", 1, 4, { outcome: "overridden", overrideResult: "level_up" });
  assert.equal(store.isGuardOverlyStrict("tool", "guard_a", 1), true);
  const reopened = new LayeredComponents(root);
  assert.equal(reopened.stats("tool", "guard_a")?.compliance?.blocked, 1);
  assert.equal(reopened.stats("tool", "guard_a")?.compliance?.override_progress, 2);
});

test("validatePolicyCandidate blocks unconditional reset-first directives while permitting GAME_OVER recovery", () => {
  assert.equal(validatePolicyCandidate("memory", "Always RESET immediately before probing.").ok, false);
  assert.equal(validatePolicyCandidate("prompt", "Start each level with RESET.").ok, false);
  assert.equal(validatePolicyCandidate("memory", "On GAME_OVER call submit_actions('RESET').").ok, true);
  assert.equal(validatePolicyCandidate("orchestration", JSON.stringify({ reset_policy: "normal" }), {
    currentResetPolicy: "confirm_only",
    hasUntriedActions: true,
  }).ok, false);
});

test("Phase 3: lineage store persists verdicts, detects rejected hashes, and renders summary", () => {
  const root = mkdtempSync(join(tmpdir(), "layered-lineage-"));
  const store = new LayeredComponents(root);
  const v1 = store.reflect("add", "memory", "plan", "Initial plan", "", undefined, undefined, { layer: "L4", scope: "level" });
  const v2 = store.reflect("revise", "memory", "plan", "Bad plan candidate", "", undefined, undefined, { layer: "L4", scope: "level" });
  store.recordLineage({
    id: `memory/plan@v${v2.version}`, kind: "memory", name: "plan", version: v2.version,
    parent_version: v1.version, level: 1, step: 4, body_hash: v2.hash,
    hypothesis_tag: "stall:memory/plan", verdict: "trial",
  });
  store.updateLineageVerdict("memory", "plan", v2.version, "rolled_back", {
    failure_signature: "no_progress_or_churn_regression", witness_steps: [8],
  });
  const reopened = new LayeredComponents(root);
  assert.ok(reopened.isCandidateRejected("memory", "plan", "Bad plan candidate", 1));
  assert.equal(reopened.isCandidateRejected("memory", "plan", "Distinct new plan", 1), undefined);
  assert.match(reopened.renderLineageSummary(1), /memory\/plan@v2<-v1\[L1:rolled_back sig=no_progress_or_churn_regression wit=s8\]/);
});

test("Phase 4: isCoordinateFree and cross_level_watch keep confirmed/preflight invariants active across level transitions", () => {
  assert.equal(isCoordinateFree("# role: preflight\ndef guard(actions, st):\n  return [i for i in range(0, 10)]"), true);
  assert.equal(isCoordinateFree("avoid clicking (12, 8) before setup"), false);
  assert.equal(isCoordinateFree("MOUSE(x=4, y=9) triggers death"), false);
  assert.equal(isCoordinateFree("check grid[3][4] == 0"), false);

  const root = mkdtempSync(join(tmpdir(), "xlevel-"));
  const store = new LayeredComponents(root);
  const confirmedMem = store.reflect("add", "memory", "invariant_rule", "Never repeat known zero-delta actions", "invariant",
    undefined, { rule1: { when: "same == True", assert: "changed_cells == 0" } },
    { layer: "L3", scope: "game", status: "confirmed" });
  assert.equal(confirmedMem.status, "confirmed");
  store.reflect("add", "memory", "unconfirmed_note", "Tentative coordinate-free hypothesis", "tentative",
    undefined, undefined, { layer: "L3", scope: "game", status: "provisional" });
  store.reflect("add", "tool", "coord_free_guard", "# role: preflight\ndef pre(actions, st):\n    return {'allow': True}\n",
    "preflight", undefined, undefined, { layer: "L2", scope: "game" });
  store.reflect("add", "tool", "coord_bound_guard", "# role: preflight\ndef pre(actions, st):\n    return {'allow': st.frame[3][4] == 0}\n",
    "coord bound", undefined, undefined, { layer: "L2", scope: "game" });

  store.onLevelTransition(1, 2);
  assert.equal(store.current("memory", "invariant_rule")?.status, "confirmed");
  assert.equal(store.current("memory", "invariant_rule")?._host?.auto_scope?.cross_level_watch, 2);
  assert.equal(store.current("tool", "coord_free_guard")?.status, "active");
  assert.equal(store.current("tool", "coord_free_guard")?._host?.auto_scope?.cross_level_watch, 2);
  assert.equal(store.current("tool", "coord_bound_guard")?.status, "probation");
  assert.equal(store.current("tool", "coord_bound_guard")?._host?.auto_scope?.cross_level_watch, undefined);
  assert.equal(store.current("memory", "unconfirmed_note")?.status, "probation");

  // Contradiction on new level clears cross_level_watch and demotes memory to contradicted
  store.updateProof("invariant_rule", 2, { "2": { support: 0, counter: 1 } });
  const updated = store.current("memory", "invariant_rule");
  assert.equal(updated?.status, "contradicted");
  assert.equal(updated?._host?.auto_scope?.cross_level_watch, undefined);
});
