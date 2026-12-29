/**
 * IR → Anthropic Messages 请求体，并为每条事件记落点。
 *
 * 与 Chat 线相比 Anthropic 规矩最多，这里逐条落实（规则原文 F0 实测，spikes/cf-gateway-fidelity）：
 * - **tool_result 紧跟**：同批 tool_result 必须在 tool_use 所在 assistant 的下一条 user 里；后移由 IR 完成，这里只把连续的
 *   user 侧内容（tool_result、用户消息、摘要）并进同一条 user（F0 A5b 实测同条 user 里 tool_result 后接文本可达）；
 * - **中途 system 摆放**（S1）：不能是首条、必须紧跟 user（含只带 tool_result 的 user）、后接 assistant 或收尾。所以说明
 *   一律攒到"下一条 assistant 之前"或末尾再放出；此刻前一条不是 user（是 assistant 或什么都没有）就退成 `<system_note>`
 *   框住的 user 文本，记 lossy(user-role)。放出位置比时间线晚了一条 user 的，仍算 exact（说明只换位置，见 AGENTS.md）；
 * - **thinking 回放**：带 signature 原样回放（F0 A7b 接受、伪造签名 400）；无签名与来自别家的一律 dropped 声明——
 *   不像 pi-ai 那样降成正文，模型的私下推理不该以它"说过的话"出现在历史里。例外：厂商说完了、签名就是空串的，型号声明
 *   `acceptsUnsignedThinking` 时原样带回（千问）；`redacted_thinking` 用 data 原样回放；
 *   前文变过（折叠、换系统提示、增删工具……）的旧思考 Claude 5.5 起会 400，按前文指纹去掉（core `checkThinkingHistory`，踩坑 70）；
 * - **缓存断点**：最多 4 个。我们打三处——system 末块、tools 末项、最后一条 user 末块（厂商按前缀向前找命中，20 块回看窗口）；
 *   说明殿后（末条是 system）时按 `midSystemCacheBreakpoint` 处置，缺省顶层 `cache_control`（B1 实测与不注入持平）；
 *   还有余位时第 4 个打在上一请求的断点位置（上一轮 assistant 之前那条 user 的末块）——一轮大批并行调用新增超过 20 块时，
 *   历史段仍能从这里读到缓存（全库审查 #73）；
 * - `max_tokens` 必填：宿主 requestOptions 没给就用模型声明的 maxOutputTokens；`thinking` 不缺省设置——Opus 5 起厂商缺省
 *   就是 adaptive，是否开、开多深由宿主按模型代次决定（Fable 5.1 对 `type:"disabled"` 400）；
 * - **延迟加载**（L1，spikes/l1-deferred-tools 实测）：`ToolSpec.deferLoading` → `defer_loading: true`，工具留在 tools 块里、
 *   表整段不变；结果里的 `tool_reference` 段 → `tool_reference` 块由厂商就地展开。厂商规矩：tool_result 内引用不能与文本混放
 *   （文本段改放同条 user 里紧随的 text 块，记 lossy）；引用指向 tools 里没有的名字 400（整段历史都校验，所以未绑定的引用一律
 *   展开成文本）；全部工具 defer_loading 400（此时不延迟）；defer_loading 工具不能带 cache_control（断点打在最后一个非延迟工具上）。
 *   能力位关着（第三方上游）时 deferLoading 的工具不发、引用段展开成文本。
 */
import {
  bindsThinkingToHistory,
  type ContentPart,
  checkThinkingHistory,
  type Event,
  FRAME_ESCAPED_NOTE,
  HISTORY_DIGEST_KEY,
  type HistoryItem,
  isImageRef,
  type LandingRecord,
  type LoweringCapabilities,
  presentParts,
  renderToolReference,
  requiresThinkingInHistory,
  STALE_THINKING_NOTE,
  systemNoteFrame,
  type ToolSpec,
} from "@reinsjs/core"
import {
  DEFERRED_NOTE,
  foreignOrigin,
  type IrBlock,
  type IrItem,
  type ModelOrigin,
  orderLandings,
} from "../ir.js"
import {
  acceptsMedia,
  IMAGE_UNAVAILABLE,
  IMAGE_UNAVAILABLE_NOTE,
  IMAGE_UNSUPPORTED_NOTE,
  type MediaKind,
  mediaOmitted,
  omittedNote,
  RELAY_DIALECT_NOTE,
  unsupportedImagePlaceholder,
} from "../media.js"
import type { AnthropicDialect, FetchModel } from "../models.js"
import { framedSummary, noteTakesSystemRole, userRoleNoteOf } from "../notes.js"
import { anthropicToolCallId } from "../tool-call-id.js"
import { UNSIGNED_THINKING_REPLAYED_NOTE } from "./loss-matrix.js"

