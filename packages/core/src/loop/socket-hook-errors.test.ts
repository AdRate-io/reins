/**
 * Socket 钩子抛错（OPT-261125-1）。硬标准：任何钩子抛错之后，会话不能落进"每个后续 run 都撞同一个错 / 永久 pending"。
 *
 * - beforeTool：按 block 落 isError（策略求值异常视为 deny），原因记模型不可见的 core.error，run 照跑；
 * - afterTool：工具已执行，fail-closed 换成"动过手、结果拿不到"的 isError，不落原结果，run 照跑；
 * - beforeModel / afterModel / onTurnEnd：没有"拒绝"可落，经 fail() 以 run_ended(error) 收尾；afterModel 那次把本次响应的调用收尾成"没执行"；
 * - 宿主已中止时抛的错按中止处理（暂停、不记 error）。
 * 每个钩子都验"抛错后再起一个 run 能正常进行"，以及每个 run 恰好一条终结事件。
 */
import { describe, expect, it } from "vitest"
import type { Event } from "../events/base.js"
import type { CoreEvent, CoreEventOf } from "../events/core.js"
import { createCoreRegistry } from "../events/registry.js"
import { InMemoryEventLog } from "../store/in-memory.js"
import { callTool, ScriptedLowering, type ScriptedTurn, say } from "../testing/scripted-lowering.js"
import { runLoop } from "./run-loop.js"
import { pendingToolCalls } from "./state.js"
import {
  AFTER_TOOL_FAILED_TEXT,
  BEFORE_TOOL_FAILED_TEXT,
  HOOK_FAILED_NOT_EXECUTED_TEXT,
  MODEL_INTERRUPTED_NOT_EXECUTED_TEXT,
} from "./stop.js"
import { defineTool } from "./tools.js"
import type { LoopConfig, RunResult, Socket } from "./types.js"

const MODEL = { provider: "scripted", id: "scripted" }
const SESSION = "s1"
/** 宿主异常原文：只许出现在 core.error 里，不许进模型可见的文本 */
const SECRET = "db password=hunter2 at 10.0.0.7"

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

async function all(log: InMemoryEventLog): Promise<CoreEvent[]> {
  const out: CoreEvent[] = []
  for await (const e of log.read(SESSION)) out.push(e as CoreEvent)
  return out
}

const resultsOf = (events: readonly CoreEvent[]) =>
  events.filter((e): e is CoreEventOf<"core.tool_result"> => e.type === "core.tool_result")
const errorsOf = (events: readonly CoreEvent[]) =>
  events.filter((e): e is CoreEventOf<"core.error"> => e.type === "core.error")
const textOf = (r: CoreEventOf<"core.tool_result"> | undefined) =>
  (r?.payload.content[0] as { text?: string } | undefined)?.text

/** 每个 run 以 tools_bound 开头、恰好一条终结事件（run_paused / run_ended）收尾 */
function expectOneTerminalPerRun(events: readonly CoreEvent[]) {
  const runs: CoreEvent[][] = []
  for (const e of events) {
    if (e.type === "core.tools_bound") runs.push([])
    runs.at(-1)?.push(e)
  }
  for (const run of runs) {
    const terminals = run.filter((e) => e.type === "core.run_paused" || e.type === "core.run_ended")
    expect(terminals).toHaveLength(1)
    expect(run.at(-1)).toBe(terminals[0])
  }
}

/** 模型可见文本里不许有宿主异常原文 */
function expectNoLeak(events: readonly CoreEvent[]) {
  for (const e of events) {
    if (e.type === "core.error") continue
    expect(JSON.stringify(e.payload)).not.toContain("hunter2")
  }
}

function writeTool(executed: unknown[], extra: Record<string, unknown> = {}) {
  return defineTool<unknown>({
    name: "write",
    description: "",
    inputSchema: { type: "object" },
    execute: (a) => {
      executed.push(a)
      return `written ${SECRET.length}`
    },
    ...extra,
  })
}

