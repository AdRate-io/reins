/**
 * asTool（§10.1）：审批冒泡与预算合算用脚本化降级层验机制；行为正确性看 examples/team 的真模型录像。
 * 父子两个 agent 共用一套存储；"换进程"用新建 agent 实例（脚本从头）+ 同一存储来模拟。
 */
import { callTool, ScriptedLowering, type ScriptedTurn, say } from "@reinsjs/core/testing"
import { describe, expect, it } from "vitest"
import {
  type Agent,
  type ApprovalDecisionInput,
  asTool,
  type CoreEventOf,
  createAgent,
  defineTool,
  type Event,
  type EventLog,
  INTERRUPTED_NOT_EXECUTED_TEXT,
  isReplayable,
  MODEL_FAILED_NOT_EXECUTED_TEXT,
  memoryStore,
  OUTPUT_LIMIT_NOT_EXECUTED_TEXT,
  type RunResult,
  RunStop,
  rawEncoder,
  type Socket,
  STOPPED_IN_PROGRESS_TEXT,
  STOPPED_NOT_EXECUTED_TEXT,
  STOPPED_NOTE,
  type Stores,
  SUBAGENT_SUPERSEDED_TEXT,
  SUBAGENT_TASK_SOURCE,
  type SubagentOutcome,
  subagentOutcomesOf,
  type ToolContext,
} from "./index.js"

const MODEL = { provider: "scripted", id: "s" }
const turn = (...drafts: ScriptedTurn["drafts"][number][]): ScriptedTurn => ({ drafts })

const deploy = defineTool<{ env: string }>({
  name: "deploy",
  description: "上线",
  inputSchema: { type: "object", properties: { env: { type: "string" } } },
  needsApproval: true,
  execute: ({ env }) => `deployed ${env}`,
})
const lookup = defineTool<Record<string, never>>({
  name: "lookup",
  description: "查",
  inputSchema: { type: "object", properties: {} },
  execute: () => 42,
})

function expert(store: Stores, turns: ScriptedTurn[], tools = [deploy]): Agent {
  return createAgent({ model: { model: MODEL, lowering: new ScriptedLowering(turns) }, store, tools })
}
function lead(
  store: Stores,
  turns: ScriptedTurn[],
  child: Agent,
  extra: { sockets?: Socket[]; childSessionId?: () => string } = {},
): Agent {
  return createAgent({
    model: { model: MODEL, lowering: new ScriptedLowering(turns) },
    store,
    tools: [
      asTool(child, {
        name: "ask_expert",
        description: "问专家",
        role: "expert",
        ...(extra.childSessionId ? { childSessionId: extra.childSessionId } : {}),
      }),
    ],
    ...(extra.sockets ? { sockets: extra.sockets } : {}),
  })
}

async function drain(gen: AsyncGenerator<Event, RunResult>): Promise<{ events: Event[]; result: RunResult }> {
  const events: Event[] = []
  while (true) {
    const step = await gen.next()
    if (step.done) return { events, result: step.value }
    events.push(step.value)
  }
}
async function all(store: Stores, sessionId: string): Promise<Event[]> {
  const out: Event[] = []
  for await (const e of store.log.read(sessionId)) out.push(e)
  return out
}
const types = (events: readonly Event[]) => events.map((e) => e.type.replace("core.", ""))
const outcomeOf = (events: readonly Event[]): SubagentOutcome => {
  const found = subagentOutcomesOf(events, new Set(["ask_expert"]))
  expect(found).toHaveLength(1)
  return found[0] as SubagentOutcome
}

