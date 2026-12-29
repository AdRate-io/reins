/**
 * 媒体被厂商拒收后的缩减（2026-12-23，Onkeep 建议 3；同日加坏图）。
 *
 * 请求因图片太多 / 太大、或某张图损坏被拒时模型轮不到输出，时间线又只追加，下一个 run 带着同一批图照样被拒，会话就此卡死。
 * 循环据此把一部分媒体移出模型视图并写一条 `core.media_omitted`（宪法二：缩减是时间线上的事实，不是内存状态），
 * 之后每一轮都按它呈现：原位换成占位、写明 seq，原件仍在日志里、`recall` 取得回。
 *
 * **只在交给降级层之前替换，`ctx.events` 与投影产物保持原样**：compact 与阈值兜底从视图抽折叠清单，
 * 在投影里就换掉的话清单会漏掉这些图，正好丢了取回的路。代价是所有估算"送出视图"的地方要用 `omissionAwareEstimate`。
 * 交给降级层那一步只调 `outgoingView`（repeats.ts），它先过这里的 `omitMedia`。
 *
 * 全部纯函数。识别"是不是因为媒体被拒"不在这里，见 loop/retry.ts 的 `mediaRejectionOf`。
 */
import type { ContentPart, Event } from "../events/base.js"
import type { CoreEvent, MediaOmittedPayload } from "../events/core.js"
import type { LoweringCapabilities, MediaRejection } from "../lowering/types.js"
import type { TokenEstimator } from "./types.js"

/**
 * 第一级缩减后留最近几个媒体。低于两家"图多时收紧单边上限"的门槛（DeepSeek 满 15 张、Claude 超过 20 张，
 * spikes/media-rejection），尺寸偏大的图不再触发，并留出余量：贴着门槛留，之后每多一张就又被拒一次、提示缓存也跟着失效一次
 */
export const MEDIA_KEEP_ON_REJECTION = 10

/** 哪一级移出的、为什么：占位按它写 */
type Omission = Pick<MediaOmittedPayload, "stage" | "reason">
type MediaPart = Extract<ContentPart, { type: "image" | "video" | "audio" }>

/** 时间线里已移出的片段：事件 seq → 片段在 payload.content 里的下标 → 哪一级移出的、为什么 */
export type OmittedMedia = ReadonlyMap<number, ReadonlyMap<number, Omission>>

/** 时间线里全部 `core.media_omitted` 的并集（真源索引）。同一片段记了两次时取后一条 */
export function omittedMediaOf(timeline: readonly Event[]): OmittedMedia {
  const out = new Map<number, Map<number, Omission>>()
  for (const raw of timeline) {
    const e = raw as CoreEvent
    if (e.type !== "core.media_omitted") continue
    const { stage, reason } = e.payload
    for (const { seq, indexes } of e.payload.parts) {
      const at = out.get(seq) ?? new Map<number, Omission>()
      for (const i of indexes) at.set(i, { stage, reason })
      out.set(seq, at)
    }
  }
  return out
}

function isMedia(p: ContentPart): p is MediaPart {
  return p.type === "image" || p.type === "video" || p.type === "audio"
}

/**
 * 一条消息 / 结果里的媒体片段，按出现顺序（真源索引）。占位写的"第几个、共几个"与 brain `recall({ seq, media })` 取第几个
 * 都数它，两边口径不同就会取错图。`index` 是片段在 content 里的下标
 */
export function mediaPartsOf(content: readonly ContentPart[]): { index: number; part: MediaPart }[] {
  return content.flatMap((part, index) => (isMedia(part) ? [{ index, part }] : []))
}

/** 能带媒体的只有用户消息与工具结果；其余事件返回 undefined */
function contentOf(e: Event): readonly ContentPart[] | undefined {
  if (e.type !== "core.user_message" && e.type !== "core.tool_result") return undefined
  const content = (e.payload as { content?: unknown } | null)?.content
  return Array.isArray(content) ? (content as ContentPart[]) : undefined
}

/**
 * 占位文字。片段标 system 信任：是框架的话，落在工具结果的不可信框之外。
 * 只写 seq 与第几个、不提取回工具（core 不知道装没装 recall，与兜底摘要同一惯例）。多个媒体时必须写第几个：
 * 只写 seq 时模型只能整条取回，15 张一起回来又被拒、又移出同样几张（真模型 49 次取回全部无效，spikes/media-rejection/live.mjs）。
 * 全部移出（all）时多一句：问题可能就出在这张图本身，不说的话模型会把同一张超限的图反复取回。
 * 坏图（media_invalid）：厂商点了名的直说是它坏了，模型才能告诉用户是哪一张；没点名、连带移出的说"它或同批的另一个坏了"
 */
function placeholderOf(
  type: MediaPart["type"],
  seq: number,
  { stage, reason }: Omission,
  nth: number,
  total: number,
): ContentPart {
  const which = total > 1 ? `, media item ${nth} of ${total}` : ""
  const why =
    stage === "named"
      ? "the provider could not read it; it is damaged or not a supported format"
      : "the provider rejected a request with this conversation's media in it"
  const base = `${type} omitted: ${why}. The original is in the session log at seq ${seq}${which}.`
  const tail =
    stage === "named"
      ? " The original is that same file, so bringing it back will not help."
      : reason === "media_invalid"
        ? " It, or another item removed at the same time, is damaged or not a supported format."
        : stage === "all"
          ? " It may itself exceed the provider's limits; bringing it back unchanged can be rejected again."
          : ""
  return { type: "text", text: `[${base}${tail}]`, trust: "system" }
}