/** 第 n 次调用（从 1 起）之前都抛错的钩子开关：throws.left 归零后不再抛 */
function thrower(times = Number.POSITIVE_INFINITY) {
  const state = { left: times }
  return {
    state,
    hit: () => {
      if (state.left <= 0) return false
      state.left--
      return true
    },
  }
}

function config(script: ScriptedTurn[], log: InMemoryEventLog, extra: Partial<LoopConfig>) {
  const lowering = new ScriptedLowering(script)
  const cfg: LoopConfig = { sessionId: SESSION, log, lowering, model: MODEL, ...deterministic(), ...extra }
  return { cfg, lowering }
}

describe("beforeTool 抛错：按 block 落 isError（OPT-261125-1）", () => {
  it("不执行、原因进 core.error（带序号与 toolCallId）、模型文本不带原文；run 照跑，下一个 run 正常", async () => {
    const log = new InMemoryEventLog()
    const executed: unknown[] = []
    const t = thrower()
    const later: string[] = []
    const sockets: Socket[] = [
      { name: "first" },
      {
        name: "policy",
        beforeTool: () => {
          if (t.hit()) throw new Error(SECRET)
          return undefined
        },
      },
      // 抛错者之后的不再问
      { beforeTool: (_c, call) => void later.push(call.payload.toolCallId) },
    ]
    const tools = [writeTool(executed)]
    const first = config(
      [{ drafts: [callTool("c1", "write", { p: 1 })] }, { drafts: [say("被拦了")] }],
      log,
      { tools, sockets, input: "写" },
    )
    expect((await drain(runLoop(first.cfg))).status).toBe("done")
    expect(executed).toEqual([])
    expect(later).toEqual([])
    let logged = await all(log)
    const result = resultsOf(logged)[0]
    expect(result?.payload.isError).toBe(true)
    expect(textOf(result)).toBe(BEFORE_TOOL_FAILED_TEXT)
    const [error] = errorsOf(logged)
    expect(error?.payload).toMatchObject({
      category: "host",
      retryable: false,
      detail: { phase: "beforeTool", socket: 1, socketName: "policy", toolCallId: "c1" },
    })
    expect(error?.payload.message).toBe(`beforeTool of socket 1 (policy) threw: ${SECRET}`)
    expect(error?.seq ?? 0).toBeLessThan(result?.seq ?? 0)
    expect(pendingToolCalls(logged)).toEqual([])

    // 钩子一直抛：下一个 run 照样每个调用以 block 收尾，不卡住
    const second = config(
      [{ drafts: [callTool("c2", "write", { p: 2 })] }, { drafts: [say("又被拦了")] }],
      log,
      { tools, sockets, input: "再写" },
    )
    expect((await drain(runLoop(second.cfg))).status).toBe("done")
    logged = await all(log)
    expect(pendingToolCalls(logged)).toEqual([])
    expectOneTerminalPerRun(logged)
    expectNoLeak(logged)
  })

  it("已批准的调用也盖不过：批准后续跑时 beforeTool 抛错仍以 block 收尾", async () => {
    const log = new InMemoryEventLog()
    const executed: unknown[] = []
    let armed = false
    const sockets: Socket[] = [
      {
        beforeTool: () => {
          if (armed) throw new Error(SECRET)
          return undefined
        },
      },
    ]
    const tools = [writeTool(executed, { needsApproval: true })]
    const first = config([{ drafts: [callTool("c1", "write", {})] }], log, { tools, sockets, input: "写" })
    const paused = await drain(runLoop(first.cfg))
    expect(paused.status).toBe("paused")
    armed = true
    const resumed = config([{ drafts: [say("好")] }], log, {
      tools,
      sockets,
      ...(paused.status === "paused" ? { resume: paused.state } : {}),
      decisions: [{ toolCallId: "c1", approved: true, by: "boss" }],
    })
    expect((await drain(runLoop(resumed.cfg))).status).toBe("done")
    expect(executed).toEqual([])
    const logged = await all(log)
    expect(textOf(resultsOf(logged)[0])).toBe(BEFORE_TOOL_FAILED_TEXT)
    expectOneTerminalPerRun(logged)
  })

  it("宿主已中止时抛的错按中止处理：调用留作 pending、暂停、不记 error；恢复后补跑", async () => {
    const log = new InMemoryEventLog()
    const executed: unknown[] = []
    const controller = new AbortController()
    let armed = true
    const sockets: Socket[] = [
      {
        beforeTool: () => {
          if (!armed) return undefined
          armed = false
          controller.abort(new Error("lease lost"))
          throw new Error("aborted while reading policy")
        },
      },
    ]
    const tools = [writeTool(executed)]
    const first = config([{ drafts: [callTool("c1", "write", {})] }], log, {
      tools,
      sockets,
      input: "写",
      signal: controller.signal,
    })
    expect((await drain(runLoop(first.cfg))).status).toBe("paused")
    let logged = await all(log)
    expect(errorsOf(logged)).toEqual([])
    expect(pendingToolCalls(logged).map((c) => c.payload.toolCallId)).toEqual(["c1"])

    const second = config([{ drafts: [say("好")] }], log, { tools, sockets })
    expect((await drain(runLoop(second.cfg))).status).toBe("done")
    expect(executed).toEqual([{}])
    logged = await all(log)
    expectOneTerminalPerRun(logged)
  })
})

