/**
 * pins —— 幸存契约模块（技术方案 §9.3，B3）。
 *
 * 幸存契约本身在 core：`system_note(kind=pin)` 穿越折叠与阈值裁剪自动幸存、重排到覆盖它的摘要之后，
 * `compaction.pinsKept` 记录每次整理保住了谁（fold.ts / pins.ts / truncate.ts，T6）。本模块只做两件事，让契约有人用：
 *
 * 1. **宿主声明** `pins: PinSpec[]`：静态文本（"不要动生产库"）或从时间线抽取的函数（"最近一条带'必须'的用户消息"）。
 *    beforeModel 里算出每条的文字，与模型**当前可见**的同名 pin 逐字比对：相同什么都不做；不同（首轮、内容变了、
 *    或被折叠掉了）就 emit 一条新的 `system_note(kind=pin, actor=system)` 追加到末尾，并用 `supersedes` 指向该 spec
 *    在完整时间线里的上一条 —— 旧值到下一次折叠时不再幸存，否则抽取式 pin 每变一次就永久多一条。
 *    永不返回补丁：只追加、不改前缀（§9.1 prompt cache 约束）。
 * 2. **模型工具** `pin({ text, replaces? })`：模型自己决定什么值得钉（宪法一）。工作在 afterTool 里做（要视图判重与找被替换者，
 *    ToolContext 没有视图），emit `system_note(kind=pin, actor=model, parentId=tool_call)`，再把结果换成回执。
 *    `replaces` 只能指向模型自己钉的（meta.pin.source = "model"）：宿主钉的是宿主的约束，模型动不了。
 *
 * 宿主声明还有第三种：**常驻快照** `{ name, snapshot }`（2026-10-31，OnSet 建议 5 改写）。给记忆索引、当前条目这类
 * "会变、但该一直在手边"的内容一个压缩不掉的位置，口径对齐 Claude Code 的常驻记忆索引：开场取一份；段内不刷新
 * （模型自己写记忆的过程就在上下文里）；每次整理后按当前实际再取一份（写记忆的那段被折走了）；没变不追加。
 * 时机从时间线判（shared/segment.ts 的段起点），内容按数据判（与视图里那份逐字比）。
 *
 * 说明的 `meta.pin` 记来源与 spec 名（不进模型上下文），判重与 supersede 靠它，回放 / eval 也靠它分辨谁钉的。
 * 没有 unpin：append-only 日志里"撤销"只能表达为"被新说明取代"，模型要撤销就钉一条当前有效的说法去替换旧的。
 */
import {
  type BeforeModelPatch,
  type CoreEventOf,
  covers,
  type Event,
  type EventDraft,
  isCompaction,
  type MaybePromise,
  type Socket,
  supersededIds,
  type Tool,
  type ToolCallEvent,
  type ToolResultDraft,
  type TurnContext,
} from "@reinsjs/core"
import { batchEventsOf, mergeEvents } from "../shared/batch.js"
import { ownsTool, ownToolsGuard } from "../shared/own-tools.js"
import { atRunStart, atSegmentStart, currentSegment, timelineSoFar } from "../shared/segment.js"
import { PIN_RULES, PIN_TOOL_NAME, pinToolDescription } from "./rules.js"

/**
 * 宿主声明的一条 pin：
 * - 字符串：静态文本，名字就是文本本身
 * - `{ name, text }`：静态文本，命名（换措辞时名字不变，旧文字会被取代而不是并存）
 * - `{ name, extract }`：每轮从上下文抽取；返回 undefined / 空串表示"这轮没新说法"，上一条继续生效
 * - `{ name, snapshot }`：常驻快照，只在段起点取（会话开头、每次整理之后模型动手之前；本段取到过就不再取），
 *   另外时间线里从没有过本 spec 的 pin 时，每个 run 的第一轮也取（老会话第一次装上）。可以是异步的（读记忆存储）。
 *   与视图里那份逐字相同不追加；不同则追加并取代旧的。段内别人改了数据本段看不到，要实时用 `extract`。
 *   返回 undefined / 空白即"这次没东西可放"：不追加，下一个段起点（会话从没有过这份时，下一个 run 起点）再取，段内不逐轮重取——
 *   否则空记忆的用户每轮查一次库，段中途第一次写入的东西还会被当成快照注入。
 *   它是 pin、永久占上下文：只放索引与简要状态，正文让模型按需读。抛错照常抛出，想降级就在函数里 catch 返回 undefined。
 *   `trust` 缺省 "system"；内容里有模型写的或外部来的文字（记忆正文、别的 Agent 起的标题）时给 "untrusted"，
 *   降级层按工具结果同一道标记包起来（来源标签 `pins`）。信任级变了也算"不同"，下一个段起点换一份
 */
