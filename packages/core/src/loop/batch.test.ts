import { describe, expect, it } from "vitest"
import type { Event } from "../events/base.js"
import { createCoreEvent, type EventDraft } from "../events/create.js"
import { createCoreRegistry } from "../events/registry.js"
import { InMemoryEventLog } from "../store/in-memory.js"
import { callTool, ScriptedLowering, say } from "../testing/scripted-lowering.js"
import { toolBatchOf } from "./batch.js"
import { runLoop } from "./run-loop.js"
import { pendingToolCalls } from "./state.js"
import { RunStop } from "./stop.js"
import { defineTool } from "./tools.js"
import type { LoopConfig, RunResult, Socket, Tool, ToolBatch, ToolCallEvent } from "./types.js"

const registry = createCoreRegistry()
const MODEL = { provider: "scripted", id: "scripted" }
const SESSION = "s1"

function deterministic() {
  let t = 1_800_000_000_000
  let n = 0
  return { now: () => ++t, newId: () => `id${++n}` }
}

async function drain(gen: AsyncGenerator<Event, RunResult>): Promise<RunResult> {
  while (true) {
    const step = await gen.next()
    if (step.done) return step.value
  }
}

/** 按 x 的值决定成败：x < 0 抛错、x === 0 返回 isError，其余成功 */
const act = defineTool<{ x: number }>({
  name: "act",
  description: "",
  inputSchema: { type: "object" },
  validate: (a) => {
    if (typeof (a as { x?: unknown }).x !== "number") throw new Error("x must be a number")
    return a as { x: number }
  },
  execute: ({ x }) => {
    if (x < 0) throw new Error("boom")
    if (x === 0) return { content: [{ type: "text", text: "nope" }], isError: true }
    return x
  },
})
const deploy: Tool = {
  name: "deploy",
  description: "",
  inputSchema: {},
  needsApproval: true,
  execute: () => "ok",
}
const pick: Tool = { name: "pick", description: "", inputSchema: {}, side: "client" }

/** ctx.batch 在某个时刻的快照（批本身随落随更，要比较就得拷贝） */
interface Snap {
  where: string
  calls: string[]
  results: string[]
  held: string[]
  resumed: boolean
}
const snapOf = (where: string, b: ToolBatch): Snap => ({
  where,
  calls: b.calls.map((c) => c.payload.toolCallId),
  results: b.results.map((r) => r.payload.toolCallId),
  held: [...b.held],
  resumed: b.resumed,
})

function probe(snaps: Snap[]): Socket {
  return {
    beforeModel: (ctx) => {
      snaps.push(snapOf("beforeModel", ctx.batch))
      return undefined
    },
    beforeTool: (ctx, call) => {
      snaps.push(snapOf(`beforeTool:${call.payload.toolCallId}`, ctx.batch))
      return undefined
    },
    onTurnEnd: (ctx) => {
      snaps.push(snapOf("onTurnEnd", ctx.batch))
      return undefined
    },
  }
}

function config(lowering: ScriptedLowering, log: InMemoryEventLog, extra: Partial<LoopConfig>): LoopConfig {
  return {
    sessionId: SESSION,
    log,
    lowering,
    model: MODEL,
    tools: [act, deploy, pick],
    ...deterministic(),
    ...extra,
  }
}

async function appendDraft(log: InMemoryEventLog, draft: EventDraft): Promise<void> {
  const tailSeq = (await log.tail(SESSION, 1))[0]?.seq ?? 0
  await log.append([createCoreEvent(registry, { ...draft, sessionId: SESSION, seq: tailSeq + 1 } as never)])
}

