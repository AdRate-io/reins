/**
 * 对话抽取（2026-12-07，Staffcraft 建议 1 / OPT-261204-1）：把一个会话的原始记录转成"对话行"，给人看、也给模型翻。
 *
 * 为什么在 core：哪些事件出、调用与结果怎么配对（两者常常不相邻）、审批结论取哪一条、读时升级——都依赖事件格式。
 * 宿主各写一份，reins 每改一次事件格式就各漂一次。这里是口径的唯一一处（真源索引）：brain `sessions` 的
 * `session_read` / `session_recall`、宿主管理台、"你不在时办过哪些事"都调它；进模型上下文的渲染另有 brain `renderTranscript`。
 *
 * 输入是存储读出的原始行（`EventLog.read` 的产物，按 seq 升序），不是 `readTimeline` 的结果——后者第一条读不出就整体抛错，
 * 而一个会话不该因为一条坏事件整个打不开（与 `runStatusOf` 收原始 `lastMarker` 同一口径）。四步：
 * 1. **壳检查与白名单**（不过注册表）：连 type / seq 都认不出的计 `skipped`；只有白名单类型进第 2 步，其余（思考、ext.*、
 *    其它说明、整理摘要、运维事件、新版 core 才有的类型）静默跳过——它们不是"对话"，不算读不出。
 * 2. **读时升级与形状守卫**：白名单内逐条过注册表，再按类型核最小字段；任一步失败落一行 `unreadable`（fail-open 例外：
 *    记录里标出来、不拒读，取回原件那条路仍拒绝）。不复用写入侧的 `isContentPart`：它对图片 mime 走白名单，
 *    白名单之前写进日志的旧图片会被判不合规。
 * 3. **分轮与配对**：同一轮（一段连续的模型输出事件，含被跳过的思考，与 `replayTurns` 同口径）的调用合成一行；
 *    按 toolCallId 维护"未闭合调用"栈，审批请求、结论、结果都挂栈顶，结果挂上即出栈（TanStack 会话的重复 id 由此配对）。
 * 4. **其余行**：用户消息、回复、交接（转出 / 转入）、run 结局（出错、停止、暂停；done 与 handoff 结局不出行）。
 *
 * 已知判不出（如实声明）：TanStack 路径有的拒绝只写 block 文案、不写审批结论，这类判 `error`，note 里是那句文案；
 * TanStack 写的 run_paused 不带 stopped，停止显示为 paused(host)。
 */
import type { Actor, Event } from "../events/base.js"
import { createCoreRegistry, type EventSchemaRegistry } from "../events/registry.js"
import { HANDOFF_PROVENANCE_SOURCE } from "../loop/handoff.js"
import { checkRunEnded, checkRunPaused } from "../loop/run-marker.js"
import type { StopBy } from "../loop/stop.js"
import type { PauseReason } from "../loop/types.js"
import { isEventShell } from "./event-shell.js"
import { isModelOutput } from "./replay.js"

export interface Transcript {
  rows: TranscriptRow[]
  /** 连 type / seq 都读不出的原始行数：不是对象、type 不是字符串、seq 不是 ≥ 1 的整数 */
  skipped: number
}

/** 以后可能新增 kind：宿主的穷尽 switch 要留 default */
export type TranscriptRow =
  | {
      kind: "message"
      seq: number
      at: number
      /** 写入方记下的身份，原样：字符串 / HTTP 进来的 input 都是 user，分支任务（与老日志里已移除的 asTool 子代理任务）是 model */
      actor: Actor
      /** `provenance.source`（字符串才带） */
      source?: string
      /** 文本片段以 "\n" 拼接 */
      text: string
      /** 非文本片段（图片、视频、音频、工具定义引用、未知类型）的个数 */
      media: number
    }
  | { kind: "reply"; seq: number; at: number; text: string }
  | { kind: "tools"; seq: number; at: number; calls: TranscriptCall[] }
  | { kind: "handoff_out"; seq: number; at: number; toSessionId: string; summary: string }
  | { kind: "handoff_in"; seq: number; at: number; summary: string }
  | { kind: "run_end"; seq: number; at: number; end: TranscriptRunEnd }
  | { kind: "unreadable"; seq: number; type: string }