export type PinSpec =
  | string
  | { name: string; text: string }
  | { name: string; extract: (ctx: TurnContext) => string | undefined }
  | {
      name: string
      snapshot: (ctx: TurnContext) => MaybePromise<string | SnapshotContent | undefined>
      trust?: SnapshotTrust
    }

/**
 * 快照的另一种返回形态：文字之外附带记录。`meta` 并进说明的 `meta`（模型看不到、不进估算），`pin` 键以本库为准；
 * 判断"和视图里那份相同就不追加"仍只比文字与信任级
 */
export interface SnapshotContent {
  text: string
  meta?: Record<string, unknown>
}

/** 常驻快照的信任级：宿主自己的内容是 system，含模型写的 / 外部来的文字时是 untrusted */
export type SnapshotTrust = "system" | "untrusted"

export interface PinsOptions {
  /** 宿主声明的 pin。名字必须唯一 */
  pins?: readonly PinSpec[]
  /** 是否给模型 `pin` 工具。缺省 true */
  tool?: boolean
  /** 单条 pin 的最大字数（写进工具说明与 schema 的"声明上限"）。缺省 500：pin 是永久占用，长内容该进摘要或记忆 */
  maxTextLength?: number
  /**
   * 校验时在声明上限之上再放的容差比例，缺省 0.2（声明 500 → 实际 600 才拒）。
   * E3c 实测：上限写进说明与 schema 后，Sonnet 5 仍写出 502 / 545 / 558 字符 —— 模型瞄着上限写、数不准自己的字数，
   * 差几个字就拒掉只是白费一轮。声明值仍是 500，模型照旧往 500 以内凑；容差只吃掉数错的那一点。传 0 则严格按声明值。
   */
  overshootTolerance?: number
  /** 规则提示：缺省内置英文文案；传字符串替换；false 则不碰系统提示 */
  rules?: string | false
  /**
   * 告警出口：工具表里已有别家的 pin 工具（宿主或排在前面的 Socket，如 MCP）时，本模块退成 `tool: false`（宿主 pin 照常），告警一次。
   * 缺省 console.warn
   */
  warn?: (message: string) => void
}

export const PINS_SOCKET_NAME = "pins"
export const DEFAULT_MAX_PIN_TEXT_LENGTH = 500
export const DEFAULT_PIN_OVERSHOOT_TOLERANCE = 0.2

/** system_note.meta.pin 的形状：谁钉的、宿主 spec 名；常驻快照另标 snapshot（handoff 据此不带走） */
export interface PinMeta {
  source: "host" | "model"
  spec?: string
  snapshot?: true
}

export type PinNote = CoreEventOf<"core.system_note">

/** 入参 schema；`maxLength` 随 maxTextLength 变，模型下笔前就看得到上限（E3c） */
export function pinInputSchema(maxTextLength: number) {
  return {
    type: "object",
    properties: {
      text: {
        type: "string",
        maxLength: maxTextLength,
        description: `The note to pin, one or two sentences (at most ${maxTextLength} characters). It will be shown verbatim after every future summary.`,
      },
      replaces: {
        type: "string",
        description:
          "Exact text of one of your earlier pinned notes that this one supersedes. Omit to add a new note.",
      },
    },
    required: ["text"],
    additionalProperties: false,
  } as const
}

export const PIN_INPUT_SCHEMA = {
  type: "object",
  properties: {
    text: {
      type: "string",
      description:
        "The note to pin, one or two sentences. It will be shown verbatim after every future summary.",
    },
    replaces: {
      type: "string",
      description:
        "Exact text of one of your earlier pinned notes that this one supersedes. Omit to add a new note.",
    },
  },
  required: ["text"],
  additionalProperties: false,
} as const

