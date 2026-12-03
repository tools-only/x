import ast, builtins, contextlib, difflib, importlib.util, io, json, os, re, sys, traceback, types

CHARS = "WwgGcBMPRbSYOrNp"
MAX_IMAGES = 2
_H, _T, _S = [], [], {"ns": None, "tries": {}, "seen": set(), "deaths": [], "mouse_tries": {}}


def _freeze(grid):
    return tuple(tuple(int(value) for value in row) for row in grid)


def _grid_hash(grid):
    value = 2166136261
    for row in grid:
        for cell in row:
            value = ((value ^ int(cell)) * 16777619) & 0xffffffff
    return "%08x" % value


class Frame:
    def __init__(self, raw, grids, numeric):
        self._grids, self._numeric = tuple(grids), numeric
        self.level, self.step, self.state = raw["level"], raw["step"], raw["state"]
        self.levels_completed, self._seg = raw["levels_completed"], None
        self.hash = _grid_hash(self._grids[-1])

    @property
    def grid(self):
        if not self._numeric:
            raise AttributeError("the numeric grid is disabled; use .segmentation or .ascii")
        return [list(row) for row in self._grids[-1]]

    @property
    def shape(self):
        grid = self._grids[-1]
        return (len(grid), len(grid[0]) if grid else 0)

    @property
    def ascii(self):
        return _Ascii(self._grids[-1])

    @property
    def segmentation(self):
        if self._seg is None:
            self._seg = segment(self._grids[-1])
        return self._seg

    def __repr__(self):
        return "Frame(level=%s, step=%s, state=%s, shape=%dx%d)" % ((self.level, self.step, self.state) + self.shape)


class HistoryEntry:
    def __init__(self, action, frame, changed, hash):
        self.action, self.frame, self.changed, self.hash = action, frame, changed, hash

    def __repr__(self):
        return "HistoryEntry(action=%r, changed=%r, frame=%r)" % (self.action, self.changed, self.frame)

    @property
    def step(self): return self.frame.step
    @property
    def level(self): return self.frame.level
    @property
    def state(self): return self.frame.state
    @property
    def grid(self): return self.frame.grid
    @property
    def shape(self): return self.frame.shape


class Transition:
    def __init__(self, action, before, after, result):
        self.action, self.before_frame, self.after_frame, self.frame, self.result = action, before, after, after, result

    def __repr__(self):
        return "Transition(action=%r, after=%r)" % (self.action, self.after_frame)

    @property
    def step(self): return self.after_frame.step
    @property
    def level(self): return self.before_frame.level
    @property
    def before_hash(self): return self.before_frame.hash
    @property
    def after_hash(self): return self.after_frame.hash
    @property
    def changed_cells(self): return self.result.get("changed_cells")


class _CallableToolModule(types.ModuleType):
    def __init__(self, name, entry_name):
        super().__init__(name)
        self._entry_name = entry_name

    def __call__(self, *args, **kwargs):
        entry = self.__dict__.get(self._entry_name) or self.__dict__.get("run")
        if callable(entry):
            return entry(*args, **kwargs)
        raise TypeError("'%s' module is not callable" % self.__name__)


_LIVE_KEYS = ("current_frame", "previous_frame", "history", "transitions", "all_history", "all_transitions", "last_transition",
              "last_action", "last_action_result", "valid_actions", "harness_state")


def _live_globals():
    ns = _S.get("ns") or {}
    return {k: ns[k] for k in _LIVE_KEYS if k in ns}


def _branch_label(action):
    if isinstance(action, dict):
        name = str(action.get("action", "")).upper()
        if name == "MOUSE" and type(action.get("x")) is int and type(action.get("y")) is int:
            return "MOUSE(x=%s,y=%s)" % (action["x"], action["y"])
        return name if name != "MOUSE" else None
    if isinstance(action, str):
        match = re.fullmatch(r"MOUSE\(x\s*=\s*(\d+)\s*,\s*y\s*=\s*(\d+)\)", action, re.I)
        return "MOUSE(x=%s,y=%s)" % (int(match.group(1)), int(match.group(2))) if match else action
    return None


def _wrap_lib_module(lib_name, module):
    path = "work/lib/%s.py" % lib_name
    for attr, obj in list(module.__dict__.items()):
        if attr.startswith("_") or not isinstance(obj, types.FunctionType):
            continue
        if getattr(getattr(obj, "__code__", None), "co_filename", None) != path:
            continue
        def _make_wrapper(fn, name):
            binding = _S.get("tool_bindings", {}).get(name, "unversioned")
            def _wrapped(*args, **kwargs):
                if name in _S.get("inactive_tools", set()):
                    raise RuntimeError("inactive tool: " + name)
                if binding != _S.get("tool_bindings", {}).get(name, "unversioned"):
                    raise RuntimeError("inactive tool version: " + name)
                _S["called_lib"] = name
                _S.setdefault("used_libs", set()).add(name)
                if not _S.get("parent_readonly_tools"):
                    value = fn(*args, **kwargs)
                    _S.setdefault("tool_outputs", []).append({"name": name, "state_hash": _H[-1]["hash"] if _H else "",
                        "empty": value is None or isinstance(value, (dict, list, tuple, str)) and (not value or value == "unknown"), "value": repr(value)[:300]})
                    return value
                previous = _S["forbid_actions"]
                _S["forbid_actions"] = True
                try:
                    value = fn(*args, **kwargs)
                    _S.setdefault("tool_outputs", []).append({"name": name, "state_hash": _H[-1]["hash"] if _H else "",
                        "empty": value is None or isinstance(value, (dict, list, tuple, str)) and (not value or value == "unknown"), "value": repr(value)[:300]})
                    candidates = value.get("recommended_actions") if isinstance(value, dict) else None
                    if not isinstance(candidates, list) or not candidates:
                        candidates = value.get("plan") if isinstance(value, dict) else None
                    if not isinstance(candidates, list) or not candidates:
                        candidates = [value.get("branch_action")] if isinstance(value, dict) else []
                    labels = [_branch_label(item) for item in candidates]
                    action = labels[0] if labels else None
                    if isinstance(action, str) and (action in _S["valid"] or
                            ("MOUSE" in _S["valid"] and re.fullmatch(r"MOUSE\(x=\d+,y=\d+\)", action))):
                        frame = _H[-1]
                        _S["branch_probe"] = (name, labels, 0, frame["raw"]["level"], frame["hash"], tuple(_S["valid"]))
                    return value
                finally:
                    _S["forbid_actions"] = previous
            _wrapped.__name__ = fn.__name__
            _wrapped.__doc__ = fn.__doc__
            _wrapped.__module__ = fn.__module__
            _wrapped.__wrapped__ = fn
            return _wrapped
        module.__dict__[attr] = _make_wrapper(obj, lib_name)
    return module


def _sync_work(req, rebuild=False):
    ns = _S["ns"]
    inactive_tools = set(req.get("inactive_tools") or [])
    _S["inactive_tools"] = inactive_tools
    bindings = req.get("tool_bindings") or {}
    bindings_changed = bindings != _S.get("tool_bindings", {})
    _S["tool_bindings"] = bindings
    def scoped_import(name, globals=None, locals=None, fromlist=(), level=0):
        if name.split(".")[0] in inactive_tools:
            raise ModuleNotFoundError("inactive tool: " + name)
        return builtins.__import__(name, globals, locals, fromlist, level)
    ns["__builtins__"]["__import__"] = scoped_import
    libs = _S.setdefault("lib", {})
    sources = {item["name"]: item["source"] for item in req.get("lib") or []}
    libs_changed = bindings_changed or sources != {name: item["source"] for name, item in libs.items()}
    if libs_changed:
        for name, module in list(sys.modules.items()):
            if str(getattr(module, "__file__", "")).startswith("work/lib/"):
                sys.modules.pop(name)
        for name, item in libs.items():
            if ns.get(name) is item["module"]:
                ns.pop(name, None)
        libs.clear()
        for item in req.get("lib") or []:
            name = item["name"]
            entry = {"source": item["source"], "module": None, "error": None, "doc": ""}
            try:
                mod = _wrap_lib_module(name, _load("work/lib/%s.py" % name, item["source"]))
                entry["module"] = ns[name] = sys.modules[name] = mod
                entry["doc"] = _doc(mod.__doc__ or getattr(mod.__dict__.get(name), "__doc__", None))
                _note("loaded lib/%s as `%s`%s" % (name, name, ": " + entry["doc"] if entry["doc"] else ""))
            except BaseException as exc:
                if type(exc).__name__ == "CellTimeoutError":
                    raise
                entry["error"] = "%s: %s" % (type(exc).__name__, exc)
                _note("lib/%s failed to load: %s" % (name, entry["error"]))
            libs[name] = entry
    store = _S.setdefault("claims", {})
    for claim in req.get("claims") or []:
        cur = store.get(claim["name"])
        if cur is not None and cur["source"] == claim["source"] and not libs_changed:
            continue
        fresh_claim = cur is None or cur.get("source") != claim["source"] or libs_changed
        if cur is not None and fresh_claim:
            _S.setdefault("claim_reset", set()).add(claim["name"])
        name, entry = claim["name"], {"source": claim["source"], "fn": None, "error": None, "doc": ""}
        try:
            mod = _load("work/claims/%s.py" % name, claim["source"])
            if callable(getattr(mod, "check", None)):
                entry.update(fn=mod.check, doc=_doc(mod.__doc__ or mod.check.__doc__))
            else:
                entry["error"] = "defines no callable check(transition)"
        except BaseException as exc:
            if type(exc).__name__ == "CellTimeoutError":
                raise
            entry["error"] = "%s: %s" % (type(exc).__name__, exc)
        store[name] = entry
        if entry["error"]:
            _note("claims/%s failed to load: %s" % (name, entry["error"]))
        elif fresh_claim:
            verdicts = [_judge_claim(name, entry, t) for t in _T]
            _note("loaded claims/%s (back-test on %d transitions: applied %d, held %d, failed %d)" % (
                name, len(verdicts), sum(v is not None for v in verdicts), verdicts.count(True), verdicts.count(False)))
    supplied = {claim["name"] for claim in req.get("claims") or []}
    for name in list(store):
        if name not in supplied:
            del store[name]
    model = _S.setdefault("model", {"source": None})
    model_source = req.get("model_source") if _S.get("model_on", True) else None
    if model_source != model["source"] or libs_changed:
        _S["model"] = model = {"source": model_source, "runtime_error": None, "last_fail": None}
        rebuild = True
        if model_source:
            try:
                _S["model_module"] = mod = _load("work/model.py", model_source)
                model.update({name: getattr(mod, name) for name in ("state_key", "predict", "is_fatal",
                                                                      "initial_state", "step", "render", "candidate_actions")
                              if callable(getattr(mod, name, None))})
                model["mode"] = ("state" if all(name in model for name in ("initial_state", "step", "render"))
                                 else "direct" if "predict" in model else "invalid")
                tested = correct = 0
                by_level = {}
                last_fail = None
                if "predict" in model:
                    for transition in _T:
                        forecast = _forecast(transition["before"], transition["action"])
                        if "predict" not in forecast:
                            continue
                        off = _off(forecast["predict"], transition["after"]["grids"][-1], transition["before"]["grids"][-1])
                        if off is not None:
                            tested += 1
                            correct += off == 0
                            level = str(transition["before"]["raw"]["level"])
                            row = by_level.setdefault(level, {"tested": 0, "correct": 0})
                            row["tested"] += 1
                            row["correct"] += off == 0
                            if off > 0:
                                last_fail = {
                                    "step": transition["after"]["raw"]["step"],
                                    "action": transition["action"],
                                    "off": off,
                                    "level": transition["before"]["raw"]["level"],
                                }
                    model["tested"], model["correct"], model["by_level"] = tested, correct, by_level
                    model["last_fail"] = last_fail
                _note("loaded model.py (%s)%s" % (", ".join(name for name in ("state_key", "predict", "is_fatal") if name in model)
                     or "defines none of state_key, predict, is_fatal",
                     "; back-test on %d transitions: %d accurate" % (tested, correct) if "predict" in model else ""))
            except BaseException as exc:
                if type(exc).__name__ == "CellTimeoutError":
                    raise
                model["error"] = "%s: %s" % (type(exc).__name__, exc)
                _note("model.py failed to load: %s" % model["error"])
    if model.get("source") and not model.get("error"):
        ns["model"] = _S["model_module"]
    else:
        ns.pop("model", None)
    if rebuild:
        _rebuild()



def _cells(value):
    return value._grids[-1] if isinstance(value, Frame) else value


def ascii(grid, region=None):
    rows = _cells(grid)
    if region:
        r0, c0, r1, c1 = region
        rows = [row[c0:c1] for row in rows[r0:r1]]
    return "\n".join("".join(CHARS[v] for v in row) for row in rows)


class _Ascii(str):
    """The `.ascii` attribute is the full board string, and calling it crops: `.ascii(region=(r0, c0, r1, c1))`."""

    def __new__(cls, grid):
        value = str.__new__(cls, ascii(grid))
        value._grid = grid
        return value

    def __call__(self, region=None):
        return ascii(self._grid, region)


def diff(a, b):
    a, b = _cells(a), _cells(b)
    cells = [(r, c, a[r][c], b[r][c]) for r in range(len(b)) for c in range(len(b[r])) if a[r][c] != b[r][c]]
    if not cells:
        return {"count": 0}
    rows, cols = [x[0] for x in cells], [x[1] for x in cells]
    return {"count": len(cells), "bbox": (min(rows), min(cols), max(rows), max(cols)), "cells": cells[:64]}


def _interior(grid, border=4):
    h, w = len(grid), len(grid[0]) if grid else 0
    if h <= 2 * border or w <= 2 * border:
        return grid
    return [row[border:w - border] for row in grid[border:h - border]]


def gameplay_changed(a, b, border=4):
    """True when the interior board (excluding a `border`-cell frame, where HUDs and counters live) changed."""
    return diff(_interior(_cells(a), border), _interior(_cells(b), border))["count"] > 0


def _transient(grids):
    count = 0
    first, last = grids[0], grids[-1]
    for r in range(len(last)):
        for c in range(len(last[r])):
            if any(g[r][c] != first[r][c] and g[r][c] != last[r][c] for g in grids[1:-1]):
                count += 1
    return count


def anim_summary(step=-1):
    """Compact summary of an action's frame sequence: net diff, transient bbox, and peak frame-to-frame jumps."""
    entry = _H[step]
    grids = entry["grids"]
    n = len(grids)
    if n <= 1:
        return {"step": entry["raw"]["step"], "n_frames": n, "note": "single frame, no animation"}
    first, last = grids[0], grids[-1]
    net = diff(first, last)
    net_summary = {"count": net["count"], **({"bbox": net["bbox"]} if "bbox" in net else {})}
    color_deltas = {}
    for r in range(len(last)):
        for c in range(len(last[r])):
            if first[r][c] != last[r][c]:
                a_ch, b_ch = CHARS[first[r][c]], CHARS[last[r][c]]
                color_deltas[a_ch] = color_deltas.get(a_ch, 0) - 1
                color_deltas[b_ch] = color_deltas.get(b_ch, 0) + 1
    color_deltas = {k: v for k, v in color_deltas.items() if v != 0}
    tr_rows, tr_cols, tr_count = [], [], 0
    for r in range(len(last)):
        for c in range(len(last[r])):
            if any(g[r][c] != first[r][c] and g[r][c] != last[r][c] for g in grids[1:-1]):
                tr_count += 1
                tr_rows.append(r)
                tr_cols.append(c)
    deltas = []
    for i in range(n - 1):
        d = diff(grids[i], grids[i + 1])
        if d["count"] > 0:
            deltas.append({"from": i, "to": i + 1, "count": d["count"], "bbox": d["bbox"]})
    peaks = sorted(deltas, key=lambda x: x["count"], reverse=True)[:3]
    return {
        "step": entry["raw"]["step"],
        "n_frames": n,
        "net_diff": net_summary,
        "color_deltas": color_deltas,
        "transient_cells": tr_count,
        "transient_bbox": (min(tr_rows), min(tr_cols), max(tr_rows), max(tr_cols)) if tr_count else None,
        "nonzero_jumps": len(deltas),
        "peak_jumps": peaks,
    }


