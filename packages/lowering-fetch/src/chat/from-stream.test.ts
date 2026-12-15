/**
 * Chat 流 → 草稿：DeepSeek 形状（reasoning_content + 分片 tool_calls + 末尾 usage）、OpenAI 形状（usage 单独一帧、choices 为空）、
 * finish_reason 各值、缺 [DONE]、坏 JSON 帧、宿主中止与超时的收尾。
 */
import type { CoreEventDraft, LoweringDelta } from "@reinsjs/core"
import { describe, expect, it } from "vitest"
import type { SseMessage } from "../sse.js"
import { consumeChatStream, usageOf } from "./from-stream.js"

const origin = { provider: "deepseek", api: "openai-chat", model: "deepseek-flash" }
const chunk = (delta: Record<string, unknown>, extra: Record<string, unknown> = {}): SseMessage => ({
  data: JSON.stringify({
    id: "x",
    object: "chat.completion.chunk",
    model: "deepseek-flash",
    choices: [{ index: 0, delta, logprobs: null, finish_reason: null, ...extra }],
    usage: null,
    p: "padding-from-gateway",
  }),
})
const finish = (reason: string, usage?: Record<string, unknown>) =>
  chunk({}, { finish_reason: reason, ...(usage ? { __usage: usage } : {}) })

async function* iter(msgs: SseMessage[], opts: { throwAfter?: number; error?: unknown } = {}) {
  let i = 0
  for (const m of msgs) {
    if (opts.throwAfter !== undefined && i === opts.throwAfter) throw opts.error ?? new Error("terminated")
    i++
    yield m
  }
}

async function run(msgs: SseMessage[], extra: Partial<Parameters<typeof consumeChatStream>[0]> = {}) {
  const drafts: CoreEventDraft[] = []
  const deltas: LoweringDelta[] = []
  const gen = consumeChatStream(
    { messages: iter(msgs), origin, ...extra },
    { onDelta: (d) => deltas.push(d) },
  )
  let r = await gen.next()
  while (!r.done) {
    drafts.push(r.value)
    r = await gen.next()
  }
  return { drafts, deltas, outcome: r.value }
}

