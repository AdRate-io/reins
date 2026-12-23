/**
 * 映射表：一条完整的时间线事件 → 零到多条 AG-UI 事件。纯函数，无状态；流式增量的状态在 encoder.ts。
 *
 * | reins 事件            | AG-UI                                                                 |
 * | --------------------- | --------------------------------------------------------------------- |
 * | user_message          | TEXT_MESSAGE_START(user) → CONTENT → END                              |
 * | model_text            | TEXT_MESSAGE_START(assistant) → CONTENT → END                         |
 * | model_thinking        | REASONING_START → REASONING_MESSAGE_START → CONTENT → MESSAGE_END → REASONING_END（无正文时只有首尾） |
 * | tool_call             | TOOL_CALL_START → TOOL_CALL_ARGS（整段 JSON）→ TOOL_CALL_END           |
 * | tool_result           | TOOL_CALL_RESULT（isError 与 spilled 放 metadata）                      |
 * | 其余 core.* 与 ext.*  | CUSTOM，name = 事件 type，value = 事件本身（审批弹窗、感知、预算等都在这里） |
 *
 * 内容片段只有文本能进 AG-UI 的消息正文；图片以占位文本代替并在 metadata.reins.dropped 里声明（P7：有损必声明）。
 * 有媒体片段时另在 metadata.reins.parts 给出不含字节的展示片段（`displayPartsOf`，AdRate 建议 19），
 * 前端据此按原顺序渲染、拿 blobId 去宿主自己的鉴权路由取图。
 */
import {
  type ContentPart,
  type CoreEventPayloads,
  type CoreEventType,
  type Event,
  isImageRef,
  renderToolReference,
} from "@reinsjs/core"
import type { AguiDisplayPart, AguiEvent, AguiEventType, ReinsMetadata } from "./types.js"

/** 每种事件会翻成哪些 AG-UI 事件类型（按顺序）；测试据此逐条核对 */
export const AGUI_MAPPING: Record<CoreEventType | "ext.*", readonly AguiEventType[]> = {
  "core.user_message": ["TEXT_MESSAGE_START", "TEXT_MESSAGE_CONTENT", "TEXT_MESSAGE_END"],
  "core.model_text": ["TEXT_MESSAGE_START", "TEXT_MESSAGE_CONTENT", "TEXT_MESSAGE_END"],
  "core.model_thinking": [
    "REASONING_START",
    "REASONING_MESSAGE_START",
    "REASONING_MESSAGE_CONTENT",
    "REASONING_MESSAGE_END",
    "REASONING_END",
  ],
  "core.tool_call": ["TOOL_CALL_START", "TOOL_CALL_ARGS", "TOOL_CALL_END"],
  "core.tool_result": ["TOOL_CALL_RESULT"],
  "core.system_note": ["CUSTOM"],
  "core.approval_request": ["CUSTOM"],
  "core.approval_decision": ["CUSTOM"],
  "core.compaction": ["CUSTOM"],
  "core.handoff": ["CUSTOM"],
  "core.memory_op": ["CUSTOM"],
  "core.budget_usage": ["CUSTOM"],
  "core.run_paused": ["CUSTOM"],
  "core.run_resumed": ["CUSTOM"],
  "core.tools_bound": ["CUSTOM"],
  "core.tool_started": ["CUSTOM"],
  "core.run_ended": ["CUSTOM"],
  "core.media_omitted": ["CUSTOM"],
  "core.error": ["CUSTOM"],
  "ext.*": ["CUSTOM"],
}

export interface MapContext {
  /** 本轮 assistant 文本消息的 id，tool_call 用它做 parentMessageId */
  parentMessageId?: string
}

/** 内容片段 → 一段文本。非文本片段以占位符代替并记入 dropped */
export function partsToText(parts: readonly ContentPart[]): { text: string; dropped: string[] } {
  const dropped: string[] = []
  const text = parts
    .map((p) => {
      switch (p.type) {
        case "text":
          return p.text
        case "tool_reference":
          return renderToolReference(p)
        case "image":
        case "video":
        case "audio":
          dropped.push(`${p.type}:${p.mime}`)
          return `[${p.type} ${p.mime}]`
        default: {
          const _exhaustive: never = p
          return _exhaustive
        }
      }
    })
    .join("\n")
  return { text, dropped }
}

/**
 * 内容片段 → 前端展示片段（AdRate 建议 19）。与 content 逐个对应、顺序相同、**永不含字节**：
 * 只按白名单挑字段新建对象，绝不展开原片段（`{ ...p }` 会把 `data` 带出去）。
 * 图片只有引用形态（`isImageRef`）才带 `blobId`，内联或畸形的只给 mime；`tool_reference` 与正文同一写法转成文本。
 */
export function displayPartsOf(content: readonly ContentPart[]): AguiDisplayPart[] {
  return content.map((p): AguiDisplayPart => {
    switch (p.type) {
      case "text":
        return { type: "text", text: p.text }
      case "tool_reference":
        return { type: "text", text: renderToolReference(p) }
      case "image":
        return isImageRef(p)
          ? { type: "image", mime: p.mime, blobId: p.blobId }
          : { type: "image", mime: p.mime }
      case "video":
      case "audio":
        return { type: p.type, mime: p.mime }
      default: {
        const _exhaustive: never = p
        return _exhaustive
      }
    }
  })
}

export function reinsMetadata(event: Event, dropped: string[] = []): { metadata: { reins: ReinsMetadata } } {
  const reins: ReinsMetadata = { seq: event.seq, eventId: event.id, type: event.type }
  if (dropped.length > 0) reins.dropped = dropped
  return { metadata: { reins } }
}

