/**
 * 上下文校准（B8；2026-12-25 起估多了也修正，Onkeep 建议 10）。
 * 数字取自 Onkeep 的真实样本：窗口 600K，上次请求估算 236.5K（其中思考 157.5K）、实际 103.1K，差额 −133.4K。
 */
import { describe, expect, it } from "vitest"
import type { Event } from "../events/base.js"
import type { BudgetUsagePayload, CoreEvent, CoreEventPayloads, ErrorPayload } from "../events/core.js"
import { createCoreEvent } from "../events/create.js"
import { createCoreRegistry } from "../events/registry.js"
import { runLoop } from "../loop/run-loop.js"
import { defineTool } from "../loop/tools.js"
import type { RunResult, Socket, TurnContext } from "../loop/types.js"
import type { LoweringOutcome, ModelRef } from "../lowering/types.js"
import { InMemoryEventLog } from "../store/in-memory.js"
import { callTool, ScriptedLowering, say, think } from "../testing/scripted-lowering.js"
import { calibrateTokens, contextOverheadOf, estimateThinking } from "./calibration.js"
import { estimateTotal, roughTokenEstimate } from "./estimate.js"
import { project } from "./project.js"

const registry = createCoreRegistry()
const NOW = 1_800_000_000_000
const MODEL: ModelRef = { provider: "relay", id: "m1" }

function ev<T extends CoreEvent["type"]>(seq: number, type: T, payload: CoreEventPayloads[T]) {
  return createCoreEvent(registry, {
    type,
    payload,
    sessionId: "s1",
    seq,
    actor: type === "core.user_message" ? "user" : type.startsWith("core.model_") ? "model" : "system",
    at: NOW + seq,
    id: `e${seq}`,
  }) as Event
}
/** 正文就写"估多少 token"，估算函数照读：用例里的数字一眼能对上 */
const user = (seq: number, tokens: number) =>
  ev(seq, "core.user_message", { content: [{ type: "text", text: String(tokens) }] })
const text = (seq: number, tokens: number) => ev(seq, "core.model_text", { text: String(tokens) })
const thinking = (seq: number, tokens: number) => ev(seq, "core.model_thinking", { text: String(tokens) })
const estimate = (event: Event): number => {
  const e = event as CoreEvent
  switch (e.type) {
    case "core.user_message":
      return Number(e.payload.content[0]?.type === "text" ? e.payload.content[0].text : 0)
    case "core.model_text":
    case "core.model_thinking":
      return Number(e.payload.text)
    case "core.compaction":
      return e.payload.decidedBy === "threshold" ? 10 : Number(e.payload.summary)
    default:
      return 0
  }
}
const usage = (seq: number, over: Partial<BudgetUsagePayload> = {}) =>
  ev(seq, "core.budget_usage", {
    tokens: { input: 103_100, output: 5 },
    toolCalls: 0,
    wallMs: 1,
    contextEstimate: 236_500,
    thinkingEstimate: 157_500,
    model: MODEL,
    ...over,
  })
const error = (seq: number, over: Partial<ErrorPayload> = {}) =>
  ev(seq, "core.error", { category: "provider", message: "400 too long", retryable: false, ...over })

