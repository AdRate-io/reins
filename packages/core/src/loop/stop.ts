/**
 * 停止语义与中断不重放（2026-11-05，AdRate 建议 1 / 2）。
 *
 * "补齐 pending"这条路原先不分 pending 是怎么来的：用户点了停止、执行途中进程死亡，下一个 run 一开头都会把调用再跑一遍。
 * 对改用户广告的写工具，重复执行就是重复花钱。这里放三件纯东西，runLoop 与 TanStack 适配器共用：
 *
 * - `RunStop` / `isStopReason`：停止是中止的一种原因。宿主 `controller.abort(new RunStop())`，循环在暂停时把 pending 收尾成
 *   "没执行"等结果，下一个 run 直接问模型；其它中止原因（丢租约、断线）落在工具批中途时照旧留 pending、恢复时补跑（落在模型响应中途时那次响应里的调用收尾成"响应被中断"）。
 * - `isReplayable`：调用开始动手后中断了，能不能再跑一遍。缺省口径与 approval 的 byRisk 一致：只有 `risk: "low"` 的算可重放。
 * - `startedToolCallIds` / `toolStartedAt`：时间线里已经开始动手的调用（`core.tool_started`）及其开始时间。
 * - `outcomeUnknownText` / `withStartedAt`："结果未知"缀上调用开始时间（2026-11-09，AdRate 建议 10）。
 *
 * 模型可见的文案在 2026-11-05 用 DeepSeek 与 Claude 实测过（spikes/stop-and-interrupt；"中断"口径两句同日 DeepSeek 补测），改字前先复跑。
 */
import type { Event } from "../events/base.js"
import type { CoreEvent } from "../events/core.js"
import type { Tool } from "./types.js"

/** 用户停止时 paused(host) 的 interruption note */
export const STOPPED_NOTE = "stopped by the user"

/** 用户停止：调用还没开始 */
export const STOPPED_NOT_EXECUTED_TEXT =
  "Not executed: the run was stopped by the user before this call started."

/** 用户停止：可重放的调用做了一半（执行中被停止掐断，或老日志里有 started 的可重放调用） */
export const STOPPED_IN_PROGRESS_TEXT =
  "Interrupted: the run was stopped by the user while this call was in progress; it may have partly taken effect."

/**
 * 模型响应在落下 tool_call 之后才失败（断流、stopReason error）：run 以 error 收尾前把这次响应里的调用收尾成这句（全库审查 2026-11-25 #13）。
 * 入参可能是截断的，也不知道模型原本还要说什么；留作 pending 的话，下一个 run 会在用户的新话之后、模型读到它之前先执行
 */
export const MODEL_FAILED_NOT_EXECUTED_TEXT =
  "Not executed: the model response failed before it was complete, so this call was dropped."

/**
 * 模型响应被宿主中止（断线、丢租约，`stopReason: "aborted"` 或连接阶段被掐）而这次响应里已落了 tool_call：
 * 暂停前把这些调用收尾成这句（全库审查 2026-11-25 返修，与 #13 同一形状）。降级层被中止时可能按已累积的半截入参吐出调用，
 * 留作 pending 的话下一个 run 会在用户的新话之后先补跑它。用户停止不用这句，走 `stopTextsOf` 的"没执行"
 */
export const MODEL_INTERRUPTED_NOT_EXECUTED_TEXT =
  "Not executed: the model response was interrupted before it was complete, so this call was dropped."

/**
 * 模型响应以 `stopReason: "length"`（输出触顶）收尾、且响应的**最后一块**是 tool_call 时，它不执行，落这句（OPT-261125-2）。
 * 各降级线在触顶时都会把半截调用吐出来：fetch 三条线的入参是解析失败的原文字符串（还没流出入参时是 `{}`），
 * pi 版经 partial-json 补全成**看似合法的半个对象**（截断的字符串值、缺后面的键）——校验与审批都可能放过，只能在管线之前拦。
 * 这条结果与调用同一次 append 落盘（BUG-261212-3）。后面还有输出的调用（含 `[call, text] + length` 里的 call）已经说完，照常走管线，参数是字符串的除外（`MALFORMED_ARGUMENTS_NOT_EXECUTED_TEXT`）
 */
