/**
 * `session_search` 的执行（不经 index.ts 导出；2026-12-12，AdRate 建议 22）。处理顺序：
 * 1. 调宿主 `source.search`：宿主按发起会话推出主人、决定搜哪些会话，**只回命中位置**（会话 id + seq），不回正文；
 * 2. 校验返回值（`checkSearchPage`），去重、丢掉不能被跨会话点名的 id（本会话除外），只取前 `searchHitsShown` 处并记下多出的条数；
 * 3. **授权复核**：非本会话的每组过一次 `canRead`（只认字面 true；拒绝、抛错整组丢掉，与"越权当不存在"同口径）——
 *    要展示正文片段，读正文的授权以 `canRead` 为准，与 `session_read` / `session_recall` 同一把锁；
 * 4. **定点读正文**：每处命中只读那一条，再过 core `searchHitOf`。读不到或不再命中的只列 seq——正文绝不由宿主给；
 * 5. 渲染（`renderSearchResults`），结尾如实说扫没扫完。
 */
import {
  type createCoreRegistry,
  isAddressableSessionId,
  isEventShell,
  searchHitOf,
  type Tool,
  type ToolContext,
  transcriptOf,
} from "@reinsjs/core"
import {
  renderSearchResults,
  type SearchResultGroup,
  type SearchResultHit,
  type SessionListItem,
} from "./render.js"
import {
  SEARCH_FAILED_TEXT,
  SEARCH_FAILED_WITH_CURSOR_TEXT,
  SEARCH_MALFORMED_TEXT,
  SESSION_CURSOR_MAX,
  SESSION_LIST_LINE_CHARS,
  SESSION_SEARCH_INPUT_SCHEMA,
  SESSION_SEARCH_TOOL_DESCRIPTION,
  SESSION_SEARCH_TOOL_NAME,
  sessionStorageErrorText,
} from "./rules.js"
import type { SessionSource } from "./sessions.js"
import {
  errText,
  fail,
  isObject,
  isPosInt,
  ok,
  type ToolOutput,
  throwIfAborted,
  type WarnOnce,
} from "./util.js"

export interface SearchArgs {
  query: string
  cursor?: string
}

/** 宿主列表条目的形状校验（与 `session_list` 同口径）：不合规返回 undefined，可选字段类型不对就忽略该字段 */
export function checkSessionEntry(s: unknown): SessionListItem | undefined {
  if (!isObject(s) || typeof s.id !== "string" || s.id === "") return undefined
  const item: SessionListItem = { id: s.id }
  if (typeof s.title === "string") item.title = s.title
  if (typeof s.summary === "string") item.summary = s.summary
  if (typeof s.startedAt === "number" && Number.isFinite(s.startedAt)) item.startedAt = s.startedAt
  if (typeof s.lastActiveAt === "number" && Number.isFinite(s.lastActiveAt))
    item.lastActiveAt = s.lastActiveAt
  if (typeof s.status === "string") item.status = s.status
  return item
}

/** 游标：字符串且 ≤ 1024 字符为合规（空串当没有）；返回 false 表示不合规 */
export function checkCursor(x: unknown): { cursor?: string } | false {
  if (x === undefined) return {}
  if (typeof x !== "string" || x.length > SESSION_CURSOR_MAX) return false
  return x === "" ? {} : { cursor: x }
}

interface CheckedSearchPage {
  hits: { sessionId: string; seq: number }[]
  sessions: Map<string, SessionListItem>
  cursor?: string
  incomplete: boolean
}

/** 宿主 search 返回值 → 已校验的页；hits 里任一项不合规、sessions 条目不合规、游标不合规都算整页不合规 */
function checkSearchPage(page: unknown): CheckedSearchPage | undefined {
  if (!isObject(page) || !Array.isArray(page.hits)) return undefined
  const hits: CheckedSearchPage["hits"] = []
  for (const h of page.hits) {
    if (!isObject(h) || typeof h.sessionId !== "string" || h.sessionId === "" || !isPosInt(h.seq))
      return undefined
    hits.push({ sessionId: h.sessionId, seq: h.seq })
  }
  const sessions = new Map<string, SessionListItem>()
  if (page.sessions !== undefined) {
    if (!Array.isArray(page.sessions)) return undefined
    for (const s of page.sessions) {
      const item = checkSessionEntry(s)
      if (!item) return undefined
      if (!sessions.has(item.id)) sessions.set(item.id, item)
    }
  }
  const cursor = checkCursor(page.cursor)
  if (cursor === false) return undefined
  return { hits, sessions, ...cursor, incomplete: page.incomplete === true }
}

/** 只读这一条（定点读）；读不到返回 undefined，存储抛错原样抛。`session_recall` 的定点路径也用它 */
export async function readOne(ctx: ToolContext, sessionId: string, seq: number): Promise<unknown> {
  for await (const e of ctx.log.read(sessionId, { fromSeq: seq, toSeq: seq }))
    if (isEventShell(e) && e.seq === seq) return e
  return undefined
}

