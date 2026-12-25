/**
 * McpConnection 的生命周期边界：正在建连时 close 取消握手、连接不漏；中止；握手时限。
 * 其余路径（懒建、复用、断了重建、服务器死掉）由 mcp-tools.test.ts 端到端覆盖，协商那条路在 negotiation.test.ts。
 */
import { Client, InMemoryTransport } from "@modelcontextprotocol/client"
import { afterEach, describe, expect, it, vi } from "vitest"
import { McpConnection } from "./connection.js"
import { fixtureServer } from "./test-utils.js"

const INFO = { name: "reins-test", version: "0.0.0" }

describe("McpConnection.close", () => {
  it("建连进行中调用 close：取消这次握手，之后不持有连接；再需要时重新建连", async () => {
    const fx = fixtureServer()
    const conn = new McpConnection(fx.transport, { clientInfo: INFO })
    // 不 await：让 ensure() 停在 connect 里
    const inflight = conn.listTools()
    const failed = expect(inflight).rejects.toThrow(
      "Failed to connect to MCP server (memory): it was closed while connecting",
    )
    expect(conn.connected).toBe(false)
    await conn.close()
    await failed
    // 被取消的握手不能把连接挂回来
    expect(conn.connected).toBe(false)
    expect(fx.connects).toBe(1)
    // 关掉的连接不复用：下一次需要时按配方重建
    const tools = await conn.listTools()
    expect(tools.map((t) => t.name)).toContain("echo")
    expect(fx.connects).toBe(2)
    await conn.close()
  })

  it("握手挂住时 close：不等握手超时，带不带 signal 的等待者都收到失败；之后重新建连且成功", async () => {
    const fx = fixtureServer()
    const u = fx.unresponsive
    u.hang = "handshake"
    const conn = new McpConnection(u.transport, { clientInfo: INFO })
    const closed = /was closed while connecting/
    const waiting = [
      expect(conn.listTools()).rejects.toThrow(closed),
      expect(conn.ready(new AbortController().signal)).rejects.toThrow(closed),
    ]
    await settle()
    const startedAt = Date.now()
    await conn.close()
    expect(Date.now() - startedAt).toBeLessThan(500)
    await Promise.all(waiting)
    expect(conn.connected).toBe(false)

    u.hang = "none"
    expect((await conn.listTools()).map((t) => t.name)).toContain("echo")
    expect(u.creates).toBe(2)
    await conn.close()
  })

  it("服务回了 initialize、却不收 initialized 通知（SDK 这一步没有超时）：close 照样很快返回", async () => {
    const [client, server] = InMemoryTransport.createLinkedPair()
    let hung = false
    const send = client.send.bind(client)
    // HTTP 上就是这条 POST 一直没有回应，关掉传输才被掐断
    let cut: (err: Error) => void = () => {}
    client.send = (message, options) => {
      if (!("method" in message) || message.method !== "notifications/initialized")
        return send(message, options)
      hung = true
      return new Promise((_, reject) => {
        cut = reject
      })
    }
    const close = client.close.bind(client)
    client.close = async () => {
      await close()
      cut(new Error("aborted"))
    }
    server.onmessage = (m) => {
      if (!("id" in m) || !("method" in m)) return
      const protocolVersion = (m.params as { protocolVersion: string }).protocolVersion
      const result = { protocolVersion, capabilities: {}, serverInfo: { name: "s", version: "0" } }
      void server.send({ jsonrpc: "2.0", id: m.id, result })
    }
    await server.start()
    const conn = new McpConnection(
      { kind: "http", label: "half-open", create: () => client },
      { clientInfo: INFO },
    )
    const failed = expect(conn.ready()).rejects.toThrow(/was closed while connecting/)
    await settle()
    expect(hung).toBe(true)
    await conn.close()
    await failed
  })

  it("建连失败时 close 不抛：没有连接可关", async () => {
    const fx = fixtureServer()
    fx.down = true
    const conn = new McpConnection(fx.transport, { clientInfo: INFO })
    const inflight = conn.listTools()
    await expect(conn.close()).resolves.toBeUndefined()
    await expect(inflight).rejects.toThrow(/Failed to connect to MCP server/)
    expect(conn.connected).toBe(false)
  })

  it("没建过连接时 close 是空操作", async () => {
    const conn = new McpConnection(fixtureServer().transport, { clientInfo: INFO })
    await expect(conn.close()).resolves.toBeUndefined()
    expect(conn.connected).toBe(false)
  })
})

/** 让挂起的请求先发出去（内存传输 + SDK 内部几层 await） */
const settle = () => new Promise((r) => setTimeout(r, 5))