describe("TurnContext.batch：runLoop 随落随更", () => {
  it("六种结果路径都登记进 results（顺序同日志）；beforeTool 处理第 k 个时只看得见前面落下的", async () => {
    const log = new InMemoryEventLog()
    const lowering = new ScriptedLowering([
      {
        drafts: [
          callTool("c1", "act", { x: 1 }), // 成功
          callTool("c2", "act", { x: 0 }), // isError
          callTool("c3", "act", { x: -1 }), // 抛错
          callTool("c4", "act", { y: 1 }), // 入参不合法
          callTool("c5", "nope", {}), // 未知工具
          callTool("c6", "act", { x: 2 }), // block
        ],
      },
      { drafts: [say("done")] },
    ])
    const snaps: Snap[] = []
    const blocker: Socket = {
      beforeTool: (_ctx, call) => (call.payload.toolCallId === "c6" ? { block: "no" } : undefined),
    }
    const result = await drain(
      runLoop(config(lowering, log, { input: "go", sockets: [probe(snaps), blocker] })),
    )
    expect(result.status).toBe("done")
    expect(snaps[0]).toEqual({ where: "beforeModel", calls: [], results: [], held: [], resumed: false })
    const all = ["c1", "c2", "c3", "c4", "c5", "c6"]
    expect(snaps.find((s) => s.where === "beforeTool:c1")).toMatchObject({ calls: all, results: [] })
    expect(snaps.find((s) => s.where === "beforeTool:c4")).toMatchObject({ results: ["c1", "c2", "c3"] })
    expect(snaps.find((s) => s.where === "onTurnEnd")).toEqual({
      where: "onTurnEnd",
      calls: all,
      results: all,
      held: [],
      resumed: false,
    })
  })

  it("审批请求不进 results、进 held；客户端工具同样进 held；审批被拒的结果进 results", async () => {
    const log = new InMemoryEventLog()
    const lowering = new ScriptedLowering([
      { drafts: [callTool("c1", "deploy", {}), callTool("c2", "pick", {}), callTool("c3", "act", { x: 1 })] },
      { drafts: [say("ok")] },
    ])
    const snaps: Snap[] = []
    const cfg = config(lowering, log, { sockets: [probe(snaps)] })
    const first = await drain(runLoop({ ...cfg, input: "go" }))
    expect(first.status).toBe("paused")
    expect(snaps.find((s) => s.where === "beforeTool:c3")).toMatchObject({ results: [], held: ["c1", "c2"] })

    // 续跑：c1 被拒、c2 由宿主回填 —— 补跑轮的批是原批全部，预置已落的
    await appendDraft(log, {
      type: "core.tool_result",
      actor: "tool",
      payload: { toolCallId: "c2", name: "pick", content: [{ type: "text", text: "a.txt" }], isError: false },
    })
    snaps.length = 0
    const second = await drain(
      runLoop({ ...cfg, decisions: [{ toolCallId: "c1", approved: false, by: "boss" }] }),
    )
    expect(second.status).toBe("done")
    // 审批被拒的调用不经 beforeTool，直接落拒绝结果；补跑轮预置的是上次已落的 c3 与宿主回填的 c2
    expect(snaps.find((s) => s.where === "onTurnEnd")).toEqual({
      where: "onTurnEnd",
      calls: ["c1", "c2", "c3"],
      results: ["c3", "c2", "c1"],
      held: [],
      resumed: true,
    })
  })

  it("批中途中止：正常路径不进 onTurnEnd（全库审查 2026-11-25 #11），以 paused(host) 收场；续跑补跑轮预置上次已落的", async () => {
    const log = new InMemoryEventLog()
    const ac = new AbortController()
    const stopper = defineTool<{ x: number }>({
      name: "stopper",
      description: "",
      inputSchema: { type: "object" },
      execute: () => {
        ac.abort()
        return { content: [{ type: "text", text: "failed" }], isError: true }
      },
    })
    const lowering = new ScriptedLowering([
      { drafts: [callTool("c1", "stopper", { x: 1 }), callTool("c2", "act", { x: 1 })] },
      { drafts: [say("ok")] },
    ])
    const snaps: Snap[] = []
    const cfg = config(lowering, log, { tools: [act, stopper], sockets: [probe(snaps)] })
    const first = await drain(runLoop({ ...cfg, input: "go", signal: ac.signal }))
    expect(first).toMatchObject({ status: "paused", reason: "host" })
    expect(snaps.find((s) => s.where === "onTurnEnd")).toBeUndefined()
    expect(snaps.find((s) => s.where === "beforeTool:c1")).toMatchObject({ calls: ["c1", "c2"], results: [] })

    snaps.length = 0
    await drain(runLoop(cfg))
    expect(snaps.find((s) => s.where === "beforeTool:c2")).toEqual({
      where: "beforeTool:c2",
      calls: ["c1", "c2"],
      results: ["c1"],
      held: [],
      resumed: true,
    })
  })
})

