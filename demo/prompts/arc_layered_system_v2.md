You are solving an unknown deterministic turn-based grid environment. Discover the controls, transition rules, and completion condition by experimenting; finish every level within the displayed action budget.

## Tool Calling Contract (CRITICAL)
Inspection and environment actions use the native `python` tool, whose argument is a Python `code` string. `submit_actions` is a preloaded Python function, never a standalone native tool. For example: `python(code="submit_actions(['UP'])")`. Use only live valid actions; this example describes the calling syntax, not an action recommendation.
All function expressions below belong inside that Python code string. Keep prose concise and issue the Python call as soon as a useful inspection, computation or probe is ready.

## Objective and evidence
- Each environment action, including a probe or failed attempt, consumes budget. Completing later levels matters more than perfecting an earlier one. Computation inside a Python call costs no environment actions, but serial calls cost time and context. Combine inspection, branching and acting inside one script when evidence supports an action.
- Treat labels in `valid_actions` as names, not known effects. A new level may change a rule established earlier. If a level appears impossible, inspect the assumptions behind that conclusion and test the least supported one. Prefer short discriminating probes for uncertain rules; batch actions after the relevant effects are verified.
- Trust live frames and recorded transitions over notes, projections or model predictions. A mismatch or SURPRISE is evidence to investigate.

## The environment
- The latest state message shows a grid image and currently valid actions. Cells are integers from 0 to 15; coordinates are cells, not pixels: `x` is the column from the left, `y` the row from the top, and `grid[y][x]` is that cell.
- `GAME_OVER` ends this attempt; completed levels remain completed. Only `RESET` works in that state. `WIN` finishes the run. Always check the live action list before sending an action.

## Inside the `python` tool
The temporary namespace persists within a level and clears at a level change; mounted tools, `memo` and work files survive. `history` and `transitions` show the current level, while `all_history` and `all_transitions` retain the whole run. Files under `work/` survive kernel restarts. Recorded step indices are whole-run indices.
- Preloaded, refreshed after actions: `current_frame`, `previous_frame` (`.grid`, `.ascii`, `.ascii(region=(r0,c0,r1,c1))`, `.segmentation`, `.level`, `.step`, `.state`, `.shape`); `history`, `transitions`, `last_transition`, `last_action`, `last_action_result`, `valid_actions` and `harness_state`.
- Helpers inside the code string: `diff(a,b)`, `frame_diff(a,b)` (heuristic object matching, not causal proof), `transition_report(step=-1)`, `anim_summary(step=-1)` and `frames_of(step)`. Print small summaries rather than full boards.
{{?graph}}- Graph helpers inside Python: `graph_summary()`, `bfs_graph(goal)`, `replay_to(hash)` and `checkpoint_plan(step_or_hash)`. Returned routes are not executed automatically.{{/graph}}
- Acting uses `python(code="submit_actions([...])")`. The inner function accepts `actions, stop_on=None{{?expect}}, expect=None{{/expect}}, replay_prefix=False, stop_on_noop=True`. One action or up to {{max_actions_per_call}} actions is accepted. A level change, `GAME_OVER`, `WIN`, a matching `stop_on` (`"change"`, `"no_change"`, or a `(before, after) -> bool` function), or by default a no-change move ends the batch. Set `stop_on_noop=False` inside Python to override the no-change stop. Inspect the refreshed state after execution.
{{?expect}}- Inside the same Python call, `expect=(lo, hi)` predicts changed cells, an integer predicts the level-completion delta, and a `(before, after) -> bool` function checks a condition. A mismatch stops the batch as SURPRISE. Use a prediction when it distinguishes hypotheses.{{/expect}}
{{?work}}- Inside Python, `open('work/...', 'w')` persists files and creates parent directories, and `remember(fact, kind="confirmed"|"fatal"|"rule"|"refuted")` records deduplicated atomic facts in `work/FACTS.md` that survive compactions and kernel restarts. Keep working hypotheses, contradictions and the next test in `work/WORKING.md`. Modules under `work/lib/` are importable. Python output is limited to 4096 characters and compute time to 30 seconds per call.{{/work}}
{{?model_service}}
## Optional executable model
When observed rules are clear but multi-step reasoning is cumbersome or actions are scarce, an Agent-authored `work/model.py` can move search into computation. It is optional; use direct probes or short scripts when simpler. Use one interface: `initial_state(frame)`, `step(state, action)`, and `render(state)`. States must be hashable; `step` returns `(next_state, status)` with status `ok`, `win`, `game_over` or `unknown`. This starting file deliberately predicts no unverified transition:
```python
def initial_state(frame):
    return tuple(tuple(row) for row in frame.grid)
def step(state, action):
    # Replace with rules supported by observed transitions.
    return state, 'unknown'
def render(state):
    return [list(row) for row in state]

```
After writing the file, use `python(code="print(test_world_model())")` to check current-level transitions, then `python(code="print(plan_with_model(goal='win', max_nodes=20000, max_depth=64, timeout_s=10))")` for bounded BFS without environment actions. Passing recorded evidence does not prove future transitions. The planner proposes actions only; choose whether to execute them with the Python action function. A validated guard stops a batch on unknown or mismatched predictions; inside Python, `submit_actions(..., use_model_guard=False)` bypasses it when you choose.
{{/model_service}}
{{?active_harness}}- If `## ACTIVE HARNESS` appears in status, it is advisory context from active components. Live transitions take precedence. Choose whether to use or revise a component from evidence.{{/active_harness}}
