import ast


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


def _workspace_decorated_functions(tree, code):
    """Find authored functions and imports. The caller owns its signature and binding contract."""
    imports = [ast.get_source_segment(code, node) for node in tree.body if isinstance(node, (ast.Import, ast.ImportFrom))]
    for node in tree.body:
        if not isinstance(node, ast.FunctionDef):
            continue
        decorators = [item for item in node.decorator_list
                      if isinstance(item, ast.Name) and item.id == "tool"
                      or isinstance(item, ast.Call) and isinstance(item.func, ast.Name) and item.func.id == "tool"]
        if decorators:
            yield node, decorators, imports
