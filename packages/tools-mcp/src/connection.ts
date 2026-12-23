/**
 * 一条 MCP 连接的生命周期：懒建、跨 run 复用、断了下次需要时按配方重建一次、宿主可关。
 *
 * 为什么不在这里做重连策略（退避、次数）：库里的连接是给"多次 run 复用"的，一次 `tools/call` 失败就让模型
 * 看到 isError 自己决定要不要再试（宪法一）；跨 run 的"重建一次"只是把"上次断了"这个状态清掉，
 * 不是重试。真要保活、要退避的宿主自己包一层 transport。
 *
 * "断了"有两种信号：传输关闭（`onclose`，stdio 子进程退出、内存传输关闭）与 HTTP 会话失效（有状态的 Streamable HTTP
 * 服务器重启或会话过期后对带旧 `mcp-session-id` 的请求回 404）。SDK 对后者只抛 `SdkHttpError`、不触发 `onclose`、也不自己
 * 重新 initialize，而 spec 要求客户端此时开新会话——所以这里认出 404 后把连接作废，交给下一次 `ensure()` 重建。
 *
 * 作废不掐断在途调用（与 route-pool.ts 的 evict 同一条不变式）：同一条连接上可能有别的 `tools/call` 正在执行
 * （route 连接池跨会话共享同一个 McpConnection）。SDK 的 `Client.close()` 会以 "Connection closed" 拒掉全部待回应请求、
 * 中止在途 fetch，而此时 run 的 signal 并未中止——循环会写"失败"，写请求却可能已被服务器接收，模型一重试就是重复写。
 * 所以作废只清引用，旧 Client 等它上面的在途请求归零再关。
 */
import { Client, SdkHttpError, type Transport } from "@modelcontextprotocol/client"
import type { McpCallResult } from "./translate.js"
import { toToolInfo } from "./translate.js"
import { type McpToolInfo, McpToolsError, type McpTransport } from "./types.js"

export interface McpConnectionOptions {
  clientInfo: { name: string; version: string }
}

/**
 * 一次进行中的握手。同一条连接的握手被并发的调用方共用（跨 run、跨会话），所以不能拿某一个调用方的 signal 直接去掐：
 * 握手自己带一个 controller，只有**所有**等它的调用方都被各自的 signal 中止、且没有不带 signal 的调用方时才取消（BUG-261125-2）
 */
interface PendingConnect {
  readonly promise: Promise<Client>
  readonly controller: AbortController
  /** 还在等、带 signal 且没被中止的调用方数 */
  waiters: number
  /** 有不带 signal 的调用方在等（server 预校验、直接调用）：它放不了手，握手就不因中止而取消 */
  pinned: boolean
}

export class McpConnection {
  private client: Client | undefined
  private connecting: PendingConnect | undefined
  /** 每个 Client 上正在进行的请求数（`tools/list` 与 `tools/call`）；作废的旧 Client 靠它判断何时可关 */
  private readonly inflight = new Map<Client, number>()
  /** 已作废、等在途归零再关的旧 Client。`close()` 收摊时一并关掉 */
  private readonly retired = new Set<Client>()

  constructor(
    readonly transport: McpTransport,
    private readonly options: McpConnectionOptions,
  ) {}

  /** 当前是否持有一条活连接（测试与排错用） */
  get connected(): boolean {
    return this.client !== undefined
  }

  /**
   * 拿到已连接的 Client：没有就建；正在建就等同一次；上次断了（onclose 已清掉）就重建。
   * 带 `signal` 时（BUG-261125-2）：中止即以 `signal.reason` 拒绝、不等握手；这是最后一个放手的调用方时顺带取消握手。
   * 被取消的握手不留在缓存里——下一次 `ensure()` 从头建
   */
  private async ensure(signal?: AbortSignal): Promise<Client> {
    if (this.client) return this.client
    signal?.throwIfAborted()
    const pending = this.connecting ?? this.startConnect()
    if (signal === undefined) {
      pending.pinned = true
      return pending.promise
    }
    pending.waiters++
    return new Promise<Client>((resolve, reject) => {
      let done = false
      const leave = () => {
        done = true
        pending.waiters--
        signal.removeEventListener("abort", onAbort)
      }
      const onAbort = () => {
        if (done) return
        leave()
        if (pending.waiters === 0 && !pending.pinned) this.cancelConnect(pending, signal.reason)
        reject(signal.reason)
      }
      signal.addEventListener("abort", onAbort, { once: true })
      pending.promise.then(
        (client) => {
          if (done) return
          leave()
          resolve(client)
        },
        (err: unknown) => {
          if (done) return
          leave()
          reject(err)
        },
      )
    })
  }

