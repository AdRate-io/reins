/** 前文变过的旧思考不回放（BUG-261223-1）：经真实的 toRequest → stream 记指纹，再改一处前文看丢不丢 */
import {
  type CoreEventPayloads,
  type CoreEventType,
  createCoreEvent,
  createCoreRegistry,
  type Event,
  HISTORY_DIGEST_KEY,
  STALE_THINKING_NOTE,
  type ToolSpec,
} from "@reinsjs/core"
import { describe, expect, it } from "vitest"
import { anthropicMessages } from "../factories.js"

const registry = createCoreRegistry()
const tool = (name: string, extra: Partial<ToolSpec> = {}): ToolSpec => ({
  name,
  description: `${name} tool`,
  inputSchema: { type: "object", properties: { q: { type: "number" } } },
  ...extra,
})
const TOOLS = [tool("f"), tool("g")]

/** 一次回答：思考 + 工具调用 */
const reply = (n: number, block: Record<string, unknown>) =>
  [
    { type: "message_start", message: { model: "m", usage: { input_tokens: 1 } } },
    { type: "content_block_start", index: 0, content_block: block },
    {
      type: "content_block_start",
      index: 1,
      content_block: { type: "tool_use", id: `c${n}`, name: "f", input: { q: n } },
    },
    { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 1 } },
    { type: "message_stop" },
  ]
    .map((e) => `data: ${JSON.stringify(e)}\n\n`)
    .join("")

function setup(id = "claude-sonnet-5-6", dialect: { bindsThinkingToHistory?: boolean } = {}) {
  let n = 0
  let seq = 0
  const { lowering, model } = anthropicMessages(id, {
    provider: "anthropic",
    baseUrl: "https://x.test/v1",
    apiKey: "k",
    reasoning: true,
    images: true,
    anthropic: { deferredTools: true, ...dialect },
    fetch: async () => {
      n++
      return new Response(
        reply(
          n,
          n === 2
            ? { type: "redacted_thinking", data: `sig${n}` }
            : { type: "thinking", thinking: `t${n}`, signature: `sig${n}` },
        ),
      )
    },
  })
  const events: Event[] = []
  const add = <T extends CoreEventType>(
    type: T,
    actor: Event["actor"],
    payload: CoreEventPayloads[T],
    extra: { replay?: Record<string, unknown>; trust?: Event["trust"] } = {},
  ) => {
    seq++
    const e = createCoreEvent(registry, {
      type,
      actor,
      payload,
      sessionId: "s",
      seq,
      at: seq,
      id: `e${seq}`,
      ...extra,
    })
    events.push(e)
    return e
  }
  const say = (text: string) => add("core.user_message", "user", { content: [{ type: "text", text }] })
  const request = (
    view: readonly Event[] = events,
    over: { tools?: ToolSpec[]; systemPrompt?: string } = {},
  ) => lowering.toRequest({ model, events: view, tools: TOOLS, systemPrompt: "sys", ...over })
  /** 跑一轮：发请求、把模型输出与工具结果写回时间线 */
  const turn = async (over: { tools?: ToolSpec[]; systemPrompt?: string } = {}) => {
    const gen = lowering.stream(request(events, over))
    for (let s = await gen.next(); !s.done; s = await gen.next()) {
      const d = s.value as unknown as {
        type: CoreEventType
        payload: never
        replay?: Record<string, unknown>
      }
      add(d.type, "model", d.payload, d.replay ? { replay: d.replay } : {})
    }
    add("core.tool_result", "tool", {
      toolCallId: `c${n}`,
      name: "f",
      content: [{ type: "text", text: "r" }],
      isError: false,
    })
  }
  /** 请求里回放了哪几块思考（签名） */
  const sent = (req: ReturnType<typeof request>) =>
    (req.payload as { body: { messages: { content: Record<string, unknown>[] }[] } }).body.messages
      .flatMap((m) => m.content)
      .filter((b) => b.type === "thinking" || b.type === "redacted_thinking")
      .map((b) => b.signature ?? b.data)
  return { events, add, say, request, turn, sent }
}

async function twoTurns(id?: string, dialect?: { bindsThinkingToHistory?: boolean }) {
  const s = setup(id, dialect)
  s.say("go")
  await s.turn()
  s.say("again")
  await s.turn()
  return s
}

