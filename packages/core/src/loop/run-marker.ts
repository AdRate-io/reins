/**
 * run 终结标记（`core.run_paused` / `core.run_ended`）载荷的形状守卫（真源索引）。
 *
 * 注册表只校验壳字段、不校验 payload，读侧要自己核形状。`runStatusOf`（会话运行状态）与 `transcriptOf`（对话抽取）
 * 是同一份判据的两个读者：一处收紧、另一处不跟，就会出现"状态说 unknown、记录里却显示正常暂停"之类的说法不一。
 * 只给 core 内部用，不进公开导出（loop/index.ts 不转出本文件）。
 */
import type { AwaitingCall, PausedSubagent } from "../events/core.js"
import { isPauseCode } from "./pause-code.js"
import { STOP_BY, type StopBy, stopTextsOf } from "./stop.js"
import type { PauseReason } from "./types.js"

const PAUSE_REASONS: ReadonlySet<string> = new Set<PauseReason>(["approval", "budget", "host"])

/** 宿主收拾遗留调用那句 note：老事件（没有 stoppedBy）按它推 host */
const HOST_STOP_NOTE = stopTextsOf({ by: "host" }).note

const isNonEmptyString = (x: unknown): x is string => typeof x === "string" && x !== ""

function isAwaitingCall(x: unknown): x is AwaitingCall {
  if (typeof x !== "object" || x === null) return false
  const a = x as Record<string, unknown>
  if (!isNonEmptyString(a.toolCallId) || typeof a.name !== "string") return false
  if (a.kind === "approval") return typeof a.requestedAt === "number" && Number.isFinite(a.requestedAt)
  if (a.kind === "client_tool") return true
  if (a.kind === "subagent")
    return isNonEmptyString(a.childSessionId) && typeof a.reason === "string" && PAUSE_REASONS.has(a.reason)
  return false
}

/**
 * `run_paused.subagents` 的一项：toolCallId / childSessionId 非空、reason 在闭集、code 在场就必须合规（与 awaiting 同严）；
 * note 不参与合规判定（同顶层 note：形状不对就当没写），由 `normalizeSubagent` 丢掉。
 * 写入侧（runLoop 的 `pause()`）也过它：宿主工具自拼的 `subagentPause` 带空 childSessionId / 怪 reason 时只丢那一项，
 * 不能让整条 run_paused 读不出（读不出即 unknown，会话永远叫不醒）
 */
export function isPausedSubagent(x: unknown): x is PausedSubagent {
  if (typeof x !== "object" || x === null) return false
  const a = x as Record<string, unknown>
  if (!isNonEmptyString(a.toolCallId) || !isNonEmptyString(a.childSessionId)) return false
  if (typeof a.reason !== "string" || !PAUSE_REASONS.has(a.reason)) return false
  return a.code === undefined || isPauseCode(a.code)
}

function normalizeSubagent(a: PausedSubagent): PausedSubagent {
  return {
    toolCallId: a.toolCallId,
    childSessionId: a.childSessionId,
    reason: a.reason,
    ...(a.code !== undefined ? { code: a.code } : {}),
    ...(typeof a.note === "string" ? { note: a.note } : {}),
  }
}

/** 通过守卫的 run_paused 载荷里读侧要用的字段 */
export interface CheckedRunPaused {
  reason: PauseReason
  stopped: boolean
  /**
   * 停止来源（2026-12-15）：只在 stopped 时给出。新事件读 `stoppedBy` 字段（非法值当缺失）；缺失时按 note 推——
   * note 是宿主收尾那句为 host，其余 user（老事件兼容）。runStatusOf、transcriptOf、brain 分支回复都经这里，不另起判据
   */
  stoppedBy?: StopBy
  awaiting: AwaitingCall[] | undefined
  code?: string
  /** 只在原载荷里是字符串时给出；不参与合规判定（给人看的说明，形状不对就当没写） */
  note?: string
  /** 冒泡上来、没在等外部答复的子代理暂停；原载荷没有这个字段时不给 */
  subagents?: PausedSubagent[]
}

/** run_paused 载荷 → 合规时的字段；不合规返回 undefined（读侧判 unknown / unreadable） */
export function checkRunPaused(payload: unknown): CheckedRunPaused | undefined {
  const p = asRecord(payload)
  if (typeof p.reason !== "string" || !PAUSE_REASONS.has(p.reason)) return undefined
  if (p.stopped !== undefined && p.stopped !== true) return undefined
  if (p.awaiting !== undefined && !(Array.isArray(p.awaiting) && p.awaiting.every(isAwaitingCall)))
    return undefined
  // 原因码在场就必须合规（与写入同一个 isPauseCode）：绕过循环写进来的怪值不往下游传
  if (p.code !== undefined && !isPauseCode(p.code)) return undefined
  if (p.subagents !== undefined && !(Array.isArray(p.subagents) && p.subagents.every(isPausedSubagent)))
    return undefined
  const stopped = p.stopped === true
  return {
    reason: p.reason as PauseReason,
    stopped,
    ...(stopped ? { stoppedBy: stoppedByOf(p) } : {}),
    awaiting: p.awaiting as AwaitingCall[] | undefined,
    ...(p.code !== undefined ? { code: p.code } : {}),
    ...(typeof p.note === "string" ? { note: p.note } : {}),
    ...(p.subagents !== undefined
      ? { subagents: (p.subagents as PausedSubagent[]).map(normalizeSubagent) }
      : {}),
  }
}

function stoppedByOf(p: Record<string, unknown>): StopBy {
  if (typeof p.stoppedBy === "string" && (STOP_BY as readonly string[]).includes(p.stoppedBy))
    return p.stoppedBy as StopBy
  return p.note === HOST_STOP_NOTE ? "host" : "user"
}

/** 通过守卫的 run_ended 载荷 */
export type CheckedRunEnded =
  | { status: "done" }
  | { status: "handoff"; toSessionId: string }
  | { status: "error"; category: string }

/** run_ended 载荷 → 合规时的结局；不合规返回 undefined */
export function checkRunEnded(payload: unknown): CheckedRunEnded | undefined {
  const p = asRecord(payload)
  if (p.status === "done") return { status: "done" }
  if (p.status === "handoff" && isNonEmptyString(p.toSessionId))
    return { status: "handoff", toSessionId: p.toSessionId }
  if (p.status === "error" && typeof p.category === "string") return { status: "error", category: p.category }
  return undefined
}

function asRecord(payload: unknown): Record<string, unknown> {
  return (typeof payload === "object" && payload !== null ? payload : {}) as Record<string, unknown>
}
