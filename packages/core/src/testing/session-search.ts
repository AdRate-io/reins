/**
 * 会话关键词搜索的一致性套件（2026-12-12，AdRate 建议 22）。存储包的搜索参考实现（store-pg `pgSearchSessionEvents`、
 * store-sqlite `sqliteSearchSessionEvents`）与第三方实现跑同一套：同一组夹具写进后端自己的日志，
 * 结果须与 core 通用参考实现 `searchSessionEvents` 在**同一个日志**上的结果逐条一致，另有几条写死的期望值兜住参考实现本身。
 *
 * 夹具覆盖：同 at 不同会话、大小写 / 标点不同的会话 id、码点序与 UTF-16 码元序不一致的 id、fork 出的会话、
 * 不在搜索范围的类型（工具调用 / 结果、交接开场说明）、预筛假阳性（键名、图片 base64、读不出的行）、
 * 查询里的 `"` `\` `%` `_`、非 ASCII 不折叠（含 ICU 按上下文转小写的希腊字母 Σ）、中文。
 */
import type { Event } from "../events/base.js"
import {
  type SessionSearchOptions,
  type SessionSearchResult,
  searchSessionEvents,
} from "../replay/session-search.js"
import type { EventLog } from "../store/types.js"
import { assert, assertEqual, assertThrowsCode, type TestHarness } from "./harness.js"

export interface SessionSearchBackend {
  /** 空日志（或带唯一前缀的隔离命名空间）；夹具经它的 append / fork 写入 */
  log: EventLog
  /** 被测的搜索实现 */
  search(opts: SessionSearchOptions): Promise<SessionSearchResult>
}

const T = 1_800_000_000_000
const V2 = new Set(["core.user_message", "core.tool_result"])

function ev(
  sessionId: string,
  seq: number,
  at: number,
  type: string,
  payload: unknown,
  extra: Record<string, unknown> = {},
): Event {
  return {
    id: `${sessionId}#${seq}`,
    sessionId,
    seq,
    at,
    type,
    schemaVersion: V2.has(type) ? 2 : 1,
    actor: "user",
    trust: "principal",
    payload,
    ...extra,
  } as Event
}
const user = (text: string) => ({ content: [{ type: "text", text }] })
const MODEL = { actor: "model", trust: "model" }

/** 码点序与 UTF-16 码元序相反的一对：U+FF5E 在码点序里小于 U+1F600，码元序里 0xFF5E 大于 0xD83D */
export const SEARCH_FIXTURE_WIDE_IDS = ["s-～", "s-\u{1f600}"] as const

/** 写入夹具：七个会话 + 一个 fork，返回全部会话 id */
export async function seedSessionSearchFixture(log: EventLog): Promise<string[]> {
  await log.append([
    ev("s-A", 1, T + 1, "core.user_message", user("Deploy plan P-42 tonight")),
    ev("s-A", 2, T + 2, "core.model_text", { text: "OK, plan p-42 is queued" }, MODEL),
    ev("s-A", 3, T + 3, "core.tool_call", { toolCallId: "c1", name: "lookup", args: { q: "P-42" } }, MODEL),
    ev(
      "s-A",
      4,
      T + 4,
      "core.tool_result",
      {
        toolCallId: "c1",
        name: "lookup",
        content: [{ type: "text", text: "P-42 status: ok" }],
        isError: false,
      },
      { actor: "tool", trust: "untrusted" },
    ),
    ev("s-A", 5, T + 5, "core.model_text", { text: 'She said "hi" \\ then left; 100% done_now' }, MODEL),
  ])
  await log.append([
    ev("s-a", 1, T + 1, "core.user_message", user("p-42 again")),
    ev("s-a", 2, T + 2, "core.user_message", {
      content: [
        { type: "image", mime: "image/png", data: "UDQyUDQy" },
        { type: "text", text: "see image" },
      ],
    }),
    ev(
      "s-a",
      3,
      T + 3,
      "core.handoff",
      { toSessionId: "s-B", summary: "Handing over P-42 rollout", reason: "context full" },
      MODEL,
    ),
  ])
  await log.append([
    ev(
      "s-B",
      1,
      T + 3,
      "core.system_note",
      { kind: "host", text: "Handing over P-42 rollout" },
      { actor: "system", trust: "system", provenance: { source: "handoff" } },
    ),
    ev("s-B", 2, T + 6, "core.user_message", user("口令是 芝麻开门")),
    // 读不出：content 不是数组（JSON 文本里有查询词，预筛会进来）
    ev("s-B", 3, T + 7, "core.user_message", { content: "P-42 broken" }),
    ev("s-B", 4, T + 7, "core.model_text", { text: "ÉCOLE p-42" }, MODEL),
  ])
  await log.append([ev("s_b", 1, T + 8, "core.user_message", user("p-42 x"))])
  await log.append([ev("s.b", 1, T + 8, "core.user_message", user("p-42 x"))])
  for (const id of SEARCH_FIXTURE_WIDE_IDS)
    await log.append([ev(id, 1, T + 9, "core.user_message", user("p-42 wide"))])
  await log.fork("s-A", 2, "s-A-fork")
  return ["s-A", "s-a", "s-B", "s_b", "s.b", ...SEARCH_FIXTURE_WIDE_IDS, "s-A-fork"]
}

