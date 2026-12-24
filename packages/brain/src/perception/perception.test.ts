import {
  type CoreEvent,
  type CoreEventOf,
  createCoreEvent,
  createCoreRegistry,
  defineTool,
  type Event,
  type EventDraft,
  estimateTotal,
  InMemoryEventLog,
  type LoopConfig,
  type RunResult,
  roughTokenEstimate,
  runLoop,
  type TurnContext,
} from "@reinsjs/core"
import { callTool, ScriptedLowering, type ScriptedTurn, say, think } from "@reinsjs/core/testing"
import { describe, expect, it } from "vitest"
import { pins } from "../pins/pins.js"
import { lastVisiblePerceptionNote, perception } from "./perception.js"
import { contextOverheadOf, type PerceptionReading, readPerception } from "./reading.js"
import { renderPerception } from "./render.js"
import { compactNumber, countTier, rangeTier } from "./tiers.js"

const registry = createCoreRegistry()
const MODEL = { provider: "scripted", id: "scripted" }
const SESSION = "s1"
type Note = CoreEventOf<"core.system_note">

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

/** 三轮剧本：想 → 调工具 → 再调工具 → 回答 */
const THREE_TURNS: ScriptedTurn[] = [
  { drafts: [think("先算 2+3"), callTool("c1", "add", { a: 2, b: 3 })] },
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

const notesOf = (events: readonly Event[]): Note[] =>
  events.filter((e): e is Note => e.type === "core.system_note" && (e as Note).payload.kind === "perception")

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
    systemPrompt: "你是计算器",
    input: "2+3 再加 4 等于几？",
    ...deterministic(),
    ...extra,
  }
}

