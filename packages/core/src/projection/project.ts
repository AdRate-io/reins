/**
 * 策略链执行器与默认链。
 *
 * 默认链（技术方案 §8）：过滤 → 折叠 → 钉住 → 预算裁剪。
 * 感知注入（§9.1）不在这条链上：它是 `@reinsjs/brain` 的 Socket，在 beforeModel 里把 system_note 作为新事件
 * 追加到时间线末尾（prompt cache 约束：只追加、不改前缀）。投影只负责"看历史"，不负责"说话"。
 */
import type { Event } from "../events/base.js"
import { uuidv7 } from "../events/id.js"
import { createCoreRegistry, type EventSchemaRegistry } from "../events/registry.js"
import type { ModelRef } from "../lowering/types.js"
import { calibrateTokens, contextOverheadOf, estimateThinking } from "./calibration.js"
import { estimateTotal, roughTokenEstimate } from "./estimate.js"
import { type VisibilityFilterOptions, visibilityFilter } from "./filter.js"
import { type FoldOptions, foldCompactions } from "./fold.js"
import { omissionAwareEstimate, omittedMediaOf } from "./media-omission.js"
import { reinjectPins } from "./pins.js"
import { withoutRepeats } from "./repeats.js"
import { type BudgetTruncateOptions, budgetTruncate } from "./truncate.js"
import type {
  ProjectionContext,
  ProjectionResult,
  ProjectionStepStats,
  ProjectionStrategy,
  TokenEstimator,
} from "./types.js"

/** 未指定 reserveTokens 时，为输出与工具定义预留窗口的这个比例 */
export const DEFAULT_RESERVE_RATIO = 0.15

export interface DefaultChainOptions {
  filter?: VisibilityFilterOptions
  fold?: FoldOptions
  truncate?: BudgetTruncateOptions
}

export function defaultProjectionChain(opts: DefaultChainOptions = {}): ProjectionStrategy[] {
  return [
    visibilityFilter(opts.filter),
    foldCompactions(opts.fold),
    reinjectPins(),
    budgetTruncate({ autoKeepPinNotes: opts.fold?.autoKeepPinNotes ?? true, ...opts.truncate }),
  ]
}

/**
 * 投影链里是否有策略兑现裁剪线（`ProjectionStrategy.enforcesTarget`）。strategies 缺省即缺省链（含 budgetTruncate），为 true。
 * 真源：每轮的 `ProjectionStats.autoTruncates`（project）与整个 run 的 `SocketSetup.autoTruncates`（resolveSocketContributions）
 * 都只经它算——两处分叉就会出现规则说会裁、感知说不会（或反过来）。不按策略名认：宿主包一层、改名都会误判
 */
export function chainEnforcesTarget(strategies?: readonly ProjectionStrategy[]): boolean {
  return (strategies ?? defaultProjectionChain()).some((s) => s.enforcesTarget === true)
}

export interface ProjectOptions {
  /** 完整时间线快照，按 seq 升序、同一会话 */
  timeline: readonly Event[]
  /**
   * `overheadTokens` 缺省从时间线校准（contextOverheadOf：上一请求真实上下文 − 当时估算）；
   * 显式给 0 即只按估算判（校准前的行为）。可以给负数，实际减掉的不超过视图里的思考
   */
  budget: { contextLimit: number; reserveTokens?: number; overheadTokens?: number }
  /** 本轮要用的模型。不给就只往上修正：估算偏高时要确认上一次用量出自同一个模型才敢往下减（见 contextOverheadOf） */
  model?: ModelRef
  /** 缺省 defaultProjectionChain() */
  strategies?: readonly ProjectionStrategy[]
  /** 缺省 roughTokenEstimate */
  estimate?: TokenEstimator
  /** 缺省内置 core 注册表；宿主有 ext.* 事件时传自己的 */
  registry?: EventSchemaRegistry
  /** 缺省时间线里最后一条的 sessionId；空时间线必须显式给 */
  sessionId?: string
  /** 缺省 Date.now()；测试注入以获得确定输出 */
  now?: number
  /** 缺省 uuidv7；测试注入以获得确定输出 */
  newId?: (at: number) => string
}

/**
 * 校验窗口与预留并解出缺省预留（全库审查 2026-11-25 #17）。纯函数，不合规抛 RangeError。
 * contextLimit 须是有限正数；reserveTokens（缺省 contextLimit × DEFAULT_RESERVE_RATIO 取整）须是有限非负数且小于 contextLimit。
 * 不校验时 NaN / 0 / 预留不小于窗口会让阈值兜底把历史裁到只剩最后一轮，并把这条 compaction 永久写进只追加的日志
 * （NaN 时 overBudget 还是 false，连告警都没有）。project() 与 runLoop 起步都调这一个函数：runLoop 在写任何日志之前就拒
 */
