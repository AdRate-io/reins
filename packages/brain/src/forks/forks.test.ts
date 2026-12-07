/**
 * forks 模块（2026-12-07 异步分支 fork 方案第二节）：构造期校验、fork / fork_send 各步骤与错误路径、重放、同名顶掉、
 * forkTaskOf、forkMessagesOf。机制正确性，全部假模型。
 */
import {
  type CoreEventOf,
  type Event,
  type EventLog,
  InMemoryEventLog,
  type RunResult,
  runLoop,
  type Socket,
  type SocketSetup,
  StoreError,
  type Tool,
  type ToolContext,
} from "@reinsjs/core"
import { callTool, ScriptedLowering, say } from "@reinsjs/core/testing"
import { describe, expect, it, vi } from "vitest"
import { type ForkDispatch, type ForksOptions, forks } from "./forks.js"
import { forkMessagesOf } from "./reply.js"
import {
  FORK_BAD_ID_TEXT,
  FORK_COLLISION_TEXT,
  FORK_MESSAGE_OPENING,
  FORK_MESSAGE_SOURCE,
  FORK_NESTED_TEXT,
  FORK_NO_POINT_TEXT,
  FORK_SEND_FROM_BRANCH_TEXT,
  FORK_SEND_TOOL_NAME,
  FORK_STORAGE_TEXT,
  FORK_TASK_OPENING,
  FORK_TASK_SOURCE,
  FORK_TOOL_NAME,
  FORK_UNSUPPORTED_TEXT,
  FORKS_RULES,
  forkDispatchFailedText,
  forkNoSuchBranchText,
  forkSentText,
  forkStartedText,
} from "./rules.js"
import { forkTaskOf } from "./task.js"

const MODEL = { provider: "scripted", id: "scripted" }
const MAIN = "main"

/** 原始行：壳字段齐全 */
function ev(
  sessionId: string,
  seq: number,
  type: string,
  payload: unknown,
  extra: Record<string, unknown> = {},
): Event {
  return {
    id: `${sessionId}-e${seq}`,
    sessionId,
    seq,
    at: 1000 + seq,
    type,
    schemaVersion: type === "core.user_message" || type === "core.tool_result" ? 2 : 1,
    actor: "user",
    trust: "principal",
    payload,
    ...extra,
  } as Event
}

type Draft = [type: string, payload: unknown, extra?: Record<string, unknown>]
const BOUND = (marksEnd = true): Draft => [
  "core.tools_bound",
  { tools: [], configHash: "h", ...(marksEnd ? { marksEnd: true } : {}) },
  { actor: "system", trust: "system" },
]
const U = (text: string, extra: Record<string, unknown> = {}): Draft => [
  "core.user_message",
  { content: [{ type: "text", text }] },
  extra,
]
const C = (id: string, name: string, args: unknown): Draft => [
  "core.tool_call",
  { toolCallId: id, name, args },
  { actor: "model", trust: "model" },
]
const R = (id: string, name: string, isError = false): Draft => [
  "core.tool_result",
  { toolCallId: id, name, content: [{ type: "text", text: "ok" }], isError },
  { actor: "tool", trust: "untrusted" },
]

async function seed(log: EventLog, sessionId: string, drafts: readonly Draft[]): Promise<void> {
  await log.append(drafts.map(([type, payload, extra], i) => ev(sessionId, i + 1, type, payload, extra)))
}

async function all(log: EventLog, sessionId: string): Promise<Event[]> {
  const out: Event[] = []
  for await (const e of log.read(sessionId)) out.push(e)
  return out
}

async function drain(gen: AsyncGenerator<Event, RunResult>): Promise<RunResult> {
  while (true) {
    const step = await gen.next()
    if (step.done) return step.value
  }
}

function setupOf(log: EventLog, tools: readonly Tool[] = []): SocketSetup {
  return { log, model: MODEL, hostTools: tools, tools }
}

async function toolsOf(
  socket: Socket,
  log: EventLog,
  existing: readonly Tool[] = [],
): Promise<Record<string, Tool>> {
  const contrib = socket.tools
  const list = typeof contrib === "function" ? await contrib(setupOf(log, existing)) : contrib
  return Object.fromEntries((list ?? []).map((t) => [t.name, t]))
}

