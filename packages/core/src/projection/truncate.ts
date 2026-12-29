/**
 * 策略 5：预算裁剪 —— 模型没来得及自己整理、上下文仍然超限时的最后兜底（P1：框架动作只是兜底）。
 *
 * 做法：按"轮"从最旧的开始裁掉一个前缀，追加一条 compaction(decidedBy=threshold) 放在最前面，
 * 幸存的 pin 紧随其后。新造的 compaction 通过 emitted 交给循环 append，下一轮投影由折叠策略正常处理它。
 *
 * 触发线与回落线分开（OPT-261030-2）：过了触发线（contextLimit − reserveTokens，感知报的 autoFoldAt）才裁，
 * 一裁就裁到回落线（缺省 contextLimit 的 60%）。只裁回触发线下会贴线磨刀——下一轮新结果一进来又过线，
 * 几乎每轮裁一截、每裁一次缓存前缀整段作废、旧摘要再套一层。
 *
 * 切点必须满足三条，否则降级层会产出厂商拒收的请求：
 * 1. 只在轮边界切。assistant 轮 = 连续的 model_thinking / model_text / tool_call；其余连续事件为一轮。
 * 2. 保留部分的第一轮若含 tool_result，其 tool_call 必在被裁掉的轮里 → 这种切点不合法。
 * 3. seq 封闭：保留部分所有事件的 seq 都大于被裁部分的最大 seq，这样新 compaction 的 coversSeq
 *    是一个干净的区间，不会误伤保留的事件（折叠可能把旧 compaction 挪到前面，顺序与 seq 不一致）。
 *
 * 被裁掉的旧 compaction 摘要会原文并入新摘要，模型写过的整理不丢；新摘要的 trust 取并入者里最弱的一档
 * （`thresholdTrustOf`），不把模型写的摘要抬成 system。被裁掉的消息正文一律不摘进摘要（OPT-261214-2 普查第 3 条）。
 */
import type { Event, Trust } from "../events/base.js"
import type { CoreEvent } from "../events/core.js"
import { createCoreEvent } from "../events/create.js"
import { weakerTrust } from "../events/trust.js"
import { calibrateTokens, estimateThinking } from "./calibration.js"
import { estimateTotal } from "./estimate.js"
import { isCompaction, isPinNote, supersededIds } from "./fold.js"
import {
  foldedToolResults,
  foldedUserMedia,
  renderFoldedToolResults,
  renderFoldedUserMedia,
} from "./manifest.js"
import { withoutRepeats } from "./repeats.js"
import type { ProjectionContext, ProjectionStrategy } from "./types.js"

const ASSISTANT_TYPES: ReadonlySet<string> = new Set([
  "core.model_thinking",
  "core.model_text",
  "core.tool_call",
])

/** 把事件序列切成轮：assistant 事件连成一轮，其余连成一轮 */
export function splitTurns(events: readonly Event[]): Event[][] {
  const turns: Event[][] = []
  let current: Event[] = []
  let currentIsAssistant: boolean | null = null
  for (const e of events) {
    const isAssistant = ASSISTANT_TYPES.has(e.type)
    if (currentIsAssistant !== null && isAssistant !== currentIsAssistant) {
      turns.push(current)
      current = []
    }
    current.push(e)
    currentIsAssistant = isAssistant
  }
  if (current.length > 0) turns.push(current)
  return turns
}

export type ThresholdSummarizer = (removed: readonly Event[], ctx: ProjectionContext) => string

export interface BudgetTruncateOptions {
  /** 与折叠策略一致：kind=pin 的 system_note 自动幸存；默认 true */
  autoKeepPinNotes?: boolean
  /**
   * 生成兜底摘要的文本；默认给模型一段英文的机械描述。不论用哪个函数，新摘要的 trust 都取被并入旧摘要里最弱的一档
   * （`thresholdTrustOf`）；自定义函数别把被裁掉消息的正文摘进来——摘要不包 untrusted 标记，摘进来就是提权
   */
  summarize?: ThresholdSummarizer
  /**
   * 回落线：一旦触发，裁到真实上下文 ≤ contextLimit × cutToRatio。取 (0, 1]，缺省 0.6；
   * 高于触发线时按触发线算（给 1 即旧行为：只裁回触发线下）
   */
  cutToRatio?: number
}

/** 兜底裁剪的缺省回落线（占 contextLimit 的比例） */
export const DEFAULT_CUT_TO_RATIO = 0.6

