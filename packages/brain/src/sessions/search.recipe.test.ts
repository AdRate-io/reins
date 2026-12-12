/**
 * session_search 配方（brain README "Searching past sessions"）的可执行版本：README 里的代码就是下面的 `withSearch`。
 * 用真循环证明：宿主只决定搜哪些会话（与 list 同一归属），命中位置交给库定点读正文；别人的会话搜不到；
 * 游标续搜无重无漏；命中后 session_recall 取回原文。
 */
import {
  type Event,
  type EventLog,
  InMemoryEventLog,
  type RunResult,
  runLoop,
  searchSessionEvents,
  type ToolResultEvent,
} from "@reinsjs/core"
import { callTool, ScriptedLowering, say } from "@reinsjs/core/testing"
import { describe, expect, it } from "vitest"
import { type SessionSource, sessions } from "./sessions.js"

// ---- 配方本体（与 README 逐字一致，改一处要同步另一处）----

interface OwnerDb {
  /** Who the session belongs to (the teammate), or undefined if unknown */
  ownerOf(sessionId: string): Promise<string | undefined>
  /** Every session id of that owner (at most 5,000 per search; split larger sets yourself) */
  sessionIdsOf(owner: string): Promise<string[]>
}

/**
 * Add keyword search to a SessionSource. You decide which sessions to search (the same
 * ownership as `list`, decided from the asking session); reins finds the hits, reads the
 * text itself and checks `canRead` again before showing anything.
 */
function withSearch(base: SessionSource, db: OwnerDb, log: EventLog): SessionSource {
  return {
    ...base,
    async search({ sessionId, query, cursor, limit, signal }) {
      const owner = await db.ownerOf(sessionId)
      if (owner === undefined) return { hits: [] }
      const page = await searchSessionEvents(log, {
        sessionIds: await db.sessionIdsOf(owner),
        query,
        maxHits: limit,
        ...(cursor !== undefined ? { after: cursor } : {}),
        ...(signal !== undefined ? { signal } : {}),
      })
      return {
        hits: page.hits,
        ...(page.next !== undefined ? { cursor: page.next } : {}),
        incomplete: !page.exhausted,
      }
    },
  }
}

// ---- 配方本体结束 ----

const MODEL = { provider: "scripted", id: "scripted" }
const T0 = Date.UTC(2026, 11, 1)

function owners(map: Record<string, string>): OwnerDb {
  return {
    ownerOf: async (id) => map[id],
    sessionIdsOf: async (owner) => Object.keys(map).filter((id) => map[id] === owner),
  }
}

const userMessage = (sessionId: string, seq: number, text: string): Event =>
  ({
    id: `${sessionId}-${seq}`,
    sessionId,
    seq,
    at: T0 + seq * 1000 + sessionId.length,
    type: "core.user_message",
    schemaVersion: 2,
    actor: "user",
    trust: "principal",
    payload: { content: [{ type: "text", text }] },
  }) as Event

async function drain(gen: AsyncGenerator<Event, RunResult>): Promise<RunResult> {
  while (true) {
    const step = await gen.next()
    if (step.done) return step.value
  }
}

describe("README 配方：按会话主人搜关键词", () => {
  it("只搜主人的会话；命中后 recall 取回原文；游标续搜无重无漏", async () => {
    const log = new InMemoryEventLog()
    for (const [id, texts] of Object.entries({
      "alice-1": ["the passphrase is open sesame", "nothing"],
      "alice-2": ["remind me of the passphrase later"],
      "bob-1": ["bob's passphrase is hunter2"],
    }))
      await log.append(texts.map((t, i) => userMessage(id, i + 1, t)))
    const db = owners({ "alice-now": "alice", "alice-1": "alice", "alice-2": "alice", "bob-1": "bob" })
    const base: SessionSource = {
      list: () => ({ sessions: [] }),
      canRead: async ({ sessionId, target }) => (await db.ownerOf(sessionId)) === (await db.ownerOf(target)),
    }
    const lowering = new ScriptedLowering([
      {
        drafts: [
          callTool("t1", "session_search", { query: "PASSPHRASE" }),
          callTool("t2", "session_recall", { sessionId: "alice-1", seq: 1 }),
        ],
      },
      { drafts: [say("found it")] },
    ])
    await drain(
      runLoop({
        sessionId: "alice-now",
        log,
        lowering,
        model: MODEL,
        sockets: [sessions({ source: withSearch(base, db, log), searchHitsShown: 2, warn: () => {} })],
        input: "what was my passphrase?",
      }),
    )
    const results: Record<string, string> = {}
    for await (const e of log.read("alice-now")) {
      if (e.type !== "core.tool_result") continue
      const r = e as ToolResultEvent
      results[r.payload.toolCallId] = r.payload.content.map((p) => (p.type === "text" ? p.text : "")).join("")
    }
    // 每页 2 处：最新的是本会话自己的提问，其次 alice-2；带续搜游标
    expect(results.t1).toContain('Session {"id":"alice-now","current":true,"hits":1}')
    expect(results.t1).toContain("Hits in the current session include this conversation itself.")
    expect(results.t1).toContain('Session {"id":"alice-2","hits":1}')
    expect(results.t1).toContain('user: "remind me of the passphrase later"')
    expect(results.t1).toContain('More: session_search({ "query": "PASSPHRASE", "cursor": ')
    expect(results.t1).not.toContain("bob")
    expect(results.t2).toContain("the passphrase is open sesame")

    // 续搜：拿游标再搜，直到到底；拼起来恰好是 alice 的三处（含本会话），bob 的不在
    const source = withSearch(base, db, log)
    const seen: string[] = []
    let cursor: string | undefined
    for (let i = 0; i < 10; i++) {
      const page = await source.search?.({
        sessionId: "alice-now",
        query: "passphrase",
        limit: 1,
        ...(cursor !== undefined ? { cursor } : {}),
      })
      for (const h of page?.hits ?? []) seen.push(`${h.sessionId}#${h.seq}`)
      cursor = page?.cursor
      if (cursor === undefined) break
    }
    expect(seen).toEqual(["alice-now#2", "alice-2#1", "alice-1#1"])
  })
})
