/**
 * 模型写过的笔记在一次请求里只出现一次：脑子模块 + 真降级层，数真正交出去的请求体
 * （docs/implementation-plans/2026-12-29-自己写的话只出现一次.md §4）。TanStack 路径的同类用例在 adapter-tanstack-ai。
 */
import {
  type CoreEvent,
  type CoreEventOf,
  type Event,
  InMemoryEventLog,
  type LoopConfig,
  type Lowering,
  type ModelRef,
  roughTokenEstimate,
  runLoop,
} from "@reinsjs/core"
import { callTool, ScriptedLowering, type ScriptedTurn, say } from "@reinsjs/core/testing"
import { anthropic, deepseek, openai } from "@reinsjs/lowering-fetch"
import { anthropic as piAnthropic, openai as piOpenai } from "@reinsjs/lowering-pi"
import { describe, expect, it } from "vitest"
import { compact } from "./compact/index.js"
import { pins } from "./pins/index.js"

const LINES: Record<string, { model: ModelRef; lowering: Lowering }> = {
  "fetch Chat": deepseek("deepseek-flash", { apiKey: "k" }),
  "fetch Anthropic": anthropic("claude-sonnet-5-6", { apiKey: "k" }),
  "fetch Responses": openai("gpt-5.4", { apiKey: "k" }),
  "pi Anthropic": piAnthropic("claude-sonnet-5", { apiKey: "k" }),
  "pi Responses": piOpenai("gpt-5.4", { apiKey: "k" }),
}

/** 真降级层翻译、脚本模型作答：不联网，每次请求的消息列表留在 requests 里 */
function recorded(real: Lowering, script: readonly ScriptedTurn[]) {
  const scripted = new ScriptedLowering(script)
  const requests: unknown[][] = []
  const lowering: Lowering = {
    capabilities: (m) => real.capabilities(m),
    toRequest(input) {
      const payload = real.toRequest(input).payload as {
        body?: { messages?: unknown[]; input?: unknown[] }
        context?: { messages: unknown[] }
      }
      requests.push(payload.body?.messages ?? payload.body?.input ?? payload.context?.messages ?? [])
      return scripted.toRequest(input)
    },
    stream: (req, ctx) => scripted.stream(req as Parameters<typeof scripted.stream>[0], ctx),
  }
  return { lowering, requests, sent: scripted.requests }
}

const read = {
  name: "read",
  description: "Read a file.",
  inputSchema: { type: "object" },
  risk: "low" as const,
  execute: () => "file body",
}

async function play(
  line: { model: ModelRef; lowering: Lowering },
  script: readonly ScriptedTurn[],
  extra: Partial<LoopConfig> = {},
) {
  const log = new InMemoryEventLog()
  const { lowering, requests, sent } = recorded(line.lowering, script)
  let t = 1_800_000_000_000
  let n = 0
  const gen = runLoop({
    sessionId: "s1",
    log,
    lowering,
    model: line.model,
    tools: [read],
    input: "开始",
    sockets: [compact(), pins()],
    now: () => ++t,
    newId: () => `id${++n}`,
    ...extra,
  })
  let step = await gen.next()
  while (!step.done) step = await gen.next()
  expect(step.value.status).toBe("done")
  const events: CoreEvent[] = []
  for await (const e of log.read("s1")) events.push(e as CoreEvent)
  return { requests, sent, events }
}

/** 原文在一次请求里出现几次、各在谁名下；Responses 的调用没有 role，按 type 记 */
function placesOf(messages: readonly unknown[] | undefined, text: string): string[] {
  return (messages ?? []).flatMap((m) => {
    const { role, type } = m as { role?: string; type?: string }
    const times = JSON.stringify(m).split(text).length - 1
    return Array.from({ length: times }, () => role ?? type ?? "?")
  })
}
const inCall = (places: readonly string[]) =>
  places.length === 1 && ["assistant", "function_call"].includes(places[0] as string)

const NOTE = "Keep the old tables until October"
const pin = (id: string, args: Record<string, unknown>) => callTool(id, "pin", args)
const fold = (id: string, args: Record<string, unknown> = {}) =>
  callTool(id, "compact", { summary: "Migration half done", ...args })
const DONE: ScriptedTurn = { drafts: [say("好")] }

