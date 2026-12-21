"""Offline correctness and information-boundary tests, with no provider calls."""
import json
import time

import numpy as np
import pytest

from experiments.v015.symbolic_regression.task import (
    ExpressionError, evaluate_expression, final_score, fit_constants,
    parse_expression, prepare_assets, score_arrays, score_public,
)


@pytest.mark.parametrize("expression", [
    "__import__('os')", "x0.__class__", "x0[0]", "[x0]", "(lambda: 1)()",
    "sin(x0, x0)", "sin(x=x0)", "x2", "p4", "True", "x0**x1",
    "x0**100", "2**2**2", "sum(x0)", "1e309", "x0 if x0 else x1", "9" * 400,
])
def test_rejects_non_whitelist_expression(expression):
    with pytest.raises(ExpressionError):
        parse_expression(expression, 2)


def test_expression_arithmetic_parameters_and_scalar():
    x = np.array([[1.0, 2.0], [-2.0, 3.0]])
    y, complexity = evaluate_expression("p0*x0+sqrt(x1**2)+sin(x0)-x1**-2", x, {"p0": 2})
    assert np.allclose(y, 2 * x[:, 0] + np.abs(x[:, 1]) + np.sin(x[:, 0]) - x[:, 1] ** -2)
    assert complexity > 5
    assert np.array_equal(evaluate_expression("3", x)[0], [3, 3])
    with pytest.raises(ExpressionError, match="missing parameter"):
        evaluate_expression("p0*x0", x)


@pytest.mark.parametrize("expression,expected_fraction", [("log(x0)", 0.5), ("1/(x0-1)", 0.5),
                                                          ("exp(1000000*x0)", 0.5)])
def test_domain_failure_is_not_partial_success(expression, expected_fraction):
    result = score_arrays(expression, np.array([[-1.0], [1.0]]), np.array([0.0, 1.0]))
    assert result["valid"] is False
    assert result["nmse"] is None
    assert result["valid_fraction"] == expected_fraction
    json.dumps(result, allow_nan=False)


def test_complexity_and_depth_limits():
    with pytest.raises(ExpressionError, match="complexity"):
        parse_expression("+".join(["x0"] * 50), 1)
    with pytest.raises(ExpressionError, match="complexity"):
        parse_expression("sin(" * 34 + "x0" + ")" * 34, 1, 128)


def test_nmse_and_constant_target_are_finite():
    x = np.arange(4.0)[:, None]
    assert score_arrays("2*x0", x, 2*x[:, 0])["nmse"] == 0
    assert score_arrays("3", x, np.full(4, 3.0))["nmse"] == 0
    wrong = score_arrays("2", x, np.full(4, 3.0))
    assert wrong["nmse"] == 1e12


def test_assets_deterministic_hidden_and_final_scoring(tmp_path):
    first = prepare_assets(tmp_path/"a", seed=123, count=8)
    second = prepare_assets(tmp_path/"b", seed=123, count=8)
    assert [i["id"] for i in first["instances"]] == [i["id"] for i in second["instances"]]
    assert [i["public_hashes"] for i in first["instances"]] == [i["public_hashes"] for i in second["instances"]]
    for instance in first["instances"]:
        from pathlib import Path
        pub, priv = Path(instance["public_dir"]), Path(instance["private_dir"])
        assert {p.name for p in pub.iterdir()} == {"input.json", "task.json", "train.csv", "validation.csv"}
        meta = json.loads((pub/"input.json").read_text())
        assert not {"truth", "index", "seed", "private_dir", "iid", "ood"} & meta.keys()
        truth = json.loads((priv/"private.json").read_text())["truth"]
        assert score_public(pub, truth)["nmse"] < 1e-25
        hidden = final_score(priv, truth)
        assert set(hidden) == {"iid", "ood"}
        assert all(m["valid"] and m["nmse"] < 1e-25 for m in hidden.values())
        with pytest.raises(ValueError, match="split"):
            score_public(pub, truth, split="../private/iid")
    with pytest.raises(ValueError, match="empty"):
        prepare_assets(tmp_path/"a")


