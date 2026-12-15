/**
 * 分支回复的取法与文案、追加消息的重建（异步分支 fork 方案第二节「回复怎么回去」）。
 *
 * - `branchReplyOf`：分支最后一个 run 的结局 + 本次 run 最后的回复（与 asTool 同一取法：最后一次工具调用之后的正文）；
 * - `branchReplyDraft`：把回复做成投回主会话的草稿（actor host、untrusted、来源 `fork.reply`，ref 带 seq 作幂等键）；
 * - `branchMessagesOf`：从主会话日志重建发给某分支的全部 branch_send 消息，与当初 dispatch 的草稿逐字相同（宿主进程死后原样再交）。
 *
 * 草稿只能进程内写入（runLoop / agent.run 的 input、宿主自己的 pullInput、handler.submit / agent.submit）：
 * 经 HTTP 会被服务端重建成 actor user、principal 信任，回复丢掉 untrusted 包裹。
 */
import {
  type AwaitingCall,
  createCoreRegistry,
  type Event,
  type EventDraft,
  type EventSchemaRegistry,
  isEventShell,
  lastRunMarker,
  type PausedSubagent,
  type PauseReason,
  RUN_MARKER_TYPES,
  type RunStatus,
  runStatusOf,
  type StopBy,
} from "@reinsjs/core"
import { BUDGET_PAUSE_CODE } from "../budget/budget.js"
import {
  APPROVAL_COMMENT_MAX,
  approvalCommentText,
  BRANCH_APPROVAL_COMMENT_SOURCE,
  BRANCH_ID_MAX,
  BRANCH_MESSAGE_OPENING,
  BRANCH_MESSAGE_SOURCE,
  BRANCH_REPLY_SOURCE,
  BRANCH_SEND_TOOL_NAME,
  BRANCH_TEXT_MAX,
  branchPerRunLimitText,
  branchReplyTruncatedText,
  branchStoppedByHostBody,
  branchStoppedByHostText,
  branchStoppedByParentText,
  branchStoppedByUserBody,
  branchStoppedByUserText,
  branchStoppedWithSessionBody,
  branchStoppedWithSessionText,
  DEFAULT_BRANCH_REPLY_MAX_CHARS,
  MIN_BRANCH_REPLY_MAX_CHARS,
} from "./rules.js"
import { branchTaskOf, deliveryIdOf, SEND_TOOL_NAMES, succeededCallIds } from "./task.js"

export type BranchReply =
  | { status: "done"; seq: number; text: string }
  | { status: "handoff"; seq: number; toSessionId: string; text: string }
  | { status: "error"; seq: number; category: string; text: string }
  | {
      status: "paused"
      seq: number
      reason: PauseReason
      stopped: boolean
      /**
       * 谁停的（只在 stopped 时给）：core `run_paused.stoppedBy`，经 `runStatusOf`（老事件按 note 推 host / user）。
       * 宿主自己拼 BranchReply 时不给也按 user
       */
      stoppedBy?: StopBy
      code?: string
      awaiting?: AwaitingCall[]
      /** 冒泡上来、没在等外部答复的子代理暂停（core `run_paused.subagents`）：分出"分支自己触顶"与"分支的子代理卡住" */
      subagents?: PausedSubagent[]
      /**
       * 本分支任务以来（任务之后，不含从主会话复制来的历史）触了 budget 单次运行上限的暂停次数，含这一次
       * （`reason: "budget"`、未停止、`code === BUDGET_PAUSE_CODE`）。只在这一次本身就是这种暂停时给出；
       * 投回主会话的通知据此写明"第几次触顶"，由主会话模型自己权衡要不要再续
       */
      budgetPauses?: number
      text: string
    }
  /** 还在跑、中断、没有任何 run、读不出最后一条标记 */
  | { status: "unknown" }

/** provenance 收窄为必在：submit 要求每条草稿带 provenance source + ref（它就是草稿的身份、按它查重） */
export type BranchReplyDraft = EventDraft & { provenance: { source: string; ref: string } }

/** 同 BranchReplyDraft，provenance 收窄为必在 */
export type BranchMessageDraft = EventDraft & { provenance: { source: string; ref: string } }

