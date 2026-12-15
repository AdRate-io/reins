/**
 * 停止语义与中断不重放（2026-11-05，docs/archive/implementation-plans/2026-11-05-停止语义与中断不重放.md D1 / D2）。
 *
 * D1：用户停止（`abort(new RunStop())`）时，所有暂停出口都把 pending 收尾成 isError 结果，下一个 run 直接问模型；
 *     其它中止原因落在工具批中途时照旧留 pending、恢复时补跑；落在模型响应中途时这次响应里的调用收尾成"响应被中断"。
 * D2：不可重放的工具在 execute 之前记 `core.tool_started`；续跑见到"started 无结果"就落"结果未知"、不再执行。
 */
import { describe, expect, it } from "vitest"
import type { Event } from "../events/base.js"
import type { CoreEvent, CoreEventOf } from "../events/core.js"
import { createCoreEvent } from "../events/create.js"
import { createCoreRegistry } from "../events/registry.js"
import { InMemoryEventLog } from "../store/in-memory.js"
import { callTool, ScriptedLowering, type ScriptedTurn, say } from "../testing/scripted-lowering.js"
import { toolBatchOf } from "./batch.js"
import { runLoop } from "./run-loop.js"
import { pendingToolCalls } from "./state.js"
import {
  INTERRUPTED_IN_PROGRESS_TEXT,
  INTERRUPTED_NOT_EXECUTED_TEXT,
  isReplayable,
  isStopReason,
  MODEL_INTERRUPTED_NOT_EXECUTED_TEXT,
  OUTCOME_UNKNOWN_TEXT,
  outcomeUnknownText,
  PARENT_STOPPED_IN_PROGRESS_TEXT,
  PARENT_STOPPED_NOT_EXECUTED_TEXT,
  RunStop,
  STOP_BY,
  STOPPED_IN_PROGRESS_TEXT,
  STOPPED_NOT_EXECUTED_TEXT,
  STOPPED_NOTE,
  startedToolCallIds,
  stopByOf,
  stopTextsOf,
  toolStartedAt,
  withStartedAt,
} from "./stop.js"
import { defineTool } from "./tools.js"
import type { LoopConfig, RunResult, Socket, Tool, ToolBatch } from "./types.js"

const MODEL = { provider: "scripted", id: "scripted" }
const SESSION = "s1"

function deterministic() {
  let t = 1_800_000_000_000
  let n = 0
  return { now: () => ++t, newId: () => `id${++n}` }
}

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

/** 每个 toolCallId 的结果文本 */
async function resultTexts(log: InMemoryEventLog): Promise<Record<string, string>> {
  const out: Record<string, string> = {}
  for (const e of await all(log)) {
    if (e.type !== "core.tool_result") continue
    const first = e.payload.content[0]
    out[e.payload.toolCallId] = first?.type === "text" ? first.text : ""
  }
  return out
}

/** "动过手"的收尾文案应有的样子：基础句 + 该调用 tool_started 的 at（AdRate 建议 10）。没有 started 即用例前提不成立，直接失败 */
async function startedText(log: InMemoryEventLog, toolCallId: string, base: string): Promise<string> {
  const at = toolStartedAt(await all(log)).get(toolCallId)
  expect(at, `${toolCallId} 应有 tool_started`).toBeTypeOf("number")
  return withStartedAt(base, at)
}

/** 写工具（没声明 risk，即不可重放），记下执行过的入参 */
function writeTool(name: string, executed: string[], onRun?: () => void): Tool {
  return defineTool<{ x: number }>({
    name,
    description: "",
    inputSchema: { type: "object" },
    execute: ({ x }) => {
      executed.push(`${name}:${x}`)
      onRun?.()
      return `${name} ok`
    },
  })
}

function cfgOf(lowering: ScriptedLowering, log: InMemoryEventLog, extra: Partial<LoopConfig>): LoopConfig {
  return { sessionId: SESSION, log, lowering, model: MODEL, ...deterministic(), ...extra }
}

/** 模拟"执行途中进程死亡"：驱动生成器直到看见 tool_started，然后丢掉它（工具的 promise 永不 resolve） */
async function crashDuringTool(cfg: LoopConfig, untilType = "core.tool_started"): Promise<void> {
  const gen = runLoop(cfg)
  while (true) {
    const step = await gen.next()
    if (step.done) throw new Error("expected the run to hang inside the tool")
    if (step.value.type === untilType) {
      // 再推一步让它进到工具里挂住（execute 的 promise 永不 resolve），然后丢掉生成器 = 进程死亡
      void gen.next()
      await new Promise((r) => setTimeout(r, 0))
      return
    }
  }
}

