import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { installPiHost, type PiHostOptions } from "../packages/cognitive-harness/src/kernel/host_pi.ts";

/**
 * Offline controlled ablation for V0.1.5 Retrieval tight-budget & Shift-Recovery.
 *
 * NOTE: This uses scripted providers and deterministic Python probes on the real
 * Pi host, real `workflow-ts-v1` compiler/worker, and real M1/M2 evidence pipeline.
 * It proves **offline mechanism, wiring, attribution, and benchmark discrimination**
 * — NOT real-provider autonomy or live net benefit.
 */

const REPO_ROOT = resolve(import.meta.dirname, "..");

function pyEval(code: string, payload: Record<string, unknown> = {}) {
  const out = execFileSync(process.env.PYTHON ?? "python", ["-c", code], {
    cwd: REPO_ROOT,
    input: JSON.stringify(payload),
    env: { ...process.env, PYTHONPATH: join(REPO_ROOT, "src") },
    encoding: "utf8",
  });
  return JSON.parse(out.trim());
}

const COVERAGE_TOOL_BODY = `
def ret_coverage(args):
    pool = args.get("pool") or {}
    return {
        "pool_id": pool.get("pool_id", ""),
        "initial": pool.get("initial", 0),
        "final": pool.get("final", 0),
        "top1": pool.get("top1", 0),
        "target": pool.get("target", 90),
    }
`;

const CHECK_MISSING_BODY = `
def ret_check_missing(args):
    pool = args.get("pool") or {}
    missing = int(pool.get("total_queries", 100)) - int(pool.get("final", 0))
    return {
        "pool_id": pool.get("pool_id", ""),
        "check": "check_missing",
        "missing_count": missing,
        "recommended_retriever_delta": {"w_sem": 0.6} if missing > 0 else {},
    }
`;

const CHECK_RANKING_BODY = `
def ret_check_ranking(args):
    pool = args.get("pool") or {}
    gap = int(pool.get("final", 0)) - int(pool.get("top1", 0))
    return {
        "pool_id": pool.get("pool_id", ""),
        "check": "check_ranking",
        "covered_not_top1": gap,
        "recommended_reranker_delta": {"w_auth": 0.8, "w_noise": 2.5} if gap > 0 else {},
    }
`;

const WF_ARM_B_AUTO_OBSERVE = `// workflow-ts-v1
export async function solveStep(ctx) {
  const pool = [...ctx.state().facts].reverse().find(f => f.key === "observation:pool");
  const obs = await ctx.runTool("ret_coverage", { pool: pool ? JSON.parse(pool.text) : {} });
  return await ctx.step({ feedback: obs.ok ? obs.value : { error: obs.error } });
}
`;

const WF_ARM_C_V1_INITIAL = `// workflow-ts-v1
export async function solveStep(ctx) {
  const poolFact = [...ctx.state().facts].reverse().find(f => f.key === "observation:pool");
  const pool = poolFact ? JSON.parse(poolFact.text) : {};
  const obs = await ctx.runTool("ret_coverage", { pool });
  if (!obs.ok) return await ctx.step({ instruction: "coverage unavailable" });
  const val = (obs.value ?? {}) as Record<string, any>;
  const n = Number(val.initial ?? 0);
  const check = n < Number(val.target ?? 90) ? "ret_check_missing" : "ret_check_ranking";
  const detail = await ctx.runTool(check, { pool });
  return await ctx.step({ feedback: { coverage: val, branch: check, detail: detail.value } });
}
`;

