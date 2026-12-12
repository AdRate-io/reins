---
"@reinsjs/store-sqlite": minor
---

`SqliteMemoryStore` implements `writeIf`, the conditional write `@reinsjs/brain`'s memory tool uses to detect concurrent edits: one statement per call, judged by its `RETURNING` rows. `RETURNING` needs SQLite 3.35 or later; the statements are prepared on first use, so on an older SQLite only `writeIf` throws and everything else keeps working.
