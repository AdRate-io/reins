/**
 * 可信通道（2026-12-15）跨线用例：同一组事件在 Chat / Anthropic / Responses 三条线上的文本长相一致，
 * 长相按 core 呈现规则逐字推出（不照抄实现输出）；缓存前缀稳定；说明的角色只给 system 信任；`trustMarkers: false` 的语义。
 */
import {
  type ContentPart,
  type CoreEventPayloads,
  type CoreEventType,
  createCoreEvent,
  createCoreRegistry,
  type Event,
  frameSuffixOf,
  NOT_SYSTEM_TRUSTED_NOTE,
  type Provenance,
} from "@reinsjs/core"
import { describe, expect, it } from "vitest"
import type { AnthropicRequestBody } from "./anthropic/to-request.js"
import type { ChatRequestBody } from "./chat/to-request.js"
import { FetchLowering } from "./lowering.js"
import type { FetchApi, FetchModel } from "./models.js"
import type { ResponsesRequestBody } from "./responses/to-request.js"

const registry = createCoreRegistry()
const APIS: FetchApi[] = ["openai-chat", "anthropic-messages", "openai-responses"]

/** 三条线都收中途 system、收图；Responses 用非推理型号（说明走 system 角色） */
const modelOf = (api: FetchApi): FetchModel => ({
  provider: "acme",
  id: `m-${api}`,
  api,
  baseUrl: "https://acme.invalid/v1",
  contextWindow: 100_000,
  maxOutputTokens: 1000,
  reasoning: false,
  images: true,
  midConversationSystem: true,
})
const refOf = (api: FetchApi) => ({ provider: "acme", id: `m-${api}` })

function lowering(trustMarkers?: boolean) {
  return new FetchLowering({
    messageTimes: false,
    apiKey: () => "k",
    models: APIS.map(modelOf),
    ...(trustMarkers !== undefined ? { trustMarkers } : {}),
  })
}

interface Spec<T extends CoreEventType> {
  type: T
  id: string
  actor: Event["actor"]
  payload: CoreEventPayloads[T]
  trust?: Event["trust"]
  provenance?: Provenance
}

/** 事件工厂：seq / at 按出现顺序给，sessionId 可换（模拟 fork 复制来的历史：id 不变、会话不同） */
function build(specs: Spec<CoreEventType>[], sessionId = "s1"): Event[] {
  return specs.map((s, i) =>
    createCoreEvent(registry, {
      type: s.type,
      actor: s.actor,
      payload: s.payload as never,
      sessionId,
      seq: i + 1,
      at: 1000 + i,
      id: s.id,
      ...(s.trust ? { trust: s.trust } : {}),
      ...(s.provenance ? { provenance: s.provenance } : {}),
    }),
  )
}

const spec = <T extends CoreEventType>(s: Spec<T>) => s as unknown as Spec<CoreEventType>

/** 一组带各档信任的事件（方案 §5 步骤 3 列的六种）；模型事件不带 replay，来源按目标模型算 */
function specs(): Spec<CoreEventType>[] {
  return [
    // trust model 的 compact 摘要：长相与改动前逐字节一致（不加框）
    spec({
      type: "core.compaction",
      id: "ev-compact",
      actor: "model",
      trust: "model",
      payload: { coversSeq: [1, 1], summary: "Earlier we discussed Q3.", decidedBy: "model", pinsKept: [] },
    }),
    spec({
      type: "core.user_message",
      id: "ev-user",
      actor: "user",
      payload: { content: [{ type: "text", text: "go" }] },
    }),
    // 模型写的 pin
    spec({
      type: "core.system_note",
      id: "ev-pin",
      actor: "model",
      trust: "model",
      payload: { kind: "pin", text: "Keep replies short." },
    }),
    // 缺省 untrusted 的记忆索引
    spec({
      type: "core.system_note",
      id: "ev-index",
      actor: "system",
      trust: "untrusted",
      provenance: { source: "memory.index" },
      payload: { kind: "pin", text: "- /memories/q3.md: Q3 numbers" },
    }),
    spec({
      type: "core.tool_call",
      id: "ev-call",
      actor: "model",
      payload: { toolCallId: "c1", name: "web_fetch", args: { url: "https://x" } },
    }),
    // 循环停止结果：框架的话，trust system、isError
    spec({
      type: "core.tool_result",
      id: "ev-stop",
      actor: "tool",
      trust: "system",
      payload: {
        toolCallId: "c1",
        name: "web_fetch",
        content: [{ type: "text", text: "Stopped by the user before this call finished." }],
        isError: true,
      },
    }),
    // 分支回复三段：框架通知（system）、分支原话（事件下限 untrusted）、截断说明（system）
    spec({
      type: "core.user_message",
      id: "ev-reply",
      actor: "system",
      trust: "untrusted",
      provenance: { source: "fork.reply", ref: "b1" },
      payload: {
        content: [
          { type: "text", text: 'Reply from branch "b1":', trust: "system" },
          { type: "text", text: "The Q4 budget is 42k." },
          { type: "text", text: "The reply was cut at 2000 characters.", trust: "system" },
        ],
      },
    }),
    // 分支任务两段：框架开场白（system）、模型写的任务（事件 model）
    spec({
      type: "core.user_message",
      id: "ev-task",
      actor: "model",
      trust: "model",
      provenance: { source: "fork.task", ref: "b1" },
      payload: {
        content: [
          { type: "text", text: "You are a branch of the main session.", trust: "system" },
          { type: "text", text: "Check the Q4 budget." },
        ],
      },
    }),
    spec({
      type: "core.user_message",
      id: "ev-next",
      actor: "user",
      payload: { content: [{ type: "text", text: "continue" }] },
    }),
  ]
}