describe("perception × runLoop：注入位置与 prompt cache 约束", () => {
  it("首轮在 user 消息之后、模型输出之前追加一条 perception 说明，带结构化读数；不动系统提示与工具表", async () => {
    const log = new InMemoryEventLog()
    const lowering = new ScriptedLowering(THREE_TURNS)
    const { result } = await drain(runLoop(config(lowering, log, { sockets: [perception()] })))
    expect(result.status).toBe("done")

    const logged = await all(log)
    // 起步的 tools_bound 排在最前（模型不可见），感知说明仍夹在 user 消息与模型输出之间
    expect(logged.slice(0, 4).map((e) => e.type)).toEqual([
      "core.tools_bound",
      "core.user_message",
      "core.system_note",
      "core.model_thinking",
    ])
    const note = logged[2] as Note
    expect(note.actor).toBe("system")
    expect(note.payload.kind).toBe("perception")
    // 缺省链（带阈值兜底）的上下文行整行锁死：OPT-261105-1 只在无兜底时去掉括号，这里必须逐字不变
    expect(note.payload.text.split("\n")[1]).toBe(
      "- Context window used: <50% (the harness cuts the oldest turns mechanically at 85%)",
    )
    expect(note.payload.text).toContain(
      "Compactions so far: 0 (nothing has been folded; everything above is verbatim)",
    )
    // 累计 token 与未折叠轮数只进读数，缺省文字不报（2026-10-30 OnSet 反馈）
    expect(note.payload.text).not.toContain("tokens used")
    expect(note.payload.text).not.toContain("Unfolded")
    expect(note.payload.text).not.toContain("budget remaining")
    expect(note.payload.text).not.toContain("spilled")
    const reading = (note.payload.meta as { reading: { contextUsage: { level: number } } }).reading
    expect(reading.contextUsage).toEqual({ level: 0, label: "<50%" })

    // 模型第一轮看到的最后一条就是它（约束 1：只追加在末尾）
    const first = lowering.requests[0]
    expect(first?.events.at(-1)?.id).toBe(note.id)
    // 约束 3：系统提示与工具表三轮逐字相同
    for (const req of lowering.requests) {
      expect(req.systemPrompt).toBe("你是计算器")
      expect(req.tools).toEqual(lowering.requests[0]?.tools)
    }
  })

  it("档位不变就不再追加：三轮只有一条说明，且每轮模型都仍能看到它（约束 2：不删不隐藏）", async () => {
    const log = new InMemoryEventLog()
    const lowering = new ScriptedLowering(THREE_TURNS)
    await drain(runLoop(config(lowering, log, { sockets: [perception()] })))
    const notes = notesOf(await all(log))
    expect(notes).toHaveLength(1)
    expect(lowering.requests).toHaveLength(3)
    for (const req of lowering.requests) {
      expect(notesOf(req.events).map((n) => n.id)).toEqual([notes[0]?.id])
    }
  })

  it("累计 token 与轮数跨档不追加：缺省文字不报这两项，档位设得再密也只有一条说明", async () => {
    const log = new InMemoryEventLog()
    const lowering = new ScriptedLowering(THREE_TURNS)
    // 剧本每轮用量 15 token：两项每轮都跨档，读数在变，文字不变
    await drain(
      runLoop(config(lowering, log, { sockets: [perception({ turnTiers: [0, 1], tokenTiers: [1, 20] })] })),
    )
    expect(notesOf(await all(log))).toHaveLength(1)
  })

  it("变档才追加新的一条，旧的留在原位：自定义 render 报轮数、档位设 [0, 1] 时三轮三条，每条都在当轮请求的末尾", async () => {
    const log = new InMemoryEventLog()
    const lowering = new ScriptedLowering(THREE_TURNS)
    // 数的是本轮之前已完成的模型轮：第 1 轮 0、第 2 轮 1、第 3 轮 2
    const render = (r: PerceptionReading) => `Unfolded history: ${r.unfoldedTurns.label} turns`
    await drain(runLoop(config(lowering, log, { sockets: [perception({ turnTiers: [0, 1], render })] })))
    const notes = notesOf(await all(log))
    expect(notes.map((n) => n.payload.text.match(/Unfolded history: (\S+) turns/)?.[1])).toEqual([
      "≤0",
      "1",
      ">1",
    ])
    lowering.requests.forEach((req, i) => {
      // 本轮看到 i+1 条说明，最新的一条殿后；更早的仍按原顺序留在历史里
      expect(notesOf(req.events).map((n) => n.id)).toEqual(notes.slice(0, i + 1).map((n) => n.id))
      expect(req.events.at(-1)?.id).toBe(notes[i]?.id)
    })
  })

  it("给了 limits 才报余量：按最紧的一维；余量跨档时追加新说明", async () => {
    const log = new InMemoryEventLog()
    const lowering = new ScriptedLowering(THREE_TURNS)
    // 剧本每轮用量 input 10 / output 5；上限 40：第 1 轮已花 0（≥50%）、第 2 轮 15（≥50%）、第 3 轮 30（剩 25% → 20%–50%）
    await drain(runLoop(config(lowering, log, { sockets: [perception({ limits: { totalTokens: 40 } })] })))
    const notes = notesOf(await all(log))
    expect(
      notes.map((n) => n.payload.text.match(/Run budget remaining: (\S+) \(tightest: (\w+)\)/)?.slice(1)),
    ).toEqual([
      ["≥50%", "totalTokens"],
      ["20%–50%", "totalTokens"],
    ])
  })
})

// ---- 纯函数层 ----

function fakeCtx(over: {
  events?: Event[]
  timeline?: Event[]
  budget?: Partial<TurnContext["budget"]>
  emitted?: EventDraft[]
}): TurnContext {
  const emitted = over.emitted ?? []
  return {
    session: { id: SESSION, turn: 1 },
    events: over.events ?? [],
    timeline: over.timeline ?? over.events ?? [],
    log: new InMemoryEventLog(),
    batch: { calls: [], results: [], held: [], resumed: false, events: [] },
    tools: [],
    model: MODEL,
    capabilities: {
      api: "scripted",
      midConversationSystem: true,
      thinkingReplay: true,
      parallelTools: true,
      taskBudget: false,
      deferredTools: false,
      images: true,
      contextWindow: 1000,
      maxOutputTokens: 100,
    },
    budget: {
      contextLimit: 1000,
      targetTokens: 850,
      autoTruncates: true,
      used: 0,
      // 没单独给校准值时，视为校准量为 0
      contextTokens: over.budget?.used ?? 0,
      tokensSpent: 0,
      turns: 0,
      toolCalls: 0,
      wallMs: 0,
      ...over.budget,
    },
    emit: (d) => emitted.push(d),
  }
}

