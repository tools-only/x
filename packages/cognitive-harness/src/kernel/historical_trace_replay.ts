import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";
type QuickJSModule = typeof import("quickjs-emscripten");
let quickJsModulePromise: Promise<QuickJSModule> | undefined;

async function loadQuickJS() {
  if (!quickJsModulePromise) {
    quickJsModulePromise = import("quickjs-emscripten").catch(err => {
      quickJsModulePromise = undefined;
      throw err;
    });
  }
  const mod = await quickJsModulePromise;
  return mod.getQuickJS();
}

export const MAX_TRACE_SAMPLES = 8;
export type TraceSample = { ref: string | number; facts: Record<string, unknown> };

/** A fresh, host-free JS context per record; no workflow tools or environment actions. */
export async function replayTrace(
  rows: readonly TraceSample[],
  predicate: string,
  budgetMs: number,
  getQuickJSFn: () => ReturnType<QuickJSModule["getQuickJS"]> = loadQuickJS,
) {
  const started = performance.now();
  const deadline = started + Math.min(2000, budgetMs);
  const js = await getQuickJSFn();
  const counts = { passed: 0, counterexamples: 0, not_applicable: 0, errors: 0, unexecuted: 0 };
  const counterexample_refs: TraceSample["ref"][] = [];
  for (const { ref, facts } of rows.slice(0, MAX_TRACE_SAMPLES)) {
    if (performance.now() >= deadline) { counts.unexecuted++; continue; }
    const runtime = js.newRuntime();
    try {
      runtime.setMemoryLimit(8 * 1024 * 1024);
      runtime.setMaxStackSize(256 * 1024);
      const sampleDeadline = Math.min(deadline, performance.now() + 100);
      runtime.setInterruptHandler(() => performance.now() >= sampleDeadline);
      const ctx = runtime.newContext({ intrinsics: { BaseObjects: true, Eval: true, JSON: true, RegExp: true } });
      try {
        const input = JSON.stringify(JSON.stringify(facts));
        const response = ctx.evalCode(`"use strict"; const sample = JSON.parse(${input}); (${predicate}\n)(sample);`, "trace-predicate.js");
        if (response.error) { response.error.dispose(); counts.errors++; continue; }
        try {
          const type = ctx.typeof(response.value);
          if (type === "boolean") {
            if (ctx.eq(response.value, ctx.true)) counts.passed++;
            else { counts.counterexamples++; if (counterexample_refs.length < 3) counterexample_refs.push(ref); }
          } else if (ctx.eq(response.value, ctx.null)) counts.not_applicable++;
          else counts.errors++;
        } finally { response.value.dispose(); }
      } finally { ctx.dispose(); }
    } finally { runtime.dispose(); }
  }
  return { ...counts, counterexample_refs, elapsed_ms: Math.ceil(performance.now() - started),
    predicate_sha256: createHash("sha256").update(predicate).digest("hex") };
}

export function traceFacts(record: Record<string, unknown>, keys: readonly string[]) {
  return Object.fromEntries(keys.flatMap(key => {
    const value = record[key];
    return value === null || typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))
      || (typeof value === "string" && value.length <= 160) ? [[key, value]] : [];
  }));
}