describe("RunStop / isStopReason / isReplayable", () => {
  it("判据看 name 不看 instanceof：另一份 core 造的同名错误也认", () => {
    expect(isStopReason(new RunStop())).toBe(true)
    const foreign = Object.assign(new Error("x"), { name: "RunStop" })
    expect(isStopReason(foreign)).toBe(true)
    expect(isStopReason(new DOMException("aborted", "AbortError"))).toBe(false)
    expect(isStopReason(undefined)).toBe(false)
    expect(isStopReason("RunStop")).toBe(false)
  })

  it("stopTextsOf：只有 RunStop(\"host\") 换'中断'口径，其余（含别的 core 副本、没有 by 的）按用户停止", () => {
    expect(stopTextsOf(new RunStop())).toEqual({
      notExecuted: STOPPED_NOT_EXECUTED_TEXT,
      inProgress: STOPPED_IN_PROGRESS_TEXT,
      note: STOPPED_NOTE,
    })
    expect(stopTextsOf(new RunStop("host"))).toMatchObject({
      notExecuted: INTERRUPTED_NOT_EXECUTED_TEXT,
      inProgress: INTERRUPTED_IN_PROGRESS_TEXT,
    })
    expect(stopTextsOf(Object.assign(new Error("x"), { name: "RunStop", by: "host" })).notExecuted).toBe(
      INTERRUPTED_NOT_EXECUTED_TEXT,
    )
    expect(stopTextsOf(Object.assign(new Error("x"), { name: "RunStop" })).notExecuted).toBe(
      STOPPED_NOT_EXECUTED_TEXT,
    )
    for (const t of [INTERRUPTED_NOT_EXECUTED_TEXT, INTERRUPTED_IN_PROGRESS_TEXT])
      expect(t).not.toMatch(/user/)
  })

  it("RunStop 四种 by；非法值构造期 RangeError；stopByOf 合法值原样、其余按 user", () => {
    expect(STOP_BY).toEqual(["user", "host", "parent", "cascade"])
    for (const by of STOP_BY) {
      expect(new RunStop(by).by).toBe(by)
      expect(stopByOf(new RunStop(by))).toBe(by)
    }
    expect(new RunStop().by).toBe("user")
    expect(() => new RunStop("boss" as never)).toThrow(
      new RangeError("RunStop.by must be one of user, host, parent, cascade, got boss"),
    )
    expect(stopByOf(undefined)).toBe("user")
    expect(stopByOf(null)).toBe("user")
    expect(stopByOf({ by: "boss" })).toBe("user")
    expect(stopByOf(new DOMException("aborted", "AbortError"))).toBe("user")
    expect(stopByOf(Object.assign(new Error("x"), { name: "RunStop", by: "cascade" }))).toBe("cascade")
  })

  it("stopTextsOf 四支逐字：parent 换'派出它的会话停的'，cascade 沿用用户两句、只换 note", () => {
    expect(stopTextsOf(new RunStop("host"))).toEqual({
      notExecuted: INTERRUPTED_NOT_EXECUTED_TEXT,
      inProgress: INTERRUPTED_IN_PROGRESS_TEXT,
      note: "closed calls left by an interrupted run",
    })
    expect(stopTextsOf(new RunStop("parent"))).toEqual({
      notExecuted: "Not executed: the session that started this task stopped it before this call started.",
      inProgress:
        "Interrupted: the session that started this task stopped it while this call was in progress; it may have partly taken effect.",
      note: "stopped by the parent session",
    })
    expect(PARENT_STOPPED_NOT_EXECUTED_TEXT).toBe(stopTextsOf(new RunStop("parent")).notExecuted)
    expect(PARENT_STOPPED_IN_PROGRESS_TEXT).toBe(stopTextsOf(new RunStop("parent")).inProgress)
    expect(stopTextsOf(new RunStop("cascade"))).toEqual({
      notExecuted: STOPPED_NOT_EXECUTED_TEXT,
      inProgress: STOPPED_IN_PROGRESS_TEXT,
      note: "stopped together with the parent session",
    })
  })

  it("withStartedAt：句末缀 UTC 毫秒 ISO 时间，常量仍是逐字前缀；没有锚点原样返回", () => {
    const at = Date.UTC(2026, 10, 8, 16, 8, 2, 123)
    const text = withStartedAt(OUTCOME_UNKNOWN_TEXT, at)
    expect(text).toBe(`${OUTCOME_UNKNOWN_TEXT} This call started at 2026-11-08T16:08:02.123Z.`)
    expect(text.startsWith(OUTCOME_UNKNOWN_TEXT)).toBe(true)
    // 超出 Date 可表示范围（宿主注入了离谱的 now）也原样返回，不能让收尾抛错
    for (const missing of [undefined, Number.NaN, Number.POSITIVE_INFINITY, 8.64e15 + 1])
      expect(withStartedAt(OUTCOME_UNKNOWN_TEXT, missing)).toBe(OUTCOME_UNKNOWN_TEXT)
  })

  it("outcomeUnknownText：只有工具已知且不可重放时缀时间（此时 started 写在 execute 之前）", () => {
    const at = Date.UTC(2026, 10, 8, 16, 8, 2, 123)
    const write: Tool = { name: "w", description: "", inputSchema: {} }
    const expert: Tool = { name: "e", description: "", inputSchema: {}, replayable: true }
    expect(outcomeUnknownText(write, at)).toBe(withStartedAt(OUTCOME_UNKNOWN_TEXT, at))
    expect(outcomeUnknownText(write, at)).not.toBe(OUTCOME_UNKNOWN_TEXT)
    expect(outcomeUnknownText(write, undefined)).toBe(OUTCOME_UNKNOWN_TEXT)
    expect(outcomeUnknownText(undefined, at)).toBe(OUTCOME_UNKNOWN_TEXT)
    expect(outcomeUnknownText(expert, at)).toBe(OUTCOME_UNKNOWN_TEXT)
  })

  it("toolStartedAt：取 tool_started 的 at，同一调用多条取第一条；startedToolCallIds 由它派生", () => {
    const started = (toolCallId: string, at: number) =>
      ({ type: "core.tool_started", at, payload: { toolCallId } }) as unknown as Event
    const timeline = [started("a", 10), started("b", 20), started("a", 30)]
    expect(toolStartedAt(timeline)).toEqual(
      new Map([
        ["a", 10],
        ["b", 20],
      ]),
    )
    expect(startedToolCallIds(timeline)).toEqual(new Set(["a", "b"]))
  })

  it("缺省只有 risk: low 可重放；replayable 显式覆盖", () => {
    const base = { name: "t", description: "", inputSchema: {} }
    expect(isReplayable(base)).toBe(false)
    expect(isReplayable({ ...base, risk: "low" })).toBe(true)
    expect(isReplayable({ ...base, risk: "medium" })).toBe(false)
    expect(isReplayable({ ...base, risk: "high", replayable: true })).toBe(true)
    expect(isReplayable({ ...base, risk: "low", replayable: false })).toBe(false)
  })
})

