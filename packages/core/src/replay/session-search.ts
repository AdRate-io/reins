/**
 * 会话关键词搜索（2026-12-12，AdRate 建议 22）：在宿主给的一组会话里，逆时间找"说过某个字面值"的记录。
 *
 * 为什么在 core：从事件里抽哪段文本、怎么算命中，依赖事件结构，应跟着 schema 一起演进——宿主手写 SQL 绑死 payload 形状，
 * 升版时不报错、只会悄悄搜不到。这里是口径的唯一一处（真源索引）：
 * - **匹配**：`queryMatchIndex` / `textMatchesQuery` 是 ASCII 大小写不敏感的子串匹配，只折叠 A–Z，其余逐码点比；
 *   不用 `toLowerCase()`——数据库对非 ASCII 的折叠随 locale 变，JS 与 SQL 会分叉，`İ` 之类转小写还会变长、片段位置就错了。
 * - **命中**：只由 `searchHitOf` 定——单条原始行过 `transcriptOf`，得到 message / reply / handoff_out 行且文本匹配。
 *   SQL 只做**超集预筛**（`sessionSearchLikePattern` 对整条 JSON 文本做 LIKE，键名、id、base64 都可能误中），最终逐条确认。
 * - **扫描**：`scanSessionSearch` 是三份参考实现（本文件的 `searchSessionEvents`、store-pg、store-sqlite）共用的驱动，
 *   存储包只提供"取下一批预筛候选"。全序 `(at DESC, session_id DESC, seq DESC)`，session_id 按码点（= UTF-8 字节）序。
 *   截断按"扫过的候选"计，`exhausted` 如实说是否到底——空结果不等于没有。
 *
 * 宿主只回命中位置（`{ sessionId, seq }`），正文由 brain `session_search` 定点读出再过一次 `searchHitOf`，宿主不给文本。
 */
import { createCoreRegistry, type EventSchemaRegistry } from "../events/registry.js"
import { StoreError } from "../store/errors.js"
import type { EventLog } from "../store/types.js"
import { isEventShell } from "./event-shell.js"
import { SEARCH_EVENT_TYPES, transcriptOf } from "./transcript.js"

/** 查询长度上限（按码点，trim 之后） */
export const SESSION_SEARCH_QUERY_MAX = 200
/** 一次搜索最多覆盖的会话数：超了抛 `StoreError("invalid_argument")`，宿主自己分组 */
export const SESSION_SEARCH_MAX_SESSIONS = 5000
/** 缺省每次最多确认的命中数 */
export const DEFAULT_SESSION_SEARCH_MAX_HITS = 30
/** 缺省每次最多扫过的预筛候选数（含被逐条确认剔除的假阳性） */
export const DEFAULT_SESSION_SEARCH_SCAN_BUDGET = 2000
/** 续扫位置编码后的长度上限：超了（超长会话 id）不给 `next`，与 brain 游标上限同一口径 */
export const SESSION_SEARCH_CURSOR_MAX = 1024
/** 每批向存储要的预筛候选数 */
const BATCH_ROWS = 100
/** seq 列是 int4（pg），续扫位置的 seq 不能超过它 */
const SEQ_MAX = 2_147_483_647

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/
// biome-ignore lint/suspicious/noControlCharactersInRegex: 这里就是要拒绝控制字符
const CONTROL_CHAR = /[\u0000-\u001f\u007f]/

/**
 * 查询不合规的原因（英文，模型可见），合规返回 undefined。**调用方先 trim**：首尾带空白也算不合规。
 * 孤立代理不收：`JSON.stringify` 会把它写成 `\udXXX`，库里完整代理对却是原样存的，预筛就不再是超集
 */
export function sessionSearchQueryProblem(query: unknown): string | undefined {
  if (typeof query !== "string") return "`query` must be a string"
  if (query !== query.trim()) return "`query` must not start or end with whitespace"
  if (query === "") return "`query` must not be empty"
  if (LONE_SURROGATE.test(query)) return "`query` must not contain unpaired surrogates"
  let points = 0
  for (const _ of query) points++
  if (points > SESSION_SEARCH_QUERY_MAX)
    return `\`query\` must be at most ${SESSION_SEARCH_QUERY_MAX} characters`
  if (CONTROL_CHAR.test(query)) return "`query` must not contain control characters"
  return undefined
}

/** 只把 A–Z 折成 a–z：长度不变，下标可直接用于原文 */
function asciiFold(s: string): string {
  return s.replace(/[A-Z]+/g, (m) => m.toLowerCase())
}

