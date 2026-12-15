/**
 * IR → OpenAI Chat Completions 请求体，并为每条事件记落点。
 *
 * 严格按 OpenAI 官方规范（Boss 定），方言只收 DeepSeek 已验证的 `reasoning_content`（见 models.ts ChatDialect）。
 * 角色只有 system / user / assistant / tool 四种，这是全包唯一出现"角色"的地方之一（宪法二）。
 *
 * Chat 线天然有损、矩阵里如实声明：
 * - thinking 没有回放位（无签名、无加密项）——除 DeepSeek 方言外 dropped；
 * - 没有显式缓存断点——什么都不做（厂商自动前缀缓存）；
 * - assistant 的 content 是单个字符串（DeepSeek 只接受 string | null）——同一轮多段正文合并，lossy(merged-text)；
 * - tool 消息没有错误位——isError 以文本前缀表达，lossy；
 * - tool 消息只收文本——模型收图时图片上浮到同批 tool 消息之后的一条 user 消息（lossy：换了位置与角色），
 *   不收图或方言关掉上浮时换成占位文本，lossy。
 */
import {
  type ContentPart,
  type Event,
  FRAME_ESCAPED_NOTE,
  isImageRef,
  type LandingRecord,
  type LoweringCapabilities,
  presentParts,
  renderToolReference,
  systemNoteFrame,
  type ToolSpec,
  textOfParts,
} from "@reinsjs/core"
import { DEFERRED_NOTE, foreignOrigin, type IrBlock, type IrItem, orderLandings } from "../ir.js"
import {
  acceptsMedia,
  IMAGE_UNAVAILABLE,
  IMAGE_UNAVAILABLE_NOTE,
  IMAGE_UNSUPPORTED_NOTE,
  type MediaKind,
  type MediaPart,
  mediaNouns,
  mediaOmitted,
  omittedNote,
  RELAY_DIALECT_NOTE,
  unsupportedImagePlaceholder,
} from "../media.js"
import type { FetchModel } from "../models.js"
import { framedSummary, noteTakesSystemRole, userRoleNoteOf } from "../notes.js"
import { chatToolCallId } from "../tool-call-id.js"

export type ChatContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string } }

export interface ChatToolCall {
  id: string
  type: "function"
  function: { name: string; arguments: string }
}

export type ChatMessage =
  | { role: "system"; content: string }
  | { role: "user"; content: string | ChatContentPart[] }
  | { role: "assistant"; content: string | null; tool_calls?: ChatToolCall[]; reasoning_content?: string }
  | { role: "tool"; tool_call_id: string; content: string }

export interface ChatTool {
  type: "function"
  function: { name: string; description: string; parameters: Record<string, unknown> }
}

/** 发出去的请求体本体。宿主的 requestOptions 先铺、我们的字段后盖：messages / tools / model / stream 不可被覆盖 */
export interface ChatRequestBody extends Record<string, unknown> {
  model: string
  messages: ChatMessage[]
  tools?: ChatTool[]
  stream: true
  stream_options: { include_usage: true }
}

export interface ChatEncodeInput {
  ir: readonly IrItem[]
  events: readonly Event[]
  model: FetchModel
  capabilities: LoweringCapabilities
  tools?: readonly ToolSpec[]
  systemPrompt?: string
  requestOptions?: Record<string, unknown>
}

const TOOL_IMAGE_OMITTED = "[image omitted: tool messages carry text only]"
/** 模型收这类媒体、但 `chat.liftToolImages: false` 时 tool 消息里的占位；图片沿用改动前文案 */
const toolMediaOmitted = (kind: MediaKind) =>
  kind === "image" ? TOOL_IMAGE_OMITTED : `[${kind} omitted: tool messages carry text only]`
/** 上浮后原位留的指路文字；编号是该条结果里媒体的序号（各类型连续编号），只有图片时与改动前逐字节一致 */
const toolMediaPointer = (kind: MediaKind, n: number) => `[${kind} ${n} attached in the next user message]`
const ERROR_PREFIX = "[tool error]\n"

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

