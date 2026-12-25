/**
 * 会话标识头（会话标识方案）：智谱国内官方地址缺省带 X-Session-Id，别家逐字不变；请求体不受影响。
 */
import { createCoreEvent, createCoreRegistry, type ToRequestInput } from "@reinsjs/core"
import { describe, expect, it } from "vitest"
import {
  anthropic,
  anthropicMessages,
  chatCompletions,
  deepseek,
  deepseekAnthropic,
  openai,
  openaiResponses,
  type ProviderModelOptions,
} from "./factories.js"
import { FetchLowering } from "./lowering.js"
import { type FetchModel, isZhipuOfficialBase } from "./models.js"

const ROOT = "0199-root"
const registry = createCoreRegistry()
const events = [
  createCoreEvent(registry, {
    type: "core.user_message",
    actor: "user",
    payload: { content: [{ type: "text", text: "hi" }] },
    sessionId: "s",
    seq: 1,
    at: 1,
    id: "e1",
  }),
]

/** 只截请求头与请求体；回一个错误，响应怎么解析与本文件无关 */
function capture() {
  const sent: { headers: Record<string, string>; body: unknown }[] = []
  const fetch = (async (_url: unknown, init?: RequestInit) => {
    // 走真的 Headers：同名不同大小写的键在这里会并成 "a, b"，非法值在这里抛
    sent.push({
      headers: Object.fromEntries(new Headers(init?.headers)),
      body: JSON.parse(String(init?.body)),
    })
    return new Response("stop here", { status: 400 })
  }) as typeof globalThis.fetch
  return { fetch, sent }
}

type Factory = (id: string, opts: ProviderModelOptions) => ReturnType<typeof chatCompletions>
/** 发一次请求，回发出的头与体 */
async function send(
  factory: Factory,
  opts: Partial<ProviderModelOptions>,
  input: Pick<ToRequestInput, "rootEventId"> = { rootEventId: ROOT },
  id = "glm-5.3-flash",
) {
  const { fetch, sent } = capture()
  const { model, lowering } = factory(id, {
    provider: "zhipu",
    apiKey: "k",
    fetch,
    ...opts,
  } as ProviderModelOptions)
  const req = lowering.toRequest({ events, model, ...input })
  await expect(lowering.stream(req).next()).rejects.toThrow("400")
  const [first] = sent
  if (first === undefined) throw new Error("nothing was sent")
  return first
}

const CHAT = "https://open.bigmodel.cn/api/paas/v4"
const LINES: [string, Factory, string][] = [
  ["Chat", chatCompletions, CHAT],
  ["Anthropic", anthropicMessages, "https://open.bigmodel.cn/api/anthropic/v1"],
  ["Responses", openaiResponses, "https://open.bigmodel.cn/api/v1"],
]

describe("会话标识头", () => {
  it.each(LINES)(
    "%s 线指向智谱官方地址：头里有 X-Session-Id，请求体与不带时深相等",
    async (_n, factory, baseUrl) => {
      const on = await send(factory, { baseUrl })
      const off = await send(factory, { baseUrl, sessionAffinityHeader: false })
      expect(on.headers["x-session-id"]).toMatch(/^[a-z0-9]+$/)
      expect(on.headers["x-session-id"]).not.toBe(ROOT)
      expect(off.headers).not.toHaveProperty("x-session-id")
      expect(on.body).toEqual(off.body)
      const { "x-session-id": _key, ...rest } = on.headers
      expect(rest).toEqual(off.headers)
    },
  )

  it("同一个 rootEventId 每次相同，不同的不同", async () => {
    const key = async (rootEventId: string) =>
      (await send(chatCompletions, { baseUrl: CHAT }, { rootEventId })).headers["x-session-id"]
    expect(await key("a")).toBe(await key("a"))
    expect(await key("a")).not.toBe(await key("b"))
  })

  it.each<[string, Factory, string | undefined, string]>([
    ["DeepSeek Chat", deepseek, undefined, "deepseek-flash"],
    ["DeepSeek Anthropic", deepseekAnthropic as Factory, undefined, "deepseek-flash"],
    ["OpenAI", openai, undefined, "gpt-5-mini"],
    ["Anthropic", anthropic, undefined, "claude-opus-5"],
    ["长得像的域名", chatCompletions, "https://open.bigmodel.cn.evil.example", "glm-5.3-flash"],
    ["智谱国际站", chatCompletions, "https://api.z.ai/api", "glm-5.3-flash"],
  ])("%s 不带", async (_n, factory, baseUrl, id) => {
    const { headers } = await send(factory, baseUrl === undefined ? {} : { baseUrl }, undefined, id)
    expect(headers).not.toHaveProperty("x-session-id")
  })

  it("别的地址由宿主声明后带，头名用声明的", async () => {
    const { headers } = await send(chatCompletions, {
      baseUrl: "https://api.z.ai/api",
      sessionAffinityHeader: "X-Affinity",
    })
    expect(headers["x-affinity"]).toMatch(/^[a-z0-9]+$/)
    expect(headers).not.toHaveProperty("x-session-id")
  })

  it("没给 rootEventId 不带（独立调用 toRequest）", async () => {
    const { headers } = await send(chatCompletions, { baseUrl: CHAT }, {})
    expect(headers).not.toHaveProperty("x-session-id")
  })

  it("宿主自设同名头（大小写不同）时只剩宿主的值", async () => {
    const { headers } = await send(chatCompletions, { baseUrl: CHAT, headers: { "x-session-id": "mine" } })
    expect(headers["x-session-id"]).toBe("mine")
  })

  it("rootEventId 含中文时头的值仍合法", async () => {
    const { headers } = await send(chatCompletions, { baseUrl: CHAT }, { rootEventId: "订单-甲" })
    expect(headers["x-session-id"]).toMatch(/^[a-z0-9]+$/)
  })

  it.each(["", "X Session", "X-会话", "X-Id\n", "a:b"])("头名不合规（%j）：工厂与直接构造都抛", (header) => {
    const message = "sessionAffinityHeader must be"
    expect(() =>
      chatCompletions("m", { provider: "p", apiKey: "k", baseUrl: CHAT, sessionAffinityHeader: header }),
    ).toThrow(message)
    const model: FetchModel = {
      provider: "p",
      id: "m",
      api: "openai-chat",
      baseUrl: CHAT,
      contextWindow: 1,
      maxOutputTokens: 1,
      reasoning: false,
      sessionAffinityHeader: header,
    }
    expect(() => new FetchLowering({ apiKey: () => "k", models: [model] })).toThrow(RangeError)
  })

  it("isZhipuOfficialBase 只认 https 的国内官方域名", () => {
    expect(isZhipuOfficialBase("https://open.bigmodel.cn")).toBe(true)
    expect(isZhipuOfficialBase("http://open.bigmodel.cn/api")).toBe(false)
  })
})
