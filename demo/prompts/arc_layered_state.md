## state
{{events}}
{{batch}}
Level {{level}} of {{win_levels}} | {{state}} | step {{step}} | actions used {{actions_used}}{{budget}}
Valid actions: {{valid}}
{{state_digest}}
{{revision}}
{{memory}}
{{notebook}}
{{action_context_strip}}
The image shows the latest frame.
## reminder
In one `python` call, inspect only what the current state digest and last delta do not already show, branch on the
result, and call `submit_actions([...])` when ready. Read the refreshed variables after acting.{{tags_hint}}
## nudge
You stopped without taking an action and the game is still running. When `STATE DIGEST` / `GRAPH FRONTIER` already exposes untried actions or static inspection no longer resolves uncertainty, take a 1–3 step discriminating probe (`submit_actions`), offload repeated queries into a `@tool`, or call `consult("reframer", ..., allow_inspect=true)`.
