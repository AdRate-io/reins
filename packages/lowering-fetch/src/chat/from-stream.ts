/**
 * Chat Completions 流 → 事件草稿。
 *
 * 只在流收尾时按拼好的块产出草稿（与 lowering-pi 同策略：日志里只存完整块），增量经 onDelta 给 UI。
 * 中断或出错时把已拼出的部分内容也交出去——日志要记录"发生过什么"，是否继续由循环决定。
 *
 * chunk 形状（OpenAI 规范 + DeepSeek 已验证的 `delta.reasoning_content`）：
 *   choices[0].delta.{ content, reasoning_content, tool_calls[{ index, id?, function: { name?, arguments? } }] }
 *   choices[0].finish_reason 在末块；usage 在带 stream_options.include_usage 的最后一个 chunk（choices 可能为空数组）
 *   `data: [DONE]` 收尾。未知字段一律忽略（CF 网关会多个 "p"，OpenAI 常带 system_fingerprint / obfuscation）。
 */
import {
  type CoreEventDraft,
  decodeToolArgumentsText,
  type LoweringOutcome,
  type LoweringStreamContext,
  type TokenUsage,
  toolCallArgumentsMeta,
} from "@reinsjs/core"
import type { ModelOrigin } from "../ir.js"
import { withRejection } from "../rejection.js"
import { failedOutcome, openaiErrorRetryable, withRetryable } from "../retryable.js"
import type { SseMessage } from "../sse.js"
import { costOf, type ModelCost } from "../usage.js"

interface ChatChunk {
  model?: unknown
  choices?: {
    delta?: {
      content?: unknown
      reasoning_content?: unknown
      tool_calls?: { index?: unknown; id?: unknown; function?: { name?: unknown; arguments?: unknown } }[]
    }
    finish_reason?: unknown
  }[]
  usage?: ChatUsage | null
  /** 中转站 / 兼容端点在流里下发的错误帧：`data: {"error":{"message","type","code"}}` */
  error?: { message?: unknown; type?: unknown; code?: unknown } | null
}

interface ChatUsage {
  prompt_tokens?: unknown
  completion_tokens?: unknown
  prompt_tokens_details?: { cached_tokens?: unknown } | null
  /** DeepSeek 原生字段，与 prompt_tokens_details.cached_tokens 同值 */
  prompt_cache_hit_tokens?: unknown
}

export interface ChatStreamInput {
  messages: AsyncIterable<SseMessage>
  origin: ModelOrigin
  cost?: ModelCost
  /** 宿主中止信号：读流被中止时据此判"aborted"还是本地超时 */
  signal?: AbortSignal
  timedOut?: () => boolean
  timeoutMs?: number
}

/** 拼装中的一轮输出 */
class ChatAssembly {
  reasoning = ""
  text = ""
  readonly calls = new Map<number, { id: string; name: string; args: string }>()
  /** 最近写入的工具调用槽：上游省略 index 时，不带新 id 的增量续到这里 */
  lastCallIndex: number | undefined
  finish: string | undefined
  usage: ChatUsage | undefined
  responseModel: string | undefined
  /** 流里的 error 帧（与 Anthropic / Responses 线的 error 事件同口径：文案 "<code>: <message>"） */
  error: { code: string; message: string } | undefined
  /** onDelta 用的块序号：按首次出现顺序分配 */
  private readonly blockIndex = new Map<string, number>()

  indexOf(key: string): number {
    let i = this.blockIndex.get(key)
    if (i === undefined) {
      i = this.blockIndex.size
      this.blockIndex.set(key, i)
    }
    return i
  }

  drafts(origin: ModelOrigin): CoreEventDraft[] {
    const out: CoreEventDraft[] = []
    const replay: Record<string, unknown> = { ...origin }
    if (this.reasoning.length > 0)
      out.push({ type: "core.model_thinking", actor: "model", payload: { text: this.reasoning }, replay })
    if (this.text.length > 0)
      out.push({ type: "core.model_text", actor: "model", payload: { text: this.text }, replay })
    for (const [, c] of [...this.calls.entries()].sort((a, b) => a[0] - b[0])) {
      const decoded = decodeToolArgumentsText(c.args)
      out.push({
        type: "core.tool_call",
        actor: "model",
        payload: { toolCallId: c.id, name: c.name, args: decoded.args, ...toolCallArgumentsMeta(decoded) },
        replay,
      })
    }
    return out
  }
}

