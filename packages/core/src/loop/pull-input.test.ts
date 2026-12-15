/**
 * run 进行中拉取新输入（2026-11-06，OnSet 建议 13，docs/archive/implementation-plans/2026-11-06-运行中拉取新输入.md）。
 *
 * 拉取点只有一个：每次调模型前、投影之前；补跑 pending 的那轮与已触顶 maxTurns 时不拉。
 * 白名单比起步 input 窄（不收 tool_result）；返回值不合规以 error 结束、回调抛错 fail-open、拉完已中止就不写。
 */
import { describe, expect, it } from "vitest"
import type { Event } from "../events/base.js"
import type { CoreEvent } from "../events/core.js"
import type { EventDraft } from "../events/create.js"
import { createCoreRegistry } from "../events/registry.js"
import { InMemoryEventLog } from "../store/in-memory.js"
import { callTool, ScriptedLowering, type ScriptedTurn, say } from "../testing/scripted-lowering.js"
import { checkPulledDrafts, runLoop } from "./run-loop.js"
import { RunStop, STOPPED_NOTE } from "./stop.js"
import { defineTool } from "./tools.js"
import type { LoopConfig, PullInputContext, RunResult, Socket, Tool } from "./types.js"

const MODEL = { provider: "scripted", id: "scripted" }
const SESSION = "s1"

function deterministic() {
  let t = 1_800_000_000_000
  let n = 0
  return { now: () => ++t, newId: () => `id${++n}` }
}

async function drain(gen: AsyncGenerator<Event, RunResult>): Promise<{ events: Event[]; result: RunResult }> {
  const events: Event[] = []
  while (true) {
    const step = await gen.next()
    if (step.done) return { events, result: step.value }
    events.push(step.value)
  }
}

async function all(log: InMemoryEventLog): Promise<CoreEvent[]> {
  const out: CoreEvent[] = []
  for await (const e of log.read(SESSION)) out.push(e as CoreEvent)
  return out
}

const types = (events: readonly Event[]) => events.map((e) => e.type.replace("core.", ""))

const readTool: Tool = defineTool<Record<string, never>>({
  name: "look",
  description: "",
  inputSchema: { type: "object" },
  risk: "low",
  execute: () => "looked",
})

const note = (text: string): EventDraft => ({
  type: "core.system_note",
  actor: "host",
  payload: { kind: "host", text },
})
const user = (text: string): EventDraft => ({
  type: "core.user_message",
  actor: "user",
  payload: { content: [{ type: "text", text }] },
})

/** 第 1 轮调工具、第 2 轮收尾 */
const twoTurns: ScriptedTurn[] = [{ drafts: [callTool("c1", "look", {})] }, { drafts: [say("done")] }]

function setup(script: ScriptedTurn[] | ConstructorParameters<typeof ScriptedLowering>[0] = twoTurns) {
  const log = new InMemoryEventLog()
  const lowering = new ScriptedLowering(script)
  const base: LoopConfig = {
    sessionId: SESSION,
    log,
    lowering,
    model: MODEL,
    tools: [readTool],
    ...deterministic(),
  }
  return { log, lowering, base }
}

/** 记下每次拉取的 turn；按轮次返回脚本里的草稿 */
function puller(byTurn: Record<number, readonly EventDraft[]> = {}) {
  const calls: PullInputContext[] = []
  const pullInput = (ctx: PullInputContext) => {
    calls.push(ctx)
    return byTurn[ctx.turn] ?? []
  }
  return { calls, pullInput }
}