describe("回填收尾轮（BUG-261212-5）：input 补齐上次那批的最后几个结果，先让 Socket 收尾再问模型", () => {
  const filled = (toolCallId: string): EventDraft => ({
    type: "core.tool_result",
    actor: "tool",
    payload: { toolCallId, name: "pick", content: [{ type: "text", text: "a.txt" }], isError: false },
  })

  it("补齐最后一项：先 onTurnEnd（原批全部、预置已落结果、resumed），再拉 pullInput、再问模型；没意见照常继续", async () => {
    const log = new InMemoryEventLog()
    const lowering = new ScriptedLowering([
      { drafts: [callTool("c1", "pick", {}), callTool("c2", "act", { x: 1 })] },
      { drafts: [say("收到")] },
    ])
    const snaps: Snap[] = []
    const order: string[] = []
    const cfg = config(lowering, log, { sockets: [probe(snaps)] })
    const first = await drain(runLoop({ ...cfg, input: "go" }))
    expect(first.status).toBe("paused")

    snaps.length = 0
    const second = await drain(
      runLoop({
        ...cfg,
        input: [filled("c1")],
        sockets: [
          probe(snaps),
          {
            onTurnEnd: () => void order.push("onTurnEnd"),
            beforeModel: () => void order.push("beforeModel"),
          },
        ],
        pullInput: () => {
          order.push("pull")
          return []
        },
      }),
    )
    expect(second.status).toBe("done")
    expect(snaps[0]).toEqual({
      where: "onTurnEnd",
      calls: ["c1", "c2"],
      results: ["c2", "c1"],
      held: [],
      resumed: true,
    })
    expect(snaps[1]).toMatchObject({ where: "beforeModel", resumed: false, calls: [] })
    // 收尾轮不拉 pullInput：本迭代不问模型
    expect(order.slice(0, 3)).toEqual(["onTurnEnd", "pull", "beforeModel"])
    expect(lowering.requests).toHaveLength(2)
  })

  it("Socket 在收尾轮判 stop：不再问模型、run_ended(done)", async () => {
    const log = new InMemoryEventLog()
    const lowering = new ScriptedLowering([
      { drafts: [callTool("c1", "pick", {})] },
      { drafts: [say("不该被请求")] },
    ])
    const cfg = config(lowering, log, {})
    await drain(runLoop({ ...cfg, input: "go" }))
    const finisher: Socket = { onTurnEnd: (ctx) => (ctx.batch.resumed ? "stop" : undefined) }
    const result = await drain(runLoop({ ...cfg, input: [filled("c1")], sockets: [finisher] }))
    expect(result.status).toBe("done")
    expect(lowering.requests).toHaveLength(1)
    const tail = (await log.tail(SESSION, 1))[0]
    expect(tail?.type).toBe("core.run_ended")
  })

  it("部分回填（还剩 pending）：走原补跑段，行为不变；补齐最后一项那次才进收尾轮", async () => {
    const log = new InMemoryEventLog()
    const lowering = new ScriptedLowering([
      { drafts: [callTool("c1", "pick", {}), callTool("c2", "pick", {})] },
      { drafts: [say("收到")] },
    ])
    const snaps: Snap[] = []
    const cfg = config(lowering, log, { sockets: [probe(snaps)] })
    await drain(runLoop({ ...cfg, input: "go" }))

    snaps.length = 0
    const partial = await drain(runLoop({ ...cfg, input: [filled("c1")] }))
    expect(partial).toMatchObject({ status: "paused", reason: "host" })
    // 补跑段：c2 又转等客户端、批里有挂起，不进 onTurnEnd
    expect(snaps.map((s) => s.where)).toEqual(["beforeTool:c2"])
    expect(lowering.requests).toHaveLength(1)

    snaps.length = 0
    const rest = await drain(runLoop({ ...cfg, input: [filled("c2")] }))
    expect(rest.status).toBe("done")
    expect(snaps[0]).toEqual({
      where: "onTurnEnd",
      calls: ["c1", "c2"],
      results: ["c1", "c2"],
      held: [],
      resumed: true,
    })
  })

  it("投影期间被停止：收尾轮先查中止，以 paused(host, stopped) 收场，不进 onTurnEnd（Socket 判 handoff 也不交接）", async () => {
    const log = new InMemoryEventLog()
    const lowering = new ScriptedLowering([{ drafts: [callTool("c1", "pick", {})] }])
    const cfg = config(lowering, log, {})
    await drain(runLoop({ ...cfg, input: "go" }))

    const ac = new AbortController()
    let turnEnds = 0
    const handing: Socket = {
      onTurnEnd: () => {
        turnEnds++
        return { handoff: { summary: "交接", reason: "test" } }
      },
    }
    const result = await drain(
      runLoop({
        ...cfg,
        input: [filled("c1")],
        sockets: [handing],
        signal: ac.signal,
        // 投影估算时停止：循环顶部那道检查已过
        projection: {
          estimate: () => {
            if (!ac.signal.aborted) ac.abort(new RunStop())
            return 1
          },
        },
      }),
    )
    expect(result).toMatchObject({ status: "paused", reason: "host" })
    expect(turnEnds).toBe(0)
    const tail = (await log.tail(SESSION, 1))[0]
    expect(tail?.type).toBe("core.run_paused")
    expect(tail?.payload).toMatchObject({ stopped: true })
    const types: string[] = []
    for await (const e of log.read(SESSION)) types.push(e.type)
    expect(types).not.toContain("core.handoff")
  })

  it("非停止中止（断线、丢租约）不丢收尾：投影期间、或回填落盘后循环顶部之前到达，收尾 Socket 照样判 stop，不再问模型", async () => {
    for (const when of ["projection", "after-input"] as const) {
      const log = new InMemoryEventLog()
      const lowering = new ScriptedLowering([
        { drafts: [callTool("c1", "pick", {})] },
        { drafts: [say("不该被请求")] },
      ])
      const cfg = config(lowering, log, {})
      await drain(runLoop({ ...cfg, input: "go" }))

      const ac = new AbortController()
      const finisher: Socket = { onTurnEnd: (ctx) => (ctx.batch.resumed ? "stop" : undefined) }
      const gen = runLoop({
        ...cfg,
        input: [filled("c1")],
        sockets: [finisher],
        signal: ac.signal,
        ...(when === "projection"
          ? {
              projection: {
                estimate: () => {
                  if (!ac.signal.aborted) ac.abort()
                  return 1
                },
              },
            }
          : {}),
      })
      let result: RunResult | undefined
      while (result === undefined) {
        const step = await gen.next()
        if (step.done) result = step.value
        // 消费方收到回填结果时中止：input 已落盘，循环顶部那道检查还没到
        else if (when === "after-input" && step.value.type === "core.tool_result") ac.abort()
      }
      expect(result.status, when).toBe("done")
      expect(lowering.requests, when).toHaveLength(1)
    }
  })

  it("解析赢了、写 tools_bound 之前被非停止中止：不收尾、按中止暂停，不写 run_ended(done)（每个 run 以 tools_bound 开头）", async () => {
    /** 第一次被读时中止的日志：runLoop 的第一次读是起步时间线，此时 Socket 解析已赢、tools_bound 还没写 */
    class AbortOnFirstRead extends InMemoryEventLog {
      armed: AbortController | undefined
      override read(sessionId: string, opts?: Parameters<InMemoryEventLog["read"]>[1]) {
        const ac = this.armed
        this.armed = undefined
        ac?.abort()
        return super.read(sessionId, opts)
      }
    }
    const log = new AbortOnFirstRead()
    const lowering = new ScriptedLowering([
      { drafts: [callTool("c1", "pick", {})] },
      { drafts: [say("不该被请求")] },
    ])
    const cfg = config(lowering, log, {})
    await drain(runLoop({ ...cfg, input: "go" }))

    const ac = new AbortController()
    log.armed = ac
    let turnEnds = 0
    const finisher: Socket = {
      onTurnEnd: (ctx) => {
        turnEnds++
        return ctx.batch.resumed ? "stop" : undefined
      },
    }
    const before = (await log.tail(SESSION, 1))[0]?.seq ?? 0
    const result = await drain(
      runLoop({ ...cfg, input: [filled("c1")], sockets: [finisher], signal: ac.signal }),
    )
    expect(ac.signal.aborted).toBe(true)
    expect(result).toMatchObject({ status: "paused", reason: "host" })
    expect(turnEnds).toBe(0)
    expect(lowering.requests).toHaveLength(1)
    const types: string[] = []
    for await (const e of log.read(SESSION, { fromSeq: before + 1 })) types.push(e.type)
    // 本 run 没有 tools_bound：回填照写（input 已过校验），以 run_paused 收尾
    expect(types).toEqual(["core.tool_result", "core.run_paused"])
  })

  it("非停止中止、收尾 Socket 没意见：不问模型，下一次迭代在循环顶部按中止暂停", async () => {
    const log = new InMemoryEventLog()
    const lowering = new ScriptedLowering([
      { drafts: [callTool("c1", "pick", {})] },
      { drafts: [say("不该被请求")] },
    ])
    const snaps: Snap[] = []
    const cfg = config(lowering, log, { sockets: [probe(snaps)] })
    await drain(runLoop({ ...cfg, input: "go" }))
    const ac = new AbortController()
    snaps.length = 0
    const result = await drain(
      runLoop({
        ...cfg,
        input: [filled("c1")],
        signal: ac.signal,
        projection: {
          estimate: () => {
            if (!ac.signal.aborted) ac.abort()
            return 1
          },
        },
      }),
    )
    expect(result).toMatchObject({ status: "paused", reason: "host" })
    expect(snaps.map((s) => s.where)).toEqual(["onTurnEnd"])
    expect(lowering.requests).toHaveLength(1)
  })
})

