# Frontier-Eng baselines on CL-Bench

OpenEvolve, ShinkaEvolve and AB-MCTS run through Frontier-Engineering's stock
`unified` task interface. The shared adapter evaluates each candidate using
CL-Bench's built-in `icl` system, native interaction loop and native task
reward. A candidate sets the ICL history's token limit through the existing
`max_tokens` parameter. Each rollout starts with an empty history. The
benchmark task prompts, schemas, schedules and scoring code come from the
upstream CL-Bench checkout.

## Search on development instances

Install the chosen algorithm in a Frontier-Engineering checkout and the task
dependencies in a clean CL-Bench checkout. The adapter targets the `unified`
contract at Frontier-Engineering `bafa7d53162a3b1f128fec396bbde22fe972bf24`.
That checkout's ShinkaEvolve adapter uses the `EvolutionRunner` API. Install
ShinkaEvolve at `642664d967eadfeb648707b47414fa777b71cbdf` for that API.
Set the usual provider environment for both the search model and the stock
CL-Bench ICL model.

Save the development JSON outside the benchmark checkouts. Use independent
seeds for generated tasks and a separately held-out dataset for tasks that
reuse a fixed corpus. The scorer accepts explicit task constructor parameters
and rejects named schedules for development runs.

```json
{
  "task": "exploitable_poker",
  "rollouts": [
    {"seed": 1201, "num_instances": 5},
    {"seed": 1202, "num_instances": 5}
  ],
  "system": {"model": "openai/gpt-4o-mini", "provider_mode": "litellm_chat"}
}
```

Use the same CL-Bench model, parameters and development rollouts for all
three methods. The search objective is the average of the native mean rewards
across the development rollouts. The model must support the candidate context
range. Each candidate invokes the task model, so size search and timeout
budgets for the task.

From the Frontier-Engineering checkout on Linux:

```bash
export CLBENCH_ROOT=/path/to/continual-learning-bench
export CLBENCH_DEV_CONFIG=/path/to/development.json
export FRONTIER_EVAL_UNIFIED_PYTHON="$CLBENCH_ROOT/.venv/bin/python"
BENCHMARK=/path/to/layered-harness/integrations/continual_learning_bench/frontier_search

python -m frontier_eval task=unified "task.benchmark=$BENCHMARK" \
  algorithm=openevolve algorithm.iterations=4 algorithm.oe.evaluator.timeout=3600
python -m frontier_eval task=unified "task.benchmark=$BENCHMARK" \
  algorithm=shinkaevolve algorithm.max_generations=4 algorithm.max_parallel=1 \
  algorithm.evaluator_timeout_s=3600
python -m frontier_eval task=unified "task.benchmark=$BENCHMARK" \
  algorithm=abmcts algorithm.iterations=4 algorithm.evaluator_timeout_s=3600
```

The Frontier search LLM uses the checkout's usual `llm.*` configuration.
Save the best valid candidate and the search artifacts. OpenEvolve writes its
best-program file under the run directory. The ShinkaEvolve and AB-MCTS
wrappers record the selected file in their `best/best_program_info.json`.

## Run the native CL-Bench evaluation

Read the selected token limit and pass it through the official ICL CLI. The
example runs poker's official default schedule, with its standard stateful and
stateless runs. Use the same ICL model and provider parameters as development.

```bash
SELECTED=/absolute/path/to/best_program.py
MAX_TOKENS=$("$FRONTIER_EVAL_UNIFIED_PYTHON" "$BENCHMARK/evaluate.py" \
  --candidate "$SELECTED" --print-max-tokens)

cd "$CLBENCH_ROOT"
.venv/bin/clbench run exploitable_poker --schedule default --system icl \
  --system.model openai/gpt-4o-mini --system.provider-mode litellm_chat \
  --system.max-tokens "$MAX_TOKENS"
```

Use the official CLI's reward and gain for the held-out comparison. Keep those
results out of candidate selection. The stock ICL model limit is the matching
reference when the `--system.max-tokens` override is omitted.
