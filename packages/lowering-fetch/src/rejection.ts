/**
 * 三线共用：厂商是不是因为请求里的媒体或体积拒收（`LoweringOutcome.rejected` / `HttpError.rejected`）。
 * 认得出才给，core 据此移出一部分媒体再试一次；认不出返回 undefined，照原来的失败处理。
 *
 * 图片超限与图片损坏在三家都是笼统的 400 `invalid_request_error`，只能认句子。每条来自真实错误体
 * （格号见 spikes/media-rejection 的 results- 与 broken-2026-12-23.json）；**没实测过的措辞不写**——OpenAI 单张 patches 超限就没见到过文案。
 * 只认明说图片出了什么事的整句，不用 `/image/` 这类宽匹配：错误文案常带 `messages.3.content.1.image…` 这样的路径，与原因无关。
 *
 * 坏图另要定位到是哪一张（`rejectedMediaIn`）：Claude 与 DeepSeek 会报请求体里的路径，据此只移出那一张；OpenAI 不报。
 */
import type { LoweringOutcome, MediaRejection } from "@reinsjs/core"
import type { FetchApi } from "./models.js"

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

const MEDIA_INVALID_PATTERNS: readonly RegExp[] = [
  // Claude：截断、其实是网页（claude/cut、text）
  /could not process image/i,
  // Claude：空（claude/empty）
  /image cannot be empty/i,
  // Claude：类型标错（claude/mime）。认得出字节的在呈现时已纠正（core `sniffImageMime`），这里兜认不出的
  /image was specified using the \S+ media type, but the image appears to be/i,
  // DeepSeek 两个端口：截断（ds*/cut）；其实是网页、空（ds*/text、empty）
  /you have uploaded an (?:invalid|unsupported) image/i,
  // 不是 base64（claude、ds*/notB64）。这几句太泛（工具入参、文档也可能这么报），要求路径正好停在内容块或它的 image 上
  /messages(?:\.\d+|\[\d+\])(?:\.content(?:\.\d+|\[\d+\])){1,2}(?:\.image[\w.]*)?: (?:invalid base64 data|base64 decode error)/i,
  // OpenAI Responses：不是 base64（openai/notB64）；截断（openai/cut）；其实是网页、空（openai/text、empty）
  /image_url must be valid base64/i,
  /image_url could not parse image/i,
  /image_url unsupported image format/i,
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
  if (MEDIA_INVALID_PATTERNS.some((re) => re.test(text))) return "media_invalid"
  return undefined
}

/**
 * 各协议的错误文案怎么写请求体里的位置：Anthropic 是 `messages.2.content.0.content.1`，Chat 是 `.messages[2].content[2]`；
 * Responses 不报。**只认本协议自己的写法**：Chat 线经中转站接 Claude 时，中转站先把请求转成 Anthropic 形状（抽走 system、
 * 合并消息），再原样透传上游的点号路径，那些下标指的不是我们的请求体，照走会把好图点成坏图
 */
const MESSAGE_PATH: Partial<Record<FetchApi, RegExp>> = {
  "anthropic-messages": /messages\.\d+(?:\.content\.\d+)+/,
  "openai-chat": /messages\[\d+\]\.content\[\d+\]/,
}

/**
 * 厂商点名的媒体在请求体里的 base64 原文；没报路径、路径不是本协议的写法、走不到媒体时返回 undefined，不猜。
 * 返回原文而不是下标：请求体里的位置经过合并、后移、上浮，反推回事件很绕，拿原文比对逐字相等就是它
 *
 * @param api 请求走的协议
 * @param body 发出去的请求体
 * @param text 错误体原文，或流内错误的文案
 */
export function rejectedMediaIn(api: FetchApi, body: unknown, text: string): string[] | undefined {
  // Claude 在 details.paths 里一次列出全部坏图；其余只在文案开头报一条
  const paths =
    (api === "anthropic-messages" ? detailPathsOf(text) : undefined) ??
    MESSAGE_PATH[api]?.exec(text)?.slice(0, 1) ??
    []
  const found = new Set<string>()
  for (const path of paths) {
    const data = mediaDataAt(body, path)
    if (data !== undefined) found.add(data)
  }
  return found.size > 0 ? [...found] : undefined
}

/** `error.details.paths`；正文不是 JSON（流内错误）、被中转站包过一层或没有这个字段时返回 undefined */
function detailPathsOf(text: string): string[] | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return undefined
  }
  const paths = (parsed as { error?: { details?: { paths?: unknown } } } | null)?.error?.details?.paths
  return Array.isArray(paths) && paths.length > 0
    ? paths.filter((p): p is string => typeof p === "string")
    : undefined
}

/** 沿路径走请求体，走到带媒体的块就取它的 base64 */
function mediaDataAt(body: unknown, path: string): string | undefined {
  let node: unknown = body
  for (const key of path.match(/\w+/g) ?? []) {
    if (node === null || typeof node !== "object" || !Object.hasOwn(node, key)) return undefined
    node = (node as Record<string, unknown>)[key]
    const data = mediaDataOf(node)
    if (data !== undefined) return data
  }
  return undefined
}

/** 请求体里的一个内容块带的 base64：Anthropic `source.data`，Chat data URL 里 `;base64,` 之后（mime 自己可能带逗号）。空图是 "" */
function mediaDataOf(node: unknown): string | undefined {
  const block = node as { source?: { data?: unknown }; image_url?: { url?: unknown } } | null | undefined
  if (typeof block?.source?.data === "string") return block.source.data
  const url = block?.image_url?.url
  if (typeof url !== "string") return undefined
  const at = url.indexOf(";base64,")
  return at < 0 ? undefined : url.slice(at + ";base64,".length)
}

/** 流内错误帧的 outcome 设上判定（文案取 `errorMessage`）；认不出不写字段 */
export function withRejection(out: LoweringOutcome): LoweringOutcome {
  const rejected = mediaRejectionOf(undefined, out.errorMessage ?? "")
  if (rejected !== undefined) out.rejected = rejected
  return out
}
