import {
  type CoreEvent,
  defineTool,
  type Event,
  InMemoryEventLog,
  type LoopConfig,
  type RunResult,
  runLoop,
  type Socket,
  type TurnContext,
} from "@reinsjs/core"
import { callTool, ScriptedLowering, type ScriptedTurn, say } from "@reinsjs/core/testing"
import { describe, expect, it } from "vitest"
import { handoff } from "../handoff/index.js"
import {
  assertLimits,
  BUDGET_PAUSE_CODE,
  type BudgetHit,
  budget,
  budgetUsedOf,
  checkBudget,
  defaultBudgetNote,
} from "./budget.js"

const MODEL = { provider: "scripted", id: "scripted" }
const SESSION = "s1"

function deterministic() {
  let t = 1_800_000_000_000
  let n = 0
  return { now: () => ++t, newId: () => `id${++n}` }
}

const addTool = defineTool<{ a: number; b: number }>({
  name: "add",
  description: "两数相加",
  inputSchema: { type: "object", properties: { a: { type: "number" }, b: { type: "number" } } },
  execute: ({ a, b }) => a + b,
})

/** 三轮：两轮工具调用 + 一轮收尾；每轮用量固定 input 10 / output 5 */
const THREE_TURNS: ScriptedTurn[] = [
  { drafts: [callTool("c1", "add", { a: 2, b: 3 })] },
  { drafts: [callTool("c2", "add", { a: 5, b: 4 })] },
  { drafts: [say("答案是 9")] },
]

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

function config(
  lowering: ScriptedLowering,
  log: InMemoryEventLog,
  extra: Partial<LoopConfig> = {},
): LoopConfig {
  return {
    sessionId: SESSION,
    log,
    lowering,
    model: MODEL,
    tools: [addTool],
    input: "算",
    ...deterministic(),
    ...extra,
  }
}

function pausedBudget(result: RunResult): string {
  expect(result.status).toBe("paused")
  if (result.status !== "paused") throw new Error("unreachable")
  expect(result.reason).toBe("budget")
  expect(result.interruptions).toHaveLength(1)
  const i = result.interruptions[0]
  if (i?.kind !== "budget") throw new Error("unreachable")
  return i.note
}

const fakeBudget = (over: Partial<TurnContext["budget"]> = {}): TurnContext["budget"] => ({
  contextLimit: 200_000,
  targetTokens: 170_000,
  autoTruncates: true,
  used: 1000,
  contextTokens: 1000,
  tokensSpent: 0,
  turns: 0,
  toolCalls: 0,
  wallMs: 0,
  ...over,
})

describe("budget：纯函数", () => {
  it("上限必须是正的有限数", () => {
    expect(() => assertLimits({ totalTokens: 100, turns: 1 })).not.toThrow()
    expect(() => assertLimits({})).not.toThrow()
    expect(() => assertLimits({ totalTokens: 0 })).toThrow(RangeError)
    expect(() => assertLimits({ turns: -1 })).toThrow(RangeError)
    expect(() => assertLimits({ wallMs: Number.POSITIVE_INFINITY })).toThrow(RangeError)
    expect(() => budget({ limits: { toolCalls: Number.NaN } })).toThrow(RangeError)
    expect(() => assertLimits({ totalTokens: 0 })).toThrow(
      /^budget\.limits\.totalTokens must be a positive finite number, got 0$/,
    )
    // 值为 undefined 的键：宿主没打算设上限，跳过
    expect(() => assertLimits({ turns: undefined } as never)).not.toThrow()
  })

  it("只认四维：已删除的 contextTokens 与拼错的维度名在构造期拒绝（宿主以为有上限其实没有是 fail-open）", () => {
    expect(() => budget({ limits: { contextTokens: 1 } as never })).toThrow(
      /^budget\.limits\.contextTokens was removed; /,
    )
    expect(() => budget({ limits: { turn: 3 } as never })).toThrow(
      /^budget\.limits has unknown dimension turn; /,
    )
    // 先查键再查值：contextTokens 给了非法值也报"已删除"
    expect(() => assertLimits({ contextTokens: 0 } as never)).toThrow(/contextTokens was removed/)
    // 多键时先查完全部键：排在前面的非法值不抢先报
    expect(() => assertLimits({ turns: 0, contextTokens: 1 } as never)).toThrow(/contextTokens was removed/)
    expect(() => assertLimits({ turns: 0, turn: 3 } as never)).toThrow(/has unknown dimension turn/)
    // 值为 undefined 的已删除键同样跳过
    expect(() => assertLimits({ contextTokens: undefined } as never)).not.toThrow()
    // 报错前缀可换（perception 共用）
    expect(() => assertLimits({ turn: 3 } as never, "perception.limits")).toThrow(
      /^perception\.limits has unknown dimension turn; /,
    )
  })

  it("用量：四维都是本次 run 的计数，不看请求级读数", () => {
    const used = budgetUsedOf(
      fakeBudget({
        lastUsage: { input: 1000, output: 50, cacheRead: 8000, cacheWrite: 500 },
        tokensSpent: 2000,
        turns: 3,
        toolCalls: 4,
        wallMs: 5000,
      }),
    )
    expect(used).toEqual({ totalTokens: 2000, turns: 3, toolCalls: 4, wallMs: 5000 })
  })

  it("触顶 = 用量 ≥ 上限；只查给了的维度；按字段顺序列出全部触顶项", () => {
    const b = fakeBudget({
      lastUsage: { input: 100, output: 1 },
      tokensSpent: 200,
      turns: 5,
      toolCalls: 9,
      wallMs: 60,
    })
    expect(checkBudget(b, {})).toEqual([])
    expect(checkBudget(b, { totalTokens: 201, turns: 6 })).toEqual([])
    expect(checkBudget(b, { totalTokens: 200 })).toEqual([
      { dimension: "totalTokens", used: 200, limit: 200 },
    ])
    expect(checkBudget(b, { wallMs: 50, toolCalls: 3, turns: 1000 })).toEqual([
      { dimension: "toolCalls", used: 9, limit: 3 },
      { dimension: "wallMs", used: 60, limit: 50 },
    ])
  })

  it("缺省说明只有一种口径：列出触顶维度与用量/上限，续跑即新额度", () => {
    const note = defaultBudgetNote([
      { dimension: "totalTokens", used: 213_000, limit: 200_000 },
      { dimension: "toolCalls", used: 51, limit: 50 },
    ])
    // 与删 contextTokens 之前"只有 run 级维度触顶"那一支逐字相同
    expect(note).toBe(
      "Run budget reached: totalTokens 213000/200000, toolCalls 51/50. Paused for the host to decide whether to grant more; resuming the session starts a fresh run budget.",
    )
  })
})

