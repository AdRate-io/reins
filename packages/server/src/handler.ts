/**
 * createAgentHandler：把 runLoop 装进一个 Web 标准 handler（技术方案 §12）。
 *
 *   POST  body: { sessionId?, input?, lastSeq?, resume?, decisions? }
 *         → 补发 (lastSeq, 末尾] 的事件 → 占名额、起一个 run → 实时推每条刚 append 的事件 → result 帧 → 关闭
 *   POST  body: { sessionId, stop: true } → 停止（JSON 应答，不开流；见 AgentRequestBody.stop）
 *   POST  body: { sessionId, input, deliveryId? } 打在本进程收 HTTP 投递的名额上（发起方开了 midRunInput）
 *         → 入名额的信箱，回 202 JSON（不开流）；run 在下一次调模型前写进时间线（见 HandlerOptions.midRunInput）
 *   GET   ?sessionId=…&lastSeq=N   （或 Last-Event-ID 头，EventSource 重连时自动带）
 *         → 补发 (N, 末尾] → 若本进程正有该会话的名额则继续实时推到 result / end；否则 end 帧 → 关闭
 *   handler.submit({ sessionId, drafts, wake? … })（进程内方法，网络上碰不到）
 *         → 宿主自己的草稿原样进会话：入已有名额的信箱，或自己占名额按叫醒策略起 run / 只记录（2026-12-07 方案）
 *
 * 名额（`RunRegistry` 里一个会话的登记项）由名额事件流 `slotEvents` 驱动：第一段 core run（HTTP 发起者的那段）之后循环判定——
 * 信箱里还有 submit 草稿就续一段 run 或在 run 之外落盘，停止后按 `stopNeeded` 补记一笔；HTTP 投递仍随名额收尾丢弃。
 * 事件的 SSE `id:` 就是 seq，所以"重连补发"不需要任何额外状态：客户端记住最后一个 id，服务端从日志读。
 * 同一会话同时只允许一个名额（409）；发起者断开缺省不中止 run，日志照常写，重连即接上。
 * 登记表缺省只在进程内（`InMemoryRunRegistry`）；多实例部署传 `runs: leasedRunRegistry(store.runLease)`。
 */
import {
  type ApprovalDecisionInput,
  assertDecisionsAwaitApproval,
  awaitingOf,
  type ContentPart,
  checkImageRefs,
  checkPulledDrafts,
  computeConfigHash,
  createCoreRegistry,
  createEvent,
  type Event,
  type EventDraft,
  type EventLog,
  type EventSchemaRegistry,
  isImageRef,
  isStopped,
  isSupportedImageMime,
  type LoopConfig,
  lastRunMarker,
  type Principal,
  pausedStateOf,
  pendingToolCalls,
  RUN_MARKER_TYPES,
  type RunResult,
  RunStateError,
  RunStop,
  readEvents,
  readTimeline,
  resolveSocketContributions,
  runLoop,
  SchemaError,
  SESSION_ID_RE,
  type SerializedRunState,
  STOP_BY,
  type StopBy,
  type Tool,
  type ToolCallEvent,
  uuidv7,
  validateResume,
} from "@reinsjs/core"
import {
  claiming,
  claimKeyOf,
  deliveredKeysOf,
  MAILBOX_LIMIT,
  Mailbox,
  USER_DELIVERY_SOURCE,
} from "./mailbox.js"
import {
  type ActiveRun,
  type Channel,
  InMemoryRunRegistry,
  RunConflictError,
  type RunRegistry,
  type RunSignal,
} from "./runs.js"
import { encodeSseFrame, rawEncoder, SSE_HEADERS, SSE_HEARTBEAT } from "./sse.js"
import type {
  AgentDefinition,
  AgentHandler,
  AgentHandlerWithSubmit,
  AgentRequestBody,
  EventObserverInput,
  HandlerContext,
  HandlerOptions,
  QueuedResponse,
  ReadHandlerOptions,
  SessionAuthzInput,
  SlotOrigin,
  StopInput,
  StopOutcome,
  StopResponse,
  StreamEncoder,
  StreamEncoderFactory,
  StreamItem,
  SubmitInput,
  SubmitOutcome,
  WakePolicy,
} from "./types.js"
import { decideWake, type SlotAction, type SlotSignal, stopNeeded } from "./wake.js"

export const DEFAULT_HEARTBEAT_MS = 15_000

/** POST 请求体缺省上限 16 MiB（`HandlerOptions.maxBodyBytes`，全量开放前加固 H7） */
export const DEFAULT_MAX_BODY_BYTES = 16 * 1024 * 1024

/** 正整数或 Infinity；不合规在构造期抛（运行时才发现会让每个 POST 都 500） */
function resolveMaxBodyBytes(value: unknown): number {
  if (value === undefined) return DEFAULT_MAX_BODY_BYTES
  if (value === Number.POSITIVE_INFINITY || (Number.isSafeInteger(value) && (value as number) > 0))
    return value as number
  throw new RangeError(
    `maxBodyBytes must be a positive integer or Infinity, got ${typeof value === "number" ? String(value) : typeof value}`,
  )
}

/** 请求体超过上限（`readBodyBytes` / `readBodyText` 的哨兵） */
const TOO_LARGE = Symbol("too large")

/**
 * 按字节上限读完请求体的原始字节，超限返回 `TOO_LARGE`、不读完。
 * - `Content-Length` 是纯数字且超限：一个字节都不读（Workers / Edge 上 body 是 ReadableStream，同样不拉流）；
 * - 没有、不是纯数字、或撒谎（声明小、实际大）：边读边数，数过上限即取消读取——判据始终是真正读到的字节，头只用来提前拒。
 * 读流本身出错（客户端中途断开）原样抛，由调用方与 JSON 解析失败同口径回 400
 */
async function readBodyBytes(
  request: Request,
  limit: number,
): Promise<Uint8Array<ArrayBuffer> | typeof TOO_LARGE> {
  const declared = request.headers.get("content-length")?.trim()
  if (declared !== undefined && /^\d+$/.test(declared) && Number(declared) > limit) return TOO_LARGE
  const stream = request.body
  if (stream === null) return new Uint8Array(0)
  const reader = stream.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > limit) {
      // 不 await：取消只是告诉来源别再送，挂住的来源不该拖住 413
      reader.cancel().catch(() => {})
      return TOO_LARGE
    }
    chunks.push(value)
  }
  const bytes = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return bytes
}

/** `readBodyBytes` 再按 UTF-8 解码（与 `request.json()` 同一解码：去 BOM、坏字节换替换符） */
async function readBodyText(request: Request, limit: number): Promise<string | typeof TOO_LARGE> {
  const bytes = await readBodyBytes(request, limit)
  return bytes === TOO_LARGE ? TOO_LARGE : new TextDecoder().decode(bytes)
}

/** 会话 id 回在响应头里，客户端不必等 start 帧就能拿到（新会话时尤其有用） */
export const SESSION_HEADER = "x-reins-session"

/** submit 占名额时缺省交给 `onEvent` 的占位请求的 URL（method POST）；区分名额由谁占看 `EventObserverInput.origin` */
export const IN_PROCESS_REQUEST_URL = "https://in-process.reins.invalid/"

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...headers },
  })
}

function isNonNegativeInt(x: unknown): x is number {
  return typeof x === "number" && Number.isInteger(x) && x >= 0
}

/**
 * 可打印 ASCII，不含空格。sessionId 要回写进 `X-Reins-Session` 响应头，
 * 而 HTTP header 值只能装 latin1 且不能有控制字符 —— 越界的值会让 `new Response(...)`
 * 抛 TypeError（实测中文、emoji、CRLF、NUL 全部如此；CRLF 注入被运行时挡住，不是漏洞，
 * 但异常会冒出 handler 变成 500 而不是一个明确的 400）。
 *
 * 为什么比 latin1 更严（`é` 其实能过却也拒掉）：一句"可打印 ASCII 不含空格"能说清、
 * 各处一致；latin1 高位字符在不同解码下有歧义，而 header 值的首尾空格会被 trim，
 * 让回写的 sessionId 与客户端给的不是同一个字符串 —— 那种不一致比直接拒绝更难查。
 * uuidv7、nanoid、hex、`user:1/sess-2` 这类实际用法一律通过。
 *
 * 正则本体是 core `SESSION_ID_RE`（真源，跨会话工具共用）；HTTP 入口只用正则、不加 `SESSION_ID_MAX` 长度限制（行为不变）。
 */

function isValidSessionId(x: unknown): x is string {
  return typeof x === "string" && SESSION_ID_RE.test(x)
}

/** deliveryId 与 sessionId 同一字符规则（可能被客户端拿去当 header / 选择器），另加长度上限 */
const DELIVERY_ID_MAX = 128

function isValidDeliveryId(x: unknown): x is string {
  return isValidSessionId(x) && x.length <= DELIVERY_ID_MAX
}

/** 用户消息形态的 input：字符串、内容片段（parseBody 已重建）、或 `core.user_message` 草稿 */
function isUserMessageInput(
  input: AgentRequestBody["input"],
): input is NonNullable<AgentRequestBody["input"]> {
  if (input === undefined) return false
  if (typeof input === "string" || Array.isArray(input)) return true
  return (input as EventDraft).type === "core.user_message"
}

/** 不带审批结论的请求（GET / STOP / 没带 decisions 的 POST）给 authorizeSession 的空数组；冻结防宿主误改共享实例 */
const NO_DECISIONS: readonly ApprovalDecisionInput[] = Object.freeze([])

/**
 * 审批结论按白名单重建（客户端输入两道白名单之一，与 input 的重建同一做法）：每条只留 `ApprovalDecisionInput` 的键，
 * 多余键丢弃，`reason` 在场就必须是字符串（它会进 approval_decision 与模型可见的拒绝说明）。
 * 带 `sessionId` 的条目一律拒（2026-12-15 移除 asTool 前它用来给子会话转发结论）：字段没了以后照常对账的话，
 * 一条本想给子会话的结论 toolCallId 撞上本会话在等审批的调用时会批错调用。返回字符串即 400 的说明
 */
function rebuildDecisions(raw: unknown): ApprovalDecisionInput[] | string {
  const shape =
    "every decisions entry must carry toolCallId (string), approved (boolean) and by (string); reason is optional and must be a string"
  if (!Array.isArray(raw)) return shape
  const out: ApprovalDecisionInput[] = []
  for (const d of raw as unknown[]) {
    if (typeof d !== "object" || d === null || Array.isArray(d)) return shape
    const e = d as Record<string, unknown>
    if ("sessionId" in e)
      return "decisions[].sessionId is no longer supported: decisions only address the session of this request"
    if (typeof e.toolCallId !== "string" || typeof e.approved !== "boolean" || typeof e.by !== "string")
      return shape
    if (e.reason !== undefined && typeof e.reason !== "string") return shape
    out.push({
      toolCallId: e.toolCallId,
      approved: e.approved,
      by: e.by,
      ...(e.reason !== undefined ? { reason: e.reason } : {}),
    })
  }
  return out
}

/**
 * 请求体只做壳校验；resume 的形状与签名交给 core 的 validateResume，草稿的类型白名单在 checkInput 与循环。
 * 例外是数组 input：在这里无条件按白名单重建成内容片段——不带 resume / decisions 的请求不经过 checkInput，
 * 而循环层认草稿数组（只给进程内宿主），放过去就能从网络写进 system 信任的说明（踩坑 10 同类）
 */
