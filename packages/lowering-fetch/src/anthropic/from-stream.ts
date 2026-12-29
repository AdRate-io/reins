/**
 * Anthropic Messages 流 → 事件草稿。
 *
 * 只在流收尾时按拼好的内容块产出草稿（signature 在 content_block_stop 前才齐），增量经 onDelta 给 UI。
 * 中断或出错时把已拼出的部分内容也交出去——日志要记录"发生过什么"，是否继续由循环决定。
 *
 * 事件形状（厂商 SSE，按 data.type 分派，不看 event: 行；F0 A7 实测）：
 *   message_start{ message: { id, model, usage: { input_tokens, cache_creation_input_tokens, cache_read_input_tokens } } }
 *   content_block_start{ index, content_block: text | thinking | redacted_thinking | tool_use }
 *   content_block_delta{ index, delta: text_delta | thinking_delta | signature_delta | input_json_delta }
 *   content_block_stop{ index }
 *   message_delta{ delta: { stop_reason, stop_sequence, stop_details? }, usage: { output_tokens, … } }
 *   message_stop / ping / error{ error: { type, message } }
 * 未知字段一律忽略（厂商自带 "p" 填充；CF 网关原样透传）。
 */
import {
  type CoreEventDraft,
  type DecodedToolArguments,
  decodeToolArgumentsText,
  HISTORY_DIGEST_KEY,
  type LoweringOutcome,
  type LoweringStreamContext,
  type TokenUsage,
  toolCallArgumentsMeta,
  unwrapToolArguments,
} from "@reinsjs/core"
import type { ModelOrigin } from "../ir.js"
import { withRejection } from "../rejection.js"
import { anthropicErrorRetryable, failedOutcome, withRetryable } from "../retryable.js"
import type { SseMessage } from "../sse.js"
import { costOf, type ModelCost } from "../usage.js"

interface AnthropicUsage {
  input_tokens?: unknown
  output_tokens?: unknown
  cache_creation_input_tokens?: unknown
  cache_read_input_tokens?: unknown
  /** 缓存写按存活期拆开（厂商字段）；没有时按宿主配的 cacheTtl 算 */
  cache_creation?: { ephemeral_5m_input_tokens?: unknown; ephemeral_1h_input_tokens?: unknown } | null
}

interface AnthropicStreamEvent {
  type?: unknown
  message?: { id?: unknown; model?: unknown; usage?: AnthropicUsage | null }
  index?: unknown
  content_block?: {
    type?: unknown
    text?: unknown
    thinking?: unknown
    signature?: unknown
    data?: unknown
    id?: unknown
    name?: unknown
    input?: unknown
  }
  delta?: {
    type?: unknown
    text?: unknown
    thinking?: unknown
    signature?: unknown
    partial_json?: unknown
    stop_reason?: unknown
    stop_sequence?: unknown
    stop_details?: { category?: unknown; explanation?: unknown } | null
  }
  usage?: AnthropicUsage | null
  error?: { type?: unknown; message?: unknown }
}

type Block =
  | { kind: "text"; text: string }
  /** closed：收到了它的 content_block_stop，厂商说完了这一块 */
  | { kind: "thinking"; thinking: string; signature: string; closed: boolean }
  | { kind: "redacted_thinking"; data: string }
  | { kind: "tool_use"; id: string; name: string; input: unknown; json: string }
  | { kind: "other"; type: string }

export interface AnthropicStreamInput {
  messages: AsyncIterable<SseMessage>
  origin: ModelOrigin
  cost?: ModelCost
  signal?: AbortSignal
  timedOut?: () => boolean
  timeoutMs?: number
  /** 请求里全部断点共同的存活期（`uniformCacheTtl` 判出，混用时不给）；上游没给缓存写分档时据此决定按哪档价算（全库审查 #74） */
  cacheTtl?: "5m" | "1h"
  /** 产出这轮思考的前文指纹，存进思考事件的 replay，回放时比对（core `checkThinkingHistory`） */
  historyDigest?: string
}

