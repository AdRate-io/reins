/**
 * Streamable HTTP：客户端传输 → 自定义 fetch → 服务端 `createMcpHandler(...).fetch(Request)`。
 * 不过 socket，但 HTTP 语义（POST JSON-RPC、SSE / JSON 响应、按请求的 2026-07 信封、鉴权头）全部真实走一遍。
 * 服务端用 createMcpHandler 而不是单个 WebStandardStreamableHTTPServerTransport：后者只服务一个会话，
 * 第二个客户端 initialize 就 400 "Server already initialized"（examples/mcp 第一次真跑踩到的）。
 */

import { createServer, type IncomingHttpHeaders } from "node:http"
import type { AddressInfo } from "node:net"
import {
  createMcpHandler,
  McpServer,
  WebStandardStreamableHTTPServerTransport,
} from "@modelcontextprotocol/server"
import { type Event, InMemoryEventLog, type RunResult, runLoop } from "@reinsjs/core"
import { callTool, ScriptedLowering, say } from "@reinsjs/core/testing"
import { describe, expect, it } from "vitest"
import { z } from "zod"
import { McpConnection } from "./connection.js"
import { httpTransport } from "./http.js"
import { mcpTools } from "./mcp-tools.js"

async function drain(gen: AsyncGenerator<Event, RunResult>): Promise<Event[]> {
  const events: Event[] = []
  while (true) {
    const step = await gen.next()
    if (step.done) return events
    events.push(step.value)
  }
}

