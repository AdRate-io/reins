/**
 * budget —— 预算模块（技术方案 §9.8，B8）。
 *
 * 循环自己只有一条粗兜底（轮数 `maxTurns`），每轮记一条 `budget_usage`。本模块把宿主关心的单次 run 四维上限做成边界：
 * totalTokens（本次 run 累计输入 + 输出）、turns、toolCalls、wallMs。
 *
 * 做法：`onTurnEnd` 里对照 `ctx.budget`（循环在模型调用后已更新 tokensSpent，进 onTurnEnd 前刷新 wallMs、含本轮工具耗时），任一维 **用量 ≥ 上限**
 * 即返回 `{ pause: { reason: "budget", code, note } }`，循环 append `run_paused(reason=budget)` 并以 paused 返回，note 进
 * `Interruption` 给宿主看；原因码 `code`（缺省 `BUDGET_PAUSE_CODE`）随暂停落库，事后与"连续整理失败""宿主自己的配额"分得开。
 * 模型轮只在模型本轮还要继续（有工具调用）时拦：模型已经收尾作答的轮，循环本来就要停，
 * 把一个自然结束的 run 改成"暂停"只会让宿主续跑一个没事可做的会话。补跑批与回填收尾批（`ctx.batch.resumed`，没有本轮模型输出）
 * 之后循环还要问模型，也要拦，查的是同一份上限。
 *
 * 四维上限都是**每次 run** 的：宿主续跑（同一 sessionId 再起 runLoop）即视为再批一份预算，从零计。
 * 上下文大小不归这里管：要压低单次请求的上下文，设模型的 `contextWindow`（整理请求、阈值兜底、感知都按它算）；本模块只管单次 run 的四维。
 * 会话级 / 用户级配额由宿主聚合 `budget_usage` 事件自己做（§9.8：库不做配额）；要"整个会话不超过 X"就把 X 减去
 * 已用量再传进来。模型在触顶前收到的提醒来自 perception 模块（同一份 limits 传给它，它按最紧一维报余量档位）。
 *
 * 注册顺序：onTurnEnd 第一个给意见的 Socket 说了算。本模块应排在 handoff 之后（模型已决定交接就让它交接，
 * 新会话由宿主再起时照样受限），其余位置不敏感 —— compact 的暂停同样是 budget 原因。
 */
import type { Socket, ToolBatch, TurnContext } from "@reinsjs/core"

/** 单次 run 四维上限；给了哪几维就只查哪几维。与 perception 的 limits 是同一个形状 */
export interface BudgetLimits {
  /** 本次 run 累计 token（输入 + 输出，不含缓存读写 —— 与 TurnContext.budget.tokensSpent 同口径） */
  totalTokens?: number
  /** 本次 run 的模型轮数 */
  turns?: number
  /** 本次 run 真正执行过的工具调用数 */
  toolCalls?: number
  /** 距 run 开始的毫秒数 */
  wallMs?: number
}

export type BudgetDimension = keyof BudgetLimits

/** 四维的名字（校验未知键用）；satisfies 保证与 BudgetLimits 一一对应，加一维漏登记即编译报错 */
const BUDGET_DIMENSIONS = Object.keys({
  totalTokens: true,
  turns: true,
  toolCalls: true,
  wallMs: true,
} satisfies Record<BudgetDimension, true>)

export interface BudgetHit {
  dimension: BudgetDimension
  used: number
  limit: number
}

export interface BudgetOptions {
  limits: BudgetLimits
  /** 暂停说明（给宿主看，进 Interruption.note）；缺省英文一句话列出触顶的维度 */
  note?: (hits: readonly BudgetHit[]) => string
  /**
   * 暂停原因码（AdRate 建议 16）。缺省 `BUDGET_PAUSE_CODE`，不细分维度：可能多维同时触顶，一个码装不下；
   * 要按维度区分的宿主在这里自己算（如 `(hits) => \`acme.budget.${hits[0].dimension.toLowerCase()}\``——维度名带大写，要先转小写）。
   * 返回值须满足 core 的 `PAUSE_CODE_RE`（只收小写），否则码被丢掉、记一条非终结 `core.error`，暂停照常
   */
  code?: (hits: readonly BudgetHit[]) => string
}