/** pi-ai 对 redacted_thinking 的正文约定，两条降级路线的事件互换 */
export const REDACTED_THINKING_TEXT = "[Reasoning redacted]"

function str(v: unknown): string | undefined {
  return typeof v === "string" ? v : undefined
}
function num(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined
}

/**
 * 有 input_json_delta 拼出的文本就按线上原文解码；没有就用 content_block_start 的 input（已是解析过的值：
 * 对象原样，字符串交 unwrapToolArguments 试多解一层，其余按 {}）。存下的非对象入参写侧会包成 { value }（声明 lossy）。
 */
function decodeInput(json: string, fallback: unknown): DecodedToolArguments {
  if (json.trim() !== "") return decodeToolArgumentsText(json)
  if (typeof fallback === "string") return unwrapToolArguments(fallback)
  return { args: typeof fallback === "object" && fallback !== null ? fallback : {}, unwrapped: false }
}

class AnthropicAssembly {
  readonly blocks = new Map<number, Block>()
  start: AnthropicUsage | undefined
  delta: AnthropicUsage | undefined
  responseModel: string | undefined
  stopReason: string | undefined
  stopDetails: { category?: unknown; explanation?: unknown } | undefined
  error: { type: string; message: string } | undefined
  sawStop = false

  drafts(origin: ModelOrigin, historyDigest?: string): CoreEventDraft[] {
    const bound = historyDigest !== undefined ? { [HISTORY_DIGEST_KEY]: historyDigest } : {}
    const out: CoreEventDraft[] = []
    for (const [, b] of [...this.blocks.entries()].sort((x, y) => x[0] - y[0])) {
      const replay: Record<string, unknown> = { ...origin }
      switch (b.kind) {
        case "thinking":
          // 签名在、正文为空（display omitted）也要留草稿：下一轮必须原样回放
          if (b.thinking.length === 0 && b.signature.length === 0) break
          // 说完了而签名是空的（千问正常如此）也记成 ""：说到一半断了的不记，写侧靠这个区分。不看型号声明、总是记，
          // 宿主以后再声明 acceptsUnsignedThinking 时历史就能用上
          if (b.signature.length > 0 || b.closed) replay.thinkingSignature = b.signature
          out.push({
            type: "core.model_thinking",
            actor: "model",
            payload: { text: b.thinking },
            replay: { ...replay, ...bound },
          })
          break
        case "redacted_thinking":
          replay.thinkingSignature = b.data
          replay.redacted = true
          out.push({
            type: "core.model_thinking",
            actor: "model",
            payload: { text: REDACTED_THINKING_TEXT },
            replay: { ...replay, ...bound },
          })
          break
        case "text":
          if (b.text.length > 0)
            out.push({ type: "core.model_text", actor: "model", payload: { text: b.text }, replay })
          break
        case "tool_use": {
          const decoded = decodeInput(b.json, b.input)
          out.push({
            type: "core.tool_call",
            actor: "model",
            payload: {
              toolCallId: b.id,
              name: b.name,
              args: decoded.args,
              ...toolCallArgumentsMeta(decoded),
            },
            replay,
          })
          break
        }
        case "other":
          break
      }
    }
    return out
  }

  hasToolUse(): boolean {
    for (const b of this.blocks.values()) if (b.kind === "tool_use") return true
    return false
  }
}

/**
 * Anthropic 的 input_tokens 本就不含缓存部分（与 core 语义一致）；message_start 报输入侧，message_delta 报输出
 * （累计值）并可能再报一次输入侧，以后到的为准。
 */
export function usageOf(start: AnthropicUsage | undefined, delta: AnthropicUsage | undefined): TokenUsage {
  const pick = (k: keyof AnthropicUsage) => num(delta?.[k]) ?? num(start?.[k])
  const usage: TokenUsage = { input: pick("input_tokens") ?? 0, output: pick("output_tokens") ?? 0 }
  const read = pick("cache_read_input_tokens")
  const write = pick("cache_creation_input_tokens")
  if (read) usage.cacheRead = read
  if (write) usage.cacheWrite = write
  return usage
}