export const OUTPUT_LIMIT_NOT_EXECUTED_TEXT =
  "Not executed: the model output hit its length limit while writing this call, so its arguments may be incomplete. If you still need it, call it again and keep the output shorter."

/**
 * 调用的参数没解成 JSON 对象（`tool_call.args` 是字符串，即线上原文，见 lowering/tool-arguments.ts 的不变式）时不执行，落这句
 * （2026-12-24，Onkeep 建议 6）。模型写坏了 JSON、或供应商截断了却报正常结束都会这样。先于任何 Socket / 审批 / 校验：
 * 不拿半截命令问人，也不让没写 `validate` 的工具拿着半截字符串执行
 */
export const MALFORMED_ARGUMENTS_NOT_EXECUTED_TEXT =
  "Not executed: the arguments of this call are not a valid JSON object, so they may be cut off or malformed. If you still need it, call it again with complete arguments."

/**
 * Socket 的 `afterModel` 抛错（run 以 error 收尾）时，这次响应里的调用收尾成这句（OPT-261125-1）：
 * 宿主处理这次响应时出了错，留作 pending 的话下一个 run 会在用户的新话之后、模型读到它之前先补跑。不带宿主异常原文
 */
export const HOOK_FAILED_NOT_EXECUTED_TEXT =
  "Not executed: the host failed while handling the model response, so this call was dropped."

/**
 * Socket 的 `beforeTool` 抛错：按 block 落这句（OPT-261125-1，"策略求值异常视为 deny"）。原因记在模型不可见的 core.error，
 * 不把宿主异常原文给模型（可能带内部信息，模型也做不了什么）
 */
export const BEFORE_TOOL_FAILED_TEXT =
  "Tool call blocked: the host's policy check failed for this call, so it was not executed."

/**
 * 工具的 `needsApproval` 函数抛错：按拒绝收口落这句（与 BEFORE_TOOL_FAILED_TEXT 同一取向）。宿主异常原文只进模型不可见的
 * core.error——它可能带内部信息（连接串、表名），模型也做不了什么。runLoop 与 TanStack 适配器共用这一句
 */
export const APPROVAL_CHECK_FAILED_TEXT =
  "Approval check failed: the host's approval check errored for this call, so it was not executed."

/**
 * Socket 的 `afterTool` 抛错：工具已经执行过，结果却没能处理完（OPT-261125-1）。fail-closed——不落未经处理的原结果
 * （afterTool 可能是脱敏），换成这句 isError；告诉模型动过手了，免得它当没做再做一遍
 */
export const AFTER_TOOL_FAILED_TEXT =
  "The tool ran, but the host failed while processing its result, so the result is unavailable. Check the current state before retrying."

/** 宿主收尾遗留调用（`RunStop("host")`）：调用还没开始。不说"用户停止"——多半是进程中途死亡留下的 */
export const INTERRUPTED_NOT_EXECUTED_TEXT =
  "Not executed: an earlier run was interrupted before this call started."

/** 宿主收尾遗留调用：可重放的调用做了一半 */
export const INTERRUPTED_IN_PROGRESS_TEXT =
  "Interrupted: an earlier run was interrupted while this call was in progress; it may have partly taken effect."

/** 不可重放的调用开始动手后中断，没留下结果：上游可能已经生效 */
export const OUTCOME_UNKNOWN_TEXT =
  "Execution was interrupted before a result was recorded; the outcome is unknown. Check the current state before retrying."

/**
 * 停止来源（2026-12-15，子代理按类委派与分支停止 §3.1）。落盘在 `run_paused.stoppedBy`，读侧只经 `checkRunPaused`：
 *
 * - `user`：用户停的；
 * - `host`：宿主收拾遗留调用（中断的 run 留下的 pending，经 `handler.stop({ by: "host" })` 等）。不是"宿主主动停一个在跑的 run"，
 *   那种情况今天没有对应来源，需要时另议；
 * - `parent`：派出它的会话（主人格）停的；
 * - `cascade`：派出它的会话被用户停了、它随之停下。
 */