describe("修正方向与封底（Onkeep 样本）", () => {
  const LIMIT = 600_000
  const percentOf = (timeline: Event[]) => {
    const { stats } = project({ timeline, budget: { contextLimit: LIMIT }, model: MODEL, estimate, now: NOW })
    return Math.round((stats.contextTokens / LIMIT) * 100)
  }

  it("触发整理那一刻：估算 250K 读成 42%，按实际用量修正后 19%", () => {
    const timeline = [thinking(1, 160_000), text(2, 90_000), usage(3)]
    expect(percentOf(timeline)).toBe(19)
  })

  it("又读进 300K 的大文件：67%，文件不跟着打折", () => {
    const timeline = [thinking(1, 160_000), text(2, 76_500), usage(3), user(4, 300_000)]
    expect(percentOf(timeline)).toBe(67)
  })

  it("刚整理完：思考只剩 5K，最多减 5K，不会读成负数", () => {
    const timeline = [
      thinking(1, 155_000),
      text(2, 90_000),
      usage(3),
      ev(4, "core.compaction", { coversSeq: [1, 3], summary: "10000", decidedBy: "model", pinsKept: [] }),
      thinking(5, 5_000),
      text(6, 25_000),
    ]
    expect(percentOf(timeline)).toBe(6)
  })

  it("供应商没报用量、库里记成 0：不减，仍是 42%", () => {
    const timeline = [thinking(1, 160_000), text(2, 90_000), usage(3, { tokens: { input: 0, output: 0 } })]
    expect(percentOf(timeline)).toBe(42)
  })

  it("calibrateTokens / estimateThinking", () => {
    expect(calibrateTokens(100, 30, 20)).toBe(120)
    expect(calibrateTokens(100, 30, -20)).toBe(80)
    expect(calibrateTokens(100, 30, -50)).toBe(70)
    expect(calibrateTokens(100, 0, -50)).toBe(100)
    expect(estimateThinking([thinking(1, 7), text(2, 100), thinking(3, 5)], estimate)).toBe(12)
  })
})

describe("contextOverheadOf：估多了，这次用量信不信得过", () => {
  it("可信：返回负数；不传 model 时老调用行为不变，负值按 0", () => {
    expect(contextOverheadOf([usage(1)], MODEL)).toBe(-133_400)
    expect(contextOverheadOf([usage(1)])).toBe(0)
  })

  it("模型不同、没带模型、没带思考估算（老日志）：按 0", () => {
    expect(contextOverheadOf([usage(1)], { ...MODEL, id: "m2" })).toBe(0)
    expect(contextOverheadOf([usage(1)], { ...MODEL, provider: "other" })).toBe(0)
    const { model: _m, ...noModel } = usage(1).payload as BudgetUsagePayload
    expect(contextOverheadOf([ev(1, "core.budget_usage", noModel)], MODEL)).toBe(0)
    const { thinkingEstimate: _t, ...noThinking } = usage(1).payload as BudgetUsagePayload
    expect(contextOverheadOf([ev(1, "core.budget_usage", noThinking)], MODEL)).toBe(0)
  })

  it("用量为 0、低于正文估算的一半（只报了未命中缓存的部分）：按 0；刚好一半可信；缓存读写算在实际里", () => {
    // 正文估算 236.5K − 157.5K = 79K，一半 39.5K
    const at = (input: number, cacheRead = 0) =>
      contextOverheadOf([usage(1, { tokens: { input, output: 5, cacheRead } })], MODEL)
    expect(at(0)).toBe(0)
    expect(at(39_499)).toBe(0)
    expect(at(39_500)).toBe(-197_000)
    expect(at(500, 102_600)).toBe(-133_400)
  })

  it("之后有请求因内容被拒（400 / 413 / 422，或不可重试又取不出状态码）：按 0", () => {
    for (const over of [
      { message: "400 prompt is too long" },
      { message: "413 request too large" },
      { message: "422 unprocessable" },
      { message: "something broke", category: "lowering" },
      { message: "400 bad request", category: "tanstack-ai" },
    ]) {
      expect(contextOverheadOf([usage(1), error(2, over)], MODEL)).toBe(0)
    }
    // 说不清的外壳（中转站回 200 + JSON 错误）、用量为空：保守算被拒
    for (const over of [
      { message: '200 {"error":"something broke"}' },
      { message: "something broke", detail: { usage: undefined } },
      { message: "something broke", detail: { usage: { input: 0, output: 0 } } },
    ]) {
      expect(contextOverheadOf([usage(1), error(2, over)], MODEL)).toBe(0)
    }
    // 被拒在前、用量在后：那次请求已经成功，照新用量算
    expect(contextOverheadOf([error(1), usage(2)], MODEL)).toBe(-133_400)
  })

  it("文案说了上下文超长：不看外壳是 200 还是 5xx、标没标可重试，都按 0", () => {
    for (const message of [
      '200 {"error":{"message":"prompt is too long: 210000 tokens > 200000 maximum"}}',
      "500 Input is too long for requested model.",
      "502 This model's maximum context length is 131072 tokens",
      "context_length_exceeded: too many tokens",
      "Your input exceeds the context window of this model",
      "input length and max_tokens exceed context limit",
    ]) {
      for (const retryable of [true, false]) {
        expect(contextOverheadOf([usage(1), error(2, { message, retryable })], MODEL)).toBe(0)
      }
    }
  })

  it("与上下文大小无关的失败不影响：可重试的、欠费与 Key 失效、工具 / 宿主错误、适配器“客户端工具没拦住”", () => {
    for (const over of [
      { message: "400 bad request", retryable: true },
      { message: "503 overloaded", retryable: true },
      { message: "the model took too long to respond", retryable: true },
      { message: "400 Your credit balance is too low" },
      { message: "insufficient_quota: quota exceeded" },
      { message: '200 {"error":{"type":"authentication_error"}}' },
      { message: "[missing_api_key] no key", category: "lowering", detail: { name: "LoweringError" } },
      { message: "[invalid_request] orphan", category: "lowering", detail: { name: "LoweringError" } },
      { message: "content_filter", detail: { partialOutput: 1 } },
      { message: "refusal", detail: { usage: { input: 103_100, output: 0 } } },
      { message: "401 invalid key" },
      { message: "402 insufficient balance" },
      { message: "403 forbidden" },
      { message: "404 model not found" },
      { message: "hook failed", category: "host" },
      { message: "bad input", category: "input" },
      { message: "not blocked", category: "tanstack-ai", detail: { toolCallId: "c1" } },
    ]) {
      expect(contextOverheadOf([usage(1), error(2, over)], MODEL)).toBe(-133_400)
    }
  })
})

