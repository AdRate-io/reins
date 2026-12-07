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
 * 被读的会话必须在同一个 EventLog 里（`ctx.log`）。三件工具的结果都是缺省 untrusted：读回来的是"看资料"，不是新指令。
 * 每次翻页、取回都读一遍整段日志（含内联 base64），长会话翻完是 O(n²)——v1 接受。
 */
import {
  type ContentPart,
  createCoreRegistry,
  digestArgs,
  type Event,
  isAddressableSessionId,
  isEventShell,
  type Principal,
  renderToolReference,
  type Socket,
  StoreError,
  type Tool,
  type ToolContext,
  type ToolReferencePart,
  type Transcript,
  type TranscriptCall,
  transcriptOf,
} from "@reinsjs/core"
import { RECALL_TOOL_NAME } from "../compact/rules.js"
import { ownToolsGuard } from "../shared/own-tools.js"
import { isTextMime } from "../spill/spill.js"
import { renderSessionList, renderTranscript, type SessionListItem } from "./render.js"
import {
  DEFAULT_SESSIONS_LIST_LIMIT,
  DEFAULT_SESSIONS_PAGE_CHARS,
  LIST_MALFORMED_TEXT,
  LIST_SOURCE_FAILED_TEXT,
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
  sessionEmptyText,
  sessionNotFoundText,
  sessionStorageErrorText,
  sessionsRules,
} from "./rules.js"
import { MIN_BODY_ROOM, shownSessionId, toolNameOf } from "./text.js"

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
interface RecallArgs {
  sessionId: string
  seq: number
  start?: number
}

type ToolOutput = { content: ContentPart[]; isError: boolean }
const ok = (text: string): ToolOutput => ({ content: [{ type: "text", text }], isError: false })
const fail = (text: string): ToolOutput => ({ content: [{ type: "text", text }], isError: true })

const isObject = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null
const isPosInt = (x: unknown): x is number => typeof x === "number" && Number.isInteger(x) && x >= 1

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

/** 中止检查：已中止就抛 signal.reason，由循环按既有口径收尾 */
function throwIfAborted(ctx: ToolContext): void {
  if (ctx.signal?.aborted) throw ctx.signal.reason
}

/** 宿主列表返回值 → 已校验的条目；不合规返回 undefined。多给的按 limit 截掉，可选字段类型不对就忽略该字段 */
function checkPage(page: unknown, limit: number): { items: SessionListItem[]; cursor?: string } | undefined {
  if (!isObject(page) || !Array.isArray(page.sessions)) return undefined
  if (
    page.cursor !== undefined &&
    (typeof page.cursor !== "string" || page.cursor.length > SESSION_CURSOR_MAX)
  )
    return undefined
  const items: SessionListItem[] = []
  for (const s of page.sessions) {
    if (!isObject(s) || typeof s.id !== "string" || s.id === "") return undefined
    const item: SessionListItem = { id: s.id }
    if (typeof s.title === "string") item.title = s.title
    if (typeof s.summary === "string") item.summary = s.summary
    if (typeof s.startedAt === "number" && Number.isFinite(s.startedAt)) item.startedAt = s.startedAt
    if (typeof s.lastActiveAt === "number" && Number.isFinite(s.lastActiveAt))
      item.lastActiveAt = s.lastActiveAt
    if (typeof s.status === "string") item.status = s.status
    items.push(item)
  }
  const cursor = typeof page.cursor === "string" && page.cursor !== "" ? page.cursor : undefined
  return { items: items.slice(0, limit), ...(cursor !== undefined ? { cursor } : {}) }
}

/** 取回时把内容片段展平成文本：文本原样，媒体换占位（不跨会话带字节），工具定义引用用 core 唯一写法展开 */
function flattenForRecall(content: unknown): string {
  if (!Array.isArray(content)) return ""
  const out: string[] = []
  for (const part of content) {
    if (!isObject(part)) continue
    const type = part.type
    if (type === "text") {
      if (typeof part.text === "string") out.push(part.text)
    } else if (type === "image" || type === "video" || type === "audio") {
      out.push(`[${type} omitted: media is not carried across sessions]`)
    } else if (
      type === "tool_reference" &&
      typeof part.name === "string" &&
      typeof part.description === "string" &&
      isObject(part.inputSchema)
    ) {
      out.push(renderToolReference(part as unknown as ToolReferencePart))
    } else {
      out.push(`[${typeof type === "string" ? JSON.stringify(type) : "unknown"} part omitted]`)
    }
  }
  return out.join("\n")
}

/**
 * 不截断代理对：切点落在高位代理之后就往前挪一位；挪了会不前进（`end - 1 <= start`）就往后挪一位、把整对带上——
 * 每段至少前进一个字符，续读不会原地踏步
 */
