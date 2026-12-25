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
 *
 * MCP 有两代协议：2025 版用 `initialize` 握手，2026-07-28 版没有握手、用 `server/discover` 查询。这里**先走旧握手，
 * 服务器明确拒绝了再用 SDK 的 `auto` 协商一次**。不直接开 `auto`：它先发 `server/discover`，HTTP 上旧服务对未知请求
 * 回 500 / 网页 / 202 / 不回应时直接报错、不退回旧版，现在能连的服务会连不上。
 */
import {
  Client,
  ProtocolError,
  ProtocolErrorCode,
  SdkError,
  SdkErrorCode,
  SdkHttpError,
  type Transport,
} from "@modelcontextprotocol/client"
import type { McpCallResult } from "./translate.js"
import { toToolInfo } from "./translate.js"
import { type McpToolInfo, McpToolsError, type McpTransport } from "./types.js"

export interface McpConnectionOptions {
  clientInfo: { name: string; version: string }
  /** 单个握手请求的超时毫秒，缺省 `DEFAULT_CONNECT_TIMEOUT_MS`；合法性由 `mcpTools` 在构造期校验 */
  connectTimeoutMs?: number
}

/** 与 SDK 2.6.0 的请求超时缺省同值，写在本包里：SDK 哪天改了缺省，宿主看到的不变 */
export const DEFAULT_CONNECT_TIMEOUT_MS = 60_000

/**
 * 一次进行中的握手。同一条连接的握手被并发的调用方共用（跨 run、跨会话），所以不能拿某一个调用方的 signal 直接去掐：
 * 握手自己带一个 controller，只有**所有**等它的调用方都被各自的 signal 中止、且没有不带 signal 的调用方时才取消（BUG-261125-2）
 */
interface PendingConnect {
  readonly promise: Promise<Client>
  readonly controller: AbortController
  /** 还在等、带 signal 且没被中止的调用方数 */
  waiters: number
  /** 有不带 signal 的调用方在等（server 预校验、直接调用）：它放不了手，握手就不因中止而取消（`close()` 照样取消） */
  pinned: boolean
}

export class McpConnection {
  private client: Client | undefined
  private connecting: PendingConnect | undefined
  /** 每个 Client 上正在进行的请求数（`tools/list` 与 `tools/call`）；作废的旧 Client 靠它判断何时可关 */
  private readonly inflight = new Map<Client, number>()
  /** 已作废、等在途归零再关的旧 Client。`close()` 收摊时一并关掉 */
  private readonly retired = new Set<Client>()
  /**
   * 正在关的传输。关 stdio 要先等子进程自己退、2 秒后才发 SIGTERM，而握手失败时 SDK 关了传输却不等它；
   * 不记着，`close()` 就会先返回，宿主随后退出，子进程便没人收
   */
  private readonly closing = new Set<Promise<void>>()
  /** 上次协商出新版协议。只决定下次建连先试哪条路，不代表服务器此刻的版本 */
  private modern = false
  private readonly connectTimeoutMs: number

  constructor(
    readonly transport: McpTransport,
    private readonly options: McpConnectionOptions,
  ) {
    this.connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS
  }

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

