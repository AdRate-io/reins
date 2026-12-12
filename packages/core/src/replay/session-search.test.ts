/**
 * 会话关键词搜索的口径（2026-12-12，AdRate 建议 22）：查询校验、ASCII 折叠匹配、片段截取、LIKE 模式、单条命中、
 * 扫描驱动的停止与续扫，以及通用参考实现跑一致性套件。机制正确性，全部手写原始行。
 */
import { describe, expect, it } from "vitest"
import type { Event } from "../events/base.js"
import { InMemoryEventLog } from "../store/in-memory.js"
import type { EventLog } from "../store/types.js"
import {
  SEARCH_FIXTURE_P42,
  seedSessionSearchFixture,
  sessionSearchConformance,
} from "../testing/session-search.js"
import {
  queryMatchIndex,
  type SessionSearchCandidate,
  scanSessionSearch,
  searchHitOf,
  searchSessionEvents,
  searchSnippetOf,
  sessionSearchLikePattern,
  sessionSearchQueryProblem,
  textMatchesQuery,
} from "./session-search.js"
import { SEARCH_EVENT_TYPES, transcriptOf } from "./transcript.js"

const V2 = new Set(["core.user_message", "core.tool_result"])
function ev(seq: number, type: string, payload: unknown, extra: Record<string, unknown> = {}): Event {
  return {
    id: `e${seq}`,
    sessionId: "s1",
    seq,
    at: 1000 + seq,
    type,
    schemaVersion: V2.has(type) ? 2 : 1,
    actor: "user",
    trust: "principal",
    payload,
    ...extra,
  } as Event
}

describe("sessionSearchQueryProblem", () => {
  it("合规：1～200 个码点、无首尾空白、无控制字符与孤立代理", () => {
    expect(sessionSearchQueryProblem("P-42")).toBeUndefined()
    expect(sessionSearchQueryProblem("😀".repeat(200))).toBeUndefined() // 400 个码元、200 个码点
    expect(sessionSearchQueryProblem("a b")).toBeUndefined()
  })
  it("不合规各一句", () => {
    expect(sessionSearchQueryProblem(42)).toBe("`query` must be a string")
    expect(sessionSearchQueryProblem("")).toBe("`query` must not be empty")
    expect(sessionSearchQueryProblem(" x")).toBe("`query` must not start or end with whitespace")
    expect(sessionSearchQueryProblem("x\n")).toBe("`query` must not start or end with whitespace")
    expect(sessionSearchQueryProblem("a".repeat(201))).toBe("`query` must be at most 200 characters")
    expect(sessionSearchQueryProblem("a\tb")).toBe("`query` must not contain control characters")
    expect(sessionSearchQueryProblem("a\u007fb")).toBe("`query` must not contain control characters")
    expect(sessionSearchQueryProblem("a\ud800b")).toBe("`query` must not contain unpaired surrogates")
    expect(sessionSearchQueryProblem("a\udc00")).toBe("`query` must not contain unpaired surrogates")
  })
})

describe("匹配与片段", () => {
  it("只折叠 ASCII：A–Z 不分大小写，非 ASCII 逐码点比，中文照常", () => {
    expect(textMatchesQuery("Plan P-42 tonight", "p-42")).toBe(true)
    expect(textMatchesQuery("ÉCOLE", "école")).toBe(false)
    expect(textMatchesQuery("İstanbul", "i̇stanbul")).toBe(false)
    expect(textMatchesQuery("口令是芝麻开门", "芝麻")).toBe(true)
    expect(textMatchesQuery("abc", "")).toBe(false)
  })
  it("下标是原文的 UTF-16 下标（折叠不改长度，含会变长的 İ）", () => {
    const text = "İİ say Hello"
    expect(queryMatchIndex(text, "HELLO")).toBe(text.indexOf("Hello"))
    expect(queryMatchIndex("abc", "x")).toBe(-1)
  })
  it("片段：前后各 radius 个码点，越界一侧加 …，不切开代理对；没匹配取开头", () => {
    const text = `${"😀".repeat(10)}KEY${"中".repeat(10)}`
    expect(searchSnippetOf(text, "key", 3)).toBe("…😀😀😀KEY中中中…")
    expect(searchSnippetOf("short key here", "KEY")).toBe("short key here")
    expect(searchSnippetOf("abcdef", "zz", 2)).toBe("abcd…")
    expect(searchSnippetOf("ab", "zz", 2)).toBe("ab")
  })
})

