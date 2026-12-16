/**
 * `session_recall` 的取回与渲染（不经 index.ts 导出）。2026-12-12 起分两条路径（外部调研报告「长会话的成本」后半）：
 *
 * - **定点读**：授权后只读目标那一条（`log.read(id, { fromSeq: seq, toSeq: seq })`），除工具调用 / 结果外的类型都只凭这一条作答；
 * - **整段读**：工具调用 / 结果要配对（调用指向结果的 seq，结果的表头要调用的入参），仍读整段。
 *
 * 两条路径调同一个 `fromRaw`：定点路径传 `[这一条]`，整段路径传全部原始行。判据是"整段路径对这条记录的输出是否只取决于它自己"——
 * 逐个核对过 `fromRaw` 的分支：读不出的判定（`transcriptOf` 逐行守卫）、交接开场（按单行判）、用户消息 / 回复 / 交接、
 * 白名单外类型、非开场说明、审批与 run 标记都只看这一条；只有工具调用与结果要别的行。等价性由用例逐 seq 锁住。
 */
import {
  type createCoreRegistry,
  digestArgs,
  type Event,
  isEventShell,
  renderToolReference,
  StoreError,
  type ToolContext,
  type ToolReferencePart,
  type Transcript,
  type TranscriptCall,
  transcriptOf,
  utcMinuteOf,
} from "@reinsjs/core"
import { isTextMime } from "../spill/spill.js"
import { SESSION_RECALL_TOOL_NAME, sessionStorageErrorText } from "./rules.js"
import { authorOf, MIN_BODY_ROOM, shownSessionId, toolNameOf } from "./text.js"
import { errText, fail, isObject, ok, type ToolOutput, throwIfAborted, type WarnOnce } from "./util.js"

export interface RecallArgs {
  sessionId: string
  seq: number
  start?: number
}

/** 这类记录要读整段才答得出（配对）；其余只凭这一条 */
export function recallNeedsWholeSession(type: string): boolean {
  return type === "core.tool_call" || type === "core.tool_result"
}

/** 取回时把内容片段展平成文本：文本原样，媒体换占位（不跨会话带字节），工具定义引用用 core 唯一写法展开 */
function flattenForRecall(content: unknown): string {
  if (!Array.isArray(content)) return ""
  const out: string[] = []
  for (const part of content) {
    if (!isObject(part)) continue
    const type = part.type
    if (type === "text") {
      if (typeof part.text === "string") out.push(part.text)
    } else if (type === "image" || type === "video" || type === "audio") {
      out.push(`[${type} omitted: media is not carried across sessions]`)
    } else if (
      type === "tool_reference" &&
      typeof part.name === "string" &&
      typeof part.description === "string" &&
      isObject(part.inputSchema)
    ) {
      out.push(renderToolReference(part as unknown as ToolReferencePart))
    } else {
      out.push(`[${typeof type === "string" ? JSON.stringify(type) : "unknown"} part omitted]`)
    }
  }
  return out.join("\n")
}

/**
 * 不截断代理对：切点落在高位代理之后就往前挪一位；挪了会不前进（`end - 1 <= start`）就往后挪一位、把整对带上——
 * 每段至少前进一个字符，续读不会原地踏步
 */
function safeEnd(text: string, start: number, end: number): number {
  if (end <= start) end = start + 1
  if (end >= text.length) return text.length
  const c = text.charCodeAt(end - 1)
  if (c < 0xd800 || c > 0xdbff) return end
  return end - 1 > start ? end - 1 : end + 1
}

