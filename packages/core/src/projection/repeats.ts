/**
 * 模型自己钉的笔记，原处还看得见就不再贴一遍；原处被折走了，才另外贴出来（2026-12-29，Onkeep 建议 13）。
 *
 * 模型调 `pin` 写下的笔记原本在同一次请求里出现两遍：一遍在调用参数里，一遍是紧跟着的 system_note，在用户位置；
 * 同批还有别的调用时它排在全部结果之后，像用户刚插了一句。
 *
 * **只在交给降级层之前去，`ctx.events`、投影产物与日志都不变**：交接从视图里找要带走的笔记、`pin` 从视图里判同文、
 * 整理与阈值兜底从视图里算幸存者，在投影里就藏掉的话三处都会漏，而且不报错。放在最后一步，漏了只是多显示一遍。
 * 代价与媒体移出相同：估算送出视图的地方都要先过 `withoutRepeats`。
 *
 * ⚠️ 整理的摘要也有两份（开头一份、`compact` 调用参数里一份），**刻意不去重**：开头那份告诉模型"这是更早的事"。去掉它，
 * 模型留了最近几轮时会把摘要里的旧进度当成最新的，真模型对照没过线（brain 盘点「维护警示」）。
 */
import type { Event } from "../events/base.js"
import type { CoreEventOf } from "../events/core.js"
import { isPinNote } from "./fold.js"
import { type OmittedMedia, omitMedia } from "./media-omission.js"

type ToolCall = CoreEventOf<"core.tool_call">

/** 入参里的各个字符串值，去首尾空白、去空。不认参数名：core 不知道、也不该知道各工具的参数形状 */
function writtenIn(call: ToolCall): string[] {
  const args: unknown = call.payload.args
  if (typeof args !== "object" || args === null) return []
  return Object.values(args).flatMap((v) => (typeof v === "string" && v.trim() !== "" ? [v.trim()] : []))
}

/**
 * 模型钉的笔记，且写下它的那次调用就在 `calls` 里、文字一致（有 Socket 改写过入参的不一致，照旧送两份）。
 * 没有 `pinId` 的老笔记（v0.36.0 之前）也照旧送两份：那时的回执不写编号，编号只在这条笔记的外框上（`pinIdOf` 退回 seq），
 * 去掉它模型就不知道报几号，换不了也撤不掉
 */
function repeatsItsCall(e: Event, calls: ReadonlyMap<string, ToolCall>): boolean {
  if (e.actor !== "model" || e.parentId === undefined || !isPinNote(e)) return false
  const { text, pinId } = (e as CoreEventOf<"core.system_note">).payload
  const call = calls.get(e.parentId)
  return pinId !== undefined && call !== undefined && writtenIn(call).includes(text)
}

/** 去掉模型写过、写下它的那次调用还在 `events` 里的笔记（真源索引）。不改入参；没有可去的返回内容相同的新数组 */
export function withoutRepeats(events: readonly Event[]): Event[] {
  const calls = new Map<string, ToolCall>()
  for (const e of events) if (e.type === "core.tool_call") calls.set(e.id, e as ToolCall)
  return events.filter((e) => !repeatsItsCall(e, calls))
}

/**
 * 交给降级层的视图（真源索引）：先把移出的媒体换成占位，再去掉重复。runLoop、TanStack 适配器、回放重算请求都只调它，
 * 且在 `hydrateImageRefs` 之前——已移出的图不必再读 BlobStore
 */
export function outgoingView(events: readonly Event[], omitted: OmittedMedia): Event[] {
  return withoutRepeats(omitMedia(events, omitted))
}
