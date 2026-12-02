"""The default Python view stays on the active level without deleting global evidence."""
import importlib.util
from pathlib import Path


SOURCE = Path(__file__).resolve().parents[1] / "demo" / "arc_layered_prelude.py"


def kernel():
    spec = importlib.util.spec_from_file_location("layered_s1_prelude", SOURCE)
    module = importlib.util.module_from_spec(spec)
    source = SOURCE.read_text(encoding="utf-8").split("\n_req = input\n", 1)[0]
    exec(compile(source, str(SOURCE), "exec"), module.__dict__)
    module._S["ns"] = {"memo": {"hypothesis": "keep"}, "submit_actions": module.submit_actions}
    module._S["valid"] = ["ACTION1"]
    module._S["last_result"] = {}
    return module


def observation(level, step, levels_completed, action=None):
    return {"level": level, "step": step, "levels_completed": levels_completed,
            "state": "NOT_FINISHED", "action": action, "frames": [[[0]]], "win_levels": 3}


def test_active_level_view_preserves_explicit_full_trajectory_and_last_transition():
    module = kernel()
    module._append(observation(1, 0, 0), False)
    module._append(observation(1, 1, 0, "ACTION1"), False, {})
    module._append(observation(2, 0, 1, "ACTION1"), False, {})
    module._bind()
    ns = module._S["ns"]
    assert [entry.level for entry in ns["history"]] == [2]
    assert ns["transitions"] == []
    assert [entry.level for entry in ns["all_history"]] == [1, 1, 2]
    assert len(ns["all_transitions"]) == 2
    assert ns["last_transition"] is None
    assert ns["memo"] == {"hypothesis": "keep"}


def test_temporary_names_remain_within_level_and_retire_only_at_boundary():
    module = kernel()
    module._append(observation(1, 0, 0), False)
    module._bind()
    ns = module._S["ns"]
    ns["probe"] = "active"
    module._S["temporary_names"] = {"probe"}
    module._append(observation(1, 1, 0, "ACTION1"), False, {})
    module._bind()
    assert ns["probe"] == "active"
    module._append(observation(2, 0, 1, "ACTION1"), False, {})
    module._bind()
    assert "probe" not in ns
    assert ns["memo"] == {"hypothesis": "keep"}


def test_cross_level_transition_remains_available_in_explicit_full_view():
    module = kernel()
    module._append(observation(1, 0, 0), False)
    module._append(observation(2, 0, 1, "ACTION1"), False, {})
    module._bind()
    ns = module._S["ns"]
    assert ns["transitions"] == []
    assert len(ns["all_transitions"]) == 1
    assert ns["all_transitions"][0].before_frame.level == 1
    assert ns["all_transitions"][0].after_frame.level == 2


def test_level_boundary_retires_temporary_names_but_keeps_memo_and_builtins():
    module = kernel()
    module._append(observation(1, 0, 0), False)
    module._bind()
    module._S["ns"]["temporary"] = 42
    module._S["temporary_names"] = {"temporary"}
    module._append(observation(2, 0, 1, "ACTION1"), False, {})
    module._bind()
    ns = module._S["ns"]
    assert "temporary" not in ns
    assert ns["memo"] == {"hypothesis": "keep"}
    assert ns["submit_actions"] is module.submit_actions