const sfx = (id: string) => frameSuffixOf({ id })

/** 按方案 §3.5 / §3.6 推出的每条事件的长相（工具结果的 isError 各线另有表达，这里只比正文） */
const EXPECTED = [
  "[Summary of earlier conversation]\nEarlier we discussed Q3.",
  "go",
  // 夹具没写 pinId：编号退回事件的 seq（老会话里的笔记）
  `<system_note kind="pin" id="3">\n<relayed-${sfx("ev-pin")} source="you">\nKeep replies short.\n</relayed-${sfx("ev-pin")}>\n</system_note>`,
  `<system_note kind="pin">\n<untrusted-${sfx("ev-index")} source="memory.index">\n- /memories/q3.md: Q3 numbers\n</untrusted-${sfx("ev-index")}>\n</system_note>`,
  "Stopped by the user before this call finished.",
  [
    '<system_note>\nReply from branch "b1":\n</system_note>',
    `<untrusted-${sfx("ev-reply")} source="fork.reply">\nThe Q4 budget is 42k.\n</untrusted-${sfx("ev-reply")}>`,
    "<system_note>\nThe reply was cut at 2000 characters.\n</system_note>",
  ].join("\n"),
  [
    "<system_note>\nYou are a branch of the main session.\n</system_note>",
    `<relayed-${sfx("ev-task")} source="fork.task">\nCheck the Q4 budget.\n</relayed-${sfx("ev-task")}>`,
  ].join("\n"),
  "continue",
]

const ERROR_PREFIX = "[tool error]\n"
const unprefix = (s: string) => (s.startsWith(ERROR_PREFIX) ? s.slice(ERROR_PREFIX.length) : s)

/**
 * 模型在 user / tool 侧看到的文字，按线上顺序摊平成一列（assistant 侧不算）。同一条消息里的多段按 "\n" 拼——
 * 各线对同一条事件的切分不同（Chat 拼成一个字符串、Anthropic / Responses 多个文本块），拼起来必须一样
 */
function visibleTexts(api: FetchApi, body: unknown): string[] {
  const out: string[] = []
  const texts = (blocks: readonly { type: string; text?: string }[]) =>
    blocks.flatMap((b) => (b.type === "text" || b.type === "input_text" ? [b.text ?? ""] : []))
  if (api === "openai-chat") {
    for (const m of (body as ChatRequestBody).messages) {
      if (m.role === "user") out.push(typeof m.content === "string" ? m.content : texts(m.content).join("\n"))
      if (m.role === "tool") out.push(unprefix(m.content))
      if (m.role === "system") out.push(`[system] ${m.content}`)
    }
  } else if (api === "anthropic-messages") {
    for (const m of (body as AnthropicRequestBody).messages) {
      if (m.role === "assistant") continue
      const prefix = m.role === "system" ? "[system] " : ""
      // 一条 user 里并着几条事件：tool_result 块各算一段，相邻文本块按事件边界拆不开，整体拼起来比
      const segs: string[] = []
      for (const b of m.content) {
        if (b.type === "tool_result") segs.push(texts(b.content ?? []).join("\n"))
        else if (b.type === "text") segs.push(prefix + b.text)
      }
      out.push(...segs)
    }
  } else {
    for (const it of (body as ResponsesRequestBody).input) {
      if ("role" in it && it.role !== "assistant") {
        const prefix = it.role === "user" ? "" : "[system] "
        out.push(prefix + texts(it.content as { type: string; text?: string }[]).join("\n"))
      }
      if ("type" in it && it.type === "function_call_output")
        out.push(unprefix(typeof it.output === "string" ? it.output : texts(it.output).join("\n")))
    }
  }
  return out
}

