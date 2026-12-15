---
"@reinsjs/agent": minor
---

**Breaking (types only):** re-exports the new `autoTruncates` fields on `TurnContext.budget` and `SocketSetup`, plus `ProjectionStrategy.enforcesTarget` and `chainEnforcesTarget`. Hand-built `TurnContext` / `SocketSetup` objects must add `autoTruncates`. See the `@reinsjs/core` and `@reinsjs/brain` notes.