def frame_diff(a=None, b=None):
    """Object-level changes between two frames (default: previous_frame -> current_frame). Heuristic: touching
    objects merge into one component and similar objects can be matched ambiguously."""
    if b is None:
        b = _frame(_H[-1])
    if a is None:
        if len(_H) < 2:
            return {"changed_cells": 0, "note": "no previous frame"}
        a = _frame(_H[-2])
    ga, gb = _cells(a), _cells(b)

    def index(grid):
        table = {}
        for node in segment(grid)["nodes"]:
            anchor = tuple(node["boundary"][0]) if node["boundary"] else (0, 0)
            table.setdefault((node["color"], node["hash"]), []).append((anchor, node["pixels"]))
        return table

    ta, tb = index(ga), index(gb)
    moved, appeared, disappeared = [], [], []
    for key in set(ta) | set(tb):
        pa = sorted(ta.get(key, []))
        pb = sorted(tb.get(key, []))
        if pa == pb:
            continue
        gone = [item for item in pa if item not in pb]
        fresh = [item for item in pb if item not in pa]
        if len(gone) == 1 and len(fresh) == 1:
            moved.append({"color": key[0], "pixels": gone[0][1], "from": gone[0][0], "to": fresh[0][0]})
        else:
            disappeared.extend({"color": key[0], "pixels": item[1], "at": item[0]} for item in gone)
            appeared.extend({"color": key[0], "pixels": item[1], "at": item[0]} for item in fresh)
    return {"changed_cells": diff(ga, gb)["count"], "moved": moved[:16],
            "appeared": appeared[:16], "disappeared": disappeared[:16]}


_SEG_CACHE = {}


def segment(grid):
    raw_cells = _cells(grid)
    key = tuple(tuple(int(v) for v in row) for row in raw_cells)
    cached = _SEG_CACHE.get(key)
    if cached is not None:
        return {"nodes": [dict(n) for n in cached["nodes"]],
                "adjacency_list": [list(p) for p in cached["adjacency_list"]]}
    grid = key
    h, w = len(grid), len(grid[0]) if grid else 0
    label, comps = [[-1] * w for _ in range(h)], []
    for r in range(h):
        for c in range(w):
            if label[r][c] >= 0:
                continue
            color, stack, cells = grid[r][c], [(r, c)], []
            label[r][c] = len(comps)
            while stack:
                y, x = stack.pop()
                cells.append((y, x))
                for ny, nx in ((y - 1, x), (y + 1, x), (y, x - 1), (y, x + 1)):
                    if 0 <= ny < h and 0 <= nx < w and label[ny][nx] < 0 and grid[ny][nx] == color:
                        label[ny][nx] = len(comps)
                        stack.append((ny, nx))
            comps.append((color, cells))
    nodes, adjacency = [], set()
    for r in range(h):
        for c in range(w):
            for ny, nx in ((r + 1, c), (r, c + 1)):
                if ny < h and nx < w and label[ny][nx] != label[r][c]:
                    adjacency.add(tuple(sorted((label[r][c], label[ny][nx]))))
    for i, (color, cells) in enumerate(comps):
        own = set(cells)
        ys, xs = [y for y, _ in cells], [x for _, x in cells]
        top, bottom, left, right = min(ys), max(ys), min(xs), max(xs)
        edges = {}
        for y, x in cells:
            for inside, a, b in (((y - 1, x) in own, (y, x), (y, x + 1)), ((y, x + 1) in own, (y, x + 1), (y + 1, x + 1)),
                                 ((y + 1, x) in own, (y + 1, x + 1), (y + 1, x)), ((y, x - 1) in own, (y + 1, x), (y, x))):
                if not inside:
                    edges.setdefault(a, []).append(b)
        start = min(edges)
        path, point = [start], edges[start].pop()
        while point != start:
            path.append(point)
            point = edges[point].pop()
        boundary = [list(p) for k, p in enumerate(path)
                    if (p[0] - path[k - 1][0], p[1] - path[k - 1][1]) != (path[(k + 1) % len(path)][0] - p[0], path[(k + 1) % len(path)][1] - p[1])]
        children = []
        if bottom - top >= 2 and right - left >= 2:
            r0, r1 = max(0, top - 1), min(h - 1, bottom + 1)
            c0, c1 = max(0, left - 1), min(w - 1, right + 1)
            bh, bw = r1 - r0 + 1, c1 - c0 + 1
            seen = bytearray(bh * bw)
            stack = []
            for x in range(c0, c1 + 1):
                for y in (r0, r1):
                    if label[y][x] != i and not seen[(y - r0) * bw + (x - c0)]:
                        seen[(y - r0) * bw + (x - c0)] = 1
                        stack.append((y, x))
            for y in range(r0 + 1, r1):
                for x in (c0, c1):
                    if label[y][x] != i and not seen[(y - r0) * bw + (x - c0)]:
                        seen[(y - r0) * bw + (x - c0)] = 1
                        stack.append((y, x))
            while stack:
                y, x = stack.pop()
                for ny, nx in ((y - 1, x), (y + 1, x), (y, x - 1), (y, x + 1)):
                    if r0 <= ny <= r1 and c0 <= nx <= c1 and label[ny][nx] != i:
                        idx = (ny - r0) * bw + (nx - c0)
                        if not seen[idx]:
                            seen[idx] = 1
                            stack.append((ny, nx))
            inner = {label[y][x] for y in range(top, bottom + 1) for x in range(left, right + 1)
                     if label[y][x] != i and not seen[(y - r0) * bw + (x - c0)]}
            children = sorted(inner)
        shape = tuple(sorted((y - top, x - left) for y, x in cells))
        nodes.append({"id": i, "color": CHARS[color], "hash": "%08x" % (hash((color, shape)) & 0xffffffff),
                      "pixels": len(cells), "boundary": boundary, "children": children})
    res = {"nodes": nodes, "adjacency_list": [list(p) for p in sorted(adjacency)]}
    if len(_SEG_CACHE) >= 32:
        _SEG_CACHE.clear()
    _SEG_CACHE[key] = res
    return {"nodes": [dict(n) for n in nodes], "adjacency_list": [list(p) for p in res["adjacency_list"]]}


def frames_of(step):
    if type(step) is not int or not -len(_H) <= step < len(_H):
        raise IndexError("frames_of(%r): recorded history covers indexes %d..%d (%d entries); history resets at level start"
                         % (step, -len(_H), len(_H) - 1, len(_H)))
    entry = _H[step]
    return [Frame(entry["raw"], [grid], entry["numeric"]) for grid in entry["grids"]]


def show(value=None, region=None, scale=None):
    grid = _cells(value) if value is not None else _H[-1]["grids"][-1]
    if region:
        r0, c0, r1, c1 = region
        grid = [row[c0:c1] for row in grid[r0:r1]]
    if len(_S["images"]) >= MAX_IMAGES:
        raise RuntimeError("show() queues at most %d images per call" % MAX_IMAGES)
    _S["images"].append({"grid": [list(row) for row in grid], "scale": scale})
    return "show: image queued"


def _current_level():
    return _H[-1]["raw"]["level"] if _H else None


def _level_start_hash(level=None):
    level = _current_level() if level is None else level
    return _S.setdefault("level_start_hashes", {}).get(str(level)) or next(
        (entry["hash"] for entry in _H if entry["raw"]["level"] == level), None)


def _edges(level=None):
    level = _current_level() if level is None else level
    edges, reps = {}, {}
    for t in _T:
        if t["before"]["raw"]["level"] != level or t["after"]["raw"]["level"] != level:
            continue
        reps.setdefault(t["before"]["hash"], t["before"])
        reps.setdefault(t["after"]["hash"], t["after"])
        edges.setdefault(t["before"]["hash"], {})[t["action"]] = t["after"]["hash"]
    for entry in _H:
        if entry["raw"]["level"] == level:
            reps.setdefault(entry["hash"], entry)
    return edges, reps


def _call_of(label):
    if label.startswith("MOUSE("):
        parts = dict(piece.split("=") for piece in label[6:-1].split(","))
        return {"action": "MOUSE", "x": int(parts["x"]), "y": int(parts["y"])}
    return label


def graph_summary():
    edges, reps = _edges()
    moves = [name for name in _S["valid"] if name != "RESET"]
    frontier = [h for h in reps if set(moves) - set(edges.get(h, {}))]
    return {"states": len(reps), "edges": sum(len(out) for out in edges.values()),
            "frontier_count": len(frontier), "frontier": frontier[:20], "current": _H[-1]["hash"]}


def _frontier_summary():
    if not _H:
        return {"frontier": "", "known_here": "", "untried_here_count": 0, "frontier_states_count": 0}
    level = _current_level()
    moves = [name for name in _S["valid"] if name not in ("RESET", "MOUSE")]
    level_transitions = [t for t in _T if t["before"]["raw"]["level"] == level and t["after"]["raw"]["level"] == level]
    if not level_transitions:
        return {"frontier": "", "known_here": "", "untried_here_count": len(moves), "frontier_states_count": 0}
    edges, reps = _edges(level)
    counts = {}
    for t in level_transitions:
        key = (t["before"]["hash"], t["action"])
        counts[key] = counts.get(key, 0) + 1
    current = _H[-1]["hash"]
    out_edges = edges.get(current, {})
    known_here = [
        "%s->%s(x%d)" % (act, dst[:6], counts.get((current, act), 1))
        for act, dst in sorted(out_edges.items())[:6]
    ]
    untried = [m for m in moves if m not in out_edges]
    frontier = [h for h in reps if (set(moves) - set(edges.get(h, {}))) or not edges.get(h)]
    parts = ["current=h:%s" % current[:6], "untried_here=%s" % (untried if untried else "[]"),
             "frontier_states=%d" % len(frontier)]
    if not untried and frontier:
        best_route = None
        best_target = None
        for fh in frontier:
            if fh == current:
                continue
            route = _route(current, fh, edges)
            if route is not None and (best_route is None or len(route) < len(best_route)):
                best_route = route
                best_target = fh
        if best_target is not None:
            parts.append("nearest_frontier=h:%s(via %s)" % (best_target[:6], best_route[:5]))
    return {"frontier": " | ".join(parts), "known_here": ", ".join(known_here),
            "untried_here_count": len(untried), "frontier_states_count": len(frontier)}


def _bfs(stop):
    edges, reps = _edges()
    start = _H[-1]["hash"]
    seen, queue = {start: []}, [start]
    while queue:
        here = queue.pop(0)
        if stop(here, reps):
            return [_call_of(label) for label in seen[here]]
        for label, there in edges.get(here, {}).items():
            if there not in seen:
                seen[there] = seen[here] + [label]
                queue.append(there)
    return None


def bfs_graph(goal):
    return _bfs(lambda h, reps: bool(goal(_frame(reps[h]))))


def _target_hash(step_or_hash):
    if isinstance(step_or_hash, str):
        return step_or_hash
    if isinstance(step_or_hash, int) and not isinstance(step_or_hash, bool):
        if step_or_hash < 0:
            entries = [entry for entry in _H if entry["raw"]["level"] == _current_level()]
            try:
                return entries[step_or_hash]["hash"]
            except IndexError:
                return None
        return next((entry["hash"] for entry in reversed(_H)
                     if entry["raw"]["level"] == _current_level() and entry["raw"]["step"] == step_or_hash), None)
    return None


def _route(start, target, edges):
    if start == target:
        return []
    seen, queue = {start: []}, [start]
    while queue:
        here = queue.pop(0)
        for label, there in edges.get(here, {}).items():
            if there not in seen:
                seen[there] = seen[here] + [label]
                if there == target:
                    return seen[there]
                queue.append(there)
    return None


def checkpoint_plan(step_or_hash, allow_reset=True):
    target = _target_hash(step_or_hash)
    start, current = _level_start_hash(), _H[-1]["hash"] if _H else None
    edges, reps = _edges()
    actions = _route(current, target, edges) if target in reps else None
    uses_reset = False
    if actions is None and allow_reset and target in reps and start and current != start:
        tail = _route(start, target, edges)
        if tail is not None:
            actions, uses_reset = ["RESET"] + tail, True
    budget = (_S.get("harness", {}).get("cost", {}).get("level_budget_left"))
    run_budget = (_S.get("harness", {}).get("cost", {}).get("budget_left"))
    limits = [value for value in (budget, run_budget) if isinstance(value, (int, float))]
    budget_left = min(limits) if limits else None
    cost = len(actions) if actions is not None else None
    affordable = actions is not None and (budget_left is None or cost <= budget_left)
    return {"reachable": actions is not None, "target_hash": target, "actions": [_call_of(a) for a in actions] if actions is not None else None,
            "cost": cost, "uses_reset": uses_reset, "budget_left": budget_left, "affordable": affordable}


def replay_to(target_hash, allow_reset=True):
    plan = checkpoint_plan(target_hash, allow_reset=allow_reset)
    return plan["actions"] if plan["reachable"] else None


def transition_report(step=-1):
    if not _T:
        return None
    index = step if step >= 0 else len(_T) + step
    transition = _T[index]
    before, after = transition["before"], transition["after"]
    raw = transition["result"]
    cells = diff(before["grids"][-1], after["grids"][-1])
    causal, invariant = _change_counts(before["grids"][-1], after["grids"][-1])
    objects = frame_diff(_frame(before), _frame(after))
    return {"level": before["raw"]["level"], "step": after["raw"]["step"],
            "attempt_id": sum(1 for t in _T[:index] if t["before"]["raw"]["level"] == before["raw"]["level"]
                              and t["action"] == "RESET" and not t["result"].get("is_replay_prefix")),
            "before_hash": before["hash"], "after_hash": after["hash"], "action": transition["action"],
            "changed_cells": cells["count"], "causal_changed_cells": causal, "invariant_changed_cells": invariant,
            "change_box": list(cells["bbox"]) if "bbox" in cells else None,
            "frame_diff": objects}


def _expect_ok(expect, before, after, result):
    if callable(expect):
        try:
            return bool(expect(_frame(before), _frame(after)))
        except Exception:
            return False
    if isinstance(expect, int) and not isinstance(expect, bool):
        return after["raw"]["levels_completed"] - before["raw"]["levels_completed"] == expect
    lo, hi = expect
    return lo <= result.get("causal_changed_cells", result.get("changed_cells", 0)) <= hi


def _is_vacuous_expect(expect):
    return (isinstance(expect, (tuple, list)) and len(expect) == 2
            and isinstance(expect[0], (int, float)) and isinstance(expect[1], (int, float))
            and expect[0] <= 0 and expect[1] >= 50)


class _WorkLoader:
    def __init__(self, name, path, package):
        self.name, self.path, self.package = name, path, package

    def create_module(self, spec):
        return None

    def exec_module(self, module):
        module.__file__ = self.path
        if self.package:
            module.__path__ = ["work/" + self.name.replace(".", "/")]
        module.__dict__.update(_API)
        module.__dict__.update(_live_globals())
        exec(compile(_file("read", self.path), self.path, "exec"), module.__dict__)


class _WorkFinder:
    def find_spec(self, name, path=None, target=None):
        if name.startswith("_"):
            return None
        base = name.replace(".", "/")
        for candidate, package in (("work/" + base + ".py", False), ("work/" + base + "/__init__.py", True),
                                   ("work/lib/" + base + ".py", False), ("work/harness/lib/" + base + ".py", False)):
            try:
                _file("read", candidate)
            except (FileNotFoundError, PermissionError):
                continue
            spec = importlib.util.spec_from_loader(name, _WorkLoader(name, candidate, package), is_package=package)
            if package:
                spec.submodule_search_locations = ["work/" + base]
            return spec
        return None


