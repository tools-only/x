#!/usr/bin/env node
/**
 * Minimal real-provider check for the Plan B plan stage.
 * Runs one `propose` through integrations/frontier_engineering/runtime.ts on the
 * default workflow, with the method prior seeded or not, and reports what the
 * loop actually did: plan instruction mounted, method skill injected, EXPECTING
 * emitted, components used, tokens and wall time.
 *
 * Usage: node tools/plan_stage_probe.mjs <artifact-dir> <api-base> <model> [--no-seed]
 */
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, existsSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const runtimePath = join(REPO_ROOT, "integrations", "frontier_engineering", "runtime.ts");

const readJsonl = file => {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split(/\r?\n/).filter(line => line.trim()).flatMap(line => {
    try { return [JSON.parse(line)]; } catch { return []; }
  });
};

const args = process.argv.slice(2);
const positional = args.filter(a => !a.startsWith("--"));
const flags = new Set(args.filter(a => a.startsWith("--")));
const [artifactDir, apiBase, model] = positional;
if (!artifactDir || !apiBase || !model) {
  process.stderr.write("usage: node tools/plan_stage_probe.mjs <artifact-dir> <api-base> <model> [--no-seed]\n");
  process.exit(2);
}
const seed = !flags.has("--no-seed");
const trial = Number((args.find(a => a.startsWith("--trial=")) ?? "--trial=1").split("=")[1]);
const root = join(resolve(artifactDir), `${seed ? "arm-seeded" : "arm-baseline"}-t${trial}`);
mkdirSync(root, { recursive: true });

const payload = {
  root,
  op: "propose",
  task: "Make the candidate program satisfy the checker on every sample and keep it within the time budget.",
  code: "",
  history: "",
  feedback: {},
  pass_result: { pass: 1, executed: 1, failures: 0, surprises: 0, completed: false, no_progress: false, facts: ["pass=1"] },
  candidate_ids: [],
  model,
  max_tokens: 4096,
  max_turns: 2,
  remaining_model_calls: 3,
  max_wall_ms: 240000,
  timeout_ms: 240000,
  retries: 0,
  allow_consult: false,
  allow_agent_stop: true,
  use_workflow: true,
  seed_method_skill: seed,
  api_base: apiBase,
};

const started = Date.now();
const child = spawn(process.execPath, ["--experimental-transform-types", runtimePath], {
  cwd: REPO_ROOT,
  env: { ...process.env, COGNITIVE_MODEL_API_KEY: process.env.COGNITIVE_MODEL_API_KEY ?? "magpie" },
});
let stdout = "";
let stderr = "";
child.stdout.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
child.on("close", code => {
  const elapsedMs = Date.now() - started;
  let output;
  try { output = JSON.parse(stdout); } catch { output = { parse_error: stdout.slice(0, 400) }; }
  const trace = readJsonl(join(root, "harness", "model-trace.jsonl"));
  const events = readJsonl(join(root, "harness", "events.jsonl"));
  const requests = trace.filter(row => row.kind === "request");
  const replies = trace.filter(row => row.kind === "response").map(row => JSON.stringify(row));
  const joined = requests.map(row => JSON.stringify(row.messages ?? "")).join("\n");
  const planInstruction = /Plan stage\./.test(joined);
  const methodMounted = /method_loop/.test(joined);
  const expectingInPrompt = /EXPECTING:/.test(joined);
  const expectingLine = replies.map(text => /EXPECTING:[^"\\]{0,160}/.exec(text)?.[0]).filter(Boolean)[0];
  const usageRows = readJsonl(join(root, "harness", "events.jsonl")).filter(e => e.kind === "usage");
  const tokens = usageRows.reduce((acc, row) => ({
    prompt: acc.prompt + Number(row.payload?.usage?.prompt_tokens ?? 0),
    completion: acc.completion + Number(row.payload?.usage?.completion_tokens ?? 0),
  }), { prompt: 0, completion: 0 });
  const report = {
    arm: seed ? "seeded" : "baseline",
    model,
    exitCode: code,
    elapsedMs,
    requestCount: requests.length,
    planInstructionInPrompt: planInstruction,
    methodSkillInPrompt: methodMounted,
    expectingInstructionInPrompt: expectingInPrompt,
    expectingInReply: Boolean(expectingLine),
    expectingLine,
    tokens,
    componentsUsed: output.components_used ?? output.used ?? [],
    publications: events.filter(e => e.kind === "publication").map(e => `${e.payload?.kind}/${e.payload?.name}`),
    boundUses: events.filter(e => e.kind === "bound_use").map(e => `${e.payload?.kind}/${e.payload?.name}`),
    runtimeError: output.runtime_error ?? (code === 0 ? undefined : stderr.slice(0, 400)),
    stderrTail: stderr.trim().split(/\r?\n/).slice(-3).join(" | "),
  };
  writeFileSync(join(resolve(artifactDir), `${report.arm}-t${trial}.json`), JSON.stringify(report, null, 2));
  process.stdout.write(JSON.stringify(report, null, 2) + "\n");
});
child.stdin.end(JSON.stringify(payload));