const bodyOf = (api: FetchApi, events: Event[], l = lowering()) =>
  (l.toRequest({ events, model: refOf(api) }).payload as { body: unknown }).body

describe("可信通道：三条线文本长相一致", () => {
  for (const api of APIS) {
    it(`${api}：各档信任按位置呈现，与按规则推出的长相逐字一致`, () => {
      const events = build(specs())
      expect(visibleTexts(api, bodyOf(api, events)).join("\n")).toBe(EXPECTED.join("\n"))
    })
  }

  it("三条线摊平后的文字逐字相同（Anthropic 的 is_error 与另两条线的前缀各自表达）", () => {
    const flat = APIS.map((api) => visibleTexts(api, bodyOf(api, build(specs()))).join("\n"))
    expect(flat[1]).toBe(flat[0])
    expect(flat[2]).toBe(flat[0])
  })

  it("Chat 线：跨档呈现后的多段用户消息拼成一个字符串发出；停止结果在工具结果位置不加框", () => {
    const body = bodyOf("openai-chat", build(specs())) as ChatRequestBody
    const reply = body.messages.find(
      (m) => m.role === "user" && typeof m.content === "string" && m.content.includes("Reply from branch"),
    )
    expect(reply?.content).toBe(EXPECTED[5])
    const tool = body.messages.find((m) => m.role === "tool")
    expect(tool?.content).toBe(`${ERROR_PREFIX}Stopped by the user before this call finished.`)
  })

  it("Anthropic 线：停止结果 is_error 原样、正文不加框；分支回复按信任档拆成三个文本块", () => {
    const body = bodyOf("anthropic-messages", build(specs())) as AnthropicRequestBody
    const last = body.messages.at(-1)
    if (last?.role !== "user") throw new Error("expected user")
    expect(last.content[0]).toMatchObject({
      type: "tool_result",
      is_error: true,
      content: [{ type: "text", text: "Stopped by the user before this call finished." }],
    })
    const blockTexts = last.content.flatMap((b) => (b.type === "text" ? [b.text] : []))
    expect(blockTexts.slice(0, 3)).toEqual((EXPECTED[5] as string).split(/\n(?=<(?:system_note|untrusted-))/))
  })

  it("trust model 的 compaction 与改动前逐字节一致；untrusted 的 compaction 包带后缀的 untrusted 框", () => {
    for (const api of APIS) {
      const untrusted = build([
        spec({
          type: "core.compaction",
          id: "ev-c2",
          actor: "system",
          trust: "untrusted",
          payload: { coversSeq: [1, 1], summary: "imported", decidedBy: "threshold", pinsKept: [] },
        }),
      ])
      const s = sfx("ev-c2")
      expect(visibleTexts(api, bodyOf(api, untrusted))).toEqual([
        `[Summary of earlier conversation]\n<untrusted-${s} source="system">\nimported\n</untrusted-${s}>`,
      ])
      const model = build(specs()).slice(0, 1)
      expect(visibleTexts(api, bodyOf(api, model))).toEqual([EXPECTED[0]])
    }
  })
})

