/**
 * 交接新会话的开场草稿（runLoop 与 TanStack 适配器共用，两处开场形状不分叉）。
 *
 * 形状：seq 1 摘要说明 → 意图带来的开场事件（如 pin，原样）→ 触发消息（有才写）。
 *
 * 发起者如实记（宪法二：事件带真实发起者；全库审查 2026-11-25 #52）：
 * - 摘要是交接决定者写的：`intent.by`（缺省 model），不再一律记成宿主说明——模型写的摘要不该拿 system 信任；
 * - 触发消息复用旧会话一条 user_message 时（`intent.triggerEventId`，可信通道 §3.3）**按事件引用**：只复制它的文本片段
 *   （落盘形状原样，含各段 trust）与事件 actor / trust，provenance 是 `HANDOFF_REUSED_SOURCE` + 原事件 id；不带图片等媒体（新会话不能引用旧会话的 blob）。
 *   复制品刻意不用 `HANDOFF_PROVENANCE_SOURCE`：框上的 `source="you"` 认的是 actor model + 交接来源，分支里交接缺省复用的是
 *   主会话写来的 `fork.task` / `fork.message`（actor 也是 model），同一来源会把别人写的任务标成"你写的"；
 *   不按文字反查：同一句话可能出自用户、也可能出自分支回报，按文字认会把分支的话记成用户的；
 * - 没有来源 id（模型自拟，含被工具结果里的注入诱导写的）记在交接决定者名下、单段、trust 按 actor 缺省；
 * - 摘要与自拟触发消息的 provenance 指回旧会话的 `core.handoff` 事件，审计分得清这句话从哪来。
 *
 * 摘要说明的 `payload.kind` 刻意仍是 `"host"`、不随 actor 改：kind 是说明的类别（"perception" / "pin" / "request"
 * 之外的通用说明一律 host，工具表变化说明也是 actor system + kind host），不表示谁写的——谁写的只看 actor。
 * 另加 "handoff" 类别要扩 SystemNotePayload 闭集并同步入口白名单 `NOTE_KINDS`（读侧不校验 kind、不必升 schemaVersion），
 * 而降级层与脑子模块按 kind 的分支对它都该与 host 同样处理，换来的只是重复 actor + provenance 已经给出的信息。
 *
 * 模型看到的长相按 trust 定（core `presentParts` / `presentNote`）：模型写的摘要与自拟触发消息进 relayed 框，
 * 复用的用户原话不加框、复用的分支回报照原来的片段信任呈现。
 */
import type { ContentPart, Event, Provenance } from "../events/base.js"
import type { CoreEventOf } from "../events/core.js"
import type { EventDraft } from "../events/create.js"
import type { HandoffIntent } from "./types.js"

/** 交接开场事件 provenance 的来源名：摘要与自拟触发消息（与 brain handoff 模块带过去的 pin 同名） */
export const HANDOFF_PROVENANCE_SOURCE = "handoff"

/** 按事件引用复用的触发消息的来源名（ref 是旧会话里原事件的 id）；与 `HANDOFF_PROVENANCE_SOURCE` 分开，见文件头 */
export const HANDOFF_REUSED_SOURCE = "handoff.reused"

/**
 * @param handoffEvent 旧会话刚写下的 `core.handoff`（摘要与自拟触发消息的出处）
 * @param timeline 旧会话完整时间线（按 `intent.triggerEventId` 找触发消息的来源事件）
 */
export function handoffOpeningDrafts(
  intent: HandoffIntent,
  handoffEvent: Event,
  timeline: readonly Event[],
): EventDraft[] {
  const by = intent.by ?? "model"
  const fromHandoff: Provenance = { source: HANDOFF_PROVENANCE_SOURCE, ref: handoffEvent.id }
  const opening: EventDraft[] = [
    {
      type: "core.system_note",
      actor: by,
      payload: { kind: "host", text: intent.summary },
      provenance: fromHandoff,
    },
    ...(intent.opening ?? []),
  ]
  if (intent.triggerMessage === undefined) return opening
  const source = sourceOf(intent.triggerEventId, timeline)
  const texts = source?.payload.content.filter(
    (p): p is Extract<ContentPart, { type: "text" }> => p.type === "text",
  )
  opening.push(
    source && texts && texts.length > 0
      ? {
          type: "core.user_message",
          actor: source.actor,
          trust: source.trust,
          payload: { content: texts },
          provenance: { source: HANDOFF_REUSED_SOURCE, ref: source.id },
        }
      : {
          type: "core.user_message",
          actor: by,
          payload: { content: [{ type: "text", text: intent.triggerMessage }] },
          provenance: fromHandoff,
        },
  )
  return opening
}

/** 按 id 找来源 user_message；找不到（id 不是本会话的 user_message）按模型自拟处理 */
function sourceOf(
  id: string | undefined,
  timeline: readonly Event[],
): CoreEventOf<"core.user_message"> | undefined {
  if (id === undefined) return undefined
  const e = timeline.find((x) => x.id === id)
  return e?.type === "core.user_message" ? (e as CoreEventOf<"core.user_message">) : undefined
}
