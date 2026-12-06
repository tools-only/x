import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { HarnessHost } from "../packages/cognitive-harness/src/harness_host.ts";

for (const domain of ["continual_learning_bench", "frontier_engineering"]) test(`boundary checker rejects ${domain} lifecycle bypasses`, t => {
  const root = mkdtempSync(join(tmpdir(), "core-boundaries-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const core = join(root, "packages", "cognitive-harness", "src");
  const adapter = join(root, "integrations", domain);
  mkdirSync(core, { recursive: true }); mkdirSync(adapter, { recursive: true });
  for (const name of ["layered_orchestration_abi.d.ts", "pi_task_python_kernel.py", "pi_task_python_runtime.py"]) writeFileSync(join(core, name), "");
  writeFileSync(join(adapter, "extension.ts"), 'import { TrialController } from "../../packages/cognitive-harness/src/kernel/trial_controller.ts";');
  const result = spawnSync(process.execPath, [fileURLToPath(new URL("../tools/check_core_boundaries.mjs", import.meta.url)), root], { encoding: "utf8" });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /bypasses kernel runtime/);
});

test("boundary checker rejects domain contracts inside the kernel", t => {
  const root = mkdtempSync(join(tmpdir(), "kernel-boundaries-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const core = join(root, "packages", "cognitive-harness", "src");
  mkdirSync(join(core, "kernel"), { recursive: true });
  for (const name of ["layered_orchestration_abi.d.ts", "pi_task_python_kernel.py", "pi_task_python_runtime.py"]) writeFileSync(join(core, name), "");
  writeFileSync(join(core, "kernel", "host.ts"), "const context = {candidate_code: ''};");
  const result = spawnSync(process.execPath, [fileURLToPath(new URL("../tools/check_core_boundaries.mjs", import.meta.url)), root], { encoding: "utf8" });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /domain-specific kernel contract/);
});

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

test("verification limits and witnesses remain consistent across hosts", t => {
  const root = mkdtempSync(join(tmpdir(), "harness-verification-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const strict = new HarnessHost(join(root, "strict"));
  const relaxed = new HarnessHost(join(root, "relaxed"));
  const rule = "True" + " ".repeat(350) + "and True";
  const verify = Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`r${i}`, "True"]));
  assert.throws(() => strict.components.reflect("define", "memory", "rule", "candidate", "", undefined, { ...verify, extra: "True" }), /at most 6/);
  assert.throws(() => strict.components.reflect("define", "memory", "rule", "candidate", "", undefined, { r: rule }), /320/);
  const item = relaxed.components.reflect("define", "memory", "rule", "candidate", "", undefined, verify);
  assert.equal(Object.keys(item.verify!).length, 6);
  assert.throws(() => relaxed.components.reflect("redefine", "memory", "rule", "candidate", "", undefined, { r: "T".repeat(321) }), /320/);
  relaxed.components.updateLineageVerdict("memory", "rule", item.version, "epistemic_falsified", { level: 1, witness_steps: [3, 3] });
  assert.ok(relaxed.components.isCandidateRejected("memory", "rule", "candidate", 1, verify));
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