describe("budget × runLoop", () => {
  it("totalTokens 触顶且模型还要继续 → paused(budget)，note 说明维度；本轮工具结果已入日志", async () => {
    const log = new InMemoryEventLog()
    const lowering = new ScriptedLowering(THREE_TURNS)
    // 每轮 15 token：第一轮 15 < 20，第二轮累计 30 ≥ 20 → 第二轮结束时暂停
    const { result } = await drain(
      runLoop(config(lowering, log, { sockets: [budget({ limits: { totalTokens: 20 } })] })),
    )
    const note = pausedBudget(result)
    expect(note).toContain("totalTokens 30/20")
    expect(lowering.requests).toHaveLength(2)
    const tl = types(await all(log))
    expect(tl.slice(-3)).toEqual(["tool_result", "budget_usage", "run_paused"])
  })

  it("模型已收尾作答的轮不拦：用量早已超限，run 仍是 done", async () => {
    const log = new InMemoryEventLog()
    const lowering = new ScriptedLowering([{ drafts: [say("直接回答")] }])
    const { result } = await drain(
      runLoop(config(lowering, log, { sockets: [budget({ limits: { totalTokens: 1 } })] })),
    )
    expect(result.status).toBe("done")
  })

  it("turns / toolCalls / wallMs 各自触顶", async () => {
    const run = async (limits: Parameters<typeof budget>[0]["limits"]) => {
      const log = new InMemoryEventLog()
      const lowering = new ScriptedLowering(THREE_TURNS)
      const { result } = await drain(runLoop(config(lowering, log, { sockets: [budget({ limits })] })))
      return { result, requests: lowering.requests.length }
    }
    const turns = await run({ turns: 1 })
    expect(pausedBudget(turns.result)).toContain("turns 1/1")
    expect(turns.requests).toBe(1)

    const calls = await run({ toolCalls: 2 })
    expect(pausedBudget(calls.result)).toContain("toolCalls 2/2")
    expect(calls.requests).toBe(2)

    // deterministic() 的时钟每次读数 +1ms，第一轮结束时距 run 开始已有若干毫秒
    const wall = await run({ wallMs: 2 })
    expect(pausedBudget(wall.result)).toMatch(/wallMs \d+\/2/)
    expect(wall.requests).toBe(1)
  })

  it("wallMs 算上本轮工具执行的耗时：慢工具让本轮 onTurnEnd 就触顶，不多放一轮（全库审查 2026-11-25 #24）", async () => {
    let t = 1_800_000_000_000
    const slow = defineTool<Record<string, never>>({
      name: "slow",
      description: "跑两分钟",
      risk: "low",
      inputSchema: { type: "object" },
      execute: () => {
        t += 120_000
        return "ok"
      },
    })
    const log = new InMemoryEventLog()
    const lowering = new ScriptedLowering([
      { drafts: [callTool("c1", "slow", {})] },
      { drafts: [callTool("c2", "slow", {})] },
      { drafts: [say("好")] },
    ])
    const { result } = await drain(
      runLoop(
        config(lowering, log, {
          tools: [slow],
          now: () => ++t,
          sockets: [budget({ limits: { wallMs: 60_000 } })],
        }),
      ),
    )
    expect(lowering.requests).toHaveLength(1)
    const used = Number(/wallMs (\d+)\/60000/.exec(pausedBudget(result) ?? "")?.[1])
    expect(used).toBeGreaterThanOrEqual(120_000)
  })

  it("多维同时触顶一起列出；自定义 note", async () => {
    const log = new InMemoryEventLog()
    const lowering = new ScriptedLowering(THREE_TURNS)
    const { result } = await drain(
      runLoop(
        config(lowering, log, {
          sockets: [
            budget({
              limits: { totalTokens: 15, turns: 1 },
              note: (hits) => `超了：${hits.map((h) => h.dimension).join("+")}`,
            }),
          ],
        }),
      ),
    )
    expect(pausedBudget(result)).toBe("超了：totalTokens+turns")
  })

  it("原因码：缺省 reins.budget，随暂停落库；code 选项拿到 hits 自己算", async () => {
    const run = async (code?: (hits: readonly BudgetHit[]) => string) => {
      const log = new InMemoryEventLog()
      const { result } = await drain(
        runLoop(
          config(new ScriptedLowering(THREE_TURNS), log, {
            sockets: [budget({ limits: { totalTokens: 15, turns: 1 }, ...(code ? { code } : {}) })],
          }),
        ),
      )
      return { result, tail: (await all(log)).at(-1) }
    }

    // 缺省：不编维度（这里两维同时触顶），维度在 note 里
    const byDefault = await run()
    expect(BUDGET_PAUSE_CODE).toBe("reins.budget")
    expect(byDefault.result).toMatchObject({
      status: "paused",
      interruptions: [{ kind: "budget", code: BUDGET_PAUSE_CODE }],
    })
    expect(byDefault.tail).toMatchObject({
      type: "core.run_paused",
      payload: {
        reason: "budget",
        code: BUDGET_PAUSE_CODE,
        note: expect.stringContaining("totalTokens 15/15, turns 1/1"),
      },
    })

    // 宿主按维度自己算
    const seen: BudgetHit[][] = []
    const custom = await run((hits) => {
      seen.push([...hits])
      return `acme.budget.${hits.map((h) => h.dimension.toLowerCase()).join("-")}`
    })
    expect(seen).toEqual([
      [
        { dimension: "totalTokens", used: 15, limit: 15 },
        { dimension: "turns", used: 1, limit: 1 },
      ],
    ])
    expect(custom.tail?.payload).toMatchObject({ code: "acme.budget.totaltokens-turns" })

    // 算出来的码不合规：照常暂停（预算边界守住），码丢掉，改正处记一条非终结 core.error
    const invalid = await run(() => "acme.budget.totalTokens")
    expect(invalid.result).toMatchObject({ status: "paused", reason: "budget" })
    expect(invalid.tail?.type).toBe("core.run_paused")
    expect(invalid.tail?.payload).not.toHaveProperty("code")
  })

  it("续跑即再批一份预算：同一会话再起 runLoop，从零计，跑到 done", async () => {
    const log = new InMemoryEventLog()
    const lowering = new ScriptedLowering(THREE_TURNS)
    const cfg = config(lowering, log, { sockets: [budget({ limits: { turns: 2 } })] })
    const first = await drain(runLoop(cfg))
    expect(pausedBudget(first.result)).toContain("turns 2/2")

    if (first.result.status !== "paused") throw new Error("unreachable")
    const { input: _input, ...resumeCfg } = cfg
    const second = await drain(runLoop({ ...resumeCfg, resume: first.result.state }))
    expect(second.result.status).toBe("done")
    expect(lowering.requests).toHaveLength(3)
    const tl = types(await all(log))
    expect(tl.filter((t) => t === "run_paused")).toHaveLength(1)
    expect(tl.filter((t) => t === "run_resumed")).toHaveLength(1)
  })

  it("排在 handoff 之后：模型已决定交接就交接，不被预算暂停打断", async () => {
    const log = new InMemoryEventLog()
    const lowering = new ScriptedLowering([
      {
        drafts: [
          callTool("h1", "handoff", { summary: "先做到这", nextSteps: ["继续"], triggerMessage: "接着算" }),
        ],
      },
    ])
    const sockets: Socket[] = [handoff(), budget({ limits: { totalTokens: 1 } })]
    const { result } = await drain(runLoop(config(lowering, log, { sockets })))
    expect(result.status).toBe("handoff")
  })
})

