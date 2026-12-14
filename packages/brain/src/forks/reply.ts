/**
 * 分支回复的取法与文案、追加消息的重建（异步分支 fork 方案第二节「回复怎么回去」）。
 *
 * - `branchReplyOf`：分支最后一个 run 的结局 + 本次 run 最后的回复（与 asTool 同一取法：最后一次工具调用之后的正文）；
 * - `branchReplyDraft`：把回复做成投回主会话的草稿（actor host、untrusted、来源 `fork.reply`，ref 带 seq 作幂等键）；
 * - `forkMessagesOf`：从主会话日志重建发给某分支的全部 fork_send 消息，与当初 dispatch 的草稿逐字相同（宿主进程死后原样再交）。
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
  runStatusOf,
  stopTextsOf,
} from "@reinsjs/core"
import {
  DEFAULT_FORK_REPLY_MAX_CHARS,
  FORK_BRANCH_MAX,
  FORK_MESSAGE_OPENING,
  FORK_MESSAGE_SOURCE,
  FORK_REPLY_SOURCE,
  FORK_SEND_TOOL_NAME,
  FORK_TEXT_MAX,
  forkReplyTruncatedText,
  forkStoppedByHostText,
  forkStoppedByUserText,
  MIN_FORK_REPLY_MAX_CHARS,
} from "./rules.js"
import { deliveryIdOf, forkTaskOf, succeededCallIds } from "./task.js"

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
       * 谁停的（只在 stopped 时给）：按 run_paused 的 note 判，宿主收尾（core `RunStop("host")`）那句是 host，其余一律 user——
       * 与 core `stopTextsOf` 同一口径。宿主自己拼 BranchReply 时不给也按 user
       */
      stoppedBy?: "user" | "host"
      code?: string
      awaiting?: AwaitingCall[]
      /** 冒泡上来、没在等外部答复的子代理暂停（core `run_paused.subagents`）：分出"分支自己触顶"与"分支的子代理卡住" */
      subagents?: PausedSubagent[]
      text: string
    }
  /** 还在跑、中断、没有任何 run、读不出最后一条标记 */
  | { status: "unknown" }

/** provenance 收窄为必在：submit 要求每条草稿带 provenance source + ref（它就是草稿的身份、按它查重） */
export type BranchReplyDraft = EventDraft & { provenance: { source: string; ref: string } }

/** 同 BranchReplyDraft，provenance 收窄为必在 */
export type BranchMessageDraft = EventDraft & { provenance: { source: string; ref: string } }

const MARKER_SET: ReadonlySet<string> = new Set(RUN_MARKER_TYPES)
/** 宿主收尾遗留调用时 run_paused 的 note（真源在 core stopTextsOf） */
const HOST_STOP_NOTE = stopTextsOf({ by: "host" }).note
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
  const text = replyTextOf(shells, forkTaskOf(shells)?.seq, registry)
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
        ...(status.stopped ? { stoppedBy: stoppedByOf(shells, registry) } : {}),
        ...(status.code !== undefined ? { code: status.code } : {}),
        ...(Array.isArray(status.awaiting) ? { awaiting: status.awaiting } : {}),
        ...(status.subagents !== undefined ? { subagents: status.subagents } : {}),
        text,
      }
  }
}

