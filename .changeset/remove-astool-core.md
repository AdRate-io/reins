---
"@reinsjs/core": minor
---

**Breaking:** sub-agent pause bubbling is removed with `asTool`. Gone: `subagentPause`, `isSubagentPause`, `SubagentPause`, `SubagentPauseDetail`, `SubagentInterruption` (and `Interruption` kind `"subagent"`), `subagentPauseDetailOf`, `pausedSubagentsOf`, `awaitsExternalAnswer`, `PausedSubagent`, `RunPausedPayload.subagents`, `RunStatus.paused.subagents`, `ToolContext.spend`, `ToolContext.decisions` and `ApprovalDecisionInput.sessionId`. `awaitingOf` no longer takes `interruptions`; `assertDecisionsAwaitApproval` no longer takes `sessionId`.

A decision that carries a `sessionId` key is now rejected (`RunStateError`, `unknown_tool_call`) instead of being forwarded: read as a decision for this session, it could approve the wrong call.

Sessions written before this release still read. A pause listing an `awaiting` entry of `kind: "subagent"` is returned as recorded, and the session counts as waiting: `submit` does not wake it; a new message or a stop closes the old call (with the tool gone it lands as "outcome unknown"), and resuming with that pause's old `state` answers `config_mismatch` — so an approval card shown for another call of such a pause cannot be answered either: send a message, and the call asks for approval again with a fresh state. An old `run_paused.subagents` field is ignored — a malformed one no longer makes the whole pause read as `unknown`. A run that reuses the previous pause's state (aborted while starting) no longer carries old sub-agent entries into the new pause.
