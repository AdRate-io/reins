---
"@reinsjs/brain": minor
---

**Breaking:** when the projection chain has no threshold fallback (a custom `projection.strategies` without `budgetTruncate`), `perception()`, `compact()`'s compaction requests and its default rules no longer tell the model that the harness cuts the oldest turns mechanically. They only drop that claim; nothing new is said in its place. With the default chain every word the model sees is unchanged.

- `PerceptionReading.autoFoldAt` and `CompactRequestInfo.autoFoldAt` are now optional and only present when the chain has a fallback. A custom `render` that interpolates `${info.autoFoldAt}` straight into a template would print `undefined`; handle the missing case.
- `compactRules()` takes `autoTruncates` (default `true`); `false` drops the last rule line and the tail of the request line. New constant `COMPACT_REQUEST_RULE_NO_FALLBACK`.
- Custom `compact({ rules })`, `force.render` and `perception({ render })` are not rewritten; keep them consistent with your chain yourself.

Resuming a paused run is not affected: resume checks compare the model and the pending calls' tools, not the system prompt. Only paused states from releases before those checks compare the whole config and would see the shorter rules as drift.
