/** 前文变过的旧思考不回放（BUG-261223-1），TanStack 路径：toModelMessages 算指纹，BlockAssembler 记进思考 */
import {
  type CoreEventType,
  createCoreEvent,
  createCoreRegistry,
  type Event,
  type EventDraft,
  HISTORY_DIGEST_KEY,
  type ToolSpec,
} from "@reinsjs/core"
import type { StreamChunk } from "@tanstack/ai"
import { describe, expect, it } from "vitest"
import { BlockAssembler } from "./assembler.js"
import { toModelMessages } from "./messages.js"

const registry = createCoreRegistry()
const tool = (name: string, description = name): ToolSpec => ({
  name,
  description,
  inputSchema: { type: "object" },
})
const BASE = { systemPrompts: ["sys"], tools: [tool("f"), tool("g")] }

function setup(id: string) {
  const model = { provider: "anthropic", id }
  const events: Event[] = []
  const add = (d: EventDraft) =>
    events.push(
      createCoreEvent(registry, {
        ...d,
        type: d.type as CoreEventType,
        payload: d.payload as never,
        sessionId: "s",
        seq: events.length + 1,
        at: 1,
        id: `e${events.length + 1}`,
      }),
    )
  const lower = (history: typeof BASE | "unknown" = BASE, view: Event[] = events) =>
    toModelMessages(view, { model, history })
  const say = (text: string) =>
    add({ type: "core.user_message", actor: "user", payload: { content: [{ type: "text", text }] } })
  const assembler = new BlockAssembler({ provider: "anthropic", api: "tanstack-ai", model: id })
  const turn = (n: number, history = BASE) => {
    assembler.reset(lower(history).historyDigest)
    const chunks = [
      { type: "STEP_FINISHED", stepName: "s", signature: `sig${n}` },
      { type: "TEXT_MESSAGE_START", messageId: "m", role: "assistant" },
      { type: "TEXT_MESSAGE_CONTENT", messageId: "m", delta: `a${n}` },
      { type: "TEXT_MESSAGE_END", messageId: "m" },
    ] as unknown as StreamChunk[]
    for (const c of chunks) for (const d of assembler.push(c)) add(d)
  }
  const sent = (r: ReturnType<typeof lower>) =>
    r.messages.flatMap((m) => m.thinking ?? []).map((t) => t.signature)
  say("go")
  turn(1)
  say("again")
  turn(2)
  say("more")
  return { events, lower, say, turn, sent }
}

describe("TanStack 路径：思考与前文绑定", () => {
  it("只追加与工具换顺序都照常回放；换系统提示、改工具、折掉开头则不回放，之后的新思考照常", () => {
    const s = setup("claude-sonnet-5-6")
    expect(s.events.filter((e) => e.replay?.[HISTORY_DIGEST_KEY] !== undefined)).toHaveLength(2)
    expect(s.sent(s.lower())).toEqual(["sig1", "sig2"])
    expect(s.sent(s.lower({ ...BASE, tools: [...BASE.tools].reverse() }))).toEqual(["sig1", "sig2"])
    expect(s.sent(s.lower(BASE, s.events.slice(1)))).toEqual([])
    expect(s.sent(s.lower({ ...BASE, tools: [tool("f", "x"), tool("g")] }))).toEqual([])
    const changed = { ...BASE, systemPrompts: ["sys2"] }
    const r = s.lower(changed)
    expect(s.sent(r)).toEqual([])
    expect(r.landings.filter((l) => l.type === "core.model_thinking").map((l) => l.kind)).toEqual([
      "dropped",
      "dropped",
    ])
    s.turn(3, changed)
    s.say("next")
    expect(s.sent(s.lower(changed))).toEqual(["sig3"])
  })

  it("工具表看不到（结构化输出收尾）：旧思考一律不回放、不出指纹；旧型号照旧", () => {
    const s = setup("claude-sonnet-5-6")
    expect(s.sent(s.lower("unknown"))).toEqual([])
    expect(s.lower("unknown").historyDigest).toBeUndefined()
    const old = setup("claude-opus-5")
    expect(old.sent(old.lower("unknown"))).toEqual(["sig1", "sig2"])
  })

  it("不核对的旧型号照旧全部回放", () => {
    const s = setup("claude-opus-5")
    expect(s.sent(s.lower({ ...BASE, systemPrompts: ["sys2"] }))).toEqual(["sig1", "sig2"])
  })
})
