/**
 * forks 的 handler 宿主接线配方（brain README "Forks"）的可执行版本（异步分支 fork 方案第二节「Staffcraft 形状的写法」、第五节「配方」）。
 * 配方本体与 README 逐字一致，由结构守门 scripts/structure/readme-recipes.test.ts 机械比对。
 * brain 不能依赖 agent 包：测试里把 `createAgentHandler(def)` 的返回值命名为 `agent`，配方块里的 `agent.submit(...)` 因此逐字一致。
 */
import {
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
} from "@reinsjs/core"
import { callTool, ScriptedLowering, type ScriptedTurn, say } from "@reinsjs/core/testing"
import {
  type AgentHandlerWithSubmit,
  createAgentHandler,
  type HandlerOptions,
  InMemoryRunRegistry,
  type SubmitInput,
  type SubmitOutcome,
} from "@reinsjs/server"
import { describe, expect, it } from "vitest"
import { type ForksOptions, forks } from "./forks.js"
import { branchReplyDraft, branchReplyOf, forkMessagesOf } from "./reply.js"
import { FORK_MESSAGE_SOURCE, FORK_REPLY_SOURCE, FORK_SEND_TOOL_NAME, FORK_TOOL_NAME } from "./rules.js"

// ---- 配方本体 fork-host（handler 宿主的 forks 接线）----
type Submitter = Pick<AgentHandlerWithSubmit, "submit">
type RetryLater = (again: () => Promise<void>) => void
interface BranchRecord {
  id: string
  parent: string
  owner?: Principal
}

/** 交一次；busy 或没写进去就交给 retryLater 稍后（退避）原样再交。只 await submit() 本身，dispatch 与 onEvent 里都能调 */
async function submitOrRetry(agent: Submitter, input: SubmitInput, retryLater: RetryLater): Promise<void> {
  const again = () => submitOrRetry(agent, input, retryLater)
  const outcome = await agent.submit(input)
  if (outcome.status === "busy") retryLater(again)
  else if (outcome.status !== "recorded") void outcome.written.then((ok) => ok || retryLater(again))
}