export interface AnthropicCacheControl {
  type: "ephemeral"
  ttl?: "5m" | "1h"
}

export type AnthropicUserBlock =
  | { type: "text"; text: string; cache_control?: AnthropicCacheControl }
  | {
      type: "image"
      source: { type: "base64"; media_type: string; data: string }
      cache_control?: AnthropicCacheControl
    }
  | {
      type: "tool_result"
      tool_use_id: string
      content?: AnthropicToolResultBlock[]
      is_error?: true
      cache_control?: AnthropicCacheControl
    }

/** 文本与图片块：user 消息与 tool_result 内容共用的形状 */
export type AnthropicContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; source: { type: "base64"; media_type: string; data: string } }

export type AnthropicToolResultBlock =
  | AnthropicContentBlock
  /** 工具定义引用：厂商就地展开成完整定义，不能与其他块混放（L1） */
  | { type: "tool_reference"; tool_name: string }

export type AnthropicAssistantBlock =
  | { type: "text"; text: string }
  | { type: "thinking"; thinking: string; signature: string }
  | { type: "redacted_thinking"; data: string }
  | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> }

export type AnthropicMessage =
  | { role: "user"; content: AnthropicUserBlock[] }
  | { role: "assistant"; content: AnthropicAssistantBlock[] }
  | { role: "system"; content: { type: "text"; text: string }[] }

export interface AnthropicTool {
  name: string
  description: string
  input_schema: Record<string, unknown>
  /** 声明但不载入上下文，历史里出现 tool_reference 后才可见；不能与 cache_control 同在（L1） */
  defer_loading?: true
  cache_control?: AnthropicCacheControl
}

/** 发出去的请求体本体。宿主的 requestOptions 先铺、我们的字段后盖：model / messages / system / tools / stream 不可被覆盖 */
export interface AnthropicRequestBody extends Record<string, unknown> {
  model: string
  max_tokens: number
  system?: { type: "text"; text: string; cache_control?: AnthropicCacheControl }[]
  messages: AnthropicMessage[]
  tools?: AnthropicTool[]
  stream: true
  cache_control?: AnthropicCacheControl
}

export interface AnthropicEncodeInput {
  ir: readonly IrItem[]
  events: readonly Event[]
  model: FetchModel
  capabilities: LoweringCapabilities
  tools?: readonly ToolSpec[]
  systemPrompt?: string
  requestOptions?: Record<string, unknown>
}

/** Anthropic 每个请求最多 4 个断点（顶层自动缓存也占一个），超出即 400 */
export const MAX_ANTHROPIC_BREAKPOINTS = 4

const EMPTY_NOTE =
  "the content is empty and Anthropic rejects empty text blocks, so the whole message is not sent"
const UNFINISHED_THINKING_NOTE =
  "thinking with no signature is not replayed: the stream broke before the block finished, or the log predates recording empty signatures"
const UNSIGNED_THINKING_NOTE =
  "the provider finished this block with an empty signature; it is not replayed because providers that verify signatures answer 400 (if this model is known to accept it, declare anthropic.acceptsUnsignedThinking)"
const UNSIGNED_THINKING_ONLY_NOTE =
  "the turn has no text and no tool call, so its thinking with an empty signature is not sent"
const MOVED_NOTE =
  "moved to just after the next user message (a system message must follow a user message, and be followed by an assistant message or the end)"
const REF_TEXT_ASIDE_NOTE =
  "the result's text segments move to a text block after this batch of tool_result in the same user message, framed as a <system_note> since they now sit in the user message (a reference inside a tool_result cannot be mixed with text, and tool_result must come first in a user message)"
const REF_UNTRUSTED_NOTE =
  "a tool reference in a result not trusted as system does not take the native landing (tool output must not light up tools for the model), so it is expanded into text"