describe.each(Object.entries(LINES))("%s：笔记只出现一次", (_name, line) => {
  it("钉住后接着干，同批还有别的调用：只在调用里，不在用户位置", async () => {
    const { requests } = await play(line, [
      { drafts: [pin("p1", { text: NOTE }), callTool("r1", "read", {})] },
      { drafts: [callTool("r2", "read", {})] },
      DONE,
    ])
    expect(placesOf(requests[0], NOTE)).toEqual([])
    for (const r of requests.slice(1)) expect(inCall(placesOf(r, NOTE))).toBe(true)
  })

  it("整理折走了那次调用：另外贴一份，在摘要之后、带编号", async () => {
    const { requests } = await play(line, [
      { drafts: [pin("p1", { text: NOTE }), callTool("r1", "read", {})] },
      { drafts: [fold("k1")] },
      DONE,
    ])
    expect(inCall(placesOf(requests[1], NOTE))).toBe(true)
    const places = placesOf(requests[2], NOTE)
    expect(places).toHaveLength(1)
    expect(inCall(places)).toBe(false)
    const body = JSON.stringify(requests[2])
    expect(body).toMatch(/<system_note kind=\\"pin\\" id=\\"1\\">/)
    expect(body.indexOf(NOTE)).toBeGreaterThan(body.indexOf("[Summary of earlier conversation]"))
  })

  it("整理时留住了钉它的那一轮；同批又整理又钉（两种先后）：都只在调用里", async () => {
    const kept = await play(line, [
      { drafts: [callTool("r1", "read", {})] },
      { drafts: [pin("p1", { text: NOTE })] },
      { drafts: [fold("k1", { keepRecentTurns: 1 })] },
      DONE,
    ])
    expect(kept.events.some((e) => e.type === "core.compaction")).toBe(true)
    expect(inCall(placesOf(kept.requests[3], NOTE))).toBe(true)
    for (const drafts of [
      [fold("k1"), pin("p1", { text: NOTE })],
      [pin("p1", { text: NOTE }), fold("k1")],
    ]) {
      const same = await play(line, [{ drafts: [callTool("r1", "read", {})] }, { drafts }, DONE])
      expect(same.events.some((e) => e.type === "core.compaction")).toBe(true)
      expect(inCall(placesOf(same.requests[2], NOTE))).toBe(true)
    }
  })

  it("折过一次的笔记被换掉：旧的不见，新的只在换它的那次调用里", async () => {
    const { requests } = await play(line, [
      { drafts: [pin("p1", { text: NOTE })] },
      { drafts: [fold("k1")] },
      { drafts: [pin("p2", { text: "Drop them in November", replaces: 1 })] },
      DONE,
    ])
    expect(placesOf(requests[2], NOTE)).toHaveLength(1)
    expect(placesOf(requests[3], NOTE)).toEqual([])
    expect(inCall(placesOf(requests[3], "Drop them in November"))).toBe(true)
  })
})

const CHAT = LINES["fetch Chat"] as { model: ModelRef; lowering: Lowering }

describe("不该变的", () => {
  const tokens = (events: readonly Event[]) => events.reduce((s, e) => s + roughTokenEstimate(e), 0)

  it("每次请求记下的 contextEstimate 等于实际送出视图的估算，整理前后都是；日志与 ctx.events 里笔记一条不少", async () => {
    const seen: number[] = []
    const watch = {
      name: "watch",
      beforeModel: (ctx: { events: readonly Event[] }) => {
        seen.push(ctx.events.filter((e) => e.type === "core.system_note").length)
        return undefined
      },
    }
    const { sent, events } = await play(
      CHAT,
      [{ drafts: [pin("p1", { text: NOTE }), callTool("r1", "read", {})] }, { drafts: [fold("k1")] }, DONE],
      { sockets: [compact(), pins(), watch] },
    )
    const usage = events.filter((e): e is CoreEventOf<"core.budget_usage"> => e.type === "core.budget_usage")
    expect(usage.map((e) => e.payload.contextEstimate)).toEqual(sent.map((r) => tokens(r.events)))
    expect(seen).toEqual([0, 1, 1])
    expect(events.filter((e) => e.type === "core.system_note")).toHaveLength(1)
  })

  it("阈值兜底折走那次调用：笔记进 pinsKept；裁剪前后每次请求里原文都恰好一次", async () => {
    // 兜底摘要的目录按"工具名(入参前 100 字)"列被裁的调用，短笔记会整句落在那一行里（它是目录，不是又贴一遍）；用长过它的一条数
    const long = `${NOTE}, ${"because the finance export still reads them every night ".repeat(3).trim()}`
    // 每条按 100 估、窗口 1000 → 触发线 850：第 5 次请求前后过线
    const { requests, events } = await play(
      deepseek("deepseek-flash", { apiKey: "k", contextWindow: 1000 }),
      [
        { drafts: [pin("p1", { text: long })] },
        ...Array.from({ length: 4 }, (_, i) => ({ drafts: [callTool(`r${i}`, "read", {})] })),
        DONE,
      ],
      { projection: { estimate: () => 100 } },
    )
    const cuts = events.filter((e): e is CoreEventOf<"core.compaction"> => e.type === "core.compaction")
    const note = events.find((e) => e.type === "core.system_note")
    expect(cuts.map((c) => [c.payload.decidedBy, c.payload.pinsKept])).toEqual([["threshold", [note?.id]]])
    const after = requests.slice(1).map((r) => placesOf(r, long))
    expect(after.map((p) => p.length)).toEqual([1, 1, 1, 1, 1])
    expect(inCall(after[0] as string[])).toBe(true)
    expect(inCall(after.at(-1) as string[])).toBe(false)
  })
})
