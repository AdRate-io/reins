/**
 * 输出触顶的响应（OPT-261125-2）：`stopReason: "length"` 时这次响应的最后一块若是 tool_call，它不执行，
 * 在任何 Socket / 审批 / 校验之前、与调用同一次 append 落 OUTPUT_LIMIT_NOT_EXECUTED_TEXT（BUG-261212-3）；
 * 后面还有输出的调用是完整的，照常走管线（`[call, text] + length` 的形状见 held-call.test.ts）。
 *
 * 各降级线触顶时吐出的半截调用形状（见 core 盘点「输出触顶」）：fetch 三条线是解析失败的原文字符串（还没流出入参时是 `{}`），
 * pi 版经 partial-json 补成看似合法的半个对象。下面两种形状都锁住。
 */
import { describe, expect, it } from "vitest"
import type { Event } from "../events/base.js"
import type { CoreEvent, CoreEventOf } from "../events/core.js"
import { InMemoryEventLog } from "../store/in-memory.js"
import { callTool, ScriptedLowering, say } from "../testing/scripted-lowering.js"
import { runLoop } from "./run-loop.js"
import { pendingToolCalls } from "./state.js"
import { OUTPUT_LIMIT_NOT_EXECUTED_TEXT } from "./stop.js"
import { defineTool } from "./tools.js"
import type { LoopConfig, RunResult, Socket } from "./types.js"

const MODEL = { provider: "scripted", id: "scripted" }
const SESSION = "s1"
const LENGTH = { outcome: { stopReason: "length" as const } }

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
const textOf = (r: CoreEventOf<"core.tool_result"> | undefined) =>
  (r?.payload.content[0] as { text?: string } | undefined)?.text

/** 记下执行过的入参；write 按缺省（未声明 risk）是写工具 */
function writeTool(executed: unknown[], extra: Record<string, unknown> = {}) {
  return defineTool<unknown>({
    name: "write",
    description: "",
    inputSchema: { type: "object" },
    execute: (a) => {
      executed.push(a)
      return "written"
    },
    ...extra,
  })
}

/** 记下每个钩子看到了哪个调用 */
function spySocket(seen: string[]): Socket {
  return {
    name: "spy",
    beforeTool: (_ctx, call) => {
      seen.push(`before:${call.payload.toolCallId}`)
      return undefined
    },
    afterTool: (_ctx, call) => {
      seen.push(`after:${call.payload.toolCallId}`)
      return undefined
    },
  }
}

function config(lowering: ScriptedLowering, log: InMemoryEventLog, extra: Partial<LoopConfig>): LoopConfig {
  return { sessionId: SESSION, log, lowering, model: MODEL, ...deterministic(), ...extra }
}

