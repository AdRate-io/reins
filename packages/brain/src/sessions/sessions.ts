/**
 * sessions —— 查自己的会话（2026-12-07，Staffcraft 建议 1 / OPT-261204-1）。opt-in，不在推荐默认里。
 *
 * 一个长期在岗的同事要能列出、翻读自己的会话，并能按序号取回原件：记忆是模型挑过的摘要，会话是原始记录，
 * 复盘要对着原件做；用户说"上次聊的那个方案"时，同事要找得回来。库只做两件事（宪法一）：
 * - **给它能力**：`session_list` 列表、`session_read` 按页翻读（core `transcriptOf` 抽取 + `renderTranscript` 渲染）、
 *   `session_recall` 按 seq 逐字取回一条（跨会话版的 `recall`）；
 * - **给它边界**：哪些会话算"自己的"由宿主的 `SessionSource` 回答（与 skills 的 `SkillSource` 同一思路）——
 *   `canRead` 只认字面 `true`，否则与真不存在同一句话（越权当不存在）。翻不翻、翻哪个是模型的判断。
 *
 * **授权依据（宿主必读）**：回调里的 `sessionId` 是**发起读取的会话**，宿主必须由它推出会话主人再判；
 * `principal` 只作参考——同一会话可能由不同 principal 起 run（审批人续跑、多人共用、asTool 子 run 继承），
 * 按 principal 判会让同事读到审批人自己的会话（与 memory namespace 的警示同一条）。`cursor` 经模型原样回传、可被伪造，
 * 宿主不能把授权信息编进去。id 不合 core `isAddressableSessionId` 的会话不能被跨会话读取（本会话除外）。
 *
 * 被读的会话必须在同一个 EventLog 里（`ctx.log`）。各件工具的结果都是缺省 untrusted：读回来的是"看资料"，不是新指令。
 * 每次翻页都读一遍整段日志（含内联 base64），长会话翻完是 O(n²)——v1 接受；`session_recall` 除工具调用 / 结果外只读目标那一条（recall.ts）。
 *
 * **关键词搜索（2026-12-12，AdRate 建议 22）**：宿主给了 `source.search` 才注册第四件 `session_search`（search.ts）——宿主只回命中位置，
 * 正文由库定点读出并过 `canRead` 复核；不提供 search 的宿主工具表、同名守卫、规则文案与 configHash 都不变。
 */
import {
  createCoreRegistry,
  isAddressableSessionId,
  type Principal,
  type Socket,
  sessionSearchQueryProblem,
  type Tool,
  type ToolContext,
  transcriptOf,
} from "@reinsjs/core"
import { RECALL_TOOL_NAME } from "../compact/rules.js"
import { ownToolsGuard } from "../shared/own-tools.js"
import { createRecaller, type RecallArgs, recallNeedsWholeSession } from "./recall.js"
import { renderSessionList, renderTranscript } from "./render.js"
import {
  DEFAULT_SESSION_SEARCH_HITS,
  DEFAULT_SESSIONS_LIST_LIMIT,
  DEFAULT_SESSIONS_PAGE_CHARS,
  LIST_MALFORMED_TEXT,
  LIST_SOURCE_FAILED_TEXT,
  MAX_SESSION_SEARCH_HITS,
  MAX_SESSIONS_LIST_LIMIT,
  MIN_SESSIONS_PAGE_CHARS,
  SESSION_CURSOR_MAX,
  SESSION_LIST_INPUT_SCHEMA,
  SESSION_LIST_LINE_CHARS,
  SESSION_LIST_TOOL_DESCRIPTION,
  SESSION_LIST_TOOL_NAME,
  SESSION_READ_INPUT_SCHEMA,
  SESSION_READ_TOOL_DESCRIPTION,
  SESSION_READ_TOOL_NAME,
  SESSION_RECALL_INPUT_SCHEMA,
  SESSION_RECALL_TOOL_DESCRIPTION,
  SESSION_RECALL_TOOL_NAME,
  SESSION_SEARCH_TOOL_NAME,
  sessionEmptyText,
  sessionNotFoundText,
  sessionStorageErrorText,
  sessionsRules,
} from "./rules.js"
import { checkCursor, checkSessionEntry, createSearchTool, readOne, type SearchArgs } from "./search.js"
import { errText, fail, isObject, isPosInt, ok, type ToolOutput, throwIfAborted } from "./util.js"