const MARKER_SET: ReadonlySet<string> = new Set(RUN_MARKER_TYPES)
const isTerminal = (e: Event) => e.type === "core.run_paused" || e.type === "core.run_ended"

/**
 * 分支此刻的回复。结局按 core `runStatusOf`（租约视为不持有：宿主在 run 收尾后调）；
 * running / idle / interrupted / unknown 一律 `{ status: "unknown" }`。
 * 本次 run 的范围：最后一条终结标记 L 往前第一条 run 标记 P——P 是 tools_bound（且在分支任务之后，不是从主会话复制来的）时范围是 (P, L)，
 * 否则正文为空串（起步即中止、分支首个 run 起步即中止都不会取到别的 run 或主会话的正文）。
 */
export function branchReplyOf(
  raw: readonly unknown[],
  opts: { registry?: EventSchemaRegistry } = {},
): BranchReply {
  const registry = opts.registry ?? createCoreRegistry()
  const shells = raw.filter(isEventShell) as Event[]
  const status = runStatusOf({ held: false, lastMarker: lastRunMarker(shells), registry })
  if (
    status.state !== "done" &&
    status.state !== "handoff" &&
    status.state !== "error" &&
    status.state !== "paused"
  )
    return { status: "unknown" }
  const taskSeq = branchTaskOf(shells)?.seq
  const text = replyTextOf(shells, taskSeq, registry)
  switch (status.state) {
    case "done":
      return { status: "done", seq: status.seq, text }
    case "handoff":
      return { status: "handoff", seq: status.seq, toSessionId: status.toSessionId, text }
    case "error":
      return { status: "error", seq: status.seq, category: status.category, text }
    default:
      return {
        status: "paused",
        seq: status.seq,
        reason: status.reason,
        stopped: status.stopped,
        ...(status.stopped ? { stoppedBy: status.stoppedBy ?? "user" } : {}),
        ...(status.code !== undefined ? { code: status.code } : {}),
        ...(Array.isArray(status.awaiting) ? { awaiting: status.awaiting } : {}),
        ...(status.subagents !== undefined ? { subagents: status.subagents } : {}),
        ...(isPerRunBudgetPause(status)
          ? { budgetPauses: perRunBudgetPausesOf(shells, taskSeq, registry) }
          : {}),
        text,
      }
  }
}

/** budget 单次运行上限的暂停（续一次即新额度）：上下文超限、整理卡住、宿主自定义码都不算 */
function isPerRunBudgetPause(status: RunStatus): boolean {
  return (
    status.state === "paused" &&
    status.reason === "budget" &&
    !status.stopped &&
    status.code === BUDGET_PAUSE_CODE
  )
}

/** 分支任务之后的单次运行触顶次数；每条 run_paused 经 `runStatusOf` 读（与结局同一判据） */
function perRunBudgetPausesOf(
  shells: readonly Event[],
  taskSeq: number | undefined,
  registry: EventSchemaRegistry,
): number {
  let n = 0
  for (const e of shells) {
    if (e.type !== "core.run_paused" || (taskSeq !== undefined && e.seq <= taskSeq)) continue
    if (isPerRunBudgetPause(runStatusOf({ held: false, lastMarker: e, registry }))) n++
  }
  return n
}

/** 本次 run 的最后回复：范围内最后一条 tool_call 之后的 model_text（没有 tool_call 取全部），按 seq 以换行拼接、trim */
function replyTextOf(
  shells: readonly Event[],
  taskSeq: number | undefined,
  registry: EventSchemaRegistry,
): string {
  let end = shells.length - 1
  while (end >= 0 && !isTerminal(shells[end] as Event)) end--
  if (end < 0) return ""
  let start = end - 1
  while (start >= 0 && !MARKER_SET.has((shells[start] as Event).type)) start--
  const p = shells[start]
  if (p === undefined || p.type !== "core.tools_bound") return ""
  if (taskSeq !== undefined && p.seq <= taskSeq) return ""
  const texts: string[] = []
  for (let i = start + 1; i < end; i++) {
    const e = shells[i] as Event
    if (e.type === "core.tool_call") texts.length = 0
    else if (e.type === "core.model_text") {
      let payload: unknown
      try {
        payload = registry.read(e).payload
      } catch {
        continue
      }
      const t = (payload as { text?: unknown } | null)?.text
      if (typeof t === "string") texts.push(t)
    }
  }
  return texts.join("\n").trim()
}

