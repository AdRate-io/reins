/**
 * 事件 ⇄ TanStack `ModelMessage` 的翻译（角色只在这里出现 —— 宪法二）。
 *
 * 出口 `toModelMessages`：投影后的事件 → 交给 TanStack 适配器的 `providerMessages`，每条事件记一条落点。
 * TanStack 的 ModelMessage 只有 user / assistant / tool 三种角色、assistant 正文是单个字符串，所以：
 * - system_note 只能以 `<system_note kind=…>` 标签（core `systemNoteFrame`）包住走 user 角色（lossy，与降级层对不支持中途 system
 *   的模型同一做法）；非 system 信任的说明本来就只该走 user 位置，内层按信任进 relayed / untrusted 框（core `presentNote`）
 * - compaction 摘要走 user 文本（lossy），长相只经 core `presentCompaction`（只有 untrusted 时包框）
 * - 用户消息与工具结果的长相只经 core `presentUserMessage` / `presentParts` 按片段信任定（各包不再自己判 trust），用户消息另带框外的送达时刻
 * - 同一响应里多段 model_text 合成一个字符串（lossy，只在多段时）
 * - thinking 只在签名来自同一 provider/model 时回放；无签名或来源不同一律不下发（dropped），
 *   因为多数厂商会拒收无签名的 thinking 块，让适配器崩掉比丢一段思考更糟；前文变过的旧思考同样不下发（core `checkThinkingHistory`）
 * - 运维事件（审批、预算、暂停等）不下发（投影默认已过滤，这里兜底记 dropped）
 *
 * 入口 `importModelMessages`：客户端发来的 ModelMessage → 事件草稿，首次接入或续接新用户消息时用。
 * 每条草稿的 `provenance.ref` 是幂等键（`importRef`）：客户端消息自带 `id` 就用 id，否则用它在客户端数组里的位置；
 * `dedupeImportedUserMessages` 据此把网络重试重发的用户消息挡在日志外（R5）。
 */
import {
  bindsThinkingToHistory,
  type CoreEvent,
  checkThinkingHistory,
  type Event,
  type EventDraft,
  FRAME_ESCAPED_NOTE,
  HISTORY_DIGEST_KEY,
  type HistoryItem,
  type LandingRecord,
  type ModelRef,
  NOT_SYSTEM_TRUSTED_NOTE,
  presentCompaction,
  presentNote,
  presentParts,
  presentUserMessage,
  type ContentPart as ReinsPart,
  STALE_THINKING_NOTE,
  systemNoteFrame,
  type ToolCallPayload,
  type ToolSpec,
} from "@reinsjs/core"
import type { ModelMessage, ToolCall as TanstackToolCall } from "@tanstack/ai"
import { fromTanstackContent, partAsText, placeholderNoteOf, toTanstackContent } from "./content.js"

export interface ToModelMessagesOptions {
  /** 当前请求的模型；thinking 签名只对同一来源回放 */
  model: ModelRef
  /**
   * 信任框（core `presentParts` 的 `markers`）：relayed / untrusted 框与用户位置 system 片段的 `<system_note>`，与降级层同一份 core 函数。
   * 缺省 true；false 时一律不加信任框，说明外层的 `<system_note kind>` 是类别标签、不是信任框，照加
   */
  trustMarkers?: boolean
  /** 用户消息最前面加送达时刻 `[YYYY-MM-DD HH:MM UTC] `（取事件 `at`，不进信任框，与 `trustMarkers` 无关）。缺省 true；关掉后模型分不出隔了 5 分钟还是 3 天 */
  messageTimes?: boolean
  /**
   * 随消息一起发出的系统提示与工具表。给了、且型号会拿前文核对思考块时（core `bindsThinkingToHistory`），前文变过的旧思考不回放，
   * 并回 `historyDigest`；不给则不查——消息之外的部分变没变，这里看不出来。
   * `"unknown"`：引擎会换掉工具表、换成什么这里看不到（结构化输出的收尾请求），这类型号的旧思考一律不回放
   */
  history?: { systemPrompts: readonly unknown[]; tools: readonly ToolSpec[] } | "unknown"
}

export interface LoweredMessages {
  messages: ModelMessage[]
  landings: LandingRecord[]
  /** 本次请求的前文指纹，记给接下来这轮的思考 */
  historyDigest?: string
}

/** `<system_note kind="…">` 外框：core `systemNoteFrame` 的再导出（全库只此一种写法，本包不另写） */
export { systemNoteFrame as framedSystemNote }

/** TanStack 没有 system 角色：system 信任的说明也只能带标签走 user */
const NO_SYSTEM_ROLE_NOTE =
  "TanStack messages have no system role, so it is wrapped in a <system_note> tag and sent as user"

