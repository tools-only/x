import { parentPort, workerData } from "node:worker_threads";
import { WASI } from "node:wasi";
import { mkdtempSync, readFileSync, writeFileSync, openSync, closeSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const port = parentPort!;
const { wasm, scratch, kernelSource } = workerData as { wasm: string; scratch: string; kernelSource: string };
let module: WebAssembly.Module;
port.on("message", async (message: { id: number; input: string }) => {
  const io = mkdtempSync(join(tmpdir(), "harness-wasi-"));
  const input = join(io, "stdin"), output = join(io, "stdout"), error = join(io, "stderr");
  try {
    module ??= await WebAssembly.compile(readFileSync(wasm));
    writeFileSync(join(io, "wasi_python_kernel.py"), kernelSource);
    writeFileSync(input, message.input);
    const fds = [openSync(input, "r"), openSync(output, "w"), openSync(error, "w")];
    try {
      const wasi = new WASI({ version: "preview1", args: ["python", "/kernel/wasi_python_kernel.py"], env: {}, preopens: { "/scratch": scratch, "/kernel": io }, stdin: fds[0]!, stdout: fds[1]!, stderr: fds[2]!, returnOnExit: true });
      const instance = await WebAssembly.instantiate(module, { wasi_snapshot_preview1: wasi.wasiImport });
      wasi.start(instance);
    } finally { fds.forEach(closeSync); }
    const lines = readFileSync(output, "utf8").trim().split("\n");
    const stderr = readFileSync(error, "utf8");
    const frames = lines.filter(Boolean).map(line => JSON.parse(line));
    const done = frames.find(frame => frame.event === "done");
    if (done?.requests) frames.splice(frames.indexOf(done), 0, ...done.requests);
    port.postMessage({ id: message.id, frames, stderr });
  } catch (cause) {
    port.postMessage({ id: message.id, error: String((cause as Error)?.message ?? cause) });
  } finally {
    rmSync(io, { recursive: true, force: true });
  }
});