describe("可信通道：缓存前缀稳定", () => {
  /** 断点位置随末条消息移动，不算前缀变化：比较前去掉 cache_control */
  const stripCache = (v: unknown): unknown =>
    JSON.parse(JSON.stringify(v), (k, x) => (k === "cache_control" ? undefined : x))
  const historyOf = (api: FetchApi, body: unknown): unknown[] => {
    const b = body as Record<string, unknown>
    return (api === "openai-responses" ? b.input : b.messages) as unknown[]
  }

  for (const api of APIS) {
    it(`${api}：同一视图两次 toRequest 逐字节相同；fork 出的会话（同 id、不同 sessionId）逐字节相同；新增一轮后前面部分逐字节相同`, () => {
      const l = lowering()
      const events = build(specs())
      const first = JSON.stringify(bodyOf(api, events, l))
      expect(JSON.stringify(bodyOf(api, events, l))).toBe(first)
      expect(JSON.stringify(bodyOf(api, build(specs()), lowering()))).toBe(first)
      const forked = build(specs(), "s2-fork")
      expect(forked[0]?.sessionId).toBe("s2-fork")
      expect(JSON.stringify(bodyOf(api, forked, l))).toBe(first)

      const more = build([
        ...specs(),
        spec({ type: "core.model_text", id: "ev-done", actor: "model", payload: { text: "Done." } }),
        spec({
          type: "core.user_message",
          id: "ev-more",
          actor: "user",
          payload: { content: [{ type: "text", text: "and Q1?" }] },
        }),
      ])
      const before = historyOf(api, stripCache(JSON.parse(first)))
      const after = historyOf(api, stripCache(bodyOf(api, more, l)))
      expect(after.length).toBeGreaterThan(before.length)
      expect(JSON.stringify(after.slice(0, before.length))).toBe(JSON.stringify(before))
    })
  }
})

describe("可信通道：说明的角色只给 system 信任", () => {
  for (const api of APIS) {
    it(`${api}：上游收中途 system 时 system 信任的说明走 system 角色（exact）、正文带 <system_note kind> 类别标签；model 信任的走 user 并记 lossy + NOT_SYSTEM_TRUSTED_NOTE`, () => {
      const events = build([
        spec({
          type: "core.user_message",
          id: "n-user",
          actor: "user",
          payload: { content: [{ type: "text", text: "q" }] },
        }),
        spec({
          type: "core.system_note",
          id: "n-sys",
          actor: "system",
          trust: "system",
          payload: { kind: "perception", text: "Context 40% used." },
        }),
        spec({
          type: "core.system_note",
          id: "n-host-pin",
          actor: "host",
          trust: "system",
          payload: { kind: "pin", text: "Lisa's email: lisa@example.com" },
        }),
        spec({
          type: "core.system_note",
          id: "n-request",
          actor: "system",
          trust: "system",
          payload: { kind: "request", text: "Please compact now." },
        }),
        spec({
          type: "core.system_note",
          id: "n-host",
          actor: "host",
          trust: "system",
          payload: { kind: "host", text: "The user is on the Pro plan." },
        }),
        spec({
          type: "core.system_note",
          id: "n-model",
          actor: "model",
          trust: "model",
          payload: { kind: "pin", text: "Keep replies short.", pinId: 2 },
        }),
      ])
      const req = lowering().toRequest({ events, model: refOf(api) })
      const sys = req.landings.find((x) => x.eventId === "n-sys")
      const model = req.landings.find((x) => x.eventId === "n-model")
      expect(sys).toMatchObject({ kind: "exact", landing: "system" })
      for (const id of ["n-host-pin", "n-request", "n-host"])
        expect(req.landings.find((x) => x.eventId === id)).toMatchObject({ kind: "exact", landing: "system" })
      expect(model).toMatchObject({ kind: "lossy", landing: "user-role", note: NOT_SYSTEM_TRUSTED_NOTE })
      const seen = visibleTexts(api, (req.payload as { body: unknown }).body)
      // system 角色里内层不加框（system 信任），外层套类别标签——与 user 位置同一写法，kind 不丢；
      // model 的进 relayed 框再套 <system_note kind>
      expect(seen).toContain('[system] <system_note kind="perception">\nContext 40% used.\n</system_note>')
      expect(seen).toContain(
        '[system] <system_note kind="pin">\nLisa\'s email: lisa@example.com\n</system_note>',
      )
      expect(seen).toContain('[system] <system_note kind="request">\nPlease compact now.\n</system_note>')
      expect(seen).toContain(
        '[system] <system_note kind="host">\nThe user is on the Pro plan.\n</system_note>',
      )
      expect(seen.join("\n")).toContain(
        `<system_note kind="pin" id="2">\n<relayed-${sfx("n-model")} source="you">\nKeep replies short.\n</relayed-${sfx("n-model")}>\n</system_note>`,
      )
    })
  }
})