describe("toolBatchOf", () => {
  const ev = (seq: number, draft: EventDraft): Event =>
    createCoreEvent(registry, { ...draft, sessionId: SESSION, seq, id: `e${seq}` } as never)
  const call = (seq: number, id: string): Event => ev(seq, callTool(id, "act", { x: 1 }) as EventDraft)
  const result = (seq: number, id: string): Event =>
    ev(seq, {
      type: "core.tool_result",
      actor: "tool",
      payload: { toolCallId: id, name: "act", content: [], isError: false },
    })
  const user = (seq: number): Event =>
    ev(seq, {
      type: "core.user_message",
      actor: "user",
      payload: { content: [{ type: "text", text: "hi" }] },
    })
  const usage = (seq: number): Event =>
    ev(seq, {
      type: "core.budget_usage",
      actor: "system",
      payload: { tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, toolCalls: 1, wallMs: 1 },
    })
  const ids = (b: { calls: readonly ToolCallEvent[] }) => b.calls.map((c) => c.payload.toolCallId)

  it("只取遗留调用所在那批；运维事件夹在同一次输出中间不切段；预置这批已落的结果", () => {
    const timeline = [
      user(1),
      call(2, "a1"),
      result(3, "a1"),
      call(4, "b1"),
      usage(5), // TanStack 的 onUsage 早于输出收尾时会夹在中间
      call(6, "b2"),
      call(7, "b3"),
      result(8, "b1"),
    ]
    const located = toolBatchOf(timeline, pendingToolCalls(timeline))
    expect(ids(located)).toEqual(["b1", "b2", "b3"])
    expect(located.results.map((r) => r.payload.toolCallId)).toEqual(["b1"])
  })

  // 全库审查 2026-11-25 第二波返修：ext.* 与运维事件同属"缺省对模型不可见"（isModelInvisibleByDefault），
  // 降级层 IR 也不让它打断 assistant 分组——夹在同一次输出中间同样不切段
  it("宿主 ext.* 夹在同一次输出中间不切段", () => {
    const ext: Event = {
      id: "e5",
      sessionId: SESSION,
      seq: 5,
      at: 5,
      type: "ext.audit",
      schemaVersion: 1,
      actor: "host",
      trust: "system",
      payload: {},
    }
    const timeline = [user(1), call(4, "b1"), ext, call(6, "b2")]
    expect(ids(toolBatchOf(timeline, pendingToolCalls(timeline)))).toEqual(["b1", "b2"])
  })

  it("pending 为空返回空批；pending 跨多批只取第一批", () => {
    expect(toolBatchOf([user(1)], [])).toEqual({ calls: [], results: [] })
    const timeline = [user(1), call(2, "a1"), user(3), call(4, "b1")]
    expect(ids(toolBatchOf(timeline, pendingToolCalls(timeline)))).toEqual(["a1"])
  })
})