export interface PinArgs {
  text: string
  replaces?: string
}

export function parsePinArgs(
  raw: unknown,
  maxTextLength = DEFAULT_MAX_PIN_TEXT_LENGTH,
  overshootTolerance = DEFAULT_PIN_OVERSHOOT_TOLERANCE,
): PinArgs {
  if (typeof raw !== "object" || raw === null) throw new RangeError(`${PIN_TOOL_NAME} expects an object`)
  const o = raw as Record<string, unknown>
  if (typeof o.text !== "string" || o.text.trim().length === 0) {
    throw new RangeError("`text` must be a non-empty string")
  }
  const text = o.text.trim()
  // 报错仍报声明上限：模型该往 500 以内凑，容差只是不为数错的几个字白费一轮
  if (text.length > Math.ceil(maxTextLength * (1 + overshootTolerance))) {
    throw new RangeError(
      `\`text\` is ${text.length} characters; pins are limited to ${maxTextLength}. Split it across several notes or put it in your compact summary instead.`,
    )
  }
  if (o.replaces !== undefined && (typeof o.replaces !== "string" || o.replaces.trim().length === 0)) {
    throw new RangeError("`replaces` must be a non-empty string when given")
  }
  return typeof o.replaces === "string" ? { text, replaces: o.replaces.trim() } : { text }
}

export function isPinNoteEvent(e: Event): e is PinNote {
  return e.type === "core.system_note" && (e as PinNote).payload.kind === "pin"
}

export function pinMetaOf(e: PinNote): PinMeta | undefined {
  const m = e.payload.meta?.pin
  if (typeof m !== "object" || m === null) return undefined
  const source = (m as { source?: unknown }).source
  if (source !== "host" && source !== "model") return undefined
  const spec = (m as { spec?: unknown }).spec
  const out: PinMeta = typeof spec === "string" ? { source, spec } : { source }
  if ((m as { snapshot?: unknown }).snapshot === true) out.snapshot = true
  return out
}

/** 是不是常驻快照 pin（handoff 不带走它：新会话是新段，自己取当前的） */
export function isSnapshotPin(e: Event): boolean {
  return isPinNoteEvent(e) && pinMetaOf(e)?.snapshot === true
}

/** 某个宿主 spec 最后一条 pin（从后往前找） */
export function lastHostPin(events: readonly Event[], spec: string): PinNote | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i] as Event
    if (!isPinNoteEvent(e)) continue
    const meta = pinMetaOf(e)
    if (meta?.source === "host" && meta.spec === spec) return e
  }
  return undefined
}

/** 某个宿主 spec 的全部 pin，按时间线顺序 */
function hostPinsOf(events: readonly Event[], spec: string): PinNote[] {
  return events.filter((e): e is PinNote => {
    if (!isPinNoteEvent(e)) return false
    const meta = pinMetaOf(e)
    return meta?.source === "host" && meta.spec === spec
  })
}

/**
 * 模型钉的、文字完全相同的一条（从后往前找）。
 * `superseded` 给出时跳过其中的 id：被取代的旧 pin 在下次整理前仍留在视图里，但不再幸存——
 * 判重与 replaces 只该认现行的，否则回执说"已钉住"、整理时却丢了（幸存规则同样排除被取代的，core `keptBy`）
 */
export function findModelPin(
  events: readonly Event[],
  text: string,
  superseded: ReadonlySet<string> = new Set(),
): PinNote | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i] as Event
    if (superseded.has(e.id)) continue
    if (isPinNoteEvent(e) && pinMetaOf(e)?.source === "model" && e.payload.text === text) return e
  }
  return undefined
}

interface NormalizedSpec {
  name: string
  text?: string
  extract?: (ctx: TurnContext) => string | undefined
  snapshot?: (ctx: TurnContext) => MaybePromise<string | SnapshotContent | undefined>
  /** 只对快照有意义；缺省 system */
  trust?: SnapshotTrust
}

