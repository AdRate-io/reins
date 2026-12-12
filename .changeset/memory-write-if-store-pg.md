---
"@reinsjs/store-pg": minor
---

`PgMemoryStore` implements `writeIf`, the conditional write `@reinsjs/brain`'s memory tool uses to detect concurrent edits: one statement per call (`INSERT … ON CONFLICT DO NOTHING`, `UPDATE` or `DELETE` matching the expected content, each `RETURNING path`), no transaction, so a connection pool stays correct. Of two concurrent calls with the same expected content, exactly one succeeds.
