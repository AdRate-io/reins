/**
 * 读 `ctx.batch` 的共用小函数：
 * - `batchOf`（halt-on-failure 与 stop-after）：取 ctx.batch，缺了就说清楚为什么
 * - `batchEventsOf` / `mergeEvents`（pins 与 handoff，BUG-261212-6）：轮初快照（ctx.events / timeline）拼上本批刚落的事件
 *
 * `TurnContext.batch` 是 core 0.8.0 起的必填字段、`batch.events` 是 R8 起的必填字段；宿主装出两份 core
 * （自己复制的旧 runLoop + brain 带的新 core）时运行时会是 undefined——batchOf 与其在 `ctx.batch.calls` 上炸成 TypeError，
 * 不如直接点名缺什么；batchEventsOf 容忍缺失（退回只看轮初快照，即修复前的行为）。
 */
import type { Event, ToolBatch, TurnContext } from "@reinsjs/core"

export function batchOf(ctx: TurnContext, module: string): ToolBatch {
  const batch = (ctx as { batch?: ToolBatch }).batch
  if (batch === undefined) {
    throw new Error(`${module} requires a loop that fills TurnContext.batch (@reinsjs/core >= 0.8.0)`)
  }
  return batch
}

/**
 * 本批开始之后落日志的非模型输出事件（`ToolBatch.events`）：同批前面的调用刚写的 pin 等只在这里，轮初快照看不到。
 * 旧循环不填时为空
 */
export function batchEventsOf(ctx: TurnContext): readonly Event[] {
  return (ctx as { batch?: { events?: readonly Event[] } }).batch?.events ?? []
}

/**
 * 两段同一会话的事件按 seq 去重拼接：先 `head` 再 `tail`，各自顺序不变，`tail` 里 seq 已在 `head` 的跳过。
 * 正常情况下两段不重叠（批从模型输出收完才开始，beforeModel 注入的在 ctx.events 里）；去重是给填法不同的循环兜底，
 * 同一条 pin 不会被带两份。按 seq 不按 id：同一会话内 seq 由日志保证唯一，id 由宿主的 newId 生成、不受日志约束
 * （测试夹具按计数器生成、跨 run 会重号），按 id 去重会把本批新落的事件当成旧的悄悄丢掉
 */
export function mergeEvents(head: readonly Event[], tail: readonly Event[]): Event[] {
  if (tail.length === 0) return [...head]
  const seen = new Set(head.map((e) => e.seq))
  return [...head, ...tail.filter((e) => !seen.has(e.seq))]
}
