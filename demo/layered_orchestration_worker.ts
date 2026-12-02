import { parentPort, workerData } from "node:worker_threads";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { artifactHash, sourceHash } from "./layered_orchestration_compiler.ts";
import { POLICY_FORMAT } from "./layered_orchestration_contract.ts";

async function compile(source: string) {
  const ts = (await import("typescript")).default;
  // Keep stored v1 source recompilable without advertising these retired controls.
  const abi = readFileSync(new URL("./layered_orchestration_abi.d.ts", import.meta.url), "utf8")
    .replace("export type PassFacts = {", "export type PassFacts = {\n  resets?: number;")
    .replace("export type ActionGuards = {", `export type ActionGuards = {
  resetPolicy?: "normal" | "confirm_only" | "avoid_unless_dead";
  minUntriedBeforeReset?: number;
  minDiscoveryFollowups?: number;`);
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

try {
  const value = workerData.op === "compile" ? await compile(workerData.source) : await evaluate(workerData.input);
  parentPort!.postMessage({ value });
} catch (error) { parentPort!.postMessage({ error: String(error instanceof Error ? error.message : error) }); }