describe("budget × 补跑批（BUG-261212-4）", () => {
  /** 等审批的写工具与第二个工具，各记执行次数 */
  function gatedSetup() {
    const counts = { gated: 0, second: 0 }
    const gated = defineTool<Record<string, never>>({
      name: "gated",
      description: "",
      inputSchema: { type: "object" },
      risk: "low",
      needsApproval: true,
      execute: () => {
        counts.gated++
        return "gated ok"
      },
    })
    const second = defineTool<Record<string, never>>({
      name: "second",
      description: "",
      inputSchema: { type: "object" },
      risk: "low",
      execute: () => {
        counts.second++
        return "second ok"
      },
    })
    return { counts, tools: [gated, second] }
  }
  const approve = [{ toolCallId: "c1", approved: true, by: "boss" }]

  it("toolCalls: 1，审批续跑：补跑执行 1 次后即暂停，模型不再被问、第二个工具执行 0 次", async () => {
    const log = new InMemoryEventLog()
    const { counts, tools } = gatedSetup()
    const sockets = [budget({ limits: { toolCalls: 1 } })]
    const first = new ScriptedLowering([{ drafts: [callTool("c1", "gated", {})] }])
    const r1 = await drain(runLoop(config(first, log, { tools, sockets })))
    expect(r1.result).toMatchObject({ status: "paused", reason: "approval" })

    const second = new ScriptedLowering([{ drafts: [callTool("c2", "second", {})] }, { drafts: [say("完")] }])
    const { input: _input, ...rest } = config(second, log, { tools, sockets, decisions: approve })
    const r2 = await drain(runLoop(rest))
    expect(pausedBudget(r2.result)).toContain("toolCalls 1/1")
    expect(counts).toEqual({ gated: 1, second: 0 })
    expect(second.requests).toHaveLength(0)
  })

  it("补跑后没触顶：照常问模型；模型收尾作答（无工具调用）不暂停，run 以 done 结束", async () => {
    const log = new InMemoryEventLog()
    const { counts, tools } = gatedSetup()
    const sockets = [budget({ limits: { toolCalls: 2 } })]
    const first = new ScriptedLowering([{ drafts: [callTool("c1", "gated", {})] }])
    await drain(runLoop(config(first, log, { tools, sockets })))
    const second = new ScriptedLowering([{ drafts: [say("完")] }])
    const { input: _input, ...rest } = config(second, log, { tools, sockets, decisions: approve })
    const r2 = await drain(runLoop(rest))
    expect(r2.result.status).toBe("done")
    expect(counts.gated).toBe(1)
    expect(second.requests).toHaveLength(1)
  })

  it("onTurnEnd 读 ctx.batch 容忍缺失（自己复制的旧循环）：没有 afterModel 记录就不拦、不抛", () => {
    const socket = budget({ limits: { toolCalls: 1 } })
    const ctx = { budget: fakeBudget({ toolCalls: 5 }) } as unknown as TurnContext
    expect(socket.onTurnEnd?.(ctx)).toBeUndefined()
    // 带 resumed 批：照查
    const resumed = {
      budget: fakeBudget({ toolCalls: 5 }),
      batch: { calls: [], results: [], held: [], resumed: true, events: [] },
    } as unknown as TurnContext
    expect(socket.onTurnEnd?.(resumed)).toMatchObject({ pause: { reason: "budget" } })
  })

  it("resumed 批与模型轮查同一份上限：四维任一在补跑批末触顶即暂停，码恒为 reins.budget", () => {
    const resumedWith = (over: Partial<TurnContext["budget"]>) =>
      ({
        budget: fakeBudget(over),
        batch: { calls: [], results: [], held: [], resumed: true, events: [] },
      }) as unknown as TurnContext
    const limits = { totalTokens: 100, turns: 3, toolCalls: 4, wallMs: 1000 }
    const socket = budget({ limits })
    expect(socket.onTurnEnd?.(resumedWith({}))).toBeUndefined()
    for (const [over, dimension] of [
      [{ tokensSpent: 100 }, "totalTokens"],
      [{ turns: 3 }, "turns"],
      [{ toolCalls: 4 }, "toolCalls"],
      [{ wallMs: 1000 }, "wallMs"],
    ] as const) {
      expect(socket.onTurnEnd?.(resumedWith(over))).toMatchObject({
        pause: { reason: "budget", code: BUDGET_PAUSE_CODE, note: expect.stringContaining(dimension) },
      })
    }
  })
})