let seq = 0
const ev = <T extends CoreEvent["type"]>(
  type: T,
  payload: CoreEventOf<T>["payload"],
  actor: Event["actor"],
) =>
  createCoreEvent(registry, {
    type,
    payload,
    actor,
    sessionId: SESSION,
    seq: ++seq,
    at: seq,
    id: `e${seq}`,
  } as Parameters<typeof createCoreEvent>[1]) as Event

const thresholds = {
  usage: [0.5, 0.7, 0.85],
  turns: [5, 15, 40],
  tokens: [10_000, 50_000, 200_000, 1_000_000],
  spills: [3, 10],
  remaining: [0.05, 0.2, 0.5],
}

describe("档位离散化", () => {
  it("连续量：边界值归上一档；两端开口", () => {
    const pct = (r: number) => `${Math.round(r * 100)}%`
    expect(rangeTier(0.49, [0.5, 0.7, 0.85], pct)).toEqual({ level: 0, label: "<50%" })
    expect(rangeTier(0.5, [0.5, 0.7, 0.85], pct)).toEqual({ level: 1, label: "50%–70%" })
    expect(rangeTier(0.85, [0.5, 0.7, 0.85], pct)).toEqual({ level: 3, label: "≥85%" })
    expect(rangeTier(1.2, [0.5, 0.7, 0.85], pct)).toEqual({ level: 3, label: "≥85%" })
  })

  it("计数量：≤b0 / b0+1–b1 / >bn；相邻边界只差 1 时标签是单个数", () => {
    expect(countTier(5, [5, 15, 40])).toEqual({ level: 0, label: "≤5" })
    expect(countTier(6, [5, 15, 40])).toEqual({ level: 1, label: "6–15" })
    expect(countTier(41, [5, 15, 40])).toEqual({ level: 3, label: ">40" })
    expect(countTier(2, [1, 2])).toEqual({ level: 1, label: "2" })
  })

  it("大数缩写", () => {
    expect([999, 10_000, 50_000, 1_500_000].map(compactNumber)).toEqual(["999", "10k", "50k", "1.5M"])
  })

  it("非升序边界在构造时拒绝", () => {
    expect(() => perception({ usageTiers: [0.7, 0.5] })).toThrow(RangeError)
    expect(() => perception({ turnTiers: [5, 5] })).toThrow(RangeError)
    expect(() => perception({ tokenTiers: [Number.NaN] })).toThrow(RangeError)
  })
})