def _append(raw, numeric, result=None):
    grids = [_freeze(frame) for frame in raw["frames"]]
    previous = _H[-1] if _H else None
    entry = {"raw": raw, "action": raw["action"], "grids": grids, "numeric": numeric,
             "changed": bool(previous) and diff(previous["grids"][-1], grids[-1])["count"] > 0,
             "hash": _grid_hash(grids[-1])}
    _S.setdefault("level_start_hashes", {}).setdefault(str(raw["level"]), entry["hash"])
    if raw["action"] and previous is not None:
        _T.append({"action": raw["action"], "before": previous, "after": entry, "result": result or {}})
    _H.append(entry)


def _frame(entry):
    return Frame(entry["raw"], entry["grids"], entry["numeric"])


def _mounted_names():
    names = {name for name, entry in (_S.get("lib") or {}).items() if entry.get("module") is not None}
    model = _S.get("model") or {}
    if model.get("source") and not model.get("error"):
        names.add("model")
    return names


def _bind():
    ns = _S["ns"]
    level = _H[-1]["raw"]["level"]
    previous_level = _S.get("bound_level")
    if previous_level is not None and previous_level != level:
        # Only Agent-created cell names are ephemeral. Preserve runtime bindings,
        # persistent memo, mounted tools and their modules across the boundary.
        temporary = set(_S.get("temporary_names", ()))
        if "cell_reserved_names" in _S:
            temporary.update(set(ns) - _S["cell_reserved_names"])
        for name in temporary - _mounted_names():
            ns.pop(name, None)
        _S.pop("temporary_names", None)
    _S["bound_level"] = level
    all_history = [HistoryEntry(e["action"], _frame(e), e["changed"], e["hash"]) for e in _H]
    all_transitions = [Transition(t["action"], _frame(t["before"]), _frame(t["after"]), dict(t["result"])) for t in _T]
    history = [entry for entry in all_history if entry.level == level]
    transitions = [entry for entry in all_transitions if entry.before_frame.level == level and entry.after_frame.level == level]
    last = transitions[-1] if transitions else None
    harness = dict(_S.get("harness") or {})
    live = dict(current_frame=_frame(_H[-1]), previous_frame=last.before_frame if last else None,
                history=history, transitions=transitions, all_history=all_history, all_transitions=all_transitions, last_transition=last,
                last_action=last.action if last else None, last_action_result=dict(_S["last_result"]),
                valid_actions=list(_S["valid"]), harness_state=harness)
    ns.update(live)
    for name, entry in (_S.get("lib") or {}).items():
        mod = entry.get("module")
        if mod is not None:
            ns.setdefault(name, mod)
            mod.__dict__.update(live)
    for mod in list(sys.modules.values()):
        if str(getattr(mod, "__file__", "")).startswith("work/lib/"):
            mod.__dict__.update(live)


def _normalize_action(item):
    call = {"action": item} if isinstance(item, str) else dict(item)
    name = str(call["action"]).strip().upper()
    mouse = re.fullmatch(r"(?:MOUSE|ACTION6)\s*\(\s*X\s*=\s*(-?\d+)\s*,\s*Y\s*=\s*(-?\d+)\s*\)", name)
    if mouse:
        for key, value in zip(("x", "y"), map(int, mouse.groups())):
            if key in call and call[key] != value:
                raise ValueError("conflicting %s coordinate in action label and dictionary" % key)
            call[key] = value
        name = "MOUSE"
    call["action"] = {"ACTION1": "UP", "ACTION2": "DOWN", "ACTION3": "LEFT", "ACTION4": "RIGHT",
                      "ACTION5": "SPACE", "ACTION6": "MOUSE", "ACTION7": "UNDO"}.get(name, name)
    return call


def submit_actions(actions, stop_on=None, expect=None, reasoning=None, confirm_full_reset=False,
                   skip_known_noops=False, force=False, stop_on_noop=True, replay_prefix=False,
                   confirm_reset=False, use_model_guard=True):
    # Confirmation keywords are accepted for older scripts.
    if _S.get("forbid_actions"):
        raise PermissionError("submit_actions is disabled during evolution review; inspect state/transitions or define @tool helpers only")
    if expect is not None and not _S.get("expect_on"):
        raise ValueError("expect is disabled in this run; drop the expect argument")
    if expect is not None and not (callable(expect) or (isinstance(expect, int) and not isinstance(expect, bool))
                                   or (isinstance(expect, (tuple, list)) and len(expect) == 2
                                       and all(isinstance(v, int) and not isinstance(v, bool) for v in expect)
                                       and 0 <= expect[0] <= expect[1])):
        raise ValueError("expect must be an int level increase, a numeric (lo, hi) changed-cell range, "
                         "or a callable (before, after) -> bool; e.g. submit_actions('UP', expect=(1, 5))")
    items = [actions] if isinstance(actions, (str, dict)) else list(actions)
    if items and _H and _H[-1]["raw"].get("state") == "GAME_OVER":
        first = items[0]
        first_name = str(first if isinstance(first, str) else dict(first).get("action", "")).upper()
        if first_name != "RESET":
            raise RuntimeError("the game is over: only RESET works now. Retrying other actions in a loop can never "
                               "succeed; submit_actions('RESET') first")
    source = next(("direct_lib/" + f.filename[9:-3] for f in traceback.extract_stack()
                   if f.filename.startswith("work/lib/")), None)
    if source is None and _S.get("called_lib"):
        source = "assisted_lib/" + _S["called_lib"]
    _S["called_lib"] = None
    lines, executed, reason, level_changed, reset = [], 0, None, False, False
    skipping = (skip_known_noops or _S.get("skip_noops")) and not force and not replay_prefix
    skipped, surprise = 0, False
    consec_same_label, consec_same_no_new = None, 0
    for item in items:
        call = _normalize_action(item)
        if reasoning:
            call["reasoning"] = str(reasoning)
        before = _H[-1]
        replay_expected = None
        if replay_prefix:
            label_for_route = call["action"] if call["action"] != "MOUSE" else "MOUSE(x=%s,y=%s)" % (call.get("x"), call.get("y"))
            if label_for_route == "RESET":
                replay_expected = _level_start_hash(before["raw"]["level"])
            else:
                replay_expected = _edges()[0].get(before["hash"], {}).get(label_for_route)
            if replay_expected is None:
                reason = "REPLAY_DIVERGENCE"
                lines.append("REPLAY_DIVERGENCE: no saved transition for %s from %s" % (label_for_route, before["hash"]))
                break
        level_edges, _level_reps = _edges(before["raw"]["level"])
        out_here = level_edges.get(before["hash"], {})
        discrete_moves = [name for name in _S["valid"] if name not in ("RESET", "MOUSE")]
        untried_here = [m for m in discrete_moves if m not in out_here]
        overridden_events = []
        active_guards = _S.get("active_guards") or {}
        prior_valid = tuple(_S["valid"]) if _S.get("branch_probe") else ()
        label = call["action"] if call["action"] != "MOUSE" else "MOUSE(x=%s,y=%s)" % (call.get("x"), call.get("y"))
        if skipping and call["action"] != "RESET" and any(
                t["action"] == label and t["before"]["raw"]["level"] == before["raw"]["level"]
                and t["after"]["raw"]["level"] == before["raw"]["level"]
                and t["after"]["raw"]["state"] == t["before"]["raw"]["state"]
                and t["before"]["hash"] == before["hash"]
                and t["before"]["raw"].get("valid_actions") == list(_S["valid"])
                and t["after"]["raw"].get("valid_actions") == t["before"]["raw"].get("valid_actions")
                and not gameplay_changed(t["before"]["grids"][-1], t["after"]["grids"][-1])
                for t in _T):
            _S.setdefault("guard_events", []).append({
                "step": len(_H) - 1, "level": before["raw"]["level"], "state_hash": before["hash"],
                "action": label, "guard": "noop_guard", "outcome": "blocked",
                "reason": "known_noop", "actor_origin": "guard_blocked",
            })
            lines.append("%s: skipped, a known no-op in this state (force=True to send)" % label)
            skipped += 1
            continue
        if (_S.get("deterministic_graph_friction") and not force and not replay_prefix
                and before["raw"]["state"] != "GAME_OVER" and call["action"] != "RESET"):
            prior_edges = [
                t for t in _T
                if t["action"] == label and t["before"]["raw"]["level"] == before["raw"]["level"]
                and t["after"]["raw"]["level"] == before["raw"]["level"]
                and t["before"]["hash"] == before["hash"]
                and t["before"]["raw"].get("valid_actions") == list(_S["valid"])
            ]
            if prior_edges:
                known_after = prior_edges[-1]["after"]["hash"]
                _S.setdefault("guard_events", []).append({
                    "step": len(_H) - 1, "level": before["raw"]["level"], "state_hash": before["hash"],
                    "action": label, "guard": "known_edge_guard", "outcome": "blocked",
                    "reason": "known_edge", "actor_origin": "guard_blocked",
                })
                reason = "known_edge"
                lines.append(
                    "%s paused: known edge (h:%s, %s) -> h:%s already traversed (%dx). Untried here: %s. Pass force=True or replay_prefix=True to traverse intentionally."
                    % (label, before["hash"][:6], label, known_after[:6], len(prior_edges), untried_here))
                break
        block_fatal = bool(active_guards.get("block_known_fatal_edge"))
        hard_fatal = bool(active_guards.get("hard_fatal_guard"))
        if (block_fatal or hard_fatal) and not replay_prefix and before["raw"]["state"] != "GAME_OVER" and call["action"] != "RESET":
            fatal_before = any(
                t["action"] == label and t["before"]["raw"]["level"] == before["raw"]["level"]
                and t["before"]["hash"] == before["hash"]
                and t["before"]["raw"].get("valid_actions") == list(_S["valid"])
                and t["after"]["raw"].get("state") == "GAME_OVER"
                for t in _T
            )
            if fatal_before:
                if hard_fatal:
                    _S.setdefault("guard_events", []).append({
                        "step": len(_H) - 1, "level": before["raw"]["level"], "state_hash": before["hash"],
                        "action": label, "guard": "fatal_edge_guard", "outcome": "blocked",
                        "reason": "hard_guard_blocked", "actor_origin": "guard_blocked",
                    })
                    reason = "hard_guard_blocked"
                    lines.append("[guard/fatal_edge hard-blocked %s: known fatal transition at h:%s]" % (label, before["hash"][:6]))
                    break
                if not force:
                    _S.setdefault("guard_events", []).append({
                        "step": len(_H) - 1, "level": before["raw"]["level"], "state_hash": before["hash"],
                        "action": label, "guard": "fatal_edge_guard", "outcome": "blocked",
                        "reason": "fatal_edge_blocked", "actor_origin": "guard_blocked",
                    })
                    reason = "fatal_edge_blocked"
                    lines.append("[guard/fatal_edge blocked %s: known fatal transition at h:%s; pass force=True to override]" % (label, before["hash"][:6]))
                    break
                overridden_events.append({
                    "step": len(_H), "level": before["raw"]["level"], "state_hash": before["hash"],
                    "action": label, "guard": "fatal_edge_guard", "outcome": "overridden",
                    "reason": "fatal_edge_blocked",
                })
        preflight_names = []
        for pname in list(active_guards.get("preflight_tools") or []) + ([_S.get("preflight_tool")] if _S.get("preflight_tool") else []):
            if pname and pname not in preflight_names:
                preflight_names.append(pname)
        preflight_binding = _S.get("preflight_tool_binding")
        guard_bindings = active_guards.get("preflight_tool_bindings") or {}
        tool_bindings = _S.get("tool_bindings") or {}
        preflight_blocked = False
        for pname in preflight_names:
            if replay_prefix or call["action"] == "RESET" or before["raw"]["state"] == "GAME_OVER":
                break
            if pname in _S.get("inactive_tools", set()):
                continue
            expected_binding = guard_bindings.get(pname) if pname in guard_bindings else (preflight_binding if pname == _S.get("preflight_tool") else None)
            if expected_binding not in (None, tool_bindings.get(pname, "unversioned")):
                continue
            entry = (_S.get("lib") or {}).get(pname)
            mod = entry.get("module") if entry else None
            raw_mod = getattr(mod, "_module", mod)
            fn = getattr(raw_mod, pname, None) or getattr(raw_mod, "run", None) if raw_mod is not None else None
            if callable(fn):
                previous_forbid = _S["forbid_actions"]
                _S["forbid_actions"] = True
                try:
                    verdict = fn(_frame(before), dict(call))
                except BaseException as exc:
                    if type(exc).__name__ == "CellTimeoutError":
                        raise
                    if not force:
                        _S.setdefault("preflight_invocations", []).append(
                            {"name": pname, "ok": False, "blocked": False, "error": "%s: %s" % (type(exc).__name__, exc)})
                else:
                    if isinstance(verdict, dict) and verdict.get("allow") is False:
                        is_hard = bool(verdict.get("hard"))
                        why = str(verdict.get("reason") or "disallowed")[:160]
                        if not force or is_hard:
                            _S.setdefault("preflight_invocations", []).append({"name": pname, "ok": True, "blocked": True})
                            _S.setdefault("guard_events", []).append({
                                "step": len(_H) - 1, "level": before["raw"]["level"], "state_hash": before["hash"],
                                "action": label, "guard": pname, "outcome": "blocked",
                                "reason": why, "actor_origin": "guard_blocked",
                            })
                            reason = "hard_guard_blocked" if is_hard else "preflight_blocked"
                            lines.append("[preflight/%s %s %s: %s%s]" % (
                                pname, "hard-blocked" if is_hard else "blocked", label, why,
                                "" if is_hard else "; pass force=True to override"))
                            preflight_blocked = True
                            break
                        overridden_events.append({
                            "step": len(_H), "level": before["raw"]["level"], "state_hash": before["hash"],
                            "action": label, "guard": pname, "outcome": "overridden",
                            "reason": why,
                        })
                    elif not force:
                        _S.setdefault("preflight_invocations", []).append({"name": pname, "ok": True, "blocked": False})
                finally:
                    _S["forbid_actions"] = previous_forbid
        if preflight_blocked:
            break
        if replay_prefix:
            actor_origin = "replay_prefix"
        elif call["action"] == "RESET" and before["raw"].get("state") == "GAME_OVER":
            actor_origin = "solver_post_death"
        else:
            actor_origin = "solver_voluntary"
        forecast = _forecast(before, label)
        guard = (_verified_world_model(before) if _S.get("model_on", True) and use_model_guard and not replay_prefix
                 and call["action"] != "RESET" else None)
        guard_next, guard_status, guard_predicted, guard_error = None, None, None, None
        if guard:
            model = _S["model"]
            try:
                if model["mode"] == "state":
                    guard_next, guard_status = _model_step(model, guard["state"], label)
                    if guard_status != "unknown":
                        guard_predicted = model["render"](guard_next)
                elif "predict" in forecast:
                    guard_predicted = forecast["predict"]
                else:
                    guard_status = "unknown"
            except BaseException as exc:
                if type(exc).__name__ == "CellTimeoutError":
                    raise
                guard_status = "unknown"
                guard_error = "%s: %s" % (type(exc).__name__, exc)
        reply = _rpc({"t": "act", "call": call, "expect": repr(expect) if expect is not None else None})
        if "stopped" in reply:
            reason = reply["stopped"]
            break
        _S["valid"], _S["last_result"] = reply["valid_actions"], reply["result"]
        _append(reply["entry"], _S["numeric"], reply["result"])
        _T[-1]["result"]["is_replay_prefix"] = bool(replay_prefix)
        _T[-1]["result"]["actor_origin"] = actor_origin
        _bind()
        executed += 1
        reset = reset or call["action"] == "RESET"
        level_changed = level_changed or _H[-1]["raw"]["levels_completed"] != before["raw"]["levels_completed"]
        lines.append(reply["line"])
        grids = _H[-1]["grids"]
        if len(grids) > 2:
            transient = _transient(grids)
            if transient:
                lines[-1] += "  [animation: %d transient cells across %d frames; call anim_summary(%d) once instead of dumping frames_of(%d)]" % (
                    transient, len(grids), len(_H) - 1, len(_H) - 1)
        fact = _observe(before, forecast, source)
        reply["result"]["causal_changed_cells"] = fact["causal_changed_cells"]
        fact["is_replay_prefix"] = bool(replay_prefix)
        fact["actor_origin"] = actor_origin
        if (call["action"] != "RESET" and not level_changed and _H[-1]["raw"].get("state") != "GAME_OVER"
                and _H[-1]["hash"] == _level_start_hash(before["raw"]["level"]) and before["hash"] != _H[-1]["hash"]):
            fact["env_reset_detected"] = True
        if overridden_events:
            override_res = ("level_up" if fact.get("level_up") else "death" if fact.get("death")
                            else "new_state" if fact.get("new") and fact.get("changed") else "repeat_or_noop")
            for ev in overridden_events:
                ev["override_result"] = override_res
                _S.setdefault("guard_events", []).append(ev)
        prior_discovery = _S.get("active_discovery")
        if call["action"] == "RESET":
            _S["active_discovery"] = None
        elif prior_discovery and prior_discovery["after_hash"] == before["hash"]:
            prior_discovery["followups_from_after"] += 1
        if fact["new"] and fact["causal_changed_cells"] > 0 and not fact["death"] and call["action"] != "RESET":
            _S["active_discovery"] = {
                "level": fact["level"], "step": fact["step"], "attempt_id": fact["attempt_id"], "before_hash": fact["before_hash"],
                "action": fact["action"], "after_hash": fact["after_hash"], "changed_cells": fact["changed_cells"],
                "change_box": fact["change_box"], "followups_from_after": 0, "max_chain_depth": 0,
            }
            if prior_discovery and prior_discovery["followups_from_after"]:
                _S["active_discovery"]["max_chain_depth"] = prior_discovery.get("max_chain_depth", 0) + 1
        probe = _S.pop("branch_probe", None)
        if probe is not None:
            name, plan, plan_index, level, board_hash, valid = probe
            suggested = plan[plan_index]
            comparable = (level == before["raw"]["level"] and board_hash == before["hash"]
                          and valid == prior_valid)
            fact["branch_handoff"] = {
                "tool": name, "suggested": suggested, "actual": label, "comparable": comparable,
                "plan_index": plan_index, "plan_length": len(plan),
                "matched": comparable and suggested == label,
                "aligned": comparable and suggested == label and expect is not None and not _is_vacuous_expect(expect),
                "repeat_mismatch": comparable and suggested != label and bool(fact.get("same")),
            }
            if comparable and suggested == label and plan_index + 1 < len(plan) and not level_changed:
                _S["branch_probe"] = (name, plan, plan_index + 1, _H[-1]["raw"]["level"], _H[-1]["hash"], tuple(_S["valid"]))
        lines[-1] += _echo(fact)
        if guard:
            if guard_status == "unknown":
                reason = "world_model_unknown"
                _rpc({"t": "model_stop", "reason": reason})
                _S["model"]["validation"] = None
                lines[-1] += "  <- world_model_unknown%s; batch stopped" % (
                    ": " + guard_error[:120] if guard_error else "")
                break
            difference = _model_differences(guard_predicted, _H[-1]["grids"][-1], before["grids"][-1])
            status_error = (_model_status_error(guard_status, before, _H[-1])
                            if _S["model"]["mode"] == "state" else None)
            if difference.get("error") or difference["diff_count"] or status_error:
                reason = "world_model_mismatch"
                _rpc({"t": "model_stop", "reason": reason})
                _S["model"]["validation"] = None
                lines[-1] += "  <- world_model_mismatch diff_count=%s sample_diffs=%s%s" % (
                    difference.get("diff_count"), difference.get("sample_diffs", [])[:4],
                    " reason=" + (difference.get("error") or status_error) if difference.get("error") or status_error else "")
                break
            guard["state"] = guard_next
            guard.update(history_len=len(_H), hash=_H[-1]["hash"], level=_H[-1]["raw"]["level"])
            if level_changed:
                _S["model"]["validation"] = None
        elif _S.get("model"):
            _S["model"]["validation"] = None
        if replay_prefix and _H[-1]["hash"] != replay_expected:
            reason = "REPLAY_DIVERGENCE"
            lines[-1] += "  <- REPLAY_DIVERGENCE: expected %s, observed %s" % (replay_expected, _H[-1]["hash"])
            break
        vacuous_expect = expect is not None and _is_vacuous_expect(expect)
        if expect is not None:
            hit = _expect_ok(expect, before, _H[-1], reply["result"])
            if vacuous_expect:
                if executed == 1:
                    lines[-1] += "  [vacuous expect=%r: covers both 0-change noop and large changes; use a non-zero range or lambda(before, after) to test a specific hypothesis]" % (expect,)
            else:
                log = _S.setdefault("expect_log", [])
                log.append(bool(hit))
                del log[:-10]
            if not hit:
                surprise = True
                reason = "surprise"
                lines[-1] += "  <- SURPRISE: did not match expect"
                break
        if reply.get("halt"):
            reason = reply["halt"]
            break
        after = _H[-1]
        if stop_on_noop and not force and not replay_prefix and call["action"] != "RESET" \
                and fact["causal_changed_cells"] == 0:
            lines[-1] += "  <- no interior change; batch stopped (stop_on_noop=False to continue)"
            reason = "noop"
            break
        if label == consec_same_label and not fact["changed"]:
            consec_same_no_new += 1
        else:
            consec_same_label = label
            consec_same_no_new = 0 if fact["changed"] else 1
        if not force and not replay_prefix and (expect is None or vacuous_expect) and call["action"] != "RESET" and consec_same_no_new >= 4:
            inv = _action_invariant_summary()
            inv_note = (" | " + inv) if inv else ""
            lines[-1] += "  <- %d identical actions without interior change or expect=; batch stopped (pass expect=... or force=True to override%s)" % (
                consec_same_no_new, inv_note)
            reason = "unchecked_repeat"
            break
        if stop_on == "change" and diff(before["grids"][-1], after["grids"][-1])["count"] or \
                stop_on == "no_change" and not diff(before["grids"][-1], after["grids"][-1])["count"] or \
                callable(stop_on) and stop_on(_frame(before), _frame(after)):
            reason = "stop_on"
            break
    latest = _H[-1]["raw"]
    log = _S.get("expect_log") or []
    summary = {"executed_count": executed, "requested": len(items), "stopped_early": reason is not None,
               "stop_reason": reason, "level": latest["level"], "levels_completed": latest["levels_completed"],
               "win_levels": latest.get("win_levels", 0), "state": latest["state"], "level_changed": level_changed,
               "reset": reset, "valid_actions": list(_S["valid"]), "lines": lines, "skipped_noops": skipped,
               "surprise": surprise, "expect_hits": "%d/%d" % (sum(log), len(log)) if log else None}
    _S["last_result"] = summary
    _bind()
    return summary