describe("afterTool 抛错：fail-closed 换成'动过手、结果拿不到'（OPT-261125-1）", () => {
  it("工具只执行一次、原结果不落日志、后面的 Socket 不再问；run 照跑，下一个 run 正常", async () => {
    const log = new InMemoryEventLog()
    const executed: unknown[] = []
    const t = thrower(1)
    const later: string[] = []
    const sockets: Socket[] = [
      {
        name: "redact",
        afterTool: () => {
          if (t.hit()) throw new Error(SECRET)
          return undefined
        },
      },
      { afterTool: (_c, call) => void later.push(call.payload.toolCallId) },
    ]
    const tools = [writeTool(executed)]
    const first = config(
      [{ drafts: [callTool("c1", "write", { p: 1 })] }, { drafts: [say("先查一下")] }],
      log,
      { tools, sockets, input: "写" },
    )
    expect((await drain(runLoop(first.cfg))).status).toBe("done")
    expect(executed).toEqual([{ p: 1 }])
    expect(later).toEqual([])
    let logged = await all(log)
    const result = resultsOf(logged)[0]
    expect(result?.payload.isError).toBe(true)
    expect(textOf(result)).toBe(AFTER_TOOL_FAILED_TEXT)
    expect(JSON.stringify(logged)).not.toContain("written")
    const [error] = errorsOf(logged)
    expect(error?.payload).toMatchObject({
      category: "host",
      detail: { phase: "afterTool", socket: 0, socketName: "redact", toolCallId: "c1" },
    })
    expect(error?.seq ?? 0).toBeLessThan(result?.seq ?? 0)

    const second = config([{ drafts: [callTool("c2", "write", { p: 2 })] }, { drafts: [say("好")] }], log, {
      tools,
      sockets,
      input: "再写",
    })
    expect((await drain(runLoop(second.cfg))).status).toBe("done")
    expect(executed).toEqual([{ p: 1 }, { p: 2 }])
    logged = await all(log)
    expect(resultsOf(logged)[1]?.payload.isError).toBe(false)
    expect(pendingToolCalls(logged)).toEqual([])
    expectOneTerminalPerRun(logged)
    expectNoLeak(logged)
  })
})

