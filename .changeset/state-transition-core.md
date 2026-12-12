---
"@reinsjs/core": patch
---

Three fixes around state transitions in `runLoop`, plus fewer history reads at run start.

- A stop (or any abort) that arrives while the loop is writing a non-replayable tool's `core.tool_started` marker no longer lets the tool run: the loop checks the signal again right after the marker is written. On a user stop the call is settled as "not executed" even though the marker is in the log; on any other abort the call stays pending and the next run settles it as "outcome unknown", as before.
- Tools executed while finishing a resumed batch (for example after an approval) now count toward `ctx.budget.toolCalls`, so `onTurnEnd` sees the real per-run total.
- When a run's `input` fills in the last missing results of the previous batch (client tool results), the loop now gives that batch its `onTurnEnd` before asking the model, with `ctx.batch.resumed === true` and the batch's calls and results preset. Sockets such as `stopAfter` and `handoff` can end the run there instead of costing one more model request. `pullInput` is not called in that step. A user stop (`RunStop`) that arrives before it pauses the run without calling `onTurnEnd`; any other abort (a dropped connection, a lost lease) still lets that `onTurnEnd` run, as it does for a resumed batch whose calls all have results, and the run pauses afterwards unless a socket ended it. An abort that lands while the run is still starting up, before its `core.tools_bound` marker is written, skips that step and pauses the run, so every run that ends with `run_ended` still starts with `tools_bound`. Partial fills behave as before. If the process dies after the filled-in results are written but before that step, the next run does not finish the batch and asks the model as before.
- Starting a run reads the full session history one time fewer (two times fewer when resuming): resume validation and the `tools_bound` comparison reuse the timeline read at start.