  /** 开一次握手并登记为进行中；结束（成功、失败、被取消）后自己从缓存里摘掉 */
  private startConnect(): PendingConnect {
    const controller = new AbortController()
    const promise = (async () => {
      const client = new Client(this.options.clientInfo)
      try {
        // SDK 缺省 legacy 握手（2.6.0 仍是）：connect 的第二参是 RequestOptions，signal 传给 initialize 请求，中止时 SDK 自己 close 这个 Client
        await client.connect(this.transport.create() as Transport, { signal: controller.signal })
      } catch (err) {
        throw new McpToolsError(
          `Failed to connect to MCP server (${this.transport.label}): ${messageOf(err)}`,
          this.transport.label,
          { cause: err },
        )
      }
      // 握手在取消的同一刻完成：等它的人都已放手、缓存也已摘掉，这条连接没人认领，关掉
      if (controller.signal.aborted) {
        closeQuietly(client)
        throw new McpToolsError(
          `Connecting to MCP server (${this.transport.label}) was cancelled`,
          this.transport.label,
        )
      }
      // 传输断开（服务器退出、网络断）：清掉引用，下一次 ensure 重建。不在这里自动重连
      client.onclose = () => {
        if (this.client === client) this.client = undefined
      }
      this.client = client
      return client
    })()
    const pending: PendingConnect = { promise, controller, waiters: 0, pinned: false }
    const clear = () => {
      if (this.connecting === pending) this.connecting = undefined
    }
    // 两个分支都摘：失败的握手不缓存；这里的 rejection 由各调用方自己的 then 接住
    promise.then(clear, clear)
    this.connecting = pending
    return pending
  }

  /** 取消一次没人等的握手：先从缓存摘掉，紧接着到来的调用方开新握手，而不是撞上这次注定失败的 */
  private cancelConnect(pending: PendingConnect, reason: unknown): void {
    if (this.connecting === pending) this.connecting = undefined
    pending.controller.abort(reason)
  }

  /**
   * 确保连接已建好（握手完成）。`route` 把握手放进"发出前"那一段：握手期间 run 被中止时请求根本没发出，
   * 调用方据此如实告诉模型"没发出"，而不是让 SDK 在发请求处抛错、被循环写成"结果未知"。
   * 带 `signal` 时中止即返回（以 `signal.reason` 拒绝），不等挂住的握手
   */
  async ready(signal?: AbortSignal): Promise<void> {
    await this.ensure(signal)
  }

  /**
   * 在 `client` 上发一个请求并计入在途数；撞会话失效（404）时把该连接作废。
   * 在途数在 finally 里减：作废发生在 catch 里，此刻本请求仍算在途，所以旧 Client 至少要等本请求收尾才关
   */
  private async track<T>(client: Client, send: () => Promise<T>): Promise<T> {
    this.inflight.set(client, (this.inflight.get(client) ?? 0) + 1)
    try {
      return await send()
    } catch (err) {
      if (isSessionGone(err)) this.discard(client)
      throw err
    } finally {
      const left = (this.inflight.get(client) ?? 1) - 1
      if (left > 0) this.inflight.set(client, left)
      else {
        this.inflight.delete(client)
        if (this.retired.delete(client)) closeQuietly(client)
      }
    }
  }

  /**
   * 把这条连接作废（会话已失效）：清掉引用让下一次 `ensure()` 重建；旧 Client 上还有在途请求就等归零再关（见文件头）。
   * 只在引用仍指向它时清：并发的几次调用同时撞 404，后到的不能把先到者刚重建的新连接清掉
   */
  private discard(client: Client): void {
    if (this.client === client) this.client = undefined
    if ((this.inflight.get(client) ?? 0) > 0) this.retired.add(client)
    else closeQuietly(client)
  }

