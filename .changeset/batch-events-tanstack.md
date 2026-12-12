---
"@reinsjs/adapter-tanstack-ai": patch
---

`ctx.batch.events` is filled with the same meaning as in the default loop for tool results and socket traces (whether bookkeeping events such as `budget_usage`, `run_resumed` or `approval_decision` appear in it is not guaranteed on either path): it starts at the `afterModel` boundary (for a resumed batch, at `beforeTools`), and it closes once `onTurnEnd` has been asked, so events written while streaming, the usage record, notes injected in `beforeModel` and the end-of-turn records are not in it. `pins()` and `handoff()` therefore see a pin written earlier in the same batch on this path too.