function parseBody(raw: unknown): { ok: true; body: AgentRequestBody } | { ok: false; error: string } {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ok: false, error: "request body must be a JSON object" }
  }
  const b = raw as Record<string, unknown>
  if (b.sessionId !== undefined && !isValidSessionId(b.sessionId)) {
    return { ok: false, error: "sessionId must be a non-empty printable ASCII string with no spaces" }
  }
  if (b.lastSeq !== undefined && !isNonNegativeInt(b.lastSeq)) {
    return { ok: false, error: "lastSeq must be a non-negative integer" }
  }
  if (Array.isArray(b.input)) {
    const parts = rebuildContentParts(b.input)
    if (!parts)
      return {
        ok: false,
        error: "input content parts must be a non-empty array of text, image, video or audio parts",
      }
    b.input = parts
  } else if (b.input !== undefined) {
    const okInput =
      typeof b.input === "string" ||
      (typeof b.input === "object" && b.input !== null && "type" in b.input && "payload" in b.input)
    if (!okInput)
      return { ok: false, error: "input must be a string, an array of content parts, or an event draft" }
  }
  if (b.decisions !== undefined) {
    const decisions = rebuildDecisions(b.decisions)
    if (typeof decisions === "string") return { ok: false, error: decisions }
    b.decisions = decisions
    // 同一调用两条结论时循环按后写覆盖；宿主在 authorizeSession 里若按第一条判就会被骗过——入口只许一条，口径唯一
    const seen = new Set<string>()
    for (const d of decisions) {
      if (seen.has(d.toolCallId))
        return { ok: false, error: `decisions has more than one entry for call ${d.toolCallId}` }
      seen.add(d.toolCallId)
    }
    // 审批结论必须连同上一次暂停签的续跑状态一起交（BUG-261105-2）：不带状态时循环只核对 pending、不验签也不查漂移。
    // 状态在 result 帧与补发 end 帧都拿得到。只在网络边界收紧——进程内 runLoop 仍收只带结论的（宿主自担）
    if ((b.decisions as readonly ApprovalDecisionInput[]).length > 0 && b.resume === undefined)
      return {
        ok: false,
        error:
          "decisions require resume: send the state from the pause (result frame or replay end frame) with them",
      }
  }
  if (b.resume !== undefined && (typeof b.resume !== "object" || b.resume === null)) {
    return { ok: false, error: "resume must be an object" }
  }
  if (b.stop !== undefined) {
    if (b.stop !== true) return { ok: false, error: "stop must be true" }
    if (b.sessionId === undefined) return { ok: false, error: "stop requires a sessionId" }
    if (
      b.input !== undefined ||
      b.resume !== undefined ||
      b.decisions !== undefined ||
      b.deliveryId !== undefined
    )
      return { ok: false, error: "stop cannot be combined with input, resume, decisions or deliveryId" }
  }
  if (b.deliveryId !== undefined) {
    if (!isValidDeliveryId(b.deliveryId))
      return {
        ok: false,
        error: `deliveryId must be a non-empty printable ASCII string with no spaces, at most ${DELIVERY_ID_MAX} characters`,
      }
    if (!isUserMessageInput(b.input as AgentRequestBody["input"]))
      return {
        ok: false,
        error: "deliveryId requires a user message input (text, content parts or a core.user_message draft)",
      }
  }
  return { ok: true, body: b as AgentRequestBody }
}

/**
 * 网络来的内容片段按白名单重建：非空、只收 text / image / video / audio，每个片段只留该类型的字段（壳字段由服务端定）。
 * 多余字段（如 actor）因此不可能进到循环、改变它对 input 的判别；不合规返回 undefined。
 * 图片两种形态（2026-11-24 媒体引用方案）：内联（mime + data）或引用（mime + blobId，形状直接调 core 的真源 `isImageRef`：
 * blobId 非空且 ≤ 128 字符），`data` 与 `blobId` 并存即拒；引用的归属在 `rejectImageRefs` 另判。两种形态的 mime 都直接调
 * core 的白名单 `isSupportedImageMime`（jpeg / png / gif / webp）：厂商不收的类型一旦进日志，之后每轮整段回放都 400、会话卡死。
 * video / audio 的形状规则与 core `isContentPart` 同口径（mime 以 "video/" / "audio/" 开头、durationSec 缺省或有限正数）；
 * server 不依赖 core 内部判定，两份实现靠跨包用例锁住（同一组坏形状两边都拒）。tool_reference 不收（网络边界不能替模型点亮工具）
 */
function rebuildContentParts(x: unknown): ContentPart[] | undefined {
  if (!Array.isArray(x) || x.length === 0) return undefined
  const out: ContentPart[] = []
  for (const p of x) {
    if (typeof p !== "object" || p === null) return undefined
    const part = p as {
      type?: unknown
      text?: unknown
      mime?: unknown
      data?: unknown
      blobId?: unknown
      durationSec?: unknown
    }
    if (part.type === "text" && typeof part.text === "string") out.push({ type: "text", text: part.text })
    else if (part.type === "image" && part.blobId !== undefined) {
      const ref = { type: "image" as const, mime: part.mime, blobId: part.blobId }
      if (part.data !== undefined || !isSupportedImageMime(part.mime) || !isImageRef(ref)) return undefined
      out.push(ref)
    } else if (part.type === "image" && isSupportedImageMime(part.mime) && typeof part.data === "string")
      out.push({ type: "image", mime: part.mime as string, data: part.data })
    else if (
      (part.type === "video" || part.type === "audio") &&
      typeof part.mime === "string" &&
      part.mime.startsWith(`${part.type}/`) &&
      typeof part.data === "string"
    ) {
      const d = part.durationSec
      if (d !== undefined && !(typeof d === "number" && Number.isFinite(d) && d > 0)) return undefined
      out.push({
        type: part.type,
        mime: part.mime,
        data: part.data,
        ...(d !== undefined ? { durationSec: d } : {}),
      })
    } else return undefined
  }
  return out
}

/**
 * 用户消息形态的 input → 一条服务端重建的 `core.user_message` 草稿；普通路径与投递分支共用这一份。
 * 壳字段（actor / trust / provenance）一律服务端定：给了 deliveryId 才带 `provenance: { source: USER_DELIVERY_SOURCE, ref }`。
 * 草稿的 content 按白名单重建，不合规返回 undefined（调用方回 400）
 */
function userMessageDraft(
  input: NonNullable<AgentRequestBody["input"]>,
  deliveryId?: string,
): EventDraft | undefined {
  let content: ContentPart[] | undefined
  if (typeof input === "string") content = [{ type: "text", text: input }]
  else if (Array.isArray(input)) content = rebuildContentParts(input)
  else content = rebuildContentParts(((input as EventDraft).payload as { content?: unknown } | null)?.content)
  if (!content) return undefined
  return {
    type: "core.user_message",
    actor: "user",
    ...(deliveryId !== undefined ? { provenance: { source: USER_DELIVERY_SOURCE, ref: deliveryId } } : {}),
    payload: { content },
  }
}

const BAD_USER_MESSAGE = "content of user_message must be a non-empty array of content parts"

/** 将要写进日志的 input 里的内容片段（用户消息或客户端工具结果的 content）；字符串与没有内容的为空 */
function inputParts(input: LoopConfig["input"]): readonly ContentPart[] {
  if (input === undefined || typeof input === "string") return []
  if (Array.isArray(input)) return input as ContentPart[]
  const content = ((input as EventDraft).payload as { content?: unknown } | null)?.content
  return Array.isArray(content) ? (content as ContentPart[]) : []
}

type InputCheck =
  | { ok: true; input: LoopConfig["input"] }
  | { ok: false; status: 400 | 409; error: string; message: string }

/**
 * 客户端送来的 `input` 草稿只放行两种，且壳字段（actor / trust / provenance）一律由服务端定、不信客户端给的：
 * - `core.user_message`：用户说话（actor=user）
 * - `core.tool_result`：给**客户端工具**的 pending 调用回填结果（actor=tool，name 取自 tool_call）
 * 其余类型一律 400 —— 一条伪造的 approval_decision(approved=true) 就能让 pending 调用免审批执行，伪造的 system_note 带
 * system 信任、伪造的 compaction 能把历史藏起来。循环层的 `inputDrafts` 还有第二道白名单，这里是面向网络的第一道。
 * 数组 input 在 parseBody 里已重建成内容片段，这里原样放行；草稿数组不经 HTTP（刻意不对称）。
 */
function checkInput(
  raw: AgentRequestBody["input"],
  timeline: readonly Event[],
  pending: readonly ToolCallEvent[],
  tools: readonly Tool[],
): InputCheck {
  if (raw === undefined || typeof raw === "string" || Array.isArray(raw)) return { ok: true, input: raw }
  const draft = raw as EventDraft
  const payload = (draft.payload ?? {}) as Record<string, unknown>
  if (draft.type === "core.user_message") {
    const rebuilt = userMessageDraft(draft)
    if (!rebuilt) return { ok: false, status: 400, error: "bad_request", message: BAD_USER_MESSAGE }
    return { ok: true, input: rebuilt }
  }
  if (draft.type === "core.tool_result") {
    const call = pending.find((c) => c.payload.toolCallId === payload.toolCallId)
    if (!call) {
      return {
        ok: false,
        status: 409,
        error: "unknown_tool_call",
        message: `the call ${String(payload.toolCallId)} being filled in is not pending`,
      }
    }
    const tool = tools.find((t) => t.name === call.payload.name)
    if (!tool || (tool.execute && tool.side !== "client")) {
      return {
        ok: false,
        status: 400,
        error: "bad_request",
        message: `only client-side tool results can be filled in; ${call.payload.name} runs on the server`,
      }
    }
    // 客户端工具也要审批时，先有结论才轮到客户端执行；在等审批时直接回填结果会绕过审批（结论只能经 decisions 交，
    // authorizeSession 才看得见）。"在等审批"的判定与循环暂停时同一口径：core awaitingOf
    if (awaitingOf({ timeline, pending: [call], tools })[0]?.kind === "approval") {
      return {
        ok: false,
        status: 409,
        error: "approval_pending",
        message: `the call ${call.payload.toolCallId} is waiting for approval; send a decision before filling in its result`,
      }
    }
    // 宿主中止后没走过判定的调用不收回填（全库审查 #38），判据见 clientCallsJudged
    if (!clientCallsJudged(timeline)) {
      return {
        ok: false,
        status: 409,
        error: "call_not_evaluated",
        message: `the call ${call.payload.toolCallId} has not been evaluated since the last run was interrupted; resume the session without input first, then fill in its result`,
      }
    }
    const content = rebuildContentParts(payload.content)
    if (!content)
      return {
        ok: false,
        status: 400,
        error: "bad_request",
        message: "content of tool_result must be a non-empty array of content parts",
      }
    return {
      ok: true,
      input: {
        type: "core.tool_result",
        actor: "tool",
        parentId: call.id,
        provenance: { source: call.payload.name, ref: "client" },
        payload: {
          toolCallId: call.payload.toolCallId,
          name: call.payload.name,
          content,
          isError: payload.isError === true,
        },
      },
    }
  }
  return {
    ok: false,
    status: 400,
    error: "bad_request",
    message: `input drafts accept only core.user_message or a core.tool_result for a client-side tool, got ${String(draft.type)}`,
  }
}

