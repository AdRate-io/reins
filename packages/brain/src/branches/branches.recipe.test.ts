/**
 * branches 的 handler 宿主接线配方（brain README "Branches"）的可执行版本（异步分支 fork 方案第二节「Staffcraft 形状的写法」、第五节「配方」）。
 * 配方本体与 README 逐字一致，由结构守门 scripts/structure/readme-recipes.test.ts 机械比对。
 * brain 不能依赖 agent 包：测试里把 `createAgentHandler(def)` 的返回值命名为 `agent`，配方块里的 `agent.submit(...)` 因此逐字一致。
 */
import {
  type ContentPart,
  type Event,
  type EventLog,
  InMemoryEventLog,
  lastRunMarker,
  type Principal,
  runStatusOf,
  type Socket,
  type Tool,
  type ToolContext,
  type ToRequestInput,
  textOfParts,
} from "@reinsjs/core"
import { callTool, ScriptedLowering, type ScriptedTurn, say } from "@reinsjs/core/testing"
import {
  type AgentHandler,
  type AgentHandlerWithSubmit,
  createAgentHandler,
  type HandlerContext,
  type HandlerOptions,
  InMemoryRunRegistry,
  RunConflictError,
  type RunRegistry,
  routeBySession,
  type StopInput,
  type SubmitInput,
  type SubmitOutcome,
} from "@reinsjs/server"
import { describe, expect, it } from "vitest"
import { approval } from "../approval/index.js"
import { type BranchesOptions, branches } from "./branches.js"
import {
  approvalCommentDraft,
  branchApprovalCommentsOf,
  branchMessagesOf,
  branchReplyDraft,
  branchReplyOf,
} from "./reply.js"
import {
  BRANCH_APPROVAL_COMMENT_SOURCE,
  BRANCH_MESSAGE_SOURCE,
  BRANCH_REPLY_SOURCE,
  BRANCH_SEND_TOOL_NAME,
  BRANCH_STOP_TOOL_NAME,
  DELEGATE_TOOL_NAME,
  FORK_TOOL_NAME,
} from "./rules.js"

// ---- 配方本体 branch-host（handler 宿主的 branches 接线）----
/** 一类 agent：`createAgent` 的结果即可（宿主各类共用同一个 store 与名额登记表） */
type KindAgent = Pick<AgentHandlerWithSubmit, "submit" | "stop"> & { handler: AgentHandler }
/** 按（类, 模型）取 agent：类 undefined（主会话与 fork 分支）是主 agent，其余是 kinds 里的那一类；模型 undefined 用那一类自己的 */
type AgentFor = (kind: string | undefined, model?: string) => KindAgent
type RetryLater = (again: () => Promise<void>) => void
interface BranchRecord {
  id: string
  parent: string
  owner?: Principal
  /** delegate 的类；fork 分支没有 */
  agentKind?: string
  /** delegate 单次指定的模型别名；没指定的没有 */
  model?: string
}

/** 交一次；busy 或没写进去就交给 retryLater 稍后（退避）原样再交。只 await submit() 本身，dispatch 与 onEvent 里都能调 */
async function submitOrRetry(agent: KindAgent, input: SubmitInput, retryLater: RetryLater): Promise<void> {
  const again = () => submitOrRetry(agent, input, retryLater)
  const outcome = await agent.submit(input)
  if (outcome.status === "busy") retryLater(again)
  else if (outcome.status !== "recorded") void outcome.written.then((ok) => ok || retryLater(again))
}

/** branches({ dispatch }) 的实现：登记分支（连同类与模型）；分支以主会话的主人执行；起步只叫醒（缺省 auto），追加消息用 always */
function branchDispatch(
  agentFor: AgentFor,
  register: (branch: BranchRecord) => void | Promise<void>,
  ownerOf: (sessionId: string) => Principal | undefined,
  retryLater: RetryLater,
): BranchesOptions["dispatch"] {
  return async (d) => {
    const owner = ownerOf(d.parentSessionId)
    const as = owner ? { principal: owner } : {}
    // 先取 agent 再登记：取不到（抛错）时模型会被告知没开成，不能留下一条开机恢复时又被拉起的登记
    const agent = agentFor(d.agentKind, d.model)
    if (d.kind === "start")
      await register({
        id: d.branchSessionId,
        parent: d.parentSessionId,
        ...(owner ? { owner } : {}),
        ...(d.agentKind ? { agentKind: d.agentKind } : {}),
        ...(d.model ? { model: d.model } : {}),
      })
    await submitOrRetry(
      agent,
      {
        sessionId: d.branchSessionId,
        drafts: d.kind === "start" ? [] : [d.draft],
        ...(d.kind === "message" ? { wake: "always" as const } : {}),
        ...as,
      },
      retryLater,
    )
  }
}

/** branches({ stop }) 的实现：以 parent 来源停分支；等不到停稳时 afterLate 把回复只落盘地补投回主会话 */
function branchStop(
  agentFor: AgentFor,
  log: EventLog,
  branchOf: (sessionId: string) => BranchRecord | undefined,
  retryLater: RetryLater,
): NonNullable<BranchesOptions["stop"]> {
  return async (s) => {
    const out = await agentFor(s.agentKind, s.model).stop({ sessionId: s.branchSessionId, by: "parent" })
    if (out.status === "busy") return out
    const branch = branchOf(s.branchSessionId)
    const afterLate = async () => {
      if (branch) await deliverBranchReply(agentFor, log, branch, retryLater, { parentStop: true })
    }
    return { status: out.status, settled: out.settled, afterLate }
  }
}

async function readRaw(log: EventLog, sessionId: string): Promise<unknown[]> {
  const raw: unknown[] = []
  for await (const event of log.read(sessionId)) raw.push(event)
  return raw
}

/**
 * 分支收尾时投回主会话：还没结束、在等外部答复的不投；主会话自己停的不投（结果已回在 branch_stop 里），afterLate 的补投除外。
 * 主会话自停与连带停的只落盘（wake: "never"）：用户停了主会话，不能被分支的回复再叫醒
 */
async function deliverBranchReply(
  agentFor: AgentFor,
  log: EventLog,
  branch: BranchRecord,
  retryLater: RetryLater,
  opts: { parentStop?: boolean } = {},
): Promise<void> {
  const reply = branchReplyOf(await readRaw(log, branch.id))
  if (reply.status === "unknown" || (reply.status === "paused" && (reply.awaiting?.length ?? 0) > 0)) return
  const stoppedBy = reply.status === "paused" ? reply.stoppedBy : undefined
  if (stoppedBy === "parent" && !opts.parentStop) return
  const as = branch.owner ? { principal: branch.owner } : {}
  const quiet = stoppedBy === "parent" || stoppedBy === "cascade" ? { wake: "never" as const } : {}
  await submitOrRetry(
    agentFor(undefined),
    { sessionId: branch.parent, drafts: [branchReplyDraft(branch.id, reply)], ...quiet, ...as },
    retryLater,
  )
}

/** 分支里人交的带意见的审批结论，只落盘地同步给主会话（给了 seq 只交那一条；isPerson 滤掉计时拒绝等非人的结论） */
async function deliverApprovalComments(
  agentFor: AgentFor,
  log: EventLog,
  branch: BranchRecord,
  retryLater: RetryLater,
  isPerson: (by: string) => boolean,
  seq?: number,
): Promise<void> {
  const comments = branchApprovalCommentsOf(await readRaw(log, branch.id)).filter(
    (c) => (seq === undefined || c.seq === seq) && isPerson(c.by),
  )
  if (comments.length === 0) return
  const as = branch.owner ? { principal: branch.owner } : {}
  await submitOrRetry(
    agentFor(undefined),
    {
      sessionId: branch.parent,
      drafts: comments.map((c) => approvalCommentDraft(branch.id, c)),
      wake: "never",
      ...as,
    },
    retryLater,
  )
}