function ctxOf(log: EventLog, over: Partial<ToolContext> = {}): ToolContext {
  return { sessionId: MAIN, toolCallId: "f1", log, emit: () => {}, ...over }
}

async function exec(
  tool: Tool | undefined,
  args: unknown,
  ctx: ToolContext,
): Promise<{ text: string; isError: boolean }> {
  if (!tool?.execute) throw new Error("tool missing")
  const input = tool.validate ? tool.validate(args) : args
  const out = (await tool.execute(input, ctx)) as {
    content: { type: string; text?: string }[]
    isError: boolean
  }
  return { text: out.content.map((p) => p.text ?? "").join(""), isError: out.isError }
}

function harness(over: Partial<ForksOptions> = {}) {
  const dispatched: ForkDispatch[] = []
  const warn = vi.fn()
  const socket = forks({ dispatch: (d) => void dispatched.push(d), warn, ...over })
  return { socket, dispatched, warn }
}

/** 主会话：tools_bound、用户消息、本轮的 fork 调用（f1）→ 分叉点 2 */
const MAIN_TURN: Draft[] = [BOUND(), U("hi"), C("f1", FORK_TOOL_NAME, { task: "do x" })]

describe("forks 构造期校验", () => {
  it("dispatch / branchSessionId / warn 类型不对抛 RangeError", () => {
    expect(() => forks({} as ForksOptions)).toThrow("forks.dispatch must be a function, got undefined")
    expect(() => forks(undefined as unknown as ForksOptions)).toThrow("forks.dispatch must be a function")
    expect(() => forks({ dispatch: () => {}, branchSessionId: "x" as never })).toThrow(
      'forks.branchSessionId must be a function, got "x"',
    )
    expect(() => forks({ dispatch: () => {}, warn: 1 as never })).toThrow(
      "forks.warn must be a function, got 1",
    )
  })
})

