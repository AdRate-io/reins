---
"@reinsjs/adapter-tanstack-ai": patch
---

Passes `projection.strategies` to socket setup and `autoTruncates` to each turn, so brain modules only promise automatic cutting when your chain has a fallback (see the `@reinsjs/core` and `@reinsjs/brain` notes).