const REF_UNBOUND_NOTE =
  "the referenced tool is absent from this request's tool table (the provider validates references across the whole history and answers 400 if one is missing), so the definition is expanded into text"

function land(
  out: LandingRecord[],
  e: Event,
  kind: LandingRecord["kind"],
  landing: string,
  ...notes: (string | undefined)[]
) {
  const note = notes.filter((n): n is string => Boolean(n)).join("; ")
  out.push(
    note
      ? { eventId: e.id, type: e.type, kind, landing, note }
      : { eventId: e.id, type: e.type, kind, landing },
  )
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v)
}

/**
 * 内容段 → Anthropic 块；空文本段跳过（厂商不接受空文本块），工具引用展开成文本（原生落点在 tool_result 分支另行处理）。
 * 媒体按模型能力处置：收的一律进 `image` 块、`media_type` 填原 mime（视频 / 音频是中转站方言，见 media.ts；
 * 不用 `document` 块——实测也能用，但与 image 块无差别，统一一种写法）
 */
function blocksOf(
  parts: readonly ContentPart[],
  capabilities: LoweringCapabilities,
): {
  blocks: AnthropicContentBlock[]
  omitted: Set<MediaKind>
  relayed: boolean
  unavailable: boolean
  badMime: boolean
} {
  const omitted = new Set<MediaKind>()
  let relayed = false
  let unavailable = false
  let badMime = false
  const blocks: AnthropicContentBlock[] = []
  for (const p of parts) {
    switch (p.type) {
      case "text":
        if (p.text.length > 0) blocks.push({ type: "text", text: p.text })
        break
      case "tool_reference":
        blocks.push({ type: "text", text: renderToolReference(p) })
        break
      case "image":
      case "video":
      case "audio":
        if (acceptsMedia(p.type, capabilities)) {
          if (isImageRef(p)) {
            unavailable = true
            blocks.push({ type: "text", text: IMAGE_UNAVAILABLE })
            break
          }
          const placeholder = unsupportedImagePlaceholder(p)
          if (placeholder) {
            badMime = true
            blocks.push({ type: "text", text: placeholder })
            break
          }
          if (p.type !== "image") relayed = true
          blocks.push({ type: "image", source: { type: "base64", media_type: p.mime, data: p.data } })
        } else {
          omitted.add(p.type)
          blocks.push({ type: "text", text: mediaOmitted(p) })
        }
        break
      default: {
        const _exhaustive: never = p
        void _exhaustive
      }
    }
  }
  return { blocks, omitted, relayed, unavailable, badMime }
}

interface PendingNote {
  item: Extract<IrItem, { kind: "system_note" }>
  /** 放出位置比时间线晚了至少一条 user 侧内容 */
  moved: boolean
}

export function encodeAnthropicRequest(input: AnthropicEncodeInput): {
  body: AnthropicRequestBody
  landings: LandingRecord[]
  /** 本次请求的前文指纹，记给接下来这轮的思考；型号不核对前文时没有 */
  historyDigest?: string
} {
  const first = encodeOnce(input, new Set())
  const binds = input.model.anthropic?.bindsThinkingToHistory ?? bindsThinkingToHistory(input.model.id)
  if (!binds) return { body: first.body, landings: first.landings }
  const { digest, stale } = checkThinkingHistory(historyOf(first.body, first.thinking))
  // 去掉过期思考要重编一遍：只有思考的那轮会整条消失，说明的归位跟着变，不能在成品上直接删块
  const { body, landings } = stale.length > 0 ? encodeOnce(input, new Set(stale)) : first
  return { body, landings, historyDigest: digest }
}

/**
 * 请求体 → 前文片段（core `checkThinkingHistory`）。口径跟厂商走：工具按名字排、与顺序无关；延迟加载的工具在被引用之前不算，
 * 引用时连定义一起算在引用的位置；缓存断点不算。
 */
