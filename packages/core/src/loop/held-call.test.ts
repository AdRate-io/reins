/**
 * 一次没说完的响应里最后一个调用，与收尾回执同批落盘（BUG-261212-3，方案 R7）。
 *
 * 结局（length / aborted / error / 流抛错）只在流结束时才知道。改前调用边流边落、"没执行"回执另起一次 append：
 * 两次之间写库失败或进程死掉，下一个 run 把这条可能半截的调用当普通 pending、在模型读到用户新话之前补跑。
 * 改后循环把最近一个 tool_call 压着，后面又有输出（说明它完整）才放出；流结束时还压着的那条按结局落——
 * 正常结局单独落，其余与回执同一次 append（要么都在要么都不在）。
 */
import { describe, expect, it } from "vitest"
import type { Event } from "../events/base.js"
import type { CoreEvent } from "../events/core.js"
import { createCoreRegistry } from "../events/registry.js"
import { InMemoryEventLog } from "../store/in-memory.js"
import { callTool, ScriptedLowering, type ScriptedTurn, say } from "../testing/scripted-lowering.js"
import { runLoop } from "./run-loop.js"
import { pendingToolCalls } from "./state.js"
import {
  HOOK_FAILED_NOT_EXECUTED_TEXT,
  MODEL_FAILED_NOT_EXECUTED_TEXT,
  MODEL_INTERRUPTED_NOT_EXECUTED_TEXT,
  OUTPUT_LIMIT_NOT_EXECUTED_TEXT,
  RunStop,
  STOPPED_NOT_EXECUTED_TEXT,
} from "./stop.js"
import { defineTool } from "./tools.js"
import type { LoopConfig, RunResult, Socket } from "./types.js"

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

async function all(log: InMemoryEventLog): Promise<CoreEvent[]> {
  const out: CoreEvent[] = []
  for await (const e of log.read(SESSION)) out.push(e as CoreEvent)
  return out
}

/** 只让第一次满足条件的 append 失败（写库故障），其余照常 */
class FlakyLog extends InMemoryEventLog {
  private failed = false
  constructor(
    private readonly failWhen: (events: readonly Event[]) => boolean,
    private readonly error: Error = new Error("disk full"),
  ) {
    super()
  }
  override async append(events: readonly Event[]): Promise<void> {
    if (!this.failed && this.failWhen(events)) {
      this.failed = true
      throw this.error
    }
    return super.append(events)
  }
}

const hasType = (type: string) => (events: readonly Event[]) => events.some((e) => e.type === type)

/** 记下执行过的入参；risk low，不写 tool_started，日志形状只剩调用与结果 */
function payTool(executed: unknown[]) {
  return defineTool<unknown>({
    name: "pay",
    description: "",
    inputSchema: { type: "object" },
    risk: "low",
    execute: (a) => {
      executed.push(a)
      return "paid"
    },
  })
}

const TEXT_TAGS = new Map<string, string>([
  [OUTPUT_LIMIT_NOT_EXECUTED_TEXT, "LIMIT"],
  [MODEL_INTERRUPTED_NOT_EXECUTED_TEXT, "INTERRUPTED"],
  [STOPPED_NOT_EXECUTED_TEXT, "STOPPED"],
  [MODEL_FAILED_NOT_EXECUTED_TEXT, "FAILED"],
  [HOOK_FAILED_NOT_EXECUTED_TEXT, "HOOK"],
])

/** 日志事件的速记：调用 / 结果带 toolCallId，结果带文案标签（真执行的是 ok） */
function short(e: CoreEvent | Event): string {
  const c = e as CoreEvent
  if (c.type === "core.tool_call") return `call:${c.payload.toolCallId}`
  if (c.type === "core.tool_result") {
    const text = (c.payload.content[0] as { text?: string } | undefined)?.text ?? ""
    return `result:${c.payload.toolCallId}:${c.payload.isError ? (TEXT_TAGS.get(text) ?? text) : "ok"}`
  }
  if (c.type === "core.model_text") return "text"
  if (c.type === "core.budget_usage") return "budget"
  if (c.type === "core.run_paused") return "paused"
  if (c.type === "core.run_ended") return `ended:${c.payload.status}`
  if (c.type === "core.error") return "error"
  if ((e.type as string) === "ext.trace") return "trace"
  return e.type.replace(/^core\./, "")
}

