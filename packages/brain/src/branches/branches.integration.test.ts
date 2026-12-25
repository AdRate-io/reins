/**
 * branches 全链集成（异步分支 fork 方案第五节「集成」）：runLoop + 内存存储，宿主用进程内队列模拟。
 * 主会话 fork → dispatch 起分支 run（同一定义）→ 分支里再 fork 被拒、没有工具表变化说明 → 分支结束 →
 * branchReplyDraft 作为主会话下一 run 的 input → 主会话看到 untrusted 的回复；branch_send 往返；分支 handoff 的回复形状。
 */
import {
  type ContentPart,
  type CoreEventOf,
  type Event,
  type EventDraft,
  InMemoryEventLog,
  type LoopConfig,
  type RunResult,
  RunStop,
  runLoop,
  type ToRequestInput,
  textOfParts,
} from "@reinsjs/core"
import { callTool, ScriptedLowering, type ScriptedTurn, say } from "@reinsjs/core/testing"
import { describe, expect, it } from "vitest"
import { handoff } from "../handoff/index.js"
import { type BranchDispatch, type BranchesOptions, branches } from "./branches.js"
import { branchReplyDraft, branchReplyOf } from "./reply.js"
import {
  BRANCH_MESSAGE_OPENING,
  BRANCH_REPLY_SOURCE,
  BRANCH_SEND_TOOL_NAME,
  DELEGATE_TOOL_NAME,
  FORK_NESTED_TEXT,
  FORK_TOOL_NAME,
} from "./rules.js"
import { bodyAfterOpening } from "./task.js"

const MODEL = { provider: "scripted", id: "scripted" }
const MAIN = "main"

async function drain(gen: AsyncGenerator<Event, RunResult>): Promise<RunResult> {
  while (true) {
    const step = await gen.next()
    if (step.done) return step.value
  }
}
async function all(log: InMemoryEventLog, sessionId: string): Promise<Event[]> {
  const out: Event[] = []
  for await (const e of log.read(sessionId)) out.push(e)
  return out
}

/** 按会话分流的剧本：每个会话自己的轮次计数（一个 ScriptedLowering 两会话共用时数组剧本会错乱） */
function bySession(scripts: Record<string, (turn: number, input: ToRequestInput) => ScriptedTurn>) {
  const turns = new Map<string, number>()
  return new ScriptedLowering((input) => {
    const sid = input.events[0]?.sessionId ?? ""
    const key = Object.keys(scripts).find((k) => sid === k || sid.startsWith(`${k}/`)) ?? sid
    const turn = turns.get(sid) ?? 0
    turns.set(sid, turn + 1)
    const script = scripts[sid] ?? scripts[key]
    if (!script) throw new Error(`no script for ${sid}`)
    return script(turn, input)
  })
}

/** 多段按 core `textOfParts` 拼（段间换行） */
const textOf = (e: Event) => textOfParts((e.payload as { content?: ContentPart[] }).content ?? [])

/** 宿主：进程内串行队列；分支收尾即把回复交给主会话的下一个 run */
function host(
  lowering: ScriptedLowering,
  extra: Partial<LoopConfig> = {},
  options: Partial<BranchesOptions> = {},
) {
  const log = new InMemoryEventLog()
  const dispatched: BranchDispatch[] = []
  const queue: (() => Promise<void>)[] = []
  const replies: EventDraft[] = []
  const def = {
    log,
    model: MODEL,
    lowering,
    sockets: [branches({ dispatch: (d) => void enqueue(d), ...options }), handoff()],
    ...extra,
  }
  const enqueue = (d: BranchDispatch) => {
    dispatched.push(d)
    queue.push(async () => {
      await drain(
        runLoop({
          ...def,
          sessionId: d.branchSessionId,
          ...(d.kind === "message" ? { input: [d.draft] } : {}),
        }),
      )
      const reply = branchReplyOf(await all(log, d.branchSessionId))
      if (reply.status !== "unknown") replies.push(branchReplyDraft(d.branchSessionId, reply))
    })
  }
  const flush = async () => {
    while (queue.length > 0) await queue.shift()?.()
  }
  return { log, def, dispatched, replies, flush }
}