function* historyOf(
  body: AnthropicRequestBody,
  thinking: ReadonlyMap<AnthropicAssistantBlock, Event>,
): Generator<HistoryItem<string>> {
  yield { kind: "content", value: (body.system ?? []).map((b) => b.text) }
  const defined = (t: AnthropicTool) => ({ ...t, cache_control: undefined, defer_loading: undefined })
  const tools = [...(body.tools ?? [])].sort((a, b) => (a.name < b.name ? -1 : 1))
  const deferred = new Map(tools.filter((t) => t.defer_loading === true).map((t) => [t.name, defined(t)]))
  yield { kind: "content", value: tools.filter((t) => t.defer_loading !== true).map(defined) }
  let previous: string | undefined
  for (const m of body.messages) {
    if (m.role === "assistant" && previous !== "assistant") yield { kind: "reply" }
    previous = m.role
    for (const b of m.content) {
      if (b.type === "thinking" || b.type === "redacted_thinking") {
        const e = thinking.get(b as AnthropicAssistantBlock)
        const bound = e?.replay?.[HISTORY_DIGEST_KEY]
        yield { kind: "thinking", key: e?.id ?? "", boundTo: typeof bound === "string" ? bound : undefined }
        continue
      }
      yield { kind: "content", value: [m.role, { ...b, cache_control: undefined }] }
      if (b.type !== "tool_result" || !Array.isArray(b.content)) continue
      for (const c of b.content)
        if (c.type === "tool_reference") yield { kind: "content", value: deferred.get(c.tool_name) ?? null }
    }
  }
}