/** 一组片段在本线的媒体处置结果：哪些种类被换成了占位、有没有视频 / 音频真的进了图片槽（方言说明用） */
interface MediaOutcome {
  omitted: Set<MediaKind>
  relayed: boolean
  /** 有图片引用没换回（blob 不在了），落了 `[image unavailable]` 占位 */
  unavailable: boolean
  /** 有白名单外的图片（旧日志），落了 core 的说明占位 */
  badMime: boolean
}

/**
 * 用户内容：全是文本就用 core `textOfParts` 拼成一个字符串（最兼容——跨信任档呈现后一条消息常是多段文字，多段发数组会撞
 * 兼容性差的网关），否则用 content parts；模型收的媒体一律走 image_url data URI（视频 / 音频是方言）
 */
function userContent(
  parts: readonly ContentPart[],
  capabilities: LoweringCapabilities,
): { content: string | ChatContentPart[] } & MediaOutcome {
  const omitted = new Set<MediaKind>()
  let relayed = false
  let unavailable = false
  let badMime = false
  const out: ChatContentPart[] = parts.map((p): ChatContentPart => {
    switch (p.type) {
      case "text":
        return { type: "text", text: p.text }
      case "tool_reference":
        return { type: "text", text: renderToolReference(p) }
      case "image":
      case "video":
      case "audio":
        if (!acceptsMedia(p.type, capabilities)) {
          omitted.add(p.type)
          return { type: "text", text: mediaOmitted(p) }
        }
        if (isImageRef(p)) {
          unavailable = true
          return { type: "text", text: IMAGE_UNAVAILABLE }
        }
        {
          const placeholder = unsupportedImagePlaceholder(p)
          if (placeholder) {
            badMime = true
            return { type: "text", text: placeholder }
          }
        }
        if (p.type !== "image") relayed = true
        return { type: "image_url", image_url: { url: `data:${p.mime};base64,${p.data}` } }
      default: {
        const _exhaustive: never = p
        return _exhaustive
      }
    }
  })
  const texts = out.filter((p): p is Extract<ChatContentPart, { type: "text" }> => p.type === "text")
  if (out.length > 0 && texts.length === out.length)
    return { content: textOfParts(texts), omitted, relayed, unavailable, badMime }
  return { content: out, omitted, relayed, unavailable, badMime }
}

/** 呈现后为空的用户消息不发时的落点说明 */
const EMPTY_USER_NOTE = "the content is empty after trust framing, so no empty message is sent"

/**
 * tool 消息只收文本：文本段以换行拼接。媒体两种处置——模型收该类型且开着上浮时原位留指路文字、本体收进 `media`
 * 交给上浮，否则换占位。占位原因分两种记：`unsupported` 是模型不收这类视频 / 音频（`mediaOmitted`），
 * `textOnly` 是模型收但关了上浮（tool 消息专用占位）；图片不论原因都记 `textOnly`，文案与改动前逐字节一致。
 */
function toolContent(
  parts: readonly ContentPart[],
  capabilities: LoweringCapabilities,
  lift: boolean,
): {
  text: string
  media: MediaPart[]
  unsupported: Set<MediaKind>
  textOnly: Set<MediaKind>
  relayed: boolean
  unavailable: boolean
  badMime: boolean
} {
  const unsupported = new Set<MediaKind>()
  const textOnly = new Set<MediaKind>()
  const media: MediaPart[] = []
  let relayed = false
  let unavailable = false
  let badMime = false
  const text = parts
    .map((p) => {
      switch (p.type) {
        case "text":
          return p.text
        case "tool_reference":
          return renderToolReference(p)
        case "image":
        case "video":
        case "audio": {
          const accepted = acceptsMedia(p.type, capabilities)
          // 没换回的图片引用：不上浮（没有字节），原位落占位
          if (accepted && isImageRef(p)) {
            unavailable = true
            return IMAGE_UNAVAILABLE
          }
          // 白名单外的旧图片：不上浮（上浮了照样 400），原位落 core 的说明
          const placeholder = accepted ? unsupportedImagePlaceholder(p) : undefined
          if (placeholder) {
            badMime = true
            return placeholder
          }
          if (accepted && lift) {
            media.push(p)
            if (p.type !== "image") relayed = true
            return toolMediaPointer(p.type, media.length)
          }
          if (accepted || p.type === "image") {
            textOnly.add(p.type)
            return toolMediaOmitted(p.type)
          }
          unsupported.add(p.type)
          return mediaOmitted(p)
        }
        default: {
          const _exhaustive: never = p
          return _exhaustive
        }
      }
    })
    .join("\n")
  return { text, media, unsupported, textOnly, relayed, unavailable, badMime }
}

