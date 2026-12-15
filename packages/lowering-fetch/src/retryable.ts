/**
 * 三线共用：一次失败值不值得重试（`LoweringOutcome.retryable`）。降级层判定得出才给，判不出返回 undefined，
 * 交 core `isTransientFailure` 按状态码与文案兜底。core 不再从本包的报错措辞里猜意思，措辞只给人看。
 *
 * 本包判定得出的出口：
 * - 流提前结束（没等到 `finish_reason` / `response.completed` / `message_stop`）、空档超时 → true；
 * - 流里收到厂商的错误帧 → 按该协议的错误类型查下面两张表，表里没有的不给；
 * - 厂商内容过滤 / 分类器拒答 → false（同一输入再问一遍多半还是被拦）。
 * 流读取途中抛出的其它错误（连接被掐等）不给：错误对象已经丢了，只剩文案，交 core 兜底照旧认 `terminated` 之类。
 */
import type { LoweringOutcome } from "@reinsjs/core"

/**
 * Anthropic 错误类型（Messages API 文档 Errors 一节）：429 rate_limit_error、500 api_error、504 timeout_error、
 * 529 overloaded_error 是服务端暂时性的；400 / 401 / 402 / 403 / 404 / 413 对应的几类是请求或账户本身的问题
 */
const ANTHROPIC_TRANSIENT: ReadonlySet<string> = new Set([
  "rate_limit_error",
  "api_error",
  "timeout_error",
  "overloaded_error",
])
const ANTHROPIC_PERMANENT: ReadonlySet<string> = new Set([
  "invalid_request_error",
  "authentication_error",
  "billing_error",
  "permission_error",
  "not_found_error",
  "request_too_large",
])

/**
 * OpenAI 系（Chat Completions 与 Responses，含兼容端点）错误帧里的 `code` / `type`（OpenAI 文档 Error codes 一节与
 * Responses `response.failed` 的错误码）：限流、服务端错误、过载是暂时性的；鉴权、额度、请求不合法、超上下文是永久的。
 * 额度用尽（`insufficient_quota`）同为 429，但重试无用，归永久
 */
const OPENAI_TRANSIENT: ReadonlySet<string> = new Set([
  "rate_limit_exceeded",
  "rate_limit_error",
  "server_error",
  "api_error",
  "overloaded_error",
  "engine_overloaded",
  "slow_down",
  "service_unavailable",
  "vector_store_timeout",
])
const OPENAI_PERMANENT: ReadonlySet<string> = new Set([
  "invalid_request_error",
  "invalid_prompt",
  "authentication_error",
  "invalid_api_key",
  "permission_error",
  "insufficient_quota",
  "context_length_exceeded",
])

function lookup(
  transient: ReadonlySet<string>,
  permanent: ReadonlySet<string>,
  kind: string,
): boolean | undefined {
  if (transient.has(kind)) return true
  if (permanent.has(kind)) return false
  return undefined
}

/** Anthropic 流里 `error` 事件的 `error.type` */
export function anthropicErrorRetryable(type: string): boolean | undefined {
  return lookup(ANTHROPIC_TRANSIENT, ANTHROPIC_PERMANENT, type)
}

/** OpenAI 系错误帧的 `code`（或缺 code 时的 `type`）；中转站给的数字码不在表里，交 core 按文案开头的状态码兜底 */
export function openaiErrorRetryable(code: string): boolean | undefined {
  return lookup(OPENAI_TRANSIENT, OPENAI_PERMANENT, code)
}

/** 给 outcome 设上判定；undefined 不写字段（`exactOptionalPropertyTypes`） */
export function withRetryable(out: LoweringOutcome, retryable: boolean | undefined): LoweringOutcome {
  if (retryable !== undefined) out.retryable = retryable
  return out
}

/**
 * 流读取途中抛错时的收尾：在按已收到内容算出的 outcome 上改写结局。`retryable` 必须重新定——
 * 按已收内容算会得出"流提前结束 → true"，而真正的原因是抛出的那个错误
 */
export function failedOutcome(
  base: LoweringOutcome,
  stopReason: "error" | "aborted",
  errorMessage: string,
  retryable?: boolean,
): LoweringOutcome {
  const { retryable: _drop, ...rest } = base
  return withRetryable({ ...rest, stopReason, errorMessage }, retryable)
}
