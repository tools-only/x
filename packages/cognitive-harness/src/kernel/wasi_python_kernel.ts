import { Worker } from "node:worker_threads";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { TaskPythonError, taskPythonRuntimeIdentity, type ValidatedTaskPythonProgram } from "../pi_task_python.ts";
import type { KernelMetrics, KernelRequest } from "../pi_task_python_kernel.ts";

const require = createRequire(import.meta.url);
const wasm = resolve(require.resolve("@antonz/python-wasi"), "../python.wasm");
const kernelSource = readFileSync(fileURLToPath(new URL("./wasi_python_kernel.py", import.meta.url)), "utf8");
type Cell = { resolve(value: { result: any; metrics: KernelMetrics }): void; reject(error: Error): void; onRequest(request: KernelRequest): Promise<unknown> };

export class WasiPythonKernel {
  private worker?: Worker;
  private ioDir?: string;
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
      if (!this.ioDir) this.ioDir = mkdtempSync(join(tmpdir(), "harness-wasi-"));
      let worker = this.worker;
      if (!worker) {
        worker = new Worker(new URL("./wasi_python_worker.ts", import.meta.url), {
          workerData: { wasm, scratch: this.scratch, kernelSource, ioDir: this.ioDir },
          execArgv: ["--experimental-transform-types"],
        });
        worker.once("exit", () => { if (this.worker === worker) this.worker = undefined; });
        this.worker = worker;
      }
      worker.ref();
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
            worker!.off("message", onMessage);
            worker!.off("error", onError);
            worker!.off("exit", onExit);
            if (error) rejectResult(error); else resolveResult(value);
          };
          const timer = setTimeout(() => { this.kill("Python calculation exceeded timeout_ms"); finish(new TaskPythonError("timeout", "Python calculation exceeded timeout_ms")); }, this.program.effective_limits.timeout_ms);
          const abort = () => { this.kill("Python calculation cancelled"); finish(new TaskPythonError("cancelled", "Python calculation cancelled")); };
          const onError = (error: unknown) => finish(new TaskPythonError("environment_unavailable", error instanceof Error ? error.message : String(error)));
          const onExit = (code: number) => {
            if (!settled) finish(new TaskPythonError("environment_unavailable", `WASI worker exited before returning a result (code ${code})`));
          };
          const onMessage = (message: any) => {
            if (message.error) { finish(new TaskPythonError("runtime_error", message.error)); return; }
            if (!message.frames) return;
            const frames = message.frames as any[];
            const requests = frames.filter(frame => frame.event === "request");
            const nextRequest = (index: number) => {
              const frame = requests[index];
              if (!frame) return;
              void _onRequest(frame.data).then(() => {
                if (index + 1 < requests.length) nextRequest(index + 1);
              }, error => finish(new TaskPythonError("runtime_error", String((error as Error)?.message ?? error))));
            };
            nextRequest(0);
            const done = frames.find(frame => frame.event === "done");
            if (done) finish(undefined, { result: done.result, metrics: done.metrics, fresh: true,
              ...(previousExit ? { previousExit } : {}), startup_ms: Math.round(performance.now() - started) });
            else finish(new TaskPythonError("runtime_error", frames.find(frame => frame.event === "dead")?.error ?? message.stderr ?? "WASI kernel returned no result"));
          };
          signal?.addEventListener("abort", abort, { once: true });
          worker!.on("error", onError);
          worker!.on("exit", onExit);
          worker!.on("message", onMessage);
          worker!.postMessage({ id: 1, input: JSON.stringify({ source: this.program.source }) + "\n" + JSON.stringify({ type: "cell", request }) + "\n" });
        });
      } finally {
        this.busy = false;
        try { worker.unref(); } catch { /* already terminated */ }
      }
      return result;
    };
    const result = this.chain.then(go, go);
    this.chain = result.catch(() => undefined);
    return result;
  }
  kill(reason = "the kernel was stopped") {
    this.lastExit = reason;
    const worker = this.worker;
    this.worker = undefined;
    if (worker) void worker.terminate();
    if (this.ioDir) {
      rmSync(this.ioDir, { recursive: true, force: true });
      this.ioDir = undefined;
    }
  }
  close() { this.kill("the kernel was closed"); }
}
