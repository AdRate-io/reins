---
"@reinsjs/store-pg": minor
---

`pgSearchSessionEvents(client, opts)`: the Postgres version of `searchSessionEvents` from `@reinsjs/core`, one statement per batch of 100 candidates (`ILIKE` pre-filter on the event text, every candidate confirmed by `searchHitOf`). Session ids are ordered and the pre-filter runs with `COLLATE "C"`, so order and matching are the same as SQLite and the in-memory version under any database locale. Suggested partial indexes are exported as `PG_SEARCH_TRGM_INDEX_SQL` (needs `pg_trgm`) and `PG_SEARCH_ORDER_INDEX_SQL`.