/** `stale`：前文已变、不再回放的思考事件 id */
function encodeOnce(
  input: AnthropicEncodeInput,
  stale: ReadonlySet<string>,
): {
  body: AnthropicRequestBody
  landings: LandingRecord[]
  /** 送出的思考块 → 它的事件 */
  thinking: Map<AnthropicAssistantBlock, Event>
} {
  const { model, capabilities } = input
  const thinking = new Map<AnthropicAssistantBlock, Event>()
  const target: ModelOrigin = { provider: model.provider, api: model.api, model: model.id }
  const dialect = model.anthropic ?? {}
  /** 本次请求工具表里的名字（含 deferLoading 的）：tool_reference 只能指向它们，否则厂商 400 */
  const boundNames = new Set((input.tools ?? []).map((t) => t.name))
  const messages: AnthropicMessage[] = []
  const landings: LandingRecord[] = []
  /** 正在攒的 user 消息（tool_result、用户消息、摘要并进同一条） */
  let userRun: AnthropicUserBlock[] | null = null
  /** 引用结果里的文本段：厂商要求同条 user 里 tool_result 排在最前，所以攒到这批 tool_result 之后再放（L1 spike 形态 D 实测） */
  let asides: AnthropicUserBlock[] = []
  const pendingNotes: PendingNote[] = []

  const openUser = (): AnthropicUserBlock[] => {
    if (!userRun) userRun = []
    // 有说明在等着放出，而这里又来了 user 侧内容：说明的位置就比时间线晚了
    for (const n of pendingNotes) n.moved = true
    return userRun
  }
  const closeUser = () => {
    if (userRun && asides.length > 0) {
      const lastResult = userRun.map((b) => b.type).lastIndexOf("tool_result")
      userRun.splice(lastResult + 1, 0, ...asides)
      asides = []
    }
    if (userRun && userRun.length > 0) messages.push({ role: "user", content: userRun })
    userRun = null
  }
  /** 说明归位：下一条 assistant 之前或末尾。前一条是 user / system 才能放 system，否则退成 user 文本 */
  const flushNotes = () => {
    closeUser()
    if (pendingNotes.length === 0) return
    const last = messages[messages.length - 1]
    if (last && last.role !== "assistant") {
      for (const { item, moved } of pendingNotes) {
        // 只有 system 信任的说明会进 pendingNotes，内层不加框，所以这里不会有转义；外层照样套类别标签，kind 不丢
        messages.push({
          role: "system",
          content: [{ type: "text", text: systemNoteFrame(item.event, item.text) }],
        })
        land(
          landings,
          item.event,
          "exact",
          "system",
          item.deferred ? DEFERRED_NOTE : undefined,
          moved ? MOVED_NOTE : undefined,
        )
      }
    } else {
      const why = last
        ? "the previous message is an assistant, and a system message must follow a user message"
        : "a system message cannot come first"
      messages.push({
        role: "user",
        content: pendingNotes.map(({ item }) => ({
          type: "text",
          text: systemNoteFrame(item.event, item.text),
        })),
      })
      for (const { item } of pendingNotes) {
        land(
          landings,
          item.event,
          "lossy",
          "user-role",
          `${why}, so it is wrapped in a <system_note> tag and sent with the user role`,
          item.deferred ? DEFERRED_NOTE : undefined,
        )
      }
    }
    pendingNotes.length = 0
  }

  for (const item of input.ir) {
    switch (item.kind) {
      case "user": {
        const c = blocksOf(item.parts, capabilities)
        if (c.blocks.length === 0) {
          land(landings, item.event, "dropped", "none", EMPTY_NOTE)
          break
        }
        openUser().push(...c.blocks)
        const lossy = item.deferred || item.escaped || c.omitted.size > 0 || c.unavailable || c.badMime
        land(
          landings,
          item.event,
          lossy ? "lossy" : "exact",
          "user",
          item.deferred
            ? `the user message sits between a tool call and its results; ${DEFERRED_NOTE}`
            : undefined,
          item.escaped ? FRAME_ESCAPED_NOTE : undefined,
          omittedNote(c.omitted),
          c.unavailable ? IMAGE_UNAVAILABLE_NOTE : undefined,
          c.badMime ? IMAGE_UNSUPPORTED_NOTE : undefined,
          c.relayed ? RELAY_DIALECT_NOTE : undefined,
        )
        break
      }
      case "tool_result": {
        const refs = item.parts.filter(
          (p): p is Extract<ContentPart, { type: "tool_reference" }> => p.type === "tool_reference",
        )
        const block: AnthropicUserBlock = {
          type: "tool_result",
          tool_use_id: anthropicToolCallId(item.toolCallId),
        }
        if (item.isError) block.is_error = true
        // 原生落点只给 system 信任的结果（tool_find / skill_read 这类宿主配置的内容）：不可信的工具输出不能替模型点亮工具。
        // 闸只看事件 trust——落盘形状下它是整条里最低的一档，有一段不是 system 就不走原生
        const trusted = item.event.trust === "system"
        if (
          refs.length > 0 &&
          capabilities.deferredTools &&
          trusted &&
          refs.every((r) => boundNames.has(r.name))
        ) {
          // 原生落点：tool_result 里只放引用块，厂商就地展开；其余段挪到同条 user 里紧随其后——落点是用户位置，按它呈现
          block.content = refs.map((r) => ({ type: "tool_reference", tool_name: r.name }))
          const presentedRest = presentParts(
            item.event,
            item.parts.filter((p) => p.type !== "tool_reference"),
            "user",
            { markers: item.markers },
          )
          const rest = blocksOf(presentedRest.parts, capabilities)
          openUser().push(block)
          asides.push(...rest.blocks)
          const aside = rest.blocks.length > 0
          land(
            landings,
            item.event,
            aside || presentedRest.escaped || rest.omitted.size > 0 || rest.unavailable || rest.badMime
              ? "lossy"
              : "exact",
            "tool-reference",
            aside ? REF_TEXT_ASIDE_NOTE : undefined,
            omittedNote(rest.omitted),
            rest.unavailable ? IMAGE_UNAVAILABLE_NOTE : undefined,
            rest.badMime ? IMAGE_UNSUPPORTED_NOTE : undefined,
            rest.relayed ? RELAY_DIALECT_NOTE : undefined,
            presentedRest.escaped ? FRAME_ESCAPED_NOTE : undefined,
          )
          break
        }
        const presented = presentParts(item.event, item.parts, "tool_result", { markers: item.markers })
        const c = blocksOf(presented.parts, capabilities)
        if (c.blocks.length > 0) block.content = c.blocks
        openUser().push(block)
        const unbound = refs.length > 0 && capabilities.deferredTools && trusted
        const untrustedRefs = refs.length > 0 && capabilities.deferredTools && !trusted
        const lossy = presented.escaped || c.omitted.size > 0 || c.unavailable || c.badMime || unbound
        land(
          landings,
          item.event,
          lossy ? "lossy" : "exact",
          "tool_result",
          unbound ? REF_UNBOUND_NOTE : undefined,
          untrustedRefs ? REF_UNTRUSTED_NOTE : undefined,
          omittedNote(c.omitted),
          c.unavailable ? IMAGE_UNAVAILABLE_NOTE : undefined,
          c.badMime ? IMAGE_UNSUPPORTED_NOTE : undefined,
          c.relayed ? RELAY_DIALECT_NOTE : undefined,
          presented.escaped ? FRAME_ESCAPED_NOTE : undefined,
        )
        break
      }
      case "compaction": {
        openUser().push({ type: "text", text: framedSummary(item.text) })
        land(
          landings,
          item.event,
          "lossy",
          "user-text",
          "the summary is rendered as user-role text",
          item.escaped ? FRAME_ESCAPED_NOTE : undefined,
          item.deferred ? DEFERRED_NOTE : undefined,
        )
        break
      }
      case "system_note": {
        if (noteTakesSystemRole(item, capabilities)) {
          pendingNotes.push({ item, moved: false })
        } else {
          openUser().push({ type: "text", text: systemNoteFrame(item.event, item.text) })
          land(
            landings,
            item.event,
            "lossy",
            "user-role",
            userRoleNoteOf(
              item,
              capabilities,
              "the model does not support mid-conversation system, so it is wrapped in a <system_note> tag and sent with the user role",
            ),
            item.escaped ? FRAME_ESCAPED_NOTE : undefined,
            item.deferred ? DEFERRED_NOTE : undefined,
          )
        }
        break
      }
      case "assistant": {
        const content = assistantBlocks(item.blocks, item.origin, target, landings, stale, thinking, dialect)
        // 全部块都没法下发（如只有无签名 thinking）时整条不发（空 content 的 assistant 厂商 400），user 侧内容继续并进同一条
        if (content.length === 0) break
        // 端口要求历史里的 assistant 都带思考块时，没有可回放的就补空块（别家的、没签名的思考都已去掉）。每条都补、不看位置：
        // 前缀才稳定，调用前单独一条正文缺了也会 400
        if (requiresThinkingInHistory(model.baseUrl) && !content.some((b) => b.type === "thinking"))
          content.unshift({ type: "thinking", thinking: "", signature: "" })
        flushNotes()
        messages.push({ role: "assistant", content })
        break
      }
      case "dropped":
        land(landings, item.event, "dropped", "none", item.note)
        break
    }
  }
  flushNotes()

  const ro = input.requestOptions ?? {}
  // 宿主选项里的 system / tools 一律不透传：这两个字段只由事件与工具表决定，没有时也不能让宿主塞一份进来
  const { system: _system, tools: _tools, ...passthrough } = ro
  const body: AnthropicRequestBody = {
    ...passthrough,
    model: model.id,
    max_tokens: typeof ro.max_tokens === "number" ? ro.max_tokens : model.maxOutputTokens,
    messages,
    stream: true,
  }
  if (input.systemPrompt) body.system = [{ type: "text", text: input.systemPrompt }]
  if (input.tools && input.tools.length > 0) {
    const tools = encodeTools(input.tools, capabilities.deferredTools)
    if (tools.length > 0) body.tools = tools
  }
  if (dialect.cacheBreakpoints !== false) placeCacheBreakpoints(body, dialect)
  return { body, landings: orderLandings(input.events, landings), thinking }
}