/** 不在代理对中间切开：切点落在高位代理之后就少取一位 */
export function clip(text: string, max: number): string {
  if (text.length <= max) return text
  const c = text.charCodeAt(max - 1)
  return text.slice(0, c >= 0xd800 && c <= 0xdbff ? max - 1 : max)
}

/**
 * 投回主会话的草稿：core.user_message、actor host、trust untrusted（分支可能读过外部内容，与 asTool 结果同一信任级）、
 * provenance `{ source: BRANCH_REPLY_SOURCE, ref: "<branch>#<seq>" }`（建议宿主拿 ref 当投回的幂等键；submit 按它查重）。
 * 正文超过 maxChars（缺省 20000，≥ 1000 的整数）时截断并在末尾注明全文在哪个会话
 */
export function branchReplyDraft(
  branchSessionId: string,
  reply: Exclude<BranchReply, { status: "unknown" }>,
  opts: { maxChars?: number } = {},
): BranchReplyDraft {
  if ((reply as BranchReply).status === "unknown")
    throw new RangeError("branchReplyDraft needs a finished branch reply, got status unknown")
  const maxChars = opts.maxChars ?? DEFAULT_BRANCH_REPLY_MAX_CHARS
  if (!Number.isInteger(maxChars) || maxChars < MIN_BRANCH_REPLY_MAX_CHARS)
    throw new RangeError(
      `branchReplyDraft maxChars must be an integer >= ${MIN_BRANCH_REPLY_MAX_CHARS}, got ${String(maxChars)}`,
    )
  const id = branchSessionId
  const truncated = reply.text.length > maxChars
  const text = clip(reply.text, maxChars)
  const lastWords = text !== "" ? `\nIts last words:\n${text}` : ""
  let body: string
  switch (reply.status) {
    case "done":
      body =
        text !== ""
          ? `[Reply from branch "${id}"]\n${text}`
          : `[Branch "${id}" finished without a final reply.]`
      break
    case "handoff":
      body = `[Branch "${id}" handed off to session "${reply.toSessionId}".]${lastWords}`
      break
    case "error":
      body = `[Branch "${id}" stopped with an error (${reply.category}).]${lastWords}`
      break
    default:
      body = reply.stopped
        ? `${stoppedNoticeOf(id, reply.stoppedBy)}${lastWords}`
        : `${pausedNoticeOf(id, reply)}${lastWords}`
  }
  if (truncated) body += `\n${branchReplyTruncatedText(id, maxChars)}`
  return {
    type: "core.user_message",
    actor: "host",
    trust: "untrusted",
    provenance: { source: BRANCH_REPLY_SOURCE, ref: `${id}#${reply.seq}` },
    payload: { content: [{ type: "text", text: body }] },
  }
}

/**
 * 未停止的暂停通知：只有 budget 单次运行触顶（续一次即新额度）讲明可续与第几次；其余原因码（上下文超限、整理卡住、
 * 宿主自定义码、host 暂停）保持只报原因——未经真模型验证，且续跑不一定解得开
 */
function pausedNoticeOf(id: string, reply: Extract<BranchReply, { status: "paused" }>): string {
  if (reply.reason === "budget" && reply.code === BUDGET_PAUSE_CODE)
    return branchPerRunLimitText(id, reply.budgetPauses ?? 1)
  return `[Branch "${id}" is paused (${reply.reason}).]`
}

/**
 * 停止通知的无框正文（user / cascade / host 三种来源）：branch_stop 发现分支之前就被别人停了时，接在结果开头。
 * parent 不走这里（branch_stop 自己停的另有结果文案）；缺失按 user
 */