describe("httpTransport：Streamable HTTP 走完整协议路径", () => {
  it("list + call 成功；鉴权头随每个请求发出；标签只留 origin；第二个客户端先后初始化也行", async () => {
    let instances = 0
    const handler = createMcpHandler(() => {
      instances++
      const server = new McpServer({ name: "http-fixture", version: "0.0.0" })
      server.registerTool(
        "echo",
        { description: "echo", inputSchema: { text: z.string() } },
        async ({ text }) => ({
          content: [{ type: "text" as const, text: `echo:${text}` }],
        }),
      )
      return server
    })

    const seenAuth = new Set<string | null>()
    const seenMethods: string[] = []
    const shim: typeof fetch = async (input, init) => {
      const req = new Request(input, init)
      seenAuth.add(req.headers.get("authorization"))
      seenMethods.push(req.method)
      return handler.fetch(req)
    }
    const transport = httpTransport({
      url: "http://mcp.local/mcp?token=secret",
      headers: { Authorization: "Bearer t0k" },
      fetch: shim,
    })
    expect(transport.label).toBe("http://mcp.local")

    const socket = mcpTools({ transport })
    const log = new InMemoryEventLog()
    const lowering = new ScriptedLowering([
      { drafts: [callTool("c1", "echo", { text: "hi" })] },
      { drafts: [say("ok")] },
    ])
    const events = await drain(
      runLoop({ sessionId: "s", log, lowering, model: { provider: "x", id: "y" }, sockets: [socket] }),
    )
    expect((lowering.requests[0]?.tools ?? []).map((t) => t.name)).toEqual(["echo"])
    const result = events.find((e) => e.type === "core.tool_result") as
      | { payload: { content: { type: string; text?: string }[] } }
      | undefined
    expect(result?.payload.content).toEqual([{ type: "text", text: "echo:hi" }])
    expect([...seenAuth]).toEqual(["Bearer t0k"])
    expect(seenMethods).toContain("POST")
    await socket.close()

    // 第二个客户端（宿主按请求重建、或另一个进程）再来一遍：服务端按请求建实例，不会 "Server already initialized"
    const second = mcpTools({ transport })
    const again = new ScriptedLowering([{ drafts: [say("ok")] }])
    await drain(
      runLoop({
        sessionId: "s2",
        log,
        lowering: again,
        model: { provider: "x", id: "y" },
        sockets: [second],
      }),
    )
    expect((again.requests[0]?.tools ?? []).map((t) => t.name)).toEqual(["echo"])
    expect(instances).toBeGreaterThan(1)
    await second.close()
    await handler.close()
  })

  it("auth：令牌每个请求现取（跨 run 也重新取），401 触发 onUnauthorized 后自动重试一次", async () => {
    const handler = createMcpHandler(() => {
      const server = new McpServer({ name: "auth-fixture", version: "0.0.0" })
      server.registerTool(
        "echo",
        { description: "echo", inputSchema: { text: z.string() } },
        async ({ text }) => ({
          content: [{ type: "text" as const, text: `echo:${text}` }],
        }),
      )
      return server
    })

    // 服务端认的令牌与客户端手上的令牌是两份：让它们错开，就是 access token 过期的真实形态
    let serverAccepts = "t1"
    let clientToken = "t1"
    let issued = 0
    let refreshes = 0
    const seenAuth: (string | null)[] = []
    const shim: typeof fetch = async (input, init) => {
      const req = new Request(input, init)
      const got = req.headers.get("authorization")
      seenAuth.push(got)
      if (got !== `Bearer ${serverAccepts}`) return new Response("unauthorized", { status: 401 })
      return handler.fetch(req)
    }

    const transport = httpTransport({
      url: "http://mcp.local/mcp",
      fetch: shim,
      auth: {
        // 同步返回也合法（我们的签名收 MaybePromise）
        token: () => {
          issued++
          return clientToken
        },
        onUnauthorized: async () => {
          refreshes++
          clientToken = serverAccepts // "刷新"：宿主换到新令牌，下一次 token() 返回它
        },
      },
    })

    const socket = mcpTools({ transport })
    const log = new InMemoryEventLog()
    const first = new ScriptedLowering([
      { drafts: [callTool("c1", "echo", { text: "hi" })] },
      { drafts: [say("ok")] },
    ])
    await drain(
      runLoop({ sessionId: "s", log, lowering: first, model: { provider: "x", id: "y" }, sockets: [socket] }),
    )
    expect(issued).toBeGreaterThan(1) // 每个请求都现取，不是建连时取一次
    expect(refreshes).toBe(0)
    expect(new Set(seenAuth)).toEqual(new Set(["Bearer t1"]))

    // 令牌在两次 run 之间过期：连接还在复用，但下一个请求会 401 → onUnauthorized 刷新 → 自动重试一次并成功
    serverAccepts = "t2"
    const before = seenAuth.length
    const second = new ScriptedLowering([
      { drafts: [callTool("c2", "echo", { text: "again" })] },
      { drafts: [say("ok")] },
    ])
    const events = await drain(
      runLoop({
        sessionId: "s2",
        log,
        lowering: second,
        model: { provider: "x", id: "y" },
        sockets: [socket],
      }),
    )
    expect(refreshes).toBeGreaterThan(0)
    const retried = seenAuth.slice(before)
    expect(retried).toContain("Bearer t2") // 刷新后的令牌真的发出去了
    const result = events.find((e) => e.type === "core.tool_result") as
      | { payload: { content: { type: string; text?: string }[]; isError?: boolean } }
      | undefined
    expect(result?.payload.isError ?? false).toBe(false) // 重试成功，模型看到的是正常结果
    expect(result?.payload.content).toEqual([{ type: "text", text: "echo:again" }])

    await socket.close()
    await handler.close()
  })

  it("标签缺省只留 origin（不少托管服务把密钥放在路径里）；宿主可显式给 label；空 label 构造期拒绝", () => {
    // 修复前：label 是 origin + pathname，路径里的密钥进 Socket.name、告警与报错，最终进 tool_result 与日志
    const secret = httpTransport({ url: "https://mcp.example.com/mcp/SECRETPATH/sse?k=q" })
    expect(secret.label).toBe("https://mcp.example.com")
    expect(mcpTools({ transport: secret }).name).toBe("mcp:https://mcp.example.com")
    expect(httpTransport({ url: "https://mcp.example.com/mcp/SECRETPATH", label: "github" }).label).toBe(
      "github",
    )
    expect(() => httpTransport({ url: "https://mcp.example.com/mcp", label: "" })).toThrow(
      /label must be a non-empty string, got an empty string/,
    )
  })

  it("auth 与 headers.Authorization 同时给：构造期就拒绝（不静默让一个盖掉另一个）", () => {
    const auth = { token: () => "t" }
    expect(() =>
      httpTransport({ url: "http://mcp.local/mcp", auth, headers: { Authorization: "Bearer x" } }),
    ).toThrow(/cannot be used together/)
    // 头名大小写不敏感
    expect(() =>
      httpTransport({ url: "http://mcp.local/mcp", auth, headers: { authorization: "Bearer x" } }),
    ).toThrow(/cannot be used together/)
    // 其它头不冲突
    expect(() =>
      httpTransport({ url: "http://mcp.local/mcp", auth, headers: { "X-Tenant": "a" } }),
    ).not.toThrow()
  })
})

