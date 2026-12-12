---
"@reinsjs/core": patch
---

Three fixes around state transitions in `runLoop`, plus fewer history reads at run start.

- A stop (or any abort) that arrives while the loop is writing a non-replayable tool's `core.tool_started` marker no longer lets the tool run: the loop checks the signal again right after the marker is written. On a user stop the call is settled as "not executed" even though the marker is in the log; on any other abort the call stays pending and the next run settles it as "outcome unknown", as before.
- Tools executed while finishing a resumed batch (for example after an approval) now count toward `ctx.budget.toolCalls`, so `onTurnEnd` sees the real per-run total.
- When a run's `input` fills in the last missing results of the previous batch (client tool results), the loop now gives that batch its `onTurnEnd` before asking the model, with `ctx.batch.resumed === true` and the batch's calls and results preset. Sockets such as `stopAfter` and `handoff` can end the run there instead of costing one more model request. `pullInput` is not called in that step, and a stop that arrives before it pauses the run without calling `onTurnEnd`. Partial fills behave as before.
- Starting a run reads the full session history one time fewer (two times fewer when resuming): resume validation and the `tools_bound` comparison reuse the timeline read at start.