/** 最后一条 run 标记（已判定是用户停止的 run_paused）的 note 是宿主收尾那句 → host，其余 user */
function stoppedByOf(shells: readonly Event[], registry: EventSchemaRegistry): "user" | "host" {
  const marker = lastRunMarker(shells)
  if (marker === undefined) return "user"
  let note: unknown
  try {
    note = (registry.read(marker).payload as { note?: unknown } | null)?.note
  } catch {
    return "user"
  }
  return note === HOST_STOP_NOTE ? "host" : "user"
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
function clip(text: string, max: number): string {
  if (text.length <= max) return text
  const c = text.charCodeAt(max - 1)
  return text.slice(0, c >= 0xd800 && c <= 0xdbff ? max - 1 : max)
}

/**
 * 投回主会话的草稿：core.user_message、actor host、trust untrusted（分支可能读过外部内容，与 asTool 结果同一信任级）、
 * provenance `{ source: FORK_REPLY_SOURCE, ref: "<branch>#<seq>" }`（建议宿主拿 ref 当投回的幂等键；submit 按它查重）。
 * 正文超过 maxChars（缺省 20000，≥ 1000 的整数）时截断并在末尾注明全文在哪个会话
 */
export function branchReplyDraft(
  branchSessionId: string,
  reply: Exclude<BranchReply, { status: "unknown" }>,
  opts: { maxChars?: number } = {},
): BranchReplyDraft {
  if ((reply as BranchReply).status === "unknown")
    throw new RangeError("branchReplyDraft needs a finished branch reply, got status unknown")
  const maxChars = opts.maxChars ?? DEFAULT_FORK_REPLY_MAX_CHARS
  if (!Number.isInteger(maxChars) || maxChars < MIN_FORK_REPLY_MAX_CHARS)
    throw new RangeError(
      `branchReplyDraft maxChars must be an integer >= ${MIN_FORK_REPLY_MAX_CHARS}, got ${String(maxChars)}`,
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
        ? `${reply.stoppedBy === "host" ? forkStoppedByHostText(id) : forkStoppedByUserText(id)}${lastWords}`
        : `[Branch "${id}" is paused (${reply.reason}).]${lastWords}`
  }
  if (truncated) body += `\n${forkReplyTruncatedText(id, maxChars)}`
  return {
    type: "core.user_message",
    actor: "host",
    trust: "untrusted",
    provenance: { source: FORK_REPLY_SOURCE, ref: `${id}#${reply.seq}` },
    payload: { content: [{ type: "text", text: body }] },
  }
}

/** 一个字符串入参：类型、trim 后非空、trim 之前不超上限；返回 trim 后的值 */
function textArg(o: Record<string, unknown>, key: string, max: number): string {
  const v = o[key]
  if (typeof v !== "string") throw new RangeError(`\`${key}\` must be a string`)
  if (v.length > max) throw new RangeError(`\`${key}\` must be at most ${max} characters`)
  const t = v.trim()
  if (t === "") throw new RangeError(`\`${key}\` must not be empty`)
  return t
}

function objectArgs(args: unknown, tool: string): Record<string, unknown> {
  if (typeof args !== "object" || args === null || Array.isArray(args))
    throw new RangeError(`${tool} expects an object`)
  return args as Record<string, unknown>
}

/** fork 的入参归一（validate） */
export function forkArgsOf(args: unknown): { task: string } {
  return { task: textArg(objectArgs(args, "fork"), "task", FORK_TEXT_MAX) }
}

/** fork_send 的入参归一：validate 与 forkMessagesOf 共用这一个函数（trim 口径一致，重建才逐字相同） */
export function forkSendArgsOf(args: unknown): { branch: string; message: string } {
  const o = objectArgs(args, FORK_SEND_TOOL_NAME)
  return { branch: textArg(o, "branch", FORK_BRANCH_MAX), message: textArg(o, "message", FORK_TEXT_MAX) }
}

/** fork_send 的草稿：dispatch 与 forkMessagesOf 都调它。ref 用 deliveryId——两条追加消息同时在信箱里时认领键不能相同 */
export function forkMessageDraft(sessionId: string, toolCallId: string, message: string): BranchMessageDraft {
  return {
    type: "core.user_message",
    actor: "model",
    provenance: { source: FORK_MESSAGE_SOURCE, ref: deliveryIdOf(sessionId, toolCallId) },
    payload: { content: [{ type: "text", text: `${FORK_MESSAGE_OPENING}\n\n${message}` }] },
  }
}

/**
 * 从主会话原始事件重建发给某个分支的全部 fork_send 消息（按 seq 顺序）：name 为 fork_send、配对 tool_result `isError === false`、
 * 入参经 `forkSendArgsOf` 归一后 `branch === branchSessionId` 的调用。入参归一抛错、找不到配对结果的跳过。
 * 被 Socket `rewrite` 改过入参的调用按日志里的原参重建（已知边界）
 */
export function forkMessagesOf(raw: readonly unknown[], branchSessionId: string): BranchMessageDraft[] {
  const shells = raw.filter(isEventShell) as Event[]
  const succeeded = succeededCallIds(shells)
  const out: BranchMessageDraft[] = []
  for (const e of shells) {
    if (e.type !== "core.tool_call") continue
    const p = e.payload as { toolCallId?: unknown; name?: unknown; args?: unknown } | null
    if (p?.name !== FORK_SEND_TOOL_NAME || typeof p.toolCallId !== "string") continue
    if (typeof e.sessionId !== "string") continue
    if (!succeeded.has(p.toolCallId)) continue
    let args: { branch: string; message: string }
    try {
      args = forkSendArgsOf(p.args)
    } catch {
      continue
    }
    if (args.branch !== branchSessionId) continue
    out.push(forkMessageDraft(e.sessionId, p.toolCallId, args.message))
  }
  return out
}
