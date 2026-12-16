/**
 * 用户消息的送达时刻（OPT-261216-4），pi 版：每条用户消息最前面带 `[YYYY-MM-DD HH:MM UTC] `（取事件 at，框外）；
 * `messageTimes: false` 经 eventsToContext / PiAiLowering / 工厂都能关掉；空消息照旧 dropped、不为它造出内容。
 */
import { createCoreEvent, createCoreRegistry, type Event } from "@reinsjs/core"
import { describe, expect, it } from "vitest"
import { anthropic } from "./factories.js"
import { EMPTY_USER_NOTE } from "./loss-matrix.js"
import { PiAiLowering } from "./pi-lowering.js"
import { eventsToContext } from "./to-request.js"

const registry = createCoreRegistry()
const T1 = Date.UTC(2026, 11, 10, 9, 30)
const T2 = T1 + 3 * 86_400_000
let seq = 0
const ev = (type: string, payload: unknown, at: number, actor: Event["actor"] = "user"): Event =>
  createCoreEvent(registry, {
    type: type as never,
    actor,
    payload: payload as never,
    sessionId: "s",
    seq: ++seq,
    at,
    id: `e${seq}`,
  })
const user = (text: string, at: number) => ev("core.user_message", { content: [{ type: "text", text }] }, at)
const twoDays = () => [
  user("查一下余额", T1),
  ev("core.model_text", { text: "412.50" }, T1 + 1, "model"),
  user("现在呢？", T2),
]

const model = { provider: "anthropic", id: "m", api: "anthropic-messages", reasoning: true } as Parameters<
  typeof eventsToContext
>[0]["model"]
const caps = { midConversationSystem: true, images: true, api: "anthropic-messages" } as Parameters<
  typeof eventsToContext
>[0]["capabilities"]

describe("pi 版：用户消息送达时刻", () => {
  it("两条用户消息各带自己的时刻、在原文之前；落点仍是 exact", () => {
    const { context, landings } = eventsToContext({ events: twoDays(), model, capabilities: caps })
    const users = context.messages.filter((m) => m.role === "user")
    expect(users.map((m) => m.content)).toEqual([
      [
        { type: "text", text: "[2026-12-10 09:30 UTC] " },
        { type: "text", text: "查一下余额" },
      ],
      [
        { type: "text", text: "[2026-12-13 09:30 UTC] " },
        { type: "text", text: "现在呢？" },
      ],
    ])
    expect(landings.filter((l) => l.type === "core.user_message").map((l) => l.kind)).toEqual([
      "exact",
      "exact",
    ])
  })

  it("messageTimes: false：eventsToContext / PiAiLowering / 工厂三条路都没有时刻", () => {
    const off = eventsToContext({ events: twoDays(), model, capabilities: caps, messageTimes: false })
    expect(JSON.stringify(off.context)).not.toContain("UTC]")
    const ref = { provider: "anthropic", id: "claude-opus-5" }
    const viaClass = new PiAiLowering({ apiKey: () => "k", messageTimes: false }).toRequest({
      events: twoDays(),
      model: ref,
    })
    expect(JSON.stringify(viaClass.payload)).not.toContain("UTC]")
    const bound = anthropic("claude-opus-5", { apiKey: "k", messageTimes: false })
    expect(
      JSON.stringify(bound.lowering.toRequest({ events: twoDays(), model: bound.model }).payload),
    ).not.toContain("UTC]")
    const on = new PiAiLowering({ apiKey: () => "k" }).toRequest({ events: twoDays(), model: ref })
    expect(JSON.stringify(on.payload)).toContain("[2026-12-13 09:30 UTC] ")
  })

  it("空消息照旧整条不发、记 dropped", () => {
    const { context, landings } = eventsToContext({ events: [user("", T1)], model, capabilities: caps })
    expect(context.messages).toEqual([])
    expect(landings).toEqual([expect.objectContaining({ kind: "dropped", note: EMPTY_USER_NOTE })])
  })
})