/**
 * 宿主回答"哪些会话算这个同事的"。两个回调都可以是异步的，都收到 run 的 `signal`。
 * 授权依据见模块注释：按 `sessionId`（发起读取的会话）推出会话主人再判，`principal` 只作参考，`cursor` 不可信。
 */
export interface SessionSource {
  /**
   * 列出发起会话的主人能看的会话，按宿主认为的相关性排序。`limit` 是 `listLimit`：多给的条目被截掉，
   * 而游标照你给的原样交回，所以被截掉的那几条在下一页也不会出现——每页最多给 `limit` 条
   */
  list(q: {
    sessionId: string
    principal?: Principal
    cursor?: string
    limit: number
    signal?: AbortSignal
  }): Promise<SessionPage> | SessionPage
  /** 只有字面 true 放行；false、其它值、抛错一律当会话不存在 */
  canRead(q: {
    sessionId: string
    principal?: Principal
    target: string
    signal?: AbortSignal
  }): Promise<boolean> | boolean
  /**
   * 可选：关键词搜索（给了才注册 `session_search`）。宿主按发起会话（`sessionId`）推出主人、决定搜哪些会话（与 list 同口径，不看 principal），
   * **只回命中位置**——正文由库定点读出、再过 `canRead` 复核。`cursor` 是位置、不可信。`limit` 是 `searchHitsShown`：
   * 多给的会被截掉，下一页也不会再出现。参考实现：core `searchSessionEvents`、store-pg `pgSearchSessionEvents`、
   * store-sqlite `sqliteSearchSessionEvents`（`maxHits: limit`，`next` 当 cursor、`!exhausted` 当 incomplete）。
   * **搜的范围必须是 `canRead` 放行的子集**：`canRead` 复核只保护正文，参考实现的游标含最后扫到的会话 id 与时间、
   * "N more hits not shown" 的条数在复核之前计——范围比 `canRead` 宽，模型就能从这两处看到无权会话的存在
   */
  search?(q: {
    sessionId: string
    principal?: Principal
    /** 已 trim、已过 core `sessionSearchQueryProblem` */
    query: string
    cursor?: string
    limit: number
    signal?: AbortSignal
  }): Promise<SessionSearchPage> | SessionSearchPage
}

export interface SessionSearchPage {
  /** 命中的位置，按宿主认为的先后（参考实现是逆时间）；正文由库定点读出，宿主不给文本 */
  hits: { sessionId: string; seq: number }[]
  /** 宿主的会话元数据（标题、时间等，同 list 条目字段），按 id 补进分组表头；可省 */
  sessions?: SessionEntry[]
  /** 下一页的游标（≤ 1024 字符） */
  cursor?: string
  /** 没扫完（参考实现的 exhausted === false）。与 cursor 独立：宿主可能不给分页但仍知道没扫完 */
  incomplete?: boolean
}

export interface SessionPage {
  sessions: SessionEntry[]
  /** 下一页的游标（≤ 1024 字符）；没有下一页时不给 */
  cursor?: string
}

export interface SessionEntry {
  id: string
  title?: string
  /** 会话结束时同事写的总结 */
  summary?: string
  startedAt?: number
  lastActiveAt?: number
  /** 宿主格式化好的状态（可由 runStatusOf 算出） */
  status?: string
}

export interface SessionsOptions {
  source: SessionSource
  /** 每页渲染后整段文本 String.length 的硬上限（含页头页尾），≥ 1000 的整数，缺省 8000；也是 session_recall 每段的上限 */
  pageChars?: number
  /** session_list 每页条数，1–100 的整数，缺省 20 */
  listLimit?: number
  /** session_search 每页最多展示几处命中，1–50 的整数，缺省 30（也是交给 `source.search` 的 `limit`） */
  searchHitsShown?: number
  /** 告警出口，缺省 console.warn；每个实例每种原因只告警一次 */
  warn?: (message: string) => void
}

export const SESSIONS_SOCKET_NAME = "sessions"

/** 读原始行时每多少条做一次中止检查 */
const ABORT_CHECK_EVERY = 500

interface ListArgs {
  cursor?: string
}
interface ReadArgs {
  sessionId: string
  fromSeq?: number
}

function describe(x: unknown): string {
  if (typeof x === "string") return JSON.stringify(x.length > 80 ? `${x.slice(0, 80)}…` : x)
  if (typeof x === "number" || typeof x === "boolean") return String(x)
  return x === null ? "null" : typeof x
}

