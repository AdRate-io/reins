/**
 * 按会话路由 `routeBySession`（2026-12-15，子代理按类委派）：GET 看 URL、POST 先按上限读请求体再取 sessionId、
 * 超限 413 不交下去、读到的原始字节原样交给被选中的 handler、只交合规的 sessionId、ctx 透传。
 */
import { InMemoryEventLog } from "@reinsjs/core"
import { ScriptedLowering } from "@reinsjs/core/testing"
import { describe, expect, it } from "vitest"
import { createAgentHandler, routeBySession } from "./handler.js"
import type { AgentHandler, HandlerContext } from "./types.js"

function recorder() {
  const seen: { name: string; method: string; body: string; ctx: HandlerContext | undefined }[] = []
  const make =
    (name: string): AgentHandler =>
    async (request, ctx) => {
      seen.push({ name, method: request.method, body: await request.text(), ctx })
      return new Response(name)
    }
  return { seen, make }
}

const post = (body: string, headers: Record<string, string> = {}) =>
  new Request("http://test/agent", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body,
  })

describe("routeBySession", () => {
  it("GET 按 URL 的 sessionId 选；POST 按请求体的 sessionId 选，正文原样交下去，ctx 透传", async () => {
    const { seen, make } = recorder()
    const picked: (string | undefined)[] = []
    const route = routeBySession((id) => {
      picked.push(id)
      return make(id === "b1" ? "branch" : "main")
    })
    const ctx: HandlerContext = { waitUntil: () => {} }
    expect(await (await route(new Request("http://test/agent?sessionId=b1&lastSeq=3"), ctx)).text()).toBe(
      "branch",
    )
    const body = JSON.stringify({ sessionId: "b1", stop: true })
    expect(await (await route(post(body), ctx)).text()).toBe("branch")
    expect(await (await route(post(JSON.stringify({ input: "hi" })))).text()).toBe("main")
    expect(await (await route(post("not json"))).text()).toBe("main")
    expect(picked).toEqual(["b1", "b1", undefined, undefined])
    expect(seen[1]).toMatchObject({ name: "branch", method: "POST", body, ctx })
    expect(seen[0]?.ctx).toBe(ctx)
  })

  it("请求体超过上限：413、不交给任何 handler；声明的 Content-Length 超限时一个字节都不读", async () => {
    const { seen, make } = recorder()
    const route = routeBySession(() => make("main"), { maxBodyBytes: 16 })
    const big = await route(post(JSON.stringify({ sessionId: "b1", input: "x".repeat(100) })))
    expect(big.status).toBe(413)
    expect(await big.json()).toMatchObject({ error: "payload_too_large" })
    // 撒谎的头：声明小、实际大，按真正读到的字节判
    const lying = await route(
      post(JSON.stringify({ sessionId: "b1", input: "x".repeat(100) }), { "content-length": "5" }),
    )
    expect(lying.status).toBe(413)
    expect(seen).toEqual([])
  })

  it("转交原始字节：非法 UTF-8 不被解码再编码，旧 content-length / transfer-encoding 去掉；与直连 handler 同一个状态码", async () => {
    const seen: { bytes: Uint8Array; length: string | null; te: string | null }[] = []
    const route = routeBySession(() => async (request) => {
      seen.push({
        bytes: new Uint8Array(await request.arrayBuffer()),
        length: request.headers.get("content-length"),
        te: request.headers.get("transfer-encoding"),
      })
      return new Response("ok")
    })
    const enc = new TextEncoder()
    const raw = new Uint8Array([
      ...enc.encode('{"sessionId":"'),
      0xff,
      0xfe,
      ...enc.encode('","input":"hi"}'),
    ])
    const req = () =>
      new Request("http://test/agent", {
        method: "POST",
        headers: { "content-type": "application/json", "content-length": String(raw.byteLength) },
        body: raw,
      })
    await route(req())
    expect(seen[0]?.bytes).toEqual(raw)
    expect(seen[0]?.length).toBeNull()
    expect(seen[0]?.te).toBeNull()

    // 真 handler：解码后 sessionId 是替换符、不合规——直连与经路由（handlerFor 收到 undefined）都回 400
    const agent = {
      log: new InMemoryEventLog(),
      lowering: new ScriptedLowering([]),
      model: { provider: "s", id: "s" },
    }
    const direct = createAgentHandler(agent, { heartbeatMs: 0 })
    const routed = routeBySession(() => createAgentHandler(agent, { heartbeatMs: 0 }))
    const a = await direct(req())
    const b = await routed(req())
    expect(a.status).toBe(400)
    expect(b.status).toBe(a.status)
  })

  it("只把合规的 sessionId 交给 handlerFor：空串 / 非 ASCII / 非字符串都是 undefined；__proto__ 是合法 id，原样透传", async () => {
    const { make } = recorder()
    const picked: (string | undefined)[] = []
    const route = routeBySession((id) => {
      picked.push(id)
      return make("x")
    })
    await route(post(JSON.stringify({ sessionId: "", input: "hi" })))
    await route(post(JSON.stringify({ sessionId: "会话", input: "hi" })))
    await route(post(JSON.stringify({ sessionId: 42, input: "hi" })))
    await route(post(JSON.stringify({ sessionId: "__proto__", input: "hi" })))
    await route(new Request("http://test/agent?sessionId="))
    await route(new Request("http://test/agent?sessionId=%E4%BC%9A"))
    await route(new Request("http://test/agent?sessionId=__proto__"))
    expect(picked).toEqual([undefined, undefined, undefined, "__proto__", undefined, undefined, "__proto__"])
  })

  it("构造期校验：handlerFor 必须是函数、maxBodyBytes 同 handler 口径", () => {
    expect(() => routeBySession(1 as never)).toThrow(
      "routeBySession handlerFor must be a function, got number",
    )
    expect(() => routeBySession(() => async () => new Response(), { maxBodyBytes: 0 })).toThrow(
      "maxBodyBytes must be a positive integer or Infinity",
    )
  })
})
