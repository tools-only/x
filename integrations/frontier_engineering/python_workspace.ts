import { resolve } from "node:path";
import { createWorkspaceKernel as createCoreWorkspace } from "../../packages/cognitive-harness/src/kernel/python_workspace.ts";

export function createWorkspaceKernel(root: string) {
  return createCoreWorkspace(resolve(root, "harness", "python-scratch"), process.env.FRONTIER_CHECK_WSL_DISTRO);
}