def test_noise_threshold_and_independent_splits(tmp_path):
    from pathlib import Path
    manifest = prepare_assets(tmp_path/"hard", seed=78, count=2, tier="hard")
    instance = manifest["instances"][0]
    priv = Path(instance["private_dir"])
    meta = json.loads((priv/"private.json").read_text())
    scores = final_score(priv, meta["truth"])
    assert 1e-6 < scores["iid"]["nmse"] < meta["threshold_nmse"]
    assert len(set(meta["split_hashes"].values())) == 4


def test_fit_uses_train_and_respects_parameter_contract(tmp_path):
    from pathlib import Path
    instance = prepare_assets(tmp_path/"fit", seed=9, count=1)["instances"][0]
    public = Path(instance["public_dir"])
    fit = fit_constants(public, "p0*x0*x1+p1*x0", {"p0": 1, "p1": 1})
    assert fit["ok"] and fit["train"]["nmse"] < 1e-20
    assert fit["nfev"] <= 50
    assert score_public(public, "p0*x0*x1+p1*x0", fit["parameters"])["nmse"] < 1e-20
    validation = public/"validation.csv"
    validation.write_text("not,a,dataset")
    assert fit_constants(public, "p0*x0*x1+p1*x0", {"p0": 1, "p1": 1})["ok"]
    with pytest.raises(ValueError, match="exactly"):
        fit_constants(public, "p0*x0", {"p0": 1, "p1": 1})
    with pytest.raises(ValueError, match="max_evaluations"):
        fit_constants(public, "p0*x0", {"p0": 1}, 51)


def test_compositional_assets_are_reproducible_valid_and_private(tmp_path):
    from pathlib import Path
    manifests = [prepare_assets(tmp_path/name, seed=73418, count=6, tier="compositional")
                 for name in ("first", "repeat")]
    assert [x["public_hashes"] for x in manifests[0]["instances"]] == [x["public_hashes"] for x in manifests[1]["instances"]]
    for instance in manifests[0]["instances"]:
        public, private = Path(instance["public_dir"]), Path(instance["private_dir"])
        meta = json.loads((private/"private.json").read_text())
        visible = json.loads((public/"task.json").read_text())
        assert not {"truth", "tier", "seed", "index", "private_dir"} & visible.keys()
        assert meta["truth"] not in (public/"task.json").read_text()
        assert set(p.name for p in public.iterdir()) == {"train.csv", "validation.csv", "task.json", "input.json"}
        scores = {"validation": score_public(public, meta["truth"]), **final_score(private, meta["truth"])}
        assert all(s["valid"] and s["valid_fraction"] == 1 and s["nmse"] < meta["threshold_nmse"] for s in scores.values())


def test_invalid_fit_and_small_evaluator_latency(tmp_path):
    instance = prepare_assets(tmp_path/"badfit", count=1)["instances"][0]
    result = fit_constants(instance["public_dir"], "log(p0*x0)", {"p0": 1})
    assert not result["ok"]
    limited = fit_constants(instance["public_dir"], "p0*x0+p1*x1", {"p0": 1, "p1": 1}, 2)
    assert not limited["ok"] and limited["nfev"] == 2
    started = time.perf_counter()
    for _ in range(50):
        result = score_public(instance["public_dir"], "x0+x1")
        assert result["valid"]
    assert time.perf_counter()-started < 5  # bounded local evaluator diagnostic, not provider latency

def test_public_evaluator_can_be_copied_without_generator(tmp_path):
    import importlib.util
    import shutil
    from pathlib import Path
    from experiments.v015.symbolic_regression import public_eval

    isolated = tmp_path / 'public_eval.py'
    shutil.copyfile(public_eval.__file__, isolated)
    spec = importlib.util.spec_from_file_location('isolated_public_eval', isolated)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    assert module.score_arrays('x0+1', np.array([[1.0], [2.0]]), np.array([2.0, 3.0]))['nmse'] == 0
    assert not hasattr(module, 'prepare_assets')
    assert not hasattr(module, 'final_score')
    assert not hasattr(module, 'TIERS')