export type StopBy = "user" | "host" | "parent" | "cascade"

/** 停止来源的闭集，校验与归一只认它 */
export const STOP_BY: readonly StopBy[] = ["user", "host", "parent", "cascade"]

const isStopBy = (x: unknown): x is StopBy =>
  typeof x === "string" && (STOP_BY as readonly string[]).includes(x)

const RUN_STOP_MESSAGES: Record<StopBy, string> = {
  user: "the run was stopped by the user",
  host: "the host closed calls left by an interrupted run",
  parent: "the run was stopped by the session that started it",
  cascade: "the run was stopped together with the session that started it",
}

/**
 * 停止。作为 `AbortController.abort(reason)` 的 reason 传入：`controller.abort(new RunStop())`。
 * 判据只看 `name`（`isStopReason`），宿主装了两份 core 时 `instanceof` 会失效。
 *
 * `by` 决定模型读到的收尾文案（`stopTextsOf`）与落盘的停止来源（`stopByOf`），见 `StopBy`；缺省 `"user"`
 */
export class RunStop extends Error {
  readonly by: StopBy
  constructor(by: StopBy = "user") {
    if (!isStopBy(by))
      throw new RangeError(`RunStop.by must be one of ${STOP_BY.join(", ")}, got ${String(by)}`)
    super(RUN_STOP_MESSAGES[by])
    this.name = "RunStop"
    this.by = by
  }
}

/**
 * 中止原因 → 停止来源（`stopTextsOf` 与 runLoop `pause()` 共用的归一）：`by` 是合法值原样，其余（没有 `by`、别的 core 副本的怪值）按 user
 */
export function stopByOf(reason: unknown): StopBy {
  const by = (reason as { by?: unknown } | null | undefined)?.by
  return isStopBy(by) ? by : "user"
}

/** 主会话（派出它的会话）停分支：调用还没开始。只在分支自己的时间线里、分支被唤醒后可见（未经真模型验） */
export const PARENT_STOPPED_NOT_EXECUTED_TEXT =
  "Not executed: the session that started this task stopped it before this call started."

/** 主会话停分支：可重放的调用做了一半 */
export const PARENT_STOPPED_IN_PROGRESS_TEXT =
  "Interrupted: the session that started this task stopped it while this call was in progress; it may have partly taken effect."

/** 宿主收拾遗留调用时 paused 的 interruption note（老事件没有 `stoppedBy` 时按它推 host，见 `checkRunPaused`，经 `stopTextsOf` 取） */
const HOST_STOPPED_NOTE = "closed calls left by an interrupted run"

/** 停止收尾的三处模型 / 宿主可见文字：pending 没开始、可重放的做了一半、paused 的 interruption note */
export interface StopTexts {
  notExecuted: string
  inProgress: string
  note: string
}

/**
 * 按停止原因取收尾文字（真源索引）。来源归一走 `stopByOf`（未知 / 缺失按用户停止）：user、cascade 用用户停止口径
 * （cascade 只换 note）；host 换成"中断"口径；parent 换成"派出它的会话停的"。
 * 宿主那句 `note`（`HOST_STOPPED_NOTE`）仍是老事件的判定键：没有 `stoppedBy` 的 run_paused 按它推 host，改字前先想清老数据。
 * "结果未知"（`OUTCOME_UNKNOWN_TEXT`）各口径通用，不在这里
 */
export function stopTextsOf(reason: unknown): StopTexts {
  switch (stopByOf(reason)) {
    case "host":
      return {
        notExecuted: INTERRUPTED_NOT_EXECUTED_TEXT,
        inProgress: INTERRUPTED_IN_PROGRESS_TEXT,
        note: HOST_STOPPED_NOTE,
      }
    case "parent":
      return {
        notExecuted: PARENT_STOPPED_NOT_EXECUTED_TEXT,
        inProgress: PARENT_STOPPED_IN_PROGRESS_TEXT,
        note: "stopped by the parent session",
      }
    case "cascade":
      return {
        notExecuted: STOPPED_NOT_EXECUTED_TEXT,
        inProgress: STOPPED_IN_PROGRESS_TEXT,
        note: "stopped together with the parent session",
      }
    default:
      return {
        notExecuted: STOPPED_NOT_EXECUTED_TEXT,
        inProgress: STOPPED_IN_PROGRESS_TEXT,
        note: STOPPED_NOTE,
      }
  }
}

