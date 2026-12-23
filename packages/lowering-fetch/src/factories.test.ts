import { describe, expect, it } from "vitest"
import {
  anthropic,
  anthropicMessages,
  chatCompletions,
  deepseek,
  deepseekAnthropic,
  definitionOf,
  openai,
  openaiChat,
  openaiResponses,
} from "./factories.js"
import { endpointOf, findBuiltin } from "./models.js"

describe("工厂", () => {
  it("deepseek()：表内模型取内置定义（价目、窗口）、开 reasoning_content 方言、官方地址；能力 thinkingReplay 为真", () => {
    const m = deepseek("deepseek-flash", { apiKey: "k" })
    expect(m.model).toEqual({ provider: "deepseek", id: "deepseek-flash" })
    const caps = m.lowering.capabilities(m.model)
    expect(caps).toMatchObject({
      api: "openai-chat",
      thinkingReplay: true,
      midConversationSystem: true,
      images: true,
    })
    expect(caps.contextWindow).toBe(1_000_000)
  })

  it("deepseek() 表外 id 也能用：保守缺省 + 方言开 + 选项覆盖", () => {
    const m = deepseek("deepseek-next", { apiKey: "k", contextWindow: 256_000 })
    const caps = m.lowering.capabilities(m.model)
    expect(caps.contextWindow).toBe(256_000)
    expect(caps.thinkingReplay).toBe(true)
    expect(caps.images).toBe(true)
  })

  it("deepseek-v4-pro 只收文字（BUG-261105-1）：内置表与 deepseek() 工厂都是 images 假，宿主仍可显式覆盖", () => {
    const pro = deepseek("deepseek-v4-pro", { apiKey: "k" })
    expect(pro.lowering.capabilities(pro.model).images).toBe(false)
    const forced = deepseek("deepseek-v4-pro", { apiKey: "k", images: true })
    expect(forced.lowering.capabilities(forced.model).images).toBe(true)
  })

  it("video / audio 能力位：内置表一律不开，宿主声明才开（中转站方言）", () => {
    for (const m of [
      deepseek("deepseek-flash", { apiKey: "k" }),
      anthropic("claude-opus-5", { apiKey: "k" }),
      openai("gpt-5.5", { apiKey: "k" }),
    ]) {
      expect(m.lowering.capabilities(m.model)).toMatchObject({ video: false, audio: false })
    }
    const relay = chatCompletions("gemini-3.8-flash-high", {
      provider: "relay",
      apiKey: "k",
      baseUrl: "https://relay/v1",
      images: true,
      video: true,
      audio: true,
    })
    expect(relay.lowering.capabilities(relay.model)).toMatchObject({ images: true, video: true, audio: true })
    const onlyVideo = anthropicMessages("gemini-x", {
      provider: "relay",
      apiKey: "k",
      baseUrl: "https://r",
      video: true,
    })
    expect(onlyVideo.lowering.capabilities(onlyVideo.model)).toMatchObject({ video: true, audio: false })
  })

  it("openaiChat()：官方地址、无方言、thinkingReplay 假；表外 id 用保守缺省", () => {
    const known = openaiChat("gpt-4o-mini", { apiKey: "k" })
    expect(known.lowering.capabilities(known.model)).toMatchObject({ thinkingReplay: false, images: true })
    const unknown = openaiChat("gpt-99", { apiKey: "k" })
    expect(unknown.lowering.capabilities(unknown.model)).toMatchObject({
      contextWindow: 128_000,
      images: false,
      thinkingReplay: false,
    })
  })

  it("openai()：Responses 线，表内 gpt-5-mini 带价目与推理（同 id 的 Chat 条目不串）；gpt-4.1 非推理以内置为准；表外新型号按推理 / 收图起", () => {
    const mini = openai("gpt-5-mini", { apiKey: "k" })
    expect(mini.model).toEqual({ provider: "openai", id: "gpt-5-mini" })
    expect(mini.lowering.capabilities(mini.model)).toMatchObject({
      api: "openai-responses",
      thinkingReplay: true,
      midConversationSystem: true,
      images: true,
      contextWindow: 400_000,
    })
    const chat = openaiChat("gpt-5-mini", { apiKey: "k" })
    expect(chat.lowering.capabilities(chat.model)).toMatchObject({
      api: "openai-chat",
      thinkingReplay: false,
    })
    const gpt41 = openai("gpt-4.1", { apiKey: "k" })
    expect(gpt41.lowering.capabilities(gpt41.model)).toMatchObject({
      thinkingReplay: false,
      contextWindow: 1_047_576,
    })
    const future = openai("gpt-6", { apiKey: "k" })
    expect(future.lowering.capabilities(future.model)).toMatchObject({
      thinkingReplay: true,
      images: true,
      contextWindow: 128_000,
    })
    // 方言：关掉加密项就没有可回放的推理
    const plain = openai("gpt-5-mini", { apiKey: "k", responses: { encryptedReasoning: false } })
    expect(plain.lowering.capabilities(plain.model).thinkingReplay).toBe(false)
  })

  it("openaiResponses()：任意 Responses 协议端点，表外必须给 baseUrl；definitionOf 按协议精确取内置条目", () => {
    const gw = openaiResponses("gpt-5-mini", {
      provider: "cf",
      baseUrl: "https://gateway.ai.cloudflare.com/v1/acc/gw/openai/v1",
      apiKey: "",
      auth: "none",
      reasoning: true,
    })
    expect(gw.model.provider).toBe("cf")
    expect(() => openaiResponses("x", { provider: "nobody", apiKey: "k" })).toThrow(/baseUrl/)
    expect(definitionOf("openai", "gpt-4o-mini", "openai-chat", {}).api).toBe("openai-chat")
    expect(definitionOf("openai", "gpt-4o-mini", "openai-responses", {}).api).toBe("openai-responses")
    expect(definitionOf("openai", "gpt-4o-mini", "openai-responses", {}).cost).toBeDefined()
  })

  it("chatCompletions()：任意兼容端点，表外必须给 baseUrl", () => {
    const m = chatCompletions("qwen-max", {
      provider: "qwen",
      baseUrl: "https://dashscope/compatible-mode/v1",
      apiKey: "k",
    })
    expect(m.model.provider).toBe("qwen")
    expect(() => chatCompletions("x", { provider: "nobody", apiKey: "k" })).toThrow(/baseUrl/)
  })

  it("anthropic()：表内模型带价目；中途 system 按模型族（Opus 5 真、Sonnet 5 / Haiku 假、宿主可覆盖）；taskBudget 按官方清单", () => {
    const opus = anthropic("claude-opus-5", { apiKey: "k" })
    expect(opus.model).toEqual({ provider: "anthropic", id: "claude-opus-5" })
    expect(opus.lowering.capabilities(opus.model)).toMatchObject({
      api: "anthropic-messages",
      midConversationSystem: true,
      thinkingReplay: true,
      taskBudget: true,
      images: true,
      contextWindow: 1_000_000,
    })
    const sonnet = anthropic("claude-sonnet-5", { apiKey: "k" })
    expect(sonnet.lowering.capabilities(sonnet.model)).toMatchObject({
      midConversationSystem: false,
      taskBudget: false,
    })
    const haiku = anthropic("claude-haiku-4-5-20251001", { apiKey: "k" })
    expect(haiku.lowering.capabilities(haiku.model)).toMatchObject({
      midConversationSystem: false,
      contextWindow: 200_000,
    })
    const dated = anthropic("claude-opus-5-20260301", { apiKey: "k" })
    expect(dated.lowering.capabilities(dated.model)).toMatchObject({
      midConversationSystem: true,
      taskBudget: true,
    })
    const forced = anthropic("claude-sonnet-5", { apiKey: "k", midConversationSystem: true })
    expect(forced.lowering.capabilities(forced.model).midConversationSystem).toBe(true)
  })

  it("anthropic()：5.5 一代与 Fable 5.2 在内置表（1M 窗口、128K 输出、官方价目）；中途 system 与 task budget 按官方支持清单（全库审查 #30）", () => {
    const caps = (id: string) => {
      const m = anthropic(id, { apiKey: "k" })
      return m.lowering.capabilities(m.model)
    }
    for (const id of [
      "claude-opus-5-6",
      "claude-sonnet-5-6",
      "claude-opus-5-5",
      "claude-sonnet-5-5",
      "claude-haiku-5-5",
      "claude-fable-5-2",
    ])
      expect(caps(id), id).toMatchObject({
        contextWindow: 1_000_000,
        maxOutputTokens: 128_000,
        midConversationSystem: true,
        taskBudget: true,
      })
    expect(definitionOf("anthropic", "claude-opus-5-5", "anthropic-messages", {}).cost).toEqual({
      input: 4,
      output: 20,
      cacheRead: 0.2,
      cacheWrite: 5,
    })
    expect(definitionOf("anthropic", "claude-sonnet-5-5", "anthropic-messages", {}).cost).toEqual({
      input: 2,
      output: 10,
      cacheRead: 0.1,
      cacheWrite: 2.5,
    })
    expect(definitionOf("anthropic", "claude-fable-5-2", "anthropic-messages", {}).cost).toEqual({
      input: 8,
      output: 40,
      cacheRead: 0.2,
      cacheWrite: 10,
    })
    // task budget：Fable 5 / 5.1 / 5.2、Mythos 5.x、Opus 4.8 / 4.7 也支持；Sonnet 5 两项都不支持
    for (const id of [
      "claude-fable-5",
      "claude-fable-5-1",
      "claude-mythos-5-2",
      "claude-opus-4-8",
      "claude-opus-4-7",
    ])
      expect(caps(id).taskBudget, id).toBe(true)
    expect(caps("claude-opus-4-7").midConversationSystem).toBe(false)
    expect(caps("claude-sonnet-5")).toMatchObject({ midConversationSystem: false, taskBudget: false })
  })

  it("deferredTools（L1）：Anthropic 官方与 DeepSeek 官方 Anthropic 端口缺省真；其余第三方 Anthropic 协议上游缺省假、宿主可声明；其余线一律假", () => {
    expect(
      anthropic("claude-haiku-4-5-20251001", { apiKey: "k" }).lowering.capabilities({
        provider: "anthropic",
        id: "claude-haiku-4-5-20251001",
      }).deferredTools,
    ).toBe(true)
    const ds = anthropicMessages("deepseek-v4-flash", {
      provider: "deepseek",
      baseUrl: "https://api.deepseek.com/anthropic",
      apiKey: "k",
    })
    // 2026-11-30 复测：DeepSeek 官方兼容端口已支持 defer_loading / tool_reference
    expect(ds.lowering.capabilities(ds.model).deferredTools).toBe(true)
    // 同名 provider 指向没测过的地址（中转站）仍缺省关，宿主声明后才开
    const relay = anthropicMessages("deepseek-v4-flash", {
      provider: "deepseek",
      baseUrl: "https://relay.example.com/anthropic",
      apiKey: "k",
    })
    expect(relay.lowering.capabilities(relay.model).deferredTools).toBe(false)
    // 官方端口实测的内置条目对中转站一律不套用：其余能力位也从保守缺省起，与 0.24 相同（独立审查 2026-11-30）
    expect(relay.lowering.capabilities(relay.model)).toMatchObject({
      midConversationSystem: false,
      images: false,
      thinkingReplay: false,
    })
    expect(relay.lowering.capabilities(relay.model).maxOutputTokens).toBeLessThan(384_000)
    // 官方地址照套内置条目
    expect(ds.lowering.capabilities(ds.model)).toMatchObject({
      midConversationSystem: true,
      images: true,
      thinkingReplay: true,
      maxOutputTokens: 384_000,
    })
    const lookalike = anthropicMessages("deepseek-v4-flash", {
      provider: "deepseek",
      baseUrl: "https://api.deepseek.com.evil.example/anthropic",
      apiKey: "k",
    })
    expect(lookalike.lowering.capabilities(lookalike.model).deferredTools).toBe(false)
    // 判据：provider 为 deepseek 且地址前缀是官方 https 地址；/anthropic/v1 写法也认，其余变体一律关（fail-closed）
    const dsOn = (baseUrl: string, provider = "deepseek") => {
      const m = anthropicMessages("deepseek-v4-flash", { provider, baseUrl, apiKey: "k" })
      return m.lowering.capabilities(m.model).deferredTools
    }
    expect(dsOn("https://api.deepseek.com/anthropic/v1")).toBe(true)
    expect(dsOn("http://api.deepseek.com/anthropic")).toBe(false)
    expect(dsOn("https://api.deepseek.com:443/anthropic")).toBe(false)
    expect(dsOn("https://API.DEEPSEEK.COM/anthropic")).toBe(false)
    expect(dsOn("https://api.deepseek.com@evil.example/anthropic")).toBe(false)
    expect(dsOn("https://api.deepseek.com/anthropic", "acme")).toBe(false)
    const forced = anthropicMessages("deepseek-v4-flash", {
      provider: "deepseek",
      baseUrl: "https://relay.example.com/anthropic",
      apiKey: "k",
      anthropic: { deferredTools: true },
    })
    expect(forced.lowering.capabilities(forced.model).deferredTools).toBe(true)
    const optedOut = anthropicMessages("deepseek-v4-flash", {
      provider: "deepseek",
      baseUrl: "https://api.deepseek.com/anthropic",
      apiKey: "k",
      anthropic: { deferredTools: false },
    })
    expect(optedOut.lowering.capabilities(optedOut.model).deferredTools).toBe(false)
    const gpt = openai("gpt-5-mini", { apiKey: "k" })
    expect(gpt.lowering.capabilities(gpt.model).deferredTools).toBe(false)
    const dsChat = deepseek("deepseek-v4-flash", { apiKey: "k" })
    expect(dsChat.lowering.capabilities(dsChat.model).deferredTools).toBe(false)
  })

  it("anthropicMessages()：任意 Anthropic 协议端点，表外必须给 baseUrl，缺省不推断中途 system、不收图", () => {
    const relay = anthropicMessages("some-model", {
      provider: "relay",
      baseUrl: "https://relay.example.com/anthropic",
      apiKey: "k",
    })
    expect(relay.lowering.capabilities(relay.model)).toMatchObject({
      api: "anthropic-messages",
      midConversationSystem: false,
      thinkingReplay: false,
      images: false,
      contextWindow: 128_000,
    })
    const declared = anthropicMessages("some-model", {
      provider: "relay",
      baseUrl: "https://relay.example.com/anthropic",
      apiKey: "k",
      reasoning: true,
      midConversationSystem: true,
    })
    expect(declared.lowering.capabilities(declared.model)).toMatchObject({
      midConversationSystem: true,
      thinkingReplay: true,
    })
    expect(() => anthropicMessages("x", { provider: "nobody", apiKey: "k" })).toThrow(/baseUrl/)
  })

  it("deepseekAnthropic()（H1）：表内三款取 anthropic-messages 条目——窗口 / 输出上限 / 价目同 Chat 那份，中途 system 真，pro 不收图，原生延迟加载缺省开", () => {
    for (const id of ["deepseek-flash", "deepseek-v4-flash", "deepseek-v4-pro"]) {
      const m = deepseekAnthropic(id, { apiKey: "k" })
      expect(m.model).toEqual({ provider: "deepseek", id })
      const chat = findBuiltin("deepseek", id, "openai-chat")
      const port = findBuiltin("deepseek", id, "anthropic-messages")
      expect(port, id).toMatchObject({
        baseUrl: "https://api.deepseek.com/anthropic",
        contextWindow: chat?.contextWindow,
        maxOutputTokens: chat?.maxOutputTokens,
        cost: chat?.cost,
        reasoning: true,
      })
      // reasoning_content 方言只属于 Chat 线，不能带过来
      expect(port?.chat, id).toBeUndefined()
      expect(endpointOf(port as NonNullable<typeof port>)).toBe("https://api.deepseek.com/anthropic/messages")
      expect(m.lowering.capabilities(m.model), id).toMatchObject({
        api: "anthropic-messages",
        midConversationSystem: true,
        thinkingReplay: true,
        deferredTools: true,
        images: id !== "deepseek-v4-pro",
        contextWindow: 1_000_000,
        maxOutputTokens: 384_000,
      })
    }
    // 宿主仍可逐项覆盖
    const forced = deepseekAnthropic("deepseek-v4-pro", {
      apiKey: "k",
      images: true,
      midConversationSystem: false,
    })
    expect(forced.lowering.capabilities(forced.model)).toMatchObject({
      images: true,
      midConversationSystem: false,
    })
  })

  it("deepseekAnthropic() 表外新型号与 deepseek() 同一取向（推理、收图），另加中途 system；地址固定，传 baseUrl 抛错", () => {
    const next = deepseekAnthropic("deepseek-next", { apiKey: "k", contextWindow: 256_000 })
    expect(next.lowering.capabilities(next.model)).toMatchObject({
      api: "anthropic-messages",
      thinkingReplay: true,
      images: true,
      midConversationSystem: true,
      deferredTools: true,
      contextWindow: 256_000,
    })
    expect(() =>
      deepseekAnthropic("deepseek-flash", {
        apiKey: "k",
        baseUrl: "https://relay.example.com/anthropic",
      } as Parameters<typeof deepseekAnthropic>[1]),
    ).toThrow(/anthropicMessages/)
  })

  it("H1 修的就是这一处：anthropicMessages 接 DeepSeek 官方端口的表内型号时取到 anthropic-messages 条目，不再落保守缺省", () => {
    const m = anthropicMessages("deepseek-flash", {
      provider: "deepseek",
      baseUrl: "https://api.deepseek.com/anthropic",
      apiKey: "k",
    })
    expect(m.lowering.capabilities(m.model)).toMatchObject({
      thinkingReplay: true,
      images: true,
      midConversationSystem: true,
      contextWindow: 1_000_000,
    })
    // 不带协议的解析仍取 Chat 条目（列在前），既有 resolveModel({ provider: "deepseek", id }) 的宿主不受影响
    expect(findBuiltin("deepseek", "deepseek-flash")?.api).toBe("openai-chat")
  })

  it("definitionOf：选项里给了 undefined 的字段不覆盖内置值；方言合并", () => {
    // JS 调用方可能传 undefined（类型上不允许），运行时要当"没给"
    const d = definitionOf("deepseek", "deepseek-flash", "openai-chat", {
      contextWindow: undefined,
      chat: { reasoningContent: false },
      baseUrl: "https://proxy/ds",
    } as unknown as Parameters<typeof definitionOf>[3])
    expect(d.contextWindow).toBe(1_000_000)
    expect(d.baseUrl).toBe("https://proxy/ds")
    expect(d.chat).toEqual({ reasoningContent: false })
    const a = definitionOf("anthropic", "claude-opus-5", "anthropic-messages", {
      anthropic: { cacheTtl: "1h", betas: undefined },
    } as unknown as Parameters<typeof definitionOf>[3])
    expect(a.anthropic).toEqual({ cacheTtl: "1h" })
    expect(a.cost?.input).toBe(5)
  })
})
