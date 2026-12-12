/**
 * 子代理暂停可叫醒（2026-12-12，Staffcraft 建议 2）：跨包用例（agent asTool + server submit + brain compact / budget），全部假模型。
 *
 * 只走 `submit` 的宿主（Staffcraft 的同事主会话）没有带 `resume` 续跑的路。父经 asTool 派子代理后：
 * - 子代理因中止连带、预算 / 轮数、Socket 暂停（含整理卡住）冒泡 → 父 paused、awaiting 为空，`always` 叫醒即补跑这次调用、按委派身份续跑子 run；
 *   子会话与子的原因在父 `run_paused.subagents`；
 * - 子代理（或更深一层）在等审批 / 客户端工具 → 仍进 awaiting，任何策略都不叫醒。
 */
import { budget, COMPACT_STALLED_PAUSE_CODE, compact } from "@reinsjs/brain"
import { callTool, ScriptedLowering, type ScriptedTurn, say } from "@reinsjs/core/testing"
import { describe, expect, it } from "vitest"
import {
  type Agent,
  asTool,
  type CoreEventOf,
  type CreateAgentOptions,
  createAgent,
  defaultProjectionChain,
  defineTool,
  type Event,
  type EventDraft,
  InMemoryRunRegistry,
  lastRunMarker,
  memoryStore,
  type RunStatus,
  rawEncoder,
  runStatusOf,
  STOPPED_IN_PROGRESS_TEXT,
  type Stores,
  SUBAGENT_TASK_SOURCE,
  subagentPause,
  type Tool,
  type WakePolicy,
} from "./index.js"

const MODEL = { provider: "scripted", id: "s" }
const turn = (...drafts: ScriptedTurn["drafts"][number][]): ScriptedTurn => ({ drafts })
const LEAD = "lead"
const CHILD = `${LEAD}:p1`

async function all(store: Stores, sessionId: string): Promise<Event[]> {
  const out: Event[] = []
  for await (const e of store.log.read(sessionId)) out.push(e)
  return out
}
async function statusOf(store: Stores, sessionId: string): Promise<RunStatus> {
  return runStatusOf({ held: false, lastMarker: lastRunMarker(await all(store, sessionId)) })
}
/** 子会话里写过几条委派任务（asTool 新一轮才写；续跑不追加） */
const tasksIn = async (store: Stores, sessionId: string) =>
  (await all(store, sessionId)).filter(
    (e) => e.type === "core.user_message" && e.provenance?.source === SUBAGENT_TASK_SOURCE,
  ).length
const resultText = (events: readonly Event[], toolCallId: string): string | undefined => {
  const r = [...events]
    .reverse()
    .find(
      (e) => e.type === "core.tool_result" && (e.payload as { toolCallId: string }).toolCallId === toolCallId,
    ) as CoreEventOf<"core.tool_result"> | undefined
  const first = r?.payload.content[0]
  return first?.type === "text" ? first.text : undefined
}
const modelTexts = (events: readonly Event[]) =>
  events
    .filter((e): e is CoreEventOf<"core.model_text"> => e.type === "core.model_text")
    .map((e) => e.payload.text)

/** Staffcraft 的同事消息：宿主草稿，身份 staff:msg + ref */
const message = (ref: string): EventDraft => ({
  type: "core.user_message",
  actor: "host",
  trust: "untrusted",
  provenance: { source: "staff:msg", ref },
  payload: { content: [{ type: "text", text: `消息 ${ref}` }] },
})

/** 一位专家 agent：脚本化模型 + 自己的工具；extra 透传（maxTurns、sockets、projection） */
function expert(
  store: Stores,
  turns: ScriptedTurn[],
  tools: Tool[],
  extra: Partial<CreateAgentOptions> = {},
  capabilities?: { contextWindow: number },
): Agent {
  return createAgent({
    model: { model: MODEL, lowering: new ScriptedLowering(turns, capabilities ? { capabilities } : {}) },
    store,
    tools,
    ...extra,
  })
}

/** 父 agent：经 handler.submit 起 run（Staffcraft 的接法），名额登记表由用例持有（以便以普通 Error 中止名额） */
function lead(
  store: Stores,
  runs: InMemoryRunRegistry,
  turns: ScriptedTurn[],
  tools: Tool[],
  extra: Partial<CreateAgentOptions> = {},
): Agent {
  return createAgent({
    model: { model: MODEL, lowering: new ScriptedLowering(turns) },
    store,
    tools,
    handler: { heartbeatMs: 0, encode: () => rawEncoder, runs },
    ...extra,
  })
}
/** 父 agent 的脚本化降级层：每次请求的输入都留在 requests 里 */
const loweringOf = (agent: Agent) => agent.definition.lowering as ScriptedLowering