def _note(text):
    notes = _S.setdefault("notes", [])
    if text not in notes:
        notes.append(text)


def _doc(text):
    return (text or "").strip().split("\n")[0][:120]


def _key(entry):
    if "key" not in entry:
        value, fn = None, (_S.get("model") or {}).get("state_key")
        if fn:
            try:
                value = "k:" + repr(fn(_frame(entry)))
            except BaseException as exc:
                if type(exc).__name__ == "CellTimeoutError":
                    raise
                _note("model.state_key raised %s: %s" % (type(exc).__name__, exc))
        entry["key"] = value or _grid_hash(_interior(entry["grids"][-1]))
    return entry["key"]


def _ledger(t):
    before, after = _key(t["before"]), _key(t["after"])
    seen = _S["seen"]
    seen.add(before)
    prev = _S["tries"].setdefault((before, t["action"]), [])
    step = t["after"]["raw"]["step"]
    fact = {"step": step, "action": t["action"], "tries": len(prev), "same": bool(prev) and all(a == after for _, a in prev),
            "last_try": prev[-1][0] if prev else None, "new": after not in seen}
    prev.append((step, after))
    seen.add(after)
    if t["after"]["raw"]["state"] == "GAME_OVER" and t["before"]["raw"]["state"] != "GAME_OVER":
        mark = (before, t["action"])
        fact["same_death"] = next((s for m, s in _S["deaths"] if m == mark), None)
        _S["deaths"].append((mark, step))
    return fact


def _rebuild():
    _S.update(tries={}, seen=set(), deaths=[], mouse_tries={})
    for entry in _H:
        entry.pop("key", None)
    if _H:
        _S["seen"].add(_key(_H[0]))
    for t in _T:
        _ledger(t)


def _forecast(entry, label):
    model, out = _S.get("model") or {}, {}
    for name in ("predict", "is_fatal"):
        if model.get(name):
            try:
                out[name] = model[name](_frame(entry), label)
                if name == "predict":
                    model["runtime_error"] = None
            except BaseException as exc:
                if type(exc).__name__ == "CellTimeoutError":
                    raise
                _note("model.%s raised %s: %s" % (name, type(exc).__name__, exc))
                hint = _introspective_hint(exc)
                msg = "%s: %s%s" % (type(exc).__name__, exc, (" | " + hint) if hint else "")
                model["runtime_error"] = msg[:220]
    return out


def _off(predicted, actual, before=None):
    try:
        if isinstance(predicted, dict):
            if before is None:
                raise ValueError("sparse prediction needs previous frame")
            changed = {(r, c) for r, row in enumerate(actual) for c, value in enumerate(row) if value != before[r][c]}
            for (r, c), value in predicted.items():
                if not (0 <= r < len(actual) and 0 <= c < len(actual[r]) and isinstance(value, int)):
                    raise ValueError("invalid sparse prediction cell")
            return sum(actual[r][c] != predicted[r, c] for r, c in predicted) + len(changed - predicted.keys())
        cells = _cells(predicted)
        return sum(1 for r, row in enumerate(actual) for c, value in enumerate(row) if cells[r][c] != -1 and cells[r][c] != value)
    except BaseException as exc:
        if type(exc).__name__ == "CellTimeoutError":
            raise
        _note("model.predict must return a grid or sparse changed-cell dict; got %s" % type(predicted).__name__)
        return None


def _model_differences(predicted, actual, before=None):
    """Compare a model grid with a real frame; -1 is an explicit wildcard."""
    try:
        actual = _cells(actual)
        diffs = []
        if isinstance(predicted, dict):
            if before is None:
                raise ValueError("sparse predictions need a previous frame")
            for key, expected in predicted.items():
                if (not isinstance(key, tuple) or len(key) != 2 or
                        not all(type(pos) is int for pos in key) or
                        not (0 <= key[0] < len(actual) and 0 <= key[1] < len(actual[key[0]])) or
                        type(expected) is not int):
                    raise ValueError("invalid sparse prediction cell")
            positions = {(r, c) for r, row in enumerate(actual) for c, value in enumerate(row)
                         if value != before[r][c]} | set(predicted)
            cells = ((r, c, predicted.get((r, c), before[r][c]), actual[r][c]) for r, c in sorted(positions))
        else:
            rows = _cells(predicted)
            if (len(rows) != len(actual) or any(len(row) != len(actual[r]) for r, row in enumerate(rows))):
                raise ValueError("model render shape differs from the current frame")
            cells = ((r, c, value, actual[r][c]) for r, row in enumerate(rows) for c, value in enumerate(row))
        count = 0
        for r, c, expected, observed in cells:
            if type(expected) is not int:
                raise ValueError("model render values must be integers")
            if expected != -1 and expected != observed:
                count += 1
                if len(diffs) < 8:
                    diffs.append({"row": r, "col": c, "expected": expected, "actual": observed})
        return {"diff_count": count, "sample_diffs": diffs}
    except (TypeError, ValueError, IndexError, KeyError) as exc:
        return {"error": "%s: %s" % (type(exc).__name__, exc)}


def _model_level_trace():
    if not _H:
        return None, []
    latest = _H[-1]["raw"]
    level, completed = latest["level"], latest["levels_completed"]
    last_boundary = max((index for index, entry in enumerate(_H)
                         if entry["action"] == "RESET" or entry["raw"]["level"] != level
                         or entry["raw"]["levels_completed"] != completed), default=-1)
    start = last_boundary if last_boundary >= 0 and _H[last_boundary]["action"] == "RESET" else last_boundary + 1
    initial = _H[start] if start < len(_H) else None
    eligible = {id(entry) for entry in _H[start:]}
    trace = [t for t in _T if t["before"]["raw"]["level"] == level
             and t["after"]["raw"]["level"] == level
             and t["before"]["raw"]["levels_completed"] == completed
             and t["after"]["raw"]["levels_completed"] == completed
             and id(t["before"]) in eligible]
    return initial, trace


def _model_step(model, state, label):
    result = model["step"](state, label)
    if not isinstance(result, (list, tuple)) or len(result) != 2:
        raise ValueError("model.step must return (next_state, status)")
    nxt, status = result
    if status not in ("ok", "win", "game_over", "unknown"):
        raise ValueError("model.step returned an unknown status")
    hash(nxt)
    return nxt, status


def _model_status_error(status, before, after):
    if status == "unknown":
        return "unknown model transition"
    won = (after["raw"]["levels_completed"] > before["raw"]["levels_completed"]
           or after["raw"]["state"] == "WIN")
    died = after["raw"]["state"] == "GAME_OVER"
    if (status == "win") != won or (status == "game_over") != died:
        return "model status=%s, actual=%s" % (status, "win" if won else "game_over" if died else "ok")
    return None


def test_world_model():
    """Replay recorded transitions from this level, giving the first concrete counterexample."""
    model = _S.get("model") or {}
    model["validation"] = None
    report = {"passed": False, "checked": 0, "exact": 0, "first_mismatch": None}
    if not model.get("source"):
        report["error"] = "no_model"
        return report
    if model.get("error") or model.get("mode") == "invalid":
        report["error"] = model.get("error") or "model needs initial_state/step/render or predict"
        return report
    initial, trace = _model_level_trace()
    if initial is None:
        report["error"] = "no_frame"
        return report
    state = None
    if model["mode"] == "state":
        try:
            state = model["initial_state"](_frame(initial))
            hash(state)
            initial_diff = _model_differences(model["render"](state), initial["grids"][-1])
            if initial_diff.get("error") or initial_diff["diff_count"]:
                report["first_mismatch"] = {"step": initial["raw"]["step"], "action": "<initial>", **initial_diff}
                return report
        except BaseException as exc:
            if type(exc).__name__ == "CellTimeoutError":
                raise
            report["error"] = "initial_state/render: %s: %s" % (type(exc).__name__, exc)
            return report
    for t in trace:
        if t["action"] == "RESET":
            if model["mode"] == "state":
                try:
                    state = model["initial_state"](_frame(t["after"]))
                    hash(state)
                except BaseException as exc:
                    if type(exc).__name__ == "CellTimeoutError":
                        raise
                    report["error"] = "initial_state after RESET: %s: %s" % (type(exc).__name__, exc)
                    return report
            continue
        report["checked"] += 1
        try:
            if model["mode"] == "state":
                state, status = _model_step(model, state, t["action"])
                if status == "unknown":
                    report["first_mismatch"] = {"step": t["after"]["raw"]["step"], "action": t["action"],
                                                "diff_count": None, "sample_diffs": [], "reason": "unknown"}
                    return report
                predicted = model["render"](state)
                status_error = _model_status_error(status, t["before"], t["after"])
            else:
                predicted = model["predict"](_frame(t["before"]), t["action"])
                status_error = None
            difference = _model_differences(predicted, t["after"]["grids"][-1], t["before"]["grids"][-1])
        except BaseException as exc:
            if type(exc).__name__ == "CellTimeoutError":
                raise
            report["error"] = "model transition: %s: %s" % (type(exc).__name__, exc)
            return report
        if difference.get("error") or difference["diff_count"] or status_error:
            report["first_mismatch"] = {"step": t["after"]["raw"]["step"], "action": t["action"],
                                        "diff_count": difference.get("diff_count"),
                                        "sample_diffs": difference.get("sample_diffs", []),
                                        **({"reason": difference.get("error") or status_error}
                                           if difference.get("error") or status_error else {})}
            return report
        report["exact"] += 1
    report["passed"] = report["checked"] > 0
    if not report["passed"]:
        report["error"] = "no_transition_evidence"
    model["validation"] = {"report": report, "state": state, "history_len": len(_H),
                           "hash": _H[-1]["hash"], "level": _H[-1]["raw"]["level"]} if report["passed"] else None
    return report