describe("阈值兜底按校准后的真实上下文裁", () => {
  const timeline = [thinking(1, 400), text(2, 50), user(3, 50), thinking(4, 100), text(5, 500), user(6, 380)]
  const run = (overheadTokens: number) =>
    project({
      timeline,
      budget: { contextLimit: 1000, reserveTokens: 100, overheadTokens },
      estimate,
      now: NOW,
    })

  it("估算 1480 过线 900，但思考 500 都没算进输入：校准后 980 仍过线就裁，855 没过线就不裁", () => {
    const wide = project({
      timeline: [...timeline.slice(0, 5), user(6, 255)],
      budget: { contextLimit: 1000, reserveTokens: 100, overheadTokens: -600 },
      estimate,
      now: NOW,
    })
    expect(wide.stats).toMatchObject({ estimatedTokens: 1355, contextTokens: 855, overBudget: false })
    expect(wide.emitted).toEqual([])
    expect(run(-600).emitted).toHaveLength(1)
  })

  it("裁到回落线以内，且每个切点按裁剪后剩下的思考重新封底", () => {
    // 只裁第一轮时：估算 1040，若照旧减满 450 是 590（以为够了），但剩下的思考只有 100，真实是 940
    const r = run(-450)
    expect(r.events.map((e) => e.type)).toEqual(["core.compaction", "core.user_message"])
    expect(r.stats).toMatchObject({
      estimatedTokens: 390,
      contextTokens: 390,
      overheadTokens: -450,
      overBudget: false,
    })
  })

  it("非有限的修正抛 RangeError", () => {
    for (const bad of [Number.NaN, Number.NEGATIVE_INFINITY]) {
      expect(() => run(bad)).toThrow(`budget.overheadTokens must be a finite number, got ${bad}`)
    }
  })
})