export const COMPACTION_PREFIX = "[Summary of earlier conversation]\n"

interface AssistantGroup {
  texts: string[]
  thinking: { content: string; signature?: string }[]
  toolCalls: TanstackToolCall[]
  /** 多段正文合并时要补记 lossy 的事件 */
  textEvents: Event[]
}

/**
 * 工具调用与结果之间不能插别的消息（Anthropic 要求 tool_result 紧跟 tool_use 所在的 assistant 之后），
 * 而日志里 pin / memory 等留痕、感知说明都可能落在 tool_call 与 tool_result 之间。翻译时把这段里的
 * user 角色说明后移到同批工具结果之后，落点记录里注明。
 */
const DEFERRED_NOTE =
  "moved after that batch of tool results (tool results must immediately follow their call)"

interface DeferredNote {
  msg: ModelMessage
  event: Event
  landing: string
  note: string
}

/** 事件 → TanStack ModelMessage[]（纯函数） */
export function toModelMessages(events: readonly Event[], opts: ToModelMessagesOptions): LoweredMessages {
  const first = messagesOnce(events, opts, new Set())
  if (!opts.history || !bindsThinkingToHistory(opts.model.id))
    return { messages: first.messages, landings: first.landings }
  const { digest, stale } =
    opts.history === "unknown"
      ? { digest: undefined, stale: [...first.thinking.values()].map((e) => e.id) }
      : checkThinkingHistory(historyOf(first.messages, first.thinking, opts.history))
  const { messages, landings } = stale.length > 0 ? messagesOnce(events, opts, new Set(stale)) : first
  return { messages, landings, ...(digest !== undefined ? { historyDigest: digest } : {}) }
}

/** 系统提示 + 工具表 + 消息 → 前文片段（core `checkThinkingHistory`）。各家适配器把 ModelMessage 拼成请求体，这里只认它的上一步 */
function* historyOf(
  messages: readonly ModelMessage[],
  thinking: ReadonlyMap<unknown, Event>,
  history: Exclude<ToModelMessagesOptions["history"], undefined | "unknown">,
): Generator<HistoryItem<string>> {
  yield { kind: "content", value: history.systemPrompts }
  yield {
    kind: "content",
    value: [...history.tools]
      .sort((a, b) => (a.name < b.name ? -1 : 1))
      .map((t) => [t.name, t.description, t.inputSchema]),
  }
  let previous: string | undefined
  for (const m of messages) {
    if (m.role === "assistant" && previous !== "assistant") yield { kind: "reply" }
    previous = m.role
    for (const t of m.thinking ?? []) {
      const e = thinking.get(t)
      const bound = e?.replay?.[HISTORY_DIGEST_KEY]
      yield { kind: "thinking", key: e?.id ?? "", boundTo: typeof bound === "string" ? bound : undefined }
    }
    yield { kind: "content", value: { ...m, thinking: undefined } }
  }
}

