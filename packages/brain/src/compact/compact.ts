/**
 * compact —— 自主整理模块（技术方案 §9.2，B2）。
 *
 * 六件事：
 * 1. **工具** `compact({ summary, keep, keepRecentTurns? })`：模型自己决定何时整理、留什么（宪法一）。
 *    工具本身是静态贡献（Socket.tools），整个 run 不变，续跑补齐 pending 时也在场。
 * 2. **规则提示**：静态 systemPrompt 片段（rules.ts），告诉模型什么时候该整理、什么时候别整理。
 * 3. **阈值兜底**：模型没整理、上下文超过裁剪目标时，core 投影链的 budgetTruncate 会机械折叠最旧的轮并记
 *    `compaction(decidedBy=threshold)`；本模块不重复实现，只把它算进连续计数。触发点 = contextLimit − reserveTokens，
 *    宿主经 LoopConfig.projection.reserveTokens 调；有兜底时 perception 会把这个点告诉模型（自建链没有兜底时，
 *    感知、到线请求与缺省规则都不提机械裁剪，判定只看 `autoTruncates`，OPT-261105-1）。
 * 4. **连续上限**：连着整理（模型自决 + 阈值兜底合计）达到 maxConsecutive 次仍没有一轮"正常"工作，
 *    说明卡死了（折叠后仍放不下、或模型在反复整理）→ onTurnEnd 返回 pause(budget) 交宿主处理。
 * 6. **到线请整理**（OPT-261030-3 / OPT-261031-1）：过软线（缺省 75%、80% 两级，每段每级一次）→ beforeModel 末尾追加一条
 *    指令类说明（directive，降级层以带标签的 user 文本送达）请模型先整理，照做记 decidedBy=forced；两级都不理就留给第 3 条的机械兜底。见 request.ts。
 * 5. **取回**（E3c）：摘要下面列出被折叠的每条工具结果（seq + 工具 + 入参）与每条用户消息（`manifest.userText: false` 时只列带媒体的），
 *    `recall({ seq })` 工具逐字取回一条。
 *    整理丢细节是机制的代价（模型按自己的重要性判断留东西），清单与取回让丢掉的东西有路可回，见 recall.ts。
 *
 * 为什么真正的工作在 afterTool 而不在工具的 execute 里：算覆盖范围需要"模型本轮看到的视图"（ctx.events）与
 * 完整时间线，这些只有 TurnContext 有、ToolContext 没有；工具自己 readTimeline 又会绕开宿主的注册表（ext.* 事件会读不出）。
 * 所以 execute 只占位，afterTool 拿着 ctx 算出 compaction、emit 进日志（循环在 tool_result 之前 append），再把结果换成回执。
 * 这样模块没有跨轮状态：本轮的临时记录挂在 WeakMap<TurnContext> 上，轮结束即随 ctx 回收，两个并发 run 也互不干扰。
 *
 * 日志顺序：… tool_call(compact) → compaction → tool_result（回执）。compaction 的 seq 大于它覆盖的一切，
 * 所以下一轮投影的折叠策略会把范围内的事件盖掉、摘要放到原位置。这也是唯一被允许打掉 prompt cache 的动作（§9.1 约束 5）。
 */
import {
  type CompactionPayload,
  type Event,
  isCompaction,
  type Socket,
  type Tool,
  type ToolCallEvent,
  type ToolResultDraft,
  type TurnContext,
} from "@reinsjs/core"
import { percent } from "../perception/tiers.js"
import { batchEventsOf, mergeEvents } from "../shared/batch.js"
import { ownsTool, ownToolsGuard } from "../shared/own-tools.js"
import {
  type CompactPlan,
  type ManifestOptions,
  parseCompactArgs,
  planCompaction,
  trailingCompactionRun,
} from "./plan.js"
import { recallTool } from "./recall.js"
import {
  type CompactRequestInfo,
  compactRequestedSinceLastCompaction,
  compactRequestsSinceLastCompaction,
  contextUsageRatio,
  DEFAULT_FORCE_AT,
  type ForceOptions,
  modelActedSinceLastCompaction,
  renderCompactRequest,
  timelineSoFar,
} from "./request.js"
import {
  COMPACT_TOOL_NAME,
  compactRules,
  compactToolDescription,
  DEFAULT_MANIFEST_USER_TEXT,
  RECALL_TOOL_NAME,
} from "./rules.js"