const askExpert = (child: Agent, name = "ask_expert") =>
  asTool(child, { name, description: "问专家", role: "expert" })

/** submit 一条消息并等名额结束（recorded 的名额也要等它让出，否则下一次 submit 进它的信箱回 queued）；返回 submit 的结论 */
async function send(
  agent: Agent,
  runs: InMemoryRunRegistry,
  ref: string,
  wake?: WakePolicy,
): Promise<string> {
  const out = await agent.submit({ sessionId: LEAD, drafts: [message(ref)], ...(wake ? { wake } : {}) })
  if (out.status === "started") {
    expect(await out.written).toBe(true)
    await out.done
  }
  await runs.get(LEAD)?.done
  return out.status
}

/** 子代理的工具：执行时以普通 Error 中止父的名额（进程停机），linked 传给子 */
function shutdownProbe(runs: InMemoryRunRegistry, sessionId = LEAD): Tool {
  let fired = false
  return defineTool<Record<string, never>>({
    name: "probe",
    description: "",
    inputSchema: { type: "object" },
    risk: "low",
    execute: () => {
      if (!fired) {
        fired = true
        runs.get(sessionId)?.controller.abort(new Error("shutdown"))
      }
      return "probed"
    },
  })
}
const lookup = defineTool<Record<string, never>>({
  name: "lookup",
  description: "",
  inputSchema: { type: "object" },
  risk: "low",
  execute: () => 42,
})
const add = defineTool<{ a: number; b: number }>({
  name: "add",
  description: "",
  inputSchema: { type: "object" },
  risk: "low",
  execute: ({ a, b }) => a + b,
})
const deploy = defineTool<Record<string, never>>({
  name: "deploy",
  description: "",
  inputSchema: { type: "object" },
  needsApproval: true,
  execute: () => "deployed",
})