/** 第一个 run 的模型轮形状：user_message 之后到本轮第一个收口事件（budget_usage / run_paused / run_ended）为止 */
function firstTurnShape(events: readonly CoreEvent[]): string[] {
  const start = events.findIndex((e) => e.type === "core.user_message") + 1
  const out: string[] = []
  for (const e of events.slice(start)) {
    out.push(short(e))
    if (e.type === "core.budget_usage" || e.type === "core.run_paused" || e.type === "core.run_ended") break
  }
  return out
}

/** 每条结果的 parentId 指向同 toolCallId 的调用事件 id（预生成 id 的回执也不例外），且一个调用至多一条结果 */
function expectResultsLinked(events: readonly CoreEvent[]): void {
  const callIdOf = new Map<string, string>()
  for (const e of events) if (e.type === "core.tool_call") callIdOf.set(e.payload.toolCallId, e.id)
  const seen = new Set<string>()
  for (const e of events) {
    if (e.type !== "core.tool_result") continue
    expect(e.parentId).toBe(callIdOf.get(e.payload.toolCallId))
    expect(seen.has(e.payload.toolCallId)).toBe(false)
    seen.add(e.payload.toolCallId)
  }
  expect(new Set(events.map((e) => e.id)).size).toBe(events.length)
}

describe("收尾那次 append 失败：调用与回执要么都在要么都不在（BUG-261212-3）", () => {
  // 每种非正常结局：响应只有一个调用，只让带 tool_result 的那次 append 失败一次。
  // 改前：调用在流里已单独落盘，回执那次失败 → 日志里"有调用无回执"，下一个 run 带着用户新话也先补跑它（执行 1 次）。
  // 改后：调用与回执同一次 append，一起失败 → 日志里两样都没有，等价于"进程在收到它之前死掉"（执行 0 次）
  const cases: Array<[string, (ac: AbortController) => ScriptedTurn]> = [
    [
      "length",
      () => ({ drafts: [callTool("c1", "pay", { amount: 10 })], outcome: { stopReason: "length" } }),
    ],
    [
      "aborted（非停止）",
      (ac) => {
        ac.abort(new Error("connection lost"))
        return { drafts: [callTool("c1", "pay", { amount: 10 })], outcome: { stopReason: "aborted" } }
      },
    ],
    [
      "aborted（用户停止）",
      (ac) => {
        ac.abort(new RunStop())
        return { drafts: [callTool("c1", "pay", { amount: 10 })], outcome: { stopReason: "aborted" } }
      },
    ],
    [
      "error",
      () => ({
        drafts: [callTool("c1", "pay", { amount: 10 })],
        outcome: { stopReason: "error", errorMessage: "stream ended early" },
      }),
    ],
    ["流抛错", () => ({ drafts: [callTool("c1", "pay", '{"amount": 1')], throws: new Error("weird") })],
    [
      "流抛错（宿主已中止）",
      (ac) => {
        ac.abort(new Error("connection lost"))
        return { drafts: [callTool("c1", "pay", '{"amount": 1')], throws: ac.signal.reason as Error }
      },
    ],
    [
      "流抛错（用户停止）",
      (ac) => {
        ac.abort(new RunStop())
        return { drafts: [callTool("c1", "pay", '{"amount": 1')], throws: ac.signal.reason as Error }
      },
    ],
  ]

  it.each(cases)("%s", async (_name, firstTurn) => {
    const log = new FlakyLog(hasType("core.tool_result"))
    const executed: unknown[] = []
    const ac = new AbortController()
    const lowering = new ScriptedLowering((_input, turn) =>
      turn === 0 ? firstTurn(ac) : { drafts: [say("好，不付了")] },
    )
    const cfg = (extra: Partial<LoopConfig>): LoopConfig => ({
      sessionId: SESSION,
      log,
      lowering,
      model: MODEL,
      ...deterministic(),
      tools: [payTool(executed)],
      retry: { sleep: async () => {} },
      ...extra,
    })
    await expect(drain(runLoop(cfg({ input: "付 10 块", signal: ac.signal })))).rejects.toThrow("disk full")
    let logged = await all(log)
    expect(logged.some((e) => e.type === "core.tool_call")).toBe(false)
    expect(pendingToolCalls(logged)).toEqual([])

    const second = await drain(runLoop(cfg({ input: "算了别付了" })))
    expect(second.status).toBe("done")
    expect(executed).toEqual([])
    logged = await all(log)
    expect(pendingToolCalls(logged)).toEqual([])
  })
})

