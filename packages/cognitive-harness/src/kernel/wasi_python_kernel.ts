import { Worker } from "node:worker_threads";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { readFileSync } from "node:fs";
import { TaskPythonError, taskPythonRuntimeIdentity, type ValidatedTaskPythonProgram } from "../pi_task_python.ts";
import type { KernelMetrics, KernelRequest } from "../pi_task_python_kernel.ts";

const require = createRequire(import.meta.url);
const wasm = resolve(require.resolve("@antonz/python-wasi"), "../python.wasm");
const kernelSource = readFileSync(fileURLToPath(new URL("./wasi_python_kernel.py", import.meta.url)), "utf8");
type Cell = { resolve(value: { result: any; metrics: KernelMetrics }): void; reject(error: Error): void; onRequest(request: KernelRequest): Promise<unknown> };

export class WasiPythonKernel {
  private worker?: Worker;
  private busy = false;
  private chain: Promise<unknown> = Promise.resolve();
  lastExit?: string;

  constructor(private program: ValidatedTaskPythonProgram, private scratch: string) {
    const runtime = taskPythonRuntimeIdentity();
    if (program.runtime.python_version !== runtime.python_version) throw new TaskPythonError("environment_unavailable", "WASI Python version does not match the validated runtime");
  }
  get alive() { return Boolean(this.worker); }
  prewarm() {}

  run(request: Record<string, unknown>, _onRequest: Cell["onRequest"], signal?: AbortSignal):
    Promise<{ result: any; metrics: KernelMetrics; fresh: boolean; previousExit?: string }> {
    const go = async () => {
      if (signal?.aborted) throw new TaskPythonError("cancelled", "Python calculation cancelled");
      if (Buffer.byteLength(JSON.stringify(request)) > this.program.effective_limits.input_bytes)
        throw new TaskPythonError("invalid_input", "Kernel request exceeds input_bytes");
      const previousExit = this.lastExit;
      const worker = new Worker(new URL("./wasi_python_worker.ts", import.meta.url), { workerData: { wasm, scratch: this.scratch, kernelSource }, execArgv: ["--experimental-transform-types"] });
      this.worker = worker;
      this.busy = true;
      const started = performance.now();
      let result: any;
      try {
        result = await new Promise<any>((resolveResult, rejectResult) => {
        let settled = false;
        const finish = (error?: TaskPythonError, value?: unknown) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          signal?.removeEventListener("abort", abort);
          if (error) rejectResult(error); else resolveResult(value);
        };
        const timer = setTimeout(() => { void worker.terminate(); finish(new TaskPythonError("timeout", "Python calculation exceeded timeout_ms")); }, this.program.effective_limits.timeout_ms);
        const abort = () => { void worker.terminate(); finish(new TaskPythonError("cancelled", "Python calculation cancelled")); };
        signal?.addEventListener("abort", abort, { once: true });
        worker.once("error", (error: unknown) => finish(new TaskPythonError("environment_unavailable", error instanceof Error ? error.message : String(error))));
        worker.once("exit", code => {
          if (!settled) finish(new TaskPythonError("environment_unavailable", `WASI worker exited before returning a result (code ${code})`));
        });
        worker.on("message", message => {
          if (message.error) { finish(new TaskPythonError("runtime_error", message.error)); return; }
          if (!message.frames) return;
          const frames = message.frames as any[];
          const requests = frames.filter(frame => frame.event === "request");
          const nextRequest = (index: number) => {
            const frame = requests[index];
            if (!frame) return;
            void _onRequest(frame.data).then(data => {
              if (index + 1 < requests.length) nextRequest(index + 1);
            }, error => finish(new TaskPythonError("runtime_error", String((error as Error)?.message ?? error))));
          };
          nextRequest(0);
          const done = frames.find(frame => frame.event === "done");
          if (done) finish(undefined, { result: done.result, metrics: done.metrics, fresh: true,
            ...(previousExit ? { previousExit } : {}), startup_ms: Math.round(performance.now() - started) });
          else finish(new TaskPythonError("runtime_error", frames.find(frame => frame.event === "dead")?.error ?? message.stderr ?? "WASI kernel returned no result"));
        });
        worker.postMessage({ id: 1, input: JSON.stringify({ source: this.program.source }) + "\n" + JSON.stringify({ type: "cell", request }) + "\n" });
        });
      } finally {
        this.busy = false;
        if (this.worker === worker) this.worker = undefined;
      }
      return result;
    };
    const result = this.chain.then(go, go);
    this.chain = result.catch(() => undefined);
    return result;
  }
  kill(reason = "the kernel was stopped") { this.lastExit = reason; void this.worker?.terminate(); this.worker = undefined; }
  close() { this.kill("the kernel was closed"); }
}