describe("D1：用户停止时收尾 pending（各暂停出口 × 停止 / 非停止）", () => {
  it("一轮开头：非停止的中止留 pending；之后带 RunStop 的 run 一开头就收尾成'没执行'，下一个 run 直接问模型", async () => {
    const log = new InMemoryEventLog()
    const executed: string[] = []
    const ac = new AbortController()
    const tools = [writeTool("a", executed, () => ac.abort()), writeTool("b", executed)]
    const lowering = new ScriptedLowering([
      { drafts: [callTool("c1", "a", { x: 1 }), callTool("c2", "b", { x: 2 })] },
      { drafts: [say("好，B 先不动")] },
    ])
    // 第一次：丢租约式的普通中止（批中途），c2 留作 pending
    const first = await drain(
      runLoop(cfgOf(lowering, log, { tools, signal: ac.signal, input: "改 A 再停 B" })),
    )
    expect(first.result.status === "paused" && first.result.state.pendingToolCallIds).toEqual(["c2"])

    // 第二次：用户点停止（空闲 STOP 起的收尾 run：signal 预先就是 RunStop）
    const stop = new AbortController()
    stop.abort(new RunStop())
    const second = await drain(runLoop(cfgOf(lowering, log, { tools, signal: stop.signal })))
    expect(second.result).toMatchObject({
      status: "paused",
      reason: "host",
      interruptions: [{ kind: "host", note: STOPPED_NOTE }],
    })
    if (second.result.status !== "paused") return
    expect(second.result.state.pendingToolCallIds).toEqual([])
    expect(executed).toEqual(["a:1"])
    expect((await resultTexts(log)).c2).toBe(STOPPED_NOT_EXECUTED_TEXT)
    // 收尾结果排在 run_paused 之前，且是 isError
    const tail = (await all(log)).slice(-2)
    expect(types(tail)).toEqual(["tool_result", "run_paused"])
    expect((tail[0] as CoreEventOf<"core.tool_result">).payload.isError).toBe(true)

    // 第三次：用户的新话进来，循环直接问模型，不再补跑 c2
    const third = await drain(runLoop(cfgOf(lowering, log, { tools, input: "B 先别停" })))
    expect(third.result.status).toBe("done")
    expect(executed).toEqual(["a:1"])
    expect(lowering.requests).toHaveLength(2)
  })

  it("起步已停止的收尾 run 只收尾：不写 tools_bound、工具变了也不出说明；下一个真 run 照样告诉模型工具变了", async () => {
    const log = new InMemoryEventLog()
    const executed: string[] = []
    const gated: Tool = { ...writeTool("gated", executed), needsApproval: true }
    const lowering = new ScriptedLowering([
      { drafts: [callTool("c1", "gated", { x: 1 })] },
      { drafts: [say("好")] },
    ])
    await drain(runLoop(cfgOf(lowering, log, { tools: [gated], input: "go" })))
    const before = (await all(log)).length

    // 工具表变了（多了 b），空闲停止起的收尾 run：日志只多"收尾结果 + run_paused"
    const changed = [gated, writeTool("b", executed)]
    const stop = new AbortController()
    stop.abort(new RunStop())
    await drain(runLoop(cfgOf(lowering, log, { tools: changed, signal: stop.signal })))
    expect(types((await all(log)).slice(before))).toEqual(["tool_result", "run_paused"])

    // 下一个真 run：快照比对仍看得出多了 b，模型可见的说明照出
    await drain(runLoop(cfgOf(lowering, log, { tools: changed, input: "继续" })))
    const notes = (await all(log)).filter(
      (e): e is CoreEventOf<"core.system_note"> =>
        e.type === "core.system_note" && e.payload.meta?.toolsChanged !== undefined,
    )
    expect(notes).toHaveLength(1)
  })

  it("RunStop(\"host\")（宿主收尾遗留调用）：没开始的落'之前的 run 中断了'、做了一半的落 Interrupted 中断版，note 不说用户", async () => {
    const log = new InMemoryEventLog()
    const executed: string[] = []
    const gated: Tool = { ...writeTool("gated", executed), needsApproval: true }
    const expertTool: Tool = { ...writeTool("expert", executed), replayable: true }
    // 手写夹具：c1 没动过手；c2 可重放、有 started 无结果（老日志里 asTool 子代理暂停后补写的形状）
    const registry = createCoreRegistry()
    const raw = (seq: number, type: "core.tool_call" | "core.tool_started", payload: object) =>
      createCoreEvent(registry, {
        id: `r${seq}`,
        sessionId: SESSION,
        seq,
        at: 1_000 + seq,
        type,
        actor: type === "core.tool_call" ? "model" : "system",
        payload: payload as never,
      })
    await log.append([
      raw(1, "core.tool_call", { toolCallId: "c1", name: "gated", args: { x: 1 } }),
      raw(2, "core.tool_call", { toolCallId: "c2", name: "expert", args: { x: 2 } }),
      raw(3, "core.tool_started", { toolCallId: "c2" }),
    ])
    const lowering = new ScriptedLowering([])
    const stop = new AbortController()
    stop.abort(new RunStop("host"))
    const { result } = await drain(
      runLoop(cfgOf(lowering, log, { tools: [gated, expertTool], signal: stop.signal })),
    )
    expect(result).toMatchObject({ status: "paused", reason: "host" })
    if (result.status !== "paused") return
    expect(result.interruptions[0]?.kind === "host" && result.interruptions[0].note).not.toMatch(/user/)
    expect(await resultTexts(log)).toEqual({
      c1: INTERRUPTED_NOT_EXECUTED_TEXT,
      // "做了一半"不缀时间：这类 started 可能是暂停后补写的，at 不是开始时间
      c2: INTERRUPTED_IN_PROGRESS_TEXT,
    })
    expect(executed).toEqual([])
  })

  it("重试等待时：停止收尾并 paused(host, stopped by the user)；非停止仍是 'host aborted while waiting to retry'", async () => {
    for (const reason of [new RunStop(), undefined]) {
      const log = new InMemoryEventLog()
      const ac = new AbortController()
      const lowering = new ScriptedLowering([{ drafts: [], throws: new Error("fetch failed") }])
      const { result } = await drain(
        runLoop(
          cfgOf(lowering, log, {
            input: "hi",
            signal: ac.signal,
            retry: { sleep: async () => ac.abort(reason) },
          }),
        ),
      )
      expect(result).toMatchObject({ status: "paused", reason: "host" })
      if (result.status !== "paused") continue
      expect(result.interruptions[0]).toEqual({
        kind: "host",
        note: reason ? STOPPED_NOTE : "host aborted while waiting to retry",
      })
    }
  })

  it("模型回复中途：响应里的 tool_call 停止时落'没执行'；非停止落'响应被中断'——都不留 pending（全库审查返修）", async () => {
    for (const stop of [true, false]) {
      const log = new InMemoryEventLog()
      const ac = new AbortController()
      const executed: string[] = []
      const lowering = new ScriptedLowering(() => {
        ac.abort(stop ? new RunStop() : undefined)
        return { drafts: [callTool("c1", "a", { x: 1 })], outcome: { stopReason: "aborted" } }
      })
      const { result } = await drain(
        runLoop(cfgOf(lowering, log, { tools: [writeTool("a", executed)], input: "go", signal: ac.signal })),
      )
      expect(result.status).toBe("paused")
      if (result.status !== "paused") continue
      expect(executed).toEqual([])
      if (stop) {
        expect(result.state.pendingToolCallIds).toEqual([])
        expect((await resultTexts(log)).c1).toBe(STOPPED_NOT_EXECUTED_TEXT)
      } else {
        // 降级层被中止时可能按半截入参吐出调用：不留 pending，下一个 run 不会在用户新话之后先补跑它
        expect(result.state.pendingToolCallIds).toEqual([])
        expect((await resultTexts(log)).c1).toBe(MODEL_INTERRUPTED_NOT_EXECUTED_TEXT)
        expect(result.interruptions[0]).toEqual({ kind: "host", note: "host aborted the model response" })
      }
    }
  })

  it("模型流抛错前已落了 tool_call、此时宿主已中止（连接被掐）：同样收尾成'响应被中断'，以 paused(host) 结束", async () => {
    for (const stop of [true, false]) {
      const log = new InMemoryEventLog()
      const ac = new AbortController()
      const executed: string[] = []
      const lowering = new ScriptedLowering((): ScriptedTurn => {
        ac.abort(stop ? new RunStop() : undefined)
        return { drafts: [callTool("c1", "a", '{"x": 1')], throws: ac.signal.reason as Error }
      })
      const { result } = await drain(
        runLoop(cfgOf(lowering, log, { tools: [writeTool("a", executed)], input: "go", signal: ac.signal })),
      )
      expect(result).toMatchObject({ status: "paused", reason: "host" })
      if (result.status !== "paused") continue
      expect(executed).toEqual([])
      expect(result.state.pendingToolCallIds).toEqual([])
      expect((await resultTexts(log)).c1).toBe(
        stop ? STOPPED_NOT_EXECUTED_TEXT : MODEL_INTERRUPTED_NOT_EXECUTED_TEXT,
      )
      expect(types(await all(log))).not.toContain("error")
    }
  })

  it("工具批之后：批里有等审批的、正在执行的被停止、后面的没轮到——等审批与没轮到的都落'没执行'，执行完的落真实结果", async () => {
    const log = new InMemoryEventLog()
    const ac = new AbortController()
    const executed: string[] = []
    const gated: Tool = { ...writeTool("gated", executed), needsApproval: true }
    const tools = [gated, writeTool("a", executed, () => ac.abort(new RunStop())), writeTool("b", executed)]
    const lowering = new ScriptedLowering([
      {
        drafts: [
          callTool("c0", "gated", { x: 0 }),
          callTool("c1", "a", { x: 1 }),
          callTool("c2", "b", { x: 2 }),
        ],
      },
    ])
    const { result } = await drain(runLoop(cfgOf(lowering, log, { tools, input: "go", signal: ac.signal })))
    expect(result).toMatchObject({ status: "paused", reason: "host" })
    if (result.status !== "paused") return
    expect(result.state.pendingToolCallIds).toEqual([])
    expect(executed).toEqual(["a:1"])
    expect(await resultTexts(log)).toEqual({
      c0: STOPPED_NOT_EXECUTED_TEXT,
      c1: "a ok",
      c2: STOPPED_NOT_EXECUTED_TEXT,
    })
  })

  it("前一个调用转审批期间被停止：后面的写工具不执行，两个都落'没执行'", async () => {
    const log = new InMemoryEventLog()
    const ac = new AbortController()
    const executed: string[] = []
    const gated: Tool = {
      ...writeTool("gated", executed),
      // 审批判定是异步的，停止恰好落在这里
      needsApproval: async () => {
        ac.abort(new RunStop())
        return true
      },
    }
    const tools = [gated, writeTool("b", executed)]
    const lowering = new ScriptedLowering([
      { drafts: [callTool("c0", "gated", { x: 0 }), callTool("c1", "b", { x: 1 })] },
    ])
    const { result } = await drain(runLoop(cfgOf(lowering, log, { tools, input: "go", signal: ac.signal })))
    expect(result).toMatchObject({ status: "paused", reason: "host" })
    expect(executed).toEqual([])
    expect(await resultTexts(log)).toEqual({ c0: STOPPED_NOT_EXECUTED_TEXT, c1: STOPPED_NOT_EXECUTED_TEXT })
  })

  it("模型回复收完、首个工具开跑前被停止：写工具不执行、不写 started，落'没执行'", async () => {
    const log = new InMemoryEventLog()
    const ac = new AbortController()
    const executed: string[] = []
    const lateStop: Socket = {
      afterModel() {
        ac.abort(new RunStop())
      },
    }
    const lowering = new ScriptedLowering([{ drafts: [callTool("c1", "a", { x: 1 })] }])
    const { result } = await drain(
      runLoop(
        cfgOf(lowering, log, {
          tools: [writeTool("a", executed)],
          sockets: [lateStop],
          input: "go",
          signal: ac.signal,
        }),
      ),
    )
    expect(result).toMatchObject({ status: "paused", reason: "host" })
    expect(executed).toEqual([])
    expect(types(await all(log))).not.toContain("tool_started")
    expect((await resultTexts(log)).c1).toBe(STOPPED_NOT_EXECUTED_TEXT)
  })

  it("工具批中途停止时不进 onTurnEnd：Socket 判 stop 也不会让 pending 带进 done", async () => {
    const log = new InMemoryEventLog()
    const ac = new AbortController()
    const executed: string[] = []
    let turnEnds = 0
    const finisher: Socket = {
      onTurnEnd() {
        turnEnds++
        return "stop"
      },
    }
    const tools = [writeTool("a", executed, () => ac.abort(new RunStop())), writeTool("b", executed)]
    const lowering = new ScriptedLowering([
      { drafts: [callTool("c1", "a", { x: 1 }), callTool("c2", "b", { x: 2 })] },
    ])
    const { result } = await drain(
      runLoop(cfgOf(lowering, log, { tools, sockets: [finisher], input: "go", signal: ac.signal })),
    )
    expect(result.status).toBe("paused")
    expect(turnEnds).toBe(0)
    expect((await resultTexts(log)).c2).toBe(STOPPED_NOT_EXECUTED_TEXT)
  })

  it("补跑时：补跑途中被停止，余下的 pending 收尾，不进 onTurnEnd", async () => {
    const log = new InMemoryEventLog()
    const first = new AbortController()
    const executed: string[] = []
    let stopNow: (() => void) | undefined
    const tools = [
      writeTool("a", executed, () => first.abort()),
      writeTool("b", executed, () => stopNow?.()),
      writeTool("c", executed),
    ]
    const lowering = new ScriptedLowering([
      {
        drafts: [callTool("c1", "a", { x: 1 }), callTool("c2", "b", { x: 2 }), callTool("c3", "c", { x: 3 })],
      },
    ])
    await drain(runLoop(cfgOf(lowering, log, { tools, input: "go", signal: first.signal })))
    expect(pendingToolCalls(await all(log)).map((c) => c.payload.toolCallId)).toEqual(["c2", "c3"])

    let turnEnds = 0
    const counter: Socket = {
      onTurnEnd() {
        turnEnds++
        return undefined
      },
    }
    const second = new AbortController()
    stopNow = () => second.abort(new RunStop())
    const { result } = await drain(
      runLoop(cfgOf(lowering, log, { tools, sockets: [counter], signal: second.signal })),
    )
    expect(result).toMatchObject({ status: "paused", reason: "host" })
    expect(turnEnds).toBe(0)
    expect(executed).toEqual(["a:1", "b:2"])
    expect(await resultTexts(log)).toMatchObject({ c2: "b ok", c3: STOPPED_NOT_EXECUTED_TEXT })
  })

  it("客户端工具的 pending 也被收尾", async () => {
    const log = new InMemoryEventLog()
    const picker: Tool = { name: "pick", description: "", inputSchema: {}, side: "client" }
    const lowering = new ScriptedLowering([{ drafts: [callTool("c1", "pick", {})] }])
    const first = await drain(runLoop(cfgOf(lowering, log, { tools: [picker], input: "选一个" })))
    expect(first.result.status === "paused" && first.result.state.pendingToolCallIds).toEqual(["c1"])
    const stop = new AbortController()
    stop.abort(new RunStop())
    await drain(runLoop(cfgOf(lowering, log, { tools: [picker], signal: stop.signal })))
    expect((await resultTexts(log)).c1).toBe(STOPPED_NOT_EXECUTED_TEXT)
  })

  it("有 started 的写工具（上一个进程执行中死掉）停止时落'结果未知'；有 started 的可重放调用落 Interrupted", async () => {
    const log = new InMemoryEventLog()
    const hang: Tool = {
      name: "hang",
      description: "",
      inputSchema: {},
      execute: () => new Promise(() => {}),
    }
    const lowering = new ScriptedLowering([{ drafts: [callTool("c1", "hang", {})] }])
    await crashDuringTool(cfgOf(lowering, log, { tools: [hang], input: "go" }))
    const stop = new AbortController()
    stop.abort(new RunStop())
    await drain(runLoop(cfgOf(lowering, log, { tools: [hang], signal: stop.signal })))
    expect((await resultTexts(log)).c1).toBe(await startedText(log, "c1", OUTCOME_UNKNOWN_TEXT))

    // 可重放的调用有 started、无结果（老日志里 asTool 子代理暂停后补写的，或同名替换成可重放工具）：停止时落"做了一半"
    const log2 = new InMemoryEventLog()
    const registry = createCoreRegistry()
    const raw = (seq: number, type: "core.tool_call" | "core.tool_started", payload: object) =>
      createCoreEvent(registry, {
        id: `r${seq}`,
        sessionId: SESSION,
        seq,
        at: 1_000 + seq,
        type,
        actor: type === "core.tool_call" ? "model" : "system",
        payload: payload as never,
      })
    await log2.append([
      raw(1, "core.tool_call", { toolCallId: "p1", name: "ask", args: {} }),
      raw(2, "core.tool_started", { toolCallId: "p1" }),
    ])
    const expert: Tool = {
      name: "ask",
      description: "",
      inputSchema: {},
      replayable: true,
      execute: () => {
        throw new Error("must not run")
      },
    }
    const ac = new AbortController()
    ac.abort(new RunStop())
    const { result } = await drain(
      runLoop(cfgOf(new ScriptedLowering([]), log2, { tools: [expert], signal: ac.signal })),
    )
    expect(result).toMatchObject({
      status: "paused",
      reason: "host",
      interruptions: [{ note: STOPPED_NOTE }],
    })
    expect(types(await all(log2))).toEqual(["tool_call", "tool_started", "tool_result", "run_paused"])
    expect((await resultTexts(log2)).p1).toBe(STOPPED_IN_PROGRESS_TEXT)
  })

  it("连接阶段被中止（fetch 抛出 signal.reason）：以 paused(host) 结束而不是 error；RunStop 与普通 AbortError 都是", async () => {
    for (const stop of [true, false]) {
      const log = new InMemoryEventLog()
      const ac = new AbortController()
      const lowering = new ScriptedLowering((): ScriptedTurn => {
        ac.abort(stop ? new RunStop() : undefined)
        return { drafts: [], throws: ac.signal.reason as Error }
      })
      const { result } = await drain(runLoop(cfgOf(lowering, log, { input: "hi", signal: ac.signal })))
      expect(result).toMatchObject({ status: "paused", reason: "host" })
      if (result.status !== "paused") continue
      expect(result.interruptions[0]?.kind === "host" && result.interruptions[0].note).toBe(
        stop ? STOPPED_NOTE : "host aborted the model request",
      )
      expect(types(await all(log))).not.toContain("error")
      expect(lowering.requests).toHaveLength(1)
    }
  })

  it("beforeModel 期间被中止：不看 signal 的降级层也不被问到，本轮注入照落、以 paused(host) 结束（OPT-261208-1）", async () => {
    for (const stop of [true, false]) {
      const log = new InMemoryEventLog()
      const ac = new AbortController()
      // 钩子里注入一条说明，然后被停止（读库、等快照时用户点停止）
      const hold: Socket = {
        name: "hold",
        beforeModel: (ctx) => {
          ctx.emit({ type: "core.system_note", actor: "system", payload: { kind: "perception", text: "p" } })
          ac.abort(stop ? new RunStop() : undefined)
          return undefined
        },
      }
      const lowering = new ScriptedLowering([{ drafts: [say("should not run")] }])
      const { result } = await drain(
        runLoop(cfgOf(lowering, log, { input: "hi", signal: ac.signal, sockets: [hold] })),
      )
      expect(lowering.requests).toHaveLength(0)
      expect(result).toMatchObject({ status: "paused", reason: "host" })
      if (result.status !== "paused") continue
      expect(result.interruptions[0]?.kind === "host" && result.interruptions[0].note).toBe(
        stop ? STOPPED_NOTE : "host aborted before the model request",
      )
      expect(types(await all(log))).toEqual(["tools_bound", "user_message", "system_note", "run_paused"])
    }
  })
})