function safeEnd(text: string, start: number, end: number): number {
  if (end <= start) end = start + 1
  if (end >= text.length) return text.length
  const c = text.charCodeAt(end - 1)
  if (c < 0xd800 || c > 0xdbff) return end
  return end - 1 > start ? end - 1 : end + 1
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
  const errText = (err: unknown) => (err instanceof Error ? err.message : String(err))
  const registry = createCoreRegistry()

  /**
   * read / recall 共用的授权与读取。顺序：本会话直接放行（不问宿主、不过 id 校验）→ id 不合规当不存在 → 问宿主（只认字面 true，
   * 抛错当不存在并告警）→ 读原始行（每 500 条查一次中止；存储抛错单独一句，不并进不存在）。
   */
  async function open(target: string, ctx: ToolContext): Promise<{ raw: unknown[] } | { out: ToolOutput }> {
    if (target !== ctx.sessionId) {
      if (!isAddressableSessionId(target)) return { out: fail(sessionNotFoundText(target)) }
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
        return { out: fail(sessionNotFoundText(target)) }
      }
      if (allowed !== true) return { out: fail(sessionNotFoundText(target)) }
    }
    throwIfAborted(ctx)
    const raw: unknown[] = []
    try {
      for await (const e of ctx.log.read(target)) {
        raw.push(e)
        if (raw.length % ABORT_CHECK_EVERY === 0) throwIfAborted(ctx)
      }
    } catch (err) {
      throwIfAborted(ctx)
      warnOnce("log-read", `Reading session ${JSON.stringify(target)} failed: ${errText(err)}`)
      return { out: fail(sessionStorageErrorText(target)) }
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
      const opened = await open(args.sessionId, ctx)
      if ("out" in opened) return opened.out
      if (opened.raw.length === 0) return fail(sessionEmptyText(args.sessionId))
      return recallOne(args, opened.raw, ctx)
    },
  }

  /** 在已授权的原始行里按 seq 找一条，过 transcriptOf 的同一套升级与守卫，展平、分段 */
  async function recallOne(args: RecallArgs, raw: readonly unknown[], ctx: ToolContext): Promise<ToolOutput> {
    const { seq, sessionId } = args
    const id = JSON.stringify(sessionId)
    /** 表头里显示的 id 截到 80 字（表头有界，分段才有正文空间） */
    const shownId = shownSessionId(sessionId)
    const line = raw.find((r): r is Event => isEventShell(r) && r.seq === seq)
    if (!line) return fail(`No record with seq ${seq} in session ${id}.`)
    const transcript: Transcript = transcriptOf(raw, { registry })
    const rowAt = transcript.rows.find((r) => r.seq === seq)
    if (rowAt?.kind === "unreadable") return fail(`seq ${seq} could not be read by this version.`)
    const calls = transcript.rows.flatMap((r): TranscriptCall[] => (r.kind === "tools" ? r.calls : []))
    const otherType = () =>
      fail(
        `seq ${seq} is a ${line.type.replace(/^core\./, "")} record; ${SESSION_RECALL_TOOL_NAME} returns user messages, replies, tool results and handoff summaries.`,
      )

    let header: string
    let body: string
    switch (line.type) {
      case "core.tool_call": {
        const call = calls.find((c) => c.seq === seq)
        if (!call) return fail(`seq ${seq} could not be read by this version.`)
        return fail(
          call.resultSeq !== undefined
            ? `seq ${seq} is a tool call; its result is seq ${call.resultSeq}.`
            : `seq ${seq} is a tool call with no result yet.`,
        )
      }
      case "core.system_note":
        // 只有交接开场摘要可取回（transcriptOf 认出的 handoff_in）；其它说明不是"对话"，在过注册表之前就答
        if (rowAt?.kind !== "handoff_in") return otherType()
        break
      case "core.user_message":
      case "core.model_text":
      case "core.handoff":
      case "core.tool_result":
        break
      default:
        return otherType()
    }
    // 白名单类型且 transcriptOf 读得出：这里再过一次注册表拿升级后的载荷
    const p = registry.read(line).payload as Record<string, unknown>
    switch (line.type) {
      case "core.user_message":
        header = `[Recalled user message seq ${seq} from session ${shownId}. Original content follows verbatim.]`
        body = flattenForRecall(p.content)
        break
      case "core.model_text":
        header = `[Recalled assistant reply seq ${seq} from session ${shownId}. Original content follows verbatim.]`
        body = String(p.text)
        break
      case "core.handoff":
        header = `[Recalled handoff seq ${seq} from session ${shownId}. Original content follows verbatim.]`
        body = [
          `Summary:\n${String(p.summary)}`,
          ...(typeof p.triggerMessage === "string" ? [`Trigger message:\n${p.triggerMessage}`] : []),
          ...(typeof p.reason === "string" ? [`Reason:\n${p.reason}`] : []),
        ].join("\n\n")
        break
      case "core.system_note":
        header = `[Recalled handoff summary seq ${seq} from session ${shownId}. Original content follows verbatim.]`
        body = `Summary:\n${String(p.text)}`
        break
      default: {
        // core.tool_result
        const call = calls.find((c) => c.resultSeq === seq)
        const name = call?.name ?? (typeof p.name === "string" ? p.name : "")
        const head = `${toolNameOf(name)}(${digestArgs(call?.args, 200)})`
        const spilled =
          isObject(p.spilled) && typeof p.spilled.blobId === "string" ? p.spilled.blobId : undefined
        if (spilled !== undefined) {
          const stored = await readSpilled(spilled, ctx, { sessionId, seq, head })
          if ("out" in stored) return stored.out
          // 读到的原件在前，原 content 里的非文本片段（spill 留下的图片等）展平后接在后面
          const rest = Array.isArray(p.content)
            ? p.content.filter((x) => !isObject(x) || x.type !== "text")
            : []
          body = [stored.text, ...(rest.length > 0 ? [flattenForRecall(rest)] : [])].join("\n")
        } else body = flattenForRecall(p.content)
        header = `[Recalled tool result seq ${seq} from session ${shownId}: ${head}${p.isError === true ? " (the tool reported an error)" : ""}. Original output follows verbatim.]`
      }
    }
    return chunk(header, body, args)
  }

  /** 外溢原件：直接从 BlobStore 读（会话已授权，原件就是它引用的那个 blob） */
  async function readSpilled(
    blobId: string,
    ctx: ToolContext,
    where: { sessionId: string; seq: number; head: string },
  ): Promise<{ text: string } | { out: ToolOutput }> {
    const { sessionId, seq, head } = where
    const what = `The full output of seq ${seq} ${head} was stored as blob ${JSON.stringify(blobId)}`
    if (!ctx.blobs) return { out: fail(`${what}, but no blob store is available here.`) }
    try {
      const { bytes, meta } = await ctx.blobs.get(blobId)
      if (!isTextMime(meta.mime))
        return { out: fail(`${what}; it is binary (${meta.mime}) and cannot be shown.`) }
      return { text: new TextDecoder("utf-8").decode(bytes) }
    } catch (err) {
      throwIfAborted(ctx)
      if (err instanceof StoreError && err.code === "not_found")
        return { out: fail(`${what}; it has been deleted.`) }
      warnOnce("blob-read", `Reading blob ${JSON.stringify(blobId)} failed: ${errText(err)}`)
      return { out: fail(sessionStorageErrorText(sessionId)) }
    }
  }

  /** 按 start 切一段：整段（含表头与续读提示）不超过 pageChars */
  function chunk(header: string, body: string, args: RecallArgs): ToolOutput {
    const start = args.start ?? 0
    const total = body.length
    if (start > 0 && start >= total) return fail(`start ${start} is past the end (length ${total}).`)
    const fullCont = (m: number) =>
      `[Continue: ${SESSION_RECALL_TOOL_NAME}({ "sessionId": ${JSON.stringify(args.sessionId)}, "seq": ${args.seq}, "start": ${m} })]`
    const shortCont = (m: number) =>
      `[Continue: ${SESSION_RECALL_TOOL_NAME} with the same sessionId and seq, "start": ${m}]`
    const range = (a: number, b: number) => ` Showing characters ${a}–${b} of ${total}.`
    const whole = start === 0 && `${header}\n${body}`.length <= pageChars
    if (whole) return ok(`${header}\n${body}`)
    // 预留按最长的可能（偏移不超过 total）；带原样 id 的续读提示挤得正文不足 MIN_BODY_ROOM 时退成短句
    const roomWith = (c: (m: number) => string) =>
      pageChars - (header.length + range(total, total).length + 1 + 1 + c(total).length)
    const cont = roomWith(fullCont) >= MIN_BODY_ROOM ? fullCont : shortCont
    const room = Math.max(1, roomWith(cont))
    const end = safeEnd(body, start, Math.min(total, start + room))
    const piece = body.slice(start, end)
    const shownHeader = header.replace(/\]$/, `${range(start, end)}]`)
    return ok(end < total ? `${shownHeader}\n${piece}\n${cont(end)}` : `${shownHeader}\n${piece}`)
  }

  const tools = [listTool, readTool, recallTool] as Tool[]
  // 三个名字任一被宿主或排在前面的 Socket 占用：整个模块不注册（工具与规则都不出），告警一次
  const registers = ownToolsGuard({ module: SESSIONS_SOCKET_NAME, factory: "sessions", tools, warn })

  return {
    name: SESSIONS_SOCKET_NAME,
    tools: (setup) => (registers(setup) ? tools : undefined),
    systemPrompt: (setup) =>
      registers(setup) ? sessionsRules(setup.tools.some((t) => t.name === RECALL_TOOL_NAME)) : undefined,
  }
}