/**
 * 一轮模型输出 → assistant 的内容块。
 * - 正文：Anthropic 接受多个 text 块，逐段原样（空段跳过并声明）；
 * - thinking：signature 在且 provider + api + model 三者一致 → thinking 块；redacted → redacted_thinking(data)；
 *   签名是空串（厂商说完了、没给签名）且型号声明 `acceptsUnsignedThinking` → 同样当 thinking 块，但这一轮还得有正文或工具
 *   调用：没说出口的一轮发出去，有的上游直接 400（踩坑 51）；
 *   无签名、别家、同家不同型号（换代、日期后缀、网关改名）一律 dropped——签名绑定产出它的型号，2026-09-15 实测照发别的
 *   型号的签名厂商 400（踩坑 37），别"修"成照发；前文变过的（`stale`）同样 dropped（踩坑 70）；
 * - tool_call：input 必须是对象，不是对象的包成 { value }（lossy wrapped-args）。
 */
function assistantBlocks(
  blocks: readonly IrBlock[],
  origin: ModelOrigin,
  target: ModelOrigin,
  landings: LandingRecord[],
  stale: ReadonlySet<string>,
  thinking: Map<AnthropicAssistantBlock, Event>,
  dialect: AnthropicDialect,
): AnthropicAssistantBlock[] {
  const out: AnthropicAssistantBlock[] = []
  const spoke = blocks.some((b) => b.type === "tool_call" || (b.type === "text" && b.text.length > 0))
  const foreign = foreignOrigin(origin, target)
  for (const b of blocks) {
    switch (b.type) {
      case "text":
        if (b.text.length === 0) {
          land(landings, b.event, "dropped", "none", EMPTY_NOTE)
          break
        }
        out.push({ type: "text", text: b.text })
        land(landings, b.event, "exact", "assistant-text")
        break
      case "thinking": {
        const signature = typeof b.replay.thinkingSignature === "string" ? b.replay.thinkingSignature : ""
        if (foreign) {
          land(
            landings,
            b.event,
            "dropped",
            "none",
            `thinking from ${origin.provider}/${origin.api} has no signature of its own, so it is not replayed`,
          )
          break
        }
        if (signature.length === 0) {
          // redacted 的 data 为空时也存成 ""，它的正文是占位文字，不能当思考发
          const finished = b.replay.thinkingSignature === "" && b.replay.redacted !== true
          const why = !finished
            ? UNFINISHED_THINKING_NOTE
            : dialect.acceptsUnsignedThinking !== true
              ? UNSIGNED_THINKING_NOTE
              : !spoke
                ? UNSIGNED_THINKING_ONLY_NOTE
                : undefined
          if (why) {
            land(landings, b.event, "dropped", "none", why)
            break
          }
        }
        // 签名绑定产出它的模型：换了型号照发厂商回 400（2026-09-15 eval resume fixture 实测，Sonnet 5 收到别的模型的签名）
        if (origin.model !== target.model) {
          land(
            landings,
            b.event,
            "dropped",
            "none",
            `the signature comes from ${origin.model}, but this request targets ${target.model}; a signature is only valid for the model that produced it, so the block is not replayed`,
          )
          break
        }
        if (stale.has(b.event.id)) {
          land(landings, b.event, "dropped", "none", STALE_THINKING_NOTE)
          break
        }
        const block: AnthropicAssistantBlock =
          b.replay.redacted === true
            ? { type: "redacted_thinking", data: signature }
            : { type: "thinking", thinking: b.text, signature }
        out.push(block)
        thinking.set(block, b.event)
        if (b.replay.redacted === true)
          land(
            landings,
            b.event,
            "exact",
            "redacted-thinking",
            "redacted_thinking is replayed verbatim through its data",
          )
        else
          land(
            landings,
            b.event,
            "exact",
            "thinking-block",
            signature.length === 0 ? UNSIGNED_THINKING_REPLAYED_NOTE : undefined,
          )
        break
      }
      case "tool_call": {
        const wrapped = !isPlainObject(b.args)
        out.push({
          type: "tool_use",
          id: anthropicToolCallId(b.id),
          name: b.name,
          input: wrapped ? { value: b.args } : (b.args as Record<string, unknown>),
        })
        if (wrapped)
          land(
            landings,
            b.event,
            "lossy",
            "wrapped-args",
            "non-object arguments are wrapped as { value } (tool_use.input must be an object)",
          )
        else land(landings, b.event, "exact", "tool_use")
        break
      }
    }
  }
  return out
}

