import { parentPort, workerData } from "node:worker_threads";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { artifactHash, sourceHash } from "./layered_orchestration_compiler.ts";
import { POLICY_FORMAT, WORKFLOW_FORMAT } from "./layered_orchestration_contract.ts";

async function compile(source: string) {
  const ts = (await import("typescript")).default;
  const abi = readFileSync(new URL("./layered_orchestration_abi.d.ts", import.meta.url), "utf8");
  const file = ts.createSourceFile("/policy.ts", source, ts.ScriptTarget.ES2022, true);
  function inspect(node: import("typescript").Node) {
    if (ts.isImportDeclaration(node)) {
      if (!node.importClause?.isTypeOnly || !ts.isStringLiteral(node.moduleSpecifier) || node.moduleSpecifier.text !== "@harness/orchestration") throw Error("only ABI type imports are allowed");
    }
    if (ts.isExportDeclaration(node) || ts.isExportAssignment(node) || ts.isImportEqualsDeclaration(node)
      || ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || ts.isIdentifier(node.expression) && node.expression.text === "require")) throw Error("runtime imports/exports are forbidden");
    if (ts.isFunctionDeclaration(node) && ["initialState", "reduce"].includes(node.name?.text ?? "") && (node.asteriskToken || node.modifiers?.some(m => m.kind === ts.SyntaxKind.AsyncKeyword))) throw Error("entrypoints must be synchronous functions");
    ts.forEachChild(node, inspect);
  }
  inspect(file);
  const wrapper = `\nimport type {LoopEvent as __Event,LoopView as __View,PolicyResult as __Result,Json as __Json} from "@harness/orchestration";
const __initial:()=>__Json=initialState;
const __reduce:(e:__Event,s:ReturnType<typeof initialState>,v:__View)=>__Result=reduce;`;
  const virtual = new Map([["/policy.ts", source + wrapper], ["/abi.d.ts", abi]]);
  const libRoot = dirname(createRequire(import.meta.url).resolve("typescript"));
  const read = (path: string) => {
    if (virtual.has(path)) return virtual.get(path);
    const name = path.replaceAll("\\", "/").split("/").pop()!;
    if (!/^lib\.[a-z0-9.]+\.d\.ts$/.test(name)) return undefined;
    try { return readFileSync(join(libRoot, name), "utf8"); } catch { return undefined; }
  };
  const options = { strict: true, noEmitOnError: true, target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, lib: ["lib.es2022.d.ts"], types: [], skipLibCheck: false };
  const host = ts.createCompilerHost(options);
  host.readFile = read;
  host.fileExists = path => read(path) !== undefined;
  host.getSourceFile = (path, target) => { const text = read(path); return text === undefined ? undefined : ts.createSourceFile(path, text, target, true); };
  host.resolveModuleNames = names => names.map(name => name === "@harness/orchestration" ? { resolvedFileName: "/abi.d.ts", extension: ts.Extension.Dts } : undefined);
  const program = ts.createProgram(["/policy.ts"], options, host);
  const errors = ts.getPreEmitDiagnostics(program);
  if (errors.length) throw Error(ts.formatDiagnostics(errors.slice(0, 8), { getCanonicalFileName: p => p, getCurrentDirectory: () => "/", getNewLine: () => "\n" }));
  const transformed = ts.transform(file, [context => root => {
    const visit: import("typescript").Visitor = node => {
      if (ts.isImportDeclaration(node)) return undefined;
      if (node.kind === ts.SyntaxKind.ExportKeyword || node.kind === ts.SyntaxKind.DefaultKeyword) return undefined;
      return ts.visitEachChild(node, visit, context);
    };
    return ts.visitNode(root, visit) as import("typescript").SourceFile;
  }]);
  let javascript: string;
  try {
    javascript = ts.transpileModule(ts.createPrinter().printFile(transformed.transformed[0]), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None, strict: true } }).outputText;
  } finally { transformed.dispose(); }
  const compiled = { sourceHash: sourceHash(source), abi: POLICY_FORMAT as typeof POLICY_FORMAT, compilerVersion: `${ts.version}:${sourceHash(abi)}`, javascript };
  return { ...compiled, artifactHash: artifactHash(compiled) };
}

