/**
 * 读侧兼容：同步子代理 asTool 移除（2026-12-15）之前写下的日志。
 *
 * 升级前的事件里可能有：`run_paused.awaiting` 含 `kind: "subagent"`、`run_paused.subagents`、父会话里挂着的 asTool 调用
 * （有 tool_started、无结果）。夹具全部手写原始事件，不经已删的 API——这组用例在删除前后都必须通过。
 * 机制正确性，全部假模型。
 */
import { describe, expect, it } from "vitest"
import type { Event } from "../events/base.js"
import type { CoreEvent, CoreEventPayloads, CoreEventType } from "../events/core.js"
import { createCoreEvent } from "../events/create.js"
import { createCoreRegistry } from "../events/registry.js"
import { transcriptOf } from "../replay/transcript.js"
import { InMemoryEventLog } from "../store/in-memory.js"
import { ScriptedLowering, type ScriptedTurn, say } from "../testing/scripted-lowering.js"
import { runLoop } from "./run-loop.js"
import { checkRunPaused } from "./run-marker.js"
import { runStatusOf } from "./run-status.js"
import { pendingToolCalls, serializeRunState } from "./state.js"
import { OUTCOME_UNKNOWN_TEXT, RunStop } from "./stop.js"
import { defineTool } from "./tools.js"
import type { LoopConfig, RunResult, SerializedRunState } from "./types.js"

const registry = createCoreRegistry()
const MODEL = { provider: "scripted", id: "scripted" }
const SESSION = "s1"
const CHILD = "s1:p1"

/** 升级前的 asTool 子代理工具（只用来算老状态的工具摘要；新配置里不再有它） */
const legacyExpert = defineTool<{ task: string }>({
  name: "ask_expert",
  description: "Ask the expert",
  inputSchema: { type: "object", properties: { task: { type: "string" } } },
  replayable: true,
  execute: () => "unused",
})

const LEGACY_AWAITING = {
  kind: "subagent",
  toolCallId: "p1",
  name: "ask_expert",
  childSessionId: CHILD,
  reason: "approval",
} as const

const LEGACY_SUBAGENT = {
  toolCallId: "p2",
  childSessionId: "s1:p2",
  reason: "budget",
  code: "reins.max_turns",
  note: "turns",
} as const

function event<T extends CoreEventType>(
  seq: number,
  type: T,
  payload: CoreEventPayloads[T],
  actor: Event["actor"] = "system",
): CoreEvent {
  return createCoreEvent(registry, {
    id: `e${seq}`,
    sessionId: SESSION,
    seq,
    at: 1_000 + seq,
    type,
    actor,
    payload,
  }) as CoreEvent
}

/** 一条原始 run_paused（不过注册表，模拟存储读出的行） */
const rawPaused = (payload: Record<string, unknown>) => ({
  id: "m",
  sessionId: SESSION,
  seq: 9,
  at: 9_000,
  type: "core.run_paused",
  schemaVersion: 1,
  actor: "system",
  trust: "system",
  payload,
})

/**
 * 升级前的父会话：asTool 调用 p1 的子 run 停在审批上、冒泡到父——tool_started 已补写、无结果，
 * 最后一条 run_paused 的 awaiting 是 subagent 那一项、state 按带着 ask_expert 的工具表签
 */
async function legacyParentLog(): Promise<{ log: InMemoryEventLog; state: SerializedRunState }> {
  const head = [
    event(1, "core.tools_bound", { toolNames: ["ask_expert"], configHash: "legacy", marksEnd: true }),
    event(2, "core.user_message", { content: [{ type: "text", text: "go" }] }, "user"),
    event(3, "core.tool_call", { toolCallId: "p1", name: "ask_expert", args: { task: "t" } }, "model"),
    event(4, "core.tool_started", { toolCallId: "p1" }),
  ]
  const state = await serializeRunState({
    sessionId: SESSION,
    lastSeq: 5,
    pending: pendingToolCalls(head),
    configHash: "legacy",
    model: MODEL,
    tools: [legacyExpert],
  })
  const paused = event(5, "core.run_paused", { reason: "approval", state, awaiting: [LEGACY_AWAITING] })
  const log = new InMemoryEventLog()
  await log.append([...head, paused])
  return { log, state }
}

async function drain(gen: AsyncGenerator<Event, RunResult>): Promise<RunResult> {
  while (true) {
    const step = await gen.next()
    if (step.done) return step.value
  }
}

async function all(log: InMemoryEventLog): Promise<CoreEvent[]> {
  const out: CoreEvent[] = []
  for await (const e of log.read(SESSION)) out.push(e as CoreEvent)
  return out
}