/**
 * pending 的客户端工具调用是否都已过判定（beforeTool、校验、审批都走过、被循环挂起等宿主），即客户端此刻可以回填。
 *
 * 时间线不记"挂起"这一步，所以从暂停的形状反推：会话最后一条 run 标记是一条**非停止、不带 note** 的 run_paused。
 * core `pauseDetailOf` 的契约是 note 在且仅在本次中断里有 budget / host 那条时写；宿主中止（断线 `onDisconnect: "abort"`、
 * 丢租约）一律带 host 那条——而中止后批里排在后面的调用、模型回复被掐断时的整批调用都没走判定，留作 pending 也没有
 * approval_request，awaitingOf 照样判 client_tool。此时放行回填就绕过了审批与审批人那道 authorizeSession（全库审查 #38）。
 * 没有这样的暂停（中止、预算 / Socket 暂停、error、起步没收尾）一律当没判定过（fail-closed）：客户端先不带 input 续跑一次，
 * 循环补跑 pending 时重新判定（需审批的落 approval_request，其余挂起成不带 note 的暂停，不调模型），再回填。
 * 代价只是预算 / Socket 暂停时同批挂起的客户端工具多这一趟。已知缺口：写 note 之前的老版本中止暂停不带 note，照旧放行
 */
function clientCallsJudged(timeline: readonly Event[]): boolean {
  const marker = lastRunMarker(timeline)
  if (marker?.type !== "core.run_paused") return false
  const payload = marker.payload as { note?: unknown; stopped?: unknown } | null | undefined
  return payload?.note === undefined && payload?.stopped === undefined
}

/** 从 Last-Event-ID 头或 query 取 lastSeq；头是重连时浏览器自动带的、更新，优先 */
function lastSeqOf(request: Request, url: URL): number | string {
  const raw = request.headers.get("last-event-id") ?? url.searchParams.get("lastSeq")
  if (raw === null || raw === "") return 0
  const n = Number(raw)
  return isNonNegativeInt(n) ? n : "lastSeq must be a non-negative integer"
}

/** 报错与告警里展示任意抛出值 */
function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/** submit 入参报错里展示一个值：字符串加引号、null 写 null、其余写 typeof */
function describeValue(v: unknown): string {
  if (typeof v === "string") return JSON.stringify(v)
  if (v === null) return "null"
  return typeof v
}

const MARKER_SET: ReadonlySet<string> = new Set(RUN_MARKER_TYPES)

const WAKE_POLICIES: ReadonlySet<unknown> = new Set<WakePolicy>(["auto", "always", "never"])

/** 名额 signal 的三态：没中止 / 用户停止（core isStopped）/ 其它中止 */
function signalOf(signal: AbortSignal): SlotSignal {
  if (!signal.aborted) return "live"
  return isStopped(signal) ? "stopped" : "aborted"
}

/** 名额第一次判定的结论（submit 发起方据此决定返回什么）；读日志失败时带 error */
type FirstDecision = { action: SlotAction; error?: unknown }

/**
 * 旁路观测（`HandlerOptions.onEvent`）的观测器，每个名额一个：把名额里每段追加的事件依次交给钩子，不改事件、不挡 run。
 *
 * - **先 yield 再调钩子**：yield 出去的事件由 `ActiveRun.drive` 广播给 SSE 订阅者，钩子在那之后才跑，SSE 时延不受观测者影响。
 * - **异步返回值按事件顺序串成一条链**，但拉下一条事件不等它——观测是旁路，宿主的日志服务慢不该拖慢模型。
 * - **按段等链**：`observe` 包一段（一段 core run 或一次落盘），段结束时 `finally` 里等这段的整条链。于是名额每次判定发生时，
 *   这个名额此前的钩子已全部跑完；最后一次判定之后到名额结束之间没有任何宿主代码在跑——submit 在那里等名额让出不会与钩子互等。
 *   生成器返回之后 `drive` 才 `finish`，所以 result 帧与 `run.done` 都排在最后一次观测之后，`waitUntil(run.done)` 覆盖得到。
 * - **钩子出错一律不上抛**：throw（同步）与 reject（异步）都进同一个 catch，经 `warn` 报出，每个名额只报一次。
 *
 * 为什么包在生成器外面而不是塞进 `runLoop`：runLoop 是可整个复制的普通生成器，观测本就是"消费者拿到每条 yield"这件事；
 * 进程内 `agent.run()` 的宿主 `for await` 就是观测，只有 handler 驱动的名额的消费者是 handler 自己，才需要这个口子。
 * onEvent 没配时 observe 原样转发
 */
interface SlotObserver {
  observe<R>(gen: AsyncGenerator<Event, R>): AsyncGenerator<Event, R>
}

/** 名额：`RunRegistry` 里一个会话的登记项与它的信箱、观测器、判定状态（方案 4.3） */
interface Slot {
  run: ActiveRun
  box: Mailbox
  sessionId: string
  principal: Principal | undefined
  origin: SlotOrigin
  observer: SlotObserver
  /** submit 占的名额第一次起 core run 时配置 HTTP 收件（HTTP / 停止收尾名额在开箱时已配置，这里为 undefined） */
  httpOnFirstRun?: { acceptsHttp: boolean; starterId: string | undefined } | undefined
  /** 第一段（HTTP 发起者的那段）的 runLoop 已返回：之后发起者断线不再中止名额 */
  firstDone: boolean
  /** 本名额已处理过停止（收尾段跑过，或判定时无须再记） */
  stopSettled: boolean
  /** 本名额在停止生效时或之后落过盘 */
  flushedUnderStop: boolean
  /** 名额第一次判定时调一次（submit 发起方据此决定返回什么） */
  onFirstDecision?: ((first: FirstDecision) => void) | undefined
}

/** 调一次 slot.onFirstDecision 并置 undefined */
function fireFirst(slot: Slot, action: SlotAction, error?: unknown): void {
  const fn = slot.onFirstDecision
  if (fn === undefined) return
  slot.onFirstDecision = undefined
  fn(error !== undefined ? { action, error } : { action })
}

/** 包一个生成器：它 return 的那一刻（在外层观测器等钩子链之前）同步调 fn */
async function* onReturn<R>(gen: AsyncGenerator<Event, R>, fn: () => void): AsyncGenerator<Event, R> {
  while (true) {
    const step = await gen.next()
    if (step.done) {
      fn()
      return step.value
    }
    yield step.value
  }
}

interface StreamPlan {
  sessionId: string
  fromSeq: number
  log: EventLog
  /** 本流要挂的 run；无则补发完即结束 */
  run?: ActiveRun
  /** 补发完成后才开始跑（POST 路径），保证实时事件都排在补发之后 */
  begin?: () => void
  /** 本连接是 run 的发起者：断开时按 onDisconnect 处理 */
  starter: boolean
  /** 发起者断开且 onDisconnect 为 "abort" 时调（只在第一段 runLoop 返回前中止名额） */
  onStarterDisconnect?: () => void
}

/**
 * 名额 → 它的信箱（每个名额一个，`mailboxFor` 按需建）。**模块级**而不是每个 handler 一份（AdRate 建议 7）：
 * 能拿到这个 ActiveRun 的（共用同一个 `runs` 的任一 handler）就能投递，与停止请求同一条路——按会话装配工具、
 * 每个请求新建 handler 的宿主靠这个。WeakMap 而不挂在 ActiveRun 上：ActiveRun 是公开形状、宿主自定义登记表也会构造它；
 * 以对象同一性为键，不共用 `runs` 的 handler 根本拿不到别人的 ActiveRun，不会串。
 * 进程里装了两份本包时各有一张表：HTTP 投递查不到就落回 409（安全）；submit 进到另一份建的信箱没人处理，到名额结束才得到 false。
 * HTTP `deliver` 与 `handleStop` 只 `get`、不新建
 */
const mailboxes = new WeakMap<ActiveRun, Mailbox>()

/** 取名额的信箱，没有就新建、登记名额结束即关箱，同步完成 */
function mailboxFor(run: ActiveRun): Mailbox {
  const existing = mailboxes.get(run)
  if (existing !== undefined) return existing
  const box = new Mailbox()
  mailboxes.set(run, box)
  run.onFinish(() => box.close())
  return box
}

/** 补发器的依赖：`createAgentHandler` 与 `createReadHandler` 各按自己的选项填，补发、实时推、鉴权只有这一份实现 */
interface StreamerDeps {
  log: EventLog
  registry: EventSchemaRegistry
  runs: RunRegistry
  makeEncoder: StreamEncoderFactory
  heartbeatMs: number
  /** 只对发起者的流有意义；只读 handler 没有发起者，填什么都不生效 */
  onDisconnect: "continue" | "abort"
  authorizeSession: HandlerOptions["authorizeSession"]
}

/**
 * 补发 + 实时推 + 会话级鉴权 + GET 处理（OPT-261124-3 从 `createAgentHandler` 抽出）：GET 只读日志、挂本进程登记表里的名额，
 * 用不到模型与降级层，所以只读 handler 与完整 handler 共用这一份，GET 行为两边逐字一致
 */
