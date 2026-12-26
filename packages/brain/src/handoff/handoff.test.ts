import {
  type CoreEvent,
  type CoreEventOf,
  defineTool,
  type Event,
  type EventDraft,
  InMemoryEventLog,
  type LoopConfig,
  type RunResult,
  RunStop,
  resolveSocketContributions,
  runLoop,
  type Socket,
  type TurnContext,
} from "@reinsjs/core"
import { callTool, ScriptedLowering, say, think } from "@reinsjs/core/testing"
import { describe, expect, it } from "vitest"
import { compact } from "../compact/index.js"
import { pins } from "../pins/index.js"
import {
  carriedPins,
  composeHandoffNote,
  handoff,
  lastVisibleUserMessage,
  parseHandoffArgs,
  unfinishedHandoffArgs,
} from "./handoff.js"
import { HANDOFF_RULES, HANDOFF_TOOL_DESCRIPTION, handoffRules, handoffToolDescription } from "./rules.js"

const MODEL = { provider: "scripted", id: "scripted" }

/** 静态贡献按 setup 解析（撞名判定要看工具表，工具与规则都是函数形态）：只装这一个 Socket 时的结果 */
async function contributionsOf(socket: Socket) {
  return resolveSocketContributions({ log: new InMemoryEventLog(), model: MODEL, sockets: [socket] })
}
const SESSION = "s1"
type ToolResult = CoreEventOf<"core.tool_result">
type Handoff = CoreEventOf<"core.handoff">
type Note = CoreEventOf<"core.system_note">

function deterministic() {
  let t = 1_800_000_000_000
  let n = 0
  return { now: () => ++t, newId: () => `id${++n}` }
}

const addTool = defineTool<{ a: number; b: number }>({
  name: "add",
  risk: "low",
  description: "两数相加",
  inputSchema: { type: "object", properties: { a: { type: "number" }, b: { type: "number" } } },
  execute: ({ a, b }) => a + b,
})

async function drain(gen: AsyncGenerator<Event, RunResult>): Promise<{ events: Event[]; result: RunResult }> {
  const events: Event[] = []
  while (true) {
    const step = await gen.next()
    if (step.done) return { events, result: step.value }
    events.push(step.value)
  }
}

async function all(log: InMemoryEventLog, sessionId = SESSION): Promise<CoreEvent[]> {
  const out: CoreEvent[] = []
  for await (const e of log.read(sessionId)) out.push(e as CoreEvent)
  return out
}

const types = (events: readonly Event[]) => events.map((e) => e.type.replace("core.", ""))
const resultOf = (events: readonly CoreEvent[], toolCallId: string) =>
  events.find(
    (e): e is ToolResult => e.type === "core.tool_result" && e.payload.toolCallId === toolCallId,
  ) as ToolResult
const textOf = (r: ToolResult) => r.payload.content.map((p) => (p.type === "text" ? p.text : "")).join("")

function config(
  lowering: ScriptedLowering,
  log: InMemoryEventLog,
  extra: Partial<LoopConfig> = {},
): LoopConfig {
  return {
    sessionId: SESSION,
    log,
    lowering,
    model: MODEL,
    tools: [addTool],
    systemPrompt: "你是助手",
    input: "把库迁移到 pg，必须保留旧表",
    sockets: [handoff()],
    ...deterministic(),
    ...extra,
  }
}

const doHandoff = (id: string, args: Record<string, unknown>) => callTool(id, "handoff", args)
const ARGS = {
  summary: "Migration to pg: schema copied, data for tables a/b done, table c pending.",
  nextSteps: ["Copy table c", "Verify row counts", "Switch the app connection string"],
}
const NOTE = composeHandoffNote(ARGS)

