import { createCoreEvent, createCoreRegistry } from "@reinsjs/core"
import { describe, expect, it } from "vitest"
import { anthropic, openai } from "./factories.js"
import { requiresAdaptiveThinking } from "./models.js"

describe("anthropic() / openai() 工厂", () => {
  it("返回绑定好的模型：内置表模型直接能力查询；key 只对本 provider 生效", async () => {
    const m = anthropic("claude-opus-5", { apiKey: "k" })
    expect(m.model).toEqual({ provider: "anthropic", id: "claude-opus-5" })
    const caps = m.lowering.capabilities(m.model)
    expect(caps.api).toBe("anthropic-messages")
    expect(caps.thinkingReplay).toBe(true)
    // 拿这个降级层去跑别家模型会因缺 key 失败，而不是错用 Anthropic 的 key
    const req = m.lowering.toRequest({ events: [], tools: [], model: { provider: "openai", id: "gpt-5.5" } })
    await expect(m.lowering.stream(req).next()).rejects.toThrow(/missing_api_key/)
  })

  it("带 baseUrl 走网关：按 ModelDefinition 登记，能力可覆盖，请求打到网关", async () => {
    const calls: string[] = []
    const fakeFetch: typeof fetch = async (input) => {
      calls.push(String(input))
      return new Response("", { status: 500 })
    }
    const m = anthropic("my-proxy-model", {
      apiKey: "k",
      baseUrl: "https://gw.example/api",
      contextWindow: 123_000,
      fetch: fakeFetch,
    })
    const caps = m.lowering.capabilities(m.model)
    expect(caps.contextWindow).toBe(123_000)
    const req = m.lowering.toRequest({ events: [], tools: [], model: m.model })
    const outcome = await drain(m.lowering.stream(req))
    expect(outcome.stopReason).toBe("error")
    expect(calls[0]).toMatch(/^https:\/\/gw\.example\/api\//)
  })

  it("contextWindow 不带 baseUrl 也能设：只覆盖 reins 认的窗口，其余能力位与不给时相同；只作用于本模型", () => {
    const plain = anthropic("claude-sonnet-4-5", { apiKey: "k" })
    const narrowed = anthropic("claude-sonnet-4-5", { apiKey: "k", contextWindow: 50_000 })
    const caps = narrowed.lowering.capabilities(narrowed.model)
    expect(caps.contextWindow).toBe(50_000)
    expect({ ...caps, contextWindow: 0 }).toEqual({
      ...plain.lowering.capabilities(plain.model),
      contextWindow: 0,
    })
    // 同一降级层查别的内置模型：不受影响
    const other = { provider: "anthropic", id: "claude-opus-5" }
    expect(narrowed.lowering.capabilities(other).contextWindow).toBe(
      plain.lowering.capabilities(other).contextWindow,
    )
  })

  it("contextWindow 非正的有限数：带不带 baseUrl 都在构造期拒绝", () => {
    for (const contextWindow of [0, Number.NaN, -1, Number.POSITIVE_INFINITY]) {
      expect(() => anthropic("claude-sonnet-4-5", { apiKey: "k", contextWindow })).toThrow(
        /^contextWindow must be a positive finite number, got /,
      )
      expect(() =>
        openai("my-proxy-model", { apiKey: "k", baseUrl: "https://gw.example/v1", contextWindow }),
      ).toThrow(/^contextWindow must be a positive finite number, got /)
    }
  })

  it("能力覆盖项只在 baseUrl 模式生效：没给 baseUrl 时构造期就拒绝，不静默忽略（全库审查 2026-11-25 #96）", () => {
    expect(() => anthropic("claude-sonnet-4-5", { apiKey: "k", maxOutputTokens: 8_000 })).toThrow(
      /^maxOutputTokens must be used with baseUrl, got no baseUrl \(/,
    )
    expect(() => openai("gpt-5.5", { apiKey: "k", images: false, midConversationSystem: true })).toThrow(
      /images, midConversationSystem must be used with baseUrl/,
    )
    // 表外模型不给 baseUrl：报错指向 baseUrl，而不是工厂没有的 models 选项
    const unknown = anthropic("claude-future-9", { apiKey: "k" })
    expect(() => unknown.lowering.capabilities(unknown.model)).toThrow(/baseUrl/)
  })

  it("经 baseUrl 接 Claude：思考写法按型号选，宿主声明优先，非 Claude 与内置表不受影响", async () => {
    /** 真正发出去的请求体里的 thinking */
    const thinkingOf = async (id: string, extra: Partial<Parameters<typeof anthropic>[1]> = {}) => {
      let body: { thinking?: Record<string, unknown> } = {}
      const m = anthropic(id, {
        apiKey: "k",
        fetch: async (input, init) => {
          body = (await new Request(input, init).json()) as typeof body
          return new Response("", { status: 400 })
        },
        ...extra,
      })
      const user = createCoreEvent(createCoreRegistry(), {
        type: "core.user_message",
        actor: "user",
        payload: { content: [{ type: "text", text: "hi" }] },
        sessionId: "s",
        seq: 1,
        at: 1,
        id: "e1",
      })
      await drain(m.lowering.stream(m.lowering.toRequest({ events: [user], tools: [], model: m.model })))
      return body.thinking
    }
    const baseUrl = "https://gw.example"
    expect(await thinkingOf("claude-sonnet-5-6", { baseUrl })).toMatchObject({ type: "adaptive" })
    expect(await thinkingOf("claude-sonnet-4-6", { baseUrl })).toMatchObject({ type: "enabled" })
    expect(await thinkingOf("deepseek-flash", { baseUrl })).toMatchObject({ type: "enabled" })
    expect(await thinkingOf("my-alias", { baseUrl, adaptiveThinking: true })).toMatchObject({
      type: "adaptive",
    })
    expect(await thinkingOf("claude-sonnet-5-6", { baseUrl, adaptiveThinking: false })).toMatchObject({
      type: "enabled",
    })
    // 内置表的型号带不带都由 pi-ai 自己的标记定
    expect(await thinkingOf("claude-opus-5")).toMatchObject({ type: "adaptive" })
    expect(await thinkingOf("claude-sonnet-4-5")).toMatchObject({ type: "enabled" })
    expect(() => anthropic("claude-opus-5", { apiKey: "k", adaptiveThinking: true })).toThrow(
      /^adaptiveThinking must be used with baseUrl/,
    )
  })

  it.each([
    "claude-opus-4-7",
    "claude-opus-4.7",
    "claude-opus-4-8-20260301",
    "claude-opus-5",
    "claude-opus-5-6",
    "claude-sonnet-5",
    "claude-sonnet-5-20260101",
    "claude-sonnet-5-6",
    "claude-haiku-5-5",
    "claude-fable-5",
    "claude-fable-5-2",
    "claude-mythos-5",
    "anthropic/claude-opus-5.6",
    "us.anthropic.claude-opus-4-7-v1",
    "claude-opus-6",
  ])("%s 只收 adaptive", (id) => expect(requiresAdaptiveThinking(id)).toBe(true))

  it.each([
    "claude-opus-4-20250514",
    "claude-opus-4-1-20250805",
    "claude-opus-4-5",
    "claude-opus-4-6",
    "claude-opus-4.6",
    "claude-sonnet-4-20250514",
    "claude-sonnet-4-6",
    "claude-haiku-4-5-20251001",
    "claude-3-7-sonnet-latest",
    "claude-instant-1.2",
    "deepseek-flash",
    "my-alias",
  ])("%s 仍用 budget", (id) => expect(requiresAdaptiveThinking(id)).toBe(false))

  it("openai() 缺省开 reasoning（有 encrypted reasoning 可回放），requestOptions 可整体覆盖", () => {
    const m = openai("gpt-5.5", { apiKey: "k" })
    expect(m.lowering.capabilities(m.model).thinkingReplay).toBe(true)
    const off = openai("gpt-5.5", { apiKey: "k", requestOptions: {} })
    expect(off.lowering.capabilities(off.model).thinkingReplay).toBe(false)
  })
})

async function drain<T>(gen: AsyncGenerator<unknown, T>): Promise<T> {
  while (true) {
    const step = await gen.next()
    if (step.done) return step.value
  }
}
