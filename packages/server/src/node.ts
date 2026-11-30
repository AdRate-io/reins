/**
 * @reinsjs/server/node —— 把 Web 标准 handler 挂到 node:http 上的几十行适配。
 *
 * 只在这个子路径出现 `node:*`；主入口保持纯 Web 标准。Hono / TanStack Start / Fastify 等框架
 * 自带同类适配，用它们的即可；这里是给"只想 node server.ts 跑起来"的人。
 * 客户端断开时取消响应流（handler 据此决定 run 是继续还是中止）。断开监听在调 handler 之前就挂上：
 * `close` 只发一次，handler 内部鉴权 / 读日志 / 抢租约的 await 期间断开的话，事后再挂就永远收不到，
 * `onDisconnect: "abort"` 失效、run 跑完照花钱，心跳也一直挂在死连接上。
 *
 * handler 按设计会把部分错误抛给宿主（租约存储不可用、预校验读日志失败、principal 抛非 Response 的错），
 * 本适配器就是库自带的宿主，必须接住：node:http 不处理 listener 返回的 promise，漏接即未处理的 rejection，
 * Node 缺省直接退出进程，所有会话上在跑的 run 与 SSE 一起断。
 */
import type { IncomingMessage, ServerResponse } from "node:http"
import type { AgentHandler, HandlerContext } from "./types.js"

export type NodeListener = (req: IncomingMessage, res: ServerResponse) => Promise<void>

export function nodeListener(handler: AgentHandler, ctx?: HandlerContext): NodeListener {
  return async (req, res) => {
    // 连接关闭（客户端断开，或响应正常写完）就 abort；正常写完后再取消已读完的流是空操作
    const gone = new AbortController()
    res.once("close", () => gone.abort())
    let request: Request
    try {
      request = await toRequest(req)
    } catch (err) {
      // 上传 body 途中客户端断开（aborted / ECONNRESET）是客户端的正常行为，不当服务端故障报；连接已关，没有可写的响应
      if (gone.signal.aborted || req.destroyed) return
      fail(res, err)
      return
    }
    try {
      let response: Response
      try {
        response = await handler(request, ctx)
      } catch (err) {
        // 抛出的 Response 是 principal / authorizeSession 的拒绝，原样写回；其余是宿主侧故障
        if (!(err instanceof Response)) throw err
        response = err
      }
      await writeResponse(response, res, gone.signal)
    } catch (err) {
      fail(res, err)
    }
  }
}

/**
 * node:http 请求 → Web 标准 Request。body 以流交出、不在这里读完：handler 的请求体上限（`maxBodyBytes`）靠
 * "Content-Length 超限一个字节不读、边读边数超限即取消"兜内存，适配器先把整个 body 读进内存就等于没有上限
 * （全量开放前加固 H7 独立审查）。
 */
async function toRequest(req: IncomingMessage): Promise<Request> {
  const headers = new Headers()
  for (const [k, v] of Object.entries(req.headers)) {
    if (typeof v === "string") headers.set(k, v)
    else if (Array.isArray(v)) for (const item of v) headers.append(k, item)
  }
  const method = req.method ?? "GET"
  return new Request(`http://${req.headers.host ?? "localhost"}${req.url ?? "/"}`, {
    method,
    headers,
    // duplex: "half" 是 Node 的 fetch 收流式 body 的必填项（DOM 类型里还没有这个字段）
    ...(method === "GET" || method === "HEAD" ? {} : { body: bodyStream(req), duplex: "half" }),
  } as RequestInit)
}

/**
 * IncomingMessage → ReadableStream，带背压（队列满就 pause，pull 时 resume）。
 * 取消（handler 读过上限）时不 destroy 请求：那会连带销毁 socket，413 就写不回去了。只摘掉监听、让余下字节流走丢弃——
 * 内存不再增长，响应写完后 node:http 自己会把没读完的请求 dump 掉。上传途中客户端断开走 error，handler 按读流失败回 400
 */
function bodyStream(req: IncomingMessage): ReadableStream<Uint8Array> {
  let cancelled = false
  return new ReadableStream<Uint8Array>({
    start(controller) {
      req.on("data", (chunk: Buffer) => {
        if (cancelled) return
        controller.enqueue(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength))
        if ((controller.desiredSize ?? 0) <= 0) req.pause()
      })
      req.once("end", () => {
        if (!cancelled) controller.close()
      })
      req.once("error", (err) => {
        if (!cancelled) controller.error(err)
      })
      // 'aborted' 之后不一定有 'error'（旧版 Node），收不到 end 的流会让 handler 一直等
      req.once("aborted", () => {
        if (!cancelled) controller.error(new Error("request aborted"))
      })
    },
    pull() {
      req.resume()
    },
    cancel() {
      cancelled = true
      req.removeAllListeners("data")
      req.resume()
    },
  })
}

/** 把 Response 写进 ServerResponse；客户端断开（含 handler 返回之前就断开）时取消响应流 */
async function writeResponse(response: Response, res: ServerResponse, gone: AbortSignal): Promise<void> {
  if (gone.aborted) {
    await response.body?.cancel().catch(() => {})
    return
  }
  res.writeHead(response.status, Object.fromEntries(response.headers))
  const reader = response.body?.getReader()
  if (!reader) {
    res.end()
    return
  }
  gone.addEventListener("abort", () => void reader.cancel().catch(() => {}), { once: true })
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    res.write(value)
  }
  res.end()
}

/**
 * 兜底：响应头还没发就回 500（细节不外泄，完整错误进 console.error；要接自己的日志就在 handler 外再包一层）；
 * 已经开始写流（SSE 中途读失败）就只能销毁连接，让客户端按断线重连补发。
 */
function fail(res: ServerResponse, err: unknown): void {
  console.error("[reins] nodeListener: request failed", err)
  if (res.headersSent) {
    res.destroy()
    return
  }
  if (res.destroyed) return
  res.writeHead(500, { "content-type": "application/json" })
  res.end(JSON.stringify({ error: "internal_error", message: "the server failed to handle the request" }))
}
