/**
 * pi-ai 流 → 事件草稿。
 *
 * 只在响应收尾（done / error）时按最终消息的内容块产出草稿：签名类回放数据（Anthropic signature、
 * OpenAI reasoning item）在块结束时才齐，等收尾最稳。增量只通过 onDelta 给 UI。
 * 中断或出错时把已产出的部分内容也交出去 —— 日志要记录"发生过什么"，是否继续由循环决定。
 */
import type { AssistantMessage, AssistantMessageEvent } from "@earendil-works/pi-ai"
import {
  type CoreEventDraft,
  HISTORY_DIGEST_KEY,
  type LoweringOutcome,
  type LoweringStreamContext,
  toolCallArgumentsMeta,
  unwrapToolArguments,
} from "@reinsjs/core"
import type { ModelOrigin } from "./to-request.js"

/** `historyDigest`：产出这条回答的请求的前文指纹，记进思考的 replay（core `checkThinkingHistory`） */
export function draftsOf(msg: AssistantMessage, historyDigest?: string): CoreEventDraft[] {
  const origin: ModelOrigin = { provider: msg.provider, api: msg.api, model: msg.model }
  const drafts: CoreEventDraft[] = []
  for (const block of msg.content) {
    if (block.type === "thinking") {
      const replay: Record<string, unknown> = { ...origin }
      if (block.thinkingSignature) replay.thinkingSignature = block.thinkingSignature
      if (block.redacted) replay.redacted = true
      if (historyDigest !== undefined) replay[HISTORY_DIGEST_KEY] = historyDigest
      drafts.push({ type: "core.model_thinking", actor: "model", payload: { text: block.thinking }, replay })
    } else if (block.type === "text") {
      if (block.text.length === 0) continue
      const replay: Record<string, unknown> = { ...origin }
      if (block.textSignature) replay.textSignature = block.textSignature
      drafts.push({ type: "core.model_text", actor: "model", payload: { text: block.text }, replay })
    } else if (block.type === "toolCall") {
      const replay: Record<string, unknown> = { ...origin }
      if (block.thoughtSignature) replay.thoughtSignature = block.thoughtSignature
      if (block.namespace !== undefined) replay.namespace = block.namespace
      // pi-ai 的 parseStreamingJson 对二次编码的入参同样只解一层、交出字符串，与 fetch 版同一规则再解一层
      const decoded = unwrapToolArguments(block.arguments)
      drafts.push({
        type: "core.tool_call",
        actor: "model",
        payload: {
          toolCallId: block.id,
          name: block.name,
          args: decoded.args,
          ...toolCallArgumentsMeta(decoded),
        },
        replay,
      })
    }
  }
  return drafts
}

function outcomeOf(msg: AssistantMessage, stopReason: LoweringOutcome["stopReason"]): LoweringOutcome {
  const usage: LoweringOutcome["usage"] = { input: msg.usage.input, output: msg.usage.output }
  if (msg.usage.cacheRead) usage.cacheRead = msg.usage.cacheRead
  if (msg.usage.cacheWrite) usage.cacheWrite = msg.usage.cacheWrite
  const out: LoweringOutcome = { stopReason, usage, costUsd: msg.usage.cost.total }
  if (msg.errorMessage) out.errorMessage = msg.errorMessage
  if (msg.responseModel) out.responseModel = msg.responseModel
  return out
}

/**
 * pi-ai 自己判出"上游流没收尾就断了"时抛的原文（0.85.1：Anthropic 线、Responses 线、Codex WebSocket 线），经 error 事件透传过来。
 * 流提前断是瞬断，按结构化 `retryable: true` 交给 core——core 不再从文案里认这类措辞。
 * ⚠️ 这是 pi-ai 的措辞，升级 pi-ai 时复核（它自己的 utils/retry.js 用同一组字样）
 */
const PI_STREAM_CUT_SHORT: readonly string[] = [
  "Anthropic stream ended before message_stop",
  "OpenAI Responses stream ended before a terminal response event",
  "WebSocket stream closed before response.completed",
]

function isPiStreamCutShort(message: string | undefined): boolean {
  return message !== undefined && PI_STREAM_CUT_SHORT.some((m) => message.includes(m))
}

export async function* consumeStream(
  events: AsyncIterable<AssistantMessageEvent>,
  ctx: LoweringStreamContext = {},
  historyDigest?: string,
): AsyncGenerator<CoreEventDraft, LoweringOutcome> {
  for await (const ev of events) {
    switch (ev.type) {
      case "text_delta":
        ctx.onDelta?.({ kind: "text", index: ev.contentIndex, delta: ev.delta })
        break
      case "thinking_delta":
        ctx.onDelta?.({ kind: "thinking", index: ev.contentIndex, delta: ev.delta })
        break
      case "toolcall_delta":
        ctx.onDelta?.({ kind: "tool_args", index: ev.contentIndex, delta: ev.delta })
        break
      case "done": {
        yield* draftsOf(ev.message, historyDigest)
        // pi-ai 的 "deferred" 是异步批处理句柄，第一版不支持，按 stop 收尾并保留 rawStopReason 给排查
        const reason = ev.reason === "deferred" ? "stop" : ev.reason
        return outcomeOf(ev.message, reason)
      }
      case "error": {
        yield* draftsOf(ev.error, historyDigest)
        const out = outcomeOf(ev.error, ev.reason)
        if (out.stopReason === "error" && isPiStreamCutShort(out.errorMessage)) out.retryable = true
        return out
      }
      default:
        break
    }
  }
  // pi-ai 流在 done / error 之前就结束了：流提前断，结构化标成可重试（LoweringOutcome.retryable）。
  // error 那支只认 pi-ai 自己报的"流提前结束"（PI_STREAM_CUT_SHORT），其余上游错误不给，交 core 按状态码与文案兜底
  // （pi-ai 的 "terminated" 等照旧被认出）
  return {
    stopReason: "error",
    usage: { input: 0, output: 0 },
    errorMessage: "the pi-ai stream ended before done / error",
    retryable: true,
  }
}
