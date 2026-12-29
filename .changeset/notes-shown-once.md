---
"@reinsjs/core": minor
"@reinsjs/adapter-tanstack-ai": patch
---

A note the model pins is shown to it once, not twice. The text used to appear in the `pin` call and again right after the tool results as a message in the user position, which could read like something the user had just said. While the call is still in view the model now reads the note only there; once a compaction folds the call, the note appears after the summary as before, with the same id.

- The event log, `ctx.events` and your UI are unchanged: the second copy is dropped just before the view goes to the lowering. Notes pinned by the host and notes carried into a new session by `handoff` have no call in view and are shown as before. So are notes pinned before `@reinsjs/brain` 0.21: their id appears only on the note itself.
- Context estimates (`ctx.budget.contextTokens`, the threshold fallback, `budget_usage.contextEstimate`) count the note once too.
- New exports: `outgoingView(events, omitted)` returns what the lowering is given, and `withoutRepeats(events)` is the part that drops repeated notes. If you rebuild a past request from `replayTurns`, use `outgoingView(turn.visible, omittedMediaOf(eventsUpToThatRequest))` where you called `omitMedia`.
- After upgrading, a live session that has pinned notes and not compacted since misses its prompt cache once.
