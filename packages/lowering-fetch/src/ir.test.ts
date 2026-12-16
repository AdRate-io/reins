/**
 * eventsToIr：分组、后移、按信任呈现、落点排序——协议无关的那一趟。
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
import { eventsToIr, orderLandings } from "./ir.js"

const registry = createCoreRegistry()
let seq = 0
const ev = <T extends CoreEventType>(
  type: T,
  actor: Event["actor"],
  payload: CoreEventPayloads[T],
  replay?: Record<string, unknown>,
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
  })
const target = { provider: "deepseek", api: "openai-chat", model: "deepseek-flash" }
const result = (id: string) =>
  ev("core.tool_result", "tool", {
    toolCallId: id,
    name: "t",
    content: [{ type: "text", text: id }],
    isError: false,
  })
const shape = (items: ReturnType<typeof eventsToIr>) =>
  items.map((i) =>
    i.kind === "tool_result"
      ? `result:${i.toolCallId}`
      : i.kind === "assistant"
        ? `assistant:${i.blocks.map((b) => b.type).join("+")}`
        : `${i.kind}${"deferred" in i && i.deferred ? "(deferred)" : ""}`,
  )

describe("eventsToIr", () => {
  it("连续 model 事件合成一轮，非 model 事件收口；两条 tool_result 之间的说明后移到同批结果之后", () => {
    seq = 0
    const items = eventsToIr({
      messageTimes: false,
      target,
      events: [
        ev("core.user_message", "user", { content: [{ type: "text", text: "go" }] }),
        ev("core.model_thinking", "model", { text: "think" }),
        ev("core.tool_call", "model", { toolCallId: "a", name: "t", args: {} }),
        ev("core.tool_call", "model", { toolCallId: "b", name: "t", args: {} }),
        result("a"),
        ev("core.system_note", "system", { kind: "pin", text: "pinned" }),
        ev("core.user_message", "user", { content: [{ type: "text", text: "wait" }] }),
        result("b"),
        ev("core.model_text", "model", { text: "ok" }),
      ],
    })
    expect(shape(items)).toEqual([
      "user",
      "assistant:thinking+tool_call+tool_call",
      "result:a",
      "result:b",
      "system_note(deferred)",
      "user(deferred)",
      "assistant:text",
    ])
  })

  it("结果永远不来时（视图切在结果之前），新的模型输出到来即放出后移项；收尾也放出", () => {
    seq = 0
    const items = eventsToIr({
      messageTimes: false,
      target,
      events: [
        ev("core.tool_call", "model", { toolCallId: "a", name: "t", args: {} }),
        ev("core.compaction", "system", {
          coversSeq: [1, 2],
          summary: "s",
          decidedBy: "model",
          pinsKept: [],
        }),
        ev("core.model_text", "model", { text: "ok" }),
        ev("core.tool_call", "model", { toolCallId: "b", name: "t", args: {} }),
        ev("core.system_note", "system", { kind: "request", text: "n" }),
      ],
    })
    expect(shape(items)).toEqual([
      "assistant:tool_call",
      "compaction(deferred)",
      "assistant:text+tool_call",
      "system_note(deferred)",
    ])
  })

  it("来源变了就分成两轮 assistant；replay 没写来源按目标模型算", () => {
    seq = 0
    const items = eventsToIr({
      messageTimes: false,
      target,
      events: [
        ev(
          "core.model_text",
          "model",
          { text: "a" },
          { provider: "openai", api: "openai-chat", model: "gpt-4.1" },
        ),
        ev("core.model_text", "model", { text: "b" }),
      ],
    })
    expect(items.map((i) => (i.kind === "assistant" ? i.origin.provider : i.kind))).toEqual([
      "openai",
      "deepseek",
    ])
  })

  it("tool_result 保留原始片段（含片段 trust）不提前呈现；用户消息按用户位置呈现；说明给出内层与 systemTrusted；trustMarkers=false 不加信任框", () => {
    seq = 0
    const content = [
      { type: "text" as const, text: "Stopped.", trust: "system" as const },
      { type: "text" as const, text: "partial output" },
    ]
    const events = [
      ev("core.user_message", "user", { content: [{ type: "text", text: "hi" }] }),
      createCoreEvent(registry, {
        type: "core.user_message",
        actor: "system",
        payload: { content: [{ type: "text", text: "task" }] },
        trust: "model",
        sessionId: "s",
        seq: ++seq,
        at: 1000 + seq,
        id: `e${seq}`,
      }),
      createCoreEvent(registry, {
        type: "core.tool_result",
        actor: "tool",
        payload: { toolCallId: "a", name: "fetch_page", content, isError: false },
        sessionId: "s",
        seq: ++seq,
        at: 1000 + seq,
        id: `e${seq}`,
      }),
      ev("core.system_note", "system", { kind: "pin", text: "framework" }),
      createCoreEvent(registry, {
        type: "core.system_note",
        actor: "model",
        payload: { kind: "pin", text: "my pin" },
        trust: "model",
        sessionId: "s",
        seq: ++seq,
        at: 1000 + seq,
        id: `e${seq}`,
      }),
    ]
    const [principal, relayed, result, sysNote, modelNote] = eventsToIr({
      messageTimes: false,
      target,
      events,
    })
    // principal 不加框
    expect(principal).toMatchObject({ kind: "user", parts: [{ type: "text", text: "hi" }], escaped: false })
    const s2 = frameSuffixOf({ id: "e2" })
    expect(relayed).toMatchObject({
      kind: "user",
      parts: [{ type: "text", text: `<relayed-${s2} source="system">\ntask\n</relayed-${s2}>` }],
    })
    // 工具结果原样（落盘形状：事件 untrusted、第 0 段显式 system），由 encoder 按最终落点呈现
    if (result?.kind !== "tool_result") throw new Error()
    expect(result.parts).toEqual(content)
    expect(result.event.trust).toBe("untrusted")
    expect(result.markers).toBe(true)
    expect(sysNote).toMatchObject({ kind: "system_note", systemTrusted: true, text: "framework" })
    const s5 = frameSuffixOf({ id: "e5" })
    expect(modelNote).toMatchObject({
      kind: "system_note",
      systemTrusted: false,
      text: `<relayed-${s5} source="you">\nmy pin\n</relayed-${s5}>`,
    })

    const plain = eventsToIr({ messageTimes: false, target, events, trustMarkers: false })
    expect(plain[1]).toMatchObject({ kind: "user", parts: [{ type: "text", text: "task" }] })
    expect(plain[2]).toMatchObject({ kind: "tool_result", markers: false })
    expect(plain[4]).toMatchObject({ kind: "system_note", systemTrusted: false, text: "my pin" })
  })

  it("运维事件记 dropped 且不切开 assistant 分组", () => {
    seq = 0
    const items = eventsToIr({
      messageTimes: false,
      target,
      events: [
        ev("core.model_text", "model", { text: "a" }),
        ev("core.budget_usage", "system", { tokens: { input: 1, output: 1 }, toolCalls: 0, wallMs: 0 }),
        ev("core.tool_call", "model", { toolCallId: "a", name: "t", args: {} }),
      ],
    })
    expect(shape(items)).toEqual(["dropped", "assistant:text+tool_call"])
  })
})

describe("orderLandings", () => {
  it("按输入事件顺序排回去", () => {
    seq = 0
    const events = [
      ev("core.user_message", "user", { content: [] }),
      ev("core.user_message", "user", { content: [] }),
      ev("core.user_message", "user", { content: [] }),
    ]
    const out = orderLandings(events, [
      { eventId: "e3", type: "x", kind: "exact", landing: "l" },
      { eventId: "e1", type: "x", kind: "exact", landing: "l" },
      { eventId: "e2", type: "x", kind: "exact", landing: "l" },
    ])
    expect(out.map((l) => l.eventId)).toEqual(["e1", "e2", "e3"])
  })
})