export type TranscriptRunEnd =
  | { outcome: "error"; category: string }
  /**
   * 停止：四种来源（用户、派出它的会话、随派出它的会话连带停、宿主收尾遗留调用，见 core `StopBy`）都写 run_paused.stopped。
   * `stoppedBy` 读自 `checkRunPaused`，本库产出的总会带（老事件缺字段时按 note 推、推不出按 user）；
   * 类型保持可选，第三方自己构造的 transcript 可以不给
   */
  | { outcome: "stopped"; stoppedBy?: StopBy }
  | { outcome: "paused"; reason: PauseReason; code?: string; note?: string }

export interface TranscriptCall {
  toolCallId: string
  name: string
  /** tool_call 的 seq（孤儿结果取结果的 seq） */
  seq: number
  /** 完整入参，不截断（管理台要全的）；孤儿结果为 undefined */
  args: unknown
  /** tool_result 的 seq */
  resultSeq?: number
  status: "ok" | "error" | "denied" | "awaiting_approval" | "pending"
  /** status 为 error 时：结果文本片段拼接后的第一行，trim 后截 200 字符（超出以 "…" 结尾） */
  note?: string
  /** 该调用最后一条审批结论 */
  decision?: { approved: boolean; by: string; reason?: string }
}

/** 错误首行的长度上限（含结尾的 "…"） */
export const TRANSCRIPT_NOTE_MAX = 200

const WHITELIST: ReadonlySet<string> = new Set([
  "core.user_message",
  "core.model_text",
  "core.tool_call",
  "core.tool_result",
  "core.approval_request",
  "core.approval_decision",
  "core.handoff",
  "core.run_paused",
  "core.run_ended",
])

/**
 * 会话关键词搜索覆盖的事件类型（真源索引，2026-12-12 AdRate 建议 22）：用户消息、回复、交接摘要（旧会话上的 `core.handoff`）。
 * 都在上面的白名单里，`searchHitOf` 只认它们在 `transcriptOf` 里出的 message / reply / handoff_out 行；
 * store-pg / store-sqlite 的预筛 SQL 把它们写成字面量，跨包用例锁同。新会话开场那份交接摘要（system_note）刻意不搜
 */
export const SEARCH_EVENT_TYPES = ["core.user_message", "core.model_text", "core.handoff"] as const

/** 一个调用在扫描过程中的累积状态 */
interface CallSlot {
  toolCallId: string
  name: string
  seq: number
  args: unknown
  requested: boolean
  decision?: { approved: boolean; by: string; reason?: string }
  result?: { seq: number; isError: boolean; firstLine: string }
}

interface ToolsEntry {
  row: Extract<TranscriptRow, { kind: "tools" }>
  slots: CallSlot[]
}

const asRecord = (x: unknown): Record<string, unknown> =>
  (typeof x === "object" && x !== null ? x : {}) as Record<string, unknown>

/**
 * 交接开场摘要：kind host 的说明、provenance 来源是交接。交接带过去的钉住内容（kind pin、来源也是 handoff）不算。
 * 判据读原始行（白名单在过注册表之前）
 */
function isHandoffOpening(raw: Event): boolean {
  if (raw.type !== "core.system_note") return false
  return (
    asRecord(raw.payload).kind === "host" && asRecord(raw.provenance).source === HANDOFF_PROVENANCE_SOURCE
  )
}

/** 内容片段的最小守卫与展平：数组、每个元素是带字符串 type 的对象。文本取 text、段间换行（与 `textOfParts` 同口径，这里读的是未过注册表的原始行，另写守卫），其余只计数 */
function flattenContent(x: unknown): { text: string; media: number } | undefined {
  if (!Array.isArray(x)) return undefined
  const texts: string[] = []
  let media = 0
  for (const part of x) {
    if (typeof part !== "object" || part === null) return undefined
    const p = part as Record<string, unknown>
    if (typeof p.type !== "string") return undefined
    if (p.type === "text") {
      if (typeof p.text === "string") texts.push(p.text)
    } else media++
  }
  return { text: texts.join("\n"), media }
}

