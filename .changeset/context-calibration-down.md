---
"@reinsjs/core": minor
"@reinsjs/brain": minor
"@reinsjs/adapter-tanstack-ai": minor
---

Context size is now corrected downwards too, when the provider reports less than the estimate.

Some relays drop past thinking from the request, so the estimate kept drifting up and the model was asked to compact far too early. The difference between reported and estimated usage was only applied when positive; it now applies in both directions, with two safeguards on the way down:

- at most the thinking in the current view is subtracted — text and tool results were really sent;
- the last usage must be trustworthy: same model, at least half of the non-thinking estimate, and no request rejected for its content since. A provider that reports no usage (recorded as 0) changes nothing.

Upward correction is unchanged. The calibrated value is computed once per turn and is available as `ctx.budget.contextTokens`; perception, compaction requests and threshold truncation all read it. `core.budget_usage` gains optional `thinkingEstimate` and `model`.

**Breaking**

- `estimateBudgetOf` is removed. Compare `ProjectionStats.contextTokens` with `targetTokens` instead.
- `TurnContext.budget.contextTokens` is required: add it if you build a `TurnContext` yourself.
- `contextOverheadOf(timeline, model)` can return a negative number when `model` is passed; apply it with `calibrateTokens`. Without `model` it behaves as before.
- `budget.overheadTokens` in `project()` accepts negative numbers.
