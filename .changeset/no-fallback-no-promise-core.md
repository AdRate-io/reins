---
"@reinsjs/core": minor
---

**Breaking (types only):** brain modules can now tell whether the projection chain really cuts old turns.

- `ProjectionStrategy.enforcesTarget?: boolean` — a strategy that trims the view back under `contextLimit − reserveTokens` declares it. `budgetTruncate()` sets `true`. If you wrap `budgetTruncate` in a strategy of your own, copy `enforcesTarget: true` onto the wrapper, or brain modules stop telling the model that old turns are cut automatically. Strategies are recognised by this flag only, never by name.
- `chainEnforcesTarget(strategies?)` — whether any strategy in a chain declares it (`true` for the default chain, and when `strategies` is omitted).
- `ProjectionStats.autoTruncates`, `TurnContext.budget.autoTruncates` and `SocketSetup.autoTruncates` (all required) carry that answer each turn and for the whole run. `targetTokens` is still given when nothing enforces it.

Code that builds a `TurnContext` or `SocketSetup` by hand (test fixtures, custom loops) must add `autoTruncates`; the compiler will point at each place. Nothing changes for hosts on the default projection chain.
