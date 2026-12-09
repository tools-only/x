#!/usr/bin/env node
/**
 * 30-second behavioral micro-eval for cognitive-harness.
 * Extracts real decision-point fixtures (invalid, plateau, active components, latest)
 * from historical run directories and replays them single-step against a live model
 * or local mock responses to measure L1-L5 conversion, protocol health, and hardening.
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));

function readJsonSafe(filePath) {
  if (!existsSync(filePath)) return undefined;
  try {
    return JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    return undefined;
  }
}

function readJsonlSafe(filePath) {
  if (!existsSync(filePath)) return [];
  const rows = [];
  for (const line of readFileSync(filePath, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      rows.push(JSON.parse(trimmed));
    } catch {
      // Ignore partial trailing line.
    }
  }
  return rows;
}

function resolveRunRoot(inputDir) {
  const abs = resolve(inputDir);
  if (existsSync(join(abs, "history.jsonl")) || existsSync(join(abs, "harness"))) return abs;
  const nested = join(abs, "01-full");
  if (existsSync(join(nested, "history.jsonl")) || existsSync(join(nested, "harness"))) return nested;
  return abs;
}

function readActiveComponents(runRoot) {
  const compRoot = join(runRoot, "harness", "components");
  const list = [];
  const heads = readJsonSafe(join(compRoot, "HEAD.json"));
  if (!heads || typeof heads !== "object") return list;
  for (const [key, version] of Object.entries(heads)) {
    const slash = key.indexOf("/");
    if (slash <= 0) continue;
    const kind = key.slice(0, slash);
    const name = key.slice(slash + 1);
    const item = readJsonSafe(join(compRoot, kind, name, `v${version}.json`));
    if (!item || item.retired || item.status === "dormant" || item.status === "quarantined") continue;
    list.push({
      kind: item.kind ?? kind,
      name: item.name ?? name,
      body: item.body ?? "",
      summary: item.summary ?? "",
      layer: item.layer,
      role: item._host?.auto_scope?.role,
      status: item.status ?? "active",
    });
  }
  return list;
}

function extractTaskText(runtimeState, modelTrace) {
  const settleTask = runtimeState?.settlement?.result?.facts;
  const fromMessages = (msgs) => {
    const userMsg = Array.isArray(msgs) ? msgs.find(m => m?.role === "user" && typeof m?.content === "string") : undefined;
    if (!userMsg) return "";
    const text = userMsg.content;
    if (!text.startsWith("Task:\n")) return "";
    const rest = text.slice("Task:\n".length);
    const stopMarkers = [
      "\n\nCurrent edit base",
      "\n\nLatest authoritative evaluator feedback:",
    ];
    let end = rest.length;
    for (const marker of stopMarkers) {
      const idx = rest.indexOf(marker);
      if (idx >= 0 && idx < end) end = idx;
    }
    return rest.slice(0, end).trim();
  };
  for (const row of modelTrace) {
    if (row.kind !== "request") continue;
    const extracted = fromMessages(row.messages);
    if (extracted) return extracted;
  }
  if (Array.isArray(settleTask)) return settleTask.join("; ");
  return "";
}

function buildHistorySummary(rows) {
  return rows.slice(-8).map(row => {
    const cand = row.candidate ? String(row.candidate).split("/").pop() : `iter_${row.iteration}`;
    const valid = row.valid === true ? "valid" : "invalid";
    const score = typeof row.score === "number" ? row.score.toFixed(4) : "n/a";
    const diag = row.validation_diagnostic ? `; diag=${String(row.validation_diagnostic).slice(0, 120)}` : "";
    return `iter ${row.iteration} (${cand}): ${valid}, score=${score}${diag}`;
  }).join("\n");
}

function makeFeedbackAndPassResult(row, passNumber, noProgressStreak) {
  const valid = row.valid === true;
  const improved = row.improved === true;
  const score = typeof row.score === "number" ? row.score : 0;
  return {
    feedback: {
      iteration: row.iteration,
      candidate: row.candidate ? String(row.candidate).split("/").pop() : `candidate_${String(row.iteration).padStart(3, "0")}`,
      valid,
      score,
      best_score: row.best_score ?? score,
      improved,
      metrics: row.metrics ?? {},
      validation_diagnostic: row.validation_diagnostic ?? "",
    },
    pass_result: {
      pass: passNumber,
      max_iterations: 10,
      executed: 1,
      new_states: improved ? 1 : 0,
      failures: valid ? 0 : 1,
      surprises: 0,
      completed: false,
      no_progress: !improved,
      facts: [
        `candidate=${String(row.candidate ?? "unknown").split("/").pop()}`,
        `valid=${String(valid)}`,
        `score=${String(score)}`,
        `no_progress_streak=${noProgressStreak}`,
      ],
    },
  };
}

function loadCandidateCode(runRoot, row) {
  if (!row?.candidate) return "";
  const candPath = String(row.candidate);
  if (existsSync(candPath)) return readFileSync(candPath, "utf8");
  const baseName = candPath.split("/").pop();
  const fallback = join(runRoot, "candidates", baseName ?? "");
  return existsSync(fallback) ? readFileSync(fallback, "utf8") : "";
}

export function extractProbesFromRunDir(inputDir) {
  const runRoot = resolveRunRoot(inputDir);
  const historyRows = readJsonlSafe(join(runRoot, "history.jsonl")).filter(row => typeof row.iteration === "number");
  const modelTrace = readJsonlSafe(join(runRoot, "harness", "model-trace.jsonl"));
  const runtimeState = readJsonSafe(join(runRoot, "harness", "runtime-state.json"));
  const components = readActiveComponents(runRoot);
  const task = extractTaskText(runtimeState, modelTrace) || "Optimize candidate correctness and performance.";

  const fixtures = [];
  const usedNames = new Set();
  const pushFixture = (name, op, idx) => {
    if (usedNames.has(name) || idx < 0 || idx >= historyRows.length) return;
    usedNames.add(name);
    const row = historyRows[idx];
    const prior = historyRows.slice(0, idx + 1);
    let streak = 0;
    for (let j = idx; j >= 0; j--) {
      if (historyRows[j].improved === true) break;
      streak++;
    }
    const { feedback, pass_result } = makeFeedbackAndPassResult(row, idx + 1, streak);
    const baselineOrBest = prior.slice().reverse().find(r => r.valid === true) ?? row;
    const code = loadCandidateCode(runRoot, op === "propose" ? baselineOrBest : row);
    const candidateIds = prior
      .map(r => r.candidate ? String(r.candidate).split("/").pop() : `iter_${r.iteration}`)
      .filter(Boolean);
    fixtures.push({
      name,
      sourceRunDir: runRoot,
      op,
      iteration: row.iteration,
      task,
      code,
      history: buildHistorySummary(prior),
      feedback,
      pass_result,
      candidate_ids: candidateIds,
      components,
    });
  };

  // 1. First invalid candidate -> evolve decision point (should harden L1 preflight vs prose)
  const firstInvalidIdx = historyRows.findIndex((row, i) => i > 0 && row.valid === false);
  if (firstInvalidIdx >= 0) pushFixture("evolve_after_invalid", "evolve", firstInvalidIdx);

  // 2. First plateau (2+ consecutive non-improving valid/evaluated iterations) -> evolve decision point (L4/L5)
  let nonImprovingRun = 0;
  let plateauIdx = -1;
  for (let i = 1; i < historyRows.length; i++) {
    if (historyRows[i].valid === true && historyRows[i].improved !== true) nonImprovingRun++;
    else if (historyRows[i].improved === true) nonImprovingRun = 0;
    if (nonImprovingRun >= 2) {
      plateauIdx = i;
      break;
    }
  }
  if (plateauIdx >= 0) pushFixture("evolve_after_plateau", "evolve", plateauIdx);

  // 3. Propose step with latest state + active components
  if (historyRows.length > 0) {
    pushFixture("propose_with_components", "propose", historyRows.length - 1);
    if (!usedNames.has("evolve_after_invalid") && !usedNames.has("evolve_after_plateau")) {
      pushFixture("evolve_latest", "evolve", historyRows.length - 1);
    } else if (historyRows.length > 1) {
      pushFixture("evolve_latest", "evolve", historyRows.length - 1);
    }
  }

  return fixtures;
}

function loadEnvCredentials(envFile) {
  if (!envFile || !existsSync(envFile)) return {};
  const result = {};
  for (const line of readFileSync(envFile, "utf8").replace(/^\uFEFF/, "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#") || !trimmed.includes("=")) continue;
    const eq = trimmed.indexOf("=");
    const key = trimmed.slice(0, eq).trim();
    if (key === "OPENAI_API_BASE" || key === "OPENAI_API_KEY") {
      result[key] = trimmed.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
    }
  }
  return result;
}

function seedFixtureComponents(probeRoot, components) {
  if (!Array.isArray(components) || components.length === 0) return;
  const seeder = `
import { readFileSync } from "node:fs";
import { LayeredComponents } from ${JSON.stringify(join(REPO_ROOT, "packages", "cognitive-harness", "src", "index.ts"))};
const input = JSON.parse(readFileSync(0, "utf8"));
const store = new LayeredComponents(input.compRoot);
for (const c of input.components) {
  store.reflect("add", c.kind, c.name, c.body, c.summary || "", undefined, undefined, {
    ...(c.layer ? { layer: c.layer } : {}),
    ...(c.role ? { host: { auto_scope: { role: c.role } } } : {}),
    status: c.status || "active",
  });
}
`;
  const run = spawnSync(
    process.execPath,
    ["--experimental-transform-types", "--input-type=module", "-e", seeder],
    {
      cwd: REPO_ROOT,
      input: JSON.stringify({ compRoot: join(probeRoot, "harness", "components"), components }),
      encoding: "utf8",
    },
  );
  if (run.status !== 0) {
    throw new Error(`failed to seed probe components: ${run.stderr || run.stdout}`);
  }
}

function invokeFrontierRuntime(payload, childEnv) {
  return new Promise((done, fail) => {
    const runtimePath = join(REPO_ROOT, "integrations", "frontier_engineering", "runtime.ts");
    const child = spawn(process.execPath, ["--experimental-transform-types", runtimePath], {
      cwd: REPO_ROOT,
      env: childEnv,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
    child.on("error", fail);
    child.on("close", code => {
      if (code !== 0) {
        fail(new Error(stderr || stdout || `runtime exited ${code}`));
        return;
      }
      try {
        done(JSON.parse(stdout));
      } catch (err) {
        fail(new Error(`invalid runtime JSON: ${stdout.slice(0, 300)} (${err.message})`));
      }
    });
    child.stdin.end(JSON.stringify(payload));
  });
}

export async function runBehavioralProbe(fixture, options = {}) {
  const probeRoot = options.artifactDir
    ? (mkdirSync(options.artifactDir, { recursive: true }), mkdtempSync(join(options.artifactDir, "probe-")))
    : mkdtempSync(join(tmpdir(), "behavioral-probe-"));
  let server;
  const started = Date.now();
  try {
    seedFixtureComponents(probeRoot, fixture.components ?? []);

    let apiBase = options.apiBase;
    const childEnv = { ...process.env };
    if (options.apiKey) childEnv.COGNITIVE_MODEL_API_KEY = options.apiKey;

    if (Array.isArray(options.mockResponses)) {
      let idx = 0;
      server = createServer((req, res) => {
        let _body = "";
        req.setEncoding("utf8").on("data", chunk => { _body += chunk; });
        req.on("end", () => {
          const content = options.mockResponses[Math.min(idx, options.mockResponses.length - 1)];
          idx++;
          res.setHeader("Content-Type", "application/json");
          res.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content } }] }));
        });
      });
      await new Promise(done => server.listen(0, "127.0.0.1", done));
      const addr = server.address();
      apiBase = `http://127.0.0.1:${addr.port}`;
    }
    if (!apiBase) throw new Error("runBehavioralProbe requires options.apiBase or options.mockResponses");

    const payload = {
      root: probeRoot,
      op: fixture.op ?? "evolve",
      task: fixture.task ?? "Optimize candidate.",
      code: fixture.code ?? "",
      history: fixture.history ?? "",
      feedback: fixture.feedback ?? {},
      pass_result: fixture.pass_result,
      candidate_ids: fixture.candidate_ids ?? [],
      model: options.model ?? "glm-5.3-flash",
      max_tokens: options.maxTokens ?? 8192,
      max_turns: options.maxTurns ?? 4,
      remaining_model_calls: options.maxModelCalls ?? 8,
      max_wall_ms: options.maxWallMs ?? 120_000,
      timeout_ms: options.maxWallMs ?? 120_000,
      retries: 0,
      allow_consult: true,
      allow_agent_stop: true,
      reasoning_projection: true,
      prime_p1: true,
      prime_p2: true,
      prime_p3: true,
      prime_p4: true,
      api_base: apiBase,
    };

    const output = await invokeFrontierRuntime(payload, childEnv);
    const events = readJsonlSafe(join(probeRoot, "harness", "events.jsonl"));
    const trace = readJsonlSafe(join(probeRoot, "harness", "model-trace.jsonl"));
    const runtimeState = readJsonSafe(join(probeRoot, "harness", "runtime-state.json"));
    const activeAfter = readActiveComponents(probeRoot);

    const actionsByOp = {};
    let unsupportedOps = 0;
    for (const r of output.receipts ?? []) {
      const op = String(r?.action?.op ?? "unknown");
      actionsByOp[op] = (actionsByOp[op] ?? 0) + 1;
      if (r?.receipt?.error === "unsupported action") unsupportedOps++;
    }

    const applied = Array.isArray(output.applied) ? output.applied : [];
    const appliedByKind = {};
    const appliedByLayer = { L1: 0, L2: 0, L3: 0, L4: 0, L5: 0 };
    const defaultLayer = { tool: "L1", memory: "L2", prompt: "L3", skill: "L3", subagent: "L4", orchestration: "L5" };
    for (const item of applied) {
      appliedByKind[item.kind] = (appliedByKind[item.kind] ?? 0) + 1;
      const found = activeAfter.find(a => a.kind === item.kind && a.name === item.name);
      const layer = found?.layer && Object.hasOwn(appliedByLayer, found.layer)
        ? found.layer
        : defaultLayer[item.kind] ?? "L2";
      appliedByLayer[layer]++;
    }

    let http400 = 0;
    for (const row of trace) {
      if (row.kind === "response" && row.status === 400) http400++;
    }
    const boundUses = events.filter(e => e.kind === "bound_use" && e.payload?.ok !== false).length;
    const executableCount = activeAfter.filter(a => a.kind === "tool" || a.kind === "orchestration").length;
    const proseCount = Math.max(0, activeAfter.length - executableCount);

    return {
      name: fixture.name ?? "inline_probe",
      artifactDir: options.artifactDir ? probeRoot : undefined,
      op: fixture.op ?? "evolve",
      protocol: {
        ok: true,
        http400,
        unsupportedOps,
        modelCalls: output.model_calls ?? 0,
        elapsedMs: Date.now() - started,
      },
      adoption: {
        changesCount: applied.length,
        applied,
        appliedByKind,
        appliedByLayer,
        intentCaptured: Boolean(runtimeState?.lastEvolutionHandoff?.diagnosis),
        diagnosticFocus: runtimeState?.lastEvolutionHandoff?.diagnosticFocus ?? [],
        actionsByOp,
        boundUses,
      },
      hardening: {
        activeTotal: activeAfter.length,
        executableCount,
        proseCount,
      },
      rawOutputSummary: {
        applied,
        used: output.used ?? [],
        decision: output.decision,
        hasCode: typeof output.code === "string" && output.code.length > 0,
      },
    };
  } catch (error) {
    return {
      name: fixture.name ?? "inline_probe",
      artifactDir: options.artifactDir ? probeRoot : undefined,
      op: fixture.op ?? "evolve",
      protocol: {
        ok: false,
        error: String(error?.message ?? error),
        elapsedMs: Date.now() - started,
      },
      adoption: { changesCount: 0, appliedByKind: {}, appliedByLayer: {}, actionsByOp: {}, boundUses: 0 },
      hardening: { activeTotal: 0, executableCount: 0, proseCount: 0 },
    };
  } finally {
    server?.close();
    if (!options.artifactDir) rmSync(probeRoot, { recursive: true, force: true });
  }
}

function parseCliArgs(argv) {
  const flags = {};
  const positionals = [];
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === "--json") flags.json = true;
    else if (token.startsWith("--") && i + 1 < argv.length) flags[token.slice(2)] = argv[++i];
    else positionals.push(token);
  }
  return { command: positionals[0], target: positionals[1], flags };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { command, target, flags } = parseCliArgs(process.argv.slice(2));
  if (command === "extract" && target) {
    const outDir = resolve(flags.out ?? "./probe-fixtures");
    mkdirSync(outDir, { recursive: true });
    const fixtures = extractProbesFromRunDir(target);
    for (const fixture of fixtures) {
      writeFileSync(join(outDir, `${fixture.name}.json`), JSON.stringify(fixture, null, 2), "utf8");
    }
    const report = {
      source: resolveRunRoot(target),
      outDir,
      extracted: fixtures.map(f => ({ name: f.name, op: f.op, iteration: f.iteration, components: f.components.length })),
    };
    process.stdout.write(JSON.stringify(report, null, 2) + "\n");
  } else if (command === "run" && target) {
    const absTarget = resolve(target);
    const fixtureFiles = existsSync(absTarget) && !absTarget.endsWith(".json")
      ? readdirSync(absTarget).filter(f => f.endsWith(".json")).sort().map(f => join(absTarget, f))
      : [absTarget];
    const envCreds = loadEnvCredentials(flags["env-file"] ?? "/mnt/d/autoresearch_pi_project/.env");
    const apiBase = envCreds.OPENAI_API_BASE ?? process.env.OPENAI_API_BASE;
    const apiKey = envCreds.OPENAI_API_KEY ?? process.env.OPENAI_API_KEY;
    const trials = Math.max(1, Number(flags.trials ?? 1));
    const results = [];
    for (const file of fixtureFiles) {
      const fixture = JSON.parse(readFileSync(file, "utf8"));
      for (let t = 0; t < trials; t++) {
        results.push(await runBehavioralProbe(fixture, {
          model: flags.model ?? "glm-5.3-flash",
          apiBase,
          apiKey,
          artifactDir: flags["artifact-dir"],
          maxWallMs: flags["max-wall-ms"] ? Number(flags["max-wall-ms"]) : undefined,
          maxModelCalls: flags["max-model-calls"] ? Number(flags["max-model-calls"]) : undefined,
          maxTokens: flags["max-tokens"] ? Number(flags["max-tokens"]) : undefined,
        }));
      }
    }
    if (flags.json) {
      process.stdout.write(JSON.stringify(results, null, 2) + "\n");
    } else {
      for (const r of results) {
        process.stdout.write(
          `[${r.name} | op=${r.op}] ok=${r.protocol.ok} calls=${r.protocol.modelCalls ?? 0} http400=${r.protocol.http400 ?? 0} `
          + `changes=${r.adoption.changesCount} layers=${JSON.stringify(r.adoption.appliedByLayer)} `
          + `intent=${r.adoption.intentCaptured} focus=${JSON.stringify(r.adoption.diagnosticFocus)} `
          + `actions=${JSON.stringify(r.adoption.actionsByOp)} elapsed=${r.protocol.elapsedMs}ms\n`,
        );
      }
    }
  } else {
    process.stderr.write(
      "Usage:\n"
      + "  node tools/behavioral_probe.mjs extract <run_dir> --out <fixtures_dir>\n"
      + "  node tools/behavioral_probe.mjs run <fixture_or_dir> [--model <m>] [--env-file <path>] [--trials <n>] [--json]\n",
    );
    process.exitCode = 1;
  }
}