/**
 * 默认兜底摘要：没有模型参与，只能机械描述 —— 说明发生了什么、被裁掉多少、并入旧摘要、列出被裁掉的消息在哪（seq）。
 * 给模型看的默认文案用英文；宿主可整体替换。
 *
 * 不摘录被裁掉的消息正文（2026-12-15，OPT-261214-2 普查第 3 条）：摘要是 actor system 的 compaction，降级时不包
 * untrusted 标记，摘进来的分支回复（untrusted）、模型或宿主代写的 user_message 就被抬成了框架的话。原话仍在日志里，
 * 按 seq 列出，装了 compact 的模型可用 recall 逐字取回（取回的走 tool_result、缺省 untrusted）。
 */
export const defaultThresholdSummary: ThresholdSummarizer = (removed, ctx) => {
  const prior = removed.filter(isCompaction)
  const fresh = removed.filter((e) => !isCompaction(e))
  const seqs = removed.map((e) => e.seq)
  const from = Math.min(...seqs, ...prior.map((c) => c.payload.coversSeq[0]))
  const to = Math.max(...seqs)

  const counts = new Map<string, number>()
  for (const e of fresh) counts.set(e.type, (counts.get(e.type) ?? 0) + 1)
  const countText = [...counts.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([type, n]) => `${n} ${type.replace(/^core\./, "")}`)
    .join(", ")

  const lines = [
    // 只陈述事实：core 不知道模型手里有没有取回工具（compact 的 recall），怎么取回由装了它的模块在规则里说；
    // 原先写"由宿主取回"会与 compact 规则"recall 可取回"相左（全库审查 2026-11-25 #66）
    `[Context truncated by budget] Events seq ${from}-${to} were removed to fit the context window. ` +
      "They remain in the session log.",
  ]
  if (countText) lines.push(`Removed: ${countText}.`)
  if (prior.length > 0) {
    lines.push("Earlier summaries (preserved verbatim):")
    for (const c of prior) lines.push(`- ${c.payload.summary}`)
  }
  const users = fresh.filter((e) => e.type === "core.user_message")
  if (users.length > 0) {
    lines.push(
      `User messages that were removed (still in the session log, by seq): ${users.map((u) => u.seq).join(", ")}.`,
    )
  }
  // E3c：列出被裁掉的工具结果，模型才知道有什么还能拿回来（取回工具由脑子提供，core 只报 seq）
  const manifest = renderFoldedToolResults(foldedToolResults(fresh, { lookup: ctx.timeline }), {
    heading: "Tool results that were removed (still in the session log, by seq):",
  })
  if (manifest) lines.push(manifest)
  // 用户消息里的媒体另列一节：模型要知道哪条消息带图、按哪个 seq 还能拿回来
  const media = renderFoldedUserMedia(foldedUserMedia(fresh), {
    heading: "Images, video or audio in removed user messages (still in the session log, by seq):",
  })
  if (media) lines.push(media)
  return lines.join("\n")
}

/**
 * 兜底摘要的 trust：旧摘要原文会被并入（缺省摘要逐字带入，自定义摘要函数也拿得到），所以取 system 与它们里最弱的一档。
 * compact 模块的摘要是模型写的（actor model、trust model），并入后整条按 model 落——框架的事实陈述随之降一档，
 * 方向是 fail-closed；只并入框架自己的兜底摘要时仍是 system。compaction 不拆片段信任（可信通道方案 §2：compaction 长相不变）。
 */
function thresholdTrustOf(priorCompactions: readonly Event[]): Trust {
  let trust: Trust = "system"
  for (const c of priorCompactions) trust = weakerTrust(trust, c.trust)
  return trust
}

/** 保留部分的第一轮不能含 tool_result（否则 tool_call 被裁成孤儿） */
function turnStartsCleanly(turn: readonly Event[]): boolean {
  return !turn.some((e) => e.type === "core.tool_result")
}

function maxSeq(events: readonly Event[]): number {
  let m = 0
  for (const e of events) if (e.seq > m) m = e.seq
  return m
}
function minSeq(events: readonly Event[]): number {
  let m = Number.POSITIVE_INFINITY
  for (const e of events) if (e.seq < m) m = e.seq
  return m
}

