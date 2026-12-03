# Layered Self-Harness Blank Base Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Start a fresh layered run with a blank workspace, accurate Python contracts and native recovery, while keeping S3 available by explicit opt-in.

**Architecture:** Resolve startup capabilities once and pass them through runner telemetry, extension assembly and kernel binding. Reuse native Pi lifecycle and the existing usage ledger for recovery and pacing.

**Tech Stack:** TypeScript, CPython, Node test runner, pytest, Pi 0.87.0.

**Spec:** [Revised design](../specs/2026-12-03-layered-blank-base-design.md)

## Global Constraints

- Baseline `042beebff6d3a1385c002eaeacad85cbf1fa92a6`. Check `git rev-parse HEAD` before changing production files.
- Pi 0.87.0, `--no-context-files`, zero paid requests. No game source or hardcoded gameplay priors.
- Use the user's two prompt drafts as the copy baseline and apply the corrected specification where it differs. Keep the system prefix stable as live labels change.
- Read [development workflow](../../development-workflow.md). Record evidence in the spec. Commit and push only on explicit authorization.

## Review Focus

- A reused root containing startup code needs explicit resume provenance.
- A normal `work/model.py` import must succeed with S3 disabled without activating model services.
- A workspace link pointing outside `work/` must not enter recovery listings.
- An observation generated from a missing provider counter needs an unknown marker.
- An excessively large retained tool pair must not cause recovery to exceed the hard context estimate or create an orphan result.

## File Map

- `src/autoresearch_pi/arc_layered_e2e.py`: effective launch configuration and run evidence.
- `demo/arc_layered_extension.ts`: prompt, action error, context and turn projection.
- `demo/arc_layered_python.ts`, `demo/arc_layered_prelude.py`: bridge payload, kernel bindings and workspace metadata.
- `demo/prompts/arc_layered_system_v2.md`, `demo/prompts/arc_layered_state_v2.md`, `demo/prompts/arc_layered_compact.md`: user-authored prompt contract, state and recovery copy.
- `tests/arc_layered_python.test.ts`, `tests/arc_layered_prompt_v2.test.ts`, `tests/arc_layered_recovery.test.ts`, `tests/test_arc_layered_budgets.py`: focused regression matrix. Add `tests/test_arc_layered_blank_native.py` for the actual Pi probe.

### Task 1: Capability gating and prompt contract

**Interfaces:** startup `ARC_LAYERED_MODEL=1` opts into S3. Thread a `modelEnabled?: boolean` into `LayeredPython` options and `model_on: boolean` through kernel requests. Use the resolved value for state and prompt flags. Preserve deliberate direct construction of the test/legacy kernel with explicit capabilities.

- [ ] Add kernel cases for off/on using the existing real Python fixture. Inside the off cell assert `assert 'plan_with_model' not in globals() and 'test_world_model' not in globals()` and run `import model; assert model.VALUE == 17` after creating an ordinary workspace module containing `VALUE = 17`. Inside the on cell assert `assert callable(plan_with_model) and callable(test_world_model)` and exercise the existing validated planner test. Test that imported libraries also lack injected S3 helpers when off.
- [ ] Add production launch default/explicit flag checks to the pytest runner fixture. Fresh empty root must lack startup provenance and a resumed root with `work/startup.py` must report reuse. Exercise replay of an observed edge without graph friction in the default arm. Add an extension test comparing exact system strings across two different live action lists and checking that the default string excludes `plan_with_model`, `work/model.py` and the model template.
- [ ] Run `node --experimental-transform-types --test --test-concurrency=1 tests/arc_layered_python.test.ts tests/arc_layered_prompt_v2.test.ts` and `python -m pytest tests/test_arc_layered_budgets.py`. Expect the new default/binding assertions to fail on the baseline.
- [ ] Implement opt-in with `env.ARC_LAYERED_MODEL === '1'`. Resolve before constructing `LayeredPython` and pass the same boolean into the extension. Guard `scanModelSource()` before any file read and gate both kernel API dictionaries and model guard evaluation. Preserve plain workspace imports, publication paths and the graph flag. Normalize launcher flags before recording run configuration. Keep a generic stable action placeholder in the system prompt and interpolate live labels only in state/recovery. Use the supplied system draft for costs, epistemology, state lifetime, workspace and Python contract. Keep S3 documentation in its conditional section and remove prescriptive idle nudges from the blank path.
- [ ] Rerun the above commands. Expect new cases to pass and verify explicit S3 and work library regressions pass.

### Task 2: Bounded native recovery

**Interfaces:** existing `session_before_compact`, `context` and `resumeSummary`. Resume inputs include `python_session_status` and `workspace_and_objects_listing`. Use `preparation.previousSummary` on successive native compactions.

