---
"@reinsjs/core": minor
---

Folded tool results that carry images, video or audio are no longer listed as `0 chars`. After a compaction (the model's own or the threshold fallback), a screenshot tool's result used to read `- seq 2 browser_screenshot({"page":1}) — 0 chars`, which looks like an empty result; it now reads `— 1 image (image/png)`, or `— 120 chars, 1 image (image/png)` when there is text too. Results without media are listed exactly as before, and summaries already in the log are not rewritten.

`FoldedToolResult` gains an optional `media` field (absent when there is none). New exports: `mediaOf`, `describeMedia`, `fmtChars` and the `FoldedMediaItem` type.