function objectArgs(raw: unknown, tool: string): Record<string, unknown> {
  if (!isObject(raw)) throw new RangeError(`${tool} expects an object`)
  return raw
}

function sessionIdArg(o: Record<string, unknown>): string {
  if (typeof o.sessionId !== "string") throw new RangeError("`sessionId` must be a string")
  return o.sessionId
}

export function parseSessionListArgs(raw: unknown): ListArgs {
  const o = raw === undefined ? {} : objectArgs(raw, SESSION_LIST_TOOL_NAME)
  if (o.cursor === undefined) return {}
  if (typeof o.cursor !== "string" || o.cursor.length > SESSION_CURSOR_MAX)
    throw new RangeError(`\`cursor\` must be a string of at most ${SESSION_CURSOR_MAX} characters`)
  return { cursor: o.cursor }
}

/** `query` 先 trim 再过 core `sessionSearchQueryProblem`；交给宿主的是 trim 过的值 */
export function parseSessionSearchArgs(raw: unknown): SearchArgs {
  const o = objectArgs(raw, SESSION_SEARCH_TOOL_NAME)
  const query = typeof o.query === "string" ? o.query.trim() : o.query
  const problem = sessionSearchQueryProblem(query)
  if (problem !== undefined) throw new RangeError(problem)
  const out: SearchArgs = { query: query as string }
  if (o.cursor !== undefined) {
    if (typeof o.cursor !== "string" || o.cursor.length > SESSION_CURSOR_MAX)
      throw new RangeError(`\`cursor\` must be a string of at most ${SESSION_CURSOR_MAX} characters`)
    out.cursor = o.cursor
  }
  return out
}

export function parseSessionReadArgs(raw: unknown): ReadArgs {
  const o = objectArgs(raw, SESSION_READ_TOOL_NAME)
  const out: ReadArgs = { sessionId: sessionIdArg(o) }
  if (o.fromSeq !== undefined) {
    if (!isPosInt(o.fromSeq)) throw new RangeError("`fromSeq` must be an integer ≥ 1")
    out.fromSeq = o.fromSeq
  }
  return out
}

export function parseSessionRecallArgs(raw: unknown): RecallArgs {
  const o = objectArgs(raw, SESSION_RECALL_TOOL_NAME)
  const sessionId = sessionIdArg(o)
  if (!isPosInt(o.seq)) throw new RangeError("`seq` must be an integer ≥ 1")
  const out: RecallArgs = { sessionId, seq: o.seq }
  if (o.start !== undefined) {
    if (typeof o.start !== "number" || !Number.isInteger(o.start) || o.start < 0)
      throw new RangeError("`start` must be an integer ≥ 0")
    out.start = o.start
  }
  return out
}

/** 宿主列表返回值 → 已校验的条目；不合规返回 undefined。多给的按 limit 截掉，可选字段类型不对就忽略该字段 */
function checkPage(page: unknown, limit: number): { items: SessionEntry[]; cursor?: string } | undefined {
  if (!isObject(page) || !Array.isArray(page.sessions)) return undefined
  const cursor = checkCursor(page.cursor)
  if (cursor === false) return undefined
  const items: SessionEntry[] = []
  for (const s of page.sessions) {
    const item = checkSessionEntry(s)
    if (!item) return undefined
    items.push(item)
  }
  return { items: items.slice(0, limit), ...cursor }
}