describe("子代理暂停可叫醒：中止 / 预算 / Socket 暂停冒泡不算在等外部答复", () => {
  it("父名额被普通 Error 中止、子在干活 → 父 paused(host)、awaiting 为空、subagents 指向子会话；auto 只记录，always 叫醒后子从原处续跑、任务只有一条", async () => {
    const store = memoryStore()
    const runs = new InMemoryRunRegistry()
    const child = expert(
      store,
      [turn(callTool("c1", "probe", {})), turn(say("all done"))],
      [shutdownProbe(runs)],
    )
    const parent = lead(
      store,
      runs,
      [turn(callTool("p1", "ask_expert", { task: "查一下" })), turn(say("汇报"))],
      [askExpert(child)],
    )

    expect(await send(parent, runs, "m1")).toBe("started")
    const paused = await statusOf(store, LEAD)
    expect(paused).toMatchObject({ state: "paused", reason: "host", stopped: false, awaiting: [] })
    if (paused.state !== "paused") return
    expect(paused.subagents).toEqual([
      { toolCallId: "p1", childSessionId: CHILD, reason: "host", note: expect.any(String) },
    ])
    expect(await statusOf(store, CHILD)).toMatchObject({ state: "paused", reason: "host", awaiting: [] })

    // auto：与父自己同因暂停一致，只记录
    expect(await send(parent, runs, "m2")).toBe("recorded")
    // always：叫醒 → 补跑 p1 → asTool 按委派身份续跑子 run（不追加任务）→ 父问模型作答
    expect(await send(parent, runs, "m3", "always")).toBe("started")
    expect(await statusOf(store, LEAD)).toMatchObject({ state: "done" })
    expect(await tasksIn(store, CHILD)).toBe(1)
    const childEvents = await all(store, CHILD)
    expect(resultText(childEvents, "c1")).toBe("probed")
    expect(modelTexts(childEvents)).toEqual(["all done"])
    const leadEvents = await all(store, LEAD)
    expect(JSON.parse(resultText(leadEvents, "p1") ?? "{}")).toMatchObject({
      status: "done",
      answer: "all done",
    })
    expect(modelTexts(leadEvents)).toEqual(["汇报"])
  })

  it("子跑满 maxTurns → 父 paused(budget)、awaiting 为空、subagents 带 reins.max_turns；auto 只记录，always 叫醒后子拿一份新的 run 预算续跑", async () => {
    const store = memoryStore()
    const runs = new InMemoryRunRegistry()
    const child = expert(
      store,
      [turn(callTool("c1", "lookup", {})), turn(callTool("c2", "lookup", {})), turn(say("found it"))],
      [lookup],
      { maxTurns: 2 },
    )
    const parent = lead(
      store,
      runs,
      [turn(callTool("p1", "ask_expert", { task: "找" })), turn(say("汇报"))],
      [askExpert(child)],
    )
    expect(await send(parent, runs, "m1")).toBe("started")
    const paused = await statusOf(store, LEAD)
    expect(paused).toMatchObject({ state: "paused", reason: "budget", awaiting: [] })
    if (paused.state !== "paused") return
    expect(paused.code).toBeUndefined() // 父自己的码只表示父自己的原因
    expect(paused.subagents).toMatchObject([
      { toolCallId: "p1", childSessionId: CHILD, reason: "budget", code: "reins.max_turns" },
    ])
    expect(await send(parent, runs, "m2")).toBe("recorded")
    expect(await send(parent, runs, "m3", "always")).toBe("started")
    expect(await statusOf(store, LEAD)).toMatchObject({ state: "done" })
    expect(await tasksIn(store, CHILD)).toBe(1)
    expect(modelTexts(await all(store, CHILD))).toEqual(["found it"])
  })

  it("子的 Socket 暂停（带原因码）→ 父 paused(host)、subagents 带子的码；always 叫醒后续跑", async () => {
    const store = memoryStore()
    const runs = new InMemoryRunRegistry()
    let fired = false
    const child = expert(store, [turn(callTool("c1", "lookup", {})), turn(say("checked"))], [lookup], {
      sockets: [
        {
          name: "review-gate",
          onTurnEnd: () => {
            if (fired) return undefined
            fired = true
            return { pause: { reason: "host", code: "acme.review", note: "waiting for review window" } }
          },
        },
      ],
    })
    const parent = lead(
      store,
      runs,
      [turn(callTool("p1", "ask_expert", { task: "查" })), turn(say("汇报"))],
      [askExpert(child)],
    )
    expect(await send(parent, runs, "m1")).toBe("started")
    expect(await statusOf(store, LEAD)).toMatchObject({
      state: "paused",
      reason: "host",
      awaiting: [],
      subagents: [
        {
          toolCallId: "p1",
          childSessionId: CHILD,
          reason: "host",
          code: "acme.review",
          note: "waiting for review window",
        },
      ],
    })
    expect(await send(parent, runs, "m2")).toBe("recorded")
    expect(await send(parent, runs, "m3", "always")).toBe("started")
    expect(await statusOf(store, LEAD)).toMatchObject({ state: "done" })
    expect(await tasksIn(store, CHILD)).toBe(1)
  })

  it("两层真 asTool 嵌套 + 父中止 → 全链 awaiting 为空、各层 subagents 指向下一层；always 叫醒后逐层续跑", async () => {
    const store = memoryStore()
    const runs = new InMemoryRunRegistry()
    const GRAND = `${CHILD}:m1`
    const junior = expert(
      store,
      [turn(callTool("g1", "probe", {})), turn(say("leaf done"))],
      [shutdownProbe(runs)],
    )
    const middle = expert(
      store,
      [turn(callTool("m1", "ask_junior", { task: "底层查" })), turn(say("middle done"))],
      [askExpert(junior, "ask_junior")],
    )
    const parent = lead(
      store,
      runs,
      [turn(callTool("p1", "ask_expert", { task: "查" })), turn(say("汇报"))],
      [askExpert(middle)],
    )
    expect(await send(parent, runs, "m1")).toBe("started")
    expect(await statusOf(store, LEAD)).toMatchObject({
      state: "paused",
      awaiting: [],
      subagents: [{ toolCallId: "p1", childSessionId: CHILD, reason: "host" }],
    })
    expect(await statusOf(store, CHILD)).toMatchObject({
      state: "paused",
      awaiting: [],
      subagents: [{ toolCallId: "m1", childSessionId: GRAND, reason: "host" }],
    })
    expect(await statusOf(store, GRAND)).toMatchObject({ state: "paused", awaiting: [] })

    expect(await send(parent, runs, "m2", "always")).toBe("started")
    expect(await statusOf(store, LEAD)).toMatchObject({ state: "done" })
    expect(await statusOf(store, CHILD)).toMatchObject({ state: "done" })
    expect(await statusOf(store, GRAND)).toMatchObject({ state: "done" })
    expect(await tasksIn(store, CHILD)).toBe(1)
    expect(await tasksIn(store, GRAND)).toBe(1)
    expect(modelTexts(await all(store, GRAND))).toEqual(["leaf done"])
  })

  it("叫醒后的补跑批按父的单次 run 预算查：子这一轮的花费计入父，父紧接着因自己的预算再停（子已做完、不再列 subagents）", async () => {
    const store = memoryStore()
    const runs = new InMemoryRunRegistry()
    const child = expert(
      store,
      [turn(callTool("c1", "probe", {})), turn(say("all done"))],
      [shutdownProbe(runs)],
    )
    // 每次脚本化请求 15 token：叫醒那个 run 里父还没问过模型，子续跑那一次的 15 经 ctx.spend 计入父 → 补跑批末尾触顶
    const parent = lead(
      store,
      runs,
      [turn(callTool("p1", "ask_expert", { task: "查" })), turn(say("汇报"))],
      [askExpert(child)],
      { sockets: [budget({ limits: { totalTokens: 15 } })] },
    )
    expect(await send(parent, runs, "m1")).toBe("started")
    expect(await statusOf(store, LEAD)).toMatchObject({ state: "paused", reason: "host", awaiting: [] })
    expect(await send(parent, runs, "m2", "always")).toBe("started")
    const again = await statusOf(store, LEAD)
    expect(again).toMatchObject({ state: "paused", reason: "budget", code: "reins.budget", awaiting: [] })
    if (again.state !== "paused") return
    expect(again.subagents).toBeUndefined()
    // 父只在第一个 run 问过一次模型：触顶来自补跑批（子续跑的花费经 ctx.spend 计入），不是父自己的模型轮
    expect(loweringOf(parent).requests).toHaveLength(1)
    // 子这单已经做完，父的结果已落
    expect(JSON.parse(resultText(await all(store, LEAD), "p1") ?? "{}")).toMatchObject({ status: "done" })
  })
})

