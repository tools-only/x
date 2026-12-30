import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import * as core from "../packages/cognitive-harness/src/index.ts";
import { installPiHost, type PiHostOptions } from "../packages/cognitive-harness/src/kernel/host_pi.ts";
import { FrontierPiAdapter } from "../integrations/frontier_engineering/pi_extension.ts";

test("Phase 2: historical trace replay resolves archived candidates and never lets duplicates overwrite valid positives", () => {
  const dir = mkdtempSync(join(tmpdir(), "phase2-replay-"));
  const archiveDir = join(dir, "archive");
  mkdirSync(archiveDir, { recursive: true });
  const validCode = "def solve(): return 97\n";
  const validHash = createHash("sha256").update(validCode).digest("hex");
  const badCode = "def solve(): raise ValueError('bad')\n";
  const badHash = createHash("sha256").update(badCode).digest("hex");
  const infraCode = "def solve(): return 1\n";
  const infraHash = createHash("sha256").update(infraCode).digest("hex");
  writeFileSync(join(archiveDir, "cand_valid.py"), validCode, "utf8");
  writeFileSync(join(archiveDir, "cand_bad.py"), badCode, "utf8");
  writeFileSync(join(archiveDir, "cand_infra.py"), infraCode, "utf8");

  const adapter = new FrontierPiAdapter({
    root: dir,
    workspace_root: dir,
    archive: archiveDir,
    target_name: "solver.py",
    task_prompt: "opt",
  } as any);

  const log = new core.EventLog(join(dir, "events.jsonl"));
  // Unit 15: valid candidate
  log.append({
    unitId: 15, actor: "system", kind: "unit_outcome", provenance: "evaluator",
    payload: { unitId: 15, valid: true, done: false, failures: 0, score: 97.12328, artifactHash: validHash, summary: "ok" },
  });
  // Unit 20: content invalid candidate
  log.append({
    unitId: 20, actor: "system", kind: "unit_outcome", provenance: "evaluator",
    payload: { unitId: 20, valid: false, done: false, failures: 1, artifactHash: badHash, failureKind: "content_invalid", summary: "ValueError: bad" },
  });
  // Unit 25: infra error (502/503) — must be excluded from negatives
  log.append({
    unitId: 25, actor: "system", kind: "unit_outcome", provenance: "evaluator",
    payload: { unitId: 25, valid: false, done: false, failures: 1, artifactHash: infraHash, infraError: true, failureKind: "infra_error", summary: "HTTP 502 Bad Gateway" },
  });
  // Unit 28: duplicate submission of Unit 15's valid hash — must NOT become a negative nor erase Unit 15!
  log.append({
    unitId: 28, actor: "system", kind: "unit_outcome", provenance: "evaluator",
    payload: { unitId: 28, valid: false, done: false, failures: 1, artifactHash: validHash, duplicate: true, failureKind: "duplicate", summary: "duplicate submission" },
  });
  // Unit 29: even without duplicate flag, same hash as a valid unit must never enter negatives.
  log.append({
    unitId: 29, actor: "system", kind: "unit_outcome", provenance: "evaluator",
    payload: { unitId: 29, valid: false, done: false, failures: 1, artifactHash: validHash, summary: "rejected replay" },
  });

  const { positives, negatives } = core.extractHistoricalSamples(log, 4, {
    resolveArtifact: hash => adapter.resolveArtifact(hash),
  });
  assert.equal(positives.length, 1);
  assert.equal(positives[0]?.unitId, 15);
  assert.equal(positives[0]?.input, validCode);
  assert.equal(positives[0]?.score, 97.12328);
  assert.equal(negatives.length, 1);
  assert.equal(negatives[0]?.unitId, 20);
  assert.equal(negatives[0]?.input, badCode);
  assert.equal(negatives[0]?.failureKind, "content_invalid");
});

test("Phase 2: pure_meta preset disables MWLE, starterPack, seedMethodSkill, and heuristic schedule", () => {
  assert.equal(core.normalizeAblationArm("arm_b"), "pure_meta");
  const preset = core.resolveAblationPreset("pure_meta");
  assert.equal(preset.evolutionEnabled, true);
  assert.equal(preset.allowComponentPublication, true);
  assert.equal(preset.evolutionPolicyMode, "none");
  assert.equal(preset.seedMethodSkill, false);
  assert.equal(preset.starterPack, false);
  assert.equal(preset.disableHeuristicSchedule, true);
  assert.equal(preset.enforceEscalationGuard, false);
});