export function stoppedNoticeBodyOf(id: string, by: Exclude<StopBy, "parent"> | undefined): string {
  switch (by) {
    case "host":
      return branchStoppedByHostBody(id)
    case "cascade":
      return branchStoppedWithSessionBody(id)
    default:
      return branchStoppedByUserBody(id)
  }
}

/**
 * 停止通知（投回主会话那条的开头），按停止来源四句。**刻意不对称**：用户停的那句不提可唤醒（2026-12-14 先问用户），
 * 连带停与主会话自停的提。parent 只出现在 branch_stop 等不到停稳时的 afterLate 补投里；缺失按 user
 */
export function stoppedNoticeOf(id: string, by: StopBy | undefined): string {
  switch (by) {
    case "host":
      return branchStoppedByHostText(id)
    case "parent":
      return branchStoppedByParentText(id)
    case "cascade":
      return branchStoppedWithSessionText(id)
    default:
      return branchStoppedByUserText(id)
  }
}

/** 一个字符串入参：类型、trim 后非空、trim 之前不超上限；返回 trim 后的值 */
export function textArg(o: Record<string, unknown>, key: string, max: number): string {
  const v = o[key]
  if (typeof v !== "string") throw new RangeError(`\`${key}\` must be a string`)
  if (v.length > max) throw new RangeError(`\`${key}\` must be at most ${max} characters`)
  const t = v.trim()
  if (t === "") throw new RangeError(`\`${key}\` must not be empty`)
  return t
}

export function objectArgs(args: unknown, tool: string): Record<string, unknown> {
  if (typeof args !== "object" || args === null || Array.isArray(args))
    throw new RangeError(`${tool} expects an object`)
  return args as Record<string, unknown>
}

/** fork 的入参归一（validate） */
export function forkArgsOf(args: unknown): { task: string } {
  return { task: textArg(objectArgs(args, "fork"), "task", BRANCH_TEXT_MAX) }
}

/** branch_send 的入参归一：validate 与 branchMessagesOf 共用这一个函数（trim 口径一致，重建才逐字相同） */
export function branchSendArgsOf(args: unknown): { branch: string; message: string } {
  const o = objectArgs(args, BRANCH_SEND_TOOL_NAME)
  return { branch: textArg(o, "branch", BRANCH_ID_MAX), message: textArg(o, "message", BRANCH_TEXT_MAX) }
}

/** branch_send 的草稿：dispatch 与 branchMessagesOf 都调它。ref 用 deliveryId——两条追加消息同时在信箱里时认领键不能相同 */
export function branchMessageDraft(
  sessionId: string,
  toolCallId: string,
  message: string,
): BranchMessageDraft {
  return {
    type: "core.user_message",
    actor: "model",
    provenance: { source: BRANCH_MESSAGE_SOURCE, ref: deliveryIdOf(sessionId, toolCallId) },
    payload: { content: [{ type: "text", text: `${BRANCH_MESSAGE_OPENING}\n\n${message}` }] },
  }
}

/**
 * 从主会话原始事件重建发给某个分支的全部 branch_send 消息（按 seq 顺序）：name 为 branch_send、配对 tool_result `isError === false`、
 * 入参经 `branchSendArgsOf` 归一后 `branch === branchSessionId` 的调用。入参归一抛错、找不到配对结果的跳过。
 * 被 Socket `rewrite` 改过入参的调用按日志里的原参重建（已知边界）
 */
export function branchMessagesOf(raw: readonly unknown[], branchSessionId: string): BranchMessageDraft[] {
  const shells = raw.filter(isEventShell) as Event[]
  const succeeded = succeededCallIds(shells)
  const out: BranchMessageDraft[] = []
  for (const e of shells) {
    if (e.type !== "core.tool_call") continue
    const p = e.payload as { toolCallId?: unknown; name?: unknown; args?: unknown } | null
    if (typeof p?.name !== "string" || !SEND_TOOL_NAMES.has(p.name) || typeof p.toolCallId !== "string")
      continue
    if (typeof e.sessionId !== "string") continue
    if (!succeeded.has(p.toolCallId)) continue
    let args: { branch: string; message: string }
    try {
      args = branchSendArgsOf(p.args)
    } catch {
      continue
    }
    if (args.branch !== branchSessionId) continue
    out.push(branchMessageDraft(e.sessionId, p.toolCallId, args.message))
  }
  return out
}

