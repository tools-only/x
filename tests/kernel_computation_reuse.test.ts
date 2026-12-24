import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  ControlPlane,
  ManagedJobManager,
  executionIdentityOf,
  formatBackgroundJobsBlock,
  installPiHost,
  readReuseEntry,
  reuseKeyOf,
  reuseResultRef,
  writeReuseEntry,
  type PiHostOptions,
} from "../packages/cognitive-harness/src/index.ts";

function makeHost(overrides: Partial<PiHostOptions> & { root: string; workspaceRoot?: string }) {
  const tools = new Map<string, any>();
  const hooks = new Map<string, any>();
  const commands = new Map<string, any>();
  const pi: any = {
    registerTool: (tool: any) => tools.set(tool.name, tool),
    on: (name: string, fn: any) => hooks.set(name, fn),
    registerCommand: (name: string, command: any) => commands.set(name, command),
  };
  const { root, workspaceRoot, ...rest } = overrides;
  installPiHost(pi, {
    root,
    adapter: {
      domainId: "reuse_test",
      describe: () => ({ taskPrompt: "", nativeTools: [{ name: "submit_candidate" }], unitName: "unit", budgets: {} }),
      onInput: (raw: any) => [{ unitId: 1, actor: "system", kind: "input", payload: { goalSummary: "task", ...raw } }],
      onReceipt: (raw: any) => [{ unitId: 1, actor: "system", kind: "receipt", payload: round(raw) }],
      closeUnit: (raw: any) => ({ unitId: 1, valid: (raw.receipt ?? raw).status === "executed", done: false,
        failures: 0, provenance: "evaluator", summary: "settled" }),
    },
    reviewPrompt: "ADAPT review",
    prime: [true, true, true, false],
    evolutionEnabled: false,
    submission: { name: "submit_candidate", detailsKey: "candidate" },
    queryMarker: "## Current task query",
    ...(workspaceRoot ? { workspacePolicy: { workspaceRoot } } : {}),
    ...rest,
  });
  return { tools, hooks, commands };
}

function round(raw: any) {
  const value = raw.receipt ?? raw;
  return { ...value, valid: value.valid ?? value.status === "executed" };
}

function writeInput(root: string, sequence: number, task: Record<string, unknown> = { prompt: "optimize" }) {
  appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence, type: "input", task }) + "\n");
}

function writeReceipt(root: string, sequence: number, receipt: Record<string, unknown>) {
  appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence, type: "receipt", receipt }) + "\n");
}

