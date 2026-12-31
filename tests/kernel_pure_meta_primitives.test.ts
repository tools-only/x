import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { installPiHost } from "../packages/cognitive-harness/src/kernel/host_pi.ts";
import type { DomainAdapter } from "../packages/cognitive-harness/src/kernel/domain_adapter.ts";
import { EvolutionPolicyStore } from "../packages/cognitive-harness/src/kernel/evolution_policy.ts";
import { FactLedger } from "../packages/cognitive-harness/src/fact_ledger.ts";
import { ControlPlane } from "../packages/cognitive-harness/src/kernel/control_plane.ts";
import { renderExperimentStateCard } from "../packages/cognitive-harness/src/kernel/experiment_ledger.ts";
import {
  TrialController,
  evaluateSuccessPredicate,
  normalizeSuccessPredicate,
} from "../packages/cognitive-harness/src/kernel/trial_controller.ts";

function makeMinimalHost(root: string, ws: string, targetFile: string, denyPaths: string[] = []) {
  const tools = new Map<string, any>();
  const handlers = new Map<string, Array<(...args: any[]) => any>>();
  const pi = {
    on(event: string, fn: (...args: any[]) => any) {
      handlers.set(event, [...(handlers.get(event) ?? []), fn]);
    },
    registerTool(tool: any) { tools.set(tool.name, tool); },
    registerCommand() {},
    setActiveTools() {},
  } as any;
  const adapter: DomainAdapter = {
    domainId: "test_pure_meta",
    describe: () => ({ taskPrompt: "test", nativeTools: [{ name: "submit_candidate" }], budgets: {} }),
    onInput: raw => [{ unitId: 1, actor: "system", kind: "input", payload: raw }],
    onReceipt: raw => [{ unitId: 1, actor: "system", kind: "receipt", provenance: "evaluator", payload: raw }],
    closeUnit: () => ({ unitId: 1, valid: true, done: false, failures: 0, noProgress: false, provenance: "evaluator", score: 1.0, summary: "ok" }),
    workspaceContext: () => ({}),
    objectiveContext: () => ({}),
    reservedMetricKeys: () => ["score"],
    evolutionBaseline: () => ({}),
  };
  installPiHost(pi, {
    root,
    adapter,
    reviewPrompt: "review",
    prime: [true, true, true, true],
    evolutionEnabled: true,
    allowComponentPublication: true,
    consultPolicy: { allowTransient: true, maxPerUnit: 4, enableReadonlyVerify: true, enableIsolatedWorkdir: true, maxIsolatedRounds: 5 },
    submission: {
      name: "submit_candidate",
      detailsKey: "cand",
      description: "submit",
      parameters: { type: "object", properties: {} },
      prepareSubmission: async () => {
        const code = readFileSync(targetFile, "utf8");
        const sha = createHash("sha256").update(code, "utf8").digest("hex");
        return { ok: true, action: { code, sha256: sha }, artifactSha256: sha, preflightArgs: { code } };
      },
    },
    workspacePolicy: { workspaceRoot: ws, protectedTargetFiles: [targetFile], denyPaths, localVerificationTools: ["bash"] },
  });
  return { tools, handlers };
}

