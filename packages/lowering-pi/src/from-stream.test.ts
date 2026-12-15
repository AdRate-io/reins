/**
 * pi-ai 最终消息 → 草稿：工具入参二次编码（OnSet 建议 8）。pi-ai 的 parseStreamingJson 只解一层，
 * 整个入参写成 JSON 文本时 toolCall.arguments 是字符串，与 fetch 版同一规则再解一层。
 */
import type { AssistantMessage, AssistantMessageEvent } from "@earendil-works/pi-ai"
import { describe, expect, it } from "vitest"
import { consumeStream, draftsOf } from "./from-stream.js"

const message = (args: unknown): AssistantMessage =>
  ({
    role: "assistant",
    provider: "deepseek",
    api: "openai-completions",
    model: "deepseek-flash",
    content: [{ type: "toolCall", id: "c1", name: "f", arguments: args }],
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { total: 0 } },
    stopReason: "toolUse",
    timestamp: 0,
  }) as unknown as AssistantMessage

describe("draftsOf：工具入参", () => {
  it("字符串入参能解成对象 → 用对象并标 meta.argumentsUnwrapped；对象入参原样、不带 meta", () => {
    expect(draftsOf(message(JSON.stringify({ a: 1 })))[0]?.payload).toEqual({
      toolCallId: "c1",
      name: "f",
      args: { a: 1 },
      meta: { argumentsUnwrapped: true },
    })
    expect(draftsOf(message({ a: 1 }))[0]?.payload).toEqual({ toolCallId: "c1", name: "f", args: { a: 1 } })
  })
})

describe("consumeStream：失败可否重试", () => {
  const drain = async (events: AssistantMessageEvent[]) => {
    async function* source() {
      for (const e of events) yield e
    }
    const gen = consumeStream(source())
    let r = await gen.next()
    while (!r.done) r = await gen.next()
    return r.value
  }

  it("pi-ai 流在 done / error 之前结束 → retryable: true；透传上游错误不给，交 core 兜底", async () => {
    expect(await drain([])).toMatchObject({ stopReason: "error", retryable: true })
    const upstream = {
      ...message({}),
      content: [],
      stopReason: "error",
      errorMessage: "terminated",
    } as unknown as AssistantMessage
    const out = await drain([{ type: "error", reason: "error", error: upstream } as AssistantMessageEvent])
    expect(out).toMatchObject({ stopReason: "error", errorMessage: "terminated" })
    expect("retryable" in out).toBe(false)
  })

  it("pi-ai 自己报的流提前结束（0.85.1 原文，经 error 事件透传）→ retryable: true", async () => {
    for (const errorMessage of [
      "Anthropic stream ended before message_stop",
      "OpenAI Responses stream ended before a terminal response event",
      "WebSocket stream closed before response.completed",
    ]) {
      const cut = {
        ...message({}),
        content: [],
        stopReason: "error",
        errorMessage,
      } as unknown as AssistantMessage
      const out = await drain([{ type: "error", reason: "error", error: cut } as AssistantMessageEvent])
      expect(out, errorMessage).toMatchObject({ stopReason: "error", errorMessage, retryable: true })
    }
  })
})