/** `stale`：前文已变、不再回放的思考事件 id */
function messagesOnce(
  events: readonly Event[],
  opts: ToModelMessagesOptions,
  stale: ReadonlySet<string>,
): { messages: ModelMessage[]; landings: LandingRecord[]; thinking: Map<unknown, Event> } {
  const thinking = new Map<unknown, Event>()
  const messages: ModelMessage[] = []
  const landings: LandingRecord[] = []
  let group: AssistantGroup | undefined
  /** 已下发 tool_call、还没见到结果的调用 id；非空时 user 角色说明要后移 */
  const awaiting = new Set<string>()
  const deferred: DeferredNote[] = []
  /** 信任框开关：只交给 core 的呈现函数，事件本身不动；转义过本框闭合时呈现结果带 escaped（落点记 lossy） */
  const present = { markers: opts.trustMarkers !== false }
  const times = opts.messageTimes !== false
  /** 落点 note：各原因按出现顺序以 "; " 连接 */
  const why = (...reasons: (string | false | undefined)[]): string => reasons.filter(Boolean).join("; ")

  const land = (e: Event, kind: LandingRecord["kind"], landing: string, note?: string) => {
    landings.push(
      note
        ? { eventId: e.id, type: e.type, kind, landing, note }
        : { eventId: e.id, type: e.type, kind, landing },
    )
  }
  const releaseDeferred = () => {
    for (const d of deferred) {
      messages.push(d.msg)
      land(d.event, "lossy", d.landing, `${d.note}; ${DEFERRED_NOTE}`)
    }
    deferred.length = 0
  }
  /** user 角色的说明：工具结果还没到齐就先攒着 */
  const note = (e: Event, msg: ModelMessage, landing: string, reason: string) => {
    if (awaiting.size > 0) {
      deferred.push({ msg, event: e, landing, note: reason })
      return
    }
    messages.push(msg)
    land(e, "lossy", landing, reason)
  }
  /** 新的 assistant 内容到来：这批调用的结果不会再来了（视图被切在了结果之前），后移的一切放出 */
  const settleAwaiting = () => {
    awaiting.clear()
    releaseDeferred()
  }
  const flush = () => {
    if (!group) return
    const g = group
    group = undefined
    if (g.texts.length === 0 && g.thinking.length === 0 && g.toolCalls.length === 0) return
    const msg: ModelMessage = { role: "assistant", content: g.texts.length > 0 ? g.texts.join("\n\n") : null }
    if (g.thinking.length > 0) msg.thinking = g.thinking
    if (g.toolCalls.length > 0) msg.toolCalls = g.toolCalls
    messages.push(msg)
    for (const c of g.toolCalls) awaiting.add(c.id)
    if (g.textEvents.length > 1)
      for (const e of g.textEvents)
        land(
          e,
          "lossy",
          "merged-text",
          "multiple text segments of one response are merged into a single string",
        )
    else for (const e of g.textEvents) land(e, "exact", "assistant-text")
  }
  const assistant = (): AssistantGroup => {
    if (!group) {
      settleAwaiting()
      group = { texts: [], thinking: [], toolCalls: [], textEvents: [] }
    }
    return group
  }

  for (const raw of events) {
    const e = raw as CoreEvent
    switch (e.type) {
      case "core.user_message": {
        flush()
        const c = presentUserMessage(e, { ...present, times })
        const msg: ModelMessage = { role: "user", content: toTanstackContent(c.parts) }
        const refNote = placeholderNoteOf(c.parts)
        // 工具结果还没到齐就来了用户消息（续跑带新输入、进程死亡后再发）：后移到同批结果之后，与 lowering-pi 同一规则
        if (awaiting.size > 0) {
          deferred.push({
            msg,
            event: e,
            landing: "user",
            note: why(
              "the user message sits between a tool call and its results",
              c.escaped && FRAME_ESCAPED_NOTE,
              refNote,
            ),
          })
          break
        }
        messages.push(msg)
        if (c.escaped || refNote) land(e, "lossy", "user", why(c.escaped && FRAME_ESCAPED_NOTE, refNote))
        else land(e, "exact", "user")
        break
      }

      case "core.model_text":
        assistant().texts.push(e.payload.text)
        assistant().textEvents.push(e)
        break

      case "core.model_thinking": {
        const r = (e.replay ?? {}) as { provider?: unknown; model?: unknown; thinkingSignature?: unknown }
        // 空串是厂商说完了却没给签名（千问），这条路径上按没有签名算
        const signature =
          typeof r.thinkingSignature === "string" && r.thinkingSignature !== ""
            ? r.thinkingSignature
            : undefined
        const sameOrigin = r.provider === opts.model.provider && r.model === opts.model.id
        if (stale.has(e.id)) {
          land(e, "dropped", "none", STALE_THINKING_NOTE)
        } else if (signature !== undefined && sameOrigin) {
          const block = { content: e.payload.text, signature }
          assistant().thinking.push(block)
          thinking.set(block, e)
          land(e, "exact", "thinking")
        } else if (signature !== undefined) {
          land(
            e,
            "dropped",
            "none",
            `the signature comes from ${String(r.provider)}/${String(r.model)}, but this request targets ${opts.model.provider}/${opts.model.id}, so it is not replayed`,
          )
        } else {
          land(e, "dropped", "none", "unsigned thinking is not sent (the provider would reject it)")
        }
        break
      }

      case "core.tool_call": {
        const r = (e.replay ?? {}) as { thoughtSignature?: unknown }
        const call: TanstackToolCall = {
          id: e.payload.toolCallId,
          type: "function",
          function: { name: e.payload.name, arguments: JSON.stringify(e.payload.args ?? {}) },
        }
        if (typeof r.thoughtSignature === "string") call.metadata = { thoughtSignature: r.thoughtSignature }
        assistant().toolCalls.push(call)
        land(e, "exact", "tool-call")
        break
      }

      case "core.tool_result": {
        flush()
        const c = presentParts(e, e.payload.content, "tool_result", present)
        const refNote = placeholderNoteOf(c.parts)
        const msg: ModelMessage = {
          role: "tool",
          toolCallId: e.payload.toolCallId,
          name: e.payload.name,
          content: toTanstackContent(c.parts),
        }
        if (e.payload.isError) {
          msg.error = textOf(c.parts)
          land(
            e,
            "lossy",
            "tool-error-field",
            why(
              "isError lands only in ModelMessage.error; whether the model is told is up to the adapter",
              c.escaped && FRAME_ESCAPED_NOTE,
              refNote,
            ),
          )
        } else if (c.escaped || refNote)
          land(e, "lossy", "tool", why(c.escaped && FRAME_ESCAPED_NOTE, refNote))
        else land(e, "exact", "tool")
        messages.push(msg)
        awaiting.delete(e.payload.toolCallId)
        if (awaiting.size === 0) releaseDeferred()
        break
      }

      case "core.system_note": {
        flush()
        // 内层按信任（system / principal 裸文本、model relayed 框、untrusted untrusted 框），外层 <system_note kind> 照加。
        // 落点说明按信任分：非 system 信任的说明即使有 system 角色也不该进（与降级层同一规则），system 信任的只因 TanStack 没有 system 角色
        const inner = presentNote(e, e.payload.text, present)
        note(
          e,
          { role: "user", content: systemNoteFrame(e, inner.text) },
          "user-role",
          why(
            e.trust === "system" ? NO_SYSTEM_ROLE_NOTE : NOT_SYSTEM_TRUSTED_NOTE,
            inner.escaped && FRAME_ESCAPED_NOTE,
          ),
        )
        break
      }

      case "core.compaction": {
        flush()
        const summary = presentCompaction(e, e.payload.summary, present)
        note(
          e,
          { role: "user", content: `${COMPACTION_PREFIX}${summary.text}` },
          "user-text",
          why("the summary is rendered as user-role text", summary.escaped && FRAME_ESCAPED_NOTE),
        )
        break
      }

      case "core.approval_request":
      case "core.approval_decision":
      case "core.run_paused":
      case "core.run_resumed":
      case "core.budget_usage":
      case "core.memory_op":
      case "core.handoff":
      case "core.tool_started":
      case "core.tools_bound":
      case "core.run_ended":
      case "core.media_omitted":
      case "core.error":
        land(e, "dropped", "none", "operational event, not sent (the default projection already filters it)")
        break

      default:
        land(raw, "dropped", "none", `no general landing for ${raw.type}`)
    }
  }
  flush()
  releaseDeferred()
  return { messages, landings, thinking }
}

