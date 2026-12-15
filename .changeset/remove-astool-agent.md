---
"@reinsjs/agent": minor
---

**Breaking:** the synchronous sub-agent `asTool` is removed, together with `AsToolOptions`, `SubagentTask`, `SubagentUsage`, `SubagentOutcome`, `SUBAGENT_TASK_SCHEMA`, `SUBAGENT_TASK_SOURCE`, `SUBAGENT_SUPERSEDED_TEXT`, `defaultChildSessionId`, `usageOf` and `subagentOutcomesOf`. It overlapped with `branches()` and could not be made to hand off mid-call: the parent run waited inside the tool, the user could only interrupt by stopping it, and a stopped expert could not be picked up again.

Migrate work you hand off to `branches()` from `@reinsjs/brain` (`fork` sends a copy of the current agent, `delegate` sends an agent defined per kind; both asynchronous, each in its own session). For a one-off offline script that just asks an expert and waits, the README ("Delegating work") has a hand-written tool of a dozen lines; unlike `asTool` it does not bubble the expert's approvals to your host (a paused expert comes back to the parent model as an error) and its spend is not added to the parent's budget.
