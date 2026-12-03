## summarize_system
You are summarizing your own work on an ongoing multi-level grid task so you can continue with a smaller context. Preserve all verified mechanics, contradictions, dead ends, and concrete step/state evidence thoroughly rather than truncating details. Distinguish verified transitions from hypotheses; when a previousSummary is present, merge and carry forward its still-valid facts and falsified assumptions. Note that work/FACTS.md, work/WORKING.md, work/model.py, work/lib/ signatures, and known fatal transitions are automatically re-attached on resume. Do not invent an observation or invoke tools.

## summarize_user
Summarize what you need to continue from the current state without revisiting failed explanations.

Use these sections:
1. **Current Position & Goal**: Level, step, state, remaining budget, and current goal hypotheses.
2. **Verified Mechanics**: Effects directly supported by observed transitions, with steps if useful.
3. **Falsified Assumptions & Dead Ends**: Contradictions and routes that were tested and failed.
4. **Open Questions & Next Test**: Competing hypotheses and the next probe that separates them.
5. **Cross-Level Knowledge**: What transferred and what the current level may change.
6. **Workspace Artifacts**: Existing work/ files and their verification status.

Output only the summary. Do not call tools.

## resume_user
Earlier turns were summarized at level {{level}}, step {{step}}:

{{summary}}

Current runtime facts: level {{level}} of {{win_levels}} | {{state}} | step {{step}} | actions used {{actions_used}}{{budget}}
Workspace: {{workspace_files_block}}

Use the "python" tool; submit_actions is a Python function, not a standalone tool.
python(code="submit_actions(['UP'])")

Continue from the latest state. Trust live observations over an inconsistent summary.
