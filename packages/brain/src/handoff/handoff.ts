/**
 * handoff —— 会话交接模块（技术方案 §9.5，B5）。
 *
 * 交接的机械部分在 core 循环里（T9）：`onTurnEnd` 返回 `{ handoff }` → 旧会话 append `core.handoff`，
 * 新会话 seq 1 = `system_note(kind=host, 摘要)`、之后是脑子带来的开场事件、最后 `user_message(触发消息)`
 * （形状与发起者由 core `handoffOpeningDrafts` 定：摘要记在模型名下，模型没给触发消息时复用视图里最后一条用户消息、按事件引用沿用它的作者与片段信任），
 * 调 `cfg.onHandoff(from, to)`，返回 `handoff` 态；续跑新会话由宿主再起一次 runLoop。本模块只让模型能用它（宪法一）：
 *
 * 1. **工具** `handoff({ summary, nextSteps, triggerMessage?, reason? })`，静态贡献 + 规则提示 `HANDOFF_RULES`（说明与规则按 carryPins 取 `handoffToolDescription` / `handoffRules`）。
 *    afterTool 只解析入参、记在本轮（WeakMap<TurnContext>，轮结束即回收），把结果换成回执；
 *    本轮其余工具调用照常执行，onTurnEnd 时才算出意图、真正交接 —— 交接只能在轮次边界发生，且不该打断同轮的其他工作。
 *    带走哪些 pin 在轮末定稿（BUG-261212-6）：同批里 handoff 前后写下的 pin 都算，所以回执不报条数（afterTool 时还没定）。
 * 2. **开场说明**由本模块排版：摘要 + 编号的下一步。`handoff.summary` 与新会话 seq 1 的文字是同一段，
 *    回放旧会话就能看到新会话拿到了什么。
 * 3. **pin 跟着走**：轮末仍生效的 `system_note(kind=pin)`（模型可见的 + 本批写下的，宿主的和模型的）原样复制成新会话的开场事件
 *    （`HandoffIntent.opening`，保留 meta.pin、actor 与编号，provenance 指回旧事件），在新会话里仍是 pin：穿越那边的折叠，
 *    pins() Socket 见同名同文的宿主 pin 也不会再注入一条。方案里"首条 system_note 携带 summary 与 pins"落成
 *    "摘要一条 + pin 各一条"，因为 pin 塞进摘要正文就不再是 pin 了。
 * 4. **触发消息**缺省取模型当前可见的最后一条用户消息：长任务里那通常就是原始任务陈述；模型可以显式给别的。
 *
 * 注意注册顺序：onTurnEnd 第一个给意见的 Socket 说了算，本模块应排在 compact 等可能返回 pause 的 Socket 之前，
 * 否则模型调了 handoff、拿到了回执，本轮却被别的模块暂停 —— 回执会撒谎。
 *
 * 不带走的：外溢到 BlobStore 的结果（fetch_blob 按会话隔离，见 §17）、旧会话的其他历史。规则提示里已告知模型。
 */
import type {
  CoreEventOf,
  Event,
  EventDraft,
  HandoffIntent,
  Socket,
  Tool,
  ToolCallEvent,
  ToolResultDraft,
  TurnContext,
} from "@reinsjs/core"
import { isModelOutput, pinIdOf, supersededIds, textOfParts } from "@reinsjs/core"
import { isSnapshotPin } from "../pins/pins.js"
import { batchEventsOf, mergeEvents } from "../shared/batch.js"
import { ownsTool, ownToolsGuard } from "../shared/own-tools.js"
import { timelineSoFar } from "../shared/segment.js"
import { HANDOFF_TOOL_NAME, handoffRules, handoffToolDescription } from "./rules.js"

export interface HandoffOptions {
  /** 是否把当前可见、未被取代的 pin 复制到新会话开头。缺省 true */
  carryPins?: boolean
  /** 规则提示：缺省内置英文文案；传字符串替换；false 则不碰系统提示 */
  rules?: string | false
  /**
   * 告警出口：工具表里已有别家的 handoff 工具（宿主或排在前面的 Socket，如 MCP）时本模块不注册，告警一次。缺省 console.warn
   */
  warn?: (message: string) => void
}

export const HANDOFF_SOCKET_NAME = "handoff"
/** 模型没给 reason 时记在 handoff 事件里的值 */
export const DEFAULT_HANDOFF_REASON = "model_decision"