function apply(ev: AnthropicStreamEvent, a: AnthropicAssembly, ctx: LoweringStreamContext) {
  switch (ev.type) {
    case "message_start": {
      const model = str(ev.message?.model)
      if (model) a.responseModel = model
      if (ev.message?.usage) a.start = ev.message.usage
      break
    }
    case "content_block_start": {
      const index = num(ev.index)
      const cb = ev.content_block
      if (index === undefined || !cb) break
      const type = str(cb.type) ?? "unknown"
      switch (type) {
        case "text":
          a.blocks.set(index, { kind: "text", text: str(cb.text) ?? "" })
          break
        case "thinking":
          a.blocks.set(index, {
            kind: "thinking",
            thinking: str(cb.thinking) ?? "",
            signature: str(cb.signature) ?? "",
            closed: false,
          })
          break
        case "redacted_thinking":
          a.blocks.set(index, { kind: "redacted_thinking", data: str(cb.data) ?? "" })
          break
        case "tool_use":
          a.blocks.set(index, {
            kind: "tool_use",
            id: str(cb.id) ?? "",
            name: str(cb.name) ?? "",
            input: cb.input,
            json: "",
          })
          break
        default:
          a.blocks.set(index, { kind: "other", type })
      }
      break
    }
    case "content_block_delta": {
      const index = num(ev.index)
      const d = ev.delta
      if (index === undefined || !d) break
      const b = a.blocks.get(index)
      if (!b) break
      switch (d.type) {
        case "text_delta": {
          const t = str(d.text)
          if (b.kind === "text" && t) {
            b.text += t
            ctx.onDelta?.({ kind: "text", index, delta: t })
          }
          break
        }
        case "thinking_delta": {
          const t = str(d.thinking)
          if (b.kind === "thinking" && t) {
            b.thinking += t
            ctx.onDelta?.({ kind: "thinking", index, delta: t })
          }
          break
        }
        case "signature_delta": {
          const s = str(d.signature)
          if (b.kind === "thinking" && s) b.signature += s
          break
        }
        case "input_json_delta": {
          const j = str(d.partial_json)
          if (b.kind === "tool_use" && j) {
            b.json += j
            ctx.onDelta?.({ kind: "tool_args", index, delta: j })
          }
          break
        }
        default:
          break
      }
      break
    }
    case "content_block_stop": {
      const index = num(ev.index)
      const b = index === undefined ? undefined : a.blocks.get(index)
      if (b?.kind === "thinking") b.closed = true
      break
    }
    case "message_delta": {
      const reason = str(ev.delta?.stop_reason)
      if (reason) a.stopReason = reason
      if (ev.delta?.stop_details && typeof ev.delta.stop_details === "object")
        a.stopDetails = ev.delta.stop_details
      if (ev.usage) a.delta = { ...a.delta, ...ev.usage }
      break
    }
    case "message_stop":
      a.sawStop = true
      break
    case "error":
      a.error = { type: str(ev.error?.type) ?? "error", message: str(ev.error?.message) ?? "" }
      break
    default:
      // ping 与未知事件：无事可做
      break
  }
}

/**
 * 停止原因，判定顺序固定：流里的 error → 截断 / 拒答 / 没收尾 → 最后才看有没有 tool_use 块——
 * 半截 tool_use 也是 tool_use 块，先判 toolUse 会把截断与拒答藏起来（全库审查 #28）。
 * - 流里的 error 事件 → error（overloaded_error 的文案含 Overloaded，core 判可重试）；
 * - max_tokens 与 model_context_window_exceeded → length；
 * - refusal → error 并把 stop_details 写进 errorMessage（厂商分类器拒答，不是瞬断，core 不会重试）；
 * - 没等到 message_stop 也没有 stop_reason → error "stream ended before message_stop"（可重试）；
 * - 其余（end_turn / stop_sequence / pause_turn / tool_use / 未知值）：有 tool_use 块即 toolUse，否则 stop。
 * "可重试"只指本次尝试还没落任何输出：已流出正文或 tool_use 草稿时 core 一律不重试（重试判据是"落了几条输出"），
 * run 以 error 结束时 core 把这次响应里的 tool_use 收尾成"没执行"（全库审查 #13）；length 结局 core 把最后一个调用收尾成"输出触顶、没执行"（入参可能是半截，OPT-261125-2）。
 */