const pos = (r: SessionSearchResult) => r.hits.map((h) => `${h.sessionId}#${h.seq}`)

/** "p-42" 全量扫描的期望顺序：(at DESC, sessionId 码点序 DESC, seq DESC) */
export const SEARCH_FIXTURE_P42 = [
  "s-\u{1f600}#1",
  "s-～#1",
  "s_b#1",
  "s.b#1",
  "s-B#4",
  "s-a#3",
  "s-A-fork#2",
  "s-A#2",
  "s-a#1",
  "s-A-fork#1",
  "s-A#1",
]

export function sessionSearchConformance(
  t: TestHarness,
  factory: () => SessionSearchBackend | Promise<SessionSearchBackend>,
): void {
  /** 后端结果与同一日志上的通用参考实现逐条一致 */
  const same = async (b: SessionSearchBackend, opts: SessionSearchOptions, message: string) => {
    const got = await b.search(opts)
    const want = await searchSessionEvents(b.log, opts)
    assertEqual(got, want, message)
    return got
  }

  t.describe("session keyword search conformance", () => {
    t.it(
      "full scan: all three record kinds match, in total order (same at ordered by session id code point, forked session, ids differing only in punctuation or case)",
      async () => {
        const b = await factory()
        const ids = await seedSessionSearchFixture(b.log)
        const r = await same(b, { sessionIds: ids, query: "p-42", maxHits: 100 }, "p-42 full scan")
        assertEqual(pos(r), SEARCH_FIXTURE_P42, "p-42 full scan order")
        assertEqual(r.exhausted, true, "full scan is exhausted")
        assert(r.next === undefined, "no next once exhausted")
        assertEqual(r.hits[0]?.at, T + 9, "hits carry at")
      },
    )

    t.it(
      "prefilter false positives are rejected one by one: key names, image base64, unreadable rows, out-of-scope types",
      async () => {
        const b = await factory()
        const ids = await seedSessionSearchFixture(b.log)
        for (const query of ["toSessionId", "UDQyUDQy", "broken", "lookup", "status: ok", "schemaVersion"]) {
          const r = await same(b, { sessionIds: ids, query }, `false positive ${query}`)
          assertEqual(pos(r), [], `false positive ${query} does not match`)
          assertEqual(r.exhausted, true, `false positive ${query} is exhausted`)
        }
      },
    )

    t.it('query containing " \\ % _, non-ASCII not folded, Chinese, ASCII case folding', async () => {
      const b = await factory()
      const ids = await seedSessionSearchFixture(b.log)
      const cases: [string, string[]][] = [
        ['"hi" \\', ["s-A#5"]],
        ["100% done", ["s-A#5"]],
        ["100x", []],
        ["e_n", ["s-A#5"]],
        ["e%n", []],
        ["école", []],
        ["ÉCOLE", ["s-B#4"]],
        ["芝麻开门", ["s-B#2"]],
        ["HANDING OVER", ["s-a#3"]],
      ]
      for (const [query, want] of cases) {
        const r = await same(b, { sessionIds: ids, query }, `query ${query}`)
        assertEqual(pos(r), want, `query ${query}`)
      }
    })

    t.it(
      'forked session: bodies containing " \\ and non-ASCII are still found (even if the store rewrote the JSON text while copying)',
      async () => {
        const b = await factory()
        await b.log.append([
          ev("q", 1, T, "core.user_message", user('say "x\\y" 中文 ok')),
          ev("q", 2, T + 1, "core.model_text", { text: "tab\there 😀" }, MODEL),
        ])
        await b.log.fork("q", 2, "q-fork")
        for (const [query, want] of [
          ['"x\\y" 中文', ["q-fork#1", "q#1"]],
          ["😀", ["q-fork#2", "q#2"]],
        ] as const) {
          const r = await same(b, { sessionIds: ["q", "q-fork"], query }, `fork ${query}`)
          assertEqual(pos(r), [...want], `fork ${query}`)
        }
      },
    )

    t.it(
      "non-ASCII compared by code point without locale folding: final and medial Σ both match (ILIKE on ICU databases lowercases by context and misses them)",
      async () => {
        const b = await factory()
        await b.log.append([
          ev("g", 1, T, "core.user_message", user("ΟΔΟΣ")),
          ev("g", 2, T + 1, "core.model_text", { text: "ΑΣΤΡΟ" }, MODEL),
          ev("g", 3, T + 2, "core.model_text", { text: "οδος αστρο" }, MODEL),
        ])
        for (const [query, want] of [
          ["Σ", ["g#2", "g#1"]],
          ["ΑΣ", ["g#2"]],
          ["ας", []],
        ] as const) {
          const r = await same(b, { sessionIds: ["g"], query }, `Greek ${query}`)
          assertEqual(pos(r), [...want], `Greek ${query}`)
        }
      },
    )

    t.it(
      "searches only the given sessions; duplicate ids count once; an empty set is exhausted immediately",
      async () => {
        const b = await factory()
        await seedSessionSearchFixture(b.log)
        const r = await same(b, { sessionIds: ["s-a", "s-a", "nope"], query: "P-42" }, "subset")
        assertEqual(pos(r), ["s-a#3", "s-a#1"], "subset")
        assertEqual(
          await b.search({ sessionIds: [], query: "p-42" }),
          { hits: [], exhausted: true },
          "empty set",
        )
      },
    )

    t.it(
      "maxHits stops on hits, scanBudget counts scanned candidates; paging covers everything with no duplicates or gaps",
      async () => {
        const b = await factory()
        const ids = await seedSessionSearchFixture(b.log)
        const first = await same(b, { sessionIds: ids, query: "p-42", maxHits: 3 }, "maxHits 3")
        assertEqual(pos(first), SEARCH_FIXTURE_P42.slice(0, 3), "first 3")
        assertEqual(first.exhausted, false, "not exhausted")
        assert(typeof first.next === "string", "gives next")
        for (const [maxHits, scanBudget] of [
          [1, 2000],
          [2, 1],
          [100, 2],
          [4, 3],
        ] as const) {
          const seen: string[] = []
          let after: string | undefined
          for (let page = 0; page < 50; page++) {
            const r = await same(
              b,
              {
                sessionIds: ids,
                query: "p-42",
                maxHits,
                scanBudget,
                ...(after !== undefined ? { after } : {}),
              },
              `paging maxHits ${maxHits} scanBudget ${scanBudget} page ${page + 1}`,
            )
            seen.push(...pos(r))
            if (r.exhausted) break
            assert(r.next !== undefined, "gives next until exhausted")
            after = r.next
          }
          assertEqual(
            seen,
            SEARCH_FIXTURE_P42,
            `paging maxHits ${maxHits} scanBudget ${scanBudget} concatenated`,
          )
        }
      },
    )

    t.it(
      "invalid arguments throw invalid_argument: after, session id, session count limit, query",
      async () => {
        const b = await factory()
        const ids = await seedSessionSearchFixture(b.log)
        const bad: [string, SessionSearchOptions][] = [
          ["after is not a position", { sessionIds: ids, query: "x", after: "garbage" }],
          [
            "after seq out of range",
            { sessionIds: ids, query: "x", after: JSON.stringify([T, "s-A", 2 ** 31]) },
          ],
          [
            "after at is not a safe integer",
            { sessionIds: ids, query: "x", after: JSON.stringify([1.5, "s-A", 1]) },
          ],
          ["empty session id", { sessionIds: [""], query: "x" }],
          ["too many sessions", { sessionIds: Array.from({ length: 5001 }, (_, i) => `s${i}`), query: "x" }],
          ["query with leading or trailing whitespace", { sessionIds: ids, query: " x" }],
          ["maxHits is 0", { sessionIds: ids, query: "x", maxHits: 0 }],
        ]
        for (const [name, opts] of bad) await assertThrowsCode(() => b.search(opts), "invalid_argument", name)
      },
    )

    t.it("already aborted: throws signal.reason", async () => {
      const b = await factory()
      const ids = await seedSessionSearchFixture(b.log)
      const c = new AbortController()
      const reason = new Error("stop")
      c.abort(reason)
      let got: unknown
      try {
        await b.search({ sessionIds: ids, query: "p-42", signal: c.signal })
      } catch (err) {
        got = err
      }
      assert(got === reason, "throws signal.reason")
    })
  })
}