describe("sessionSearchLikePattern", () => {
  it("先按 JSON 字符串转义，再转义 \\ % _，两端加 %", () => {
    expect(sessionSearchLikePattern("P-42")).toBe("%P-42%")
    expect(sessionSearchLikePattern('"hi"')).toBe('%\\\\"hi\\\\"%')
    expect(sessionSearchLikePattern("a\\b")).toBe("%a\\\\\\\\b%")
    expect(sessionSearchLikePattern("100%_x")).toBe("%100\\%\\_x%")
    expect(sessionSearchLikePattern("中文")).toBe("%中文%")
  })
  it("超集：正文含查询 ⇒ JSON 文本含转义后的查询（去掉 LIKE 转义后逐字对照）", () => {
    for (const [text, query] of [
      ['say "hi" \\ ok', '"hi" \\'],
      ["line1\nline2 tail", "line2"],
      ["😀 emoji", "😀"],
    ] as const) {
      const json = JSON.stringify(ev(1, "core.user_message", { content: [{ type: "text", text }] }))
      const needle = sessionSearchLikePattern(query)
        .slice(1, -1)
        .replace(/\\([\\%_])/g, "$1")
      expect(json.includes(needle)).toBe(true)
    }
  })
})

describe("searchHitOf", () => {
  it("只认三类记录：用户消息、回复、交接摘要；读不出的、其它类型不算", () => {
    const q = "needle"
    expect(
      searchHitOf(ev(1, "core.user_message", { content: [{ type: "text", text: "a needle" }] }), q),
    ).toBe(true)
    expect(searchHitOf(ev(2, "core.model_text", { text: "NEEDLE" }), q)).toBe(true)
    expect(searchHitOf(ev(3, "core.handoff", { toSessionId: "x", summary: "needle", reason: "r" }), q)).toBe(
      true,
    )
    // 交接的 toSessionId / reason 不搜
    expect(
      searchHitOf(ev(3, "core.handoff", { toSessionId: "needle", summary: "s", reason: "needle" }), q),
    ).toBe(false)
    expect(searchHitOf(ev(4, "core.user_message", { content: "needle" }), q)).toBe(false)
    expect(searchHitOf(ev(5, "core.tool_call", { toolCallId: "c", name: "needle", args: {} }), q)).toBe(false)
    expect(
      searchHitOf(
        ev(6, "core.system_note", { kind: "host", text: "needle" }, { provenance: { source: "handoff" } }),
        q,
      ),
    ).toBe(false)
    expect(searchHitOf({ type: "core.model_text" }, q)).toBe(false)
    expect(searchHitOf(null, q)).toBe(false)
  })
  it("SEARCH_EVENT_TYPES 与 searchHitOf 接受的行种类一致：每种类型的合规记录恰好出 message / reply / handoff_out", () => {
    const samples: Record<(typeof SEARCH_EVENT_TYPES)[number], Event> = {
      "core.user_message": ev(1, "core.user_message", { content: [{ type: "text", text: "needle" }] }),
      "core.model_text": ev(2, "core.model_text", { text: "needle" }),
      "core.handoff": ev(3, "core.handoff", { toSessionId: "x", summary: "needle", reason: "r" }),
    }
    for (const type of SEARCH_EVENT_TYPES) {
      const row = transcriptOf([samples[type]]).rows[0]
      expect(["message", "reply", "handoff_out"]).toContain(row?.kind)
      expect(searchHitOf(samples[type], "needle")).toBe(true)
    }
    expect(Object.keys(samples).sort()).toEqual([...SEARCH_EVENT_TYPES].sort())
  })
})