describe("ToolBatch.events（BUG-261212-6）：本批开始之后落日志的非模型输出事件，随落随更", () => {
  /** 事件的短标签：系统说明带文字、与调用相关的带 toolCallId */
  const label = (e: Event): string => {
    const p = e.payload as { text?: string; toolCallId?: string }
    const short = e.type.replace("core.", "")
    if (e.type === "core.system_note") return `${short}:${p.text}`
    return p.toolCallId !== undefined ? `${short}:${p.toolCallId}` : short
  }
  const note = (text: string): EventDraft => ({
    type: "core.system_note",
    actor: "system",
    payload: { kind: "host", text },
  })
  /** 各钩子看到的 batch.events（拷贝成标签） */
  function recorder(seen: [string, string[]][]): Socket {
    const snap = (where: string, b: ToolBatch) => seen.push([where, b.events.map(label)])
    return {
      beforeModel: (ctx) => void snap("beforeModel", ctx.batch),
      afterModel: (ctx) => void snap("afterModel", ctx.batch),
      beforeTool: (ctx, call) => void snap(`beforeTool:${call.payload.toolCallId}`, ctx.batch),
      onTurnEnd: (ctx) => void snap("onTurnEnd", ctx.batch),
    }
  }

  it("模型轮：beforeModel 注入的不算；afterModel 留痕、started、Socket 经 emit 留的痕、结果按落盘顺序进；下一轮是新批", async () => {
    const log = new InMemoryEventLog()
    const lowering = new ScriptedLowering([
      { drafts: [say("开工"), callTool("c1", "act", { x: 1 }), callTool("c2", "act", { x: 2 })] },
      { drafts: [say("ok")] },
    ])
    const tracer: Socket = {
      beforeModel: (ctx) => void ctx.emit(note(`brief${ctx.session.turn}`)),
      afterModel: (ctx) => void ctx.emit(note("after")),
      afterTool: (ctx, call) => {
        if (call.payload.toolCallId === "c1") ctx.emit(note("trace-c1"))
        return undefined
      },
    }
    const seen: [string, string[]][] = []
    const result = await drain(
      runLoop(config(lowering, log, { input: "go", sockets: [tracer, recorder(seen)] })),
    )
    expect(result.status).toBe("done")
    expect(seen).toEqual([
      ["beforeModel", []],
      // afterModel 那一刻批已开始，但它自己的留痕要等钩子跑完才落
      ["afterModel", []],
      ["beforeTool:c1", ["system_note:after"]],
      ["beforeTool:c2", ["system_note:after", "tool_started:c1", "system_note:trace-c1", "tool_result:c1"]],
      [
        "onTurnEnd",
        [
          "system_note:after",
          "tool_started:c1",
          "system_note:trace-c1",
          "tool_result:c1",
          "tool_started:c2",
          "tool_result:c2",
          "budget_usage",
        ],
      ],
      ["beforeModel", []],
      ["afterModel", []],
      ["onTurnEnd", ["system_note:after", "budget_usage"]],
    ])
    // 模型输出本身（model_text / tool_call）与 beforeModel 注入的 brief 都不进
    expect(seen.flatMap(([, labels]) => labels).some((l) => l.startsWith("system_note:brief"))).toBe(false)
  })

  it("补跑批：从执行前开始，起步写的 tools_bound / run_resumed / approval_decision 不算", async () => {
    const log = new InMemoryEventLog()
    const lowering = new ScriptedLowering([
      { drafts: [callTool("c1", "deploy", {})] },
      { drafts: [say("ok")] },
    ])
    const cfg = config(lowering, log, {})
    const first = await drain(runLoop({ ...cfg, input: "go" }))
    if (first.status !== "paused") throw new Error(first.status)
    const seen: [string, string[]][] = []
    await drain(
      runLoop({
        ...cfg,
        sockets: [recorder(seen)],
        resume: first.state,
        decisions: [{ toolCallId: "c1", approved: true, by: "boss" }],
      }),
    )
    expect(seen[0]).toEqual(["beforeTool:c1", []])
    expect(seen[1]).toEqual([
      "onTurnEnd",
      [
        "tool_started:c1",
        "tool_result:c1",
        'system_note:This "deploy" call ran after it was approved by boss.',
      ],
    ])
    expect(seen[2]).toEqual(["beforeModel", []])
  })

  it("回填收尾批：本迭代不执行工具，onTurnEnd 看到的是空批（回填的结果属于起步 input，不在批里）", async () => {
    const log = new InMemoryEventLog()
    const lowering = new ScriptedLowering([{ drafts: [callTool("c1", "pick", {})] }, { drafts: [say("ok")] }])
    const cfg = config(lowering, log, {})
    await drain(runLoop({ ...cfg, input: "go" }))
    const seen: [string, string[]][] = []
    await drain(
      runLoop({
        ...cfg,
        sockets: [recorder(seen)],
        input: [
          {
            type: "core.tool_result",
            actor: "tool",
            payload: {
              toolCallId: "c1",
              name: "pick",
              content: [{ type: "text", text: "a" }],
              isError: false,
            },
          },
        ],
      }),
    )
    expect(seen[0]).toEqual(["onTurnEnd", []])
  })

  it("输出触顶：压着那条调用的收尾回执（R7，afterModel 之前落）已在 batch.events 里", async () => {
    const log = new InMemoryEventLog()
    const lowering = new ScriptedLowering([
      {
        drafts: [callTool("c1", "act", { x: 1 }), callTool("c2", "act", { x: 2 })],
        outcome: { stopReason: "length" },
      },
      { drafts: [say("ok")] },
    ])
    const seen: [string, string[]][] = []
    await drain(runLoop(config(lowering, log, { input: "go", sockets: [recorder(seen)] })))
    expect(seen[1]).toEqual(["afterModel", ["tool_result:c2"]])
    expect(seen.find(([w]) => w === "beforeTool:c1")?.[1]).toEqual(["tool_result:c2"])
  })
})