describe("fork", () => {
  it("复制到分叉点、写任务、交宿主；返回 started 文案；任务事件形状", async () => {
    const log = new InMemoryEventLog()
    await seed(log, MAIN, MAIN_TURN)
    const { socket, dispatched } = harness()
    const tools = await toolsOf(socket, log)
    const out = await exec(tools.fork, { task: "  do x  " }, ctxOf(log, { principal: { id: "alice" } }))
    const branch = `${MAIN}/fork/f1`
    expect(out).toEqual({ text: forkStartedText(branch, 2), isError: false })
    const b = await all(log, branch)
    expect(b.map((e) => [e.seq, e.type])).toEqual([
      [1, "core.tools_bound"],
      [2, "core.user_message"],
      [3, "core.user_message"],
    ])
    // 复制来的保留 id
    expect(b[1]?.id).toBe(`${MAIN}-e2`)
    const task = b[2] as CoreEventOf<"core.user_message">
    expect(task).toMatchObject({
      sessionId: branch,
      seq: 3,
      actor: "model",
      trust: "model",
      provenance: { source: FORK_TASK_SOURCE, ref: MAIN },
      payload: { content: [{ type: "text", text: `${FORK_TASK_OPENING}\n\ndo x` }] },
    })
    expect(dispatched).toEqual([
      {
        kind: "start",
        parentSessionId: MAIN,
        branchSessionId: branch,
        toolCallId: "f1",
        atSeq: 2,
        deliveryId: `${MAIN}/f1`,
        principal: { id: "alice" },
      },
    ])
  })

  it("路径检查：最后一条 tools_bound 不带 marksEnd → 不支持", async () => {
    const log = new InMemoryEventLog()
    await seed(log, MAIN, [BOUND(false), U("hi"), C("f1", FORK_TOOL_NAME, { task: "x" })])
    const { socket, dispatched } = harness()
    expect(await exec((await toolsOf(socket, log)).fork, { task: "x" }, ctxOf(log))).toEqual({
      text: FORK_UNSUPPORTED_TEXT,
      isError: true,
    })
    expect(dispatched).toEqual([])
  })

  it("分支里 fork 与 fork_send 都被拒", async () => {
    const log = new InMemoryEventLog()
    await seed(log, "b", [
      BOUND(),
      U("hi"),
      U("task", { actor: "model", provenance: { source: FORK_TASK_SOURCE, ref: MAIN } }),
      C("f1", FORK_TOOL_NAME, { task: "x" }),
    ])
    const { socket, dispatched } = harness()
    const tools = await toolsOf(socket, log)
    const ctx = ctxOf(log, { sessionId: "b" })
    expect(await exec(tools.fork, { task: "x" }, ctx)).toEqual({ text: FORK_NESTED_TEXT, isError: true })
    expect(await exec(tools.fork_send, { branch: "b2", message: "m" }, ctx)).toEqual({
      text: FORK_SEND_FROM_BRANCH_TEXT,
      isError: true,
    })
    expect(dispatched).toEqual([])
  })

  it("找不到本次调用 → 找不到分叉点", async () => {
    const log = new InMemoryEventLog()
    await seed(log, MAIN, [BOUND(), U("hi")])
    const { socket } = harness()
    expect(await exec((await toolsOf(socket, log)).fork, { task: "x" }, ctxOf(log))).toEqual({
      text: FORK_NO_POINT_TEXT,
      isError: true,
    })
  })

  it("branchSessionId 抛错、不合规、等于主会话 id → 坏 id，按原因各告警一次", async () => {
    for (const [derive, warning] of [
      [
        () => {
          throw new Error("boom")
        },
        "[reins/forks] branchSessionId threw: boom",
      ],
      [() => "has space", '[reins/forks] branchSessionId returned an invalid id: "has space"'],
      [() => 42, "[reins/forks] branchSessionId returned an invalid id: 42"],
      [(p: string) => p, '[reins/forks] branchSessionId returned an invalid id: "main"'],
    ] as const) {
      const log = new InMemoryEventLog()
      await seed(log, MAIN, MAIN_TURN)
      const { socket, warn, dispatched } = harness({ branchSessionId: derive as never })
      const tools = await toolsOf(socket, log)
      expect(await exec(tools.fork, { task: "x" }, ctxOf(log))).toEqual({
        text: FORK_BAD_ID_TEXT,
        isError: true,
      })
      await exec(tools.fork, { task: "x" }, ctxOf(log))
      expect(warn.mock.calls).toEqual([[warning]])
      expect(dispatched).toEqual([])
    }
  })

  it("复制前已中止：抛 signal.reason，分支不存在", async () => {
    const log = new InMemoryEventLog()
    await seed(log, MAIN, MAIN_TURN)
    const { socket, dispatched } = harness()
    const ac = new AbortController()
    ac.abort(new Error("stop"))
    await expect(
      exec((await toolsOf(socket, log)).fork, { task: "x" }, ctxOf(log, { signal: ac.signal })),
    ).rejects.toThrow("stop")
    expect(await all(log, `${MAIN}/fork/f1`)).toEqual([])
    expect(dispatched).toEqual([])
  })

  it("dispatch 抛错：isError 带 message、告警一次，分支与任务保留；重放接着用并以同一 deliveryId 再交", async () => {
    const log = new InMemoryEventLog()
    await seed(log, MAIN, MAIN_TURN)
    let fails = 2
    const seen: ForkDispatch[] = []
    const warn = vi.fn()
    const socket = forks({
      warn,
      dispatch: (d) => {
        seen.push(d)
        if (fails-- > 0) throw new Error("queue down")
      },
    })
    const tools = await toolsOf(socket, log)
    expect(await exec(tools.fork, { task: "x" }, ctxOf(log))).toEqual({
      text: forkDispatchFailedText("queue down"),
      isError: true,
    })
    expect(await exec(tools.fork, { task: "x" }, ctxOf(log))).toMatchObject({ isError: true })
    expect(warn.mock.calls).toEqual([["[reins/forks] dispatch threw: queue down"]])
    const branch = `${MAIN}/fork/f1`
    expect((await all(log, branch)).length).toBe(3)
    // 第三次（重放）：target_not_empty 且 id 一致 → 接着走；任务已在 → 跳过；再交
    expect(await exec(tools.fork, { task: "x" }, ctxOf(log))).toEqual({
      text: forkStartedText(branch, 2),
      isError: false,
    })
    expect((await all(log, branch)).length).toBe(3)
    expect(new Set(seen.map((d) => d.deliveryId))).toEqual(new Set([`${MAIN}/f1`]))
    expect(seen).toHaveLength(3)
  })

  it("dispatch 抛错时已中止：抛 signal.reason（不收成 isError、不告警）", async () => {
    const log = new InMemoryEventLog()
    await seed(log, MAIN, MAIN_TURN)
    const ac = new AbortController()
    const warn = vi.fn()
    const socket = forks({
      warn,
      dispatch: () => {
        ac.abort(new Error("stopped"))
        throw new Error("aborted wait")
      },
    })
    await expect(
      exec((await toolsOf(socket, log)).fork, { task: "x" }, ctxOf(log, { signal: ac.signal })),
    ).rejects.toThrow("stopped")
    expect(warn).not.toHaveBeenCalled()
  })

  it("撞车：目标会话是别的会话（seq = atSeq 的 id 不一致）、或 atSeq + 1 是别的事件 → 不碰那个会话", async () => {
    const branch = `${MAIN}/fork/f1`
    // id 不一致
    const log = new InMemoryEventLog()
    await seed(log, MAIN, MAIN_TURN)
    await seed(log, branch, [BOUND(), U("someone else")])
    const { socket, dispatched } = harness()
    expect(await exec((await toolsOf(socket, log)).fork, { task: "x" }, ctxOf(log))).toEqual({
      text: FORK_COLLISION_TEXT,
      isError: true,
    })
    expect((await all(log, branch)).length).toBe(2)
    // 前缀一致但 atSeq + 1 是别的事件（另一个主会话的任务）
    const log2 = new InMemoryEventLog()
    await seed(log2, MAIN, MAIN_TURN)
    await log2.fork(MAIN, 2, branch)
    await log2.append([
      ev(
        branch,
        3,
        "core.user_message",
        { content: [] },
        { provenance: { source: FORK_TASK_SOURCE, ref: "other" } },
      ),
    ])
    expect(await exec((await toolsOf(harness().socket, log2)).fork, { task: "x" }, ctxOf(log2))).toEqual({
      text: FORK_COLLISION_TEXT,
      isError: true,
    })
    expect(dispatched).toEqual([])
  })

  /** 包一层：分支的任务 append 时先做 before（模拟并发写入者），再抛 seq_conflict；或抛别的错 */
  function flakyLog(base: InMemoryEventLog, mode: "ours" | "other" | "missing" | "broken"): EventLog {
    return {
      read: (s, o) => base.read(s, o),
      tail: (s, n) => base.tail(s, n),
      fork: (a, b, c) => base.fork(a, b, c),
      async append(events) {
        const e = events[0] as Event
        if (e.sessionId === MAIN) return base.append(events)
        if (mode === "broken") throw new Error("disk full")
        if (mode === "ours") await base.append(events)
        if (mode === "other")
          await base.append([{ ...e, id: "x", provenance: { source: "someone", ref: "else" } }])
        throw new StoreError("seq_conflict", "conflict")
      },
    }
  }

  it("任务 append 撞 seq_conflict：重读一次——是本次的任务当重放、是别的判撞车、仍不存在判存储错误", async () => {
    const cases = [
      ["ours", { text: forkStartedText(`${MAIN}/fork/f1`, 2), isError: false }],
      ["other", { text: FORK_COLLISION_TEXT, isError: true }],
      ["missing", { text: FORK_STORAGE_TEXT, isError: true }],
    ] as const
    for (const [mode, expected] of cases) {
      const base = new InMemoryEventLog()
      await seed(base, MAIN, MAIN_TURN)
      const log = flakyLog(base, mode)
      const { socket, warn } = harness()
      expect(await exec((await toolsOf(socket, log)).fork, { task: "x" }, ctxOf(log))).toEqual(expected)
      expect(warn).toHaveBeenCalledTimes(mode === "missing" ? 1 : 0)
    }
  })

  it("复制后写任务存储失败：分支留下、没有任务，isError 存储错误并告警", async () => {
    const base = new InMemoryEventLog()
    await seed(base, MAIN, MAIN_TURN)
    const log = flakyLog(base, "broken")
    const { socket, warn, dispatched } = harness()
    expect(await exec((await toolsOf(socket, log)).fork, { task: "x" }, ctxOf(log))).toEqual({
      text: FORK_STORAGE_TEXT,
      isError: true,
    })
    expect(warn.mock.calls).toEqual([["[reins/forks] storage error: disk full"]])
    const b = await all(base, `${MAIN}/fork/f1`)
    expect(b.map((e) => e.type)).toEqual(["core.tools_bound", "core.user_message"])
    expect(forkTaskOf(b)).toBeUndefined()
    expect(dispatched).toEqual([])
  })

  it("宿主的 branchSessionId 让不同调用得出同一个 id：同一轮第二个 fork 判撞车，不丢任务、不谎报开成功", async () => {
    const log = new InMemoryEventLog()
    const dispatched: ForkDispatch[] = []
    const socket = forks({ dispatch: (d) => void dispatched.push(d), branchSessionId: (p) => `${p}/branch` })
    await drain(
      runLoop({
        sessionId: MAIN,
        log,
        model: MODEL,
        sockets: [socket],
        lowering: new ScriptedLowering([
          {
            drafts: [
              callTool("f1", FORK_TOOL_NAME, { task: "TASK ONE" }),
              callTool("f2", FORK_TOOL_NAME, { task: "TASK TWO" }),
            ],
          },
          { drafts: [say("ok")] },
        ]),
        input: "go",
      }),
    )
    const results = (await all(log, MAIN)).filter((e) => e.type === "core.tool_result")
    expect(results.map((e) => (e.payload as { isError: boolean }).isError)).toEqual([false, true])
    expect(JSON.stringify(results[1]?.payload)).toContain(FORK_COLLISION_TEXT)
    expect(dispatched.map((d) => d.toolCallId)).toEqual(["f1"])
    const tasks = (await all(log, `${MAIN}/branch`)).filter((e) => e.provenance?.source === FORK_TASK_SOURCE)
    expect(tasks).toHaveLength(1)
    expect(JSON.stringify(tasks[0]?.payload)).toContain("TASK ONE")
  })

  it("atSeq + 1 是同一主会话、正文不同的任务 → 撞车（不当成重放）", async () => {
    const branch = `${MAIN}/fork/f1`
    const log = new InMemoryEventLog()
    await seed(log, MAIN, MAIN_TURN)
    await log.fork(MAIN, 2, branch)
    await log.append([
      ev(
        branch,
        3,
        "core.user_message",
        { content: [{ type: "text", text: `${FORK_TASK_OPENING}\n\nsomething else` }] },
        { provenance: { source: FORK_TASK_SOURCE, ref: MAIN } },
      ),
    ])
    const { socket, dispatched } = harness()
    expect(await exec((await toolsOf(socket, log)).fork, { task: "do x" }, ctxOf(log))).toEqual({
      text: FORK_COLLISION_TEXT,
      isError: true,
    })
    expect(dispatched).toEqual([])
  })

  it("入参：trim、空白拒绝、超上限按 trim 之前的长度拒绝、多余类型拒绝", async () => {
    const { socket } = harness()
    const tools = await toolsOf(socket, new InMemoryEventLog())
    const v = (name: string, a: unknown) => () => tools[name]?.validate?.(a)
    expect(tools.fork?.validate?.({ task: " a " })).toEqual({ task: "a" })
    expect(v("fork", { task: "   " })).toThrow("`task` must not be empty")
    expect(v("fork", { task: 1 })).toThrow("`task` must be a string")
    expect(v("fork", { task: `${"a".repeat(19999)}  ` })).toThrow("`task` must be at most 20000 characters")
    expect(v("fork", "x")).toThrow("fork expects an object")
    expect(tools.fork_send?.validate?.({ branch: " b ", message: " m " })).toEqual({
      branch: "b",
      message: "m",
    })
    expect(v("fork_send", { branch: "b".repeat(257), message: "m" })).toThrow("`branch` must be at most 256")
    expect(v("fork_send", { branch: "b", message: "" })).toThrow("`message` must not be empty")
    expect(tools.fork).toMatchObject({ risk: "low", replayable: true })
    expect(tools.fork_send).toMatchObject({ risk: "low", replayable: true })
  })
})

