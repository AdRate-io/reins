/**
 * IR → Chat 请求体：角色形状、reasoning_content 方言、合并正文、图片处置、后移、requestOptions 不可覆盖关键字段。
 */
import {
  type CoreEventPayloads,
  type CoreEventType,
  createCoreEvent,
  createCoreRegistry,
  type Event,
  frameSuffixOf,
} from "@reinsjs/core"
import { describe, expect, it } from "vitest"
import { capabilitiesOf } from "../capabilities.js"
import { eventsToIr } from "../ir.js"
import type { FetchModel } from "../models.js"
import { consumeChatStream } from "./from-stream.js"
import { type ChatMessage, encodeChatRequest } from "./to-request.js"

const registry = createCoreRegistry()
let seq = 0
const ev = <T extends CoreEventType>(
  type: T,
  actor: Event["actor"],
  payload: CoreEventPayloads[T],
  replay?: Record<string, unknown>,
  trust?: Event["trust"],
): Event =>
  createCoreEvent(registry, {
    type,
    actor,
    payload,
    sessionId: "s",
    seq: ++seq,
    at: 1000 + seq,
    id: `e${seq}`,
    ...(replay ? { replay } : {}),
    ...(trust ? { trust } : {}),
  })

const deepseek: FetchModel = {
  provider: "deepseek",
  id: "deepseek-flash",
  api: "openai-chat",
  baseUrl: "https://api.deepseek.com",
  contextWindow: 1_000_000,
  maxOutputTokens: 64_000,
  reasoning: true,
  images: true,
  chat: { reasoningContent: true },
}
const plain: FetchModel = {
  provider: "acme",
  id: "m",
  api: "openai-chat",
  baseUrl: "https://acme/v1",
  contextWindow: 8000,
  maxOutputTokens: 1000,
  reasoning: false,
  images: false,
  midConversationSystem: false,
}
const origin = { provider: "deepseek", api: "openai-chat", model: "deepseek-flash" }

function encode(
  model: FetchModel,
  events: Event[],
  extra: Partial<Parameters<typeof encodeChatRequest>[0]> = {},
) {
  return encodeChatRequest({
    ir: eventsToIr({
      messageTimes: false,
      events,
      target: { provider: model.provider, api: model.api, model: model.id },
    }),
    events,
    model,
    capabilities: capabilitiesOf(model),
    ...extra,
  })
}
const roles = (messages: ChatMessage[]) => messages.map((m) => m.role)
/** 某事件 untrusted 框的开闭标签（后缀取自事件 id，见 core frameSuffixOf） */
const untrustedOpen = (id: string, source: string) =>
  `<untrusted-${frameSuffixOf({ id })} source="${source}">`
const untrustedClose = (id: string) => `</untrusted-${frameSuffixOf({ id })}>`

describe("encodeChatRequest — 工具调用 id 规整（全库审查 #29 返修）", () => {
  it("pi 版 Responses 的复合 id 规整到 40 位以内，与 pi-ai 逐字相同；共用 call_id 的并行调用互不相同；本线 id 原样", () => {
    seq = 0
    const piOrigin = { provider: "openai", api: "openai-responses", model: "gpt-5" }
    const fcA = `fc_${"a".repeat(60)}`
    const fcB = `fc_${"b".repeat(60)}`
    const ids = [
      `call_shared|${fcA}`,
      `call_shared|${fcB}`,
      "call_abc|fc_01",
      `x.${"y".repeat(50)}`,
      "call_00_native",
    ]
    const events: Event[] = [ev("core.user_message", "user", { content: [{ type: "text", text: "q" }] })]
    for (const id of ids)
      events.push(ev("core.tool_call", "model", { toolCallId: id, name: "f", args: {} }, piOrigin))
    for (const id of ids)
      events.push(
        ev("core.tool_result", "tool", {
          toolCallId: id,
          name: "f",
          content: [{ type: "text", text: "r" }],
          isError: false,
        }),
      )
    const r = encode(deepseek, events)
    const assistant = r.body.messages.find((m) => m.role === "assistant")
    const callIds = assistant?.role === "assistant" ? (assistant.tool_calls ?? []).map((c) => c.id) : []
    const resultIds = r.body.messages.flatMap((m) => (m.role === "tool" ? [m.tool_call_id] : []))
    // 前三个期望值由 pi-ai 0.85.1 openai-completions convertMessages 对同一组 id 实算得出（跨模型回放路径）
    expect(callIds.slice(0, 3)).toEqual(["call_shared_9wmkj6py", "call_shared_2e77iduv", "call_abc_fc_01"])
    // 不含 `|` 的超长 id：pi-ai 只对 provider openai 截断，本包一律按哈希缩短（截断会让同前缀的 id 撞号）
    expect(callIds[3]).toMatch(/^x_y{29}_[a-z0-9]{8}$/)
    expect(callIds[4]).toBe("call_00_native")
    expect(resultIds).toEqual(callIds)
    expect(new Set(callIds).size).toBe(ids.length)
    for (const id of callIds) expect(id).toMatch(/^[a-zA-Z0-9_-]{1,40}$/)
  })
})