export function createSearchTool(deps: {
  source: SessionSource
  registry: ReturnType<typeof createCoreRegistry>
  hitsShown: number
  warnOnce: WarnOnce
  parse: (raw: unknown) => SearchArgs
}): Tool<SearchArgs> {
  const { source, registry, hitsShown, warnOnce } = deps
  const search = source.search as NonNullable<SessionSource["search"]>

  async function execute(args: SearchArgs, ctx: ToolContext): Promise<ToolOutput> {
    throwIfAborted(ctx)
    let page: unknown
    try {
      page = await search.call(source, {
        sessionId: ctx.sessionId,
        ...(ctx.principal !== undefined ? { principal: ctx.principal } : {}),
        query: args.query,
        ...(args.cursor !== undefined ? { cursor: args.cursor } : {}),
        limit: hitsShown,
        ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
      })
    } catch (err) {
      throwIfAborted(ctx)
      warnOnce("search", `source.search threw: ${errText(err)}`)
      return fail(args.cursor !== undefined ? SEARCH_FAILED_WITH_CURSOR_TEXT : SEARCH_FAILED_TEXT)
    }
    const checked = checkSearchPage(page)
    if (!checked) {
      warnOnce(
        "search-shape",
        "source.search returned malformed data: expected { hits: { sessionId: non-empty string, seq: integer >= 1 }[], sessions?: { id: non-empty string, ... }[], cursor?: string (at most 1024 characters), incomplete?: boolean }",
      )
      return fail(SEARCH_MALFORMED_TEXT)
    }

    // 去重、丢掉不能被跨会话点名的 id（与 open() 同口径，本会话除外）、截到本页上限
    const seen = new Set<string>()
    const kept: CheckedSearchPage["hits"] = []
    for (const h of checked.hits) {
      const key = JSON.stringify([h.sessionId, h.seq])
      if (seen.has(key)) continue
      seen.add(key)
      if (h.sessionId !== ctx.sessionId && !isAddressableSessionId(h.sessionId)) continue
      kept.push(h)
    }
    const shown = kept.slice(0, hitsShown)
    const notShown = kept.length - shown.length

    // 按宿主给的命中顺序分组
    const bySession = new Map<string, number[]>()
    for (const h of shown) {
      const seqs = bySession.get(h.sessionId)
      if (seqs) seqs.push(h.seq)
      else bySession.set(h.sessionId, [h.seq])
    }

    const groups: SearchResultGroup[] = []
    for (const [sessionId, seqs] of bySession) {
      const current = sessionId === ctx.sessionId
      if (!current) {
        throwIfAborted(ctx)
        let allowed: unknown
        try {
          allowed = await source.canRead({
            sessionId: ctx.sessionId,
            ...(ctx.principal !== undefined ? { principal: ctx.principal } : {}),
            target: sessionId,
            ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
          })
        } catch {
          throwIfAborted(ctx)
          allowed = false
        }
        if (allowed !== true) continue
      }
      const hits: SearchResultHit[] = []
      for (const seq of seqs) {
        throwIfAborted(ctx)
        let raw: unknown
        try {
          raw = await readOne(ctx, sessionId, seq)
        } catch (err) {
          throwIfAborted(ctx)
          warnOnce("log-read", `Reading session ${JSON.stringify(sessionId)} failed: ${errText(err)}`)
          return fail(sessionStorageErrorText(sessionId))
        }
        const row =
          raw !== undefined && searchHitOf(raw, args.query, { registry })
            ? transcriptOf([raw], { registry }).rows[0]
            : undefined
        hits.push(
          row !== undefined && (row.kind === "message" || row.kind === "reply" || row.kind === "handoff_out")
            ? { seq, row }
            : { seq },
        )
      }
      groups.push({ session: checked.sessions.get(sessionId) ?? { id: sessionId }, current, hits })
    }
    return ok(
      renderSearchResults(groups, {
        query: args.query,
        ...(checked.cursor !== undefined ? { cursor: checked.cursor } : {}),
        incomplete: checked.incomplete,
        notShown,
      }),
    )
  }

  return {
    name: SESSION_SEARCH_TOOL_NAME,
    description: SESSION_SEARCH_TOOL_DESCRIPTION,
    inputSchema: SESSION_SEARCH_INPUT_SCHEMA as unknown as Record<string, unknown>,
    validate: deps.parse,
    risk: "low",
    replayable: true,
    // 每处命中最多两行（分组表头 + 命中行），每行按 800 字符估（与 session_list 同一算法）
    resultPolicy: { maxTokens: 2 * 2 * hitsShown * SESSION_LIST_LINE_CHARS + 256, overflow: "spill" },
    execute,
  }
}