function normalizeSpecs(specs: readonly PinSpec[]): NormalizedSpec[] {
  const out: NormalizedSpec[] = []
  const names = new Set<string>()
  for (const spec of specs) {
    const n: NormalizedSpec =
      typeof spec === "string"
        ? { name: spec, text: spec }
        : "text" in spec
          ? { name: spec.name, text: spec.text }
          : "extract" in spec
            ? { name: spec.name, extract: spec.extract }
            : spec.trust === undefined
              ? { name: spec.name, snapshot: spec.snapshot }
              : { name: spec.name, snapshot: spec.snapshot, trust: spec.trust }
    if (typeof spec === "object" && "extract" in spec && "snapshot" in spec) {
      throw new RangeError(
        `pins: spec ${JSON.stringify(n.name)} must have either extract or snapshot, not both`,
      )
    }
    if (n.name.trim().length === 0) throw new RangeError("pins: a spec name must not be empty")
    if (names.has(n.name)) throw new RangeError(`pins: duplicate spec name ${JSON.stringify(n.name)}`)
    if (n.text !== undefined && n.text.trim().length === 0) {
      throw new RangeError(`pins: the text of static pin ${JSON.stringify(n.name)} must not be empty`)
    }
    if (n.extract !== undefined && typeof n.extract !== "function") {
      throw new RangeError(`pins: extract of spec ${JSON.stringify(n.name)} must be a function`)
    }
    if ("snapshot" in n && typeof n.snapshot !== "function") {
      throw new RangeError(`pins: snapshot of spec ${JSON.stringify(n.name)} must be a function`)
    }
    if (n.trust !== undefined && n.trust !== "system" && n.trust !== "untrusted") {
      throw new RangeError(
        `pins: trust of spec ${JSON.stringify(n.name)} must be "system" or "untrusted", got ${JSON.stringify(n.trust)}`,
      )
    }
    names.add(n.name)
    out.push(n)
  }
  return out
}

function pinDraft(
  text: string,
  meta: PinMeta,
  actor: "system" | "model",
  extra: {
    supersedes?: string | readonly string[]
    parentId?: string
    provenanceRef?: string
    trust?: SnapshotTrust
    meta?: Record<string, unknown>
  },
): EventDraft<"core.system_note", PinNote["payload"]> {
  const payload: PinNote["payload"] = { kind: "pin", text, meta: { ...extra.meta, pin: meta } }
  if (typeof extra.supersedes === "string") payload.supersedes = [extra.supersedes]
  else if (extra.supersedes !== undefined && extra.supersedes.length > 0)
    payload.supersedes = [...extra.supersedes]
  const draft: EventDraft<"core.system_note", PinNote["payload"]> = {
    type: "core.system_note",
    actor,
    payload,
    provenance:
      extra.provenanceRef !== undefined
        ? { source: PINS_SOCKET_NAME, ref: extra.provenanceRef }
        : { source: PINS_SOCKET_NAME },
  }
  if (extra.parentId !== undefined) draft.parentId = extra.parentId
  // 只在显式降级时写：缺省按 actor 取（system → system），旧事件的形状不变
  if (extra.trust === "untrusted") draft.trust = "untrusted"
  return draft
}

/**
 * 常驻快照：时机看时间线（段起点 / 从没取到过），内容看数据（与视图里那份逐字比）。
 *
 * 投影先于 beforeModel：整理后这一轮，旧快照尚未被取代、仍排在摘要之后。若它已被某次整理覆盖（下一轮 fold
 * 会因取代而隐藏它），本轮就用视图补丁把它拿掉——本轮请求与下一轮视图一致、只有一份，不为此多断一次缓存。
 * 未被覆盖的不剔：fold 不隐藏未覆盖的事件，剔了下一轮又冒出来。快照总追加在某个模型轮开始之前，而 keepRecentTurns
 * 从模型轮开头算，所以经 compact / 阈值兜底的整理它总被覆盖；不覆盖它的只有宿主自己追加的、区间更窄的 compaction。
 */