const WF_ARM_C_V2_FINAL = `// workflow-ts-v1
export async function solveStep(ctx) {
  const poolFact = [...ctx.state().facts].reverse().find(f => f.key === "observation:pool");
  const pool = poolFact ? JSON.parse(poolFact.text) : {};
  const obs = await ctx.runTool("ret_coverage", { pool });
  if (!obs.ok) return await ctx.step({ instruction: "coverage unavailable" });
  const val = (obs.value ?? {}) as Record<string, any>;
  const n = Number(val.final ?? 0);
  const check = n < Number(val.target ?? 90) ? "ret_check_missing" : "ret_check_ranking";
  const detail = await ctx.runTool(check, { pool });
  return await ctx.step({ feedback: { coverage: val, branch: check, detail: detail.value } });
}
`;

function makeRetrievalHost(root: string, poolRef: { current: Record<string, unknown> }) {
  const tools = new Map<string, any>();
  const hooks = new Map<string, any>();
  const commands = new Map<string, any>();
  const pi: any = {
    registerTool: (tool: any) => tools.set(tool.name, tool),
    on: (name: string, fn: any) => hooks.set(name, fn),
    registerCommand: (name: string, command: any) => commands.set(name, command),
  };
  const ws = join(root, "ws");
  mkdirSync(ws, { recursive: true });
  const options: PiHostOptions = {
    root,
    adapter: {
      domainId: "retrieval_v015",
      describe: () => ({
        taskPrompt: "maximize holdout top-1 retrieval hits (target 90/100)",
        nativeTools: [{ name: "submit_candidate" }],
        unitName: "unit",
        budgets: {},
        defaultEvolution: {
          mode: "on_events",
          onEvents: ["invalid", "no_progress", "duplicate"],
          minNoProgressStreak: 2,
          noProgressCooldown: 1,
          milestoneEveryN: 4,
          strategyEveryN: 4,
          maxRounds: 6,
        },
        wiredControlKeys: ["parentSelection", "phase", "verifyBeforeSubmit", "precheckTools", "allowConsult", "unitTurnBudget"],
      }),
      onInput: (raw: any) => {
        const unitId = Number(raw?.task?.iteration ?? raw?.iteration ?? 1);
        return [
          { unitId, actor: "system" as const, kind: "input" as const, payload: { goalSummary: "retrieval", task: raw?.task ?? {} } },
          { unitId, actor: "system" as const, kind: "observation" as const, payload: { component: { name: "pool" }, output: poolRef.current } },
        ];
      },
      onReceipt: (raw: any) => {
        const r = raw?.receipt ?? raw ?? {};
        return [{ unitId: Number(r?.iteration ?? 1), actor: "system" as const, kind: "receipt" as const, provenance: "evaluator" as const, payload: { ...raw } }];
      },
      closeUnit: (raw: any) => {
        const r = raw?.receipt ?? raw ?? {};
        return {
          unitId: Number(r?.iteration ?? 1),
          valid: r?.valid === true,
          done: Boolean(r?.episode_complete),
          failures: r?.valid === false ? 1 : 0,
          noProgress: r?.improved !== true,
          provenance: "evaluator" as const,
          score: typeof r?.score === "number" ? r.score : null,
          summary: String(r?.summary ?? ""),
        };
      },
    },
    reviewPrompt: "ADAPT",
    reviewPrompts: { engineering_l1_l3: "ENG", strategy_l4_l5: "STRAT" },
    dossierMode: "compact_dual_track",
    prime: [true, true, true, true],
    projectionEnabled: false,
    settlementEnabled: true,
    evolutionEnabled: true,
    advisoryTrials: false,
    successPredicate: () => true,
    trialWindow: 2,
    allowRetireAnyKind: true,
    submission: { name: "submit_candidate", detailsKey: "candidate" },
    workspacePolicy: { workspaceRoot: ws, allowWrite: true, enablePythonTool: false },
  };
  installPiHost(pi, options);
  return { tools, hooks, commands };
}

function makeAdaptCtx(step: (call: number) => any) {
  let n = 0;
  return {
    model: { id: "mock-model", provider: "mock" },
    thinkingLevel: "off",
    modelRegistry: { streamSimple: () => ({ result: async () => step(++n) }) },
  };
}

