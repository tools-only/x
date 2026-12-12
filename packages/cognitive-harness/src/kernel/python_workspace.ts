import { mkdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { PythonKernel } from "../pi_task_python_kernel.ts";
import { WasiPythonKernel } from "./wasi_python_kernel.ts";
import { TASK_PYTHON_FORMAT, taskPythonLimits, taskPythonRuntimeIdentity, type TaskPythonRuntime } from "../pi_task_python.ts";
import { workspacePythonSource } from "../workspace_tool_bridge.ts";

/** Only trusted kernel files and this run's scratch directory enter the guest mount namespace. */
export function createWorkspaceKernel(scratch: string, distro?: string, wasi = false) {
  mkdirSync(scratch, { recursive: true });
  const limits = taskPythonLimits({ timeout_ms: 5000 });
  if (wasi) {
    const runtime = taskPythonRuntimeIdentity();
    const kernel = new WasiPythonKernel({ format: TASK_PYTHON_FORMAT, source: workspacePythonSource(), limits, effective_limits: limits, runtime }, resolve(scratch));
    return { kernel, runtime };
  }
  const core = fileURLToPath(new URL("../", import.meta.url));
  let command = "";
  let base: string[] = [];
  const native = process.platform === "win32" && !distro;
  if (native) {
    const sandbox = process.env.HARNESS_WINDOWS_SANDBOX;
    const python = process.env.HARNESS_WINDOWS_PYTHON;
    if (!sandbox || !python) throw Error("native Windows workspace requires HARNESS_WINDOWS_SANDBOX and HARNESS_WINDOWS_PYTHON");
    const denied: unknown = JSON.parse(process.env.HARNESS_WORKSPACE_DENY_PATHS ?? "[]");
    if (!Array.isArray(denied) || denied.some(path => typeof path !== "string" || !path)) {
      throw Error("HARNESS_WORKSPACE_DENY_PATHS must be a JSON array of paths");
    }
    const permissions = new Map([[":root", "read"], [resolve(scratch).replaceAll("\\", "/"), "write"]]);
    for (const path of denied) permissions.set(resolve(path).replaceAll("\\", "/"), "none");
    const rules = `{${Array.from(permissions, ([path, access]) => `${JSON.stringify(path)}=${JSON.stringify(access)}`).join(", ")}}`;
    const environment = ["PATH", "SYSTEMROOT", "WINDIR", "TEMP", "TMP", "USERPROFILE", "LOCALAPPDATA", "PROGRAMDATA", "COMSPEC"];
    const launch = `import os,subprocess,sys; env={k:v for k,v in os.environ.items() if k.upper() in ${JSON.stringify(environment)}}; sys.exit(subprocess.call(sys.argv[1:],env=env))`;
    command = python;
    base = ["-I", "-c", launch, sandbox, "sandbox", "-C", resolve(scratch), "-P", "harness-workspace",
      "-c", `permissions.harness-workspace.filesystem=${rules}`, "-c", "permissions.harness-workspace.network.enabled=false",
      "-c", 'windows.sandbox="elevated"', "--", python, "-I"];
  }
  const linuxPath = (path: string) => {
    if (process.platform !== "win32") return path;
    if (!distro) throw Error("python_workspace on Windows requires a configured WSL distribution");
    const converted = spawnSync("wsl.exe", ["-d", distro, "--", "wslpath", "-a", "-u", path.replaceAll("\\", "/")], { encoding: "utf8", windowsHide: true, timeout: 10000 });
    if (converted.status !== 0) throw Error("cannot resolve sandbox path");
    return converted.stdout.trim();
  };
  if (!native) {
  command = process.platform === "win32" ? "wsl.exe" : "bwrap";
  const prefix = process.platform === "win32" ? ["-d", distro!, "--", "bwrap"] : [];
  base = [...prefix, "--unshare-net", "--unshare-pid", "--die-with-parent", "--new-session",
    "--ro-bind", "/usr", "/usr", "--ro-bind", "/bin", "/bin", "--ro-bind", "/lib", "/lib", "--ro-bind", "/lib64", "/lib64",
    "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp", "--dir", "/kernel",
    "--ro-bind", linuxPath(resolve(core, "pi_task_python_kernel.py")), "/kernel/pi_task_python_kernel.py",
    "--ro-bind", linuxPath(resolve(core, "pi_task_python_runtime.py")), "/kernel/pi_task_python_runtime.py",
    "--bind", linuxPath(scratch), "/scratch", "--chdir", "/scratch", "--clearenv", "--setenv", "PATH", "/usr/bin:/bin",
    "--", "/usr/bin/python3", "-I"];
  }
  const guestFile = (name: string) => native ? resolve(core, name) : `/kernel/${name}`;
  const probe = () => {
    const result = spawnSync(command, [...base, guestFile("pi_task_python_runtime.py"), "--check"], { encoding: "utf8", windowsHide: true, timeout: 15000, maxBuffer: 16384 });
    if (result.status !== 0) throw Error(`isolated Python unavailable: ${String(result.error ?? result.stderr).slice(0, 500)}`);
    const response = JSON.parse(result.stdout);
    if (!response.ok) throw Error(String(response.error));
    return response.runtime as TaskPythonRuntime;
  };
  const runtime = probe();
  const kernel = new PythonKernel({ format: TASK_PYTHON_FORMAT, source: workspacePythonSource(), limits, effective_limits: limits, runtime },
    { command, args: [...base, guestFile("pi_task_python_kernel.py")], check() {
      if (JSON.stringify(probe()) !== JSON.stringify(runtime)) throw Error("workspace Python runtime changed");
    } }, true);
  return { kernel, runtime };
}