  /**
   * 开一次握手并登记为进行中；结束（成功、失败、被取消）后自己从缓存里摘掉。
   * 被取消的一律以取消原因失败：SDK 会把原因裹成"请求超时"或"传输已关"，还在等的人（`close()` 取消时才有）看不懂
   */
  private startConnect(): PendingConnect {
    const controller = new AbortController()
    const { signal } = controller
    const promise = (async () => {
      const client = await this.handshake(signal).catch((err: unknown) => {
        throw signal.aborted ? signal.reason : err
      })
      // 握手在取消的同一刻完成：缓存已摘掉，这条连接没人认领，关掉
      if (signal.aborted) {
        closeQuietly(client)
        throw signal.reason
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

  /**
   * 建一个连好的 Client：先旧握手，被明确拒绝再协商；上次协商出新版的直接协商（见文件头）。
   * 直接协商失败时清掉 `modern` 照常抛，下一次从旧握手开始——本次不多试
   */
  private async handshake(signal: AbortSignal): Promise<Client> {
    let rejected: unknown
    if (!this.modern) {
      try {
        return await this.connectLegacy(signal)
      } catch (err) {
        if (signal.aborted || !isRejectedHandshake(err)) throw this.connectError(messageOf(err), err)
        rejected = err
      }
    }
    try {
      const client = await this.connectNegotiated(signal)
      this.modern = client.getProtocolEra() === "modern"
      return client
    } catch (err) {
      this.modern = false
      // 两次都失败：第一次的错误在前，旧服务填错地址时报错开头与没有协商时一致
      const first = rejected === undefined ? "" : `${messageOf(rejected)}; retried with version negotiation: `
      throw this.connectError(`${first}${messageOf(err)}`, err)
    }
  }

  /** 2025 版 `initialize` 握手（SDK 缺省，2.6.0 仍是） */
  private connectLegacy(signal: AbortSignal): Promise<Client> {
    return this.connect(new Client(this.options.clientInfo), signal)
  }

  /**
   * 用 SDK 的 `auto` 协商。超时按请求算：探测一次，stdio 上探测超时后 SDK 还会再试一次旧握手，各用一份。
   * 不写死版本号：SDK 升级支持更新的版本时自动跟上
   */
  private connectNegotiated(signal: AbortSignal): Promise<Client> {
    return this.connect(new Client(this.options.clientInfo, { versionNegotiation: { mode: "auto" } }), signal)
  }

  /**
   * 两种握手共用。中止时由我们关掉这次的传输：SDK 的协商探测、旧握手末尾的 `notifications/initialized` 都不看 signal，
   * 不关就要等满超时，后者连超时都没有
   */
  private async connect(client: Client, signal: AbortSignal): Promise<Client> {
    const transport = this.trackClosing(this.transport.create() as Transport)
    const onAbort = () => closeQuietly(transport)
    signal.addEventListener("abort", onAbort, { once: true })
    try {
      await client.connect(transport, { signal, timeout: this.connectTimeoutMs })
      return client
    } finally {
      signal.removeEventListener("abort", onAbort)
    }
  }

  /** 不论谁来关（我们、SDK 握手失败或超时后自己关、作废的旧 Client），都记进 `closing` 直到关完 */
  private trackClosing(transport: Transport): Transport {
    const close = transport.close.bind(transport)
    transport.close = () => {
      const closed = close()
      const settled = closed
        .catch(() => {})
        .then(() => {
          this.closing.delete(settled)
        })
      this.closing.add(settled)
      return closed
    }
    return transport
  }

  private connectError(detail: string, cause: unknown): McpToolsError {
    return new McpToolsError(
      `Failed to connect to MCP server (${this.transport.label}): ${detail}`,
      this.transport.label,
      { cause },
    )
  }

  /** 取消一次握手（没人等了，或连接被关）：先从缓存摘掉，紧接着到来的调用方开新握手，而不是撞上这次注定失败的 */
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
   * 在 `client` 上发一个请求并计入在途数；撞连接失效（`isConnectionStale`）时把该连接作废。
   * 在途数在 finally 里减：作废发生在 catch 里，此刻本请求仍算在途，所以旧 Client 至少要等本请求收尾才关
   */
  private async track<T>(client: Client, send: () => Promise<T>): Promise<T> {
    this.inflight.set(client, (this.inflight.get(client) ?? 0) + 1)
    try {
      return await send()
    } catch (err) {
      if (isConnectionStale(err)) this.discard(client)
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
   * 把这条连接作废（会话已失效，或服务器不再收这个协议版本）：清掉引用让下一次 `ensure()` 重建；旧 Client 上还有在途请求就等归零再关（见文件头）。
   * 只在引用仍指向它时清：并发的几次调用同时撞上失效，后到的不能把先到者刚重建的新连接清掉
   */
  private discard(client: Client): void {
    if (this.client === client) this.client = undefined
    if ((this.inflight.get(client) ?? 0) > 0) this.retired.add(client)
    else closeQuietly(client)
  }

  /**
   * `tools/list`（SDK 会自动翻完全部分页）。绕过 SDK 的列表缓存：每次 run 起步要的就是服务器此刻的表。
   * 撞连接失效（`isConnectionStale`）时在同一次调用里重新握手、再 list 一次——只读请求，重放无副作用；再失败就照常抛
   */
  async listTools(signal?: AbortSignal): Promise<McpToolInfo[]> {
    let result: { tools: unknown[] }
    try {
      try {
        result = await this.listOnce(signal)
      } catch (err) {
        if (!isConnectionStale(err)) throw err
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
   * 撞连接失效（`isConnectionStale`）只把连接作废、照常抛，不在这里重建后重发：写操作重放的判断交给模型，下一次调用自然重建。
   *
   * `inputSchema` 是本 run 列表时拿到的声明：新版协议允许声明把某些参数同时放进 `Mcp-Param-*` 请求头，SDK 要看到声明才会放
   * （我们绕过它的列表缓存，`route` 的调用连接更是从不列表）。**不要把 outputSchema 也传给 SDK**：它会据此校验结果，不合格就抛错，
   * 而工具已经执行，模型会以为失败而重做
   */
  async callTool(
    name: string,
    args: unknown,
    opts: { signal?: AbortSignal; timeoutMs: number; inputSchema?: McpToolInfo["inputSchema"] },
  ): Promise<McpCallResult> {
    const client = await this.ensure()
    try {
      const result = await this.track(client, () =>
        client.callTool(
          { name, arguments: (args ?? {}) as Record<string, unknown> },
          {
            timeout: opts.timeoutMs,
            // 新版服务器可以要求"稍后重试"，SDK 自动续上（最多 10 轮），单次超时按每轮算；总预算压住累计时长。
            // SDK 只在两轮之间检查它，最后一轮仍有完整的 timeout，所以最坏约 2 倍
            maxTotalTimeout: opts.timeoutMs,
            ...(opts.inputSchema
              ? { toolDefinition: { name, inputSchema: opts.inputSchema as ObjectSchema } }
              : {}),
            ...(opts.signal ? { signal: opts.signal } : {}),
          },
        ),
      )
      return result as McpCallResult
    } catch (err) {
      // 这条错误会原样成为模型看到的 tool_result：服务器要求补充信息的换成模型看得懂的话，没跟随的重定向先去掉目标路径，其余错误照抛
      const unmet = inputRequiredText(err)
      if (unmet !== undefined) throw new McpToolsError(unmet, this.transport.label, { cause: err })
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
   * 正在建连时调用：取消这次握手，不等服务器回应（起不来的服务可能要等满几份握手超时）；还在等它的调用方拿到失败。
   * 取消后仍等它收尾：被取消的握手不会把 Client 挂回 `this.client`，连接不漏（2026-09-10 审查修的同一个问题）。
   * 返回时，已经在关的传输都关完了（stdio 子进程不肯自己退时约 2～4 秒），宿主可以放心退出进程。
   * 先取走 `this.client` 再等：等待期间到来的调用方会开新握手，那条新连接不归这次 close 管
   */
  async close(): Promise<void> {
    const pending = this.connecting
    const client = this.client
    this.client = undefined
    for (const old of this.retired) closeQuietly(old)
    this.retired.clear()
    if (pending) {
      const { label } = this.transport
      const message = `Failed to connect to MCP server (${label}): it was closed while connecting`
      this.cancelConnect(pending, new McpToolsError(message, label))
      await pending.promise.catch(() => {})
    }
    if (client) await client.close()
    await Promise.all(this.closing)
  }
}

/** SDK 的 `toolDefinition` 要求 inputSchema 带字面 `type: "object"`；我们手上是服务器原样声明的纯数据 */
type ObjectSchema = { type: "object"; [key: string]: unknown }

/** 这些状态与协议版本无关（鉴权、代理、超时、限流），换一种握手也过不去 */
const NOT_A_REJECTION = new Set([401, 403, 407, 408, 429])

/**
 * 服务器**回了话、明确拒绝**旧握手，才值得换新版协商再试。断网、超时、5xx、鉴权失败都不算。
 * JSON-RPC 错误不挑错误码：规范没规定只收新版的服务用哪个码拒绝 `initialize`
 */
function isRejectedHandshake(err: unknown): boolean {
  if (ProtocolError.isInstance(err)) return true
  if (!SdkHttpError.isInstance(err)) return false
  return err.status >= 400 && err.status < 500 && !NOT_A_REJECTION.has(err.status)
}

/**
 * 这条连接不能再用、该重建了。两种情况：
 * - HTTP 404：有状态服务器对带 `mcp-session-id` 的请求说会话不存在（spec：客户端须开新会话）。不看正文——回什么 JSON-RPC
 *   错误码各家不一，状态码是 spec 定的判据。新版协议里 404 的含义是"没有这个方法"，不是会话失效；刻意不区分，
 *   那时作废一次无害（没有会话可丢，`tools/list` 只读）
 * - 服务器说不支持这个协议版本：连接期间服务端升级成只收新版
 */
function isConnectionStale(err: unknown): boolean {
  if (SdkHttpError.isInstance(err) && err.status === 404) return true
  return isUnsupportedVersion(err)
}

/** `-32022` 有两种形状：SDK 解析成 ProtocolError 的，和旧版连接上原样留在 HTTP 400 正文里的 */
function isUnsupportedVersion(err: unknown): boolean {
  if (ProtocolError.isInstance(err)) return err.code === ProtocolErrorCode.UnsupportedProtocolVersion
  if (!SdkHttpError.isInstance(err) || typeof err.data.text !== "string") return false
  try {
    const body = JSON.parse(err.data.text) as { error?: { code?: unknown } } | null
    return body?.error?.code === ProtocolErrorCode.UnsupportedProtocolVersion
  } catch {
    return false
  }
}

/**
 * 服务器要求补充信息才肯完成调用、而我们给不了时，给模型看的话；不是这类错误返回 undefined。
 * 三种来源：服务器检查客户端能力后拒绝（-32021）；不检查、直接回 input_required 而 SDK 没有处理器；反复要求重试满 10 轮
 */
function inputRequiredText(err: unknown): string | undefined {
  if (SdkError.isInstance(err) && err.code === SdkErrorCode.InputRequiredRoundsExceeded)
    return "The MCP server kept asking to continue this call and did not finish after 10 rounds. The call did not complete; some of its work may already have been done."
  let needs: unknown[]
  if (ProtocolError.isInstance(err) && err.code === ProtocolErrorCode.MissingRequiredClientCapability)
    needs = Object.keys(
      (err.data as { requiredCapabilities?: object } | undefined)?.requiredCapabilities ?? {},
    )
  else if (SdkError.isInstance(err) && err.code === SdkErrorCode.CapabilityNotSupported)
    needs = [(err.data as { method?: unknown } | undefined)?.method]
  else return undefined
  // 值来自服务器，会进模型看到的文字：只放长得像标识符的
  const what = needs.filter((n) => typeof n === "string" && /^[A-Za-z0-9/_-]{1,64}$/.test(n)).join(", ")
  return `The MCP server needs additional input ${what ? `(${what}) ` : ""}before it can finish this call, and this client cannot provide it. The call did not complete. Calling it again the same way will hit the same request; pass the missing information in the arguments if the tool accepts it, or ask the user.`
}

/** 关掉不再要的 Client 或传输：关不掉也无所谓，没有人再用它 */
function closeQuietly(target: Client | Transport): void {
  target.close().catch(() => {})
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