async function evaluate(input: import("./layered_orchestration_evaluator.ts").EvaluationInput) {
  const { getQuickJS } = await import("quickjs-emscripten");
  const QuickJS = await getQuickJS();
  const runtime = QuickJS.newRuntime();
  runtime.setMemoryLimit(8 * 1024 * 1024);
  runtime.setMaxStackSize(256 * 1024);
  const deadline = Date.now() + 50;
  runtime.setInterruptHandler(() => Date.now() > deadline);
  const context = runtime.newContext({ intrinsics: { BaseObjects: true, Eval: true, JSON: true, MapSet: true, RegExp: true, StringNormalize: true } });
  try {
    // Capture serialization before untrusted source can replace it. No host bindings.
    const code = `(function(){"use strict";
const serialize=JSON.stringify;
const own=Object.getOwnPropertyDescriptors, keys=Reflect.ownKeys, proto=Object.getPrototypeOf;
const array=Array.isArray, finite=Number.isFinite, objectProto=Object.prototype, arrayProto=Array.prototype;
const strictJson=(function(){
  return function copy(v,seen=[],depth=0){
    if(depth>64)throw Error("JSON depth");
    if(v===null||typeof v==="string"||typeof v==="boolean")return v;
    if(typeof v==="number"&&finite(v))return v;
    if(typeof v!=="object"||seen.includes(v))throw Error("JSON value");
    const a=array(v),p=proto(v);if(a?p!==arrayProto:p!==objectProto&&p!==null)throw Error("JSON prototype");
    const ds=own(v),ks=keys(ds),out=a?[]:{};
    if(a&&ks.length!==v.length+1)throw Error("JSON array");
    for(const k of ks){
      if(typeof k!=="string"||k==="__proto__"||k==="constructor"||k==="prototype")throw Error("JSON key");
      if(a&&k==="length")continue;
      if(a&&k!==String(out.length))throw Error("JSON array index");
      const d=ds[k];if(!d.enumerable||!("value" in d))throw Error("JSON accessor");
      out[k]=copy(d.value,[...seen,v],depth+1);
    }
    return out;
  };
})();
Math.random=undefined; globalThis.eval=undefined; globalThis.Function=undefined;
const args=${JSON.stringify({ event: input.event, state: input.state, view: input.view })};
${input.compiled.javascript}
const state=${input.initialize ? "initialState()" : "args.state"};
return serialize(strictJson(reduce(args.event,state,args.view)));
})()`;
    const result = context.evalCode(code, "policy.js");
    if (result.error) {
      const detail = context.dump(result.error); result.error.dispose();
      throw Error(`orchestration interrupted or failed: ${JSON.stringify(detail)}`);
    }
    try {
      if (context.typeof(result.value) !== "string") throw Error("policy did not serialize a result");
      const serialized = context.getString(result.value);
      if (Buffer.byteLength(serialized) > 65536) throw Error("policy output too large");
      return JSON.parse(serialized);
    } finally { result.value.dispose(); }
  } finally { context.dispose(); runtime.dispose(); }
}

