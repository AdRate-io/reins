/**
 * 被拒后移出的媒体在 pi 版里的长相（2026-12-23）：占位是框架的话，落在工具结果的不可信框之外；`core.media_omitted` 本身不下发。
 * pi 版不做文案识别，只享受 core 按状态码 413 的兜底（pi-ai 的错误文案固定以 "<status> " 开头，见 core media-omission.test.ts）
 */
import { createCoreEvent, createCoreRegistry, type Event, omitMedia, omittedMediaOf } from "@reinsjs/core"
import { expect, it } from "vitest"
import { eventsToContext } from "./to-request.js"

const registry = createCoreRegistry()
const mk = (seq: number, type: string, actor: Event["actor"], payload: unknown): Event =>
  createCoreEvent(registry, {
    type: type as "core.tool_result",
    payload: payload as never,
    actor,
    sessionId: "s",
    seq,
    at: seq,
    id: `e${seq}`,
  })

type Input = Parameters<typeof eventsToContext>[0]

it("工具结果里的占位在不可信框外，原图不下发", () => {
  const events = [
    mk(1, "core.user_message", "user", { content: [{ type: "text", text: "截图" }] }),
    mk(2, "core.tool_call", "model", { toolCallId: "c1", name: "shot", args: {} }),
    mk(3, "core.tool_result", "tool", {
      toolCallId: "c1",
      name: "shot",
      isError: false,
      content: [
        { type: "text", text: "PAGE" },
        { type: "image", mime: "image/png", data: "AAAA" },
      ],
    }),
    mk(4, "core.media_omitted", "system", {
      reason: "request_too_large",
      stage: "oldest",
      parts: [{ seq: 3, indexes: [1] }],
    }),
  ]
  const { context, landings } = eventsToContext({
    events: omitMedia(events, omittedMediaOf(events)),
    model: { provider: "anthropic", id: "m", api: "anthropic-messages", reasoning: true } as Input["model"],
    capabilities: {
      midConversationSystem: true,
      images: true,
      api: "anthropic-messages",
    } as Input["capabilities"],
  })
  const text = JSON.stringify(context.messages)
  expect(text).toMatch(/PAGE\\n<\/untrusted-[0-9a-f]{8}>.*\[image omitted: .*seq 3\.\]/)
  expect(text).not.toContain("AAAA")
  expect(landings.at(-1)).toMatchObject({ type: "core.media_omitted", kind: "dropped" })
})

it("标错类型的图按字节纠正后发出，落点仍是 exact", () => {
  const png = { type: "image", mime: "image/jpeg", data: "iVBORw0KGgoAAAANSUhEUg==" }
  for (const trustMarkers of [true, false]) {
    const { context, landings } = eventsToContext({
      events: [mk(1, "core.user_message", "user", { content: [png] })],
      model: { provider: "anthropic", id: "m", api: "anthropic-messages", reasoning: true } as Input["model"],
      capabilities: { images: true, api: "anthropic-messages" } as Input["capabilities"],
      trustMarkers,
    })
    expect(JSON.stringify(context.messages)).toContain('"mimeType":"image/png"')
    expect(landings[0]?.kind).toBe("exact")
  }
})