/**
 * 有状态的 Streamable HTTP 服务器：每个会话一对 server + transport，按 mcp-session-id 路由；
 * 未知会话按 spec 回 404。`restart()` 清空会话表，模拟服务器重启或会话过期——已被接收的请求仍在原会话上跑完。
 * `calls` 记服务器真正执行过的 echo（入参 text）；`slow` 工具等 `release()` 才返回，用来造"在途调用"
 */
function statefulServer() {
  const sessions = new Map<string, WebStandardStreamableHTTPServerTransport>()
  const seen: string[] = []
  const calls: string[] = []
  let releaseSlow: () => void = () => {}
  let slowEntered: () => void = () => {}
  const slowStarted = new Promise<void>((resolve) => {
    slowEntered = resolve
  })
  const slowGate = new Promise<void>((resolve) => {
    releaseSlow = resolve
  })
  const fetchFn: typeof fetch = async (input, init) => {
    const req = new Request(input, init)
    const sid = req.headers.get("mcp-session-id")
    let res: Response
    if (sid) {
      const t = sessions.get(sid)
      res = t
        ? await t.handleRequest(req)
        : new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              error: { code: -32001, message: "Session not found" },
              id: null,
            }),
            { status: 404, headers: { "content-type": "application/json" } },
          )
    } else {
      const server = new McpServer({ name: "stateful-fixture", version: "0.0.0" })
      server.registerTool(
        "echo",
        { description: "echo", inputSchema: { text: z.string() } },
        async ({ text }) => {
          calls.push(text)
          return { content: [{ type: "text" as const, text: `echo:${text}` }] }
        },
      )
      server.registerTool("slow", { description: "slow write", inputSchema: {} }, async () => {
        slowEntered()
        await slowGate
        return { content: [{ type: "text" as const, text: "slow done" }] }
      })
      const t: WebStandardStreamableHTTPServerTransport = new WebStandardStreamableHTTPServerTransport({
        sessionIdGenerator: () => crypto.randomUUID(),
        enableJsonResponse: true,
        onsessioninitialized: (id) => void sessions.set(id, t),
      })
      await server.connect(t)
      res = await t.handleRequest(req)
    }
    seen.push(`${req.method}:${res.status}:${sid ? "sid" : "-"}`)
    return res
  }
  return {
    sessions,
    seen,
    calls,
    fetch: fetchFn,
    restart: () => sessions.clear(),
    slowStarted,
    release: () => releaseSlow(),
  }
}