describe("afterModel 抛错：以 run_ended(error) 收尾，本次响应的调用收尾成'没执行'（OPT-261125-1）", () => {
  it("不执行、不留 pending；下一个 run 不补跑它，直接问模型", async () => {
    const log = new InMemoryEventLog()
    const executed: unknown[] = []
    const t = thrower(1)
    const sockets: Socket[] = [
      { beforeModel: (ctx) => void ctx.emit({ type: "ext.trace", actor: "system", payload: {} }) },
      {
        name: "audit",
        afterModel: (ctx) => {
          ctx.emit({ type: "ext.trace", actor: "system", payload: { at: "afterModel" } })
          if (t.hit()) throw new Error(SECRET)
        },
      },
    ]
    const tools = [writeTool(executed)]
    const registry = createCoreRegistry().register({ type: "ext.trace", version: 1 })
    const first = config([{ drafts: [say("我来写"), callTool("c1", "write", {})] }], log, {
      tools,
      sockets,
      registry,
      input: "写",
    })
    const failed = await drain(runLoop(first.cfg))
    expect(failed.status).toBe("error")
    if (failed.status === "error") {
      expect(failed.error.payload).toMatchObject({
        category: "host",
        retryable: false,
        detail: { phase: "afterModel", socket: 1, socketName: "audit" },
      })
    }
    expect(executed).toEqual([])
    let logged = await all(log)
    expect(textOf(resultsOf(logged)[0])).toBe(HOOK_FAILED_NOT_EXECUTED_TEXT)
    expect(pendingToolCalls(logged)).toEqual([])
    // 抛错者自己 emit 的痕也落了，排在 error 之前
    const tail = logged.slice(-4).map((e) => e.type)
    expect(tail).toEqual(["ext.trace", "core.tool_result", "core.error", "core.run_ended"])

    const second = config([{ drafts: [say("好")] }], log, { tools, sockets, registry, input: "再来" })
    expect((await drain(runLoop(second.cfg))).status).toBe("done")
    expect(executed).toEqual([])
    logged = await all(log)
    expectOneTerminalPerRun(logged)
    expectNoLeak(logged)
  })

  it("宿主已中止时：调用收尾成'响应被中断'后暂停，不记 error", async () => {
    const log = new InMemoryEventLog()
    const controller = new AbortController()
    const sockets: Socket[] = [
      {
        afterModel: () => {
          controller.abort(new Error("disconnected"))
          throw new Error("aborted")
        },
      },
    ]
    const first = config([{ drafts: [callTool("c1", "write", {})] }], log, {
      tools: [writeTool([])],
      sockets,
      input: "写",
      signal: controller.signal,
    })
    expect((await drain(runLoop(first.cfg))).status).toBe("paused")
    const logged = await all(log)
    expect(errorsOf(logged)).toEqual([])
    expect(textOf(resultsOf(logged)[0])).toBe(MODEL_INTERRUPTED_NOT_EXECUTED_TEXT)
    expect(pendingToolCalls(logged)).toEqual([])
    expectOneTerminalPerRun(logged)
  })
})

describe("beforeModel 抛错：不问模型，以 run_ended(error) 收尾（OPT-261125-1）", () => {
  it("排在前面的 Socket 留的痕照落；下一个 run 正常", async () => {
    const log = new InMemoryEventLog()
    const t = thrower(1)
    const sockets: Socket[] = [
      {
        beforeModel: (ctx) =>
          void ctx.emit({
            type: "core.system_note",
            actor: "system",
            payload: { kind: "perception", text: "60%" },
          }),
      },
      {
        beforeModel: () => {
          if (t.hit()) throw new Error(SECRET)
          return undefined
        },
      },
    ]
    const first = config([{ drafts: [say("好")] }], log, { tools: [], sockets, input: "你好" })
    const failed = await drain(runLoop(first.cfg))
    expect(failed.status).toBe("error")
    expect(first.lowering.requests).toHaveLength(0)
    let logged = await all(log)
    expect(logged.slice(-3).map((e) => e.type)).toEqual(["core.system_note", "core.error", "core.run_ended"])
    expect(errorsOf(logged)[0]?.payload.detail).toEqual({ phase: "beforeModel", socket: 1 })

    const second = config([{ drafts: [say("好")] }], log, { tools: [], sockets, input: "再来" })
    expect((await drain(runLoop(second.cfg))).status).toBe("done")
    logged = await all(log)
    expectOneTerminalPerRun(logged)
    expectNoLeak(logged)
  })

  it("宿主已中止时暂停、不记 error", async () => {
    const log = new InMemoryEventLog()
    const controller = new AbortController()
    const sockets: Socket[] = [
      {
        beforeModel: () => {
          controller.abort(new Error("disconnected"))
          throw new Error("aborted")
        },
      },
    ]
    const first = config([], log, { tools: [], sockets, input: "你好", signal: controller.signal })
    expect((await drain(runLoop(first.cfg))).status).toBe("paused")
    expect(errorsOf(await all(log))).toEqual([])
  })
})