// ---- 审批意见同步（2026-12-15） ----

/** 分支里人交的一条带意见的审批结论 */
export interface BranchApprovalComment {
  /** 这条 `core.approval_decision` 在分支里的 seq（投回主会话的幂等键里带它） */
  seq: number
  toolCallId: string
  /** 同 toolCallId 的 tool_call 的 name；找不到为 "a tool" */
  toolName: string
  approved: boolean
  /** 结论里的 `by`（宿主交的审批人标识），宿主据此滤掉非人的结论（如计时拒绝） */
  by: string
  /** trim 后非空 */
  reason: string
}

/**
 * 分支里人交的带意见的审批结论：seq 大于分支任务 seq、`actor === "host"`（宿主交的结论；策略拒绝是 system，不算）、
 * reason trim 后非空的 `core.approval_decision`。不是分支返回空数组。
 * seq 限制挡住 fork 分支复制来的主会话自己的审批结论（同样是 actor host、带 reason），否则开机补交会把它们误报成分支的意见
 */
export function branchApprovalCommentsOf(raw: readonly unknown[]): BranchApprovalComment[] {
  const shells = raw.filter(isEventShell) as Event[]
  const taskSeq = branchTaskOf(shells)?.seq
  if (taskSeq === undefined) return []
  const names = new Map<string, string>()
  for (const e of shells) {
    if (e.type !== "core.tool_call") continue
    const p = e.payload as { toolCallId?: unknown; name?: unknown } | null
    if (typeof p?.toolCallId === "string" && typeof p.name === "string" && !names.has(p.toolCallId))
      names.set(p.toolCallId, p.name)
  }
  const out: BranchApprovalComment[] = []
  for (const e of shells) {
    if (e.type !== "core.approval_decision" || e.seq <= taskSeq || e.actor !== "host") continue
    const p = e.payload as { toolCallId?: unknown; approved?: unknown; by?: unknown; reason?: unknown } | null
    if (typeof p?.toolCallId !== "string" || typeof p.approved !== "boolean") continue
    const reason = typeof p.reason === "string" ? p.reason.trim() : ""
    if (reason === "") continue
    out.push({
      seq: e.seq,
      toolCallId: p.toolCallId,
      toolName: names.get(p.toolCallId) ?? "a tool",
      approved: p.approved,
      by: typeof p.by === "string" ? p.by : "",
      reason,
    })
  }
  return out
}

/**
 * 审批意见投回主会话的草稿：core.user_message、actor host、trust principal（审批人自己的话）、
 * provenance `{ source: BRANCH_APPROVAL_COMMENT_SOURCE, ref: "<branch>#<seq>" }`（submit 按它查重）。
 * 只给感知：宿主以 `wake: "never"` 投，正文写明"分支已收到并在处理"（不写时主会话会再转告分支）。
 * `who` 缺省 "The user"，1～64 字符、无换行；意见超过 2000 字符截断。只能进程内写入（同 branchReplyDraft）
 */
export function approvalCommentDraft(
  branchSessionId: string,
  comment: BranchApprovalComment,
  opts: { who?: string } = {},
): BranchReplyDraft {
  const who = opts.who ?? "The user"
  if (typeof who !== "string" || who.length < 1 || who.length > 64 || /[\r\n]/.test(who))
    throw new RangeError(
      `approvalCommentDraft who must be 1 to 64 characters with no line breaks, got ${JSON.stringify(who)}`,
    )
  const text = approvalCommentText(
    who,
    comment.approved,
    branchSessionId,
    comment.toolName,
    clip(comment.reason, APPROVAL_COMMENT_MAX),
  )
  return {
    type: "core.user_message",
    actor: "host",
    trust: "principal",
    provenance: { source: BRANCH_APPROVAL_COMMENT_SOURCE, ref: `${branchSessionId}#${comment.seq}` },
    payload: { content: [{ type: "text", text }] },
  }
}
