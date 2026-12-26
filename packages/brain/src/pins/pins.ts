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
 * 2. **模型工具** `pin({ text, replaces? } | { remove })`：模型自己决定什么值得钉（宪法一）。工作在 afterTool 里做（要视图判重与找
 *    被替换者，ToolContext 没有视图），emit `system_note(kind=pin, actor=model, parentId=tool_call)`，再把结果换成回执。
 *    模型自己钉的每条带编号（core `pinIdOf`，写在外框上），换与撤都报编号；宿主钉的没有编号，模型指不到，也就动不了。
 *
 * 宿主声明还有第三种：**常驻快照** `{ name, snapshot }`（2026-10-31，OnSet 建议 5 改写）。给记忆索引、当前条目这类
 * "会变、但该一直在手边"的内容一个压缩不掉的位置，口径对齐 Claude Code 的常驻记忆索引：开场取一份；段内不刷新
 * （模型自己写记忆的过程就在上下文里）；每次整理后按当前实际再取一份（写记忆的那段被折走了）；没变不追加。
 * 时机从时间线判（shared/segment.ts 的段起点），内容按数据判（与视图里那份逐字比）。
 *
 * 说明的 `meta.pin` 记来源与 spec 名（不进模型上下文），判重与 supersede 靠它，回放 / eval 也靠它分辨谁钉的。
 * append-only 日志里换与撤都表达为"取代"（core `supersededIds`）：换了，新笔记的 `supersedes` 指向旧的；只撤不换没有新笔记可写，
 * 记在那次调用回执的 `supersedes` 上，与回执是同一条事件。换一次就是新的一条、新编号，不沿用旧号：下次整理前新旧两条同时在眼前，
 * 同号就分不清哪条算数。用过的号不复用。
 */