function run(log: InMemoryEventLog, script: ScriptedTurn[], extra: Partial<LoopConfig> = {}) {
  let t = 1_800_000_000_000
  let n = 0
  const lowering = new ScriptedLowering(script)
  const result = drain(
    runLoop({
      sessionId: SESSION,
      log,
      lowering,
      model: MODEL,
      now: () => ++t,
      newId: () => `n${++n}`,
      ...extra,
    }),
  )
  return { lowering, result }
}

async function resultTextOf(log: InMemoryEventLog, toolCallId: string): Promise<string | undefined> {
  for (const e of await all(log)) {
    if (e.type !== "core.tool_result" || e.payload.toolCallId !== toolCallId) continue
    const first = e.payload.content[0]
    return first?.type === "text" ? first.text : ""
  }
  return undefined
}

describe("合规的老暂停载荷照常读得出", () => {
  it("awaiting 含 subagent 项：checkRunPaused 合规，runStatusOf 判 paused 并照实带出旧形状", () => {
    const payload = { reason: "approval", awaiting: [LEGACY_AWAITING] }
    expect(checkRunPaused(payload)).toMatchObject({ reason: "approval", awaiting: [LEGACY_AWAITING] })
    expect(runStatusOf({ held: false, lastMarker: rawPaused(payload) as Event })).toMatchObject({
      state: "paused",
      reason: "approval",
      stopped: false,
      awaiting: [LEGACY_AWAITING],
    })
  })

  it("带合规 subagents 的老载荷：判 paused，awaiting 照常", () => {
    const payload = { reason: "budget", awaiting: [], subagents: [LEGACY_SUBAGENT] }
    expect(checkRunPaused(payload)).toMatchObject({ reason: "budget", awaiting: [] })
    expect(runStatusOf({ held: false, lastMarker: rawPaused(payload) as Event })).toMatchObject({
      state: "paused",
      reason: "budget",
      awaiting: [],
    })
  })

  it("不合规的老 subagents 也判 paused（有意放宽：这个键读侧忽略）", () => {
    const payload = { reason: "host", awaiting: [], subagents: [{ toolCallId: "p", reason: "nap" }] }
    expect(runStatusOf({ held: false, lastMarker: rawPaused(payload) as Event })).toMatchObject({
      state: "paused",
      awaiting: [],
    })
    expect(runStatusOf({ held: false, lastMarker: rawPaused(payload) as Event })).not.toHaveProperty(
      "subagents",
    )
  })

  it("transcriptOf 读老父会话不出 unreadable", async () => {
    const { log } = await legacyParentLog()
    const extra = event(6, "core.run_paused", { reason: "budget", awaiting: [] })
    const withSubagents = { ...extra, payload: { ...extra.payload, subagents: [LEGACY_SUBAGENT] } }
    const t = transcriptOf([...(await all(log)), withSubagents])
    expect(t.rows.some((r) => r.kind === "unreadable")).toBe(false)
    expect(t.skipped).toBe(0)
  })
})

describe("老父会话里挂着的 asTool 调用（工具已不在表里）", () => {
  it("带新输入的 run：这次调用落'结果未知'（不缀开始时间），然后照常问模型", async () => {
    const { log } = await legacyParentLog()
    const { lowering, result } = run(log, [{ drafts: [say("好")] }], { input: "继续" })
    expect(await result).toMatchObject({ status: "done" })
    expect(await resultTextOf(log, "p1")).toBe(OUTCOME_UNKNOWN_TEXT)
    expect(lowering.requests).toHaveLength(1)
  })

  it("停止收尾落同一句", async () => {
    const { log } = await legacyParentLog()
    const { result } = run(log, [], { signal: AbortSignal.abort(new RunStop()) })
    expect(await result).toMatchObject({ status: "paused", reason: "host" })
    expect(await resultTextOf(log, "p1")).toBe(OUTCOME_UNKNOWN_TEXT)
  })

  it("起步沿用上一份暂停凭据时不再带出 subagent 条目：新的 run_paused 不在等，之后可被叫醒补跑", async () => {
    const { log, state } = await legacyParentLog()
    // 起步前已中止（非停止）：走沿用凭据那条路，pending 与老 state 签的一致
    const { result } = run(log, [], { signal: AbortSignal.abort(new Error("disconnect")) })
    expect(await result).toMatchObject({ status: "paused", reason: "host", state })
    const last = (await all(log)).at(-1)
    expect(last?.type).toBe("core.run_paused")
    expect(last?.payload).toMatchObject({ awaiting: [] })
    expect(runStatusOf({ held: false, lastMarker: last })).toMatchObject({ state: "paused", awaiting: [] })
  })

  it("带老 state 续跑：config_mismatch，一条不写", async () => {
    const { log, state } = await legacyParentLog()
    const before = (await all(log)).length
    const { result } = run(log, [], { resume: state })
    await expect(result).rejects.toMatchObject({ code: "config_mismatch" })
    expect(await all(log)).toHaveLength(before)
  })
})
