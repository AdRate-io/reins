---
"@reinsjs/brain": minor
---

**Breaking:** `budget()` no longer has a `contextTokens` limit. It could only pause a run, never compact, and resuming did not clear it. To cap how large a request gets, set the model's `contextWindow` lower instead: compaction requests (75% / 80%), auto-folding and `perception()` all follow it. Passing `contextTokens` — or any key other than `totalTokens`, `turns`, `toolCalls`, `wallMs` — to `budget({ limits })` or `perception({ limits })` now throws at construction, and `perception()` now rejects a non-positive limit as `budget()` does. `perception()` never reports `contextTokens` as the tightest limit. A batch finished on resume is checked against all limits (they are all per-run now). `budgetUsedOf()` no longer returns `contextTokens`, and `BudgetDimension` is down to the four per-run limits.