describe("D2：中断后写工具不重放", () => {
  it("写工具执行途中进程死亡：续跑不再执行，落'结果未知'，模型据此决定", async () => {
    const log = new InMemoryEventLog()
    let calls = 0
    const budget: Tool = {
      name: "set_budget",
      description: "",
      inputSchema: {},
      execute: () => {
        calls++
        return calls === 1 ? new Promise(() => {}) : "changed"
      },
    }
    const lowering = new ScriptedLowering([
      { drafts: [callTool("c1", "set_budget", { amount: 200 })] },
      { drafts: [say("我先查一下 A 的预算")] },
    ])
    await crashDuringTool(cfgOf(lowering, log, { tools: [budget], input: "A 改 200" }))
    expect(calls).toBe(1)
    expect(types(await all(log))).toEqual(["tools_bound", "user_message", "tool_call", "tool_started"])

    const { result } = await drain(runLoop(cfgOf(lowering, log, { tools: [budget] })))
    expect(result.status).toBe("done")
    expect(calls).toBe(1)
    const unknown = await startedText(log, "c1", OUTCOME_UNKNOWN_TEXT)
    expect((await resultTexts(log)).c1).toBe(unknown)
    // 模型看到的是"结果未知"那条 isError 结果，带这次调用开始动手的时间
    expect(unknown).toMatch(/ This call started at \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z\.$/)
    const seen = lowering.requests[1]?.events.find((e) => e.type === "core.tool_result") as
      | CoreEventOf<"core.tool_result">
      | undefined
    expect(seen?.payload).toMatchObject({
      isError: true,
      content: [{ type: "text", text: unknown }],
    })
  })

  it("只读工具不写 started、崩溃后照旧重放；replayable: true 覆盖 risk", async () => {
    for (const tool of [{ risk: "low" as const }, { risk: "high" as const, replayable: true }]) {
      const log = new InMemoryEventLog()
      let calls = 0
      const read: Tool = {
        name: "read",
        description: "",
        inputSchema: {},
        ...tool,
        execute: () => {
          calls++
          return calls === 1 ? new Promise(() => {}) : "data"
        },
      }
      const lowering = new ScriptedLowering([
        { drafts: [callTool("c1", "read", {})] },
        { drafts: [say("读到了")] },
      ])
      // 没有 started 可等：工具一开跑就挂住，drain 到 tool_call 后放弃
      await crashDuringTool(cfgOf(lowering, log, { tools: [read], input: "读" }), "core.tool_call")
      expect(calls).toBe(1)
      expect(types(await all(log))).not.toContain("tool_started")
      const { result } = await drain(runLoop(cfgOf(lowering, log, { tools: [read] })))
      expect(result.status).toBe("done")
      expect(calls).toBe(2)
      expect((await resultTexts(log)).c1).toBe("data")
    }
  })

  it("工具不在表里了：判不出能不能重放，按不可重放落'结果未知'", async () => {
    const log = new InMemoryEventLog()
    const hang: Tool = {
      name: "hang",
      description: "",
      inputSchema: {},
      execute: () => new Promise(() => {}),
    }
    const lowering = new ScriptedLowering([{ drafts: [callTool("c1", "hang", {})] }, { drafts: [say("ok")] }])
    await crashDuringTool(cfgOf(lowering, log, { tools: [hang], input: "go" }))
    await drain(runLoop(cfgOf(lowering, log, { tools: [] })))
    // 工具不在表里：判不出 started 是不是执行前写的（老日志里 asTool 子代理是暂停后补写），不缀时间
    expect((await resultTexts(log)).c1).toBe(OUTCOME_UNKNOWN_TEXT)
  })

  it("感知 signal 的写工具被掐断：落'结果未知'而不是 Tool execution failed；只读工具被非停止中止不落结果、留 pending", async () => {
    for (const risk of [undefined, "low" as const]) {
      const log = new InMemoryEventLog()
      const ac = new AbortController()
      const aware: Tool = {
        name: "aware",
        description: "",
        inputSchema: {},
        ...(risk ? { risk } : {}),
        execute: (_input, ctx) => {
          ac.abort()
          throw ctx.signal?.reason ?? new Error("aborted")
        },
      }
      const lowering = new ScriptedLowering([{ drafts: [callTool("c1", "aware", {})] }])
      const { result } = await drain(
        runLoop(cfgOf(lowering, log, { tools: [aware], input: "go", signal: ac.signal })),
      )
      const text = (await resultTexts(log)).c1
      if (risk) {
        expect(text).toBeUndefined()
        expect(pendingToolCalls(await all(log)).map((c) => c.payload.toolCallId)).toEqual(["c1"])
        expect(result.status).toBe("paused")
      } else expect(text).toBe(await startedText(log, "c1", OUTCOME_UNKNOWN_TEXT))
    }
  })

  it("感知 signal 的可重放工具被停止掐断：按停止来源落'做了一半'，不落 Tool execution failed", async () => {
    const cases: [RunStop, string][] = [
      [new RunStop(), STOPPED_IN_PROGRESS_TEXT],
      [new RunStop("cascade"), STOPPED_IN_PROGRESS_TEXT],
      [new RunStop("parent"), PARENT_STOPPED_IN_PROGRESS_TEXT],
      [new RunStop("host"), INTERRUPTED_IN_PROGRESS_TEXT],
    ]
    for (const [stop, expected] of cases) {
      const log = new InMemoryEventLog()
      const ac = new AbortController()
      const aware: Tool = {
        name: "aware",
        description: "",
        inputSchema: {},
        risk: "low",
        execute: async (_input, ctx) => {
          // 真实形态：工具 await 到中止后抛 signal.reason（如 brain 的 throwIfAborted、把 signal 传给 fetch）
          await new Promise<void>((resolve) => {
            ctx.signal?.addEventListener("abort", () => resolve(), { once: true })
            ac.abort(stop)
          })
          throw ctx.signal?.reason
        },
      }
      const lowering = new ScriptedLowering([{ drafts: [callTool("c1", "aware", {})] }])
      const { result } = await drain(
        runLoop(cfgOf(lowering, log, { tools: [aware], input: "go", signal: ac.signal })),
      )
      expect((await resultTexts(log)).c1, stop.by).toBe(expected)
      expect(pendingToolCalls(await all(log))).toEqual([])
      expect(result.status).toBe("paused")
    }
  })

  it("可重放工具被非停止中止（丢租约）：不落结果、抛错前 emit 的留痕已落盘，下个 run 补跑执行", async () => {
    const log = new InMemoryEventLog()
    const ac = new AbortController()
    let runs = 0
    const aware: Tool = {
      name: "aware",
      description: "",
      inputSchema: {},
      risk: "low",
      execute: async (_input, ctx) => {
        runs++
        if (runs > 1) return "done"
        ctx.emit({ type: "core.system_note", actor: "system", payload: { text: "trace" } })
        await new Promise<void>((resolve) => {
          ctx.signal?.addEventListener("abort", () => resolve(), { once: true })
          ac.abort(new Error("lease lost"))
        })
        throw ctx.signal?.reason
      },
    }
    const lowering = new ScriptedLowering([
      { drafts: [callTool("c1", "aware", {})] },
      { drafts: [say("ok")] },
    ])
    const first = await drain(
      runLoop(cfgOf(lowering, log, { tools: [aware], input: "go", signal: ac.signal })),
    )
    expect(first.result.status).toBe("paused")
    const afterFirst = await all(log)
    expect((await resultTexts(log)).c1).toBeUndefined()
    expect(pendingToolCalls(afterFirst).map((c) => c.payload.toolCallId)).toEqual(["c1"])
    expect(afterFirst.some((e) => e.type === "core.system_note" && e.payload.text === "trace")).toBe(true)

    const second = await drain(runLoop(cfgOf(lowering, log, { tools: [aware] })))
    expect(second.result.status).toBe("done")
    expect(runs).toBe(2)
    expect((await resultTexts(log)).c1).toBe("done")
  })

  it("可重放工具自己抛普通错误（没中止）：仍是 Tool execution failed", async () => {
    const log = new InMemoryEventLog()
    const broken: Tool = {
      name: "broken",
      description: "",
      inputSchema: {},
      risk: "low",
      execute: () => {
        throw new Error("boom")
      },
    }
    const lowering = new ScriptedLowering([
      { drafts: [callTool("c1", "broken", {})] },
      { drafts: [say("ok")] },
    ])
    await drain(runLoop(cfgOf(lowering, log, { tools: [broken], input: "go" })))
    expect((await resultTexts(log)).c1).toBe("Tool execution failed: boom")
  })

  it("tool_started 模型不可见、不切批：补跑时 ctx.batch.calls 仍是同一批的全部调用", async () => {
    const log = new InMemoryEventLog()
    const ac = new AbortController()
    const executed: string[] = []
    const tools = [writeTool("a", executed, () => ac.abort()), writeTool("b", executed)]
    const lowering = new ScriptedLowering([
      { drafts: [callTool("c1", "a", { x: 1 }), callTool("c2", "b", { x: 2 })] },
      { drafts: [say("完")] },
    ])
    await drain(runLoop(cfgOf(lowering, log, { tools, input: "go", signal: ac.signal })))
    const timeline = await all(log)
    expect(types(timeline)).toContain("tool_started")
    const located = toolBatchOf(timeline, pendingToolCalls(timeline))
    expect(located.calls.map((c) => c.payload.toolCallId)).toEqual(["c1", "c2"])
    expect(startedToolCallIds(timeline)).toEqual(new Set(["c1"]))

    let seen: ToolBatch | undefined
    const spy: Socket = {
      beforeTool(ctx) {
        seen = { ...ctx.batch, calls: [...ctx.batch.calls] }
        return undefined
      },
    }
    await drain(runLoop(cfgOf(lowering, log, { tools, sockets: [spy] })))
    expect(seen?.resumed).toBe(true)
    expect(seen?.calls.map((c) => c.payload.toolCallId)).toEqual(["c1", "c2"])
    expect(executed).toEqual(["a:1", "b:2"])
    // 模型看到的请求里没有 tool_started
    expect(lowering.requests[1]?.events.map((e) => e.type)).not.toContain("core.tool_started")
  })
})

