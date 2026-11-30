/**
 * McpConnection 的生命周期边界：正在建连时 close 不能让连接漏掉（2026-09-10 审查修）。
 * 其余路径（懒建、复用、断了重建、服务器死掉）由 mcp-tools.test.ts 端到端覆盖。
 */
import { describe, expect, it } from "vitest"
import { McpConnection } from "./connection.js"
import { fixtureServer } from "./test-utils.js"

const INFO = { name: "reins-test", version: "0.0.0" }

describe("McpConnection.close", () => {
  it("建连进行中调用 close：等建连有结果再关，之后不持有连接；再需要时重新建连", async () => {
    const fx = fixtureServer()
    const conn = new McpConnection(fx.transport, { clientInfo: INFO })
    // 不 await：让 ensure() 停在 connect 里
    const inflight = conn.listTools().catch(() => "closed-underneath")
    expect(conn.connected).toBe(false)
    await conn.close()
    await inflight
    // 修复前：close 只清了当时还是 undefined 的引用，建连完成后连接被挂回来，这里会是 true
    expect(conn.connected).toBe(false)
    expect(fx.connects).toBe(1)
    // 关掉的连接不复用：下一次需要时按配方重建
    const tools = await conn.listTools()
    expect(tools.map((t) => t.name)).toContain("echo")
    expect(fx.connects).toBe(2)
    await conn.close()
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
