/**
 * 事件 → pi-ai Context（三角色 Message[] + tools + systemPrompt），并逐条记录落点。
 *
 * 分组规则：连续的 model 事件（thinking / text / tool_call）合成一条 AssistantMessage，
 * 遇到任何非 model 事件就收口。AssistantMessage 需要 api/provider/model 才能让 pi-ai 判断
 * "这段 thinking 是不是本模型产的、能不能回放"，这些信息在事件产出时记在 replay 里。
 */
import type {
  AssistantMessage,
  Context,
  Message,
  TextContent,
  ThinkingContent,
  Tool,
  ToolCall,
} from "@earendil-works/pi-ai"
import {
  bindsThinkingToHistory,
  type ContentPart,
  type CoreEvent,
  checkThinkingHistory,
  type Event,
  FRAME_ESCAPED_NOTE,
  HISTORY_DIGEST_KEY,
  type HistoryItem,
  isImageRef,
  isSupportedImageMime,
  type LandingRecord,
  type LoweringCapabilities,
  NOT_SYSTEM_TRUSTED_NOTE,
  type PresentOptions,
  presentCompaction,
  presentNote,
  presentParts,
  presentUserMessage,
  renderToolReference,
  STALE_THINKING_NOTE,
  type SystemNotePayload,
  systemNoteFrame,
  type ToolSpec,
  unsupportedImageText,
} from "@reinsjs/core"
import {
  EMPTY_USER_NOTE,
  IMAGE_OMITTED_NOTE,
  IMAGE_UNAVAILABLE_NOTE,
  IMAGE_UNSUPPORTED_NOTE,
  MEDIA_PLACEHOLDER_NOTE,
} from "./loss-matrix.js"
import type { PiModel } from "./models.js"
import { markSystemNote, midSystemSlotFollowsUser, midSystemSlotOf, SYSTEM_NOTE_MARK } from "./system-note.js"

/** 模型事件 replay 里记录的来源，产出与回放两头共用 */
export interface ModelOrigin {
  provider: string
  api: string
  model: string
}

export interface ThinkingReplay extends Partial<ModelOrigin> {
  thinkingSignature?: string
  redacted?: boolean
}
export interface TextReplay extends Partial<ModelOrigin> {
  textSignature?: string
}
export interface ToolCallReplay extends Partial<ModelOrigin> {
  thoughtSignature?: string
  namespace?: string
}

const ZERO_USAGE: AssistantMessage["usage"] = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
}

/** pi-ai 0.85.1 没有视频 / 音频内容，这两种片段一律换占位并记 lossy（2026-11-05 视频音频方案） */
const MEDIA_NOTE = MEDIA_PLACEHOLDER_NOTE

function mediaPlaceholder(p: Extract<ContentPart, { type: "video" | "audio" }>): string {
  const sec =
    p.durationSec === undefined
      ? ""
      : `, ${Number.isInteger(p.durationSec) ? p.durationSec : p.durationSec.toFixed(1)} s`
  return `[${p.type} omitted: this model does not accept ${p.type} (${p.mime}${sec})]`
}

/**
 * 未换回的图片引用的占位（2026-11-24 媒体引用方案）：循环在调降级层前已把视野内的引用换回内联，
 * 只有 blob 不在了（被清理、没配 BlobStore）才以引用形态到这里。与 fetch 版同一句
 */
const IMAGE_UNAVAILABLE = "[image unavailable]"

/**
 * 模型不收图时的占位（全库审查 2026-11-25 #34）。不交给 pi-ai：它的 downgradeUnsupportedImages 会静默换成
 * 自己的一句、落点却还是 exact。文案与 lowering-fetch 逐字一致
 */
const IMAGE_OMITTED = "[image omitted: this model does not accept images]"