export interface CompactOptions {
  /**
   * 连续整理次数上限（模型自决 + 阈值兜底合计），达到即 pause(budget)。缺省 3。
   * 只在模型本轮还要继续（有工具调用）时生效：模型已经收尾作答的轮不拦。
   */
  maxConsecutive?: number
  /**
   * 规则提示：缺省用内置英文文案；传字符串替换；传 false 则本模块不碰系统提示（宿主自己放，`compactRules({ force, recall, autoTruncates, userText })` 给出与开关一致的缺省文案；自定义的规则不随投影链有没有阈值兜底改写，一致性由宿主保证）。
   */
  rules?: string | false
  /**
   * 被折叠工具结果清单（E3c）：缺省列在摘要之后、最多 80 条；传 false 不列；传对象调条数、排除名单，
   * 以及要不要列出每条被折叠的用户消息（`userText`，缺省列）。
   * 关掉清单时缺省文案里关于清单的说法就不成立了，宿主应一并换 rules。
   */
  manifest?: false | ManifestOptions
  /**
   * 是否给模型 recall 取回工具（E3c）。缺省 true；false 时清单照列，只是模型自己取不回（宿主另有读法时用）。
   * false 时缺省规则、compact 工具说明、清单标题都换成不提 recall 的版本；自定义 rules 由宿主自己保证一致
   */
  recall?: boolean
  /**
   * 到线请模型整理（OPT-261030-3 / OPT-261031-1）：真实上下文过某一级软线（缺省 75%、80%）、且本段（上次整理之后）还没在这一级请过时，
   * 在末尾追加一条指令类说明请模型先 compact 再继续；照做的整理记 decidedBy=forced。刚整理完模型还没动过不请；两级都不理就留给触发线的机械裁剪。
   * 传 false 关闭；传对象调软线与措辞
   */
  force?: false | ForceOptions
  /**
   * 告警出口：工具表里已有与本模块工具同名的别家工具（宿主或排在前面的 Socket，如 MCP）时本模块不注册，告警一次。缺省 console.warn
   */
  warn?: (message: string) => void
}

export const COMPACT_SOCKET_NAME = "compact"
export const DEFAULT_MAX_CONSECUTIVE_COMPACTIONS = 3

/** 连续整理达到上限而暂停时的原因码（AdRate 建议 16）：reason 仍是 budget，靠它与预算触顶分开 */
export const COMPACT_STALLED_PAUSE_CODE = "reins.compact_stalled"

export const COMPACT_INPUT_SCHEMA = {
  type: "object",
  properties: {
    summary: {
      type: "string",
      description:
        "Your summary of the folded conversation: goals and constraints, decisions and why, current state, next steps.",
    },
    keep: {
      type: "array",
      items: { type: "string" },
      description:
        "Facts that must survive verbatim (identifiers, numbers, user constraints). Empty if none.",
    },
    keepRecentTurns: {
      type: "integer",
      minimum: 0,
      description:
        "How many of the most recent model turns (with their tool results) to leave unfolded. Default 0 = fold everything before the current turn.",
    },
  },
  required: ["summary", "keep"],
  additionalProperties: false,
} as const

/** 本轮的临时记录：只活在一个 TurnContext 的生命周期里 */
interface TurnRecord {
  hadToolCall: boolean
  compactions: number
}

/** 占位回执：正常情况下 afterTool 会把它换掉；看到这句话说明 compact 的 Socket 没装 */
const PLACEHOLDER = `The ${COMPACT_TOOL_NAME} tool is present but its Socket is not installed; nothing was folded.`

function replaceResult(result: ToolResultDraft, text: string, isError: boolean): ToolResultDraft {
  return { ...result, payload: { ...result.payload, content: [{ type: "text", text }], isError } }
}