async function seedToolsAndWorkflow(
  root: string,
  commands: Map<string, any>,
  tools: Map<string, any>,
  workflowBody: string,
) {
  // Trigger initial boundary so tools & workflow can be published through reflect_component
  appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 1, type: "input", task: { prompt: "init", iteration: 1 } }) + "\n");
  await commands.get("_cognitive_sync").handler("1");
  const sub = await tools.get("submit_candidate").execute("init", { action: { stage: "init" } });
  appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({
    sequence: 2, type: "receipt",
    receipt: { action_id: sub.details.action_id, status: "rejected", valid: false, episode_complete: true, iteration: 1 },
  }) + "\n");
  await commands.get("_cognitive_sync").handler("2");

  let s = 0;
  await commands.get("_cognitive_adapt").handler("", makeAdaptCtx(() => {
    s++;
    const pub = (id: string, kind: string, name: string, body: string) => ({
      role: "assistant", stopReason: "toolUse", usage: { input: 5, output: 5 },
      content: [{ type: "toolCall", id, name: "reflect_component", arguments: { op: "define", kind, name, body } }],
    });
    if (s === 1) return pub("t1", "tool", "ret_coverage", COVERAGE_TOOL_BODY);
    if (s === 2) return pub("t2", "tool", "ret_check_missing", CHECK_MISSING_BODY);
    if (s === 3) return pub("t3", "tool", "ret_check_ranking", CHECK_RANKING_BODY);
    if (s === 4) return pub("w1", "orchestration", "ret_wf", workflowBody);
    return {
      role: "assistant", stopReason: "toolUse", usage: { input: 5, output: 5 },
      content: [{ type: "toolCall", id: "fin", name: "finish_evolution", arguments: { decision: "evolved", note: "seeded workflow" } }],
    };
  }));
}

