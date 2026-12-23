/**
 * 媒体拒收的识别（2026-12-23）。错误文案取自 spikes/media-rejection/results-2026-12-23.json（格号写在用例里），
 * 含三家"带一张正常图、因别的原因被拒"的反例；再加三条协议的抛错 / 流内错误帧，以及占位在请求体里的长相。
 */
import {
  createCoreEvent,
  createCoreRegistry,
  type Event,
  InMemoryEventLog,
  type LoweringOutcome,
  omitMedia,
  omittedMediaOf,
  type RunResult,
  runLoop,
} from "@reinsjs/core"
import { describe, expect, it } from "vitest"
import { HttpError } from "./http.js"
import { FetchLowering } from "./lowering.js"
import type { FetchApi, FetchModel } from "./models.js"
import { mediaRejectionOf } from "./rejection.js"

const openaiStyle = (message: string, type = "invalid_request_error") =>
  JSON.stringify({ error: { message, type, param: null, code: type } })
const claudeStyle = (message: string, type = "invalid_request_error") =>
  JSON.stringify({ type: "error", error: { type, message }, request_id: "req_<redacted>" })

const D1 = openaiStyle(
  ".messages[0].content[0]: The image is too large to process: its width and height must each be at most 4096 pixels. (request_id: <uuid>)",
)
const A1 = claudeStyle(
  "messages.0.content.0.image.source.base64.data: At least one of the image dimensions exceed max allowed size for many-image requests: 3000 pixels",
)

const MEDIA_LIMIT: [string, string][] = [
  ["D1", D1],
  [
    "D2",
    openaiStyle(".messages[0]: Too many images: max 600 images per request, got 601 (request_id: <uuid>)"),
  ],
  [
    "D4",
    openaiStyle(
      ".messages[0].content[0]: The image is too large to process: its width and height must each be at most 8192 pixels. (request_id: <uuid>)",
    ),
  ],
  ["A1", A1],
  ["A2", claudeStyle("too many images and documents: 601 + 0 > 600")],
  [
    "A3",
    claudeStyle(
      "messages.0.content.0.image.source.base64.data: At least one of the image dimensions exceed max allowed size: 8000 pixels",
    ),
  ],
  [
    "A4",
    claudeStyle(
      "messages.0.content.0.image.source.base64: image exceeds 10 MB maximum: 11564112 bytes > 10485760 bytes",
    ),
  ],
  [
    "O1",
    openaiStyle(
      "Request containted 1501 images, max 1500 images allowed per request.",
      "max_images_per_request",
    ),
  ],
]

describe("mediaRejectionOf：真实错误体", () => {
  it.each(MEDIA_LIMIT)("%s → media_limit；包成 200 / 502 也认得出", (_cell, body) => {
    for (const status of [400, 200, 502]) expect(mediaRejectionOf(status, body)).toBe("media_limit")
    // 中转站把上游错误体整段塞进自己的 message
    expect(mediaRejectionOf(500, JSON.stringify({ error: { message: body } }))).toBe("media_limit")
  })

  it("413（A5 网关自己的）与 request_too_large 类型（含转义后的）→ request_too_large", () => {
    const a5 =
      '{"success":false,"error":[{"code":7003,"message":"The request body is too large"}],"httpCode":413}'
    expect(mediaRejectionOf(413, a5)).toBe("request_too_large")
    const typed = claudeStyle("Request exceeds the maximum size", "request_too_large")
    expect(mediaRejectionOf(500, typed)).toBe("request_too_large")
    expect(mediaRejectionOf(502, JSON.stringify({ error: { message: typed } }))).toBe("request_too_large")
    expect(mediaRejectionOf(undefined, "request_too_large: too big")).toBe("request_too_large")
  })

  it("与图片限制无关的 400（DN1 / AN1）、只在路径里提到 image 的、限流：不认", () => {
    for (const body of [
      openaiStyle(
        "Invalid 'tools[0].function.name': string does not match pattern. Expected a string that matches the pattern '^[a-zA-Z0-9_-]+$'. (request_id: <uuid>)",
      ),
      claudeStyle("tools.0.custom.name: String should match pattern '^[a-zA-Z0-9_-]{1,128}$'"),
      claudeStyle("messages.3.content.1.image.source.base64: invalid base64 data"),
      claudeStyle("Could not process image"),
      openaiStyle("maximum context length is 128000 tokens", "context_length_exceeded"),
    ])
      expect(mediaRejectionOf(400, body), body).toBeUndefined()
    expect(mediaRejectionOf(429, "too many requests")).toBeUndefined()
  })
})

// ---- 三条协议 ----