/**
 * 缓存写里 1 小时存活期的 token 数：优先读厂商的 cache_creation 分档（后到的 message_delta 为准）；
 * 没有分档时，只有请求里的断点全是 1h（cacheTtl "1h"）才全部算 1 小时；混用时按 5 分钟价，成本偏低不偏高。
 */
function oneHourWritesOf(a: AnthropicAssembly, usage: TokenUsage, cacheTtl: "5m" | "1h" | undefined): number {
  const reported =
    num(a.delta?.cache_creation?.ephemeral_1h_input_tokens) ??
    num(a.start?.cache_creation?.ephemeral_1h_input_tokens)
  if (reported !== undefined) return reported
  const hasSplit = a.delta?.cache_creation != null || a.start?.cache_creation != null
  return !hasSplit && cacheTtl === "1h" ? (usage.cacheWrite ?? 0) : 0
}

function outcomeOf(a: AnthropicAssembly, input: AnthropicStreamInput): LoweringOutcome {
  const usage = usageOf(a.start, a.delta)
  const out: LoweringOutcome = { stopReason: "stop", usage }
  const c = costOf(usage, input.cost, { cacheWrite1h: oneHourWritesOf(a, usage, input.cacheTtl) })
  if (c !== undefined) out.costUsd = c
  if (a.responseModel) out.responseModel = a.responseModel

  if (a.error) {
    out.stopReason = "error"
    out.errorMessage = `${a.error.type}: ${a.error.message}`
    return withRetryable(withRejection(out), anthropicErrorRetryable(a.error.type))
  }
  switch (a.stopReason) {
    case "max_tokens":
    case "model_context_window_exceeded":
      out.stopReason = "length"
      return out
    case "refusal": {
      out.stopReason = "error"
      const category = str(a.stopDetails?.category)
      const explanation = str(a.stopDetails?.explanation)
      out.errorMessage = `stop_reason=refusal${category ? ` (${category})` : ""}: the provider's classifier refused to answer${explanation ? `: ${explanation}` : ""}`
      return withRetryable(out, false)
    }
    case undefined:
      if (!a.sawStop) {
        out.stopReason = "error"
        out.errorMessage = "stream ended before message_stop"
        return withRetryable(out, true)
      }
      break
    default:
      // end_turn / stop_sequence / pause_turn / tool_use / 未知值
      break
  }
  if (a.hasToolUse()) out.stopReason = "toolUse"
  return out
}

export async function* consumeAnthropicStream(
  input: AnthropicStreamInput,
  ctx: LoweringStreamContext = {},
): AsyncGenerator<CoreEventDraft, LoweringOutcome> {
  const a = new AnthropicAssembly()
  try {
    for await (const msg of input.messages) {
      let ev: AnthropicStreamEvent
      try {
        ev = JSON.parse(msg.data) as AnthropicStreamEvent
      } catch {
        // 解析不了的一帧：跳过而不是整条流作废，末尾若因此缺 message_stop 会记 error
        continue
      }
      apply(ev, a, ctx)
      if (a.error) break
    }
  } catch (err) {
    yield* a.drafts(input.origin, input.historyDigest)
    const base = outcomeOf(a, input)
    if (input.signal?.aborted) return failedOutcome(base, "aborted", "aborted by host")
    if (input.timedOut?.())
      return failedOutcome(
        base,
        "error",
        `request timed out: no data for ${input.timeoutMs ?? "?"}ms (stream ended before message_stop)`,
        true,
      )
    return failedOutcome(base, "error", errorText(err))
  }
  yield* a.drafts(input.origin, input.historyDigest)
  return outcomeOf(a, input)
}

function errorText(err: unknown): string {
  if (err instanceof Error) {
    const cause = (err as { cause?: { code?: unknown } }).cause
    const code = typeof cause?.code === "string" ? ` (${cause.code})` : ""
    return `${err.message}${code}`
  }
  return String(err)
}