export const HANDOFF_INPUT_SCHEMA = {
  type: "object",
  properties: {
    summary: {
      type: "string",
      description:
        "Everything the next session must know, written for someone who has not seen this conversation: goal in the user's words, what is done, decisions and why, exact state of unfinished work, identifiers it will need.",
    },
    nextSteps: {
      type: "array",
      items: { type: "string" },
      description: "Concrete actions for the next session, in order. One action per item.",
    },
    triggerMessage: {
      type: "string",
      description:
        "The message the new session should act on. Omit to reuse the latest user message from this session.",
    },
    reason: {
      type: "string",
      description:
        "Why you are handing off (e.g. context_pressure, phase_boundary). Recorded in the timeline.",
    },
  },
  required: ["summary", "nextSteps"],
  additionalProperties: false,
} as const

export interface HandoffArgs {
  summary: string
  nextSteps: string[]
  triggerMessage?: string
  reason?: string
}

export function parseHandoffArgs(raw: unknown): HandoffArgs {
  if (typeof raw !== "object" || raw === null) throw new RangeError(`${HANDOFF_TOOL_NAME} expects an object`)
  const o = raw as Record<string, unknown>
  if (typeof o.summary !== "string" || o.summary.trim().length === 0) {
    throw new RangeError("`summary` must be a non-empty string")
  }
  if (!Array.isArray(o.nextSteps) || o.nextSteps.some((s) => typeof s !== "string")) {
    throw new RangeError("`nextSteps` must be an array of strings (it may be empty)")
  }
  const out: HandoffArgs = {
    summary: o.summary.trim(),
    nextSteps: (o.nextSteps as string[]).map((s) => s.trim()).filter((s) => s.length > 0),
  }
  for (const key of ["triggerMessage", "reason"] as const) {
    const v = o[key]
    if (v === undefined) continue
    if (typeof v !== "string" || v.trim().length === 0)
      throw new RangeError(`\`${key}\` must be a non-empty string when given`)
    out[key] = v.trim()
  }
  return out
}

/** 新会话 seq 1 的文字（也是旧会话 handoff.summary）：摘要 + 编号的下一步 */
export function composeHandoffNote(args: Pick<HandoffArgs, "summary" | "nextSteps">): string {
  const lines = [
    "Handoff from a previous session. What follows was written by the model before handing off; nothing else from that session is available here.",
    "",
    "## Summary",
    args.summary,
  ]
  if (args.nextSteps.length > 0) {
    lines.push("", "## Next steps")
    lines.push(...args.nextSteps.map((step, i) => `${i + 1}. ${step}`))
  }
  return lines.join("\n")
}

type PinNote = CoreEventOf<"core.system_note">
const isPin = (e: Event): e is PinNote =>
  e.type === "core.system_note" && (e as PinNote).payload.kind === "pin"

/**
 * 未被取代的 pin，按可见顺序复制成新会话的开场草稿：模型当前可见的（`ctx.events`），再接 `extra` 里的（按 seq 去重，同会话内唯一）。
 * handoff 自己在轮末传本批落下的事件（`ctx.batch.events`），同批刚写的 pin 与它取代的旧 pin 才算得对；缺省不传只看视图。
 * 取代集合按"截至此刻"的时间线算（轮初快照 + 本轮投影新造与 beforeModel 注入的 + `extra`）：只看轮初快照的话，
 * 宿主 pin 当轮刚变时新旧两条会一起被带走。
 * 模型自己钉的把编号一起带过去（没写过编号的老笔记，此时退回的 seq 就此写定）：新会话里 seq 变了，不带的话摘要里提到的编号就对不上。
 * 常驻快照（pins 的 `snapshot` spec）不带：新会话是新段，由它自己在段起点取一份当前的，而不是带去旧的再被取代
 */
export function carriedPins(ctx: TurnContext, extra: readonly Event[] = []): EventDraft[] {
  const superseded = supersededIds(mergeEvents(timelineSoFar(ctx), extra))
  const out: EventDraft[] = []
  for (const e of mergeEvents(ctx.events, extra)) {
    if (!isPin(e) || superseded.has(e.id) || isSnapshotPin(e)) continue
    const payload: PinNote["payload"] = { kind: "pin", text: e.payload.text }
    if (e.payload.meta !== undefined) payload.meta = e.payload.meta
    const id = pinIdOf(e)
    if (id !== undefined) payload.pinId = id
    out.push({
      type: "core.system_note",
      actor: e.actor,
      // 原 pin 的信任标注照带：宿主写的 untrusted pin 交接后不能变成按 actor 推出的缺省信任
      ...(e.trust !== undefined ? { trust: e.trust } : {}),
      payload,
      provenance: { source: HANDOFF_SOCKET_NAME, ref: e.id },
    })
  }
  return out
}

/**
 * 模型当前可见的最后一条用户消息：事件 id 与文字（文本片段经 core `textOfParts` 拼接、去首尾空白）；没有或没有文字则 undefined。
 * 带 id 是为了交接复用它时按事件引用（可信通道 §3.3）：同一句话可能出自用户也可能出自分支回报，按文字反查会认错作者
 */