/**
 * 工具表 → tools 块（L1）。有原生能力：deferLoading → `defer_loading: true`，但全表都延迟时厂商 400，退成都不延迟；
 * 无原生能力：deferLoading 的工具直接不发（模型看不见也调不了，与过滤同义）。
 */
export function encodeTools(specs: readonly ToolSpec[], deferredTools: boolean): AnthropicTool[] {
  const shown = deferredTools ? specs : specs.filter((t) => t.deferLoading !== true)
  const allDeferred = deferredTools && shown.length > 0 && shown.every((t) => t.deferLoading === true)
  return shown.map((t): AnthropicTool => {
    const tool: AnthropicTool = { name: t.name, description: t.description, input_schema: t.inputSchema }
    if (deferredTools && t.deferLoading === true && !allDeferred) tool.defer_loading = true
    return tool
  })
}

/**
 * 请求里所有缓存断点（块级 + 顶层）是否同一个存活期：全是 1h 回 "1h"、全是 5 分钟（不写 ttl 即 5 分钟）回 "5m"、
 * 两种都有回 "mixed"、一个断点都没有回 undefined。读的是真发出去的请求体——本包打的断点与宿主 requestOptions
 * 带的顶层 `cache_control` 都在里面。上游没给缓存写分档时，只有 "1h" 才能把全部缓存写算成 1 小时（全库审查 #74 返修）。
 * 入参按 unknown 读：payload 可能被宿主改过。
 */