test("Phase 2: failed_unit_tokens tracks failed unit execution cost objectively without moving tokens to waste", () => {
  const dir = mkdtempSync(join(tmpdir(), "phase2-econ-"));
  const econ = new core.EvolutionEconomicsStore(join(dir, "econ.json"));
  econ.recordTaskTokens(1200);
  const recorded = econ.recordFailedUnitTokens(1200);
  assert.equal(recorded, 1200);
  assert.equal(econ.ledger.exec_tokens, 1200);
  assert.equal(econ.ledger.waste_tokens, 0);
  assert.equal(econ.ledger.failed_unit_tokens, 1200);
  assert.equal(econ.ledger.total_tokens, 1200);
});

// The assertion below was "starterPack=false must suppress adaptHandoff prose" and is now its
// opposite. Justification is not the new code: the handoff carries only the review's own note and the
// list of what the review itself changed — nothing a human authored — so it belongs to the objective
// layer, while the Decision Brief message (guidance) stays gated. Gating the handoff left a review's
// conclusions with no delivery channel on exactly the arms the experiment compares, so the only
// review output that could reach the task was a component (V-1, the mechanical half of failure mode
// B). Decided by the user as G-V1 option (a). Prior arm data is not comparable on this dimension.
test("Phase 2: host_pi starterPack=false delivers the ADAPT handoff but still suppresses the Decision Brief, and component_injection sets intervention=false", async () => {
  const root = mkdtempSync(join(tmpdir(), "phase2-starter-pack-"));
  const tools = new Map<string, any>();
  const hooks = new Map<string, any>();
  const commands = new Map<string, any>();
  installPiHost(
    { registerTool: t => tools.set(t.name, t), on: (n, f) => hooks.set(n, f), registerCommand: (n, c) => commands.set(n, c) } as any,
    {
      root,
      reviewPrompt: "Neutral review",
      prime: [true, true, true, true],
      evolutionEnabled: true,
      starterPack: false,
      evolutionPolicyMode: "none",
      submission: { name: "submit_candidate", detailsKey: "candidate" },
      queryMarker: "## Current task query",
      adapter: {
        domainId: "p2_test",
        describe: () => ({ taskPrompt: "opt", nativeTools: [{ name: "submit_candidate" }], unitName: "unit", budgets: {} }),
        onInput: (raw: any) => [{ unitId: raw?.iteration ?? 1, actor: "system", kind: "input", payload: { goalSummary: "opt", ...raw } }],
        onReceipt: (raw: any) => [{ unitId: raw?.iteration ?? 1, actor: "system", kind: "receipt", payload: { ...(raw.receipt ?? raw), valid: true } }],
        closeUnit: (raw: any) => ({ unitId: raw?.iteration ?? 1, valid: true, done: false, failures: 0, provenance: "evaluator", summary: "ok" }),
      },
    },
  );
  await tools.get("reflect_component").execute("pub-p", {
    op: "define", kind: "prompt", name: "brief_rule", summary: "standing prompt", body: "Always check bounds.",
  });
  // The former assertion was vacuous as written: with no review on record the handoff is empty
  // whatever the gate says. Seeding one is what makes the two layers separable here.
  writeFileSync(join(root, "evolution-latest.json"), JSON.stringify({ sequence: 1, decision: "no_change", note: "Bounds are the bottleneck" }));
  appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 1, type: "input", task: { prompt: "go", iteration: 1 } }) + "\n");
  await commands.get("_cognitive_sync").handler("1");
  const started = await hooks.get("before_agent_start")({ systemPrompt: "BASE" });
  assert.ok(String(started.systemPrompt).includes("Latest ADAPT handoff (event 1): note=Bounds are the bottleneck"),
    `starterPack=false must still deliver the review's own conclusions:\n${String(started.systemPrompt).slice(-600)}`);
  // -1-2b: the brief is no longer withheld whole from this arm, only its guidance layer is. No
  // triggers fire in this fixture, so there is no brief at all here; the layer split itself is
  // asserted in kernel_decision_brief_layers.test.ts.
  assert.equal(started.message, undefined, "no orient trigger fires in this fixture, so no brief is due");

  const proc = readFileSync(join(root, "process-evidence.jsonl"), "utf8").trim().split("\n").map(l => JSON.parse(l));
  const inj = proc.find(e => e.type === "component_injection" && e.name === "brief_rule");
  assert.ok(inj, "expected component_injection record");
  assert.equal(inj.exposed, true);
  assert.equal(inj.intervention, false);
});

