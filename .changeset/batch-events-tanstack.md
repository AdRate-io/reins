---
"@reinsjs/adapter-tanstack-ai": patch
---

`ctx.batch.events` is filled with the same meaning as in the default loop: it starts at the `afterModel` boundary (for a resumed batch, at `beforeTools`), so events written while streaming, the usage record and notes injected in `beforeModel` are not in it. `pins()` and `handoff()` therefore see a pin written earlier in the same batch on this path too.
