#!/usr/bin/env node
// Diagnostic-only prompt comparison. It does not install or execute workflow code.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve, join } from "node:path";
import { extractProbesFromRunDir, runBehavioralProbe } from "./behavioral_probe.mjs";

const [dfeRun, r2Run, outDir, envFile, selectedModel = "glm-5.3-flash", selectedArm, wallMs] = process.argv.slice(2);
if (!dfeRun || !r2Run || !outDir || !envFile) throw Error("Usage: node tools/workflow_v0_probe.mjs <dfe_run> <r2_run> <out_dir> <env_file> [model]");
const credentials = Object.fromEntries(readFileSync(envFile, "utf8").split(/\r?\n/)
  .filter(line => /^(OPENAI_API_BASE|OPENAI_API_KEY)=/.test(line))
  .map(line => { const at = line.indexOf("="); return [line.slice(0, at), line.slice(at + 1).trim().replace(/^["']|["']$/g, "")]; }));
if (!credentials.OPENAI_API_BASE || !credentials.OPENAI_API_KEY) throw Error("Model gateway credentials unavailable");

const workflow = `// Hypothetical workflow v0 for this probe only; it is not executable in the current host.
export async function solveStep(ctx) {
  const draft = await ctx.step({
    prompts: ctx.active("prompt"), memories: ctx.verified("memory"),
    skills: ctx.matched("skill"), tools: ctx.active("tool"),
    effort: ctx.controls.effort,
  });
  for (const checker of ctx.toolsByRole("preflight")) {
    const check = await ctx.runTool(checker.name, { code: draft.code });
    if (!check.ok) return ctx.reviseDraft(draft, check);
  }
  return ctx.submit(draft.code);
}
export async function afterSettle(outcome, ctx) {
  if (!outcome.valid || ctx.diagnostics().stagnation.noProgressStreak >= 2)
    await ctx.evolve({ focus: ["capabilityFriction", "stagnation"],
      allowMutate: ["tool", "memory", "skill", "prompt", "subagent", "workflow"] });
}`;

const root = resolve(outDir);
mkdirSync(root, { recursive: true });
const dfeFixtures = extractProbesFromRunDir(dfeRun);
const r2Fixtures = extractProbesFromRunDir(r2Run);
const cases = [
  ["dfe_invalid", dfeFixtures.find(f => f.name === "evolve_after_invalid")],
  ["dfe_plateau", dfeFixtures.find(f => f.name === "evolve_after_plateau")],
  ["r2_invalid", r2Fixtures.find(f => f.name === "evolve_after_invalid")],
];
const protocol = { model: selectedModel, provider: "configured gateway", environment: "isolated Frontier host replay, no evaluator", order: "paired baseline then workflow v0, historical dfe invalid/plateau and r2 invalid", samples: 1, maxCallsPerArm: 3, maxWallMsPerArm: wallMs ? Number(wallMs) : 30000, maxTokensPerCall: 4096,
  hypothesis: "Seeing a readable default workflow produces a valid, voluntarily authored incremental L5 edit and L4/other-layer selection more often than the current blank L5 review.",
  criterion: "Inspect actual replies and gate receipts: a JSON change or proposed patch plus a concrete later use path. Textual intent alone does not establish executable adoption; no task or net-benefit inference.",
  limitations: "Treatment adds a hypothetical workflow to task text; the current host has no workflow executor or workflow carrier. Fixed order, one sample, and no matched task continuation." };
writeFileSync(join(root, "protocol.json"), JSON.stringify(protocol, null, 2));
outer: for (const [name, fixture] of cases) {
  if (selectedArm && !selectedArm.startsWith(`${name}-`)) continue;
  if (!fixture) { writeFileSync(join(root, `${name}-missing.json`), JSON.stringify({ missing: true })); continue; }
  for (const arm of ["baseline", "workflow_v0"]) {
    if (selectedArm && selectedArm !== `${name}-${arm}`) continue;
    const probe = { ...fixture, name: `${name}-${arm}`, task: fixture.task + (arm === "workflow_v0"
      ? `\n\nDiagnostic counterfactual: here is the transparent default workflow that would govern this solver. The host currently only accepts loop-policy-ts-v1 for L5, so do not claim a workflow edit is already executable. If it helps, show a localized edit in diagnosis and publish any currently executable components through the normal changes array.\n${workflow}` : "") };
    const result = await runBehavioralProbe(probe, { apiBase: credentials.OPENAI_API_BASE, apiKey: credentials.OPENAI_API_KEY,
      model: protocol.model, maxWallMs: protocol.maxWallMsPerArm, maxModelCalls: protocol.maxCallsPerArm,
      maxTokens: protocol.maxTokensPerCall, artifactDir: join(root, `${name}-${arm}`) });
    writeFileSync(join(root, `${name}-${arm}.json`), JSON.stringify(result, null, 2));
    process.stdout.write(JSON.stringify({ name: result.name, protocol: result.protocol, adoption: result.adoption }) + "\n");
    if (!result.protocol.ok && /model HTTP 429:/.test(result.protocol.error ?? "")) {
      writeFileSync(join(root, "stopped.json"), JSON.stringify({ reason: "provider_rate_limit", after: result.name }, null, 2));
      break outer;
    }
  }
}