export function resolveReserveTokens(budget: { contextLimit: number; reserveTokens?: number }): number {
  const { contextLimit } = budget
  if (typeof contextLimit !== "number" || !Number.isFinite(contextLimit) || contextLimit <= 0) {
    throw new RangeError(`budget.contextLimit must be a positive finite number, got ${String(contextLimit)}`)
  }
  const reserveTokens = budget.reserveTokens ?? Math.floor(contextLimit * DEFAULT_RESERVE_RATIO)
  if (
    typeof reserveTokens !== "number" ||
    !Number.isFinite(reserveTokens) ||
    reserveTokens < 0 ||
    reserveTokens >= contextLimit
  ) {
    throw new RangeError(
      `budget.reserveTokens must be a non-negative finite number below contextLimit (${contextLimit}), got ${String(reserveTokens)}`,
    )
  }
  return reserveTokens
}

let defaultRegistry: EventSchemaRegistry | undefined
/** 内置注册表只在首次需要时构造一次；project() 本身不持有别的状态 */
function coreRegistry(): EventSchemaRegistry {
  if (!defaultRegistry) defaultRegistry = createCoreRegistry()
  return defaultRegistry
}

/**
 * 跑一遍策略链。除 now / newId 外没有任何外部输入，同一参数必得同一输出。
 * 时间线必须按 seq 严格升序，否则说明调用方拼错了快照，直接拒绝而不是产出错误的投影。
 */
export function project(opts: ProjectOptions): ProjectionResult {
  const { timeline } = opts
  for (let i = 1; i < timeline.length; i++) {
    const prev = timeline[i - 1]
    const cur = timeline[i]
    if (prev && cur && cur.seq <= prev.seq) {
      throw new RangeError(
        `projection input must be strictly ascending by seq: seq ${cur.seq} at index ${i} is not greater than the previous ${prev.seq}`,
      )
    }
  }
  const last = timeline[timeline.length - 1]
  const sessionId = opts.sessionId ?? last?.sessionId
  if (sessionId === undefined) throw new RangeError("an empty timeline requires an explicit sessionId")

  const reserveTokens = resolveReserveTokens(opts.budget)
  const overheadTokens = opts.budget.overheadTokens ?? contextOverheadOf(timeline, opts.model)
  if (!Number.isFinite(overheadTokens)) {
    throw new RangeError(`budget.overheadTokens must be a finite number, got ${overheadTokens}`)
  }
  const budget = { contextLimit: opts.budget.contextLimit, reserveTokens, overheadTokens }
  // 被拒后移出的媒体送出时是占位，按占位估；视图本身不换（见 media-omission.ts）
  const estimate = omissionAwareEstimate(omittedMediaOf(timeline), opts.estimate ?? roughTokenEstimate)
  const registry = opts.registry ?? coreRegistry()
  const now = opts.now ?? Date.now()
  const newId = opts.newId ?? uuidv7
  const strategies = opts.strategies ?? defaultProjectionChain()

  let events: Event[] = [...timeline]
  const emitted: Event[] = []
  const steps: ProjectionStepStats[] = []
  const lastSeq = last?.seq ?? 0

  for (const strategy of strategies) {
    const ctx: ProjectionContext = {
      sessionId,
      timeline,
      budget,
      estimate,
      registry,
      now,
      newId,
      emitted: [...emitted],
      nextSeq: () => lastSeq + emitted.length + 1,
    }
    const before = events.length
    const step = strategy.apply(events, ctx)
    events = step.events
    if (step.emitted) emitted.push(...step.emitted)
    steps.push({ name: strategy.name, before, after: events.length })
  }

  // 按真正送出的样子估：模型写过、眼前还看得到的笔记只送一遍；视图本身照旧原样返回（见 repeats.ts）
  const sent = withoutRepeats(events)
  const estimatedTokens = estimateTotal(sent, estimate)
  const contextTokens = calibrateTokens(estimatedTokens, estimateThinking(sent, estimate), overheadTokens)
  const targetTokens = budget.contextLimit - budget.reserveTokens
  return {
    events,
    emitted,
    stats: {
      estimatedTokens,
      contextTokens,
      targetTokens,
      overheadTokens,
      autoTruncates: chainEnforcesTarget(strategies),
      overBudget: contextTokens > targetTokens,
      steps,
    },
  }
}