async function refreshSnapshots(
  ctx: TurnContext,
  specs: readonly NormalizedSpec[],
): Promise<BeforeModelPatch | undefined> {
  const timeline = timelineSoFar(ctx)
  const segmentStart = atSegmentStart(timeline)
  const runStart = atRunStart(timeline)
  const segment = currentSegment(timeline)
  const compactions = ctx.events.filter(isCompaction)
  const drop = new Set<string>()
  for (const spec of specs) {
    // 段起点且本段没有 → 取；会话里从没有过 → 只在 run 起点补取（老会话第一次装上），不逐轮重取：
    // 快照返回空时时间线上不留痕，逐轮判"从没有过"会每轮调一次 snapshot，段中途数据一出现就被注入（与"段内不刷新"矛盾）
    const due =
      (segmentStart && !lastHostPin(segment, spec.name)) || (runStart && !lastHostPin(timeline, spec.name))
    if (!due || !spec.snapshot) continue
    const content = await spec.snapshot(ctx)
    const text = (typeof content === "string" ? content : content?.text)?.trim()
    if (!text) continue
    const trust = spec.trust ?? "system"
    const visible = lastHostPin(ctx.events, spec.name)
    if (visible?.payload.text === text && visible.trust === trust) continue
    // 取代本 spec 所有还生效的宿主 pin，不只最后一条：两个实例写同一个快照名时（宿主自己的 pins() 与 memory({ index })），
    // 同一轮各自只取代同一条旧的，先发出的那条就永远没人取代、每次整理多一份；全取代后同名生效的份数不超过实例数
    const superseded = supersededIds(timeline)
    const live = hostPinsOf(timeline, spec.name).filter((p) => !superseded.has(p.id))
    const extra: Parameters<typeof pinDraft>[3] = {
      provenanceRef: spec.name,
      trust,
      supersedes: live.map((p) => p.id),
      ...(typeof content === "object" && content.meta ? { meta: content.meta } : {}),
    }
    ctx.emit(pinDraft(text, { source: "host", spec: spec.name, snapshot: true }, "system", extra))
    if (visible && compactions.some((c) => covers(c, visible))) drop.add(visible.id)
  }
  if (drop.size === 0) return undefined
  return { events: ctx.events.filter((e) => !drop.has(e.id)) }
}

function replaceResult(result: ToolResultDraft, text: string, isError: boolean): ToolResultDraft {
  return { ...result, payload: { ...result.payload, content: [{ type: "text", text }], isError } }
}

/** 占位回执：正常情况下 afterTool 会把它换掉；看到这句话说明 pins 的 Socket 没装 */
const PLACEHOLDER = `The ${PIN_TOOL_NAME} tool is present but its Socket is not installed; nothing was pinned.`

