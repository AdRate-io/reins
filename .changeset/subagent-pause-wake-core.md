---
"@reinsjs/core": minor
---

A paused sub-agent no longer blocks waking its parent unless it is actually waiting for an answer from outside. `run_paused.awaiting` now lists a `subagent` entry only when the sub-agent — or one nested inside it — is waiting for an approval or a client tool (new `awaitsExternalAnswer(interruption)`). A sub-agent that paused because the parent was aborted (for any reason other than a stop), because it ran out of `budget` / `maxTurns`, or because one of its sockets paused it, still bubbles up and pauses the parent, but leaves `awaiting` empty: the session can be woken like any other budget / host pause (for example `submit` with `wake: "always"`), and the next run replays the call so the tool resumes the child. `RunResult.interruptions` and the parent's `reason` are unchanged.

Such sub-agents are listed in a new optional `run_paused.subagents` field (also `RunStatus.paused.subagents`): `{ toolCallId, childSessionId, reason, code?, note? }`, where `code` / `note` are the child's own pause code and note (looked up through nested sub-agents). The parent's own `code` / `note` still describe only the parent's reason. A `run_paused` whose `subagents` field is present but malformed reads as `unknown`, like the other fields.

A `subagentPause` whose `interruptions` array is empty is treated as waiting (fail-closed), so a host tool that wraps something waiting for its own reply is not re-run by a wake. **Check your own tools:** one that returns `subagentPause({ interruptions: [{ kind: "host", ... }] })` to mean "waiting for an external system's reply" is now treated as not waiting — the session can be woken and, if the tool is `replayable`, the call runs again. Switch such tools to `interruptions: []` (or an `approval` / `client_tool` interruption).

`awaitsExternalAnswer`, `subagentPauseDetailOf` and `pausedSubagentsOf` are exported alongside the other pause helpers.

Sessions paused before this release keep their old `awaiting` entries: a parent whose `awaiting` holds a sub-agent entry for a budget or host pause still cannot be woken by `submit`; run it once with `agent.run` or an HTTP POST, and later pauses follow the new rule.
