# CL-Bench cognitive system adapter

This integration adapts the `codex/qwen27b-cognitive-harness` Pi loop to CL-Bench's `ContinualLearningSystem` interface. The benchmark task remains the only executor and scorer of task actions. The adapter supplies task prompts and public feedback, validates structured responses, and gives the Agent a rollout-local cognitive workspace.

## Install

Use Python 3.13 or later and `uv` in the CL-Bench checkout. For the quick poker schedule:

```powershell
uv sync --extra poker
python D:\agent\.codex\worktrees\clbench-adapter\autoresearch_pi_project\tools\install_clbench_cognitive.py --clbench-root <path-to-continual-learning-bench>
uv pip install --python .venv\Scripts\python.exe -e D:\agent\.codex\worktrees\clbench-adapter\autoresearch_pi_project
```

The installer also adds structured action status to poker and blind spectrum monitoring public observations. It recognizes the expected upstream source shape and is idempotent; it stops on an unknown shape. Spectrum report completion is `executed`; timeout remains `unknown`. Other CL-Bench tasks need their own authoritative execution status at the task boundary. The runner below loads the provided `.env` into the child process without printing its values. It defaults to `D:\autoresearch_pi_project\.env` and `D:\clbench-qwen-cognitive-https`; override either path when needed.

Check setup without making a provider request:

```powershell
D:\agent\.codex\worktrees\clbench-adapter\autoresearch_pi_project\tools\run_clbench_qwen_cognitive.ps1 -DryRun
```

Run one stateful five-instance `quick_test` rollout and its five-instance stateless baseline:

```powershell
D:\agent\.codex\worktrees\clbench-adapter\autoresearch_pi_project\tools\run_clbench_qwen_cognitive.ps1
```

Blind spectrum monitoring's `default` schedule requires its frozen corpus. A dry run validates configuration only; it does not load the corpus. The 90-scan schedule has a much larger model and ADAPT cost than poker quick_test. A local `cognitive_diagnostic_six` schedule in the CL-Bench checkout uses six generated scans for diagnosis, not the official benchmark; its score cannot be compared to `default`.

The actual run calls the configured provider and may incur cost. The runner selects `gpt-5.6-sol` and `medium` provider thinking by default; pass `-Model <pi-model-id>` or `-Thinking <pi-level>` to override them. It bounds the complete baseline and rollout process tree to one hour by default; `-MaxWallSeconds` changes that time limit. Partial live traces remain when the deadline is reached. There is no token or monetary cap. `-Smoke` checks two task steps against the real provider; `-Smoke -DryRun` checks setup without a provider call. The Pi CLI and its pinned dependencies are resolved from this project checkout.

For a free end-to-end wiring check that never reaches a provider, run the local mock smoke helper:

```powershell
python D:\agent\.codex\worktrees\clbench-adapter\autoresearch_pi_project\tools\smoke_clbench_cognitive.py
```

## State and task boundary

CL-Bench `reset()` creates a new Pi session and private component/work directory. In stateful runs, Agent-authored components remain available across ordered instances. The stateless baseline resets the system between instances, clearing both files and session. The adapter sends `Query.prompt`, public feedback, and `Query.response_schema`; it does not serialize `Query.metadata` or import task source/data. A settled receipt includes the Agent's own submitted action for comparison with later public observations, not the benchmark's private score. `submit_response` proposes one action. A matching `observe()` receipt settles it; submission alone does not count as execution. The final observation is synchronized before the run ends.

The Agent can leave the workspace empty. `python(code)` runs in one persistent CPython process across cells and instances. `@tool` publishes a versioned one-argument function; the function can be tried in its defining cell and later invoked through its registered tool. `reflect_component` versions memory, prompt, skill, subagent, orchestration, and Python tool bodies. Memory/prompt bodies enter later turns; `search_components`, `read_component`, and Python `harness.search/get` expose entries on demand. A skill with one `tool:name` binding runs through `harness.run_skill(name, **kwargs)` and returns a Python value. Python `harness.consult(name, question, data)` returns a child answer without reentering the busy kernel; the Pi `consult` tool remains available. Both use the selected model and record child usage. Per-instance `scope=level` components become dormant on completion; use `scope=game` for reusable material. The project's development workflow and repository instructions are not loaded into the Pi task context.

An Agent can declare `@tool(role="digest")` for a read-only dictionary summary of public input/receipts, or `@tool(role="checker")` returning `{done: bool, violations?: list[str], progress?: finite number}` for a draft. After publication the runtime binds the role without another orchestration definition. A digest receives `{task, sequence, receipt?}` at each public input and receipt; a checker receives `{task, draft, sequence}` just before a response proposal. Outputs and failures appear in `role-checks.jsonl`, and the latest result appears on the next turn. The checker is advisory; the benchmark remains the authority over responses. Run-scope tools enter probation at an instance boundary and must pass a role check on the next public input before resuming bound use. Run-scope memories enter probation and leave the inline context until their authored check supports them on a public receipt; a counterexample immediately excludes them. A tool without a role remains in the index during probation for explicit revision.