export function lastVisibleUserMessage(
  events: readonly Event[],
): { eventId: string; text: string } | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i] as Event
    if (e.type !== "core.user_message") continue
    const text = textOfParts((e as CoreEventOf<"core.user_message">).payload.content).trim()
    return text.length > 0 ? { eventId: e.id, text } : undefined
  }
  return undefined
}

/**
 * 交接的触发消息：模型给了就用它（自拟，没有来源 id），否则取视图里最后一条用户消息（带来源 id）。回执与轮末意图都调它，说法一致
 * （批里不会有新的用户消息：起步与中途拉取的输入都在问模型之前落）
 */
function triggerMessageOf(
  ctx: TurnContext,
  args: HandoffArgs,
): { text: string; eventId?: string } | undefined {
  if (args.triggerMessage !== undefined) return { text: args.triggerMessage }
  return lastVisibleUserMessage(ctx.events)
}

/**
 * 上一次 run 里模型调了 handoff、拿到了"已安排交接"的回执，但那一轮被打断（审批暂停、宿主中止），
 * 没能走到 onTurnEnd，内存里的意图随之丢失（R2）。续跑补齐 pending 后循环会再调 onTurnEnd，
 * 这里从日志把入参找回来：最后一条成功的 handoff 回执之后，既没有 `core.handoff`（说明还没交接），
 * 也没有新的模型输出（说明没有开新的一轮），也没有新的用户消息（用户在回执之后又开口了，比如停止后发新消息、
 * 续跑时带了新话：旧意图作废，由模型看过新消息再决定要不要交接）。任一不满足即 undefined。
 *
 * 用户消息这一条不能省：普通轮次的 ctx.timeline 是轮起点快照、看不到本轮刚产生的模型输出，
 * 只靠"回执之后有模型输出"判不出旧意图已过时。也不能按 `ctx.batch.resumed` 收窄：TanStack 的补跑批不调 onTurnEnd，
 * 那条路径的 R2 只能在下一轮从日志重建。
 *
 * 作废对模型不是静默的：回执句尾写明了这条规则（`HANDOFF_CANCEL_CONDITION`），改这里的判定要同步那句话。
 */
export function unfinishedHandoffArgs(timeline: readonly Event[]): HandoffArgs | undefined {
  let receipt: CoreEventOf<"core.tool_result"> | undefined
  for (let i = timeline.length - 1; i >= 0; i--) {
    const e = timeline[i] as Event
    if (e.type === "core.handoff") return undefined
    // 回执之后的用户消息：意图作废（回执之前的那条是发起交接时的任务，循环在那一轮的模型输出处就停了，到不了）
    if (e.type === "core.user_message" && !receipt) return undefined
    if (isModelOutput(e)) {
      // 回执之前的模型输出就是发起交接的那一轮本身；回执之后出现的模型输出说明新的一轮已开始
      if (receipt) break
      return undefined
    }
    if (e.type === "core.tool_result") {
      const r = e as CoreEventOf<"core.tool_result">
      if (r.payload.name === HANDOFF_TOOL_NAME && !r.payload.isError && !receipt) receipt = r
    }
  }
  if (!receipt) return undefined
  const call = timeline.find(
    (e): e is CoreEventOf<"core.tool_call"> =>
      e.type === "core.tool_call" &&
      (e as CoreEventOf<"core.tool_call">).payload.toolCallId === receipt?.payload.toolCallId,
  )
  if (!call) return undefined
  try {
    return parseHandoffArgs(call.payload.args)
  } catch {
    return undefined
  }
}

function replaceResult(result: ToolResultDraft, text: string, isError: boolean): ToolResultDraft {
  return { ...result, payload: { ...result.payload, content: [{ type: "text", text }], isError } }
}

/**
 * 回执句尾的作废条件（OPT-261215-2）：交接生效前用户又开口，`unfinishedHandoffArgs` 作废旧意图、会话继续，
 * 这句让模型事后认得出交接没发生——否则它会对用户说"已交给新会话接着做"，而新会话根本不会出现。
 * 落点选回执而不是作废时补一条说明：真模型对照两者都消除了这句假话，追加说明却让模型更爱反问"原计划还做吗"，且要多一套机制。
 * 措辞逐字是跑过数的版本，改动须重跑 `spikes/handoff-cancel-live`。
 * 句中只说"用户发新消息"是充分条件：作废规则认的是任何 `core.user_message`（含宿主投递的分支回报），这里不承诺反面
 */
const HANDOFF_CANCEL_CONDITION =
  " If the user sends a new message before the handoff takes effect, it is cancelled and this session continues; call handoff again if a fresh session is still the right move."

/** 占位回执：正常情况下 afterTool 会把它换掉；看到这句话说明 handoff 的 Socket 没装 */
const PLACEHOLDER = `The ${HANDOFF_TOOL_NAME} tool is present but its Socket is not installed; no handoff will happen.`

