/**
 * recall —— 按 seq 逐字取回一条被折叠的工具结果、用户消息，或模型自己给用户的答复（E3c，技术方案 §9.2）。
 *
 * 为什么要有它：整理是模型自己的取舍，两个模型族的实测都把"复核过的字段值"整理成了"状态正常"一句结论，
 * 被问到时只能说"摘要里没留，可以重查"——而重查要宿主工具、且查到的是现在的值不是当时的值。原件本来就在
 * 日志里（宪法二），缺的只是一条读回去的路。compact 的摘要下面列出被折叠的每条结果（`seq N tool(arguments)`），
 * 这个工具把其中一条原样拿回来，与 spill 的 fetch_blob 是同一个思路：让模型看见、给它能力，不替它决定。
 *
 * 读的是**本会话**的日志（ctx.log.read(ctx.sessionId)），别的会话一律当不存在。fork 出的会话（eval 探针）复制了
 * 事件且保留 seq，所以摘要里的 seq 在子会话照样有效。原始读取不过注册表：只看 core 稳定字段（type / seq / payload），
 * 与 spill.referencedHere 同一理由。
 *
 * 取回的内容再次进入上下文，是模型有意识的花费；结果超过外溢上限时由 spill 模块照常处理（recall 不在它的排除名单里）。
 * 已外溢的原件事件里只剩预览，这里不复述预览，而是指向 blob 让模型用 fetch_blob 读全文。
 *
 * 用户消息与答复：一律接受任何 user_message / model_text 的 seq，不管目录里列没列——取回的是原话，拒绝没有意义；思考不收。
 * 取回内容以 tool_result 进上下文，缺省 untrusted：旧消息重读一遍是"看资料"，不该被当成新指令再执行一次，这正是想要的。
 */
import {
  type ContentPart,
  type CoreEventOf,
  mediaPartsOf,
  type Tool,
  type ToolCallEvent,
  type ToolContext,
  type ToolResultEvent,
  utcMinuteOf,
} from "@reinsjs/core"
import { authorOf } from "../sessions/text.js"
import { FETCH_BLOB_TOOL_NAME } from "../spill/rules.js"
import { DEFAULT_MANIFEST_USER_TEXT, RECALL_TOOL_NAME, recallToolDescription } from "./rules.js"

export const RECALL_INPUT_SCHEMA = {
  type: "object",
  properties: {
    seq: {
      type: "integer",
      minimum: 1,
      description: "The `seq` shown next to the folded tool result or user message in a summary's list.",
    },
    media: {
      type: "integer",
      minimum: 1,
      description:
        "Optional: bring back only this media item of it (1 = the first). Omit for the whole original with all of its media.",
    },
  },
  required: ["seq"],
  additionalProperties: false,
} as const

export interface RecallArgs {
  seq: number
  /** 只取第几个媒体片段（1 起，与移出占位写的序号同一口径 core `mediaPartsOf`）；不给是整条 */
  media?: number
}

export function parseRecallArgs(raw: unknown): RecallArgs {
  if (typeof raw !== "object" || raw === null) throw new RangeError(`${RECALL_TOOL_NAME} expects an object`)
  const { seq, media } = raw as Record<string, unknown>
  if (typeof seq !== "number" || !Number.isInteger(seq) || seq < 1) {
    throw new RangeError("`seq` must be a positive integer")
  }
  if (media === undefined) return { seq }
  if (typeof media !== "number" || !Number.isInteger(media) || media < 1) {
    throw new RangeError("`media` must be a positive integer, or omitted")
  }
  return { seq, media }
}

const fail = (text: string) => ({ content: [{ type: "text", text }] as ContentPart[], isError: true })