describe("Anthropic 线：思考与前文绑定", () => {
  it("只追加：旧思考（含 redacted）全部回放；指纹不进请求体", async () => {
    const s = await twoTurns()
    s.add("core.system_note", "system", { kind: "perception", text: "n" })
    s.say("more")
    const req = s.request()
    expect(s.sent(req)).toEqual(["sig1", "sig2"])
    expect(JSON.stringify((req.payload as { body: unknown }).body)).not.toContain(HISTORY_DIGEST_KEY)
  })

  it("工具换顺序、多一件没被引用的延迟工具：不算改动", async () => {
    const s = await twoTurns()
    expect(s.sent(s.request(s.events, { tools: [tool("g"), tool("f")] }))).toEqual(["sig1", "sig2"])
    expect(s.sent(s.request(s.events, { tools: [...TOOLS, tool("z", { deferLoading: true })] }))).toEqual([
      "sig1",
      "sig2",
    ])
  })

  it.each([
    ["换系统提示", { systemPrompt: "sys2" }],
    ["多一件工具", { tools: [...TOOLS, tool("h")] }],
    ["同名工具换说明", { tools: [tool("f", { description: "x" }), tool("g")] }],
  ])("%s：旧思考不送，落点记 dropped；下一轮的新思考照常回放", async (_name, over) => {
    const s = await twoTurns()
    const req = s.request(s.events, over)
    expect(s.sent(req)).toEqual([])
    const dropped = req.landings.filter((l) => l.type === "core.model_thinking")
    expect(dropped.map((l) => [l.kind, l.note])).toEqual([
      ["dropped", STALE_THINKING_NOTE],
      ["dropped", STALE_THINKING_NOTE],
    ])
    await s.turn(over)
    s.say("next")
    expect(s.sent(s.request(s.events, over))).toEqual(["sig3"])
  })

  it("折掉最前面一段：后面留下的思考不送，工具调用与结果照常在", async () => {
    const s = await twoTurns()
    const cut = s.events.findIndex((e, i) => i > 0 && e.type === "core.user_message")
    const req = s.request(s.events.slice(cut))
    expect(s.sent(req)).toEqual([])
    expect(req.landings.filter((l) => l.type === "core.tool_call" && l.kind === "exact")).toHaveLength(1)
  })

  it("被引用过的延迟工具换了定义：引用之后的思考才算过期——但只能从最前面丢，所以前面的也一起", async () => {
    const lazy = tool("z", { deferLoading: true })
    const s = setup()
    s.say("go")
    await s.turn({ tools: [...TOOLS, lazy] })
    s.add("core.tool_call", "model", { toolCallId: "find", name: "g", args: {} })
    s.add(
      "core.tool_result",
      "tool",
      {
        toolCallId: "find",
        name: "g",
        content: [
          { type: "tool_reference", name: "z", description: lazy.description, inputSchema: lazy.inputSchema },
        ],
        isError: false,
      },
      { trust: "system" },
    )
    // 还没有思考产生在引用之后：改定义不影响
    const changed = [...TOOLS, { ...lazy, description: "changed" }]
    expect(s.sent(s.request(s.events, { tools: changed }))).toEqual(["sig1"])
    await s.turn({ tools: [...TOOLS, lazy] })
    expect(s.sent(s.request(s.events, { tools: [...TOOLS, lazy] }))).toEqual(["sig1", "sig2"])
    expect(s.sent(s.request(s.events, { tools: changed }))).toEqual([])
  })

  it("没记过指纹的旧日志：会核对的型号不送", async () => {
    const s = await twoTurns()
    const old = s.events.map((e) =>
      e.replay ? { ...e, replay: { ...e.replay, [HISTORY_DIGEST_KEY]: undefined } } : e,
    )
    expect(s.sent(s.request(old))).toEqual([])
  })

  it("不核对的旧型号照旧全部回放、不记指纹；改了名的中转站型号由宿主声明", async () => {
    const s = await twoTurns("claude-opus-5")
    expect(s.sent(s.request(s.events, { systemPrompt: "sys2" }))).toEqual(["sig1", "sig2"])
    expect(s.events.some((e) => e.replay?.[HISTORY_DIGEST_KEY] !== undefined)).toBe(false)
    const alias = await twoTurns("my-sonnet", { bindsThinkingToHistory: true })
    expect(alias.sent(alias.request(alias.events, { systemPrompt: "sys2" }))).toEqual([])
  })
})