const APIS: FetchApi[] = ["openai-chat", "anthropic-messages", "openai-responses"]
const modelOf = (api: FetchApi): FetchModel => ({
  provider: "acme",
  id: api,
  api,
  baseUrl: "https://acme.invalid/v1",
  contextWindow: 100_000,
  maxOutputTokens: 1000,
  reasoning: false,
  images: true,
})
const sse = (...frames: unknown[]) =>
  new Response(frames.map((f) => `data: ${JSON.stringify(f)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" },
  })
const loweringOf = (api: FetchApi, respond: () => Response, bodies: string[] = []) =>
  new FetchLowering({
    apiKey: () => "k",
    models: [modelOf(api)],
    messageTimes: false,
    fetch: (async (_url: unknown, init?: RequestInit) => {
      bodies.push(String(init?.body))
      return respond()
    }) as typeof globalThis.fetch,
  })

const LIMIT = "Too many images: max 600 images per request, got 601"
/** 各协议的流内错误帧 */
const ERROR_FRAME: Record<string, (code: string, message: string) => unknown> = {
  "openai-chat": (code, message) => ({ error: { code, message } }),
  "anthropic-messages": (type, message) => ({ type: "error", error: { type, message } }),
  "openai-responses": (code, message) => ({ type: "error", code, message }),
}
const OK_FRAMES: Record<string, unknown[]> = {
  "openai-chat": [{ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] }],
  "anthropic-messages": [
    { type: "message_start", message: { usage: { input_tokens: 1 } } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "ok" } },
    { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
    { type: "message_stop" },
  ],
  "openai-responses": [
    {
      type: "response.completed",
      response: {
        status: "completed",
        output: [{ type: "message", content: [{ type: "output_text", text: "ok" }] }],
      },
    },
  ],
}

async function outcomeOf(api: FetchApi, respond: () => Response): Promise<LoweringOutcome> {
  const lowering = loweringOf(api, respond)
  const gen = lowering.stream(lowering.toRequest({ events: [], model: { provider: "acme", id: api } }))
  while (true) {
    const step = await gen.next()
    if (step.done) return step.value
  }
}

describe.each(APIS)("%s", (api) => {
  it("流内错误帧：outcome.rejected；无关的错误帧不带这个字段", async () => {
    const frame = ERROR_FRAME[api] as (code: string, message: string) => unknown
    const limited = await outcomeOf(api, () => sse(frame("invalid_request_error", LIMIT)))
    expect(limited).toMatchObject({ stopReason: "error", rejected: "media_limit" })
    const large = await outcomeOf(api, () => sse(frame("request_too_large", "too big")))
    expect(large.rejected).toBe("request_too_large")
    const other = await outcomeOf(api, () => sse(frame("invalid_request_error", "bad tool schema")))
    expect("rejected" in other).toBe(false)
  })

  it("HTTP 错误（400、200 + JSON、502 包着原文）：抛出的 HttpError 带 rejected", async () => {
    for (const status of [400, 200, 502]) {
      const err = await outcomeOf(
        api,
        () => new Response(D1, { status, headers: { "content-type": "application/json" } }),
      ).catch((e: unknown) => e)
      expect(err).toBeInstanceOf(HttpError)
      expect((err as HttpError).rejected, String(status)).toBe("media_limit")
    }
  })

  it("端到端：真 runLoop 上 11 张图被 502 包着的原文拒收 → 第二次请求体少一张图、多一句占位 → 作答", async () => {
    const bodies: string[] = []
    let n = 0
    const lowering = loweringOf(
      api,
      () => (n++ === 0 ? new Response(A1, { status: 502 }) : sse(...(OK_FRAMES[api] as unknown[]))),
      bodies,
    )
    const gen = runLoop({
      sessionId: "s",
      log: new InMemoryEventLog(),
      lowering,
      model: { provider: "acme", id: api },
      input: Array.from({ length: 11 }, (_, i) => ({
        type: "image" as const,
        mime: "image/png",
        data: `IMG${String(i).padStart(2, "0")}=`,
      })),
    })
    let result: RunResult | undefined
    while (!result) {
      const step = await gen.next()
      if (step.done) result = step.value
    }
    expect(result.status).toBe("done")
    expect(bodies.map((b) => b.match(/IMG\d\d=/g)?.length)).toEqual([11, 10])
    expect(bodies[1]).not.toContain("IMG00=")
    expect(bodies[1]).toContain("[image omitted: the provider rejected a request")
  })

  it("工具结果里的占位落在不可信框之外，框里仍是工具自己的话", () => {
    const registry = createCoreRegistry()
    const mk = (seq: number, type: string, actor: Event["actor"], payload: unknown): Event =>
      createCoreEvent(registry, {
        type: type as "core.tool_result",
        payload: payload as never,
        actor,
        sessionId: "s",
        seq,
        at: seq,
        id: `e${seq}`,
      })
    const events = [
      mk(1, "core.user_message", "user", { content: [{ type: "text", text: "截图" }] }),
      mk(2, "core.tool_call", "model", { toolCallId: "c1", name: "shot", args: {} }),
      mk(3, "core.tool_result", "tool", {
        toolCallId: "c1",
        name: "shot",
        isError: false,
        content: [
          { type: "text", text: "PAGE" },
          { type: "image", mime: "image/png", data: "AAAA" },
        ],
      }),
    ]
    const omitted = omittedMediaOf([
      mk(4, "core.media_omitted", "system", {
        reason: "media_limit",
        stage: "all",
        parts: [{ seq: 3, indexes: [1] }],
      }),
    ])
    const lowering = loweringOf(api, () => sse())
    const body = JSON.stringify(
      lowering.toRequest({ events: omitMedia(events, omitted), model: { provider: "acme", id: api } }).payload
        .body,
    )
    expect(body).toMatch(/PAGE\\n<\/untrusted-[0-9a-f]{8}>.*\[image omitted: .*seq 3\. It may itself exceed/)
    expect(body).not.toContain("AAAA")
  })
})
