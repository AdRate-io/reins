/**
 * 上下文口径：把投影的粗估校准成真实上下文（B8；2026-12-25 起估多了也修正，Onkeep 建议 10）。
 *
 * 粗估与真实的差来自两头：
 * - 估少：系统提示、工具表、签名块等不在估算里，真实 input 可高出一倍；
 * - 估多：有的供应商（中转站）把请求里的历史思考直接丢掉，思考越积越多，估算越来越偏高，过早请模型整理。
 *   DeepSeek 官方带工具时会把历史思考拼进上下文，所以不能一律不算思考，只能按上一次请求的实际用量修正。
 *
 * 两头不对称：估少的后果是被供应商以"上下文超长"拒收，不重试也不自动缩减，会话可能就此卡住；估多只是整理提前。
 * 所以正的修正照单全收，负的修正要先判用量可信、并且最多减到"当前视图里的思考"为止。
 *
 * 阈值兜底、感知读数、到线整理请求必须同一把尺（踩坑 40）：每轮只在 `project()` 算一次，结果在 `ProjectionStats.contextTokens`，
 * 循环放进 `TurnContext.budget.contextTokens`，其余各处只读它，不要各自重算。
 */
import type { Event } from "../events/base.js"
import {
  type BudgetUsagePayload,
  type CoreEvent,
  contextTokensOf,
  type ErrorPayload,
} from "../events/core.js"
import { statusFromMessage } from "../loop/retry.js"
import type { ModelRef } from "../lowering/types.js"
import { estimateTotal } from "./estimate.js"
import type { TokenEstimator } from "./types.js"

/** 校准后的真实上下文：估算 + 修正。修正为负时最多减掉思考那部分：正文、工具结果确实发出去了，不该减 */
export function calibrateTokens(total: number, thinking: number, overhead: number): number {
  return total + Math.max(overhead, -thinking)
}

/** 事件里 core.model_thinking 的估算合计 */
export function estimateThinking(events: readonly Event[], estimate: TokenEstimator): number {
  return estimateTotal(
    events.filter((e) => e.type === "core.model_thinking"),
    estimate,
  )
}

/**
 * 上一次请求的"真实上下文 − 当时送出视图的估算"。
 *
 * 用**加法**校准而不是比例：系统提示与工具表整轮不变，差额基本是常量；比例会随历史变长把误差放大
 * （负修正时更糟：读进一个大文件，文件也跟着被打折）。
 * 数据来自日志最后一条带 contextEstimate 的 budget_usage；没有可对照的请求、算出非有限值（宿主 / 适配器写进 NaN、Infinity）
 * 都回 0：日志里一条坏用量不该让 project() 在 run 起步就抛错。
 *
 * 可以为负，但只在给了 `model` 且那次用量可信时（`trustsNegative`），否则按 0。直接用它的人要经 `calibrateTokens` 封底，
 * 别自己加到估算上。
 */
export function contextOverheadOf(timeline: readonly Event[], model?: ModelRef): number {
  for (let i = timeline.length - 1; i >= 0; i--) {
    const e = timeline[i] as CoreEvent | undefined
    if (e?.type !== "core.budget_usage" || e.payload.contextEstimate === undefined) continue
    const overhead = contextTokensOf(e.payload.tokens) - e.payload.contextEstimate
    if (!Number.isFinite(overhead)) return 0
    if (overhead >= 0) return overhead
    return model !== undefined && trustsNegative(e.payload, model, timeline.slice(i + 1)) ? overhead : 0
  }
  return 0
}

/**
 * 实际比估算少时，这次用量信不信得过。全部满足才信：
 * 1. 记录带着思考估算与模型，且模型与当前相同（换了模型，旧的差额说明不了新的）；
 * 2. 实际用量不低于"当时估算 − 当时思考"的一半：供应商没报用量时库记成 0、只报未命中缓存的部分，都落在这条之外（踩坑 77）。
 *    取一半不取全部：粗估把非 ASCII 按一字一 token 算，中文多的会话正文本身就会估高；
 * 3. 它之后没有请求因内容被拒：中转站换了上游、又开始计思考时，被拒一次就退回保守估算，由阈值兜底裁下来，不会反复撞同一个错。
 */
function trustsNegative(usage: BudgetUsagePayload, model: ModelRef, after: readonly Event[]): boolean {
  const { contextEstimate = 0, thinkingEstimate, model: usedModel } = usage
  if (thinkingEstimate === undefined || !Number.isFinite(thinkingEstimate)) return false
  if (usedModel?.provider !== model.provider || usedModel.id !== model.id) return false
  if (contextTokensOf(usage.tokens) < (contextEstimate - thinkingEstimate) / 2) return false
  return !after.some((e) => e.type === "core.error" && rejectsContent(e.payload as ErrorPayload))
}

const MODEL_CALL_CATEGORIES: ReadonlySet<string> = new Set(["provider", "lowering", "tanstack-ai"])

/** 各家说"上下文超长"的措辞。只收完整说法：单认 "too long" 会把"等太久"的超时也算进来 */
const OVERLONG = /\b(?:prompt|input) is too long\b|\bcontext[ _-](?:length|window|limit)|\bmaximum context\b/i

/** 额度、鉴权类的措辞：与上下文大小无关。有的厂商把欠费也报成 400，流内错误则没有状态码，所以不能只看状态码 */
const ACCOUNT =
  /insufficient[ _](?:quota|balance|funds)|credit balance|\bbilling\b|authentication|unauthorized|permission|api[ _-]?key/i

/**
 * 请求内容被拒，可能就是上下文超长。两种误判都有代价：漏认，会话每次都撞同一个超长错误、就此卡住；
 * 多认，下一个 run 按虚高的估算机械裁掉旧轮次，模型没有自己整理的机会。所以按能确定的程度依次判：
 * 1. 文案说了超长就算，不看状态码与 retryable：中转站会把它包成 200 或 5xx；
 * 2. 能确定无关的不算：可重试的；模型已读过请求的（出了半截、记了输入用量，如拒答与内容过滤）；没发出去的（LoweringError）；
 *    额度与鉴权；
 * 3. 其余看状态码：400 / 413 / 422 算；取不出、或是说明不了问题的 2xx 外壳，保守算。
 * `detail.toolCallId` 在的是适配器"客户端工具没拦住"，借用同一类别、不是模型请求失败。
 */
function rejectsContent(p: ErrorPayload): boolean {
  const detail = p.detail
  if (!MODEL_CALL_CATEGORIES.has(p.category) || detail?.toolCallId !== undefined) return false
  if (OVERLONG.test(p.message)) return true
  if (p.retryable || detail?.name === "LoweringError" || ACCOUNT.test(p.message)) return false
  if (Number(detail?.partialOutput) > 0) return false
  if (Number((detail?.usage as { input?: unknown } | null | undefined)?.input) > 0) return false
  const status = statusFromMessage(p.message)
  return (
    status === undefined ||
    (status >= 200 && status < 300) ||
    status === 400 ||
    status === 413 ||
    status === 422
  )
}
