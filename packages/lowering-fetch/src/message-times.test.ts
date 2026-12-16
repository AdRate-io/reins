/**
 * 用户消息的送达时刻（OPT-261216-4）：三条线上每条用户消息最前面带 `[YYYY-MM-DD HH:MM UTC] `（取事件 at，框外），
 * `messageTimes: false` 经工厂与经 `FetchLowering` 两条路都能关掉；用户消息的落点不因此变成有损。
 */
import { createCoreEvent, createCoreRegistry, type Event } from "@reinsjs/core"
import { describe, expect, it } from "vitest"
import { openaiChat } from "./factories.js"
import { FetchLowering } from "./lowering.js"
import type { FetchApi, FetchModel } from "./models.js"

const registry = createCoreRegistry()
const APIS: FetchApi[] = ["openai-chat", "anthropic-messages", "openai-responses"]
const modelOf = (api: FetchApi): FetchModel => ({
  provider: "acme",
  id: `m-${api}`,
  api,
  baseUrl: "https://acme.invalid/v1",
  contextWindow: 100_000,
  maxOutputTokens: 1000,
  reasoning: false,
  images: true,
  midConversationSystem: true,
})
const refOf = (api: FetchApi) => ({ provider: "acme", id: `m-${api}` })
const lowering = (messageTimes?: boolean) =>
  new FetchLowering({
    apiKey: () => "k",
    models: APIS.map(modelOf),
    ...(messageTimes !== undefined ? { messageTimes } : {}),
  })

const T1 = Date.UTC(2026, 11, 10, 9, 30)
const T2 = T1 + 3 * 86_400_000
let seq = 0
const ev = (type: string, payload: unknown, at: number, actor: Event["actor"] = "user"): Event =>
  createCoreEvent(registry, {
    type: type as never,
    actor,
    payload: payload as never,
    sessionId: "s1",
    seq: ++seq,
    at,
    id: `e${seq}`,
  })
const user = (text: string, at: number) => ev("core.user_message", { content: [{ type: "text", text }] }, at)
const reply = (text: string, at: number) => ev("core.model_text", { text }, at, "model")

/** 两条用户消息隔 3 天 */
const twoDays = () => [user("查一下余额", T1), reply("余额 412.50", T1 + 1000), user("现在呢？", T2)]

const bodyText = (l: FetchLowering, api: FetchApi, events: Event[]) =>
  JSON.stringify((l.toRequest({ events, model: refOf(api) }).payload as { body: unknown }).body)

describe("用户消息送达时刻：三条线", () => {
  for (const api of APIS) {
    it(`${api}：两条用户消息各带自己的时刻、在原文之前；落点仍是 exact`, () => {
      const events = twoDays()
      const req = lowering().toRequest({ events, model: refOf(api) })
      const body = JSON.stringify((req.payload as { body: unknown }).body)
      const a = body.indexOf("[2026-12-10 09:30 UTC] ")
      const b = body.indexOf("[2026-12-13 09:30 UTC] ")
      expect(a).toBeGreaterThanOrEqual(0)
      expect(b).toBeGreaterThan(a)
      expect(body.indexOf("查一下余额")).toBeGreaterThan(a)
      expect(body.indexOf("现在呢？")).toBeGreaterThan(b)
      const users = req.landings.filter((l) => l.type === "core.user_message")
      expect(users.map((l) => l.kind)).toEqual(["exact", "exact"])
    })

    it(`${api}：messageTimes: false（FetchLowering）时请求体里没有时刻`, () => {
      expect(bodyText(lowering(false), api, twoDays())).not.toContain("UTC]")
    })
  }

  it("经工厂关掉：openaiChat(..., { messageTimes: false }) 的请求体里没有时刻；缺省有", () => {
    const bodyOf = (m: ReturnType<typeof openaiChat>) =>
      JSON.stringify(
        (m.lowering.toRequest({ events: twoDays(), model: m.model }).payload as { body: unknown }).body,
      )
    expect(bodyOf(openaiChat("gpt-4o-mini", { apiKey: "k" }))).toContain("[2026-12-13 09:30 UTC] ")
    expect(bodyOf(openaiChat("gpt-4o-mini", { apiKey: "k", messageTimes: false }))).not.toContain("UTC]")
  })

  it("Anthropic 线用户消息被后移到工具结果之后时，时刻跟着走", () => {
    const call = ev("core.tool_call", { toolCallId: "c1", name: "q", args: {} }, T1 + 1, "model")
    const late = user("顺便看看 X", T2)
    const result = ev(
      "core.tool_result",
      { toolCallId: "c1", name: "q", content: [{ type: "text", text: "ok" }], isError: false },
      T2 + 1,
      "tool",
    )
    const body = bodyText(lowering(), "anthropic-messages", [user("查", T1), call, late, result])
    const stamp = body.indexOf("[2026-12-13 09:30 UTC] ")
    expect(stamp).toBeGreaterThan(body.indexOf("tool_result"))
    expect(body.indexOf("顺便看看 X")).toBeGreaterThan(stamp)
  })
})