test("Pure Meta: consult(isolated_workdir=true) seeds allowed files, blocks escape/denied seeds, protects target, and logs usage", async () => {
  const root = mkdtempSync(join(tmpdir(), "pure-meta-iso-"));
  const ws = join(root, "ws");
  const secretDir = join(root, "secret");
  mkdirSync(ws, { recursive: true });
  mkdirSync(secretDir, { recursive: true });
  const targetFile = join(ws, "target.py");
  const secretFile = join(secretDir, "hidden.txt");
  writeFileSync(targetFile, "def fn(): return 1\n", "utf8");
  writeFileSync(secretFile, "secret", "utf8");

  const { tools } = makeMinimalHost(root, ws, targetFile, [secretDir]);
  const consultTool = tools.get("consult");
  const ctxBase = { model: { id: "m", provider: "p" }, modelRegistry: { streamSimple: () => ({ result: async () => ({ stopReason: "toolUse", usage: {}, content: [{ type: "toolCall", id: "f", name: "finish_evolution", arguments: { decision: "no_change", note: "done" } }] }) }) } };

  // Denied seed file is rejected before creating child session.
  const denied = await consultTool.execute("c0", { question: "seed secret", isolated_workdir: true, seed_files: [secretFile] }, undefined, undefined, ctxBase);
  assert.equal(Boolean(denied.isError), true);

  let step = 0;
  let escapeErr = "";
  const ctx = {
    model: { id: "m", provider: "p" },
    modelRegistry: {
      streamSimple: (_model: any, req: any) => {
        step++;
        if (step === 1) {
          return { result: async () => ({ stopReason: "toolUse", usage: { input: 5, output: 5 }, content: [
            { type: "toolCall", id: "w1", name: "write_isolated_file", arguments: { path: "../../escape.py", content: "bad" } },
          ] }) };
        }
        if (step === 2) {
          escapeErr = String(req.messages.at(-1)?.content?.[0]?.text ?? JSON.stringify(req.messages.at(-1)));
          return { result: async () => ({ stopReason: "toolUse", usage: { input: 5, output: 5 }, content: [
            { type: "toolCall", id: "w2", name: "write_isolated_file", arguments: { path: "target.py", content: "def fn(): return 42\n" } },
          ] }) };
        }
        if (step === 3) {
          return { result: async () => ({ stopReason: "toolUse", usage: { input: 5, output: 5 }, content: [
            { type: "toolCall", id: "p1", name: "python_probe", arguments: { code: "import os, target; print(os.environ['HARNESS_ISOLATED_DIR'] != '', target.fn())" } },
          ] }) };
        }
        return { result: async () => ({ stopReason: "toolUse", usage: { input: 5, output: 5 }, content: [
          { type: "toolCall", id: "fin", name: "finish_evolution", arguments: { decision: "no_change", note: "isolated check ok" } },
        ] }) };
      },
    },
  };

  const out = await consultTool.execute("c1", { question: "Try variant", isolated_workdir: true, seed_files: ["target.py"] }, undefined, undefined, ctx);
  assert.equal(Boolean(out.isError), false, JSON.stringify(out));
  const payload = JSON.parse(out.content[0].text);
  assert.match(payload.isolated_dir, /^work\/_isolated_/);
  assert.equal(payload.seeded_files.length, 1);
  assert.equal(payload.written_files.length, 1);
  assert.equal(readFileSync(join(ws, payload.written_files[0]), "utf8"), "def fn(): return 42\n");
  assert.equal(readFileSync(targetFile, "utf8"), "def fn(): return 1\n");
  assert.match(escapeErr, /escapes isolated directory/);
  assert.equal(existsSync(join(root, "escape.py")), false);

  const usageLines = readFileSync(join(root, "child-usage.jsonl"), "utf8").trim().split("\n").map(l => JSON.parse(l));
  assert.ok(usageLines.some(u => u.kind === "consult_isolated"));
});