function processEvents(root: string): any[] {
  return readFileSync(join(root, "process-evidence.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
}

test("P2: execution identity and reuse key separate artifact bytes from reuse dimensions", () => {
  assert.equal(executionIdentityOf({ artifactHash: "sha-bytes", equivalenceKey: "eq-program" }), "eq-program");
  assert.equal(executionIdentityOf({ artifactHash: "sha-bytes" }), "sha-bytes");
  assert.equal(executionIdentityOf({}), undefined);

  const base = {
    executionIdentity: "eq-program",
    inputVersion: "v1",
    params: { b: 2, a: 1 },
    seed: 7,
    envVersion: "env-1",
    evaluatorVersion: "eval-1",
    scope: "public-set@v1",
  };
  const key = reuseKeyOf(base);
  assert.equal(reuseKeyOf({ ...base, params: { a: 1, b: 2 } }), key, "parameter key order must not change the reuse key");
  for (const change of [
    { seed: 8 },
    { params: { a: 1, b: 3 } },
    { scope: "private-set@v1" },
    { inputVersion: "v2" },
    { envVersion: "env-2" },
    { evaluatorVersion: "eval-2" },
  ]) {
    assert.notEqual(reuseKeyOf({ ...base, ...change }), key, `changing ${Object.keys(change)[0]} must miss`);
  }

  const cacheDir = mkdtempSync(join(tmpdir(), "reuse-store-"));
  const stored = writeReuseEntry(cacheDir, {
    reuseKey: key,
    executionIdentity: "eq-program",
    artifactHash: "sha-a",
    value: { answer: 42 },
    meta: { action_id: "action-1" },
    inputVersion: base.inputVersion,
    params: base.params,
    seed: base.seed,
    envVersion: base.envVersion,
    evaluatorVersion: base.evaluatorVersion,
    scope: base.scope,
  });
  assert.equal(stored.result_ref, reuseResultRef(key));
  const hit = readReuseEntry(cacheDir, key);
  assert.equal(hit.hit, true);
  assert.deepEqual(hit.value, { answer: 42 });
  assert.equal(hit.entry?.artifact_hash, "sha-a");
  assert.equal(readReuseEntry(cacheDir, reuseKeyOf({ ...base, seed: 9 })).hit, false);
  assert.equal(readReuseEntry(cacheDir, "../escape").hit, false);
});

test("P2: duplicate labels distinguish duplicate:byte hard guard from duplicate:semantic fact", () => {
  const cp = new ControlPlane({ controls: { phase: "VERIFY" } });
  const byteDup = cp.beforeToolCall({
    name: "submit", isSubmission: true, artifactSha256: "sha-1",
    executionIdentity: "eq-1", evaluatedArtifactHashes: { "sha-1": "candidate_0" },
    evaluatedExecutionIdentities: { "eq-1": "candidate_0" },
  });
  assert.equal(byteDup.action, "block");
  assert.equal(byteDup.duplicateKind, "duplicate:byte");
  assert.equal(byteDup.duplicateOf, "candidate_0");

  const semanticDup = cp.beforeToolCall({
    name: "submit", isSubmission: true, artifactSha256: "sha-2",
    executionIdentity: "eq-1", evaluatedArtifactHashes: { "sha-1": "candidate_0" },
    evaluatedExecutionIdentities: { "eq-1": "candidate_0" },
  });
  assert.equal(semanticDup.action, "allow", "semantic duplicate is a fact, not a hard block");
  assert.equal(semanticDup.duplicateKind, "duplicate:semantic");
  assert.equal(semanticDup.duplicateOf, "candidate_0");
});

test("P2: adapter evaluator reuse keys distinguish byte audit hash from execution identity", async () => {
  const root = mkdtempSync(join(tmpdir(), "codeact-p2-adapter-"));
  const workspaceRoot = join(root, "workspace");
  mkdirSync(workspaceRoot, { recursive: true });
  const host = makeHost({
    root, workspaceRoot,
    submission: {
      name: "submit_candidate", detailsKey: "candidate",
      prepareSubmission: async (args: any) => ({
        ok: true,
        action: { answer: args.answer ?? "a" },
        artifactSha256: String(args.sha),
        equivalenceKey: typeof args.eq === "string" ? args.eq : undefined,
        params: args.params,
        seed: args.seed,
        scope: args.scope,
      }),
    },
    workspacePolicy: { workspaceRoot, enableWorkTool: false, enablePythonTool: false },
  });
  const submit = async (sequence: number, args: Record<string, unknown>) => {
    writeInput(root, sequence);
    await host.commands.get("_cognitive_sync").handler(String(sequence));
    const res = await host.tools.get("submit_candidate").execute(`s${sequence}`, args);
    return res;
  };
  const base = { eq: "eq-program", params: { k: 1 }, seed: 7, scope: "set-a" };

  const first = await submit(1, { ...base, sha: "sha-1", answer: "a" });
  assert.equal(Boolean(first.isError), false, JSON.stringify(first));
  assert.equal(first.details.reuse_hit, false);
  assert.equal(first.details.execution_identity, "eq-program");
  assert.equal(first.details.artifact_hash, "sha-1");
  const firstKey = first.details.reuse_key;
  writeReceipt(root, 2, { action_id: first.details.action_id, status: "executed", valid: true, score: 1.25,
    improved: true, episode_complete: true, run_complete: false });
  await host.commands.get("_cognitive_sync").handler("2");
  const stored = readReuseEntry(resolveCache(workspaceRoot), firstKey);
  assert.equal(stored.hit, true);
  assert.equal(stored.entry?.artifact_hash, "sha-1");
  assert.equal((stored.value as any).score, 1.25);

  // Same execution identity + params/seed/scope, different byte hash: reuse hit, semantic duplicate fact, no block.
  const second = await submit(3, { ...base, sha: "sha-2", answer: "b" });
  assert.equal(Boolean(second.isError), false, JSON.stringify(second));
  assert.equal(second.details.reuse_hit, true);
  assert.equal(second.details.reuse_key, firstKey);
  assert.equal(second.details.artifact_hash, "sha-2");
  assert.equal(second.details.duplicate_kind, "duplicate:semantic");
  assert.equal(second.details.duplicate_of, "action-1");
  assert.equal(second.details.result_ref, reuseResultRef(firstKey));
  writeReceipt(root, 4, { action_id: second.details.action_id, status: "executed", valid: true, score: 1.3,
    improved: true, episode_complete: true, run_complete: false });
  await host.commands.get("_cognitive_sync").handler("4");

  // Changed seed misses even with the same execution identity.
  const third = await submit(5, { ...base, seed: 8, sha: "sha-3", answer: "c" });
  assert.equal(Boolean(third.isError), false, JSON.stringify(third));
  assert.equal(third.details.reuse_hit, false);
  assert.notEqual(third.details.reuse_key, firstKey);
  assert.equal(third.details.execution_identity, "eq-program");
  assert.equal(third.details.duplicate_kind, "duplicate:semantic");

  const proc = processEvents(root);
  assert.ok(proc.some(e => e.type === "computation_reuse" && e.boundary === "adapter_evaluator"
    && e.reuse_hit === true && e.reuse_key === firstKey && e.execution_identity === "eq-program"
    && e.artifact_hash === "sha-2" && e.duplicate_kind === "duplicate:semantic"));
  assert.ok(proc.some(e => e.type === "duplicate_submission_semantic" && e.duplicate_kind === "duplicate:semantic"
    && e.execution_identity === "eq-program"));
  assert.ok(proc.some(e => e.type === "computation_reuse" && e.reuse_hit === false && e.execution_identity === "eq-program"
    && e.artifact_hash === "sha-3"));
});

function resolveCache(workspaceRoot: string): string {
  return join(workspaceRoot, ".harness_cache");
}

test("P2: byte duplicates still hard-block; adapter semantic identities are facts only", async () => {
  const root = mkdtempSync(join(tmpdir(), "codeact-p2-byte-"));
  const workspaceRoot = join(root, "workspace");
  mkdirSync(workspaceRoot, { recursive: true });
  let sha = "dup-sha";
  let eq = "";
  const host = makeHost({
    root, workspaceRoot,
    submission: {
      name: "submit_candidate", detailsKey: "candidate",
      prepareSubmission: async (args: any) => ({
        ok: true, action: { answer: args.answer ?? "a" }, artifactSha256: sha,
        ...(eq ? { equivalenceKey: eq } : {}),
      }),
      getEvaluatedHashes: () => ({ evaluated: { "dup-sha": "candidate_000" }, evaluatedIdentities: { "eq-prior": "candidate_000" } }),
    },
    workspacePolicy: { workspaceRoot, enableWorkTool: false, enablePythonTool: false },
  });
  writeInput(root, 1);
  await host.commands.get("_cognitive_sync").handler("1");
  const blocked = await host.tools.get("submit_candidate").execute("byte-1", { answer: "x" });
  assert.equal(Boolean(blocked.isError), true);
  assert.match(blocked.content[0].text, /duplicate:byte/);
  let proc = processEvents(root);
  assert.ok(proc.some(e => e.type === "duplicate_submission_blocked" && e.duplicate_kind === "duplicate:byte"
    && e.duplicate_of === "candidate_000"));

  sha = "new-sha";
  eq = "eq-prior";
  const semantic = await host.tools.get("submit_candidate").execute("sem-1", { answer: "y" });
  assert.equal(Boolean(semantic.isError), false, JSON.stringify(semantic));
  assert.equal(semantic.details.duplicate_kind, "duplicate:semantic");
  assert.equal(semantic.details.duplicate_of, "candidate_000");
  proc = processEvents(root);
  assert.ok(proc.some(e => e.type === "duplicate_submission_semantic" && e.duplicate_kind === "duplicate:semantic"
    && e.duplicate_of === "candidate_000"));
});

test("P2: pure published tool components reuse results by execution identity, not byte hash", async () => {
  const root = mkdtempSync(join(tmpdir(), "codeact-p2-pure-"));
  const workspaceRoot = join(root, "workspace");
  mkdirSync(workspaceRoot, { recursive: true });
  const host = makeHost({
    root, workspaceRoot,
    workspacePolicy: { workspaceRoot, enableWorkTool: false, enablePythonTool: false },
  });
  writeInput(root, 1);
  await host.commands.get("_cognitive_sync").handler("1");
  const toolBody = [
    "def pure_calc(args):",
    "    with open('pure_calls.txt', 'a', encoding='utf-8') as fh:",
    "        fh.write('call\\n')",
    "    return {'value': int(args.get('x', 0)) * 2}",
  ].join("\n");
  const publish = async (body: string, reuse: Record<string, unknown>) => {
    const res = await host.tools.get("reflect_component").execute("pub", {
      op: "define", kind: "tool", name: "pure_calc", body, summary: "pure calc",
      pure: true, equivalence_key: "calc-eq", reuse,
    });
    assert.equal(Boolean(res.isError), false, JSON.stringify(res));
  };
  const calls = () => existsSync(join(workspaceRoot, "pure_calls.txt"))
    ? readFileSync(join(workspaceRoot, "pure_calls.txt"), "utf8").trim().split("\n").filter(Boolean).length : 0;
  const call = async (id: string, x: number) => {
    const res = await host.tools.get("pure_calc").execute(id, { args: { x } });
    assert.equal(Boolean(res.isError), false, JSON.stringify(res));
    return { value: JSON.parse(res.content[0].text), details: res.details };
  };
  const reuseMeta = { input_version: "v1", env_version: "env1", evaluator_version: "eval1", scope: "set-a" };

  await publish(toolBody, reuseMeta);
  const miss1 = await call("c1", 2);
  assert.deepEqual(miss1.value, { value: 4 });
  assert.equal(miss1.details.reuse_hit, false);
  assert.equal(calls(), 1);
  const hit1 = await call("c2", 2);
  assert.deepEqual(hit1.value, { value: 4 });
  assert.equal(hit1.details.reuse_hit, true);
  assert.equal(calls(), 1, "a reuse hit must not re-execute the component");
  assert.equal(hit1.details.result_ref, reuseResultRef(hit1.details.reuse_key));
  const missParams = await call("c3", 3);
  assert.deepEqual(missParams.value, { value: 6 });
  assert.equal(missParams.details.reuse_hit, false);
  assert.equal(calls(), 2);

  // New component bytes (different artifact hash) with the same execution identity reuse the old result.
  await publish(`${toolBody}\n# second byte version with identical declared identity`, reuseMeta);
  const hitDifferentBytes = await call("c4", 2);
  assert.deepEqual(hitDifferentBytes.value, { value: 4 });
  assert.equal(hitDifferentBytes.details.reuse_hit, true);
  assert.equal(calls(), 2, "same execution identity with different bytes reuses the stored result");

  // Changing the declared scope misses.
  await publish(toolBody, { ...reuseMeta, scope: "set-b" });
  const missScope = await call("c5", 2);
  assert.deepEqual(missScope.value, { value: 4 });
  assert.equal(missScope.details.reuse_hit, false);
  assert.equal(calls(), 3);

  const proc = processEvents(root);
  const reuseEvents = proc.filter(e => e.type === "computation_reuse" && e.boundary === "pure_component");
  assert.ok(reuseEvents.some(e => e.reuse_hit === false && e.execution_identity === "calc-eq"));
  assert.ok(reuseEvents.some(e => e.reuse_hit === true && e.execution_identity === "calc-eq"));
  const hits = reuseEvents.filter(e => e.reuse_hit === true);
  assert.ok(new Set(hits.map(e => e.artifact_hash)).size >= 2, "reuse hit can occur across different component byte hashes");
});

test("P2: job manager persists result_ref and optional checkpoint_ref/resumed_from lineage", async () => {
  const root = mkdtempSync(join(tmpdir(), "job-reuse-"));
  const workspaceRoot = join(root, "ws");
  const logsDir = join(root, "logs");
  mkdirSync(workspaceRoot, { recursive: true });
  mkdirSync(logsDir, { recursive: true });
  const manager = new ManagedJobManager({
    cwd: workspaceRoot,
    logsDir,
    maxConcurrentJobs: 2,
    maxJobWallSeconds: 20,
    maxWaitSeconds: 10,
  });
  const first = manager.startJob({
    command: `node -e "console.log('JOB1_OK')"`,
    label: "first",
    checkpoint_ref: "ckpt-1",
  });
  assert.equal(first.checkpoint_ref, "ckpt-1");
  assert.equal(first.resumed_from, undefined);
  const waited = await manager.waitJobs({ job_ids: [first.job_id], timeout_s: 8 });
  const firstDone = waited.jobs[0];
  assert.equal(firstDone.state, "succeeded");
  assert.ok(firstDone.result_ref);
  assert.equal(firstDone.checkpoint_ref, "ckpt-1");
  const resultPath = join(logsDir, `${firstDone.result_ref}.txt`);
  assert.ok(existsSync(resultPath));
  const firstResult = JSON.parse(readFileSync(resultPath, "utf8"));
  assert.equal(firstResult.state, "succeeded");
  assert.equal(firstResult.exit_code, 0);
  assert.equal(firstResult.checkpoint_ref, "ckpt-1");
  assert.equal(firstResult.result_ref, firstDone.result_ref);

  const second = manager.startJob({
    command: `node -e "console.log('JOB2_OK')"`,
    label: "second",
    resumed_from: first.job_id,
    checkpoint_ref: "ckpt-2",
  });
  assert.equal(second.resumed_from, first.job_id);
  assert.equal(second.checkpoint_ref, "ckpt-2");
  await manager.waitJobs({ job_ids: [second.job_id], timeout_s: 8 });
  const secondDone = manager.getJob({ job_id: second.job_id }).job!;
  assert.equal(secondDone.state, "succeeded");
  const secondResult = JSON.parse(readFileSync(join(logsDir, `${secondDone.result_ref}.txt`), "utf8"));
  assert.equal(secondResult.resumed_from, first.job_id);
  assert.equal(secondResult.checkpoint_ref, "ckpt-2");
  assert.throws(() => manager.startJob({ command: "echo x", resumed_from: "missing-job" }), /unknown resumed_from/);
  const block = formatBackgroundJobsBlock([secondDone], [secondDone]);
  assert.match(block, /result_ref=/);
  assert.match(block, /resumed_from=/);
  assert.match(block, /checkpoint_ref=ckpt-2/);
  await manager.cancelAllRunning("done");
});