test("Phase 2: programmable beforeSubmit(candidate, ctx) receives real candidate code and can reject or pass", async () => {
  const root = mkdtempSync(join(tmpdir(), "phase2-before-submit-"));
  const ws = join(root, "ws");
  mkdirSync(ws, { recursive: true });
  const tools = new Map<string, any>();
  const hooks = new Map<string, any>();
  const commands = new Map<string, any>();
  let currentCode = "def solve(): return 'BAD_TOKEN'\n";
  const options: PiHostOptions = {
    root,
    reviewPrompt: "Neutral review",
    prime: [true, true, true, true],
    evolutionEnabled: true,
    starterPack: false,
    evolutionPolicyMode: "none",
    workspacePolicy: { workspaceRoot: ws, enableWorkTool: false, enablePythonTool: false },
    submission: {
      name: "submit_candidate",
      detailsKey: "candidate",
      prepareSubmission: () => ({
        ok: true,
        action: { code: currentCode },
        artifactSha256: createHash("sha256").update(currentCode).digest("hex"),
        preflightArgs: { code: currentCode },
      }),
    },
    queryMarker: "## Current task query",
    adapter: {
      domainId: "p2_wf_test",
      describe: () => ({ taskPrompt: "opt", nativeTools: [{ name: "submit_candidate" }], unitName: "unit", budgets: {} }),
      onInput: (raw: any) => [{ unitId: raw?.iteration ?? 1, actor: "system", kind: "input", payload: { goalSummary: "opt", ...raw } }],
      onReceipt: (raw: any) => [{ unitId: raw?.iteration ?? 1, actor: "system", kind: "receipt", payload: { ...(raw.receipt ?? raw), valid: true } }],
      closeUnit: (raw: any) => ({ unitId: raw?.iteration ?? 1, valid: true, done: false, failures: 0, provenance: "evaluator", summary: "ok" }),
    },
  };
  installPiHost({ registerTool: t => tools.set(t.name, t), on: (n, f) => hooks.set(n, f), registerCommand: (n, c) => commands.set(n, c) } as any, options);

  await tools.get("reflect_component").execute("pub-tool", {
    op: "define",
    kind: "tool",
    name: "scan_bad",
    summary: "scan for BAD_TOKEN",
    body: "def scan_bad(args):\n    return {'bad': 'BAD_TOKEN' in str(args.get('code', ''))}\n",
  });
  const wfBody = [
    "// workflow-ts-v1",
    "export async function beforeSubmit(candidate, ctx) {",
    "  const r = await ctx.runTool('scan_bad', { code: String(candidate.code || '') });",
    "  const val = r.value as Record<string, unknown> | null | undefined;",
    "  if (r.ok && val && val.bad) return { ok: false, reason: 'blocked BAD_TOKEN by beforeSubmit' };",
    "  return { ok: true };",
    "}",
  ].join("\n");
  const wfRes = await tools.get("reflect_component").execute("pub-wf", {
    op: "define",
    kind: "orchestration",
    name: "custom_submit_pipe",
    summary: "custom submission gate",
    body: wfBody,
  });
  assert.equal(wfRes.isError, false, wfRes.content[0].text);

  appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 1, type: "input", task: { prompt: "go", iteration: 1 } }) + "\n");
  await commands.get("_cognitive_sync").handler("1");

  // Bad candidate must be intercepted with structured feedback and intervened=true.
  const badSub = await tools.get("submit_candidate").execute("s-bad", {});
  assert.equal(badSub.isError, true);
  assert.match(badSub.content[0].text, /blocked BAD_TOKEN by beforeSubmit/);

  // Repaired candidate must pass cleanly with intervened=false.
  currentCode = "def solve(): return 'CLEAN'\n";
  const goodSub = await tools.get("submit_candidate").execute("s-good", {});
  assert.notEqual(goodSub.isError, true, goodSub.content[0].text);

  const events = readFileSync(join(root, "events.jsonl"), "utf8").trim().split("\n").map(l => JSON.parse(l));
  const wfUses = events.filter(e => e.kind === "bound_use" && e.payload?.via === "workflow_before_submit" && e.payload?.component?.kind === "orchestration");
  const wfReceipts = events.filter(e => e.kind === "receipt" && e.payload?.entrypoint === "beforeSubmit");
  assert.ok(wfReceipts.every(e => e.payload.changed_action === false), "execution alone is not an intervention");
  assert.equal(wfUses.length, 2);
  assert.equal(wfUses[0].payload.intervened, true);
  assert.equal(wfUses[0].payload.action_producing, true);
  assert.equal(wfUses[1].payload.intervened, false);
  assert.equal(wfUses[1].payload.action_producing, undefined);
  const toolUses = events.filter(e => e.kind === "bound_use" && e.payload?.via === "workflow_before_submit" && e.payload?.component?.kind === "tool");
  assert.equal(toolUses.length, 2);
  assert.ok(toolUses.every(e => e.payload.invoked === true && e.payload.invocation_mode === "automatic" && e.payload.intervened === false));
});