export function createRecaller(opts: {
  registry: ReturnType<typeof createCoreRegistry>
  pageChars: number
  warnOnce: WarnOnce
}) {
  const { registry, pageChars, warnOnce } = opts

  /** 在已授权的原始行里按 seq 找一条，过 transcriptOf 的同一套升级与守卫，展平、分段 */
  async function fromRaw(args: RecallArgs, raw: readonly unknown[], ctx: ToolContext): Promise<ToolOutput> {
    const { seq, sessionId } = args
    const id = JSON.stringify(sessionId)
    /** 表头里显示的 id 截到 80 字（表头有界，分段才有正文空间） */
    const shownId = shownSessionId(sessionId)
    const line = raw.find((r): r is Event => isEventShell(r) && r.seq === seq)
    if (!line) return fail(`No record with seq ${seq} in session ${id}.`)
    const transcript: Transcript = transcriptOf(raw, { registry })
    const rowAt = transcript.rows.find((r) => r.seq === seq)
    if (rowAt?.kind === "unreadable") return fail(`seq ${seq} could not be read by this version.`)
    const calls = transcript.rows.flatMap((r): TranscriptCall[] => (r.kind === "tools" ? r.calls : []))
    const otherType = () =>
      fail(
        `seq ${seq} is a ${line.type.replace(/^core\./, "")} record; ${SESSION_RECALL_TOOL_NAME} returns user messages, replies, tool results and handoff summaries.`,
      )

    let header: string
    let body: string
    switch (line.type) {
      case "core.tool_call": {
        const call = calls.find((c) => c.seq === seq)
        if (!call) return fail(`seq ${seq} could not be read by this version.`)
        return fail(
          call.resultSeq !== undefined
            ? `seq ${seq} is a tool call; its result is seq ${call.resultSeq}.`
            : `seq ${seq} is a tool call with no result yet.`,
        )
      }
      case "core.system_note":
        // 只有交接开场摘要可取回（transcriptOf 认出的 handoff_in）；其它说明不是"对话"，在过注册表之前就答
        if (rowAt?.kind !== "handoff_in") return otherType()
        break
      case "core.user_message":
      case "core.model_text":
      case "core.handoff":
      case "core.tool_result":
        break
      default:
        return otherType()
    }
    // 白名单类型且 transcriptOf 读得出：这里再过一次注册表拿升级后的载荷
    const p = registry.read(line).payload as Record<string, unknown>
    switch (line.type) {
      case "core.user_message": {
        // 写明作者与来源（与 session_read 同一口径）：分支回复、分支任务、宿主投递不是用户说的
        const source = typeof line.provenance?.source === "string" ? line.provenance.source : undefined
        // 送达时刻与 recall 同一写法（core utcMinuteOf）
        const sent = utcMinuteOf(line.at)
        header = `[Recalled ${authorOf(line.actor, source)} message seq ${seq} from session ${shownId}${sent ? `, sent at ${sent}` : ""}. Original content follows verbatim.]`
        body = flattenForRecall(p.content)
        break
      }
      case "core.model_text":
        header = `[Recalled assistant reply seq ${seq} from session ${shownId}. Original content follows verbatim.]`
        body = String(p.text)
        break
      case "core.handoff":
        header = `[Recalled handoff seq ${seq} from session ${shownId}. Original content follows verbatim.]`
        body = [
          `Summary:\n${String(p.summary)}`,
          ...(typeof p.triggerMessage === "string" ? [`Trigger message:\n${p.triggerMessage}`] : []),
          ...(typeof p.reason === "string" ? [`Reason:\n${p.reason}`] : []),
        ].join("\n\n")
        break
      case "core.system_note":
        header = `[Recalled handoff summary seq ${seq} from session ${shownId}. Original content follows verbatim.]`
        body = `Summary:\n${String(p.text)}`
        break
      default: {
        // core.tool_result
        const call = calls.find((c) => c.resultSeq === seq)
        const name = call?.name ?? (typeof p.name === "string" ? p.name : "")
        const head = `${toolNameOf(name)}(${digestArgs(call?.args, 200)})`
        const spilled =
          isObject(p.spilled) && typeof p.spilled.blobId === "string" ? p.spilled.blobId : undefined
        if (spilled !== undefined) {
          const stored = await readSpilled(spilled, ctx, { sessionId, seq, head })
          if ("out" in stored) return stored.out
          // 读到的原件在前，原 content 里的非文本片段（spill 留下的图片等）展平后接在后面
          const rest = Array.isArray(p.content)
            ? p.content.filter((x) => !isObject(x) || x.type !== "text")
            : []
          body = [stored.text, ...(rest.length > 0 ? [flattenForRecall(rest)] : [])].join("\n")
        } else body = flattenForRecall(p.content)
        header = `[Recalled tool result seq ${seq} from session ${shownId}: ${head}${p.isError === true ? " (the tool reported an error)" : ""}. Original output follows verbatim.]`
      }
    }
    return chunk(header, body, args)
  }

  /** 外溢原件：直接从 BlobStore 读（会话已授权，原件就是它引用的那个 blob） */
  async function readSpilled(
    blobId: string,
    ctx: ToolContext,
    where: { sessionId: string; seq: number; head: string },
  ): Promise<{ text: string } | { out: ToolOutput }> {
    const { sessionId, seq, head } = where
    const what = `The full output of seq ${seq} ${head} was stored as blob ${JSON.stringify(blobId)}`
    if (!ctx.blobs) return { out: fail(`${what}, but no blob store is available here.`) }
    try {
      const { bytes, meta } = await ctx.blobs.get(blobId)
      if (!isTextMime(meta.mime))
        return { out: fail(`${what}; it is binary (${meta.mime}) and cannot be shown.`) }
      return { text: new TextDecoder("utf-8").decode(bytes) }
    } catch (err) {
      throwIfAborted(ctx)
      if (err instanceof StoreError && err.code === "not_found")
        return { out: fail(`${what}; it has been deleted.`) }
      warnOnce("blob-read", `Reading blob ${JSON.stringify(blobId)} failed: ${errText(err)}`)
      return { out: fail(sessionStorageErrorText(sessionId)) }
    }
  }

  /** 按 start 切一段：整段（含表头与续读提示）不超过 pageChars */
  function chunk(header: string, body: string, args: RecallArgs): ToolOutput {
    const start = args.start ?? 0
    const total = body.length
    if (start > 0 && start >= total) return fail(`start ${start} is past the end (length ${total}).`)
    const fullCont = (m: number) =>
      `[Continue: ${SESSION_RECALL_TOOL_NAME}({ "sessionId": ${JSON.stringify(args.sessionId)}, "seq": ${args.seq}, "start": ${m} })]`
    const shortCont = (m: number) =>
      `[Continue: ${SESSION_RECALL_TOOL_NAME} with the same sessionId and seq, "start": ${m}]`
    const range = (a: number, b: number) => ` Showing characters ${a}–${b} of ${total}.`
    const whole = start === 0 && `${header}\n${body}`.length <= pageChars
    if (whole) return ok(`${header}\n${body}`)
    // 预留按最长的可能（偏移不超过 total）；带原样 id 的续读提示挤得正文不足 MIN_BODY_ROOM 时退成短句
    const roomWith = (c: (m: number) => string) =>
      pageChars - (header.length + range(total, total).length + 1 + 1 + c(total).length)
    const cont = roomWith(fullCont) >= MIN_BODY_ROOM ? fullCont : shortCont
    const room = Math.max(1, roomWith(cont))
    const end = safeEnd(body, start, Math.min(total, start + room))
    const piece = body.slice(start, end)
    const shownHeader = header.replace(/\]$/, `${range(start, end)}]`)
    return ok(end < total ? `${shownHeader}\n${piece}\n${cont(end)}` : `${shownHeader}\n${piece}`)
  }

  return { fromRaw }
}