/** forks({ dispatch }) 的实现：登记分支；分支以主会话的主人执行；起步只叫醒（缺省 auto），追加消息用 always */
function forkDispatch(
  agent: Submitter,
  register: (branch: BranchRecord) => void | Promise<void>,
  ownerOf: (sessionId: string) => Principal | undefined,
  retryLater: RetryLater,
): ForksOptions["dispatch"] {
  return async (d) => {
    const owner = ownerOf(d.parentSessionId)
    const as = owner ? { principal: owner } : {}
    if (d.kind === "start")
      await register({ id: d.branchSessionId, parent: d.parentSessionId, ...(owner ? { owner } : {}) })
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

async function readRaw(log: EventLog, sessionId: string): Promise<unknown[]> {
  const raw: unknown[] = []
  for await (const event of log.read(sessionId)) raw.push(event)
  return raw
}

/** 分支收尾时投回主会话：还没结束、在等外部答复的不投 */
async function deliverBranchReply(
  agent: Submitter,
  log: EventLog,
  branch: BranchRecord,
  retryLater: RetryLater,
): Promise<void> {
  const reply = branchReplyOf(await readRaw(log, branch.id))
  if (reply.status === "unknown" || (reply.status === "paused" && (reply.awaiting?.length ?? 0) > 0)) return
  const as = branch.owner ? { principal: branch.owner } : {}
  await submitOrRetry(
    agent,
    { sessionId: branch.parent, drafts: [branchReplyDraft(branch.id, reply)], ...as },
    retryLater,
  )
}

/** handler 的 onEvent：分支的 run 收尾（run_ended / run_paused）时投回 */
function forkReplyHook(
  agent: () => Submitter,
  log: EventLog,
  branchOf: (sessionId: string) => BranchRecord | undefined,
  retryLater: RetryLater,
): NonNullable<HandlerOptions["onEvent"]> {
  return async (event, { sessionId }) => {
    const branch = branchOf(sessionId)
    if (branch === undefined) return
    if (event.type === "core.run_ended" || event.type === "core.run_paused")
      await deliverBranchReply(agent(), log, branch, retryLater)
  }
}

/** 只在开机对每个登记过的分支调一次：先按此刻的结局投回，再交起步与追加消息，都有查重兜着 */
async function recoverBranch(
  agent: Submitter,
  log: EventLog,
  branch: BranchRecord,
  retryLater: RetryLater,
): Promise<void> {
  await deliverBranchReply(agent, log, branch, retryLater)
  const as = branch.owner ? { principal: branch.owner } : {}
  await submitOrRetry(agent, { sessionId: branch.id, drafts: [], ...as }, retryLater)
  const messages = forkMessagesOf(await readRaw(log, branch.parent), branch.id)
  if (messages.length > 0)
    await submitOrRetry(agent, { sessionId: branch.id, drafts: messages, wake: "always", ...as }, retryLater)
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

/** 一个 handler 宿主：分支登记表、会话主人表、记下每次 submit 的结局 */
function host(
  lowering: ScriptedLowering,
  tools: Tool[],
  log: EventLog = new InMemoryEventLog(),
  extraSockets: Socket[] = [],
) {
  const branches = new Map<string, BranchRecord>()
  const owners = new Map<string, Principal>([[MAIN, OWNER]])
  const retries: (() => Promise<void>)[] = []
  const retryLater: RetryLater = (again) => void retries.push(again)
  const submits: { input: SubmitInput; outcome: SubmitOutcome }[] = []
  const runs = new InMemoryRunRegistry()
  let handler!: AgentHandlerWithSubmit
  /** 记下结局的 Submitter（配方函数收到的 agent） */
  const agent: Submitter = {
    submit: async (input) => {
      const outcome = await handler.submit(input)
      submits.push({ input, outcome })
      return outcome
    },
  }
  const dispatch = forkDispatch(
    agent,
    (b) => void branches.set(b.id, b),
    (id) => owners.get(id),
    retryLater,
  )
  handler = createAgentHandler(
    { log, lowering, model: MODEL, tools, sockets: [forks({ dispatch }), ...extraSockets] },
    {
      heartbeatMs: 0,
      runs,
      principal: () => OWNER,
      onEvent: forkReplyHook(
        () => agent,
        log,
        (id) => branches.get(id),
        retryLater,
      ),
    },
  )
  /** 等所有名额收尾（含收尾里钩子触发的投回） */
  async function settle(): Promise<void> {
    for (let i = 0; i < 100; i++) {
      await new Promise((r) => setTimeout(r, 0))
      const active = [MAIN, ...branches.keys()].map((id) => runs.get(id)).filter((r) => r !== undefined)
      if (active.length === 0) {
        await new Promise((r) => setTimeout(r, 0))
        if ([MAIN, ...branches.keys()].every((id) => runs.get(id) === undefined)) return
        continue
      }
      await Promise.all(active.map((r) => r.done))
    }
    throw new Error("did not settle")
  }
  const post = (body: Record<string, unknown>) =>
    handler(
      new Request("http://test/agent", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    )
  /** 停止一个会话（回 JSON） */
  const stop = async (sessionId: string) =>
    (await (await post({ sessionId, stop: true })).json()) as { status: string }
  return { log, handler, agent, branches, owners, retries, retryLater, submits, runs, settle, post, stop }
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
const textOf = (e: Event | undefined) =>
  ((e?.payload as { content?: { text?: string }[] } | undefined)?.content ?? [])
    .map((p) => p.text ?? "")
    .join("")
const lastRequestText = (lowering: ScriptedLowering, sessionId: string) =>
  lowering.requests
    .filter((r) => r.events[0]?.sessionId === sessionId)
    .at(-1)
    ?.events.map(textOf)
    .join("\n") ?? ""

describe("README 配方：handler 宿主的 forks 接线", () => {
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
    expect([...h.branches.values()]).toEqual([{ id: BRANCH, parent: MAIN, owner: OWNER }])
    const replies = await bySource(h.log, MAIN, FORK_REPLY_SOURCE)
    expect(replies.map(textOf)).toEqual([`[Reply from branch "${BRANCH}"]\nbranch says 0`])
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
    const branch = h.branches.get(BRANCH)
    if (!branch) throw new Error("branch not registered")
    await deliverBranchReply(h.agent, h.log, branch, h.retryLater)
    await h.settle()
    expect(await bySource(h.log, MAIN, FORK_REPLY_SOURCE)).toHaveLength(1)
  })

  it("分支被停止后再交起步不起 run；fork_send 叫醒它（started），用户再停止后按 forkMessagesOf 原样再交 → recorded", async () => {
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
              drafts: [callTool("s1", FORK_SEND_TOOL_NAME, { branch: ` ${BRANCH} `, message: "try again" })],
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
    // 停止的回复投回主会话 → 主会话被叫醒、发 fork_send → 分支被叫醒、再次停在 work 上
    await branchGate.entered(2)
    // 停止的回复已投回主会话（主会话跑完 → 叫醒），主会话下一轮发了 fork_send
    expect((await bySource(h.log, MAIN, FORK_REPLY_SOURCE)).map(textOf)).toEqual([
      `[Branch "${BRANCH}" was stopped before finishing.]`,
    ])
    const send = h.submits.find((s) => s.input.sessionId === BRANCH && s.input.drafts.length > 0)
    expect(send?.input.wake).toBe("always")
    expect(send?.outcome.status).toBe("started")
    expect(await bySource(h.log, BRANCH, FORK_MESSAGE_SOURCE)).toHaveLength(1)

    // fork_send 叫醒的 run 停在 work 上：用户再停止
    expect((await h.stop(BRANCH)).status).toBe("stopping")
    await h.settle()
    expect(await statusOf(h.log, BRANCH)).toMatchObject({ state: "paused", stopped: true })
    // 被停过的分支：起步再交 → recorded、不起 run
    const turnsBefore = branchTurns
    expect((await h.agent.submit({ sessionId: BRANCH, drafts: [], principal: OWNER })).status).toBe(
      "recorded",
    )
    // 按 forkMessagesOf 原样再交（always）→ 已写入、按 auto 判 → recorded、不起 run
    const messages = forkMessagesOf(await raw(h.log, MAIN), BRANCH)
    expect(messages).toHaveLength(1)
    expect(
      (await h.agent.submit({ sessionId: BRANCH, drafts: messages, wake: "always", principal: OWNER }))
        .status,
    ).toBe("recorded")
    expect(branchTurns).toBe(turnsBefore)
    expect(await bySource(h.log, BRANCH, FORK_MESSAGE_SOURCE)).toHaveLength(1)
  })

  it("分支起步即被停止（模型一个字都没说）后，再交起步不起 run", async () => {
    // 分支第一次请求模型之前卡住：beforeModel 等到被停止才放手。core 在这之后不另查中止，靠降级层把 signal 交给 fetch
    // （已中止的 fetch 立即抛 signal.reason）；假模型不看 signal，这里照真 fetch 的样子在被停后抛出中止
    let atStart!: () => void
    const reachedStart = new Promise<void>((r) => {
      atStart = r
    })
    let stopReason: Error | undefined
    const holdBranch: Socket = {
      name: "hold-branch",
      beforeModel: async (ctx) => {
        if (ctx.session.id !== BRANCH) return undefined
        atStart()
        await new Promise<void>((resolve) => {
          const done = () => {
            stopReason = ctx.signal?.reason as Error
            resolve()
          }
          if (ctx.signal?.aborted) done()
          else ctx.signal?.addEventListener("abort", done)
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
      return stopReason !== undefined
        ? { drafts: [], throws: stopReason }
        : { drafts: [say("should not run")] }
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

  it("主会话被停止时投回 recorded、不起 run；主会话下一个 run 的模型请求里有这条回复", async () => {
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
    expect((await h.stop(MAIN)).status).toBe("stopping")
    await (await mainStream).text()
    expect(await statusOf(h.log, MAIN)).toMatchObject({ state: "paused", stopped: true })
    const mainRequests = lowering.requests.filter((r) => r.events[0]?.sessionId === MAIN).length
    branchGate.release()
    await h.settle()
    const delivery = h.submits.find((s) => s.input.sessionId === MAIN)
    expect(delivery?.outcome.status).toBe("recorded")
    expect(lowering.requests.filter((r) => r.events[0]?.sessionId === MAIN)).toHaveLength(mainRequests)
    await (await h.post({ sessionId: MAIN, input: "what did the branch say?" })).text()
    expect(lastRequestText(lowering, MAIN)).toContain(`[Reply from branch "${BRANCH}"]\nbranch result`)
  })

  it("进程死在 fork_send 草稿还在信箱里：新 handler 按 recoverBranch 恢复，分支里有且只有一条该消息", async () => {
    const log = new InMemoryEventLog()
    // ② 分支第 1 轮调一件不可重放、永不放行的闸门工具；主会话在 fork 与 fork_send 之间等"分支已进入闸门"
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
              { drafts: [callTool("s1", FORK_SEND_TOOL_NAME, { branch: BRANCH, message: "also y" })] },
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
    expect(await bySource(log, BRANCH, FORK_MESSAGE_SOURCE)).toEqual([])
    if (send?.outcome.status !== "queued") throw new Error("expected queued")
    const settled = await Promise.race([
      send.outcome.written.then(() => true),
      new Promise((r) => setTimeout(() => r(false), 10)),
    ])
    expect(settled).toBe(false)

    // ④ 新 handler：新的 runs、共用同一存储；开机对登记过的分支调 recoverBranch
    const newLowering = scripted((sid) => ({ drafts: [say(sid === MAIN ? "main again" : "branch resumed")] }))
    const fresh = host(newLowering, [stuck.tool, waitBranch], log)
    for (const branch of old.branches.values()) fresh.branches.set(branch.id, branch)
    for (const branch of fresh.branches.values())
      await recoverBranch(fresh.agent, log, branch, fresh.retryLater)
    await fresh.settle()
    const delivered = await bySource(log, BRANCH, FORK_MESSAGE_SOURCE)
    expect(delivered).toHaveLength(1)
    expect(textOf(delivered[0])).toContain("also y")
    // 闸门工具落"结果未知"、不重放；分支结束后回复照常投回
    expect(await statusOf(log, BRANCH)).toMatchObject({ state: "done" })
    expect((await bySource(log, MAIN, FORK_REPLY_SOURCE)).map(textOf)).toEqual([
      `[Reply from branch "${BRANCH}"]\nbranch resumed`,
    ])
    expect(fresh.retries).toEqual([])
  })

  it("分支已以 done 结束、回复没投回、还有一条没送到的 fork_send：recoverBranch 先投回那次 done 的回复，再叫醒", async () => {
    const log = new InMemoryEventLog()
    const lowering = scripted((sid, turn) =>
      sid === MAIN
        ? pick(
            [
              { drafts: [callTool("f1", FORK_TOOL_NAME, { task: "do x" })] },
              { drafts: [callTool("s1", FORK_SEND_TOOL_NAME, { branch: BRANCH, message: "late note" })] },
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
          forks({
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
    expect(await bySource(log, MAIN, FORK_REPLY_SOURCE)).toEqual([])

    const fresh = host(
      scripted((sid) => ({ drafts: [say(sid === MAIN ? "main again" : "branch after note")] })),
      [],
      log,
    )
    for (const branch of records.values()) {
      fresh.branches.set(branch.id, branch)
      await recoverBranch(fresh.agent, log, branch, fresh.retryLater)
    }
    await fresh.settle()
    const replies = await bySource(log, MAIN, FORK_REPLY_SOURCE)
    expect(replies[0]?.provenance?.ref).toBe(`${BRANCH}#${done.seq}`)
    expect(textOf(replies[0])).toBe(`[Reply from branch "${BRANCH}"]\nbranch 0`)
    // 随后追加消息叫醒了分支，它的新回复也投回了
    expect(await bySource(log, BRANCH, FORK_MESSAGE_SOURCE)).toHaveLength(1)
    expect(replies.map(textOf).at(-1)).toBe(`[Reply from branch "${BRANCH}"]\nbranch after note`)
  })

  it("branchReplyDraft 的 ref 带分支 id 与结局 seq", () => {
    expect(branchReplyDraft(BRANCH, { status: "done", seq: 3, text: "x" }).provenance).toEqual({
      source: FORK_REPLY_SOURCE,
      ref: `${BRANCH}#3`,
    })
    expect(branchReplyOf([])).toEqual({ status: "unknown" })
  })
})