function toPiContent(
  parts: readonly ContentPart[],
  capabilities: LoweringCapabilities,
): {
  content: (TextContent | { type: "image"; data: string; mimeType: string })[]
  /** 有片段被换成占位时的落点说明（模型不收的图片、视频 / 音频、未换回的图片引用、白名单外的图片）；没有为 undefined */
  mediaNote: string | undefined
} {
  let mediaDropped = false
  let unavailable = false
  let imageOmitted = false
  let badMime = false
  const content = parts.map((p): TextContent | { type: "image"; data: string; mimeType: string } => {
    switch (p.type) {
      case "text":
        return { type: "text", text: p.text }
      // 工具引用段（L1）：pi-ai 的请求整形改不了，没有 defer_loading 落点，展开成文本
      case "tool_reference":
        return { type: "text", text: renderToolReference(p) }
      case "image":
        if (isImageRef(p)) {
          unavailable = true
          return { type: "text", text: IMAGE_UNAVAILABLE }
        }
        if (!capabilities.images) {
          imageOmitted = true
          return { type: "text", text: IMAGE_OMITTED }
        }
        // 白名单之前写进日志的图片（svg、错标 mime）：照发厂商 400、每轮回放会话卡死；落 core 同一句说明
        // 与 fetch 版同口径（全库审查 2026-11-25 追加项）
        if (!isSupportedImageMime(p.mime)) {
          badMime = true
          return { type: "text", text: unsupportedImageText(p.mime) }
        }
        return { type: "image", data: p.data, mimeType: p.mime }
      case "video":
      case "audio":
        mediaDropped = true
        return { type: "text", text: mediaPlaceholder(p) }
      default: {
        const _exhaustive: never = p
        return _exhaustive
      }
    }
  })
  const notes = [
    imageOmitted ? IMAGE_OMITTED_NOTE : undefined,
    mediaDropped ? MEDIA_NOTE : undefined,
    unavailable ? IMAGE_UNAVAILABLE_NOTE : undefined,
    badMime ? IMAGE_UNSUPPORTED_NOTE : undefined,
  ]
  const mediaNote = notes.filter(Boolean).join("; ")
  return { content, mediaNote: mediaNote.length > 0 ? mediaNote : undefined }
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v)
}

function originOf(replay: Record<string, unknown> | undefined, fallback: PiModel): ModelOrigin {
  const r = (replay ?? {}) as Partial<ModelOrigin>
  return {
    provider: typeof r.provider === "string" ? r.provider : fallback.provider,
    api: typeof r.api === "string" ? r.api : fallback.api,
    model: typeof r.model === "string" ? r.model : fallback.id,
  }
}

function sameOrigin(a: ModelOrigin, b: ModelOrigin): boolean {
  return a.provider === b.provider && a.api === b.api && a.model === b.model
}

const TEXT_SIGNATURE_NOTE =
  "the message id and phase recorded with this text are not replayed for another model"
const NAMESPACE_NOTE = "the tool namespace is not replayed for another model"

const DEFERRED_NOTE =
  "moved after that batch of tool results (tool results must immediately follow their call)"

export interface ToContextInput {
  events: readonly Event[]
  tools?: readonly ToolSpec[]
  model: PiModel
  capabilities: LoweringCapabilities
  systemPrompt?: string
  /**
   * 信任框（core `presentParts` / `presentNote` / `presentCompaction` 定长相）：untrusted 进 untrusted 框、model 进 relayed 框、
   * 用户位置的 system 片段进 `<system_note>`。缺省 true；false 映射成 `{ markers: false }`，一律不加信任框（宿主自担风险），
   * 但说明外层的 `<system_note kind>` 是类别标签、不是信任框，system 角色与 user 位置都照加
   */
  trustMarkers?: boolean
  /** 用户消息最前面加送达时刻 `[YYYY-MM-DD HH:MM UTC] `（取事件 `at`，不进信任框，与 `trustMarkers` 无关）。缺省 true；关掉后模型分不出隔了 5 分钟还是 3 天 */
  messageTimes?: boolean
  /**
   * 中途 system 说明的内部标记（发出前由 onPayload 改写时按它认）。PiAiLowering 每个请求传一枚 `newSystemNoteMark()`；
   * 缺省静态 `SYSTEM_NOTE_MARK`，只供独立调用——此时用户文本以它开头会被当成说明（全库审查 2026-11-25 #3）
   */
  systemNoteMark?: string
  /** 这个模型会不会拿前文核对思考块；缺省按型号 id 判（core `bindsThinkingToHistory`） */
  bindsThinkingToHistory?: boolean
}