describe("onTurnEnd 抛错：以 run_ended(error) 收尾，不按'无意见'越过（OPT-261125-1）", () => {
  it("工具结果都已落、没有 pending；下一个 run 正常", async () => {
    const log = new InMemoryEventLog()
    const executed: unknown[] = []
    const t = thrower(1)
    const sockets: Socket[] = [
      {
        name: "budget",
        onTurnEnd: () => {
          if (t.hit()) throw new Error(SECRET)
          return undefined
        },
      },
      // 抛错者之后的不再问：它要是被问到，会把 run 判成 done
      { onTurnEnd: () => "stop" },
    ]
    const tools = [writeTool(executed)]
    const first = config([{ drafts: [callTool("c1", "write", {})] }], log, { tools, sockets, input: "写" })
    const failed = await drain(runLoop(first.cfg))
    expect(failed.status).toBe("error")
    expect(executed).toEqual([{}])
    let logged = await all(log)
    expect(pendingToolCalls(logged)).toEqual([])
    expect(logged.slice(-3).map((e) => e.type)).toEqual(["core.budget_usage", "core.error", "core.run_ended"])
    expect(errorsOf(logged)[0]?.payload.detail).toEqual({
      phase: "onTurnEnd",
      socket: 0,
      socketName: "budget",
    })

    const second = config([{ drafts: [say("好")] }], log, { tools, sockets, input: "再来" })
    expect((await drain(runLoop(second.cfg))).status).toBe("done")
    logged = await all(log)
    expectOneTerminalPerRun(logged)
    expectNoLeak(logged)
  })

  it("续跑补齐 pending 后的那次 onTurnEnd 抛错也一样收口", async () => {
    const log = new InMemoryEventLog()
    const executed: unknown[] = []
    let armed = false
    const sockets: Socket[] = [
      {
        onTurnEnd: () => {
          if (armed) {
            armed = false
            throw new Error(SECRET)
          }
          return undefined
        },
      },
    ]
    const tools = [writeTool(executed, { needsApproval: true })]
    const first = config([{ drafts: [callTool("c1", "write", {})] }], log, { tools, sockets, input: "写" })
    const paused = await drain(runLoop(first.cfg))
    armed = true
    const resumed = config([], log, {
      tools,
      sockets,
      ...(paused.status === "paused" ? { resume: paused.state } : {}),
      decisions: [{ toolCallId: "c1", approved: true, by: "boss" }],
    })
    expect((await drain(runLoop(resumed.cfg))).status).toBe("error")
    expect(executed).toEqual([{}])
    const third = config([{ drafts: [say("好")] }], log, { tools, sockets, input: "继续" })
    expect((await drain(runLoop(third.cfg))).status).toBe("done")
    expect(executed).toEqual([{}])
    const logged = await all(log)
    expect(pendingToolCalls(logged)).toEqual([])
    expectOneTerminalPerRun(logged)
  })

  it("宿主已中止时暂停、不记 error", async () => {
    const log = new InMemoryEventLog()
    const controller = new AbortController()
    const sockets: Socket[] = [
      {
        onTurnEnd: () => {
          controller.abort(new Error("disconnected"))
          throw new Error("aborted")
        },
      },
    ]
    const first = config([{ drafts: [say("好")] }], log, {
      tools: [],
      sockets,
      input: "你好",
      signal: controller.signal,
    })
    expect((await drain(runLoop(first.cfg))).status).toBe("paused")
    const logged = await all(log)
    expect(errorsOf(logged)).toEqual([])
    expectOneTerminalPerRun(logged)
  })
})