type P<T extends CoreEventType> = CoreEventPayloads[T]

export function mapEvent(event: Event, ctx: MapContext = {}): AguiEvent[] {
  const timestamp = event.at
  const meta = (dropped: string[] = []) => ({ timestamp, ...reinsMetadata(event, dropped) })

  switch (event.type) {
    case "core.user_message": {
      const { content } = event.payload as P<"core.user_message">
      const { text, dropped } = partsToText(content)
      const messageId = event.id
      // START 与 END 带同一份完整 metadata.reins：AG-UI 客户端拼消息时按顶层键"后写整个替换"合并三帧的
      // metadata（@ag-ui/core mergeMetadata），只挂 START 的 provenance / dropped / parts 会被 END 冲掉。
      // CONTENT 只带基础字段，与此前相同
      // 每次调用新建一份，两帧不共用对象（宿主改其中一帧不串到另一帧）
      const full = () => {
        const m = meta(dropped)
        // provenance 是 server 进行中投递的对账键；只有 user_message 带出，其余事件输出不变
        if (event.provenance !== undefined) m.metadata.reins.provenance = { ...event.provenance }
        // 写入者不是用户本人时带出（分支任务、宿主写的、分支回复）；actor user 的三帧与此前逐字相同
        if (event.actor !== "user") m.metadata.reins.actor = event.actor
        if (dropped.length > 0) m.metadata.reins.parts = displayPartsOf(content)
        return m
      }
      const out: AguiEvent[] = [{ type: "TEXT_MESSAGE_START", messageId, role: "user", ...full() }]
      if (text.length > 0) out.push({ type: "TEXT_MESSAGE_CONTENT", messageId, delta: text, ...meta() })
      out.push({ type: "TEXT_MESSAGE_END", messageId, ...full() })
      return out
    }
    case "core.model_text": {
      const { text } = event.payload as P<"core.model_text">
      const messageId = event.id
      const out: AguiEvent[] = [{ type: "TEXT_MESSAGE_START", messageId, role: "assistant", ...meta() }]
      if (text.length > 0) out.push({ type: "TEXT_MESSAGE_CONTENT", messageId, delta: text, ...meta() })
      out.push({ type: "TEXT_MESSAGE_END", messageId, ...meta() })
      return out
    }
    case "core.model_thinking": {
      const { text } = event.payload as P<"core.model_thinking">
      const messageId = event.id
      const out: AguiEvent[] = [{ type: "REASONING_START", messageId, ...meta() }]
      // 加密 reasoning 只有 replay 没有正文：不造空消息，首尾事件让前端知道"这里想过"
      if (text.length > 0) {
        out.push(
          { type: "REASONING_MESSAGE_START", messageId, role: "reasoning", ...meta() },
          { type: "REASONING_MESSAGE_CONTENT", messageId, delta: text, ...meta() },
          { type: "REASONING_MESSAGE_END", messageId, ...meta() },
        )
      }
      out.push({ type: "REASONING_END", messageId, ...meta() })
      return out
    }
    case "core.tool_call": {
      const { toolCallId, name, args } = event.payload as P<"core.tool_call">
      return [
        {
          type: "TOOL_CALL_START",
          toolCallId,
          toolCallName: name,
          ...(ctx.parentMessageId !== undefined ? { parentMessageId: ctx.parentMessageId } : {}),
          ...meta(),
        },
        { type: "TOOL_CALL_ARGS", toolCallId, delta: argumentsTextOf(args), ...meta() },
        { type: "TOOL_CALL_END", toolCallId, ...meta() },
      ]
    }
    case "core.tool_result": {
      const { toolCallId, content, isError, spilled } = event.payload as P<"core.tool_result">
      const { text, dropped } = partsToText(content)
      const m = meta(dropped)
      // isError / spilled 是 reins 特有信息，AG-UI 结果事件没有对应字段，放 metadata 不丢
      const reins: ReinsMetadata & { isError: boolean; spilled?: { blobId: string; summary: string } } = {
        ...m.metadata.reins,
        isError,
        ...(spilled !== undefined ? { spilled } : {}),
        // 有媒体片段时给展示片段（与 dropped 同出同缺），工具产出的图片引用也能被前端显示
        ...(dropped.length > 0 ? { parts: displayPartsOf(content) } : {}),
      }
      return [
        {
          type: "TOOL_CALL_RESULT",
          messageId: event.id,
          toolCallId,
          content: text,
          role: "tool",
          timestamp,
          metadata: { reins },
        },
      ]
    }
    default:
      // 运维与脑子事件：原样交给前端，name 就是事件 type（core.approval_request 等），前端按需弹窗或忽略
      return [{ type: "CUSTOM", name: event.type, value: event, ...meta() }]
  }
}

/**
 * 工具入参 → AG-UI 的 ARGS 文本。core 不变式：时间线里 `tool_call.args` 是字符串 ⟺ 它就是模型写的线上原文
 * （解析失败或二次编码解不成对象时存原文，见 core `decodeToolArgumentsText`），原样给出；再 stringify 一层，
 * 前端拼出的 arguments 就成了带引号的 JSON 字符串字面量，看不到模型真正写了什么。与 lowering-fetch 写侧的 argumentsOf 同一口径
 */
function argumentsTextOf(args: unknown): string {
  return typeof args === "string" ? args : JSON.stringify(args ?? {})
}