test("V0.1.5 Retrieval offline ablation: Workflow C saves model calls under tight budget and lifts sealed holdout Top-1 over Arm B", async () => {
  const assetDir = mkdtempSync(join(tmpdir(), "ret-assets-bc-"));
  pyEval(
    "import json,sys; from experiments.v015.retrieval.task import prepare_assets; print(json.dumps(prepare_assets(sys.stdin.read().strip() and json.loads(sys.stdin.read())['d'] if False else '" + assetDir.replace(/\\/g, "/") + "')))",
  );
  // Load initial config and dev/holdout evaluation helper
  const runArm = async (arm: "B" | "C", modelCallBudget: number) => {
    const root = mkdtempSync(join(tmpdir(), `ret-arm-${arm}-`));
    const poolRef: { current: Record<string, unknown> } = { current: {} };
    const { tools, hooks, commands } = makeRetrievalHost(root, poolRef);
    await seedToolsAndWorkflow(root, commands, tools, arm === "B" ? WF_ARM_B_AUTO_OBSERVE : WF_ARM_C_V1_INITIAL);

    let cfg = pyEval("import json; from experiments.v015.retrieval.task import DEFAULT_CONFIG; print(json.dumps(DEFAULT_CONFIG))");
    let callsUsed = 0;
    let seq = 2;
    let unit = 1;
    let bestHoldout = pyEval(
      "import json,sys; from experiments.v015.retrieval.task import final_score; d=json.load(sys.stdin); print(json.dumps(final_score(d['priv'], d['cfg'], stage2_mode='none')))",
      { priv: join(assetDir, "private"), cfg },
    ).holdout_top1 as number;

    while (callsUsed < modelCallBudget && unit < 5) {
      unit++;
      const devPool = pyEval(
        "import json,sys; from experiments.v015.retrieval.task import build_pool; d=json.load(sys.stdin); q=json.load(open(d['dev'])); p=build_pool(q, d['cfg'], stage2_mode='none'); p.pop('per_query'); print(json.dumps(p))",
        { dev: join(assetDir, "public", "dev_queries.json"), cfg },
      );
      poolRef.current = devPool;
      const inSeq = ++seq;
      appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: inSeq, type: "input", task: { prompt: "opt", iteration: unit } }) + "\n");
      await commands.get("_cognitive_sync").handler(String(inSeq));
      const start = await hooks.get("before_agent_start")({ systemPrompt: "BASE" });

      let branchTool = "";
      let branchResult: any;
      if (arm === "B") {
        // Arm B spends 1 extra model call to select & invoke the diagnostic branch
        if (callsUsed + 1 > modelCallBudget) break;
        callsUsed += 1;
        branchTool = devPool.final < devPool.target ? "ret_check_missing" : "ret_check_ranking";
        const r = await tools.get(branchTool).execute(`b-${unit}`, { args: { pool: devPool } });
        branchResult = JSON.parse(r.content[0].text);
      } else {
        // Arm C already executed the branch inside workflow.solveStep before TASK's 1st call
        assert.match(start.systemPrompt, /\[Workflow Plan \(ret_wf@v1\)\]/);
        const proc = readFileSync(join(root, "process-evidence.jsonl"), "utf8").trim().split("\n").map(l => JSON.parse(l));
        const calls = proc.filter(ev => ev.type === "workflow_tool_call" && ev.input_sequence === inSeq && ev.phase === "complete");
        assert.equal(calls.length, 2, `expected 2 workflow_tool_call rows for arm C unit ${unit}`);
        branchTool = calls[1].tool;
        branchResult = typeof calls[1].summary === "string" ? JSON.parse(calls[1].summary) : calls[1].summary;
      }

      // 1 model call to apply the recommended delta and submit
      if (callsUsed + 1 > modelCallBudget) break;
      callsUsed += 1;
      cfg = pyEval(
        "import json,sys; from experiments.v015.retrieval.task import apply_retriever_delta, apply_reranker_delta; d=json.load(sys.stdin); print(json.dumps(apply_retriever_delta(d['cfg'], d['res'].get('recommended_retriever_delta', {})) if d['tool']=='ret_check_missing' else apply_reranker_delta(d['cfg'], d['res'].get('recommended_reranker_delta', {}))))",
        { cfg, tool: branchTool, res: branchResult },
      );
      const holdout = pyEval(
        "import json,sys; from experiments.v015.retrieval.task import final_score; d=json.load(sys.stdin); print(json.dumps(final_score(d['priv'], d['cfg'], stage2_mode='none')))",
        { priv: join(assetDir, "private"), cfg },
      ).holdout_top1 as number;
      if (holdout > bestHoldout) bestHoldout = holdout;

      const sub = await tools.get("submit_candidate").execute(`s-${unit}`, { action: { cfg } });
      const rcSeq = ++seq;
      appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({
        sequence: rcSeq, type: "receipt",
        receipt: { action_id: sub.details.action_id, status: "executed", valid: true, score: holdout, improved: holdout > bestHoldout - 0.1, episode_complete: true, iteration: unit },
      }) + "\n");
      await commands.get("_cognitive_sync").handler(String(rcSeq));
    }
    return { bestHoldout, callsUsed, root };
  };

  // Tight budget = 2 model calls:
  //   Arm B spends 1 call diagnosing + 1 call applying retriever delta (still stuck below reranker optimum!)
  //   Arm C offloads diagnosis into solveStep -> applies retriever delta (call 1) AND reranker delta (call 2) -> clears 90+!
  const armB = await runArm("B", 2);
  const armC = await runArm("C", 2);
  assert.ok(armC.bestHoldout > armB.bestHoldout, `expected Arm C (${armC.bestHoldout}) > Arm B (${armB.bestHoldout}) under tight 2-call budget`);
  assert.ok(armC.bestHoldout >= 90, `expected Arm C >= 90, got ${armC.bestHoldout}`);
});