- [ ] Extend the recovery rig with an older summary carrying `EARLIER_FALSIFICATION`, a large image and a completed Python pair. Assert `assert.match(payload, /EARLIER_FALSIFICATION/)`, `assert.doesNotMatch(payload, /PRIVATE_IMAGE_BYTES/)`, and `assert.match(result.compaction.summary, /submit_actions/)`. Exercise a real workspace file defining a top-level function without importing it. Assert the function name appears and an outside-workspace linked file does not. Add oversized-tail and tool pairing assertions on the projected result with the configured output allowance and context estimator. Add failure and late-reply cases for capped and uncapped summaries.
- [ ] Run `node --experimental-transform-types --test --test-concurrency=1 tests/arc_layered_recovery.test.ts tests/layered_child_budget.test.ts`. Expect new listing and total-projection bounds to fail before changes.
- [ ] Replace compact copy using the supplied summarize/restart draft and revised specification. Remove the misleading word limit, retain bounded request/output handling and explicitly inherit valid previous-summary evidence. Build a bounded recovery listing from cached names and static Python metadata without loading modules. Reject links and enforce directory, file, byte and output limits, marking omitted entries. Carry validated session status and bounded relevant work excerpts. Use Pi 0.87.0 session entry IDs to preserve an earlier complete Python pair only when the session's valid cut and context budget permit it. Otherwise preserve the Python syntax anchor in `resume_user`. Check total emergency projection after selecting the suffix and trim whole blocks before clipping optional text. Keep the latest canonical frame and valid tool pairs. Preserve existing error identity and once-per-call logging, render its example from live labels, and verify per-service budget isolation using the existing ledger path.
- [ ] Rerun the recovery and child budget commands. Expect new assertions to pass and old parent reserve integrity cases to remain green.

### Task 3: Observation pacing and usage facts

**Interfaces:** `message_end` records settled assistant usage once. Python result text carries a since-action receipt. `turn_start` resets pacing counters and actual batch execution resets the since-action resources.

- [ ] Extend the recovery rig with two measured replies, a reply without usage, a successful environment batch and new observations. Assert `/since last action: 1 python calls, 18 tokens/` on the measured fixture and `/tokens unknown/` once a reply is unmeasured. Assert the first post-action receipt uses only the new epoch. Retain the existing fourth-call, late same-batch refusal and one-shot checkpoint assertions. Test that rewriting identical model contents does not receive a real-build exemption.
- [ ] Run `node --experimental-transform-types --test --test-concurrency=1 tests/arc_layered_recovery.test.ts`. Expect the new receipt assertions to fail.
- [ ] Maintain separate since-action resources and per-turn pacing counts. Accumulate only validated, deduplicated parent usage with the existing cache-inclusive accounting convention, marking incomplete usage unknown. Count executed Python calls as distinct from turns and reset on actual action execution. Apply genuine publication/write exemption to pacing only, checking content identity in the existing model-file exemption. Return the receipt on successful read-only calls and reuse the native termination/settlement path with a fresh frame and no automatic reframer.
- [ ] Rerun the recovery suite. Expect no late execution or duplicate checkpoint, and accurate receipts across action and turn boundaries.

### Task 4: Native probe and evidence

**Interfaces:** local HTTP/SSE fixture pattern from `tests/test_reported_token_budget_native.py`. Resolve `node_modules/@earendil-works/pi-coding-agent/dist/cli.js` under checkout. Use the production layered runner and synthetic public bridge responses.

- [ ] Add the scripted probe with request capture and bounded subprocess timeout. Emit a wrong native `submit_actions` call first and assert `assert '[RECOVERY]' in next_request_text`. Emit four separate Python read-only calls and assert `assert 'OBSERVE CHECKPOINT: 4' in next_request_text`. Then emit valid Python action code and assert the bridge recorded one action. In a separate native auto-compaction case drive enough synthetic context to trigger compaction, then assert the next provider request preserves summary evidence, a live frame and Python syntax. Compare captured system prefixes across changing labels. Run `python -m pytest tests/test_arc_layered_blank_native.py -v`. A probe failure is investigated at the first divergent request/result and recorded before adjusting code.
- [ ] Run `$env:PYTHONPATH = 'src'; python -m pytest` and `$files = (Get-ChildItem tests/arc_layered_*.test.ts).FullName; node --experimental-transform-types --test --test-concurrency=1 $files tests/layered_child_budget.test.ts tests/pi_reported_token_budget.test.ts`. Compare named failures to baseline and identify unresolved failures separately. Run `git diff --check`. Require clean focused tests and no newly attributable failures for a functional acceptance claim.
- [ ] Request fresh whole-change review. Fix important confirmed findings with RED→GREEN cases and rerun affected checks. Update the spec evidence table and backlog A/C/D links with provider type, exact commands, counts and artifact locations. Record autonomy and net benefit as unverified.
