import { join } from "node:path";
import * as core from "../packages/cognitive-harness/src/index.ts";

export function createToyDriver(root: string) {
  const kernels: core.PythonKernel[] = [];
  const adapter: core.DomainAdapter = {
    domainId: "toy",
    describe: () => ({ taskPrompt: "Double each input value", nativeTools: ["submit_answer"], unitName: "item", budgets: {} }),
    onInput: raw => [{ unitId: 0, actor: "task", kind: "input", payload: { raw } }],
    onReceipt: raw => [{ unitId: (raw as { unitId: number }).unitId, actor: "system", kind: "receipt", provenance: "evaluator", payload: { raw } }],
    closeUnit: raw => raw as core.UnitOutcome,
  };
  const openRun = (name: string, trialWindow = 1) => {
    const limits = core.taskPythonLimits({ timeout_ms: 3000 });
    const kernel = new core.PythonKernel({ format: core.TASK_PYTHON_FORMAT, source: core.workspacePythonSource(), limits,
      effective_limits: limits, runtime: core.taskPythonRuntimeIdentity() });
    kernels.push(kernel);
    return core.createSelfEvolutionSystem({ adapter, runDir: join(root, name), storeDir: join(root, "library"), trialWindow,
      runTool: async (item, args) => {
        const result = (await kernel.run({ invoke: { name: item.name, source: item.body, args } }, async () => ({ error: "host access disabled" }))).result;
        if (result.error) throw Error(result.error);
        return result.value;
      } });
  };
  return {
    openRun,
    async submit(system: core.SelfEvolutionSystem, unitId: number, values: number[], answer: number[]) {
      const valid = answer.length === values.length && answer.every((value, index) => value === values[index] * 2);
      await system.receipt({ unitId, values, answer, valid });
      return system.close({ unitId, valid, done: true, failures: valid ? 0 : 1, score: valid ? 1 : 0,
        provenance: "evaluator", summary: valid ? "correct" : "incorrect" });
    },
    close() { for (const kernel of kernels) kernel.close(); },
  };
}
