import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { taskPythonRuntimeIdentity, type TaskPythonRuntime } from "./pi_task_python.ts";
import { defaultLayerForCarrier, isCapabilityLayer, toCanonicalScope } from "./capability_model.ts";
import { TOOL_ROLES } from "./layered_orchestration_contract.ts";
import { LayeredComponents, type Component } from "./arc_layered_components.ts";
export type WorkspaceToolRequest = { t: string; name?: unknown; source?: unknown; scope?: unknown; layer?: unknown; role?: unknown; readonly?: unknown };
export function validatePythonTool(name: string, source: string): void {
  const checked = spawnSync("python", ["-I", "-c", "import ast,sys; tree=ast.parse(sys.stdin.read()); entries=[node for node in tree.body if isinstance(node,(ast.FunctionDef,ast.AsyncFunctionDef)) and node.name==sys.argv[1]]; assert len(entries)==1 and isinstance(entries[0],ast.FunctionDef) and len(entries[0].args.args)+len(entries[0].args.posonlyargs)==1 and not entries[0].args.kwonlyargs and not entries[0].args.vararg and not entries[0].args.kwarg, 'expected one synchronous Python function with one input argument'", name],
    { input: source, encoding: "utf8", timeout: 5000, windowsHide: true });
  if (checked.status !== 0) throw Error((checked.stderr || checked.error?.message || "invalid Python tool").slice(0, 400));
}

export function workspaceToolAstSource(): string {
  return readFileSync(new URL("./workspace_tool_ast.py", import.meta.url), "utf8");
}

export function workspacePythonSource(): string {
  return workspaceToolAstSource() + "\n" + readFileSync(new URL("./workspace_tool_bridge.py", import.meta.url), "utf8");
}

export function workspaceToolBindings(items: Component[]): Array<{ name: string; source: string }> {
  const inactive = ["dormant", "quarantined", "semantic_suspect", "variant_broken", "contradicted"];
  return items.filter(item => !item.retired && !inactive.includes(item.status ?? ""))
    .map(item => ({ name: item.name, source: item.body }));
}

export function workspaceToolCandidate(request: WorkspaceToolRequest, options: { runtime?: TaskPythonRuntime } = {}) {
  if (request.t !== "publish_tool") throw new Error("unsupported workspace request");
  const name = String(request.name ?? ""), source = String(request.source ?? "");
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error("invalid tool name");
  const scope: "local" | "run" | undefined = request.scope === "episode" ? "local" : request.scope === "local" || request.scope === "run" ? request.scope : undefined;
  if (!scope) throw new Error("invalid tool scope");
  const layer = request.layer ?? defaultLayerForCarrier("tool");
  if (!isCapabilityLayer(layer)) throw new Error("invalid tool layer");
  const role = request.role === "" || request.role === null ? undefined : request.role;
  if (role !== undefined && !(TOOL_ROLES as readonly string[]).includes(String(role))) throw new Error("invalid tool role");
  const readonlyFlag = request.readonly === true;
  const runtime = options.runtime ?? taskPythonRuntimeIdentity();
  const note = `${createHash("sha256").update(source).digest("hex")}:${JSON.stringify(runtime)}`;
  return { kind: "tool" as const, name, body: source, scope, layer, summary: "Agent-authored workspace tool",
    host: { binding_state: "bound" as const, binding_note: note, auto_scope: { workspace: true, ...(role ? { role } : {}), ...(readonlyFlag ? { readonly: true } : {}) } } };
}

export function publishWorkspaceTool(store: LayeredComponents, request: WorkspaceToolRequest, options: { runtime?: TaskPythonRuntime } = {}) {
  const candidate = workspaceToolCandidate(request, options);
  const { name, body: source, scope, layer, host } = candidate;
  const note = host.binding_note, role = host.auto_scope.role, readonlyFlag = host.auto_scope.readonly;
  const previous = store.current("tool", name);
  if (previous?.body === source && previous._host?.binding_note === note && !previous.retired
      && toCanonicalScope(previous.scope ?? "run") === scope && previous.layer === layer
      && previous._host?.auto_scope?.role === role && previous._host?.auto_scope?.readonly === readonlyFlag) return { unchanged: true, item: previous };
  const item = store.reflect(previous ? "revise" : "add", "tool", name, source, "Agent-authored workspace tool", undefined, undefined,
    { scope, layer, _host: { binding_state: "bound", binding_note: note, auto_scope: { workspace: true, ...(role ? { role } : {}), ...(readonlyFlag ? { readonly: true } : {}) } } });
  return { unchanged: false, item };
}
