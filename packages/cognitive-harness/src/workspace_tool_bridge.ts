import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { taskPythonRuntimeIdentity, type TaskPythonRuntime } from "./pi_task_python.ts";
import { defaultLayerForCarrier, isCapabilityLayer, toCanonicalScope } from "./capability_model.ts";
import { TOOL_ROLES } from "./layered_orchestration_contract.ts";
import { LayeredComponents, normalizeComponentName, type Component } from "./arc_layered_components.ts";
export type WorkspaceToolRequest = { t: string; name?: unknown; source?: unknown; scope?: unknown; layer?: unknown; role?: unknown; readonly?: unknown };
const PYTHON_TOOL_AST_CHECK = [
  "import ast, sys",
  "name = sys.argv[1]",
  "try:",
  "    tree = ast.parse(sys.stdin.read())",
  "except SyntaxError as exc:",
  "    sys.stderr.write(f'invalid Python tool {name!r}: SyntaxError at line {exc.lineno}: {exc.msg}\\n')",
  "    sys.exit(1)",
  "top_fns = [node for node in tree.body if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef))]",
  "entries = [node for node in top_fns if node.name == name]",
  "if not entries:",
  "    found = [node.name for node in top_fns]",
  "    sys.stderr.write(f'invalid Python tool {name!r}: body must define a top-level synchronous function named {name!r} taking one dict argument (def {name}(args): ...); found top-level functions: {found}\\n')",
  "    sys.exit(1)",
  "if len(entries) != 1:",
  "    sys.stderr.write(f'invalid Python tool {name!r}: expected exactly one top-level function named {name!r} (found {len(entries)})\\n')",
  "    sys.exit(1)",
  "fn = entries[0]",
  "if isinstance(fn, ast.AsyncFunctionDef):",
  "    sys.stderr.write(f'invalid Python tool {name!r}: must be synchronous (use def {name}(args):, not async def)\\n')",
  "    sys.exit(1)",
  "pos = list(fn.args.posonlyargs) + list(fn.args.args)",
  "min_pos = len(pos) - len(fn.args.defaults)",
  "max_pos = float('inf') if fn.args.vararg is not None else len(pos)",
  "req_kw = [a.arg for a, d in zip(fn.args.kwonlyargs, fn.args.kw_defaults) if d is None]",
  "if not (min_pos <= 1 <= max_pos) or req_kw:",
  "    sys.stderr.write(f\"invalid Python tool {name!r}: function must be callable with one dict argument as 'def {name}(args): ...' (got min_positional={min_pos}, max_positional={max_pos}, required_kwonly={req_kw}; pack extra options into the single args dict)\\n\")",
  "    sys.exit(1)",
].join("\n");

const PYTHON_LIBRARY_AST_CHECK = [
  "import ast, sys",
  "name = sys.argv[1]",
  "try:",
  "    tree = ast.parse(sys.stdin.read())",
  "except SyntaxError as exc:",
  "    sys.stderr.write(f'invalid Python library {name!r}: SyntaxError at line {exc.lineno}: {exc.msg}\\n')",
  "    sys.exit(1)",
  "public = [node.name for node in tree.body if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)) and not node.name.startswith('_')]",
  "if not public:",
  "    sys.stderr.write(f'invalid Python library {name!r}: must define at least one public top-level function or class\\n')",
  "    sys.exit(1)",
].join("\n");

export function validatePythonTool(name: string, source: string, role?: string): void {
  const script = role === "library" ? PYTHON_LIBRARY_AST_CHECK : PYTHON_TOOL_AST_CHECK;
  for (const bin of ["python", "python3"]) {
    const checked = spawnSync(bin, ["-I", "-c", script, name],
      { input: source, encoding: "utf8", timeout: 5000, windowsHide: true });
    if ((checked.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") continue;
    if (checked.status !== 0) {
      throw Error((checked.stderr || checked.error?.message || "invalid Python tool").trim().slice(0, 500));
    }
    return;
  }
  throw Error("invalid Python tool: python interpreter not found");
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
  // A model that names a tool "Parse-Sample" is expressing intent; the separator is a serialization
  // detail of the host, so it is normalized instead of rejected.
  const name = normalizeComponentName(request.name), source = String(request.source ?? "");
  if (!/^[a-z][a-z0-9_]{0,40}$/.test(name)) throw new Error("invalid tool name");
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
