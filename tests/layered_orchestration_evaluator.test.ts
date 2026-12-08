import assert from "node:assert/strict";
import test from "node:test";
import { compilePolicy } from "../demo/layered_orchestration_compiler.ts";
import { evaluatePolicy } from "../demo/layered_orchestration_evaluator.ts";
import type { LoopView } from "../demo/layered_orchestration_contract.ts";
const view: LoopView = { level: 1, pass: 0, lastPass: { failures: 0, no_progress: false, new_states: 0, completed: false }, budget: { actionsLeft: 20, passActionsLeft: 12, timeLeftMs: 1000 }, components: [], outputs: {} };
const source = `import type {LoopEvent,LoopView,PolicyResult} from "@harness/orchestration";
type S={count:number};
export function initialState():S{return {count:0};}
export function reduce(e:LoopEvent,s:S,v:LoopView):PolicyResult<S>{return {state:{count:s.count+1},policy:{use:{},flow:{onSettle:"inherit"}}};}`;
const input = (compiled: Awaited<ReturnType<typeof compilePolicy>>) => ({ compiled, event: { id: 1, kind: "activated" as const }, state: null, initialize: true, view });
test("valid policies compile when TypeScript initialization exceeds two seconds", async () => {
  const compiled = await compilePolicy(source);
  assert.equal(compiled.sourceHash.length, 64);
});

test("typed code compiles and each evaluation starts with fresh globals", async () => {
  const compiled = await compilePolicy(source);
  assert.deepEqual((await evaluatePolicy(input(compiled))).result.state, { count: 1 });
  assert.deepEqual((await evaluatePolicy(input(compiled))).result.state, { count: 1 });
});
test("compiler rejects bad signatures, types, syntax and module escapes", async () => {
  for (const bad of [source.replace("count:0", 'count:"bad"'), source + "\n!syntax error", source.replace("function reduce", "async function reduce"), source.replace("s:S", "s:string"), source.replace("import type", "import"), source + '\nimport type {X} from "other";', source + '\nimport("node:fs");', source + '\nrequire("fs");']) await assert.rejects(compilePolicy(bad));
});
test("infinite initializer and reducer are interrupted", async () => {
  for (const bad of [source + "\nwhile(true){}", source.replace("return {state:", "while(true){};return {state:")]) {
    const compiled = await compilePolicy(bad);
    await assert.rejects(evaluatePolicy(input(compiled)), /timeout|interrupted/);
  }
});
test("abort before compilation or evaluation is respected", async () => {
  const signal = AbortSignal.abort();
  await assert.rejects(compilePolicy(source, signal), /abort/i);
  const compiled = await compilePolicy(source);
  await assert.rejects(evaluatePolicy(input(compiled), signal), /abort/i);
});
test("isolated context exposes no host or dynamic code APIs", async () => {
  const probe = source.replace("count:s.count+1", 'count:(["process","fetch","require","Date","eval","Function"].every(k=>typeof (globalThis as Record<string,unknown>)[k]==="undefined") && typeof Math.random==="undefined")?1:0');
  assert.deepEqual((await evaluatePolicy(input(await compilePolicy(probe)))).result.state, { count: 1 });
});
test("heap exhaustion and repeated in-flight cancellation terminate cleanly", async () => {
  const compiled = await compilePolicy(source + '\nconst blocks:string[]=[];while(true){blocks.push("x".repeat(100000));}');
  await assert.rejects(evaluatePolicy(input(compiled)), /memory|timeout|interrupted/);
  const looping = await compilePolicy(source + "\nwhile(true){}");
  for (let i = 0; i < 3; i++) {
    const abort = new AbortController();
    const pending = evaluatePolicy(input(looping), abort.signal);
    abort.abort();
    await assert.rejects(pending, /abort/i);
  }
});
test("evaluation rejects non-JSON values instead of coercing or discarding them", async () => {
  const valid = source.replace("state:{count:s.count+1}", `state:({count:Number.NaN, omitted:undefined}) as never`);
  await assert.rejects(evaluatePolicy(input(await compilePolicy(valid))), /JSON/);
});
test("oversized state and serialization loops fail inside the deadline", async () => {
  for (const expression of ['"x".repeat(8193)', '{get value(){while(true){};return 1;}}', '{toJSON(){while(true){};return 1;}}']) {
    const bad = source.replace("state:{count:s.count+1}", `state:(${expression}) as never`);
    await assert.rejects(evaluatePolicy(input(await compilePolicy(bad))));
  }
});
