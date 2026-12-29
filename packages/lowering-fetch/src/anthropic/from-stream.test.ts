/**
 * Anthropic 流 → 草稿：thinking + signature + text + tool_use 的完整流、redacted、空正文 thinking（display omitted）、
 * 用量换算与成本、各 stop_reason、error 事件、缺 message_stop、坏帧与未知字段、宿主中止与超时。
 */
import type { CoreEventDraft, LoweringDelta } from "@reinsjs/core"
import { describe, expect, it } from "vitest"
import type { SseMessage } from "../sse.js"
import { consumeAnthropicStream, REDACTED_THINKING_TEXT, usageOf } from "./from-stream.js"

const origin = { provider: "anthropic", api: "anthropic-messages", model: "claude-opus-5" }
const cost = { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 }

async function* feed(events: (unknown | string)[]): AsyncGenerator<SseMessage> {
  for (const e of events) yield { data: typeof e === "string" ? e : JSON.stringify(e) }
}
async function collect(gen: AsyncGenerator<CoreEventDraft, unknown>) {
  const drafts: CoreEventDraft[] = []
  let r = await gen.next()
  while (!r.done) {
    drafts.push(r.value)
    r = await gen.next()
  }
  return { drafts, outcome: r.value }
}

const start = (usage: Record<string, number> = { input_tokens: 100, output_tokens: 1 }) => ({
  type: "message_start",
  message: { id: "msg_1", type: "message", model: "claude-opus-5-20260301", usage },
  p: "padding-from-anthropic",
})
const bstart = (index: number, content_block: Record<string, unknown>) => ({
  type: "content_block_start",
  index,
  content_block,
})
const bdelta = (index: number, delta: Record<string, unknown>) => ({
  type: "content_block_delta",
  index,
  delta,
})
const bstop = (index: number) => ({ type: "content_block_stop", index })
const mdelta = (stop_reason: string, output_tokens: number, extra: Record<string, unknown> = {}) => ({
  type: "message_delta",
  delta: { stop_reason, stop_sequence: null, ...extra },
  usage: { output_tokens },
})
const mstop = { type: "message_stop" }

