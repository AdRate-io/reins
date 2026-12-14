/**
 * 名额判定的纯函数（2026-12-07 handler 进程内投递方案第一节、4.4）：要不要起一段 core run、落盘、补记停止。
 *
 * handler 的名额事件流（`slotEvents`）每次判定前读一次时间线，把信箱状态与名额 signal 交给 `decideWake`；
 * 判定只在持有名额时做，此时没有别的写入者，所以查重与"会话状态"都无竞态。单测逐格锁住（wake.test.ts）。
 * 不进 index.ts：对外的只有 `WakePolicy`（types.ts）。
 */
import {
  type Event,
  type EventSchemaRegistry,
  lastModelOutputSeq,
  lastRunMarker,
  needsTurn,
  pendingToolCalls,
  type RunStatus,
  runStatusOf,
} from "@reinsjs/core"
import type { WakePolicy } from "./types.js"

/** 一次 submit 形成的叫醒请求：策略、是否只叫醒（草稿为空）、本次草稿里模型看得见的键（不含 ext.*） */
export interface WakeRequest {
  wake: WakePolicy
  wakeOnly: boolean
  keys: readonly string[]
}

/** 名额 signal 的三态：没中止 / 用户停止（core isStopped）/ 其它中止 */
export type SlotSignal = "live" | "stopped" | "aborted"

/** 名额一次判定的结论：起一段 core run / 落盘 / 补一段收尾段 / 判信箱里的草稿失败 / 名额结束 */
export type SlotAction = "run" | "flush" | "stop" | "fail" | "done"

/**
 * 叫醒策略在会话状态下允不允许起 run（方案第一节的表）。
 * 等外部答复（awaiting 非空或缺失）、running / unknown 任何策略都不起
 */
export function wakeAllowed(policy: WakePolicy, status: RunStatus): boolean {
  if (policy === "never") return false
  switch (status.state) {
    case "idle":
    case "interrupted":
    case "done":
    case "error":
      return true
    case "handoff":
      return policy === "always"
    case "paused":
      // awaiting 缺失是写这个字段之前的旧暂停，按在等处理
      return status.awaiting !== undefined && status.awaiting.length === 0 && policy === "always"
    default:
      return false
  }
}

/** 最后一条 run 标记是用户停止写的 run_paused */
function isStoppedPause(marker: Event | undefined): boolean {
  return (
    marker?.type === "core.run_paused" && (marker.payload as { stopped?: unknown } | null)?.stopped === true
  )
}

/** 最后一条 run 标记是交接结束的 run_ended */
function isHandoffEnd(marker: Event | undefined): boolean {
  return (
    marker?.type === "core.run_ended" && (marker.payload as { status?: unknown } | null)?.status === "handoff"
  )
}

/**
 * 停止要不要补记一笔 run_paused(stopped)（真源索引：名额停止与空闲停止同一判定）：
 * 最后一条 run 标记已是 stopped 的 run_paused → false；
 * 有 pending 调用（core pendingToolCalls）或会话中断（最后一条 run 标记是带 marksEnd 的 core.tools_bound）→ true；
 * 会话从没跑过 run（没有任何 run 标记）却有还没回应的输入（core needsTurn）→ true（2026-12-15）：子代理分支的 seq 1 就是任务消息，
 * 首跑前被停（宿主 submit 撞 busy 退避中、开机前）不补记的话，之后的退避重交或开机恢复会把它拉起来、停止丢了。刻意收窄到"没有 run 标记"：
 * 已有结局（done / error / handoff / 预算暂停）的会话不受影响，交接结局不被盖掉；
 * flushedUnderStop 且最后一条 run 标记不是 handoff 的 run_ended → true；其余 false。
 * handleStop 空闲路径与 decideWake 共用（前者 flushedUnderStop 恒为 false）
 */
export function stopNeeded(timeline: readonly Event[], flushedUnderStop: boolean): boolean {
  const marker = lastRunMarker(timeline)
  if (isStoppedPause(marker)) return false
  if (pendingToolCalls(timeline).length > 0) return true
  if (runStatusOf({ held: false, lastMarker: marker }).state === "interrupted") return true
  if (marker === undefined && needsTurn(timeline)) return true
  return flushedUnderStop && !isHandoffEnd(marker)
}

/** 名额的一次判定（纯函数，单测逐格锁住；真源索引：名额每次判定同一函数） */
export function decideWake(p: {
  timeline: readonly Event[]
  registry: EventSchemaRegistry
  /** 信箱里还没写入的 submit 键 */
  pending: ReadonlySet<string>
  /** deliveredKeysOf(timeline) */
  delivered: ReadonlyMap<string, number>
  requests: readonly WakeRequest[]
  signal: SlotSignal
  stopSettled: boolean
  flushedUnderStop: boolean
}): SlotAction {
  if (p.signal === "aborted") return p.pending.size > 0 ? "fail" : "done"
  if (p.signal === "stopped") {
    // 有草稿先落盘：让本次草稿先落定，发起 submit 的调用不必等收尾段的钩子
    if (p.pending.size > 0) return "flush"
    if (!p.stopSettled && stopNeeded(p.timeline, p.flushedUnderStop)) return "stop"
    return "done"
  }
  const status = runStatusOf({ held: false, lastMarker: lastRunMarker(p.timeline), registry: p.registry })
  const out = lastModelOutputSeq(p.timeline)
  const inBox = (r: WakeRequest) => r.keys.some((k) => p.pending.has(k))
  // 有效：只叫醒看 needsTurn；否则至少一个看得见的键还在信箱里，或已写入且未回应（已回应过的再交不构成叫醒理由）
  const effective = (r: WakeRequest) =>
    r.wakeOnly
      ? needsTurn(p.timeline)
      : r.keys.some((k) => p.pending.has(k) || (p.delivered.get(k) ?? 0) > out)
  // always 只对这次真正带来新内容的投递生效，否则按 auto 判：已写入的再交不会推翻之后的停止
  const policyOf = (r: WakeRequest): WakePolicy => (r.wake === "always" && !inBox(r) ? "auto" : r.wake)
  if (p.requests.some((r) => effective(r) && wakeAllowed(policyOf(r), status))) return "run"
  return p.pending.size > 0 ? "flush" : "done"
}