describe("各结局的日志形状（BUG-261212-3）", () => {
  /** afterModel 留一条 ext.trace，用来看回执落在 afterModel 之前还是之后；`throws` 时留痕后抛错 */
  function traceSocket(throws: boolean): Socket {
    return {
      name: "trace",
      afterModel: (ctx) => {
        ctx.emit({ type: "ext.trace", actor: "system", payload: {} })
        if (throws) throw new Error("afterModel failed")
      },
    }
  }

  async function run(
    firstTurn: (ac: AbortController) => ScriptedTurn,
    opts: { afterModelThrows?: boolean } = {},
  ): Promise<{ result: RunResult; events: CoreEvent[]; executed: unknown[] }> {
    const log = new InMemoryEventLog()
    const executed: unknown[] = []
    const ac = new AbortController()
    const lowering = new ScriptedLowering((_input, turn) =>
      turn === 0 ? firstTurn(ac) : { drafts: [say("好")] },
    )
    const result = await drain(
      runLoop({
        sessionId: SESSION,
        log,
        lowering,
        model: MODEL,
        ...deterministic(),
        registry: createCoreRegistry().register({ type: "ext.trace", version: 1 }),
        tools: [payTool(executed)],
        sockets: [traceSocket(opts.afterModelThrows === true)],
        retry: { sleep: async () => {} },
        input: "付",
        signal: ac.signal,
      }),
    )
    const events = await all(log)
    expectResultsLinked(events)
    return { result, events, executed }
  }

  const c1 = callTool("c1", "pay", { n: 1 })
  const c2 = callTool("c2", "pay", { n: 2 })

  it("length、只有一个调用：回执紧挨调用、在 afterModel 留痕之前", async () => {
    const { events, executed } = await run(() => ({ drafts: [c1], outcome: { stopReason: "length" } }))
    // 改前：call:c1, trace, result:c1:LIMIT, budget（回执在 executeToolCalls 进批时才落）
    expect(firstTurnShape(events)).toEqual(["call:c1", "result:c1:LIMIT", "trace", "budget"])
    expect(executed).toEqual([])
  })

  it("length、前面有完整调用：最后一个落截断回执，前面的照常执行", async () => {
    const { events, executed } = await run(() => ({ drafts: [c1, c2], outcome: { stopReason: "length" } }))
    // 改前：call:c1, call:c2, trace, result:c2:LIMIT, result:c1:ok, budget
    expect(firstTurnShape(events)).toEqual([
      "call:c1",
      "call:c2",
      "result:c2:LIMIT",
      "trace",
      "result:c1:ok",
      "budget",
    ])
    expect(executed).toEqual([{ n: 1 }])
  })

  it("[call A, text] + length：A 后面还有输出，是完整的，照常执行、没有截断回执（行为变化）", async () => {
    const { events, executed } = await run(() => ({
      drafts: [c1, say("我付一下")],
      outcome: { stopReason: "length" },
    }))
    // 改前：call:c1, text, trace, result:c1:LIMIT, budget（按"calls 里最后一个"判，A 被当成截断）
    expect(firstTurnShape(events)).toEqual(["call:c1", "text", "trace", "result:c1:ok", "budget"])
    expect(executed).toEqual([{ n: 1 }])
  })

  it("aborted（非停止）：'响应被中断'回执紧挨调用，暂停", async () => {
    const { result, events } = await run((ac) => {
      ac.abort(new Error("connection lost"))
      return { drafts: [c1], outcome: { stopReason: "aborted" } }
    })
    expect(result.status).toBe("paused")
    // 改前：call:c1, trace, result:c1:INTERRUPTED, paused
    expect(firstTurnShape(events)).toEqual(["call:c1", "result:c1:INTERRUPTED", "trace", "paused"])
  })

  it("aborted（用户停止）：压着的调用直接落停止口径的回执，不留给 settleStopped；前面的照旧由 settleStopped 收尾", async () => {
    const { result, events } = await run((ac) => {
      ac.abort(new RunStop())
      return { drafts: [c1, c2], outcome: { stopReason: "aborted" } }
    })
    expect(result).toMatchObject({ status: "paused", reason: "host" })
    if (result.status === "paused") expect(result.state.pendingToolCallIds).toEqual([])
    // 改前：call:c1, call:c2, trace, result:c1:STOPPED, result:c2:STOPPED, paused（两条都由 settleStopped 另起一次 append）
    expect(firstTurnShape(events)).toEqual([
      "call:c1",
      "call:c2",
      "result:c2:STOPPED",
      "trace",
      "result:c1:STOPPED",
      "paused",
    ])
  })

  it("error：调用、回执、error、run_ended 同一次 append（形状不变，差别在同批，见上组）", async () => {
    const { result, events } = await run(() => ({
      drafts: [c1],
      outcome: { stopReason: "error", errorMessage: "stream ended early" },
    }))
    expect(result.status).toBe("error")
    if (result.status === "error") expect(result.error.payload.detail).toMatchObject({ partialOutput: 1 })
    expect(events.slice(-4).map(short)).toEqual(["call:c1", "result:c1:FAILED", "error", "ended:error"])
    // 四条同一次 append：at 相同
    expect(new Set(events.slice(-4).map((e) => e.at)).size).toBe(1)
  })

  it("流抛错、两个调用：压着的 c2 与回执紧挨，c1 的回执随后；压着的调用只计一次输出", async () => {
    const { result, events } = await run(() => ({ drafts: [c1, c2], throws: new Error("weird") }))
    expect(result.status).toBe("error")
    // 压下时计 1、放出（或随回执落）时不再计：两个调用 = 2
    if (result.status === "error") expect(result.error.payload.detail).toMatchObject({ partialOutput: 2 })
    // 改前：call:c1, call:c2, result:c1:FAILED, result:c2:FAILED, error, ended:error
    expect(events.slice(2).map(short)).toEqual([
      "call:c1",
      "call:c2",
      "result:c2:FAILED",
      "result:c1:FAILED",
      "error",
      "ended:error",
    ])
  })

  it("流抛错（用户停止）：压着的 c2 落停止回执，c1 由 settleStopped 收尾，不记 error", async () => {
    const { result, events } = await run((ac) => {
      ac.abort(new RunStop())
      return { drafts: [c1, c2], throws: ac.signal.reason as Error }
    })
    expect(result).toMatchObject({ status: "paused", reason: "host" })
    // 改前：call:c1, call:c2, result:c1:STOPPED, result:c2:STOPPED, paused
    expect(events.slice(2).map(short)).toEqual([
      "call:c1",
      "call:c2",
      "result:c2:STOPPED",
      "result:c1:STOPPED",
      "paused",
    ])
  })

  it("afterModel 抛错 + length：截断的那条不再被收尾第二次（仍是 LIMIT），其余落 HOOK", async () => {
    const { result, events } = await run(() => ({ drafts: [c1, c2], outcome: { stopReason: "length" } }), {
      afterModelThrows: true,
    })
    expect(result.status).toBe("error")
    // 改前：call:c1, call:c2, trace, result:c1:HOOK, result:c2:HOOK, error, ended:error
    expect(events.slice(2).map(short)).toEqual([
      "call:c1",
      "call:c2",
      "result:c2:LIMIT",
      "trace",
      "result:c1:HOOK",
      "error",
      "ended:error",
    ])
  })

  it("afterModel 抛错时宿主已中止 + aborted：压着那条已有回执，中止收尾不再落第二条", async () => {
    const { result, events } = await run(
      (ac) => {
        ac.abort(new Error("connection lost"))
        return { drafts: [c1], outcome: { stopReason: "aborted" } }
      },
      { afterModelThrows: true },
    )
    expect(result.status).toBe("paused")
    // 改前：call:c1, trace, result:c1:INTERRUPTED, paused
    expect(events.slice(2).map(short)).toEqual(["call:c1", "result:c1:INTERRUPTED", "trace", "paused"])
  })

  it("afterModel 抛错（正常结局）：调用在 afterModel 之前已单独落，收尾照旧（回归）", async () => {
    const { result, events } = await run(() => ({ drafts: [c1] }), { afterModelThrows: true })
    expect(result.status).toBe("error")
    expect(events.slice(2).map(short)).toEqual(["call:c1", "trace", "result:c1:HOOK", "error", "ended:error"])
  })
})