export function pins(opts: PinsOptions = {}): Socket {
  const specs = normalizeSpecs(opts.pins ?? [])
  const withTool = opts.tool ?? true
  const maxTextLength = opts.maxTextLength ?? DEFAULT_MAX_PIN_TEXT_LENGTH
  if (!Number.isInteger(maxTextLength) || maxTextLength < 1) {
    throw new RangeError(`pins.maxTextLength must be an integer >= 1, got ${String(maxTextLength)}`)
  }
  const tolerance = opts.overshootTolerance ?? DEFAULT_PIN_OVERSHOOT_TOLERANCE
  if (!(tolerance >= 0 && tolerance < 1)) {
    throw new RangeError(`pins.overshootTolerance must be within [0, 1), got ${String(tolerance)}`)
  }
  if (specs.length === 0 && !withTool) {
    throw new RangeError("pins: with neither host pins nor a model-facing tool this socket does nothing")
  }

  const tool: Tool = {
    name: PIN_TOOL_NAME,
    description: pinToolDescription(maxTextLength),
    inputSchema: pinInputSchema(maxTextLength) as unknown as Record<string, unknown>,
    validate: (raw) => parsePinArgs(raw, maxTextLength, tolerance),
    risk: "low",
    execute: () => PLACEHOLDER,
  }

  const snapshots = specs.filter((s) => s.snapshot !== undefined)
  // pin 被别家同名工具顶掉时退成 tool: false（shared/own-tools.ts）：工具与规则不注册、afterTool 不认别人的 pin 调用；
  // 宿主声明的 pin 与 pin 工具无关，照常
  const registers = ownToolsGuard({
    module: PINS_SOCKET_NAME,
    factory: "pins",
    tools: [tool],
    warn: opts.warn ?? ((message: string) => console.warn(message)),
  })

  const socket: Socket = {
    name: PINS_SOCKET_NAME,

    beforeModel(ctx: TurnContext) {
      for (const spec of specs) {
        if (spec.snapshot) continue
        const raw = spec.text ?? spec.extract?.(ctx)
        const text = raw?.trim()
        if (!text) continue // 抽取函数这轮没新说法：上一条继续生效
        const visible = lastHostPin(ctx.events, spec.name)
        if (visible?.payload.text === text) continue
        // 视图里没有（首轮 / 被折叠掉）或文字变了：追加一条；取代该 spec 在完整时间线里的上一条（可能已不可见）
        const previous = lastHostPin(ctx.timeline, spec.name)
        const extra: { supersedes?: string; provenanceRef: string } = { provenanceRef: spec.name }
        if (previous) extra.supersedes = previous.id
        ctx.emit(pinDraft(text, { source: "host", spec: spec.name }, "system", extra))
      }
      // 只有声明了快照的实例走异步：静态 / 抽取式保持同步
      return snapshots.length > 0 ? refreshSnapshots(ctx, snapshots) : undefined
    },

    afterTool(ctx: TurnContext, call: ToolCallEvent, result: ToolResultDraft) {
      if (!withTool || call.payload.name !== PIN_TOOL_NAME || result.payload.isError || !ownsTool(ctx, tool))
        return undefined
      // 入参已由 validate 校验过；重新解析拿规范形态（循环不把校验后的入参传给 afterTool）
      let args: PinArgs
      try {
        args = parsePinArgs(call.payload.args, maxTextLength, tolerance)
      } catch (err) {
        return replaceResult(result, err instanceof Error ? err.message : String(err), true)
      }

      // 同批前面的调用刚写的 pin 只在 batch.events 里（BUG-261212-6）：ctx.events / timeline 是轮初快照，只看它们的话
      // 同批两次替换同一条都会成功、两条新的一起幸存。现行的 pin = 视图 + 本批写下的；取代关系按"截至此刻"的完整时间线算
      // （含本轮投影新造的与本批落下的），与幸存规则同一个 core 函数。timelineSoFar 本身不改：compact 的 decidedBy 判定也用它
      const fresh = batchEventsOf(ctx)
      const current = mergeEvents(ctx.events, fresh.filter(isPinNoteEvent))
      const superseded = supersededIds(mergeEvents(timelineSoFar(ctx), fresh))
      let replaced: PinNote | undefined
      if (args.replaces !== undefined) {
        replaced = findModelPin(current, args.replaces, superseded)
        if (!replaced) {
          if (findModelPin(current, args.replaces)) {
            // 指向的是自己钉过、但已被后来的 pin 取代的那条：再取代它会让现行的那条与新的同时幸存
            return replaceResult(
              result,
              "That note has already been replaced by a later one. Pass the text of the note currently in effect in `replaces`.",
              true,
            )
          }
          const hostHit = current.find(
            (e) => isPinNoteEvent(e) && e.payload.text === args.replaces && pinMetaOf(e)?.source === "host",
          )
          return replaceResult(
            result,
            hostHit
              ? "That note was pinned by the host and cannot be replaced."
              : "No note pinned by you matches `replaces` exactly. Check the visible pinned notes and pass the text verbatim.",
            true,
          )
        }
        if (replaced.payload.text === args.text) {
          return replaceResult(
            result,
            "That note is already pinned with the same text; nothing changed.",
            false,
          )
        }
      } else if (findModelPin(current, args.text, superseded)) {
        return replaceResult(result, "Already pinned; nothing changed.", false)
      }

      const extra: { supersedes?: string; parentId: string; provenanceRef: string } = {
        parentId: call.id,
        provenanceRef: call.payload.toolCallId,
      }
      if (replaced) extra.supersedes = replaced.id
      ctx.emit(pinDraft(args.text, { source: "model" }, "model", extra))
      return replaceResult(
        result,
        replaced
          ? "Pinned, replacing the earlier note. The old note will not survive the next compaction."
          : "Pinned. This note will survive compaction verbatim until you replace it.",
        false,
      )
    },
  }
  if (withTool) socket.tools = (setup) => (registers(setup) ? [tool] : undefined)
  if (withTool && opts.rules !== false) {
    const rules = opts.rules ?? PIN_RULES
    socket.systemPrompt = (setup) => (registers(setup) ? rules : undefined)
  }
  return socket
}