function receipt(plan: Extract<CompactPlan, { ok: true }>, withRecall: boolean): string {
  const [from, to] = plan.payload.coversSeq
  const parts = [`Folded ${plan.folded.length} events (seq ${from}–${to}) into your summary.`]
  if (plan.absorbed.length > 0) parts.push(`${plan.absorbed.length} earlier summary(ies) were absorbed.`)
  if (plan.manifest.length > 0) {
    parts.push(
      `${plan.manifest.length} folded tool result(s) are listed under the summary${withRecall ? ` and can be brought back verbatim with ${RECALL_TOOL_NAME}({ seq })` : ""}.`,
    )
  }
  if (plan.media.length > 0) {
    parts.push(
      `${plan.media.length} folded user message(s) with images, video or audio are listed under the summary${withRecall ? ` and can be brought back verbatim with ${RECALL_TOOL_NAME}({ seq })` : ""}.`,
    )
  }
  const users = plan.messages.filter((m) => m.kind === "user").length
  const replies = plan.messages.length - users
  if (users > 0) {
    parts.push(
      `${users} folded user message(s) are listed under the summary${withRecall ? ` and can be brought back verbatim with ${RECALL_TOOL_NAME}({ seq })` : ""}.`,
    )
  }
  if (replies > 0) {
    parts.push(
      `${replies} of your folded replies are listed under the summary${withRecall ? ` and can be brought back verbatim with ${RECALL_TOOL_NAME}({ seq })` : ""}.`,
    )
  }
  if (plan.payload.pinsKept.length > 0)
    parts.push(
      `${plan.payload.pinsKept.length} item(s) carried over verbatim (pinned notes and the latest user message).`,
    )
  parts.push(
    plan.keptTurns > 0
      ? `The last ${plan.keptTurns} model turn(s) stay unfolded.`
      : "Only the current turn stays unfolded.",
  )
  parts.push("The originals remain in the session log.")
  return parts.join(" ")
}