describe("fork_send", () => {
  /** 主会话：f1 开过分支（成功），f2 开分支失败，然后本轮 s1 是 fork_send */
  const OPENED: Draft[] = [
    BOUND(),
    U("hi"),
    C("f1", FORK_TOOL_NAME, { task: "a" }),
    C("f2", FORK_TOOL_NAME, { task: "b" }),
    R("f1", FORK_TOOL_NAME),
    R("f2", FORK_TOOL_NAME, true),
    C("s1", FORK_SEND_TOOL_NAME, { branch: "x", message: "m" }),
  ]

  it("发给开过的分支：dispatch message 带 forkToolCallId、deliveryId 与草稿", async () => {
    const log = new InMemoryEventLog()
    await seed(log, MAIN, OPENED)
    const { socket, dispatched } = harness()
    const branch = `${MAIN}/fork/f1`
    const out = await exec(
      (await toolsOf(socket, log)).fork_send,
      { branch, message: " more " },
      ctxOf(log, { toolCallId: "s1" }),
    )
    expect(out).toEqual({ text: forkSentText(branch), isError: false })
    expect(dispatched).toEqual([
      {
        kind: "message",
        parentSessionId: MAIN,
        branchSessionId: branch,
        toolCallId: "s1",
        forkToolCallId: "f1",
        deliveryId: `${MAIN}/s1`,
        draft: {
          type: "core.user_message",
          actor: "model",
          provenance: { source: FORK_MESSAGE_SOURCE, ref: `${MAIN}/s1` },
          payload: { content: [{ type: "text", text: `${FORK_MESSAGE_OPENING}\n\nmore` }] },
        },
      },
    ])
  })

  it("dispatch 抛错：isError 带 message、告警一次；抛错时已中止则抛 signal.reason、不告警", async () => {
    const log = new InMemoryEventLog()
    await seed(log, MAIN, OPENED)
    const ac = new AbortController()
    const warn = vi.fn()
    const socket = forks({
      warn,
      dispatch: () => {
        throw new Error(ac.signal.aborted ? "aborted wait" : "queue down")
      },
    })
    const send = (await toolsOf(socket, log)).fork_send
    const branch = `${MAIN}/fork/f1`
    expect(await exec(send, { branch, message: "m" }, ctxOf(log, { toolCallId: "s1" }))).toEqual({
      text: forkDispatchFailedText("queue down"),
      isError: true,
    })
    expect(warn.mock.calls).toEqual([["[reins/forks] dispatch threw: queue down"]])
    const live = new AbortController()
    const send2 = (
      await toolsOf(
        forks({
          warn,
          dispatch: () => {
            live.abort(new Error("stopped"))
            throw new Error("aborted wait")
          },
        }),
        log,
      )
    ).fork_send
    await expect(
      exec(send2, { branch, message: "m" }, ctxOf(log, { toolCallId: "s1", signal: live.signal })),
    ).rejects.toThrow("stopped")
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it("没开过的、开失败的分支 → 不存在", async () => {
    const log = new InMemoryEventLog()
    await seed(log, MAIN, OPENED)
    const { socket, dispatched } = harness()
    const tools = await toolsOf(socket, log)
    for (const branch of ["nope", `${MAIN}/fork/f2`]) {
      expect(await exec(tools.fork_send, { branch, message: "m" }, ctxOf(log, { toolCallId: "s1" }))).toEqual(
        {
          text: forkNoSuchBranchText(branch),
          isError: true,
        },
      )
    }
    expect(dispatched).toEqual([])
  })

  it("推导不合规或抛错的那条被跳过（抛错告警一次），其余照常认", async () => {
    const log = new InMemoryEventLog()
    await seed(log, MAIN, [
      BOUND(),
      U("hi"),
      C("bad", FORK_TOOL_NAME, { task: "a" }),
      C("boom", FORK_TOOL_NAME, { task: "a" }),
      C("good", FORK_TOOL_NAME, { task: "a" }),
      R("bad", FORK_TOOL_NAME),
      R("boom", FORK_TOOL_NAME),
      R("good", FORK_TOOL_NAME),
    ])
    const { socket, warn, dispatched } = harness({
      branchSessionId: (p, id) => {
        if (id === "boom") throw new Error("kaput")
        return id === "bad" ? "bad id" : `${p}~${id}`
      },
    })
    const send = (await toolsOf(socket, log)).fork_send
    expect(
      await exec(send, { branch: "main~good", message: "m" }, ctxOf(log, { toolCallId: "s1" })),
    ).toMatchObject({
      isError: false,
    })
    expect(dispatched[0]).toMatchObject({ forkToolCallId: "good" })
    expect(
      await exec(send, { branch: "bad id", message: "m" }, ctxOf(log, { toolCallId: "s1" })),
    ).toMatchObject({
      isError: true,
    })
    expect(warn.mock.calls).toEqual([
      ['[reins/forks] branchSessionId returned an invalid id: "bad id"'],
      ["[reins/forks] branchSessionId threw: kaput"],
    ])
  })
})

describe("同名工具与规则", () => {
  it("fork 或 fork_send 已被占用：整个模块不注册（工具与规则都不出），告警一次", async () => {
    for (const name of [FORK_TOOL_NAME, FORK_SEND_TOOL_NAME]) {
      const theirs: Tool = { name, description: "", inputSchema: { type: "object" }, execute: () => "x" }
      const { socket, warn } = harness()
      const setup = setupOf(new InMemoryEventLog(), [theirs])
      if (typeof socket.tools !== "function" || typeof socket.systemPrompt !== "function")
        throw new Error("expected setup-resolved contributions")
      expect(await socket.tools(setup)).toBeUndefined()
      expect(await socket.systemPrompt(setup)).toBeUndefined()
      expect(warn).toHaveBeenCalledTimes(1)
    }
    const { socket } = harness()
    const setup = setupOf(new InMemoryEventLog())
    expect(typeof socket.systemPrompt === "function" ? await socket.systemPrompt(setup) : undefined).toBe(
      FORKS_RULES,
    )
  })
})

describe("forkTaskOf", () => {
  it("主会话、分支、只有复制的分支", async () => {
    const log = new InMemoryEventLog()
    await seed(log, MAIN, MAIN_TURN)
    expect(forkTaskOf(await all(log, MAIN))).toBeUndefined()
    const { socket } = harness()
    await exec((await toolsOf(socket, log)).fork, { task: "x" }, ctxOf(log))
    expect(forkTaskOf(await all(log, `${MAIN}/fork/f1`))).toEqual({ seq: 3, parentSessionId: MAIN })
    await log.fork(MAIN, 2, "copy-only")
    expect(forkTaskOf(await all(log, "copy-only"))).toBeUndefined()
    expect(forkTaskOf([null, 1, { type: "core.user_message" }])).toBeUndefined()
  })
})

describe("forkMessagesOf", () => {
  it("与 dispatch 收到的草稿逐字相同（含 trim）、只取该分支、按 seq 顺序；失败、无结果、字符串入参的跳过", async () => {
    const log = new InMemoryEventLog()
    const b = `${MAIN}/fork/f1`
    await seed(log, MAIN, [
      BOUND(),
      U("hi"),
      C("f1", FORK_TOOL_NAME, { task: "a" }),
      R("f1", FORK_TOOL_NAME),
      C("s1", FORK_SEND_TOOL_NAME, { branch: ` ${b} `, message: " first " }),
      C("s2", FORK_SEND_TOOL_NAME, { branch: "other", message: "x" }),
      C("s3", FORK_SEND_TOOL_NAME, { branch: b, message: "failed" }),
      C("s4", FORK_SEND_TOOL_NAME, { branch: b, message: "no result" }),
      C("s5", FORK_SEND_TOOL_NAME, `{"branch":"${b}","message":"string args"}`),
      R("s1", FORK_SEND_TOOL_NAME),
      R("s2", FORK_SEND_TOOL_NAME),
      R("s3", FORK_SEND_TOOL_NAME, true),
      R("s5", FORK_SEND_TOOL_NAME),
      C("s6", FORK_SEND_TOOL_NAME, { branch: b, message: "second" }),
      R("s6", FORK_SEND_TOOL_NAME),
    ])
    const { socket, dispatched } = harness()
    const send = (await toolsOf(socket, log)).fork_send
    await exec(send, { branch: ` ${b} `, message: " first " }, ctxOf(log, { toolCallId: "s1" }))
    await exec(send, { branch: b, message: "second" }, ctxOf(log, { toolCallId: "s6" }))
    const rebuilt = forkMessagesOf(await all(log, MAIN), b)
    expect(rebuilt).toEqual(dispatched.map((d) => (d.kind === "message" ? d.draft : undefined)))
    expect(rebuilt.map((d) => d.provenance.ref)).toEqual([`${MAIN}/s1`, `${MAIN}/s6`])
    expect(forkMessagesOf([null, "x"], b)).toEqual([])
  })
})

describe("与 runLoop 集成", () => {
  it("同轮前一个并行调用已执行：分支里没有本轮的调用与结果，分支起步不补跑任何调用", async () => {
    const log = new InMemoryEventLog()
    let adds = 0
    const add: Tool = {
      name: "add",
      description: "",
      inputSchema: { type: "object" },
      risk: "low",
      execute: () => {
        adds++
        return 3
      },
    }
    const dispatched: ForkDispatch[] = []
    const socket = forks({ dispatch: (d) => void dispatched.push(d) })
    const def = { log, model: MODEL, tools: [add], sockets: [socket] }
    await drain(
      runLoop({
        ...def,
        sessionId: MAIN,
        lowering: new ScriptedLowering([
          { drafts: [callTool("a1", "add", {}), callTool("f1", FORK_TOOL_NAME, { task: "x" })] },
          { drafts: [say("ok")] },
        ]),
        input: "go",
      }),
    )
    expect(adds).toBe(1)
    const start = dispatched[0]
    if (start?.kind !== "start") throw new Error("expected start")
    const b = await all(log, start.branchSessionId)
    expect(b.some((e) => e.type === "core.tool_call" || e.type === "core.tool_result")).toBe(false)
    const branchLowering = new ScriptedLowering([{ drafts: [say("done")] }])
    const result = await drain(
      runLoop({ ...def, sessionId: start.branchSessionId, lowering: branchLowering }),
    )
    expect(result.status).toBe("done")
    expect(adds).toBe(1)
    // 分支首个请求：主会话前缀 + 任务，没有工具表变化说明
    expect(branchLowering.requests[0]?.events.map((e) => e.type)).toEqual([
      "core.user_message",
      "core.user_message",
    ])
  })

  it("审批续跑后才执行的 fork：分叉点仍在原轮之前", async () => {
    const log = new InMemoryEventLog()
    const dispatched: ForkDispatch[] = []
    const gate: Socket = {
      name: "gate",
      beforeTool: (_ctx, call) =>
        call.payload.name === FORK_TOOL_NAME ? { defer: { policyId: "p", summary: "fork?" } } : undefined,
    }
    const def = { log, model: MODEL, sockets: [forks({ dispatch: (d) => void dispatched.push(d) }), gate] }
    const lowering = new ScriptedLowering([
      { drafts: [say("let me fork"), callTool("f1", FORK_TOOL_NAME, { task: "x" })] },
      { drafts: [say("ok")] },
    ])
    const first = await drain(runLoop({ ...def, sessionId: MAIN, lowering, input: "go" }))
    if (first.status !== "paused") throw new Error("expected paused")
    expect(dispatched).toEqual([])
    await drain(
      runLoop({
        ...def,
        sessionId: MAIN,
        lowering,
        resume: first.state,
        decisions: [{ toolCallId: "f1", approved: true, by: "boss" }],
      }),
    )
    const main = await all(log, MAIN)
    const userSeq = main.find((e) => e.type === "core.user_message")?.seq
    expect(dispatched[0]).toMatchObject({ kind: "start", atSeq: userSeq })
  })
})
