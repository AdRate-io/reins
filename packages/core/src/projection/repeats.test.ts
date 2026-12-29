/**
 * 模型写过的笔记不贴第二遍（docs/implementation-plans/2026-12-29-自己写的话只出现一次.md §3.2）。
 * 与真降级层、脑子模块装在一起的样子见 brain `repeats.cross.test.ts`。
 */
import { describe, expect, it } from "vitest"
import type { Actor, Event } from "../events/base.js"
import type { CoreEventOf, CoreEventPayloads, CoreEventType } from "../events/core.js"
import { createCoreEvent } from "../events/create.js"
import { createCoreRegistry } from "../events/registry.js"
import { roughTokenEstimate } from "./estimate.js"
import { isPinNote, pinIdOf } from "./fold.js"
import { omittedMediaOf } from "./media-omission.js"
import { project } from "./project.js"
import { outgoingView, withoutRepeats } from "./repeats.js"

const registry = createCoreRegistry()
const NOW = 1_800_000_000_000
const ev = <T extends CoreEventType>(
  seq: number,
  type: T,
  actor: Actor,
  payload: CoreEventPayloads[T],
  parentId?: string,
): CoreEventOf<T> =>
  createCoreEvent(registry, {
    type,
    payload,
    actor,
    sessionId: "s1",
    seq,
    at: NOW + seq,
    id: `e${seq}`,
    ...(parentId !== undefined ? { parentId } : {}),
  })

const user = (seq: number, text = "hi") =>
  ev(seq, "core.user_message", "user", { content: [{ type: "text", text }] })
const call = (seq: number, args: unknown, name = "pin") =>
  ev(seq, "core.tool_call", "model", { toolCallId: `c${seq}`, name, args })
const result = (seq: number, callSeq: number) =>
  ev(seq, "core.tool_result", "tool", {
    toolCallId: `c${callSeq}`,
    name: "pin",
    content: [{ type: "text", text: "Pinned, id 1." }],
    isError: false,
  })
const note = (
  seq: number,
  text: string,
  opts: { parentId?: string; actor?: Actor; kind?: "pin" | "host"; pinId?: number | null } = {},
) => {
  const { parentId, actor = "model", kind = "pin", pinId = 1 } = opts
  return ev(seq, "core.system_note", actor, { kind, text, ...(pinId === null ? {} : { pinId }) }, parentId)
}
const seqs = (events: readonly Event[]) => events.map((e) => e.seq)

describe("withoutRepeats：笔记", () => {
  it("写下它的那次调用还在眼前，就不再送这条笔记；其余事件是同一个对象、顺序不变，入参不动", () => {
    const events = [
      user(1),
      call(2, { text: "Keep it." }),
      note(3, "Keep it.", { parentId: "e2" }),
      result(4, 2),
    ]
    const before = structuredClone(events)
    const out = withoutRepeats(events)
    expect(out).toEqual([events[0], events[1], events[3]])
    expect(out[1]).toBe(events[1])
    expect(events).toEqual(before)
  })

  it("那次调用已被折走：照旧送", () => {
    const events = [user(1), note(3, "Keep it.", { parentId: "e2" })]
    expect(withoutRepeats(events)).toEqual(events)
  })

  it("入参去首尾空白后比；不认参数名；笔记是换旧的那种（参数里还有编号）同样认", () => {
    for (const args of [{ text: "  Keep it.\n" }, { memo: "Keep it." }, { text: "Keep it.", replaces: 1 }]) {
      const events = [call(2, args), note(3, "Keep it.", { parentId: "e2" })]
      expect(seqs(withoutRepeats(events))).toEqual([2])
    }
  })

  it("文字对不上（有 Socket 改写过入参）、只是包含：两份都送", () => {
    for (const args of [{ text: "Keep it secret." }, { text: "Keep" }, { text: "" }, {}]) {
      const events = [call(2, args), note(3, "Keep it.", { parentId: "e2" })]
      expect(seqs(withoutRepeats(events))).toEqual([2, 3])
    }
  })

  it("入参不是对象、值不是字符串：不抛错，照旧送", () => {
    for (const args of ["Keep it.", null, undefined, 3, { text: { a: "Keep it." } }, { text: 1 }]) {
      const events = [call(2, args), note(3, "Keep it.", { parentId: "e2" })]
      expect(seqs(withoutRepeats(events))).toEqual([2, 3])
    }
  })

  it("宿主钉的、交接带来的（没有 parentId）、不是笔记的说明：不受影响，哪怕文字与某次调用一样", () => {
    const events = [
      call(2, { text: "Keep it." }),
      note(3, "Keep it.", { actor: "system", parentId: "e2" }),
      note(4, "Keep it."),
      note(5, "Keep it.", { kind: "host", parentId: "e2" }),
      note(6, "Keep it.", { parentId: "e1" }),
    ]
    expect(withoutRepeats(events)).toEqual(events)
  })

  it("v0.36.0 之前钉的（没有 pinId）：编号只在笔记的外框上、回执里没有，照旧送，否则模型换不了也撤不掉", () => {
    const events = [call(2, { text: "Keep it." }), note(3, "Keep it.", { parentId: "e2", pinId: null })]
    expect(withoutRepeats(events)).toEqual(events)
    expect(pinIdOf(events[1] as Event)).toBe(3)
  })

  it("parentId 指向的不是调用：照旧送", () => {
    const events = [user(1, "Keep it."), note(3, "Keep it.", { parentId: "e1" })]
    expect(withoutRepeats(events)).toEqual(events)
  })

  it("空数组；没有可去的返回内容相同的新数组", () => {
    expect(withoutRepeats([])).toEqual([])
    const events = [user(1)]
    const out = withoutRepeats(events)
    expect(out).toEqual(events)
    expect(out).not.toBe(events)
  })
})

