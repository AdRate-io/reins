---
"@reinsjs/brain": patch
---

pins: a resident snapshot that returns nothing is no longer re-taken on every turn. When a session had never had a copy of a snapshot, every turn counted as "due", so a `snapshot` returning `undefined` (an empty memory index, a failed read caught inside it) was called once per model turn, and the first data to appear mid-segment — say the first memory file the model wrote — was injected as the snapshot, contradicting "not refreshed within a segment". Now an empty result is retried at the next segment start, and, while the session has never had a copy, at the first turn of the next run (this still covers installing a snapshot into an existing session). Snapshots that return text behave exactly as before.
