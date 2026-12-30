import ast
import builtins
import dis


def _workspace_tool_options(scope=None, layer=None, role=None, legacy=False):
    aliases = {"local": "level", "episode": "level", "run": "game"} if legacy else {"episode": "local"}
    scope = aliases.get(scope, scope)
    allowed = (None, "level", "game") if legacy else ("local", "run")
    if scope not in allowed:
        raise ValueError("invalid @tool scope")
    if layer is not None and layer not in ("L1", "L2", "L3", "L4", "L5"):
        raise ValueError("invalid @tool layer")
    if role not in (None, "digest", "checker", "preflight"):
        raise ValueError("invalid @tool role")
    return scope, layer, role


def _workspace_imports(tree, code):
    return [ast.get_source_segment(code, node) for node in tree.body if isinstance(node, (ast.Import, ast.ImportFrom))]


def _workspace_tool_candidate(tree, code, node, tool, scope="run", layer=None, role=None, stacked=False):
    """Validate one decorated entry point and return the (name, source, scope, layer, role) it publishes."""
    pos = list(node.args.posonlyargs) + list(node.args.args)
    min_pos = len(pos) - len(node.args.defaults)
    max_pos = float("inf") if node.args.vararg is not None else len(pos)
    req_kw = [a.arg for a, d in zip(node.args.kwonlyargs, node.args.kw_defaults) if d is None]
    if stacked or isinstance(node, ast.AsyncFunctionDef) or not (min_pos <= 1 <= max_pos) or req_kw:
        raise ValueError(
            f"@tool {node.name!r} must be a synchronous function callable with one dict argument: def {node.name}(args): ..."
        )
    scope, layer, role = _workspace_tool_options(scope, layer, role)
    # Bundle only same-cell plain helpers reachable from this entry.
    helpers = {item.name: item for item in tree.body
               if isinstance(item, ast.FunctionDef) and not item.decorator_list and item.name != node.name}
    needed = set()
    pending = [node]
    for function_node in pending:
        referenced = {item.id for item in ast.walk(function_node) if isinstance(item, ast.Name) and isinstance(item.ctx, ast.Load)}
        for helper_name in sorted(referenced & helpers.keys() - needed):
            needed.add(helper_name)
            pending.append(helpers[helper_name])
    helper_source = [ast.get_source_segment(code, item) for item in tree.body
                     if isinstance(item, ast.FunctionDef) and item.name in needed]
    imports = _workspace_imports(tree, code)
    source = "\n".join(item for item in imports if item) + "\n" + "\n".join([*helper_source, ast.get_source_segment(code, node)])
    isolated = {"__name__": "__candidate__", "tool": tool}
    exec(compile(source, "<candidate>", "exec"), isolated)
    function = isolated[node.name]
    available = set(function.__globals__)
    code_objects = [function.__code__, *(isolated[name].__code__ for name in needed)]
    for compiled in code_objects:
        code_objects.extend(value for value in compiled.co_consts if isinstance(value, type(compiled)))
    unresolved = {instruction.argval for compiled in code_objects for instruction in dis.get_instructions(compiled)
                  if instruction.opname in ("LOAD_GLOBAL", "LOAD_NAME")
                  and instruction.argval not in available and not hasattr(builtins, instruction.argval)}
    if unresolved:
        raise ValueError("unresolved tool dependencies: " + ", ".join(sorted(unresolved)))
    return node.name, source, scope, layer, role


def _workspace_decorated_functions(tree, code):
    """Find authored functions and imports. The caller owns its signature and binding contract."""
    imports = _workspace_imports(tree, code)
    for node in tree.body:
        if not isinstance(node, ast.FunctionDef):
            continue
        decorators = [item for item in node.decorator_list
                      if isinstance(item, ast.Name) and item.id == "tool"
                      or isinstance(item, ast.Call) and isinstance(item.func, ast.Name) and item.func.id == "tool"]
        if decorators:
            yield node, decorators, imports