export function sessions(options: SessionsOptions): Socket {
  const source = options?.source as unknown
  if (!isObject(source) || typeof source.list !== "function" || typeof source.canRead !== "function")
    throw new RangeError(
      `sessions.source must be an object with list and canRead functions, got ${describe(source)}`,
    )
  const pageChars = options.pageChars ?? DEFAULT_SESSIONS_PAGE_CHARS
  if (!Number.isInteger(pageChars) || pageChars < MIN_SESSIONS_PAGE_CHARS)
    throw new RangeError(
      `sessions.pageChars must be an integer >= ${MIN_SESSIONS_PAGE_CHARS}, got ${describe(pageChars)}`,
    )
  const listLimit = options.listLimit ?? DEFAULT_SESSIONS_LIST_LIMIT
  if (!Number.isInteger(listLimit) || listLimit < 1 || listLimit > MAX_SESSIONS_LIST_LIMIT)
    throw new RangeError(
      `sessions.listLimit must be an integer between 1 and ${MAX_SESSIONS_LIST_LIMIT}, got ${describe(listLimit)}`,
    )
  const searchHitsShown = options.searchHitsShown ?? DEFAULT_SESSION_SEARCH_HITS
  if (!Number.isInteger(searchHitsShown) || searchHitsShown < 1 || searchHitsShown > MAX_SESSION_SEARCH_HITS)
    throw new RangeError(
      `sessions.searchHitsShown must be an integer between 1 and ${MAX_SESSION_SEARCH_HITS}, got ${describe(searchHitsShown)}`,
    )
  if (source.search !== undefined && typeof source.search !== "function")
    throw new RangeError(`sessions.source.search must be a function, got ${describe(source.search)}`)
  if (options.warn !== undefined && typeof options.warn !== "function")
    throw new RangeError(`sessions.warn must be a function, got ${describe(options.warn)}`)
  const src = options.source
  const warn = options.warn ?? ((message: string) => console.warn(message))
  const warned = new Set<string>()
  const warnOnce = (key: string, message: string) => {
    if (warned.has(key)) return
    warned.add(key)
    warn(`[reins/${SESSIONS_SOCKET_NAME}] ${message}`)
  }
  const registry = createCoreRegistry()
  const recaller = createRecaller({ registry, pageChars, warnOnce })

  /**
   * read / recall 共用的授权。顺序：本会话直接放行（不问宿主、不过 id 校验）→ id 不合规当不存在 → 问宿主（只认字面 true，
   * 抛错当不存在并告警）。放行返回 undefined
   */
  async function authorize(target: string, ctx: ToolContext): Promise<ToolOutput | undefined> {
    if (target === ctx.sessionId) return undefined
    if (!isAddressableSessionId(target)) return fail(sessionNotFoundText(target))
    throwIfAborted(ctx)
    let allowed: unknown
    try {
      allowed = await src.canRead({
        sessionId: ctx.sessionId,
        ...(ctx.principal !== undefined ? { principal: ctx.principal } : {}),
        target,
        ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
      })
    } catch (err) {
      throwIfAborted(ctx)
      warnOnce("canRead", `source.canRead threw: ${errText(err)}`)
      return fail(sessionNotFoundText(target))
    }
    return allowed === true ? undefined : fail(sessionNotFoundText(target))
  }

  /** 存储抛错：单独一句，不并进不存在 */
  function storageError(target: string, err: unknown, ctx: ToolContext): ToolOutput {
    throwIfAborted(ctx)
    warnOnce("log-read", `Reading session ${JSON.stringify(target)} failed: ${errText(err)}`)
    return fail(sessionStorageErrorText(target))
  }

  /** 授权后读整段原始行 */
  async function open(target: string, ctx: ToolContext): Promise<{ raw: unknown[] } | { out: ToolOutput }> {
    const denied = await authorize(target, ctx)
    if (denied) return { out: denied }
    return readWhole(target, ctx)
  }

  /** 读整段原始行（每 500 条查一次中止）；调用方已授权 */
  async function readWhole(
    target: string,
    ctx: ToolContext,
  ): Promise<{ raw: unknown[] } | { out: ToolOutput }> {
    throwIfAborted(ctx)
    const raw: unknown[] = []
    try {
      for await (const e of ctx.log.read(target)) {
        raw.push(e)
        if (raw.length % ABORT_CHECK_EVERY === 0) throwIfAborted(ctx)
      }
    } catch (err) {
      return { out: storageError(target, err, ctx) }
    }
    return { raw }
  }

  const listTool: Tool<ListArgs> = {
    name: SESSION_LIST_TOOL_NAME,
    description: SESSION_LIST_TOOL_DESCRIPTION,
    inputSchema: SESSION_LIST_INPUT_SCHEMA as unknown as Record<string, unknown>,
    validate: parseSessionListArgs,
    risk: "low",
    replayable: true,
    resultPolicy: { maxTokens: 2 * listLimit * SESSION_LIST_LINE_CHARS + 256, overflow: "spill" },
    async execute(args, ctx) {
      throwIfAborted(ctx)
      let page: unknown
      try {
        page = await src.list({
          sessionId: ctx.sessionId,
          ...(ctx.principal !== undefined ? { principal: ctx.principal } : {}),
          ...(args.cursor !== undefined ? { cursor: args.cursor } : {}),
          limit: listLimit,
          ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
        })
      } catch (err) {
        throwIfAborted(ctx)
        warnOnce("list", `source.list threw: ${errText(err)}`)
        return fail(LIST_SOURCE_FAILED_TEXT)
      }
      const checked = checkPage(page, listLimit)
      if (!checked) {
        warnOnce(
          "list-malformed",
          "source.list returned malformed data: expected { sessions: { id: non-empty string, ... }[], cursor?: string (at most 1024 characters) }",
        )
        return fail(LIST_MALFORMED_TEXT)
      }
      return ok(
        renderSessionList(checked.items, {
          currentSessionId: ctx.sessionId,
          ...(checked.cursor !== undefined ? { cursor: checked.cursor } : {}),
        }),
      )
    },
  }

  const readTool: Tool<ReadArgs> = {
    name: SESSION_READ_TOOL_NAME,
    description: SESSION_READ_TOOL_DESCRIPTION,
    inputSchema: SESSION_READ_INPUT_SCHEMA as unknown as Record<string, unknown>,
    validate: parseSessionReadArgs,
    risk: "low",
    replayable: true,
    // 页长硬上限 pageChars 字符；core 粗估非 ASCII 一字一 token，上界取 2 × pageChars + 256（与 skill_read 同理，踩坑 22 / 23）
    resultPolicy: { maxTokens: 2 * pageChars + 256, overflow: "spill" },
    async execute(args, ctx) {
      const opened = await open(args.sessionId, ctx)
      if ("out" in opened) return opened.out
      if (opened.raw.length === 0) return ok(sessionEmptyText(args.sessionId))
      const page = renderTranscript(transcriptOf(opened.raw, { registry }), {
        sessionId: args.sessionId,
        ...(args.fromSeq !== undefined ? { fromSeq: args.fromSeq } : {}),
        pageChars,
      })
      return ok(page.text)
    },
  }

  const recallTool: Tool<RecallArgs> = {
    name: SESSION_RECALL_TOOL_NAME,
    description: SESSION_RECALL_TOOL_DESCRIPTION,
    inputSchema: SESSION_RECALL_INPUT_SCHEMA as unknown as Record<string, unknown>,
    validate: parseSessionRecallArgs,
    risk: "low",
    replayable: true,
    resultPolicy: { maxTokens: 2 * pageChars + 256, overflow: "spill" },
    async execute(args, ctx) {
      const { sessionId, seq } = args
      const denied = await authorize(sessionId, ctx)
      if (denied) return denied
      // 定点读：先只读目标那一条，除工具调用 / 结果外都只凭它作答（与整段路径逐字等价，见 recall.ts）
      throwIfAborted(ctx)
      let line: unknown
      let empty = false
      try {
        line = await readOne(ctx, sessionId, seq)
        if (line === undefined) empty = (await ctx.log.tail(sessionId, 1)).length === 0
      } catch (err) {
        return storageError(sessionId, err, ctx)
      }
      if (empty) return fail(sessionEmptyText(sessionId))
      if (line === undefined)
        return fail(`No record with seq ${seq} in session ${JSON.stringify(sessionId)}.`)
      if (!recallNeedsWholeSession((line as { type: string }).type))
        return recaller.fromRaw(args, [line], ctx)
      // 工具调用 / 结果要配对：读整段（上面已授权，不再问一次 canRead）
      const opened = await readWhole(sessionId, ctx)
      if ("out" in opened) return opened.out
      if (opened.raw.length === 0) return fail(sessionEmptyText(sessionId))
      return recaller.fromRaw(args, opened.raw, ctx)
    },
  }

  const searchTool: Tool<SearchArgs> | undefined =
    src.search === undefined
      ? undefined
      : createSearchTool({
          source: src,
          registry,
          hitsShown: searchHitsShown,
          warnOnce,
          parse: parseSessionSearchArgs,
        })
  // session_search 只在宿主提供 search 时进工具表与同名守卫：没提供 search、自己有同名工具的宿主不会让整个模块停摆
  const tools = (
    searchTool ? [listTool, searchTool, readTool, recallTool] : [listTool, readTool, recallTool]
  ) as Tool[]
  // 任一名字被宿主或排在前面的 Socket 占用：整个模块不注册（工具与规则都不出），告警一次
  const registers = ownToolsGuard({ module: SESSIONS_SOCKET_NAME, factory: "sessions", tools, warn })

  return {
    name: SESSIONS_SOCKET_NAME,
    tools: (setup) => (registers(setup) ? tools : undefined),
    systemPrompt: (setup) =>
      registers(setup)
        ? sessionsRules(
            setup.tools.some((t) => t.name === RECALL_TOOL_NAME),
            searchTool !== undefined,
          )
        : undefined,
  }
}