describe("子代理暂停可叫醒：在等外部答复的仍不叫醒", () => {
  it("子在等审批 → 父 awaiting 里是 subagent，always 仍只记录；subagents 不写", async () => {
    const store = memoryStore()
    const runs = new InMemoryRunRegistry()
    const child = expert(store, [turn(callTool("c1", "deploy", {})), turn(say("deployed"))], [deploy])
    const parent = lead(
      store,
      runs,
      [turn(callTool("p1", "ask_expert", { task: "上线" }))],
      [askExpert(child)],
    )
    expect(await send(parent, runs, "m1")).toBe("started")
    const paused = await statusOf(store, LEAD)
    expect(paused).toMatchObject({
      state: "paused",
      reason: "approval",
      awaiting: [{ kind: "subagent", toolCallId: "p1", childSessionId: CHILD, reason: "approval" }],
    })
    if (paused.state !== "paused") return
    expect(paused.subagents).toBeUndefined()
    expect(await send(parent, runs, "m2", "always")).toBe("recorded")
  })

  it("第三方工具返回 subagentPause({ interruptions: [] }) → 仍进 awaiting（fail-closed），always 只记录", async () => {
    const store = memoryStore()
    const runs = new InMemoryRunRegistry()
    const external = defineTool<Record<string, never>>({
      name: "ask_partner",
      description: "",
      inputSchema: { type: "object" },
      replayable: true,
      execute: () =>
        subagentPause({
          childSessionId: "partner-thread",
          reason: "host",
          interruptions: [],
          state: {
            v: 1,
            sessionId: "partner-thread",
            lastSeq: 0,
            pendingToolCallIds: [],
            pendingDigest: "d",
            configHash: "h",
          },
        }),
    })
    const parent = lead(store, runs, [turn(callTool("p1", "ask_partner", {}))], [external])
    expect(await send(parent, runs, "m1")).toBe("started")
    expect(await statusOf(store, LEAD)).toMatchObject({
      state: "paused",
      awaiting: [{ kind: "subagent", toolCallId: "p1", childSessionId: "partner-thread" }],
    })
    expect(await send(parent, runs, "m2", "always")).toBe("recorded")
  })
})

