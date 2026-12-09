import { WASI } from "node:wasi";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const wasm = resolve(require.resolve("@antonz/python-wasi"), "../python.wasm");
const script = fileURLToPath(new URL("./wasi_python_kernel.py", import.meta.url));
const scratch = process.argv[2];
const wasi = new WASI({ version: "preview1", args: ["python", script], env: {}, preopens: { "/scratch": scratch }, returnOnExit: true });
try {
  const module = await WebAssembly.compile(readFileSync(wasm));
  const instance = await WebAssembly.instantiate(module, { wasi_snapshot_preview1: wasi.wasiImport });
  process.exitCode = wasi.start(instance);
} catch (error) {
  process.stderr.write(String(error));
  process.exitCode = 1;
}
