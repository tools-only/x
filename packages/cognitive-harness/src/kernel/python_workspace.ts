import { mkdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { PythonKernel } from "../pi_task_python_kernel.ts";
import { TASK_PYTHON_FORMAT, taskPythonLimits, type TaskPythonRuntime } from "../pi_task_python.ts";
import { workspacePythonSource } from "../workspace_tool_bridge.ts";

/** Only trusted kernel files and this run's scratch directory enter the guest mount namespace. */
export function createWorkspaceKernel(scratch: string, distro?: string) {
  mkdirSync(scratch, { recursive: true });
  const core = fileURLToPath(new URL("../", import.meta.url));
  const linuxPath = (path: string) => {
    if (process.platform !== "win32") return path;
    if (!distro) throw Error("python_workspace on Windows requires a configured WSL distribution");
    const converted = spawnSync("wsl.exe", ["-d", distro, "--", "wslpath", "-a", "-u", path.replaceAll("\\", "/")], { encoding: "utf8", windowsHide: true, timeout: 10000 });
    if (converted.status !== 0) throw Error("cannot resolve sandbox path");
    return converted.stdout.trim();
  };
  const command = process.platform === "win32" ? "wsl.exe" : "bwrap";
  const prefix = process.platform === "win32" ? ["-d", distro!, "--", "bwrap"] : [];
  const base = [...prefix, "--unshare-net", "--unshare-pid", "--die-with-parent", "--new-session",
    "--ro-bind", "/usr", "/usr", "--ro-bind", "/bin", "/bin", "--ro-bind", "/lib", "/lib", "--ro-bind", "/lib64", "/lib64",
    "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp", "--dir", "/kernel",
    "--ro-bind", linuxPath(resolve(core, "pi_task_python_kernel.py")), "/kernel/pi_task_python_kernel.py",
    "--ro-bind", linuxPath(resolve(core, "pi_task_python_runtime.py")), "/kernel/pi_task_python_runtime.py",
    "--bind", linuxPath(scratch), "/scratch", "--chdir", "/scratch", "--clearenv", "--setenv", "PATH", "/usr/bin:/bin",
    "--", "/usr/bin/python3", "-I"];
  const probe = () => {
    const result = spawnSync(command, [...base, "/kernel/pi_task_python_runtime.py", "--check"], { encoding: "utf8", windowsHide: true, timeout: 15000, maxBuffer: 16384 });
    if (result.status !== 0) throw Error(`isolated Python unavailable: ${result.stderr.slice(0, 500)}`);
    const response = JSON.parse(result.stdout);
    if (!response.ok) throw Error(String(response.error));
    return response.runtime as TaskPythonRuntime;
  };
  const runtime = probe();
  const limits = taskPythonLimits({ timeout_ms: 5000 });
  const kernel = new PythonKernel({ format: TASK_PYTHON_FORMAT, source: workspacePythonSource(), limits, effective_limits: limits, runtime },
    { command, args: [...base, "/kernel/pi_task_python_kernel.py"], check() {
      if (JSON.stringify(probe()) !== JSON.stringify(runtime)) throw Error("workspace Python runtime changed");
    } }, true);
  return { kernel, runtime };
}