export const BUDGET_SOCKET_NAME = "budget"

/** 本模块暂停时的缺省原因码，续跑即新额度（`reins.` 前缀留给内置来源） */
export const BUDGET_PAUSE_CODE = "reins.budget"

/**
 * 校验上限：只认四维，值必须是正的有限数；构造期就拒绝，免得跑起来才发现"0 上限"把一切都拦了。
 * 值为 undefined 的键跳过（宿主没打算设上限）。已删除的 contextTokens 与拼错的维度名都拒绝而不是忽略：
 * 宿主以为自己有一道上限、其实没有，是 fail-open。budget 与 perception 共用，`label` 区分报错前缀
 */
export function assertLimits(limits: BudgetLimits, label = "budget.limits"): void {
  for (const [key, limit] of Object.entries(limits)) {
    if (limit === undefined) continue
    if (key === "contextTokens")
      throw new RangeError(
        `${label}.contextTokens was removed; to cap how large a request gets, set the model's contextWindow (compaction requests and auto-folding follow it)`,
      )
    if (!BUDGET_DIMENSIONS.includes(key))
      throw new RangeError(
        `${label} has unknown dimension ${key}; expected totalTokens, turns, toolCalls or wallMs`,
      )
  }
  for (const [dimension, limit] of Object.entries(limits)) {
    if (limit === undefined) continue
    if (typeof limit !== "number" || !Number.isFinite(limit) || limit <= 0) {
      throw new RangeError(`${label}.${dimension} must be a positive finite number, got ${String(limit)}`)
    }
  }
}

/** 各维当前用量 */
export function budgetUsedOf(budget: TurnContext["budget"]): Record<BudgetDimension, number> {
  return {
    totalTokens: budget.tokensSpent,
    turns: budget.turns,
    toolCalls: budget.toolCalls,
    wallMs: budget.wallMs,
  }
}

/** 触顶的维度（用量 ≥ 上限），按 BudgetLimits 字段顺序。纯函数 */
export function checkBudget(budget: TurnContext["budget"], limits: BudgetLimits): BudgetHit[] {
  const used = budgetUsedOf(budget)
  const hits: BudgetHit[] = []
  for (const dimension of Object.keys(used) as BudgetDimension[]) {
    const limit = limits[dimension]
    const value = used[dimension]
    if (limit === undefined) continue
    if (value >= limit) hits.push({ dimension, used: value, limit })
  }
  return hits
}

/** 缺省暂停说明：列出触顶维度，说明续跑即从零计一份新预算（四维都是 run 级） */
export function defaultBudgetNote(hits: readonly BudgetHit[]): string {
  const parts = hits.map((h) => `${h.dimension} ${h.used}/${h.limit}`)
  return `Run budget reached: ${parts.join(", ")}. Paused for the host to decide whether to grant more; resuming the session starts a fresh run budget.`
}

export function budget(opts: BudgetOptions): Socket {
  assertLimits(opts.limits)
  const note = opts.note ?? defaultBudgetNote
  // 本轮模型有没有发工具调用：没有就是收尾作答，循环本来要停，不拦。挂在 WeakMap<TurnContext> 上，轮结束即回收
  const continuing = new WeakMap<TurnContext, boolean>()

  return {
    name: BUDGET_SOCKET_NAME,
    afterModel(ctx, events) {
      continuing.set(
        ctx,
        events.some((e) => e.type === "core.tool_call"),
      )
    },
    onTurnEnd(ctx) {
      // 补跑批 / 回填收尾批（resumed）没有本轮模型输出、没有 afterModel，但本批仍是一批工具活动、之后还要问模型，
      // 也要查（BUG-261212-4）。读 ctx.batch 容忍 undefined（自己复制的旧循环、装了两份 core，同 shared/batch.ts）
      const resumed = (ctx as { batch?: ToolBatch }).batch?.resumed === true
      if (!resumed && !continuing.get(ctx)) return undefined
      const hits = checkBudget(ctx.budget, opts.limits)
      if (hits.length === 0) return undefined
      return {
        pause: {
          reason: "budget",
          code: opts.code ? opts.code(hits) : BUDGET_PAUSE_CODE,
          note: note(hits),
        },
      }
    },
  }
}
