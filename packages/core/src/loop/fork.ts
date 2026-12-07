/**
 * 会话分叉（T11）：从某个 seq 起复制出一条新会话，两边此后独立演进。
 *
 * 复制本身由 EventLog.fork 完成（保留 id 与 seq，只换 sessionId）。这里只做两件事：
 * 缺省生成新会话 id；提醒分叉点的语义 —— 若切在 tool_call 与 tool_result 之间，
 * 新会话首轮会把那次调用当作 pending 重新执行（这正是"独立演进"的含义，有副作用的工具请切在轮边界）。
 */
import type { Event } from "../events/base.js"
import { uuidv7 } from "../events/id.js"
import { isEventShell } from "../replay/event-shell.js"
import { isModelOutput } from "../replay/replay.js"
import type { EventLog } from "../store/types.js"

export interface ForkOptions {
  fromSessionId: string
  /** 复制 [1, atSeq]，含 */
  atSeq: number
  /** 缺省 uuidv7 */
  toSessionId?: string
}

export async function forkSession(log: EventLog, opts: ForkOptions): Promise<{ toSessionId: string }> {
  const toSessionId = opts.toSessionId ?? uuidv7()
  await log.fork(opts.fromSessionId, opts.atSeq, toSessionId)
  return { toSessionId }
}

/**
 * 分叉点：本轮模型输出之前最后一条事件的 seq（2026-12-07 异步分支 fork 方案第一节，真源索引）。
 * 取 toolCallId 匹配的**最后一条** core.tool_call，往前越过连续的模型输出事件（isModelOutput：thinking / text / tool_call），
 * 返回再前一条事件的 seq。找不到该调用、或往前没有事件时返回 undefined。
 * 只看 type / seq / payload.toolCallId，可直接用存储读出的原始事件（不过注册表）；不是 `isEventShell` 的元素跳过。
 * 不能含本轮输出：fork 自己的 tool_call 进了分支，就成了没有结果的遗留调用，分支一起步会被补跑。
 * 前提：一轮模型输出在日志里连续。runLoop 成立（逐块 append，重试只在本次尝试零输出时发生，
 * 触顶截断结果、afterModel 与工具阶段事件都在输出之后）；TanStack 适配器路径不保证。
 */
export function forkPointOf(timeline: readonly Event[], toolCallId: string): number | undefined {
  const shells = (timeline as readonly unknown[]).filter(isEventShell)
  let i = shells.length - 1
  for (; i >= 0; i--) {
    const e = shells[i] as Event
    if (
      e.type === "core.tool_call" &&
      (e.payload as { toolCallId?: unknown } | null | undefined)?.toolCallId === toolCallId
    )
      break
  }
  if (i < 0) return undefined
  // 越过本轮连续的模型输出（含这次调用自己）
  while (i >= 0 && isModelOutput(shells[i] as Event)) i--
  return i >= 0 ? (shells[i] as Event).seq : undefined
}