function textOf(parts: readonly ReinsPart[]): string {
  return parts.map(partAsText).join("\n")
}

// ---- 入口：客户端历史 → 事件草稿 ----

export interface ImportOrigin {
  provider: string
  api: string
  model: string
}

export interface ImportedMessages {
  drafts: EventDraft[]
  /** 未能翻译的片段（类型名），供告警 */
  dropped: string[]
}

export interface ImportOptions {
  /**
   * `messages[0]` 在客户端完整消息数组里的下标。只导入末尾新消息时必须传，否则位置键会从 0 起算，
   * 与首次整段导入时的键撞上（撞上也只是多比一次内容，不会误删）
   */
  startIndex?: number
}

/** 导入来源标识（`provenance.source`） */
export const IMPORT_SOURCE = "tanstack-ai"

/**
 * 客户端消息的幂等键（R5），落在草稿的 `provenance.ref`：
 * - 客户端给了稳定 `id`（TanStack 持久化 / 水合会保留）→ `import:id:<id>`
 * - 没给 → `import:<index>`，index 是它在客户端完整消息数组里的位置。客户端每次都把整段历史连同新消息一起发来，
 *   数组只增不减，所以"同一位置 + 同一内容"就是同一条消息；客户端若自行裁剪历史，位置会漂，退化成不去重（今天的行为）
 */
export function importRef(message: ModelMessage, index: number): string {
  return message.id !== undefined && message.id !== "" ? `import:id:${message.id}` : `import:${index}`
}

/**
 * ModelMessage[] → 事件草稿。assistant 的 thinking 带签名时写进 replay（同 lowering-pi 的字段名），
 * tool 消息的工具名从前面的 toolCalls 反查；解析不了的入参原样存字符串。
 */
