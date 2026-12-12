---
"@reinsjs/core": minor
---

`ToolBatch` gains a required `events` field: everything the current batch has written to the log so far apart from the model output itself — tool results, approval requests, `core.tool_started`, the "not executed" receipt of a cut-off call, and what sockets emitted (pins, memory ops, errors) — in log order, updated as it lands. `ctx.events` and `ctx.timeline` are snapshots taken at the start of the turn, so before this a socket could not see a pin written by an earlier call of the same batch.

The batch starts when the model output is complete (for a resumed batch, before its calls run; for a batch whose last results arrived through `input`, before its `onTurnEnd`), so notes injected in `beforeModel` are not in it — they are already in `ctx.events`. It is empty in `beforeModel`. Only tool activity and socket traces are guaranteed to be in it; whether bookkeeping events (`budget_usage`, `run_resumed`, `approval_decision`) appear is not, and differs between `runLoop` and the TanStack adapter.

Breaking for code that builds a `ToolBatch` or `TurnContext` itself (a copied older `runLoop`, hand-made test contexts): add `events: []` and fill it the same way, or the code no longer type-checks. Brain modules tolerate a missing `events` at run time.