/** 第一处匹配的 UTF-16 下标（ASCII 大小写不敏感，其余逐码点），没有或查询为空返回 -1 */
export function queryMatchIndex(text: string, query: string): number {
  if (query === "") return -1
  return asciiFold(text).indexOf(asciiFold(query))
}

export function textMatchesQuery(text: string, query: string): boolean {
  return queryMatchIndex(text, query) >= 0
}

/** 从 end 往前退 n 个码点后的下标（不切开代理对） */
function backCodePoints(text: string, end: number, n: number): number {
  let i = end
  for (let k = 0; k < n && i > 0; k++) {
    i--
    const c = text.charCodeAt(i)
    if (c >= 0xdc00 && c <= 0xdfff && i > 0) {
      const h = text.charCodeAt(i - 1)
      if (h >= 0xd800 && h <= 0xdbff) i--
    }
  }
  return i
}

/** 从 start 往后进 n 个码点后的下标（不切开代理对） */
function forwardCodePoints(text: string, start: number, n: number): number {
  let i = start
  for (let k = 0; k < n && i < text.length; k++) {
    const c = text.charCodeAt(i)
    i++
    if (c >= 0xd800 && c <= 0xdbff && i < text.length) {
      const l = text.charCodeAt(i)
      if (l >= 0xdc00 && l <= 0xdfff) i++
    }
  }
  return i
}

/**
 * 围绕第一处匹配截一段：前后各 `radius` 个码点，越界一侧加 "…"。没有匹配时取开头 2 × radius 个码点。
 * brain `session_search` 与宿主（如侧边栏）共用，不各写一份；返回原文，转义由调用方按自己的场合做
 */
export function searchSnippetOf(text: string, query: string, radius = 60): string {
  const at = queryMatchIndex(text, query)
  if (at < 0) {
    const end = forwardCodePoints(text, 0, 2 * radius)
    return end < text.length ? `${text.slice(0, end)}…` : text
  }
  const from = backCodePoints(text, at, radius)
  const to = forwardCodePoints(text, at + query.length, radius)
  return `${from > 0 ? "…" : ""}${text.slice(from, to)}${to < text.length ? "…" : ""}`
}

/**
 * SQL 预筛用的 LIKE 模式。库里存的是 `JSON.stringify(event)` 的文本，所以先按 JSON 字符串转义查询，再转义 `\` `%` `_`，两端加 `%`。
 * 转义按字符逐个进行、与上下文无关，故"正文含查询 ⇒ JSON 文本含转义后的查询"，预筛是超集。
 * pg 用缺省转义符（反斜杠），sqlite 须显式 `ESCAPE '\'`
 */
export function sessionSearchLikePattern(query: string): string {
  return `%${JSON.stringify(query)
    .slice(1, -1)
    .replace(/[\\%_]/g, "\\$&")}%`
}

const ROW_TEXT: Readonly<Record<string, (row: Record<string, unknown>) => unknown>> = {
  message: (r) => r.text,
  reply: (r) => r.text,
  handoff_out: (r) => r.summary,
}

/**
 * 单条原始行是否命中：类型在 `SEARCH_EVENT_TYPES` 里、过 `transcriptOf` 读得出（含读时升级与形状守卫），
 * 且其文本（交接取 summary）匹配查询。读不出、形状不合规的不算。**命中只由它定**
 */
export function searchHitOf(
  raw: unknown,
  query: string,
  opts: { registry?: EventSchemaRegistry } = {},
): boolean {
  if (!isEventShell(raw) || !(SEARCH_EVENT_TYPES as readonly string[]).includes(raw.type)) return false
  const row = transcriptOf([raw], opts).rows[0] as Record<string, unknown> | undefined
  const textOf = row === undefined ? undefined : ROW_TEXT[row.kind as string]
  const text = textOf?.(row as Record<string, unknown>)
  return typeof text === "string" && textMatchesQuery(text, query)
}

// ---- 扫描 ----

export interface SessionSearchOptions {
  /** 要搜的会话；非空字符串，至多 `SESSION_SEARCH_MAX_SESSIONS` 个，重复的按一个算。空数组直接到底 */
  sessionIds: readonly string[]
  /** 已 trim、过 `sessionSearchQueryProblem` 的查询 */
  query: string
  /** 上一页的 `next`：只表示位置、不承载授权 */
  after?: string
  /** 凑够这么多条确认命中即停，缺省 30 */
  maxHits?: number
  /** 扫过这么多条预筛候选即停，缺省 2000 */
  scanBudget?: number
  /** 读时升级用的注册表，缺省 `createCoreRegistry()` */
  registry?: EventSchemaRegistry
  /** 每批之间检查，已中止即抛 `signal.reason` */
  signal?: AbortSignal
}