describe("scanSessionSearch：停止条件与 next 落点", () => {
  /** 预筛全放行的假后端：n 条候选，seq 为 hitSeqs 的是命中 */
  function fake(n: number, hitSeqs: Set<number>) {
    const rows: SessionSearchCandidate[] = Array.from({ length: n }, (_, i) => {
      const seq = n - i
      const text = hitSeqs.has(seq) ? "needle" : "hay"
      return { sessionId: "s1", seq, at: 1000 + seq, data: ev(seq, "core.model_text", { text }) }
    })
    const calls: number[] = []
    const fetch = ({ after, limit }: { after?: { seq: number }; limit: number }) => {
      calls.push(limit)
      const from = after === undefined ? 0 : rows.findIndex((r) => r.seq < after.seq)
      return from < 0 ? [] : rows.slice(from, from + limit)
    }
    return { fetch, calls }
  }

  it("凑满 maxHits 就停：next 落在那条命中上，不是这一批的末行", async () => {
    const { fetch } = fake(250, new Set([240, 230]))
    const r = await scanSessionSearch({ sessionIds: ["s1"], query: "needle", maxHits: 2 }, fetch)
    expect(r.hits.map((h) => h.seq)).toEqual([240, 230])
    expect(r.exhausted).toBe(false)
    expect(r.next).toBe(JSON.stringify([1230, "s1", 230]))
  })
  it("scanBudget 按扫过的候选计、每批不超过剩余额度；到底时 exhausted、不给 next", async () => {
    const { fetch, calls } = fake(250, new Set([1]))
    const r = await scanSessionSearch({ sessionIds: ["s1"], query: "needle", scanBudget: 150 }, fetch)
    expect(calls).toEqual([100, 50])
    expect(r).toEqual({ hits: [], next: JSON.stringify([1101, "s1", 101]), exhausted: false })
    const all = await scanSessionSearch(
      { sessionIds: ["s1"], query: "needle" },
      fake(250, new Set([1])).fetch,
    )
    expect(all).toEqual({ hits: [{ sessionId: "s1", seq: 1, at: 1001 }], exhausted: true })
  })
  it("在短批的最后一条上凑满：如实判为到底", async () => {
    const r = await scanSessionSearch(
      { sessionIds: ["s1"], query: "needle", maxHits: 1 },
      fake(5, new Set([1])).fetch,
    )
    expect(r).toEqual({ hits: [{ sessionId: "s1", seq: 1, at: 1001 }], exhausted: true })
  })
  it("超长会话 id：编码超过 1024 字符时不给 next，exhausted 照实为假", async () => {
    const id = "x".repeat(1100)
    const r = await scanSessionSearch({ sessionIds: [id], query: "needle", maxHits: 1 }, () => [
      { sessionId: id, seq: 2, at: 1, data: ev(2, "core.model_text", { text: "needle" }) },
      { sessionId: id, seq: 1, at: 1, data: ev(1, "core.model_text", { text: "needle" }) },
    ])
    expect(r).toEqual({ hits: [{ sessionId: id, seq: 2, at: 1 }], exhausted: false })
  })
  it("后端多给的行截到 limit", async () => {
    const rows = Array.from({ length: 300 }, (_, i) => ({
      sessionId: "s1",
      seq: 300 - i,
      at: 1,
      data: ev(300 - i, "core.model_text", { text: "needle" }),
    }))
    const r = await scanSessionSearch(
      { sessionIds: ["s1"], query: "needle", maxHits: 1000, scanBudget: 100 },
      () => rows,
    )
    expect(r.hits).toHaveLength(100)
  })
})

describe("searchSessionEvents（通用参考实现）", () => {
  sessionSearchConformance({ describe, it }, () => {
    const log = new InMemoryEventLog()
    return { log, search: (opts) => searchSessionEvents(log, opts) }
  })

  it("会话 id 按码点序而非 UTF-16 码元序：U+1F600 排在 U+FF5E 之后（逆序扫描时在前）", async () => {
    const log = new InMemoryEventLog()
    const ids = await seedSessionSearchFixture(log)
    const r = await searchSessionEvents(log, { sessionIds: ids, query: "wide" })
    expect(r.hits.map((h) => h.sessionId)).toEqual(SEARCH_FIXTURE_P42.slice(0, 2).map((s) => s.split("#")[0]))
  })

  it("读到一半被中止：抛 signal.reason", async () => {
    const c = new AbortController()
    const reason = new Error("stop")
    const log: EventLog = Object.assign(new InMemoryEventLog(), {
      async *read() {
        for (let i = 1; i <= 1000; i++) {
          if (i === 600) c.abort(reason)
          yield ev(i, "core.model_text", { text: "needle" })
        }
      },
    })
    await expect(
      searchSessionEvents(log, { sessionIds: ["s1"], query: "needle", signal: c.signal }),
    ).rejects.toBe(reason)
  })
})