function createStreamer(deps: StreamerDeps) {
  const { log, registry, runs, makeEncoder, heartbeatMs, onDisconnect } = deps

  /**
   * 补发结束时可交给客户端的续跑状态（AdRate 建议 8）：看**本流截至 endSeq 的最后一条 run 标记**，是带状态的 run_paused 就给。
   * 末尾跟着 run 之外的事件（落盘的投递、宿主追加的 ext.*）也给——`validateResume` 只拒"日志落后于状态"与 pending 对不上，
   * 终结标记之后的 run 外消息不改 pending；新 run 一起步就写 tools_bound，最后一条标记随之变了。状态仍是暂停那一刻签的，不在这里重算。
   * - knownMarker：本流补发与实时转发途中记下的最后一条标记（已过注册表）；为空且本流从 seq 1 起补发过 → 不给；
   *   为空且没从头补发：从末尾往前读 `tail(n)`（n 从 32 起翻倍），只认 seq ≤ endSeq 的标记，找到或读到会话开头即止。
   * - tail 读出的 run_paused 只对这一条过注册表（SchemaError 当不给）；末尾的 run 外事件（含未登记的 ext.*）不读，不会因此变成 error 帧。
   * - **最后**再取一次日志末尾：末尾 seq 不等于 endSeq（补发之后又落了事件）就不给，end 的 lastSeq 与 state 永远说同一刻。
   * 已知窗口：起步即中止的停止收尾 run 不写 tools_bound，收尾 pending 的结果与 run_paused(stopped) 是两次 append；两次之间到达的
   * GET 拿到的是上一条等审批暂停的状态，用它续跑会被 pending_mismatch 拒（安全一侧）。判据只走 core 的 `pausedStateOf`
   */
  async function resumableTailState(
    sessionId: string,
    endSeq: number,
    knownMarker: Event | undefined,
    coveredFromStart: boolean,
  ): Promise<SerializedRunState | undefined> {
    let marker = knownMarker
    let fromTail = false
    if (marker === undefined) {
      if (coveredFromStart || endSeq < 1) return undefined
      for (let n = 32; ; n *= 2) {
        const rows = await log.tail(sessionId, n)
        for (let i = rows.length - 1; i >= 0; i--) {
          const row = rows[i]
          if (row !== undefined && row.seq <= endSeq && MARKER_SET.has(row.type)) {
            marker = row
            break
          }
        }
        if (marker !== undefined || rows.length < n) break
      }
      fromTail = true
    }
    if (marker?.type !== "core.run_paused") return undefined
    let state: SerializedRunState | undefined
    if (fromTail) {
      try {
        state = pausedStateOf(registry.read(marker))
      } catch (err) {
        if (err instanceof SchemaError) return undefined
        throw err
      }
    } else state = pausedStateOf(marker)
    if (state === undefined) return undefined
    const tail = (await log.tail(sessionId, 1))[0]
    if (tail === undefined || tail.seq !== endSeq) return undefined
    return state
  }

  /** 组装 SSE 响应。补发 + （可选）实时推，全部在 ReadableStream 内部异步进行，Response 立刻返回 */
  function openStream(plan: StreamPlan): Response {
    const encode: StreamEncoder = makeEncoder()
    const textEncoder = new TextEncoder()
    let closed = false
    let begun = false
    let heartbeat: ReturnType<typeof setInterval> | undefined
    let sub: Channel<RunSignal> | undefined

    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        const write = (text: string) => {
          if (closed) return
          controller.enqueue(textEncoder.encode(text))
        }
        const emit = (item: StreamItem) => {
          for (const frame of encode(item)) write(encodeSseFrame(frame))
        }
        const close = () => {
          if (closed) return
          closed = true
          cleanup()
          try {
            controller.close()
          } catch {
            // 客户端已断开时 close 会抛，忽略
          }
        }
        const cleanup = () => {
          if (heartbeat !== undefined) clearInterval(heartbeat)
          if (sub !== undefined && plan.run !== undefined) plan.run.unsubscribe(sub)
        }
        if (heartbeatMs > 0) heartbeat = setInterval(() => write(SSE_HEARTBEAT), heartbeatMs)

        const pump = async () => {
          // 先订阅再补发：补发期间 run 推出的事件先攒在队列里，补发完按 seq 去重
          if (plan.run !== undefined) sub = plan.run.subscribe()
          // 客户端报的 lastSeq 若超过日志末尾（换了会话、存储被清），钳到末尾：否则之后的实时事件会被当成"已补发过"静默丢掉
          const tailSeq = (await log.tail(plan.sessionId, 1))[0]?.seq ?? 0
          const fromSeq = Math.min(plan.fromSeq, tailSeq + 1)
          emit({ kind: "start", sessionId: plan.sessionId, fromSeq, live: plan.run !== undefined })

          let maxSeq = fromSeq - 1
          /** 本流见过的最后一条 run 标记（补发与实时转发都记）；补发结束帧按它给续跑状态 */
          let knownMarker: Event | undefined
          const coveredFromStart = fromSeq === 1
          for await (const e of readEvents(log, plan.sessionId, { registry, fromSeq })) {
            if (closed) break
            emit({ kind: "event", event: e, replay: true })
            maxSeq = e.seq
            if (MARKER_SET.has(e.type)) knownMarker = e
          }
          /** end 帧（只补发，或名额一段 core run 都没跑就结束）：带本流截至 maxSeq 的续跑状态 */
          const finishWithEnd = async () => {
            const state = closed
              ? undefined
              : await resumableTailState(plan.sessionId, maxSeq, knownMarker, coveredFromStart)
            emit({ kind: "end", sessionId: plan.sessionId, lastSeq: maxSeq, ...(state ? { state } : {}) })
            close()
          }
          if (plan.run === undefined || sub === undefined) {
            await finishWithEnd()
            return
          }
          // run 是 POST 到达时就决定要跑的：补发期间客户端走了也照样开跑（onDisconnect 决定是否随即中止）
          begun = true
          plan.begin?.()
          if (closed) return

          // 增量闸门：关着时丢增量，任一事件信号到达即打开。中途挂上的流（非发起者）起步就关着——
          // 挂上那一刻模型可能正流到块中间，前半截的增量本流没收到，转发后半截会让客户端拿到截断的块；
          // 降级层整次响应流完才提交，所以下一个事件信号之后的增量必定属于新的一次响应，从头完整
          let dropDeltas = !plan.starter
          /** 转发一个信号："more" 继续，"close" 已发最终帧，"end" 名额没跑 core run 就结束（交给 finishWithEnd 异步收尾） */
          const forward = (sig: RunSignal): "more" | "close" | "end" => {
            switch (sig.kind) {
              case "event":
                dropDeltas = false
                // 补发时已经从日志读到的事件不再推第二遍
                if (sig.event.seq > maxSeq) {
                  emit({ kind: "event", event: sig.event, replay: false })
                  maxSeq = sig.event.seq
                  if (MARKER_SET.has(sig.event.type)) knownMarker = sig.event
                }
                return "more"
              case "delta":
                if (!dropDeltas) emit({ kind: "delta", delta: sig.delta })
                return "more"
              case "result":
                emit({ kind: "result", result: sig.result })
                return "close"
              case "end":
                return "end"
              case "error":
                emit({ kind: "error", code: sig.code, message: sig.message })
                return "close"
            }
          }
          // 补发期间攒下的：事件去重后推，增量丢弃并关上闸门——丢掉的是某个块的前半截，
          // 同一块随后的增量也不能转发（块的完整内容随下一个事件到达）
          for (const sig of sub.drain()) {
            if (sig.kind === "delta") {
              dropDeltas = true
              continue
            }
            const step = forward(sig)
            if (step === "end") {
              await finishWithEnd()
              return
            }
            if (step === "close") {
              close()
              return
            }
          }
          for await (const sig of sub) {
            if (closed) return
            const step = forward(sig)
            if (step === "end") {
              await finishWithEnd()
              return
            }
            if (step === "close") break
          }
          close()
        }

        pump().catch((err: unknown) => {
          // 补发读日志失败等：告知客户端后关闭。run 已开始则继续在后台跑；还没开始的名额要还回去，否则会话永久 409
          const code =
            typeof err === "object" && err !== null && "code" in err && typeof err.code === "string"
              ? err.code
              : "internal"
          const message = err instanceof Error ? err.message : String(err)
          emit({ kind: "error", code, message })
          close()
          if (plan.starter && plan.run !== undefined && !begun) plan.run.abandon(code, message)
        })
      },
      cancel() {
        // 客户端断开
        closed = true
        if (heartbeat !== undefined) clearInterval(heartbeat)
        if (sub !== undefined && plan.run !== undefined) plan.run.unsubscribe(sub)
        // 发起者断开：abort 模式下只在第一段 runLoop 返回前中止名额（还没开跑也没关系，runLoop 拿到的是已中止的 signal → paused(host)）；
        // 发起者那段跑完之后断开，不中止宿主投递触发的续跑
        if (plan.starter && plan.run !== undefined && onDisconnect === "abort") plan.onStarterDisconnect?.()
      },
    })

    return new Response(body, { status: 200, headers: { ...SSE_HEADERS, [SESSION_HEADER]: plan.sessionId } })
  }

  /**
   * 跑一次会话级鉴权。返回 Response 表示"到此为止，把它回给客户端"；返回 undefined 表示放行。
   *
   * fail-closed：**只有钩子显式返回 true 才放行**，false 与 undefined（宿主漏写 return）一律拒。
   * 拒绝一律 404 而不是 403：403 等于确认"这条会话存在，只是你不能看"（与 blob 授权同一规则）。
   */
  async function denyBySessionAuthz(input: SessionAuthzInput): Promise<Response | undefined> {
    if (deps.authorizeSession === undefined) return undefined
    let allowed: boolean | undefined
    try {
      allowed = await deps.authorizeSession(input)
    } catch (err) {
      if (err instanceof Response) return err
      throw err
    }
    if (allowed !== true) return json(404, { error: "not_found", message: "session not found" })
    return undefined
  }

  async function handleGet(request: Request, url: URL, principal: Principal | undefined): Promise<Response> {
    const sessionId = url.searchParams.get("sessionId")
    if (sessionId === null || sessionId === "")
      return json(400, { error: "bad_request", message: "missing sessionId" })
    // query 来的 sessionId 同样是客户端输入，越界字符会让回写响应头时抛 TypeError
    if (!isValidSessionId(sessionId))
      return json(400, {
        error: "bad_request",
        message: "sessionId must be a non-empty printable ASCII string with no spaces",
      })
    // 读日志之前先问归属：GET 拿到 sessionId 就能补发整条时间线，这里是唯一的关口
    const denied = await denyBySessionAuthz({
      sessionId,
      principal,
      request,
      method: "GET",
      isNew: false,
      decisions: NO_DECISIONS,
    })
    if (denied !== undefined) return denied
    const lastSeq = lastSeqOf(request, url)
    if (typeof lastSeq === "string") return json(400, { error: "bad_request", message: lastSeq })
    const run = runs.get(sessionId)
    return openStream({
      sessionId,
      fromSeq: lastSeq + 1,
      log,
      ...(run !== undefined ? { run } : {}),
      starter: false,
    })
  }

  return { openStream, denyBySessionAuthz, handleGet }
}

