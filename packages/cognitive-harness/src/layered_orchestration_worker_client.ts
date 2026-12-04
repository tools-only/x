import { Worker } from "node:worker_threads";
export function policyWorker<T>(data: unknown, timeoutMs: number | null, signal?: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(Error("orchestration aborted"));
    const worker = new Worker(new URL("./layered_orchestration_worker.ts", import.meta.url), {
      workerData: data, resourceLimits: { maxOldGenerationSizeMb: 128, stackSizeMb: 4 },
    });
    let done = false;
    const finish = (error?: Error, value?: T) => {
      if (done) return;
      done = true;
      clearTimeout(timer); signal?.removeEventListener("abort", abort);
      void worker.terminate().then(() => error ? reject(error) : resolve(value!));
    };
    const abort = () => finish(Error("orchestration aborted"));
    const timer = timeoutMs === null ? undefined : setTimeout(() => finish(Error("orchestration worker timeout")), timeoutMs);
    signal?.addEventListener("abort", abort, { once: true });
    worker.once("error", error => finish(error instanceof Error ? error : Error(String(error))));
    worker.once("exit", code => { if (!done) finish(Error(`orchestration worker exited ${code}`)); });
    worker.once("message", message => {
      if (signal?.aborted) return abort();
      if (message.error) finish(Error(message.error)); else finish(undefined, message.value);
    });
    if (signal?.aborted) abort();
  });
}