/** 错误结果的第一行：整体 trim 后取首行再 trim，超长截断以 "…" 结尾 */
function firstLineOf(text: string): string {
  const line = (text.trim().split(/\r?\n/)[0] ?? "").trim()
  return line.length > TRANSCRIPT_NOTE_MAX ? `${line.slice(0, TRANSCRIPT_NOTE_MAX - 1)}…` : line
}

function statusOf(slot: CallSlot): TranscriptCall["status"] {
  // 最后一条结论是拒绝就是 denied，即使有结果（规则拒绝会同时落 isError 结果；ttl 过期是先 true 后 false 两条）
  if (slot.decision?.approved === false) return "denied"
  if (slot.result) return slot.result.isError ? "error" : "ok"
  if (slot.requested && slot.decision === undefined) return "awaiting_approval"
  return "pending"
}

function callOf(slot: CallSlot): TranscriptCall {
  const status = statusOf(slot)
  return {
    toolCallId: slot.toolCallId,
    name: slot.name,
    seq: slot.seq,
    args: slot.args,
    ...(slot.result ? { resultSeq: slot.result.seq } : {}),
    status,
    ...(status === "error" && slot.result && slot.result.firstLine !== ""
      ? { note: slot.result.firstLine }
      : {}),
    ...(slot.decision ? { decision: slot.decision } : {}),
  }
}

/**
 * 原始行（按 seq 升序）→ 对话行。纯函数、永不抛错：读不出的标 `unreadable`，认不出壳的计 `skipped`。
 * `registry` 缺省 `createCoreRegistry()`；宿主有 ext.* 也不必传——ext.* 不出行。
 */
