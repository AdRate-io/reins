/** 前文变过的旧思考不回放（BUG-261223-1），pi 版：指纹在 pi-ai Context 上算，长相与 fetch 版同一套判定 */
import { readFileSync } from "node:fs"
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
import { newSystemNoteMark } from "./system-note.js"
import { eventsToContext, PI_AI_VERSION } from "./to-request.js"

type Input = Parameters<typeof eventsToContext>[0]
const registry = createCoreRegistry()
const modelOf = (id: string) =>
  ({ provider: "anthropic", id, api: "anthropic-messages", reasoning: true }) as Input["model"]
const capabilities = {
  midConversationSystem: true,
  images: true,
  api: "anthropic-messages",
} as Input["capabilities"]
const tool = (name: string, description = name): ToolSpec => ({
  name,
  description,
  inputSchema: { type: "object" },
})
const TOOLS = [tool("f"), tool("g")]

function setup(id = "claude-sonnet-5-6") {
  let seq = 0
  const events: Event[] = []
  const add = <T extends CoreEventType>(
    type: T,
    actor: Event["actor"],
    payload: CoreEventPayloads[T],
    replay?: Record<string, unknown>,
  ) => {
    seq++
    events.push(
      createCoreEvent(registry, {
        type,
        actor,
        payload,
        sessionId: "s",
        seq,
        at: seq,
        id: `e${seq}`,
        ...(replay ? { replay } : {}),
      }),
    )
  }
  /** 每个请求换一枚标记，与 PiAiLowering 一致 */
  const lower = (view: readonly Event[] = events, over: Partial<Input> = {}) =>
    eventsToContext({
      events: view,
      model: modelOf(id),
      capabilities,
      tools: TOOLS,
      systemPrompt: "sys",
      systemNoteMark: newSystemNoteMark(),
      ...over,
    })
  const origin = { provider: "anthropic", api: "anthropic-messages", model: id }
  /** 发一次请求，把带指纹的思考与正文写回 */
  const turn = (n: number, over: Partial<Input> = {}) => {
    const { historyDigest } = lower(events, over)
    add(
      "core.model_thinking",
      "model",
      { text: `t${n}` },
      {
        ...origin,
        thinkingSignature: `sig${n}`,
        ...(historyDigest ? { [HISTORY_DIGEST_KEY]: historyDigest } : {}),
      },
    )
    add("core.model_text", "model", { text: `a${n}` }, origin)
  }
  const say = (text: string) => add("core.user_message", "user", { content: [{ type: "text", text }] })
  const sent = (r: ReturnType<typeof lower>) =>
    r.context.messages
      .flatMap((m) => (m.role === "assistant" ? m.content : []))
      .flatMap((b) => (b.type === "thinking" ? [b.thinkingSignature] : []))
  say("go")
  add("core.system_note", "system", { kind: "perception", text: "n" })
  turn(1)
  say("again")
  turn(2)
  say("more")
  return { events, lower, sent, turn, say }
}

describe("pi 版：思考与前文绑定", () => {
  it("只追加、说明标记每请求随机、工具换顺序：旧思考全部回放", () => {
    const s = setup()
    expect(s.sent(s.lower())).toEqual(["sig1", "sig2"])
    expect(s.sent(s.lower(s.events, { tools: [tool("g"), tool("f")] }))).toEqual(["sig1", "sig2"])
  })

  it.each([
    ["换系统提示", { systemPrompt: "sys2" }],
    ["多一件工具", { tools: [...TOOLS, tool("h")] }],
    ["同名工具换说明", { tools: [tool("f", "x"), tool("g")] }],
  ] as [string, Partial<Input>][])("%s：不回放、记 dropped；之后的新思考照常", (_n, over) => {
    const s = setup()
    const r = s.lower(s.events, over)
    expect(s.sent(r)).toEqual([])
    expect(r.landings.filter((l) => l.note === STALE_THINKING_NOTE && l.kind === "dropped")).toHaveLength(2)
    s.turn(3, over)
    s.say("next")
    expect(s.sent(s.lower(s.events, over))).toEqual(["sig3"])
  })

  it("折掉最前面一段：不回放；不核对的旧型号照旧回放、不出指纹", () => {
    const s = setup()
    expect(s.sent(s.lower(s.events.slice(1)))).toEqual([])
    const old = setup("claude-opus-5")
    expect(old.lower().historyDigest).toBeUndefined()
    expect(old.sent(old.lower(old.events, { systemPrompt: "sys2" }))).toEqual(["sig1", "sig2"])
  })

  it("指纹里的 pi-ai 版本与依赖一致：升级 pi-ai 时一起改", () => {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
      dependencies: Record<string, string>
    }
    expect(pkg.dependencies["@earendil-works/pi-ai"]).toBe(PI_AI_VERSION)
  })
})