describe("consumeAnthropicStream", () => {
  it("thinking（signature_delta）+ text + tool_use（input_json_delta）→ 三条草稿，replay 带签名与来源；outcome toolUse、用量与成本", async () => {
    const deltas: LoweringDelta[] = []
    const { drafts, outcome } = await collect(
      consumeAnthropicStream(
        {
          messages: feed([
            start({
              input_tokens: 40,
              cache_creation_input_tokens: 60,
              cache_read_input_tokens: 900,
              output_tokens: 2,
            }),
            { type: "ping" },
            bstart(0, { type: "thinking", thinking: "" }),
            bdelta(0, { type: "thinking_delta", thinking: "看看" }),
            bdelta(0, { type: "thinking_delta", thinking: "天气" }),
            bdelta(0, { type: "signature_delta", signature: "SIG" }),
            bstop(0),
            bstart(1, { type: "text", text: "" }),
            bdelta(1, { type: "text_delta", text: "查一下" }),
            bstop(1),
            bstart(2, { type: "tool_use", id: "toolu_1", name: "get_weather", input: {} }),
            bdelta(2, { type: "input_json_delta", partial_json: '{"city":' }),
            bdelta(2, { type: "input_json_delta", partial_json: '"Shanghai"}' }),
            bstop(2),
            mdelta("tool_use", 33),
            mstop,
          ]),
          origin,
          cost,
        },
        { onDelta: (d) => deltas.push(d) },
      ),
    )
    const replay = { ...origin }
    expect(drafts).toEqual([
      {
        type: "core.model_thinking",
        actor: "model",
        payload: { text: "看看天气" },
        replay: { ...replay, thinkingSignature: "SIG" },
      },
      { type: "core.model_text", actor: "model", payload: { text: "查一下" }, replay },
      {
        type: "core.tool_call",
        actor: "model",
        payload: { toolCallId: "toolu_1", name: "get_weather", args: { city: "Shanghai" } },
        replay,
      },
    ])
    expect(outcome).toEqual({
      stopReason: "toolUse",
      usage: { input: 40, output: 33, cacheRead: 900, cacheWrite: 60 },
      costUsd: (40 * 5 + 33 * 25 + 900 * 0.5 + 60 * 6.25) / 1_000_000,
      responseModel: "claude-opus-5-20260301",
    })
    expect(deltas).toEqual([
      { kind: "thinking", index: 0, delta: "看看" },
      { kind: "thinking", index: 0, delta: "天气" },
      { kind: "text", index: 1, delta: "查一下" },
      { kind: "tool_args", index: 2, delta: '{"city":' },
      { kind: "tool_args", index: 2, delta: '"Shanghai"}' },
    ])
  })

  it("1 小时缓存写按 2 倍输入价计：读 usage.cache_creation 的分档；没有分档时按宿主配的 cacheTtl（全库审查 #74）", async () => {
    const withUsage = (usage: Record<string, unknown>, extra: { cacheTtl?: "5m" | "1h" } = {}) =>
      collect(
        consumeAnthropicStream({
          messages: feed([
            { type: "message_start", message: { id: "m", model: "claude-opus-5", usage } },
            mdelta("end_turn", 0),
            mstop,
          ]),
          origin,
          cost,
          ...extra,
        }),
      ).then((r) => (r.outcome as { costUsd: number }).costUsd)
    // 分档：5m 写 40、1h 写 60 → 40 × 6.25 + 60 × (5 × 2)
    const split = await withUsage({
      input_tokens: 0,
      cache_creation_input_tokens: 100,
      cache_creation: { ephemeral_5m_input_tokens: 40, ephemeral_1h_input_tokens: 60 },
    })
    expect(split).toBeCloseTo((40 * 6.25 + 60 * 10) / 1_000_000, 12)
    // 上游没给分档、宿主配了 1h：全部按 1h
    const ttl = await withUsage({ input_tokens: 0, cache_creation_input_tokens: 100 }, { cacheTtl: "1h" })
    expect(ttl).toBeCloseTo((100 * 10) / 1_000_000, 12)
    // 缺省 5 分钟：不变
    const plain = await withUsage({ input_tokens: 0, cache_creation_input_tokens: 100 })
    expect(plain).toBeCloseTo((100 * 6.25) / 1_000_000, 12)
    // 价目里显式给了 1h 写价就用它
    const explicit = await collect(
      consumeAnthropicStream({
        messages: feed([
          {
            type: "message_start",
            message: { id: "m", model: "x", usage: { input_tokens: 0, cache_creation_input_tokens: 10 } },
          },
          mdelta("end_turn", 0),
          mstop,
        ]),
        origin,
        cost: { ...cost, cacheWrite1h: 16 },
        cacheTtl: "1h",
      }),
    )
    expect((explicit.outcome as { costUsd: number }).costUsd).toBeCloseTo((10 * 16) / 1_000_000, 12)
  })

  it("正文为空但有签名的 thinking（display omitted）仍出草稿；redacted_thinking 出 pi-ai 同款草稿；空 text 块不出", async () => {
    const { drafts, outcome } = await collect(
      consumeAnthropicStream({
        messages: feed([
          start(),
          bstart(0, { type: "thinking", thinking: "", signature: "" }),
          bdelta(0, { type: "signature_delta", signature: "S1" }),
          bstop(0),
          bstart(1, { type: "redacted_thinking", data: "OPAQUE" }),
          bstop(1),
          bstart(2, { type: "text", text: "" }),
          bstop(2),
          bstart(3, { type: "text", text: "" }),
          bdelta(3, { type: "text_delta", text: "hi" }),
          bstop(3),
          mdelta("end_turn", 5),
          mstop,
        ]),
        origin,
      }),
    )
    expect(drafts.map((d) => d.type)).toEqual([
      "core.model_thinking",
      "core.model_thinking",
      "core.model_text",
    ])
    expect(drafts[0]).toMatchObject({ payload: { text: "" }, replay: { thinkingSignature: "S1" } })
    expect(drafts[1]).toMatchObject({
      payload: { text: REDACTED_THINKING_TEXT },
      replay: { thinkingSignature: "OPAQUE", redacted: true },
    })
    expect(outcome).toMatchObject({ stopReason: "stop", usage: { input: 100, output: 5 } })
  })

  describe("签名是空的思考：说完了记成空串，说到一半断了不记", () => {
    const thinkingReplay = async (events: unknown[]) => {
      const { drafts } = await collect(
        consumeAnthropicStream({ messages: feed([start(), ...events]), origin }),
      )
      return drafts.filter((d) => d.type === "core.model_thinking").map((d) => d.replay)
    }
    const open = [
      bstart(0, { type: "thinking", thinking: "", signature: "" }),
      bdelta(0, { type: "thinking_delta", thinking: "先读文件" }),
    ]
    const emptySignature = bdelta(0, { type: "signature_delta", signature: "" })
    const done = [mdelta("end_turn", 5), mstop]

    it.each([
      [
        "有签名：记原文",
        [...open, bdelta(0, { type: "signature_delta", signature: "S" }), bstop(0), ...done],
        "S",
      ],
      ["签名为空、块已收尾", [...open, emptySignature, bstop(0), ...done], ""],
      ["没有 signature_delta、块已收尾", [...open, bstop(0), ...done], ""],
      [
        "思考已收尾、正文说到一半断流",
        [...open, emptySignature, bstop(0), bstart(1, { type: "text", text: "我" })],
        "",
      ],
    ])("%s", async (_label, events, signature) => {
      expect(await thinkingReplay(events)).toEqual([{ ...origin, thinkingSignature: signature }])
    })

    it("块没收尾就断流：不写 thinkingSignature；别的块收尾不算它的", async () => {
      expect(await thinkingReplay(open)).toEqual([origin])
      expect(await thinkingReplay([...open, emptySignature])).toEqual([origin])
      expect(
        await thinkingReplay([...open, bstart(1, { type: "text", text: "我" }), bstop(1), ...done]),
      ).toEqual([origin])
    })

    it("宿主中止：收尾了的记空串，没收尾的不记", async () => {
      const abortAfter = async (events: unknown[]) => {
        const ac = new AbortController()
        async function* messages(): AsyncGenerator<SseMessage> {
          yield* feed([start(), ...events])
          ac.abort()
          throw new DOMException("aborted", "AbortError")
        }
        const { drafts } = await collect(
          consumeAnthropicStream({ messages: messages(), origin, signal: ac.signal }),
        )
        return drafts[0]?.replay
      }
      expect(await abortAfter([...open, emptySignature, bstop(0)])).toEqual({
        ...origin,
        thinkingSignature: "",
      })
      expect(await abortAfter(open)).toEqual(origin)
    })

    it("正文与签名都空：收尾了也不出草稿", async () => {
      expect(
        await thinkingReplay([
          bstart(0, { type: "thinking", thinking: "", signature: "" }),
          emptySignature,
          bstop(0),
          ...done,
        ]),
      ).toEqual([])
    })
  })

  it("tool_use 没有 input_json_delta 时用 content_block_start 的 input；坏 JSON 原样存字符串", async () => {
    const { drafts } = await collect(
      consumeAnthropicStream({
        messages: feed([
          start(),
          bstart(0, { type: "tool_use", id: "t1", name: "f", input: { a: 1 } }),
          bstop(0),
          bstart(1, { type: "tool_use", id: "t2", name: "g", input: {} }),
          bdelta(1, { type: "input_json_delta", partial_json: '{"broken' }),
          bstop(1),
          mdelta("tool_use", 3),
          mstop,
        ]),
        origin,
      }),
    )
    expect(drafts[0]).toMatchObject({ payload: { toolCallId: "t1", args: { a: 1 } } })
    expect(drafts[1]).toMatchObject({ payload: { toolCallId: "t2", args: '{"broken' } })
  })

  it("input_json_delta 拼出的是 JSON 字符串字面量（二次编码）：多解一层得对象并标 meta（OnSet 建议 8）", async () => {
    const { drafts } = await collect(
      consumeAnthropicStream({
        messages: feed([
          start(),
          bstart(0, { type: "tool_use", id: "t1", name: "f", input: {} }),
          bdelta(0, { type: "input_json_delta", partial_json: JSON.stringify(JSON.stringify({ a: 1 })) }),
          bstop(0),
          mdelta("tool_use", 3),
          mstop,
        ]),
        origin,
      }),
    )
    expect(drafts[0]?.payload).toEqual({
      toolCallId: "t1",
      name: "f",
      args: { a: 1 },
      meta: { argumentsUnwrapped: true },
    })
  })

  it("没有 input_json_delta 而 content_block_start 的 input 是字符串（兼容端口）：能解成对象就解并标 meta，否则原样保留、不再静默换成 {}", async () => {
    const { drafts } = await collect(
      consumeAnthropicStream({
        messages: feed([
          start(),
          bstart(0, { type: "tool_use", id: "t1", name: "f", input: JSON.stringify({ a: 1 }) }),
          bstop(0),
          bstart(1, { type: "tool_use", id: "t2", name: "g", input: "plain" }),
          bstop(1),
          mdelta("tool_use", 3),
          mstop,
        ]),
        origin,
      }),
    )
    expect(drafts.map((d) => d.payload)).toEqual([
      { toolCallId: "t1", name: "f", args: { a: 1 }, meta: { argumentsUnwrapped: true } },
      { toolCallId: "t2", name: "g", args: "plain" },
    ])
  })

  it("stop_reason 映射：max_tokens / model_context_window_exceeded → length；refusal → error 带 stop_details；pause_turn → stop", async () => {
    const run = (reason: string, extra: Record<string, unknown> = {}) =>
      collect(consumeAnthropicStream({ messages: feed([start(), mdelta(reason, 1, extra), mstop]), origin }))
    expect((await run("max_tokens")).outcome).toMatchObject({ stopReason: "length" })
    expect((await run("model_context_window_exceeded")).outcome).toMatchObject({ stopReason: "length" })
    expect((await run("pause_turn")).outcome).toMatchObject({ stopReason: "stop" })
    const refusal = (
      await run("refusal", {
        stop_details: { type: "refusal", category: "reasoning_extraction", explanation: "nope" },
      })
    ).outcome
    expect(refusal).toMatchObject({ stopReason: "error" })
    expect(String((refusal as { errorMessage: string }).errorMessage)).toContain("reasoning_extraction")
    expect(String((refusal as { errorMessage: string }).errorMessage)).toContain("nope")
  })

  it("有 tool_use 块时 max_tokens → length、refusal → error、没收尾 → error，不被 toolUse 盖掉（全库审查 #28）", async () => {
    const tool = [
      start(),
      bstart(0, { type: "tool_use", id: "t1", name: "f", input: {} }),
      bdelta(0, { type: "input_json_delta", partial_json: '{"amount": 10' }),
      bstop(0),
    ]
    const run = (tail: unknown[]) =>
      collect(consumeAnthropicStream({ messages: feed([...tool, ...tail]), origin }))
    expect((await run([mdelta("max_tokens", 9), mstop])).outcome).toMatchObject({ stopReason: "length" })
    const refusal = (await run([mdelta("refusal", 9, { stop_details: { category: "cyber" } }), mstop]))
      .outcome
    expect(refusal).toMatchObject({ stopReason: "error" })
    expect(String((refusal as { errorMessage: string }).errorMessage)).toContain("refusal")
    const unfinished = await run([])
    expect(unfinished.drafts).toHaveLength(1)
    expect(unfinished.outcome).toMatchObject({
      stopReason: "error",
      errorMessage: "stream ended before message_stop",
    })
    expect((await run([mdelta("tool_use", 9), mstop])).outcome).toMatchObject({ stopReason: "toolUse" })
  })

  it("流里的 error 事件 → error（overloaded 文案保留给 core 判瞬断）；缺 message_stop → error；坏帧跳过", async () => {
    const err = await collect(
      consumeAnthropicStream({
        messages: feed([
          start(),
          bstart(0, { type: "text", text: "" }),
          bdelta(0, { type: "text_delta", text: "半截" }),
          { type: "error", error: { type: "overloaded_error", message: "Overloaded" } },
        ]),
        origin,
      }),
    )
    expect(err.drafts).toEqual([
      { type: "core.model_text", actor: "model", payload: { text: "半截" }, replay: origin },
    ])
    expect(err.outcome).toMatchObject({ stopReason: "error", errorMessage: "overloaded_error: Overloaded" })

    const cut = await collect(
      consumeAnthropicStream({
        messages: feed([start(), "not json", bstart(0, { type: "text", text: "" })]),
        origin,
      }),
    )
    expect(cut.outcome).toMatchObject({
      stopReason: "error",
      errorMessage: "stream ended before message_stop",
    })
  })

  it("读流中途出错：宿主中止 → aborted；本地超时 → error（timed out）；其它 → error 带文案，已拼草稿先交出", async () => {
    async function* broken(): AsyncGenerator<SseMessage> {
      yield { data: JSON.stringify(start()) }
      yield { data: JSON.stringify(bstart(0, { type: "text", text: "" })) }
      yield { data: JSON.stringify(bdelta(0, { type: "text_delta", text: "部分" })) }
      throw Object.assign(new Error("terminated"), { cause: { code: "UND_ERR_SOCKET" } })
    }
    const ac = new AbortController()
    ac.abort()
    const aborted = await collect(consumeAnthropicStream({ messages: broken(), origin, signal: ac.signal }))
    expect(aborted.drafts).toHaveLength(1)
    expect(aborted.outcome).toMatchObject({ stopReason: "aborted" })

    const timed = await collect(
      consumeAnthropicStream({ messages: broken(), origin, timedOut: () => true, timeoutMs: 7 }),
    )
    expect(timed.outcome).toMatchObject({
      stopReason: "error",
      errorMessage: expect.stringContaining("timed out: no data for 7ms"),
    })

    const other = await collect(consumeAnthropicStream({ messages: broken(), origin }))
    expect(other.outcome).toMatchObject({ stopReason: "error", errorMessage: "terminated (UND_ERR_SOCKET)" })
  })

  it("retryable 结构化给出：没收尾 / 空档超时 / 暂时性错误类型 → true；拒答与永久类错误类型 → false；判不出不给", async () => {
    const outcomeOf = async (events: unknown[], extra: Record<string, unknown> = {}) =>
      (await collect(consumeAnthropicStream({ messages: feed(events), origin, ...extra }))).outcome as {
        retryable?: boolean
      }
    const errEv = (type: string) => ({ type: "error", error: { type, message: "m" } })
    for (const t of ["overloaded_error", "rate_limit_error", "api_error", "timeout_error"])
      expect((await outcomeOf([start(), errEv(t)])).retryable, t).toBe(true)
    for (const t of ["invalid_request_error", "authentication_error", "permission_error", "billing_error"])
      expect((await outcomeOf([start(), errEv(t)])).retryable, t).toBe(false)
    expect("retryable" in (await outcomeOf([start(), errEv("mystery_error")]))).toBe(false)
    expect((await outcomeOf([start(), bstart(0, { type: "text", text: "" })])).retryable).toBe(true)
    expect((await outcomeOf([start(), mdelta("refusal", 1), mstop])).retryable).toBe(false)
    expect("retryable" in (await outcomeOf([start(), mdelta("end_turn", 1), mstop]))).toBe(false)

    async function* broken(): AsyncGenerator<SseMessage> {
      yield { data: JSON.stringify(start()) }
      throw new Error("terminated")
    }
    const timed = await collect(
      consumeAnthropicStream({ messages: broken(), origin, timedOut: () => true, timeoutMs: 7 }),
    )
    expect((timed.outcome as { retryable?: boolean }).retryable).toBe(true)
    // 读流中途抛错：不沿用"没收尾 → true"，交 core 按文案兜底
    const other = await collect(consumeAnthropicStream({ messages: broken(), origin }))
    expect("retryable" in (other.outcome as object)).toBe(false)
  })

  it("usageOf：input 就是未命中数（厂商语义与 core 一致）；message_delta 后到的字段覆盖 message_start", () => {
    expect(
      usageOf({ input_tokens: 10, cache_read_input_tokens: 0 }, { output_tokens: 3, input_tokens: 12 }),
    ).toEqual({
      input: 12,
      output: 3,
    })
    expect(usageOf(undefined, undefined)).toEqual({ input: 0, output: 0 })
  })
})