async function compileWorkflow(source: string) {
  const ts = (await import("typescript")).default;
  const abi = readFileSync(new URL("./kernel/workflow_abi.d.ts", import.meta.url), "utf8");
  const file = ts.createSourceFile("/workflow.ts", source, ts.ScriptTarget.ES2022, true);
  let hasSolveStep = false;
  let hasAfterSettle = false;
  function inspect(node: import("typescript").Node) {
    if (ts.isImportDeclaration(node)) {
      if (!node.importClause?.isTypeOnly || !ts.isStringLiteral(node.moduleSpecifier) || node.moduleSpecifier.text !== "@harness/workflow") {
        throw Error("only @harness/workflow type imports are allowed");
      }
    }
    if (ts.isExportDeclaration(node) || ts.isExportAssignment(node) || ts.isImportEqualsDeclaration(node)
      || (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword
        || (ts.isIdentifier(node.expression) && ["require", "eval", "Function"].includes(node.expression.text))))
      || (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "Function")) {
      throw Error("runtime imports/exports and dynamic code evaluation are forbidden");
    }
    if (ts.isFunctionDeclaration(node) && ["solveStep", "afterSettle"].includes(node.name?.text ?? "")) {
      if (node.asteriskToken) throw Error("workflow entrypoints cannot be generator functions");
      if (node.name?.text === "solveStep") hasSolveStep = true;
      if (node.name?.text === "afterSettle") hasAfterSettle = true;
    }
    ts.forEachChild(node, inspect);
  }
  inspect(file);
  if (!hasSolveStep && !hasAfterSettle) {
    throw Error("workflow must define solveStep and/or afterSettle");
  }
  const wrapper = [
    '\nimport type { WorkflowCtx as __WfCtx, SettleOutcome as __WfOutcome } from "@harness/workflow";',
    ...(hasSolveStep ? ["const __solveStep: (ctx: __WfCtx) => unknown = solveStep;"] : []),
    ...(hasAfterSettle ? ["const __afterSettle: (outcome: __WfOutcome, ctx: __WfCtx) => unknown = afterSettle;"] : []),
  ].join("\n");
  const virtual = new Map([["/workflow.ts", source + wrapper], ["/workflow_abi.d.ts", abi]]);
  const libRoot = dirname(createRequire(import.meta.url).resolve("typescript"));
  const read = (path: string) => {
    if (virtual.has(path)) return virtual.get(path);
    const name = path.replaceAll("\\", "/").split("/").pop()!;
    if (!/^lib\.[a-z0-9.]+\.d\.ts$/.test(name)) return undefined;
    try { return readFileSync(join(libRoot, name), "utf8"); } catch { return undefined; }
  };
  const options = { strict: true, noEmitOnError: true, target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, lib: ["lib.es2022.d.ts"], types: [], skipLibCheck: false };
  const host = ts.createCompilerHost(options);
  host.readFile = read;
  host.fileExists = path => read(path) !== undefined;
  host.getSourceFile = (path, target) => { const text = read(path); return text === undefined ? undefined : ts.createSourceFile(path, text, target, true); };
  host.resolveModuleNames = names => names.map(name => name === "@harness/workflow" ? { resolvedFileName: "/workflow_abi.d.ts", extension: ts.Extension.Dts } : undefined);
  const program = ts.createProgram(["/workflow.ts"], options, host);
  const errors = ts.getPreEmitDiagnostics(program);
  if (errors.length) {
    throw Error(ts.formatDiagnostics(errors.slice(0, 8), { getCanonicalFileName: p => p, getCurrentDirectory: () => "/", getNewLine: () => "\n" }));
  }
  const transformed = ts.transform(file, [context => root => {
    const visit: import("typescript").Visitor = node => {
      if (ts.isImportDeclaration(node)) return undefined;
      if (node.kind === ts.SyntaxKind.ExportKeyword || node.kind === ts.SyntaxKind.DefaultKeyword) return undefined;
      return ts.visitEachChild(node, visit, context);
    };
    return ts.visitNode(root, visit) as import("typescript").SourceFile;
  }]);
  let javascript: string;
  try {
    javascript = ts.transpileModule(ts.createPrinter().printFile(transformed.transformed[0]), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None, strict: true } }).outputText;
  } finally { transformed.dispose(); }
  const srcDigest = sourceHash(source);
  const compilerVersion = `${ts.version}:${sourceHash(abi)}`;
  return {
    sourceHash: srcDigest,
    abi: WORKFLOW_FORMAT,
    compilerVersion,
    javascript,
    entrypoints: { solveStep: hasSolveStep, afterSettle: hasAfterSettle },
    artifactHash: sourceHash(JSON.stringify([WORKFLOW_FORMAT, compilerVersion, srcDigest, javascript])),
  };
}

