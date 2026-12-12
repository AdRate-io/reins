# @reinsjs/store-sqlite

SQLite-backed `EventLog`, `BlobStore` and `MemoryStore` for [reins](../../README.md). One SQL layer, driver supplied by the runtime: Node 22.13+ ships `node:sqlite`, Bun ships `bun:sqlite`. The main entry has no `node:*` import and only needs an object with `exec(sql)` and `prepare(sql)`.

```bash
pnpm add @reinsjs/store-sqlite
```

```ts
// Node
import { sqliteStores } from "@reinsjs/store-sqlite"
import { openSqlite } from "@reinsjs/store-sqlite/node"

const store = sqliteStores(openSqlite("./agent.db"))   // WAL on by default; ":memory:" for tests

// Bun
import { Database } from "bun:sqlite"
const store = sqliteStores(new Database("./agent.db"))
```

`sqliteStores(db, { memoryTable })` creates the tables if missing and returns `{ log, blobs, memory }`, ready for `createAgent({ store })`.

## Layout

| table | keyed by | notes |
| --- | --- | --- |
| `reins_events` | `session_id, seq` | append-only; `seq` must be contiguous per session (the store enforces it and throws `seq_conflict`) |
| `reins_blobs` | `id` | spilled tool results and other large payloads; `session_id` is a plain column recording the session that wrote it (ids are globally unique, and who may read a blob is decided by the timeline, not by this column) |
| `reins_memory` (configurable) | `path` | the model's memory files; `memoryTable` lets each role or tenant have its own table |

Table names are validated against `^[A-Za-z_][A-Za-z0-9_]{0,62}$` before any SQL is assembled — identifiers cannot be bound as parameters, so this whitelist is the injection guard. Only the memory table is renamable, on purpose: events are isolated by `session_id`, and who may read a blob is decided by the timeline that references it.

`fork(from, atSeq, to)` copies a session prefix verbatim (ids and `seq` preserved) into an empty session in one statement.

`memory.writeIf` (the conditional write `@reinsjs/brain`'s `memory()` uses so two sessions editing one file get a conflict instead of a silent overwrite) is one statement per call with `RETURNING`, which needs **SQLite 3.35 or later**. `node:sqlite` bundles a newer SQLite; `bun:sqlite` may use the system library on macOS. Its statements are prepared on first use, so on an older SQLite only `writeIf` throws — everything else keeps working, and memory edits then fail with that error instead of overwriting.

## Keyword search across sessions

`sqliteSearchSessionEvents(db, { sessionIds, query, after?, maxHits?, scanBudget?, signal? })` is the SQLite reference implementation behind `@reinsjs/brain`'s `session_search`: you pass the sessions the asking user owns (up to 5,000, sent as one JSON parameter), it returns hit positions newest first. SQL pre-filters with `LIKE … ESCAPE '\'` on the event text and every candidate is confirmed by `searchHitOf` from `@reinsjs/core`; results are the same as `searchSessionEvents` on the same data, including forked sessions.

<!-- recipe: packages/store-sqlite/src/search.recipe.test.ts -->
```ts
import type { SessionSearchPage } from "@reinsjs/brain"
import { type SqliteDatabase, sqliteSearchSessionEvents } from "@reinsjs/store-sqlite"

/** Plug into sessions({ source: { list, canRead, search } }) after you pick the owner's session ids. */
async function searchOwnSessions(
  db: SqliteDatabase,
  sessionIds: string[],
  q: { query: string; cursor?: string; limit: number; signal?: AbortSignal },
): Promise<SessionSearchPage> {
  const page = await sqliteSearchSessionEvents(db, {
    sessionIds,
    query: q.query,
    maxHits: q.limit,
    ...(q.cursor !== undefined ? { after: q.cursor } : {}),
    ...(q.signal !== undefined ? { signal: q.signal } : {}),
  })
  return {
    hits: page.hits,
    ...(page.next !== undefined ? { cursor: page.next } : {}),
    incomplete: !page.exhausted,
  }
}
```

SQLite's `LIKE` ignores ASCII case only, which is exactly the matching rule. If you turned on `PRAGMA case_sensitive_like`, the pre-filter becomes case-sensitive and `p-42` no longer finds `P-42`; loading SQLite's ICU extension replaces `LIKE` with a locale-aware one, which can miss hits the same way. Each batch scans the listed sessions' events (no index helps a `%…%` pattern); that is fine at the sizes SQLite usually holds.

## Verified

Passes the conformance suites in `@reinsjs/core/testing`, including the optional `MemoryStore.writeIf` group and the session search suite. The published `dist` keeps the `node:sqlite` protocol prefix (tsup's default would strip it to a bare `sqlite`, which only fails at runtime — `pnpm check:dist` guards this).

Cloudflare Workers are not a target of this package; Durable Objects SQLite would be a separate store.

## Documentation

`docs/系统全景图_模块盘点/store.md` and `docs/archive/implementation-plans/2026-09-08-技术方案v1.0.md` §5 — in Chinese, at the repository root.

MIT © 2026 NewRate Limited.
