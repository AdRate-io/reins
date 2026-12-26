/**
 * 事件 → 中间表示（IR）：三条线协议共用的一趟遍历。
 *
 * 这一步只做与协议无关的事：
 * 1. **分组**——连续的 model 事件（thinking / text / tool_call）合成一条 assistant 轮，遇到非 model 事件或来源变了就收口；
 * 2. **后移**——"同批 tool_result 必须紧跟 tool_use"是厂商硬规则，而时间线里说明、摘要、用户插话都可能落在两者之间；
 *    结果没到齐时它们先攒着，到齐后按原顺序放出（`deferred: true`）。日志顺序不动（宪法二），只在翻译产物里挪位；
 * 3. **按信任呈现**——长相只经 core `presentParts` / `presentNote` / `presentCompaction` 定（全线一致，这里不判 trust）：
 *    用户消息的位置在三条线上都是"用户位置"，这里就经 `presentUserMessage` 呈现好（含框外的送达时刻）；tool_result **保留原始片段**——Anthropic 原生引用的旁注、
 *    Chat 上浮的附件会挪到用户位置，只有 encoder 知道最终落点，由它按落点调 `presentParts`（呈现两次会重复包框）；
 *    说明只呈现内层，外层 `<system_note kind>` 与角色由 encoder 按 `systemTrusted` 定。转义过本框闭合的记 `escaped`。
 *
 * 每种事件落到线协议的哪个位置、算 exact 还是 lossy，由各协议的 encoder 决定并记 LandingRecord；IR 只提供判定所需的事实。
 * 输出顺序就是线上顺序；`orderLandings` 把 encoder 记下的落点按输入事件顺序排回去（LoweredRequest.landings 的契约）。
 */
import {
  type ContentPart,
  type CoreEvent,
  type CoreEventOf,
  type Event,
  type LandingRecord,
  presentCompaction,
  presentNote,
  presentUserMessage,
} from "@reinsjs/core"

/** 模型事件 replay 里记录的来源，产出与回放两头共用（与 lowering-pi 同字段，两条路线的事件可互换） */
export interface ModelOrigin {
  provider: string
  api: string
  model: string
}

export type IrBlock =
  | { type: "thinking"; event: Event; text: string; replay: Record<string, unknown> }
  | { type: "text"; event: Event; text: string; replay: Record<string, unknown> }
  | {
      type: "tool_call"
      event: Event
      id: string
      name: string
      args: unknown
      replay: Record<string, unknown>
    }

export type IrItem =
  | { kind: "user"; event: Event; parts: ContentPart[]; escaped: boolean; deferred: boolean }
  | { kind: "assistant"; origin: ModelOrigin; blocks: IrBlock[]; at: number }
  | {
      kind: "tool_result"
      event: Event
      toolCallId: string
      name: string
      /** 事件的原始片段（含片段 trust），**未呈现**：encoder 按最终落点调 core `presentParts` */
      parts: ContentPart[]
      isError: boolean
      /** 呈现时是否加信任框（`trustMarkers`），encoder 原样传给 `presentParts` */
      markers: boolean
    }
  | {
      kind: "system_note"
      /** 外框的类别与编号由 encoder 交给 core `systemNoteFrame` 从事件取 */
      event: CoreEventOf<"core.system_note">
      /** 注入者声明是要模型去做的指令：三条线都以带标签的 user 文本送达，不看 midConversationSystem */
      directive: boolean
      /**
       * 事件 trust 是 system：只有它才可能以 system / developer 角色发出（还要上游收中途 system、不是指令）；
       * 模型写的 pin、handoff 摘要、缺省 untrusted 的记忆索引一律走 user 位置
       */
      systemTrusted: boolean
      /** 说明内层（`presentNote` 的产物：model 进 relayed 框、untrusted 进 untrusted 框，其余原样） */
      text: string
      escaped: boolean
      deferred: boolean
    }
  | { kind: "compaction"; event: Event; text: string; escaped: boolean; deferred: boolean }
  /** 运维事件与 ext.*：不下发，encoder 只记落点 */
  | { kind: "dropped"; event: Event; note: string }

export interface IrInput {
  events: readonly Event[]
  /** 当前请求的目标模型：replay 没写来源的模型事件按它算 */
  target: ModelOrigin
  /**
   * 是否加信任框（untrusted / relayed 框、用户位置 system 档的 `<system_note>`），缺省 true；关掉是宿主自担风险。
   * 关掉后说明外层的 `<system_note kind>` 照加（那是说明的类别标签、不是信任框，system 角色与 user 位置都套）
   */
  trustMarkers?: boolean
  /** 用户消息最前面加送达时刻 `[YYYY-MM-DD HH:MM UTC] `（取事件 `at`，不进信任框，与 `trustMarkers` 无关）。缺省 true；关掉后模型分不出隔了 5 分钟还是 3 天 */
  messageTimes?: boolean
}

export const DEFERRED_NOTE =
  "moved after that batch of tool results (tool results must immediately follow their call)"
export const NOT_SENT_NOTE = "operational event, not sent (the default projection already filters it)"

function originOf(replay: Record<string, unknown> | undefined, fallback: ModelOrigin): ModelOrigin {
  const r = (replay ?? {}) as Partial<ModelOrigin>
  return {
    provider: typeof r.provider === "string" ? r.provider : fallback.provider,
    api: typeof r.api === "string" ? r.api : fallback.api,
    model: typeof r.model === "string" ? r.model : fallback.model,
  }
}