interface MidSystemNote {
  msg: Message
  event: Event
  kind: SystemNotePayload["kind"]
  /**
   * 内层（不含标记、不含类别标签）；只有 system 信任的说明走中途 system，内层原样。退回 user 时由
   * `fallBackMisplacedNotes` 再套 `systemNoteFrame`——存已套标签的会套两层
   */
  text: string
}

const MISPLACED_NOTE =
  "no user turn precedes the note's place (it would follow the model's answer), and Anthropic rejects a mid-conversation system message there, so it is wrapped in a <system_note> tag and sent with the user role"

/**
 * pi-ai 0.85.1 `anthropic-messages.js` convertMessages 发出时整条丢掉的 user：字符串 trim 后为空；
 * 数组里过滤掉空白 text 块后什么都不剩（图片块保留）。只用于中途 system 的落点预判，与上游行为逐条对齐。
 */
function droppedOnAnthropicWire(m: Message): boolean {
  if (m.role !== "user") return false
  if (typeof m.content === "string") return m.content.trim().length === 0
  return m.content.every((b) => b.type === "text" && b.text.trim().length === 0)
}

/**
 * Anthropic 中途 system 的落点预判（全库审查 2026-11-25 #32）：发出前的改写只能把说明挪到下一条 assistant 之前或末尾，
 * 落点前一条若是 assistant（上个 run 以纯文本收尾、新 run 只带说明；说明夹在两段 assistant 之间）厂商 400，
 * 而日志只追加、每轮整段回放，会一直 400。这里用改写同一个归位函数预判，不合法的就地换成带标签的 user、落点改记
 * lossy(user-role)——与 lowering-fetch 的 Anthropic 线同一取向。按时间线顺序逐条判：退回 user 的说明成为普通
 * user 消息，后面同一落点的说明就紧跟它、可以照常走 system，与改写时看到的请求体一致。
 * 预判用的 body 必须与线上一致：pi-ai 0.85.1 的 Anthropic convertMessages 会整条丢掉纯空白的 user（字符串 trim 后为空，
 * 或数组里没有图片、text 块全是空白），这类消息预判时一并排除（`droppedOnAnthropicWire`），否则"说明前面是 user"
 * 判为合法、线上前一条却是 assistant（全库审查 2026-11-25 返修 R1；`" "` 经 HTTP 字符串 input 就能进来）。
 */
function fallBackMisplacedNotes(
  messages: Message[],
  landings: LandingRecord[],
  notes: readonly MidSystemNote[],
): void {
  const marked = new Set<Message>(notes.map((n) => n.msg))
  // 线上会出现的非说明消息（说明本身以标记开头、不是空白，不会被 pi-ai 丢）
  const onWire = (m: Message): boolean => !marked.has(m) && !droppedOnAnthropicWire(m)
  for (const n of notes) {
    const idx = messages.indexOf(n.msg)
    if (idx === -1) continue
    const body = messages.filter(onWire)
    const afterIndex = messages.slice(0, idx).filter(onWire).length
    if (midSystemSlotFollowsUser(body, midSystemSlotOf(body, afterIndex))) continue
    marked.delete(n.msg)
    messages[idx] = { ...n.msg, content: systemNoteFrame(n.kind, n.text) } as Message
    const rec = landings.find((l) => l.eventId === n.event.id)
    if (rec) {
      rec.kind = "lossy"
      rec.landing = "user-role"
      rec.note = rec.note ? `${MISPLACED_NOTE}; ${rec.note}` : MISPLACED_NOTE
    }
  }
}