export function budgetTruncate(opts: BudgetTruncateOptions = {}): ProjectionStrategy {
  const autoKeep = opts.autoKeepPinNotes ?? true
  const summarize = opts.summarize ?? defaultThresholdSummary
  const cutToRatio = opts.cutToRatio ?? DEFAULT_CUT_TO_RATIO
  if (!(cutToRatio > 0 && cutToRatio <= 1)) {
    throw new RangeError(`cutToRatio must be a number in (0, 1], got ${cutToRatio}`)
  }
  return {
    name: "budget-truncate",
    enforcesTarget: true,
    apply(events, ctx) {
      // 触发与回落都按校准后的真实上下文比。只比估算会比感知报给模型的用量晚触发（2026-10-30 onset-pause）；
      // 也不能把修正折进上限：修正为负时最多减到视图里的思考为止，这个底随裁剪变小，每个切点都要重新封
      const { contextLimit, reserveTokens, overheadTokens = 0 } = ctx.budget
      const target = contextLimit - reserveTokens
      const thinking = estimateThinking(events, ctx.estimate)
      // 该不该裁按真正送出的样子估，与 project() 报的 contextTokens 同一把尺（笔记只送一遍，思考不受影响）
      const sentTotal = estimateTotal(withoutRepeats(events), ctx.estimate)
      if (calibrateTokens(sentTotal, thinking, overheadTokens) <= target) return { events: [...events] }
      const cutTarget = Math.min(target, Math.floor(contextLimit * cutToRatio))

      const turns = splitTurns(events)
      // 候选：保留 turns[k..]，k 从 1 起（至少裁一轮），到 turns.length-1（至少留最后一轮）
      let chosen: number | null = null
      let lastValid: number | null = null
      // 切点循环按没去重的视图逐轮减：留下的部分里若有笔记会算两遍，结果只是多裁一点，不为它每个切点重算
      let keptTokens = estimateTotal(events, ctx.estimate)
      let keptThinking = thinking
      for (let k = 1; k < turns.length; k++) {
        const dropped = turns[k - 1] ?? []
        keptTokens -= estimateTotal(dropped, ctx.estimate)
        keptThinking -= estimateThinking(dropped, ctx.estimate)
        const kept = turns.slice(k).flat()
        const removed = turns.slice(0, k).flat()
        const firstKept = turns[k]
        if (!firstKept || !turnStartsCleanly(firstKept)) continue
        if (minSeq(kept) <= maxSeq(removed)) continue
        lastValid = k
        const { survivors, summaryTokens } = plan(removed, ctx, autoKeep, summarize)
        const after = calibrateTokens(
          keptTokens + summaryTokens + estimateTotal(survivors, ctx.estimate),
          keptThinking + estimateThinking(survivors, ctx.estimate),
          overheadTokens,
        )
        if (after <= cutTarget) {
          chosen = k
          break
        }
      }
      // 回落线够不着：能裁多少裁多少（只剩最后一轮仍超触发线时交给上层告警，stats.overBudget）
      const k = chosen ?? lastValid
      if (k === null) return { events: [...events] }

      const removed = turns.slice(0, k).flat()
      const kept = turns.slice(k).flat()
      const { survivors, compaction } = plan(removed, ctx, autoKeep, summarize)
      return { events: [compaction, ...survivors, ...kept], emitted: [compaction] }
    },
  }
}

/** 给定要裁掉的前缀，算出幸存者与新 compaction 事件。折叠与裁剪对"幸存"的定义一致（含"被取代者不幸存"） */
function plan(
  removed: readonly Event[],
  ctx: ProjectionContext,
  autoKeep: boolean,
  summarize: ThresholdSummarizer,
) {
  const priorCompactions = removed.filter(isCompaction)
  const superseded = supersededIds(ctx.timeline)
  const survivors = removed.filter(
    (e) =>
      !isCompaction(e) &&
      !superseded.has(e.id) &&
      ((autoKeep && isPinNote(e)) || priorCompactions.some((c) => c.payload.pinsKept.includes(e.id))),
  )
  const from = Math.min(minSeq(removed), ...priorCompactions.map((c) => c.payload.coversSeq[0]))
  const to = maxSeq(removed)
  const compaction: CoreEvent = createCoreEvent(ctx.registry, {
    type: "core.compaction",
    sessionId: ctx.sessionId,
    seq: ctx.nextSeq(),
    actor: "system",
    trust: thresholdTrustOf(priorCompactions),
    at: ctx.now,
    id: ctx.newId(ctx.now),
    payload: {
      coversSeq: [from, to],
      summary: summarize(removed, ctx),
      decidedBy: "threshold",
      pinsKept: survivors.map((e) => e.id),
    },
  })
  return { survivors, compaction, summaryTokens: ctx.estimate(compaction) }
}