export function sameOrigin(a: ModelOrigin, b: ModelOrigin): boolean {
  return a.provider === b.provider && a.api === b.api && a.model === b.model
}

/**
 * 是否来自别家：只比 provider 与 api，用来分"别家"与"同家"两种有损说法。签名 / 加密推理 / 项 id 这类只对产出它的
 * 型号有效的回放数据另按 `sameOrigin`（三者一致）判，同家换型号一样不回放（踩坑 37）。
 */
export function foreignOrigin(a: ModelOrigin, target: ModelOrigin): boolean {
  return a.provider !== target.provider || a.api !== target.api
}

export function eventsToIr(input: IrInput): IrItem[] {
  const { target } = input
  const markers = input.trustMarkers !== false
  const times = input.messageTimes !== false
  const items: IrItem[] = []
  let group: { origin: ModelOrigin; blocks: IrBlock[]; at: number } | null = null
  /** 已下发 tool_call、结果还没到的调用 id；非空即"这批结果没到齐" */
  const awaiting = new Set<string>()
  const deferred: IrItem[] = []

  const release = () => {
    for (const d of deferred) items.push(d)
    deferred.length = 0
  }
  /** 说明 / 摘要 / 用户消息：结果没到齐就先攒着，item 上标 deferred */
  const place = (item: Extract<IrItem, { deferred: boolean }>) => {
    if (awaiting.size > 0) {
      deferred.push({ ...item, deferred: true })
      return
    }
    items.push(item)
  }
  const flush = () => {
    if (!group) return
    items.push({ kind: "assistant", origin: group.origin, blocks: group.blocks, at: group.at })
    for (const b of group.blocks) if (b.type === "tool_call") awaiting.add(b.id)
    group = null
  }
  /** 新的模型输出到来：这批调用的结果不会再来了（视图被切在结果之前），后移的一切放出 */
  const settle = () => {
    awaiting.clear()
    release()
  }
  const assistant = (e: Event, origin: ModelOrigin) => {
    if (group && !sameOrigin(group.origin, origin)) flush()
    if (!group) {
      settle()
      group = { origin, blocks: [], at: e.at }
    }
    return group
  }

  for (const raw of input.events) {
    const e = raw as CoreEvent
    switch (e.type) {
      case "core.user_message": {
        flush()
        const c = presentUserMessage(e, { markers, times })
        place({ kind: "user", event: e, parts: c.parts, escaped: c.escaped, deferred: false })
        break
      }
      case "core.model_thinking": {
        assistant(e, originOf(e.replay, target)).blocks.push({
          type: "thinking",
          event: e,
          text: e.payload.text,
          replay: e.replay ?? {},
        })
        break
      }
      case "core.model_text": {
        assistant(e, originOf(e.replay, target)).blocks.push({
          type: "text",
          event: e,
          text: e.payload.text,
          replay: e.replay ?? {},
        })
        break
      }
      case "core.tool_call": {
        assistant(e, originOf(e.replay, target)).blocks.push({
          type: "tool_call",
          event: e,
          id: e.payload.toolCallId,
          name: e.payload.name,
          args: e.payload.args,
          replay: e.replay ?? {},
        })
        break
      }
      case "core.tool_result": {
        flush()
        items.push({
          kind: "tool_result",
          event: e,
          toolCallId: e.payload.toolCallId,
          name: e.payload.name,
          parts: [...e.payload.content],
          isError: e.payload.isError,
          markers,
        })
        awaiting.delete(e.payload.toolCallId)
        if (awaiting.size === 0) release()
        break
      }
      case "core.system_note": {
        flush()
        const t = presentNote(e, e.payload.text, { markers })
        place({
          kind: "system_note",
          event: e,
          directive: e.payload.directive === true,
          systemTrusted: e.trust === "system",
          text: t.text,
          escaped: t.escaped,
          deferred: false,
        })
        break
      }
      case "core.compaction": {
        flush()
        const t = presentCompaction(e, e.payload.summary, { markers })
        place({ kind: "compaction", event: e, text: t.text, escaped: t.escaped, deferred: false })
        break
      }
      case "core.approval_request":
      case "core.approval_decision":
      case "core.run_paused":
      case "core.run_resumed":
      case "core.budget_usage":
      case "core.memory_op":
      case "core.handoff":
      case "core.tools_bound":
      case "core.tool_started":
      case "core.run_ended":
      case "core.media_omitted":
      case "core.error":
        // 不下发的事件也不打断 assistant 分组：模型看不见它，它就不该切开模型的一轮输出
        items.push({ kind: "dropped", event: e, note: NOT_SENT_NOTE })
        break
      default:
        items.push({ kind: "dropped", event: raw, note: `no general landing for ${raw.type}` })
    }
  }
  flush()
  settle()
  return items
}

/** 把 encoder 记下的落点按输入事件顺序排回去：LoweredRequest.landings 承诺"每条输入事件一条记录，顺序与输入一致" */
export function orderLandings(events: readonly Event[], landings: readonly LandingRecord[]): LandingRecord[] {
  const index = new Map<string, number>()
  for (const [i, e] of events.entries()) index.set(e.id, i)
  return [...landings].sort((a, b) => (index.get(a.eventId) ?? 0) - (index.get(b.eventId) ?? 0))
}