describe("非停止中止落在工具批中途（全库审查 2026-11-25 #11）", () => {
  it("断线 / 丢租约式的普通中止 + Socket 判 handoff：不进 onTurnEnd，以 paused(host) 收场、pending 留着补跑", async () => {
    const log = new InMemoryEventLog()
    const ac = new AbortController()
    const executed: string[] = []
    let turnEnds = 0
    const handoffer: Socket = {
      onTurnEnd() {
        turnEnds++
        return { handoff: { summary: "交给下一位", reason: "context" } }
      },
    }
    const tools = [writeTool("a", executed, () => ac.abort()), writeTool("b", executed)]
    const lowering = new ScriptedLowering([
      { drafts: [callTool("c1", "a", { x: 1 }), callTool("c2", "b", { x: 2 })] },
    ])
    const { result } = await drain(
      runLoop(cfgOf(lowering, log, { tools, sockets: [handoffer], input: "go", signal: ac.signal })),
    )
    expect(result).toMatchObject({ status: "paused", reason: "host" })
    expect(turnEnds).toBe(0)
    expect(executed).toEqual(["a:1"])
    expect(pendingToolCalls(await all(log)).map((c) => c.payload.toolCallId)).toEqual(["c2"])
    expect(types(await all(log))).not.toContain("handoff")
  })

  // 全库审查 2026-11-25 #58：onTurnEnd 的三种非 continue 决定 × 正常路径 / 补跑路径，结局都是 paused(host) 且 pending 保留
  const decisions: [string, ReturnType<NonNullable<Socket["onTurnEnd"]>>][] = [
    ["stop", "stop"],
    ["handoff", { handoff: { summary: "交给下一位", reason: "context" } }],
    ["pause", { pause: { reason: "budget", note: "over budget" } }],
  ]

  it.each(decisions)(
    "正常路径：普通中止批中途 + onTurnEnd 判 %s → paused(host)，c2 仍 pending",
    async (_n, d) => {
      const log = new InMemoryEventLog()
      const ac = new AbortController()
      const executed: string[] = []
      const decider: Socket = { onTurnEnd: () => d }
      const tools = [writeTool("a", executed, () => ac.abort()), writeTool("b", executed)]
      const lowering = new ScriptedLowering([
        { drafts: [callTool("c1", "a", { x: 1 }), callTool("c2", "b", { x: 2 })] },
      ])
      const { result } = await drain(
        runLoop(cfgOf(lowering, log, { tools, sockets: [decider], input: "go", signal: ac.signal })),
      )
      expect(result).toMatchObject({
        status: "paused",
        reason: "host",
        interruptions: [{ kind: "host", note: "host aborted during the tool batch" }],
      })
      expect(pendingToolCalls(await all(log)).map((c) => c.payload.toolCallId)).toEqual(["c2"])
      expect(types(await all(log)).at(-1)).toBe("run_paused")
    },
  )

  it.each(decisions)(
    "补跑路径：补跑途中普通中止 + onTurnEnd 判 %s → paused(host)，余下仍 pending",
    async (_n, d) => {
      const log = new InMemoryEventLog()
      const first = new AbortController()
      const second = new AbortController()
      const executed: string[] = []
      const tools = [
        writeTool("a", executed, () => first.abort()),
        writeTool("b", executed, () => second.abort()),
        writeTool("c", executed),
      ]
      const lowering = new ScriptedLowering([
        {
          drafts: [
            callTool("c1", "a", { x: 1 }),
            callTool("c2", "b", { x: 2 }),
            callTool("c3", "c", { x: 3 }),
          ],
        },
      ])
      await drain(runLoop(cfgOf(lowering, log, { tools, input: "go", signal: first.signal })))
      expect(pendingToolCalls(await all(log)).map((c) => c.payload.toolCallId)).toEqual(["c2", "c3"])

      const decider: Socket = { onTurnEnd: () => d }
      const { result } = await drain(
        runLoop(cfgOf(lowering, log, { tools, sockets: [decider], signal: second.signal })),
      )
      expect(result).toMatchObject({ status: "paused", reason: "host" })
      expect(executed).toEqual(["a:1", "b:2"])
      expect(pendingToolCalls(await all(log)).map((c) => c.payload.toolCallId)).toEqual(["c3"])
    },
  )
})