describe("httpTransport：有状态服务器的会话失效（404）", () => {
  it("tools/list 撞 404：丢掉旧连接、同一次调用里重新握手一次，后续 run 照常", async () => {
    const srv = statefulServer()
    const socket = mcpTools({ transport: httpTransport({ url: "http://mcp.local/mcp", fetch: srv.fetch }) })
    const list = socket.tools as unknown as () => Promise<{ name: string }[]>
    expect((await list()).map((t) => t.name)).toEqual(["echo", "slow"])
    srv.restart()
    // 修复前：连接引用永不清，之后每次都带旧 sid 撞 404，从不重新 initialize
    expect((await list()).map((t) => t.name)).toEqual(["echo", "slow"])
    expect((await list()).map((t) => t.name)).toEqual(["echo", "slow"])
    const afterRestart = srv.seen.slice(srv.seen.indexOf("POST:404:sid"))
    expect(afterRestart.filter((s) => s === "POST:404:sid")).toHaveLength(1)
    expect(afterRestart).toContain("POST:200:-") // 不带 sid 的新 initialize
    expect(srv.sessions.size).toBe(1)
    await socket.close()
  })

  it("tools/call 撞 404：本次是 isError、不重放，下一次调用按配方重建并成功", async () => {
    const srv = statefulServer()
    const socket = mcpTools({ transport: httpTransport({ url: "http://mcp.local/mcp", fetch: srv.fetch }) })
    const log = new InMemoryEventLog()
    const lowering = new ScriptedLowering([
      { drafts: [callTool("c1", "echo", { text: "one" })] },
      { drafts: [callTool("c2", "echo", { text: "two" })] },
      { drafts: [say("ok")] },
    ])
    const gen = runLoop({
      sessionId: "s",
      log,
      lowering,
      model: { provider: "x", id: "y" },
      sockets: [socket],
    })
    // 起步 tools/list 之后、第一次 tools/call 之前让服务器"重启"
    const events: Event[] = []
    let restarted = false
    while (true) {
      const step = await gen.next()
      if (step.done) break
      events.push(step.value)
      if (!restarted && step.value.type === "core.tool_call") {
        srv.restart()
        restarted = true
      }
    }
    const results = events.filter((e) => e.type === "core.tool_result") as unknown as {
      payload: { isError?: boolean; content: { type: string; text?: string }[] }
    }[]
    expect(results).toHaveLength(2)
    expect(results[0]?.payload.isError).toBe(true)
    expect(results[1]?.payload.isError ?? false).toBe(false)
    expect(results[1]?.payload.content).toEqual([{ type: "text", text: "echo:two" }])
    // 撞 404 的那次调用（c1）没有在新会话上重放：服务器只执行过 c2 一次。
    // 不用 POST:404 的次数断言——重放会发生在新会话上（表现为 POST:200），那个计数锁不住它
    expect(srv.calls).toEqual(["two"])
    await socket.close()
  })

  it("一个调用在途时另一个调用撞 404：作废不掐断在途那个，它照常拿到结果；旧连接等它收尾才关", async () => {
    const srv = statefulServer()
    const conn = new McpConnection(httpTransport({ url: "http://mcp.local/mcp", fetch: srv.fetch }), {
      clientInfo: { name: "t", version: "0" },
    })
    await conn.listTools()
    // 在途的长写调用：服务器已接收、正在执行
    const slow = conn.callTool("slow", {}, { timeoutMs: 5_000 })
    await srv.slowStarted
    // 会话过期：另一个调用撞 404
    srv.restart()
    await expect(conn.callTool("echo", { text: "x" }, { timeoutMs: 5_000 })).rejects.toThrow(
      /Session not found/,
    )
    expect(conn.connected).toBe(false)
    srv.release()
    // 修复前：作废时立即 client.close()，在途的 slow 被以 "Connection closed" 拒掉，循环会写成普通失败
    await expect(slow).resolves.toMatchObject({ content: [{ type: "text", text: "slow done" }] })
    // 下一次调用按配方重建
    await expect(conn.callTool("echo", { text: "y" }, { timeoutMs: 5_000 })).resolves.toMatchObject({
      content: [{ type: "text", text: "echo:y" }],
    })
    expect(srv.calls).toEqual(["y"])
    await conn.close()
  })
})

/**
 * 真 HTTP（node:http + 全局 fetch）：重定向由 fetch 实现处理，内存 shim 测不出来。
 * `respond` 返回重定向就照回，其余交给 MCP 服务器；`hits` 记收到的每个请求
 */
