/**
 * 在真实的 workerd（经 miniflare）里跑 handler：证明 @reinsjs/server + @reinsjs/core 只用了 Workers 也有的 Web API。
 * 步骤：esbuild 把 workers.fixture.ts 连同 core 源码打成单文件 → miniflare 起 isolate → dispatchFetch。
 */
import { fileURLToPath } from "node:url"
import { build } from "esbuild"
import { Miniflare } from "miniflare"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { SESSION_HEADER } from "./handler.js"
import { parseFrames, typesOf } from "./test-utils.js"

const here = (p: string) => fileURLToPath(new URL(p, import.meta.url))

describe("Cloudflare Workers（miniflare / workerd）", () => {
  let mf: Miniflare

  beforeAll(async () => {
    const bundled = await build({
      entryPoints: [here("./workers.fixture.ts")],
      bundle: true,
      write: false,
      format: "esm",
      platform: "browser",
      target: "es2022",
      conditions: ["workerd", "worker", "browser"],
      // 工作区包直接指到源码，不依赖先 build
      alias: { "@reinsjs/core": here("../../core/src") },
      logLevel: "silent",
    })
    const script = bundled.outputFiles[0]?.text
    if (!script) throw new Error("esbuild 没有产出")
    // 打包结果里不该有任何 node: 内置模块（core 与 server 的硬约束）
    expect(script).not.toMatch(/from\s*["']node:/)
    expect(script).not.toMatch(/require\(["']node:/)

    mf = new Miniflare({ modules: true, script, compatibilityDate: "2026-07-30" })
    await mf.ready
  }, 60_000)

  afterAll(async () => {
    await mf?.dispose()
  })

  it("POST 起 run 并流式推到 done；GET 带 lastSeq 从日志补发；waitUntil 被挂上", async () => {
    const res = await mf.dispatchFetch("http://worker/agent", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ input: "2+3 等于几" }),
    })
    expect(res.status).toBe(200)
    expect(res.headers.get("content-type")).toContain("text/event-stream")
    expect(res.headers.get(SESSION_HEADER)).toBe("w1")

    const frames = parseFrames(await res.text())
    expect(frames[0]).toEqual({ event: "start", data: { sessionId: "w1", fromSeq: 1, live: true } })
    // 起步先落一条模型不可见的工具表快照，其余事件整体后移一位
    expect(typesOf(frames)).toEqual([
      "tools_bound",
      "user_message",
      "tool_call",
      "tool_result",
      "budget_usage",
      "model_text",
      "budget_usage",
      "run_ended",
    ])
    expect(frames.at(-1)).toEqual({ event: "result", data: { status: "done", sessionId: "w1", lastSeq: 8 } })

    const replay = await mf.dispatchFetch("http://worker/agent?sessionId=w1", {
      headers: { "last-event-id": "3" },
    })
    const replayed = parseFrames(await replay.text())
    expect(replayed.map((f) => f.id).filter(Boolean)).toEqual(["4", "5", "6", "7", "8"])
    expect(replayed.at(-1)).toEqual({ event: "end", data: { sessionId: "w1", lastSeq: 8 } })

    const stats = await (await mf.dispatchFetch("http://worker/stats")).json()
    expect(stats).toEqual({ waitUntilCalls: 1 })
  }, 30_000)

  it("请求体上限（H7）：带 Content-Length 与分块流式（无 Content-Length）两种都回 413，不起 run", async () => {
    const big = JSON.stringify({ input: "x".repeat(2048) })
    const declared = await mf.dispatchFetch("http://worker/small", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: big,
    })
    expect(declared.status).toBe(413)
    expect(await declared.json()).toMatchObject({ error: "payload_too_large" })

    // 分块送：workerd 收到的请求没有 Content-Length，只能边读边数
    const bytes = new TextEncoder().encode(big)
    const chunked = await mf.dispatchFetch("http://worker/small", {
      method: "POST",
      headers: { "content-type": "application/json" },
      // miniflare 的类型来自它自带的 undici，与全局 ReadableStream 名义上不同、运行时同一个东西
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          for (let i = 0; i < bytes.length; i += 256) controller.enqueue(bytes.slice(i, i + 256))
          controller.close()
        },
      }) as unknown as NonNullable<NonNullable<Parameters<Miniflare["dispatchFetch"]>[1]>["body"]>,
      duplex: "half",
    })
    expect(chunked.status).toBe(413)
    expect(await chunked.json()).toMatchObject({ error: "payload_too_large" })

    // 上限以内照常起 run
    const ok = await mf.dispatchFetch("http://worker/small", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ input: "2+3 等于几" }),
    })
    expect(ok.status).toBe(200)
    await ok.text()
  }, 30_000)
})