def _verified_world_model(before):
    model = _S.get("model") or {}
    check = model.get("validation")
    return (check if check and check["report"]["passed"] and check["history_len"] == len(_H)
            and check["hash"] == before["hash"] and check["level"] == before["raw"]["level"] else None)


def plan_with_model(goal="win", max_nodes=20000, max_depth=64, timeout_s=10):
    """Search the Agent-authored model in a disposable host kernel; never execute the path."""
    if goal not in ("win", "unknown"):
        raise ValueError("goal must be win or unknown")
    if type(max_nodes) is not int or not 1 <= max_nodes <= 20000:
        raise ValueError("max_nodes must be in 1..20000")
    if type(max_depth) is not int or not 1 <= max_depth <= 64:
        raise ValueError("max_depth must be in 1..64")
    if (not isinstance(timeout_s, (int, float)) or isinstance(timeout_s, bool)
            or not 0 < timeout_s <= 10):
        raise ValueError("timeout_s must be in (0, 10]")
    report = test_world_model()
    if not report["passed"] or (_S.get("model") or {}).get("mode") != "state":
        return {"found": False, "goal": goal, "actions": [], "nodes_expanded": 0,
                "elapsed_ms": 0, "reason": "model_not_verified"}
    reply = _rpc({"t": "plan_model", "goal": goal, "max_nodes": max_nodes,
                  "max_depth": max_depth, "timeout_s": timeout_s})
    if "plan" in reply:
        return reply["plan"]
    return {"found": False, "goal": goal, "actions": [], "nodes_expanded": 0,
            "elapsed_ms": 0, "reason": str(reply.get("error") or "planner_unavailable")[:160]}


def _plan_model_local(goal, max_nodes, max_depth, timeout_s):
    import itertools, time
    from collections import deque
    started = time.monotonic()
    def result(found, actions, nodes, reason=None):
        answer = {"found": found, "goal": goal, "actions": actions, "nodes_expanded": nodes,
                  "elapsed_ms": round((time.monotonic() - started) * 1000)}
        if reason:
            answer["reason"] = reason
        return answer
    report = test_world_model()
    model = _S.get("model") or {}
    if not report["passed"] or model.get("mode") != "state":
        return result(False, [], 0, "model_not_verified")
    state = model["validation"]["state"]
    queue = deque([(state, [])])
    seen = {state}
    nodes, depth_limited = 0, False
    while queue:
        if time.monotonic() - started >= timeout_s:
            return result(False, [], nodes, "timeout")
        if nodes >= max_nodes:
            return result(False, [], nodes, "node_limit")
        current, path = queue.popleft()
        nodes += 1
        if len(path) >= max_depth:
            depth_limited = True
            continue
        try:
            raw_actions = (model["candidate_actions"](current) if "candidate_actions" in model
                           else [a for a in _S["valid"] if a not in ("RESET", "UNDO", "MOUSE")])
            candidates = list(itertools.islice(iter(raw_actions), 65))
            if len(candidates) > 64:
                return result(False, [], nodes, "too_many_candidates")
            for raw in candidates:
                action = _normalize_action(raw)
                name = action["action"]
                if (name not in _S["valid"] or name in ("RESET", "UNDO")
                        or name == "MOUSE" and (type(action.get("x")) is not int or type(action.get("y")) is not int)):
                    continue
                label = name if name != "MOUSE" else "MOUSE(x=%s,y=%s)" % (action["x"], action["y"])
                nxt, status = _model_step(model, current, label)
                steps = path + [_call_of(label)]
                if status == goal:
                    return result(True, steps, nodes)
                if status in ("unknown", "win", "game_over"):
                    continue
                if nxt not in seen:
                    seen.add(nxt)
                    queue.append((nxt, steps))
        except BaseException as exc:
            return result(False, [], nodes, "model_error: %s: %s" % (type(exc).__name__, exc))
    return result(False, [], nodes, "depth_limit" if depth_limited else "no_path")


def _changed_positions(before, after):
    a, b = _cells(before), _cells(after)
    return {(r, c) for r in range(len(b)) for c in range(len(b[r])) if a[r][c] != b[r][c]}


