import ast
import builtins
import contextlib
import dis
import io
import hashlib
import json
import traceback


_namespace = {"__name__": "__main__", "last_failed_cell": None}
_bound_names = set()
_invocations = []


def _bound(name, source):
    namespace = {"__name__": "__bound_tool__", "tool": tool}
    exec(compile(source, "<bound-tool>", "exec"), namespace)
    function = namespace[name]

    def invoke(args):
        evidence = {"name": name, "ok": False, "source_sha256": hashlib.sha256(source.encode("utf-8")).hexdigest()}
        _invocations.append(evidence)
        try:
            value = function(args)
            json.dumps(value, allow_nan=False)
            evidence["ok"] = True
            return value
        except BaseException as error:
            evidence["error"] = str(error)[:1200]
            raise
    return invoke


def tool(fn=None, *, scope="run", layer=None, role=None):
    _workspace_tool_options(scope, layer, role)
    return fn if fn is not None else lambda decorated: decorated


_namespace["tool"] = tool


class _Harness:
    def _call(self, op, **params):
        reply = _rpc({"t": "harness", "op": op, **params})
        if reply.get("error"):
            raise RuntimeError(reply["error"])
        return reply.get("result")

    def overview(self):
        return self._call("overview")

    def search(self, query, kind=None, limit=5):
        return self._call("search", query=query, kind=kind, limit=limit)

    def get(self, kind, name):
        return self._call("get", kind=kind, name=name)

    def run_skill(self, name, **kwargs):
        binding = self._call("skill_binding", name=name)
        outcome = _invoke({"name": binding["tool"], "source": binding["source"], "args": kwargs})
        self._call("skill_result", name=name, tool=binding["tool"], version=binding["version"],
                   ok=outcome.get("error") is None, error=outcome.get("error"))
        if outcome.get("error"):
            raise RuntimeError(outcome["error"])
        return outcome["value"]

    def consult(self, name, question, data=None):
        return self._call("consult", name=name, question=question, data=data)


_namespace["harness"] = _Harness()


def _invoke(request):
    namespace = {"__name__": "__bound_tool__", "tool": tool}
    try:
        exec(compile(request["source"], "<bound-tool>", "exec"), namespace)
        value = namespace[request["name"]](request["args"])
        json.dumps(value, allow_nan=False)
        return {"value": value, "error": None}
    except BaseException as error:
        return {"error": "".join(traceback.format_exception_only(type(error), error)).strip()[:1200]}


def _bundled_candidates(tree, code):
    """Top-level plain functions this cell defines, with a ready-to-publish source.

    Each entry bundles the same-cell plain helpers it references, exactly like a
    `@tool` entry, so `promote(name?)` can publish one without the agent pasting
    the code again. The runtime picks one when the agent passes no name.

    Candidates stay error-carrying rather than raising: a cell that merely defines
    a helper used by later cells must still run. `promote` returns any issue.
    """
    items = []
    helpers = {item.name: item for item in tree.body if isinstance(item, ast.FunctionDef) and not item.decorator_list}
    imports = [ast.get_source_segment(code, item) for item in tree.body if isinstance(item, (ast.Import, ast.ImportFrom))]
    for node in tree.body:
        if not isinstance(node, ast.FunctionDef) or node.decorator_list or node.name.startswith("_"):
            continue
        if node.name in _bound_names:
            continue
        pos = list(node.args.posonlyargs) + list(node.args.args)
        if pos and pos[0].arg in ("self", "cls"):
            continue
        params = [item.arg for item in pos]
        if node.args.vararg is not None:
            params.append("*" + node.args.vararg.arg)
        needed = set()
        pending = [node]
        for function_node in pending:
            referenced = {item.id for item in ast.walk(function_node) if isinstance(item, ast.Name) and isinstance(item.ctx, ast.Load)}
            for helper_name in sorted(referenced & helpers.keys() - needed):
                if helper_name == node.name:
                    continue
                needed.add(helper_name)
                pending.append(helpers[helper_name])
        body = [ast.get_source_segment(code, item) for item in tree.body
                if isinstance(item, ast.FunctionDef) and item.name in needed] + [ast.get_source_segment(code, node)]
        source = "\n".join(item for item in imports if item) + "\n" + "\n".join(item for item in body if item)
        issue = None
        if not (pos or node.args.vararg):
            issue = f"{node.name} must be callable with one dict argument: def {node.name}(args): ..."
        items.append({"name": node.name, "params": params, "source": source, **({"issue": issue} if issue else {})})
    return items


