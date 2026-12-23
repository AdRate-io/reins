/**
 * 媒体拒收的识别（2026-12-23）。错误文案取自 spikes/media-rejection/results-2026-12-23.json（格号写在用例里），
 * 含三家"带一张正常图、因别的原因被拒"的反例；再加三条协议的抛错 / 流内错误帧，以及占位在请求体里的长相。
 */

import { readFileSync } from "node:fs"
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
import { mediaRejectionOf, rejectedMediaIn } from "./rejection.js"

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
      claudeStyle("messages.3.content.1.tool_use.input.file: invalid base64 data"),
      openaiStyle("Invalid 'tools[0].function.arguments': invalid base64 data"),
      claudeStyle("messages.3.content.1.document.source.base64: invalid base64 data"),
      openaiStyle("maximum context length is 128000 tokens", "context_length_exceeded"),
    ])
      expect(mediaRejectionOf(400, body), body).toBeUndefined()
    expect(mediaRejectionOf(429, "too many requests")).toBeUndefined()
  })
})

// ---- 坏图：真实错误体（spikes/media-rejection/broken-2026-12-23.json） ----

const BROKEN = JSON.parse(
  readFileSync(new URL("../../../spikes/media-rejection/broken-2026-12-23.json", import.meta.url), "utf8"),
) as Record<string, { status: number; body: string }>
const rejectedCells = Object.entries(BROKEN).filter(([, c]) => c.status !== 200)

describe("坏图的识别与定位", () => {
  it("夹具里有四个端点的拒收", () => {
    expect(new Set(rejectedCells.map(([k]) => k.split("/")[0]))).toEqual(
      new Set(["claude", "dsAnt", "dsChat", "openai"]),
    )
  })

  it.each(rejectedCells)("%s → media_invalid；包成 502 也认得出", (_cell, { status, body }) => {
    expect(mediaRejectionOf(status, body)).toBe("media_invalid")
    expect(mediaRejectionOf(502, JSON.stringify({ error: { message: body } }))).toBe("media_invalid")
  })

  // 与探针同一形状：每个位置的数据都不同，取到的就是那个位置
  const chatImage = (data: string) => ({
    type: "image_url",
    image_url: { url: `data:image/png;base64,${data}` },
  })
  const antImage = (data: string) => ({
    type: "image",
    source: { type: "base64", media_type: "image/png", data },
  })
  const text = { type: "text", text: "t" }
  const user = (...content: unknown[]) => ({ role: "user", content })
  const reply = { role: "assistant", content: "ok" }
  const three = (img: (d: string) => unknown) => user(text, img("A"), img("BAD"), img("C"), img("BAD2"), text)
  const plain = (img: (d: string) => unknown) => ({ messages: [user(text, img("0")), reply, three(img)] })
  const inTool = {
    messages: [
      user(text, antImage("0")),
      reply,
      user({ type: "tool_result", content: [antImage("A"), antImage("BAD"), antImage("C")] }, text),
    ],
  }
  const system = { role: "system", content: "s" }
  const bodyOf = (cell: string): unknown => {
    const [endpoint, name] = cell.split("/")
    if (name === "textTool") return inTool
    if (endpoint !== "dsChat") return plain(antImage)
    if (name === "textSys") return { messages: [system, ...plain(chatImage).messages] }
    if (name === "textLift")
      return {
        messages: [
          system,
          user(text, chatImage("0")),
          { role: "assistant", content: "", tool_calls: [] },
          { role: "tool", content: "[3 images attached below]" },
          user(text, chatImage("A"), text, chatImage("BAD"), text, chatImage("C"), text),
        ],
      }
    return plain(chatImage)
  }

  it.each(rejectedCells.filter(([k]) => !k.startsWith("openai/")))("%s：指到坏的那张", (cell, { body }) => {
    const expected = cell === "claude/textTwice" ? ["BAD", "BAD2"] : ["BAD"]
    expect(
      rejectedMediaIn(cell.startsWith("dsChat/") ? "openai-chat" : "anthropic-messages", bodyOf(cell), body),
    ).toEqual(expected)
  })

  it("OpenAI 不报位置：undefined", () => {
    for (const [cell, { body }] of rejectedCells)
      if (cell.startsWith("openai/"))
        expect(rejectedMediaIn("openai-responses", plain(chatImage), body), cell).toBeUndefined()
  })

  it("同一张出现两次只给一份；空图给空串；mime 带逗号的 data URL 取得对", () => {
    const paths = (...p: string[]) => JSON.stringify({ error: { message: "x", details: { paths: p } } })
    const same = { messages: [user(antImage("S"), antImage("S"), antImage(""))] }
    expect(
      rejectedMediaIn("anthropic-messages", same, paths("messages.0.content.0", "messages.0.content.1")),
    ).toEqual(["S"])
    expect(
      rejectedMediaIn(
        "anthropic-messages",
        same,
        "messages.0.content.2.image.source.base64: image cannot be empty",
      ),
    ).toEqual([""])
    const video = { type: "image_url", image_url: { url: 'data:video/mp4;codecs="a,b";base64,V' } }
    expect(
      rejectedMediaIn("openai-chat", { messages: [user(video)] }, ".messages[0].content[0]: bad"),
    ).toEqual(["V"])
  })

  it("路径走不到媒体、没有路径、请求体形状不对：undefined，不猜", () => {
    const body = plain(antImage)
    for (const t of ["messages.9.content.0: x", "messages.0.content.0: x", "messages.1: x", "no path", ""])
      expect(rejectedMediaIn("anthropic-messages", body, t), t).toBeUndefined()
    expect(rejectedMediaIn("anthropic-messages", undefined, "messages.0.content.0: x")).toBeUndefined()
    expect(
      rejectedMediaIn("anthropic-messages", { messages: "x" }, "messages.0.content.0: x"),
    ).toBeUndefined()
  })
})

