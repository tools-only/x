# V0.1.5 M1/M2 evidence status

## Opportunity and falsifiable claim

The previous projection merged an experiment plan, the submitter's account and an objective receipt. Workflow preparation also lacked per-attempt evidence, so repeated calls and incomplete calls could not be reconstructed reliably. The bounded claim here is that the public host records these facts separately, with stable identities, without changing the agent's provider payload or adding a decision step. These checks establish function and wiring only.

## Scope and changes

- Reviewed the inherited M1 formatter and M2a instrumentation rather than implementing a second path. TASK and ADAPT share `formatExperimentOutcome`; resolved status is not treated as evidence that the plan was followed. Missing submitter statements explicitly leave execution unconfirmed.
- Workflow `solveStep` preparation records start/completion per attempted tool call, actual component and tool version/hash, canonical parameter digest and bounded semantic summary, result digest/summary, error, truncation and time. An unmatched start remains incomplete. Existing successful-use accounting is preserved, and `afterSettle` does not enter preparation evidence.
- Added process generation UUID and run identity to preparation evidence. Optional `experimentRunId` should be set to the frozen manifest run ID; the fallback identifies the root path. A restarted process gets a distinct UUID.
- Added `PiHostOptions.experimentAudit` (default false). When enabled, the TASK `before_provider_request` handler appends `task-requests.jsonl` under the host root. It records public provider-facing request fields, run/process/input/request identities and time. It drops known reasoning, signature and transport-credential fields, and returns undefined so Pi forwards the original payload. This is before-send visibility, explicitly not proof of proxy forwarding. Agent-authored free text is not a general secret detector.
- No additional audit handler, file, tool or agent obligation is introduced when request capture is disabled. Keep the host root denied to the task workspace; the runner must configure isolation and enable capture explicitly.

## Verification

Environment: local Windows checkout, installed Pi 0.87.0, Node `--experimental-transform-types`; scripted providers and real local Python/workflow worker subprocesses only. No paid provider calls.

```powershell
node --experimental-transform-types --test --test-concurrency=1 tests/kernel_experiment_outcome.test.ts tests/kernel_workflow_call_evidence.test.ts tests/kernel_task_request_evidence.test.ts tests/kernel_l3_l5_synergy.test.ts tests/kernel_workflow_use_tracking.test.ts tests/kernel_workflow_feedback_budget.test.ts tests/evolution_session_closeout.test.ts
```

Result: 45/45 passed in 35.2 seconds; log `runs/v015-evidence-tests.log`. The first pass found one stale ADAPT dossier assertion expecting the old merged format; the assertion now checks all three separately labeled parts. After extending signature filtering and the public Responses API field whitelist, the two request-capture tests passed again.

The request test imports and exercises the installed Pi `ExtensionRunner.emitBeforeProviderRequest`, checks the original payload reference and deep value remain unchanged, checks restart identity and monotonically increasing request identity, checks hidden/credential fields are absent, and checks the disabled tool surface matches. Installed `dist/core/sdk.js` wires the provider-payload transform to this runner. This is an actual Pi hook-dispatch test, not an actual HTTP send.

## Dual-path preflight and limits

Independent-host fixture tests compare native wrapped arguments with Workflow direct arguments, identical read-only tool versions and results. They also preserve and expose two existing semantic differences:

1. Native bound calls obey active policy component filtering while Workflow `runTool` does not apply the same native-call filter.
2. Native calls can contribute local-verification credit whereas automatic preparation does not; `verifyBeforeSubmit` can therefore reject a Workflow preparation while accepting the matched native call.

These cases are incomparable unless the frozen experimental fixture has equal effective permissions and no verification-credit dependency. Do not broaden permissions or grant credit to make the preflight pass. The parent experiment runner must fail closed or explicitly mark such cases incomparable.

Still required outside this slice: runner flag and denied-path wiring; proxy forwarding and response records; reliable request correlation without nearest-time guessing; actual-provider smoke proving hook firing and capture coverage on the chosen provider; complete semantic argument evidence where bounded summaries truncate; immutable manifest/tool/version comparison; independent semantic audit. Provider forwarding, autonomous adoption and net benefit remain unverified by these tests.

## Loop entry, replacement and retirement

The shared experiment formatter enters the next TASK input and ADAPT dossier, replacing the ambiguous projection. The next real submission and receipt update the same experiment outcome. Workflow call evidence and request capture are external audit material and introduce no new task prompt or required agent action. Request capture is retired by disabling `experimentAudit`; append-only experiment evidence remains for the frozen batch. The parent acceptance record remains the design package's `04-evaluation.md` section 7; this report is a scoped engineering status record.

## Isolation follow-up (Linux engineering, before formal execution)

Windows `workspacePolicy` is a tool policy, not OS isolation. The earlier environment lacked an available Docker daemon and usable WSL runtime; that configuration cannot support a strong isolation claim, and formal U/B/C must refuse when access to truth cannot be excluded. It remains suitable for diagnostic hook tests only.

The current WSL Ubuntu environment now has functioning bubblewrap, numpy/scipy and pytest. `integrations/v015/isolation.py` introduces a dedicated runtime allowlist and two process boundaries:

