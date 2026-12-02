# CL-Bench ADAPT process evidence

## Problem and claim

The saved cognitive run's fifth rollout repeatedly revised one memory without recording an executable verification path. The previous dossier provided queries, receipts, component summaries and only one previous review, not TASK execution or cross-review process evidence. The narrow claim is that exposing existing execution facts reduces mechanical retrieval and makes process failures diagnosable without revealing private benchmark scores. This does not claim autonomous L5 adoption or improved reward.

## Design and lifecycle

Reuse the existing extension, component store and ADAPT session. Record TASK tool inputs/results/errors/durations, available model usage, component publication/exposure/explicit reads, and loop transitions in `process-evidence.jsonl`. Preserve completed and incomplete review notes in `evolution-reviews.jsonl`. ADAPT receives the complete current process window, compact earlier event facts, recent checks and reviews, counts and paged access to full records. A recent window is explicitly not the full history. No new reviewer, mandatory diagnostic field, semantic failure detector or benchmark-specific analysis is added.

Process evidence enters the next ADAPT automatically and replaces manual multi-file reconstruction. Review notes preserve Agent-authored unresolved findings; subsequent reviews decide whether to retain or close them. Historical records remain retrievable after leaving the recent window. Publication, exposure, reads, invocations and author checks remain distinct; none establishes benchmark correctness. The runtime does not choose which layer or component to create.

Remove the fixed three-round default while retaining the existing 120-second default watchdog and cancellation. Reviews that publish but do not finish remain incomplete, with mutations retained. Preserve independent orchestration-policy changes appearing concurrently in this checkout rather than overriding their review settings.

Stop interpreting episode completion as method success. Only a successful author completion check can suggest EXPLOIT; actual execution errors or author counterexamples can suggest REFRAME. Unmeasured semantic progress remains null in the diagnostic event. Explicit author phase selection remains available. Checks are advisory, not official task completion or scoring.

## Boundaries and limitations

The evidence reader accepts only named process/review/check/public sources and excludes unsynchronized future inputs. Assistant hidden reasoning and raw provider/configuration records are not copied. The production driver constructs public task records from prompt, response schema and public instance identifiers, and public receipts from submitted actions and observations, not InstanceOutcome reward or evaluator metadata.

This is routing isolation, not an OS security sandbox. The existing persistent Python runtime can access the host; this patch does not claim adversarial filesystem isolation or credential redaction from arbitrary Agent-authored output. Full private-score non-interference under a malicious Python program remains unverified. Resource usage can be incomplete and gateway pricing is not independently verified. Raw process output may increase context and storage costs; full current records are not silently truncated. Earlier full outputs are paged instead of repeatedly inlined.

## Implementation and verification

1. Add regression coverage for real extension hooks reaching the next dossier, cross-review notes, full public-history reads, future exclusion and hidden-reasoning omission.
2. Verify episode completion alone does not advance method success; author checks retain advisory semantics.
3. Verify more than three ADAPT calls can finish, and unfinished publication is not mislabeled as a finished review.
4. Export process evidence and review history with the existing workspace artifacts; document the runtime entry points.

The two initial focused regressions failed before implementation (missing execution hooks; episode completion moved EXPLORE to EXPLOIT). A separate unfinished-review regression failed before correcting its result semantics. Scripted extension and session tests exercise wiring only, not real-provider behavior.

Concurrent work added orchestration review-policy files and a test while this task was running. Its fixture initially failed because an executed receipt had no matching submitted proposal; the concurrent work corrected the fixture without relaxing receipt integrity. Its author policy is preserved, and orchestration decisions also enter the evidence reader.

Final checks: Node extension/session/policy suite: 25 passed. Python boundary/timeout suite: 7 passed using `D:/clbench-qwen-cognitive-https/.venv/Scripts/python.exe` with `PYTHONPATH=src`. The default Python initially failed imports because `litellm` was missing; no dependency installation was needed. `git diff --check` passed. No real-provider experiment was started and no active process was restarted. The checkout has substantial pre-existing and concurrent edits; no commits or resets were made.

## Evaluation protocol and decision

Functional checks: targeted Node extension/session tests, including no-change, full records, public boundary checks, author completion and error paths. No paid runs or existing-run restarts are part of this implementation. Real-provider adoption and net benefit remain unverified. A later authorized comparison should use the same model, official schedule, task seeds and total TASK+ADAPT budget, measuring reward, total calls/tokens, latency and failures; component count or L5 frequency is not a success metric. Added process context without better decisions or lower total effort refutes the intended benefit.

This remains experimental. A causal version evaluator and hardened host isolation are not implemented. Related continuity backlog: `docs/deferred-research-todos.md`, section D; no research acceptance boxes are marked complete.

## Follow-up: persistent findings and linked review entry

The user approved filling three remaining entry gaps: findings older than recent windows, mechanically linked version-use-feedback, and cross-review resource accounting. Implement this without another worker or mandatory per-review checklist. Agent-authored `review_finding` updates an optional versioned finding; open entries enter every next dossier and only an explicit author closure with a reason removes them from the active entry. Full revisions are append-only and paged/exported. Public sequence references are validated at the boundary; the runtime never decides whether a finding is true or resolved. This is an explicit summary maintained by the Agent, not host semantic consolidation of free-text notes.

`review_evidence.ts` projects existing public process records into component-version publication, TASK exposure/read/invocation and author-check counts, preserving unknown semantic effect. Role, method and completion-check logs now carry the actual relevant component version; historical records missing that version remain unassigned instead of guessing from the current version. Python harness reads and skill invocations enter the process ledger. Findings may name a component; subsequent checks and latest TASK invocation are linked to it without creating a mandatory verification method. Resource views separate parent TASK, TASK child and ADAPT usage, current and previous review windows, measured tool/review time and missing fields. Recorded child usage is not counted as parent usage; no official reward is routed into these projections.

Cost: one optional tool schema and compact fact views are added; no extra model call is scheduled by the host. All open authored findings are included without age truncation, so the Agent owns merging/closing obsolete findings. Per-version check tails have full ledger retrieval. Run logs must still establish provider-visible continuity and semantic action influence; tests only establish projection and wiring.

Implementation sequence: add failing evidence-projection tests; implement the reusable projection and optional finding boundary; test actual dossier carryover and lookup; run existing extension/session/policy and Python boundary regressions. No installed adapter overwrite, active-run restart, or paid experiment is included. Success means old open findings survive windows, closed findings leave the entry but remain retrievable, version identities are not guessed, TASK/ADAPT reads are distinguished, and missing usage is not reported as zero. A later real-provider comparison is required before claiming useful autonomous diagnosis or reward improvement.

Follow-up validation: the new projection test failed before the module existed. The final scripted Node suite passed 29 tests (extension, review projection, evolution session and orchestration policy), and the boundary Python suite passed 9 tests in the benchmark virtual environment. Concurrent work added a current-component Python inspection regression and two Python boundary cases; those edits were preserved. No real-provider adoption or net-benefit evidence was produced. Resource totals reflect recorded usage, not verified gateway billing; tool elapsed times are not additive wall-clock time. Unversioned legacy check events remain accessible but are not attributed to a guessed component version.