describe("pullInput 拉取点", () => {
  it("第 2 轮调模型前拉到 [note, user]：落在上一轮 tool_result 之后、本轮 beforeModel 说明之前，模型看得见", async () => {
    const { log, lowering, base } = setup()
    const { calls, pullInput } = puller({ 2: [note("background"), user("change of plan")] })
    // 模拟 pins / perception：每轮 beforeModel 写一条说明
    const perception: Socket = {
      name: "perception-like",
      beforeModel: (ctx) => {
        ctx.emit({ type: "core.system_note", actor: "system", payload: { kind: "perception", text: "p" } })
        return undefined
      },
    }
    const { result } = await drain(runLoop({ ...base, input: "go", pullInput, sockets: [perception] }))
    expect(result.status).toBe("done")
    expect(calls.map(({ sessionId, turn }) => ({ sessionId, turn }))).toEqual([
      { sessionId: SESSION, turn: 1 },
      { sessionId: SESSION, turn: 2 },
    ])

    const log2 = await all(log)
    const resultIdx = log2.findIndex((e) => e.type === "core.tool_result")
    const after = log2.slice(resultIdx + 1)
    // budget_usage 在 tool_result 之后（上一轮的用量），随后是拉到的两条，再是本轮的感知说明
    const noteIdx = after.findIndex((e) => e.type === "core.system_note" && e.payload.kind === "host")
    const userIdx = after.findIndex((e) => e.type === "core.user_message")
    const percIdx = after.findIndex((e) => e.type === "core.system_note" && e.payload.kind === "perception")
    expect(noteIdx).toBeGreaterThanOrEqual(0)
    expect(userIdx).toBe(noteIdx + 1)
    expect(percIdx).toBeGreaterThan(userIdx)
    // 连续 seq、同一 at
    const [n, u] = [after[noteIdx], after[userIdx]] as [CoreEvent, CoreEvent]
    expect(u.seq).toBe(n.seq + 1)
    expect(u.at).toBe(n.at)

    // 第 2 次模型请求里可见、顺序一致
    const textOf = (e: Event): string | undefined => {
      const c = e as CoreEvent
      if (c.type === "core.system_note") return c.payload.text
      if (c.type === "core.user_message") return (c.payload.content[0] as { text: string }).text
      return undefined
    }
    const seenTexts = (lowering.requests[1]?.events ?? []).map(textOf).filter((t) => t !== undefined)
    expect(seenTexts.filter((t) => ["go", "background", "change of plan", "p"].includes(t))).toEqual([
      "go",
      "p",
      "background",
      "change of plan",
      "p",
    ])
    // 第 1 次请求还没有
    expect((lowering.requests[0]?.events ?? []).map(textOf)).not.toContain("change of plan")
  })

  it("返回空数组与不传 pullInput：日志逐字相同（回归）", async () => {
    const a = setup()
    await drain(runLoop({ ...a.base, input: "go" }))
    const b = setup()
    await drain(runLoop({ ...b.base, input: "go", pullInput: () => [] }))
    expect(await all(b.log)).toEqual(await all(a.log))
  })

  it("ctx.timeline 与该轮拉取前的日志逐条相同（id / seq）", async () => {
    const { log, base } = setup()
    const seen: { turn: number; ids: string[]; seqs: number[]; logIds: string[] }[] = []
    const { result } = await drain(
      runLoop({
        ...base,
        input: "go",
        pullInput: async ({ turn, timeline }) => {
          const logIds = (await all(log)).map((e) => e.id)
          seen.push({
            turn,
            ids: timeline.map((e) => e.id),
            seqs: timeline.map((e) => e.seq),
            logIds,
          })
          return []
        },
      }),
    )
    expect(result.status).toBe("done")
    expect(seen).toHaveLength(2)
    for (const s of seen) {
      expect(s.ids).toEqual(s.logIds)
      expect(s.seqs).toEqual(s.seqs.map((_, i) => i + 1))
    }
  })

  for (const [label, makeAbort] of [
    ["起步前 signal 已中止", "start"],
    ["模型调用中途中止", "mid"],
  ] as const) {
    it(`返回空数组与不传 pullInput：${label}时日志去掉 id / at 后逐字相同（server 一律装 pullInput 的对照）`, async () => {
      const arm = async (withPull: boolean) => {
        const controller = new AbortController()
        if (makeAbort === "start") controller.abort()
        const { log, base } = setup((_input, turn) => {
          if (turn === 1) controller.abort()
          return turn === 0
            ? { drafts: [callTool("c1", "look", {})] }
            : { drafts: [say("late")], outcome: { stopReason: "aborted" } }
        })
        await drain(
          runLoop({
            ...base,
            input: "go",
            signal: controller.signal,
            ...(withPull ? { pullInput: () => [] } : {}),
          }),
        )
        return (await all(log)).map(({ id: _id, at: _at, ...rest }) => rest)
      }
      expect(await arm(true)).toEqual(await arm(false))
    })
  }

  it("补跑 pending 的那轮不拉：拉到的输入落在补出的 tool_result 之后", async () => {
    const approvalTool = defineTool<Record<string, never>>({
      name: "look",
      description: "",
      inputSchema: { type: "object" },
      risk: "low",
      needsApproval: true,
      execute: () => "looked",
    })
    const { log, base } = setup()
    const cfg = { ...base, tools: [approvalTool] }
    const first = await drain(runLoop({ ...cfg, input: "go" }))
    expect(first.result.status).toBe("paused")

    const { calls, pullInput } = puller({ 1: [user("new info")] })
    const { result } = await drain(
      runLoop({ ...cfg, pullInput, decisions: [{ toolCallId: "c1", approved: true, by: "boss" }] }),
    )
    expect(result.status).toBe("done")
    // 补跑轮不计轮次也不拉；补齐后的第一个模型轮才拉，turn = 1
    expect(calls.map(({ sessionId, turn }) => ({ sessionId, turn }))).toEqual([
      { sessionId: SESSION, turn: 1 },
    ])
    const tl = await all(log)
    const resultSeq = tl.find((e) => e.type === "core.tool_result")?.seq ?? 0
    const pulledSeq = tl.filter((e) => e.type === "core.user_message").at(-1)?.seq ?? 0
    expect(pulledSeq).toBeGreaterThan(resultSeq)
  })

  it("已触顶 maxTurns 不拉，照旧 paused(budget)", async () => {
    const { base } = setup(() => ({ drafts: [callTool(`c${Math.random()}`, "look", {})] }))
    const { calls, pullInput } = puller()
    const { result } = await drain(runLoop({ ...base, input: "go", maxTurns: 2, pullInput }))
    expect(result.status).toBe("paused")
    if (result.status === "paused") expect(result.reason).toBe("budget")
    expect(calls.map((c) => c.turn)).toEqual([1, 2])
  })

  it("自然收尾不再拉：一轮 run 只拉一次", async () => {
    const { base } = setup([{ drafts: [say("hi")] }])
    const { calls, pullInput } = puller()
    const { result } = await drain(runLoop({ ...base, input: "go", pullInput }))
    expect(result.status).toBe("done")
    expect(calls).toHaveLength(1)
  })

  it("回调两次返回同一批：照写两次（循环不去重，认领由宿主做）", async () => {
    const { log, base } = setup()
    const same = [user("dup")]
    await drain(runLoop({ ...base, pullInput: () => same }))
    const dups = (await all(log)).filter((e) => e.type === "core.user_message")
    expect(dups).toHaveLength(2)
  })
})