export function createAgentHandler(
  definition: AgentDefinition,
  options: HandlerOptions = {},
): AgentHandlerWithSubmit {
  const agent = withoutPerRunFields(definition)
  const makeEncoder: StreamEncoderFactory = options.encode ?? (() => rawEncoder)
  const deltas = options.deltas ?? true
  const onDisconnect = options.onDisconnect ?? "continue"
  const heartbeatMs = options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS
  const maxBodyBytes = resolveMaxBodyBytes(options.maxBodyBytes)
  const newSessionId = options.newSessionId ?? (() => uuidv7())
  const runs: RunRegistry = options.runs ?? new InMemoryRunRegistry()
  const warn = options.warn ?? ((message: string) => console.warn(message))
  const { log } = agent
  // 补发与预校验读日志都经注册表升级（P9），与循环看到的形状一致；宿主有 ext.* 事件时在 definition 里给自己的注册表
  const registry = agent.registry ?? createCoreRegistry()
  /**
   * 图片引用的预校验（媒体引用方案）：与循环同一个 `checkImageRefs`，直接收内容片段。没有图片引用时返回 ok、不读日志、不碰存储。
   * 只把 BlobStore 抛的错包成 storage；读日志的失败（含注册表拒读）原样上抛。HTTP 与 submit 共用
   */
  async function imageRefProblem(
    sessionId: string,
    parts: readonly ContentPart[],
  ): Promise<{ kind: "ok" } | { kind: "problem"; message: string } | { kind: "storage"; error: unknown }> {
    if (!parts.some(isImageRef)) return { kind: "ok" }
    const timeline = await readTimeline(log, sessionId, { registry })
    let problem: string | undefined
    try {
      // 只读元信息（存储有 stat 时不下载字节）；最终裁决在循环里按 get 做，与发给厂商的字节同一次读取
      problem = await checkImageRefs(parts, {
        sessionId,
        blobs: agent.blobs,
        timeline,
        cache: new Map(),
        metaOnly: true,
      })
    } catch (error) {
      return { kind: "storage", error }
    }
    return problem === undefined ? { kind: "ok" } : { kind: "problem", message: problem }
  }

  /**
   * 图片引用的 HTTP 预校验：在 `deliver` 与 `runs.create` 之前做——不做的话片段数组形 input 只能拿到 200 + error 帧，
   * 进行中投递会先回 202、再让正在跑的 run 以 error 结束。
   * 不合规回 400（文案与循环四入口逐字相同，越权当不存在）；存储自己抛错回 503（不知道合不合规，不是客户端的错）。
   * 读日志的失败照其它路径原样抛；循环内的校验保留为第二道。返回 undefined 即放行
   */
  async function rejectImageRefs(
    sessionId: string,
    input: LoopConfig["input"],
  ): Promise<Response | undefined> {
    const checked = await imageRefProblem(sessionId, inputParts(input))
    if (checked.kind === "storage") {
      warn(
        `[reins/server] Checking image references failed (session ${sessionId}): ${messageOf(checked.error)}`,
      )
      return json(503, {
        error: "storage_unavailable",
        message: "could not read a referenced blob; try again later",
      })
    }
    return checked.kind === "problem"
      ? json(400, { error: "bad_request", message: checked.message })
      : undefined
  }

  /**
   * 进行中投递（midRunInput）：能入箱就回 202 / 429，不能（没有本进程的名额、信箱不收 HTTP、箱已关、名额已中止、
   * 投递者不是发起人）返回 undefined，调用方落回普通路径——那里该 409 的照旧 409、名额恰好结束的起新 run。
   * 信箱每个名额都有，所以必须显式判 `acceptsHttp`（名额发起方开了 midRunInput；submit 占的名额在第一次起 core run 时才配置）。
   *
   * **整个函数同步**：从 `runs.get` 到入箱之间有 await 的话，run 可能在空隙里结束，消息就入了一个已关的箱、回了 202 却必丢。
   */
  function deliver(
    sessionId: string,
    deliveryId: string,
    draft: EventDraft,
    principal: Principal | undefined,
  ): Response | undefined {
    const active = runs.get(sessionId)
    if (active === undefined) return undefined
    const box = mailboxes.get(active)
    if (box === undefined || !box.acceptsHttp || box.closed || active.controller.signal.aborted)
      return undefined
    // 发起人校验：run 的 principal 起步时定死、工具拿到的是它；别的主事人的话不能以发起人身份被执行（匿名两边都是 undefined）
    if (box.starterId !== principal?.id) return undefined
    if (box.offer(deliveryId, draft) === "full") {
      return json(
        429,
        {
          error: "mailbox_full",
          message: `the run in session ${sessionId} already holds ${MAILBOX_LIMIT} undelivered messages; retry after some are written`,
        },
        { [SESSION_HEADER]: sessionId },
      )
    }
    const queued: QueuedResponse = { status: "queued", sessionId, deliveryId }
    return json(202, queued, { [SESSION_HEADER]: sessionId })
  }

  const { openStream, denyBySessionAuthz, handleGet } = createStreamer({
    log,
    registry,
    runs,
    makeEncoder,
    heartbeatMs,
    onDisconnect,
    authorizeSession: options.authorizeSession,
  })

  async function handlePost(
    request: Request,
    ctx: HandlerContext | undefined,
    principal: Principal | undefined,
  ): Promise<Response> {
    // 先按字节上限读满（H7），再解析：超限回 413、不解析；读流出错与解析失败同口径 400
    let raw: unknown
    try {
      const text = await readBodyText(request, maxBodyBytes)
      if (text === TOO_LARGE) {
        return json(413, {
          error: "payload_too_large",
          message: `request body exceeds the limit of ${maxBodyBytes} bytes`,
        })
      }
      raw = JSON.parse(text)
    } catch {
      return json(400, { error: "bad_request", message: "request body is not valid JSON" })
    }
    const parsed = parseBody(raw)
    if (!parsed.ok) return json(400, { error: "bad_request", message: parsed.error })
    const body = parsed.body
    if (body.stop === true && body.sessionId !== undefined)
      return handleStop(request, ctx, principal, body.sessionId)
    const sessionId = body.sessionId ?? newSessionId()
    // 归属判定放在 readTimeline / validateResume 之前：那些已经在读这条会话的日志了
    const denied = await denyBySessionAuthz({
      sessionId,
      principal,
      request,
      method: "POST",
      isNew: body.sessionId === undefined,
      // 冻结的副本：钩子改它不影响 run 与日志里的审计字段（与 NO_DECISIONS 同理）
      decisions:
        body.decisions === undefined
          ? NO_DECISIONS
          : Object.freeze(body.decisions.map((d) => Object.freeze({ ...d }))),
    })
    if (denied !== undefined) return denied

    /** 投递分支已校验过同一批图片引用（落回普通路径时不再读第二遍） */
    let imageRefsChecked = false
    // ---- 进行中投递（midRunInput）：只带用户消息、不带 resume / decisions 的续聊才可能入箱 ----
    // 鉴权、JSON 解析、草稿重建都在这之前做完；deliver 内部从 runs.get 到入箱全同步。内容不合规先 400（与普通路径同一顺序）
    if (
      options.midRunInput === true &&
      body.sessionId !== undefined &&
      body.resume === undefined &&
      body.decisions === undefined &&
      isUserMessageInput(body.input)
    ) {
      const deliveryId = body.deliveryId ?? uuidv7()
      const draft = userMessageDraft(body.input, deliveryId)
      if (!draft) return json(400, { error: "bad_request", message: BAD_USER_MESSAGE })
      // 图片引用先校验再入箱：入了箱就回 202，不合规只能让正在跑的 run 以 error 结束
      const rejected = await rejectImageRefs(sessionId, draft)
      if (rejected !== undefined) return rejected
      imageRefsChecked = true
      const delivered = deliver(sessionId, deliveryId, draft, principal)
      if (delivered !== undefined) return delivered
    }

    const fromSeq = (body.lastSeq ?? 0) + 1
    const inputIsDraft =
      body.input !== undefined && typeof body.input !== "string" && !Array.isArray(body.input)

    // 恢复参数与事件草稿先在这里校验一遍，能给出 4xx 而不是 200 + error 帧；循环内部还会再校验一次（fail-closed 不靠这里）
    let input: LoopConfig["input"] = body.input
    if (
      body.resume !== undefined ||
      (body.decisions !== undefined && body.decisions.length > 0) ||
      inputIsDraft
    ) {
      try {
        const timeline = await readTimeline(log, sessionId, { registry })
        // 与下面 begin() 交给 runLoop 的配置同一组输入：Socket 可按 setup.principal 决定带哪些工具，
        // 漏传 principal 会算出另一张工具表，合法续跑被判配置漂移（409）、客户端工具回填被当成服务端工具拒掉
        const contributions = await resolveSocketContributions({
          ...agent,
          ...(principal !== undefined ? { principal } : {}),
        })
        if (body.resume !== undefined) {
          await validateResume({
            state: body.resume,
            sessionId,
            timeline,
            // 与 runLoop 起步同一份算法：并入各 Socket 的静态贡献（否则装了 compact / memory 等模块就会误判配置漂移）
            configHash: await computeConfigHash({ model: agent.model, ...contributions }),
            // D4：与 runLoop 同口径——只比模型与 pending 调用的工具定义，取基础工具表
            model: agent.model,
            tools: contributions.tools,
            ...(agent.secret !== undefined ? { secret: agent.secret } : {}),
            ...(agent.allowConfigDrift !== undefined ? { allowConfigDrift: agent.allowConfigDrift } : {}),
          })
        }
        const pending = pendingToolCalls(timeline)
        // 与 runLoop 调同一个真源（core assertDecisionsAwaitApproval）：结论只收正在等审批的调用。
        // 两处一分叉，预批一个没请求过审批的调用就会拿到 200 + error 帧而不是 409（BUG-261125-1）
        assertDecisionsAwaitApproval({ timeline, decisions: body.decisions ?? [] })
        const checked = checkInput(body.input, timeline, pending, contributions.tools)
        if (!checked.ok) return json(checked.status, { error: checked.error, message: checked.message })
        input = checked.input
      } catch (err) {
        if (err instanceof RunStateError) {
          // 本进程正有 run 在写这条会话：预校验读的是一条正在前进的日志（例如另一个窗口已交了同一份结论、工具在跑），
          // 判出的"不在等审批 / pending 对不上"只是表象，如实回 run_in_progress（与 runs.create 撞名额同一形状）。
          // 刻意不分错误码：本进程有 run 在跑时任何 RunStateError（含签名、漂移）都改写成它——这次请求本来就会撞名额，
          // 等 run 结束再交才拿得到对那时日志的真实判定
          if (runs.get(sessionId) !== undefined) {
            const conflict = new RunConflictError(sessionId)
            return json(
              409,
              { error: conflict.code, message: conflict.message },
              { [SESSION_HEADER]: sessionId },
            )
          }
          return json(409, { error: err.code, message: err.message })
        }
        throw err
      }
    }
    // 带 deliveryId 的普通路径：起步 input 换成带 provenance 的重建草稿，客户端对每条消息只用一种送达判据。
    // 不带时 input 原样不动，日志与此前逐字相同。parseBody 已保证此时 input 是用户消息形态
    if (body.deliveryId !== undefined && body.input !== undefined) {
      const draft = userMessageDraft(body.input, body.deliveryId)
      if (!draft) return json(400, { error: "bad_request", message: BAD_USER_MESSAGE })
      input = draft
    }

    // 图片引用在占 run 名额之前校验：不合规 400、一条不写。投递分支落回这里时同一批引用已校验过、不再读一遍：
    // 片段都出自 body.input；日志只 append（"已引用过"只增不减）、blob 写后不改，结论不会变；循环那道照做
    if (!imageRefsChecked) {
      const rejected = await rejectImageRefs(sessionId, input)
      if (rejected !== undefined) return rejected
    }

    let run: ActiveRun
    try {
      // 租约登记表在这里问一次存储；acquire 时存储不可用照常抛（不知道能不能跑就不跑）
      run = await runs.create(sessionId)
    } catch (err) {
      if (err instanceof RunConflictError) {
        return json(409, { error: err.code, message: err.message }, { [SESSION_HEADER]: sessionId })
      }
      throw err
    }
    // 登记到名额之后同步开箱：登记与开箱之间隔着 runs.create 的 await，那个空隙里到达的 HTTP 投递查不到收 HTTP 的信箱、
    // 落回普通路径 409（安全，README 不承诺）；同一空隙里 submit 入箱的草稿在 own 时按本 handler 的注册表复查。
    // 补发期间、begin 之前到达的在第 1 轮拉到，排在起步 input 之后
    const slot = openSlot(run, "http", principal, { sessionId, principal, request, origin: "http" })
    slot.box.configureHttp({
      acceptsHttp: options.midRunInput === true,
      starterId: principal?.id,
      ...(body.deliveryId !== undefined && body.input !== undefined
        ? { startDeliveryId: body.deliveryId }
        : {}),
    })
    // 客户端断开后名额继续；Workers 需要 waitUntil 才不会在响应结束时被回收。宿主的 waitUntil 同步抛也不能留下没人驱动的名额
    callWaitUntil(ctx, run, sessionId)

    const begin = () =>
      void run.drive(
        slotEvents(slot, coreRun(slot, { input, resume: body.resume, decisions: body.decisions })),
      )
    return openStream({
      sessionId,
      fromSeq,
      log,
      run,
      begin,
      starter: true,
      onStarterDisconnect: () => {
        if (!slot.firstDone) run.controller.abort()
      },
    })
  }

  /** 宿主的 waitUntil：同步抛错只 warn，名额照常驱动（fail-open 例外登记表） */
  function callWaitUntil(ctx: HandlerContext | undefined, run: ActiveRun, sessionId: string): void {
    callWaitUntilWith(
      ctx?.waitUntil === undefined ? undefined : (p) => ctx.waitUntil?.(p),
      run.done,
      sessionId,
    )
  }

  // ---- 名额驱动（HTTP POST、停止收尾、submit 三处共用，方案第四节） ----

  /** 每个名额一个观测器；告警每个名额只报一次（见模块级 SlotObserver 注释） */
  function createObserver(input: EventObserverInput): SlotObserver {
    const hook = options.onEvent
    let warned = false
    const report = (event: Event, err: unknown) => {
      if (warned) return
      warned = true
      warn(
        `[reins/server] The onEvent hook threw (session ${input.sessionId}, event #${event.seq} ${event.type}): ${messageOf(err)}. The run is unaffected; further errors while this session is held are not reported.`,
      )
    }
    async function* observedSegment<R>(
      gen: AsyncGenerator<Event, R>,
      fn: NonNullable<HandlerOptions["onEvent"]>,
    ): AsyncGenerator<Event, R> {
      let chain: Promise<void> = Promise.resolve()
      try {
        while (true) {
          const step = await gen.next()
          if (step.done) return step.value
          const event = step.value
          yield event
          chain = chain.then(() => fn(event, input)).catch((err: unknown) => report(event, err))
        }
      } finally {
        await chain
      }
    }
    return {
      observe: <R>(gen: AsyncGenerator<Event, R>) => (hook === undefined ? gen : observedSegment(gen, hook)),
    }
  }

  /** 名额里的一次 runLoop。不包认领（由 segment 包）；extra 三项逐个条件展开进 runLoop 配置 */
  function coreRun(
    slot: Slot,
    extra: {
      input?: LoopConfig["input"] | undefined
      resume?: SerializedRunState | undefined
      decisions?: ApprovalDecisionInput[] | undefined
    },
  ): AsyncGenerator<Event, RunResult> {
    const { run, box, sessionId, principal } = slot
    return runLoop({
      ...agent,
      sessionId,
      signal: run.controller.signal,
      ...(extra.input !== undefined ? { input: extra.input } : {}),
      ...(extra.resume !== undefined ? { resume: extra.resume } : {}),
      ...(extra.decisions !== undefined ? { decisions: extra.decisions } : {}),
      ...(principal !== undefined ? { principal } : {}),
      ...(deltas ? { onDelta: (delta) => run.broadcast({ kind: "delta", delta }) } : {}),
      // 名额里的 run 都从信箱拉（返回空数组时一条不写）。快照不删；写进时间线由 claiming 认领（取出即删会让"拉完发现已中止"的消息凭空消失）。
      // 拉取前按本轮时间线查重：已在时间线里的 submit 草稿落定已写入、不再给
      pullInput: ({ timeline }) => {
        box.settleDelivered(deliveredKeysOf(timeline))
        dropInvalidSubmit(slot)
        return box.snapshot()
      },
    })
  }

  /** 一段 = 观测（按段等钩子链）包着认领 */
  function segment<R>(slot: Slot, gen: AsyncGenerator<Event, R>): AsyncGenerator<Event, R> {
    return slot.observer.observe(claiming(gen, slot.box))
  }

  /**
   * 按本 handler（占名额方）的注册表逐条复查信箱里的 submit 草稿，不过的判失败并 warn。
   * 正常情况下草稿在入箱前已按占名额方的注册表验过，这里是纵深：注册表不一致的宿主草稿不能把整批（含同批 HTTP 投递）拖成 error(input)。
   * 图片引用不在这里复查
   */
  function dropInvalidSubmit(slot: Slot): void {
    for (const { key, draft } of slot.box.pendingSubmit()) {
      try {
        checkPulledDrafts([draft], registry, "submit")
      } catch (err) {
        slot.box.settleFailed([key])
        warn(
          `[reins/server] A submitted draft is not accepted by the handler holding session ${slot.sessionId} and was dropped: ${messageOf(err)}`,
        )
      }
    }
  }

  /** runs.create 之后同步调用：建 / 取信箱、登记占名额方、复查登记到开箱之间别人入箱的 submit 草稿、建 slot */
  function openSlot(
    run: ActiveRun,
    origin: SlotOrigin,
    principal: Principal | undefined,
    observerInput: EventObserverInput,
  ): Slot {
    const box = mailboxFor(run)
    box.own({ origin, registry })
    const slot: Slot = {
      run,
      box,
      sessionId: observerInput.sessionId,
      principal,
      origin,
      observer: createObserver(observerInput),
      firstDone: false,
      stopSettled: false,
      flushedUnderStop: false,
    }
    dropInvalidSubmit(slot)
    return slot
  }

  /**
   * 名额事件流（方案 4.4）：先跑第一段（HTTP 发起者的那段，submit 占的没有），再循环判定——每次判定前读一次时间线、
   * 按认领键查重，交 `decideWake` 定起一段 core run、落盘、补收尾段、判失败或结束。
   * 返回名额里最后一段 core run 的结果；一段都没跑 → undefined → end 帧。
   * 判定循环必然终止：每次判定取走全部叫醒请求；信箱里的草稿在 run / stop 之后的下一次判定必被落盘或判失败；
   * 判 done 只在信箱为空时；起 run 至少要取到一个请求，请求只来自 submit 调用
   */
  async function* slotEvents(
    slot: Slot,
    first?: AsyncGenerator<Event, RunResult>,
  ): AsyncGenerator<Event, RunResult | undefined> {
    try {
      let result: RunResult | undefined
      if (first !== undefined)
        result = yield* segment(
          slot,
          onReturn(first, () => {
            slot.firstDone = true
          }),
        )
      slot.firstDone = true
      for (;;) {
        const stopPending =
          slot.box.hadSubmitWork && isStopped(slot.run.controller.signal) && !slot.stopSettled
        if (!slot.box.hasSubmitWork() && !stopPending) {
          // 同步判定 + 封口，中间无 await：之后到达的 submit 等名额让出再占新名额
          slot.box.stopAcceptingSubmit()
          fireFirst(slot, "done")
          return result
        }
        let timeline: readonly Event[]
        try {
          timeline = await readTimeline(log, slot.sessionId, { registry })
        } catch (err) {
          warn(
            `[reins/server] Reading the timeline to settle submitted drafts failed (session ${slot.sessionId}): ${messageOf(err)}. Queued drafts were not written; resubmit them.`,
          )
          slot.box.settleFailed(slot.box.pendingSubmit().map((p) => p.key))
          slot.box.takeWakeRequests(false)
          // 只在已停止时置位，否则 stopPending 永真、死循环；未停止时信箱已清空，名额随即结束
          if (isStopped(slot.run.controller.signal)) slot.stopSettled = true
          fireFirst(slot, "fail", err)
          continue
        }
        const delivered = deliveredKeysOf(timeline)
        slot.box.settleDelivered(delivered)
        const signal = signalOf(slot.run.controller.signal)
        const action = decideWake({
          timeline,
          registry,
          pending: new Set(slot.box.pendingSubmit().map((p) => p.key)),
          delivered,
          requests: slot.box.takeWakeRequests(signal !== "aborted"),
          signal,
          stopSettled: slot.stopSettled,
          flushedUnderStop: slot.flushedUnderStop,
        })
        fireFirst(slot, action)
        switch (action) {
          case "run":
            if (slot.httpOnFirstRun !== undefined) {
              slot.box.configureHttp(slot.httpOnFirstRun)
              slot.httpOnFirstRun = undefined
            }
            result = yield* segment(slot, coreRun(slot, {}))
            break
          case "stop":
            // signal 已中止：runLoop 走"起步前已中止"路径，只收尾 pending、写 run_paused(stopped)
            result = yield* segment(slot, coreRun(slot, {}))
            slot.stopSettled = true
            break
          case "flush": {
            const wrote = yield* slot.observer.observe(flushSegment(slot, timeline))
            // 真写了事件才算；停止在判定时已生效、或落在落盘途中（含它的钩子期间）都算
            if (wrote && isStopped(slot.run.controller.signal)) slot.flushedUnderStop = true
            break
          }
          case "fail":
            warn(
              `[reins/server] Session ${slot.sessionId} was aborted with submitted drafts still queued; they were not written. Resubmit them.`,
            )
            slot.box.settleFailed(slot.box.pendingSubmit().map((p) => p.key))
            break
          case "done":
            if (signal === "stopped") slot.stopSettled = true
            break
        }
      }
    } catch (err) {
      // 第一段或续跑段的 runLoop 抛错：写过 tools_bound 的会话停在 interrupted，与进程死同一类；照 ActiveRun.drive 现有处理冒成 error 帧
      warn(
        `[reins/server] A run in session ${slot.sessionId} threw; if it had started writing, the session is left interrupted: ${messageOf(err)}`,
      )
      throw err
    }
  }

  /**
   * 落盘：把信箱里的 submit 草稿按到达顺序在 run 之外一次 append。名额期间没有别的写入者，seq 接在刚读的时间线之后
   * （runLoop 之外唯一分配 seq 的地方）。先认领（等待者在钩子跑之前就得到 true）再逐条 yield（经观测器、广播给挂着的流）。
   * 返回是否真写了事件。写入失败只 warn 并判这些草稿失败，不抛：名额里的 core run 已正常结束，结果帧不能因此变成 error。
   * 不复查图片引用：submit 时已对当时的时间线校验过，"本会话引用过"只增不减、blob 写后不改
   */
  async function* flushSegment(slot: Slot, timeline: readonly Event[]): AsyncGenerator<Event, boolean> {
    dropInvalidSubmit(slot)
    const items = slot.box.pendingSubmit()
    if (items.length === 0) return false
    const now = agent.now ?? Date.now
    const newId = agent.newId ?? uuidv7
    let events: Event[]
    try {
      const at = now()
      const last = timeline.at(-1)?.seq ?? 0
      events = items.map((it, i) =>
        createEvent(registry, {
          ...it.draft,
          sessionId: slot.sessionId,
          seq: last + 1 + i,
          at,
          id: newId(at),
        }),
      )
      await log.append(events)
    } catch (err) {
      warn(
        `[reins/server] Writing submitted drafts failed (session ${slot.sessionId}): ${messageOf(err)}. They were not written; resubmit them.`,
      )
      slot.box.settleFailed(items.map((it) => it.key))
      return false
    }
    for (const it of items) slot.box.claim(it.key)
    for (const e of events) yield e
    return true
  }

  // ---- 进程内投递（submit，方案第五节） ----

  /**
   * 宿主代码直接调用的进程内投递：校验（全同步，有图片引用时才 await 一次）→ 进本进程已有名额的信箱（queued），
   * 或自己占名额按第一次判定返回 started / recorded，别的实例占着或存储暂时不可用回 busy。
   * 不经 `principal` / `authorizeSession`：调用者是宿主代码，归属由宿主保证（同 `agent.run`）
   */
  async function submit(input: SubmitInput): Promise<SubmitOutcome> {
    const { sessionId } = input
    // 1～3：壳校验
    if (!isValidSessionId(sessionId))
      throw new RangeError(
        `submit sessionId must be a non-empty printable ASCII string with no spaces, got ${describeValue(sessionId)}`,
      )
    if (!Array.isArray(input.drafts))
      throw new RangeError(
        `submit drafts must be an array of event drafts, got ${describeValue(input.drafts)}`,
      )
    if (input.wake !== undefined && !WAKE_POLICIES.has(input.wake))
      throw new RangeError(`submit wake must be auto, always or never, got ${describeValue(input.wake)}`)
    const wake: WakePolicy = input.wake ?? "auto"
    // 4：JSON 往返复制——存储写入时序列化必抛的值（BigInt、循环引用）提前到入箱前拒，信箱里的草稿与日志同形
    let drafts: EventDraft[]
    try {
      drafts = JSON.parse(JSON.stringify(input.drafts)) as EventDraft[]
    } catch (err) {
      throw new RangeError(
        `submit drafts must be JSON-serializable, got a value that cannot be serialized (${messageOf(err)})`,
      )
    }
    // 5：与 pullInput 同一白名单（含壳字段、core 载荷形状、注册表）
    checkPulledDrafts(drafts, registry, "submit")
    // 6～8：身份，逐条规则各过一遍全部草稿（同时有几处错时先报的规则与方案的编号顺序一致）
    const provOf = (draft: EventDraft) =>
      (typeof draft.provenance === "object" && draft.provenance !== null ? draft.provenance : {}) as {
        source?: unknown
        ref?: unknown
      }
    const keyed = drafts.map((draft, i) => {
      const key = claimKeyOf(draft)
      if (key === undefined) {
        const prov = provOf(draft)
        throw new RangeError(
          `submit drafts[${i}] must carry provenance with non-empty source and ref, got source ${describeValue(prov.source)} and ref ${describeValue(prov.ref)}`,
        )
      }
      return key
    })
    drafts.forEach((draft, i) => {
      if (provOf(draft).source === USER_DELIVERY_SOURCE)
        throw new RangeError(`submit drafts[${i}] must not use the reserved source ${USER_DELIVERY_SOURCE}`)
    })
    const keys = new Set<string>()
    keyed.forEach((key, i) => {
      if (keys.has(key)) {
        const prov = provOf(drafts[i] as EventDraft)
        throw new RangeError(
          `submit drafts carry duplicate provenance ${JSON.stringify({ source: prov.source, ref: prov.ref })}`,
        )
      }
      keys.add(key)
    })
    const busy = (reason: "other_instance" | "unavailable"): SubmitOutcome => ({
      status: "busy",
      sessionId,
      reason,
    })
    // 9：图片引用（只在有图片引用时读日志；不能把草稿数组交给 inputParts——它把数组当内容片段，会整个放行）
    const parts = drafts.flatMap((d) =>
      d.type === "core.user_message" ? (d.payload as { content: ContentPart[] }).content : [],
    )
    if (parts.some(isImageRef)) {
      let checked: Awaited<ReturnType<typeof imageRefProblem>>
      try {
        checked = await imageRefProblem(sessionId, parts)
      } catch (err) {
        if (err instanceof SchemaError) throw err
        checked = { kind: "storage", error: err }
      }
      if (checked.kind === "problem") throw new RangeError(checked.message)
      if (checked.kind === "storage") {
        warn(
          `[reins/server] Checking image references of submitted drafts failed (session ${sessionId}): ${messageOf(checked.error)}`,
        )
        return busy("unavailable")
      }
    }

    let misses = 0
    for (;;) {
      const active = runs.get(sessionId)
      if (active !== undefined) {
        const box = mailboxFor(active)
        if (box.acceptingSubmit) {
          // 按占名额那个 handler 的注册表再验一遍（共用 runs 的 handler 注册表不一致时同步拒，不进信箱）；还没 own 的在 own 时复查
          if (box.owner !== undefined && box.owner.registry !== registry)
            checkPulledDrafts(drafts, box.owner.registry, "submit")
          // 正在非停止中止的名额照样收：written 随名额结束落 false。不回 busy、不等——它的钩子可能正 await 这次 submit。
          // 从 runs.get 到这里同步
          return { status: "queued", sessionId, written: box.offerSubmit(drafts, wake) }
        }
        // 名额已过最后一次判定、钩子都已跑完，正在让出：等它让出再来。不经任何宿主代码，不会与钩子互等
        if (box.closed && ++misses >= 2) return busy("other_instance") // 已关仍登记：自定义登记表异常
        await box.gone
        continue
      }
      let run: ActiveRun
      try {
        run = await runs.create(sessionId)
      } catch (err) {
        if (err instanceof RunConflictError) {
          // lease：别的实例；process 且此刻又查不到：刚结束，下一圈重来；连续两次查不到按别的实例（自定义登记表跨实例冲突不带 heldBy 时缺省 process）
          if (err.heldBy === "lease" || (runs.get(sessionId) === undefined && ++misses >= 2))
            return busy("other_instance")
          continue
        }
        warn(
          `[reins/server] Could not take the session for submitted drafts (session ${sessionId}): ${messageOf(err)}`,
        )
        return busy("unavailable")
      }
      return startSlot(run, input, drafts, wake)
    }
  }

  /** submit 占到名额之后：开箱、入箱、驱动判定循环，按名额第一次判定决定返回什么 */
  async function startSlot(
    run: ActiveRun,
    input: SubmitInput,
    drafts: readonly EventDraft[],
    wake: WakePolicy,
  ): Promise<SubmitOutcome> {
    const { sessionId } = input
    let firstDecision: Promise<FirstDecision>
    let written: Promise<boolean>
    // 整段同步；抛错时名额不能登记了却没人驱动
    try {
      let resolveFirst!: (first: FirstDecision) => void
      firstDecision = new Promise<FirstDecision>((resolve) => {
        resolveFirst = resolve
      })
      const slot = openSlot(run, "submit", input.principal, {
        sessionId,
        principal: input.principal,
        request: input.request ?? new Request(IN_PROCESS_REQUEST_URL, { method: "POST" }),
        origin: "submit",
      })
      // 信箱的 acceptsHttp 保持 false，第一次起 core run 时才按本 handler 的 midRunInput 配置
      slot.httpOnFirstRun = { acceptsHttp: options.midRunInput === true, starterId: input.principal?.id }
      slot.onFirstDecision = resolveFirst
      written = slot.box.offerSubmit(drafts, wake)
      void run.drive(slotEvents(slot))
    } catch (err) {
      run.abandon("submit_failed", messageOf(err))
      throw err
    }
    try {
      input.waitUntil?.(run.done)
    } catch (err) {
      warn(`[reins/server] waitUntil threw (session ${sessionId}): ${messageOf(err)}`)
    }
    // 名额第一次判定只等存储读、不经宿主代码；与 done 赛跑是兜底，名额不经判定就结束时不挂住
    const first = await Promise.race([
      firstDecision,
      run.done.then((): FirstDecision => ({ action: "fail" })),
    ])
    if (first.action === "run") return { status: "started", sessionId, written, done: run.done }
    // 日志读不出（注册表拒读）是永久错误，宿主再交也不会好
    if (first.action === "fail" && first.error instanceof SchemaError) throw first.error
    // 落盘在钩子跑之前就认领、查重同步落定，不等宿主代码
    const ok = await written
    return ok ? { status: "recorded", sessionId } : { status: "busy", sessionId, reason: "unavailable" }
  }

  /**
   * 停止（D3；2026-12-15 抽出 `stopSession`，HTTP 与进程内 `stop()` 共用）：不等 run 结束，得出结论即返回。
   * 1. 本进程有名额：信箱还收 submit（或没有信箱）→ 以 `RunStop(by)` 中止它（循环在暂停时把 pending 收尾成"没执行"等结果；
   *    名额的判定循环之后按 `stopNeeded` 补记一笔，用的是名额 controller 的 signal，`by` 随之沿用），回 stopping；
   *    已封口、正在让出 → 第一圈等它让出后重做这一步，第二圈回 stopping（极窄窗口，不再追）。
   * 2. 没有：读日志按 `stopNeeded(timeline, false)` 判——会话已停稳（done / error / handoff / 暂停、无 pending）回 idle、不记；
   * 3. 否则（有 pending、中断、或从没跑过 run 却有未回应的输入）起收尾名额：一个 signal 预先停止的 runLoop，在一轮开头就进入暂停、
   *    只收尾不问模型、写 run_paused(stopped)——没有流驱动它，所以这里自己 drive，并 waitUntil(run.done)，否则 Workers 上收尾 run 可能被回收；
   * 4. 去占名额撞上冲突：撞上的是读日志期间被 submit 占的名额 → 停掉它回 stopping；进程内调用撞上本进程别的名额（刚登记还没开箱的）
   *    回到第 1 步再试一圈；其余回 busy（租约 other_instance，其余 unavailable）。HTTP 把 busy 翻回原来的答复：无 pending 回 idle、有回 409。
   * 读日志或占名额抛非冲突错：进程内 warn 后回 busy(unavailable)（同 submit）；HTTP 照旧上抛。
   * 得出结论后调一次 `onStop`（不 await、promise 交 waitUntil、出错只 warn）
   */
  async function stopSession(p: {
    sessionId: string
    by: StopBy
    principal: Principal | undefined
    request: Request
    origin: SlotOrigin
    waitUntil: ((promise: Promise<unknown>) => void) | undefined
  }): Promise<{ outcome: StopOutcome; conflict?: RunConflictError; hasPending?: boolean }> {
    const result = await stopSessionInner(p)
    notifyStop(p, result.outcome.status)
    return result
  }

  async function stopSessionInner(p: {
    sessionId: string
    by: StopBy
    principal: Principal | undefined
    request: Request
    origin: SlotOrigin
    waitUntil: ((promise: Promise<unknown>) => void) | undefined
  }): Promise<{ outcome: StopOutcome; conflict?: RunConflictError; hasPending?: boolean }> {
    const { sessionId, by } = p
    const settledOf = (run: ActiveRun): Promise<void> =>
      run.done.then(
        () => {},
        () => {},
      )
    const stopping = (run: ActiveRun) => ({
      outcome: { status: "stopping" as const, sessionId, settled: settledOf(run) },
    })
    const idle = { outcome: { status: "idle" as const, sessionId, settled: Promise.resolve() } }
    const busy = (reason: "other_instance" | "unavailable") => ({
      outcome: { status: "busy" as const, sessionId, reason },
    })
    const inProcess = p.origin === "submit"
    let retried = false
    for (;;) {
      for (let round = 0; ; round++) {
        const active = runs.get(sessionId)
        if (active === undefined) break
        const box = mailboxes.get(active)
        if (box === undefined || box.acceptingSubmit || round >= 1) {
          active.controller.abort(new RunStop(by))
          return stopping(active)
        }
        await box.gone
      }
      let timeline: readonly Event[]
      try {
        timeline = await readTimeline(log, sessionId, { registry })
      } catch (err) {
        if (!inProcess) throw err
        warn(`[reins/server] Reading the timeline to stop session ${sessionId} failed: ${messageOf(err)}`)
        return busy("unavailable")
      }
      if (!stopNeeded(timeline, false)) return idle
      const controller = new AbortController()
      controller.abort(new RunStop(by))
      let run: ActiveRun
      try {
        run = await runs.create(sessionId, controller)
      } catch (err) {
        if (!(err instanceof RunConflictError)) {
          if (!inProcess) throw err
          warn(`[reins/server] Could not take session ${sessionId} to stop it: ${messageOf(err)}`)
          return busy("unavailable")
        }
        const other = runs.get(sessionId)
        if (
          err.heldBy === "process" &&
          other !== undefined &&
          mailboxes.get(other)?.owner?.origin === "submit"
        ) {
          // 读日志期间被 submit 占了：停掉它，名额的判定循环按 stopNeeded 补记
          other.controller.abort(new RunStop(by))
          return stopping(other)
        }
        // 进程内：本进程刚登记还没开箱的名额（HTTP POST 起步途中），下一圈 runs.get 能拿到并中止它
        if (inProcess && err.heldBy === "process" && !retried) {
          retried = true
          continue
        }
        return {
          ...busy(err.heldBy === "lease" ? "other_instance" : "unavailable"),
          conflict: err,
          hasPending: pendingToolCalls(timeline).length > 0,
        }
      }
      const slot = openSlot(run, p.origin, p.principal, {
        sessionId,
        principal: p.principal,
        request: p.request,
        origin: p.origin,
      })
      slot.box.configureHttp({ acceptsHttp: false, starterId: p.principal?.id })
      // 先驱动再 waitUntil：宿主的 waitUntil 同步抛也不能留下没人驱动的名额
      void run.drive(slotEvents(slot, coreRun(slot, {})))
      callWaitUntilWith(p.waitUntil, run.done, sessionId)
      return stopping(run)
    }
  }

  /** 停止观测：不 await，promise 交 waitUntil，同步抛错与 reject 只 warn（fail-open） */
  function notifyStop(
    p: {
      sessionId: string
      by: StopBy
      principal: Principal | undefined
      waitUntil: ((promise: Promise<unknown>) => void) | undefined
    },
    status: StopOutcome["status"],
  ): void {
    const hook = options.onStop
    if (hook === undefined) return
    const report = (err: unknown) =>
      warn(
        `[reins/server] The onStop hook threw (session ${p.sessionId}): ${messageOf(err)}. The stop itself is unaffected.`,
      )
    let returned: unknown
    try {
      returned = hook({
        sessionId: p.sessionId,
        by: p.by,
        status,
        ...(p.principal !== undefined ? { principal: p.principal } : {}),
      })
    } catch (err) {
      report(err)
      return
    }
    if (returned !== undefined)
      callWaitUntilWith(
        p.waitUntil,
        Promise.resolve(returned).then(() => {}, report),
        p.sessionId,
      )
  }

  /** 宿主的 waitUntil：同步抛错只 warn，名额照常驱动（fail-open 例外登记表） */
  function callWaitUntilWith(
    waitUntil: ((promise: Promise<unknown>) => void) | undefined,
    promise: Promise<unknown>,
    sessionId: string,
  ): void {
    try {
      waitUntil?.(promise)
    } catch (err) {
      warn(`[reins/server] waitUntil threw (session ${sessionId}): ${messageOf(err)}`)
    }
  }

  /** HTTP 停止：鉴权后交 `stopSession`（来源恒为 user），按结论回 JSON，应答形状与改造前一致 */
  async function handleStop(
    request: Request,
    ctx: HandlerContext | undefined,
    principal: Principal | undefined,
    sessionId: string,
  ): Promise<Response> {
    const denied = await denyBySessionAuthz({
      sessionId,
      principal,
      request,
      method: "STOP",
      isNew: false,
      decisions: NO_DECISIONS,
    })
    if (denied !== undefined) return denied
    const waitUntil =
      ctx?.waitUntil === undefined ? undefined : (promise: Promise<unknown>) => ctx.waitUntil?.(promise)
    const { outcome, conflict, hasPending } = await stopSession({
      sessionId,
      by: "user",
      principal,
      request,
      origin: "http",
      waitUntil,
    })
    if (outcome.status !== "busy" || conflict === undefined || !hasPending) {
      const body: StopResponse = { status: outcome.status === "stopping" ? "stopping" : "idle", sessionId }
      return json(200, body)
    }
    return json(409, { error: conflict.code, message: conflict.message }, { [SESSION_HEADER]: sessionId })
  }

  /** 进程内停止（`handler.stop`）：校验 → `stopSession`（origin submit） */
  async function stop(input: StopInput): Promise<StopOutcome> {
    const { sessionId, by } = input
    if (!isValidSessionId(sessionId))
      throw new RangeError(
        `stop sessionId must be a non-empty printable ASCII string with no spaces, got ${describeValue(sessionId)}`,
      )
    if (!(STOP_BY as readonly unknown[]).includes(by))
      throw new RangeError(`stop by must be one of ${STOP_BY.join(", ")}, got ${describeValue(by)}`)
    const { outcome } = await stopSession({
      sessionId,
      by,
      principal: input.principal,
      request: input.request ?? new Request(IN_PROCESS_REQUEST_URL, { method: "POST" }),
      origin: "submit",
      waitUntil: input.waitUntil,
    })
    return outcome
  }

  const handle = async (request: Request, ctx?: HandlerContext): Promise<Response> => {
    const resolved = await resolvePrincipal(options.principal, request)
    if (resolved instanceof Response) return resolved
    const { principal } = resolved
    const url = new URL(request.url)
    if (request.method === "GET") return handleGet(request, url, principal)
    if (request.method === "POST") return handlePost(request, ctx, principal)
    return json(
      405,
      { error: "method_not_allowed", message: "only GET and POST are accepted" },
      { allow: "GET, POST" },
    )
  }
  return Object.assign(handle, {
    submit: (input: SubmitInput) => submit(input),
    stop: (input: StopInput) => stop(input),
  })
}