describe("asTool：审批冒泡", () => {
  it("子等审批 → 父整体 paused(kind=subagent)，父日志无 tool_result；换进程续跑：结论带子 sessionId 下传，子先续跑、父再拿结果", async () => {
    const store = memoryStore()
    const principal = { id: "boss" }
    const l1 = lead(
      store,
      [turn(callTool("p1", "ask_expert", { task: "deploy prod" })), turn(say("汇报"))],
      expert(store, [turn(callTool("c1", "deploy", { env: "prod" })), turn(say("deployed, all good"))]),
    )
    const first = await drain(l1.run({ input: "上线", principal }))
    expect(first.result.status).toBe("paused")
    if (first.result.status !== "paused") return
    const sid = first.result.sessionId
    const childId = `${sid}:p1`
    expect(first.result.reason).toBe("approval")
    expect(first.result.interruptions).toHaveLength(1)
    const sub = first.result.interruptions[0]
    expect(sub?.kind).toBe("subagent")
    if (sub?.kind !== "subagent") return
    expect(sub).toMatchObject({
      toolCallId: "p1",
      call: { name: "ask_expert", args: { task: "deploy prod" } },
      childSessionId: childId,
      reason: "approval",
      interruptions: [
        { kind: "approval", toolCallId: "c1", call: { name: "deploy", args: { env: "prod" } } },
      ],
    })
    expect(sub.state.sessionId).toBe(childId)
    expect(sub.state.pendingToolCallIds).toEqual(["c1"])
    // 父：调用留作 pending；子：等审批
    // subagentPause 之后循环补写 tool_started：父续跑时 asTool 凭它认出"在补跑同一个调用"
    expect(types(await all(store, sid))).toEqual([
      "tools_bound",
      "user_message",
      "tool_call",
      "tool_started",
      "budget_usage",
      "run_paused",
    ])
    expect(types(await all(store, childId))).toEqual([
      "tools_bound",
      "user_message",
      "tool_call",
      "approval_request",
      "budget_usage",
      "run_paused",
    ])
    // 子会话拿到的是父的 principal（身份下传）
    const childUser = (await all(store, childId))[1] as CoreEventOf<"core.user_message">
    expect(childUser.payload.content).toEqual([{ type: "text", text: "deploy prod" }])
    // 任务是父模型写的：如实记 actor model、trust model，provenance 指回父会话（2026-12-07）
    expect(childUser.actor).toBe("model")
    expect(childUser.trust).toBe("model")
    expect(childUser.provenance).toEqual({ source: SUBAGENT_TASK_SOURCE, ref: sid })
    expect(SUBAGENT_TASK_SOURCE).toBe("subagent.task")
    // 委派身份（2026-12-12，BUG-261212-2）：任务记下是父的哪一次调用派的，模型不可见
    expect(childUser.payload.meta).toEqual({ parentToolCallId: "p1" })

    // 换进程：新实例、同一存储、脚本从头（专家剩一轮：作答；编排者剩一轮：汇报）
    const l2 = lead(store, [turn(say("汇报"))], expert(store, [turn(say("deployed, all good"))]))
    const decision: ApprovalDecisionInput = {
      toolCallId: "c1",
      sessionId: childId,
      approved: true,
      by: "boss",
    }
    const second = await drain(
      l2.run({ sessionId: sid, resume: first.result.state, decisions: [decision], principal }),
    )
    expect(second.result.status).toBe("done")
    // 子：结论入账 → 补齐 deploy → 作答
    expect(types(await all(store, childId)).slice(6)).toEqual([
      "tools_bound",
      "approval_decision",
      "tool_started",
      "tool_result",
      "model_text",
      "budget_usage",
      "run_ended",
    ])
    const childDecision = (await all(store, childId))[7] as CoreEventOf<"core.approval_decision">
    expect(childDecision.payload).toEqual({ toolCallId: "c1", approved: true, by: "boss" })
    // 父：tools_bound → run_resumed → 补齐 p1（拿到子的最终结果）→ 汇报；父日志里没有子的 approval_decision
    const parent = await all(store, sid)
    expect(types(parent).slice(6)).toEqual([
      "tools_bound",
      "run_resumed",
      "tool_result",
      "model_text",
      "budget_usage",
      "run_ended",
    ])
    expect(parent.some((e) => e.type === "core.approval_decision")).toBe(false)
    const outcome = outcomeOf(parent)
    expect(outcome).toMatchObject({
      role: "expert",
      childSessionId: childId,
      status: "done",
      answer: "deployed, all good",
    })
    // 用量从子会话时间线算：两次请求（10/5 各一次）、一次工具调用，含续跑之前的那次
    expect(outcome.usage).toEqual({
      requests: 2,
      input: 20,
      output: 10,
      cacheRead: 0,
      cacheWrite: 0,
      toolCalls: 1,
    })
  })

  it("拒绝：子的调用记为审批被拒绝，专家照常作答，父拿到 done 的结果", async () => {
    const store = memoryStore()
    const l1 = lead(
      store,
      [turn(callTool("p1", "ask_expert", { task: "deploy prod" })), turn(say("汇报"))],
      expert(store, [turn(callTool("c1", "deploy", { env: "prod" }))]),
    )
    const first = await drain(l1.run({ input: "上线" }))
    if (first.result.status !== "paused") throw new Error("unreachable")
    const sid = first.result.sessionId
    const l2 = lead(store, [turn(say("汇报"))], expert(store, [turn(say("cannot deploy: denied"))]))
    const second = await drain(
      l2.run({
        sessionId: sid,
        resume: first.result.state,
        decisions: [
          { toolCallId: "c1", sessionId: `${sid}:p1`, approved: false, by: "boss", reason: "太晚了" },
        ],
      }),
    )
    expect(second.result.status).toBe("done")
    const childResult = (await all(store, `${sid}:p1`)).find(
      (e) => e.type === "core.tool_result",
    ) as CoreEventOf<"core.tool_result">
    expect(childResult.payload.isError).toBe(true)
    expect((childResult.payload.content[0] as { text: string }).text).toContain("太晚了")
    expect(outcomeOf(await all(store, sid))).toMatchObject({
      status: "done",
      answer: "cannot deploy: denied",
    })
  })
})

describe("asTool：预算合算与多轮", () => {
  it("子的每次模型请求经 ctx.spend 计入父 run 的 tokensSpent；父自己的 budget_usage 不掺子用量", async () => {
    const store = memoryStore()
    const spy: number[] = []
    const probe: Socket = {
      name: "probe",
      onTurnEnd: (ctx) => {
        spy.push(ctx.budget.tokensSpent)
        return undefined
      },
    }
    const l = lead(
      store,
      [turn(callTool("p1", "ask_expert", { task: "查" })), turn(say("汇报"))],
      expert(store, [turn(callTool("c1", "lookup", {})), turn(say("42"))], [lookup]),
      { sockets: [probe] },
    )
    const r = await drain(l.run({ input: "去" }))
    expect(r.result.status).toBe("done")
    // 脚本化降级层每次请求 10/5：父第一轮 15 + 子两轮 30 = 45；父第二轮再 +15
    expect(spy).toEqual([45, 60])
    const parentUsages = r.events.filter(
      (e) => e.type === "core.budget_usage",
    ) as CoreEventOf<"core.budget_usage">[]
    expect(parentUsages.map((u) => u.payload.tokens)).toEqual([
      { input: 10, output: 5 },
      { input: 10, output: 5 },
    ])
  })

  it("自定义 childSessionId 指向同一会话：第二次调用是同一个专家的新一轮，不是续跑", async () => {
    const store = memoryStore()
    const l = lead(
      store,
      [
        turn(callTool("p1", "ask_expert", { task: "第一问" })),
        turn(callTool("p2", "ask_expert", { task: "第二问" })),
        turn(say("汇报")),
      ],
      expert(store, [turn(say("答一")), turn(say("答二"))], [lookup]),
      { childSessionId: () => "expert-1" },
    )
    const r = await drain(l.run({ input: "去" }))
    expect(r.result.status).toBe("done")
    const child = await all(store, "expert-1")
    expect(types(child).filter((t) => t === "user_message")).toHaveLength(2)
    // 两单各记各的委派身份：同一专家接下一张不同的单，找不到本调用的委派即新一轮
    expect(
      child
        .filter((e): e is CoreEventOf<"core.user_message"> => e.type === "core.user_message")
        .map((e) => e.payload.meta),
    ).toEqual([{ parentToolCallId: "p1" }, { parentToolCallId: "p2" }])
    const outcomes = subagentOutcomesOf(r.events, new Set(["ask_expert"]))
    expect(outcomes.map((o) => [o.childSessionId, o.answer])).toEqual([
      ["expert-1", "答一"],
      ["expert-1", "答二"],
    ])
  })
})