function num(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined
}

/** OpenAI 的 prompt_tokens 含缓存命中部分；core 的 input 是未命中数，所以要减掉 */
export function usageOf(u: ChatUsage | undefined): TokenUsage {
  const prompt = num(u?.prompt_tokens) ?? 0
  const cached = num(u?.prompt_tokens_details?.cached_tokens) ?? num(u?.prompt_cache_hit_tokens) ?? 0
  const usage: TokenUsage = { input: Math.max(0, prompt - cached), output: num(u?.completion_tokens) ?? 0 }
  if (cached > 0) usage.cacheRead = cached
  return usage
}

/**
 * tool_calls 增量落哪个槽。OpenAI 规范要求带 index，按它拼；个别兼容端点省略 index（每个调用整块下发、只带 id），
 * 这时一律塞进 0 号槽会把并行调用并成一个、入参拼成 '{..}{..}'（全库审查 #71）。省略时：来了与当前槽不同的非空 id
 * 就开新槽（编号接在已有最大号之后），否则续到当前槽（分片的后续增量通常不再带 id）。
 */
function callSlotOf(tc: { index?: unknown; id?: unknown }, a: ChatAssembly): number {
  const given = num(tc.index)
  if (given !== undefined) return given
  const current = a.lastCallIndex === undefined ? undefined : a.calls.get(a.lastCallIndex)
  const id = typeof tc.id === "string" && tc.id !== "" ? tc.id : undefined
  if (
    current !== undefined &&
    a.lastCallIndex !== undefined &&
    (id === undefined || current.id === "" || current.id === id)
  )
    return a.lastCallIndex
  return a.calls.size === 0 ? 0 : Math.max(...a.calls.keys()) + 1
}

function apply(chunk: ChatChunk, a: ChatAssembly, ctx: LoweringStreamContext) {
  if (chunk.error && typeof chunk.error === "object") {
    const e = chunk.error
    const code = typeof e.code === "string" || typeof e.code === "number" ? String(e.code) : undefined
    a.error = {
      code: code ?? (typeof e.type === "string" && e.type !== "" ? e.type : "error"),
      message: typeof e.message === "string" ? e.message : "",
    }
    return
  }
  if (typeof chunk.model === "string" && chunk.model !== "") a.responseModel = chunk.model
  if (chunk.usage && typeof chunk.usage === "object") a.usage = chunk.usage
  const choice = chunk.choices?.[0]
  if (!choice) return
  const d = choice.delta
  if (d) {
    if (typeof d.reasoning_content === "string" && d.reasoning_content !== "") {
      a.reasoning += d.reasoning_content
      ctx.onDelta?.({ kind: "thinking", index: a.indexOf("thinking"), delta: d.reasoning_content })
    }
    if (typeof d.content === "string" && d.content !== "") {
      a.text += d.content
      ctx.onDelta?.({ kind: "text", index: a.indexOf("text"), delta: d.content })
    }
    for (const tc of d.tool_calls ?? []) {
      const index = callSlotOf(tc, a)
      a.lastCallIndex = index
      let call = a.calls.get(index)
      if (!call) {
        call = { id: "", name: "", args: "" }
        a.calls.set(index, call)
      }
      if (typeof tc.id === "string" && tc.id !== "") call.id = tc.id
      if (typeof tc.function?.name === "string" && tc.function.name !== "") call.name = tc.function.name
      if (typeof tc.function?.arguments === "string" && tc.function.arguments !== "") {
        call.args += tc.function.arguments
        ctx.onDelta?.({ kind: "tool_args", index: a.indexOf(`tool:${index}`), delta: tc.function.arguments })
      }
    }
  }
  if (typeof choice.finish_reason === "string") a.finish = choice.finish_reason
}