describe("branches 全链集成", () => {
  it("fork → 分支跑完（嵌套被拒、无工具表变化说明）→ 回复作为主会话下一 run 的 input，untrusted", async () => {
    const lowering = bySession({
      [MAIN]: (turn) =>
        [
          { drafts: [callTool("f1", FORK_TOOL_NAME, { task: "summarize docs" })] },
          { drafts: [say("branch started, ending turn")] },
          { drafts: [say("got the summary")] },
        ][turn] as ScriptedTurn,
      [`${MAIN}/fork/f1`]: (turn) =>
        [
          { drafts: [callTool("n1", FORK_TOOL_NAME, { task: "nested" })] },
          { drafts: [say("summary: A, B")] },
        ][turn] as ScriptedTurn,
    })
    const { log, def, dispatched, replies, flush } = host(lowering)
    await drain(runLoop({ ...def, sessionId: MAIN, input: "read the docs" }))
    expect(dispatched).toHaveLength(1)
    await flush()
    const branch = await all(log, `${MAIN}/fork/f1`)
    // 分支里再 fork 被拒
    const nested = branch.find((e) => e.type === "core.tool_result")
    expect(nested && textOf(nested)).toBe(FORK_NESTED_TEXT)
    // 同一定义：工具表没变，没有工具表变化说明
    expect(branch.some((e) => e.type === "core.system_note")).toBe(false)
    expect(replies).toHaveLength(1)
    await drain(runLoop({ ...def, sessionId: MAIN, input: replies }))
    const lastRequest = lowering.requests.at(-1)?.events ?? []
    const reply = lastRequest.at(-1) as Event
    expect(reply).toMatchObject({
      type: "core.user_message",
      actor: "host",
      trust: "untrusted",
      provenance: { source: BRANCH_REPLY_SOURCE },
    })
    // 框架通知一段（system）+ 分支原话一段（随事件 untrusted）
    expect((reply as CoreEventOf<"core.user_message">).payload.content).toEqual([
      { type: "text", text: `Reply from branch "${MAIN}/fork/f1":`, trust: "system" },
      { type: "text", text: "summary: A, B" },
    ])
    expect(textOf(reply)).toBe(`Reply from branch "${MAIN}/fork/f1":\nsummary: A, B`)
  })

  it("rootEventId（会话标识）：fork 分支与主会话相同、delegate 分支不同", async () => {
    const lowering = bySession({
      [MAIN]: (turn) =>
        [
          {
            drafts: [
              callTool("f1", FORK_TOOL_NAME, { task: "summarize" }),
              callTool("d1", DELEGATE_TOOL_NAME, { task: "review", to: "reviewer" }),
            ],
          },
          { drafts: [say("started")] },
        ][turn] as ScriptedTurn,
      [`${MAIN}/fork/f1`]: () => ({ drafts: [say("forked")] }),
      [`${MAIN}/fork/d1`]: () => ({ drafts: [say("delegated")] }),
    })
    const { log, def, flush } = host(lowering, {}, { kinds: { reviewer: "reviews docs" } })
    await drain(runLoop({ ...def, sessionId: MAIN, input: "go" }))
    await flush()
    const rootsOf = (sid: string) =>
      lowering.requests.filter((r) => r.events[0]?.sessionId === sid).map((r) => r.rootEventId)
    const root = (await all(log, MAIN))[0]?.id
    expect(rootsOf(MAIN)).toEqual([root, root])
    expect(rootsOf(`${MAIN}/fork/f1`)).toEqual([root])
    const delegated = (await all(log, `${MAIN}/fork/d1`))[0]?.id
    expect(rootsOf(`${MAIN}/fork/d1`)).toEqual([delegated])
    expect(delegated).not.toBe(root)
  })

  it("branch_send 往返：分支提问 → 主会话 branch_send 作答 → 分支接着完成", async () => {
    const b = `${MAIN}/fork/f1`
    const lowering = bySession({
      [MAIN]: (turn) =>
        [
          { drafts: [callTool("f1", FORK_TOOL_NAME, { task: "write report" })] },
          { drafts: [say("waiting")] },
          { drafts: [callTool("s1", BRANCH_SEND_TOOL_NAME, { branch: b, message: "use Q3 numbers" })] },
          { drafts: [say("sent")] },
          { drafts: [say("thanks")] },
        ][turn] as ScriptedTurn,
      [b]: (turn, input) => {
        if (turn === 0) return { drafts: [say("Which quarter?")] }
        const last = input.events.at(-1) as Event
        const content = (last.payload as { content?: unknown }).content
        return { drafts: [say(`report using: ${bodyAfterOpening(content, BRANCH_MESSAGE_OPENING)}`)] }
      },
    })
    const { def, replies, flush } = host(lowering)
    await drain(runLoop({ ...def, sessionId: MAIN, input: "go" }))
    await flush()
    expect(replies.map((r) => textOf(r as unknown as Event))).toEqual([
      `Reply from branch "${b}":\nWhich quarter?`,
    ])
    await drain(runLoop({ ...def, sessionId: MAIN, input: replies.splice(0) }))
    await flush()
    expect(replies.map((r) => textOf(r as unknown as Event))).toEqual([
      `Reply from branch "${b}":\nreport using: use Q3 numbers`,
    ])
  })

  it("分支以 handoff 结束：回复说明交给了哪个会话并带最后的话", async () => {
    const b = `${MAIN}/fork/f1`
    const lowering = bySession({
      [MAIN]: (turn) =>
        [{ drafts: [callTool("f1", FORK_TOOL_NAME, { task: "long job" })] }, { drafts: [say("ok")] }][
          turn
        ] as ScriptedTurn,
      [b]: () => ({
        drafts: [
          say("too long, handing off"),
          callTool("h1", "handoff", { summary: "state", nextSteps: [] }),
        ],
      }),
    })
    const { log, replies, flush, def } = host(lowering)
    await drain(runLoop({ ...def, sessionId: MAIN, input: "go" }))
    await flush()
    const reply = branchReplyOf(await all(log, b))
    expect(reply).toMatchObject({ status: "handoff", text: "" })
    if (reply.status !== "handoff") return
    expect(textOf(replies[0] as unknown as Event)).toBe(
      `Branch "${b}" handed off to session "${reply.toSessionId}".`,
    )
  })

  it('谁停的经真实 runLoop 落盘：RunStop() → user、RunStop("host") → host、其它中止不算停止', async () => {
    const cases: [reason: unknown, stopped: boolean, by: "user" | "host" | undefined][] = [
      [new RunStop(), true, "user"],
      [new RunStop("host"), true, "host"],
      [new Error("lease lost"), false, undefined],
    ]
    for (const [reason, stopped, by] of cases) {
      const log = new InMemoryEventLog()
      const controller = new AbortController()
      controller.abort(reason)
      await drain(
        runLoop({
          sessionId: "s",
          log,
          lowering: new ScriptedLowering(() => ({ drafts: [say("x")] })),
          model: MODEL,
          tools: [],
          input: "go",
          signal: controller.signal,
        }),
      )
      const reply = branchReplyOf(await all(log, "s"))
      expect(reply).toMatchObject({ status: "paused", stopped })
      if (by === undefined) expect(reply).not.toHaveProperty("stoppedBy")
      else expect(reply).toMatchObject({ stoppedBy: by })
    }
  })
})