export function transcriptOf(
  raw: readonly unknown[],
  opts: { registry?: EventSchemaRegistry } = {},
): Transcript {
  const registry = opts.registry ?? createCoreRegistry()
  const rows: TranscriptRow[] = []
  let skipped = 0

  // 分轮：每段连续的模型输出算一轮，轮号递增
  let turn = 0
  let prevWasOutput = false
  /** 每个 tools 行与它收的调用（结束时统一算状态） */
  const toolsRows: ToolsEntry[] = []
  /** 当前这一轮的 tools 行（轮号对不上就是新一轮，开新行） */
  let turnTools: { turn: number; entry: ToolsEntry } | undefined
  const newToolsRow = (seq: number, at: number, slots: CallSlot[]): ToolsEntry => {
    const entry: ToolsEntry = { row: { kind: "tools", seq, at, calls: [] }, slots }
    toolsRows.push(entry)
    rows.push(entry.row)
    return entry
  }
  /** toolCallId → 未闭合调用栈 */
  const open = new Map<string, CallSlot[]>()
  const top = (id: string): CallSlot | undefined => open.get(id)?.at(-1)

  for (const line of raw) {
    // 第 1 步：壳检查与白名单
    if (!isEventShell(line)) {
      skipped++
      continue
    }
    const isOutput = isModelOutput(line)
    if (isOutput && !prevWasOutput) turn++
    prevWasOutput = isOutput
    if (!WHITELIST.has(line.type) && !isHandoffOpening(line)) continue

    // 第 2 步：读时升级与形状守卫
    const unreadable = () => rows.push({ kind: "unreadable", seq: line.seq, type: line.type })
    let e: Event
    try {
      e = registry.read(line)
    } catch {
      unreadable()
      continue
    }
    const p = asRecord(e.payload)
    const { seq, at } = e

    // 第 3、4 步
    switch (e.type) {
      case "core.user_message": {
        const c = flattenContent(p.content)
        if (!c) {
          unreadable()
          break
        }
        rows.push({
          kind: "message",
          seq,
          at,
          actor: e.actor,
          ...(typeof e.provenance?.source === "string" ? { source: e.provenance.source } : {}),
          text: c.text,
          media: c.media,
        })
        break
      }
      case "core.model_text":
        if (typeof p.text !== "string") unreadable()
        else rows.push({ kind: "reply", seq, at, text: p.text })
        break
      case "core.tool_call": {
        if (typeof p.toolCallId !== "string" || p.toolCallId === "" || typeof p.name !== "string") {
          unreadable()
          break
        }
        const slot: CallSlot = { toolCallId: p.toolCallId, name: p.name, seq, args: p.args, requested: false }
        const stack = open.get(slot.toolCallId)
        if (stack) stack.push(slot)
        else open.set(slot.toolCallId, [slot])
        if (turnTools === undefined || turnTools.turn !== turn)
          turnTools = { turn, entry: newToolsRow(seq, at, [slot]) }
        else turnTools.entry.slots.push(slot)
        break
      }
      case "core.tool_result": {
        const c = flattenContent(p.content)
        if (!c || typeof p.toolCallId !== "string" || typeof p.isError !== "boolean") {
          // 读不出的结果不挂：调用保持 pending，另有这一行 unreadable
          unreadable()
          break
        }
        const result = { seq, isError: p.isError, firstLine: p.isError ? firstLineOf(c.text) : "" }
        const slot = top(p.toolCallId)
        if (slot) {
          slot.result = result
          open.get(p.toolCallId)?.pop()
          break
        }
        // 孤儿结果（如 TanStack 导入的会话）：自成一行，锚在结果 seq
        const orphan: CallSlot = {
          toolCallId: p.toolCallId,
          name: typeof p.name === "string" ? p.name : "",
          seq,
          args: undefined,
          requested: false,
          result,
        }
        newToolsRow(seq, at, [orphan])
        break
      }
      case "core.approval_request":
        if (typeof p.toolCallId !== "string") unreadable()
        else {
          const slot = top(p.toolCallId)
          if (slot) slot.requested = true
        }
        break
      case "core.approval_decision":
        if (typeof p.toolCallId !== "string" || typeof p.approved !== "boolean" || typeof p.by !== "string")
          unreadable()
        else {
          const slot = top(p.toolCallId)
          if (slot)
            slot.decision = {
              approved: p.approved,
              by: p.by,
              ...(typeof p.reason === "string" ? { reason: p.reason } : {}),
            }
        }
        break
      case "core.handoff":
        if (typeof p.toSessionId !== "string" || typeof p.summary !== "string") unreadable()
        else rows.push({ kind: "handoff_out", seq, at, toSessionId: p.toSessionId, summary: p.summary })
        break
      case "core.system_note":
        // 白名单只放进交接开场摘要
        if (typeof p.text !== "string") unreadable()
        else rows.push({ kind: "handoff_in", seq, at, summary: p.text })
        break
      case "core.run_paused": {
        const paused = checkRunPaused(e.payload)
        if (!paused) {
          unreadable()
          break
        }
        const end: TranscriptRunEnd = paused.stopped
          ? { outcome: "stopped", ...(paused.stoppedBy !== undefined ? { stoppedBy: paused.stoppedBy } : {}) }
          : {
              outcome: "paused",
              reason: paused.reason,
              ...(paused.code !== undefined ? { code: paused.code } : {}),
              ...(paused.note !== undefined ? { note: paused.note } : {}),
            }
        rows.push({ kind: "run_end", seq, at, end })
        break
      }
      case "core.run_ended": {
        const ended = checkRunEnded(e.payload)
        if (!ended) unreadable()
        else if (ended.status === "error")
          rows.push({ kind: "run_end", seq, at, end: { outcome: "error", category: ended.category } })
        break
      }
    }
  }

  for (const { row, slots } of toolsRows) row.calls = slots.map(callOf)
  // 输入按 seq 升序时本就有序；稳定排序兜住宿主传来的乱序输入
  rows.sort((a, b) => a.seq - b.seq)
  return { rows, skipped }
}
