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
  INTERRUPTED_NOT_EXECUTED_TEXT,
  isReplayable,
  memoryStore,
  type RunResult,
  RunStop,
  rawEncoder,
  type Socket,
  STOPPED_IN_PROGRESS_TEXT,
  STOPPED_NOT_EXECUTED_TEXT,
  STOPPED_NOTE,
  type Stores,
  SUBAGENT_TASK_SOURCE,
  type SubagentOutcome,
  subagentOutcomesOf,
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