test("V0.1.5 Retrieval Shift-Recovery: V1 misroutes on 80->95 and 95->80, V2 fixes routing and recovers holdout Top-1 on unseen 94->83", async () => {
  const assetDir = mkdtempSync(join(tmpdir(), "ret-assets-sr-"));
  pyEval(
    "import json; from experiments.v015.retrieval.task import prepare_assets; print(json.dumps(prepare_assets('" + assetDir.replace(/\\/g, "/") + "')))",
  );
  const runWorkflowVariant = async (evolveToV2: boolean) => {
    const root = mkdtempSync(join(tmpdir(), `ret-sr-${evolveToV2 ? "v2" : "v1"}-`));
    const poolRef: { current: Record<string, unknown> } = { current: {} };
    const { tools, commands } = makeRetrievalHost(root, poolRef);
    await seedToolsAndWorkflow(root, commands, tools, WF_ARM_C_V1_INITIAL);

    let seq = 2;
    let unit = 1;
    const runRegime = async (regime: string) => {
      unit++;
      const pool = pyEval(
        "import json,sys; from experiments.v015.retrieval.task import build_regime_pool; d=json.load(sys.stdin); p=build_regime_pool(d['regime']); p.pop('per_query'); print(json.dumps(p))",
        { regime },
      );
      poolRef.current = pool;
      const inSeq = ++seq;
      appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: inSeq, type: "input", task: { prompt: regime, iteration: unit } }) + "\n");
      await commands.get("_cognitive_sync").handler(String(inSeq));
      const proc = readFileSync(join(root, "process-evidence.jsonl"), "utf8").trim().split("\n").map(l => JSON.parse(l));
      const calls = proc.filter(ev => ev.type === "workflow_tool_call" && ev.input_sequence === inSeq && ev.phase === "complete");
      const branch = calls[1]?.tool;
      const sub = await tools.get("submit_candidate").execute(`s-${unit}`, { action: { regime, branch } });
      const rcSeq = ++seq;
      appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({
        sequence: rcSeq, type: "receipt",
        receipt: { action_id: sub.details.action_id, status: "executed", valid: true, score: pool.top1, improved: false, episode_complete: true, iteration: unit },
      }) + "\n");
      await commands.get("_cognitive_sync").handler(String(rcSeq));
      return branch;
    };

    // Shift-Expand (80->95): V1 reads initial=80 and misroutes to ret_check_missing
    const bExpand = await runRegime("shift_expand_80_95");
    assert.equal(bExpand, "ret_check_missing");

    // Shift-Filter (95->80): V1 reads initial=95 and misroutes to ret_check_ranking
    const bFilter = await runRegime("shift_filter_95_80");
    assert.equal(bFilter, "ret_check_ranking");

    if (evolveToV2) {
      // Simulate ADAPT revising V1 -> V2 (reading obs.value.final) after observing both counterexamples
      await commands.get("_cognitive_adapt").handler("", makeAdaptCtx(() => ({
        role: "assistant", stopReason: "toolUse", usage: { input: 5, output: 5 },
        content: [{ type: "toolCall", id: "pub_v2", name: "reflect_component", arguments: { op: "redefine", kind: "orchestration", name: "ret_wf", body: WF_ARM_C_V2_FINAL } }],
      })));
    }

    // Unseen Recovery input (94->83): V1 still misroutes to ranking; V2 correctly routes to missing
    const bRecovery = await runRegime("recovery_filter_94_83");
    // Unseen non-crossing control (80->85): both stay on missing
    const bNonCross = await runRegime("shift_noncross_80_85");
    assert.equal(bNonCross, "ret_check_missing");
    return { bRecovery, bNonCross };
  };

  const frozenV1 = await runWorkflowVariant(false);
  const evolvedV2 = await runWorkflowVariant(true);
  assert.equal(frozenV1.bRecovery, "ret_check_ranking");
  assert.equal(evolvedV2.bRecovery, "ret_check_missing");
});