describe("readPerception：读数来源与口径", () => {
  it("可见事件算轮数与外溢，完整日志算整理次数与累计 token（含缓存读写）", () => {
    const user = ev("core.user_message", { content: [{ type: "text", text: "hi" }] }, "user")
    const t1 = ev("core.model_text", { text: "a" }, "model")
    const call = ev("core.tool_call", { toolCallId: "c", name: "x", args: {} }, "model")
    const spilledResult = ev(
      "core.tool_result",
      { toolCallId: "c", name: "x", content: [], isError: false, spilled: { blobId: "b", summary: "s" } },
      "tool",
    )
    const usage = ev(
      "core.budget_usage",
      { tokens: { input: 1000, output: 500, cacheRead: 20_000, cacheWrite: 3_000 }, toolCalls: 1, wallMs: 1 },
      "system",
    )
    const t2 = ev("core.model_text", { text: "b" }, "model")
    const compaction = ev(
      "core.compaction",
      { coversSeq: [1, 2], summary: "…", decidedBy: "model", pinsKept: [] },
      "model",
    )
    const timeline = [user, t1, call, spilledResult, usage, t2, compaction]
    // 投影把 user / t1 折掉了，模型只看到摘要与其后的内容
    const visible = [compaction, call, spilledResult, t2]
    const r = readPerception(fakeCtx({ events: visible, timeline, budget: { used: 700 } }), thresholds)
    expect(r.contextUsage).toEqual({ level: 2, label: "70%–85%" })
    expect(r.autoFoldAt).toBe("85%")
    // call 与 t2 之间隔着 tool_result，所以是两轮
    expect(r.unfoldedTurns).toEqual({ level: 0, label: "≤5" })
    expect(r.compactions).toBe(1)
    expect(r.sessionTokens).toEqual({ level: 1, label: "10k–50k" })
    expect(r.spilledResults).toEqual({ level: 1, label: "1–3" })
    expect(r.budgetRemaining).toBeUndefined()
  })

  it("外溢为 0 单独占 level 0；余量取最紧一维，用尽时为 0 不为负", () => {
    const r = readPerception(fakeCtx({ budget: { tokensSpent: 90, turns: 3, toolCalls: 50 } }), thresholds, {
      totalTokens: 100,
      turns: 10,
      toolCalls: 40,
    })
    expect(r.spilledResults).toEqual({ level: 0, label: "0" })
    expect(r.budgetRemaining).toEqual({ level: 0, label: "<5%", tightest: "toolCalls" })
    expect(renderPerception(r)).toContain("Run budget remaining: <5% (tightest: toolCalls)")
  })

  it('有媒体被拒后移出："全都逐字在上文"补一句例外；没有时文字逐字不变', () => {
    const omitted = ev(
      "core.media_omitted",
      { reason: "media_limit", stage: "all", parts: [{ seq: 1, indexes: [0] }] },
      "system",
    )
    const before = readPerception(fakeCtx({ timeline: [] }), thresholds)
    expect(before.mediaOmitted).toBe(false)
    expect(renderPerception(before)).toContain(
      "- Compactions so far: 0 (nothing has been folded; everything above is verbatim)",
    )
    const after = readPerception(fakeCtx({ timeline: [omitted] }), thresholds)
    expect(after.mediaOmitted).toBe(true)
    const except = ', except media replaced by an "omitted" placeholder)'
    expect(renderPerception(after)).toContain(`everything above is verbatim${except}`)
    expect(renderPerception({ ...after, compactions: 1 })).toContain(`still shown above is verbatim${except}`)
  })
})

describe("perception：投影链没有阈值兜底时不承诺机械裁剪（OPT-261105-1）", () => {
  it("读数不带 autoFoldAt，上下文行去掉整个括号；meta.reading 也没有这个键", () => {
    const r = readPerception(fakeCtx({ budget: { used: 700, autoTruncates: false } }), thresholds)
    expect(r).not.toHaveProperty("autoFoldAt")
    const text = renderPerception(r)
    expect(text.split("\n")[1]).toBe("- Context window used: 70%–85%")
    expect(text).not.toContain("cuts the oldest")

    const emitted: EventDraft[] = []
    perception().beforeModel?.(fakeCtx({ emitted, budget: { used: 700, autoTruncates: false } }))
    const note = emitted[0] as { payload: { text: string; meta: { reading: PerceptionReading } } }
    expect(note.payload.meta.reading).not.toHaveProperty("autoFoldAt")
    expect(note.payload.text).not.toContain("mechanically")
  })
})