export function compact(opts: CompactOptions = {}): Socket {
  const maxConsecutive = opts.maxConsecutive ?? DEFAULT_MAX_CONSECUTIVE_COMPACTIONS
  if (!Number.isInteger(maxConsecutive) || maxConsecutive < 1) {
    throw new RangeError(`compact.maxConsecutive must be an integer >= 1, got ${String(maxConsecutive)}`)
  }
  const withRecall = opts.recall ?? true
  // 只解析一次：工具说明、规则、清单、recall 说明用同一个值。manifest: false 时没有清单，文案维持只列媒体的旧说法（宿主自己换 rules）
  const userText = opts.manifest === false ? false : (opts.manifest?.userText ?? DEFAULT_MANIFEST_USER_TEXT)
  const force = opts.force === false ? undefined : (opts.force ?? {})
  const forceAt: readonly number[] =
    typeof force?.at === "number" ? [force.at] : (force?.at ?? DEFAULT_FORCE_AT)
  if (
    force &&
    (forceAt.length === 0 ||
      forceAt.some((at, i) => !(at > 0 && at < 1) || (i > 0 && at <= (forceAt[i - 1] ?? 0))))
  ) {
    throw new RangeError(
      `compact.force.at must be a number in (0, 1) or a strictly ascending non-empty list of them, got ${JSON.stringify(force.at)}`,
    )
  }
  const directive = force?.directive ?? true
  const renderRequest = force?.render ?? renderCompactRequest
  const records = new WeakMap<TurnContext, TurnRecord>()
  const recordOf = (ctx: TurnContext): TurnRecord => {
    let r = records.get(ctx)
    if (!r) {
      r = { hadToolCall: false, compactions: 0 }
      records.set(ctx, r)
    }
    return r
  }

  const tool: Tool = {
    name: COMPACT_TOOL_NAME,
    description: compactToolDescription(withRecall, userText),
    inputSchema: COMPACT_INPUT_SCHEMA as unknown as Record<string, unknown>,
    validate: parseCompactArgs,
    risk: "low",
    execute: () => PLACEHOLDER,
  }

  const ownTools: Tool[] = withRecall ? [tool, recallTool(userText)] : [tool]
  // compact / recall 任一被别家同名工具顶掉，整个模块不注册、钩子停手（shared/own-tools.ts）：
  // 否则到线请求会叫模型调别人的 compact，别人的 compact 成功结果还会被 afterTool 当成整理去折叠历史
  const registers = ownToolsGuard({
    module: COMPACT_SOCKET_NAME,
    factory: "compact",
    tools: ownTools,
    warn: opts.warn ?? ((message: string) => console.warn(message)),
  })

  const socket: Socket = {
    name: COMPACT_SOCKET_NAME,
    tools: (setup) => (registers(setup) ? ownTools : undefined),

    beforeModel(ctx: TurnContext) {
      if (!force || !ownsTool(ctx, tool)) return undefined
      // 本段已请过几次 = 已用掉几级；下一级没到线、或刚整理完模型还没动过，都不请
      const timeline = timelineSoFar(ctx)
      const used = compactRequestsSinceLastCompaction(timeline)
      const at = forceAt[used]
      const usage = contextUsageRatio(ctx)
      if (at === undefined || usage < at || !modelActedSinceLastCompaction(timeline)) return undefined
      const info: CompactRequestInfo = {
        usage: percent(usage),
        ...(ctx.budget.autoTruncates
          ? { autoFoldAt: percent(ctx.budget.targetTokens / ctx.budget.contextLimit) }
          : {}),
        attempt: used + 1,
      }
      ctx.emit({
        type: "core.system_note",
        actor: "system",
        payload: {
          kind: "request",
          text: renderRequest(info),
          meta: { compactRequest: { ...info, at } },
          ...(directive ? { directive: true as const } : {}),
        },
      })
      return undefined
    },

    afterModel(ctx, events) {
      if (!ownsTool(ctx, tool)) return
      recordOf(ctx).hadToolCall = events.some((e) => e.type === "core.tool_call")
    },

    afterTool(ctx: TurnContext, call: ToolCallEvent, result: ToolResultDraft) {
      if (call.payload.name !== COMPACT_TOOL_NAME || result.payload.isError || !ownsTool(ctx, tool))
        return undefined
      // 入参已由 validate 校验过；这里重新解析一遍拿到规范形态（循环不把校验后的入参传给 afterTool）
      let plan: CompactPlan
      try {
        plan = planCompaction(ctx.events, parseCompactArgs(call.payload.args), {
          protectCallId: call.id,
          // 截至此刻的时间线拼上本批刚落的事件：同批前面的 pin 若取代了被折叠范围里的旧 pin，pinsKept 才不会把旧的算进去
          // （回执里的"N 条原样保留"随之准确）。本批事件 seq 都大于视图与旧摘要的覆盖范围，清单的取件与查找不受影响。
          // 只用于这里：下面 decidedBy 仍按 timelineSoFar 判，同批前一次整理不能算进"截至此刻"（BUG-261212-6）
          timeline: mergeEvents(timelineSoFar(ctx), batchEventsOf(ctx)),
          manifest: opts.manifest === false ? false : { ...opts.manifest, userText },
          recall: withRecall,
        })
      } catch (err) {
        return replaceResult(result, err instanceof Error ? err.message : String(err), true)
      }
      if (!plan.ok) return replaceResult(result, plan.reason, true)

      // 上次整理之后请过 → 时机是框架定的（forced）；没请过 → 模型自己挑的（model）
      const payload: CompactionPayload = {
        ...plan.payload,
        decidedBy: compactRequestedSinceLastCompaction(timelineSoFar(ctx)) ? "forced" : "model",
      }
      ctx.emit({
        type: "core.compaction",
        actor: "model",
        parentId: call.id,
        provenance: { source: COMPACT_TOOL_NAME, ref: call.payload.toolCallId },
        payload,
      })
      recordOf(ctx).compactions++
      return replaceResult(result, receipt(plan, withRecall), false)
    },

    onTurnEnd(ctx) {
      const record = records.get(ctx)
      if (!record?.hadToolCall) return undefined // 模型已收尾作答，循环本来就要停
      // 本轮的整理：模型自决的（afterTool 记的）+ 本轮开始时投影新造的阈值兜底（seq 大于时间线快照末尾）
      const snapshotEnd = ctx.timeline.at(-1)?.seq ?? 0
      const thresholdThisTurn = ctx.events.filter((e) => isCompaction(e) && e.seq > snapshotEnd).length
      const thisTurn = record.compactions + thresholdThisTurn
      if (thisTurn === 0) return undefined
      const total = thisTurn + trailingCompactionRun(ctx.timeline)
      if (total < maxConsecutive) return undefined
      return {
        pause: {
          reason: "budget",
          code: COMPACT_STALLED_PAUSE_CODE,
          note:
            `Context was compacted ${total} times in a row without a turn of progress in between (limit ${maxConsecutive}). ` +
            "Either the window is still too small after folding, or the model is looping on compact. Paused for the host to inspect.",
        },
      }
    },
  }
  if (opts.rules !== false) {
    const custom = opts.rules
    // 缺省规则按本 run 的投影链算（有没有阈值兜底），与每轮的感知、到线请求同一真源；自定义 rules 原样不动
    socket.systemPrompt = (setup) =>
      registers(setup)
        ? (custom ??
          compactRules({
            force: force !== undefined,
            recall: withRecall,
            autoTruncates: setup.autoTruncates,
            userText,
          }))
        : undefined
  }
  return socket
}

/** 给宿主或测试：某条事件是不是模型自决的整理 */
export function isModelCompaction(e: Event): boolean {
  return isCompaction(e) && e.payload.decidedBy === "model"
}
