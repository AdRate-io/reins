/**
 * 会话关键词搜索配方（store-pg README "Keyword search across sessions"）的可执行版本：README 里的代码就是下面的
 * `searchOwnSessions`，这里用 PGlite 只测参考实现接成 brain `source.search` 的形状（2026-12-12，AdRate 建议 22）。
 */
import { PGlite } from "@electric-sql/pglite"
import type { SessionSearchPage } from "@reinsjs/brain"
import { seedSessionSearchFixture } from "@reinsjs/core/testing"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { type PgClient, pgSearchSessionEvents, pgStores } from "./index.js"

// ---- 配方本体（与 README 逐字一致，改一处要同步另一处）----

/** Plug into sessions({ source: { list, canRead, search } }) after you pick the owner's session ids. */
async function searchOwnSessions(
  client: PgClient,
  sessionIds: string[],
  q: { query: string; cursor?: string; limit: number; signal?: AbortSignal },
): Promise<SessionSearchPage> {
  const page = await pgSearchSessionEvents(client, {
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

const pglite = new PGlite()
// PGlite 的 WASM 冷启动在这台机器上约 6 秒：在这里等就绪并单给宽限，免得算进第一条用例的 5 秒上限
beforeAll(() => pglite.waitReady, 60_000)
afterAll(() => pglite.close())

describe("README 配方：Postgres 上的会话关键词搜索", () => {
  it("一页一页续搜：cursor 接得上、最后一页 incomplete 为假", async () => {
    const { log } = await pgStores(pglite)
    await pglite.query("TRUNCATE reins_events, reins_blobs, reins_memory, reins_runs")
    const ids = await seedSessionSearchFixture(log)
    const first = await searchOwnSessions(pglite, ids, { query: "P-42", limit: 4 })
    expect(first.hits).toHaveLength(4)
    expect(first.incomplete).toBe(true)
    expect(typeof first.cursor).toBe("string")
    const rest = await searchOwnSessions(pglite, ids, {
      query: "P-42",
      limit: 50,
      ...(first.cursor !== undefined ? { cursor: first.cursor } : {}),
    })
    expect(rest.hits).toHaveLength(7)
    expect(rest).not.toHaveProperty("cursor")
    expect(rest.incomplete).toBe(false)
  })
})