test("Phase 2 default path: installPiHost and FrontierPiAdapter default to pure_meta without explicit flags", async () => {
  const { FrontierPiAdapter, buildWorkspacePolicy } = await import("../integrations/frontier_engineering/pi_extension.ts");
  const root = mkdtempSync(join(tmpdir(), "pure-meta-default-"));
  const cfg = {
    root,
    workspace_root: root,
    output_dir: root,
    task_files: join(root, "task_files"),
    archive: join(root, "archive"),
    harness_tools: join(root, "tools"),
    state_file: join(root, "state.json"),
    target_name: "solver.py",
    task_prompt: "solve",
    export_tools_dir: join(root, "export"),
    max_turns_per_iteration: 10,
  };
  const desc = new FrontierPiAdapter(cfg as any).describe();
  assert.deepEqual(desc.defaultEvolution.onEvents, []);
  const policy = buildWorkspacePolicy(cfg as any);
  assert.doesNotMatch(policy.runtimeEnvHint ?? "", /log_experiment|diff_solutions|plateau_view|run_bench|note_need/);
  assert.match(policy.runtimeEnvHint ?? "", /official_ledger\(\)/);

  const hooks = new Map<string, any>();
  const tools = new Map<string, any>();
  const commands = new Map<string, any>();
  writeFileSync(join(root, "evolution-latest.json"), JSON.stringify({ sequence: 1, decision: "no_change", note: "should stay hidden" }));
  installPiHost({ registerTool: t => tools.set(t.name, t), on: (n, f) => hooks.set(n, f), registerCommand: (n, c) => commands.set(n, c) } as any, {
    root,
    adapter: {
      domainId: "p2_default_test",
      describe: () => ({ taskPrompt: "opt", nativeTools: [{ name: "submit" }], unitName: "unit", budgets: {} }),
      onInput: (raw: any) => [{ unitId: raw?.iteration ?? 1, actor: "system", kind: "input", payload: { goalSummary: "opt", ...raw } }],
      onReceipt: (raw: any) => [{ unitId: raw?.iteration ?? 1, actor: "system", kind: "receipt", payload: { ...(raw.receipt ?? raw), valid: true } }],
      closeUnit: (raw: any) => ({ unitId: raw?.iteration ?? 1, valid: true, done: false, failures: 0, provenance: "evaluator", summary: "ok" }),
    },
    reviewPrompt: "review",
    prime: [true, true, true, true],
    evolutionEnabled: true,
    submission: { name: "submit", detailsKey: "ans" },
    queryMarker: "## Query",
  });
  assert.equal(existsSync(join(root, "evolution-policy-state.json")), false, "default installPiHost must not enable MWLE");
  assert.equal(tools.has("orient_next_step"), false, "default starterPack=false must not register orient_next_step");
  assert.match(tools.get("reflect_component").description, /\/\/ workflow-ts-v1/);
  assert.match(tools.get("reflect_component").description, /beforeSubmit\(candidate, ctx\)/);
  const prompt = (await hooks.get("before_agent_start")({ systemPrompt: "BASE" }, {})).systemPrompt;
  // Was "default installPiHost must keep starterPack=false", witnessed through the handoff. The
  // handoff is no longer gated on starter_pack (G-V1), so the gate is witnessed through the guidance
  // layer instead; this host has no review on record, so the handoff would be empty regardless and
  // asserting on it proves nothing either way.
  assert.equal(tools.has("orient_next_step"), false, "default installPiHost must keep starterPack=false");
  assert.match(prompt, /\[Self-View\]/);
  assert.match(prompt, /mounted_components=0/);
  assert.match(prompt, /reflect_component/);
  assert.match(prompt, /beforeSubmit/);
  assert.match(prompt, /request_evolution/);

  // Non-evolving arm (evolutionEnabled=false) must omit [Self-View].
  const rootOff = mkdtempSync(join(tmpdir(), "pure-meta-noevo-"));
  const hooksOff = new Map<string, any>();
  installPiHost({ registerTool: () => {}, on: (n, f) => hooksOff.set(n, f), registerCommand: () => {} } as any, {
    root: rootOff,
    adapter: {
      domainId: "p4_noevo_test",
      describe: () => ({ taskPrompt: "opt", nativeTools: [{ name: "submit" }], unitName: "unit", budgets: {} }),
      onInput: (raw: any) => [{ unitId: raw?.iteration ?? 1, actor: "system", kind: "input", payload: { goalSummary: "opt", ...raw } }],
      onReceipt: (raw: any) => [{ unitId: raw?.iteration ?? 1, actor: "system", kind: "receipt", payload: { ...(raw.receipt ?? raw), valid: true } }],
      closeUnit: (raw: any) => ({ unitId: raw?.iteration ?? 1, valid: true, done: false, failures: 0, provenance: "evaluator", summary: "ok" }),
    },
    reviewPrompt: "review",
    prime: [true, true, true, true],
    evolutionEnabled: false,
    submission: { name: "submit", detailsKey: "ans" },
    queryMarker: "## Query",
  });
  const promptOff = (await hooksOff.get("before_agent_start")({ systemPrompt: "BASE" }, {})).systemPrompt;
  assert.doesNotMatch(promptOff, /\[Self-View\]/);
});