def _cell(request):
    if "invoke" in request:
        return _invoke(request["invoke"])
    if "sync" in request:
        request = request["sync"]
        for key in ("task", "public_events", "components"):
            if key in request:
                _namespace[key] = request[key]
        if "history" in request:
            _namespace["task_history"] = request["history"]
        return {"synced": request["sequence"]}
    _invocations.clear()
    _namespace.update(request.get("context", {}))
    code = request["code"]
    output = io.StringIO()
    published = []
    try:
        if "bindings" in request:
            bindings = request["bindings"]
            names = {item["name"] for item in bindings}
            for name in _bound_names - names:
                _namespace.pop(name, None)
            for item in bindings:
                _namespace[item["name"]] = _bound(item["name"], item["source"])
            _bound_names.clear()
            _bound_names.update(names)
        tree = ast.parse(code, "<python>")
        candidates = []
        for node, decorators, imports in _workspace_decorated_functions(tree, code):
            pos = list(node.args.posonlyargs) + list(node.args.args)
            min_pos = len(pos) - len(node.args.defaults)
            max_pos = float("inf") if node.args.vararg is not None else len(pos)
            req_kw = [a.arg for a, d in zip(node.args.kwonlyargs, node.args.kw_defaults) if d is None]
            if len(decorators) != 1 or isinstance(node, ast.AsyncFunctionDef) or not (min_pos <= 1 <= max_pos) or req_kw:
                raise ValueError(
                    f"@tool {node.name!r} must be a synchronous function callable with one dict argument: def {node.name}(args): ..."
                )
            scope = "run"
            role = None
            layer = None
            decorator = decorators[0]
            if isinstance(decorator, ast.Call):
                keywords = {keyword.arg: keyword.value for keyword in decorator.keywords}
                if decorator.args or len(keywords) != len(decorator.keywords) or set(keywords) - {"scope", "layer", "role"} \
                        or any(not isinstance(value, ast.Constant) for value in keywords.values()):
                    raise ValueError("@tool accepts only scope, layer and role keywords")
                scope = keywords.get("scope", ast.Constant(value="run")).value
                layer = keywords.get("layer", ast.Constant(value=None)).value
                role = keywords.get("role", ast.Constant(value=None)).value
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
            candidates.append((node.name, source, scope, layer, role))
        last = tree.body.pop() if tree.body and isinstance(tree.body[-1], ast.Expr) else None
        with contextlib.redirect_stdout(output), contextlib.redirect_stderr(output):
            exec(compile(tree, "<python>", "exec"), _namespace)
            for name, source, scope, layer, role in candidates:
                reply = _rpc({"t": "publish_tool", "name": name, "source": source, "scope": scope, "layer": layer, "role": role})
                if reply.get("error"):
                    raise RuntimeError(reply["error"])
                _bound_names.add(name)
                _namespace[name] = _bound(name, source)
                if reply.get("unchanged"):
                    continue
                published.append(name)
            value = eval(compile(ast.Expression(last.value), "<python>", "eval"), _namespace) if last else None
        if value is not None:
            output.write(repr(value))
        return {"text": output.getvalue()[:64000], "published": published, "invocations": list(_invocations),
                "candidates": _bundled_candidates(tree, code), "error": None}
    except BaseException as error:
        diagnostic = "".join(traceback.format_exception_only(type(error), error)).strip()[:1200]
        _namespace["last_failed_cell"] = {"code": code, "error": diagnostic}
        return {"text": output.getvalue()[:64000], "published": published, "invocations": list(_invocations),
                "candidates": [], "error": diagnostic}


_request = input
while _request is not None:
    _request = _rpc({"t": "done", "result": _cell(_request)})