export interface SessionSearchHit {
  sessionId: string
  seq: number
  at: number
}

export interface SessionSearchResult {
  /** 逆时间：`(at, sessionId, seq)` 降序，sessionId 按码点序 */
  hits: SessionSearchHit[]
  /** 最后一条逐条确认过的候选的位置；`exhausted` 为真或编码超过 1024 字符时不给 */
  next?: string
  /** 为真表示扫到底了；为假时即使 hits 为空也不等于"没有" */
  exhausted: boolean
}

/** 扫描位置：全序 `(at DESC, sessionId DESC, seq DESC)` 上的一点 */
export interface SessionSearchPosition {
  at: number
  sessionId: string
  seq: number
}

/** 一条预筛候选：位置取自存储的壳列（读不出的行也要有位置），`data` 是原始行 */
export interface SessionSearchCandidate extends SessionSearchPosition {
  data: unknown
}

/**
 * 取下一批预筛候选：会话在 `sessionIds` 里、类型在 `SEARCH_EVENT_TYPES` 里、整条 JSON 文本对 `sessionSearchLikePattern(query)`
 * 做 ASCII 大小写不敏感匹配（或其超集）、位置严格排在 `after` 之后，按全序取前 `limit` 条。
 * 返回少于 `limit` 条即表示没有更多
 */
export type SessionSearchBatch = (q: {
  sessionIds: readonly string[]
  query: string
  after?: SessionSearchPosition
  limit: number
}) => Promise<readonly SessionSearchCandidate[]> | readonly SessionSearchCandidate[]

const invalid = (message: string, context: Record<string, unknown> = {}) =>
  new StoreError("invalid_argument", message, context)

function positiveInt(name: string, x: unknown, fallback: number): number {
  if (x === undefined) return fallback
  if (typeof x !== "number" || !Number.isInteger(x) || x < 1)
    throw invalid(`session search: ${name} must be an integer >= 1, got ${String(x)}`)
  return x
}

/** 续扫位置的编码（不透明字符串，宿主别解析） */
function encodePosition(p: SessionSearchPosition): string {
  return JSON.stringify([p.at, p.sessionId, p.seq])
}

function decodePosition(after: unknown): SessionSearchPosition {
  const bad = () => invalid("session search: after is not a position returned by a previous search")
  if (typeof after !== "string") throw bad()
  let value: unknown
  try {
    value = JSON.parse(after)
  } catch {
    throw bad()
  }
  if (!Array.isArray(value) || value.length !== 3) throw bad()
  const [at, sessionId, seq] = value as unknown[]
  if (!Number.isSafeInteger(at) || typeof sessionId !== "string" || sessionId === "") throw bad()
  if (!Number.isInteger(seq) || (seq as number) < 1 || (seq as number) > SEQ_MAX) throw bad()
  return { at: at as number, sessionId, seq: seq as number }
}

/** 码点序比较（= UTF-8 字节序；不用 `<` 的 UTF-16 码元序——两者在 BMP 私用区之后的字符上不一致） */
function compareCodePoints(a: string, b: string): number {
  const n = Math.min(a.length, b.length)
  for (let i = 0; i < n; ) {
    const x = a.codePointAt(i) as number
    const y = b.codePointAt(i) as number
    if (x !== y) return x < y ? -1 : 1
    i += x > 0xffff ? 2 : 1
  }
  return a.length === b.length ? 0 : a.length < b.length ? -1 : 1
}

/** 全序比较：负数表示 a 在扫描顺序里排在 b **之前**（更新） */
function scanOrder(a: SessionSearchPosition, b: SessionSearchPosition): number {
  if (a.at !== b.at) return b.at - a.at
  const s = compareCodePoints(b.sessionId, a.sessionId)
  if (s !== 0) return s
  return b.seq - a.seq
}

/**
 * 三份参考实现共用的扫描驱动：校验入参 → 逐批取预筛候选 → 逐条 `searchHitOf` 确认 → 按 `maxHits` / `scanBudget` / 到底停。
 * 存储包只写 `fetch`（一条 SQL），停止条件、`next` 落点、`exhausted` 判据都在这里，三家逐条一致。
 * 入参不合规抛 `StoreError("invalid_argument")`；查询不合规同样抛（参考实现收到的应是已校验的值）
 */
