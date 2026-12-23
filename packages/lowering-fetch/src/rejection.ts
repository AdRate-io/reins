/**
 * 三线共用：厂商是不是因为请求里的媒体或体积拒收（`LoweringOutcome.rejected` / `HttpError.rejected`）。
 * 认得出才给，core 据此移出一部分媒体再试一次；认不出返回 undefined，照原来的失败处理。
 *
 * 图片超限在三家都是笼统的 400 `invalid_request_error`，只能认句子。每条来自真实错误体
 * （格号见 spikes/media-rejection/results-2026-12-23.json）；**没实测过的措辞不写**——OpenAI 单张 patches 超限就没见到过文案。
 * 只认明说图片限制的整句，不用 `/image/` 这类宽匹配：错误文案常带 `messages.3.content.1.image…` 这样的路径，与限制无关。
 */
import type { LoweringOutcome, MediaRejection } from "@reinsjs/core"

const MEDIA_LIMIT_PATTERNS: readonly RegExp[] = [
  // DeepSeek Chat：单边超限（D4）、满 15 张后收紧的单边超限（D1）
  /image is too large to process/i,
  // DeepSeek Chat：张数（D2）
  /too many images: max/i,
  // Claude：单边超限（A3）、超过 20 张后收紧的单边超限（A1）
  /image dimensions exceed max allowed size/i,
  // Claude：张数（A2）
  /too many images and documents/i,
  // Claude：单张字节数（A4）
  /image exceeds [\d.]+ ?MB maximum/i,
  // OpenAI Responses：张数（O1）
  /max \d+ images allowed per request/i,
]

/**
 * Anthropic 的错误类型 request_too_large（官方文档 Errors 一节）：流内错误帧的文案以它开头，HTTP 错误体里是 `"type":"…"`；
 * 中转站把上游错误体整段塞进字符串时引号带反斜杠
 */
const REQUEST_TOO_LARGE = /(?:^|"type\\*"\s*:\s*\\*")request_too_large\b/i

/**
 * @param status HTTP 状态码；流内错误帧没有，传 undefined
 * @param text 错误体原文，或流内错误的 `<code>: <message>`
 *
 * 文案命中时**不看状态码**：有的网关以 200 + JSON 回错误，中转站也会把上游的 400 包成 5xx
 */
export function mediaRejectionOf(status: number | undefined, text: string): MediaRejection | undefined {
  if (MEDIA_LIMIT_PATTERNS.some((re) => re.test(text))) return "media_limit"
  if (status === 413 || REQUEST_TOO_LARGE.test(text)) return "request_too_large"
  return undefined
}

/** 流内错误帧的 outcome 设上判定（文案取 `errorMessage`）；认不出不写字段 */
export function withRejection(out: LoweringOutcome): LoweringOutcome {
  const rejected = mediaRejectionOf(undefined, out.errorMessage ?? "")
  if (rejected !== undefined) out.rejected = rejected
  return out
}