export function uniformCacheTtl(body: Record<string, unknown>): "5m" | "1h" | "mixed" | undefined {
  const ttls = new Set<"5m" | "1h">()
  const visit = (b: unknown) => {
    if (typeof b !== "object" || b === null) return
    const cc = (b as { cache_control?: unknown }).cache_control
    if (typeof cc !== "object" || cc === null) return
    ttls.add((cc as { ttl?: unknown }).ttl === "1h" ? "1h" : "5m")
  }
  const each = (xs: unknown, f: (x: unknown) => void) => {
    if (Array.isArray(xs)) for (const x of xs) f(x)
  }
  visit(body)
  each(body.system, visit)
  each(body.tools, visit)
  each(body.messages, (m) => each((m as { content?: unknown } | null)?.content, visit))
  if (ttls.size === 0) return undefined
  return ttls.size > 1 ? "mixed" : [...ttls][0]
}

/** 数请求里块级 cache_control 的个数：system 数组、tools 数组、messages 的内容块 */
export function countBlockBreakpoints(body: AnthropicRequestBody): number {
  const has = (b: unknown) => typeof b === "object" && b !== null && "cache_control" in b
  let n = 0
  for (const s of body.system ?? []) if (has(s)) n++
  for (const t of body.tools ?? []) if (has(t)) n++
  for (const m of body.messages) for (const b of m.content) if (has(b)) n++
  return n
}

/**
 * 三处断点：system 末块、tools 末项、最后一条 user 末块。末条是 system（说明殿后）时按处置模式：
 * automatic → 顶层 cache_control（宿主 requestOptions 已给顶层的不覆盖）；previous-user → 找最后一条 user；drop → 不打。
 * 前三处打完仍有余位时，再在"上一请求的断点位置"补一个：最后一条 assistant 之前的那条 user 的末块（上一请求以它收尾，
 * 断点就在那里）。厂商只从断点往前回看约 20 个块，一轮新增块数超过它（10 件以上并行工具）时，没有这个断点历史段整段 miss
 * 重写。多一个断点不多计费（写入的 token 只算一次）。无论哪种，块级 + 顶层总数不超过 4。
 */
function placeCacheBreakpoints(body: AnthropicRequestBody, dialect: NonNullable<FetchModel["anthropic"]>) {
  const cc: AnthropicCacheControl =
    dialect.cacheTtl === "1h" ? { type: "ephemeral", ttl: "1h" } : { type: "ephemeral" }
  const budget = () => MAX_ANTHROPIC_BREAKPOINTS - countBlockBreakpoints(body) - (body.cache_control ? 1 : 0)

  const lastSystem = body.system?.[body.system.length - 1]
  if (lastSystem && budget() > 0) lastSystem.cache_control = cc
  // defer_loading 的工具不能带 cache_control（厂商 400），断点打在最后一个非延迟工具上
  const lastTool = [...(body.tools ?? [])].reverse().find((t) => t.defer_loading !== true)
  if (lastTool && budget() > 0) lastTool.cache_control = cc

  const last = body.messages[body.messages.length - 1]
  if (!last) return
  const markLastUser = (m: AnthropicMessage | undefined) => {
    if (m?.role !== "user") return
    const block = m.content[m.content.length - 1]
    if (block && block.cache_control === undefined && budget() > 0) block.cache_control = cc
  }
  if (last.role === "user") markLastUser(last)
  else if (last.role === "system") {
    switch (dialect.midSystemCacheBreakpoint ?? "automatic") {
      case "automatic":
        if (body.cache_control === undefined && budget() > 0) body.cache_control = cc
        break
      case "previous-user":
        markLastUser([...body.messages].reverse().find((m) => m.role === "user"))
        break
      case "drop":
        break
    }
  }

  // 第 4 个：上一请求的断点位置（见函数头）
  let previousUser: AnthropicMessage | undefined
  let seenAssistant = false
  for (let i = body.messages.length - 1; i >= 0 && previousUser === undefined; i--) {
    const m = body.messages[i]
    if (m?.role === "assistant") seenAssistant = true
    else if (seenAssistant && m?.role === "user") previousUser = m
  }
  markLastUser(previousUser)
}