def _invariant_tiles(limit=36):
    if not _T:
        return {}
    level = _H[-1]["raw"]["level"]
    groups, count, changed_sets = {}, 0, []
    for t in _T[-limit:]:
        if t["action"] == "RESET" or t["before"]["raw"]["level"] != level:
            continue
        before, after = t["before"]["grids"][-1], t["after"]["grids"][-1]
        positions = _changed_positions(before, after)
        if positions:
            tiles = {(r // 4, c // 4) for r, c in positions}
            groups.setdefault(t["action"].split("(")[0], set()).update(tiles)
            changed_sets.append(positions)
            count += 1
    if len(groups) < 2 or count < 3:
        return {}
    shared = set.intersection(*groups.values())
    if len(shared) > 8:
        return {}
    return {tile: {pos for positions in changed_sets for pos in positions
                   if (pos[0] // 4, pos[1] // 4) == tile
                   and sum(pos in previous for previous in changed_sets) >= 3}
            for tile in shared}


def _change_counts(before, after):
    positions = _changed_positions(before, after)
    invariant = sum(pos in _invariant_tiles().get((pos[0] // 4, pos[1] // 4), ()) for pos in positions)
    return len(positions) - invariant, invariant


def _action_invariant_summary(limit=36):
    if not _T or not _H:
        return ""
    level = _H[-1]["raw"]["level"]
    by_kind, by_label = {}, {}
    total = 0
    for t in _T[-limit:]:
        if t["action"] == "RESET" or t["before"]["raw"]["level"] != level:
            continue
        before, after = t["before"]["grids"][-1], t["after"]["grids"][-1]
        positions = _changed_positions(before, after)
        if not positions:
            continue
        kind = t["action"].split("(")[0]
        for store, key in ((by_kind, kind), (by_label, t["action"])):
            store.setdefault(key, set()).update(positions)
        total += 1
    groups = by_kind if len(by_kind) >= 2 else by_label
    if len(groups) < 2 or total < 3:
        return ""
    shared_positions = set.intersection(*groups.values())
    tiles = sorted({(r // 4, c // 4) for r, c in shared_positions})
    if not tiles or len(tiles) > 8:
        return ""
    boxes = ["(%d..%d,%d..%d)" % (tr * 4, tr * 4 + 3, tc * 4, tc * 4 + 3) for tr, tc in tiles[:4]]
    more = " (+%d)" % (len(tiles) - 4) if len(tiles) > 4 else ""
    return "action-invariant regions [%s]%s changed across %d distinct actions" % (
        ", ".join(boxes), more, len(groups))


def _causal_briefing(limit=36):
    if not _T or not _H:
        return ""
    level = _H[-1]["raw"]["level"]
    stats = {}
    for t in _T[-limit:]:
        if t["action"] == "RESET" or t["before"]["raw"]["level"] != level:
            continue
        before, after = t["before"]["grids"][-1], t["after"]["grids"][-1]
        d = diff(before, after)
        before_hash = t["before"]["hash"][:8]
        key = (before_hash, t["action"])
        entry = stats.setdefault(key, {"n": 0, "min_c": d["count"], "max_c": d["count"], "new": 0, "bboxes": set()})
        entry["n"] += 1
        entry["min_c"] = min(entry["min_c"], d["count"])
        entry["max_c"] = max(entry["max_c"], d["count"])
        if gameplay_changed(before, after):
            entry["new"] += 1
        if "bbox" in d and len(entry["bboxes"]) < 3:
            entry["bboxes"].add(str(d["bbox"]))
    lines = []
    for (before_hash, action), e in list(stats.items())[-8:]:
        span = "%d" % e["min_c"] if e["min_c"] == e["max_c"] else "%d-%d" % (e["min_c"], e["max_c"])
        lines.append("from %s via %s x%d: %s cells, interior_changed=%d, bbox=%s" % (
            before_hash, action, e["n"], span, e["new"], ",".join(sorted(e["bboxes"])) or "none"))
    inv = _action_invariant_summary(limit)
    if inv:
        lines.append("Invariant: " + inv)
    return "\n".join(lines)[:900]


def _observe(before, forecast, source):
    t, after = _T[-1], _H[-1]
    fact = _ledger(t)
    d = diff(before["grids"][-1], after["grids"][-1])
    causal, invariant = _change_counts(before["grids"][-1], after["grids"][-1])
    changed_syms = sorted({v for _, _, a_v, b_v in d.get("cells", []) for v in (a_v, b_v)})
    level = before["raw"]["level"]
    attempt_id = sum(1 for transition in _T if transition["before"]["raw"]["level"] == level
                     and transition["action"] == "RESET" and not transition["result"].get("is_replay_prefix"))
    objects = frame_diff(_frame(before), _frame(after))
    fact.update(level=level, attempt_id=attempt_id,
                before_hash=before["hash"], after_hash=after["hash"],
                obj_delta={"moved": len(objects.get("moved", [])),
                           "appeared": len(objects.get("appeared", [])),
                           "disappeared": len(objects.get("disappeared", []))},
                is_reset=t["action"] == "RESET", is_replay_prefix=bool(t["result"].get("is_replay_prefix")),
                actor_origin=t["result"].get("actor_origin") or (
                    "replay_prefix" if t["result"].get("is_replay_prefix")
                    else "solver_post_death" if t["action"] == "RESET" and before["raw"].get("state") == "GAME_OVER"
                    else "solver_voluntary"
                ),
                changed=causal > 0,
                changed_cells=d["count"], causal_changed_cells=causal, invariant_changed_cells=invariant,
                change_box=list(d["bbox"]) if "bbox" in d else None,
                changed_symbols=changed_syms,
                death=after["raw"]["state"] == "GAME_OVER" and before["raw"]["state"] != "GAME_OVER",
                level_up=after["raw"]["levels_completed"] != before["raw"]["levels_completed"], source=source,
                fatal=bool(forecast.get("is_fatal")), claims_failed=[], claims_held=[], verify_failed=[],
                predict_off=_off(forecast["predict"], after["grids"][-1], before["grids"][-1]) if "predict" in forecast else None)
    if t["action"] == "RESET" or fact["level_up"]:
        _S.setdefault("mouse_tries", {}).clear()
    elif t["action"].startswith("MOUSE(x="):
        match = re.match(r"MOUSE\(x=(\d+),y=(\d+)\)", t["action"])
        if match:
            x, y = map(int, match.groups())
            grid = before["grids"][-1]
            if 0 <= y < len(grid) and 0 <= x < len(grid[y]):
                color, todo, cells = grid[y][x], [(y, x)], {(y, x)}
                while todo:
                    cy, cx = todo.pop()
                    for ny, nx in ((cy - 1, cx), (cy + 1, cx), (cy, cx - 1), (cy, cx + 1)):
                        if 0 <= ny < len(grid) and 0 <= nx < len(grid[ny]) and (ny, nx) not in cells and grid[ny][nx] == color:
                            cells.add((ny, nx))
                            todo.append((ny, nx))
                region = (color, tuple(sorted(cells))) if len(cells) <= 256 else ("block", x // 4, y // 4)
                board = _key(before)
                key = (board, region)
                tries = _S.setdefault("mouse_tries", {})
                if fact["changed"] or fact["new"]:
                    tries.pop(key, None)
                    fact["region_tries"] = 0
                else:
                    fact["region_tries"] = tries.get(key, 0) + 1
                    tries[key] = fact["region_tries"]
                fact["ineffective_regions"] = len({r for b, r in tries if b == board})
    if fact["predict_off"] is not None:
        model = _S["model"]
        model["tested"] = model.get("tested", 0) + 1
        model["correct"] = model.get("correct", 0) + (fact["predict_off"] == 0)
        row = model.setdefault("by_level", {}).setdefault(str(fact["level"]), {"tested": 0, "correct": 0})
        row["tested"] += 1
        row["correct"] += fact["predict_off"] == 0
        live_row = model.setdefault("live", {}).setdefault(str(fact["level"]), {"tested": 0, "correct": 0})
        live_row["tested"] += 1
        live_row["correct"] += fact["predict_off"] == 0
        if fact["predict_off"] > 0:
            model["last_fail"] = {"step": fact["step"], "action": fact["action"], "off": fact["predict_off"], "level": fact["level"]}
    for name, claim in sorted((_S.get("claims") or {}).items()):
        if claim.get("fn"):
            verdict = _judge_claim(name, claim, t)
            if verdict is not None:
                fact["claims_held" if verdict else "claims_failed"].append(name)
    for cid, entry in sorted((_S.get("memory_checks") or {}).items()):
        if entry.get("code") is not None and not entry.get("stats", {}).get("unscoped") and entry.get("stats", {}).get("live_counter", 0) < (1 if os.environ.get("ARC_LAYERED_VERIFY_WITNESSES") == "0" else 2):
            verdict = _judge_memory(cid, entry, t)
            if verdict is False:
                entry["stats"]["live_counter"] = entry["stats"].get("live_counter", 0) + 1
                fact["verify_failed"].append(cid)
    _S.setdefault("steps", []).append(fact)
    return fact


def _echo(fact):
    out = ""
    if fact.get("new") and fact.get("changed") and fact.get("action") != "RESET":
        out += "  [DISCOVERY: new state %s reached via %s; diff=%s cells. Follow through from this state before resetting.]" % (
            fact.get("after_hash", "")[:6], fact["action"], fact.get("changed_cells", "?"))
    if fact["tries"]:
        out += "  [tried %d time%s before from this board%s]" % (
            fact["tries"], "s" if fact["tries"] > 1 else "", ", same result each time" if fact["same"] else "")
    if fact.get("region_tries", 0) >= 2:
        out += "  [ineffective clicks in this region: %d; ineffective regions on this board: %d]" % (
            fact["region_tries"], fact.get("ineffective_regions", 1))
    if fact["tries"] >= 2 and fact["same"]:
        board = _key(_T[-1]["before"])
        tried = sorted({action for key, action in _S["tries"] if key == board})
        untried = sorted(action for action in _S["valid"] if action not in tried and action != "MOUSE")
        out += "  [from this board: tried=%s; untried valid=%s]" % (tried, untried)
    if fact["predict_off"]:
        out += "  [predict: %d cells off]" % fact["predict_off"]
    if fact["death"]:
        out += "  [death%s%s]" % (
            "; repeats the death at step %d (same board, same action)" % fact["same_death"]
            if fact.get("same_death") is not None else "", "; is_fatal had flagged it" if fact["fatal"] else "")
    elif fact["fatal"]:
        out += "  [is_fatal flagged this action; it was not fatal]"
    for name in fact["claims_failed"]:
        witness = (_S.get("claim_outbox") or {}).get(name, {}).get("witness")
        out += "  [claims/%s failed%s]" % (name, ": " + witness if witness else "")
    for cid in fact.get("verify_failed") or []:
        witness = (_S.get("memory_checks") or {}).get(cid, {}).get("stats", {}).get("witness")
        out += "  [verify/%s failed%s]" % (cid, ": " + witness if witness else "")
    return out


def _load(path, source):
    mod_name = path[5:-3].replace("/", ".")
    if path.startswith("work/lib/") and path.endswith(".py"):
        module = _CallableToolModule(mod_name, path[9:-3])
    else:
        module = types.ModuleType(mod_name)
    module.__file__ = path
    module.__dict__.update(_API)
    module.__dict__.update(_live_globals())
    module.__dict__["__builtins__"] = _S["ns"]["__builtins__"]
    exec(compile(source, path, "exec"), module.__dict__)
    return module


def _file(op, path, data=None):
    req = {"t": "file", "op": op, "path": str(path), "data": data}
    reply = _rpc(req)
    if "error" in reply:
        raise (FileNotFoundError if reply.get("missing") else PermissionError)(reply["error"])
    return reply.get("data")


class _WorkFile(io.StringIO):
    def __init__(self, path, initial):
        super().__init__()
        self._path = path
        self.write(initial)

    def close(self):
        if not self.closed:
            data = self.getvalue()
            super().close()
            updated = _file("write", self._path, data)
            if updated is not None:
                _sync_work(updated)


def _open(path, mode="r", *args, **kwargs):
    if "b" in mode:
        raise ValueError("work/ supports text files only")
    clean = str(path).replace("\\", "/").lstrip("./")
    if "components/" in clean or clean.endswith("/components") or clean == "components":
        import posixpath
        norm = posixpath.normpath(clean)
        if not (norm == "work" or norm.startswith("work/")) or "harness/components" in norm:
            raise PermissionError("direct writes to component storage are blocked (%s); use reflect_component(op, kind, name, ...)" % path)
    if "r" in mode and "+" not in mode:
        return io.StringIO(_file("read", path))
    initial = ""
    if "a" in mode or "+" in mode:
        with contextlib.suppress(FileNotFoundError):
            initial = _file("read", path)
    return _WorkFile(path, initial)


def _is_work_path(path):
    clean = str(path).replace("\\", "/").lstrip("./")
    return clean == "work" or clean.startswith("work/")


def _judge_claim(claim_name, claim, t):
    try:
        verdict = claim["fn"](Transition(t["action"], _frame(t["before"]), _frame(t["after"]), dict(t["result"])))
    except BaseException as exc:
        if type(exc).__name__ == "CellTimeoutError":
            raise
        claim["error"] = "%s: %s" % (type(exc).__name__, exc)
        _note("claims/%s raised %s" % (claim_name, claim["error"]))
        return None
    box = _S.setdefault("claim_outbox", {}).setdefault(claim_name, {"support": 0, "counter": 0, "checked": 0,
                                                                     "levels": [], "last_fail": None})
    box["checked"] += 1
    level = t["before"]["raw"]["level"]
    per_level = box.setdefault("by_level", {}).setdefault(str(level), {"support": 0, "counter": 0, "checked": 0})
    per_level["checked"] += 1
    if verdict is True or verdict is False:
        box["support" if verdict else "counter"] += 1
        per_level["support" if verdict else "counter"] += 1
        if verdict and level not in box["levels"]:
            box["levels"].append(level)
        if not verdict:
            box["last_fail"] = t["after"]["raw"]["step"]
            box["witness"] = "L%s step %s %s, %s cells changed" % (level, t["after"]["raw"]["step"],
                t["action"], t["result"].get("changed_cells", "?"))
        return bool(verdict)
    return None


def _introspective_hint(exc, scope_names=(), max_chars=220):
    if isinstance(exc, AttributeError) and getattr(exc, "name", None):
        obj, name = getattr(exc, "obj", None), exc.name
        attrs = [a for a in dir(obj) if not a.startswith("_")][:12]
        return ("hint: %s has no %r; public attrs: [%s]" % (type(obj).__name__, name, ", ".join(attrs)))[:max_chars]
    if isinstance(exc, NameError) and getattr(exc, "name", None):
        names = [str(n) for n in scope_names if not str(n).startswith("_")]
        return ("hint: similar=%s; available=%s" % (difflib.get_close_matches(exc.name, names, n=3, cutoff=0.5), names[:12]))[:max_chars]
    return ""


def _introspect_type(obj, depth=3, max_items=6):
    kind = type(obj).__name__
    if isinstance(obj, (str, int, float, bool, type(None))):
        return kind
    if isinstance(obj, (list, tuple, set)):
        if not obj or depth <= 0:
            return kind + "[?]"
        first = obj[-1] if isinstance(obj, (list, tuple)) else next(iter(obj))
        inner = _introspect_type(first, depth - 1, max_items)
        shape = "%sx%s" % (len(obj), len(first)) if isinstance(first, (list, tuple)) else "len=%s" % len(obj)
        return "%s[%s] (%s)" % (kind, inner.split(" (")[0], shape)
    if isinstance(obj, dict):
        if depth <= 0: return "dict"
        return "dict{" + ", ".join("%s: %s" % (str(k)[:40], _introspect_type(v, depth - 1, max_items)) for k, v in list(obj.items())[:max_items]) + "}"
    if depth <= 0: return kind
    fields = []
    for name in dir(obj):
        if name.startswith("_"): continue
        try:
            value = getattr(obj, name)
        except Exception:
            continue
        if not callable(value): fields.append("%s: %s" % (name, _introspect_type(value, depth - 1, max_items)))
        if len(fields) >= max_items: break
    return kind + ("(" + ", ".join(fields) + ")" if fields else "")


_INTROSPECT_KEYS = ("current_frame", "transitions", "history", "valid_actions", "last_action_result")


def _build_type_card(bindings, max_chars=600):
    keys = [key for key in _INTROSPECT_KEYS if key in bindings]
    if not keys: keys = [key for key in bindings if not key.startswith("_")]
    return "\n".join("%s: %s" % (key, _introspect_type(bindings[key])) for key in keys)[:max_chars]


def _judge_memory(cid, entry, t):
    if entry.get("code") is None or entry.get("stats", {}).get("unscoped"):
        return None
    tr = Transition(t["action"], _frame(t["before"]), _frame(t["after"]), dict(t["result"]))
    env = {"__builtins__": _S["ns"]["__builtins__"], **_API, "t": tr,
           "before": tr.before_frame, "after": tr.after_frame, "action": tr.action}
    try:
        verdict = eval(entry["code"], env)
    except BaseException as exc:
        if type(exc).__name__ == "CellTimeoutError":
            raise
        hint = _introspective_hint(exc, env)
        entry["stats"]["error"] = "%s: %s%s" % (type(exc).__name__, exc, "\n" + hint if hint else "")
        return None
    if verdict is True or verdict is False:
        stats = entry["stats"]
        stats["checked"] += 1
        level = str(t["before"]["raw"]["level"])
        per_level = stats.setdefault("by_level", {}).setdefault(level, {"support": 0, "counter": 0, "checked": 0})
        per_level["checked"] += 1
        if verdict:
            stats["support"] += 1
            per_level["support"] += 1
        else:
            stats["counter"] += 1
            per_level["counter"] += 1
            stats["witness"] = "L%s s%s %s (%s cells)" % (
                level, t["after"]["raw"]["step"], t["action"], t["result"].get("changed_cells", "?"))
        return bool(verdict)
    return None


def _sync_memory(checks, force_rebacktest=False):
    store = _S.setdefault("memory_checks", {})
    supplied = set()
    for item in checks or []:
        cid, expr = str(item["id"]), str(item["expr"])
        supplied.add(cid)
        cur = store.get(cid)
        if cur is not None and cur["expr"] == expr and not force_rebacktest:
            continue
        stats = {"support": 0, "counter": 0, "live_counter": 0, "checked": 0, "by_level": {}, "witness": None, "error": None, "unscoped": False}
        try:
            compiled = compile(expr, "memory_verify/%s" % cid, "eval")
        except BaseException as exc:
            stats["error"] = "%s: %s" % (type(exc).__name__, exc)
            store[cid] = {"expr": expr, "code": None, "stats": stats}
            continue
        entry = {"expr": expr, "code": compiled, "stats": stats}
        for t in _T:
            _judge_memory(cid, entry, t)
        stats["live_counter"] = 0
        if len(_T) >= 3 and stats["checked"] == len(_T) and stats["support"] == 0 and stats["counter"] == len(_T):
            stats["unscoped"] = True
        store[cid] = entry
    for cid in list(store):
        if cid not in supplied:
            del store[cid]


def tool(fn=None, *, scope=None):
    if scope not in (None, "level", "game"):
        raise ValueError("@tool scope must be level or game")
    if fn is None:
        return lambda decorated: decorated
    return fn


class _Harness:
    def __repr__(self):
        return "harness(overview, search, get, verify_stats, save_memory, run_skill, loop_state, consult)" if _S.get("harness_enabled") \
            else "harness(disabled)"

    def _call(self, op, **params):
        if not _S.get("harness_enabled"):
            raise PermissionError("harness is disabled")
        reply = _rpc({"t": "harness", "op": op, **params})
        if "error" in reply:
            raise RuntimeError(reply["error"])
        return reply.get("result")

    def overview(self):
        return self._call("overview")

    def search(self, query, kind=None, limit=5):
        return self._call("search", query=str(query), kind=kind, limit=int(limit))

    def get(self, kind, name):
        return self._call("get", kind=str(kind), name=str(name))

    def verify_stats(self):
        return self._call("verify_stats")

    def loop_state(self):
        return self._call("loop_state")

    def save_memory(self, name, body, verify=None):
        return self._call("save_memory", name=str(name), body=str(body), verify=verify)

    def run_skill(self, name, **kwargs):
        return self._call("run_skill", name=str(name), kwargs=kwargs)

    def consult(self, name, question, data=None):
        return self._call("consult", name=str(name), question=str(question), data=data)


# This is a guard against accidental side effects, not a CPython security sandbox.
_TRIAL_BLOCKED_BUILTINS = frozenset({"open", "exec", "eval", "compile", "input", "breakpoint", "__import__", "globals", "locals", "vars", "dir", "exit", "quit", "help"})
_TRIAL_BLOCKED_MODULES = frozenset({"os", "sys", "subprocess", "shutil", "pathlib", "io", "socket", "http", "urllib", "ftplib", "smtplib", "ssl", "ctypes", "multiprocessing", "threading", "concurrent", "signal", "tempfile", "glob", "importlib", "builtins", "gc", "inspect", "traceback", "pickle", "marshal", "shelve", "sqlite3", "webbrowser", "venv", "ensurepip", "pip", "pty", "fcntl", "resource", "mmap", "posix", "nt", "_io", "_osx_support", "_winapi", "winreg", "msvcrt", "termios", "syslog", "curses", "linecache", "code", "codeop", "work", "lib", "__main__"})


def _trial_import(name, globals=None, locals=None, fromlist=(), level=0):
    if level != 0 or not name or name.split(".")[0] in _TRIAL_BLOCKED_MODULES or any(item in _TRIAL_BLOCKED_MODULES for item in (fromlist or ())):
        raise ImportError("module %r is blocked in read-only trial_at" % (name,))
    return builtins.__import__(name, globals, locals, fromlist, level)


def trial_at(k, fn, *args):
    """Run a self-contained observation function at the prefix before transition k."""
    name = fn._entry_name if isinstance(fn, _CallableToolModule) else getattr(fn, "__name__", None)
    try:
        if not _S.get("forbid_actions"):
            raise PermissionError("trial_at is available during boundary evolution")
        if type(k) is not int or not 0 <= k < len(_H):
            raise IndexError("trial index outside recorded history")
        value = _run_readonly_trial(fn, _build_trial_globals(k), *args)
    except BaseException as exc:
        _S.setdefault("trial_calls", []).append({"name": name, "index": k, "ok": False, "error": type(exc).__name__})
        raise
    sample = {"name": name, "index": k, "ok": True, "value": repr(value)[:300]}
    if isinstance(value, dict):
        try:
            encoded = json.dumps(value, allow_nan=False)
            # Typed host validation is independent of the short provider-facing preview.
            if len(encoded) <= 16384:
                sample["output"] = json.loads(encoded)
        except (TypeError, ValueError):
            pass
    _S.setdefault("trial_calls", []).append(sample)
    return value


def _build_trial_globals(k):
    all_history = [HistoryEntry(e["action"], _frame(e), e["changed"], e["hash"]) for e in _H[:k + 1]]
    all_transitions = [Transition(t["action"], _frame(t["before"]), _frame(t["after"]), dict(t["result"])) for t in _T[:k]]
    level = all_history[-1].level
    history = [entry for entry in all_history if entry.level == level]
    transitions = [entry for entry in all_transitions if entry.before_frame.level == level and entry.after_frame.level == level]
    last = transitions[-1] if transitions else None
    return dict(history=history, transitions=transitions, all_history=all_history, all_transitions=all_transitions,
                current_frame=history[-1].frame,
                previous_frame=last.before_frame if last else None, last_transition=last,
                last_action=last.action if last else None, last_action_result=last.result if last else {},
                diff=diff, ascii=ascii, gameplay_changed=gameplay_changed, segment=segment)


def _is_literal_default(val):
    if val is None or isinstance(val, (bool, int, float, str, bytes)):
        return True
    if isinstance(val, tuple):
        return all(_is_literal_default(item) for item in val)
    return False


def _run_readonly_trial(fn, prefix_globals, *args):
    if isinstance(fn, _CallableToolModule):
        fn = fn.__dict__.get(fn._entry_name) or fn.__dict__.get("run")
    fn = getattr(fn, "__wrapped__", fn)
    if not isinstance(fn, types.FunctionType):
        raise TypeError("pass a function, for example trial_at(k, my_tool_fn)")
    if fn.__closure__:
        raise ValueError("trial function must not capture live values")
    if fn.__defaults__ and not all(_is_literal_default(v) for v in fn.__defaults__):
        raise ValueError("trial function must not capture live values")
    if fn.__kwdefaults__ and not all(_is_literal_default(v) for v in fn.__kwdefaults__.values()):
        raise ValueError("trial function must not capture live values")
    safe_builtins = {name: value for name, value in vars(builtins).items() if not name.startswith("_") and name not in _TRIAL_BLOCKED_BUILTINS}
    names = dict(__builtins__=safe_builtins, **prefix_globals)
    def trial_frame_diff(a=None, b=None):
        a = a if a is not None else names["previous_frame"]
        return frame_diff(a, names["current_frame"] if b is None else b) if a is not None else {
            "changed_cells": 0, "note": "no previous frame"}
    if "current_frame" in names and "previous_frame" in names:
        names["frame_diff"] = trial_frame_diff
    trial_mods = {}
    def _load_trial_dep(dep_name):
        if dep_name in trial_mods:
            return trial_mods[dep_name]
        if dep_name == "model":
            entry = _S.get("model") or {}
            mod = types.ModuleType("model")
        elif dep_name in (_S.get("lib") or {}):
            entry = _S["lib"][dep_name]
            mod = _CallableToolModule(dep_name, dep_name)
        else:
            raise ImportError("module %r is blocked in read-only trial_at" % (dep_name,))
        if not entry.get("source") or entry.get("error"):
            raise ImportError("module %r is unavailable in read-only trial_at" % (dep_name,))
        mod.__dict__.update(names)
        mod.__dict__["__name__"] = dep_name
        mod.__dict__["__builtins__"] = safe_builtins
        trial_mods[dep_name] = mod
        exec(compile(entry["source"], "trial/%s.py" % dep_name, "exec"), mod.__dict__)
        return mod
    def _scoped_trial_import(name, globals=None, locals=None, fromlist=(), level=0):
        if level == 0:
            if name == "model" or name in (_S.get("lib") or {}):
                return _load_trial_dep(name)
            if name.startswith("work.lib."):
                sub = name[len("work.lib."):]
                if "." not in sub and sub in (_S.get("lib") or {}):
                    return _load_trial_dep(sub)
        return _trial_import(name, globals, locals, fromlist, level)
    safe_builtins["__import__"] = _scoped_trial_import
    for gname, gval in (getattr(fn, "__globals__", None) or {}).items():
        if gname in names or gname == "__builtins__" or gname in _LIVE_KEYS:
            continue
        if isinstance(gval, _CallableToolModule) and gname in (_S.get("lib") or {}):
            names[gname] = _load_trial_dep(gname)
        elif gname == "model" and gval is _S.get("model_module") and (_S.get("model") or {}).get("source") and not (_S.get("model") or {}).get("error"):
            names["model"] = _load_trial_dep("model")
        elif isinstance(gval, types.ModuleType) and getattr(gval, "__name__", "").split(".")[0] not in _TRIAL_BLOCKED_MODULES and not isinstance(gval, _CallableToolModule):
            names[gname] = gval
        elif (isinstance(gval, type) or callable(gval)) and (module := (getattr(gval, "__module__", "") or "").split(".")[0]) and module not in _TRIAL_BLOCKED_MODULES:
            names[gname] = gval
    bound = types.FunctionType(fn.__code__, names, fn.__name__, fn.__defaults__, None)
    if fn.__kwdefaults__:
        bound.__kwdefaults__ = dict(fn.__kwdefaults__)
    return bound(*args)


def _extract_decorated_tools(tree, code):
    imports = []
    for stmt in tree.body:
        if isinstance(stmt, (ast.Import, ast.ImportFrom)):
            seg = ast.get_source_segment(code, stmt)
            if seg:
                imports.append(seg)
    header = ("\n".join(imports) + "\n\n") if imports else ""
    src_lines = code.splitlines()
    out = []
    for node in tree.body:
        if not isinstance(node, ast.FunctionDef):
            continue
        tool_decorators = [d for d in node.decorator_list
                           if isinstance(d, ast.Name) and d.id == "tool"
                           or isinstance(d, ast.Call) and isinstance(d.func, ast.Name) and d.func.id == "tool"]
        if not tool_decorators:
            continue
        if len(tool_decorators) != 1:
            raise ValueError("@tool may appear only once")
        decorator = tool_decorators[0]
        scope = None
        if isinstance(decorator, ast.Call):
            if decorator.args or len(decorator.keywords) != 1 or decorator.keywords[0].arg != "scope" \
                    or not isinstance(decorator.keywords[0].value, ast.Constant) \
                    or decorator.keywords[0].value.value not in ("level", "game"):
                raise ValueError("@tool requires scope=\"level\" or scope=\"game\"")
            scope = decorator.keywords[0].value.value
        if not re.match(r"^[a-z][a-z0-9_]{0,40}$", node.name):
            raise ValueError("@tool function name must be lowercase letters, digits or underscore: %r" % node.name)
        seg = ast.get_source_segment(code, node)
        if not seg:
            raise ValueError("could not extract source for @tool function '%s'" % node.name)
        first_line = min([node.lineno] + [d.lineno for d in node.decorator_list])
        leading_comments = []
        idx = first_line - 2
        while idx >= 0 and src_lines[idx].strip().startswith("#"):
            leading_comments.insert(0, src_lines[idx])
            idx -= 1
        if scope is not None:
            leading_comments = [line for line in leading_comments if not re.match(r"^\s*#\s*scope\s*:", line)]
            leading_comments.append("# scope: " + scope)
        comment_block = ("\n".join(leading_comments) + "\n") if leading_comments else ""
        is_preflight = bool(re.search(r"^\s*#\s*role\s*:\s*preflight\b", comment_block + seg, re.M))
        a = node.args
        max_args = 2 if is_preflight else 1
        if a.posonlyargs or a.vararg or a.kwonlyargs or a.kwarg or len(a.args) > max_args:
            raise ValueError("@tool function '%s' must accept 0 or 1 argument (or 2 with # role: preflight)" % node.name)
        other_decs = []
        for d in node.decorator_list:
            if d is decorator:
                continue
            dseg = ast.get_source_segment(code, d)
            if dseg:
                other_decs.append("@" + dseg)
        prefix = header + comment_block + ("\n".join(other_decs) + "\n" if other_decs else "")
        out.append((node.name, prefix + seg + "\n"))
    return out


def _makedirs(path, *args, **kwargs):
    if _is_work_path(path):
        return None
    return _os_makedirs(path, *args, **kwargs)


def _mkdir(path, *args, **kwargs):
    if _is_work_path(path):
        return None
    return _os_mkdir(path, *args, **kwargs)


def remember(fact, kind="confirmed"):
    """Persist a verified or fatal atomic fact into work/FACTS.md across compactions."""
    text = " ".join(str(fact or "").split())[:300].strip()
    if not text:
        return {"saved": False, "error": "fact text is empty"}
    clean_kind = re.sub(r"[^a-z0-9_-]", "", str(kind or "confirmed").lower())[:24] or "confirmed"
    level = (_S.get("last_result") or {}).get("level")
    if level is None and _H:
        level = _H[-1].get("level", 0)
    level = 0 if level is None else level
    step = len(_H)
    entry = "- [L%s s%s %s] %s" % (level, step, clean_kind, text)
    existing = _rpc({"t": "file", "op": "read", "path": "work/FACTS.md"})
    raw = existing.get("data") if isinstance(existing.get("data"), str) else ""
    norm_key = text.lower()
    kept = []
    for line in raw.splitlines():
        s = line.strip()
        if not s:
            continue
        body = s.split("] ", 1)[1].strip().lower() if "] " in s else s.lower()
        if body != norm_key:
            kept.append(s)
    kept.append(entry)
    kept = kept[-60:]
    payload = "\n".join(kept) + "\n"
    reply = _rpc({"t": "file", "op": "write", "path": "work/FACTS.md", "data": payload})
    if reply.get("error"):
        return {"saved": False, "error": reply["error"]}
    return {"saved": True, "path": "work/FACTS.md", "entry": entry, "count": len(kept)}


_os_makedirs, _os_mkdir = os.makedirs, os.mkdir
os.makedirs, os.mkdir = _makedirs, _mkdir
_API = dict(open=_open, submit_actions=submit_actions, test_world_model=test_world_model,
            plan_with_model=plan_with_model, diff=diff, ascii=ascii, frames_of=frames_of,
            anim_summary=anim_summary, frame_diff=frame_diff, segment=segment, gameplay_changed=gameplay_changed,
            tool=tool, remember=remember, harness=_Harness())


def _model_summary():
    model = _S.get("model") or {}
    if not model.get("source"):
        return None
    return {
        "funcs": [name for name in ("state_key", "predict", "is_fatal", "initial_state", "step", "render",
                                      "candidate_actions") if name in model],
        "mode": model.get("mode"),
        "verified": bool(_H and _verified_world_model(_H[-1])),
        "tested": model.get("tested"),
        "correct": model.get("correct"),
        "by_level": model.get("by_level", {}),
        "live": model.get("live", {}),
        "last_fail": model.get("last_fail"),
        "runtime_error": model.get("runtime_error"),
        "error": model.get("error"),
    }


def _normalize_completion(value):
    if isinstance(value, dict):
        result = {"done": bool(value.get("done", False))}
        if "progress" in value and isinstance(value["progress"], (int, float)) and not isinstance(value["progress"], bool):
            result["progress"] = value["progress"]
        if value.get("detail") is not None:
            result["detail"] = str(value["detail"])[:400]
        return result
    if isinstance(value, bool):
        return {"done": value}
    if value is None:
        return {"done": False}
    return {"done": False, "detail": ("unexpected completion_check return: %r" % (value,))[:400]}


def _run_completion_check(name):
    key = str(name)
    entry = (_S.get("lib") or {}).get(key)
    if entry is not None:
        if entry.get("error"):
            return {"done": False, "error": entry["error"]}
        mod = entry.get("module")
        if not callable(mod):
            return {"done": False, "error": "completion_check tool %r is not callable" % (name,)}
        previous = _S.get("forbid_actions")
        _S["forbid_actions"] = True
        try:
            value = mod()
        except BaseException as exc:
            if type(exc).__name__ == "CellTimeoutError":
                raise
            return {"done": False, "error": "%s: %s" % (type(exc).__name__, exc)}
        finally:
            _S["forbid_actions"] = previous
        return _normalize_completion(value)
    match = re.fullmatch(r"current_frame\.(state|level|step|levels_completed)\s*(==|!=)\s*(.+)", key)
    if match is None:
        return {"done": False, "error": "completion_check tool %r not found or unsupported expression" % (name,)}
    try:
        expected = ast.literal_eval(match.group(3))
    except (ValueError, SyntaxError):
        return {"done": False, "error": "completion_check expression %r has an invalid literal" % (name,)}
    if not isinstance(expected, (str, int, bool)):
        return {"done": False, "error": "completion_check expression %r has an unsupported literal" % (name,)}
    frame = _S["ns"]["current_frame"]
    actual = getattr(frame, match.group(1))
    value = actual == expected if match.group(2) == "==" else actual != expected
    return _normalize_completion(value)


def _dry_run_guard_replay(spec):
    spec = spec if isinstance(spec, dict) else {}
    target_level = spec.get("level")
    guards = spec.get("guards") or {}
    preflight_name = spec.get("preflight_name")
    preflight_source = spec.get("preflight_source")
    fn = None
    if preflight_source:
        safe_builtins = {name: value for name, value in vars(builtins).items() if not name.startswith("_") and name not in _TRIAL_BLOCKED_BUILTINS}
        mod_ns = {"__builtins__": safe_builtins, **_API}
        try:
            exec(compile(str(preflight_source), "dry_run_preflight.py", "exec"), mod_ns)
            if preflight_name and callable(mod_ns.get(preflight_name)):
                fn = mod_ns[preflight_name]
            else:
                fn = next((v for k, v in mod_ns.items() if not k.startswith("_") and k not in _API and k != "__builtins__" and callable(v)), None)
        except BaseException as exc:
            if type(exc).__name__ == "CellTimeoutError":
                raise
            return {"total_tested": 0, "blocked_progress_steps": [], "blocked_churn_steps": [], "blocked_other_steps": [], "errors": ["%s: %s" % (type(exc).__name__, exc)]}
    elif preflight_name:
        entry = (_S.get("lib") or {}).get(preflight_name)
        mod = entry.get("module") if entry else None
        raw_mod = getattr(mod, "_module", mod)
        fn = getattr(raw_mod, preflight_name, None) or getattr(raw_mod, "run", None) if raw_mod is not None else None
        if not callable(fn):
            return {"total_tested": 0, "blocked_progress_steps": [], "blocked_churn_steps": [], "blocked_other_steps": [], "errors": ["preflight tool %r not callable" % (preflight_name,)]}

    h_index_by_id = {id(entry): idx for idx, entry in enumerate(_H)}
    seen_hashes_by_level = {}
    fatal_edges = set()
    noop_edges = set()
    blocked_progress = []
    blocked_unconfirmed = []
    blocked_churn = []
    blocked_other = []
    errors = []
    tested = 0
    previous_forbid = _S.get("forbid_actions")
    _S["forbid_actions"] = True
    try:
        for idx, t in enumerate(_T):
            lvl = t["before"]["raw"]["level"]
            bh = t["before"]["hash"]
            ah = t["after"]["hash"]
            valid_here = list(t["before"]["raw"].get("valid_actions") or [])
            valid_tuple = tuple(valid_here)
            seen_hashes = seen_hashes_by_level.setdefault(lvl, {bh})
            in_scope = (target_level is None or lvl == target_level)
            excluded = (t["action"] == "RESET" or t["before"]["raw"].get("state") == "GAME_OVER"
                        or bool(t["result"].get("is_replay_prefix")))
            if in_scope and not excluded:
                tested += 1
                act = t["action"]
                call_dict = {"action": act}
                if act.startswith("MOUSE("):
                    m = re.match(r"MOUSE\(x=(-?\d+),y=(-?\d+)\)", act)
                    if m:
                        call_dict = {"action": "MOUSE", "x": int(m.group(1)), "y": int(m.group(2))}
                blocked = False
                if not blocked and guards.get("block_known_noop") and (lvl, bh, act, valid_tuple) in noop_edges:
                    blocked = True
                if not blocked and (guards.get("block_known_fatal_edge") or guards.get("hard_fatal_guard")) and (lvl, bh, act, valid_tuple) in fatal_edges:
                    blocked = True
                if not blocked and callable(fn):
                    try:
                        pre_idx = h_index_by_id.get(id(t["before"]))
                        if pre_idx is not None and not preflight_source:
                            verdict = _run_readonly_trial(fn, _build_trial_globals(pre_idx), _frame(t["before"]), dict(call_dict))
                        else:
                            verdict = fn(_frame(t["before"]), dict(call_dict))
                        if isinstance(verdict, dict) and verdict.get("allow") is False:
                            blocked = True
                    except BaseException as exc:
                        if type(exc).__name__ == "CellTimeoutError":
                            raise
                        errors.append("s%s %s: %s: %s" % (t["after"]["raw"].get("step", idx + 1), act, type(exc).__name__, exc))
                if blocked:
                    step_num = int(t["after"]["raw"].get("step", idx + 1))
                    causal, _ = _change_counts(t["before"]["grids"][-1], t["after"]["grids"][-1])
                    is_level_up = t["after"]["raw"]["levels_completed"] != t["before"]["raw"]["levels_completed"]
                    is_new = ah not in seen_hashes and causal > 0 and t["after"]["raw"].get("state") != "GAME_OVER"
                    is_churn = (
                        (lvl, bh, act, valid_tuple) in fatal_edges
                        or (lvl, bh, act, valid_tuple) in noop_edges
                    )
                    if is_level_up:
                        blocked_progress.append(step_num)
                    elif is_new and os.environ.get("ARC_LAYERED_GUARD_REPLAY_CONTINUATION") == "0":
                        blocked_progress.append(step_num)
                    elif is_new:
                        following = set(seen_hashes)
                        following.add(ah)
                        previous_hash = ah
                        continuation = 0
                        for later in _T[idx + 1:idx + 7]:
                            if later["before"]["raw"]["level"] != lvl or later["before"]["hash"] != previous_hash:
                                break
                            later_after = later["after"]
                            if later_after["raw"]["levels_completed"] != later["before"]["raw"]["levels_completed"]:
                                continuation = 2
                                break
                            if later_after["raw"].get("state") == "GAME_OVER":
                                break
                            later_hash = later_after["hash"]
                            later_causal, _ = _change_counts(later["before"]["grids"][-1], later_after["grids"][-1])
                            if later_hash not in following and later_causal > 0:
                                continuation += 1
                            following.add(later_hash)
                            previous_hash = later_hash
                        (blocked_progress if continuation >= 2 else blocked_unconfirmed).append(step_num)
                    elif is_churn:
                        blocked_churn.append(step_num)
                    else:
                        blocked_other.append(step_num)
            if t["after"]["raw"]["level"] == lvl:
                seen_hashes.add(ah)
                if t["after"]["raw"].get("state") == "GAME_OVER":
                    fatal_edges.add((lvl, bh, t["action"], valid_tuple))
                if not gameplay_changed(t["before"]["grids"][-1], t["after"]["grids"][-1]):
                    noop_edges.add((lvl, bh, t["action"], valid_tuple))
    finally:
        _S["forbid_actions"] = previous_forbid
    return {
        "total_tested": tested,
        "blocked_progress_steps": blocked_progress,
        "blocked_unconfirmed_steps": blocked_unconfirmed,
        "blocked_churn_steps": blocked_churn,
        "blocked_other_steps": blocked_other,
        "errors": errors[:8],
    }


def _dry_run_completion_check(spec):
    spec = spec if isinstance(spec, dict) else {}
    tool_name = str(spec.get("name") or "")
    target_level = spec.get("level")
    win_t = None
    for t in reversed(_T):
        if t["after"]["raw"]["levels_completed"] > t["before"]["raw"]["levels_completed"]:
            if target_level is None or t["before"]["raw"]["level"] == target_level:
                win_t = t
                break
    if win_t is None:
        return {"tested": False, "pre_done": None, "post_done": None, "valid": True, "error": None}
    entry = (_S.get("lib") or {}).get(tool_name)
    mod = entry.get("module") if entry else None
    if not callable(mod):
        return {"tested": True, "pre_done": None, "post_done": None, "valid": False, "error": "completion_check tool %r not callable" % (tool_name,)}
    h_index_by_id = {id(h): i for i, h in enumerate(_H)}
    pre_idx = h_index_by_id.get(id(win_t["before"]))
    post_idx = h_index_by_id.get(id(win_t["after"]))
    if pre_idx is None or post_idx is None:
        return {"tested": False, "pre_done": None, "post_done": None, "valid": True, "error": None}
    previous_forbid = _S.get("forbid_actions")
    _S["forbid_actions"] = True
    try:
        pre_norm = _normalize_completion(_run_readonly_trial(mod, _build_trial_globals(pre_idx)))
        post_norm = _normalize_completion(_run_readonly_trial(mod, _build_trial_globals(post_idx)))
        return {
            "tested": True,
            "pre_done": pre_norm["done"],
            "post_done": post_norm["done"],
            "valid": (pre_norm["done"] is False and post_norm["done"] is True),
            "error": None,
        }
    except BaseException as exc:
        return {"tested": True, "pre_done": None, "post_done": None, "valid": False, "error": "%s: %s" % (type(exc).__name__, exc)}
    finally:
        _S["forbid_actions"] = previous_forbid


def _cell(req):
    active_guards = req.get("active_guards") or {}
    _S["model_on"] = req.get("model_on", True) is True
    for name, fn in (("test_world_model", test_world_model), ("plan_with_model", plan_with_model)):
        if _S["model_on"]:
            _API[name] = fn
        else:
            _API.pop(name, None)
    _S.update(valid=req["valid_actions"],
              last_result=req["last_action_result"], numeric=req["numeric_grid"], images=[],
              skip_noops=bool(req.get("skip_noops")) or bool(active_guards.get("block_known_noop")),
              expect_on=bool(req.get("expect_enabled")),
              graph_on=bool(req.get("graph_enabled")), harness=req.get("harness_state") or {},
              forbid_actions=bool(req.get("forbid_actions")),
              harness_enabled=bool(req.get("harness_enabled")),
              publish_tools=bool(req.get("publish_tools")),
              parent_readonly_tools=bool(req.get("parent_readonly_tools")),
              deterministic_graph_friction=bool(req.get("deterministic_graph_friction")),
              preflight_tool=req.get("preflight_tool"),
              preflight_tool_binding=req.get("preflight_tool_binding"),
              preflight_invocations=[],
              active_guards=active_guards,
              guard_events=[])
    if req["reset_history"]:
        _H.clear()
        _T.clear()
        _S["level_start_hashes"] = {}
        _S["active_discovery"] = req.get("active_discovery")
    results = list(req.get("transition_results") or [])
    action_entries = sum(1 for raw in req["new_history"] if raw.get("action"))
    result_idx = max(0, len(results) - action_entries)
    for raw in req["new_history"]:
        res = None
        if raw.get("action") and result_idx < len(results):
            res = results[result_idx]
            result_idx += 1
        _append(raw, req["numeric_grid"], res)
    fresh = _S["ns"] is None
    if fresh:
        names = dict(vars(builtins), open=_open)
        _S["ns"] = {"__builtins__": names, "__name__": "__main__", "submit_actions": submit_actions,
                    "diff": diff, "ascii": ascii, "frames_of": frames_of, "anim_summary": anim_summary,
                    "frame_diff": frame_diff, "tool": tool, "trial_at": trial_at, "remember": remember,
                    "harness": _Harness(), "memo": {}}
        if _S["model_on"]:
            _S["ns"].update(test_world_model=test_world_model, plan_with_model=plan_with_model)
        saved_memo = _rpc({"t": "file", "op": "read", "path": "work/.kernel_memo.json"})
        if isinstance(saved_memo.get("data"), str):
            try:
                restored = json.loads(saved_memo["data"])
                if isinstance(restored, dict):
                    _S["ns"]["memo"].update(restored)
                    _S["recovery_note"] = "[kernel recovered: memo_keys=%s, tools=pending]" % sorted(restored)
            except (ValueError, TypeError):
                _S["recovery_note"] = "[kernel recovery: memo file invalid]"
        _S["ns"].update(transition_report=transition_report)
        if _S["graph_on"]:
            _S["ns"].update(graph_summary=graph_summary, bfs_graph=bfs_graph,
                             replay_to=replay_to, checkpoint_plan=checkpoint_plan)
        if not any(isinstance(finder, _WorkFinder) for finder in sys.meta_path):
            sys.meta_path.append(_WorkFinder())
    _bind()
    ns = _S["ns"]
    if fresh and req.get("startup_source"):
        try:
            exec(compile(req["startup_source"], "work/startup.py", "exec"), ns)
        except BaseException as exc:
            _S["startup_error"] = "[startup] work/startup.py failed: %s: %s" % (type(exc).__name__, exc)
    _sync_work(req, bool(req["new_history"]))
    _bind()
    if req.get("plan_model") is not None:
        args = req["plan_model"]
        return {"plan": _plan_model_local(args["goal"], args["max_nodes"],
                                           args["max_depth"], args["timeout_s"])}
    if req.get("read_state_tool"):
        name = req.get("state_tool")
        entry = (_S.get("lib") or {}).get(name)
        mod = entry.get("module") if entry else None
        digest = ""
        if callable(mod):
            previous = _S["forbid_actions"]
            _S["forbid_actions"] = True
            try:
                value = mod()
                version = req.get("state_tool_version")
                label = "tool/%s v%s" % (name, version) if version is not None else "tool/%s" % name
                digest = "STATE DIGEST (%s): %s" % (label, repr(value)[:300])
            except BaseException as exc:
                digest = "STATE DIGEST unavailable (tool/%s: %s)" % (name, type(exc).__name__)
            finally:
                _S["forbid_actions"] = previous
        return {"text": "", "error": None, "images": [], "steps": [], "notes": [],
                "decorated_tools": [], "state_digest": digest}
    if req.get("completion_check"):
        return {"text": "", "error": None, "images": [], "steps": [], "notes": [],
                "decorated_tools": [], "type_card": _build_type_card(ns),
                "completion_check": _run_completion_check(req["completion_check"])}
    if req.get("dry_run_guard") is not None:
        return {"text": "", "error": None, "images": [], "steps": [], "notes": [],
                "decorated_tools": [], "dry_run_guard": _dry_run_guard_replay(req["dry_run_guard"])}
    if req.get("dry_run_completion_check") is not None:
        return {"text": "", "error": None, "images": [], "steps": [], "notes": [],
                "decorated_tools": [], "dry_run_completion_check": _dry_run_completion_check(req["dry_run_completion_check"])}
    if req.get("validate_memory_checks") is not None:
        previous_checks = _S.get("memory_checks", {})
        try:
            _S["memory_checks"] = {}
            _sync_memory(req["validate_memory_checks"], force_rebacktest=True)
            checked = {cid: dict(item["stats"]) for cid, item in _S["memory_checks"].items()}
        finally:
            _S["memory_checks"] = previous_checks
        return {"text": "", "error": None, "images": [], "steps": [], "notes": [], "memory_checks": checked, "decorated_tools": [], "type_card": _build_type_card(ns)}
    if "memory_checks" in req:
        _sync_memory(req.get("memory_checks") or [], force_rebacktest=bool(req["reset_history"]))
    if req.get("sync_only"):
        return {"text": "", "error": None, "images": [], "last_result": dict(_S["last_result"]),
                "steps": [], "notes": _S.pop("notes", []),
                "memory_checks": {cid: dict(item["stats"]) for cid, item in (_S.get("memory_checks") or {}).items()},
                "decorated_tools": [], "type_card": _build_type_card(ns),
                "model": _model_summary()}
    _rpc({"t": "reset_compute_budget"})
    ns.pop("result", None)
    reserved_names = set(ns) - set(_S.get("temporary_names", ()))
    _S["cell_reserved_names"] = reserved_names
    out, value, error = io.StringIO(), None, None
    startup_note = _S.pop("startup_error", None)
    if startup_note:
        out.write(startup_note + "\n")
    recovery_note = _S.pop("recovery_note", None)
    if recovery_note:
        out.write(recovery_note.replace("tools=pending", "tools=%s" % sorted((_S.get("lib") or {}).keys())) + "\n")
    _S["called_lib"] = None
    _S["used_libs"] = set()
    _S["tool_outputs"] = []
    _S["trial_calls"] = []
    decorated = []
    mounted_decorated = []
    prior_names = {}
    prior_modules = {}
    staged = []
    try:
        tree = ast.parse(req["code"], "<python>")
        decorated = _extract_decorated_tools(tree, req["code"])
        if decorated and _S.get("parent_readonly_tools") and not _S.get("publish_tools"):
            raise PermissionError("Only boundary evolution can publish @tool")
        reserved_names.update(name for name, _ in decorated)
        prior_names = {name: (name in ns, ns.get(name)) for name, _ in decorated}
        prior_modules = {name: (name in sys.modules, sys.modules.get(name)) for name, _ in decorated}
        last = tree.body.pop() if tree.body and isinstance(tree.body[-1], ast.Expr) else None
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(out):
            exec(compile(tree, "<python>", "exec"), ns)
            for name, source in decorated:
                mod = _wrap_lib_module(name, _load("work/lib/%s.py" % name, source))
                ns[name] = sys.modules[name] = mod
                staged.append((name, source, mod))
            if last is not None:
                value = eval(compile(ast.Expression(last.value), "<python>", "eval"), ns)
            if ns.get("result") is not None:
                value = ns["result"]
            for name, source, mod in staged:
                reply = _rpc({"t": "publish_tool", "op": "write", "path": "work/lib/%s.py" % name, "data": source})
                if "error" in reply:
                    raise PermissionError(reply["error"])
                _S.setdefault("lib", {})[name] = {
                    "source": source, "module": mod, "error": None,
                    "doc": _doc(mod.__doc__ or getattr(mod.__dict__.get(name), "__doc__", None)),
                }
                mounted_decorated.append(name)
                _note("@tool prepared: %s" % name)
    except BaseException as problem:
        for name, (existed, old) in prior_names.items():
            if existed: ns[name] = old
            else: ns.pop(name, None)
        for name, (existed, old) in prior_modules.items():
            if existed: sys.modules[name] = old
            else: sys.modules.pop(name, None)
        frames = [f for f in traceback.extract_tb(problem.__traceback__) if f.filename == "<python>"]
        error = "".join(traceback.format_list(frames)) + "%s: %s" % (type(problem).__name__, problem)
        if type(problem).__name__ == "CellTimeoutError":
            hint = "hint: Compute soft-timeout exceeded; add a node/iteration cap or time.monotonic() guard, or offload repeated work to a helper."
        else:
            hint = _introspective_hint(problem, ns)
        if hint: error += "\n" + hint
    _S.setdefault("temporary_names", set()).update(set(ns) - _S.pop("cell_reserved_names"))
    _S["temporary_names"].difference_update(_mounted_names())
    memo = ns.get("memo")
    if isinstance(memo, dict):
        serializable = {}
        for key, item in memo.items():
            if not isinstance(key, str):
                continue
            try:
                json.dumps(item, allow_nan=False)
            except (TypeError, ValueError):
                continue
            serializable[key] = item
        limit = max(2, min(262144, int(req.get("memo_max_bytes") or 262144)))
        payload = json.dumps(serializable, ensure_ascii=True, allow_nan=False)
        if len(payload.encode("utf-8")) > limit:
            by_size = sorted(serializable, key=lambda key: len(json.dumps({key: serializable[key]}, ensure_ascii=True).encode("utf-8")), reverse=True)
            dropped = 0
            for key in by_size:
                if len(payload.encode("utf-8")) <= limit:
                    break
                del serializable[key]
                dropped += 1
                payload = json.dumps(serializable, ensure_ascii=True, allow_nan=False)
            _note("memo checkpoint omitted %d oversized entries (limit %d bytes)" % (dropped, limit))
        reply = _rpc({"t": "file", "op": "write", "path": "work/.kernel_memo.json", "data": payload})
        if reply.get("error"):
            _note("memo persistence failed: %s" % reply["error"])
    state_digest = None
    state_tool = req.get("state_tool")
    if _S.get("steps") and state_tool:
        entry = (_S.get("lib") or {}).get(state_tool)
        mod = entry.get("module") if entry else None
        if callable(mod):
            previous = _S["forbid_actions"]
            _S["forbid_actions"] = True
            try:
                digest_value = mod()
                version = req.get("state_tool_version")
                label = "tool/%s v%s" % (state_tool, version) if version is not None else "tool/%s" % state_tool
                state_digest = "STATE DIGEST (%s): %s" % (label, repr(digest_value)[:300])
            except BaseException as exc:
                state_digest = "STATE DIGEST unavailable (tool/%s: %s)" % (state_tool, type(exc).__name__)
            finally:
                _S["forbid_actions"] = previous
    text = out.getvalue()
    result_repr = None
    if value is not None:
        shown = value if isinstance(value, str) else repr(value)
        result_repr = shown[:997] + "..." if len(shown) > 1000 else shown
        text += ("" if not text or text.endswith("\n") else "\n") + result_repr
    model, libs = _S["model"], _S["lib"]
    claim_errors = {name: c["error"] for name, c in (_S.get("claims") or {}).items() if c.get("error")}
    text = text + ("\n" + "\n".join(_S.get("notes") or []) if _S.get("notes") else "")
    if len(text) > 200000:
        text = text[:120000] + "\n... [output omitted from middle] ...\n" + text[-79000:]
    frontier_info = _frontier_summary()
    return {"text": text, "result_repr": result_repr, "error": error, "type_card": _build_type_card(ns), "images": _S["images"][:MAX_IMAGES],
            "last_result": dict(_S["last_result"]), "active_discovery": _S.get("active_discovery"),
            "steps": _S.pop("steps", []), "notes": _S.pop("notes", []),
            "memory_checks": {cid: dict(item["stats"]) for cid, item in (_S.get("memory_checks") or {}).items()},
            "decorated_tools": mounted_decorated,
            "used_libs": sorted(_S.pop("used_libs", set())), "tool_outputs": _S.pop("tool_outputs", []), "trial_calls": _S.pop("trial_calls", []), "state_digest": state_digest,
            "preflight_invocations": list(_S.pop("preflight_invocations", [])),
            "guard_events": list(_S.pop("guard_events", [])),
            "graph_frontier": frontier_info["frontier"],
            "known_edges_here": frontier_info["known_here"],
            "untried_here_count": frontier_info.get("untried_here_count", 0),
            "frontier_states_count": frontier_info.get("frontier_states_count", 0),
            "claims": {"counts": _S.pop("claim_outbox", {}), "reset": sorted(_S.pop("claim_reset", set())), "errors": claim_errors,
                       "docs": {name: c["doc"] for name, c in (_S.get("claims") or {}).items()}},
            "model": _model_summary(),
            "lib": {name: {"doc": e["doc"], "error": e["error"]} for name, e in libs.items()},
            "action_invariant": _action_invariant_summary(),
            "causal_briefing": _causal_briefing()}


_req = input
while _req is not None:
    _req = _rpc({"t": "done", "result": _cell(_req)})