/** 每一类 agent 的 handler.onEvent：分支的 run 收尾时投回回复，人交了带意见的审批结论时同步意见 */
function branchReplyHook(
  agentFor: AgentFor,
  log: EventLog,
  branchOf: (sessionId: string) => BranchRecord | undefined,
  retryLater: RetryLater,
  isPersonDecision: (by: string) => boolean = () => true,
): NonNullable<HandlerOptions["onEvent"]> {
  return async (event, { sessionId }) => {
    const branch = branchOf(sessionId)
    if (branch === undefined) return
    if (event.type === "core.run_ended" || event.type === "core.run_paused")
      await deliverBranchReply(agentFor, log, branch, retryLater)
    else if (event.type === "core.approval_decision" && event.actor === "host")
      await deliverApprovalComments(agentFor, log, branch, retryLater, isPersonDecision, event.seq)
  }
}

/**
 * 每一类 agent 的 handler.onStop：用户停了会话（没停成就不连带），它派出的分支随之停下。只 await stop() 本身。
 * 每条分支各自隔离：一条抛错或 busy 只经 warn 记下、其余照停。不进 retryLater：busy 多半是别的实例占着（连带停够不着），
 * 延迟重试的连带停可能在分支被 branch_send 或用户重新唤醒之后才到，把合法续跑的分支停掉
 */
function cascadeStop(
  agentFor: AgentFor,
  branchesOf: (parentSessionId: string) => readonly BranchRecord[],
  warn: (message: string) => void,
): NonNullable<HandlerOptions["onStop"]> {
  return async ({ sessionId, by, status }) => {
    if (by !== "user" || status === "busy") return
    for (const branch of branchesOf(sessionId)) {
      try {
        const outcome = await agentFor(branch.agentKind, branch.model).stop({
          sessionId: branch.id,
          by: "cascade",
        })
        if (outcome.status === "busy") warn(`cascade stop of branch ${branch.id}: busy (${outcome.reason})`)
      } catch (err) {
        warn(
          `cascade stop of branch ${branch.id} failed: ${err instanceof Error ? err.message : String(err)}`,
        )
      }
    }
  }
}

/**
 * HTTP 入口：分支会话的请求（交审批、停止、观看）交给跑它的那份 agent（类与模型都要对上）——续跑状态的 configHash 是那份定义签的。
 * 取 sessionId 经 server 的 `routeBySession`（POST 先按请求体上限读，别自己 `request.clone().json()`：路由在鉴权之前）
 */
function routeByKind(
  agentFor: AgentFor,
  branchOf: (sessionId: string) => { agentKind?: string; model?: string } | undefined,
): AgentHandler {
  return routeBySession((sessionId) => {
    const branch = sessionId === undefined ? undefined : branchOf(sessionId)
    return agentFor(branch?.agentKind, branch?.model).handler
  })
}

/** 对一个登记过的分支，只在开机调一次：先按此刻的结局投回、同步审批意见，再交起步与追加消息，都有查重兜着 */
async function recoverBranch(
  agentFor: AgentFor,
  log: EventLog,
  branch: BranchRecord,
  retryLater: RetryLater,
  isPersonDecision: (by: string) => boolean = () => true,
): Promise<void> {
  await deliverBranchReply(agentFor, log, branch, retryLater)
  await deliverApprovalComments(agentFor, log, branch, retryLater, isPersonDecision)
  const agent = agentFor(branch.agentKind, branch.model)
  const as = branch.owner ? { principal: branch.owner } : {}
  await submitOrRetry(agent, { sessionId: branch.id, drafts: [], ...as }, retryLater)
  const messages = branchMessagesOf(await readRaw(log, branch.parent), branch.id)
  if (messages.length > 0)
    await submitOrRetry(agent, { sessionId: branch.id, drafts: messages, wake: "always", ...as }, retryLater)
}

