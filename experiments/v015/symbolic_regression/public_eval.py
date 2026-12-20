"""Public symbolic-regression expression evaluation; contains no task generator or hidden assets."""
from __future__ import annotations

import ast
import json
import math
from pathlib import Path
import re
import time
from typing import Any

import numpy as np

FUNCTIONS = {
    "sin": np.sin, "cos": np.cos, "exp": np.exp, "log": np.log,
    "sqrt": np.sqrt, "abs": np.abs,
}
OPERATORS = {ast.Add: np.add, ast.Sub: np.subtract, ast.Mult: np.multiply, ast.Div: np.divide}
class ExpressionError(ValueError):
    """Invalid candidate syntax or unsupported expression."""


def parse_expression(expression: str, dimensions: int, max_nodes: int = 80) -> tuple[ast.Expression, int]:
    if not isinstance(expression, str) or not expression.strip() or len(expression) > 2048:
        raise ExpressionError("expression must contain 1 to 2048 characters")
    if not 1 <= dimensions <= 3 or not 1 <= max_nodes <= 128:
        raise ExpressionError("unsupported dimension or expression size limit")
    try:
        tree = ast.parse(expression, mode="eval")
    except (SyntaxError, RecursionError) as error:
        raise ExpressionError("invalid expression syntax") from error
    count = 0

    def check(node: ast.AST, depth: int = 0) -> None:
        nonlocal count
        count += 1
        if count > max_nodes or depth > 32:
            raise ExpressionError("expression complexity limit exceeded")
        if isinstance(node, ast.Expression):
            check(node.body, depth + 1)
        elif isinstance(node, ast.Constant):
            if isinstance(node.value, bool) or not isinstance(node.value, (int, float)):
                raise ExpressionError("only finite real constants are allowed")
            if abs(node.value) > 1_000_000 or not math.isfinite(node.value):
                raise ExpressionError("constant magnitude limit exceeded")
        elif isinstance(node, ast.Name):
            match = re.fullmatch(r"([xp])(\d+)", node.id)
            if not match or int(match[2]) >= (dimensions if match[1] == "x" else 4):
                raise ExpressionError("unknown variable or parameter")
        elif isinstance(node, ast.UnaryOp) and isinstance(node.op, (ast.UAdd, ast.USub)):
            check(node.operand, depth + 1)
        elif isinstance(node, ast.BinOp) and type(node.op) in (*OPERATORS, ast.Pow):
            if isinstance(node.op, ast.Pow):
                exponent = node.right
                sign = 1
                if isinstance(exponent, ast.UnaryOp) and isinstance(exponent.op, ast.USub):
                    sign, exponent = -1, exponent.operand
                if (not isinstance(exponent, ast.Constant) or isinstance(exponent.value, bool)
                        or not isinstance(exponent.value, (int, float))
                        or abs(sign * exponent.value) > 4 or not math.isfinite(exponent.value)):
                    raise ExpressionError("power exponent must be a numeric literal in [-4, 4]")
            check(node.left, depth + 1)
            check(node.right, depth + 1)
        elif isinstance(node, ast.Call) and isinstance(node.func, ast.Name):
            if node.func.id not in FUNCTIONS or len(node.args) != 1 or node.keywords:
                raise ExpressionError("only single-argument whitelist functions are allowed")
            check(node.args[0], depth + 1)
        else:
            raise ExpressionError("unsupported expression construct")

    check(tree)
    return tree, count - 1  # Expression wrapper is not a formula node.


def _parameters(parameters: dict[str, float] | None) -> dict[str, float]:
    parameters = {} if parameters is None else parameters
    if not isinstance(parameters, dict):
        raise ExpressionError("parameters must be an object")
    result = {}
    for name, value in parameters.items():
        if (not isinstance(name, str) or not re.fullmatch(r"p[0-3]", name)
                or isinstance(value, bool) or not isinstance(value, (int, float))
                or abs(value) > 1_000_000 or not math.isfinite(value)):
            raise ExpressionError("invalid parameter name or value")
        result[name] = float(value)
    return result


def evaluate_expression(expression: str, x: np.ndarray, parameters: dict[str, float] | None = None,
                        max_nodes: int = 80) -> tuple[np.ndarray, int]:
    x = np.asarray(x, dtype=float)
    if x.ndim != 2 or x.shape[0] == 0 or not np.isfinite(x).all():
        raise ExpressionError("inputs must be a nonempty finite sample matrix")
    tree, complexity = parse_expression(expression, x.shape[1], max_nodes)
    params = _parameters(parameters)

    def run(node: ast.AST) -> Any:
        if isinstance(node, ast.Expression):
            return run(node.body)
        if isinstance(node, ast.Constant):
            return float(node.value)
        if isinstance(node, ast.Name):
            if node.id.startswith("x"):
                return x[:, int(node.id[1:])]
            if node.id not in params:
                raise ExpressionError("missing parameter: " + node.id)
            return params[node.id]
        if isinstance(node, ast.UnaryOp):
            return -run(node.operand) if isinstance(node.op, ast.USub) else run(node.operand)
        if isinstance(node, ast.Call):
            return FUNCTIONS[node.func.id](run(node.args[0]))
        if isinstance(node.op, ast.Pow):
            return np.power(run(node.left), run(node.right))
        return OPERATORS[type(node.op)](run(node.left), run(node.right))

    with np.errstate(all="ignore"):
        prediction = np.asarray(run(tree), dtype=float)
    if prediction.ndim == 0:
        prediction = np.full(len(x), float(prediction))
    if prediction.shape != (len(x),):
        raise ExpressionError("prediction shape must equal sample count")
    return prediction, complexity