describe("perception Socket：判重与重注入", () => {
  const usage = (level: number) => ({ used: [100, 600, 800, 900][level] as number })

  it("视图里没有感知说明（首轮或被折叠掉）就注入；有且文字相同就不注入", () => {
    const socket = perception()
    const emitted: EventDraft[] = []
    const ctx = fakeCtx({ emitted, budget: usage(0) })
    socket.beforeModel?.(ctx)
    expect(emitted).toHaveLength(1)
    const draft = emitted[0] as { payload: { text: string } }

    // 把这条说明放进视图，再问一次：不追加
    const note = ev("core.system_note", { kind: "perception", text: draft.payload.text }, "system")
    const again: EventDraft[] = []
    socket.beforeModel?.(fakeCtx({ emitted: again, events: [note], budget: usage(0) }))
    expect(again).toHaveLength(0)

    // 折叠后视图里看不到它（只在完整日志里）：重新注入
    const folded: EventDraft[] = []
    socket.beforeModel?.(fakeCtx({ emitted: folded, events: [], timeline: [note], budget: usage(0) }))
    expect(folded).toHaveLength(1)
  })

  it("只看最后一条可见说明：用量涨档再落回时按最新可见的比", () => {
    const socket = perception()
    const texts: string[] = []
    const run = (visible: Event[], level: number) => {
      const emitted: EventDraft[] = []
      socket.beforeModel?.(fakeCtx({ emitted, events: visible, budget: usage(level) }))
      const d = emitted[0] as { payload: { text: string } } | undefined
      if (d) texts.push(d.payload.text)
      return d ? ev("core.system_note", { kind: "perception", text: d.payload.text }, "system") : undefined
    }
    const n0 = run([], 0) as Event
    const n1 = run([n0], 1) as Event
    expect(run([n0, n1], 1)).toBeUndefined() // 同档不追加
    const n2 = run([n0, n1], 0) as Event // 落回 <50%：最后可见的是 50–70%，要追加
    expect(texts).toHaveLength(3)
    expect(lastVisiblePerceptionNote([n0, n1, n2])?.id).toBe(n2.id)
    expect(lastVisiblePerceptionNote([])).toBeUndefined()
  })

  it("自定义 render 生效；判重按文字，render 忽略的字段变了也不追加", () => {
    const socket = perception({ render: (r) => `usage ${r.contextUsage.label}` })
    const emitted: EventDraft[] = []
    socket.beforeModel?.(fakeCtx({ emitted, budget: usage(1) }))
    const d = emitted[0] as { payload: { text: string; meta?: unknown } }
    expect(d.payload.text).toBe("usage 50%–70%")
    expect(d.payload.meta).toHaveProperty("reading")

    const note = ev("core.system_note", { kind: "perception", text: d.payload.text }, "system")
    const compaction = ev(
      "core.compaction",
      { coversSeq: [1, 1], summary: "x", decidedBy: "model", pinsKept: [] },
      "model",
    )
    const again: EventDraft[] = []
    // 整理次数变了，但自定义文案不含它 → 模型看到的没变 → 不追加
    socket.beforeModel?.(
      fakeCtx({ emitted: again, events: [note], timeline: [compaction, note], budget: usage(1) }),
    )
    expect(again).toHaveLength(0)
  })
})