describe("asTool：停止（2026-11-05 停止语义）", () => {
  const stopped = () => {
    const ac = new AbortController()
    ac.abort(new RunStop())
    return ac.signal
  }
  const textOf = (events: readonly Event[], toolCallId: string): string | undefined => {
    const r = events.find(
      (e) => e.type === "core.tool_result" && (e.payload as { toolCallId: string }).toolCallId === toolCallId,
    ) as CoreEventOf<"core.tool_result"> | undefined
    const first = r?.payload.content[0]
    return first?.type === "text" ? first.text : undefined
  }

  it("linked：父被停止，子拿到同一个停止原因、收尾自己的 pending；父这条调用落'做了一半'", async () => {
    const store = memoryStore()
    const ac = new AbortController()
    const executed: string[] = []
    const write = (name: string, onRun?: () => void) =>
      defineTool<Record<string, never>>({
        name,
        description: "",
        inputSchema: { type: "object" },
        execute: () => {
          executed.push(name)
          onRun?.()
          return `${name} ok`
        },
      })
    const child = expert(
      store,
      [turn(callTool("c1", "w1", {}), callTool("c2", "w2", {}))],
      [write("w1", () => ac.abort(new RunStop())), write("w2")],
    )
    const l = lead(store, [turn(callTool("p1", "ask_expert", { task: "改两处" }))], child)
    const r = await drain(l.run({ input: "去", signal: ac.signal }))
    expect(r.result).toMatchObject({
      status: "paused",
      reason: "host",
      interruptions: [{ note: STOPPED_NOTE }],
    })
    if (r.result.status !== "paused") return
    expect(r.result.state.pendingToolCallIds).toEqual([])
    expect(executed).toEqual(["w1"])
    const childEvents = await all(store, `${r.result.sessionId}:p1`)
    expect(textOf(childEvents, "c1")).toBe("w1 ok")
    expect(textOf(childEvents, "c2")).toBe(STOPPED_NOT_EXECUTED_TEXT)
    // 不缀开始时间：子代理的 started 是暂停后补写的，at 是暂停时刻，说成开始时间会误导模型
    expect(textOf(await all(store, r.result.sessionId), "p1")).toBe(STOPPED_IN_PROGRESS_TEXT)
  })

  it("子在等审批时父被空闲停止（子收不到 signal）：下一轮新任务照常开跑，子的遗留调用先按'之前的 run 中断了'收尾（不说用户停止）", async () => {
    const store = memoryStore()
    const child = expert(store, [turn(callTool("c1", "deploy", { env: "prod" })), turn(say("答二"))])
    const l = lead(
      store,
      [
        turn(callTool("p1", "ask_expert", { task: "上线" })),
        turn(callTool("p2", "ask_expert", { task: "先别上线，看看状态" })),
        turn(say("汇报")),
      ],
      child,
      { childSessionId: () => "expert-1" },
    )
    const first = await drain(l.run({ input: "上线" }))
    expect(first.result).toMatchObject({ status: "paused", reason: "approval" })
    const sid = first.result.sessionId
    // 空闲 STOP：父起一个预中止的收尾 run，子会话没被碰
    await drain(l.run({ sessionId: sid, signal: stopped() }))
    expect(textOf(await all(store, sid), "p1")).toBe(STOPPED_IN_PROGRESS_TEXT)
    expect(textOf(await all(store, "expert-1"), "c1")).toBeUndefined()

    const third = await drain(l.run({ sessionId: sid, input: "改主意了" }))
    expect(third.result.status).toBe("done")
    const childEvents = await all(store, "expert-1")
    expect(textOf(childEvents, "c1")).toBe(INTERRUPTED_NOT_EXECUTED_TEXT)
    expect(types(childEvents).filter((t) => t === "user_message")).toHaveLength(2)
    // 同一专家新一轮（带遗留调用收尾）写的任务同样记在模型名下；收尾 run 不写任务
    const tasks = childEvents.filter(
      (e): e is CoreEventOf<"core.user_message"> => e.type === "core.user_message",
    )
    expect(tasks.map((e) => [e.actor, e.trust, e.provenance])).toEqual([
      ["model", "model", { source: "subagent.task", ref: sid }],
      ["model", "model", { source: "subagent.task", ref: sid }],
    ])
    expect(types(childEvents)).not.toContain("approval_decision")
    const outcomes = subagentOutcomesOf(third.events, new Set(["ask_expert"]))
    expect(outcomes.map((o) => o.answer)).toEqual(["答二"])
  })

  it("停止后同一位专家的下一轮新任务不被吞（旧判据见子日志末条 run_paused 就当续跑）", async () => {
    const store = memoryStore()
    const ac = new AbortController()
    const slow = defineTool<Record<string, never>>({
      name: "slow",
      description: "",
      inputSchema: { type: "object" },
      risk: "low",
      execute: () => {
        ac.abort(new RunStop())
        return "partial"
      },
    })
    const child = expert(store, [turn(callTool("c1", "slow", {})), turn(say("答二"))], [slow])
    const l = lead(
      store,
      [
        turn(callTool("p1", "ask_expert", { task: "第一问" })),
        turn(callTool("p2", "ask_expert", { task: "第二问" })),
        turn(say("汇报")),
      ],
      child,
      { childSessionId: () => "expert-1" },
    )
    const first = await drain(l.run({ input: "去", signal: ac.signal }))
    expect(first.result.status).toBe("paused")
    expect(types(await all(store, "expert-1")).at(-1)).toBe("run_paused")

    const second = await drain(l.run({ sessionId: first.result.sessionId, input: "继续，问第二个" }))
    expect(second.result.status).toBe("done")
    const childEvents = await all(store, "expert-1")
    expect(types(childEvents).filter((t) => t === "user_message")).toHaveLength(2)
    expect(subagentOutcomesOf(second.events, new Set(["ask_expert"])).map((o) => o.answer)).toEqual(["答二"])
  })

  it("asTool 显式 replayable：宿主把 risk 提到 high，子代理审批冒泡的续跑也不会被判成'结果未知'", () => {
    const store = memoryStore()
    const t = asTool(expert(store, []), { name: "ask", description: "", risk: "high" })
    expect(t.replayable).toBe(true)
    expect(isReplayable(t)).toBe(true)
  })
})

