import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { HarnessHost } from "../packages/cognitive-harness/src/harness_host.ts";

test("host assembly reads the current admitted version on each boundary", t => {
  const root = mkdtempSync(join(tmpdir(), "harness-host-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const host = new HarnessHost(root);
  const assemble = (session: HarnessHost) => session.loopSpec(session.select(
    item => !item.retired && item.status !== "quarantined", "orchestration",
  )[0]);
  assert.equal(assemble(host).goal, undefined);
  host.components.reflect("define", "orchestration", "loop", '{"goal":"first"}');
  assert.equal(assemble(host).goal, "first");
  host.components.reflect("redefine", "orchestration", "loop", '{"goal":"next"}');
  assert.equal(assemble(host).goal, "next");
  assert.equal(assemble(new HarnessHost(root)).goal, "next");
  host.components.markStatus("orchestration", "loop", "quarantined");
  assert.equal(assemble(host).goal, undefined);
});

test("shared host preserves ordinary reset text", t => {
  const root = mkdtempSync(join(tmpdir(), "harness-reset-text-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const host = new HarnessHost(root);
  host.components.reflect("define", "orchestration", "loop", JSON.stringify({
    goal: "Verify password reset", handoff: "reset the connection", batch_hint: "reset and retry",
  }));
  const { loop } = host.assemble({ eligible: () => true });
  assert.equal(loop.goal, "Verify password reset");
  assert.equal(loop.handoff, "reset the connection");
  assert.equal(loop.batch_hint, "reset and retry");
});

test("verification capacity and witnesses are scoped to a host instance", t => {
  const root = mkdtempSync(join(tmpdir(), "harness-verification-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const strict = new HarnessHost(join(root, "strict"));
  const relaxed = new HarnessHost(join(root, "relaxed"), {
    verification: { maxExpressionChars: 800, maxRules: 8, falsificationWitnesses: 2 },
  });
  const rule = "True" + " ".repeat(350) + "and True";
  const verify = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`r${i}`, rule]));
  assert.throws(() => strict.components.reflect("define", "memory", "rule", "candidate", "", undefined, verify), /at most 6/);
  assert.throws(() => strict.components.reflect("define", "memory", "rule", "candidate", "", undefined, { r: rule }), /320/);
  const item = relaxed.components.reflect("define", "memory", "rule", "candidate", "", undefined, verify);
  assert.equal(Object.keys(item.verify!).length, 8);
  assert.throws(() => relaxed.components.reflect("redefine", "memory", "rule", "candidate", "", undefined, { r: "T".repeat(801) }), /800/);
  relaxed.components.updateLineageVerdict("memory", "rule", item.version, "epistemic_falsified", { level: 1, witness_steps: [3, 3] });
  assert.equal(relaxed.components.isCandidateRejected("memory", "rule", "candidate", 1, verify), undefined);
  relaxed.components.updateLineageVerdict("memory", "rule", item.version, "epistemic_falsified", { level: 1, witness_steps: [3, 4] });
  assert.ok(relaxed.components.isCandidateRejected("memory", "rule", "candidate", 1, verify));
  relaxed.components.updateLineageVerdict("memory", "rule", item.version, "rolled_back", { level: 1, witness_steps: [] });
  assert.ok(relaxed.components.isCandidateRejected("memory", "rule", "candidate", 1, verify));
});

test("boundary assembly carries graph progress but reads revised component heads", t => {
  const root = mkdtempSync(join(tmpdir(), "harness-boundary-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const host = new HarnessHost(root);
  const eligible = (item: { status?: string }) => item.status !== "quarantined";
  host.components.reflect("define", "orchestration", "loop", '{"goal":"initial","max_actions_per_pass":2}');
  const first = host.assemble({ eligible });
  assert.equal(first.loop.goal, "initial");
  assert.equal(first.graph.goal, "initial");
  host.components.reflect("redefine", "orchestration", "loop", '{"goal":"revised","max_actions_per_pass":3}');
  const next = host.assemble({ eligible, previous: first.graph });
  assert.equal(next.loop.goal, "revised");
  assert.equal(next.graph.goal, "revised");
  assert.equal(next.orchestration?.version, 2);
  assert.equal(host.assemble({ eligible, orchestrationEnabled: false }).orchestration, undefined);
  host.components.markStatus("orchestration", "loop", "quarantined");
  assert.equal(host.assemble({ eligible }).loop.goal, undefined);
});
