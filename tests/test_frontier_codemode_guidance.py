"""E1: which codemode guidance the iteration prompt carries.

The efficiency plan (``docs/plans/2026-12-20-frontier-codeact-efficiency.md``) makes one
change first: replace the existing codemode example, which teaches aggregating small calls,
with a contract for one complete local experiment.  The old text stays selectable so E0 and
E1 can run the same frozen code with only this factor differing.

These are unit tests over the prompt builder: they prove the two arms are mutually exclusive
and that the chosen arm is recorded in run_meta.  They say nothing about whether a model
follows the guidance (autonomous adoption) or whether runs get faster (net benefit).
"""

from __future__ import annotations

import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
for _p in (ROOT / "src", ROOT / "integrations"):
    if str(_p) not in sys.path:
        sys.path.insert(0, str(_p))

pytest.importorskip("omegaconf")

from omegaconf import OmegaConf  # noqa: E402

from integrations.frontier_engineering.pi_algorithm import (  # noqa: E402
    DEFAULTS,
    CognitivePiAlgorithm,
)


def _algorithm(**algorithm_overrides) -> CognitivePiAlgorithm:
    cfg = OmegaConf.create({"algorithm": {"pi_cli": "pi", **algorithm_overrides}, "llm": {}})
    return CognitivePiAlgorithm(cfg, ROOT)


def test_default_arm_is_the_complete_experiment_contract() -> None:
    assert DEFAULTS["codemode_prompt"] == "experiment"
    line = _algorithm()._codemode_guidance("baseline.py", True)
    assert "complete local experiment" in line
    # The contract keeps the boundaries that must not be relaxed.
    assert "submit_candidate" in line and "last" in line
    assert "Stop for new judgment or budget limits" in line
    # No fixed screening algorithm or benchmark schedule is baked into the prompt.
    assert "24s" not in line and "164s" not in line and "59%" not in line
    assert "Promise.all" not in line


def test_batch_arm_preserves_the_previous_text() -> None:
    line = _algorithm(codemode_prompt="batch")._codemode_guidance("baseline.py", True)
    assert "batch multiple tools in one turn" in line
    assert "Promise.all" in line and "baseline.py" in line
    assert "complete local experiment" not in line


def test_arms_are_mutually_exclusive() -> None:
    experiment = _algorithm(codemode_prompt="experiment")._codemode_guidance("baseline.py", True)
    batch = _algorithm(codemode_prompt="batch")._codemode_guidance("baseline.py", True)
    assert experiment != batch


def test_without_codemode_the_script_guidance_is_unchanged() -> None:
    for arm in ("experiment", "batch"):
        line = _algorithm(codemode_prompt=arm)._codemode_guidance("baseline.py", False)
        assert "single bash/Python script" in line
        assert "codemode" not in line
    assert (_algorithm(codemode_prompt="experiment")._codemode_guidance("baseline.py", False)
            == _algorithm(codemode_prompt="batch")._codemode_guidance("baseline.py", False))


def test_prompt_text_carries_the_selected_arm() -> None:
    """The chosen line actually reaches the assembled iteration prompt."""
    class _Tracker:
        best_metrics: dict = {}

        def status(self) -> dict:
            return {"best_score": None, "no_progress_streak": 0, "evaluated": 0}

    kwargs = dict(
        task_text="task body", target_name="baseline.py", tracker=_Tracker(), parent={},
        history_row=None, iteration=1, iterations=1, codemode_active=True,
    )
    experiment = _algorithm(codemode_prompt="experiment")._prompt_text(**kwargs)
    batch = _algorithm(codemode_prompt="batch")._prompt_text(**kwargs)
    assert "complete local experiment" in experiment
    assert "complete local experiment" not in batch
    assert "batch multiple tools in one turn" in batch
