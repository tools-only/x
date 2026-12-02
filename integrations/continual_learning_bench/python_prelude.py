import ast
import builtins
import contextlib
import dis
import io
import json
import traceback


_namespace = {"__name__": "__main__"}
_bound_names = set()


def tool(fn=None, *, scope="run", role=None):
    if scope not in ("episode", "run"):
        raise ValueError("@tool scope must be episode or run")
    if role not in (None, "digest", "checker"):
        raise ValueError("@tool role must be digest or checker")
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


def _cell(request):
    if "invoke" in request:
        return _invoke(request["invoke"])
    if "sync" in request:
        request = request["sync"]
        _namespace["task"] = request["task"]
        _namespace["task_history"] = request["history"]
        _namespace["public_events"] = request["public_events"]
        _namespace["components"] = request["components"]
        return {"synced": request["sequence"]}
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
                namespace = {"__name__": "__bound_tool__", "tool": tool}
                exec(compile(item["source"], "<bound-tool>", "exec"), namespace)
                _namespace[item["name"]] = namespace[item["name"]]
            _bound_names.clear()
            _bound_names.update(names)
        tree = ast.parse(code, "<python>")
        candidates = []
        imports = [ast.get_source_segment(code, node) for node in tree.body if isinstance(node, (ast.Import, ast.ImportFrom))]
        for node in tree.body:
            if not isinstance(node, ast.FunctionDef):
                continue
            decorators = [item for item in node.decorator_list if isinstance(item, ast.Name) and item.id == "tool"
                          or isinstance(item, ast.Call) and isinstance(item.func, ast.Name) and item.func.id == "tool"]
            if not decorators:
                continue
            if len(decorators) != 1 or len(node.args.args) != 1 or node.args.vararg or node.args.kwarg or node.args.kwonlyargs:
                raise ValueError("@tool expects a synchronous function taking one argument")
            scope = "run"
            role = None
            decorator = decorators[0]
            if isinstance(decorator, ast.Call):
                keywords = {keyword.arg: keyword.value for keyword in decorator.keywords}
                if decorator.args or len(keywords) != len(decorator.keywords) or set(keywords) - {"scope", "role"} \
                        or any(not isinstance(value, ast.Constant) for value in keywords.values()):
                    raise ValueError("@tool accepts only scope and role keywords")
                scope = keywords.get("scope", ast.Constant(value="run")).value
                role = keywords.get("role", ast.Constant(value=None)).value
                if scope not in ("episode", "run") or role not in (None, "digest", "checker"):
                    raise ValueError("@tool scope/role is invalid")
            source = "\n".join(item for item in imports if item) + "\n" + ast.get_source_segment(code, node)
            isolated = {"__name__": "__candidate__", "tool": tool}
            exec(compile(source, "<candidate>", "exec"), isolated)
            function = isolated[node.name]
            available = set(function.__code__.co_varnames) | set(function.__code__.co_freevars) | set(function.__globals__)
            unresolved = {instruction.argval for instruction in dis.get_instructions(function)
                          if instruction.opname in ("LOAD_GLOBAL", "LOAD_NAME")
                          and instruction.argval not in available and not hasattr(builtins, instruction.argval)}
            if unresolved:
                raise ValueError("unresolved tool dependencies: " + ", ".join(sorted(unresolved)))
            candidates.append((node.name, source, scope, role))
        last = tree.body.pop() if tree.body and isinstance(tree.body[-1], ast.Expr) else None
        with contextlib.redirect_stdout(output), contextlib.redirect_stderr(output):
            exec(compile(tree, "<python>", "exec"), _namespace)
            value = eval(compile(ast.Expression(last.value), "<python>", "eval"), _namespace) if last else None
            for name, source, scope, role in candidates:
                reply = _rpc({"t": "publish_tool", "name": name, "source": source, "scope": scope, "role": role})
                if reply.get("error"):
                    raise RuntimeError(reply["error"])
                if reply.get("unchanged"):
                    continue
                published.append(name)
        if value is not None:
            output.write(repr(value))
        return {"text": output.getvalue()[:64000], "published": published, "error": None}
    except BaseException as error:
        return {"text": output.getvalue()[:64000], "published": published,
                "error": "".join(traceback.format_exception_only(type(error), error)).strip()[:1200]}


_request = input
while _request is not None:
    _request = _rpc({"t": "done", "result": _cell(_request)})