export function eventsToContext(input: ToContextInput): {
  context: Context
  landings: LandingRecord[]
  /** 本次请求的前文指纹，记给接下来这轮的思考；型号不核对前文时没有 */
  historyDigest?: string
} {
  const first = contextOnce(input, new Set())
  const { id, api } = input.model
  const binds = api === "anthropic-messages" && (input.bindsThinkingToHistory ?? bindsThinkingToHistory(id))
  if (!binds) return { context: first.context, landings: first.landings }
  const { digest, stale } = checkThinkingHistory(
    historyOf(first.context, first.thinking, input.systemNoteMark ?? SYSTEM_NOTE_MARK),
  )
  // 去掉过期思考要重组一遍：只有思考的那轮会整条消失，说明的归位跟着变
  const { context, landings } = stale.length > 0 ? contextOnce(input, new Set(stale)) : first
  return { context, landings, historyDigest: digest }
}

/** 依赖的 pi-ai 版本，算进指纹：换版本可能换请求体的写法，而那一步在指纹之后、看不见。与 package.json 一致由用例锁住 */
export const PI_AI_VERSION = "0.85.1"

/**
 * pi-ai Context → 前文片段（core `checkThinkingHistory`）。在 Context 上算而不在真正的请求体上算：落点要在 toRequest 就定下，
 * 而请求体由 pi-ai 在发出时才拼——同一版本下两者一一对应。每请求随机的说明标记换成固定值，时间戳与用量不进请求体、不算。
 */
function* historyOf(
  context: Context,
  thinking: ReadonlyMap<unknown, Event>,
  mark: string,
): Generator<HistoryItem<string>> {
  yield { kind: "content", value: [PI_AI_VERSION, context.systemPrompt ?? ""] }
  yield {
    kind: "content",
    value: [...(context.tools ?? [])].sort((a, b) => (a.name < b.name ? -1 : 1)),
  }
  let previous: string | undefined
  for (const m of context.messages) {
    if (m.role === "assistant" && previous !== "assistant") yield { kind: "reply" }
    previous = m.role
    if (typeof m.content === "string") {
      const isNote = m.content.startsWith(mark)
      yield { kind: "content", value: [m.role, isNote, isNote ? m.content.slice(mark.length) : m.content] }
      continue
    }
    if (m.role === "toolResult") yield { kind: "content", value: [m.role, m.toolCallId, m.isError] }
    for (const b of m.content) {
      const e = thinking.get(b)
      if (!e) {
        yield { kind: "content", value: [m.role, b] }
        continue
      }
      const bound = e.replay?.[HISTORY_DIGEST_KEY]
      yield { kind: "thinking", key: e.id, boundTo: typeof bound === "string" ? bound : undefined }
    }
  }
}