/** 这个中止原因是不是用户停止（`signal.reason`）。按 name 判，跨 core 副本成立 */
export function isStopReason(reason: unknown): boolean {
  return typeof reason === "object" && reason !== null && (reason as { name?: unknown }).name === "RunStop"
}

/** signal 已中止且原因是用户停止 */
export function isStopped(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true && isStopReason(signal.reason)
}

/**
 * 开始动手后中断的调用能不能再跑一遍（真源索引）：显式 `replayable` 优先，否则只有 `risk: "low"` 的可重放。
 * 没声明 risk 的算写工具、不重放——与 approval 缺省 byRisk 把它当要问人同一口径
 */
export function isReplayable(tool: Tool): boolean {
  return tool.replayable ?? tool.risk === "low"
}

/** 时间线里已经开始动手（有 `core.tool_started`）的 toolCallId */
export function startedToolCallIds(timeline: Iterable<Event>): Set<string> {
  return new Set(toolStartedAt(timeline).keys())
}

/**
 * 时间线里已经开始动手的调用 → 其 `core.tool_started` 的 `at`（循环时钟，毫秒）；同一调用若有多条 started，取第一条。
 * 注意：只有不可重放的调用 started 写在 execute 之前、`at` 才是开始时间；老日志里还有已移除的 asTool 子代理暂停后补写的，
 * `at` 是暂停时刻。拿它当开始时间对外说只能经 `outcomeUnknownText`
 */
export function toolStartedAt(timeline: Iterable<Event>): Map<string, number> {
  const started = new Map<string, number>()
  for (const raw of timeline) {
    const e = raw as CoreEvent
    if (e.type === "core.tool_started" && !started.has(e.payload.toolCallId))
      started.set(e.payload.toolCallId, e.at)
  }
  return started
}

/**
 * 给收尾文案句末缀上调用开始时间（AdRate 建议 10）。纯拼接，不判断 `at` 是不是真的开始时间——那是 `outcomeUnknownText` 的事。
 *
 * 缀在句末：常量仍是实际文案的逐字前缀，宿主按 `startsWith` 判断不受影响。时间用 `toISOString()` 原样（UTC、毫秒）；
 * `at` 缺失或超出 Date 可表示范围时原样返回——没有锚点就不编一个，也不能因此让收尾抛错
 */
export function withStartedAt(text: string, at: number | undefined): string {
  if (at === undefined) return text
  const date = new Date(at)
  if (Number.isNaN(date.getTime())) return text
  return `${text} This call started at ${date.toISOString()}.`
}

/**
 * "结果未知"的完整文案（真源索引）：runLoop 三处与 TanStack 适配器两处只经这里。
 *
 * 模型"先查再定"时要在查回的业务对象里认出哪条是这次调用产生的；参数相同的旧对象只能靠创建时间区分，而模型看不到事件的 `at`。
 * 只在工具已知且不可重放时缀时间：这时 started 写在 execute 之前，`at` 才是开始时间。工具不在表里时 started 可能是老日志里
 * 已移除的 asTool 子代理暂停后补写的（`at` 是暂停时刻，比它建出的对象还晚），说错的锚点会让模型把这次建出的对象当成旧的、再做一遍，宁可不给。
 * 同理"做了一半"两句（只落给可重放的调用）不缀
 */
export function outcomeUnknownText(tool: Tool | undefined, startedAt: number | undefined): string {
  return tool !== undefined && !isReplayable(tool)
    ? withStartedAt(OUTCOME_UNKNOWN_TEXT, startedAt)
    : OUTCOME_UNKNOWN_TEXT
}