- Trusted Pi can read its staged code, configuration, agent configuration and state. The runtime copy must exclude repo generators, evaluators, manifests and evidence; the real provider key remains with the parent proxy. No host `/` mount is used. Only `/usr` and system linker cache/alternatives are mounted for executable/library dependencies. This assumes an audited Linux runtime with no secrets under `/usr`.
- All model-authored Python, persistent L1 calls and probes must launch through the generated `python`/`python3` wrapper. Its inner namespace only mounts the workspace writable, public assets read-only and the individual kernel script read-only, clears environment, hides parent processes and drops capabilities. It has no network namespace access to the parent's live listening service. Symlinks into private files do not restore their visibility.
- The outer trusted Pi retains the minimal namespace-construction capabilities required by the installed root-run bubblewrap; the inner guest drops all capabilities. Thus arbitrary Pi builtin shell/file tools must be disabled, and workflow execution remains in its existing QuickJS restricted ABI. A boolean builder guard is a caller contract, not proof that Pi tool exposure is correctly configured. Actual exposed tool verification remains a runner preflight gate.

Real WSL tests: `PYTHONPATH=.:src python3 -m pytest tests/test_v015_isolation.py -q` passed 3/3 (0.66 s). They check reading truth/manifest/credentials/generator/log files is denied; public writing fails; workspace writing succeeds; a symlink escape fails; a live parent TCP listener is unreachable; secret environment is absent; numpy/scipy import works; `-I kernel.py` works; and a nested outer host reads trusted state while its wrapped Python cannot. These are OS subprocess tests, not paid model evidence. Installed `python3-pytest` for these offline checks.

The initial nested test failed because dropping every outer capability prevented creation of the inner namespace. The bounded repair retains the trusted host's namespace-construction capabilities and leaves guest capability dropping intact. The initial numpy import failed because Ubuntu's BLAS linker symlink requires `/etc/alternatives`; only that system directory was added, without mounting all `/etc`.

Still required before a formal run: stage and audit the dedicated runtime; wire the wrapper for **all** Agent Python entrypoints; verify Pi builtin tools are disabled while reflection/dynamic L1 tools remain exposed; run an actual Pi RPC smoke showing the same boundary; and use only public-local evaluator/fit tools (the isolated Python cannot call an HTTP scorer). Until these pass, no formal isolation acceptance is claimed.

### Runner integration and actual kernel correction

The runner now requires `runtime_root`, selects the extension and CLI from that audited runtime, selects `runtime/bin/node`, adds `--no-builtin-tools`, generates the wrapper before writing configuration and uses the allowlist builder. The initialization receipt moved inside the mounted trusted state directory. The parent probe requires real existing forbidden targets and checks they are absent in the inner namespace; attempting to read a directory is no longer accepted as proof of isolation.

Actual Pi smoke exposed a missing dependency: the persistent kernel loads its sibling `pi_task_python_runtime.py`, and the host also executes that runner with `--check`. The wrapper now mounts exactly these two trusted files without exposing their directory. A new test executes the real runtime `--check` and a ready/cell/done/shutdown exchange with the actual persistent kernel inside the namespace. WSL isolation tests now pass 4/4 (0.79 s).

Pi also creates settings lock files, so the agent configuration directory is writable to the trusted outer host; it contains only local-proxy placeholders and remains absent from inner Agent Python. These integration fixes do not constitute a successful actual-provider run.

### Public evidence filtering repair

A review found that the runner's Pi RPC sink saved raw streaming events and the proxy's local payload filter did not cover all reasoning/signature variants. New `integrations/v015/public_evidence.py` is shared by the RPC sink and proxy evidence. It removes entire thought/reasoning/analysis/signature blocks (including Pi thinking deltas and Responses reasoning events), analysis channels, nested private fields and transport credentials. It retains public text/tool arguments, usage, transport identity and `reasoning_effort` configuration. It returns a JSON copy and does not change the provider's actual request. Authored free text is outside field-based secret detection.

`PYTHONPATH=.:src python -m pytest tests/test_v015_public_evidence.py -q`: 3/3 passed using only synthetic private sentinels. No existing raw hidden-reasoning logs were opened or used for analysis. Historical raw artifacts are not retrospectively certified as sanitized; future batches must use the repaired sink and proxy evidence.

### Selected environment freeze and null-event repair

The RPC sink now skips private root events instead of appending JSON null; a synthetic test executes the actual sink function and verifies raw input is unchanged and emitted records remain dictionaries.

`integrations/v015/environment.py` provides `collect_environment()` and `verify_environment(frozen)`. It records external `sys.executable` and actual inner `/usr/bin/python3` version/path/hash, numpy/scipy package version/path/entrypoint hash, the selected numpy core and scipy BLAS native-module hashes, and bubblewrap version. Preparation freezes this when a runtime root is supplied. Paid admission requires it and verifies equality, and the runner verifies again before execution. Non-Linux/offline preparation without runtime remains possible without claiming a fingerprint or paid readiness.

This deliberately bounded fingerprint does **not** freeze all `/usr`, libc/BLAS transitive dependencies, every package file or the kernel. Changes outside the selected files may remain undetected. Runtime copied files are covered separately by the existing manifest digest. No `/usr` tree traversal was added.

Real WSL checks: `PYTHONPATH=.:src python3 -m pytest tests/test_v015_environment.py tests/test_v015_public_evidence.py -q`: 6/6 passed in 1.27 seconds. These include repeatable outer/inner collection, selected-file change rejection, sentinel filtering and null-free sink output. No provider request was made.