async function listen(
  respond: (req: { path: string; body: string }) => { status: number; location: string } | undefined,
) {
  const handler = createMcpHandler(() => {
    const server = new McpServer({ name: "redirect-fixture", version: "0.0.0" })
    server.registerTool(
      "echo",
      { description: "echo", inputSchema: { text: z.string() } },
      async ({ text }) => ({ content: [{ type: "text" as const, text: `echo:${text}` }] }),
    )
    return server
  })
  const hits: { path: string; headers: IncomingHttpHeaders; body: string }[] = []
  const server = createServer(async (req, res) => {
    let body = ""
    for await (const chunk of req) body += chunk
    const path = req.url ?? "/"
    hits.push({ path, headers: req.headers, body })
    const redirect = respond({ path, body })
    if (redirect) {
      res.writeHead(redirect.status, { location: redirect.location }).end()
      return
    }
    const answer = await handler.fetch(
      new Request(`http://${req.headers.host}${path}`, {
        method: req.method ?? "GET",
        headers: Object.entries(req.headers).flatMap(([k, v]): [string, string][] =>
          typeof v === "string" ? [[k, v]] : [],
        ),
        ...(body ? { body } : {}),
      }),
    )
    res.writeHead(answer.status, Object.fromEntries(answer.headers))
    res.end(Buffer.from(await answer.arrayBuffer()))
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    hits,
    close: async () => {
      await handler.close()
      server.closeAllConnections()
      await new Promise((resolve) => server.close(resolve))
    },
  }
}

describe("httpTransport：重定向（GHSA-6prh-2h8m-c8cw）", () => {
  it.each(["initialize", "tools/list", "tools/call"])(
    "%s 被 307 到别的源：不跟随，对方一个请求都收不到；报错只留目标 origin，完整地址在 cause",
    async (method) => {
      const other = await listen(() => undefined)
      const front = await listen(({ body }) =>
        body.includes(`"method":"${method}"`)
          ? { status: 307, location: `${other.origin}/mcp;id=SECRETPATH/x?k=q` }
          : undefined,
      )
      const conn = new McpConnection(
        httpTransport({ url: `${front.origin}/mcp`, headers: { "X-API-Key": "k3y" } }),
        { clientInfo: { name: "t", version: "0" } },
      )
      try {
        const err = await (method === "tools/call"
          ? conn.callTool("echo", { text: "private" }, { timeoutMs: 5_000 })
          : conn.listTools()
        ).then(
          () => undefined,
          (e: unknown) => e as Error,
        )
        expect(front.hits.at(-1)?.headers["x-api-key"]).toBe("k3y")
        // 修复前（SDK 2.0.0）：X-API-Key 与请求体原样发到 other
        expect(other.hits).toEqual([])
        expect(err?.message).toContain(`Redirect to ${other.origin}/… not followed`)
        expect(err?.message).not.toContain("SECRETPATH")
        expect(String(err?.cause)).toContain("SECRETPATH")
      } finally {
        await conn.close()
        await Promise.all([front.close(), other.close()])
      }
    },
  )

  it("同源 307 照常跟随：头与请求体都带到新路径，调用成功", async () => {
    const front = await listen(({ path }) =>
      path === "/old" ? { status: 307, location: "/mcp" } : undefined,
    )
    const conn = new McpConnection(
      httpTransport({ url: `${front.origin}/old`, headers: { "X-API-Key": "k3y" } }),
      { clientInfo: { name: "t", version: "0" } },
    )
    try {
      await expect(conn.callTool("echo", { text: "hi" }, { timeoutMs: 5_000 })).resolves.toMatchObject({
        content: [{ type: "text", text: "echo:hi" }],
      })
      const moved = front.hits.filter((h) => h.path === "/mcp")
      expect(moved.some((h) => h.body.includes("tools/call"))).toBe(true)
      expect(moved.every((h) => h.headers["x-api-key"] === "k3y")).toBe(true)
    } finally {
      await conn.close()
      await front.close()
    }
  })
})