def score_arrays(expression: str, x: np.ndarray, y: np.ndarray,
                 parameters: dict[str, float] | None = None, max_nodes: int = 80) -> dict[str, Any]:
    started = time.perf_counter()
    y = np.asarray(y, dtype=float)
    if y.shape != (len(x),) or not np.isfinite(y).all():
        raise ValueError("invalid evaluation labels")
    try:
        predicted, complexity = evaluate_expression(expression, x, parameters, max_nodes)
        finite = np.isfinite(predicted)
        with np.errstate(all="ignore"):
            squared = (predicted - y) ** 2
        usable = finite & np.isfinite(squared)
        valid = bool(usable.all())
        result = {"valid": valid, "nmse": None, "mse": None, "complexity": complexity,
                  "valid_fraction": float(np.mean(usable)), "points": len(y)}
        if valid:
            mse = float(np.mean(squared))
            nmse = mse / max(float(np.var(y)), 1e-12)
            if math.isfinite(nmse):
                result.update(mse=mse, nmse=nmse)
            else:
                result.update(valid=False, error="nonfinite normalized error")
        else:
            result["error"] = "candidate is undefined or overflows on evaluation samples"
    except ExpressionError as error:
        result = {"valid": False, "nmse": None, "mse": None, "complexity": None,
                  "valid_fraction": 0.0, "points": len(y), "error": str(error)}
    result["elapsed_ms"] = (time.perf_counter() - started) * 1000
    return result


def _load_csv(path: Path) -> tuple[np.ndarray, np.ndarray]:
    values = np.loadtxt(path, delimiter=",", skiprows=1, ndmin=2)
    return values[:, :-1], values[:, -1]


def score_public(public_instance_dir: str | Path, expression: str,
                 parameters: dict[str, float] | None = None, split: str = "validation") -> dict[str, Any]:
    if split not in ("train", "validation"):
        raise ValueError("public score split must be train or validation")
    directory = Path(public_instance_dir)
    meta = json.loads((directory / "input.json").read_text(encoding="utf-8"))
    x, y = _load_csv(directory / (split + ".csv"))
    result = score_arrays(expression, x, y, parameters, meta["max_nodes"])
    return {"split": split, **result}


def fit_constants(public_instance_dir: str | Path, expression: str, initial: dict[str, float],
                  max_evaluations: int = 50) -> dict[str, Any]:
    from scipy.optimize import least_squares

    if not 1 <= max_evaluations <= 50:
        raise ValueError("max_evaluations must be in [1, 50]")
    params = _parameters(initial)
    if not params:
        raise ValueError("provide at least one initial p0..p3 parameter")
    directory = Path(public_instance_dir)
    meta = json.loads((directory / "input.json").read_text(encoding="utf-8"))
    x, y = _load_csv(directory / "train.csv")
    tree, _ = parse_expression(expression, x.shape[1], meta["max_nodes"])
    used = {node.id for node in ast.walk(tree) if isinstance(node, ast.Name) and node.id.startswith("p")}
    if used != set(params):
        raise ValueError("initial parameters must exactly match expression parameter names")
    names = sorted(params)
    started = time.perf_counter()

    evaluations = 0

    def residual(values: np.ndarray) -> np.ndarray:
        nonlocal evaluations
        if evaluations >= max_evaluations:
            raise TimeoutError("constant fitting reached function evaluation limit")
        evaluations += 1
        if time.perf_counter() - started > 5:
            raise TimeoutError("constant fitting exceeded five seconds")
        prediction, _ = evaluate_expression(expression, x, dict(zip(names, values.tolist())), meta["max_nodes"])
        if not np.isfinite(prediction).all():
            raise ExpressionError("fit candidate is undefined on training data")
        return prediction - y

    try:
        fitted = least_squares(residual, [params[name] for name in names], max_nfev=max_evaluations,
                               bounds=(-1_000_000, 1_000_000))
        values = dict(zip(names, fitted.x.tolist()))
        return {"ok": True, "parameters": values, "nfev": evaluations,
                "converged": bool(fitted.success),
                "train": score_arrays(expression, x, y, values, meta["max_nodes"]),
                "elapsed_ms": (time.perf_counter() - started) * 1000}
    except (ExpressionError, ValueError, TimeoutError) as error:
        return {"ok": False, "error": str(error), "nfev": evaluations,
                "elapsed_ms": (time.perf_counter() - started) * 1000}