function omitOne(e: Event, omitted: OmittedMedia): Event {
  const at = omitted.get(e.seq)
  const parts = at === undefined ? undefined : contentOf(e)
  if (at === undefined || parts === undefined) return e
  let changed = false
  const media = mediaPartsOf(parts)
  const content = parts.map((p, i) => {
    const omission = at.get(i)
    if (omission === undefined || !isMedia(p)) return p
    changed = true
    return placeholderOf(p.type, e.seq, omission, media.findIndex((m) => m.index === i) + 1, media.length)
  })
  return changed ? { ...e, payload: { ...(e.payload as object), content } } : e
}

/**
 * 把已移出的媒体片段换成占位（真源索引）。交给降级层之前经 `outgoingView` 调。
 * 没有可换的事件返回原对象；不改动入参
 */
export function omitMedia(events: readonly Event[], omitted: OmittedMedia): Event[] {
  return omitted.size === 0 ? [...events] : events.map((e) => omitOne(e, omitted))
}

/** 估算包装：按移出之后的样子估，已移出的图不再按整张算。没有移出记录时就是原估算器 */
export function omissionAwareEstimate(omitted: OmittedMedia, base: TokenEstimator): TokenEstimator {
  return omitted.size === 0 ? base : (e) => base(omitOne(e, omitted))
}

/** 这个模型收哪几类媒体；一类都不收返回空集 */
export function acceptedMediaOf(
  caps: Pick<LoweringCapabilities, "images" | "video" | "audio">,
): ReadonlySet<MediaPart["type"]> {
  const out = new Set<MediaPart["type"]>()
  if (caps.images) out.add("image")
  if (caps.video === true) out.add("video")
  if (caps.audio === true) out.add("audio")
  return out
}

export interface PlannedOmission {
  stage: MediaOmittedPayload["stage"]
  parts: MediaOmittedPayload["parts"]
  /** 本次移出几个片段 */
  count: number
}

export interface PlanOmissionInput {
  /** 这次请求的视图，图片引用已换回内联（没换回也能算，只是点名的比不上） */
  visible: readonly Event[]
  omitted: OmittedMedia
  /** 模型收的媒体类型。之外的不算：降级层本来就没发它们，移出也救不了这次请求 */
  accepted: ReadonlySet<MediaPart["type"]>
  reason: MediaRejection
  /** 厂商点名的媒体在请求体里的 base64 原文 */
  rejectedMedia: readonly string[] | undefined
  /** 完整时间线：找最后一条模型输出，分出"新来的" */
  timeline: readonly Event[]
}

/** 这几类事件存在，说明它之前的请求厂商收下过 */
const MODEL_OUTPUT_TYPES: ReadonlySet<string> = new Set([
  "core.model_text",
  "core.model_thinking",
  "core.tool_call",
])

/**
 * 被拒后这一次移出哪些：从还没移出的媒体里，取下面第一个非空的；一个媒体都没有返回 undefined（与媒体无关，按原样失败）。
 *
 * 坏图（media_invalid）先走两步：
 * 1. named：厂商点名的，按 base64 逐字相等认。同一张出现几次就一次全认出；
 * 2. recent：最后一条模型输出之后来的。更早的已随上一次请求被收下过，坏的只可能在新来的里（OpenAI 等不报位置的走这条）。
 * 之后与其余拒收相同——坏图走到这里多半是换过模型：上一家收下的，这一家未必收：
 * 3. oldest：多于 `MEDIA_KEEP_ON_REJECTION` 个时移出较旧的，留最近这么多；
 * 4. all：其余全部移出。
 *
 * 每一步都让剩余数严格变小，不会死循环，不设次数上限：DeepSeek 一次只点名一张，N 张不同的坏图就要被拒 N 次。
 * 新旧按 (seq, 下标) 定，不按视图顺序（钉住的消息会被提到前面）
 */
export function planOmission(input: PlanOmissionInput): PlannedOmission | undefined {
  const { visible, omitted, accepted, reason, rejectedMedia, timeline } = input
  const found = visible
    .flatMap((e) =>
      (contentOf(e) ?? []).flatMap((part, index) =>
        isMedia(part) && accepted.has(part.type) && !omitted.get(e.seq)?.has(index)
          ? [{ seq: e.seq, index, part }]
          : [],
      ),
    )
    .sort((a, b) => a.seq - b.seq || a.index - b.index)
  if (found.length === 0) return undefined
  if (reason === "media_invalid") {
    const named = found.filter(({ part }) => "data" in part && rejectedMedia?.includes(part.data) === true)
    if (named.length > 0) return planned("named", named)
    const lastOutput = timeline.reduce(
      (max, e) => (MODEL_OUTPUT_TYPES.has(e.type) ? Math.max(max, e.seq) : max),
      0,
    )
    const recent = found.filter(({ seq }) => seq > lastOutput)
    if (recent.length > 0) return planned("recent", recent)
  }
  return found.length > MEDIA_KEEP_ON_REJECTION
    ? planned("oldest", found.slice(0, -MEDIA_KEEP_ON_REJECTION))
    : planned("all", found)
}

function planned(
  stage: PlannedOmission["stage"],
  removed: readonly { seq: number; index: number }[],
): PlannedOmission {
  const bySeq = new Map<number, number[]>()
  for (const { seq, index } of removed) bySeq.set(seq, [...(bySeq.get(seq) ?? []), index])
  return { stage, parts: [...bySeq].map(([seq, indexes]) => ({ seq, indexes })), count: removed.length }
}