/**
 * 按会话路由（2026-12-15，子代理按类委派）：一个 HTTP 入口后面挂几个 handler（主 agent 与各类子代理）时，按请求里的 sessionId
 * 选交给哪一个——分支会话的续跑状态是它那一类的定义签的，交错 handler 会 `config_mismatch`。
 *
 * GET 看 URL 的 `sessionId`；POST 先按 `maxBodyBytes` 读请求体（与 handler 同一个 `readBodyBytes`，超限 413、不读完）再取 `sessionId`，
 * 用读到的**原始字节**重建请求交下去（不是解码再编码的文本：非法 UTF-8 每字节会膨胀成三字节的替换符），旧的
 * `content-length` / `transfer-encoding` 头去掉。路由在鉴权之前，所以上限必须在这里守住：宿主自己 `request.clone().json()` 会绕过它。
 * 读流出错直接回 400；请求体不是 JSON、没有 sessionId（新会话）、sessionId 不合规（空串、非 ASCII、非字符串，同 handler 的
 * `SESSION_ID_RE`）时 `handlerFor(undefined)`，由那个 handler 照常回 400 / 起新会话。
 * `handlerFor` 收到的是**不可信字符串**（`__proto__`、`constructor` 也是合法 id）：查表用 `Map` 或 `Object.hasOwn`，不要直接下标取对象属性。
 * 只做选择，不鉴权：`principal` / `authorizeSession` 仍在被选中的 handler 里
 */
