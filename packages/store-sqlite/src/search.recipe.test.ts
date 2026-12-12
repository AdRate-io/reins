/**
 * 会话关键词搜索配方（store-sqlite README "Keyword search across sessions"）的可执行版本：README 里的代码就是下面的
 * `searchOwnSessions`，这里用 node:sqlite 内存库只测参考实现接成 brain `source.search` 的形状（2026-12-12，AdRate 建议 22）。
 */
import { DatabaseSync } from "node:sqlite"
import type { SessionSearchPage } from "@reinsjs/brain"
import { seedSessionSearchFixture } from "@reinsjs/core/testing"
import { describe, expect, it } from "vitest"
import { type SqliteDatabase, sqliteSearchSessionEvents, sqliteStores } from "./index.js"

// ---- 配方本体（与 README 逐字一致，改一处要同步另一处）----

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

// ---- 配方本体结束 ----

describe("README 配方：SQLite 上的会话关键词搜索", () => {
  it("一页一页续搜：cursor 接得上、最后一页 incomplete 为假", async () => {
    const db = new DatabaseSync(":memory:")
    const { log } = sqliteStores(db)
    const ids = await seedSessionSearchFixture(log)
    const first = await searchOwnSessions(db, ids, { query: "P-42", limit: 4 })
    expect(first.hits).toHaveLength(4)
    expect(first.incomplete).toBe(true)
    expect(typeof first.cursor).toBe("string")
    const rest = await searchOwnSessions(db, ids, {
      query: "P-42",
      limit: 50,
      ...(first.cursor !== undefined ? { cursor: first.cursor } : {}),
    })
    expect(rest.hits).toHaveLength(7)
    expect(rest).not.toHaveProperty("cursor")
    expect(rest.incomplete).toBe(false)
  })
})