describe("outgoingView", () => {
  it("移出的媒体换成占位、重复的笔记去掉，一次做完", () => {
    const image = ev(1, "core.user_message", "user", {
      content: [{ type: "image", mime: "image/png", data: "AAAA" }],
    })
    const events = [image, call(2, { text: "Keep it." }), note(3, "Keep it.", { parentId: "e2" })]
    const omitted = omittedMediaOf([
      ev(9, "core.media_omitted", "system", {
        reason: "media_limit",
        stage: "all",
        parts: [{ seq: 1, indexes: [0] }],
      }),
    ])
    const out = outgoingView(events, omitted)
    expect(seqs(out)).toEqual([1, 2])
    expect(JSON.stringify(out[0])).toContain("image omitted")
    expect(events[0]).toBe(image)
  })
})

describe("project：视图不变，估算按送出的样子", () => {
  const LONG = "x".repeat(400)
  const timeline = [user(1), call(2, { text: LONG }), note(3, LONG, { parentId: "e2" }), result(4, 2)]
  const tokens = (events: readonly Event[]) => events.reduce((s, e) => s + roughTokenEstimate(e), 0)

  it("笔记仍在 events 里，estimatedTokens 与 contextTokens 不含它", () => {
    const { events, stats } = project({ timeline, budget: { contextLimit: 100_000 } })
    expect(events.filter(isPinNote)).toHaveLength(1)
    const sent = tokens(timeline) - roughTokenEstimate(timeline[2] as Event)
    expect(stats.estimatedTokens).toBe(sent)
    expect(stats.contextTokens).toBe(sent)
  })

  it("阈值兜底的触发同一把尺：送出的正好等于裁剪线就不裁，再少一格就裁；裁走调用后笔记幸存、记进 pinsKept、照旧送一份", () => {
    const more = [...timeline, ev(5, "core.model_text", "model", { text: "ok" }), user(6, "next")]
    const sent = tokens(more) - roughTokenEstimate(timeline[2] as Event)
    const at = (contextLimit: number) =>
      project({ timeline: more, budget: { contextLimit, reserveTokens: 0 }, now: NOW, newId: () => "cut" })
    expect(at(sent).emitted).toEqual([])
    const cut = at(sent - 1)
    expect(cut.emitted).toHaveLength(1)
    expect((cut.emitted[0] as CoreEventOf<"core.compaction">).payload.pinsKept).toEqual(["e3"])
    const out = withoutRepeats(cut.events)
    expect(out.filter(isPinNote).map((e) => e.id)).toEqual(["e3"])
    expect(out.some((e) => e.type === "core.tool_call")).toBe(false)
  })
})