import {
  type BeforeModelPatch,
  type CoreEventOf,
  covers,
  type Event,
  type EventDraft,
  isCompaction,
  type MaybePromise,
  pinIdOf,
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
import { PIN_RULES, PIN_TOOL_DESCRIPTION, PIN_TOOL_NAME } from "./rules.js"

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
  /** 单条 pin 的最大字数（写进 `text` 参数的说明与 maxLength 的"声明上限"）。缺省 500：pin 是永久占用，长内容该进摘要或记忆 */
  maxTextLength?: number
  /**
   * 校验时在声明上限之上再放的容差比例，缺省 0.2（声明 500 → 实际 600 才拒）。
   * E3c 实测：模型下笔前就看得到上限，Sonnet 5 仍写出 502 / 545 / 558 字符 —— 模型瞄着上限写、数不准自己的字数，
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

/** 入参 schema；上限随 maxTextLength 变，模型下笔前就看得到（E3c） */
export function pinInputSchema(maxTextLength: number) {
  return {
    type: "object",
    properties: {
      text: {
        type: "string",
        maxLength: maxTextLength,
        description: `The note: one or two sentences that make sense on their own, at most ${maxTextLength} characters.`,
      },
      replaces: {
        type: "integer",
        description: "Id of the note to replace. Give it together with `text`.",
      },
      remove: { type: "integer", description: "Id of the note to remove. Give it alone." },
    },
    additionalProperties: false,
  } as const
}

/** 钉一条（给了 `replaces` 就是换掉那条），或撤掉一条 */
export type PinArgs = { text: string; replaces?: number } | { remove: number }

/**
 * 只管入参的形状。字数不在这里判：这里抛错时循环会在前面加 "Invalid arguments:"，超长的回执要原样给模型看，放在 afterTool。
 * `null` 与空白字符串当没给（有的模型会把用不上的参数填空）；编号也收纯数字的字符串
 */
export function parsePinArgs(raw: unknown): PinArgs {
  if (typeof raw !== "object" || raw === null) throw new RangeError(`${PIN_TOOL_NAME} expects an object`)
  const o = raw as Record<string, unknown>
  const given = (v: unknown): boolean =>
    v !== undefined && v !== null && !(typeof v === "string" && v.trim() === "")
  if (given(o.remove)) {
    if (given(o.text) || given(o.replaces)) throw new RangeError("Give `remove` alone.")
    return { remove: noteIdArg("remove", o.remove) }
  }
  if (typeof o.text !== "string" || !given(o.text)) throw new RangeError("Give `text`, or `remove` alone.")
  const text = o.text.trim()
  return given(o.replaces) ? { text, replaces: noteIdArg("replaces", o.replaces) } : { text }
}

function noteIdArg(name: "replaces" | "remove", v: unknown): number {
  const id = typeof v === "string" && /^\d+$/.test(v.trim()) ? Number(v) : v
  if (typeof id !== "number" || !Number.isSafeInteger(id)) {
    throw new RangeError(`\`${name}\` must be the id of a note you pinned, a number.`)
  }
  return id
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

/** 从后往前找模型自己钉的、还没失效（不在 `superseded` 里）的一条 */
function lastLiveOwnNote(
  events: readonly Event[],
  superseded: ReadonlySet<string>,
  match: (note: PinNote) => boolean,
): PinNote | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i] as Event
    if (isPinNoteEvent(e) && pinIdOf(e) !== undefined && !superseded.has(e.id) && match(e)) return e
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
    pinId?: number
    parentId?: string
    provenanceRef?: string
    trust?: SnapshotTrust
    meta?: Record<string, unknown>
  },
): EventDraft<"core.system_note", PinNote["payload"]> {
  const payload: PinNote["payload"] = { kind: "pin", text, meta: { ...extra.meta, pin: meta } }
  if (extra.pinId !== undefined) payload.pinId = extra.pinId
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

/** 给模型的回执。与规则一样逐字对照过（`alreadyPinned` 与 `gone` 两句是后加的），改字要重跑 `spikes/pins-guidance/` */
const RECEIPT = {
  pinned: (id: number) => `Pinned, id ${id}.`,
  replaced: (id: number, old: number) => `Replaced. The new note has id ${id}; id ${old} is no longer valid.`,
  removed: (id: number) => `Removed. Id ${id} is no longer valid.`,
  alreadyPinned: (id: number) => `Already pinned, id ${id}. Nothing changed.`,
  tooLong: (length: number, limit: number) =>
    `Not pinned: the text is ${length} characters and the limit is ${limit}. An agreement usually fits in a sentence or two; long content does not suit a pin.`,
  unknown: (id: number) => `Nothing changed: none of the notes you pinned has id ${id}.`,
  /** 换掉或撤掉过的：笔记可能还在眼前，说"没有这个编号"与它看到的不符 */
  gone: (id: number) => `Nothing changed: id ${id} is no longer valid.`,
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
    description: PIN_TOOL_DESCRIPTION,
    inputSchema: pinInputSchema(maxTextLength) as unknown as Record<string, unknown>,
    validate: parsePinArgs,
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
        args = parsePinArgs(call.payload.args)
      } catch (err) {
        return replaceResult(result, err instanceof Error ? err.message : String(err), true)
      }

      // 同批前面的调用刚写的只在 batch.events 里（BUG-261212-6）：只看轮初快照的话，同批两次换同一条都会成功、两条新的一起幸存，
      // 两条新笔记还会拿到同一个编号。取代关系与幸存规则同一个 core 函数，同批的撤掉（记在回执上）也算在内
      const fresh = batchEventsOf(ctx)
      const timeline = mergeEvents(timelineSoFar(ctx), fresh)
      const superseded = supersededIds(timeline)

      // 编号在完整时间线里找：要认得全部用过的号，才分得清"没有这个编号"与"已经失效"
      const target = "remove" in args ? args.remove : args.replaces
      let old: PinNote | undefined
      if (target !== undefined) {
        old = lastLiveOwnNote(timeline, superseded, (n) => pinIdOf(n) === target)
        if (!old) {
          const used = timeline.some((e) => pinIdOf(e) === target)
          return replaceResult(result, used ? RECEIPT.gone(target) : RECEIPT.unknown(target), true)
        }
      }
      if ("remove" in args) {
        const receipt = replaceResult(result, RECEIPT.removed(args.remove), false)
        return old ? { ...receipt, payload: { ...receipt.payload, supersedes: [old.id] } } : receipt
      }

      const { text } = args
      // 报的是声明上限：模型该往它以内凑，容差只是不为数错的几个字白费一轮
      if (text.length > Math.ceil(maxTextLength * (1 + tolerance))) {
        return replaceResult(result, RECEIPT.tooLong(text.length, maxTextLength), true)
      }
      // 同文判重看视图（问的是"现在看不看得到"）：已失效的旧笔记下次整理前仍在眼前，但不再幸存，不能拿它回"已经钉着"
      const same = old
        ? old.payload.text === text
          ? old
          : undefined
        : lastLiveOwnNote(mergeEvents(ctx.events, fresh), superseded, (n) => n.payload.text === text)
      const sameId = same && pinIdOf(same)
      if (sameId !== undefined) return replaceResult(result, RECEIPT.alreadyPinned(sameId), false)

      const id = timeline.reduce((max, e) => Math.max(max, pinIdOf(e) ?? 0), 0) + 1
      ctx.emit(
        pinDraft(text, { source: "model" }, "model", {
          pinId: id,
          parentId: call.id,
          provenanceRef: call.payload.toolCallId,
          ...(old ? { supersedes: old.id } : {}),
        }),
      )
      return replaceResult(
        result,
        target === undefined ? RECEIPT.pinned(id) : RECEIPT.replaced(id, target),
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