/** tool 消息只收文本、媒体换成占位的 note；只有图片时与改动前逐字一致 */
function toolOmittedNote(kinds: ReadonlySet<MediaKind>): string | undefined {
  const names = mediaNouns(kinds)
  return names ? `a tool message takes text only, so ${names} are replaced with placeholder text` : undefined
}

/**
 * 一条工具结果上浮出去的附件：先一行我们自己的说明（来自哪次调用、几件、是工具输出不是用户发言），
 * 再逐件 `<类型> n:` + 媒体。只有图片时标题写 "N image(s)"、与改动前逐字节一致；混有视频 / 音频写 "N attachment(s)"。
 * 附件落在 user 消息里，所以媒体段按来源 tool_result 事件在**用户位置**呈现（后缀与有效信任随来源事件：untrusted / model
 * 进对应的框、system 进 `<system_note>`）；说明行在框外——那是降级层的话，不是工具的话。
 * 纯函数：同一条结果每轮译出逐字节一致（缓存前缀稳定）。
 */
function liftedAttachment(
  item: Extract<IrItem, { kind: "tool_result" }>,
  media: readonly MediaPart[],
): { parts: ContentPart[]; escaped: boolean } {
  const onlyImages = media.every((m) => m.type === "image")
  const count = onlyImages ? `${media.length} image(s)` : `${media.length} attachment(s)`
  const header: ContentPart = {
    type: "text",
    text: `[Attachments from tool result ${item.name} (call ${item.toolCallId}): ${count}. This is tool output, not a message from the user.]`,
  }
  const body: ContentPart[] = media.flatMap((m, i) => [{ type: "text", text: `${m.type} ${i + 1}:` }, m])
  const presented = presentParts(item.event, body, "user", { markers: item.markers })
  return { parts: [header, ...presented.parts], escaped: presented.escaped }
}

/** 只有思考的一轮整条不发时，思考落点的说明 */
const THINKING_ONLY_NOTE =
  "the turn holds only thinking (it was cut off before any text or tool call), and an assistant message needs content or tool_calls, so the whole turn is not sent"
/** 空正文段的落点说明（与另两条线同一处置：空段不下发） */
const EMPTY_TEXT_NOTE = "the text segment is empty, so it is not sent"

/** tool_call 入参回到线上是 JSON 字符串；读侧解析失败时存的是原始字符串，写侧原样送回 */
function argumentsOf(args: unknown): string {
  return typeof args === "string" ? args : JSON.stringify(args ?? {})
}

