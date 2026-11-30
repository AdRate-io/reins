/**
 * POST 请求体字节上限（全量开放前加固 H7，`HandlerOptions.maxBodyBytes`）。
 * 单实例部署时一个超大 POST 能撑爆整个进程；超限回 413 `payload_too_large`，不读完、不解析。
 * Workers 形态（body 是 ReadableStream、分块送无 Content-Length）另见 workers.test.ts。
 */
import { InMemoryEventLog } from "@reinsjs/core"
import { ScriptedLowering, say } from "@reinsjs/core/testing"
import { describe, expect, it } from "vitest"
import { createAgentHandler, DEFAULT_MAX_BODY_BYTES } from "./handler.js"
import type { HandlerOptions } from "./types.js"

const URL_ = "http://test/agent"

function handlerWith(options: HandlerOptions) {
  return createAgentHandler(
    {
      log: new InMemoryEventLog(),
      lowering: new ScriptedLowering(() => ({ drafts: [say("ok")] })),
      model: { provider: "scripted", id: "scripted" },
    },
    { heartbeatMs: 0, ...options },
  )
}

/** 一个合法请求体，UTF-8 恰好 `bytes` 字节（用 input 的填充凑数） */
function bodyOfBytes(bytes: number): string {
  const shell = JSON.stringify({ input: "" })
  const body = JSON.stringify({ input: "x".repeat(bytes - shell.length) })
  expect(new TextEncoder().encode(body).byteLength).toBe(bytes)
  return body
}

/** 分块送出的流式 body（没有 Content-Length）；记下被拉了几块、有没有被取消 */
function streamed(text: string, chunk = 64) {
  const bytes = new TextEncoder().encode(text)
  const stats = { pulled: 0, cancelled: false }
  let offset = 0
  // highWaterMark 0：没人读就不预拉，"拉了几块"才等于"handler 读了几块"
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (offset >= bytes.length) {
          controller.close()
          return
        }
        stats.pulled++
        controller.enqueue(bytes.slice(offset, offset + chunk))
        offset += chunk
      },
      cancel() {
        stats.cancelled = true
      },
    },
    { highWaterMark: 0 },
  )
  return { body, stats }
}

/** handler 不 await 取消（挂住的来源不该拖住 413），取消经 Request 包的那层流传到来源要再过几个微任务 */
const tick = () => new Promise((r) => setTimeout(r, 0))

function post(body: BodyInit, headers: Record<string, string> = {}): Request {
  return new Request(URL_, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body,
    duplex: "half",
  } as RequestInit)
}

async function expect413(res: Response): Promise<void> {
  expect(res.status).toBe(413)
  expect(res.headers.get("content-type")).toContain("application/json")
  expect(await res.json()).toEqual({
    error: "payload_too_large",
    message: expect.stringContaining("exceeds the limit"),
  })
}

describe("maxBodyBytes", () => {
  it("缺省 16 MiB", () => {
    expect(DEFAULT_MAX_BODY_BYTES).toBe(16 * 1024 * 1024)
  })

  it("带 Content-Length 且超限：直接 413，一个字节都不读", async () => {
    const handler = handlerWith({ maxBodyBytes: 100 })
    const { body, stats } = streamed(bodyOfBytes(200))
    const req = post(body, { "content-length": "200" })
    await expect413(await handler(req))
    expect(stats.pulled).toBe(0)
    expect(req.bodyUsed).toBe(false)
  })

  it("恰好等于上限：放行（带 / 不带 Content-Length 都是）", async () => {
    const handler = handlerWith({ maxBodyBytes: 100 })
    const text = bodyOfBytes(100)
    const withLength = await handler(post(text, { "content-length": "100" }))
    expect(withLength.status).toBe(200)
    await withLength.text()
    const withoutLength = await handler(post(streamed(text).body))
    expect(withoutLength.status).toBe(200)
    await withoutLength.text()
  })

  it("不带 Content-Length、超一个字节：边读边数，数过上限即 413 并取消读取，不读完", async () => {
    const handler = handlerWith({ maxBodyBytes: 100 })
    const { body, stats } = streamed(bodyOfBytes(101), 10)
    await expect413(await handler(post(body)))
    await tick()
    expect(stats.cancelled).toBe(true)

    // 大得多的流：拉到超限那一块就停，后面的块不再拉
    const huge = streamed(bodyOfBytes(10_000), 10)
    await expect413(await handler(post(huge.body)))
    await tick()
    expect(huge.stats.pulled).toBeLessThan(20)
    expect(huge.stats.cancelled).toBe(true)
  })

  it("Content-Length 撒谎（声明小、实际大）：以真正读到的字节为准，照样 413", async () => {
    const handler = handlerWith({ maxBodyBytes: 100 })
    const { body, stats } = streamed(bodyOfBytes(500), 10)
    await expect413(await handler(post(body, { "content-length": "50" })))
    await tick()
    expect(stats.cancelled).toBe(true)
  })

  it("按字节而不是字符数：中文字符数没超、UTF-8 字节数超了也拒", async () => {
    const handler = handlerWith({ maxBodyBytes: 100 })
    const text = JSON.stringify({ input: "好".repeat(40) })
    expect(text.length).toBeLessThan(100)
    await expect413(await handler(post(streamed(text).body)))
  })

  it("上限以内不是合法 JSON：仍是原来的 400", async () => {
    const handler = handlerWith({ maxBodyBytes: 100 })
    const res = await handler(post("{not json"))
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ error: "bad_request", message: "request body is not valid JSON" })
    const empty = await handler(new Request(URL_, { method: "POST" }))
    expect(empty.status).toBe(400)
  })

  it("Infinity：不设限", async () => {
    const handler = handlerWith({ maxBodyBytes: Number.POSITIVE_INFINITY })
    const res = await handler(post(streamed(bodyOfBytes(200_000), 4096).body))
    expect(res.status).toBe(200)
    await res.text()
  })

  it("缺省上限对超过 16 MiB 的 Content-Length 回 413", async () => {
    const handler = handlerWith({})
    const { body, stats } = streamed("{}")
    await expect413(await handler(post(body, { "content-length": String(DEFAULT_MAX_BODY_BYTES + 1) })))
    expect(stats.pulled).toBe(0)
  })

  it("构造期校验：正整数或 Infinity", () => {
    for (const bad of [0, -1, 1.5, Number.NaN, Number.NEGATIVE_INFINITY, "1024", null]) {
      expect(() => handlerWith({ maxBodyBytes: bad as number }), String(bad)).toThrow(
        /^maxBodyBytes must be a positive integer or Infinity, got /,
      )
    }
    expect(() => handlerWith({ maxBodyBytes: 1 })).not.toThrow()
    expect(() => handlerWith({ maxBodyBytes: Number.POSITIVE_INFINITY })).not.toThrow()
  })
})
