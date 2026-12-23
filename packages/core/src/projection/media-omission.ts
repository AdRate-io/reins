/**
 * 媒体被厂商拒收后的缩减（2026-12-23，Onkeep 建议 3）。
 *
 * 请求因图片太多 / 太大被拒时模型轮不到输出，时间线又只追加，下一个 run 带着同一批图照样被拒，会话就此卡死。
 * 循环据此把一部分媒体移出模型视图并写一条 `core.media_omitted`（宪法二：缩减是时间线上的事实，不是内存状态），
 * 之后每一轮都按它呈现：原位换成占位、写明 seq，原件仍在日志里、`recall` 取得回。
 *
 * **只在交给降级层之前替换，`ctx.events` 与投影产物保持原样**：compact 与阈值兜底从视图抽折叠清单，
 * 在投影里就换掉的话清单会漏掉这些图，正好丢了取回的路。代价是所有估算"送出视图"的地方要用 `omissionAwareEstimate`。
 *
 * 全部纯函数。识别"是不是因为媒体被拒"不在这里，见 loop/retry.ts 的 `mediaRejectionOf`。
 */
import type { ContentPart, Event } from "../events/base.js"
import type { CoreEvent, MediaOmittedPayload } from "../events/core.js"
import type { LoweringCapabilities } from "../lowering/types.js"
import type { TokenEstimator } from "./types.js"

/**
 * 第一级缩减后留最近几个媒体。低于两家"图多时收紧单边上限"的门槛（DeepSeek 满 15 张、Claude 超过 20 张，
 * spikes/media-rejection），尺寸偏大的图不再触发，并留出余量：贴着门槛留，之后每多一张就又被拒一次、提示缓存也跟着失效一次
 */
export const MEDIA_KEEP_ON_REJECTION = 10

type OmissionStage = MediaOmittedPayload["stage"]
type MediaPart = Extract<ContentPart, { type: "image" | "video" | "audio" }>

/** 时间线里已移出的片段：事件 seq → 片段在 payload.content 里的下标 → 哪一级移出的 */
export type OmittedMedia = ReadonlyMap<number, ReadonlyMap<number, OmissionStage>>

/** 时间线里全部 `core.media_omitted` 的并集（真源索引）。同一片段记了两次时取后一条 */
export function omittedMediaOf(timeline: readonly Event[]): OmittedMedia {
  const out = new Map<number, Map<number, OmissionStage>>()
  for (const raw of timeline) {
    const e = raw as CoreEvent
    if (e.type !== "core.media_omitted") continue
    for (const { seq, indexes } of e.payload.parts) {
      const at = out.get(seq) ?? new Map<number, OmissionStage>()
      for (const i of indexes) at.set(i, e.payload.stage)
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
 * 全部移出（all）时多一句：问题可能就出在这张图本身，不说的话模型会把同一张超限的图反复取回
 */
function placeholderOf(
  type: MediaPart["type"],
  seq: number,
  stage: OmissionStage,
  nth: number,
  total: number,
): ContentPart {
  const which = total > 1 ? `, media item ${nth} of ${total}` : ""
  const base = `${type} omitted: the provider rejected a request with this conversation's media in it. The original is in the session log at seq ${seq}${which}.`
  const tail =
    stage === "all"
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
    const stage = at.get(i)
    if (stage === undefined || !isMedia(p)) return p
    changed = true
    return placeholderOf(p.type, e.seq, stage, media.findIndex((m) => m.index === i) + 1, media.length)
  })
  return changed ? { ...e, payload: { ...(e.payload as object), content } } : e
}

/**
 * 把已移出的媒体片段换成占位（真源索引）。交给降级层之前调，且在 `hydrateImageRefs` 之前——已移出的图不必再读 BlobStore。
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
  stage: OmissionStage
  parts: MediaOmittedPayload["parts"]
  /** 本次移出几个片段 */
  count: number
}

/**
 * 被拒后这一次移出哪些：视图里还没移出的媒体多于 `MEDIA_KEEP_ON_REJECTION` 个，移出较旧的、留最近这么多；
 * 1 到这么多个，全部移出；一个都没有返回 undefined（与媒体无关，按原样失败）。
 * 每次之后剩余数严格变小、第二级之后归零，所以一次模型调用最多缩减两次，不需要另设计数器。
 *
 * 新旧按 (seq, 下标) 定，不按视图顺序（钉住的消息会被提到前面）。`accepted` 之外的类型不算：
 * 降级层本来就没发它们，移出也救不了这次请求
 */
export function planOmission(
  visible: readonly Event[],
  omitted: OmittedMedia,
  accepted: ReadonlySet<MediaPart["type"]>,
): PlannedOmission | undefined {
  const found = visible
    .flatMap((e) =>
      (contentOf(e) ?? []).flatMap((p, index) =>
        isMedia(p) && accepted.has(p.type) && !omitted.get(e.seq)?.has(index) ? [{ seq: e.seq, index }] : [],
      ),
    )
    .sort((a, b) => a.seq - b.seq || a.index - b.index)
  if (found.length === 0) return undefined
  const stage: OmissionStage = found.length > MEDIA_KEEP_ON_REJECTION ? "oldest" : "all"
  const removed = stage === "oldest" ? found.slice(0, -MEDIA_KEEP_ON_REJECTION) : found
  const bySeq = new Map<number, number[]>()
  for (const { seq, index } of removed) bySeq.set(seq, [...(bySeq.get(seq) ?? []), index])
  return {
    stage,
    parts: [...bySeq].map(([seq, indexes]) => ({ seq, indexes })),
    count: removed.length,
  }
}
