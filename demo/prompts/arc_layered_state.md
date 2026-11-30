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
You stopped without taking an action and the game is still running. In the next Python script, reuse current evidence
or `memo`, finish the needed check, and call `submit_actions` (even a 1-step probe) when warranted.