/**
 * 停止原因，判定顺序固定：先看 finish_reason 是否"没正常说完"，最后才看有没有 tool_call——
 * 截断（length）、过滤、没收尾的流里也可能已有半截 tool_call，先判 toolUse 会把截断藏起来（全库审查 #28）。
 * - 流里的 error 帧 → error，文案 "<code>: <message>" 带厂商原文（rate_limit 之类 core 按文案判可重试，额度 / 鉴权不重试）；
 * - length → length；content_filter / insufficient_system_resource（DeepSeek 服务端资源不足）/ aborted（服务端中止）
 *   → error 并把原因写进 errorMessage——core 只按文案判是否重试，资源不足那条写明 temporarily unavailable 让它值得再试；
 * - 没有 finish_reason：没等到 [DONE]，或等到了却既无正文也无 tool_call → error "stream ended before finish_reason"（可重试）；
 * - 其余（stop / tool_calls / 未知值、或 [DONE] 收尾但网关吞了 finish_reason）：有 tool_call 就是 toolUse
 *   （强制 tool_choice 时官方 finish_reason 是 stop，F0 实测），否则 stop。
 * "可重试"只指本次尝试还没落任何输出：已流出正文或 tool_call 草稿时 core 一律不重试（重试判据是"落了几条输出"），
 * run 以 error 结束时 core 把这次响应里的 tool_call 收尾成"没执行"（全库审查 #13）；length 结局 core 把最后一个调用收尾成"输出触顶、没执行"（入参可能是半截，OPT-261125-2）。
 */
function outcomeOf(a: ChatAssembly, cost: ModelCost | undefined, sawDone: boolean): LoweringOutcome {
  const usage = usageOf(a.usage)
  const out: LoweringOutcome = { stopReason: "stop", usage }
  const c = costOf(usage, cost)
  if (c !== undefined) out.costUsd = c
  if (a.responseModel) out.responseModel = a.responseModel

  if (a.error) {
    out.stopReason = "error"
    out.errorMessage = `${a.error.code}: ${a.error.message}`
    return withRetryable(withRejection(out), openaiErrorRetryable(a.error.code))
  }
  switch (a.finish) {
    case "length":
      out.stopReason = "length"
      return out
    case "content_filter":
      out.stopReason = "error"
      out.errorMessage = "finish_reason=content_filter: the provider's content filter cut this output short"
      return withRetryable(out, false)
    case "insufficient_system_resource":
      out.stopReason = "error"
      out.errorMessage = "finish_reason=insufficient_system_resource (service temporarily unavailable)"
      return withRetryable(out, true)
    case "aborted":
      out.stopReason = "error"
      out.errorMessage = "finish_reason=aborted: the server aborted this generation"
      return out
    case undefined:
      if (!sawDone || (a.text.length === 0 && a.calls.size === 0)) {
        out.stopReason = "error"
        out.errorMessage = "stream ended before finish_reason"
        return withRetryable(out, true)
      }
      break
    default:
      // stop / tool_calls / 未知值
      break
  }
  if (a.calls.size > 0) out.stopReason = "toolUse"
  return out
}

export async function* consumeChatStream(
  input: ChatStreamInput,
  ctx: LoweringStreamContext = {},
): AsyncGenerator<CoreEventDraft, LoweringOutcome> {
  const a = new ChatAssembly()
  let sawDone = false
  try {
    for await (const msg of input.messages) {
      if (msg.data === "[DONE]") {
        sawDone = true
        break
      }
      let chunk: ChatChunk
      try {
        chunk = JSON.parse(msg.data) as ChatChunk
      } catch {
        // 解析不了的一帧：跳过而不是整条流作废，末尾若因此缺 finish_reason 会记 error
        continue
      }
      apply(chunk, a, ctx)
      if (a.error) break
    }
  } catch (err) {
    yield* a.drafts(input.origin)
    const base = outcomeOf(a, input.cost, false)
    if (input.signal?.aborted) return failedOutcome(base, "aborted", "aborted by host")
    if (input.timedOut?.())
      return failedOutcome(
        base,
        "error",
        `request timed out: no data for ${input.timeoutMs ?? "?"}ms (stream ended before finish_reason)`,
        true,
      )
    return failedOutcome(base, "error", errorText(err))
  }
  yield* a.drafts(input.origin)
  return outcomeOf(a, input.cost, sawDone)
}

function errorText(err: unknown): string {
  if (err instanceof Error) {
    const cause = (err as { cause?: { code?: unknown; message?: unknown } }).cause
    const code = typeof cause?.code === "string" ? ` (${cause.code})` : ""
    return `${err.message}${code}`
  }
  return String(err)
}