describe("输出触顶：最后一个 tool_call 不执行（OPT-261125-2）", () => {
  it("前面完整的照常走管线，最后一个先于 Socket 落'没执行'；模型下一轮能重发，run 照常收尾", async () => {
    const log = new InMemoryEventLog()
    const executed: unknown[] = []
    const seen: string[] = []
    const lowering = new ScriptedLowering([
      // pi 版形状：partial-json 把截断的字符串值补成了合法对象
      {
        drafts: [
          callTool("c1", "write", { path: "/a", text: "完整" }),
          callTool("c2", "write", { path: "/tm" }),
        ],
        ...LENGTH,
      },
      { drafts: [callTool("c3", "write", { path: "/tmp/b", text: "短一点" })] },
      { drafts: [say("好了")] },
    ])
    const result = await drain(
      runLoop(
        config(lowering, log, { tools: [writeTool(executed)], sockets: [spySocket(seen)], input: "写两份" }),
      ),
    )
    expect(result.status).toBe("done")
    expect(executed).toEqual([
      { path: "/a", text: "完整" },
      { path: "/tmp/b", text: "短一点" },
    ])
    // c2 没被任何钩子看见
    expect(seen).toEqual(["before:c1", "after:c1", "before:c3", "after:c3"])
    const logged = await all(log)
    const results = resultsOf(logged)
    // 截断的 c2 与它的回执同一次 append（紧挨调用、在 afterModel 之前），排在同批其它结果之前
    expect(results.map((r) => r.payload.toolCallId)).toEqual(["c2", "c1", "c3"])
    expect(results[0]?.payload.isError).toBe(true)
    expect(textOf(results[0])).toBe(OUTPUT_LIMIT_NOT_EXECUTED_TEXT)
    const c2Call = logged.find((e) => e.type === "core.tool_call" && e.payload.toolCallId === "c2")
    expect(results[0]?.parentId).toBe(c2Call?.id)
    expect(logged[logged.indexOf(c2Call as CoreEvent) + 1]?.id).toBe(results[0]?.id)
    expect(results[0]?.at).toBe(c2Call?.at)
    // 没执行就没有 tool_started（写工具执行前才写）
    expect(
      logged
        .filter((e) => e.type === "core.tool_started")
        .map((e) => (e.payload as { toolCallId: string }).toolCallId),
    ).toEqual(["c1", "c3"])
    // 模型第二轮看得见这条结果
    expect(
      lowering.requests[1]?.events.some((e) => e.type === "core.tool_result" && e.id === results[0]?.id),
    ).toBe(true)
  })

  it("只有一个调用、工具要审批：不问人、不暂停，也不留 pending", async () => {
    const log = new InMemoryEventLog()
    const executed: unknown[] = []
    const lowering = new ScriptedLowering([
      { drafts: [callTool("c1", "write", { path: "/tm" })], ...LENGTH },
      { drafts: [say("我把内容写短再试")] },
    ])
    const result = await drain(
      runLoop(config(lowering, log, { tools: [writeTool(executed, { needsApproval: true })], input: "写" })),
    )
    expect(result.status).toBe("done")
    expect(executed).toEqual([])
    const logged = await all(log)
    expect(logged.some((e) => e.type === "core.approval_request")).toBe(false)
    expect(textOf(resultsOf(logged)[0])).toBe(OUTPUT_LIMIT_NOT_EXECUTED_TEXT)
    expect(pendingToolCalls(logged)).toEqual([])
  })

  it("fetch 版形状（解析失败的原文字符串）：不落 'Invalid arguments'，统一落'输出触顶'", async () => {
    const log = new InMemoryEventLog()
    const executed: unknown[] = []
    const tool = writeTool(executed, {
      validate: (a: unknown) => {
        if (typeof a !== "object" || a === null) throw new Error("args must be an object")
        return a
      },
    })
    const lowering = new ScriptedLowering([
      { drafts: [callTool("c1", "write", '{"path":"/tmp/a","text":"半')], ...LENGTH },
      { drafts: [say("好")] },
    ])
    await drain(runLoop(config(lowering, log, { tools: [tool], input: "写" })))
    expect(executed).toEqual([])
    expect(textOf(resultsOf(await all(log))[0])).toBe(OUTPUT_LIMIT_NOT_EXECUTED_TEXT)
  })

  it("不是 length 收尾的响应：最后一个调用照常执行（回归）", async () => {
    const log = new InMemoryEventLog()
    const executed: unknown[] = []
    const lowering = new ScriptedLowering([
      { drafts: [callTool("c1", "write", { path: "/a" })] },
      { drafts: [say("好")] },
    ])
    await drain(runLoop(config(lowering, log, { tools: [writeTool(executed)], input: "写" })))
    expect(executed).toEqual([{ path: "/a" }])
  })

  it("length 收尾但没有调用：照常收尾", async () => {
    const log = new InMemoryEventLog()
    const lowering = new ScriptedLowering([{ drafts: [say("写到一半")], ...LENGTH }])
    const result = await drain(runLoop(config(lowering, log, { tools: [], input: "写" })))
    expect(result.status).toBe("done")
  })

  it("批中途被中止：触顶的那个照样收尾，续跑只补跑排在中间的完整调用", async () => {
    const log = new InMemoryEventLog()
    const executed: unknown[] = []
    const controller = new AbortController()
    const tool = defineTool<{ path: string }>({
      name: "write",
      description: "",
      inputSchema: { type: "object" },
      execute: (a) => {
        executed.push(a.path)
        // 第一个调用执行时断线（非用户停止）：余下调用留给续跑
        if (a.path === "/1") controller.abort(new Error("connection lost"))
        return "written"
      },
    })
    const lowering = new ScriptedLowering([
      {
        drafts: [
          callTool("c1", "write", { path: "/1" }),
          callTool("c2", "write", { path: "/2" }),
          callTool("c3", "write", { path: "/3-半" }),
        ],
        ...LENGTH,
      },
      { drafts: [say("好")] },
    ])
    const first = await drain(
      runLoop(config(lowering, log, { tools: [tool], input: "写三份", signal: controller.signal })),
    )
    expect(first.status).toBe("paused")
    let logged = await all(log)
    expect(pendingToolCalls(logged).map((c) => c.payload.toolCallId)).toEqual(["c2"])
    expect(textOf(resultsOf(logged).find((r) => r.payload.toolCallId === "c3"))).toBe(
      OUTPUT_LIMIT_NOT_EXECUTED_TEXT,
    )

    const second = await drain(runLoop(config(lowering, log, { tools: [tool] })))
    expect(second.status).toBe("done")
    expect(executed).toEqual(["/1", "/2"])
    logged = await all(log)
    expect(pendingToolCalls(logged)).toEqual([])
  })
})

describe("截断调用与回执同批落盘，不留 pending 的窗口（独立审查 2026-11-30，BUG-261212-3）", () => {
  it("同批前面的调用执行中进程死亡：截断的调用已有结果、不留 pending，下一个 run 不会以半截入参执行它", async () => {
    const log = new InMemoryEventLog()
    const executed: unknown[] = []
    let hang = true
    const slowRead = defineTool<Record<string, never>>({
      name: "slow_read",
      description: "",
      inputSchema: { type: "object" },
      risk: "low",
      execute: () => (hang ? new Promise(() => {}) : "data"),
    })
    const lowering = new ScriptedLowering([
      { drafts: [callTool("c1", "slow_read", {}), callTool("c2", "write", { path: "/tm" })], ...LENGTH },
      { drafts: [say("done")] },
    ])
    const cfg = (extra: Partial<LoopConfig>): LoopConfig => ({
      sessionId: SESSION,
      log,
      lowering,
      model: MODEL,
      ...deterministic(),
      tools: [slowRead, writeTool(executed)],
      ...extra,
    })
    const gen = runLoop(cfg({ input: "go" }))
    // 驱动到 c1 进入执行（挂住），然后丢掉生成器 = 进程死亡
    while (true) {
      const step = await gen.next()
      if (step.done) throw new Error("run should hang inside slow_read")
      if (step.value.type === "core.tool_result") break
    }
    void gen.next()
    await new Promise((r) => setTimeout(r, 10))
    expect(pendingToolCalls(await all(log)).map((c) => c.payload.toolCallId)).toEqual(["c1"])
    hang = false
    const second = await drain(runLoop(cfg({})))
    expect(second.status).toBe("done")
    expect(executed).toEqual([])
    const c2 = resultsOf(await all(log)).find((r) => r.payload.toolCallId === "c2")
    expect(textOf(c2)).toBe(OUTPUT_LIMIT_NOT_EXECUTED_TEXT)
  })
})