describe("runLoop 端到端", () => {
  const noop = defineTool<Record<string, never>>({
    name: "noop",
    risk: "low",
    description: "什么都不做",
    inputSchema: { type: "object" },
    execute: () => "ok",
  })
  const SYSTEM = 1000
  const TURNS = 30
  /** 每轮想 1000 token；counts = 供应商算不算历史思考 */
  const provider =
    (counts: boolean) =>
    (
      input: { events: readonly Event[] },
      turn: number,
    ): { drafts: never[]; outcome: Partial<LoweringOutcome> } => {
      const total = estimateTotal(input.events, roughTokenEstimate)
      const real = SYSTEM + total - (counts ? 0 : estimateThinking(input.events, roughTokenEstimate))
      const drafts =
        turn < TURNS ? [think("t".repeat(4000)), callTool(`c${turn}`, "noop", {})] : [say("done")]
      return { drafts: drafts as never[], outcome: { usage: { input: real, output: 5 } } }
    }
  async function drain(gen: AsyncGenerator<Event, RunResult>): Promise<RunResult> {
    while (true) {
      const step = await gen.next()
      if (step.done) return step.value
    }
  }
  async function run(counts: boolean) {
    const log = new InMemoryEventLog()
    const lowering = new ScriptedLowering(provider(counts), { capabilities: { contextWindow: 20_000 } })
    const budgets: TurnContext["budget"][] = []
    const probe: Socket = {
      beforeModel: (ctx) => {
        budgets.push({ ...ctx.budget })
        return undefined
      },
    }
    const base = { sessionId: "s1", log, lowering, tools: [noop], sockets: [probe], maxTurns: 100 }
    await drain(runLoop({ ...base, model: MODEL, input: "开始" }))
    const timeline: CoreEvent[] = []
    for await (const e of log.read("s1")) timeline.push(e as CoreEvent)
    return { base, budgets, timeline, folds: timeline.filter((e) => e.type === "core.compaction") }
  }

  it("供应商不算历史思考：想了 30 轮、估算早已过窗口，也不触发兜底；用量事件带思考估算与模型", async () => {
    const { budgets, timeline, folds } = await run(false)
    expect(folds).toEqual([])
    expect(budgets.at(-1)?.used).toBeGreaterThan(20_000)
    // 读数比真实多出的只有最近一轮还没校准到的思考
    expect(budgets.at(-1)?.contextTokens).toBeLessThan(3_500)
    const last = timeline.filter((e) => e.type === "core.budget_usage").at(-1)
    expect(last?.payload).toMatchObject({ model: MODEL })
    expect(last?.payload).toMatchObject({ thinkingEstimate: TURNS * 1004 })
  })

  it("供应商算历史思考：照旧在过线那一轮兜底，时机与改动前相同", async () => {
    const { timeline, folds } = await run(true)
    // 期望值是同一段剧本在改动前（c38aa05）跑出来的：第 16 轮后首次折叠，全程两次
    const before = timeline.filter((e) => e.type === "core.model_thinking" && e.seq < (folds[0]?.seq ?? 0))
    expect(before).toHaveLength(16)
    expect(folds.map((f) => (f.payload as { coversSeq: unknown }).coversSeq)).toEqual([
      [2, 25],
      [2, 67],
    ])
  })

  it("Socket 改了送出的视图：思考估算取真正送出的，不取投影的", async () => {
    const log = new InMemoryEventLog()
    const dropThinking: Socket = {
      beforeModel: (ctx) => ({ events: ctx.events.filter((e) => e.type !== "core.model_thinking") }),
    }
    const lowering = new ScriptedLowering(
      [{ drafts: [think("t".repeat(4000)), callTool("c1", "noop", {})] }, { drafts: [say("done")] }],
      { capabilities: { contextWindow: 20_000 } },
    )
    await drain(
      runLoop({
        sessionId: "s1",
        log,
        lowering,
        tools: [noop],
        sockets: [dropThinking],
        model: MODEL,
        input: "开始",
      }),
    )
    const estimates: unknown[] = []
    for await (const e of log.read("s1")) {
      if (e.type === "core.budget_usage") estimates.push((e.payload as BudgetUsagePayload).thinkingEstimate)
    }
    expect(estimates).toEqual([0, 0])
  })

  it("中途换模型：换后第一次请求按保守估算", async () => {
    const { base, budgets } = await run(false)
    budgets.length = 0
    await drain(
      runLoop({
        ...base,
        lowering: new ScriptedLowering([{ drafts: [say("好")] }], {
          capabilities: { contextWindow: 200_000 },
        }),
        model: { provider: "relay", id: "m2" },
        input: "继续",
      }),
    )
    expect(budgets[0]?.contextTokens).toBe(budgets[0]?.used)
    expect(budgets[0]?.used).toBeGreaterThan(20_000)
  })
})