describe("handoff × runLoop", () => {
  it("工具与规则提示是静态贡献：每轮工具表与系统提示逐字相同", async () => {
    const log = new InMemoryEventLog()
    const lowering = new ScriptedLowering([
      { drafts: [callTool("c1", "add", { a: 1, b: 2 })] },
      { drafts: [say("3")] },
    ])
    await drain(runLoop(config(lowering, log)))
    for (const req of lowering.requests) {
      expect(req.systemPrompt).toBe(`你是助手\n\n${HANDOFF_RULES}`)
      expect(req.tools?.map((t) => t.name)).toEqual(["add", "handoff"])
    }
    expect(lowering.requests[0]?.tools?.find((t) => t.name === "handoff")?.inputSchema).toMatchObject({
      required: ["summary", "nextSteps"],
    })
  })

  it("模型调 handoff：本轮结束交接；旧会话记 handoff（排版后的摘要、缺省触发消息 = 最近用户消息、缺省 reason）；新会话 = 摘要说明 + 触发消息；onHandoff 被调", async () => {
    const log = new InMemoryEventLog()
    const handoffs: [string, string][] = []
    const lowering = new ScriptedLowering([
      { drafts: [callTool("c1", "add", { a: 1, b: 2 })] },
      { drafts: [think("阶段完成，换个会话"), doHandoff("h1", ARGS)] },
    ])
    const { events, result } = await drain(
      runLoop(config(lowering, log, { onHandoff: (a, b) => void handoffs.push([a, b]) })),
    )
    expect(result.status).toBe("handoff")
    if (result.status !== "handoff") return
    expect(handoffs).toEqual([[SESSION, result.toSessionId]])

    const old = await all(log)
    expect(types(old)).toEqual([
      "tools_bound", // 起步的工具表快照，模型不可见
      "user_message",
      "tool_call",
      "tool_result",
      "budget_usage",
      "model_thinking",
      "tool_call",
      "tool_result",
      "budget_usage",
      "handoff",
      "run_ended", // 终结记号：交接
    ])
    const receipt = resultOf(old, "h1")
    expect(receipt.payload.isError).toBe(false)
    expect(textOf(receipt)).toContain("Handoff scheduled")
    // 回执不报 pin 条数（BUG-261212-6）：带走哪些在轮末才定，同批后面的调用还可能写 pin
    expect(textOf(receipt)).toContain(
      "3 next steps, any pinned notes still in effect at the end of this turn, the message to act on",
    )
    // 作废条件（OPT-261215-2）：逐字是真模型跑过数的版本，改动须重跑 spikes/handoff-cancel-live；
    // 它说的规则由下方"审批同轮"两条用例锁住兑现（停止后开口、批准时顺带开口都不交接）
    const tail =
      "do not start new work. If the user sends a new message before the handoff takes effect, it is cancelled and this session continues; call handoff again if a fresh session is still the right move."
    expect(textOf(receipt).slice(-tail.length)).toBe(tail)

    const ho = old.at(-2) as Handoff
    expect(ho.actor).toBe("model")
    expect(ho.payload).toEqual({
      toSessionId: result.toSessionId,
      summary: NOTE,
      triggerMessage: "把库迁移到 pg，必须保留旧表",
      reason: "model_decision",
    })
    expect(NOTE).toBe(
      [
        "Handoff from a previous session. What follows was written by the model before handing off; nothing else from that session is available here.",
        "",
        "## Summary",
        ARGS.summary,
        "",
        "## Next steps",
        "1. Copy table c",
        "2. Verify row counts",
        "3. Switch the app connection string",
      ].join("\n"),
    )

    const fresh = await all(log, result.toSessionId)
    expect(fresh.map((e) => [e.seq, e.type])).toEqual([
      [1, "core.system_note"],
      [2, "core.user_message"],
    ])
    expect((fresh[0] as Note).payload).toEqual({ kind: "host", text: NOTE })
    expect((fresh[1] as CoreEventOf<"core.user_message">).payload.content).toEqual([
      { type: "text", text: "把库迁移到 pg，必须保留旧表" },
    ])
    // 摘要是模型写的；缺省触发消息逐字取自用户原话，仍记为用户、provenance 指回原事件（#52）
    const original = old.find((e) => e.type === "core.user_message") as Event
    expect(fresh.map((e) => [e.actor, e.trust, e.provenance])).toEqual([
      ["model", "model", { source: "handoff", ref: ho.id }],
      ["user", "principal", { source: "handoff.reused", ref: original.id }],
    ])
    // runLoop 只 yield 本会话的事件：新会话开场只在日志里，经 toSessionId 读（#55）
    expect(events.every((e) => e.sessionId === SESSION)).toBe(true)
  })

  it("模型给的触发消息与用户原话逐字相同也记在模型名下（可信通道 §3.3：按事件引用，不按文字反查）", async () => {
    const log = new InMemoryEventLog()
    const lowering = new ScriptedLowering([
      { drafts: [doHandoff("h1", { ...ARGS, triggerMessage: "把库迁移到 pg，必须保留旧表" })] },
    ])
    const { result } = await drain(runLoop(config(lowering, log)))
    if (result.status !== "handoff") throw new Error(result.status)
    const last = (await all(log, result.toSessionId)).at(-1) as Event
    expect([last.type, last.actor, last.trust]).toEqual(["core.user_message", "model", "model"])
  })

  it("lastVisibleUserMessage：返回事件 id 与文字（多段按换行拼、去首尾空白），没有文字则 undefined", () => {
    const msg = (id: string, content: unknown[]) =>
      ({
        id,
        type: "core.user_message",
        actor: "user",
        trust: "principal",
        payload: { content },
      }) as unknown as Event
    expect(
      lastVisibleUserMessage([
        msg("u1", [{ type: "text", text: "old" }]),
        msg("u2", [
          { type: "text", text: " a", trust: "system" },
          { type: "image", mime: "image/png", data: "A" },
          { type: "text", text: "b " },
        ]),
      ]),
    ).toEqual({ eventId: "u2", text: "a\nb" })
    expect(
      lastVisibleUserMessage([msg("u1", [{ type: "image", mime: "image/png", data: "A" }])]),
    ).toBeUndefined()
  })

  it("显式 triggerMessage 与 reason 生效；nextSteps 可为空则不排'下一步'段", async () => {
    const log = new InMemoryEventLog()
    const lowering = new ScriptedLowering([
      {
        drafts: [
          doHandoff("h1", {
            summary: "All done except the final report.",
            nextSteps: [],
            triggerMessage: "Write the final report",
            reason: "phase_boundary",
          }),
        ],
      },
    ])
    const { result } = await drain(runLoop(config(lowering, log)))
    if (result.status !== "handoff") throw new Error(result.status)
    const ho = (await all(log)).at(-2) as Handoff
    expect(ho.payload.reason).toBe("phase_boundary")
    expect(ho.payload.triggerMessage).toBe("Write the final report")
    expect(ho.payload.summary).not.toContain("## Next steps")
    expect(ho.payload.summary).toContain("## Summary\nAll done except the final report.")
    // 模型自拟的触发消息不是用户说的：新会话里记在模型名下（#52）
    const last = (await all(log, result.toSessionId)).at(-1) as Event
    expect([last.type, last.actor, last.trust, last.provenance]).toEqual([
      "core.user_message",
      "model",
      "model",
      { source: "handoff", ref: ho.id },
    ])
  })

  it("pin 跟着走：可见且未被取代的宿主 pin 与模型 pin 复制到新会话开头（保留 meta 与 actor），被取代的不带；新会话再跑 pins() 不重复注入", async () => {
    const log = new InMemoryEventLog()
    const sockets = [handoff(), pins({ pins: ["Never touch the production database."] })]
    const lowering = new ScriptedLowering([
      { drafts: [callTool("p1", "pin", { text: "Old table name: users_v1" })] },
      {
        drafts: [
          callTool("p2", "pin", {
            text: "Old table name: users_legacy",
            replaces: 1,
          }),
        ],
      },
      { drafts: [doHandoff("h1", ARGS)] },
    ])
    const { result } = await drain(runLoop(config(lowering, log, { sockets })))
    if (result.status !== "handoff") throw new Error(result.status)
    const receipt = resultOf(await all(log), "h1")
    expect(textOf(receipt)).toContain("any pinned notes still in effect at the end of this turn")

    const fresh = await all(log, result.toSessionId)
    expect(fresh.map((e) => [e.seq, e.type, e.actor])).toEqual([
      [1, "core.system_note", "model"],
      [2, "core.system_note", "system"],
      [3, "core.system_note", "model"],
      [4, "core.user_message", "user"],
    ])
    const hostPin = fresh[1] as Note
    expect(hostPin.payload).toEqual({
      kind: "pin",
      text: "Never touch the production database.",
      meta: { pin: { source: "host", spec: "Never touch the production database." } },
    })
    expect(hostPin.trust).toBe("system")
    // 旧会话起步的 tools_bound 占了 id1，宿主 pin 的 id 顺延一位
    expect(hostPin.provenance).toEqual({ source: "handoff", ref: "id3" })
    const modelPin = fresh[2] as Note
    expect(modelPin.payload).toEqual({
      kind: "pin",
      text: "Old table name: users_legacy",
      pinId: 2,
      meta: { pin: { source: "model" } },
    })
    expect(modelPin.payload.supersedes).toBeUndefined()
    expect(modelPin.trust).toBe("model")
    expect(
      fresh.some((e) => e.type === "core.system_note" && (e as Note).payload.text.includes("users_v1")),
    ).toBe(false)

    // 新会话再跑一次（宿主起 runLoop，不带 input）：pins() 看到同名同文的宿主 pin，不再注入
    const lowering2 = new ScriptedLowering([{ drafts: [say("Continuing from the handoff.")] }])
    const cfg2 = config(lowering2, log, { sessionId: result.toSessionId, sockets })
    delete cfg2.input
    const second = await drain(runLoop(cfg2))
    expect(second.result.status).toBe("done")
    const seen = lowering2.requests[0]?.events ?? []
    expect(types(seen)).toEqual(["system_note", "system_note", "system_note", "user_message"])
    expect(types(await all(log, result.toSessionId))).toEqual([
      "system_note",
      "system_note",
      "system_note",
      "user_message",
      "tools_bound", // 新会话由 handoff 直接建起，这次 runLoop 起步才留下第一条快照
      "model_text",
      "budget_usage",
      "run_ended",
    ])
  })

  it("常驻快照 pin 不带进新会话：新会话是新段，首轮自己取一份当前的", async () => {
    const log = new InMemoryEventLog()
    let version = 1
    const sockets = [
      handoff(),
      pins({
        pins: [
          "Never touch the production database.",
          { name: "memory", snapshot: () => `index v${version}` },
        ],
      }),
    ]
    const { result } = await drain(
      runLoop(config(new ScriptedLowering([{ drafts: [doHandoff("h1", ARGS)] }]), log, { sockets })),
    )
    if (result.status !== "handoff") throw new Error(result.status)
    expect(textOf(resultOf(await all(log), "h1"))).toContain("any pinned notes still in effect")
    const carried = (await all(log, result.toSessionId)).filter(
      (e): e is Note => e.type === "core.system_note" && e.payload.kind === "pin",
    )
    expect(carried.map((n) => n.payload.text)).toEqual(["Never touch the production database."])

    version = 2
    const lowering2 = new ScriptedLowering([{ drafts: [say("Continuing from the handoff.")] }])
    const cfg2 = config(lowering2, log, { sessionId: result.toSessionId, sockets })
    delete cfg2.input
    await drain(runLoop(cfg2))
    const seen = (lowering2.requests[0]?.events ?? []).filter((e): e is Note => e.type === "core.system_note")
    expect(seen.map((n) => n.payload.text)).toContain("index v2")
    expect(seen.map((n) => n.payload.text)).not.toContain("index v1")
  })

  it("carryPins: false 时不带 pin", async () => {
    const log = new InMemoryEventLog()
    const lowering = new ScriptedLowering([
      { drafts: [callTool("p1", "pin", { text: "keep me" })] },
      { drafts: [doHandoff("h1", ARGS)] },
    ])
    const { result } = await drain(
      runLoop(config(lowering, log, { sockets: [handoff({ carryPins: false }), pins()] })),
    )
    if (result.status !== "handoff") throw new Error(result.status)
    expect(types(await all(log, result.toSessionId))).toEqual(["system_note", "user_message"])
    // 不带 pin 时回执也不提 pin
    const receipt = textOf(resultOf(await all(log), "h1"))
    expect(receipt).not.toContain("pinned")
    expect(receipt).toContain("3 next steps, the message to act on")
  })

  it("同轮其他工具照常执行，交接在轮末；同轮第二次 handoff 报错且只交接一次", async () => {
    const log = new InMemoryEventLog()
    const lowering = new ScriptedLowering([
      {
        drafts: [
          doHandoff("h1", ARGS),
          callTool("c1", "add", { a: 5, b: 6 }),
          doHandoff("h2", { ...ARGS, summary: "second" }),
        ],
      },
    ])
    const { result } = await drain(runLoop(config(lowering, log)))
    if (result.status !== "handoff") throw new Error(result.status)
    const old = await all(log)
    expect(textOf(resultOf(old, "c1"))).toBe("11")
    expect(resultOf(old, "h2").payload.isError).toBe(true)
    expect(textOf(resultOf(old, "h2"))).toContain("already scheduled")
    expect(old.filter((e) => e.type === "core.handoff")).toHaveLength(1)
    expect((old.at(-2) as Handoff).payload.summary).toBe(NOTE)
  })

  it("入参不合法 → isError、不交接、run 正常结束", async () => {
    const log = new InMemoryEventLog()
    const lowering = new ScriptedLowering([
      {
        drafts: [
          doHandoff("h1", { summary: "", nextSteps: [] }),
          doHandoff("h2", { summary: "x", nextSteps: "no" }),
        ],
      },
      { drafts: [say("好吧，继续")] },
    ])
    const { result } = await drain(runLoop(config(lowering, log)))
    expect(result.status).toBe("done")
    const old = await all(log)
    expect(textOf(resultOf(old, "h1"))).toContain("`summary`")
    expect(textOf(resultOf(old, "h2"))).toContain("`nextSteps`")
    expect(old.some((e) => e.type === "core.handoff")).toBe(false)
  })

  it("与 compact 共存：handoff 排在前面时模型同轮调 compact 再 handoff，整理入日志且交接发生", async () => {
    const log = new InMemoryEventLog()
    const lowering = new ScriptedLowering([
      { drafts: [callTool("c1", "add", { a: 1, b: 2 })] },
      {
        drafts: [callTool("k1", "compact", { summary: "1+2=3 done", keep: ["3"] }), doHandoff("h1", ARGS)],
      },
    ])
    const { result } = await drain(runLoop(config(lowering, log, { sockets: [handoff(), compact()] })))
    expect(result.status).toBe("handoff")
    const old = await all(log)
    expect(old.some((e) => e.type === "core.compaction")).toBe(true)
    expect(old.at(-2)?.type).toBe("core.handoff")
    expect(old.at(-1)?.type).toBe("core.run_ended")
  })

  it("构造选项：rules 可替换或关闭", async () => {
    expect((await contributionsOf(handoff())).systemPrompt).toBe(HANDOFF_RULES)
    expect((await contributionsOf(handoff({ rules: false }))).systemPrompt).toBeUndefined()
    expect((await contributionsOf(handoff({ rules: "自定义" }))).systemPrompt).toBe("自定义")
    expect((await contributionsOf(handoff())).tools.map((t) => t.name)).toEqual(["handoff"])
  })

  it("carryPins: false 时工具说明与规则不提 pinned notes（告诉模型的事要兑现）；缺省文案逐字不变", async () => {
    const off = await contributionsOf(handoff({ carryPins: false }))
    expect(off.tools[0]?.description).not.toMatch(/\bpin/i)
    expect(off.systemPrompt).not.toMatch(/\bpin/i)
    expect(off.tools[0]?.description).toBe(handoffToolDescription(false))
    expect(off.systemPrompt).toBe(handoffRules(false))
    // 其余措辞不动：只去掉 pin 那半句
    expect(off.tools[0]?.description).toContain(
      "your `summary`, your `nextSteps`, and the message it should act on;",
    )
    expect(off.systemPrompt).toContain("starts a fresh one carrying only your summary and next steps.")

    const on = await contributionsOf(handoff())
    expect(on.tools[0]?.description).toBe(HANDOFF_TOOL_DESCRIPTION)
    expect(on.systemPrompt).toBe(HANDOFF_RULES)
    expect(on.tools[0]?.description).toContain("the pinned notes")
    expect(on.systemPrompt).toContain("the pinned notes")
  })
})