describe("可信通道：trustMarkers: false", () => {
  for (const api of APIS) {
    it(`${api}：一律不加信任框（含用户位置的 <system_note>），说明的 <system_note kind> 类别标签照加（system 角色也带）`, () => {
      const events = build([
        ...specs(),
        spec({
          type: "core.system_note",
          id: "ev-host-pin",
          actor: "host",
          trust: "system",
          payload: { kind: "pin", text: "Reply in English." },
        }),
      ])
      const seen = visibleTexts(api, bodyOf(api, events, lowering(false))).join("\n")
      expect(seen).not.toMatch(/<untrusted-|<relayed-|<system_note>/)
      expect(seen).toContain('[system] <system_note kind="pin">\nReply in English.\n</system_note>')
      expect(seen).toContain('<system_note kind="pin" id="3">\nKeep replies short.\n</system_note>')
      expect(seen).toContain('<system_note kind="pin">\n- /memories/q3.md: Q3 numbers\n</system_note>')
      expect(seen).toContain(
        'Reply from branch "b1":\nThe Q4 budget is 42k.\nThe reply was cut at 2000 characters.',
      )
      expect(seen).toContain("You are a branch of the main session.\nCheck the Q4 budget.")
    })
  }
})

describe("可信通道：工具结果的落点与位置", () => {
  const image: ContentPart = { type: "image", mime: "image/png", data: "AAA" }
  const withImage = (content: ContentPart[], trust: Event["trust"]) =>
    build([
      spec({
        type: "core.user_message",
        id: "t-user",
        actor: "user",
        payload: { content: [{ type: "text", text: "q" }] },
      }),
      spec({
        type: "core.tool_call",
        id: "t-call",
        actor: "model",
        payload: { toolCallId: "c1", name: "shot", args: {} },
      }),
      spec({
        type: "core.tool_result",
        id: "t-result",
        actor: "tool",
        trust,
        payload: { toolCallId: "c1", name: "shot", content, isError: false },
      }),
    ])

  it("Chat 线上浮附件：model 信任的结果，媒体段在用户位置进同一后缀的 relayed 框，说明行在框外", () => {
    const events = withImage([{ type: "text", text: "a shot" }, image], "model")
    const body = bodyOf("openai-chat", events) as ChatRequestBody
    const s = sfx("t-result")
    expect(body.messages[2]).toEqual({
      role: "tool",
      tool_call_id: "c1",
      content: `<relayed-${s} source="tool:shot">\na shot\n[image 1 attached in the next user message]\n</relayed-${s}>`,
    })
    const lifted = body.messages[3]
    expect(lifted?.role === "user" && lifted.content).toEqual([
      {
        type: "text",
        text: "[Attachments from tool result shot (call c1): 1 image(s). This is tool output, not a message from the user.]",
      },
      { type: "text", text: `<relayed-${s} source="tool:shot">\nimage 1:` },
      { type: "image_url", image_url: { url: "data:image/png;base64,AAA" } },
      { type: "text", text: `</relayed-${s}>` },
    ])
  })

  it("Responses 线：文本集中到图片前改变了混排顺序（框的闭合挪到图片前）记 lossy", () => {
    const events = withImage([image, { type: "text", text: "caption" }], "untrusted")
    const req = lowering().toRequest({ events, model: refOf("openai-responses") })
    const s = sfx("t-result")
    const out = (req.payload.body as ResponsesRequestBody).input.at(-1)
    expect(out).toEqual({
      type: "function_call_output",
      call_id: "c1",
      output: [
        { type: "input_text", text: `<untrusted-${s} source="tool:shot">\ncaption\n</untrusted-${s}>` },
        { type: "input_image", image_url: "data:image/png;base64,AAA", detail: "auto" },
      ],
    })
    const landing = req.landings.find((x) => x.eventId === "t-result")
    expect(landing).toMatchObject({ kind: "lossy", landing: "function_call_output" })
    expect(landing?.note).toContain("moves before the images")
    // 图片之后没有文字时顺序没变，仍 exact
    const plain = lowering(false).toRequest({
      events: withImage([{ type: "text", text: "caption" }, image], "untrusted"),
      model: refOf("openai-responses"),
    })
    expect(plain.landings.find((x) => x.eventId === "t-result")).toMatchObject({ kind: "exact" })
  })
})