export function encodeChatRequest(input: ChatEncodeInput): {
  body: ChatRequestBody
  landings: LandingRecord[]
} {
  const { model, capabilities } = input
  const target = { provider: model.provider, api: model.api, model: model.id }
  const reasoningContent = model.chat?.reasoningContent === true
  const liftMedia = model.chat?.liftToolImages !== false
  const messages: ChatMessage[] = []
  const landings: LandingRecord[] = []
  /**
   * 本批 tool 消息上浮的媒体，遇到第一个**会下发的**非 tool_result 条目（或收尾）时作为一条 user 消息放出。
   * IR 把被后移的用户消息 / 说明排在整批之后，所以附件落在"全部 tool 消息之后、后移内容之前"；
   * 但不下发的事件（运维事件、ext.* 留痕）不经后移、原位夹在同批结果之间，它们不能触发放出——
   * 否则附件插进两条 tool 消息之间，破坏 tool_calls → tool 配对（发前审查抓到）。
   */
  let lifted: ContentPart[] = []
  const releaseLifted = () => {
    if (lifted.length === 0) return
    // 上浮的只有模型收的媒体，这里不会再出占位
    messages.push({ role: "user", content: userContent(lifted, capabilities).content })
    lifted = []
  }

  if (input.systemPrompt) messages.push({ role: "system", content: input.systemPrompt })

  for (const item of input.ir) {
    // assistant 可能整条不下发（只有思考的一轮），由它自己在确定下发时放出
    if (item.kind !== "tool_result" && item.kind !== "dropped" && item.kind !== "assistant") releaseLifted()
    switch (item.kind) {
      case "user": {
        const c = userContent(item.parts, capabilities)
        // 呈现后没有内容（非 principal 的空文本：空文本段不产出框）：空数组 content 上游多半 400、进日志后每轮重放卡死，
        // 与另两条线同口径不发、记 dropped。principal 的空文本仍是 ""（改动前的行为）
        if (Array.isArray(c.content) && c.content.length === 0) {
          land(landings, item.event, "dropped", "none", EMPTY_USER_NOTE)
          break
        }
        messages.push({ role: "user", content: c.content })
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
      case "assistant": {
        const msg = assistantMessage(item.blocks, item.origin, target, reasoningContent, landings)
        if (!msg) break
        releaseLifted()
        messages.push(msg)
        break
      }
      case "tool_result": {
        // tool 消息正文在工具结果位置呈现；上浮出去的媒体另按用户位置呈现（liftedAttachment），两处各包各的、不重复
        const presented = presentParts(item.event, item.parts, "tool_result", { markers: item.markers })
        const c = toolContent(presented.parts, capabilities, liftMedia)
        messages.push({
          role: "tool",
          tool_call_id: chatToolCallId(item.toolCallId),
          content: item.isError ? ERROR_PREFIX + c.text : c.text,
        })
        const mediaLifted = c.media.length > 0
        let escaped = presented.escaped
        if (mediaLifted) {
          const attachment = liftedAttachment(item, c.media)
          lifted.push(...attachment.parts)
          escaped = escaped || attachment.escaped
        }
        const dropped = c.unsupported.size > 0 || c.textOnly.size > 0 || c.unavailable || c.badMime
        const lossy = escaped || item.isError || dropped || mediaLifted
        land(
          landings,
          item.event,
          lossy ? "lossy" : "exact",
          // 有上浮就记上浮（另有被换占位的种类在 note 里说）；只有占位才记 tool-text-only
          mediaLifted ? "tool+lifted-images" : dropped ? "tool-text-only" : "tool",
          item.isError
            ? "a Chat tool message has no error flag, so isError is expressed with a [tool error] prefix"
            : undefined,
          toolOmittedNote(c.textOnly),
          omittedNote(c.unsupported),
          c.unavailable ? IMAGE_UNAVAILABLE_NOTE : undefined,
          c.badMime ? IMAGE_UNSUPPORTED_NOTE : undefined,
          mediaLifted
            ? c.media.every((m) => m.type === "image")
              ? "a tool message takes text only, so its images move into a user message after this batch of tool messages, labelled as tool output"
              : "a tool message takes text only, so its media move into a user message after this batch of tool messages, labelled as tool output"
            : undefined,
          c.relayed ? RELAY_DIALECT_NOTE : undefined,
          escaped ? FRAME_ESCAPED_NOTE : undefined,
        )
        break
      }
      case "system_note": {
        if (noteTakesSystemRole(item, capabilities)) {
          // system 信任的说明内层不加框（presentNote），所以这里不会有转义；外层照样套类别标签，kind 不丢
          messages.push({ role: "system", content: systemNoteFrame(item.noteKind, item.text) })
          land(landings, item.event, "exact", "system", item.deferred ? DEFERRED_NOTE : undefined)
        } else {
          messages.push({ role: "user", content: systemNoteFrame(item.noteKind, item.text) })
          land(
            landings,
            item.event,
            "lossy",
            "user-role",
            userRoleNoteOf(
              item,
              capabilities,
              "the upstream does not accept mid-conversation system, so it is wrapped in a <system_note> tag and sent with the user role",
            ),
            item.escaped ? FRAME_ESCAPED_NOTE : undefined,
            item.deferred ? DEFERRED_NOTE : undefined,
          )
        }
        break
      }
      case "compaction": {
        messages.push({ role: "user", content: framedSummary(item.text) })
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
      case "dropped":
        land(landings, item.event, "dropped", "none", item.note)
        break
    }
  }
  releaseLifted()

  // 宿主选项里的 tools 不透传：工具表只由 input.tools 决定，没有时也不能让宿主塞一份进来
  const { tools: _tools, ...passthrough } = input.requestOptions ?? {}
  // Chat 没有"声明但不载入"的落点：deferLoading 的工具不发（模型看不见也调不了，与过滤同义；L1）
  const shownTools = (input.tools ?? []).filter((t) => t.deferLoading !== true)
  const body: ChatRequestBody = {
    ...passthrough,
    model: model.id,
    messages,
    ...(shownTools.length > 0
      ? {
          tools: shownTools.map(
            (t): ChatTool => ({
              type: "function",
              function: { name: t.name, description: t.description, parameters: t.inputSchema },
            }),
          ),
        }
      : {}),
    stream: true,
    stream_options: { include_usage: true },
  }
  return { body, landings: orderLandings(input.events, landings) }
}

/**
 * 一轮模型输出 → 一条 assistant 消息。
 * - 正文：Chat 的 assistant.content 是单个字符串，多段以空行合并，每段记 lossy(merged-text)；
 * - thinking：开了 reasoning_content 方言且来源同家 → 回填（多段以换行拼接），否则 dropped；
 *   方言开着时**字段必须在**（DeepSeek 带 tools 的请求缺它 400），没有可回填的就给空串；
 * - tool_call：`arguments` 是 JSON 字符串；
 * - 空正文段 dropped（不算 content）；
 * - 既无正文也无工具调用（中止或断流停在思考阶段的一轮）→ 整条不发、思考记 dropped，返回 undefined：
 *   assistant 消息 content 与 tool_calls 至少要有一个，DeepSeek / OpenAI 都 400；而时间线只追加、每次整段回放，
 *   这一轮一旦照发，会话之后每个请求都失败（AdRate 建议 13）。跳过后历史里 user → user 相邻，两家实测接受。
 */
function assistantMessage(
  blocks: readonly IrBlock[],
  origin: { provider: string; api: string; model: string },
  target: { provider: string; api: string; model: string },
  reasoningContent: boolean,
  landings: LandingRecord[],
): ChatMessage | undefined {
  // 空正文段（四条内置流解析都不产，但适配器 / 宿主 / fixture 可能写入）不算 content：先剔除记 dropped，
  // 否则 `content: ""` 又是一条"没有内容"的 assistant，厂商可能同样拒收
  const texts: Extract<IrBlock, { type: "text" }>[] = []
  for (const b of blocks) {
    if (b.type !== "text") continue
    if (b.text.length === 0) land(landings, b.event, "dropped", "none", EMPTY_TEXT_NOTE)
    else texts.push(b)
  }
  const thinkings = blocks.filter((b): b is Extract<IrBlock, { type: "thinking" }> => b.type === "thinking")
  const calls = blocks.filter((b): b is Extract<IrBlock, { type: "tool_call" }> => b.type === "tool_call")
  const foreign = foreignOrigin(origin, target)

  if (texts.length === 0 && calls.length === 0) {
    for (const t of thinkings) land(landings, t.event, "dropped", "none", THINKING_ONLY_NOTE)
    return undefined
  }

  for (const t of texts) {
    if (texts.length > 1)
      land(
        landings,
        t.event,
        "lossy",
        "merged-text",
        "multiple text segments of one turn are merged into a single string",
      )
    else land(landings, t.event, "exact", "assistant-content")
  }
  const replayable = reasoningContent && !foreign
  for (const t of thinkings) {
    if (replayable) land(landings, t.event, "exact", "reasoning_content")
    else if (reasoningContent)
      land(
        landings,
        t.event,
        "dropped",
        "none",
        `thinking from ${origin.provider}/${origin.api} is not filled back in for a model of another family`,
      )
    else
      land(
        landings,
        t.event,
        "dropped",
        "none",
        "Chat Completions has no landing for replaying thinking (no signature, no encrypted item)",
      )
  }
  for (const c of calls) land(landings, c.event, "exact", "tool_calls")

  const msg: ChatMessage = {
    role: "assistant",
    content: texts.length > 0 ? texts.map((t) => t.text).join("\n\n") : null,
  }
  if (calls.length > 0) {
    msg.tool_calls = calls.map((c) => ({
      id: chatToolCallId(c.id),
      type: "function",
      function: { name: c.name, arguments: argumentsOf(c.args) },
    }))
  }
  if (reasoningContent) msg.reasoning_content = replayable ? thinkings.map((t) => t.text).join("\n") : ""
  return msg
}