export function importModelMessages(
  messages: readonly ModelMessage[],
  origin: ImportOrigin,
  opts: ImportOptions = {},
): ImportedMessages {
  const drafts: EventDraft[] = []
  const dropped: string[] = []
  const names = new Map<string, string>()
  const startIndex = opts.startIndex ?? 0

  for (const [i, m] of messages.entries()) {
    const provenance = { source: IMPORT_SOURCE, ref: importRef(m, startIndex + i) }
    if (m.role === "user") {
      const c = fromTanstackContent(m.content)
      dropped.push(...c.dropped)
      drafts.push({ type: "core.user_message", actor: "user", payload: { content: c.parts }, provenance })
      continue
    }
    if (m.role === "assistant") {
      for (const t of m.thinking ?? []) {
        const replay: Record<string, unknown> = { ...origin }
        if (t.signature) replay.thinkingSignature = t.signature
        drafts.push({
          type: "core.model_thinking",
          actor: "model",
          payload: { text: t.content },
          replay,
          provenance,
        })
      }
      if (typeof m.content === "string" && m.content.length > 0)
        drafts.push({
          type: "core.model_text",
          actor: "model",
          payload: { text: m.content },
          replay: { ...origin },
          provenance,
        })
      else if (Array.isArray(m.content)) {
        const c = fromTanstackContent(m.content)
        dropped.push(...c.dropped)
        const text = c.parts.map((p) => (p.type === "text" ? p.text : "")).join("\n")
        if (text)
          drafts.push({
            type: "core.model_text",
            actor: "model",
            payload: { text },
            replay: { ...origin },
            provenance,
          })
      }
      for (const call of m.toolCalls ?? []) {
        names.set(call.id, call.function.name)
        const payload: ToolCallPayload = {
          toolCallId: call.id,
          name: call.function.name,
          args: parseArgs(call.function.arguments),
        }
        drafts.push({ type: "core.tool_call", actor: "model", payload, replay: { ...origin }, provenance })
      }
      continue
    }
    if (m.role === "tool" && m.toolCallId) {
      const c = fromTanstackContent(m.content)
      dropped.push(...c.dropped)
      const name = names.get(m.toolCallId) ?? m.name ?? "unknown"
      drafts.push({
        type: "core.tool_result",
        actor: "tool",
        provenance: { source: name, ref: "tanstack-ai:import" },
        payload: { toolCallId: m.toolCallId, name, content: c.parts, isError: typeof m.error === "string" },
      })
    }
  }
  return { drafts, dropped }
}

/** 工具入参字符串 → JSON 值；解析失败原样存字符串（日志存模型给的原样，校验在执行前做） */
export function parseArgs(raw: string): unknown {
  const s = raw.trim()
  if (s === "") return {}
  try {
    return JSON.parse(s)
  } catch {
    return raw
  }
}

/**
 * 找出客户端这次新带来的用户消息：末尾连续的 user 消息（最后一条 assistant / tool 之后的）。
 * TanStack 客户端每次把整段历史连同新输入一起发来，历史部分日志里已经有了，只有这一截是新的。
 */
export function trailingUserMessages(messages: readonly ModelMessage[]): ModelMessage[] {
  let i = messages.length
  while (i > 0 && messages[i - 1]?.role === "user") i--
  return messages.slice(i)
}

export interface DedupedDrafts {
  drafts: EventDraft[]
  /** 被判定为重发而跳过的用户消息条数 */
  skipped: number
}

/**
 * 导入前去重（R5）：草稿里的 `core.user_message` 若在日志里已有同源（`tanstack-ai`）、同幂等键、
 * 且内容逐字相同的一条，就是网络重试 / 客户端重放带来的重发，跳过不入日志。
 *
 * 键相同但内容不同一律当新消息导入——位置键在客户端裁剪历史后会漂到别的消息上，宁可多记一条也不能丢用户说过的话。
 * 内容比对用 `JSON.stringify`：两边都出自同一个翻译函数（键序一致），且 pg 侧刻意用 `json` 不用 `jsonb`（不重排键序），
 * 比不上的后果只是退化成不去重。非 user 草稿（整段接管时的 assistant / tool）原样放行，它们只在日志为空时才会被导入。
 */
export function dedupeImportedUserMessages(
  drafts: readonly EventDraft[],
  timeline: readonly Event[],
): DedupedDrafts {
  const seen = new Map<string, string>()
  for (const e of timeline) {
    if (
      e.type !== "core.user_message" ||
      e.provenance?.source !== IMPORT_SOURCE ||
      e.provenance.ref === undefined
    )
      continue
    seen.set(e.provenance.ref, JSON.stringify((e.payload as { content: unknown }).content))
  }
  let skipped = 0
  const kept: EventDraft[] = []
  for (const d of drafts) {
    const ref = d.provenance?.ref
    if (d.type === "core.user_message" && ref !== undefined) {
      const prior = seen.get(ref)
      if (prior !== undefined && prior === JSON.stringify((d.payload as { content: unknown }).content)) {
        skipped++
        continue
      }
    }
    kept.push(d)
  }
  return { drafts: kept, skipped }
}