describe("路径只认本协议的写法", () => {
  it("Chat 线经中转站接 Claude：透传的点号路径按转换后的请求体编号，不拿来走我们的请求体", () => {
    const image = { type: "image_url", image_url: { url: "data:image/png;base64,GOOD" } }
    const body = { messages: [{ role: "user", content: [image] }] }
    const claude =
      '{"error":{"message":"Could not process image","details":{"paths":["messages.0.content.0"]}}}'
    expect(rejectedMediaIn("openai-chat", body, claude)).toBeUndefined()
    expect(rejectedMediaIn("openai-chat", body, "messages.0.content.0: bad")).toBeUndefined()
    expect(rejectedMediaIn("openai-chat", body, ".messages[0].content[0]: bad")).toEqual(["GOOD"])
    expect(rejectedMediaIn("anthropic-messages", body, ".messages[0].content[0]: bad")).toBeUndefined()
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

  it.runIf(api === "openai-responses")(
    "官方端点流内错误的真实形状（详情嵌在 error 里、code 为 null）：文案与判定都取得到",
    async () => {
      const nested = (message: string, type = "invalid_request_error") =>
        outcomeOf(api, () => sse({ type: "error", error: { message, type, param: null, code: null } }))
      expect(await nested("input_image image_url unsupported image format: unknown")).toMatchObject({
        stopReason: "error",
        errorMessage: "invalid_request_error: input_image image_url unsupported image format: unknown",
        retryable: false,
        rejected: "media_invalid",
      })
      expect(await nested("slow down", "rate_limit_error")).toMatchObject({ retryable: true })
      // error 是字符串的中转站形状：仍取顶层文案
      const flat = await outcomeOf(api, () => sse({ type: "error", error: "bad_request", message: "原文" }))
      expect(flat.errorMessage).toBe("error: 原文")
      const failed = await outcomeOf(api, () =>
        sse({
          type: "response.failed",
          response: {
            status: "failed",
            error: {
              code: "max_images_per_request",
              message: "Request containted 1501 images, max 1500 images allowed per request.",
            },
          },
        }),
      )
      expect(failed.rejected).toBe("media_limit")
    },
  )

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

  it("端到端坏图：真 runLoop 里点名的那张移出、好图照发；抛错与流内错误帧两种出口一样；不报位置的线移新来的", async () => {
    const message = api === "openai-chat" ? ".messages[0].content[2]: " : "messages.0.content.2: "
    const text =
      api === "openai-responses"
        ? "input_image image_url unsupported image format: unknown"
        : `${message}You have uploaded an unsupported image.`
    const frame = ERROR_FRAME[api] as (code: string, message: string) => unknown
    for (const reject of [
      () => new Response(openaiStyle(text), { status: 400 }),
      () => sse(frame("invalid_request_error", text)),
    ]) {
      const bodies: string[] = []
      let n = 0
      const lowering = loweringOf(
        api,
        () => (n++ === 0 ? reject() : sse(...(OK_FRAMES[api] as unknown[]))),
        bodies,
      )
      const gen = runLoop({
        sessionId: "s",
        log: new InMemoryEventLog(),
        lowering,
        model: { provider: "acme", id: api },
        input: [
          { type: "text", text: "看图" },
          ...["IMG00=", "IMG01=", "IMG02="].map((data) => ({
            type: "image" as const,
            mime: "image/png",
            data,
          })),
        ],
      })
      let result: RunResult | undefined
      while (!result) {
        const step = await gen.next()
        if (step.done) result = step.value
      }
      expect(result.status).toBe("done")
      expect(bodies.map((b) => b.match(/IMG\d\d=/g) ?? [])).toEqual([
        ["IMG00=", "IMG01=", "IMG02="],
        api === "openai-responses" ? [] : ["IMG00=", "IMG02="],
      ])
      expect(bodies[1]).toContain(
        api === "openai-responses"
          ? "It, or another item removed at the same time, is damaged"
          : "the provider could not read it; it is damaged or not a supported format",
      )
    }
  })

  it.runIf(api !== "openai-responses")(
    "坏图在工具结果里（Chat 上浮后的位置）：经真实编码器逐张点名，好图保留",
    async () => {
      const bodies: string[] = []
      const bad = ["BAD1", "BAD2"]
      /** 像厂商那样在收到的请求体里找第一张坏图，报它的路径 */
      const pathOf = (node: unknown, path: string): string | undefined => {
        if (node === null || typeof node !== "object") return undefined
        const block = node as { source?: { data?: string }; image_url?: { url?: string } }
        const data = block.source?.data ?? block.image_url?.url?.split(";base64,")[1]
        if (data !== undefined) return bad.includes(data) ? path : undefined
        for (const [k, v] of Object.entries(node)) {
          const next = !Array.isArray(node)
            ? `${path}.${k}`
            : api === "openai-chat"
              ? `${path}[${k}]`
              : `${path}.${k}`
          const hit = pathOf(v, next)
          if (hit !== undefined) return hit
        }
        return undefined
      }
      const lowering = loweringOf(
        api,
        () => {
          const path = pathOf({ messages: JSON.parse(bodies.at(-1) as string).messages }, "")
          if (path === undefined) return sse(...(OK_FRAMES[api] as unknown[]))
          const at = api === "openai-chat" ? path : path.slice(1)
          return new Response(openaiStyle(`${at}: You have uploaded an unsupported image.`), { status: 400 })
        },
        bodies,
      )
      const registry = createCoreRegistry()
      const log = new InMemoryEventLog()
      const seed: [string, Event["actor"], unknown][] = [
        ["core.user_message", "user", { content: [{ type: "text", text: "拍照" }] }],
        ["core.tool_call", "model", { toolCallId: "c1", name: "shot", args: {} }],
        [
          "core.tool_result",
          "tool",
          {
            toolCallId: "c1",
            name: "shot",
            isError: false,
            content: ["GOOD", "BAD1", "FINE", "BAD2"].map((data) => ({
              type: "image",
              mime: "image/png",
              data,
            })),
          },
        ],
      ]
      await log.append(
        seed.map(([type, actor, payload], i) =>
          createCoreEvent(registry, {
            type: type as "core.tool_result",
            payload: payload as never,
            actor,
            sessionId: "s",
            seq: i + 1,
            at: i + 1,
            id: `e${i + 1}`,
          }),
        ),
      )
      const gen = runLoop({
        sessionId: "s",
        log,
        lowering,
        model: { provider: "acme", id: api },
        systemPrompt: "简短回答",
        input: "看得到几张",
      })
      let result: RunResult | undefined
      while (!result) {
        const step = await gen.next()
        if (step.done) result = step.value
      }
      expect(result.status).toBe("done")
      expect(bodies.map((b) => b.match(/GOOD|BAD1|FINE|BAD2/g))).toEqual([
        ["GOOD", "BAD1", "FINE", "BAD2"],
        ["GOOD", "FINE", "BAD2"],
        ["GOOD", "FINE"],
      ])
    },
  )

  it("标错类型的图按字节纠正后发出（用户消息与工具结果；关掉信任框也一样），落点不因此变有损", () => {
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
    const png = { type: "image", mime: "image/jpeg", data: "iVBORw0KGgoAAAANSUhEUg==" }
    const events = [
      mk(1, "core.user_message", "user", { content: [png] }),
      mk(2, "core.tool_call", "model", { toolCallId: "c1", name: "shot", args: {} }),
      mk(3, "core.tool_result", "tool", { toolCallId: "c1", name: "shot", isError: false, content: [png] }),
    ]
    for (const trustMarkers of [true, false]) {
      const lowering = new FetchLowering({ apiKey: () => "k", models: [modelOf(api)], trustMarkers })
      const req = lowering.toRequest({ events, model: { provider: "acme", id: api } })
      const body = JSON.stringify(req.payload.body)
      expect(body).not.toContain("image/jpeg")
      expect(body.match(/image\/png/g)).toHaveLength(2)
      expect(req.landings.find((l) => l.type === "core.user_message")?.kind).toBe("exact")
    }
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