describe("重试判据：压着的调用计一次输出（BUG-261212-3）", () => {
  it("第一个调用放出的那次 append 失败：已计 1、不再重试，调用与回执同批随 error 落（比以前保守）", async () => {
    // 写库在第一次写调用时抛一个看着像瞬断的错（被当成流抛错）
    const log = new FlakyLog(hasType("core.tool_call"), new Error("ECONNRESET"))
    const executed: unknown[] = []
    const lowering = new ScriptedLowering([
      { drafts: [callTool("c1", "pay", { n: 1 }), say("付一下")] },
      { drafts: [say("重试后的回答")] },
    ])
    const result = await drain(
      runLoop({
        sessionId: SESSION,
        log,
        lowering,
        model: MODEL,
        ...deterministic(),
        tools: [payTool(executed)],
        retry: { sleep: async () => {} },
        input: "付",
      }),
    )
    // 改前：c1 那次 append 失败时计数仍是 0 → 判瞬断重试 → 第二次尝试 done
    expect(result.status).toBe("error")
    expect(lowering.requests).toHaveLength(1)
    if (result.status === "error")
      expect(result.error.payload).toMatchObject({ retryable: true, detail: { partialOutput: 1 } })
    const events = await all(log)
    expect(events.map(short)).toEqual([
      "tools_bound",
      "user_message",
      "call:c1",
      "result:c1:FAILED",
      "error",
      "ended:error",
    ])
    expectResultsLinked(events)
    expect(executed).toEqual([])
  })
})