describe("pullInput 中止与失败", () => {
  it("拉取期间宿主中止：拉到的不写，按本轮开始前中止暂停", async () => {
    const { log, base } = setup()
    const controller = new AbortController()
    const { result } = await drain(
      runLoop({
        ...base,
        input: "go",
        signal: controller.signal,
        pullInput: ({ turn }) => {
          if (turn === 2) {
            controller.abort()
            return [user("late")]
          }
          return []
        },
      }),
    )
    expect(result.status).toBe("paused")
    if (result.status === "paused") expect(result.reason).toBe("host")
    const texts = (await all(log))
      .filter((e) => e.type === "core.user_message")
      .map((e) => (e.type === "core.user_message" ? (e.payload.content[0] as { text: string }).text : ""))
    expect(texts).toEqual(["go"])
  })

  it("拉取期间用户停止：同样不写，按停止收尾", async () => {
    const { log, base } = setup()
    const controller = new AbortController()
    const { result } = await drain(
      runLoop({
        ...base,
        input: "go",
        signal: controller.signal,
        pullInput: ({ turn }) => {
          if (turn === 2) {
            controller.abort(new RunStop())
            return [user("late")]
          }
          return []
        },
      }),
    )
    expect(result.status).toBe("paused")
    if (result.status === "paused") {
      expect(result.reason).toBe("host")
      expect(result.interruptions).toEqual([{ kind: "host", note: STOPPED_NOTE }])
    }
    expect((await all(log)).filter((e) => e.type === "core.user_message")).toHaveLength(1)
  })

  it("中止期间回调 reject（宿主把同一个 signal 传给读库）：不记 core.error，直接按中止暂停", async () => {
    const { log, base } = setup()
    const controller = new AbortController()
    const { result } = await drain(
      runLoop({
        ...base,
        input: "go",
        signal: controller.signal,
        pullInput: ({ turn }) => {
          if (turn === 2) {
            controller.abort()
            throw new Error("aborted")
          }
          return []
        },
      }),
    )
    expect(result.status).toBe("paused")
    expect((await all(log)).filter((e) => e.type === "core.error")).toHaveLength(0)
  })

  it("中止期间返回值不合规：按中止暂停，不以 error 收场", async () => {
    const { base } = setup()
    const controller = new AbortController()
    const { result } = await drain(
      runLoop({
        ...base,
        input: "go",
        signal: controller.signal,
        pullInput: ({ turn }) => {
          if (turn === 2) controller.abort()
          return (turn === 2 ? undefined : []) as unknown as readonly EventDraft[]
        },
      }),
    )
    expect(result.status).toBe("paused")
  })

  it("回调抛出连 String() 都会抛的值：照样 fail-open，run 照跑", async () => {
    const { log, base } = setup()
    const { result } = await drain(
      runLoop({
        ...base,
        input: "go",
        pullInput: ({ turn }) => {
          if (turn === 2) throw Object.create(null)
          return []
        },
      }),
    )
    expect(result.status).toBe("done")
    const err = (await all(log)).find((e) => e.type === "core.error")
    expect(err?.type === "core.error" && err.payload.message).toBe(
      "pullInput threw: a value that cannot be printed",
    )
  })

  it("回调抛错：记一条 core.error（host、retryable），模型看不到，run 照跑", async () => {
    const { log, lowering, base } = setup()
    const { result } = await drain(
      runLoop({
        ...base,
        input: "go",
        pullInput: ({ turn }) => {
          if (turn === 2) throw new Error("db down")
          return []
        },
      }),
    )
    expect(result.status).toBe("done")
    const errors = (await all(log)).filter((e) => e.type === "core.error")
    expect(errors).toHaveLength(1)
    const err = errors[0]
    if (err?.type !== "core.error") throw new Error("unreachable")
    expect(err.payload).toMatchObject({
      category: "host",
      retryable: true,
      message: "pullInput threw: db down",
      detail: { phase: "pullInput" },
    })
    for (const req of lowering.requests) expect(types(req.events)).not.toContain("error")
  })

  const invalid: [string, unknown][] = [
    ["undefined", undefined],
    ["非数组（单条草稿）", user("x")],
    [
      "core.tool_result",
      [{ type: "core.tool_result", actor: "tool", payload: { toolCallId: "c1", name: "look", content: [] } }],
    ],
    [
      "core.approval_decision",
      [
        {
          type: "core.approval_decision",
          actor: "host",
          payload: { toolCallId: "c1", approved: true, by: "x" },
        },
      ],
    ],
    [
      "core 载荷畸形（content 不是数组）",
      [{ type: "core.user_message", actor: "user", payload: { content: "hi" } }],
    ],
    ["非法 actor", [{ type: "core.user_message", actor: "boss", payload: { content: [] } }]],
    ["未登记的 ext.*", [{ type: "ext.unknown", actor: "host", payload: {} }]],
    [
      "system_note kind 是旧类别名 budget",
      [{ type: "core.system_note", actor: "host", payload: { kind: "budget", text: "x" } }],
    ],
    [
      "壳字段 trust 拼错",
      [{ type: "core.user_message", actor: "host", trust: "trusted", payload: { content: [] } }],
    ],
    ["合规的后面跟一条不合规", [user("ok"), { type: "core.compaction", actor: "model", payload: {} }]],
  ]
  for (const [label, value] of invalid) {
    it(`返回值不合规（${label}）：core.error(input) + status error，这一批一条不写`, async () => {
      const { log, base } = setup()
      const { result } = await drain(
        runLoop({
          ...base,
          input: "go",
          pullInput: ({ turn }) => (turn === 2 ? (value as readonly EventDraft[]) : []),
        }),
      )
      expect(result.status).toBe("error")
      if (result.status === "error") {
        expect(result.error.payload.category).toBe("input")
        expect(result.error.payload.detail).toEqual({ phase: "pullInput" })
      }
      const tl = await all(log)
      expect(tl.filter((e) => e.type === "core.user_message")).toHaveLength(1)
      // 终结 error：core.error 与 run_ended(error) 同批收尾
      expect(tl.at(-2)?.type).toBe("core.error")
      expect(tl.at(-1)?.payload).toEqual({ status: "error", category: "input" })
    })
  }
})