/** 写 core.tool_started 那次 append 期间调 onStarted：模拟停止恰好落在写"开始动手"标记的 await 里（BUG-261212-1） */
class StartedHookLog extends InMemoryEventLog {
  onStarted: (() => void) | undefined
  override async append(events: readonly Event[]): Promise<void> {
    if (events.some((e) => e.type === "core.tool_started")) this.onStarted?.()
    await super.append(events)
  }
}

describe("停止落在写 tool_started 期间（BUG-261212-1）", () => {
  /** 工具看见的 signal 状态也记下：修复前 execute 拿到的 ctx.signal 已是 aborted 却照样执行 */
  function watchedTool(name: string, executed: string[]): Tool {
    return defineTool<{ x: number }>({
      name,
      description: "",
      inputSchema: { type: "object" },
      execute: ({ x }, ctx) => {
        executed.push(`${name}:${x}:${ctx.signal?.aborted === true ? "aborted" : "live"}`)
        return `${name} ok`
      },
    })
  }

  it("用户停止落在写 started 的 await 里：不执行，日志里有 started 但收尾落'没执行'（不是'结果未知'），run_paused 带 stopped；同批后面的也落'没执行'", async () => {
    const log = new StartedHookLog()
    const ac = new AbortController()
    log.onStarted = () => ac.abort(new RunStop())
    const executed: string[] = []
    const tools = [watchedTool("a", executed), watchedTool("b", executed)]
    const lowering = new ScriptedLowering([
      { drafts: [callTool("c1", "a", { x: 1 }), callTool("c2", "b", { x: 2 })] },
    ])
    const { result } = await drain(runLoop(cfgOf(lowering, log, { tools, input: "go", signal: ac.signal })))
    expect(result).toMatchObject({ status: "paused", reason: "host" })
    expect(executed).toEqual([])
    const timeline = await all(log)
    expect(startedToolCallIds(timeline)).toEqual(new Set(["c1"]))
    expect(await resultTexts(log)).toEqual({ c1: STOPPED_NOT_EXECUTED_TEXT, c2: STOPPED_NOT_EXECUTED_TEXT })
    const paused = timeline.at(-1) as CoreEventOf<"core.run_paused">
    expect(paused.type).toBe("core.run_paused")
    expect(paused.payload.stopped).toBe(true)
    expect(pendingToolCalls(timeline)).toEqual([])
  })

  it("对照：停止落在执行段之前（afterModel 里停）——不写 started，同样落'没执行'", async () => {
    const log = new StartedHookLog()
    const ac = new AbortController()
    const executed: string[] = []
    const lateStop: Socket = {
      afterModel() {
        ac.abort(new RunStop())
      },
    }
    const lowering = new ScriptedLowering([{ drafts: [callTool("c1", "a", { x: 1 })] }])
    const { result } = await drain(
      runLoop(
        cfgOf(lowering, log, {
          tools: [watchedTool("a", executed)],
          sockets: [lateStop],
          input: "go",
          signal: ac.signal,
        }),
      ),
    )
    expect(result).toMatchObject({ status: "paused", reason: "host" })
    expect(executed).toEqual([])
    expect(types(await all(log))).not.toContain("tool_started")
    expect((await resultTexts(log)).c1).toBe(STOPPED_NOT_EXECUTED_TEXT)
  })

  it("非停止中止（断线、丢租约）落在写 started 期间：不执行、pending 留着；下一个 run 见'有 started 无结果'落'结果未知'，仍不执行", async () => {
    const log = new StartedHookLog()
    const ac = new AbortController()
    log.onStarted = () => ac.abort()
    const executed: string[] = []
    const tools = [watchedTool("a", executed)]
    const lowering = new ScriptedLowering([
      { drafts: [callTool("c1", "a", { x: 1 })] },
      { drafts: [say("我先查一下")] },
    ])
    const first = await drain(runLoop(cfgOf(lowering, log, { tools, input: "go", signal: ac.signal })))
    expect(first.result).toMatchObject({ status: "paused", reason: "host" })
    expect(executed).toEqual([])
    expect(pendingToolCalls(await all(log)).map((c) => c.payload.toolCallId)).toEqual(["c1"])

    log.onStarted = undefined
    const second = await drain(runLoop(cfgOf(lowering, log, { tools })))
    expect(second.result.status).toBe("done")
    expect(executed).toEqual([])
    const text = (await resultTexts(log)).c1
    expect(text?.startsWith(OUTCOME_UNKNOWN_TEXT)).toBe(true)
    expect(text).toBe(await startedText(log, "c1", OUTCOME_UNKNOWN_TEXT))
  })
})