/**
 * 委派身份（2026-12-12，BUG-261212-2）：子任务记下父的调用 id，父续跑时按子会话里这单的段终点恢复结局 / 续跑 / 判被取代，
 * 不再只靠父日志的 tool_started（它只在子暂停后补写）。父"写结果失败"用包一层的 EventLog 模拟，"进程死亡"用丢弃生成器模拟
 */
describe("asTool：委派身份与恢复", () => {
  type Refused = { text: string; isError: boolean }
  /** 父会话写 p1 的 tool_result 时抛一次（模拟写库失败），并记下那次要写的结果：首次执行算出的结局 */
  function failingParentResult(store: Stores): { store: Stores; refused: Refused[] } {
    const refused: Refused[] = []
    let armed = true
    const log: EventLog = {
      append: async (events) => {
        const hit = events.find(
          (e) => e.type === "core.tool_result" && (e.payload as { toolCallId: string }).toolCallId === "p1",
        ) as CoreEventOf<"core.tool_result"> | undefined
        if (armed && hit) {
          armed = false
          const first = hit.payload.content[0]
          refused.push({ text: first?.type === "text" ? first.text : "", isError: hit.payload.isError })
          throw new Error("disk full")
        }
        return store.log.append(events)
      },
      read: (sessionId, opts) => store.log.read(sessionId, opts),
      tail: (sessionId, n) => store.log.tail(sessionId, n),
      fork: (from, atSeq, to) => store.log.fork(from, atSeq, to),
    }
    return { store: { ...store, log }, refused }
  }
  const resultOf = (events: readonly Event[], toolCallId: string): Refused => {
    const r = events.find(
      (e) => e.type === "core.tool_result" && (e.payload as { toolCallId: string }).toolCallId === toolCallId,
    ) as CoreEventOf<"core.tool_result"> | undefined
    if (!r) throw new Error(`no tool_result for ${toolCallId}`)
    const first = r.payload.content[0]
    return { text: first?.type === "text" ? first.text : "", isError: r.payload.isError }
  }
  const tasks = (events: readonly Event[]) =>
    events.filter((e): e is CoreEventOf<"core.user_message"> => e.type === "core.user_message")
  /** 未声明 risk 的写工具：缺省不可重放，执行前落 tool_started */
  const counter = () => {
    const calls = { n: 0 }
    const tool = defineTool<Record<string, never>>({
      name: "write",
      description: "",
      inputSchema: { type: "object" },
      execute: () => {
        calls.n++
        return "written"
      },
    })
    return { calls, tool }
  }

  const handOff: Socket = {
    name: "hand-off",
    // 只在没有工具调用的那轮交接：第一轮先把写工具跑完
    onTurnEnd: (ctx) =>
      ctx.batch.calls.length === 0
        ? { handoff: { toSessionId: "expert-next", summary: "moved", reason: "scope", by: "host" } }
        : undefined,
  }
  const endings: {
    name: string
    /** 写工具那轮之后的剧本 */
    rest: ScriptedTurn[]
    sockets: Socket[]
    maxAttempts: number
    expected: Partial<SubagentOutcome>
    requests: number
    isError: boolean
  }[] = [
    {
      name: "done",
      rest: [turn(say("done: written"))],
      sockets: [],
      maxAttempts: 1,
      expected: { status: "done", answer: "done: written" },
      requests: 2,
      isError: false,
    },
    {
      name: "handoff",
      rest: [turn(say("handing over"))],
      sockets: [handOff],
      maxAttempts: 1,
      expected: {
        status: "handoff",
        answer: "handing over",
        detail: "expert handed off to session expert-next; its work continues there",
      },
      requests: 2,
      isError: false,
    },
    {
      name: "error",
      rest: [{ drafts: [], throws: new Error("model exploded") }],
      sockets: [],
      maxAttempts: 1,
      expected: { status: "error", detail: "expert failed: model exploded" },
      requests: 1,
      isError: true,
    },
    {
      // 段里先有一条重试前记下的非终结 core.error（503 瞬断），detail 取终结那条（run_ended 之前最近的）
      name: "error after a retried failure",
      rest: [
        { drafts: [], throws: new Error("503 overloaded") },
        { drafts: [], throws: new Error("400 bad request") },
      ],
      sockets: [],
      maxAttempts: 2,
      expected: { status: "error", detail: "expert failed: 400 bad request" },
      requests: 1,
      isError: true,
    },
  ]
  for (const ending of endings) {
    it(`子以 ${ending.name} 收尾、父写结果失败 → 父续跑：不再派单、写工具只执行一次、结局与首次逐字相同`, async () => {
      const store = memoryStore()
      const { store: flaky, refused } = failingParentResult(store)
      const write = counter()
      const child1 = createAgent({
        model: {
          model: MODEL,
          lowering: new ScriptedLowering([turn(callTool("c1", "write", {})), ...ending.rest]),
        },
        store,
        tools: [write.tool],
        sockets: ending.sockets,
        retry: { maxAttempts: ending.maxAttempts, baseDelayMs: 0 },
      })
      const l1 = lead(flaky, [turn(callTool("p1", "ask_expert", { task: "改一处" }))], child1)
      await expect(drain(l1.run({ sessionId: "lead", input: "去" }))).rejects.toThrow("disk full")
      expect(refused).toHaveLength(1)
      const childBefore = await all(store, "lead:p1")
      expect(types(childBefore).at(-1)).toBe("run_ended")
      expect(types(childBefore).filter((t) => t === "error")).toHaveLength(
        ending.maxAttempts - 1 + (ending.isError ? 1 : 0),
      )

      // 换进程：专家的脚本是空的——被问一次模型就会出错。onTurnEnd 两次：补跑 p1 那批之后、父自己问一次模型（10 + 5）之后；
      // "已收尾直接返回"那一支不跑子 run、不经 ctx.spend 给父记账，所以补跑批之后仍是 0
      const spent: number[] = []
      const probe: Socket = {
        name: "probe",
        onTurnEnd: (ctx) => {
          spent.push(ctx.budget.tokensSpent)
          return undefined
        },
      }
      const l2 = lead(store, [turn(say("汇报"))], expert(store, [], [write.tool]), { sockets: [probe] })
      const r = await drain(l2.run({ sessionId: "lead" }))
      expect(r.result.status).toBe("done")
      expect(spent).toEqual([0, 15])
      expect(write.calls.n).toBe(1)
      // 子会话一条没多：没有第二条任务、没有收尾 run
      expect(await all(store, "lead:p1")).toEqual(childBefore)
      expect(tasks(childBefore)).toHaveLength(1)
      const recovered = resultOf(await all(store, "lead"), "p1")
      expect(recovered).toEqual(refused[0])
      expect(recovered.isError).toBe(ending.isError)
      const outcome = JSON.parse(recovered.text) as SubagentOutcome
      expect(outcome).toMatchObject({ role: "expert", childSessionId: "lead:p1", ...ending.expected })
      expect(outcome.usage).toMatchObject({ requests: ending.requests, toolCalls: 1 })
    })
  }

  it("父进程在子干活时死掉 → 父续跑：不追加任务、不落'之前的 run 中断了'，子从原处续跑", async () => {
    const store = memoryStore()
    const write = counter()
    const probe = (execute: () => unknown) =>
      defineTool<Record<string, never>>({
        name: "probe",
        description: "",
        inputSchema: { type: "object" },
        risk: "low",
        execute,
      })
    let reached!: () => void
    const hung = new Promise<void>((resolve) => {
      reached = resolve
    })
    const child1 = expert(
      store,
      [turn(callTool("c1", "write", {})), turn(callTool("c2", "probe", {}))],
      [
        write.tool,
        probe(() => {
          reached()
          return new Promise(() => {}) // 进程在这里"死掉"：永不返回
        }),
      ],
    )
    const l1 = lead(store, [turn(callTool("p1", "ask_expert", { task: "改一处再查" }))], child1)
    void drain(l1.run({ sessionId: "lead", input: "去" })) // 生成器被丢弃，不再推进
    await hung
    expect(types(await all(store, "lead"))).not.toContain("tool_started")

    const child2 = expert(store, [turn(say("all done"))], [write.tool, probe(() => "probed")])
    const l2 = lead(store, [turn(say("汇报"))], child2)
    const r = await drain(l2.run({ sessionId: "lead" }))
    expect(r.result.status).toBe("done")
    const child = await all(store, "lead:p1")
    expect(tasks(child)).toHaveLength(1)
    const texts = child
      .filter((e): e is CoreEventOf<"core.tool_result"> => e.type === "core.tool_result")
      .map((e) => (e.payload.content[0] as { text: string }).text)
    expect(texts).toEqual(["written", "probed"])
    expect(texts).not.toContain(INTERRUPTED_NOT_EXECUTED_TEXT)
    expect(write.calls.n).toBe(1)
    expect(outcomeOf(await all(store, "lead"))).toMatchObject({ status: "done", answer: "all done" })
  })

  it("委派结束后宿主又在子会话里跑了一段 → 恢复的结局不含那段（answer 与 usage 都不含）", async () => {
    const store = memoryStore()
    const { store: flaky, refused } = failingParentResult(store)
    const l1 = lead(
      flaky,
      [turn(callTool("p1", "ask_expert", { task: "问一" }))],
      expert(store, [turn(say("answer one"))]),
    )
    await expect(drain(l1.run({ sessionId: "lead", input: "去" }))).rejects.toThrow("disk full")
    // 宿主直接在子会话里续一段
    const host = await drain(
      expert(store, [turn(say("host extra"))]).run({ sessionId: "lead:p1", input: "one more thing" }),
    )
    expect(host.result.status).toBe("done")

    const l2 = lead(store, [turn(say("汇报"))], expert(store, []))
    expect((await drain(l2.run({ sessionId: "lead" }))).result.status).toBe("done")
    const recovered = resultOf(await all(store, "lead"), "p1")
    expect(recovered).toEqual(refused[0])
    const outcome = JSON.parse(recovered.text) as SubagentOutcome
    expect(outcome.answer).toBe("answer one")
    expect(outcome.usage).toEqual({
      requests: 1,
      input: 10,
      output: 5,
      cacheRead: 0,
      cacheWrite: 0,
      toolCalls: 0,
    })
  })

  it("子暂停等审批、续跑后做完但父写结果失败 → 再续跑：结局与首次返回逐字相同，answer 含暂停前最后一次调用之后的文本", async () => {
    const store = memoryStore()
    const l1 = lead(
      store,
      [turn(callTool("p1", "ask_expert", { task: "deploy prod" }))],
      // 第一轮先调工具再说话：调用之后的 "waiting" 落在暂停之前，2026-12-12 起算进 answer（以前只算续跑那次 run 的输出）
      expert(store, [turn(callTool("c1", "deploy", { env: "prod" }), say("waiting"))]),
    )
    const first = await drain(l1.run({ sessionId: "lead", input: "上线" }))
    if (first.result.status !== "paused") throw new Error("期望 paused")

    const { store: flaky, refused } = failingParentResult(store)
    const l2 = lead(flaky, [turn(say("汇报"))], expert(store, [turn(say("deployed"))]))
    await expect(
      drain(
        l2.run({
          sessionId: "lead",
          resume: first.result.state,
          decisions: [{ toolCallId: "c1", sessionId: "lead:p1", approved: true, by: "boss" }],
        }),
      ),
    ).rejects.toThrow("disk full")
    const childBefore = await all(store, "lead:p1")

    const l3 = lead(store, [turn(say("汇报"))], expert(store, []))
    expect((await drain(l3.run({ sessionId: "lead" }))).result.status).toBe("done")
    expect(await all(store, "lead:p1")).toEqual(childBefore)
    const recovered = resultOf(await all(store, "lead"), "p1")
    expect(recovered).toEqual(refused[0])
    // 首次返回（refused）与恢复返回逐字相同，二者的 answer 都是 "waiting\ndeployed"
    expect(JSON.parse(refused[0]?.text ?? "")).toMatchObject({ answer: "waiting\ndeployed" })
    expect(JSON.parse(recovered.text)).toMatchObject({
      status: "done",
      answer: "waiting\ndeployed",
      usage: { requests: 2, toolCalls: 1 },
    })
  })

  it("子模型输出'正文 + 最后一个调用'后以 error 收尾、父写结果失败 → 父续跑：结局与首次逐字相同（status error、detail 为该错误）", async () => {
    const store = memoryStore()
    const { store: flaky, refused } = failingParentResult(store)
    const write = counter()
    const child1 = createAgent({
      model: {
        model: MODEL,
        lowering: new ScriptedLowering([
          {
            drafts: [say("partial"), callTool("c1", "write", {})],
            outcome: { stopReason: "error", errorMessage: "stream ended early" },
          },
        ]),
      },
      store,
      tools: [write.tool],
    })
    const l1 = lead(flaky, [turn(callTool("p1", "ask_expert", { task: "改一处" }))], child1)
    await expect(drain(l1.run({ sessionId: "lead", input: "去" }))).rejects.toThrow("disk full")
    const childBefore = await all(store, "lead:p1")
    expect(types(childBefore).slice(2)).toEqual([
      "model_text",
      "tool_call",
      "tool_result",
      "error",
      "run_ended",
    ])
    expect(resultOf(childBefore, "c1")).toEqual({ text: MODEL_FAILED_NOT_EXECUTED_TEXT, isError: true })
    expect(write.calls.n).toBe(0)
    const first = JSON.parse(refused[0]?.text ?? "") as SubagentOutcome
    expect(first).toMatchObject({ status: "error", detail: "expert failed: stream ended early" })
    expect(refused[0]?.isError).toBe(true)

    // 换进程：专家脚本为空，被问模型就会出错——走"已收尾直接返回"
    const l2 = lead(store, [turn(say("汇报"))], expert(store, [], [write.tool]))
    expect((await drain(l2.run({ sessionId: "lead" }))).result.status).toBe("done")
    expect(await all(store, "lead:p1")).toEqual(childBefore)
    expect(resultOf(await all(store, "lead"), "p1")).toEqual(refused[0])
  })

  it("子模型输出被截断（length）：最后一个调用落'没执行'回执、下一轮作答；父写结果失败后续跑，结局逐字相同", async () => {
    const store = memoryStore()
    const { store: flaky, refused } = failingParentResult(store)
    const write = counter()
    const child1 = createAgent({
      model: {
        model: MODEL,
        lowering: new ScriptedLowering([
          { drafts: [say("let me write"), callTool("c1", "write", {})], outcome: { stopReason: "length" } },
          turn(say("shorter answer")),
        ]),
      },
      store,
      tools: [write.tool],
    })
    const l1 = lead(flaky, [turn(callTool("p1", "ask_expert", { task: "改一处" }))], child1)
    await expect(drain(l1.run({ sessionId: "lead", input: "去" }))).rejects.toThrow("disk full")
    const childBefore = await all(store, "lead:p1")
    expect(resultOf(childBefore, "c1")).toEqual({ text: OUTPUT_LIMIT_NOT_EXECUTED_TEXT, isError: true })
    expect(write.calls.n).toBe(0)
    const first = JSON.parse(refused[0]?.text ?? "") as SubagentOutcome
    expect(first).toMatchObject({
      status: "done",
      answer: "shorter answer",
      usage: { requests: 2, toolCalls: 1 },
    })
    expect(refused[0]?.isError).toBe(false)

    const l2 = lead(store, [turn(say("汇报"))], expert(store, [], [write.tool]))
    expect((await drain(l2.run({ sessionId: "lead" }))).result.status).toBe("done")
    expect(await all(store, "lead:p1")).toEqual(childBefore)
    expect(resultOf(await all(store, "lead"), "p1")).toEqual(refused[0])
  })

  it("子等审批时宿主直接在子会话里批准并跑完 → 父续跑走'已收尾直接返回'：拿到宿主跑出的答案，不再跑子", async () => {
    const store = memoryStore()
    const l1 = lead(
      store,
      [turn(callTool("p1", "ask_expert", { task: "deploy prod" }))],
      expert(store, [turn(callTool("c1", "deploy", { env: "prod" }))]),
    )
    const first = await drain(l1.run({ sessionId: "lead", input: "上线" }))
    expect(first.result).toMatchObject({ status: "paused", reason: "approval" })
    if (first.result.status !== "paused") return

    // 宿主绕过父，直接在子会话里交结论并跑完
    const host = await drain(
      expert(store, [turn(say("deployed by host"))]).run({
        sessionId: "lead:p1",
        decisions: [{ toolCallId: "c1", approved: true, by: "boss" }],
      }),
    )
    expect(host.result.status).toBe("done")
    const childBefore = await all(store, "lead:p1")

    // 父续跑：专家脚本为空，被问模型就会出错；子会话不该多任何一条
    const l2 = lead(store, [turn(say("汇报"))], expert(store, []))
    const second = await drain(l2.run({ sessionId: "lead", resume: first.result.state }))
    expect(second.result.status).toBe("done")
    expect(await all(store, "lead:p1")).toEqual(childBefore)
    expect(tasks(childBefore)).toHaveLength(1)
    expect(outcomeOf(await all(store, "lead"))).toMatchObject({
      status: "done",
      answer: "deployed by host",
      usage: { requests: 2, toolCalls: 1 },
    })
  })

  /**
   * 同一父会话两次调用拿到相同的 toolCallId（TanStack 路径不改写撞号的 id，拿不到 id 时还会退成 ""）。
   * 直接调 execute 模拟该路径：只认 id 的话第二单会拿到第一单的旧结局、任务根本没派出去
   */
  const executeTwice = async (toolCallId: string) => {
    const store = memoryStore()
    const tool = asTool(expert(store, [turn(say("answer ONE")), turn(say("answer TWO"))]), {
      name: "ask",
      description: "",
      role: "expert",
      childSessionId: () => "expert-1",
    })
    const ctx = { sessionId: "lead", toolCallId, log: store.log } as unknown as ToolContext
    const answerOf = (r: unknown) =>
      (JSON.parse((r as { content: { text: string }[] }).content[0]?.text ?? "") as SubagentOutcome).answer
    const r1 = await tool.execute?.({ task: "question one" } as never, ctx)
    const r2 = await tool.execute?.({ task: "question two" } as never, ctx)
    return { answers: [answerOf(r1), answerOf(r2)], tasks: tasks(await all(store, "expert-1")) }
  }

  it("父调用 id 重复、任务不同 → 不认作同一单：两条任务，第二次拿到第二单的答案", async () => {
    const { answers, tasks: sent } = await executeTwice("dup")
    expect(answers).toEqual(["answer ONE", "answer TWO"])
    expect(sent.map((e) => [(e.payload.content[0] as { text: string }).text, e.payload.meta])).toEqual([
      ["question one", { parentToolCallId: "dup" }],
      ["question two", { parentToolCallId: "dup" }],
    ])
  })

  it("父调用 id 为空 → 没有委派身份：任务不带 meta，每次都是新一轮", async () => {
    const { answers, tasks: sent } = await executeTwice("")
    expect(answers).toEqual(["answer ONE", "answer TWO"])
    expect(sent).toHaveLength(2)
    for (const e of sent) expect(e.payload).not.toHaveProperty("meta")
  })

  it("同批两次委派到固定子会话、A 等审批时 B 跑完 → A 续跑回'被取代'，不拿 B 的结局、不续跑子会话", async () => {
    const store = memoryStore()
    const l1 = lead(
      store,
      [
        turn(
          callTool("p1", "ask_expert", { task: "上线" }),
          callTool("p2", "ask_expert", { task: "先看状态" }),
        ),
      ],
      expert(store, [turn(callTool("c1", "deploy", { env: "prod" })), turn(say("status ok"))]),
      { childSessionId: () => "expert-1" },
    )
    const first = await drain(l1.run({ sessionId: "lead", input: "去" }))
    expect(first.result).toMatchObject({ status: "paused", reason: "approval" })
    if (first.result.status !== "paused") return
    // B 先收尾了 A 的遗留（c1 落"之前的 run 中断了"），再带自己的任务跑完
    expect(outcomeOf(first.events).answer).toBe("status ok")
    const childBefore = await all(store, "expert-1")
    expect(tasks(childBefore).map((e) => e.payload.meta)).toEqual([
      { parentToolCallId: "p1" },
      { parentToolCallId: "p2" },
    ])

    const l2 = lead(store, [turn(say("汇报"))], expert(store, []), { childSessionId: () => "expert-1" })
    const second = await drain(
      l2.run({
        sessionId: "lead",
        resume: first.result.state,
        decisions: [{ toolCallId: "c1", sessionId: "expert-1", approved: true, by: "boss" }],
      }),
    )
    expect(second.result.status).toBe("done")
    expect(resultOf(await all(store, "lead"), "p1")).toEqual({
      text: SUBAGENT_SUPERSEDED_TEXT,
      isError: true,
    })
    // 子会话没被碰：结论没入账，c1 停在"之前的 run 中断了"
    expect(await all(store, "expert-1")).toEqual(childBefore)
    expect(resultOf(childBefore, "c1").text).toBe(INTERRUPTED_NOT_EXECUTED_TEXT)
  })

  it("旧子会话（任务不带 meta）仍按父日志的 tool_started 判续跑，结局照旧", async () => {
    const store = memoryStore()
    const l1 = lead(
      store,
      [turn(callTool("p1", "ask_expert", { task: "deploy prod" }))],
      expert(store, [turn(callTool("c1", "deploy", { env: "prod" }))]),
    )
    const first = await drain(l1.run({ sessionId: "lead", input: "上线" }))
    if (first.result.status !== "paused") throw new Error("期望 paused")
    // 照搬到一套新存储，抹掉任务的 meta：等同 2026-12-12 之前写下的子会话
    const legacy = memoryStore()
    for (const sid of ["lead", "lead:p1"]) {
      await legacy.log.append(
        (await all(store, sid)).map((e) =>
          e.type === "core.user_message"
            ? { ...e, payload: { content: (e as CoreEventOf<"core.user_message">).payload.content } }
            : e,
        ),
      )
    }
    expect(tasks(await all(legacy, "lead:p1"))[0]?.payload).not.toHaveProperty("meta")

    const l2 = lead(legacy, [turn(say("汇报"))], expert(legacy, [turn(say("deployed, all good"))]))
    const second = await drain(
      l2.run({
        sessionId: "lead",
        resume: first.result.state,
        decisions: [{ toolCallId: "c1", sessionId: "lead:p1", approved: true, by: "boss" }],
      }),
    )
    expect(second.result.status).toBe("done")
    expect(tasks(await all(legacy, "lead:p1"))).toHaveLength(1)
    expect(outcomeOf(await all(legacy, "lead"))).toMatchObject({
      status: "done",
      answer: "deployed, all good",
      usage: { requests: 2, toolCalls: 1 },
    })
  })
})