/** 开机恢复全部登记过的分支：逐条隔离，一条出错（如它的模型已经没了）只经 warn 记下，其余照常恢复 */
async function recoverBranches(
  agentFor: AgentFor,
  log: EventLog,
  registered: Iterable<BranchRecord>,
  retryLater: RetryLater,
  warn: (message: string) => void,
  isPersonDecision: (by: string) => boolean = () => true,
): Promise<void> {
  for (const branch of registered) {
    try {
      await recoverBranch(agentFor, log, branch, retryLater, isPersonDecision)
    } catch (err) {
      warn(`recovery of branch ${branch.id} failed: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
}
// ---- 配方本体结束 ----

// ---- 测试脚手架 ----

const MODEL = { provider: "scripted", id: "scripted" }
const OWNER: Principal = { id: "alice" }
const MAIN = "main"
const BRANCH = `${MAIN}/fork/f1`

type Script = (sessionId: string, turn: number, input: ToRequestInput) => ScriptedTurn

/** 按会话分流的剧本：每个会话自己的轮次计数（数组剧本两会话共用一个计数器会错乱） */
function scripted(script: Script): ScriptedLowering {
  const turns = new Map<string, number>()
  return new ScriptedLowering((input) => {
    const sid = input.events[0]?.sessionId ?? ""
    const turn = turns.get(sid) ?? 0
    turns.set(sid, turn + 1)
    return script(sid, turn, input)
  })
}

const pick = (turns: readonly ScriptedTurn[], turn: number): ScriptedTurn =>
  turns[turn] ?? { drafts: [say(`extra ${turn}`)] }

/** 可控工具：每次进入都计数（`entered(n)` 等到第 n 次进入）、等放行；`respectAbort` 时被停止即抛 signal.reason */
function gateTool(name: string, opts: { respectAbort?: boolean; replayable?: boolean } = {}) {
  let count = 0
  const waiters: { n: number; resolve: () => void }[] = []
  const entered = (n = 1) =>
    new Promise<void>((resolve) => {
      if (count >= n) resolve()
      else waiters.push({ n, resolve })
    })
  let release!: () => void
  const released = new Promise<void>((r) => {
    release = r
  })
  const tool: Tool = {
    name,
    description: "",
    inputSchema: { type: "object" },
    risk: "low",
    ...(opts.replayable === false ? { replayable: false } : {}),
    execute: async (_args: unknown, ctx: ToolContext) => {
      count++
      for (const w of waiters.filter((x) => x.n <= count)) w.resolve()
      const aborted = new Promise<never>((_, reject) => {
        if (opts.respectAbort) ctx.signal?.addEventListener("abort", () => reject(ctx.signal?.reason))
      })
      await Promise.race([released, aborted])
      return "ok"
    },
  }
  return { tool, entered, release }
}

/** 子代理的类：各一份 agent 定义（系统提示不同，configHash 也就不同），共用 store、注册表与名额登记表 */
interface KindSpec {
  description: string
  tools?: Tool[]
  sockets?: Socket[]
}

/** 一个 handler 宿主：主 agent + 各类 agent、分支登记表、会话主人表、记下每次 submit / stop 的入参与结局 */
function host(
  lowering: ScriptedLowering,
  tools: Tool[],
  log: EventLog = new InMemoryEventLog(),
  extraSockets: Socket[] = [],
  opts: {
    kinds?: Record<string, KindSpec>
    /** 别名 → 实际模型 id；给模型看的说明由别名生成 */
    models?: Record<string, string>
    /** 不在 `models` 名册里提供、但 agentFor 仍认得的旧别名 */
    retired?: Record<string, string>
    stopWaitMs?: number
    isPersonDecision?: (by: string) => boolean
    runs?: RunRegistry
  } = {},
) {
  const records = new Map<string, BranchRecord>()
  const owners = new Map<string, Principal>([[MAIN, OWNER]])
  const retries: (() => Promise<void>)[] = []
  const retryLater: RetryLater = (again) => void retries.push(again)
  const submits: { input: SubmitInput; outcome: SubmitOutcome }[] = []
  const stops: StopInput[] = []
  const warnings: string[] = []
  const runs = opts.runs ?? new InMemoryRunRegistry()
  const agents = new Map<string, KindAgent>()
  /** 记下入参与结局的 KindAgent（配方函数收到的 agent） */
  const wrap = (handler: AgentHandlerWithSubmit): KindAgent => ({
    submit: async (input) => {
      const outcome = await handler.submit(input)
      submits.push({ input, outcome })
      return outcome
    },
    stop: (input) => {
      stops.push(input)
      return handler.stop(input)
    },
    handler,
  })
  const kinds = new Map(Object.entries(opts.kinds ?? {}))
  const modelIds = new Map(Object.entries({ ...opts.models, ...opts.retired }))
  /** 每个（类, 模型）组合只建一次，共用同一个 store、runs 与钩子（README "Letting the model pick the model" 的写法） */
  const agentFor: AgentFor = (kind, alias) => {
    if (kind === undefined) return main
    const key = JSON.stringify([kind, alias ?? null])
    const cached = agents.get(key)
    if (cached) return cached
    const spec = kinds.get(kind)
    const id = alias === undefined ? MODEL.id : modelIds.get(alias)
    if (!spec || id === undefined)
      throw new Error(`no agent for kind ${kind} on model ${alias ?? "(its own)"}`)
    const agent = wrap(
      createAgentHandler(
        {
          log,
          lowering,
          model: { ...MODEL, id },
          systemPrompt: `You are the ${kind}.`,
          tools: spec.tools ?? [],
          sockets: spec.sockets ?? [],
        },
        hooks,
      ),
    )
    agents.set(key, agent)
    return agent
  }
  const branchOf = (id: string) => records.get(id)
  const hooks: HandlerOptions = {
    heartbeatMs: 0,
    runs,
    principal: () => OWNER,
    onEvent: branchReplyHook(agentFor, log, branchOf, retryLater, opts.isPersonDecision),
    onStop: cascadeStop(
      agentFor,
      (parent) => [...records.values()].filter((b) => b.parent === parent),
      (m) => void warnings.push(m),
    ),
  }
  const socket = branches({
    dispatch: branchDispatch(
      agentFor,
      (b) => void records.set(b.id, b),
      (id) => owners.get(id),
      retryLater,
    ),
    stop: branchStop(agentFor, log, branchOf, retryLater),
    ...(kinds.size > 0 ? { kinds: Object.fromEntries([...kinds].map(([k, v]) => [k, v.description])) } : {}),
    ...(opts.models
      ? { models: Object.fromEntries(Object.keys(opts.models).map((a) => [a, `runs on ${a}.`])) }
      : {}),
    ...(opts.stopWaitMs !== undefined ? { stopWaitMs: opts.stopWaitMs } : {}),
  })
  const handler = createAgentHandler(
    { log, lowering, model: MODEL, tools, sockets: [socket, ...extraSockets] },
    hooks,
  )
  const main = wrap(handler)
  const agent = main
  const route = routeByKind(agentFor, branchOf)
  /** 等所有名额收尾（含收尾里钩子触发的投回） */
  async function settle(): Promise<void> {
    for (let i = 0; i < 100; i++) {
      await new Promise((r) => setTimeout(r, 0))
      const active = [MAIN, ...records.keys()].map((id) => runs.get(id)).filter((r) => r !== undefined)
      if (active.length === 0) {
        await new Promise((r) => setTimeout(r, 0))
        if ([MAIN, ...records.keys()].every((id) => runs.get(id) === undefined)) return
        continue
      }
      await Promise.all(active.map((r) => r.done))
    }
    throw new Error("did not settle")
  }
  /** 经按类路由的 HTTP 入口 */
  const post = (body: Record<string, unknown>, ctx?: HandlerContext) =>
    route(
      new Request("http://test/agent", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
      ctx,
    )
  /** 用户经 HTTP 停止一个会话（回 JSON） */
  const stop = async (sessionId: string, ctx?: HandlerContext) =>
    (await (await post({ sessionId, stop: true }, ctx)).json()) as { status: string }
  return {
    log,
    handler,
    agent,
    agentFor,
    records,
    owners,
    retries,
    retryLater,
    submits,
    stops,
    warnings,
    runs,
    settle,
    post,
    stop,
  }
}

async function raw(log: EventLog, sessionId: string): Promise<Event[]> {
  const out: Event[] = []
  for await (const e of log.read(sessionId)) out.push(e)
  return out
}
const bySource = async (log: EventLog, sessionId: string, source: string) =>
  (await raw(log, sessionId)).filter((e) => e.provenance?.source === source)
const runsIn = async (log: EventLog, sessionId: string) =>
  (await raw(log, sessionId)).filter((e) => e.type === "core.tools_bound").length
const statusOf = async (log: EventLog, sessionId: string) =>
  runStatusOf({ held: false, lastMarker: lastRunMarker(await raw(log, sessionId)) })
/** 多段按 core `textOfParts` 拼（段间换行）：分支回复是"框架通知 + 原话"两段 */
const textOf = (e: Event | undefined) =>
  textOfParts((e?.payload as { content?: ContentPart[] } | undefined)?.content ?? [])
const lastRequestText = (lowering: ScriptedLowering, sessionId: string) =>
  lowering.requests
    .filter((r) => r.events[0]?.sessionId === sessionId)
    .at(-1)
    ?.events.map(textOf)
    .join("\n") ?? ""

describe("README 配方：handler 宿主的 branches 接线", () => {
  it("主会话 fork → 分支跑完 → 投回主会话（主会话跑完时 started）；dispatch 与钩子只 await submit()，run 正常收尾", async () => {
    const lowering = scripted((sid, turn) =>
      sid === MAIN
        ? pick(
            [{ drafts: [callTool("f1", FORK_TOOL_NAME, { task: "do x" })] }, { drafts: [say("forked")] }],
            turn,
          )
        : { drafts: [say(`branch says ${turn}`)] },
    )
    const h = host(lowering, [])
    await (await h.post({ sessionId: MAIN, input: "go" })).text()
    await h.settle()
    expect([...h.records.values()]).toEqual([{ id: BRANCH, parent: MAIN, owner: OWNER }])
    const replies = await bySource(h.log, MAIN, BRANCH_REPLY_SOURCE)
    expect(replies.map(textOf)).toEqual([`Reply from branch "${BRANCH}":\nbranch says 0`])
    // 投回那次 submit：主会话已跑完 → started
    const delivery = h.submits.find((s) => s.input.sessionId === MAIN)
    expect(delivery?.outcome.status).toBe("started")
    expect(delivery?.input.principal).toEqual(OWNER)
    // 主会话被叫醒后看到了回复
    expect(lastRequestText(lowering, MAIN)).toContain("branch says 0")
    expect(await statusOf(h.log, MAIN)).toMatchObject({ state: "done" })
    expect(h.retries).toEqual([])

    // 分支起步再交一次（第一次的 run 已结束）→ recorded，不多起 run
    const runsBefore = await runsIn(h.log, BRANCH)
    expect((await h.agent.submit({ sessionId: BRANCH, drafts: [], principal: OWNER })).status).toBe(
      "recorded",
    )
    expect(await runsIn(h.log, BRANCH)).toBe(runsBefore)
    // 投回再交一次 → 主会话仍只有一条回复
    const branch = h.records.get(BRANCH)
    if (!branch) throw new Error("branch not registered")
    await deliverBranchReply(h.agentFor, h.log, branch, h.retryLater)
    await h.settle()
    expect(await bySource(h.log, MAIN, BRANCH_REPLY_SOURCE)).toHaveLength(1)
  })

  it("分支被停止后再交起步不起 run；branch_send 叫醒它（started），用户再停止后按 branchMessagesOf 原样再交 → recorded", async () => {
    const branchGate = gateTool("work", { respectAbort: true })
    let branchTurns = 0
    const lowering = scripted((sid, turn) => {
      if (sid === MAIN)
        return pick(
          [
            { drafts: [callTool("f1", FORK_TOOL_NAME, { task: "do x" })] },
            { drafts: [say("forked")] },
            // 被停分支的回复进来之后：带首尾空格的 branch 入参也认得
            {
              drafts: [
                callTool("s1", BRANCH_SEND_TOOL_NAME, { branch: ` ${BRANCH} `, message: "try again" }),
              ],
            },
            { drafts: [say("sent")] },
          ],
          turn,
        )
      branchTurns++
      return turn === 0 || turn === 1
        ? { drafts: [callTool(`w${turn}`, "work", {})] }
        : { drafts: [say("done")] }
    })
    const h = host(lowering, [branchGate.tool])
    await (await h.post({ sessionId: MAIN, input: "go" })).text()
    await branchGate.entered(1)
    expect((await h.stop(BRANCH)).status).toBe("stopping")
    // 停止的回复投回主会话 → 主会话被叫醒、发 branch_send → 分支被叫醒、再次停在 work 上
    await branchGate.entered(2)
    // 停止的回复已投回主会话（主会话跑完 → 叫醒），主会话下一轮发了 branch_send
    expect((await bySource(h.log, MAIN, BRANCH_REPLY_SOURCE)).map(textOf)).toEqual([
      `Branch "${BRANCH}" was stopped by the user before finishing. It did not fail; the user chose to stop it. The user's intent may have changed; confirm it with the user before continuing.`,
    ])
    const send = h.submits.find((s) => s.input.sessionId === BRANCH && s.input.drafts.length > 0)
    expect(send?.input.wake).toBe("always")
    expect(send?.outcome.status).toBe("started")
    expect(await bySource(h.log, BRANCH, BRANCH_MESSAGE_SOURCE)).toHaveLength(1)

    // branch_send 叫醒的 run 停在 work 上：用户再停止
    expect((await h.stop(BRANCH)).status).toBe("stopping")
    await h.settle()
    expect(await statusOf(h.log, BRANCH)).toMatchObject({ state: "paused", stopped: true })
    // 被停过的分支：起步再交 → recorded、不起 run
    const turnsBefore = branchTurns
    expect((await h.agent.submit({ sessionId: BRANCH, drafts: [], principal: OWNER })).status).toBe(
      "recorded",
    )
    // 按 branchMessagesOf 原样再交（always）→ 已写入、按 auto 判 → recorded、不起 run
    const messages = branchMessagesOf(await raw(h.log, MAIN), BRANCH)
    expect(messages).toHaveLength(1)
    expect(
      (await h.agent.submit({ sessionId: BRANCH, drafts: messages, wake: "always", principal: OWNER }))
        .status,
    ).toBe("recorded")
    expect(branchTurns).toBe(turnsBefore)
    expect(await bySource(h.log, BRANCH, BRANCH_MESSAGE_SOURCE)).toHaveLength(1)
  })

  it("分支起步即被停止（模型一个字都没说）后，再交起步不起 run", async () => {
    // 分支第一次请求模型之前卡住：beforeModel 等到被停止才放手。core 在问模型前再查一次中止（OPT-261208-1），
    // 假模型不看 signal 也不会被问到
    let atStart!: () => void
    const reachedStart = new Promise<void>((r) => {
      atStart = r
    })
    const holdBranch: Socket = {
      name: "hold-branch",
      beforeModel: async (ctx) => {
        if (ctx.session.id !== BRANCH) return undefined
        atStart()
        await new Promise<void>((resolve) => {
          if (ctx.signal?.aborted) resolve()
          else ctx.signal?.addEventListener("abort", () => resolve())
        })
        return undefined
      },
    }
    const lowering = scripted((sid, turn) => {
      if (sid === MAIN)
        return pick(
          [{ drafts: [callTool("f1", FORK_TOOL_NAME, { task: "do x" })] }, { drafts: [say("forked")] }],
          turn,
        )
      return { drafts: [say("should not run")] }
    })
    const h = host(lowering, [], new InMemoryEventLog(), [holdBranch])
    await (await h.post({ sessionId: MAIN, input: "go" })).text()
    await reachedStart
    expect((await h.stop(BRANCH)).status).toBe("stopping")
    await h.settle()
    const branchOutput = async () => (await raw(h.log, BRANCH)).filter((e) => e.type === "core.model_text")
    expect(await statusOf(h.log, BRANCH)).toMatchObject({ state: "paused", stopped: true })
    expect(await branchOutput()).toEqual([])
    const runsBefore = await runsIn(h.log, BRANCH)
    expect((await h.agent.submit({ sessionId: BRANCH, drafts: [], principal: OWNER })).status).toBe(
      "recorded",
    )
    await h.settle()
    expect(await runsIn(h.log, BRANCH)).toBe(runsBefore)
    expect(await branchOutput()).toEqual([])
  })

  it("用户经 HTTP 停在跑的主会话：分支随之连带停（cascade），回复只落盘、不叫醒；主会话下一个 run 看得到这条回复", async () => {
    const branchGate = gateTool("work")
    const mainGate = gateTool("think", { respectAbort: true })
    const lowering = scripted((sid, turn) => {
      if (sid === MAIN)
        return pick(
          [
            { drafts: [callTool("f1", FORK_TOOL_NAME, { task: "do x" })] },
            { drafts: [callTool("t1", "think", {})] },
            { drafts: [say("continuing")] },
          ],
          turn,
        )
      return pick([{ drafts: [callTool("w1", "work", {})] }, { drafts: [say("branch result")] }], turn)
    })
    const h = host(lowering, [branchGate.tool, mainGate.tool])
    const mainStream = h.post({ sessionId: MAIN, input: "go" })
    await mainGate.entered()
    await branchGate.entered()
    expect((await h.stop(MAIN)).status).toBe("stopping")
    await (await mainStream).text()
    expect(await statusOf(h.log, MAIN)).toMatchObject({ state: "paused", stopped: true, stoppedBy: "user" })
    // onStop 连带停了分支（by cascade），分支收尾在 work 之后
    expect(h.stops).toEqual([{ sessionId: BRANCH, by: "cascade" }])
    const mainRequests = lowering.requests.filter((r) => r.events[0]?.sessionId === MAIN).length
    branchGate.release()
    await h.settle()
    expect(await statusOf(h.log, BRANCH)).toMatchObject({
      state: "paused",
      stopped: true,
      stoppedBy: "cascade",
    })
    const delivery = h.submits.find((s) => s.input.sessionId === MAIN)
    expect(delivery?.input.wake).toBe("never")
    expect(delivery?.outcome.status).toBe("recorded")
    expect(lowering.requests.filter((r) => r.events[0]?.sessionId === MAIN)).toHaveLength(mainRequests)
    await (await h.post({ sessionId: MAIN, input: "continue" })).text()
    expect(lastRequestText(lowering, MAIN)).toContain(
      `Branch "${BRANCH}" was stopped together with this session when the user stopped the session. It did not fail. branch_send wakes it to continue from where it stopped.`,
    )
  })

  it("进程死在 branch_send 草稿还在信箱里：新 handler 按 recoverBranch 恢复，分支里有且只有一条该消息", async () => {
    const log = new InMemoryEventLog()
    // ② 分支第 1 轮调一件不可重放、永不放行的闸门工具；主会话在 fork 与 branch_send 之间等"分支已进入闸门"
    const stuck = gateTool("stuck", { replayable: false })
    const waitBranch: Tool = {
      name: "wait_branch",
      description: "",
      inputSchema: { type: "object" },
      risk: "low",
      execute: async () => {
        await stuck.entered()
        return "branch is busy"
      },
    }
    const oldLowering = scripted((sid, turn) =>
      sid === MAIN
        ? pick(
            [
              { drafts: [callTool("f1", FORK_TOOL_NAME, { task: "do x" })] },
              { drafts: [callTool("w1", "wait_branch", {})] },
              { drafts: [callTool("s1", BRANCH_SEND_TOOL_NAME, { branch: BRANCH, message: "also y" })] },
              { drafts: [say("main done")] },
            ],
            turn,
          )
        : { drafts: [callTool(`g${turn}`, "stuck", {})] },
    )
    const old = host(oldLowering, [stuck.tool, waitBranch], log)
    await (await old.post({ sessionId: MAIN, input: "go" })).text()
    const send = old.submits.find((s) => s.input.sessionId === BRANCH && s.input.drafts.length > 0)
    expect(send?.outcome.status).toBe("queued")
    // ③ 丢掉旧 handler 前：分支时间线里还没有这条消息，旧 written 还没落定
    expect(await bySource(log, BRANCH, BRANCH_MESSAGE_SOURCE)).toEqual([])
    if (send?.outcome.status !== "queued") throw new Error("expected queued")
    const settled = await Promise.race([
      send.outcome.written.then(() => true),
      new Promise((r) => setTimeout(() => r(false), 10)),
    ])
    expect(settled).toBe(false)

    // ④ 新 handler：新的 runs、共用同一存储；开机对登记过的分支调 recoverBranch
    const newLowering = scripted((sid) => ({ drafts: [say(sid === MAIN ? "main again" : "branch resumed")] }))
    const fresh = host(newLowering, [stuck.tool, waitBranch], log)
    for (const branch of old.records.values()) fresh.records.set(branch.id, branch)
    await recoverBranches(
      fresh.agentFor,
      log,
      fresh.records.values(),
      fresh.retryLater,
      (m) => void fresh.warnings.push(m),
    )
    await fresh.settle()
    expect(fresh.warnings).toEqual([])
    const delivered = await bySource(log, BRANCH, BRANCH_MESSAGE_SOURCE)
    expect(delivered).toHaveLength(1)
    expect(textOf(delivered[0])).toContain("also y")
    // 闸门工具落"结果未知"、不重放；分支结束后回复照常投回
    expect(await statusOf(log, BRANCH)).toMatchObject({ state: "done" })
    expect((await bySource(log, MAIN, BRANCH_REPLY_SOURCE)).map(textOf)).toEqual([
      `Reply from branch "${BRANCH}":\nbranch resumed`,
    ])
    expect(fresh.retries).toEqual([])
  })

  it("分支已以 done 结束、回复没投回、还有一条没送到的 branch_send：recoverBranch 先投回那次 done 的回复，再叫醒", async () => {
    const log = new InMemoryEventLog()
    const lowering = scripted((sid, turn) =>
      sid === MAIN
        ? pick(
            [
              { drafts: [callTool("f1", FORK_TOOL_NAME, { task: "do x" })] },
              { drafts: [callTool("s1", BRANCH_SEND_TOOL_NAME, { branch: BRANCH, message: "late note" })] },
              { drafts: [say("main done")] },
            ],
            turn,
          )
        : { drafts: [say(`branch ${turn}`)] },
    )
    // 旧进程：分支起步照交，追加消息与投回都"死在半路"（不交）
    const records = new Map<string, BranchRecord>()
    const handler = createAgentHandler(
      {
        log,
        lowering,
        model: MODEL,
        sockets: [
          branches({
            dispatch: async (d) => {
              if (d.kind !== "start") return
              records.set(d.branchSessionId, {
                id: d.branchSessionId,
                parent: d.parentSessionId,
                owner: OWNER,
              })
              await handler.submit({ sessionId: d.branchSessionId, drafts: [], principal: OWNER })
            },
          }),
        ],
      },
      { heartbeatMs: 0, principal: () => OWNER },
    )
    await (
      await handler(
        new Request("http://test/agent", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ sessionId: MAIN, input: "go" }),
        }),
      )
    ).text()
    // 等分支名额收尾（它由 dispatch 里的 submit 起，不在 POST 的流里）
    for (let i = 0; i < 200 && (await statusOf(log, BRANCH)).state !== "done"; i++)
      await new Promise((r) => setTimeout(r, 1))
    const done = await statusOf(log, BRANCH)
    expect(done).toMatchObject({ state: "done" })
    if (done.state !== "done") return
    expect(await bySource(log, MAIN, BRANCH_REPLY_SOURCE)).toEqual([])

    const fresh = host(
      scripted((sid) => ({ drafts: [say(sid === MAIN ? "main again" : "branch after note")] })),
      [],
      log,
    )
    for (const branch of records.values()) {
      fresh.records.set(branch.id, branch)
      await recoverBranch(fresh.agentFor, log, branch, fresh.retryLater)
    }
    await fresh.settle()
    const replies = await bySource(log, MAIN, BRANCH_REPLY_SOURCE)
    expect(replies[0]?.provenance?.ref).toBe(`${BRANCH}#${done.seq}`)
    expect(textOf(replies[0])).toBe(`Reply from branch "${BRANCH}":\nbranch 0`)
    // 随后追加消息叫醒了分支，它的新回复也投回了
    expect(await bySource(log, BRANCH, BRANCH_MESSAGE_SOURCE)).toHaveLength(1)
    expect(replies.map(textOf).at(-1)).toBe(`Reply from branch "${BRANCH}":\nbranch after note`)
  })

  it("主人格 branch_stop 停稳：结果回在调用里，主会话不多一条投回、不被叫醒；分支记 stoppedBy parent", async () => {
    const branchGate = gateTool("work", { respectAbort: true })
    const lowering = scripted((sid, turn) =>
      sid === MAIN
        ? pick(
            [
              { drafts: [callTool("f1", FORK_TOOL_NAME, { task: "do x" })] },
              { drafts: [say("forked")] },
              { drafts: [callTool("k1", BRANCH_STOP_TOOL_NAME, { branch: BRANCH, note: "plan changed" })] },
              { drafts: [say("stopped it")] },
            ],
            turn,
          )
        : { drafts: [callTool(`w${turn}`, "work", {})] },
    )
    const h = host(lowering, [branchGate.tool])
    await (await h.post({ sessionId: MAIN, input: "go" })).text()
    await branchGate.entered()
    await (await h.post({ sessionId: MAIN, input: "never mind, do y instead" })).text()
    await h.settle()
    expect(h.stops).toEqual([{ sessionId: BRANCH, by: "parent" }])
    expect(await statusOf(h.log, BRANCH)).toMatchObject({ stopped: true, stoppedBy: "parent" })
    const result = (await raw(h.log, MAIN)).find(
      (e) => e.type === "core.tool_result" && (e.payload as { toolCallId?: string }).toolCallId === "k1",
    )
    expect(textOf(result)).toBe(
      `Stopped branch "${BRANCH}". Anything it already did stays done; branch_send wakes it again if you change your mind.`,
    )
    expect(await bySource(h.log, MAIN, BRANCH_REPLY_SOURCE)).toEqual([])
    expect(h.submits.filter((x) => x.input.sessionId === MAIN)).toEqual([])
    expect(lowering.requests.filter((r) => r.events[0]?.sessionId === MAIN)).toHaveLength(4)
  })

  it("branch_stop 等不到停稳：先回'已要求停止'，分支停稳后 afterLate 只落盘地补投一条，主会话不被叫醒", async () => {
    const branchGate = gateTool("work")
    const lowering = scripted((sid, turn) =>
      sid === MAIN
        ? pick(
            [
              { drafts: [callTool("f1", FORK_TOOL_NAME, { task: "do x" })] },
              { drafts: [say("forked")] },
              { drafts: [callTool("k1", BRANCH_STOP_TOOL_NAME, { branch: BRANCH })] },
              { drafts: [say("asked it to stop")] },
            ],
            turn,
          )
        : { drafts: [callTool(`w${turn}`, "work", {})] },
    )
    const h = host(lowering, [branchGate.tool], new InMemoryEventLog(), [], { stopWaitMs: 5 })
    await (await h.post({ sessionId: MAIN, input: "go" })).text()
    await branchGate.entered()
    await (await h.post({ sessionId: MAIN, input: "drop it" })).text()
    const result = (await raw(h.log, MAIN)).find(
      (e) => e.type === "core.tool_result" && (e.payload as { toolCallId?: string }).toolCallId === "k1",
    )
    expect(textOf(result)).toBe(
      `Asked branch "${BRANCH}" to stop; it stops after its current step. Anything it already did stays done; branch_send wakes it again if you change your mind.`,
    )
    const mainRequests = lowering.requests.filter((r) => r.events[0]?.sessionId === MAIN).length
    branchGate.release()
    await h.settle()
    await new Promise((r) => setTimeout(r, 5))
    const replies = await bySource(h.log, MAIN, BRANCH_REPLY_SOURCE)
    expect(replies.map(textOf)).toEqual([
      `Branch "${BRANCH}" was stopped at your request (branch_stop) before finishing.`,
    ])
    expect(h.submits.find((x) => x.input.sessionId === MAIN)?.input.wake).toBe("never")
    expect(lowering.requests.filter((r) => r.events[0]?.sessionId === MAIN)).toHaveLength(mainRequests)
  })

  it("对用户停过的分支 branch_stop：空操作，结果照用户停的口径、不提可唤醒", async () => {
    const branchGate = gateTool("work", { respectAbort: true })
    const lowering = scripted((sid, turn) =>
      sid === MAIN
        ? pick(
            [
              { drafts: [callTool("f1", FORK_TOOL_NAME, { task: "do x" })] },
              { drafts: [say("forked")] },
              // 用户停分支的回复叫醒了主会话，它这一轮去停那个分支
              { drafts: [callTool("k1", BRANCH_STOP_TOOL_NAME, { branch: BRANCH })] },
              { drafts: [say("ok")] },
            ],
            turn,
          )
        : { drafts: [callTool(`w${turn}`, "work", {})] },
    )
    const h = host(lowering, [branchGate.tool])
    await (await h.post({ sessionId: MAIN, input: "go" })).text()
    await branchGate.entered()
    expect((await h.stop(BRANCH)).status).toBe("stopping")
    await h.settle()
    const result = (await raw(h.log, MAIN)).find(
      (e) => e.type === "core.tool_result" && (e.payload as { toolCallId?: string }).toolCallId === "k1",
    )
    expect(textOf(result)).toBe(
      `Branch "${BRANCH}" was stopped by the user before finishing. It did not fail; the user chose to stop it. The user's intent may have changed; confirm it with the user before continuing. Nothing more to stop.`,
    )
    expect(textOf(result)).not.toMatch(/wake|branch_send/)
    expect(await statusOf(h.log, BRANCH)).toMatchObject({ stoppedBy: "user" })
  })

  it("用户经 HTTP 停空闲（done）的主会话、分支在后台跑：同样连带，回复只落盘，模型请求数不变；onStop 的 promise 交给 waitUntil", async () => {
    const branchGate = gateTool("work", { respectAbort: true })
    const lowering = scripted((sid, turn) =>
      sid === MAIN
        ? pick(
            [{ drafts: [callTool("f1", FORK_TOOL_NAME, { task: "do x" })] }, { drafts: [say("forked")] }],
            turn,
          )
        : { drafts: [callTool(`w${turn}`, "work", {})] },
    )
    const h = host(lowering, [branchGate.tool])
    await (await h.post({ sessionId: MAIN, input: "go" })).text()
    await branchGate.entered()
    expect(await statusOf(h.log, MAIN)).toMatchObject({ state: "done" })
    const requests = lowering.requests.length
    const waited: Promise<unknown>[] = []
    expect((await h.stop(MAIN, { waitUntil: (p) => void waited.push(p) })).status).toBe("idle")
    // 空闲停止不起收尾名额：交给 waitUntil 的只有 onStop 那一个
    expect(waited).toHaveLength(1)
    await Promise.all(waited)
    await h.settle()
    expect(h.stops).toEqual([{ sessionId: BRANCH, by: "cascade" }])
    expect(await statusOf(h.log, MAIN)).toMatchObject({ state: "done" })
    expect((await bySource(h.log, MAIN, BRANCH_REPLY_SOURCE)).map(textOf)).toEqual([
      `Branch "${BRANCH}" was stopped together with this session when the user stopped the session. It did not fail. branch_send wakes it to continue from where it stopped.`,
    ])
    expect(lowering.requests).toHaveLength(requests)
  })

  it("cascadeStop：只连带用户的停止，主会话没停成（busy）不连带", async () => {
    const stopped: StopInput[] = []
    const fake: KindAgent = {
      submit: async () => ({ status: "recorded", sessionId: "x" }),
      stop: async (input) => {
        stopped.push(input)
        return { status: "idle", sessionId: input.sessionId, settled: Promise.resolve() }
      },
      handler: async () => new Response(null),
    }
    const onStop = cascadeStop(
      () => fake,
      () => [{ id: BRANCH, parent: MAIN }],
      () => {},
    )
    await onStop({ sessionId: MAIN, by: "user", status: "busy" })
    await onStop({ sessionId: MAIN, by: "parent", status: "stopping" })
    await onStop({ sessionId: MAIN, by: "cascade", status: "stopping" })
    expect(stopped).toEqual([])
    await onStop({ sessionId: MAIN, by: "user", status: "idle" })
    expect(stopped).toEqual([{ sessionId: BRANCH, by: "cascade" }])
  })

  it("cascadeStop：一条分支 stop 抛错或 busy 不挡其余照停，经告警出口记下、不重试", async () => {
    const stopped: string[] = []
    const warnings: string[] = []
    const fake: KindAgent = {
      submit: async () => ({ status: "recorded", sessionId: "x" }),
      stop: async (input) => {
        stopped.push(input.sessionId)
        if (input.sessionId === "b1") throw new Error("store down")
        if (input.sessionId === "b2") return { status: "busy", sessionId: "b2", reason: "other_instance" }
        return { status: "idle", sessionId: input.sessionId, settled: Promise.resolve() }
      },
      handler: async () => new Response(null),
    }
    const onStop = cascadeStop(
      () => fake,
      () => ["b1", "b2", "b3"].map((id) => ({ id, parent: MAIN })),
      (m) => void warnings.push(m),
    )
    await onStop({ sessionId: MAIN, by: "user", status: "stopping" })
    expect(stopped).toEqual(["b1", "b2", "b3"])
    expect(warnings).toEqual([
      "cascade stop of branch b1 failed: store down",
      "cascade stop of branch b2: busy (other_instance)",
    ])
  })

  it("delegate 到另一类 agent（共用 store 与 runs）：按那一类的定义跑，回复投回；登记带 agentKind", async () => {
    const lowering = scripted((sid, turn) =>
      sid === MAIN
        ? pick(
            [
              { drafts: [callTool("d1", DELEGATE_TOOL_NAME, { task: "review the plan", to: "reviewer" })] },
              { drafts: [say("delegated")] },
              { drafts: [say("thanks")] },
            ],
            turn,
          )
        : { drafts: [say("85% off stacks below the floor")] },
    )
    const DELEGATED = `${MAIN}/fork/d1`
    const h = host(lowering, [], new InMemoryEventLog(), [], {
      kinds: { reviewer: { description: "knows the project's rules; none of this conversation." } },
    })
    await (await h.post({ sessionId: MAIN, input: "check my plan" })).text()
    await h.settle()
    expect(h.records.get(DELEGATED)).toEqual({
      id: DELEGATED,
      parent: MAIN,
      owner: OWNER,
      agentKind: "reviewer",
    })
    const branchRequest = lowering.requests.find((r) => r.events[0]?.sessionId === DELEGATED)
    expect(branchRequest?.systemPrompt).toBe("You are the reviewer.")
    // 子代理只看到任务，看不到主会话
    expect(branchRequest?.events.map(textOf).join("\n")).not.toContain("check my plan")
    expect((await bySource(h.log, MAIN, BRANCH_REPLY_SOURCE)).map(textOf)).toEqual([
      `Reply from branch "${DELEGATED}":\n85% off stacks below the floor`,
    ])
  })

  it("子代理分支首跑前被停（起步 submit 回 busy 在退避中）：补记停止，退避重交不再拉起", async () => {
    const inner = new InMemoryRunRegistry()
    let blocked = true
    const DELEGATED = `${MAIN}/fork/d1`
    // 分支会话被"别的实例"占着：起步 submit 回 busy，进 retryLater
    const runs: RunRegistry = {
      get: (id) => inner.get(id),
      create: async (id, c) => {
        if (blocked && id === DELEGATED) throw new RunConflictError(id, "lease")
        return inner.create(id, c)
      },
    }
    const lowering = scripted((sid, turn) =>
      sid === MAIN
        ? pick(
            [
              { drafts: [callTool("d1", DELEGATE_TOOL_NAME, { task: "review", to: "reviewer" })] },
              { drafts: [say("delegated")] },
            ],
            turn,
          )
        : { drafts: [say("should not run")] },
    )
    const h = host(lowering, [], new InMemoryEventLog(), [], {
      kinds: { reviewer: { description: "reviews things." } },
      runs,
    })
    await (await h.post({ sessionId: MAIN, input: "go" })).text()
    expect(h.retries).toHaveLength(1)
    blocked = false
    // 用户经 HTTP 停这个分支（路由到 reviewer 的 handler）：从没跑过却有任务 → 补记 run_paused(stopped)
    expect((await h.stop(DELEGATED)).status).toBe("stopping")
    await h.settle()
    expect(await statusOf(h.log, DELEGATED)).toMatchObject({
      state: "paused",
      stopped: true,
      stoppedBy: "user",
    })
    // 退避到点重交起步：只落盘、不起 run
    for (const again of h.retries.splice(0)) await again()
    await h.settle()
    expect(lowering.requests.filter((r) => r.events[0]?.sessionId === DELEGATED)).toEqual([])
  })

  it("子代理分支等审批：经 HTTP 路由到该类 handler 交结论成功（交给主 handler 会配置不符）；人附的意见只落盘地同步给主会话，重交不重复", async () => {
    const sendEmail: Tool = {
      name: "send_email",
      description: "",
      inputSchema: { type: "object" },
      needsApproval: true,
      execute: () => "sent",
    }
    const DELEGATED = `${MAIN}/fork/d1`
    const lowering = scripted((sid, turn) =>
      sid === MAIN
        ? pick(
            [
              { drafts: [callTool("d1", DELEGATE_TOOL_NAME, { task: "email the list", to: "mailer" })] },
              { drafts: [say("delegated")] },
              { drafts: [say("noted")] },
            ],
            turn,
          )
        : pick([{ drafts: [callTool("e1", "send_email", {})] }, { drafts: [say("not sending")] }], turn),
    )
    const h = host(lowering, [], new InMemoryEventLog(), [], {
      kinds: { mailer: { description: "sends emails.", tools: [sendEmail] } },
    })
    await (await h.post({ sessionId: MAIN, input: "go" })).text()
    await h.settle()
    // 等审批：不投回
    expect(await statusOf(h.log, DELEGATED)).toMatchObject({ state: "paused", reason: "approval" })
    expect(await bySource(h.log, MAIN, BRANCH_REPLY_SOURCE)).toEqual([])
    const paused = (await raw(h.log, DELEGATED)).filter((e) => e.type === "core.run_paused").at(-1)
    const state = (paused?.payload as { state?: unknown } | undefined)?.state
    const decisions = [{ toolCallId: "e1", approved: false, by: "alice", reason: "以后别群发" }]
    // 交给主 agent 的 handler：续跑状态是 mailer 那一类签的，配置不符
    const wrong = await h.handler(
      new Request("http://test/agent", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sessionId: DELEGATED, resume: state, decisions }),
      }),
    )
    expect(wrong.status).toBe(409)
    expect(await wrong.json()).toMatchObject({ error: "config_mismatch" })
    // 经按类路由：成功
    const res = await h.post({ sessionId: DELEGATED, resume: state, decisions })
    expect(res.status).toBe(200)
    await res.text()
    await h.settle()
    const comments = await bySource(h.log, MAIN, BRANCH_APPROVAL_COMMENT_SOURCE)
    expect(comments.map(textOf)).toEqual([
      `[The user denied branch "${DELEGATED}"'s request to call send_email and commented: "以后别群发" The branch has received this comment and is handling it.]`,
    ])
    expect(
      h.submits.find((x) =>
        x.input.drafts.some((d) => d.provenance?.source === BRANCH_APPROVAL_COMMENT_SOURCE),
      )?.input.wake,
    ).toBe("never")
    // 意见先于分支的回复进主会话
    const main = await raw(h.log, MAIN)
    const at = (source: string) => main.findIndex((e) => e.provenance?.source === source)
    expect(at(BRANCH_APPROVAL_COMMENT_SOURCE)).toBeLessThan(at(BRANCH_REPLY_SOURCE))
    // 开机恢复把意见再交一遍：按 provenance 查重，不重复写
    const branch = h.records.get(DELEGATED)
    if (!branch) throw new Error("branch not registered")
    await recoverBranch(h.agentFor, h.log, branch, h.retryLater)
    await h.settle()
    expect(await bySource(h.log, MAIN, BRANCH_APPROVAL_COMMENT_SOURCE)).toHaveLength(1)
  })

  // ---- 委派时指定模型 ----

  /** 各会话实际用过的模型 id（run 起步签进 configHash 的那份定义；从降级层请求读） */
  const modelsUsed = (lowering: ScriptedLowering, sessionId: string) => [
    ...new Set(lowering.requests.filter((r) => r.events[0]?.sessionId === sessionId).map((r) => r.model.id)),
  ]
  const approvalTool: Tool = {
    name: "send_email",
    description: "",
    inputSchema: { type: "object" },
    needsApproval: true,
    execute: () => "sent",
  }
  /** 主会话同一轮派两个 mailer：d1 指定 strong、d2 不指定；两个分支都停在审批 */
  const twoMailers = (sid: string, turn: number) =>
    sid === MAIN
      ? pick(
          [
            {
              drafts: [
                callTool("d1", DELEGATE_TOOL_NAME, { task: "mail a", to: "mailer", model: "strong" }),
                callTool("d2", DELEGATE_TOOL_NAME, { task: "mail b", to: "mailer" }),
              ],
            },
            { drafts: [say("delegated")] },
          ],
          turn,
        )
      : pick([{ drafts: [callTool("e1", "send_email", {})] }, { drafts: [say(`done ${sid}`)] }], turn)
  const D1 = `${MAIN}/fork/d1`
  const D2 = `${MAIN}/fork/d2`
  const MAILER = { mailer: { description: "sends emails.", tools: [approvalTool] } }
  const STRONG = { strong: "strong-model" }
  const pausedState = async (log: EventLog, sid: string) => {
    const paused = (await raw(log, sid)).filter((e) => e.type === "core.run_paused").at(-1)
    return (paused?.payload as { state?: unknown } | undefined)?.state
  }

  it("指定模型的分支由那份 agent 跑、没指定的用类自己的模型；停在审批时经 HTTP 批准能续跑，只按类路由会配置不符", async () => {
    const lowering = scripted(twoMailers)
    const h = host(lowering, [], new InMemoryEventLog(), [], { kinds: MAILER, models: STRONG })
    await (await h.post({ sessionId: MAIN, input: "go" })).text()
    await h.settle()
    expect(h.records.get(D1)).toMatchObject({ agentKind: "mailer", model: "strong" })
    expect(h.records.get(D2)).not.toHaveProperty("model")
    expect(modelsUsed(lowering, D1)).toEqual(["strong-model"])
    expect(modelsUsed(lowering, D2)).toEqual([MODEL.id])

    const body = {
      sessionId: D1,
      resume: await pausedState(h.log, D1),
      decisions: [{ toolCallId: "e1", approved: true, by: "alice" }],
    }
    const request = () =>
      new Request("http://test/agent", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      })
    const wrong = await h.agentFor("mailer").handler(request())
    expect(wrong.status).toBe(409)
    expect(await wrong.json()).toMatchObject({ error: "config_mismatch" })
    const res = await h.post(body)
    expect(res.status).toBe(200)
    await res.text()
    await h.settle()
    expect(await statusOf(h.log, D1)).toMatchObject({ state: "done" })
    expect(modelsUsed(lowering, D1)).toEqual(["strong-model"])
  })

  it("主会话停止：指定了模型的分支也被连带停找到（交给跑它的那份 agent）", async () => {
    const gate = gateTool("work", { respectAbort: true })
    const lowering = scripted((sid, turn) =>
      sid === MAIN
        ? pick(
            [
              {
                drafts: [callTool("d1", DELEGATE_TOOL_NAME, { task: "a", to: "worker", model: "strong" })],
              },
              { drafts: [say("delegated")] },
            ],
            turn,
          )
        : { drafts: [callTool(`w${turn}`, "work", {})] },
    )
    const h = host(lowering, [], new InMemoryEventLog(), [], {
      kinds: { worker: { description: "works.", tools: [gate.tool] } },
      models: STRONG,
    })
    const asked: [string | undefined, string | undefined][] = []
    await (await h.post({ sessionId: MAIN, input: "go" })).text()
    await gate.entered()
    await h.stop(MAIN)
    await h.settle()
    expect(h.stops).toEqual([{ sessionId: D1, by: "cascade" }])
    expect(await statusOf(h.log, D1)).toMatchObject({ stopped: true, stoppedBy: "cascade" })
    // 连带停按登记的（类, 模型）取 agent
    await cascadeStop(
      (kind, model) => {
        asked.push([kind, model])
        return h.agentFor(kind, model)
      },
      () => [...h.records.values()],
      () => {},
    )({ sessionId: MAIN, by: "user", status: "idle" })
    expect(asked).toEqual([["worker", "strong"]])
  })

  it("开机恢复：仍用开它时的模型（别名已从名册拿掉也认）；一个分支取不到 agent 只告警、排在后面的照常恢复", async () => {
    const log = new InMemoryEventLog()
    // 旧进程：两个分支写了任务、登记了，起步都"死在半路"
    const records: BranchRecord[] = []
    const oldHandler = createAgentHandler(
      {
        log,
        model: MODEL,
        lowering: scripted((_sid, turn) =>
          pick(
            [
              {
                drafts: ["gone", "strong"].map((model, i) =>
                  callTool(`d${i + 1}`, DELEGATE_TOOL_NAME, { task: "t", to: "helper", model }),
                ),
              },
              { drafts: [say("delegated")] },
            ],
            turn,
          ),
        ),
        sockets: [
          branches({
            dispatch: (d) =>
              void records.push({
                id: d.branchSessionId,
                parent: d.parentSessionId,
                owner: OWNER,
                ...(d.agentKind ? { agentKind: d.agentKind } : {}),
                ...(d.model ? { model: d.model } : {}),
              }),
            kinds: { helper: "helps." },
            models: { gone: "g", strong: "s" },
          }),
        ],
      },
      { heartbeatMs: 0, principal: () => OWNER },
    )
    await (
      await oldHandler(
        new Request("http://test/agent", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ sessionId: MAIN, input: "go" }),
        }),
      )
    ).text()
    expect(records.map((r) => r.model)).toEqual(["gone", "strong"])

    // 新进程：名册换了；strong 不再提供但仍认得，gone 彻底没了
    const lowering = scripted((sid) => ({ drafts: [say(sid === MAIN ? "noted" : "helped")] }))
    const fresh = host(lowering, [], log, [], {
      kinds: { helper: { description: "helps." } },
      models: { other: "other-model" },
      retired: STRONG,
    })
    for (const branch of records) fresh.records.set(branch.id, branch)
    await recoverBranches(fresh.agentFor, log, records, fresh.retryLater, (m) => void fresh.warnings.push(m))
    await fresh.settle()
    expect(fresh.warnings).toEqual([
      `recovery of branch ${D1} failed: no agent for kind helper on model gone`,
    ])
    expect(modelsUsed(lowering, D1)).toEqual([])
    expect(modelsUsed(lowering, D2)).toEqual(["strong-model"])
    expect(await statusOf(log, D2)).toMatchObject({ state: "done" })
  })

  it("branchStop：按（类, 模型）取 agent 去停", async () => {
    const asked: [string | undefined, string | undefined][] = []
    const fake: KindAgent = {
      submit: async () => ({ status: "recorded", sessionId: D1 }),
      stop: async ({ sessionId }) => ({ status: "idle", sessionId, settled: Promise.resolve() }),
      handler: async () => new Response(null),
    }
    const stop = branchStop(
      (kind, model) => {
        asked.push([kind, model])
        return fake
      },
      new InMemoryEventLog(),
      () => undefined,
      () => {},
    )
    const target = { parentSessionId: MAIN, branchSessionId: D1, toolCallId: "k1", deliveryId: `${MAIN}/k1` }
    await stop({ ...target, agentKind: "mailer", model: "strong" })
    await stop({ ...target, agentKind: "mailer" })
    expect(asked).toEqual([
      ["mailer", "strong"],
      ["mailer", undefined],
    ])
  })

  it("branchDispatch：取不到 agent 时抛错且不登记——模型被告知没开成，开机恢复不会再把它拉起", async () => {
    const registered: BranchRecord[] = []
    const dispatch = branchDispatch(
      () => {
        throw new Error("model retired")
      },
      (b) => void registered.push(b),
      () => OWNER,
      () => {},
    )
    await expect(
      Promise.resolve(
        dispatch({
          kind: "start",
          parentSessionId: MAIN,
          branchSessionId: D1,
          toolCallId: "d1",
          atSeq: 0,
          agentKind: "mailer",
          model: "strong",
          deliveryId: `${MAIN}/d1`,
        }),
      ),
    ).rejects.toThrow("model retired")
    expect(registered).toEqual([])
  })

  it("策略拒绝（approval 模块，actor system）与 isPersonDecision 滤掉的结论不产生意见", async () => {
    const deploy: Tool = {
      name: "deploy",
      description: "",
      inputSchema: { type: "object" },
      execute: () => "ok",
    }
    const DELEGATED = `${MAIN}/fork/d1`
    const lowering = scripted((sid, turn) =>
      sid === MAIN
        ? pick(
            [
              { drafts: [callTool("d1", DELEGATE_TOOL_NAME, { task: "deploy", to: "ops" })] },
              { drafts: [say("delegated")] },
              { drafts: [say("noted")] },
            ],
            turn,
          )
        : pick([{ drafts: [callTool("p1", "deploy", {})] }, { drafts: [say("blocked")] }], turn),
    )
    const h = host(lowering, [], new InMemoryEventLog(), [], {
      kinds: {
        ops: { description: "runs deploys.", tools: [deploy], sockets: [approval({ unmatched: "deny" })] },
      },
    })
    await (await h.post({ sessionId: MAIN, input: "go" })).text()
    await h.settle()
    expect(
      (await raw(h.log, DELEGATED)).some((e) => e.type === "core.approval_decision" && e.actor === "system"),
    ).toBe(true)
    expect(await bySource(h.log, MAIN, BRANCH_APPROVAL_COMMENT_SOURCE)).toEqual([])
    // isPersonDecision：宿主的计时拒绝（by timer:*）不算人的意见
    const comments = branchApprovalCommentsOf([
      {
        id: "a",
        sessionId: DELEGATED,
        seq: 1,
        at: 1,
        type: "core.user_message",
        schemaVersion: 2,
        actor: "model",
        trust: "model",
        provenance: { source: "fork.task", ref: MAIN },
        payload: { content: [] },
      },
      {
        id: "b",
        sessionId: DELEGATED,
        seq: 2,
        at: 2,
        type: "core.approval_decision",
        schemaVersion: 1,
        actor: "host",
        trust: "principal",
        payload: { toolCallId: "x", approved: false, by: "timer:ttl", reason: "no answer in 1h" },
      },
    ])
    expect(comments.filter((c) => !c.by.startsWith("timer:"))).toEqual([])
    expect(approvalCommentDraft(DELEGATED, comments[0] as (typeof comments)[number]).provenance.ref).toBe(
      `${DELEGATED}#2`,
    )
  })

  it("branchReplyDraft 的 ref 带分支 id 与结局 seq", () => {
    expect(branchReplyDraft(BRANCH, { status: "done", seq: 3, text: "x" }).provenance).toEqual({
      source: BRANCH_REPLY_SOURCE,
      ref: `${BRANCH}#3`,
    })
    expect(branchReplyOf([])).toEqual({ status: "unknown" })
  })
})