async function runWorkflow(input: {
  compiled: { javascript: string; entrypoints: { solveStep: boolean; afterSettle: boolean } };
  entrypoint: "solveStep" | "afterSettle";
  snapshot: { state: unknown; components: unknown[]; matched: { skill: string[]; prompt: string[] } };
  outcome?: unknown;
}) {
  if (input.entrypoint === "solveStep" && !input.compiled.entrypoints.solveStep) {
    throw Error("workflow does not define solveStep");
  }
  if (input.entrypoint === "afterSettle" && !input.compiled.entrypoints.afterSettle) {
    return { skipped: true, reason: "no afterSettle entrypoint" };
  }
  const { getQuickJS } = await import("quickjs-emscripten");
  const QuickJS = await getQuickJS();
  const runtime = QuickJS.newRuntime();
  runtime.setMemoryLimit(16 * 1024 * 1024);
  runtime.setMaxStackSize(512 * 1024);
  let cpuDeadline = Date.now() + 250;
  runtime.setInterruptHandler(() => Date.now() > cpuDeadline);
  const context = runtime.newContext({ intrinsics: { BaseObjects: true, Eval: true, JSON: true, MapSet: true, RegExp: true, StringNormalize: true, Promise: true } });
  const pending = new Map<number, ReturnType<typeof context.newPromise>>();
  const allDeferreds: Array<ReturnType<typeof context.newPromise>> = [];
  let nextCallId = 1;
  const onMessage = (msg: { type?: string; callId?: number; ok?: boolean; value?: unknown; error?: string }) => {
    if (msg?.type !== "rpc_result" || typeof msg.callId !== "number") return;
    const deferred = pending.get(msg.callId);
    if (!deferred) return;
    pending.delete(msg.callId);
    const payload = JSON.stringify({
      ok: Boolean(msg.ok),
      value: msg.value === undefined ? null : msg.value,
      ...(msg.error ? { error: String(msg.error) } : {}),
    });
    const str = context.newString(payload);
    deferred.resolve(str);
    str.dispose();
  };
  parentPort!.on("message", onMessage);
  let rpcFn: ReturnType<typeof context.newFunction> | undefined;
  try {
    rpcFn = context.newFunction("__rpc", (opHandle, argsHandle) => {
      const op = context.getString(opHandle);
      const argsJson = context.getString(argsHandle);
      const callId = nextCallId++;
      const deferred = context.newPromise();
      pending.set(callId, deferred);
      allDeferreds.push(deferred);
      deferred.settled.then(() => {
        cpuDeadline = Date.now() + 250;
        const drained = runtime.executePendingJobs();
        if (drained.error) drained.error.dispose();
      });
      parentPort!.postMessage({ type: "rpc", callId, op, args: JSON.parse(argsJson) });
      return deferred.handle;
    });
    context.setProp(context.global, "__rpc", rpcFn);
    rpcFn.dispose();
    rpcFn = undefined;

    const callExpr = input.entrypoint === "solveStep" ? "solveStep(ctx)" : "afterSettle(outcome, ctx)";
    const code = `(function(){"use strict";
const serialize=JSON.stringify, parse=JSON.parse;
const own=Object.getOwnPropertyDescriptors, keys=Reflect.ownKeys, proto=Object.getPrototypeOf;
const array=Array.isArray, finite=Number.isFinite, objectProto=Object.prototype, arrayProto=Array.prototype;
const strictJson=(function(){
  return function copy(v,seen=[],depth=0){
    if(depth>64)throw Error("JSON depth");
    if(v===null||typeof v==="string"||typeof v==="boolean")return v;
    if(typeof v==="number"&&finite(v))return v;
    if(typeof v!=="object"||seen.includes(v))throw Error("JSON value");
    const a=array(v),p=proto(v);if(a?p!==arrayProto:p!==objectProto&&p!==null)throw Error("JSON prototype");
    const ds=own(v),ks=keys(ds),out=a?[]:{};
    if(a&&ks.length!==v.length+1)throw Error("JSON array");
    for(const k of ks){
      if(typeof k!=="string"||k==="__proto__"||k==="constructor"||k==="prototype")throw Error("JSON key");
      if(a&&k==="length")continue;
      if(a&&k!==String(out.length))throw Error("JSON array index");
      const d=ds[k];if(!d.enumerable||!("value" in d))throw Error("JSON accessor");
      out[k]=copy(d.value,[...seen,v],depth+1);
    }
    return out;
  };
})();
Math.random=undefined; globalThis.eval=undefined; globalThis.Function=undefined;
const __snapshot=${JSON.stringify(input.snapshot)};
const outcome=${JSON.stringify(input.outcome ?? null)};
async function __callRpc(op,args){
  const raw=await __rpc(op,serialize(args===undefined?null:args));
  return parse(raw);
}
const ctx={
  state:()=>parse(serialize(__snapshot.state)),
  components:(kind,filter)=>{
    let list=__snapshot.components||[];
    if(kind)list=list.filter(c=>c.kind===kind);
    if(filter&&typeof filter==="object"){
      if(filter.role!==undefined)list=list.filter(c=>c.role===filter.role);
      if(filter.readonly!==undefined)list=list.filter(c=>Boolean(c.readonly)===Boolean(filter.readonly));
    }
    return parse(serialize(list));
  },
  matched:(kind)=>parse(serialize((__snapshot.matched&&__snapshot.matched[kind])||[])),
  step:(opts)=>__callRpc("step",opts||{}),
  runTool:(name,args)=>__callRpc("runTool",{name,args:args===undefined?{}:args}),
  runAgent:(name,opts)=>__callRpc("runAgent",{name,...(opts||{})}),
  evolve:(opts)=>__callRpc("evolve",opts||{}),
  submit:(payload)=>__callRpc("submit",{payload})
};
${input.compiled.javascript}
return (async function(){
  const res=await ${callExpr};
  return serialize(strictJson(res===undefined?null:res));
})();
})()`;
    cpuDeadline = Date.now() + 250;
    const evalRes = context.evalCode(code, "workflow.js");
    if (evalRes.error) {
      const detail = context.dump(evalRes.error);
      evalRes.error.dispose();
      throw Error(`workflow execution failed: ${JSON.stringify(detail)}`);
    }
    const promiseHandle = evalRes.value;
    const resolvedPromise = context.resolvePromise(promiseHandle);
    cpuDeadline = Date.now() + 250;
    const initialDrain = runtime.executePendingJobs();
    if (initialDrain.error) initialDrain.error.dispose();
    const resolved = await resolvedPromise;
    promiseHandle.dispose();
    if (resolved.error) {
      const detail = context.dump(resolved.error);
      resolved.error.dispose();
      throw Error(`workflow interrupted or failed: ${JSON.stringify(detail)}`);
    }
    const valueHandle = resolved.value;
    try {
      if (context.typeof(valueHandle) !== "string") throw Error("workflow did not serialize a result");
      const serialized = context.getString(valueHandle);
      if (Buffer.byteLength(serialized) > 131072) throw Error("workflow output too large");
      return JSON.parse(serialized);
    } finally { valueHandle.dispose(); }
  } finally {
    parentPort!.off("message", onMessage);
    if (rpcFn) rpcFn.dispose();
    for (const deferred of allDeferreds) {
      if (deferred.alive) deferred.dispose();
    }
    pending.clear();
    context.dispose();
    runtime.dispose();
  }
}

try {
  if (workerData.op === "run_workflow") {
    const value = await runWorkflow(workerData.input);
    parentPort!.postMessage({ type: "done", value });
  } else {
    const value = workerData.op === "compile"
      ? await compile(workerData.source)
      : workerData.op === "compile_workflow"
        ? await compileWorkflow(workerData.source)
        : await evaluate(workerData.input);
    parentPort!.postMessage({ value });
  }
} catch (error) {
  const message = String(error instanceof Error ? error.message : error);
  if (workerData.op === "run_workflow") parentPort!.postMessage({ type: "error", error: message });
  else parentPort!.postMessage({ error: message });
}