  /**
   * `tools/list`（SDK 会自动翻完全部分页）。绕过 SDK 的列表缓存：每次 run 起步要的就是服务器此刻的表。
   * 撞会话失效（404）时在同一次调用里重新握手、再 list 一次——只读请求，重放无副作用；再失败就照常抛
   */
  async listTools(signal?: AbortSignal): Promise<McpToolInfo[]> {
    let result: { tools: unknown[] }
    try {
      try {
        result = await this.listOnce(signal)
      } catch (err) {
        if (!isSessionGone(err)) throw err
        result = await this.listOnce(signal)
      }
    } catch (err) {
      // 被调用方中止（BUG-261125-2）：原样交出中止原因，不包成"tools/list 失败"——调用方据此区分"服务器不可用"与"自己放手了"
      if (signal?.aborted) throw signal.reason
      // 建连失败已是 McpToolsError（带"Failed to connect"），原样抛
      if (err instanceof McpToolsError) throw err
      throw new McpToolsError(
        `MCP tools/list failed (${this.transport.label}): ${messageOf(err)}`,
        this.transport.label,
        { cause: err },
      )
    }
    return result.tools.map(toToolInfo)
  }

  private async listOnce(signal: AbortSignal | undefined): Promise<{ tools: unknown[] }> {
    // 握手与 tools/list 都带 signal（BUG-261125-2）：服务器连得上却不回应时，run 被中止不必等 SDK 的 60 秒请求超时
    const client = await this.ensure(signal)
    return this.track(client, () =>
      client.listTools({}, { cacheMode: "bypass", ...(signal ? { signal } : {}) }),
    )
  }

  /**
   * `tools/call`。抛错（未知工具、断连、超时）交给调用方翻成 isError 结果。
   * 撞会话失效（404）只把连接作废、照常抛，不在这里重建后重发：写操作重放的判断交给模型，下一次调用自然重建
   */
  async callTool(
    name: string,
    args: unknown,
    opts: { signal?: AbortSignal; timeoutMs: number },
  ): Promise<McpCallResult> {
    const client = await this.ensure()
    try {
      const result = await this.track(client, () =>
        client.callTool(
          { name, arguments: (args ?? {}) as Record<string, unknown> },
          { timeout: opts.timeoutMs, ...(opts.signal ? { signal: opts.signal } : {}) },
        ),
      )
      return result as McpCallResult
    } catch (err) {
      // 这条错误会原样成为模型看到的 tool_result：没跟随的重定向先去掉目标路径，其余错误照抛
      if (!isRedirect(err)) throw err
      throw new McpToolsError(
        `MCP tools/call failed (${this.transport.label}): ${messageOf(err)}`,
        this.transport.label,
        { cause: err },
      )
    }
  }

  /**
   * 关掉当前连接（宿主热轮换 Socket、进程收尾），连同已作废、还在等在途归零的旧 Client——收摊不等在途调用。
   * 正在建连时调用：等这次建连有结果再关——否则 `ensure()` 完成后会把新 Client 挂回 `this.client`，
   * 连接泄漏、`onclose` 回调悬挂（2026-09-10 审查修）。建连失败本来就没有连接，吞掉那个错误。
   */
  async close(): Promise<void> {
    if (this.connecting) {
      try {
        await this.connecting.promise
      } catch {
        // 建连失败：没有连接可关
      }
    }
    const client = this.client
    this.client = undefined
    for (const old of this.retired) closeQuietly(old)
    this.retired.clear()
    if (client) await client.close()
  }
}

/**
 * 服务端说"这个会话不存在了"：Streamable HTTP 对带 `mcp-session-id` 的请求回 404（spec：客户端须开新会话）。
 * 不看正文：服务器回什么 JSON-RPC 错误码各家不一，状态码是 spec 定的判据
 */
function isSessionGone(err: unknown): boolean {
  return SdkHttpError.isInstance(err) && err.status === 404
}

/** 关掉已作废的旧 Client：关不掉也无所谓，它的会话在服务端已经不存在了 */
function closeQuietly(client: Client): void {
  client.close().catch(() => {})
}

/** SDK 只跟随同源、不改方法的重定向，其余以这个错误拒绝（凭据头、会话 id 与请求体不会发给别的源） */
function isRedirect(err: unknown): err is SdkHttpError {
  return SdkHttpError.isInstance(err) && err.status !== undefined && err.status >= 300 && err.status < 400
}

/**
 * 错误文案。没跟随的重定向，SDK 会写出目标的完整地址；路径里可能有密钥（与标签只留 origin 同一条理由），
 * 而这段文案会进日志与发给模型的结果，所以只留 origin，完整地址留在 `cause` 里给宿主排查
 */
function messageOf(err: unknown): string {
  if (!(err instanceof Error)) return String(err)
  if (!isRedirect(err)) return err.message
  return err.message.replace(/https?:\/\/\S+/g, (url) =>
    URL.canParse(url) ? `${new URL(url).origin}/…` : "(address omitted)",
  )
}