describe("放出压着的调用那次 append 失败（审查返修）", () => {
  /** 只让第一次写 tool_call 的 append 失败；`stopOnFail` 时失败前先用户停止（模拟写库期间点了停止） */
  async function runWith(
    drafts: ScriptedTurn["drafts"],
    opts: { stopOnFail?: boolean } = {},
  ): Promise<{ result: RunResult; events: CoreEvent[]; executed: unknown[]; log: FlakyLog }> {
    const ac = new AbortController()
    const log = new FlakyLog((events) => {
      if (!hasType("core.tool_call")(events)) return false
      if (opts.stopOnFail) ac.abort(new RunStop())
      return true
    })
    const executed: unknown[] = []
    const lowering = new ScriptedLowering((_input, turn) =>
      turn === 0 ? { drafts } : { drafts: [say("好")] },
    )
    const result = await drain(
      runLoop({
        sessionId: SESSION,
        log,
        lowering,
        model: MODEL,
        ...deterministic(),
        tools: [payTool(executed)],
        retry: { sleep: async () => {} },
        input: "付",
        signal: ac.signal,
      }),
    )
    const events = await all(log)
    expectResultsLinked(events)
    return { result, events, executed, log }
  }

  it("正常结局、流结束时单独写压着的调用那次失败：与流抛错同一出口，以 run_ended(error) 收口，下一个 run 不执行", async () => {
    // 改前（本批第一个提交）：这次写在重试循环的 try 外，失败直接抛出生成器、日志没有终结事件（会话判 interrupted）
    const { result, events, executed, log } = await runWith([say("我付一下"), callTool("a", "pay", { n: 1 })])
    expect(result.status).toBe("error")
    if (result.status === "error")
      expect(result.error.payload).toMatchObject({ category: "lowering", message: "disk full" })
    expect(events.slice(2).map(short)).toEqual(["text", "call:a", "result:a:FAILED", "error", "ended:error"])
    // 调用、回执、error、run_ended 同一次 append
    expect(new Set(events.slice(-4).map((e) => e.at)).size).toBe(1)
    expect(pendingToolCalls(events)).toEqual([])

    const second = await drain(
      runLoop({
        sessionId: SESSION,
        log,
        lowering: new ScriptedLowering([{ drafts: [say("好，不付了")] }]),
        model: MODEL,
        ...deterministic(),
        tools: [payTool(executed)],
        input: "算了",
      }),
    )
    expect(second.status).toBe("done")
    expect(executed).toEqual([])
  })

  it("同上、写库期间用户停止：走暂停出口，调用与停止口径的回执同批落", async () => {
    const { result, events } = await runWith([say("我付一下"), callTool("a", "pay", { n: 1 })], {
      stopOnFail: true,
    })
    expect(result).toMatchObject({ status: "paused", reason: "host" })
    expect(events.slice(2).map(short)).toEqual(["text", "call:a", "result:a:STOPPED", "paused"])
    expect(pendingToolCalls(events)).toEqual([])
  })

  it("压着 A 时 B 到达、放出 A 那次失败：B 从未落盘，A 与回执随 error 落，没有 pending（审查探针 P1）", async () => {
    const { result, events } = await runWith([callTool("a", "pay", { n: 1 }), callTool("b", "pay", { n: 2 })])
    expect(result.status).toBe("error")
    expect(events.slice(2).map(short)).toEqual(["call:a", "result:a:FAILED", "error", "ended:error"])
    expect(pendingToolCalls(events)).toEqual([])
    // partialOutput 偏大：B 已计数却被丢弃（只影响诊断字段，见 run-loop.ts attemptOutput 注释）
    if (result.status === "error") expect(result.error.payload.detail).toMatchObject({ partialOutput: 2 })
  })
})