function digest(args: unknown, max = 200): string {
  if (args === undefined) return ""
  let text: string
  try {
    text = JSON.stringify(args) ?? String(args)
  } catch {
    text = String(args)
  }
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

type UserMessageEvent = CoreEventOf<"core.user_message">
type ModelTextEvent = CoreEventOf<"core.model_text">

interface Located {
  result?: ToolResultEvent
  call?: ToolCallEvent
  /** 一句原话：用户消息，或模型自己的正文 */
  said?: UserMessageEvent | ModelTextEvent
  foundType?: string
}

/** 在本会话日志里找 seq 对应的 tool_result 及其 tool_call，或 user_message / model_text */
async function locate(ctx: ToolContext, seq: number): Promise<Located> {
  let result: ToolResultEvent | undefined
  let said: Located["said"]
  let foundType: string | undefined
  const calls = new Map<string, ToolCallEvent>()
  for await (const e of ctx.log.read(ctx.sessionId)) {
    if (e.type === "core.tool_call") calls.set((e as ToolCallEvent).payload.toolCallId, e as ToolCallEvent)
    if (e.seq === seq) {
      foundType = e.type
      if (e.type === "core.tool_result") result = e as ToolResultEvent
      if (e.type === "core.user_message" || e.type === "core.model_text") {
        said = e as UserMessageEvent | ModelTextEvent
        break
      }
    }
    if (result && calls.has(result.payload.toolCallId)) break
  }
  const out: Located = {}
  if (result) {
    out.result = result
    const call = calls.get(result.payload.toolCallId)
    if (call) out.call = call
  }
  if (said) out.said = said
  if (foundType) out.foundType = foundType
  return out
}

/** 只取第 nth 个媒体片段；没有这么多个时说明有几个 */
function oneMedia(content: readonly ContentPart[], seq: number, nth: number, from: string) {
  const media = mediaPartsOf(content)
  const found = media[nth - 1]
  if (!found)
    return fail(
      media.length === 0
        ? `seq ${seq} has no media. Call ${RECALL_TOOL_NAME} without \`media\` to bring back its text.`
        : `seq ${seq} has ${media.length} media item(s); \`media\` must be 1 to ${media.length}.`,
    )
  const header = `[Recalled media item ${nth} of ${media.length} (${found.part.type}) from ${from}. The rest of it is not included.]`
  return { content: [{ type: "text", text: header }, found.part] as ContentPart[], isError: false }
}

export async function recallResult(
  args: RecallArgs,
  ctx: ToolContext,
): Promise<{ content: ContentPart[]; isError: boolean }> {
  const { result, call, said, foundType } = await locate(ctx, args.seq)
  if (said) {
    // 写明作者与来源（与 session_read 同一口径）：分支回复、分支任务、宿主投递不是用户说的
    const source = typeof said.provenance?.source === "string" ? said.provenance.source : undefined
    const what = said.type === "core.model_text" ? "your reply" : `${authorOf(said.actor, source)} message`
    const content: ContentPart[] =
      said.type === "core.model_text" ? [{ type: "text", text: said.payload.text }] : said.payload.content
    // 送达时刻跟着原话回来（与降级层用户消息时间前缀同一写法）：被折叠的消息连同时间一起消失，取回时也要拿得回
    const sent = utcMinuteOf(said.at)
    const from = `${what} seq ${args.seq}${sent ? `, sent at ${sent}` : ""}`
    if (args.media !== undefined) return oneMedia(content, args.seq, args.media, from)
    const header = `[Recalled ${from}. Original content follows verbatim.]`
    return { content: [{ type: "text", text: header }, ...content], isError: false }
  }
  if (!result) {
    return fail(
      foundType
        ? `seq ${args.seq} is a ${foundType.replace(/^core\./, "")} event, not a tool result, a user message or one of your replies. Pass a seq from the list under a summary.`
        : `No event with seq ${args.seq} in this session.`,
    )
  }
  const { name, spilled, isError, content } = result.payload
  const head = `${name}(${digest(call?.payload.args)})`
  // 先于外溢判断：外溢只搬走文本，图片还留在这条结果里，按第几个取拿得到
  if (args.media !== undefined)
    return oneMedia(content, args.seq, args.media, `tool result seq ${args.seq}: ${head}`)
  if (spilled) {
    // 不是失败而是"换个工具取"的指路：以 isError 回会让 haltOnFailure 拦下同批后面的调用。
    // recall 看不到本 run 的工具表（spill({ tool: false }) 或后来去掉了 spill 时没有 fetch_blob），只能如实附条件（全库审查 2026-11-25 #66）
    const media = mediaPartsOf(content).length
    const alsoMedia =
      media > 0
        ? ` Its media items (${media}) are not in the blob: use ${RECALL_TOOL_NAME}({ seq: ${args.seq}, media: 1 }) and so on.`
        : ""
    const text = `[seq ${args.seq} ${head} was too large to keep inline; its full ${media > 0 ? "text " : ""}output is stored verbatim as blob "${spilled.blobId}". Read it with ${FETCH_BLOB_TOOL_NAME}({ id: "${spilled.blobId}" }) if that tool is in your tool list; ${RECALL_TOOL_NAME} cannot return it.${alsoMedia}]`
    return { content: [{ type: "text", text }], isError: false }
  }
  const header = `[Recalled tool result seq ${args.seq}: ${head}${isError ? " (the tool reported an error)" : ""}. Original output follows verbatim.]`
  return { content: [{ type: "text", text: header }, ...content], isError: false }
}

/** `userText` 与 `manifest.userText` 同一个值：只影响工具说明里"清单列了什么"，取回的行为不变 */
export function recallTool(userText = DEFAULT_MANIFEST_USER_TEXT): Tool {
  return {
    name: RECALL_TOOL_NAME,
    description: recallToolDescription(userText),
    inputSchema: RECALL_INPUT_SCHEMA as unknown as Record<string, unknown>,
    validate: parseRecallArgs,
    risk: "low",
    execute: (args, ctx) => recallResult(args as RecallArgs, ctx),
  }
}