describe("handoff 纯函数", () => {
  it("parseHandoffArgs：规范化与拒绝", () => {
    expect(parseHandoffArgs({ summary: " s ", nextSteps: [" a ", "", "b"], reason: " r " })).toEqual({
      summary: "s",
      nextSteps: ["a", "b"],
      reason: "r",
    })
    expect(() => parseHandoffArgs(null)).toThrow("expects an object")
    expect(() => parseHandoffArgs({ nextSteps: [] })).toThrow("`summary`")
    expect(() => parseHandoffArgs({ summary: "s" })).toThrow("`nextSteps`")
    expect(() => parseHandoffArgs({ summary: "s", nextSteps: [1] })).toThrow("`nextSteps`")
    expect(() => parseHandoffArgs({ summary: "s", nextSteps: [], triggerMessage: " " })).toThrow(
      "`triggerMessage`",
    )
  })
})

describe("handoff × 审批同轮（R2）", () => {
  it("模型同轮调了 handoff 与需审批的工具：暂停后续跑，补齐结果时仍按回执交接（意图从日志重建，不靠内存）", async () => {
    const deploy = defineTool<{ env: string }>({
      name: "deploy",
      description: "上线",
      inputSchema: { type: "object" },
      needsApproval: true,
      execute: ({ env }) => `已上线 ${env}`,
    })
    const log = new InMemoryEventLog()
    const handoffs: [string, string][] = []
    const lowering = new ScriptedLowering([
      { drafts: [doHandoff("h1", ARGS), callTool("c2", "deploy", { env: "prod" })] },
      { drafts: [say("不该再问到模型")] },
    ])
    const cfg = config(lowering, log, {
      tools: [addTool, deploy],
      onHandoff: (a, b) => void handoffs.push([a, b]),
    })
    const first = await drain(runLoop(cfg))
    expect(first.result.status).toBe("paused")
    if (first.result.status !== "paused") return
    expect(first.result.reason).toBe("approval")
    expect(textOf(resultOf(await all(log), "h1"))).toContain("Handoff scheduled")

    // 另起一次 run（模拟别的进程续跑）：handoff() 是新实例，内存里没有意图
    const { input: _noInput, ...resumeCfg } = cfg
    const second = await drain(
      runLoop({
        ...resumeCfg,
        sockets: [handoff()],
        resume: first.result.state,
        decisions: [{ toolCallId: "c2", approved: true, by: "boss" }],
      }),
    )
    expect(second.result.status).toBe("handoff")
    if (second.result.status !== "handoff") return
    expect(handoffs).toEqual([[SESSION, second.result.toSessionId]])
    expect(lowering.requests).toHaveLength(1)
    const old = await all(log)
    expect(types(old).slice(-8)).toEqual([
      "tools_bound", // 续跑起步同样留快照：每个 run 的第一条，排在 run_resumed / 回执之前
      "run_resumed",
      "approval_decision",
      "tool_started", // deploy 是写工具：执行前先记开始动手
      "tool_result",
      "system_note", // 批准说明与结果同批落
      "handoff",
      "run_ended",
    ])
    const ho = old.at(-2) as Handoff
    expect(ho.payload).toMatchObject({ summary: NOTE, triggerMessage: "把库迁移到 pg，必须保留旧表" })
    expect(types(await all(log, second.result.toSessionId))).toEqual(["system_note", "user_message"])
  })

  it("用户停止后发新消息：回执之后有用户消息，旧意图作废（普通轮次的快照里看不到本轮模型输出，只能靠用户消息判）", async () => {
    const deploy = defineTool<{ env: string }>({
      name: "deploy",
      description: "上线",
      inputSchema: { type: "object" },
      needsApproval: true,
      execute: ({ env }) => `已上线 ${env}`,
    })
    const log = new InMemoryEventLog()
    const lowering = new ScriptedLowering([
      { drafts: [doHandoff("h1", ARGS), callTool("c2", "deploy", { env: "prod" })] },
      { drafts: [say("好，换个事")] },
    ])
    const cfg = config(lowering, log, { tools: [addTool, deploy] })
    const first = await drain(runLoop(cfg))
    expect(first.result.status).toBe("paused")
    // 用户点停止：收尾 run 把 deploy 记为没执行，按设计不调 onTurnEnd
    const { input: _noInput, ...stopCfg } = cfg
    const ac = new AbortController()
    ac.abort(new RunStop("user"))
    const stopped = await drain(runLoop({ ...stopCfg, sockets: [handoff()], signal: ac.signal }))
    expect(stopped.result.status).toBe("paused")
    // 用户改了方向，模型只回一段文字：不该兑现旧的交接
    const third = await drain(runLoop({ ...cfg, sockets: [handoff()], input: "算了，换个事" }))
    expect(third.result.status).toBe("done")
    expect(types(await all(log))).not.toContain("handoff")
  })

  it("批准挂起调用时顺带发新消息：补齐结果后不交接、接着问模型（回执里写的作废条件要兑现）", async () => {
    const deploy = defineTool<{ env: string }>({
      name: "deploy",
      description: "上线",
      inputSchema: { type: "object" },
      needsApproval: true,
      execute: ({ env }) => `已上线 ${env}`,
    })
    const log = new InMemoryEventLog()
    const handoffs: [string, string][] = []
    const lowering = new ScriptedLowering([
      { drafts: [doHandoff("h1", ARGS), callTool("c2", "deploy", { env: "prod" })] },
      { drafts: [say("已上线，顺便看了下日志")] },
    ])
    const cfg = config(lowering, log, {
      tools: [addTool, deploy],
      onHandoff: (a, b) => void handoffs.push([a, b]),
    })
    const first = await drain(runLoop(cfg))
    expect(first.result.status).toBe("paused")
    if (first.result.status !== "paused") return
    const second = await drain(
      runLoop({
        ...cfg,
        sockets: [handoff()],
        input: "可以上线。顺便看下错误日志",
        resume: first.result.state,
        decisions: [{ toolCallId: "c2", approved: true, by: "boss" }],
      }),
    )
    expect(second.result.status).toBe("done")
    expect(handoffs).toEqual([])
    expect(types(await all(log))).not.toContain("handoff")
    // 补齐 deploy 之后模型被问到了：会话在原地继续
    expect(lowering.requests).toHaveLength(2)
  })

  it("已交接过、或回执之后模型又开了新一轮：不重建意图", async () => {
    const log = new InMemoryEventLog()
    const lowering = new ScriptedLowering([
      { drafts: [callTool("c1", "add", { a: 1, b: 2 })] },
      { drafts: [doHandoff("h1", ARGS)] },
    ])
    const { result } = await drain(runLoop(config(lowering, log)))
    expect(result.status).toBe("handoff")
    // 交接后的日志里 handoff 事件在末尾 → 不再重建
    expect(unfinishedHandoffArgs(await all(log))).toBeUndefined()
    // 回执之后又有新的模型输出（人为拼一段）→ 旧意图作废
    const events = (await all(log)).filter((e) => e.type !== "core.handoff")
    expect(unfinishedHandoffArgs(events)?.summary).toBe(ARGS.summary)
    const withNewTurn = [
      ...events,
      { ...(events[0] as Event), type: "core.model_text", payload: { text: "x" } },
    ]
    expect(unfinishedHandoffArgs(withNewTurn)).toBeUndefined()
    // 回执之后用户又开口了（停止后发新消息、续跑带新话）→ 旧意图作废
    const withUserMessage: Event[] = [
      ...events,
      {
        ...(events[0] as Event),
        type: "core.user_message",
        actor: "user",
        payload: { content: [{ type: "text", text: "换个事" }] },
      },
    ]
    expect(unfinishedHandoffArgs(withUserMessage)).toBeUndefined()
  })
})