describe("checkPulledDrafts 导出与草稿壳字段", () => {
  const registry = createCoreRegistry()
  const messageOf = (fn: () => unknown) => {
    try {
      fn()
    } catch (err) {
      expect(err).toBeInstanceOf(RangeError)
      return (err as Error).message
    }
    throw new Error("应当抛出")
  }

  it("缺省 label 与循环内文案逐字相同；传 label 只换三句开头，input draft … 不变", () => {
    expect(messageOf(() => checkPulledDrafts(null, registry))).toBe(
      "pullInput must return an array of event drafts, got null",
    )
    expect(messageOf(() => checkPulledDrafts(null, registry, "submit"))).toBe(
      "submit must return an array of event drafts, got null",
    )
    const compaction = [{ type: "core.compaction", actor: "model", payload: {} }]
    expect(messageOf(() => checkPulledDrafts(compaction, registry, "submit"))).toBe(
      "submit draft rejects event type core.compaction: only core.user_message, core.system_note or ext.* are accepted",
    )
    const ghost = [{ type: "ext.ghost", actor: "host", payload: {} }]
    expect(messageOf(() => checkPulledDrafts(ghost, registry, "submit"))).toBe(
      "submit draft type ext.ghost is not registered",
    )
    const badActor = [{ type: "core.user_message", actor: "boss", payload: { content: [] } }]
    expect(messageOf(() => checkPulledDrafts(badActor, registry, "submit"))).toBe(
      "input draft actor must be user, model, tool, system or host, got boss",
    )
  })

  it("壳字段不合规：文案按 field / expect / 值的展示规则", () => {
    const one = (shell: Record<string, unknown>) =>
      messageOf(() =>
        checkPulledDrafts(
          [{ type: "core.user_message", actor: "host", payload: { content: [] }, ...shell }],
          registry,
        ),
      )
    expect(one({ trust: "trusted" })).toBe(
      "input draft field trust must be principal|system|model|untrusted, got trusted",
    )
    expect(one({ parentId: 3 })).toBe("input draft field parentId must be a string or undefined, got 3")
    expect(one({ provenance: { ref: "x" } })).toBe(
      "input draft field provenance must be { source: string }, got an object",
    )
    expect(one({ replay: null })).toBe("input draft field replay must be an object or undefined, got null")
    expect(one({ trust: () => 1 })).toBe(
      "input draft field trust must be principal|system|model|untrusted, got a function",
    )
    expect(one({ parentId: [1] })).toBe(
      "input draft field parentId must be a string or undefined, got an array",
    )
    expect(one({ parentId: 1n })).toBe("input draft field parentId must be a string or undefined, got bigint")
  })

  it("起步 input 的草稿壳字段不合规：抛 RangeError，一条不写", async () => {
    const { log, base } = setup()
    const gen = runLoop({
      ...base,
      input: {
        type: "core.user_message",
        actor: "host",
        trust: "trusted",
        payload: { content: [] },
      } as never,
    })
    await expect(drain(gen)).rejects.toThrow(RangeError)
    expect(await all(log)).toEqual([])
  })
})