export function routeBySession(
  handlerFor: (sessionId: string | undefined) => AgentHandler,
  options: { maxBodyBytes?: number } = {},
): AgentHandler {
  if (typeof handlerFor !== "function")
    throw new RangeError(`routeBySession handlerFor must be a function, got ${describeValue(handlerFor)}`)
  const limit = resolveMaxBodyBytes(options.maxBodyBytes)
  return async (request, ctx) => {
    if (request.method !== "POST") {
      const id = new URL(request.url).searchParams.get("sessionId")
      return handlerFor(isValidSessionId(id) ? id : undefined)(request, ctx)
    }
    let bytes: Uint8Array<ArrayBuffer> | typeof TOO_LARGE
    try {
      bytes = await readBodyBytes(request, limit)
    } catch {
      return json(400, { error: "bad_request", message: "request body is not valid JSON" })
    }
    if (bytes === TOO_LARGE)
      return json(413, {
        error: "payload_too_large",
        message: `request body exceeds the limit of ${limit} bytes`,
      })
    let sessionId: string | undefined
    try {
      const body = JSON.parse(new TextDecoder().decode(bytes)) as { sessionId?: unknown } | null
      if (isValidSessionId(body?.sessionId)) sessionId = body.sessionId
    } catch {
      sessionId = undefined
    }
    const headers = new Headers(request.headers)
    headers.delete("content-length")
    headers.delete("transfer-encoding")
    const rebuilt = new Request(request.url, { method: "POST", headers, body: bytes })
    return handlerFor(sessionId)(rebuilt, ctx)
  }
}