/**
 * 经 HTTP（`agent.handler`）续跑子代理审批：server 的预校验必须与 runLoop 同一口径——带子 sessionId 的结论不对照父会话的 pending。
 * 修复前这里是 409 unknown_tool_call（2026-09-10 双份审查报告都抓到了这条，见踩坑记录）。
 */
describe("asTool × agent.handler（HTTP 续跑）", () => {
  const post = (body: unknown) =>
    new Request("http://t/agent", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    })
  /** 原始事件编码下的 SSE：取 `event: result` 帧的 data */
  const resultFrame = (text: string): RunResult | undefined => {
    for (const block of text.split("\n\n")) {
      if (!block.includes("event: result")) continue
      const line = block.split("\n").find((l) => l.startsWith("data: "))
      if (line) return JSON.parse(line.slice(6)) as RunResult
    }
    return undefined
  }

  it("父 paused(kind=subagent) 后，POST { resume, decisions:[{ sessionId: childSessionId }] } 是 200 且跑到 done，不是 409", async () => {
    const store = memoryStore()
    const child = expert(store, [
      turn(callTool("c1", "deploy", { env: "prod" })),
      turn(say("deployed, all good")),
    ])
    const parent = createAgent({
      model: {
        model: MODEL,
        lowering: new ScriptedLowering([
          turn(callTool("p1", "ask_expert", { task: "deploy prod" })),
          turn(say("汇报")),
        ]),
      },
      store,
      tools: [asTool(child, { name: "ask_expert", description: "问专家", role: "expert" })],
      handler: { heartbeatMs: 0, encode: () => rawEncoder, newSessionId: () => "lead" },
    })

    const first = resultFrame(await (await parent.handler(post({ input: "上线" }))).text())
    expect(first?.status).toBe("paused")
    if (first?.status !== "paused") return
    const sub = first.interruptions[0]
    expect(sub?.kind).toBe("subagent")
    if (sub?.kind !== "subagent") return
    expect(sub.childSessionId).toBe("lead:p1")

    // 按 README / ui-agui 文档的写法回传：结论带 childSessionId
    const res = await parent.handler(
      post({
        sessionId: "lead",
        lastSeq: first.lastSeq,
        resume: first.state,
        decisions: [{ toolCallId: "c1", sessionId: sub.childSessionId, approved: true, by: "boss" }],
      }),
    )
    expect(res.status).toBe(200)
    const second = resultFrame(await res.text())
    expect(second?.status).toBe("done")
    // 子会话入账了结论并补齐了 deploy；父会话没有子的 approval_decision
    expect(types(await all(store, "lead:p1"))).toContain("approval_decision")
    expect(types(await all(store, "lead:p1"))).toContain("tool_result")
    expect((await all(store, "lead")).some((e) => e.type === "core.approval_decision")).toBe(false)
    expect(outcomeOf(await all(store, "lead"))).toMatchObject({
      status: "done",
      answer: "deployed, all good",
    })
  })

  it("本会话的结论仍对照 pending：toolCallId 不在等待中 → 409 unknown_tool_call（分流没有放松本会话的校验）", async () => {
    const store = memoryStore()
    const child = expert(store, [turn(callTool("c1", "deploy", { env: "prod" }))])
    const parent = createAgent({
      model: {
        model: MODEL,
        lowering: new ScriptedLowering([turn(callTool("p1", "ask_expert", { task: "deploy prod" }))]),
      },
      store,
      tools: [asTool(child, { name: "ask_expert", description: "问专家", role: "expert" })],
      handler: { heartbeatMs: 0, encode: () => rawEncoder, newSessionId: () => "lead" },
    })
    const first = resultFrame(await (await parent.handler(post({ input: "上线" }))).text())
    if (first?.status !== "paused") throw new Error("期望 paused")
    // 没带 sessionId：当成父会话的结论，c1 不是父的 pending
    const res = await parent.handler(
      post({
        sessionId: "lead",
        resume: first.state,
        decisions: [{ toolCallId: "c1", approved: true, by: "boss" }],
      }),
    )
    expect(res.status).toBe(409)
    expect(((await res.json()) as { error: string }).error).toBe("unknown_tool_call")
    // 子会话 id 也走 sessionId 的字符集规则：带空格 → 400
    const bad = await parent.handler(
      post({
        sessionId: "lead",
        resume: first.state,
        decisions: [{ toolCallId: "c1", sessionId: "lead :p1", approved: true, by: "boss" }],
      }),
    )
    expect(bad.status).toBe(400)
  })
})