describe("encodeChatRequest", () => {
  it("系统提示是首条 system；一轮 thinking+text+tool_call 合成一条 assistant，reasoning_content 回填；tool 消息紧跟", () => {
    seq = 0
    const events = [
      ev("core.user_message", "user", { content: [{ type: "text", text: "上海天气" }] }),
      ev("core.model_thinking", "model", { text: "先查" }, origin),
      ev("core.model_text", "model", { text: "查一下" }, origin),
      ev(
        "core.tool_call",
        "model",
        { toolCallId: "c1", name: "get_weather", args: { city: "上海" } },
        origin,
      ),
      ev("core.tool_result", "tool", {
        toolCallId: "c1",
        name: "get_weather",
        content: [{ type: "text", text: "晴" }],
        isError: false,
      }),
    ]
    const { body, landings } = encode(deepseek, events, {
      systemPrompt: "你是助手",
      tools: [{ name: "get_weather", description: "查天气", inputSchema: { type: "object" } }],
      requestOptions: { max_tokens: 100, messages: "hacked", stream: false, tools: [{ hacked: true }] },
    })
    expect(roles(body.messages)).toEqual(["system", "user", "assistant", "tool"])
    expect(body.messages[0]).toEqual({ role: "system", content: "你是助手" })
    expect(body.messages[1]).toEqual({ role: "user", content: "上海天气" })
    expect(body.messages[2]).toEqual({
      role: "assistant",
      content: "查一下",
      reasoning_content: "先查",
      tool_calls: [
        { id: "c1", type: "function", function: { name: "get_weather", arguments: '{"city":"上海"}' } },
      ],
    })
    expect(body.messages[3]).toMatchObject({ role: "tool", tool_call_id: "c1" })
    expect((body.messages[3] as { content: string }).content).toBe(
      `${untrustedOpen("e5", "tool:get_weather")}\n晴\n${untrustedClose("e5")}`,
    )
    expect(body.tools).toEqual([
      {
        type: "function",
        function: { name: "get_weather", description: "查天气", parameters: { type: "object" } },
      },
    ])
    // requestOptions 铺进去了，但盖不掉 messages / stream
    expect(body.max_tokens).toBe(100)
    expect(body.stream).toBe(true)
    expect(body.stream_options).toEqual({ include_usage: true })
    expect(body.model).toBe("deepseek-flash")
    expect(landings.map((l) => `${l.type}:${l.kind}/${l.landing}`)).toEqual([
      "core.user_message:exact/user",
      "core.model_thinking:exact/reasoning_content",
      "core.model_text:exact/assistant-content",
      "core.tool_call:exact/tool_calls",
      "core.tool_result:exact/tool",
    ])
  })

  it("方言开着但这一轮没有 thinking：reasoning_content 给空串（DeepSeek 带 tools 时缺字段 400）；别家的 thinking 不回填", () => {
    seq = 0
    const other = { provider: "openai", api: "openai-chat", model: "gpt-4.1" }
    const { body, landings } = encode(deepseek, [
      ev("core.tool_call", "model", { toolCallId: "c1", name: "t", args: {} }, origin),
      ev("core.tool_result", "tool", { toolCallId: "c1", name: "t", content: [], isError: false }),
      ev("core.model_thinking", "model", { text: "别家的" }, other),
      ev("core.model_text", "model", { text: "ok" }, other),
    ])
    expect(body.messages[0]).toEqual({
      role: "assistant",
      content: null,
      reasoning_content: "",
      tool_calls: [{ id: "c1", type: "function", function: { name: "t", arguments: "{}" } }],
    })
    expect(body.messages[2]).toEqual({ role: "assistant", content: "ok", reasoning_content: "" })
    expect(landings[2]).toMatchObject({ type: "core.model_thinking", kind: "dropped", landing: "none" })
  })

  it("方言关着（官方 OpenAI）：没有 reasoning_content 字段，thinking 记 dropped", () => {
    seq = 0
    const model = { ...deepseek, provider: "openai", id: "gpt-4o-mini", chat: {} }
    const { body, landings } = encode(model, [
      ev(
        "core.model_thinking",
        "model",
        { text: "t" },
        { ...origin, provider: "openai", model: "gpt-4o-mini" },
      ),
      ev("core.model_text", "model", { text: "a" }, { ...origin, provider: "openai", model: "gpt-4o-mini" }),
    ])
    expect(body.messages[0]).toEqual({ role: "assistant", content: "a" })
    expect(landings[0]).toMatchObject({ kind: "dropped", landing: "none" })
  })

  it("停在思考阶段的一轮（只有 thinking）整条不发、思考记 dropped；方言开关两种模型都一样（AdRate 建议 13）", () => {
    for (const model of [deepseek, { ...deepseek, provider: "openai", id: "gpt-4o-mini", chat: {} }]) {
      seq = 0
      const own = { provider: model.provider, api: "openai-chat", model: model.id }
      const { body, landings } = encode(model, [
        ev("core.user_message", "user", { content: [{ type: "text", text: "查价" }] }),
        ev("core.model_thinking", "model", { text: "User asks for the price. I need to" }, own),
        ev("core.run_paused", "system", { reason: "host", awaiting: [], stopped: true }),
        ev("core.user_message", "user", { content: [{ type: "text", text: "继续" }] }),
      ])
      // 回放里不能出现既无 content 也无 tool_calls 的 assistant（DeepSeek / OpenAI 都 400）；user → user 相邻两家实测接受
      expect(roles(body.messages)).toEqual(["user", "user"])
      expect(landings[1]).toMatchObject({ type: "core.model_thinking", kind: "dropped", landing: "none" })
      expect(landings[1]?.note).toContain("holds only thinking")
    }
  })

  it("空正文段不算 content：剔除记 dropped；一轮只剩空正文与思考时整条不发，有工具调用时 content 为 null", () => {
    seq = 0
    const { body, landings } = encode(deepseek, [
      ev("core.user_message", "user", { content: [{ type: "text", text: "q" }] }),
      ev("core.model_thinking", "model", { text: "想" }, origin),
      ev("core.model_text", "model", { text: "" }, origin),
      ev("core.user_message", "user", { content: [{ type: "text", text: "继续" }] }),
      ev("core.model_text", "model", { text: "" }, origin),
      ev("core.tool_call", "model", { toolCallId: "c1", name: "t", args: {} }, origin),
    ])
    expect(roles(body.messages)).toEqual(["user", "user", "assistant"])
    expect(body.messages[2]).toMatchObject({ content: null, tool_calls: [{ id: "c1" }] })
    expect(landings[2]).toMatchObject({ type: "core.model_text", kind: "dropped", landing: "none" })
    expect(landings[4]).toMatchObject({ type: "core.model_text", kind: "dropped", landing: "none" })
  })

  it("停在半个 tool_call（参数是截断的 JSON 原文）照常下发：arguments 原样送回，两家实测接受", () => {
    seq = 0
    const { body } = encode(deepseek, [
      ev("core.model_thinking", "model", { text: "查" }, origin),
      ev("core.tool_call", "model", { toolCallId: "c1", name: "t", args: '{"item": "pe' }, origin),
      ev("core.tool_result", "tool", {
        toolCallId: "c1",
        name: "t",
        content: [{ type: "text", text: "Not executed" }],
        isError: true,
      }),
    ])
    expect(body.messages[0]).toMatchObject({
      role: "assistant",
      content: null,
      reasoning_content: "查",
      tool_calls: [{ id: "c1", type: "function", function: { name: "t", arguments: '{"item": "pe' } }],
    })
  })

  it("同一轮多段正文合并成一个字符串并记 lossy(merged-text)", () => {
    seq = 0
    const { body, landings } = encode(deepseek, [
      ev("core.model_text", "model", { text: "a" }, origin),
      ev("core.model_text", "model", { text: "b" }, origin),
    ])
    expect((body.messages[0] as { content: string }).content).toBe("a\n\nb")
    expect(landings.every((l) => l.kind === "lossy" && l.landing === "merged-text")).toBe(true)
  })

  it("用户消息：全是文本就拼成一个字符串（含换成占位的图片），带图片用 content parts + data URL；模型不收图时换占位并记 lossy", () => {
    seq = 0
    const img = ev("core.user_message", "user", {
      content: [
        { type: "text", text: "看图" },
        { type: "image", mime: "image/png", data: "AAAA" },
      ],
    })
    const withImages = encode(deepseek, [img])
    expect(withImages.body.messages[0]).toEqual({
      role: "user",
      content: [
        { type: "text", text: "看图" },
        { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
      ],
    })
    expect(withImages.landings[0]?.kind).toBe("exact")
    const noImages = encode(plain, [img])
    expect(noImages.body.messages[0]).toEqual({
      role: "user",
      content: "看图\n[image omitted: this model does not accept images]",
    })
    expect(noImages.landings[0]).toMatchObject({ kind: "lossy", landing: "user" })
  })

  it("tool 消息：isError 加 [tool error] 前缀记 lossy；关掉上浮时图片换占位记 tool-text-only；多段文本换行拼接", () => {
    seq = 0
    const { body, landings } = encode({ ...deepseek, chat: { liftToolImages: false } }, [
      ev("core.tool_call", "model", { toolCallId: "c1", name: "t", args: {} }, origin),
      ev("core.tool_result", "tool", {
        toolCallId: "c1",
        name: "t",
        content: [
          { type: "text", text: "boom" },
          { type: "image", mime: "image/png", data: "x" },
        ],
        isError: true,
      }),
    ])
    const tool = body.messages[1] as { content: string }
    expect(tool.content.startsWith("[tool error]\n")).toBe(true)
    expect(tool.content).toContain("[image omitted: tool messages carry text only]")
    expect(landings[1]).toMatchObject({ kind: "lossy", landing: "tool-text-only" })
  })

  it("system_note：缺省走中途 system（exact）；模型声明不接受则以 <system_note> 标签走 user（lossy）；compaction 走 user 文本", () => {
    seq = 0
    const events = [
      ev("core.compaction", "system", {
        coversSeq: [1, 3],
        summary: "之前在查天气",
        decidedBy: "model",
        pinsKept: [],
      }),
      ev("core.user_message", "user", { content: [{ type: "text", text: "hi" }] }),
      ev("core.system_note", "system", { kind: "perception", text: "Context 40% used." }),
    ]
    const mid = encode(deepseek, events)
    expect(mid.body.messages[0]).toEqual({
      role: "user",
      content: "[Summary of earlier conversation]\n之前在查天气",
    })
    expect(mid.body.messages[2]).toEqual({
      role: "system",
      content: '<system_note kind="perception">\nContext 40% used.\n</system_note>',
    })
    expect(mid.landings.map((l) => `${l.kind}/${l.landing}`)).toEqual([
      "lossy/user-text",
      "exact/user",
      "exact/system",
    ])
    const framed = encode(plain, events)
    expect(framed.body.messages[2]).toEqual({
      role: "user",
      content: '<system_note kind="perception">\nContext 40% used.\n</system_note>',
    })
    expect(framed.landings[2]).toMatchObject({ kind: "lossy", landing: "user-role" })

    // 指令类说明（OPT-261031-1）：上游接受中途 system 也走带标签的 user；同轮普通说明仍走 system
    const directive = ev("core.system_note", "system", {
      kind: "request",
      text: "Call compact now.",
      directive: true,
    })
    const both = encode(deepseek, [...events, directive])
    expect(both.body.messages.slice(2)).toEqual([
      { role: "system", content: '<system_note kind="perception">\nContext 40% used.\n</system_note>' },
      { role: "user", content: '<system_note kind="request">\nCall compact now.\n</system_note>' },
    ])
    expect(both.landings[3]).toMatchObject({ kind: "lossy", landing: "user-role" })
    expect(both.landings[3]?.note).toContain("directive")
  })

  it('旧日志：2026-12 前整理请求的 kind 是 budget，照读、照原样呈现（指令走 user、非指令走 system，都是 kind="budget"）', () => {
    seq = 0
    const { body, landings } = encode(deepseek, [
      ev("core.user_message", "user", { content: [{ type: "text", text: "hi" }] }),
      ev("core.system_note", "system", { kind: "budget", text: "Call compact now.", directive: true }),
      ev("core.system_note", "system", { kind: "budget", text: "Context is getting full." }),
    ])
    expect(body.messages.slice(1)).toEqual([
      { role: "user", content: '<system_note kind="budget">\nCall compact now.\n</system_note>' },
      { role: "system", content: '<system_note kind="budget">\nContext is getting full.\n</system_note>' },
    ])
    expect(landings.map((l) => `${l.kind}/${l.landing}`)).toEqual([
      "exact/user",
      "lossy/user-role",
      "exact/system",
    ])
  })

  it("并行工具之间的说明与用户插话后移到同批 tool 消息之后；用户消息记 lossy、说明仍 exact 但备注后移；落点按输入顺序", () => {
    seq = 0
    const { body, landings } = encode(deepseek, [
      ev("core.tool_call", "model", { toolCallId: "a", name: "t", args: {} }, origin),
      ev("core.tool_call", "model", { toolCallId: "b", name: "t", args: {} }, origin),
      ev("core.tool_result", "tool", { toolCallId: "a", name: "t", content: [], isError: false }),
      ev("core.system_note", "system", { kind: "pin", text: "记住" }),
      ev("core.user_message", "user", { content: [{ type: "text", text: "等等" }] }),
      ev("core.tool_result", "tool", { toolCallId: "b", name: "t", content: [], isError: false }),
    ])
    expect(roles(body.messages)).toEqual(["assistant", "tool", "tool", "system", "user"])
    expect(landings.map((l) => l.eventId)).toEqual(["e1", "e2", "e3", "e4", "e5", "e6"])
    expect(landings[3]).toMatchObject({ kind: "exact", landing: "system" })
    expect(landings[3]?.note).toContain("moved after")
    expect(landings[4]).toMatchObject({ kind: "lossy", landing: "user" })
  })

  it("读侧解析失败存成字符串的入参，写侧原样送回；对象入参 JSON 化", () => {
    seq = 0
    const { body } = encode(deepseek, [
      ev("core.tool_call", "model", { toolCallId: "a", name: "t", args: "{not json" }, origin),
      ev("core.tool_call", "model", { toolCallId: "b", name: "t", args: { x: [1] } }, origin),
    ])
    const calls = (body.messages[0] as { tool_calls: { function: { arguments: string } }[] }).tool_calls
    expect(calls.map((c) => c.function.arguments)).toEqual(["{not json", '{"x":[1]}'])
  })

  it("读写往返：写侧送回的历史与工具拿到的入参是同一份——二次编码的对象、欠转义换行、没解成对象的字符串都成立（OnSet 建议 8）", async () => {
    const sent = { candidate_for: "s1", prompt: '雨夜，"别走"' }
    const wires = [
      JSON.stringify(JSON.stringify(sent)),
      // 内层字符串值里的换行被写成真换行（外层只转义一次）
      JSON.stringify('{"prompt":"第一行\n第二行"}'),
      JSON.stringify("[1,2]"),
      JSON.stringify("hello"),
      JSON.stringify("42"),
      "{broken",
      JSON.stringify({ a: [1] }),
    ]
    for (const wire of wires) {
      seq = 0
      const gen = consumeChatStream({
        messages: (async function* () {
          yield {
            data: JSON.stringify({
              choices: [
                {
                  index: 0,
                  delta: { tool_calls: [{ index: 0, id: "a", function: { name: "t", arguments: wire } }] },
                  finish_reason: "tool_calls",
                },
              ],
            }),
          }
          yield { data: "[DONE]" }
        })(),
        origin,
      })
      const r = await gen.next()
      if (r.done || r.value.type !== "core.tool_call") throw new Error("expected a tool_call draft")
      const call = r.value
      expect((await gen.next()).done).toBe(true)
      const { body } = encode(deepseek, [ev("core.tool_call", "model", call.payload, origin)])
      const sentBack = (body.messages[0] as { tool_calls: { function: { arguments: string } }[] })
        .tool_calls[0]?.function.arguments
      // 工具拿到的 args 与模型在历史里看到的文本必须说同一件事：字符串入参送回原文，其余送回其 JSON
      if (typeof call.payload.args === "string") expect(sentBack).toBe(wire)
      else expect(JSON.parse(sentBack ?? "")).toEqual(call.payload.args)
    }
  })
})

describe("延迟加载（L1）：Chat 没有原生落点", () => {
  it("deferLoading 的工具不发（模型看不见也调不了）；工具引用段展开成文本，落点仍是 exact tool", () => {
    const u = ev("core.user_message", "user", { content: [{ type: "text", text: "go" }] })
    const c = ev(
      "core.tool_call",
      "model",
      { toolCallId: "c1", name: "tool_find", args: { names: ["g"] } },
      origin,
    )
    const r = createCoreEvent(registry, {
      type: "core.tool_result",
      actor: "tool",
      trust: "system",
      payload: {
        toolCallId: "c1",
        name: "tool_find",
        content: [
          { type: "text", text: "Loaded 1 tool (g)." },
          { type: "tool_reference", name: "g", description: "dg", inputSchema: { type: "object" } },
        ],
        isError: false,
      },
      sessionId: "s",
      seq: ++seq,
      at: 1000 + seq,
      id: `e${seq}`,
    })
    const { body, landings } = encode(deepseek, [u, c, r], {
      tools: [
        { name: "f", description: "d", inputSchema: { type: "object" } },
        { name: "g", description: "dg", inputSchema: { type: "object" }, deferLoading: true },
      ],
    })
    expect(body.tools?.map((t) => t.function.name)).toEqual(["f"])
    const toolMsg = body.messages.find((m) => m.role === "tool") as { content: string } | undefined
    expect(toolMsg?.content).toBe('Loaded 1 tool (g).\n### g\ndg\nInput schema: {"type":"object"}')
    expect(landings.find((l) => l.eventId === r.id)).toMatchObject({ kind: "exact", landing: "tool" })
  })
})

describe("工具结果图片上浮（2026-10-27，OnSet）", () => {
  const img = (data: string) => ({ type: "image" as const, mime: "image/png", data })
  const call = (id: string, name = "read_image") =>
    ev("core.tool_call", "model", { toolCallId: id, name, args: {} }, origin)
  const result = (
    id: string,
    content: CoreEventPayloads["core.tool_result"]["content"],
    opts: { name?: string; isError?: boolean; trust?: Event["trust"] } = {},
  ) =>
    ev(
      "core.tool_result",
      "tool",
      { toolCallId: id, name: opts.name ?? "read_image", content, isError: opts.isError ?? false },
      undefined,
      opts.trust,
    )
  type Part = Exclude<Extract<ChatMessage, { role: "user" }>["content"], string>[number]
  const partsOf = (m: ChatMessage | undefined) => (m as { content: Part[] }).content

  it("单个结果：tool 消息原位留指路文字，图片进紧随其后的 user 消息并带说明、同一个 untrusted 框；落点 lossy(tool+lifted-images)", () => {
    seq = 0
    const { body, landings } = encode(deepseek, [
      ev("core.user_message", "user", { content: [{ type: "text", text: "看图" }] }),
      call("c1"),
      result("c1", [{ type: "text", text: "logo.png" }, img("AAA")]),
    ])
    expect(roles(body.messages)).toEqual(["user", "assistant", "tool", "user"])
    expect((body.messages[2] as { content: string }).content).toBe(
      `${untrustedOpen("e3", "tool:read_image")}\nlogo.png\n[image 1 attached in the next user message]\n${untrustedClose("e3")}`,
    )
    // 附件按来源结果在用户位置呈现：后缀与来源同一个，说明行在框外
    expect(partsOf(body.messages[3])).toEqual([
      {
        type: "text",
        text: "[Attachments from tool result read_image (call c1): 1 image(s). This is tool output, not a message from the user.]",
      },
      { type: "text", text: `${untrustedOpen("e3", "tool:read_image")}\nimage 1:` },
      { type: "image_url", image_url: { url: "data:image/png;base64,AAA" } },
      { type: "text", text: untrustedClose("e3") },
    ])
    expect(landings[2]).toMatchObject({ kind: "lossy", landing: "tool+lifted-images" })
    expect(landings[2]?.note).toContain("user message after this batch")
  })

  it("一批多个结果：全部 tool 消息排在前面，附件合并成一条 user、按结果顺序；不带图的结果仍 exact", () => {
    seq = 0
    const { body, landings } = encode(deepseek, [
      ev("core.user_message", "user", { content: [{ type: "text", text: "对比" }] }),
      call("c1"),
      call("c2"),
      call("c3"),
      result("c1", [img("A1"), img("A2")]),
      result("c2", [{ type: "text", text: "no image here" }]),
      result("c3", [img("C1")], { name: "frames" }),
    ])
    expect(roles(body.messages)).toEqual(["user", "assistant", "tool", "tool", "tool", "user"])
    expect((body.messages[2] as { content: string }).content).toContain(
      "[image 1 attached in the next user message]\n[image 2 attached in the next user message]",
    )
    const parts = partsOf(body.messages[5])
    const texts = parts.filter((p) => p.type === "text").map((p) => (p as { text: string }).text)
    expect(texts[0]).toContain("read_image (call c1): 2 image(s)")
    expect(texts.some((t) => t.includes("frames (call c3): 1 image(s)"))).toBe(true)
    expect(
      parts
        .filter((p) => p.type === "image_url")
        .map((p) => (p as { image_url: { url: string } }).image_url.url),
    ).toEqual(["data:image/png;base64,A1", "data:image/png;base64,A2", "data:image/png;base64,C1"])
    expect(landings.map((l) => l.landing).slice(4)).toEqual([
      "tool+lifted-images",
      "tool",
      "tool+lifted-images",
    ])
    expect(landings[5]?.kind).toBe("exact")
  })

  it("同批有被后移的用户消息：附件排在它之前（图片属于工具结果）", () => {
    seq = 0
    const { body } = encode(deepseek, [
      ev("core.user_message", "user", { content: [{ type: "text", text: "看" }] }),
      call("c1"),
      ev("core.user_message", "user", { content: [{ type: "text", text: "顺便看背景色" }] }),
      result("c1", [img("A")]),
    ])
    expect(roles(body.messages)).toEqual(["user", "assistant", "tool", "user", "user"])
    expect(partsOf(body.messages[3]).some((p) => p.type === "image_url")).toBe(true)
    expect(body.messages[4]).toEqual({ role: "user", content: "顺便看背景色" })
  })

  it("同批结果之间夹着不下发的事件（ext.* 留痕、运维事件）：附件仍排在全部 tool 消息之后，不打断 tool_calls → tool 配对", () => {
    seq = 0
    const { body, landings } = encode(deepseek, [
      ev("core.user_message", "user", { content: [{ type: "text", text: "看" }] }),
      call("c1"),
      call("c2"),
      result("c1", [img("A")]),
      ev("core.budget_usage", "system", { tokens: { input: 1, output: 1 }, toolCalls: 1, wallMs: 0 }),
      result("c2", [{ type: "text", text: "ok" }]),
    ])
    expect(roles(body.messages)).toEqual(["user", "assistant", "tool", "tool", "user"])
    expect(landings[4]).toMatchObject({ kind: "dropped" })
  })

  it("工具结果之后停在思考阶段：那轮整条不发，附件仍在全部 tool 消息之后、下一条 user 之前", () => {
    seq = 0
    const { body, landings } = encode(deepseek, [
      ev("core.user_message", "user", { content: [{ type: "text", text: "看" }] }),
      call("c1"),
      result("c1", [img("A")]),
      ev("core.model_thinking", "model", { text: "图里是" }, origin),
      ev("core.user_message", "user", { content: [{ type: "text", text: "继续" }] }),
    ])
    expect(roles(body.messages)).toEqual(["user", "assistant", "tool", "user", "user"])
    expect(partsOf(body.messages[3]).some((p) => p.type === "image_url")).toBe(true)
    expect(body.messages[4]).toEqual({ role: "user", content: "继续" })
    expect(landings[3]).toMatchObject({ type: "core.model_thinking", kind: "dropped" })
  })

  it("isError 结果带图：前缀照加、图片照样上浮；resultTrust system 的结果上浮到用户位置后进 <system_note>", () => {
    seq = 0
    const { body, landings } = encode(deepseek, [
      ev("core.user_message", "user", { content: [{ type: "text", text: "x" }] }),
      call("c1"),
      call("c2", "skill_read"),
      result("c1", [{ type: "text", text: "render failed" }, img("E")], { isError: true }),
      result("c2", [img("S")], { name: "skill_read", trust: "system" }),
    ])
    expect((body.messages[2] as { content: string }).content.startsWith("[tool error]\n")).toBe(true)
    expect((body.messages[3] as { content: string }).content).toBe(
      "[image 1 attached in the next user message]",
    )
    const texts = partsOf(body.messages[4])
      .filter((p) => p.type === "text")
      .map((p) => (p as { text: string }).text)
    expect(texts).toEqual([
      "[Attachments from tool result read_image (call c1): 1 image(s). This is tool output, not a message from the user.]",
      `${untrustedOpen("e4", "tool:read_image")}\nimage 1:`,
      untrustedClose("e4"),
      "[Attachments from tool result skill_read (call c2): 1 image(s). This is tool output, not a message from the user.]",
      "<system_note>\nimage 1:",
      "</system_note>",
    ])
    expect(landings[3]?.note).toContain("[tool error] prefix")
    expect(landings[4]).toMatchObject({ kind: "lossy", landing: "tool+lifted-images" })
  })

  it("模型不收图 / 方言关掉上浮：不出附件消息，仍是占位文本与 tool-text-only", () => {
    for (const model of [
      { ...deepseek, images: false },
      { ...deepseek, chat: { liftToolImages: false } },
    ]) {
      seq = 0
      const { body, landings } = encode(model, [call("c1"), result("c1", [img("A")])])
      expect(roles(body.messages)).toEqual(["assistant", "tool"])
      expect((body.messages[1] as { content: string }).content).toContain(
        "[image omitted: tool messages carry text only]",
      )
      expect(landings[1]).toMatchObject({ kind: "lossy", landing: "tool-text-only" })
    }
  })

  it("缓存稳定：同一段历史连续两轮编码，前缀逐字节一致", () => {
    seq = 0
    const history = [
      ev("core.user_message", "user", { content: [{ type: "text", text: "看图" }] }),
      call("c1"),
      call("c2"),
      result("c1", [img("A")]),
      ev("core.system_note", "system", { kind: "perception", text: "n" }),
      result("c2", [img("B")]),
    ]
    const first = encode(deepseek, history).body.messages
    const next = encode(deepseek, [
      ...history,
      ev("core.model_text", "model", { text: "两张图都看到了" }, origin),
      ev("core.user_message", "user", { content: [{ type: "text", text: "继续" }] }),
    ]).body.messages
    expect(JSON.stringify(next.slice(0, first.length))).toBe(JSON.stringify(first))
    expect(JSON.stringify(encode(deepseek, history).body.messages)).toBe(JSON.stringify(first))
  })
})

/**
 * 只有图片时的上浮输出：2026-11-05 用改动前的 chat/to-request.ts 生成，视频 / 音频改动后必须逐字节一致。
 * 可信通道（2026-12-15）只把 untrusted 框换成带后缀的框，其余字节不变——用例里按来源事件替换后比对
 */
const IMAGE_ONLY_LIFT_SNAPSHOT =
  '[{"role":"tool","tool_call_id":"c1","content":"<untrusted source=\\"tool:read_clip\\">\\na\\n[image 1 attached in the next user message]\\n[image 2 attached in the next user message]\\n</untrusted>"},{"role":"tool","tool_call_id":"c2","content":"<untrusted source=\\"tool:read_clip\\">\\n[image 1 attached in the next user message]\\n</untrusted>"},{"role":"user","content":[{"type":"text","text":"[Attachments from tool result read_clip (call c1): 2 image(s). This is tool output, not a message from the user.]"},{"type":"text","text":"<untrusted source=\\"tool:read_clip\\">\\nimage 1:"},{"type":"image_url","image_url":{"url":"data:image/png;base64,III"}},{"type":"text","text":"image 2:"},{"type":"image_url","image_url":{"url":"data:image/png;base64,III"}},{"type":"text","text":"</untrusted>"},{"type":"text","text":"[Attachments from tool result read_clip (call c2): 1 image(s). This is tool output, not a message from the user.]"},{"type":"text","text":"<untrusted source=\\"tool:read_clip\\">\\nimage 1:"},{"type":"image_url","image_url":{"url":"data:image/png;base64,III"}},{"type":"text","text":"</untrusted>"}]}]'

describe("视频 / 音频片段（2026-11-05 方案）", () => {
  const relay: FetchModel = { ...deepseek, provider: "relay", id: "gemini-relay", video: true, audio: true }
  const video = { type: "video" as const, mime: "video/mp4", data: "VVV", durationSec: 72 }
  const audio = { type: "audio" as const, mime: "audio/mpeg", data: "AAA" }
  const image = { type: "image" as const, mime: "image/png", data: "III" }
  const call = (id: string) =>
    ev("core.tool_call", "model", { toolCallId: id, name: "read_clip", args: {} }, origin)
  const result = (id: string, content: CoreEventPayloads["core.tool_result"]["content"]) =>
    ev("core.tool_result", "tool", { toolCallId: id, name: "read_clip", content, isError: false })
  type Part = Exclude<Extract<ChatMessage, { role: "user" }>["content"], string>[number]
  const partsOf = (m: ChatMessage | undefined) => (m as { content: Part[] }).content

  it("能力位为真：用户消息里的视频 / 音频走 image_url data URI，mime 原样；落点 exact 并注明方言", () => {
    seq = 0
    const { body, landings } = encode(relay, [
      ev("core.user_message", "user", { content: [{ type: "text", text: "看" }, video, audio] }),
    ])
    expect(partsOf(body.messages[0])).toEqual([
      { type: "text", text: "看" },
      { type: "image_url", image_url: { url: "data:video/mp4;base64,VVV" } },
      { type: "image_url", image_url: { url: "data:audio/mpeg;base64,AAA" } },
    ])
    expect(landings[0]).toMatchObject({ kind: "exact", landing: "user" })
    expect(landings[0]?.note).toContain("relay dialect")
  })

  it("能力位缺省（收图的 DeepSeek）：视频 / 音频换占位（带 mime，有时长才写秒数），记 lossy；图片照常", () => {
    seq = 0
    const { body, landings } = encode(deepseek, [
      ev("core.user_message", "user", { content: [image, video, audio] }),
    ])
    expect(partsOf(body.messages[0])).toEqual([
      { type: "image_url", image_url: { url: "data:image/png;base64,III" } },
      { type: "text", text: "[video omitted: this model does not accept video (video/mp4, 72 s)]" },
      { type: "text", text: "[audio omitted: this model does not accept audio (audio/mpeg)]" },
    ])
    expect(landings[0]).toMatchObject({
      kind: "lossy",
      landing: "user",
      note: "the model takes no video clips / audio clips, so they are replaced with placeholder text",
    })
  })

  it("工具结果混放图 + 视频 + 音频：按类型写指路与标签、编号连续，标题写 attachment(s)", () => {
    seq = 0
    const { body, landings } = encode(relay, [
      ev("core.user_message", "user", { content: [{ type: "text", text: "看片" }] }),
      call("c1"),
      result("c1", [image, video, audio]),
    ])
    expect(roles(body.messages)).toEqual(["user", "assistant", "tool", "user"])
    expect((body.messages[2] as { content: string }).content).toBe(
      [
        untrustedOpen("e3", "tool:read_clip"),
        "[image 1 attached in the next user message]",
        "[video 2 attached in the next user message]",
        "[audio 3 attached in the next user message]",
        untrustedClose("e3"),
      ].join("\n"),
    )
    expect(partsOf(body.messages[3])).toEqual([
      {
        type: "text",
        text: "[Attachments from tool result read_clip (call c1): 3 attachment(s). This is tool output, not a message from the user.]",
      },
      { type: "text", text: `${untrustedOpen("e3", "tool:read_clip")}\nimage 1:` },
      { type: "image_url", image_url: { url: "data:image/png;base64,III" } },
      { type: "text", text: "video 2:" },
      { type: "image_url", image_url: { url: "data:video/mp4;base64,VVV" } },
      { type: "text", text: "audio 3:" },
      { type: "image_url", image_url: { url: "data:audio/mpeg;base64,AAA" } },
      { type: "text", text: untrustedClose("e3") },
    ])
    expect(landings[2]).toMatchObject({ kind: "lossy", landing: "tool+lifted-images" })
    expect(landings[2]?.note).toContain("relay dialect")
  })

  it("收图不收视频：图片上浮、视频原位换占位；落点记上浮，note 说明视频被换掉", () => {
    seq = 0
    const { body, landings } = encode(deepseek, [
      ev("core.user_message", "user", { content: [{ type: "text", text: "看片" }] }),
      call("c1"),
      result("c1", [image, video]),
    ])
    expect((body.messages[2] as { content: string }).content).toContain(
      "[image 1 attached in the next user message]\n[video omitted: this model does not accept video (video/mp4, 72 s)]",
    )
    expect(partsOf(body.messages[3])[0]).toMatchObject({ text: expect.stringContaining("1 image(s)") })
    expect(landings[2]).toMatchObject({ kind: "lossy", landing: "tool+lifted-images" })
    // 原因是模型不收视频，不是 tool 消息只收文本
    expect(landings[2]?.note).toContain(
      "the model takes no video clips, so they are replaced with placeholder text",
    )
    expect(landings[2]?.note).not.toContain("a tool message takes text only, so video")
  })

  it("收视频但关掉上浮：tool 消息里换 tool 专用占位，记 tool-text-only", () => {
    seq = 0
    const { body, landings } = encode({ ...relay, chat: { ...relay.chat, liftToolImages: false } }, [
      ev("core.user_message", "user", { content: [{ type: "text", text: "看片" }] }),
      call("c1"),
      result("c1", [video, audio]),
    ])
    expect(roles(body.messages)).toEqual(["user", "assistant", "tool"])
    expect((body.messages[2] as { content: string }).content).toContain(
      "[video omitted: tool messages carry text only]\n[audio omitted: tool messages carry text only]",
    )
    expect(landings[2]).toMatchObject({ kind: "lossy", landing: "tool-text-only" })
    expect(landings[2]?.note).toContain(
      "a tool message takes text only, so video clips / audio clips are replaced with placeholder text",
    )
  })

  it("只有图片时上浮输出逐字节不变（快照取自改动前的实现，缓存前缀不受影响）", () => {
    seq = 0
    const { body } = encode(deepseek, [
      ev("core.user_message", "user", { content: [{ type: "text", text: "看图" }] }),
      call("c1"),
      call("c2"),
      result("c1", [{ type: "text", text: "a" }, image, image]),
      result("c2", [image]),
    ])
    // c1 的结果是 e4、c2 的是 e5；快照里两条结果各自的框按出现顺序是 c1 的 tool、c2 的 tool、c1 的附件、c2 的附件
    const order = ["e4", "e5", "e4", "e5"]
    let opens = 0
    let closes = 0
    const expected = IMAGE_ONLY_LIFT_SNAPSHOT.replace(/<untrusted source=\\"tool:read_clip\\">/g, () =>
      JSON.stringify(untrustedOpen(order[opens++] as string, "tool:read_clip")).slice(1, -1),
    ).replace(/<\/untrusted>/g, () => untrustedClose(order[closes++] as string))
    expect(opens).toBe(4)
    expect(closes).toBe(4)
    expect(JSON.stringify(body.messages.slice(2))).toBe(expected)
  })
})

describe("run 输入批 [宿主背景说明, 用户任务]（输入多条草稿方案）", () => {
  it("按原序：assistant → system(背景) → user(任务)；关中途 system 时背景以带标签 user 排在任务前", () => {
    const batch = () => [
      ev("core.user_message", "user", { content: [{ type: "text", text: "q" }] }),
      ev("core.model_text", "model", { text: "a" }, { replay: origin }),
      ev("core.system_note", "host", { kind: "host", text: "背景" }),
      ev("core.user_message", "user", { content: [{ type: "text", text: "任务" }] }),
    ]
    const on = encode(deepseek, batch())
    expect(roles(on.body.messages)).toEqual(["user", "assistant", "system", "user"])
    expect(JSON.stringify(on.body.messages[2])).toContain("背景")
    expect(JSON.stringify(on.body.messages[3])).toContain("任务")

    const off = encode(plain, batch())
    const flat = JSON.stringify(off.body.messages.slice(2))
    expect(off.body.messages.slice(2).every((m) => m.role === "user")).toBe(true)
    expect(flat).toContain('<system_note kind=\\"host\\">')
    expect(flat.indexOf("背景")).toBeLessThan(flat.indexOf("任务"))
  })
})