describe("perception：用上一请求的真实用量校准上下文使用率（B8）", () => {
  it("contextOverheadOf：最后一条带 contextEstimate 的 budget_usage，真实上下文 = input + 缓存读写，减去估算；不为负", () => {
    const older = ev(
      "core.budget_usage",
      { tokens: { input: 5000, output: 10 }, toolCalls: 0, wallMs: 1, contextEstimate: 1000 },
      "system",
    )
    const noEstimate = ev(
      "core.budget_usage",
      { tokens: { input: 9000, output: 10 }, toolCalls: 0, wallMs: 1 },
      "system",
    )
    const latest = ev(
      "core.budget_usage",
      {
        tokens: { input: 1000, output: 10, cacheRead: 2000, cacheWrite: 500 },
        toolCalls: 0,
        wallMs: 1,
        contextEstimate: 1500,
      },
      "system",
    )
    expect(contextOverheadOf([older, noEstimate, latest])).toBe(2000)
    // 没有可对照的请求 → 0；真实比估算还小（估算偏高）→ 0 不为负
    expect(contextOverheadOf([noEstimate])).toBe(0)
    const over = ev(
      "core.budget_usage",
      { tokens: { input: 100, output: 1 }, toolCalls: 0, wallMs: 1, contextEstimate: 900 },
      "system",
    )
    expect(contextOverheadOf([over])).toBe(0)
  })

  it("读数用校准值：估算 21% 加上 2500 开销后跨到 50%–70% 档；calibrate:false 回到纯估算", () => {
    const ctx = fakeCtx({
      budget: { used: 1700, contextTokens: 4200, contextLimit: 8000, targetTokens: 6800 },
    })
    const r = readPerception(ctx, thresholds)
    expect(r.contextOverhead).toBe(2500)
    expect(r.contextUsage).toEqual({ level: 1, label: "50%–70%" })
    const raw = readPerception(ctx, thresholds, undefined, { calibrate: false })
    expect(raw.contextOverhead).toBe(0)
    expect(raw.contextUsage).toEqual({ level: 0, label: "<50%" })
    // 供应商没把历史思考算进输入：校准往下减，开销为负
    const less = readPerception(
      fakeCtx({ budget: { used: 7000, contextTokens: 3000, contextLimit: 8000, targetTokens: 6800 } }),
      thresholds,
    )
    expect(less.contextOverhead).toBe(-4000)
    expect(less.contextUsage).toEqual({ level: 0, label: "<50%" })
  })

  it("余量只看单次 run 四维、取最紧一维；上下文使用率另有 contextUsage 一行，不进余量", () => {
    const ctx = fakeCtx({ budget: { used: 7900, contextLimit: 8000, targetTokens: 6800, toolCalls: 3 } })
    const r = readPerception(ctx, thresholds, { toolCalls: 10 })
    expect(r.contextUsage).toEqual({ level: 3, label: "≥85%" })
    expect(r.budgetRemaining).toEqual({ level: 3, label: "≥50%", tightest: "toolCalls" })
    // 直接调用纯函数不经构造期校验：非正上限跳过，不出余量行
    expect(readPerception(ctx, thresholds, { toolCalls: 0 }).budgetRemaining).toBeUndefined()
  })

  it("limits 与 budget 同一个校验：已删除的 contextTokens、非正上限都在构造期拒绝", () => {
    expect(() => perception({ limits: { contextTokens: 1 } as never })).toThrow(
      /^perception\.limits\.contextTokens was removed; /,
    )
    expect(() => perception({ limits: { turns: 0 } })).toThrow(
      /^perception\.limits\.turns must be a positive finite number/,
    )
    expect(() => perception({ limits: { turns: 5 } })).not.toThrow()
  })

  it("循环里：第二轮读数吃到第一轮的真实用量，档位随之上跳并追加新说明", async () => {
    const log = new InMemoryEventLog()
    // 窗口 4000：估算不到 10%；第一轮真实 input 2500 远大于估算 → 第二轮校准后 ≥ 50%
    const lowering = new ScriptedLowering(
      [
        { drafts: [callTool("c1", "add", { a: 2, b: 3 })], outcome: { usage: { input: 2500, output: 5 } } },
        { drafts: [callTool("c2", "add", { a: 5, b: 4 })], outcome: { usage: { input: 2600, output: 5 } } },
        { drafts: [say("答案是 9")] },
      ],
      { capabilities: { contextWindow: 4000 } },
    )
    await drain(runLoop(config(lowering, log, { sockets: [perception()] })))
    const notes = notesOf(await all(log))
    expect(notes.length).toBeGreaterThanOrEqual(2)
    const levels = notes.map(
      (n) => (n.payload.meta as { reading: { contextUsage: { level: number } } }).reading.contextUsage.level,
    )
    expect(levels[0]).toBe(0)
    expect(levels[1]).toBeGreaterThanOrEqual(1)
    // 日志里的 budget_usage 带估算，回放时能重算同一读数
    const usages = (await all(log)).filter(
      (e) => e.type === "core.budget_usage",
    ) as CoreEventOf<"core.budget_usage">[]
    expect(usages.every((u) => typeof u.payload.contextEstimate === "number")).toBe(true)
  })

  it("段起点注入的大常驻快照不被当成固定开销重复计：下一轮读数贴近真实、不误触兜底（全库审查 2026-11-25 #20）", async () => {
    const log = new InMemoryEventLog()
    // 窗口 45000、兜底线 38250；快照约 2 万 token，真实固定开销恒为 1000 → 真实上下文约 21000（≈47%）
    const lowering = new ScriptedLowering(
      (input, turn) => {
        const usage = { input: estimateTotal(input.events, roughTokenEstimate) + 1000, output: 5 }
        return turn < 2
          ? { drafts: [callTool(`c${turn}`, "add", { a: 1, b: 2 })], outcome: { usage } }
          : { drafts: [say("好")], outcome: { usage } }
      },
      { capabilities: { contextWindow: 45000 } },
    )
    const big = "word ".repeat(16000)
    await drain(
      runLoop(
        config(lowering, log, {
          tools: [{ ...addTool, risk: "low" }],
          sockets: [pins({ pins: [{ name: "idx", snapshot: () => big }] }), perception()],
        }),
      ),
    )
    const logged = await all(log)
    expect(logged.some((e) => e.type === "core.compaction")).toBe(false)
    for (const n of notesOf(logged)) {
      const reading = (n.payload.meta as { reading: PerceptionReading }).reading
      expect(reading.contextOverhead).toBeLessThanOrEqual(1000)
      expect(reading.contextUsage.label).not.toBe("≥85%")
    }
  })

  it("阈值兜底折叠的那一轮，读数的整理次数已算上本轮投影新造的 compaction，不再说 nothing has been folded（全库审查 2026-11-25 #21）", async () => {
    const log = new InMemoryEventLog()
    const big = defineTool<Record<string, never>>({
      name: "big",
      description: "返回一大段",
      risk: "low",
      inputSchema: { type: "object" },
      execute: () => "y ".repeat(2000),
    })
    // 窗口 6000：每轮一个约 1000 token 的结果，几轮后兜底开始机械折叠
    const lowering = new ScriptedLowering(
      (_input, turn) => ({ drafts: turn < 8 ? [callTool(`c${turn}`, "big", {})] : [say("好")] }),
      { capabilities: { contextWindow: 6000 } },
    )
    await drain(
      runLoop(
        config(lowering, log, { tools: [big], sockets: [perception({ calibrate: false })], maxTurns: 20 }),
      ),
    )
    const logged = await all(log)
    const folds = logged.filter((e) => e.type === "core.compaction")
    expect(folds.length).toBeGreaterThanOrEqual(2)
    // 每条感知说明报的整理次数 = 它之前日志里的 compaction 数
    for (const n of notesOf(logged)) {
      const reading = (n.payload.meta as { reading: PerceptionReading }).reading
      expect(reading.compactions).toBe(folds.filter((f) => f.seq < n.seq).length)
    }
    // 模型每次看到的最后一条感知说明，不会在视图里已有折叠摘要时说"什么都没折叠"
    for (const req of lowering.requests) {
      if (!req.events.some((e) => e.type === "core.compaction")) continue
      const last = notesOf(req.events).at(-1)
      expect(last?.payload.text).not.toContain("nothing has been folded")
    }
  })

  it("感知报 ≥85% 的那一轮，阈值兜底同轮就折（2026-10-30 onset-pause：此前兜底只比估算，报了不折）", async () => {
    const log = new InMemoryEventLog()
    // 窗口 4000、兜底线 3400。第一轮真实上下文 3450：估算只有几十，校准后第二轮读数 ≥85%
    const lowering = new ScriptedLowering(
      [
        { drafts: [callTool("c1", "add", { a: 2, b: 3 })], outcome: { usage: { input: 3450, output: 5 } } },
        { drafts: [say("答案是 5")] },
      ],
      { capabilities: { contextWindow: 4000 } },
    )
    await drain(runLoop(config(lowering, log, { sockets: [perception()] })))
    const logged = await all(log)
    const notes = notesOf(logged)
    expect(notes.length).toBeGreaterThanOrEqual(2)
    const reading = (notes[1]?.payload.meta as { reading: PerceptionReading } | undefined)?.reading
    if (!reading) throw new Error("second perception note missing its reading")
    expect(reading.contextUsage.label).toBe("≥85%")
    expect(reading.autoFoldAt).toBe("85%")
    // 兜底 compaction 落在第二次请求之前（第一条模型输出之后、第二条之前）
    const firstOutput = logged.findIndex((e) => e.type === "core.tool_call")
    const secondOutput = logged.findIndex((e, i) => i > firstOutput && e.type === "core.model_text")
    const folded = logged.findIndex((e) => e.type === "core.compaction")
    expect(folded).toBeGreaterThan(firstOutput)
    expect(folded).toBeLessThan(secondOutput)
    expect((logged[folded] as CoreEventOf<"core.compaction">).payload.decidedBy).toBe("threshold")
  })
})