/**
 * 只读 handler（OPT-261124-3）：只做 GET 补发与实时推，不起 run、不收投递，所以不要模型与降级层。
 *
 * GET 的行为与 `createAgentHandler` 逐字一致（同一个 `createStreamer`）；其它方法一律 405（`allow: GET`）——
 * 类型上就说清"这个 handler 不能起 run"，不给完整 handler 的 POST 路径加"缺模型"分支。
 * 要接实时推：与起 run 的 handler 共用同一个 `runs`（本进程登记表，或多实例的 `leasedRunRegistry`——跨实例只补发）
 */
export function createReadHandler(options: ReadHandlerOptions): AgentHandler {
  // 构造期校验：漏传 log 时每个 GET 都会在读日志时 500，不如当场说清
  const log = (options as Partial<ReadHandlerOptions> | undefined)?.log
  if (typeof log?.read !== "function" || typeof log.tail !== "function")
    throw new TypeError(`log must be an EventLog, got ${describeValue(log)}`)
  const { handleGet } = createStreamer({
    log,
    registry: options.registry ?? createCoreRegistry(),
    runs: options.runs ?? new InMemoryRunRegistry(),
    makeEncoder: options.encode ?? (() => rawEncoder),
    heartbeatMs: options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS,
    onDisconnect: "continue",
    authorizeSession: options.authorizeSession,
  })
  return async (request: Request): Promise<Response> => {
    const resolved = await resolvePrincipal(options.principal, request)
    if (resolved instanceof Response) return resolved
    if (request.method === "GET") return handleGet(request, new URL(request.url), resolved.principal)
    return json(405, { error: "method_not_allowed", message: "only GET is accepted" }, { allow: "GET" })
  }
}

/** 跑 `principal` 钩子：钩子 throw 的 Response 原样回给客户端（两个 handler 同一口径），其它异常上抛 */
async function resolvePrincipal(
  hook: HandlerOptions["principal"],
  request: Request,
): Promise<{ principal: Principal | undefined } | Response> {
  try {
    return { principal: await hook?.(request) }
  } catch (err) {
    if (err instanceof Response) return err
    throw err
  }
}

/**
 * 运行时剥掉每次 run 才该有的 `pullInput`：类型上 `AgentDefinition` 已排除它，但变量传参、`as` 断言与 JS 宿主挡不住；
 * 漏进来的话每个 HTTP run 与停止收尾 run 都会拿进程内宿主的回调去拉队列（fail-closed）
 */
function withoutPerRunFields(definition: AgentDefinition): AgentDefinition {
  const { pullInput: _perRun, ...rest } = definition as AgentDefinition & { pullInput?: unknown }
  return rest
}