describe("子代理暂停可叫醒：续跑帮不上忙时由宿主停止、交给父模型", () => {
  const stopPost = () =>
    new Request("http://t/agent", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId: LEAD, stop: true }),
    })
  /** 空闲停止：handler 自己起收尾 run，等它结束 */
  async function stop(agent: Agent, runs: InMemoryRunRegistry): Promise<void> {
    const res = await agent.handler(stopPost())
    expect(res.status).toBe(200)
    await runs.get(LEAD)?.done
  }

  it("被中止的子代理调用之后空闲停止 → 这次调用落'做了一半'", async () => {
    const store = memoryStore()
    const runs = new InMemoryRunRegistry()
    const child = expert(
      store,
      [turn(callTool("c1", "probe", {})), turn(say("all done"))],
      [shutdownProbe(runs)],
    )
    const parent = lead(store, runs, [turn(callTool("p1", "ask_expert", { task: "查" }))], [askExpert(child)])
    expect(await send(parent, runs, "m1")).toBe("started")
    await stop(parent, runs)
    expect(resultText(await all(store, LEAD), "p1")).toBe(STOPPED_IN_PROGRESS_TEXT)
    expect(await statusOf(store, LEAD)).toMatchObject({ state: "paused", stopped: true, awaiting: [] })
  })

  it("子代理整理卡住 → 父 paused 带 subagents[0].code = reins.compact_stalled → always 叫醒又停 → 用户停止 → 再叫醒，父模型看到'做了一半'并作答", async () => {
    const store = memoryStore()
    const runs = new InMemoryRunRegistry()
    // 贴线窗口：每轮视图都过线，阈值兜底连续两次即整理卡住（与 brain compact 单测同一构造）
    const filler = Array.from({ length: 20 }, (_, i) =>
      turn(say(`步骤 ${i}`), callTool(`c${i}`, "add", { a: i, b: 1 })),
    )
    const child = expert(
      store,
      filler,
      [add],
      {
        sockets: [compact({ maxConsecutive: 2 })],
        projection: {
          estimate: () => 100,
          strategies: defaultProjectionChain({ truncate: { cutToRatio: 1 } }),
        },
        maxTurns: 50,
      },
      { contextWindow: 1000 },
    )
    const parent = lead(
      store,
      runs,
      [turn(callTool("p1", "ask_expert", { task: "算" })), turn(say("专家卡住了，我换个办法"))],
      [askExpert(child)],
    )
    expect(await send(parent, runs, "m1")).toBe("started")
    const stalled = {
      state: "paused",
      reason: "budget",
      awaiting: [],
      subagents: [
        { toolCallId: "p1", childSessionId: CHILD, reason: "budget", code: COMPACT_STALLED_PAUSE_CODE },
      ],
    }
    expect(await statusOf(store, LEAD)).toMatchObject(stalled)

    // 续跑帮不上忙：叫醒 → 补跑 p1、子续跑再整理一次 → 又停在同一个码上
    expect(await send(parent, runs, "m2", "always")).toBe("started")
    expect(await statusOf(store, LEAD)).toMatchObject(stalled)
    expect(await tasksIn(store, CHILD)).toBe(1)

    // 宿主见到这类码就停止会话：这次调用收尾为"做了一半"
    await stop(parent, runs)
    expect(resultText(await all(store, LEAD), "p1")).toBe(STOPPED_IN_PROGRESS_TEXT)

    // 再叫醒：父模型接手（不再补跑），看到"做了一半"并作答
    expect(await send(parent, runs, "m3", "always")).toBe("started")
    expect(await statusOf(store, LEAD)).toMatchObject({ state: "done" })
    expect(modelTexts(await all(store, LEAD))).toEqual(["专家卡住了，我换个办法"])
    expect(await tasksIn(store, CHILD)).toBe(1)
    // 父模型只问过两次（起步一次、停止后叫醒一次），第二次的视图里有 p1 的"做了一半"
    const requests = loweringOf(parent).requests
    expect(requests).toHaveLength(2)
    const seen = (requests[1]?.events ?? []).find(
      (e) => e.type === "core.tool_result" && (e.payload as { toolCallId: string }).toolCallId === "p1",
    ) as CoreEventOf<"core.tool_result"> | undefined
    expect(seen?.payload.content[0]).toEqual({ type: "text", text: STOPPED_IN_PROGRESS_TEXT })
  })
})
