import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import install from "../integrations/continual_learning_bench/extension.ts";
const policy = `// loop-policy-ts-v1
import type {LoopEvent,LoopView,PolicyResult} from "@harness/orchestration";
export function initialState(){return {count:0};}
export function reduce(_event:LoopEvent,state:{count:number},_view:LoopView):PolicyResult{return {state:{count:state.count+1},policy:{use:{},flow:{onSettle:"inherit"},evolution:{everyNUnits:0,maxRounds:1},controls:{mode:"EXPLOIT"}}};}`;

test("CL executable L5 disables periodic ADAPT and indexes settled public episode", async () => {
  const root = mkdtempSync(join(tmpdir(), "cl-domain-"));
  const saved = new Map(["CLBENCH_RUN_ROOT", "CLBENCH_EVOLUTION", "CLBENCH_PRIME_P3"].map(k => [k, process.env[k]]));
  Object.assign(process.env, { CLBENCH_RUN_ROOT: root, CLBENCH_EVOLUTION: "1", CLBENCH_PRIME_P3: "1" });
  try {
    const tools = new Map<string, any>(), commands = new Map<string, any>(), hooks = new Map<string, any>();
    install({ registerTool: (tool: any) => tools.set(tool.name, tool), registerCommand: (name: string, command: any) => commands.set(name, command), on: (name: string, hook: any) => hooks.set(name, hook) } as any);
    const published = await tools.get("reflect_component").execute("", { op: "define", kind: "orchestration", name: "policy", body: policy });
    assert.equal(published.isError, false, published.content[0].text);
    appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 1, type: "input", task: { prompt: "example" } }) + "\n");
    await commands.get("_cognitive_sync").handler("1");
    const action = await tools.get("submit_response").execute("a1", { action: { answer: 1 } });
    appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 2, type: "receipt", receipt: { action_id: action.details.action_id, status: "executed", episode_complete: true } }) + "\n");
    await commands.get("_cognitive_sync").handler("2");
    const sync = JSON.parse(readFileSync(join(root, "sync-2.json"), "utf8"));
    assert.equal(sync.ok, true, sync.error);
    assert.equal(sync.adapt_due, false);
    assert.equal(JSON.parse(readFileSync(join(root, "episode-index.json"), "utf8"))[0].receiptSequence, 2);
    const context = await hooks.get("before_agent_start")({ systemPrompt: "base" }, {});
    assert.match(context.systemPrompt, /RECENT SETTLED EPISODES/);
  } finally { for (const [key, value] of saved) value === undefined ? delete process.env[key] : process.env[key] = value; }
});