export async function scanSessionSearch(
  opts: SessionSearchOptions,
  fetch: SessionSearchBatch,
): Promise<SessionSearchResult> {
  const ids = opts?.sessionIds as unknown
  if (!Array.isArray(ids)) throw invalid("session search: sessionIds must be an array")
  const set = new Set<string>()
  for (const id of ids) {
    if (typeof id !== "string" || id === "")
      throw invalid("session search: every session id must be a non-empty string")
    set.add(id)
  }
  if (set.size > SESSION_SEARCH_MAX_SESSIONS)
    throw invalid(
      `session search: at most ${SESSION_SEARCH_MAX_SESSIONS} sessions per search, got ${set.size}`,
      {
        sessions: set.size,
      },
    )
  const problem = sessionSearchQueryProblem(opts.query)
  if (problem !== undefined) throw invalid(`session search: ${problem}`)
  const query = opts.query
  const maxHits = positiveInt("maxHits", opts.maxHits, DEFAULT_SESSION_SEARCH_MAX_HITS)
  const scanBudget = positiveInt("scanBudget", opts.scanBudget, DEFAULT_SESSION_SEARCH_SCAN_BUDGET)
  let after = opts.after === undefined ? undefined : decodePosition(opts.after)
  const registry = opts.registry ?? createCoreRegistry()
  const signal = opts.signal
  const sessionIds = [...set]

  const hits: SessionSearchHit[] = []
  if (sessionIds.length === 0) return { hits, exhausted: true }
  let scanned = 0
  const stop = (exhausted: boolean): SessionSearchResult => {
    if (exhausted || after === undefined) return { hits, exhausted: true }
    const next = encodePosition(after)
    return next.length <= SESSION_SEARCH_CURSOR_MAX
      ? { hits, next, exhausted: false }
      : { hits, exhausted: false }
  }
  while (true) {
    if (signal?.aborted) throw signal.reason
    const limit = Math.min(BATCH_ROWS, scanBudget - scanned)
    const batch = (await fetch({ sessionIds, query, ...(after ? { after } : {}), limit })).slice(0, limit)
    const short = batch.length < limit
    for (let i = 0; i < batch.length; i++) {
      const c = batch[i] as SessionSearchCandidate
      scanned++
      after = { at: c.at, sessionId: c.sessionId, seq: c.seq }
      if (searchHitOf(c.data, query, { registry })) hits.push({ ...after })
      if (hits.length >= maxHits || scanned >= scanBudget) return stop(short && i === batch.length - 1)
    }
    if (short) return stop(true)
  }
}

/**
 * 通用参考实现：内存版与任何 EventLog 可用。预筛是 SQL 版的 JS 等价物（整条 `JSON.stringify(event)` 做 ASCII 折叠子串匹配），
 * 扫描与停止走同一个 `scanSessionSearch`，不截断时与 store-pg / store-sqlite 的结果逐条一致。
 *
 * **每次调用都把集合里所有会话整段读一遍**（`after` 省不了 I/O）：不要套在数据库后端的 EventLog 上用，
 * 那里用 `pgSearchSessionEvents` / `sqliteSearchSessionEvents`
 */
export async function searchSessionEvents(
  log: EventLog,
  opts: SessionSearchOptions,
): Promise<SessionSearchResult> {
  let sorted: SessionSearchCandidate[] | undefined
  return scanSessionSearch(opts, async ({ sessionIds, query, after, limit }) => {
    if (sorted === undefined) {
      const needle = asciiFold(JSON.stringify(query).slice(1, -1))
      const types: readonly string[] = SEARCH_EVENT_TYPES
      const all: SessionSearchCandidate[] = []
      for (const sessionId of sessionIds) {
        let n = 0
        for await (const e of log.read(sessionId)) {
          if (++n % 500 === 0 && opts.signal?.aborted) throw opts.signal.reason
          if (!isEventShell(e) || !types.includes(e.type) || !Number.isSafeInteger(e.at)) continue
          if (!asciiFold(JSON.stringify(e)).includes(needle)) continue
          all.push({ sessionId, seq: e.seq, at: e.at, data: e })
        }
      }
      sorted = all.sort(scanOrder)
    }
    const from = after === undefined ? 0 : sorted.findIndex((c) => scanOrder(c, after) > 0)
    return from < 0 ? [] : sorted.slice(from, from + limit)
  })
}