export function handoff(opts: HandoffOptions = {}): Socket {
  const carryPins = opts.carryPins ?? true
  /** 本轮记下的交接入参（意图到 onTurnEnd 才算）；轮结束随 ctx 回收，两个并发 run 互不干扰 */
  const scheduled = new WeakMap<TurnContext, HandoffArgs>()

  const tool: Tool = {
    name: HANDOFF_TOOL_NAME,
    // 说明与规则跟 carryPins 走：不带 pin 时不说新会话会带上 pinned notes（回执同理）
    description: handoffToolDescription(carryPins),
    inputSchema: HANDOFF_INPUT_SCHEMA as unknown as Record<string, unknown>,
    validate: parseHandoffArgs,
    risk: "low",
    execute: () => PLACEHOLDER,
  }

  // handoff 被别家同名工具顶掉时整个不注册、钩子停手（shared/own-tools.ts）：否则别人的 handoff 调用一成功会话就交接了
  const registers = ownToolsGuard({
    module: HANDOFF_SOCKET_NAME,
    factory: "handoff",
    tools: [tool],
    warn: opts.warn ?? ((message: string) => console.warn(message)),
  })

  const socket: Socket = {
    name: HANDOFF_SOCKET_NAME,
    tools: (setup) => (registers(setup) ? [tool] : undefined),

    afterTool(ctx: TurnContext, call: ToolCallEvent, result: ToolResultDraft) {
      if (call.payload.name !== HANDOFF_TOOL_NAME || result.payload.isError || !ownsTool(ctx, tool))
        return undefined
      if (scheduled.has(ctx)) {
        return replaceResult(
          result,
          "A handoff is already scheduled for the end of this turn; this call changed nothing.",
          true,
        )
      }
      let args: HandoffArgs
      try {
        args = parseHandoffArgs(call.payload.args)
      } catch (err) {
        return replaceResult(result, err instanceof Error ? err.message : String(err), true)
      }
      // 只记入参：带走哪些 pin 要到轮末才定（同批后面的调用还可能写 pin、取代旧的），回执因此不报条数——说早了兑现不了。
      // 触发消息此刻就定得下：取自视图里的用户消息，本批不会有新的
      scheduled.set(ctx, args)
      const triggerMessage = triggerMessageOf(ctx, args)
      const carried = [
        `${args.nextSteps.length} next step${args.nextSteps.length === 1 ? "" : "s"}`,
        ...(carryPins ? ["any pinned notes still in effect at the end of this turn"] : []),
        triggerMessage !== undefined
          ? "the message to act on"
          : "no message to act on (the host will supply one)",
      ].join(", ")
      return replaceResult(
        result,
        `Handoff scheduled: this session ends when this turn ends, and a new session starts with your summary, ${carried}. Finish any remaining tool calls of this turn; do not start new work.${HANDOFF_CANCEL_CONDITION}`,
        false,
      )
    },

    onTurnEnd(ctx: TurnContext) {
      // 从日志重建按工具名认 handoff 回执：本 run 绑定的不是自家工具时，那些回执是别人的
      if (!ownsTool(ctx, tool)) return undefined
      // 本轮内存里没有：可能是上一次 run 被打断、这次补齐 pending 后的收尾，从日志重建（R2）。
      // 不限补跑轮（TanStack 的补跑批不调 onTurnEnd，只能在下一轮重建）；用户在回执之后开口即作废，见 unfinishedHandoffArgs
      const args = scheduled.get(ctx) ?? unfinishedHandoffArgs(ctx.timeline)
      return args ? { handoff: intentOf(ctx, args) } : undefined
    },
  }

  /**
   * 轮末由入参算出交接意图：摘要 + 下一步排版成开场说明，带上轮末仍生效的 pin（视图 + 本批落下的，见 carriedPins）与触发消息
   */
  function intentOf(ctx: TurnContext, args: HandoffArgs): HandoffIntent {
    const pins = carryPins ? carriedPins(ctx, batchEventsOf(ctx)) : []
    const trigger = triggerMessageOf(ctx, args)
    return {
      summary: composeHandoffNote(args),
      reason: args.reason ?? DEFAULT_HANDOFF_REASON,
      by: "model",
      ...(trigger !== undefined ? { triggerMessage: trigger.text } : {}),
      ...(trigger?.eventId !== undefined ? { triggerEventId: trigger.eventId } : {}),
      ...(pins.length > 0 ? { opening: pins } : {}),
    }
  }
  if (opts.rules !== false) {
    const rules = opts.rules ?? handoffRules(carryPins)
    socket.systemPrompt = (setup) => (registers(setup) ? rules : undefined)
  }
  return socket
}
