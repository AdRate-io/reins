---
"@reinsjs/brain": minor
---

`compact()`'s request to compact at 75% / 80% of the context window is now a `system_note` of kind `request` (it was `budget`); the model sees `<system_note kind="request">`. `isCompactRequest` still recognises requests by `meta.compactRequest`, so requests in older logs keep counting.