/** `stale`：前文已变、不再回放的思考事件 id */
function contextOnce(
  input: ToContextInput,
  stale: ReadonlySet<string>,
): {
  context: Context
  landings: LandingRecord[]
  /** 带签名原样回放的思考块 → 它的事件（会被 pi-ai 降成正文的不在内，按普通内容算） */
  thinking: Map<unknown, Event>
} {
  const { model, capabilities } = input
  const thinking = new Map<unknown, Event>()
  const target: ModelOrigin = { provider: model.provider, api: model.api, model: model.id }
  const isAnthropic = model.api === "anthropic-messages"
  const present: PresentOptions = { markers: input.trustMarkers !== false }
  const times = input.messageTimes !== false
  const messages: Message[] = []
  const landings: LandingRecord[] = []

  let group: { origin: ModelOrigin; content: AssistantMessage["content"]; at: number } | null = null
  /**
   * 已下发 tool_call、结果还没到的调用 id。Anthropic 要求同一批 tool_result 紧跟在 tool_use 所在的 assistant 之后、
   * 连成一条 user，中间不能插别的消息；而日志里 pin / memory 留痕的说明、感知说明都可能落在两条 tool_result 之间
   * （并行工具时 ctx.emit 的草稿排在各自结果之前），用户也可能在结果回来之前插话（续跑带新 input、进程死亡后再发消息）。
   * 所以结果没到齐时，说明、摘要与用户消息先攒着，到齐后再放出（落点备注说明后移）。时间线本身如实保留插话的位置。
   */
  const awaiting = new Set<string>()
  /** Anthropic 线上要改写成中途 system 的说明（按时间线顺序），收尾时预判归位、落不到 user 之后的退回 user */
  const midSystemNotes: MidSystemNote[] = []
  const deferred: {
    msg: Message
    event: Event
    kind: LandingRecord["kind"]
    landing: string
    note?: string
  }[] = []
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
      land(d.event, d.kind, d.landing, d.note ? `${d.note}; ${DEFERRED_NOTE}` : DEFERRED_NOTE)
    }
    deferred.length = 0
  }
  /** 说明 / 摘要类消息：工具结果还没到齐就先攒着 */
  const note = (e: Event, msg: Message, kind: LandingRecord["kind"], landing: string, why?: string) => {
    if (awaiting.size > 0) {
      deferred.push({ msg, event: e, kind, landing, ...(why !== undefined ? { note: why } : {}) })
      return
    }
    messages.push(msg)
    land(e, kind, landing, why)
  }
  /** 新的模型输出到来：这批调用的结果不会再来了（视图被切在了结果之前），后移的一切放出 */
  const settleAwaiting = () => {
    awaiting.clear()
    releaseDeferred()
  }
  const flush = () => {
    if (!group) return
    const hasTool = group.content.some((c) => c.type === "toolCall")
    messages.push({
      role: "assistant",
      content: group.content,
      api: group.origin.api,
      provider: group.origin.provider,
      model: group.origin.model,
      usage: ZERO_USAGE,
      stopReason: hasTool ? "toolUse" : "stop",
      timestamp: group.at,
    })
    for (const c of group.content) if (c.type === "toolCall") awaiting.add(c.id)
    group = null
  }
  const assistant = (e: Event, origin: ModelOrigin) => {
    if (group && !sameOrigin(group.origin, origin)) flush()
    if (!group) {
      settleAwaiting()
      group = { origin, content: [], at: e.at }
    }
    return group
  }

  for (const raw of input.events) {
    const e = raw as CoreEvent
    switch (e.type) {
      case "core.user_message": {
        flush()
        // 长相只经 core 呈现函数定（与 lowering-fetch 逐字一致）；事件本身不动
        const c = presentUserMessage(e, { ...present, times })
        const pc = toPiContent(c.parts, capabilities)
        // 呈现后没有非空内容（全空文本，"空文本段不产出框"后 untrusted 的空消息也在此列）：不发、记 dropped——
        // pi-ai 本来也会把空 user 消息整条丢掉，照实声明
        if (!pc.content.some((p) => p.type !== "text" || p.text !== "")) {
          land(e, "dropped", "none", EMPTY_USER_NOTE)
          break
        }
        const msg: Message = { role: "user", content: pc.content, timestamp: e.at }
        const mediaNote = pc.mediaNote
        // 工具结果还没到齐就来了用户消息：后移到同批结果之后，否则 tool_use 后面紧跟的不是 tool_result，厂商 400。
        // 顺序变了所以记 lossy；日志里它仍在原位
        if (awaiting.size > 0) {
          deferred.push({
            msg,
            event: e,
            kind: "lossy",
            landing: "user",
            note: [
              "the user message sits between a tool call and its results",
              c.escaped ? FRAME_ESCAPED_NOTE : undefined,
              mediaNote,
            ]
              .filter(Boolean)
              .join("; "),
          })
          break
        }
        messages.push(msg)
        if (c.escaped || mediaNote)
          land(
            e,
            "lossy",
            "user",
            [c.escaped ? FRAME_ESCAPED_NOTE : undefined, mediaNote].filter(Boolean).join("; "),
          )
        else land(e, "exact", "user")
        break
      }

      case "core.model_thinking": {
        const origin = originOf(e.replay, model)
        const r = (e.replay ?? {}) as ThinkingReplay
        const block: ThinkingContent = { type: "thinking", thinking: e.payload.text }
        if (typeof r.thinkingSignature === "string") block.thinkingSignature = r.thinkingSignature
        if (r.redacted === true) block.redacted = true
        if (stale.has(e.id)) {
          land(e, "dropped", "none", STALE_THINKING_NOTE)
          break
        }
        assistant(e, origin).content.push(block)
        if (block.thinkingSignature && sameOrigin(origin, target)) thinking.set(block, e)
        if (!block.thinkingSignature)
          land(e, "lossy", "text-or-drop", "pi-ai downgrades unsigned thinking to text or drops it")
        // 判据与 pi-ai 回放时的 isSameModel 逐字同口径（transform-messages：provider + api + model 三者相等）：
        // 不同就由 pi-ai 改写——带签名的思考降成纯文本，redacted 或正文为空的整块丢掉。
        // Anthropic 线的型号 id 取自厂商回报（Responses 线取请求的 id，不漂移）。2026-11-24 只实测了 DeepSeek
        // Anthropic 端口与官方 Haiku 5.5 两处，回报与请求逐字一致（spikes/pi-reported-model）；请求别名而厂商回报
        // 带日期的 id、或经改名的中转站时未测——那时每轮都会降级，这里如实记有损，不假装 exact。
        else if (!sameOrigin(origin, target)) {
          if (block.redacted === true || block.thinking.trim() === "")
            land(
              e,
              "dropped",
              "none",
              `pi-ai drops redacted or empty thinking from ${origin.provider}/${origin.model}`,
            )
          else
            land(
              e,
              "lossy",
              "as-text",
              `thinking from ${origin.provider}/${origin.model} is replayed as plain text; pi-ai replays signatures only for the same provider, api and model`,
            )
        } else land(e, "exact", isAnthropic ? "thinking-block" : "reasoning-item")
        break
      }

      case "core.model_text": {
        const origin = originOf(e.replay, model)
        const r = (e.replay ?? {}) as TextReplay
        const block: TextContent = { type: "text", text: e.payload.text }
        if (typeof r.textSignature === "string") block.textSignature = r.textSignature
        assistant(e, origin).content.push(block)
        // pi-ai 对非同源（三者任一不同）的正文只留文字、剥掉 textSignature；Responses 线靠它回放消息 id 与 phase
        // （commentary / final_answer），没了就退成 msg_pi_N、phase 丢失。Anthropic 线不用它，照旧 exact
        if (!isAnthropic && !sameOrigin(origin, target) && typeof r.textSignature === "string")
          land(e, "lossy", "assistant-message", TEXT_SIGNATURE_NOTE)
        else land(e, "exact", isAnthropic ? "assistant-text" : "assistant-message")
        break
      }

      case "core.tool_call": {
        const origin = originOf(e.replay, model)
        const r = (e.replay ?? {}) as ToolCallReplay
        const wrapped = !isPlainObject(e.payload.args)
        const block: ToolCall = {
          type: "toolCall",
          id: e.payload.toolCallId,
          name: e.payload.name,
          arguments: wrapped ? { value: e.payload.args } : (e.payload.args as Record<string, unknown>),
        }
        if (typeof r.thoughtSignature === "string") block.thoughtSignature = r.thoughtSignature
        if (typeof r.namespace === "string") block.namespace = r.namespace
        assistant(e, origin).content.push(block)
        // Responses 线换型号：pi-ai 只对同型号回放 namespace（lowering-pi 不开 deferredTools），fc_ 项 id 也不再回放；
        // 前者改变工具归属记 lossy，后者只影响与推理项的配对校验、语义无损，exact 加备注
        const otherModel = !isAnthropic && !sameOrigin(origin, target)
        if (wrapped) land(e, "lossy", "wrapped-args", "non-object arguments are wrapped as { value }")
        else if (otherModel && typeof r.namespace === "string")
          land(e, "lossy", "function_call", NAMESPACE_NOTE)
        else if (otherModel && e.payload.toolCallId.includes("|fc_"))
          land(e, "exact", "function_call", "the fc_ item id is not replayed for another model")
        else land(e, "exact", isAnthropic ? "tool_use" : "function_call")
        break
      }

      case "core.tool_result": {
        flush()
        const c = presentParts(e, e.payload.content, "tool_result", present)
        const pc = toPiContent(c.parts, capabilities)
        messages.push({
          role: "toolResult",
          toolCallId: e.payload.toolCallId,
          toolName: e.payload.name,
          content: pc.content,
          isError: e.payload.isError,
          timestamp: e.at,
        })
        const landing = isAnthropic ? "tool_result" : "function_call_output"
        if (c.escaped || pc.mediaNote)
          land(
            e,
            "lossy",
            landing,
            [c.escaped ? FRAME_ESCAPED_NOTE : undefined, pc.mediaNote].filter(Boolean).join("; "),
          )
        else land(e, "exact", landing)
        awaiting.delete(e.payload.toolCallId)
        if (awaiting.size === 0) releaseDeferred()
        break
      }

      case "core.system_note": {
        flush()
        // 内层长相按事件信任：system / principal 原样，model 进 relayed 框，untrusted（如宿主注入的抓取网页）进 untrusted 框
        const t = presentNote(e, e.payload.text, present)
        const escapedNote = t.escaped ? FRAME_ESCAPED_NOTE : undefined
        // system 角色只留给 system 信任的说明（框架与宿主的话）；onPayload 只改写带本请求标记的消息，
        // 所以标记只发给这一类。指令类说明（directive）不走中途 system：有的上游收下却不执行其中的指令（踩坑 42）
        if (capabilities.midConversationSystem && e.payload.directive !== true && e.trust === "system") {
          const msg: Message = {
            role: "user",
            // system 角色的正文也套类别标签（与 user 位置同一写法），kind 不丢
            content: markSystemNote(systemNoteFrame(e.payload.kind, t.text), input.systemNoteMark),
            timestamp: e.at,
          }
          // 存内层 t.text：归不了位退回 user 时 fallBackMisplacedNotes 自己再套 systemNoteFrame，存套过的会套两层
          if (isAnthropic) midSystemNotes.push({ msg, event: e, kind: e.payload.kind, text: t.text })
          note(e, msg, "exact", isAnthropic ? "system" : model.reasoning ? "developer" : "system")
        } else {
          const why =
            e.payload.directive === true
              ? "the note is a directive the model must act on, so it is wrapped in a <system_note> tag and sent with the user role"
              : !capabilities.midConversationSystem
                ? "the model does not support mid-conversation system, so it is wrapped in a <system_note> tag and sent with the user role"
                : NOT_SYSTEM_TRUSTED_NOTE
          note(
            e,
            { role: "user", content: systemNoteFrame(e.payload.kind, t.text), timestamp: e.at },
            "lossy",
            "user-role",
            escapedNote ? `${why}; ${escapedNote}` : why,
          )
        }
        break
      }

      case "core.compaction": {
        flush()
        // 只有 untrusted 的摘要包框；compact 摘要（model）与阈值兜底摘要长相不变（eval 定的）
        const t = presentCompaction(e, e.payload.summary, present)
        const why = "the summary is rendered as user-role text"
        note(
          e,
          {
            role: "user",
            content: `[Summary of earlier conversation]\n${t.text}`,
            timestamp: e.at,
          },
          "lossy",
          "user-text",
          t.escaped ? `${why}; ${FRAME_ESCAPED_NOTE}` : why,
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
      case "core.tools_bound":
      case "core.tool_started":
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
  settleAwaiting()
  if (midSystemNotes.length > 0) fallBackMisplacedNotes(messages, landings, midSystemNotes)

  const context: Context = { messages }
  if (input.systemPrompt) context.systemPrompt = input.systemPrompt
  // deferLoading 的工具不发（没有"声明但不载入"的落点；L1）
  const shownTools = (input.tools ?? []).filter((t) => t.deferLoading !== true)
  if (shownTools.length > 0) {
    // pi-ai 的 parameters 是 typebox TSchema，运行时就是 JSON Schema 对象，直接透传
    context.tools = shownTools.map(
      (t): Tool => ({
        name: t.name,
        description: t.description,
        parameters: t.inputSchema as Tool["parameters"],
      }),
    )
  }
  return { context, landings, thinking }
}
