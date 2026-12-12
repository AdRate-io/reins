---
"@reinsjs/core": minor
---

`UserMessagePayload` gains an optional `meta?: Record<string, unknown>` — a read-side record from whoever wrote the message, like `ToolCallPayload.meta`. It never reaches the model: both lowerings, `transcriptOf` and handoff read only `content`, and HTTP input is rebuilt by the server so clients cannot set it. `asTool` uses it to record which parent call delegated a task. No schema version bump.