test("Pure Meta: success_predicate supports metrics:<key> and breakdown:<key>", () => {
  assert.throws(() => normalizeSuccessPredicate({ metric: "branch_score", direction: "increase" }));
  assert.throws(() => normalizeSuccessPredicate({ metric: "unknown:foo", direction: "increase" }));

  // min_delta is what makes this a claim rather than a hope: an unbarred direction is left unjudged.
  const pMet = normalizeSuccessPredicate({ metric: "metrics:elapsed_s", direction: "decrease", window: 2, min_delta: 10 })!;
  const tc = new TrialController({ window: 2, advisoryOnly: true });
  tc.activate({ kind: "tool", name: "opt", version: 1, hash: "h1" }, 1, { baselineMetrics: { elapsed_s: 120 }, predicate: pMet });
  tc.record({ unitId: 2, valid: true, failures: 0, authoritative: true, receiptMetrics: { elapsed_s: 90 } });
  const r = tc.record({ unitId: 3, valid: true, failures: 0, authoritative: true, receiptMetrics: { elapsed_s: 70 } });
  assert.equal(r.verdict, "promoted");
  assert.equal(r.trial.predicateEvaluation?.satisfied, true);
  assert.equal(r.trial.predicateEvaluation?.observed, 70);

  const pBd = normalizeSuccessPredicate({ metric: "breakdown:median_std", direction: "decrease", window: 1 })!;
  const ev = evaluateSuccessPredicate({
    kind: "tool", name: "var", version: 1, hash: "h2",
    status: "trial", remaining: 0, invalidStreak: 0,
    baselineBreakdown: { median_std: 0.04 },
    predicate: pBd,
    deltas: [{ unitId: 2, valid: true, failures: 0, authoritative: true, publicBreakdown: { median_std: 0.09 } }],
  });
  assert.equal(ev.satisfied, false);
  assert.equal(ev.anchor, 0.04);
  assert.equal(ev.observed, 0.09);
});

test("Pure Meta: agent-authored L1 preflight receives sha256, target_sha256, and unit_executions", async () => {
  const root = mkdtempSync(join(tmpdir(), "pure-meta-pre-"));
  const ws = join(root, "ws");
  mkdirSync(ws, { recursive: true });
  const targetFile = join(ws, "target.py");
  writeFileSync(targetFile, "def fn(): return 1\n", "utf8");
  const { tools, handlers } = makeMinimalHost(root, ws, targetFile);
  const emit = async (event: string, payload: any) => {
    for (const fn of handlers.get(event) ?? []) await fn(payload);
  };

  // Agent defines its own content-bound verification rule as an L1 preflight tool.
  const preBody = [
    "def require_checked_sha(args):",
    "    sha = args.get('sha256')",
    "    execs = args.get('unit_executions') or []",
    "    ok = any(e.get('ok') and e.get('target_sha256') == sha and 'pytest' in (e.get('command') or '') for e in execs)",
    "    return {'ok': ok, 'reason': 'missing pytest on current sha' if not ok else 'ok'}",
  ].join("\n");
  const defRes = await tools.get("reflect_component").execute("p1", {
    op: "define", kind: "tool", name: "require_checked_sha", role: "preflight", body: preBody, summary: "agent verify gate",
  });
  assert.equal(Boolean(defRes.isError), false, JSON.stringify(defRes));

  // Without running pytest -> agent's own preflight blocks submission.
  await emit("tool_execution_start", { toolCallId: "t1", toolName: "bash", args: { command: "ls -la" } });
  await emit("tool_execution_end", { toolCallId: "t1", toolName: "bash", isError: false, result: {} });
  const b1 = await tools.get("submit_candidate").execute("s1", {});
  assert.equal(Boolean(b1.isError), true);
  assert.match(b1.content[0].text, /missing pytest on current sha/);

  // Running pytest on current sha -> agent's own preflight allows submission.
  await emit("tool_execution_start", { toolCallId: "t2", toolName: "bash", args: { command: "pytest -q" } });
  await emit("tool_execution_end", { toolCallId: "t2", toolName: "bash", isError: false, result: {} });
  const a1 = await tools.get("submit_candidate").execute("s2", {});
  assert.equal(Boolean(a1.isError), false, JSON.stringify(a1));
});