describe("McpConnection：中止（BUG-261125-2）", () => {
  it("握手挂住时中止：以 signal.reason 立即拒绝；握手被取消、不留在缓存里，下一次重新建连且成功", async () => {
    const fx = fixtureServer()
    const u = fx.unresponsive
    u.hang = "handshake"
    const conn = new McpConnection(u.transport, { clientInfo: INFO })
    const ac = new AbortController()
    const reason = new Error("stop")
    const listing = conn.listTools(ac.signal)
    await settle()
    ac.abort(reason)
    await expect(listing).rejects.toBe(reason)
    expect(conn.connected).toBe(false)

    u.hang = "none"
    const tools = await conn.listTools()
    expect(tools.map((t) => t.name)).toContain("echo")
    // 第二次 create()：被取消的握手没被复用
    expect(u.creates).toBe(2)
    await conn.close()
  })

  it("握手被多个调用方共用：一个中止不连累另一个（握手不取消），另一个照常拿到连接", async () => {
    const fx = fixtureServer()
    const u = fx.unresponsive
    u.hang = "handshake"
    const conn = new McpConnection(u.transport, { clientInfo: INFO })
    const a = new AbortController()
    const b = new AbortController()
    const first = conn.ready(a.signal)
    const second = conn.ready(b.signal)
    await settle()
    a.abort()
    await expect(first).rejects.toBeDefined()
    // b 还在等：握手没被取消。让挂着的服务端那一半接上，排队的 initialize 送达，b 拿到这次握手建好的连接
    u.release()
    await expect(second).resolves.toBeUndefined()
    expect(conn.connected).toBe(true)
    expect(u.creates).toBe(1)
    await conn.close()
  })

  it("所有等待者都放手才取消握手；之后的调用方重新建连", async () => {
    const fx = fixtureServer()
    const u = fx.unresponsive
    u.hang = "handshake"
    const conn = new McpConnection(u.transport, { clientInfo: INFO })
    const a = new AbortController()
    const b = new AbortController()
    const first = conn.ready(a.signal)
    const second = conn.ready(b.signal)
    await settle()
    a.abort()
    b.abort()
    await expect(first).rejects.toBeDefined()
    await expect(second).rejects.toBeDefined()
    u.hang = "none"
    await conn.ready()
    expect(u.creates).toBe(2)
    await conn.close()
  })

  it("不带 signal 的调用方在等（server 预校验、直接调用）：带 signal 的那个放手不取消握手", async () => {
    const fx = fixtureServer()
    const conn = new McpConnection(fx.transport, { clientInfo: INFO })
    const ac = new AbortController()
    const pinned = conn.listTools()
    const abortable = conn.listTools(ac.signal)
    ac.abort()
    await expect(abortable).rejects.toBeDefined()
    expect((await pinned).map((t) => t.name)).toContain("echo")
    expect(fx.connects).toBe(1)
    await conn.close()
  })

  it("tools/list 挂住时中止：立即拒绝；连接保留，下一次复用同一条连接", async () => {
    const fx = fixtureServer()
    const u = fx.unresponsive
    u.hang = "list"
    const conn = new McpConnection(u.transport, { clientInfo: INFO })
    const ac = new AbortController()
    const reason = new Error("stop")
    const listing = conn.listTools(ac.signal)
    await settle()
    expect(conn.connected).toBe(true)
    ac.abort(reason)
    await expect(listing).rejects.toBe(reason)

    u.hang = "none"
    expect((await conn.listTools()).map((t) => t.name)).toContain("echo")
    expect(u.creates).toBe(1)
    await conn.close()
  })

  it("起步前已中止：不建连", async () => {
    const fx = fixtureServer()
    const conn = new McpConnection(fx.unresponsive.transport, { clientInfo: INFO })
    const ac = new AbortController()
    ac.abort()
    await expect(conn.listTools(ac.signal)).rejects.toBeDefined()
    expect(fx.unresponsive.creates).toBe(0)
  })
})

describe("McpConnection：握手时限", () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("服务不回应握手：到点报错，原错误里是配置的毫秒数；失败不缓存，下一次重新建连且成功", async () => {
    const fx = fixtureServer()
    const u = fx.unresponsive
    u.hang = "handshake"
    const conn = new McpConnection(u.transport, { clientInfo: INFO, connectTimeoutMs: 200 })
    const startedAt = Date.now()
    const err = (await conn.listTools().catch((e: unknown) => e)) as Error
    expect(Date.now() - startedAt).toBeLessThan(1_500)
    expect(err.message).toBe("Failed to connect to MCP server (memory-unresponsive): Request timed out")
    expect(err.cause).toMatchObject({ data: { timeout: 200 } })

    u.hang = "none"
    expect((await conn.listTools()).map((t) => t.name)).toContain("echo")
    expect(u.creates).toBe(2)
    await conn.close()
  })

  it("慢启动的服务（300ms 后才回应）：时限 2 秒连得上，100 毫秒连不上", async () => {
    const attempt = async (connectTimeoutMs: number) => {
      const u = fixtureServer().unresponsive
      u.hang = "handshake"
      const conn = new McpConnection(u.transport, { clientInfo: INFO, connectTimeoutMs })
      const booted = new Promise<void>((resolve) =>
        setTimeout(() => {
          u.release()
          resolve()
        }, 300),
      )
      const outcome = await conn.ready().then(
        () => "connected",
        (e: Error) => e.message,
      )
      await booted
      await conn.close()
      return outcome
    }
    expect(await attempt(2_000)).toBe("connected")
    expect(await attempt(100)).toMatch(/: Request timed out$/)
  })

  it("signal 先到：按 signal.reason 放手，不等时限", async () => {
    const u = fixtureServer().unresponsive
    u.hang = "handshake"
    const conn = new McpConnection(u.transport, { clientInfo: INFO, connectTimeoutMs: 5_000 })
    const ac = new AbortController()
    const reason = new Error("stop")
    const ready = conn.ready(ac.signal)
    await settle()
    const startedAt = Date.now()
    ac.abort(reason)
    await expect(ready).rejects.toBe(reason)
    expect(Date.now() - startedAt).toBeLessThan(500)
  })

  it("不设时交给 SDK 的是 60000", async () => {
    const connect = vi.spyOn(Client.prototype, "connect")
    const conn = new McpConnection(fixtureServer().transport, { clientInfo: INFO })
    await conn.ready()
    expect(connect.mock.calls.map(([, options]) => options?.timeout)).toEqual([60_000])
    await conn.close()
  })
})