describe("handoff × 同批 pin（BUG-261212-6）：带走的是轮末仍生效的 pin", () => {
  const pinsIn = (events: readonly Event[]) =>
    events.filter((e): e is Note => e.type === "core.system_note" && (e as Note).payload.kind === "pin")
  /** 新会话开场里的 pin 文字，按顺序 */
  const carriedTexts = async (log: InMemoryEventLog, to: string) =>
    pinsIn(await all(log, to)).map((n) => n.payload.text)

  it("同批先替换 pin 再 handoff：新会话带新的 v2，不带被取代的 v1", async () => {
    const log = new InMemoryEventLog()
    const lowering = new ScriptedLowering([
      { drafts: [callTool("p1", "pin", { text: "limit v1" })] },
      {
        drafts: [callTool("p2", "pin", { text: "limit v2", replaces: 1 }), doHandoff("h1", ARGS)],
      },
    ])
    const { result } = await drain(runLoop(config(lowering, log, { sockets: [handoff(), pins()] })))
    if (result.status !== "handoff") throw new Error(result.status)
    expect(await carriedTexts(log, result.toSessionId)).toEqual(["limit v2"])
  })

  it("handoff 在前、替换 pin 在后（同批）：也带 v2——意图在轮末才算", async () => {
    const log = new InMemoryEventLog()
    const lowering = new ScriptedLowering([
      { drafts: [callTool("p1", "pin", { text: "limit v1" })] },
      {
        drafts: [doHandoff("h1", ARGS), callTool("p2", "pin", { text: "limit v2", replaces: 1 })],
      },
    ])
    const { result } = await drain(runLoop(config(lowering, log, { sockets: [handoff(), pins()] })))
    if (result.status !== "handoff") throw new Error(result.status)
    expect(textOf(resultOf(await all(log), "p2"))).toBe(
      "Replaced. The new note has id 2; id 1 is no longer valid.",
    )
    expect(await carriedTexts(log, result.toSessionId)).toEqual(["limit v2"])
  })

  it("撤掉的不带，含同批先交接再撤；带过去的保留编号（老笔记的 seq 就此写定），新会话接着往上数", async () => {
    const log = new InMemoryEventLog()
    // 升级前钉的一条，没有编号
    await log.append([
      {
        id: "old-note",
        seq: 1,
        at: 1,
        sessionId: SESSION,
        type: "core.system_note",
        schemaVersion: 1,
        actor: "model",
        trust: "model",
        provenance: { source: "pins" },
        payload: { kind: "pin", text: "old", meta: { pin: { source: "model" } } },
      } as Event,
    ])
    const sockets = [handoff(), pins({ pins: ["Never touch the production database."] })]
    const lowering = new ScriptedLowering([
      {
        drafts: [
          callTool("p1", "pin", { text: "a" }),
          callTool("p2", "pin", { text: "b" }),
          callTool("p3", "pin", { text: "c" }),
        ],
      },
      { drafts: [callTool("r1", "pin", { remove: 2 })] },
      { drafts: [doHandoff("h1", ARGS), callTool("r2", "pin", { remove: 3 })] },
    ])
    const { result } = await drain(runLoop(config(lowering, log, { sockets })))
    if (result.status !== "handoff") throw new Error(result.status)
    const to = result.toSessionId
    expect(pinsIn(await all(log, to)).map((n) => [n.payload.text, n.payload.pinId])).toEqual([
      ["old", 1],
      ["Never touch the production database.", undefined],
      ["c", 4],
    ])

    const next = new ScriptedLowering([
      { drafts: [callTool("n1", "pin", { text: "d" }), callTool("n2", "pin", { remove: 1 })] },
      { drafts: [say("好")] },
    ])
    const cfg = config(next, log, { sessionId: to, sockets })
    delete cfg.input
    await drain(runLoop(cfg))
    const later = await all(log, to)
    expect(textOf(resultOf(later, "n1"))).toBe("Pinned, id 5.")
    expect(textOf(resultOf(later, "n2"))).toBe("Removed. Id 1 is no longer valid.")
  })

  it("beforeModel 注入的宿主 pin + 同批新钉的 pin + handoff：新会话里各只有一份", async () => {
    const log = new InMemoryEventLog()
    const lowering = new ScriptedLowering([
      { drafts: [callTool("p1", "pin", { text: "limit v1" }), doHandoff("h1", ARGS)] },
    ])
    const sockets = [handoff(), pins({ pins: ["Never touch the production database."] })]
    const { result } = await drain(runLoop(config(lowering, log, { sockets })))
    if (result.status !== "handoff") throw new Error(result.status)
    expect(await carriedTexts(log, result.toSessionId)).toEqual([
      "Never touch the production database.",
      "limit v1",
    ])
  })

  it("宿主抽取式 pin 当轮刚变 + handoff：只带新的那条（取代集合含本轮注入的宿主 pin）", async () => {
    const log = new InMemoryEventLog()
    const lowering = new ScriptedLowering([
      { drafts: [callTool("c1", "add", { a: 1, b: 2 })] },
      { drafts: [doHandoff("h1", ARGS)] },
    ])
    const sockets = [
      handoff(),
      pins({ tool: false, pins: [{ name: "rule", extract: (ctx) => `rule v${ctx.session.turn}` }] }),
    ]
    const { result } = await drain(runLoop(config(lowering, log, { sockets })))
    if (result.status !== "handoff") throw new Error(result.status)
    // 第二轮的视图里新旧两条都在（旧的要到下次整理才不幸存）；v2 取代 v1 的说明是本轮注入的，不在轮初快照里
    expect(pinsIn(lowering.requests[1]?.events ?? []).map((n) => n.payload.text)).toEqual([
      "rule v1",
      "rule v2",
    ])
    expect(await carriedTexts(log, result.toSessionId)).toEqual(["rule v2"])
  })

  it("carriedPins(ctx, extra)：extra 里的 pin 接在视图之后、按 seq 去重，extra 里的取代说明生效；缺省不传只看视图", () => {
    const note = (id: string, seq: number, text: string, supersedes?: string[]): Note =>
      ({
        id,
        seq,
        at: 1_800_000_000_000,
        sessionId: SESSION,
        type: "core.system_note",
        schemaVersion: 1,
        actor: "model",
        trust: "model",
        payload: {
          kind: "pin",
          text,
          meta: { pin: { source: "model" } },
          ...(supersedes ? { supersedes } : {}),
        },
      }) as Note
    const v1 = note("a", 2, "v1")
    const other = note("b", 3, "other")
    const v2 = note("c", 5, "v2", ["a"])
    const ctx = { timeline: [v1, other], events: [v1, other] } as unknown as TurnContext
    const texts = (drafts: readonly EventDraft[]) => drafts.map((d) => (d.payload as Note["payload"]).text)
    expect(texts(carriedPins(ctx))).toEqual(["v1", "other"])
    // other 同时出现在视图与 extra（填法不同的循环兜底）：只带一份；v2 取代 v1
    expect(texts(carriedPins(ctx, [other, v2]))).toEqual(["other", "v2"])
  })

  it("carriedPins 照带原 pin 的信任标注：宿主手写的 actor system + untrusted pin 交接后仍是 untrusted", () => {
    const hostPin = {
      id: "p",
      seq: 2,
      at: 1_800_000_000_000,
      sessionId: SESSION,
      type: "core.system_note",
      schemaVersion: 1,
      actor: "system",
      trust: "untrusted",
      payload: { kind: "pin", text: "from a web page" },
    } as unknown as Event
    const ctx = { timeline: [hostPin], events: [hostPin] } as unknown as TurnContext
    const [carried] = carriedPins(ctx)
    expect([carried?.actor, carried?.trust]).toEqual(["system", "untrusted"])
  })
})