test("Pure Meta: MWLE treats noisy evaluations as neutral (reward 0)", () => {
  const dir = mkdtempSync(join(tmpdir(), "pure-meta-mwle-"));
  const store = new EvolutionPolicyStore(join(dir, "policy.json"), { allowedLayers: ["L1", "L2", "L3", "L4", "L5"], eta: 0.7 });
  const initL1 = store.snapshotForDossier().layer_weights.L1;

  store.recordReviewCompleted({ sequence: 1, boundary: 1, changedLayers: ["L1"], decision: "evolved", window: 1 });
  const sNoisy = store.observeUnit({ sequence: 2, improved: false, noisy: true, comparable: true, valid: true, unitErrors: 0, unitTokens: 100, mutatedLayerInvoked: true, trialReverted: false });
  assert.equal(sNoisy.settled, true);
  assert.equal(sNoisy.reward, 0);
  assert.equal(sNoisy.reason, "inconclusive_noisy_eval");
  assert.equal(store.snapshotForDossier().layer_weights.L1, initL1);

  store.recordReviewCompleted({ sequence: 3, boundary: 2, changedLayers: ["L1"], decision: "evolved", window: 1 });
  const sClean = store.observeUnit({ sequence: 4, improved: false, comparable: true, valid: true, unitErrors: 0, unitTokens: 100, mutatedLayerInvoked: true, trialReverted: false });
  assert.equal(sClean.settled, true);
  assert.equal(sClean.reward, -0.5);
  assert.equal(sClean.reason, "stale_no_improvement");
});

test("Pure Meta v2: renderExperimentStateCard computes raw frontier without fast anchor or plateau advice", () => {
  const dir = mkdtempSync(join(tmpdir(), "pure-meta-card-"));
  const statePath = join(dir, "state.json");
  writeFileSync(statePath, JSON.stringify({
    plateau_active: true,
    no_progress_streak: 4,
    eval_timeout_s: 100,
    solutions: [
      { iter: 1, parent_iter: null, valid: true, score: 10, eval_s: 10, eval_budget_pct: 10, sha8: "11111111" },
      { iter: 2, parent_iter: 1, valid: true, score: 20, eval_s: 50, eval_budget_pct: 50, sha8: "22222222" },
      { iter: 3, parent_iter: 2, valid: false, score: null, eval_s: 5, sha8: "33333333" },
    ],
  }), "utf8");
  const card = renderExperimentStateCard({ stateFilePath: statePath });
  assert.match(card, /frontier: top=it2\(20, 50s, budget=50%, sha=22222222\) \| evals=2v\/1i \| headroom=50s/);
  assert.ok(!card.includes("fast="), "must not emit hardcoded fast_high anchor heuristic");
  assert.match(card, /PLATEAU\(streak=4\)/);
  assert.ok(!card.includes("switch structural route"));
  assert.ok(!card.includes("ctx.plateau_view()"));
});

test("Pure Meta v2: FactLedger.render supports configurable priorityOrder and ControlPlane validates factPriorityOrder", () => {
  const dir = mkdtempSync(join(tmpdir(), "pure-meta-facts-"));
  const ledger = new FactLedger(join(dir, "facts.json"));
  ledger.record({ scope: "run", kind: "refuted", key: "r1", text: "refuted note", step: 1 });
  ledger.record({ scope: "run", kind: "hypothesis", key: "h1", text: "active hypothesis", step: 2 });
  ledger.record({ scope: "run", kind: "confirmed", key: "c1", text: "confirmed note", step: 3 });

  const defaultView = ledger.render({ scope: "run", maxChars: 1000 });
  assert.ok(defaultView.indexOf("[refuted") < defaultView.indexOf("[hypothesis"));

  const reordered = ledger.render({ scope: "run", maxChars: 1000, priorityOrder: ["hypothesis", "confirmed"] });
  assert.ok(reordered.indexOf("[hypothesis") < reordered.indexOf("[confirmed"));
  assert.ok(reordered.indexOf("[confirmed") < reordered.indexOf("[refuted"));

  const cp = new ControlPlane({ controls: { factPriorityOrder: ["hypothesis", "hypothesis", "confirmed", "bogus" as any] } });
  assert.deepEqual(cp.getControls().factPriorityOrder, ["hypothesis", "confirmed"]);
});