describe("consumeChatStream", () => {
  it("DeepSeek 形状：reasoning_content → thinking，content → text，分片 tool_calls 按 index 拼 JSON；末帧 usage 换算成 core 形状并算钱", async () => {
    const usageChunk: SseMessage = {
      data: JSON.stringify({
        choices: [],
        usage: {
          prompt_tokens: 100,
          completion_tokens: 40,
          prompt_tokens_details: { cached_tokens: 60 },
          prompt_cache_hit_tokens: 60,
          prompt_cache_miss_tokens: 40,
          completion_tokens_details: { reasoning_tokens: 10 },
        },
      }),
    }
    const { drafts, deltas, outcome } = await run(
      [
        chunk({ role: "assistant", content: null, reasoning_content: "" }),
        chunk({ content: null, reasoning_content: "先查" }),
        chunk({ content: null, reasoning_content: "天气" }),
        chunk({ content: "好的" }),
        chunk({
          tool_calls: [
            { index: 0, id: "call_a", type: "function", function: { name: "get_weather", arguments: "" } },
          ],
        }),
        chunk({ tool_calls: [{ index: 0, function: { arguments: '{"city":' } }] }),
        chunk({
          tool_calls: [
            {
              index: 1,
              id: "call_b",
              type: "function",
              function: { name: "get_weather", arguments: '{"city":"北京"}' },
            },
          ],
        }),
        chunk({ tool_calls: [{ index: 0, function: { arguments: '"上海"}' } }] }),
        finish("tool_calls"),
        usageChunk,
        { data: "[DONE]" },
      ],
      { cost: { input: 1, output: 2, cacheRead: 0.5, cacheWrite: 0 } },
    )
    expect(drafts).toEqual([
      { type: "core.model_thinking", actor: "model", payload: { text: "先查天气" }, replay: origin },
      { type: "core.model_text", actor: "model", payload: { text: "好的" }, replay: origin },
      {
        type: "core.tool_call",
        actor: "model",
        payload: { toolCallId: "call_a", name: "get_weather", args: { city: "上海" } },
        replay: origin,
      },
      {
        type: "core.tool_call",
        actor: "model",
        payload: { toolCallId: "call_b", name: "get_weather", args: { city: "北京" } },
        replay: origin,
      },
    ])
    // 块序号按首次出现分配：thinking 0、text 1、tool 0 → 2、tool 1 → 3
    expect(deltas.map((d) => `${d.kind}:${d.index}`)).toEqual([
      "thinking:0",
      "thinking:0",
      "text:1",
      "tool_args:2",
      "tool_args:3",
      "tool_args:2",
    ])
    expect(outcome).toMatchObject({
      stopReason: "toolUse",
      usage: { input: 40, output: 40, cacheRead: 60 },
      responseModel: "deepseek-flash",
    })
    expect(outcome.costUsd).toBeCloseTo((40 * 1 + 40 * 2 + 60 * 0.5) / 1_000_000, 12)
  })

  it("OpenAI 形状：finish_reason=stop、usage 单独一帧、无 reasoning；空 content 不产文本草稿", async () => {
    const { drafts, outcome } = await run([
      chunk({ role: "assistant", content: "" }),
      chunk({ content: "Hi" }),
      finish("stop"),
      { data: JSON.stringify({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 1 } }) },
      { data: "[DONE]" },
    ])
    expect(drafts).toEqual([
      { type: "core.model_text", actor: "model", payload: { text: "Hi" }, replay: origin },
    ])
    expect(outcome).toMatchObject({ stopReason: "stop", usage: { input: 10, output: 1 } })
    expect(outcome.costUsd).toBeUndefined()
  })

  it("强制 tool_choice 时官方 finish_reason 是 stop：有 tool_call 就判 toolUse", async () => {
    const { outcome } = await run([
      chunk({ tool_calls: [{ index: 0, id: "c", function: { name: "f", arguments: "{}" } }] }),
      finish("stop"),
      { data: "[DONE]" },
    ])
    expect(outcome.stopReason).toBe("toolUse")
  })

  it("length → length；content_filter / insufficient_system_resource / aborted → error 且文案带原因", async () => {
    expect(
      (await run([chunk({ content: "a" }), finish("length"), { data: "[DONE]" }])).outcome.stopReason,
    ).toBe("length")
    const filtered = (await run([chunk({ content: "a" }), finish("content_filter"), { data: "[DONE]" }]))
      .outcome
    expect(filtered.stopReason).toBe("error")
    expect(filtered.errorMessage).toContain("content_filter")
    const busy = (await run([finish("insufficient_system_resource"), { data: "[DONE]" }])).outcome
    expect(busy.errorMessage).toContain("temporarily unavailable")
    expect((await run([finish("aborted"), { data: "[DONE]" }])).outcome.stopReason).toBe("error")
  })

  it("有 tool_call 时截断与异常仍按 finish_reason 判：length → length、content_filter → error、没收尾 → error，不被 toolUse 盖掉（全库审查 #28）", async () => {
    const cut = chunk({
      tool_calls: [{ index: 0, id: "c", function: { name: "f", arguments: '{"amount": 10' } }],
    })
    const length = (await run([cut, finish("length"), { data: "[DONE]" }])).outcome
    expect(length.stopReason).toBe("length")
    const filtered = (await run([cut, finish("content_filter"), { data: "[DONE]" }])).outcome
    expect(filtered.stopReason).toBe("error")
    expect(filtered.errorMessage).toContain("content_filter")
    const unfinished = await run([cut])
    expect(unfinished.drafts).toHaveLength(1)
    expect(unfinished.outcome).toMatchObject({
      stopReason: "error",
      errorMessage: "stream ended before finish_reason",
    })
    // 有 [DONE] 但网关吞了 finish_reason：与只有正文时同口径，流已正常收尾，按 toolUse
    const swallowed = chunk({ tool_calls: [{ index: 0, id: "c", function: { name: "f", arguments: "{}" } }] })
    expect((await run([swallowed, { data: "[DONE]" }])).outcome.stopReason).toBe("toolUse")
  })

  it("没有 [DONE] 也没有 finish_reason：已拼出的内容照样交出去，outcome 记 error（core 判可重试）", async () => {
    const { drafts, outcome } = await run([chunk({ content: "半" }), chunk({ content: "截" })])
    expect(drafts).toEqual([
      { type: "core.model_text", actor: "model", payload: { text: "半截" }, replay: origin },
    ])
    expect(outcome.stopReason).toBe("error")
    expect(outcome.errorMessage).toBe("stream ended before finish_reason")
  })

  it("流里的 error 帧（中转站常见）：带厂商 code 与 message 收尾，不再报成可重试的'流没收尾'；已拼草稿先交出（全库审查 #72）", async () => {
    const { drafts, outcome } = await run([
      chunk({ content: "半截" }),
      {
        data: JSON.stringify({
          error: { message: "quota exceeded", type: "billing", code: "insufficient_quota" },
        }),
      },
      chunk({ content: "不该到这里" }),
    ])
    expect(drafts).toEqual([
      { type: "core.model_text", actor: "model", payload: { text: "半截" }, replay: origin },
    ])
    expect(outcome).toMatchObject({ stopReason: "error", errorMessage: "insufficient_quota: quota exceeded" })
    const bare = (await run([{ data: JSON.stringify({ error: { message: "boom" } }) }])).outcome
    expect(bare).toMatchObject({ stopReason: "error", errorMessage: "error: boom" })
  })

  it("有 [DONE] 但网关吞了 finish_reason：有正文按 stop 收尾", async () => {
    const { outcome } = await run([chunk({ content: "ok" }), { data: "[DONE]" }])
    expect(outcome.stopReason).toBe("stop")
  })

  it("坏 JSON 帧跳过，不让整条流作废", async () => {
    const { drafts } = await run([
      { data: "{oops" },
      chunk({ content: "ok" }),
      finish("stop"),
      { data: "[DONE]" },
    ])
    expect(drafts).toHaveLength(1)
  })

  it("兼容端点省略 tool_calls[].index：新的非空 id 开新槽，不带 id 的增量续到当前槽（全库审查 #71）", async () => {
    const { drafts, outcome } = await run([
      chunk({ tool_calls: [{ id: "c1", function: { name: "a", arguments: '{"x":' } }] }),
      chunk({ tool_calls: [{ function: { arguments: "1}" } }] }),
      chunk({ tool_calls: [{ id: "c2", function: { name: "b", arguments: '{"y":2}' } }] }),
      finish("tool_calls"),
      { data: "[DONE]" },
    ])
    expect(drafts.map((d) => d.payload)).toEqual([
      { toolCallId: "c1", name: "a", args: { x: 1 } },
      { toolCallId: "c2", name: "b", args: { y: 2 } },
    ])
    expect(outcome.stopReason).toBe("toolUse")
  })

  it("入参 JSON 解析失败：args 存原始字符串；空入参 → {}", async () => {
    const { drafts } = await run([
      chunk({
        tool_calls: [
          { index: 0, id: "a", function: { name: "f", arguments: "{broken" } },
          { index: 1, id: "b", function: { name: "g", arguments: "" } },
        ],
      }),
      finish("tool_calls"),
      { data: "[DONE]" },
    ])
    expect(drafts.map((d) => (d.type === "core.tool_call" ? d.payload.args : null))).toEqual(["{broken", {}])
  })

  it("整个入参被二次编码成 JSON 文本：多解一层得对象，payload.meta 标 argumentsUnwrapped；只有字符串顶层才解（OnSet 建议 8）", async () => {
    const inner = JSON.stringify({ candidate_for: "s1", prompt: '雨夜，"别走"' })
    const { drafts } = await run([
      chunk({
        tool_calls: [
          { index: 0, id: "a", function: { name: "generate_submit", arguments: JSON.stringify(inner) } },
          { index: 1, id: "b", function: { name: "g", arguments: JSON.stringify("[1,2]") } },
          { index: 2, id: "c", function: { name: "h", arguments: inner } },
        ],
      }),
      finish("tool_calls"),
      { data: "[DONE]" },
    ])
    expect(drafts.map((d) => d.payload)).toEqual([
      {
        toolCallId: "a",
        name: "generate_submit",
        args: { candidate_for: "s1", prompt: '雨夜，"别走"' },
        meta: { argumentsUnwrapped: true },
      },
      // 没解成对象：存线上原文（不是解过一层的 "[1,2]"），写侧原样送回才与模型写的一致
      { toolCallId: "b", name: "g", args: JSON.stringify("[1,2]") },
      { toolCallId: "c", name: "h", args: { candidate_for: "s1", prompt: '雨夜，"别走"' } },
    ])
  })

  it("retryable 结构化给出：流没收尾 / 空档超时 / 资源不足 → true；内容过滤与永久类错误帧 → false；判不出不给", async () => {
    const errFrame = (error: Record<string, unknown>): SseMessage => ({ data: JSON.stringify({ error }) })
    const outcomeOf = async (msgs: SseMessage[]) => (await run(msgs)).outcome
    expect((await outcomeOf([chunk({ content: "半" })])).retryable).toBe(true)
    expect((await outcomeOf([finish("insufficient_system_resource"), { data: "[DONE]" }])).retryable).toBe(
      true,
    )
    expect((await outcomeOf([finish("content_filter"), { data: "[DONE]" }])).retryable).toBe(false)
    expect((await outcomeOf([errFrame({ code: "rate_limit_exceeded", message: "slow" })])).retryable).toBe(
      true,
    )
    expect((await outcomeOf([errFrame({ type: "server_error", message: "boom" })])).retryable).toBe(true)
    expect((await outcomeOf([errFrame({ code: "insufficient_quota", message: "q" })])).retryable).toBe(false)
    expect((await outcomeOf([errFrame({ code: "invalid_api_key", message: "k" })])).retryable).toBe(false)
    // 判不出：中转站的数字码、没见过的码、服务端中止——不给，交 core 兜底
    expect("retryable" in (await outcomeOf([errFrame({ code: 503, message: "busy" })]))).toBe(false)
    expect("retryable" in (await outcomeOf([errFrame({ code: "weird", message: "x" })]))).toBe(false)
    expect("retryable" in (await outcomeOf([finish("aborted"), { data: "[DONE]" }]))).toBe(false)
    expect("retryable" in (await outcomeOf([chunk({ content: "a" }), finish("stop")]))).toBe(false)

    const msgs = [chunk({ content: "半" }), chunk({ content: "截" })]
    const timedOut = await consume(iter(msgs, { throwAfter: 1 }), { timedOut: () => true, timeoutMs: 5 })
    expect(timedOut.outcome.retryable).toBe(true)
    // 读流中途抛错：不沿用"流没收尾 → true"，错误对象已丢只剩文案，交 core 兜底
    const net = await consume(iter(msgs, { throwAfter: 1 }), {})
    expect("retryable" in net.outcome).toBe(false)
    const aborted = new AbortController()
    aborted.abort()
    const a = await consume(iter(msgs, { throwAfter: 1 }), { signal: aborted.signal })
    expect(a.outcome.stopReason).toBe("aborted")
    expect("retryable" in a.outcome).toBe(false)
  })

  it("读流中途出错：先交出部分草稿，宿主中止判 aborted、超时判 error(timed out)、其它按错误文案（带 cause.code）", async () => {
    const msgs = [chunk({ content: "半" }), chunk({ content: "截" }), finish("stop")]
    // 宿主中止：fetch 的流读取会以 AbortError 拒绝，这里用抛错模拟
    const aborted = new AbortController()
    aborted.abort()
    const a = await consume(
      iter(msgs, { throwAfter: 1, error: new DOMException("The operation was aborted.", "AbortError") }),
      { signal: aborted.signal },
    )
    expect(a.outcome.stopReason).toBe("aborted")
    expect(a.drafts).toHaveLength(1)

    const t = await consume(iter(msgs, { throwAfter: 1 }), { timedOut: () => true, timeoutMs: 5 })
    expect(t.outcome.stopReason).toBe("error")
    expect(t.outcome.errorMessage).toContain("timed out: no data for 5ms")
    expect(t.drafts).toEqual([
      { type: "core.model_text", actor: "model", payload: { text: "半" }, replay: origin },
    ])

    const net = await consume(
      iter(msgs, {
        throwAfter: 1,
        error: Object.assign(new Error("fetch failed"), { cause: { code: "ECONNRESET" } }),
      }),
      {},
    )
    expect(net.outcome).toMatchObject({ stopReason: "error", errorMessage: "fetch failed (ECONNRESET)" })
  })
})

async function consume(
  messages: AsyncIterable<SseMessage>,
  extra: Partial<Parameters<typeof consumeChatStream>[0]>,
) {
  const drafts: CoreEventDraft[] = []
  const gen = consumeChatStream({ messages, origin, ...extra })
  let r = await gen.next()
  while (!r.done) {
    drafts.push(r.value)
    r = await gen.next()
  }
  return { drafts, outcome: r.value }
}

describe("usageOf", () => {
  it("input 是未命中数（prompt − cached）；cached 为 0 不写 cacheRead；DeepSeek 原生字段兜底", () => {
    expect(usageOf({ prompt_tokens: 10, completion_tokens: 2 })).toEqual({ input: 10, output: 2 })
    expect(usageOf({ prompt_tokens: 10, completion_tokens: 2, prompt_cache_hit_tokens: 4 })).toEqual({
      input: 6,
      output: 2,
      cacheRead: 4,
    })
    expect(usageOf(undefined)).toEqual({ input: 0, output: 0 })
  })
})