Between completed public instances, the adapter runs one isolated ADAPT review using the selected model and the public receipt. It can read, create, or revise multiple components across layers, or make no change; it cannot submit a benchmark action. Its model usage and failures are recorded in `evolution.jsonl` and included in parent-plus-child usage. The review defaults to uncapped rounds within 600 seconds per boundary (configurable up to 1800 seconds via orchestration policy). Python inspection shares the persistent namespace and can publish multiple `@tool` functions, but host consult and task actions are disabled during review. Memory bodies have no fixed character cap; long memories are truncated in the automatic task context and can be retrieved in full through `read_component`. Native Python is not a security sandbox and can access local libraries and files. Four boundary reviews on the five-instance schedule add model calls and latency even when no component is changed.

The [ADAPT system prompt](adapt_prompt.md) uses Frontier's L1–L5 opportunity review and effect review with CL-Bench's own tool calls and public receipts. The dossier includes the complete current query and receipt, other complete records from the last eight synchronized public events, component scope and status, the current loop when present, and the full previous review note. Older events are available through `python_inspect` and `public_events`. L1–L5 guide the diagnosis. The component API uses `kind` and `scope`.

Agent-authored `orchestration` components also control subsequent boundary reviews. Body fields `adapt_every` (episode-boundary period; 0 disables periodic reviews), `adapt_on_failure` (boolean), `adapt_rounds` (0 means uncapped), and `adapt_timeout_seconds` (1–1800) accept JSON or `key: value` lines. Defaults are 1/true/0/600, preserving the current uncapped-round runtime within its time budget. Define or revise the component through `reflect_component`; restoring a prior version restores its policy, retiring it returns to defaults, and episode-local scope expires normally. The most recently selected orchestration controls scheduling; invalid policies are rejected before publication. This does not alter benchmark completion, scan order, or user budgets. Current policy appears in TASK/ADAPT context. `orchestration_decisions` in exported artifacts records the effective component/version, boundary, policy and whether ADAPT was due. A skipped review is an executed scheduling choice, not evidence of task improvement.

ADAPT also receives `process_evidence`: current TASK tool executions and measured usage, compact older execution facts, recent author checks and review notes. `read_process_evidence(source, offset, limit)` pages complete process, review, check or synchronized public records; page size is at most 20 records and `next_offset` identifies remaining records. No evaluator file source is accepted. Process records and review history are exported with workspace artifacts. Exposure, reading, successful invocation and correctness are separate claims. Episode completion alone does not advance method success, and unknown semantic progress remains unknown. The default fixed three-round review limit is removed; the existing timeout/cancellation and any author review policy still apply. A publication without an explicit review finish remains incomplete. See `docs/plans/2026-12-02-clbench-adapt-process-evidence.md` for evidence boundaries, cost and isolation limitations.

`review_finding` is an optional ADAPT tool for Agent-authored unresolved judgments. Open findings enter every later dossier regardless of age; revisions are versioned and closure requires an explicit reason. A finding can reference synchronized public event sequences and a `kind/name` component. Subsequent recorded checks and the latest recorded TASK invocation are linked mechanically; they do not resolve the judgment automatically. Closed and superseded entries remain available through the `findings` evidence source and workspace artifact export. `component_versions` links publication, TASK exposure, explicit reads, calls and versioned checks without inferring semantic benefit. Resource summaries separate TASK, TASK-child and ADAPT measurements, including current and previous review windows; missing measurements remain null or incomplete rather than zero. These views do not inspect evaluator rewards or introduce benchmark-specific analyses.

Reasoning projection, action-cycle settlement, and CL-Bench equivalents of Prime P1–P4 are enabled by the driver. An authoritative executed receipt needs `Observation.metadata.action_status="executed"`; absent that structured status, the receipt stays `unknown` and neither the executed cycle nor reasoning projection advances. The installed poker task supplies this status for accepted and rejected actions, including completed hands. This is a task integration patch, not a generic inference from feedback text. P1 provides automatic `@tool` publication and bound invocation; P2 supplies indexed memory, search, and optional Agent-authored `check:tool:<name>` verification after each public receipt, recording supported/counterexample/unknown/error separately. P3 exposes an orchestration phase and evaluates `method: skill:<name>` after each public receipt through its single `tool:<name>` binding. The JSON result or error is recorded in `loop-methods.jsonl` and shown on the next turn; other method text is guidance only. It also evaluates Agent-authored `completion_check: tool:<name>` after each public receipt. An author completion result does not change benchmark completion; the check returns `{done: boolean, progress?: number}` and its errors are logged. P4 supplies same-model clean-context consult. These are partial equivalents of the ARC behavior and do not yet constitute the portable package or ARC reconnection in the design record. Native CPython has access to the host's libraries; its timeout is not a security sandbox. Enabled flags do not show that the Agent used a mechanism.

Projection removes eligible unsigned historical thinking only after authoritative executed receipts reach its threshold. Enabling projection is separate from selecting the provider thinking level.

For blind spectrum monitoring, installation marks completed reports as executed; a timeout remains unknown. The agent still sees only public scans and feedback, not the benchmark's latent channel definitions or score internals.

## Evidence boundary

A CLI dry run confirms system discovery, task/system construction, and resolved configuration. It does not confirm a task action, provider behavior, autonomous memory use, or benchmark improvement. Report CL-Bench reward/gain, provider cost, invalid-response repairs, and workspace artifacts together; compare ordinary stateful runs with the benchmark's stateless baseline before making a benefit claim. Containerized task families additionally require Docker and their optional dependencies.
