/**
 * runLoop：reins 的默认循环（技术方案 §2、§6、§7）。
 *
 * 这是一个导出的普通异步生成器，没有私有状态，用户可以整个复制去改（P3）。它每一轮做的事：
 *
 *   timeline  = refreshTimeline()                        ← 时间线是唯一真源（宪法二）；从日志只读新增的，读时按注册表升级（P9）
 *   补齐日志里还没结果的 tool_call                       ← 进程死亡 / 审批恢复 / 客户端工具回填后的续跑
 *   view      = project(timeline)                        ← 过滤 → 折叠 → 钉住 → 预算裁剪
 *   beforeModel 钩子                                     ← 脑子注入 system_note（感知等）、改投影、增删工具
 *   request   = lowering.toRequest(view, tools)          ← 事件 → 某家 API 请求（角色只在这里出现）
 *   for draft of lowering.stream(request): append        ← 模型说的每一块都立刻入日志
 *   afterModel 钩子
 *   for call of toolCalls: beforeTool → execute → afterTool → append tool_result
 *   append budget_usage
 *   onTurnEnd 钩子 → continue | stop | handoff | pause
 *
 * 生成器 yield 的是每一条刚 append 进日志的事件（宿主拿去推给前端）；返回值是 RunResult 四态之一。
 * 暂停是显式返回值（P6）：审批、预算、宿主中止、客户端工具都走同一条路 —— 写 run_paused、返回可序列化状态；
 * 恢复就是用同一个 sessionId 再跑一次 runLoop，第一步"补齐未完成的 tool_call"会接上。
 *
 * 决策权在模型（宪法一）：循环自己不判断"该不该继续"以外的任何事。它只在两处兜底 ——
 * 工具声明 needsApproval 而没有 Socket 做主时转审批；轮数超过 maxTurns 时暂停。
 */
import type { Actor, ContentPart, Event, Trust } from "../events/base.js"
import type {
  ApprovalDecisionPayload,
  AwaitingCall,
  CoreEvent,
  CoreEventOf,
  ErrorPayload,
} from "../events/core.js"
import { createEvent, type EventDraft } from "../events/create.js"
import { uuidv7 } from "../events/id.js"
import { createCoreRegistry, draftShellProblem, type EventSchemaRegistry } from "../events/registry.js"
import { type LoweringOutcome, type LoweringStreamContext, lossesOf } from "../lowering/types.js"
import { estimateThinking } from "../projection/calibration.js"
import { estimateTotal, roughTokenEstimate } from "../projection/estimate.js"
import { isModelInvisibleByDefault } from "../projection/filter.js"
import {
  acceptedMediaOf,
  omissionAwareEstimate,
  omittedMediaOf,
  planOmission,
} from "../projection/media-omission.js"
import { project, resolveReserveTokens } from "../projection/project.js"
import { outgoingView, withoutRepeats } from "../projection/repeats.js"
import { isModelOutput } from "../replay/replay.js"
import { readTimeline } from "../store/read-timeline.js"
import { approvedCallNoteDraft } from "./approval-note.js"
import { toolBatchOf } from "./batch.js"
import { handoffOpeningDrafts } from "./handoff.js"
import {
  type CheckImageRefsContext,
  checkImageRefs,
  hydrateImageRefs,
  type ImageRefCache,
  isImageRef,
  judgeImageRef,
  prefetchImageRefs,
} from "./media-refs.js"
import { MAX_TURNS_PAUSE_CODE, pauseDetailOf, resolveSocketPause } from "./pause-code.js"
import { raceAbort } from "./race-abort.js"
import { type ModelCallFailure, mediaRejectionOf, rejectedMediaOf, resolveRetry } from "./retry.js"
import { awaitingOf } from "./run-status.js"
import {
  assertDecisionsAwaitApproval,
  computeConfigHash,
  computePendingDigest,
  pausedStateOf,
  pendingToolCalls,
  serializeRunState,
  validateResume,
} from "./state.js"
import { resolveSocketContributions } from "./static.js"
import {
  AFTER_TOOL_FAILED_TEXT,
  APPROVAL_CHECK_FAILED_TEXT,
  BEFORE_TOOL_FAILED_TEXT,
  HOOK_FAILED_NOT_EXECUTED_TEXT,
  isReplayable,
  isStopped,
  MALFORMED_ARGUMENTS_NOT_EXECUTED_TEXT,
  MODEL_FAILED_NOT_EXECUTED_TEXT,
  MODEL_INTERRUPTED_NOT_EXECUTED_TEXT,
  OUTPUT_LIMIT_NOT_EXECUTED_TEXT,
  outcomeUnknownText,
  type StopTexts,
  stopByOf,
  stopTextsOf,
  toolStartedAt,
} from "./stop.js"
import {
  deferredToolSpecOf,
  errorMessageOf,
  isClientTool,
  isContentPart,
  normalizeToolOutput,
  quoteToolName,
  settleToolOutput,
  toolResultTrust,
} from "./tools.js"
import { toolsBoundDrafts } from "./tools-bound.js"
import type {
  ApprovalDecisionInput,
  BeforeModelPatch,
  BeforeToolDecision,
  Interruption,
  LoopConfig,
  PauseReason,
  RunResult,
  SerializedRunState,
  Socket,
  Tool,
  ToolCallEvent,
  ToolContext,
  ToolResultDraft,
  ToolResultEvent,
  TurnContext,
  TurnDecision,
} from "./types.js"

export const DEFAULT_MAX_TURNS = 100

/** 循环内置的审批策略标识：工具自己声明 needsApproval 且没有 Socket 做主 */
export const BUILTIN_APPROVAL_POLICY = "tool.needsApproval"

/**
 * 宿主经 `input` 能直接追加的草稿类型：用户说话、给客户端工具回填结果、宿主说明、宿主自己的 ext.* 事件。
 * 模型输出与运维事件（approval_decision、run_resumed、compaction、budget_usage…）不许从这条路进来：
 * 一条伪造的 approval_decision(approved=true) 就能让 pending 调用免审批执行，伪造的 compaction 能把历史藏起来。
 * 这些事件只能由循环自己按规则产生（审批结论走 `decisions`，经 T10 校验）。
 */
export const INPUT_DRAFT_TYPES: ReadonlySet<string> = new Set([
  "core.user_message",
  "core.tool_result",
  "core.system_note",
])

const INPUT_ACTORS: ReadonlySet<string> = new Set<Actor>(["user", "model", "tool", "system", "host"])
const CONTENT_PART_TYPES: ReadonlySet<string> = new Set(["text", "image", "video", "audio", "tool_reference"])

/**
 * 数组元素归类：片段（ContentPart，无 actor）还是草稿（带 actor，或 type 为 core.* / ext.*）。
 * 漏写 actor 的 core.* 元素也归草稿，好在白名单那步被拒，而不是静默变成一条怪异的用户消息
 */
function classifyInputItem(item: unknown): "part" | "draft" | undefined {
  if (typeof item !== "object" || item === null) return undefined
  const { type, actor } = item as { type?: unknown; actor?: unknown }
  if (actor !== undefined) return "draft"
  if (typeof type !== "string") return undefined
  if (type.startsWith("core.") || type.startsWith("ext.")) return "draft"
  return CONTENT_PART_TYPES.has(type) ? "part" : undefined
}

/**
 * 宿主输入入口（`input` / `pullInput` / `submit`）收的说明类别。`budget` 是整理请求的旧类别名，只留在旧日志里照读，
 * 入口不再收；Socket 的 `ctx.emit` 与库自己写的说明不经这里（受信代码，对 kind 不校验）
 */
const NOTE_KINDS: ReadonlySet<string> = new Set(["perception", "pin", "request", "host"])

/** 内容片段数组的形状校验；单个片段的规则只在 `isContentPart`（tools.ts），与工具返回值同一口径 */
function isContentPartList(x: unknown): boolean {
  return Array.isArray(x) && x.every(isContentPart)
}

/** 三种 core 输入草稿的 payload 最小形状；ext.* 的形状归宿主自己的注册表 */
function corePayloadProblem(draft: EventDraft): string | undefined {
  const p = (typeof draft.payload === "object" && draft.payload !== null ? draft.payload : {}) as Record<
    string,
    unknown
  >
  if (draft.type === "core.user_message")
    return isContentPartList(p.content) ? undefined : "payload.content must be an array of content parts"
  if (draft.type === "core.tool_result") {
    if (typeof p.toolCallId !== "string" || typeof p.name !== "string")
      return "payload.toolCallId and payload.name must be strings"
    return isContentPartList(p.content) ? undefined : "payload.content must be an array of content parts"
  }
  if (draft.type === "core.system_note") {
    if (typeof p.kind !== "string" || !NOTE_KINDS.has(p.kind))
      return `payload.kind must be perception, pin, request or host, got ${String(p.kind)}`
    return typeof p.text === "string" ? undefined : "payload.text must be a string"
  }
  return undefined
}

/** 单条草稿过类型白名单、actor 与 core 载荷形状校验；不合规抛 RangeError */
function checkInputDraft(draft: EventDraft): EventDraft {
  if (
    typeof draft.type !== "string" ||
    (!INPUT_DRAFT_TYPES.has(draft.type) && !draft.type.startsWith("ext."))
  ) {
    throw new RangeError(
      `input draft rejects event type ${String(draft.type)}: only core.user_message, core.tool_result, core.system_note or ext.* are accepted`,
    )
  }
  if (typeof draft.actor !== "string" || !INPUT_ACTORS.has(draft.actor)) {
    throw new RangeError(
      `input draft actor must be user, model, tool, system or host, got ${String(draft.actor)}`,
    )
  }
  // 壳字段（trust / parentId / provenance / replay）与读侧 assertBase 同一判定：写进去读不出来的草稿会让会话永久打不开
  const shell = draftShellProblem(draft as unknown as Record<string, unknown>)
  if (shell !== undefined) {
    const value = (draft as unknown as Record<string, unknown>)[shell.field]
    throw new RangeError(`input draft field ${shell.field} must be ${shell.expect}, got ${shownValue(value)}`)
  }
  const problem = corePayloadProblem(draft)
  if (problem !== undefined) throw new RangeError(`input draft ${draft.type}: ${problem}`)
  return draft
}

/** 报错里展示一个任意值：不用 JSON.stringify（对象里可能有循环引用） */
function shownValue(v: unknown): string {
  if (v === null) return "null"
  if (typeof v === "function") return "a function"
  if (Array.isArray(v)) return "an array"
  if (typeof v === "object") return "an object"
  if (typeof v === "bigint" || typeof v === "symbol") return typeof v
  return String(v)
}

/**
 * 把 `input` 归一成草稿列表：字符串 / 内容片段 → 一条 user_message；单条草稿 → 一条；草稿数组 → 按序多条。
 * 全部校验完才返回，任一不合规在写任何日志之前就抛 RangeError（fail-closed）。片段与草稿混排、无法归类的元素一律拒绝
 */
export function inputDrafts(input: NonNullable<LoopConfig["input"]>): EventDraft[] {
  if (typeof input === "string")
    return [
      { type: "core.user_message", actor: "user", payload: { content: [{ type: "text", text: input }] } },
    ]
  if (isInputArray(input)) {
    const kinds = new Set(input.map(classifyInputItem))
    if (kinds.has(undefined) || kinds.size > 1) {
      throw new RangeError(
        `input must be content parts or event drafts, got ${kinds.size > 1 && !kinds.has(undefined) ? "a mix of both" : "an element that is neither"}`,
      )
    }
    // 空数组沿用现状当片段
    if (!kinds.has("draft")) {
      if (!isContentPartList(input)) throw new RangeError("input content parts are malformed")
      return [{ type: "core.user_message", actor: "user", payload: { content: input as ContentPart[] } }]
    }
    return (input as readonly EventDraft[]).map(checkInputDraft)
  }
  return [checkInputDraft(input)]
}

/**
 * run 进行中拉到的草稿（`pullInput`）可写的类型：比 INPUT_DRAFT_TYPES 少 tool_result——
 * 拉取点只在本轮没有 pending 时出现，此时写进来的 tool_result 不是孤儿就是重复 id
 */
const PULLED_DRAFT_TYPES: ReadonlySet<string> = new Set(["core.user_message", "core.system_note"])

/**
 * 校验 `pullInput` 的返回值：是数组 → 逐条过收窄白名单与 `checkInputDraft` → 逐条查注册表。
 * 全部通过才返回；不合规抛 RangeError（循环据此以 error 结束，这一批一条不写）。
 * 进行中草稿白名单的真源（真源索引）：server `submit` 用同一个函数校验宿主交的草稿。
 * `label` 只改它自己三句错误文案的开头（缺省 "pullInput"，循环内不传、文案逐字不变）；server submit 传 "submit"。
 * 内部调的 `checkInputDraft` 文案仍以 `input draft …` 开头
 */
export function checkPulledDrafts(
  value: unknown,
  registry: EventSchemaRegistry,
  label = "pullInput",
): EventDraft[] {
  if (!Array.isArray(value)) {
    throw new RangeError(`${label} must return an array of event drafts, got ${describe(value)}`)
  }
  return value.map((raw: unknown) => {
    const draft = (typeof raw === "object" && raw !== null ? raw : {}) as EventDraft
    const type = draft.type
    if (typeof type !== "string" || (!PULLED_DRAFT_TYPES.has(type) && !type.startsWith("ext."))) {
      throw new RangeError(
        `${label} draft rejects event type ${String(type)}: only core.user_message, core.system_note or ext.* are accepted`,
      )
    }
    checkInputDraft(draft)
    if (!registry.has(type)) throw new RangeError(`${label} draft type ${type} is not registered`)
    return draft
  })
}

/** 把宿主抛出的任意值变成一句话；String() 本身会抛（如 Object.create(null)）时也不能让 fail-open 变成 run 崩溃 */
function describeThrown(value: unknown): string {
  if (value instanceof Error) return value.message
  try {
    return String(value)
  } catch {
    return "a value that cannot be printed"
  }
}

function describe(value: unknown): string {
  return value === null ? "null" : typeof value
}

/** Array.isArray 对 readonly 数组收窄不够，单独写一个守卫 */
function isInputArray(
  input: NonNullable<LoopConfig["input"]>,
): input is ContentPart[] | readonly EventDraft[] {
  return Array.isArray(input)
}

/**
 * 起步 input 里的 tool_result 草稿对账 pending（全库审查 2026-11-25 #15）：toolCallId 必须正 pending、名字与那次调用相同、
 * 同一批里不重复、且不在等审批。不过就抛 RangeError（调用方在写任何日志之前调）。日志只追加，重复或孤儿结果一旦写下，
 * 降级层每次请求都会原样下发，厂商持续 400；在等审批的调用直接回填结果等于绕过审批（结论只能经 decisions 交），
 * "在等审批"与 server 的 409 approval_pending 同一判定（awaitingOf）。pullInput 干脆不收 tool_result。
 * 与 server checkInput 的刻意差异：server 还拒绝回填服务端工具（只收客户端工具的结果），进程内宿主是受信代码、可以替任何 pending 调用回填
 */
function checkInputToolResults(input: readonly EventDraft[], timeline: readonly Event[]): void {
  const results = input.filter((d) => d.type === "core.tool_result")
  if (results.length === 0) return
  const pendingCalls = pendingToolCalls(timeline)
  const pending = new Map(pendingCalls.map((c) => [c.payload.toolCallId, c.payload.name]))
  const awaitingApproval = new Set(
    awaitingOf({ timeline, pending: pendingCalls, tools: [] })
      .filter((a) => a.kind === "approval")
      .map((a) => a.toolCallId),
  )
  const seen = new Set<string>()
  for (const d of results) {
    // 形状已由 checkInputDraft 校验：toolCallId 与 name 都是字符串
    const { toolCallId, name } = d.payload as { toolCallId: string; name: string }
    const expected = pending.get(toolCallId)
    if (expected === undefined || seen.has(toolCallId)) {
      throw new RangeError(
        `input draft core.tool_result: call ${toolCallId} is not pending (already answered, unknown, or answered twice in this input)`,
      )
    }
    if (name !== expected) {
      throw new RangeError(`input draft core.tool_result: name must be ${expected}, got ${name}`)
    }
    if (awaitingApproval.has(toolCallId)) {
      throw new RangeError(
        `input draft core.tool_result: call ${toolCallId} is waiting for approval; pass the decision in decisions first`,
      )
    }
    seen.add(toolCallId)
  }
}

/** 输入草稿里可能带图片引用的内容片段：user_message / tool_result 的 content（形状已由 checkInputDraft 校验），其余为空 */
function draftParts(draft: EventDraft): readonly ContentPart[] {
  if (draft.type !== "core.user_message" && draft.type !== "core.tool_result") return []
  return (draft.payload as { content: ContentPart[] }).content
}

export async function* runLoop(cfg: LoopConfig): AsyncGenerator<Event, RunResult> {
  const { sessionId, log, lowering, model } = cfg
  const registry = cfg.registry ?? createCoreRegistry()
  const now = cfg.now ?? (() => Date.now())
  const newId = cfg.newId ?? uuidv7
  const sockets = cfg.sockets ?? []
  // Socket 的静态贡献在这里并入：工具表与系统提示整个 run 不变（prompt cache），续跑补齐 pending 时也在场。
  // 算法在 static.ts，server 的恢复预校验用同一份，configHash 才对得上。可 await：MCP 模块在此 tools/list（P1）。
  // 与 signal 赛跑（BUG-261125-2）：signal 经 SocketSetup 传给各 Socket（MCP 握手与 tools/list 据此放手），不看它的 Socket 挂住也不等——
  // 中止即放弃这次解析，下面按"本轮开始前中止"暂停。起步前已中止的 run（server 空闲停止、宿主收尾遗留调用）根本不解析：
  // 它只收尾、不问模型，没必要对 MCP 服务器握手。此时工具表只剩宿主工具（同一算法、不带 Socket），停止收尾里
  // Socket 贡献的工具按"工具未知"落文案（outcomeUnknownText 不缀开始时间），续跑状态的摘要也按这张表算
  const resolved = await raceAbort(() => resolveSocketContributions(cfg), cfg.signal)
  /** 起步解析输给了中止：不写 tools_bound（signal 已中止，与起步已中止同一例外），续跑不消费 resume / decisions，最终以 run_paused 收尾 */
  const abortedWhileResolving = resolved.aborted
  const { tools: baseTools, systemPrompt: baseSystemPrompt } = resolved.aborted
    ? await resolveSocketContributions({ ...cfg, sockets: [] })
    : resolved.value
  const maxTurns = cfg.maxTurns ?? DEFAULT_MAX_TURNS
  const retry = resolveRetry(cfg.retry)
  // 新输入先过类型白名单：不合规在写任何东西之前就拒绝
  const input = cfg.input !== undefined ? inputDrafts(cfg.input) : []
  // 注册表也在写日志前查：未登记的 ext.* 若拖到 append 才失败，tools_bound / run_resumed 已经落了
  for (const d of input) {
    if (!registry.has(d.type)) throw new RangeError(`input draft type ${d.type} is not registered`)
  }
  const capabilities = lowering.capabilities(model)
  // 窗口与预留在写日志前校验（与 project() 同一函数）：拖到投影才抛，tools_bound / input 已经落了
  resolveReserveTokens({
    contextLimit: capabilities.contextWindow,
    ...(cfg.projection?.reserveTokens !== undefined ? { reserveTokens: cfg.projection.reserveTokens } : {}),
  })
  const configHash = await computeConfigHash({
    model,
    tools: baseTools,
    ...(baseSystemPrompt !== undefined ? { systemPrompt: baseSystemPrompt } : {}),
  })

  /** 本 run 已读过的事件（已过注册表）；只经 refreshTimeline 增长 */
  const seen: Event[] = []
  /**
   * 截至此刻的完整时间线。本 run 里读时间线一律走这里：第一次读整条日志，之后只读新增的（2026-12-24，Onkeep 建议 7）。
   * - 新事件仍从日志读回，不拿 append 的返回值拼：看到的是落盘后的形状，与换进程续跑一致；
   * - 每次返回新数组：ctx.timeline 等是轮初快照，直接交出 seen 会让先前拿到的数组跟着变长。事件对象则各轮共用；
   * - 按 seq 再过滤一遍：自写的存储没理会 fromSeq 时，整条时间线不至于重复
   */
  const refreshTimeline = async (): Promise<Event[]> => {
    const last = seen.at(-1)?.seq ?? 0
    const added = await readTimeline(
      log,
      sessionId,
      last === 0 ? { registry } : { registry, fromSeq: last + 1 },
    )
    for (const e of added) if (e.seq > last) seen.push(e)
    return seen.slice()
  }

  const startedAt = now()
  // 起步先把整条日志过一遍注册表：有读不出来的事件（未登记的 ext.*、未来版本）就在写任何东西之前拒绝（P9 fail-closed）
  const startTimeline = await refreshTimeline()
  let lastSeq = startTimeline.at(-1)?.seq ?? 0
  // 回填的工具结果对账 pending 与审批（与 server checkInput 的异同见 checkInputToolResults）：在写任何东西之前拒
  checkInputToolResults(input, startTimeline)
  /** run 级图片缓存（blobId → base64）：写入校验与换回共用，同一 blob 一个 run 只读一次 */
  const imageCache: ImageRefCache = new Map()
  // 起步 input 里的图片引用（媒体引用方案）：归属 / mime 不过抛 RangeError、一条不写，与片段形状校验同口径；
  // 存储自己抛错（非 not_found）原样抛出——不知道合不合规就不写。全部草稿的片段按原顺序合成一批：
  // 一波并发读完再按顺序判，报的第一个问题与逐条草稿串行判相同
  const startProblem = await checkImageRefs(input.flatMap(draftParts), {
    sessionId,
    blobs: cfg.blobs,
    timeline: startTimeline,
    cache: imageCache,
  })
  if (startProblem !== undefined) throw new RangeError(startProblem)
  let turns = 0
  let tokensSpent = 0
  let toolCallsTotal = 0
  /**
   * 日志里已有 tool_started、却确知没进 execute 的调用（BUG-261212-1）：写 started 的 await 期间到达的中止，
   * executeToolCalls 写完后再查一次、break 前登记在这里。用户停止的收尾据此落"没执行"而不是"结果未知"。
   * 只在本 run 内存里有效：非停止中止时这条照旧按"有 started 无结果"留给下一个 run 落"结果未知"（取保守）
   */
  const startedNotRun = new Set<string>()

  /**
   * 预生成的事件 id（BUG-261212-3）：同一次 append 里写"调用 + 它的没执行回执"时，回执的 parentId 要指向还没落盘的调用，
   * 而 id 平时在 append 里才生成。键是草稿对象本身（同一性）：只有循环内部登记过的草稿拿得到，宿主草稿进不了这张表，
   * seq 仍只在 append 里分配。所以经 fail / hookFailed / pause 传 settle 时不能展开复制草稿，否则查不到、回执指空。
   * append 成功后即删：一个 id 只用一次
   */
  const preIds = new WeakMap<EventDraft, string>()
  /** 给草稿登记（或取回已登记的）预生成 id */
  const preIdOf = (draft: EventDraft): string => {
    let id = preIds.get(draft)
    if (id === undefined) {
      id = newId(now())
      preIds.set(draft, id)
    }
    return id
  }

  /**
   * 挂上的当前批（BUG-261212-6）：挂上后，下面的 append 每落一批就把其中不是模型输出的事件推进它的 `events`。
   * 推进点必须在这一层：pins 的 pin 经 executeToolCalls 的 settle → flush 落盘，走的是这里，只包 executeToolCalls 那层会漏掉。
   * 挂上：模型轮在模型输出收完时（R7 收尾 append 之前）；补跑批在 executeToolCalls 之前、回填收尾批在 endTurn 之前。
   * 不在 batch 对象创建时就挂——那会把 beforeModel 注入的宿主 pin 收进来，它们已在 ctx.events 里，handoff 会带两份。
   * 摘下：endTurn 问完 onTurnEnd 之后、每次迭代开头，以及 pause() / fail()（该轮的提前返回都经这两处）
   */
  let liveBatch: MutableToolBatch | undefined

  // ---- 基础动作：草稿 → 事件 → append。seq 只在这里分配 ----
  const append = async (drafts: readonly EventDraft[]): Promise<Event[]> => {
    if (drafts.length === 0) return []
    const at = now()
    const events = drafts.map((d, i) =>
      createEvent(registry, { ...d, sessionId, seq: lastSeq + 1 + i, at, id: preIds.get(d) ?? newId(at) }),
    )
    await log.append(events)
    lastSeq += events.length
    for (const d of drafts) preIds.delete(d)
    if (liveBatch !== undefined) for (const e of events) if (!isModelOutput(e)) liveBatch.events.push(e)
    return events
  }

  /**
   * 停止时的收尾（来源 user / host / parent / cascade，见 `StopBy`）：日志里每个 pending 调用落一条 isError 的 tool_result，按"有没有动过手"分三句——
   * 没 started 的（含本 run 写完 started 才见到中止、确知没进 execute 的，startedNotRun）"没执行"；
   * started 且不可重放的"结果未知"（上一个进程执行中死掉的）；started 且可重放的"做了一半"（老日志里 asTool 子代理补写的 started，或宿主后来把工具改成了可重放）。
   * 等审批的、客户端工具的一并收尾：停止就是不做了，下一个 run 直接问模型，由它结合用户的新话决定。
   * "没执行 / 做了一半"的口径随停止来源（`stopTextsOf`：user 与 cascade 用用户停止口径，host 是收拾遗留调用，parent 是派出它的会话停的）
   */
  const settleStopped = async (texts: StopTexts): Promise<Event[]> => {
    const timeline = await refreshTimeline()
    const pending = pendingToolCalls(timeline)
    if (pending.length === 0) return []
    const started = toolStartedAt(timeline)
    return append(
      pending.map((call): ToolResultDraft => {
        const { toolCallId, name } = call.payload
        const tool = baseTools.find((t) => t.name === name)
        const startedAt = started.get(toolCallId)
        // "结果未知"按条件缀开始时间（AdRate 建议 10，口径见 outcomeUnknownText）；"做了一半"不缀——这类 started 可能是老日志里子代理暂停后补写的，`at` 不是开始时间
        const text =
          startedAt === undefined || startedNotRun.has(toolCallId)
            ? texts.notExecuted
            : tool !== undefined && isReplayable(tool)
              ? texts.inProgress
              : outcomeUnknownText(tool, startedAt)
        return frameworkResult(call.id, call.payload, text)
      }),
    )
  }

  /**
   * 写 run_paused、返回可序列化状态。所有暂停出口都经这里，所以用户停止（`signal.reason` 是 RunStop）的收尾也挂在这里一次覆盖：
   * 先 settleStopped 再暂停，返回 paused(host)、note 随停止原因（缺省 "stopped by the user"），日志里不再有 pending
   */
  const pause = async (
    requested: PauseReason,
    requestedInterruptions: Interruption[],
  ): Promise<{ events: Event[]; result: RunResult }> => {
    // 暂停即本 run 收尾：当前批到此摘下（R8），收尾结果与 run_paused 不算批里的活动
    liveBatch = undefined
    const stopped = isStopped(cfg.signal)
    const texts = stopped ? stopTextsOf(cfg.signal?.reason) : undefined
    const reason: PauseReason = texts ? "host" : requested
    const interruptions: Interruption[] = texts
      ? [{ kind: "host", note: texts.note }]
      : requestedInterruptions
    const settled = texts ? await settleStopped(texts) : []
    // 先签后写（AdRate 建议 8）：状态随 run_paused 一起落进时间线，补发也能交出续跑凭据。
    // pending 以日志为准（而不是本轮内存里的列表），恢复时对账的也是日志；run_paused 本身不改变 pending。
    // lastSeq + 1 就是即将落下的 run_paused 自己的 seq——与此前"写完再算"得到的值逐字相同
    const timeline = await refreshTimeline()
    const pending = pendingToolCalls(timeline)
    // 起步解析输给了中止（BUG-261125-2）：手里只有宿主工具，按这张表签的 configHash / 工具摘要与真实配置对不上，
    // 拿它续跑必撞 config_mismatch（Socket 贡献的工具在等审批时尤其如此）。所以不签新状态：pending 与上一条带状态的
    // run_paused 签的一致时，原样沿用它的状态与 awaiting——那份凭据本来就仍然有效（validateResume 只要求它的
    // lastSeq 不超过日志、pending 与配置对得上），这里只是让它重新成为最后一条 run 标记、补发能交出去。对不上（停止收尾清空了
    // pending、或回填改变了 pending）才退回按手头这张表签：停止后没有可续跑的东西，回填改变 pending 的边角只能靠新消息重新发起
    const carried = abortedWhileResolving
      ? await carriedPauseOf(timeline, await computePendingDigest(pending))
      : undefined
    // 等外部答复的调用以日志 pending 为准（awaitingOf），停止收尾后 pending 已清空即 []
    const fresh = awaitingOf({ timeline, pending, tools: baseTools })
    // 沿用凭据时 awaiting 仍按当前时间线重算：那次暂停之后调用可能已批准、动手、进程又死（pending 不变），照搬会留一张
    // 答不了的审批卡。只有重算判不出的才沿用——宿主工具表里没有 Socket 贡献的客户端工具；
    // "等审批"只看时间线、重算必对，所以沿用的审批条目一律不要（独立审查 2026-11-30）
    const awaiting =
      carried?.awaiting === undefined ? fresh : mergeCarriedAwaiting(pending, fresh, carried.awaiting)
    const state =
      carried?.state ??
      (await serializeRunState({
        sessionId,
        lastSeq: lastSeq + 1,
        pending,
        configHash,
        model,
        tools: baseTools,
        ...(cfg.secret !== undefined ? { secret: cfg.secret } : {}),
      }))
    const events = [
      ...settled,
      ...(await append([
        {
          type: "core.run_paused",
          actor: "system",
          // 原因码与说明随暂停落库（AdRate 建议 16）：取本次中断里 budget / host 那条，口径只走 pauseDetailOf。
          // 用户停止时 interruptions 已换成停止那条，Socket 给的码随之不写
          payload: {
            reason,
            state,
            awaiting,
            ...(texts ? { stopped: true as const, stoppedBy: stopByOf(cfg.signal?.reason) } : {}),
            ...pauseDetailOf(interruptions),
          },
        },
      ])),
    ]
    return { events, result: { status: "paused", sessionId, lastSeq, reason, interruptions, state } }
  }

  /**
   * 以 error 收尾：core.error 与终结记号 run_ended(error) 同批原子写入。非终结的 error（重试前、pullInput 抛错）不走这里。
   * `settle` 是要排在 error 之前、同批写入的收尾结果（模型响应半途失败时，这次响应里的调用）
   */
  const fail = async (
    payload: ErrorPayload,
    settle: readonly EventDraft[] = [],
  ): Promise<{ events: Event[]; result: RunResult }> => {
    // 以 error 收尾：当前批到此摘下（R8），与 pause() 同
    liveBatch = undefined
    const events = await append([
      ...settle,
      { type: "core.error", actor: "system", payload },
      { type: "core.run_ended", actor: "system", payload: { status: "error", category: payload.category } },
    ])
    const error = events[settle.length] as CoreEventOf<"core.error">
    return { events, result: { status: "error", sessionId, lastSeq, error } }
  }

  /**
   * Socket 的 beforeModel / afterModel / onTurnEnd 抛错的收口（OPT-261125-1）。这三处没有"拒绝"可落，冒泡的话生成器抛出、
   * 不写终结事件，afterModel 那次还会把本轮调用留作 pending，下一个 run 在用户的新话之后先补跑。所以一律：
   * 先落钩子已留的痕（抛错者与排在它前面的 Socket emit 的），再经 fail() 以 run_ended(error) 收尾，`settle` 是要同批收尾的调用结果。
   * 宿主已中止时多半是中止带出的异常（钩子把 ctx.signal 传给了读库之类）：与"宿主已中止的失败"同口径暂停、不记 error
   */
  const hookFailed = async (
    flush: () => Promise<Event[]>,
    failure: SocketHookFailure,
    onAbort: { note: string; settle?: readonly EventDraft[] },
    settle: readonly EventDraft[] = [],
  ): Promise<{ events: Event[]; result: RunResult }> => {
    const traces = await flush()
    if (cfg.signal?.aborted) {
      const dropped = await append(onAbort.settle ?? [])
      const paused = await pause("host", [{ kind: "host", note: onAbort.note }])
      return { events: [...traces, ...dropped, ...paused.events], result: paused.result }
    }
    const failed = await fail(socketHookError(failure), settle)
    return { events: [...traces, ...failed.events], result: failed.result }
  }

  // ---- 恢复与审批结论：先做完全部校验（不通过就抛，一条日志都不写），再写 run_resumed 与 approval_decision ----
  const decisionInputs: readonly ApprovalDecisionInput[] = cfg.decisions ?? []
  const resuming = cfg.resume !== undefined || decisionInputs.length > 0
  // 起步解析输给了中止（BUG-261125-2）且这是续跑：续跑校验要完整工具表算的 configHash 与摘要，拿不到就不能放行——
  // 与校验不过同一取向，resume / decisions / input 一条都不记（结论下次再交），直接走"本轮开始前中止"出口。
  // 不是续跑的照常往下：input 照写（与解析赢了、随后才中止同一结局），循环顶部见 signal 已中止即暂停；
  // 用户停止时 pause() 照常把 pending 收尾，不必等那台挂住的服务器
  if (abortedWhileResolving && resuming) {
    const { events, result } = await pause("host", [
      { kind: "host", note: "host aborted before this turn started" },
    ])
    yield* events
    return result
  }
  if (resuming) {
    // 起步那份时间线（OPT-261212-1）：lastSeq 本来就取自它；两次读之间若有别人写入，本 run 第一次 append 就会 seq_conflict，
    // 复用它不引入新假设，省一次全历史读
    const timeline = startTimeline
    if (cfg.resume !== undefined) {
      await validateResume({
        state: cfg.resume,
        sessionId,
        timeline,
        configHash,
        model,
        tools: baseTools,
        ...(cfg.secret !== undefined ? { secret: cfg.secret } : {}),
        ...(cfg.allowConfigDrift !== undefined ? { allowConfigDrift: cfg.allowConfigDrift } : {}),
      })
    }
    // 结论只收正在等审批的调用（不只是 pending）：口径在 state.ts，server 的 HTTP 预校验调同一个函数
    assertDecisionsAwaitApproval({ timeline, decisions: decisionInputs })
  }

  // ---- 工具表快照（P1）：每次 run 起步一条模型不可见的 tools_bound；与上一条比对有增删则再追加模型可见的说明 ----
  // 放在校验之后（校验不过一条日志都不写）、run_resumed / approval_decision 与新输入之前：tools_bound 是每个 run 的第一条事件，
  // 带 marksEnd 承诺本 run 以终结事件收尾（会话运行状态）。审批结论若排在它前面，进程死在两者之间时最后一条标记仍是旧的
  // paused(approval)，而那个调用其实已有结论。说明先于用户这次的话，模型读到问题时已知道手里的工具变了。
  // 起步时已中止的 run（server 空闲停止、宿主收尾遗留调用）不问模型，快照与说明一起跳过：只跳说明的话，
  // 下一个真 run 与这条快照比对不出变化，模型就永远收不到"工具变了"；这种 run 仍以 run_paused 收尾。
  // 起步解析赢了、却在其后几次 await（算 configHash、读起步时间线、校验图片引用）里被中止的 run 同样跳过，记在 boundWritten 里，
  // 下面的回填收尾据此不放行——没有 tools_bound 的 run 只许以 run_paused 收尾
  let boundWritten = false
  if (!cfg.signal?.aborted) {
    boundWritten = true
    yield* await append(
      toolsBoundDrafts({
        // 同上：本 run 到此还没写过任何东西，起步那份就是当前日志（OPT-261212-1）
        timeline: startTimeline,
        toolNames: baseTools.map((t) => t.name),
        configHash,
        announce: cfg.announceToolChanges ?? true,
        marksEnd: true,
      }),
    )
  }

  if (resuming) {
    const decisions = decisionInputs
    if (cfg.resume !== undefined) {
      const by = decisions[0]?.by
      yield* await append([
        { type: "core.run_resumed", actor: "host", payload: by !== undefined ? { by } : {} },
      ])
    }
    // 结论记成事件，之后"补齐 pending 调用"按它办
    yield* await append(
      decisions.map((d) => ({
        type: "core.approval_decision" as const,
        actor: "host" as const,
        payload: {
          toolCallId: d.toolCallId,
          approved: d.approved,
          by: d.by,
          ...(d.reason !== undefined ? { reason: d.reason } : {}),
        },
      })),
    )
  }

  // ---- 新输入 ----
  // 日志里还有没结果的 tool_call 时，新输入照样追加在此（时间线如实记录"用户此时插话"，宪法二）；
  // 工具结果随后补齐、排在它之后，"tool_result 必须紧跟 tool_use"由降级层把用户消息后移来满足，不改日志顺序
  // 草稿数组一次 append：同一 at、连续 seq，顺序由宿主定（推荐背景在前，与 handoff 开场同一写法）
  // 写 input 之前日志里的 pending（BUG-261212-5）：起步到这里只追加了 tools_bound、run_resumed、approval_decision，都不改变 pending
  const pendingBefore = pendingToolCalls(startTimeline)
  yield* await append(input.map((d) => withResultTrust(d, baseTools)))
  /**
   * 回填收尾（BUG-261212-5）：起步时有 pending、且 input 的 tool_result 把它们全部补齐（checkInputToolResults 已核过每条都对得上
   * pending、不重复、不在等审批；普通续跑、审批续跑、部分回填都不满足）。这时上次那批不会进补跑段，没人为它调 onTurnEnd——
   * stopAfter、handoff 被跳过、模型多被问一轮。只在第一次迭代有效，用过即清。
   * 残余窗口（审查定案）："这批该收尾"只在本 run 内存里：回填落盘后、收尾 endTurn 之前进程死亡，下一个 run 起步已没有 pending、
   * 不再收尾，模型多被问一轮。取舍为不从日志重建（要认出"上一个 run 的最后动作是回填且没收尾"得新增判据，收益只在这个窄窗口）。
   * 起步解析输给了中止（abortedWhileResolving）的 run 也不收尾：手里只有宿主工具表，Socket 的 onTurnEnd 判不准（如 handoff 认不出
   * 自家工具），与其按残缺工具表收尾，不如同属上面那个残余窗口。
   * 解析赢了、但写 tools_bound 之前就被中止（!boundWritten）的 run 同理不收尾：本 run 没有 tools_bound，收尾轮若判出 stop / handoff
   * 就成了"没有开头标记却以 run_ended 收场"，违反"每个 run 以 tools_bound 开头"（只许以 run_paused 收尾）；按中止暂停，并入同一残余窗口
   */
  const backfilled = new Set(
    input
      .filter((d) => d.type === "core.tool_result")
      .map((d) => (d.payload as { toolCallId: string }).toolCallId),
  )
  let closeBackfilledBatch =
    boundWritten &&
    !abortedWhileResolving &&
    pendingBefore.length > 0 &&
    pendingBefore.every((c) => backfilled.has(c.payload.toolCallId))

  while (true) {
    // 宿主中止：先于投影与"补齐 pending"检查。先于补齐：否则上一轮在工具批中途被中止时，余下的调用会在这里被当成 pending
    // 继续执行，一轮一个直到跑完才暂停 —— 中止就成了空话；没执行的调用留作 pending，恢复时再补。
    // 先于投影：不问模型的 run 不该触发阈值整理、往日志里写 compaction（回填收尾在非停止中止下放行时，投影仍可能写一条阈值整理，
    // 属下面"非停止中止照样收尾"取舍的附带效果）。
    // 例外：第一次迭代要做回填收尾、且中止不是用户停止（断线、丢租约）时先让收尾轮跑——"这批该收尾"只在内存里，
    // 这里暂停就永远丢了（补跑段的 pending 留在日志里、下个 run 还能补，收尾没有这个退路）；收尾没结局时下一次迭代照常在这里暂停
    if (cfg.signal?.aborted && !(closeBackfilledBatch && !isStopped(cfg.signal))) {
      const { events, result } = await pause("host", [
        { kind: "host", note: "host aborted before this turn started" },
      ])
      yield* events
      return result
    }
    // 上一轮的批到此一定已摘下（endTurn 里摘）；这里再清一次，防新增的 continue 出口漏摘、把本轮投影与注入收进上一批
    liveBatch = undefined
    const turnStartedAt = now()
    let timeline: readonly Event[] = await refreshTimeline()
    /** 本迭代是不是回填收尾轮的候选：只看第一次迭代，用过即清（真正进收尾还要此刻 pending 为空，见下方补跑段的 else） */
    const closingBackfill = closeBackfilledBatch
    closeBackfilledBatch = false

    // ---- 拉取 run 进行中的新输入（OnSet 建议 13）：只在要问模型的轮次、投影之前 ----
    // 补跑轮不问模型，拉了会把新输入夹在 tool_call 与补出的 tool_result 之间；触顶即暂停，拉了没人回答。
    // 回填收尾轮同理（BUG-261212-5）：本迭代不问模型，收尾没结局时下一轮照常拉
    if (
      cfg.pullInput !== undefined &&
      turns < maxTurns &&
      !closingBackfill &&
      pendingToolCalls(timeline).length === 0
    ) {
      let raw: unknown = []
      let thrown: { value: unknown } | undefined
      try {
        raw = await cfg.pullInput({ sessionId, turn: turns + 1, timeline })
      } catch (err) {
        thrown = { value: err }
      }
      // 拉取期间被中止：不论回调返回什么、抛了什么（宿主常把同一个 signal 传给读库，回调因此 reject），一条都不写，
      // 回顶部按"本轮开始前中止"暂停——宿主没见到写入事件就不认领，消息仍在队列
      if (cfg.signal?.aborted) continue
      /** 回调抛错、或校验拉到的图片引用时存储抛错：多半是宿主读库之类的瞬时失败，只记一条（模型不可见），当这次没有、run 照跑 */
      const hostFailure = async (message: string): Promise<Event[]> =>
        append([
          {
            type: "core.error",
            actor: "system",
            payload: { category: "host", message, retryable: true, detail: { phase: "pullInput" } },
          },
        ])
      if (thrown !== undefined) {
        // 消息还在宿主队列里
        const errors = await hostFailure(`pullInput threw: ${describeThrown(thrown.value)}`)
        yield* errors
        timeline = [...timeline, ...errors]
      } else {
        let pulled: EventDraft[]
        /** 不合规的话（形状、类型、图片引用归属）；undefined 即合规 */
        let problem: string | undefined
        /** 校验图片引用时存储自己抛的错 */
        let storageFailure: { value: unknown } | undefined
        try {
          pulled = checkPulledDrafts(raw, registry)
        } catch (err) {
          pulled = []
          problem = describeThrown(err)
        }
        // 拉到的全部草稿合成一批校验（与起步 input 同口径）
        if (problem === undefined) {
          try {
            problem = await checkImageRefs(pulled.flatMap(draftParts), {
              sessionId,
              blobs: cfg.blobs,
              timeline,
              cache: imageCache,
            })
          } catch (err) {
            storageFailure = { value: err }
          }
        }
        // 校验期间被中止：与拉取期间中止同一处置，一条不写
        if (cfg.signal?.aborted) continue
        if (problem !== undefined) {
          // 返回值不合规是确定性的宿主代码错误（或失效的图片引用）：fail-closed，以 error 收口（中途已有半个 run 的日志，回放看得见断在哪）
          const { events, result } = await fail({
            category: "input",
            message: problem,
            retryable: false,
            detail: { phase: "pullInput" },
          })
          yield* events
          return result
        }
        if (storageFailure !== undefined) {
          // 与回调抛错同一口径：这一批当没拉到，宿主没见到写入事件就不认领，下一空档再拉
          const errors = await hostFailure(
            `reading a blob referenced by pulled input failed: ${describeThrown(storageFailure.value)}`,
          )
          yield* errors
          timeline = [...timeline, ...errors]
        } else if (pulled.length > 0) {
          const written = await append(pulled)
          yield* written
          // 整体重绑：本轮后面的投影、ctx.timeline、executeToolCalls 的拼接都要看到拉进来的事件
          timeline = [...timeline, ...written]
        }
      }
    }
    // 上一次模型请求的真实用量：日志最后一条 budget_usage（续跑时上次 run 的也算）。感知用它校准估算，预算用它算上下文大小
    const lastUsage = lastBudgetUsage(timeline)?.payload.tokens

    // 投影：模型本轮看什么。策略新造的事件（阈值 compaction）先入日志 —— 模型可见 ⟺ 已记录
    const projected = project({
      timeline,
      model,
      budget: {
        contextLimit: capabilities.contextWindow,
        ...(cfg.projection?.reserveTokens !== undefined
          ? { reserveTokens: cfg.projection.reserveTokens }
          : {}),
      },
      registry,
      sessionId,
      now: turnStartedAt,
      newId,
      ...(cfg.projection?.strategies ? { strategies: cfg.projection.strategies } : {}),
      ...(cfg.projection?.estimate ? { estimate: cfg.projection.estimate } : {}),
    })
    if (projected.emitted.length > 0) {
      await log.append(projected.emitted)
      lastSeq += projected.emitted.length
      yield* projected.emitted
    }

    const emitted: EventDraft[] = []
    // 本批工具活动：同一个对象随落随更，Socket 经 ctx.batch 只读
    const batch: MutableToolBatch = { calls: [], results: [], held: [], resumed: false, events: [] }
    const ctx: TurnContext = {
      session: { id: sessionId, turn: turns + 1 },
      ...(cfg.principal ? { principal: cfg.principal } : {}),
      events: projected.events,
      timeline,
      log,
      ...(cfg.blobs ? { blobs: cfg.blobs } : {}),
      ...(cfg.memory ? { memory: cfg.memory } : {}),
      tools: baseTools,
      model,
      capabilities,
      budget: {
        contextLimit: capabilities.contextWindow,
        targetTokens: projected.stats.targetTokens,
        autoTruncates: projected.stats.autoTruncates,
        used: projected.stats.estimatedTokens,
        contextTokens: projected.stats.contextTokens,
        tokensSpent,
        turns,
        toolCalls: toolCallsTotal,
        wallMs: turnStartedAt - startedAt,
        ...(lastUsage ? { lastUsage } : {}),
      },
      ...(cfg.signal ? { signal: cfg.signal } : {}),
      batch,
      emit: (d) => emitted.push(d),
    }
    const flush = async (): Promise<Event[]> => {
      const events = await append(emitted.splice(0))
      return events
    }

    // ---- 先补齐日志里没结果的 tool_call（上次暂停 / 崩溃留下的），再问模型 ----
    const pending = pendingToolCalls(timeline)
    if (pending.length > 0) {
      // 补跑：本批 = 遗留调用所在那批（含上次已落的结果），Socket 据 resumed 分辨"没有新的模型输出"
      const located = toolBatchOf(timeline, pending)
      batch.calls.push(...located.calls)
      batch.results.push(...located.results)
      batch.resumed = true
      // 补跑批从这里开始（R8）：此后落盘的结果、started、Socket 留痕进 batch.events
      liveBatch = batch
      const settled = yield* executeToolCalls(ctx, pending, timeline, {
        cfg,
        sockets,
        append,
        flush,
        batch,
        imageCache,
        startedNotRun,
      })
      toolCallsTotal += settled.executed
      // 补跑执行的也计入本 run 的工具预算（BUG-261212-4）：endTurn 里 budget 的 onTurnEnd 据此拦，否则审批续跑能越过上限多跑一批
      ctx.budget.toolCalls = toolCallsTotal
      // 用户停止、或其它中止（断线、丢租约）落在批中途时不进 onTurnEnd：余下的调用还 pending，
      // Socket 判出 handoff / done 就会把它们带进一个不是 paused 的结局
      if (settled.interruptions.length > 0 || isStopped(cfg.signal) || abortedMidBatch(cfg.signal, batch)) {
        const interruptions = withBatchAbortNote(settled.interruptions, abortedMidBatch(cfg.signal, batch))
        const { events, result } = await pause(pauseReasonOf(interruptions), interruptions)
        yield* events
        return result
      }
      // 被打断的那一轮（上次 run 的模型输出 + 这次补齐的结果）到此才算结束：让 Socket 收尾（如 handoff 模块按日志重建交接意图）。
      // 都无意见则继续：结果已入日志，重读时间线让模型看到（若宿主已中止，下一轮开头就会暂停）
      const ended = yield* endTurn(ctx, "continue", flush)
      if (ended) return ended
      continue
    } else if (closingBackfill) {
      // ---- 回填收尾轮（BUG-261212-5）：input 补齐了上次那批的最后几个结果，这批到此才算结束，先让 Socket 收尾再问模型 ----
      // 原批按 id 锚定（调用都已有结果也能定位），calls / results 照补跑段预置；本迭代不执行工具、不问模型
      const located = toolBatchOf(timeline, pendingBefore)
      batch.calls.push(...located.calls)
      batch.results.push(...located.results)
      batch.resumed = true
      ctx.budget.toolCalls = toolCallsTotal
      // 收尾轮不执行工具，没有执行段那两道中止检查：循环顶部之后、投影期间到达的用户停止要在这里拦，
      // 否则用户已停止仍可能被 stopAfter 判 done、被 handoff 开出新会话。
      // 只拦用户停止：非停止中止（断线、丢租约）照样进 onTurnEnd，与补跑段、模型轮"一批已全部有结果"时同口径——
      // 这里暂停会把只在内存里的"这批该收尾"丢掉，下一个 run 起步已没有 pending、原症状复现（审查返修）。
      // 收尾没结局就 continue，在循环顶部按中止暂停
      if (isStopped(cfg.signal)) {
        const { events, result } = await pause("host", [
          { kind: "host", note: "host aborted at the end of the turn" },
        ])
        yield* events
        return result
      }
      // 有新用户消息时由各 Socket 自己判（stopAfter 见批后有 user_message 不收尾，handoff 的意图作废），core 不预判。
      // 回填收尾批从这里开始（R8）：本迭代不执行工具，onTurnEnd 时 batch.events 为空（回填的结果属于起步 input，不在批里）
      liveBatch = batch
      const ended = yield* endTurn(ctx, "continue", flush)
      if (ended) return ended
      continue
    }
    if (turns >= maxTurns) {
      const note = `reached the per-run turn limit of ${maxTurns}`
      const { events, result } = await pause("budget", [{ kind: "budget", note, code: MAX_TURNS_PAUSE_CODE }])
      yield* events
      return result
    }
    turns++
    ctx.session.turn = turns
    ctx.budget.turns = turns

    // ---- beforeModel：脑子改投影、增删工具、注入 system_note。补丁顺序合并：后一个 Socket 看到前一个改过的 ----
    let visible = ctx.events
    let tools = baseTools
    let systemPrompt = baseSystemPrompt
    /** 只向厂商声明、不载入上下文的工具名（L1）：后一个 Socket 给了就整体替换 */
    let deferredTools: ReadonlySet<string> = new Set()
    for (const [index, s] of sockets.entries()) {
      let patch: BeforeModelPatch | undefined
      try {
        patch = await s.beforeModel?.(ctx)
      } catch (error) {
        // 抛错的 Socket 之后的不再问；本轮不问模型（视图、工具未定），以 error 收尾（见 hookFailed）
        const { events, result } = await hookFailed(
          flush,
          { phase: "beforeModel", index, socket: s, error },
          { note: "host aborted before the model request" },
        )
        yield* events
        return result
      }
      if (!patch) continue
      if (patch.events) visible = patch.events
      if (patch.tools) tools = patch.tools
      if (patch.systemPrompt !== undefined) systemPrompt = patch.systemPrompt
      if (patch.deferredTools) deferredTools = new Set(patch.deferredTools)
      ctx.events = visible
      ctx.tools = tools
    }
    // 钩子期间 emit 的草稿：入日志，且本轮就让模型看到（运维类型与 ext.* 除外，与投影同一口径）
    const injected = await flush()
    yield* injected
    visible = [...visible, ...injected.filter((e) => !isModelInvisibleByDefault(e.type))]
    ctx.events = visible
    ctx.tools = tools
    // 进 budget_usage.contextEstimate 的估算取真正送出的视图（补丁改过、注入追加后），不是投影那一刻的：
    // contextOverheadOf 拿"真实 − 它"当固定开销，本轮注入的说明 / 快照若漏算，就被当成开销、下一轮再随时间线估一遍，
    // 感知、到线请求与阈值兜底一起高估（全库审查 2026-11-25 #20）。ctx.budget.used 仍是投影估算（beforeModel 时的读数）
    // 模型写过、眼前还看得到的笔记只送一遍，被拒后移出的媒体送出时是占位，都按送出的样子估（与 project() 同口径）；本轮里又缩减了就重算，见下面的重试循环
    let omitted = omittedMediaOf(timeline)
    const estimateSent = () => {
      const estimate = omissionAwareEstimate(omitted, cfg.projection?.estimate ?? roughTokenEstimate)
      const sent = withoutRepeats(visible)
      return { total: estimateTotal(sent, estimate), thinking: estimateThinking(sent, estimate) }
    }
    let sentEstimate = estimateSent()

    // 钩子期间被中止（beforeModel 读库、等快照时用户停止）：问模型是副作用动作，之前再查一次（OPT-261208-1）。
    // 官方降级层把 signal 交给 fetch、已中止即抛，本来也不会发出；自写降级层不看 signal 时会照问一次、把这轮答完。
    // 本轮注入已落盘，与"钩子抛错时已中止"同一句 note
    if (cfg.signal?.aborted) {
      const { events, result } = await pause("host", [
        { kind: "host", note: "host aborted before the model request" },
      ])
      yield* events
      return result
    }

    // ---- 问模型（瞬断有限重试，见 retry.ts）----
    // 每次尝试重新 toRequest + stream；beforeModel 钩子不重跑（视图、工具、说明都是本轮已定的）。
    // 只有本次尝试一块模型输出都没收到时才重试（判据是 attemptOutput：落了日志的块，加上压着、还没落盘的调用）：
    // 收了半截再重说，日志里就有两份半截。
    let outcome: LoweringOutcome | undefined
    const modelEvents: Event[] = []
    /**
     * 本轮视图里的图片引用换回内联（媒体引用方案）：只给 toRequest，不回写 ctx.events（Socket 与估算仍看引用）。
     * 成功一次后瞬断重试复用同一份；存储故障（非 not_found）在 try 里抛出，走模型调用失败与重试判定
     */
    let hydrated: Event[] | undefined
    /** 本次模型调用里写下的缩减记录：`timeline` 是轮初快照，看不到它们，算 `omitted` 时要拼上 */
    const omissions: Event[] = []
    /** 本次模型调用累计移出的媒体数，只进错误的 detail */
    let mediaOmitted = 0
    /** 本会话已用过的 toolCallId：模型新给的调用 id 与它们撞了（或为空）就改写，见 withUniqueToolCallId */
    const usedCallIds = toolCallIdsOf(timeline)
    /**
     * 压着的调用（BUG-261212-3）：模型输出里最近一个 tool_call 先不落盘，等后面又有输出（说明它是完整的）或流结束、结局确定再落。
     * 结局（length / aborted / error / 流抛错）只在流结束时才知道、只在内存里；边流边落的话"调用"与它的"没执行"回执是两次 append，
     * 中间写库失败或进程死掉，下一个 run 就把这条可能半截的调用当普通 pending、在模型读到用户新话之前补跑。
     * 压着之后：正常结局单独落它（仍在下面的 try 里，写失败与流抛错同一出口）；其余结局与回执同一次 append（要么都在要么都不在）。
     * 与 `ToolBatch.held`（批里挂起等外部答复的调用）无关，所以叫 heldCall。
     * 只在它所在的 append 成功之后才清掉；进程死在压着期间，它从未落盘，等价于"在收到它之前死掉"。
     * 降级层都是整次响应流完才交草稿（onDelta 是另一条通道），压一条不增加宿主可见的延迟
     */
    let heldCall: EventDraft | undefined
    /** 压着的调用 + 它的"没执行"回执（回执 parentId 指向调用的预生成 id）；没压着就是空 */
    const heldCallWithReceipt = (text: string): EventDraft[] =>
      heldCall === undefined
        ? []
        : [heldCall, notExecutedResult(preIdOf(heldCall), heldCall.payload as ToolCallEvent["payload"], text)]
    for (let attempt = 1; ; attempt++) {
      let failure: ModelCallFailure | undefined
      /**
       * 本次尝试的模型输出块数，判据"落了就不重试"。压着的调用在压下时就计一次、放出时不再计。
       * 由此比以前更保守一处：第一个调用放出的那次 append 本身失败（写库抛错被当成流抛错），以前它没落成、计数仍是 0 会重试，
       * 现在已计 1、不重试，按模型失败收尾（调用与回执同批落）。
       * 计数可能比实际落盘的多：压着 A 时 B 到达、放出 A 那次 append 失败，B 已计数却被丢弃（从未落盘），
       * 错误里的 partialOutput 报 2 而日志里只有 A。只影响诊断字段，不影响判定（大于 0 即不重试）
       */
      let attemptOutput = 0
      try {
        // outgoingView 换占位、去重复，之后才换回引用：已移出的图不读 BlobStore。都不回写 ctx.events
        hydrated ??= await hydrateImageRefs(outgoingView(visible, omitted), {
          blobs: cfg.blobs,
          cache: imageCache,
        })
        const request = lowering.toRequest({
          events: hydrated,
          tools: tools.map((t) => deferredToolSpecOf(t, deferredTools.has(t.name))),
          model,
          ...(systemPrompt !== undefined ? { systemPrompt } : {}),
          // 取完整日志的第一条，不取视图的：整理、裁剪与 Socket 换视图都会改掉视图第一条
          ...(timeline[0] !== undefined ? { rootEventId: timeline[0].id } : {}),
        })
        cfg.onLandings?.(lossesOf(request), request)
        const streamCtx: LoweringStreamContext = {
          ...(cfg.signal ? { signal: cfg.signal } : {}),
          ...(cfg.onDelta ? { onDelta: cfg.onDelta } : {}),
        }
        const stream = lowering.stream(request, streamCtx)
        while (true) {
          const step = await stream.next()
          if (step.done) {
            outcome = step.value
            // 正常结局（BUG-261212-3）：压着的调用是完整的，在这里单独落——留在 try 里，写库失败与流抛错走同一出口
            // （宿主已中止的暂停、否则 fail()，调用与回执同批），日志照样以终结事件收口；length / aborted 留给循环后与回执同批落
            if (heldCall !== undefined && endsNormally(outcome.stopReason)) {
              const released = await append([heldCall])
              heldCall = undefined
              modelEvents.push(...released)
              yield* released
            }
            break
          }
          const draft = withUniqueToolCallId(step.value, usedCallIds, () => newId(now()))
          if (draft.type === "core.tool_call") {
            // 新调用到了：它压下，手里原来压着的那条后面又有了输出、是完整的，先单独落
            attemptOutput++
            if (heldCall !== undefined) {
              const released = await append([heldCall])
              heldCall = undefined
              modelEvents.push(...released)
              yield* released
            }
            heldCall = draft
            continue
          }
          // 其它块立刻入日志，宿主随即拿到；压着的调用后面有了输出、是完整的，与这块同一次 append 放出，顺序不变
          const appended = await append(heldCall !== undefined ? [heldCall, draft] : [draft])
          heldCall = undefined
          modelEvents.push(...appended)
          attemptOutput++
          yield* appended
        }
      } catch (err) {
        // 降级层异常：缺 key、翻译不出合法请求（不重试），或网络断开（重试）。
        // 这里不单独写压着的调用：try 里任何一次 append 失败也会落到这里，它的落盘完全由下面的失败出口（与回执同批）负责，
        // 否则会再单写一次调用、造出"有调用无回执"
        failure = { kind: "thrown", error: err }
      }
      if (outcome) {
        // 失败的尝试也花了 token（缓存读、被掐前的输入），一并记账
        tokensSpent += outcome.usage.input + outcome.usage.output
        ctx.budget.tokensSpent = tokensSpent
        ctx.budget.lastUsage = outcome.usage
        if (outcome.stopReason === "error")
          failure = {
            kind: "outcome",
            message: outcome.errorMessage ?? "model response failed",
            ...(outcome.retryable !== undefined ? { retryable: outcome.retryable } : {}),
            ...(outcome.rejected !== undefined ? { rejected: outcome.rejected } : {}),
            ...(outcome.rejectedMedia !== undefined ? { rejectedMedia: outcome.rejectedMedia } : {}),
          }
      }
      ctx.budget.wallMs = now() - startedAt
      if (!failure) break

      const base =
        failure.kind === "thrown"
          ? {
              category: "lowering",
              message: errorMessageOf(failure.error),
              detail: { name: (failure.error as { name?: string } | null)?.name ?? "Error" } as Record<
                string,
                unknown
              >,
            }
          : {
              category: "provider",
              message: failure.message,
              detail: { usage: outcome?.usage } as Record<string, unknown>,
            }

      // ---- 媒体被厂商拒收：移出一部分再问（逐级，见 planOmission）----
      // 请求没到模型那里，模型没有自决的机会；不缩减，之后每个 run 都带着同一批图被拒，会话就此卡死。所以不设开关。
      // 判在瞬断之前：中转站会把上游的 400 包成 5xx，按瞬断重试只会原样再被拒。
      const rejection = attemptOutput === 0 && !cfg.signal?.aborted ? mediaRejectionOf(failure) : undefined
      const omission =
        rejection !== undefined
          ? planOmission({
              // 换回引用之后的视图：厂商点名的是字节，引用形态上比不出来。片段下标与 visible 一致
              visible: hydrated ?? visible,
              omitted,
              accepted: acceptedMediaOf(capabilities),
              reason: rejection,
              rejectedMedia: rejectedMediaOf(failure),
              timeline,
            })
          : undefined
      if (rejection !== undefined && omission !== undefined) {
        // 错误与缩减记录同一次 append，且在重试之前：重试成功时它必须先于模型输出存在，进程死在重试前也不会让下一个 run 再被拒一次
        const written = await append([
          {
            type: "core.error",
            actor: "system",
            payload: {
              ...base,
              retryable: true,
              detail: { ...base.detail, attempts: attempt, willRetry: true, mediaOmitted: omission.count },
            },
          },
          {
            type: "core.media_omitted",
            actor: "system",
            payload: { reason: rejection, stage: omission.stage, parts: omission.parts },
          },
        ])
        yield* written
        omissions.push(...written)
        mediaOmitted += omission.count
        omitted = omittedMediaOf([...timeline, ...omissions])
        // 送出的内容变了，估算必须重算：它进 budget_usage.contextEstimate，不重算下一轮的固定开销校准会偏
        sentEstimate = estimateSent()
        hydrated = undefined
        outcome = undefined
        // 写库的 await 期间可能到达中止，再次请求是副作用动作，之前再查一次
        if (cfg.signal?.aborted) {
          const { events, result } = await pause("host", [
            { kind: "host", note: "host aborted before retrying the model request" },
          ])
          yield* events
          return result
        }
        // 不退避、不消耗重试次数（循环头会加 1）；之前的瞬断次数保留
        attempt--
        continue
      }

      const transient = retry.isTransient(failure)
      const canRetry = transient && attemptOutput === 0 && attempt < retry.maxAttempts && !cfg.signal?.aborted
      // 宿主中止导致的失败（连接阶段被掐：fetch 抛出的是 signal.reason，不一定是 AbortError）是暂停不是错误
      if (!canRetry && cfg.signal?.aborted) {
        // 抛错前已落日志的调用来自一次没说完的响应，与下面 aborted 出口同样收尾后再暂停。
        // 压着的调用与回执同批落在暂停之前——用户停止也在这里落（文案随停止原因），不能留给 pause() 的 settleStopped
        // 另起一次 append，那正是要消除的窗口；其余已落的调用照旧（用户停止时交给 settleStopped）
        const dropped = await append([
          ...heldCallWithReceipt(interruptedTextOf(cfg.signal)),
          ...droppedCallResults(modelEvents, cfg.signal),
        ])
        heldCall = undefined
        const { events, result } = await pause("host", [
          { kind: "host", note: "host aborted the model request" },
        ])
        yield* dropped
        yield* events
        return result
      }
      if (!canRetry) {
        // 这次响应里已落日志的调用一并收尾成"没执行"（与停止收尾同一形状）：error 结局不能带着 pending，
        // 否则下一个 run 在用户的新话之后、模型读到它之前就先补跑一条可能入参截断的调用。
        // 压着的调用与回执并进 fail() 的 settle，与 core.error + run_ended 同一次 append（草稿原样传、不展开复制，预生成 id 靠同一性）
        const dropped = [
          ...heldCallWithReceipt(MODEL_FAILED_NOT_EXECUTED_TEXT),
          ...notExecutedResults(modelEvents, MODEL_FAILED_NOT_EXECUTED_TEXT),
        ]
        const { events, result } = await fail(
          {
            ...base,
            retryable: transient,
            detail: {
              ...base.detail,
              attempts: attempt,
              ...(attemptOutput > 0 ? { partialOutput: attemptOutput } : {}),
              ...(mediaOmitted > 0 ? { mediaOmitted } : {}),
            },
          },
          dropped,
        )
        yield* events
        return result
      }
      const delayMs = retry.delayFor(attempt)
      // 将要重试的失败也进日志：宿主与 eval 看得见发生过什么，模型看不见（运维事件）
      yield* await append([
        {
          type: "core.error",
          actor: "system",
          payload: {
            ...base,
            retryable: true,
            detail: { ...base.detail, attempts: attempt, willRetry: true, delayMs },
          },
        },
      ])
      outcome = undefined
      await retry.sleep(delayMs, cfg.signal)
      if (cfg.signal?.aborted) {
        const { events, result } = await pause("host", [
          { kind: "host", note: "host aborted while waiting to retry" },
        ])
        yield* events
        return result
      }
    }
    if (!outcome)
      throw new Error("runLoop internal error: the model call produced neither an outcome nor a failure")

    // 模型输出到此收完：本批从这里开始（R8），挂在 R7 收尾 append 之前——触顶 / 中止时压着那条的回执要进 batch.events。
    // 重试前记的 core.error 与 beforeModel 注入都在此之前，不算批里的活动
    liveBatch = batch

    // ---- 压着的调用按结局落盘（BUG-261212-3），都在 afterModel 之前 ----
    // 正常结局（toolUse / stop 等）已在流循环里单独落；到这里还压着的只有 length 与 aborted，与它的"没执行"回执同一次 append。
    // 这次写失败照旧抛出生成器（不在 try 里）：调用与回执同批，要么都在要么都不在，没有 pending 留给下一个 run。
    // 回执是循环的判定、不是模型输出：不进 modelEvents（afterModel 只看模型输出），但登记进 batch.results 并 yield
    /**
     * 输出触顶（OPT-261125-2）时不执行的那个调用：流结束时还压着的那条，即响应的最后一块。各降级线触顶时都会按半截入参
     * 把它吐出来（形状见 OUTPUT_LIMIT_NOT_EXECUTED_TEXT），pi 版还可能补成合法对象，所以在任何 Socket / 审批 / 校验之前就收尾。
     * 调用后面还有输出（`[call A, text] + length`）的 A 已经说完，照常走管线（参数是字符串的除外，见 executeToolCalls）——不再按"calls 里最后一个"判
     */
    let truncatedCallId: string | undefined
    if (heldCall !== undefined) {
      const truncated = outcome.stopReason === "length"
      const landed = await append(
        heldCallWithReceipt(truncated ? OUTPUT_LIMIT_NOT_EXECUTED_TEXT : interruptedTextOf(cfg.signal)),
      )
      heldCall = undefined
      const [call, receipt] = landed as [ToolCallEvent, ToolResultEvent]
      modelEvents.push(call)
      batch.results.push(receipt)
      if (truncated) truncatedCallId = call.payload.toolCallId
      yield* landed
    }

    for (const e of modelEvents) if (e.type === "core.tool_call") batch.calls.push(e as ToolCallEvent)
    for (const [index, s] of sockets.entries()) {
      try {
        await s.afterModel?.(ctx, modelEvents)
      } catch (error) {
        // 这次响应里的调用一律收尾成"没执行"再以 error 收口（与模型响应半途失败同一形状）：留作 pending 的话，
        // 下一个 run 在用户的新话之后、模型读到它之前就先补跑。宿主已中止时与下面 aborted 出口同样收尾后暂停。
        // 已随调用落了回执的（触顶 / 中止时压着的那条）跳过，否则一个调用两条结果
        const answered = answeredIdsOf(batch)
        const { events, result } = await hookFailed(
          flush,
          { phase: "afterModel", index, socket: s, error },
          {
            note: "host aborted the model response",
            settle: droppedCallResults(modelEvents, cfg.signal, answered),
          },
          notExecutedResults(modelEvents, HOOK_FAILED_NOT_EXECUTED_TEXT, answered),
        )
        yield* events
        return result
      }
    }
    yield* await flush()

    if (outcome.stopReason === "aborted") {
      // 这次响应没说完：降级层可能按已累积的半截入参吐出 tool_call（不保证是完整的块），所以这些调用一律收尾成"没执行"
      // 再暂停、不进 onTurnEnd，不留作 pending——否则下一个 run 在用户的新话之后、模型读到它之前就先补跑。
      // 最后那个已随调用同批落了回执，这里只收尾前面那些（另起一次 append，入参完整、风险低一档，见方案 R7 残余窗口）
      const dropped = await append(droppedCallResults(modelEvents, cfg.signal, answeredIdsOf(batch)))
      const { events, result } = await pause("host", [
        { kind: "host", note: "host aborted the model response" },
      ])
      yield* dropped
      yield* events
      return result
    }

    // ---- 执行工具 ----
    const calls = modelEvents.filter((e): e is ToolCallEvent => e.type === "core.tool_call")
    let interruptions: Interruption[] = []
    if (calls.length > 0) {
      const settled = yield* executeToolCalls(ctx, calls, [...timeline, ...injected, ...modelEvents], {
        cfg,
        sockets,
        append,
        flush,
        batch,
        imageCache,
        startedNotRun,
        ...(truncatedCallId !== undefined ? { truncatedCallId } : {}),
      })
      toolCallsTotal += settled.executed
      ctx.budget.toolCalls = toolCallsTotal
      interruptions = settled.interruptions
    }

    yield* await append([
      {
        type: "core.budget_usage",
        actor: "system",
        payload: {
          tokens: outcome.usage,
          toolCalls: calls.length,
          wallMs: now() - turnStartedAt,
          contextEstimate: sentEstimate.total,
          thinkingEstimate: sentEstimate.thinking,
          model: { provider: model.provider, id: model.id },
        },
      },
    ])

    // 用户停止或其它中止在工具批中途：余下调用还 pending，同样不进 onTurnEnd（见续跑处）
    if (
      interruptions.length > 0 ||
      (calls.length > 0 && isStopped(cfg.signal)) ||
      abortedMidBatch(cfg.signal, batch)
    ) {
      interruptions = withBatchAbortNote(interruptions, abortedMidBatch(cfg.signal, batch))
      const { events, result } = await pause(pauseReasonOf(interruptions), interruptions)
      yield* events
      return result
    }

    // ---- 本轮结束：第一个给出意见的 Socket 决定；都无意见时按有没有工具调用 ----
    const ended = yield* endTurn(ctx, calls.length > 0 ? "continue" : "stop", flush)
    if (ended) return ended
  }

  /**
   * 一轮的收尾：问 onTurnEnd（第一个给意见的定）、落下钩子留的痕，按决定收口。
   * 返回 RunResult 即整个 run 到此结束；返回 undefined 即继续下一轮。
   * 正常路径在模型输出与工具都处理完之后调；续跑补齐 pending 之后、宿主经 input 回填补齐最后几个结果后（回填收尾轮）也调 ——
   * 被审批 / 中止 / 客户端工具打断的那一轮到那时才算结束，
   * 否则它永远没有 onTurnEnd，模块在那一轮记下的决定（如 handoff 的交接意图）就丢了（R2）。
   */
  async function* endTurn(
    ctx: TurnContext,
    fallback: TurnDecision,
    flush: () => Promise<Event[]>,
  ): AsyncGenerator<Event, RunResult | undefined> {
    // 工具批跑完才到这里：墙钟刷新到此刻，onTurnEnd（budget 的 wallMs 上限）看得见本轮工具耗时，
    // 否则慢工具要到下一轮模型调用后才计入、上限多放一整轮（全库审查 2026-11-25 #24）
    ctx.budget.wallMs = now() - startedAt
    let decision: TurnDecision = fallback
    for (const [index, s] of sockets.entries()) {
      let d: TurnDecision | undefined
      try {
        d = await s.onTurnEnd?.(ctx)
      } catch (error) {
        // 不能按"无意见"往下走：budget 之类的 onTurnEnd 是在决定该不该停，跳过它就是越过上限（fail-closed）。
        // 到这里本轮工具已全部落了结果（有中断的轮不进 onTurnEnd），没有 pending 要收尾
        const { events, result } = await hookFailed(
          flush,
          { phase: "onTurnEnd", index, socket: s, error },
          { note: "host aborted at the end of the turn" },
        )
        yield* events
        return result
      }
      if (d !== undefined) {
        decision = d
        break
      }
    }
    // 本批到此结束（R8）：onTurnEnd 已问完，之后的留痕、交接、终结事件不算批里的活动
    liveBatch = undefined
    yield* await flush()

    if (decision === "continue") return undefined
    if (decision === "stop") {
      // 终结记号：跑完了。RunResult.lastSeq 包含这一条
      yield* await append([{ type: "core.run_ended", actor: "system", payload: { status: "done" } }])
      return { status: "done", sessionId, lastSeq }
    }
    if ("pause" in decision) {
      // Socket 要求暂停就一定暂停：意见里不合规的地方（原因码格式、reason 不在闭集）由 resolveSocketPause 改正，
      // 改正处记一条模型不可见的非终结 core.error——标注写错不能把受控暂停变成 error、丢掉续跑凭据，也不静默
      const { interruption, error } = resolveSocketPause(decision.pause)
      if (error !== undefined) {
        yield* await append([{ type: "core.error", actor: "system", payload: error }])
      }
      const { events, result } = await pause(interruption.kind, [interruption])
      yield* events
      return result
    }

    // ---- 交接：旧会话记 handoff，新会话开头 = 摘要说明 + 脑子带来的开场事件（如 pin）+ 触发消息 ----
    const intent = decision.handoff
    const toSessionId = intent.toSessionId ?? newId(now())
    const handoffEvents = await append([
      {
        type: "core.handoff",
        actor: intent.by ?? "model",
        payload: {
          toSessionId,
          summary: intent.summary,
          reason: intent.reason,
          ...(intent.triggerMessage !== undefined ? { triggerMessage: intent.triggerMessage } : {}),
        },
      },
    ])
    yield* handoffEvents
    const at = now()
    // 发起者如实记（#52）：触发消息要对照旧会话完整时间线判是不是用户的原话
    const opening = handoffOpeningDrafts(intent, handoffEvents[0] as Event, await refreshTimeline())
    const openingEvents = opening.map((d, i) =>
      createEvent(registry, { ...d, sessionId: toSessionId, seq: i + 1, at, id: newId(at) }),
    )
    // 开场写进新会话但不 yield（#55）：runLoop 只产出本会话的事件，消费方（server 的 SSE / onEvent、AG-UI 线程）
    // 都按"事件属于 sessionId"处理，混进别的会话会让 SSE id 倒退、前端旧线程多出消息、观测记错会话。
    // 新会话的开场经 RunResult.toSessionId 从日志读
    await log.append(openingEvents)
    // 新会话开场写成之后才在旧会话落终结记号：开场写失败时 run 抛错，旧会话判 interrupted，与"交接没完成"一致
    yield* await append([
      { type: "core.run_ended", actor: "system", payload: { status: "handoff", toSessionId } },
    ])
    await cfg.onHandoff?.(sessionId, toSessionId)
    return { status: "handoff", sessionId, lastSeq, toSessionId }
  }
}

/**
 * 中止（任何原因）落在工具批中途：signal 已中止且本批还有调用没落结果（全库审查 2026-11-25 #11）。
 * executeToolCalls 见到中止只 break、不推中断，余下调用留作 pending；此时再进 onTurnEnd，Socket 判出 handoff / stop
 * 就会带着 pending 以非 paused 结局收场（旧会话留一条过期的写调用等人重放）。用户停止由 isStopped 那支另判
 */
function abortedMidBatch(signal: AbortSignal | undefined, batch: MutableToolBatch): boolean {
  if (!signal?.aborted) return false
  const answered = answeredIdsOf(batch)
  return batch.calls.some((c) => !answered.has(c.payload.toolCallId))
}

/**
 * 一个调用的"没执行"收尾结果（isError，不执行）。`callId` 是调用事件的 id：已落日志的取 `call.id`，
 * 还压着、要与回执同批落的取预生成 id（BUG-261212-3）
 */
function notExecutedResult(callId: string, payload: ToolCallEvent["payload"], text: string): ToolResultDraft {
  return frameworkResult(callId, payload, text)
}

/**
 * 循环自己写的工具结果（停止、中断、结果未知、拦截、审批拒绝等）的唯一出口（可信通道 §3.7）：isError、事件 trust 缺省 system——
 * 这是框架的话，工具结果位置不加框。文案里回显模型给的工具名一律经 `quoteToolName`。
 * 含外部原文的失败（`Invalid arguments` / `Tool execution failed`）不走这里，照旧 untrusted。
 * `trust` 只有审批人写了理由的拒绝传 principal（整条是审批人的话）
 */
function frameworkResult(
  parentId: string,
  call: { toolCallId: string; name: string },
  text: string,
  trust: Trust = "system",
): ToolResultDraft {
  return {
    type: "core.tool_result",
    actor: "tool",
    parentId,
    trust,
    provenance: { source: call.name },
    payload: {
      toolCallId: call.toolCallId,
      name: call.name,
      content: [{ type: "text", text }],
      isError: true,
    },
  }
}

/**
 * 一次没说完的模型响应里已落日志的 tool_call → 同形状的"没执行"收尾结果。
 * 模型失败（error 结局）与宿主中止（paused 结局）共用；只管形状，文案由调用方定。
 * `answered` 里的调用跳过：压着的那条在触顶 / 中止时已随调用同批落了回执（BUG-261212-3），再收尾就是一个调用两条结果
 */
function notExecutedResults(
  modelEvents: readonly Event[],
  text: string,
  answered: ReadonlySet<string> = new Set(),
): ToolResultDraft[] {
  return modelEvents
    .filter(
      (e): e is ToolCallEvent =>
        e.type === "core.tool_call" && !answered.has((e as ToolCallEvent).payload.toolCallId),
    )
    .map((call) => notExecutedResult(call.id, call.payload, text))
}

/**
 * 宿主中止模型响应时要先落的收尾结果。用户停止（RunStop）返回空：交给 pause() 的 settleStopped，
 * 文案随停止原因，与停止落在别处时一致（压着的那条例外，见 interruptedTextOf）
 */
function droppedCallResults(
  modelEvents: readonly Event[],
  signal: AbortSignal | undefined,
  answered: ReadonlySet<string> = new Set(),
): ToolResultDraft[] {
  return isStopped(signal)
    ? []
    : notExecutedResults(modelEvents, MODEL_INTERRUPTED_NOT_EXECUTED_TEXT, answered)
}

/**
 * 被中止的模型响应里压着的那个调用的回执文案（BUG-261212-3）：它与回执同批落，不能交给 settleStopped 另起一次 append，
 * 所以用户停止时在这里直接取停止口径（`stopTextsOf`，与 settleStopped 给没开始的调用那句相同），其它中止是"响应被中断"
 */
function interruptedTextOf(signal: AbortSignal | undefined): string {
  return isStopped(signal) ? stopTextsOf(signal?.reason).notExecuted : MODEL_INTERRUPTED_NOT_EXECUTED_TEXT
}

/**
 * 模型响应正常说完（BUG-261212-3）：不是触顶、中止或出错。压着的调用此时是完整的、单独落；
 * 其余三种结局它与"没执行"回执同批落（error 走失败出口）
 */
function endsNormally(stopReason: LoweringOutcome["stopReason"]): boolean {
  return stopReason !== "length" && stopReason !== "aborted" && stopReason !== "error"
}

/** 本批已有结果的 toolCallId */
function answeredIdsOf(batch: { results: readonly ToolResultEvent[] }): Set<string> {
  return new Set(batch.results.map((r) => r.payload.toolCallId))
}

/** 抛错的 Socket 钩子：哪一步、第几个 Socket（`sockets` 里的下标，从 0 起）、抛了什么 */
interface SocketHookFailure {
  phase: "beforeModel" | "afterModel" | "beforeTool" | "afterTool" | "onTurnEnd"
  index: number
  socket: Socket
  error: unknown
}

/**
 * Socket 钩子抛错的宿主记录（OPT-261125-1）：模型不可见的 core.error，category host，与 needsApproval 抛错同一口径。
 * 原文只进这里，不进模型可见的文本。retryable 恒 false：判不出是不是瞬时故障就当不是（全局范式）
 */
function socketHookError(failure: SocketHookFailure, extra: Record<string, unknown> = {}): ErrorPayload {
  const { phase, index, socket, error } = failure
  const label = socket.name !== undefined ? `socket ${index} (${socket.name})` : `socket ${index}`
  return {
    category: "host",
    message: `${phase} of ${label} threw: ${describeThrown(error)}`,
    retryable: false,
    detail: {
      phase,
      socket: index,
      ...(socket.name !== undefined ? { socketName: socket.name } : {}),
      ...extra,
    },
  }
}

/**
 * 批中途被中止（批里还有没落结果的调用）时一律追加宿主中断说明，即使同批已有审批 / 客户端工具中断——
 * 原因仍按 pauseReasonOf 定（审批优先），但 run_paused 必须带 note：server 的 call_not_evaluated 闸靠"中止的暂停带 note"
 * 认出批里排在后面、没走过判定的调用，漏了 note 客户端工具就能免审批回填（发版前终审）。
 * 没中止、只有别的中断时原样返回；什么中断都没有（如用户停止落在批末）照旧补这一条
 */
function withBatchAbortNote(interruptions: Interruption[], abortedMid: boolean): Interruption[] {
  if (interruptions.length > 0 && !abortedMid) return interruptions
  return [...interruptions, { kind: "host", note: "host aborted during the tool batch" }]
}

/** 时间线里全部 tool_call 的 toolCallId */
function toolCallIdsOf(timeline: readonly Event[]): Set<string> {
  const ids = new Set<string>()
  for (const raw of timeline) {
    const e = raw as CoreEvent
    if (e.type === "core.tool_call") ids.add(e.payload.toolCallId)
  }
  return ids
}

/**
 * 模型给的调用 id 在会话内必须唯一且非空（全库审查 2026-11-25 #50）：审批结论、tool_started、pending 与结果配对都按 toolCallId 认领，
 * 号池中转站或不合规的兼容端点按轮次编号（call_0）或干脆不给（Chat 线落空串）时，后一个调用会认领前一个的批准 / 拒绝 /
 * "已开始"，免审批执行或被误判。撞了就改写成 `reins_<newId>`、原值记进 `payload.meta.originalToolCallId`（不进模型上下文）；
 * 历史回放按改写后的 id 成对下发，厂商只要求同一请求里调用与结果对得上。不撞的草稿原样返回，并登记进 `used`。
 * 改写出的 id 规整成 `^[A-Za-z0-9_-]{1,64}$`（Anthropic tool_use id 的规矩，三家都收）：宿主自定义的 `newId` 可能带别的字符，
 * 不规整的话改写本身就会让每次回放 400。pi-ai Responses 的复合 id（`call_x|fc_y`）被改写后 fc_ 部分不再回放，只在撞 id 时发生
 */
function withUniqueToolCallId(draft: EventDraft, used: Set<string>, freshId: () => string): EventDraft {
  if (draft.type !== "core.tool_call") return draft
  const payload = draft.payload as ToolCallEvent["payload"]
  const original = payload.toolCallId
  if (typeof original === "string" && original.length > 0 && !used.has(original)) {
    used.add(original)
    return draft
  }
  // 规整与截断后仍撞（宿主 newId 前 58 字符恒定之类）就缀序号，保证必然结束
  const base = `reins_${freshId().replace(/[^A-Za-z0-9_-]/g, "_")}`.slice(0, 64)
  let id = base
  for (let i = 2; used.has(id); i++) id = `${base.slice(0, 63 - String(i).length)}_${i}`
  used.add(id)
  return {
    ...draft,
    payload: { ...payload, toolCallId: id, meta: { ...payload.meta, originalToolCallId: original } },
  }
}

/**
 * 起步解析输给中止时可沿用的上一份暂停凭据：时间线上最近一条 run_paused 带合规状态、且它签的 pending 与此刻一致。
 * 只看最近那一条 run_paused（不往前找更早的）；它之后若有 run 以 run_ended 收尾而 pending 恰好与它签的一致，沿用也无害——状态照常过 validateResume，awaiting 由调用方按当前时间线重算
 */
async function carriedPauseOf(
  timeline: readonly Event[],
  pendingDigest: string,
): Promise<
  | {
      state: SerializedRunState
      awaiting?: CoreEventOf<"core.run_paused">["payload"]["awaiting"]
    }
  | undefined
> {
  let last: Event | undefined
  for (let i = timeline.length - 1; i >= 0; i--) {
    if (timeline[i]?.type === "core.run_paused") {
      last = timeline[i]
      break
    }
  }
  const state = pausedStateOf(last)
  if (state === undefined || state.pendingDigest !== pendingDigest) return undefined
  const awaiting = (last as CoreEventOf<"core.run_paused">).payload.awaiting
  return { state, ...(awaiting !== undefined ? { awaiting } : {}) }
}

/**
 * 按 pending 顺序合并：重算出的优先；重算没列、上一份暂停列为客户端工具的照搬。
 * 升级前写下的 `kind: "subagent"` 条目（asTool 已移除）不沿用：新事件里不再出现它，这类老会话下次暂停即可被叫醒补跑（落"结果未知"）
 */
function mergeCarriedAwaiting(
  pending: readonly ToolCallEvent[],
  fresh: readonly AwaitingCall[],
  carried: readonly AwaitingCall[],
): AwaitingCall[] {
  const freshById = new Map(fresh.map((a) => [a.toolCallId, a]))
  const carriedById = new Map(carried.filter((a) => a.kind === "client_tool").map((a) => [a.toolCallId, a]))
  const out: AwaitingCall[] = []
  for (const call of pending) {
    const id = call.payload.toolCallId
    const entry = freshById.get(id) ?? carriedById.get(id)
    if (entry !== undefined) out.push(entry)
  }
  return out
}

function pauseReasonOf(interruptions: readonly Interruption[]): PauseReason {
  // 审批优先：宿主最需要知道的是"有东西等人批"
  const reasons = interruptions.map((i) => (i.kind === "client_tool" ? "host" : i.kind))
  if (reasons.includes("approval")) return "approval"
  if (reasons.includes("budget")) return "budget"
  return "host"
}

interface ExecuteDeps {
  cfg: LoopConfig
  sockets: readonly Socket[]
  append: (drafts: readonly EventDraft[]) => Promise<Event[]>
  flush: () => Promise<Event[]>
  /** 本轮的 ctx.batch 本体：结果落日志后登记 results，挂起时登记 held */
  batch: MutableToolBatch
  /** run 级图片缓存：工具结果里的图片引用校验通过后字节放进去，下一轮换回直接用 */
  imageCache: ImageRefCache
  /** run 级：写完 tool_started 才见到中止、没进 execute 的调用在 break 前登记于此（BUG-261212-1），停止收尾据此落"没执行" */
  startedNotRun: Set<string>
  /**
   * 输出触顶的响应里最后一个调用（OPT-261125-2）：不执行、直接跳过。它的 OUTPUT_LIMIT_NOT_EXECUTED_TEXT 回执已在问模型段
   * 与调用同批落下（BUG-261212-3）；补跑批没有
   */
  truncatedCallId?: string
}

/** ctx.batch 的可变本体（对外类型只读） */
interface MutableToolBatch {
  calls: ToolCallEvent[]
  results: ToolResultEvent[]
  held: string[]
  resumed: boolean
  /** 只由 runLoop 外层 append 在挂上期间推进（liveBatch），别处不写 */
  events: Event[]
}

interface ExecuteSummary {
  /** 真正跑了 execute 的次数 */
  executed: number
  interruptions: Interruption[]
}

/** 日志里最后一条 budget_usage（最近一次模型请求的用量与估算） */
function lastBudgetUsage(timeline: readonly Event[]): CoreEventOf<"core.budget_usage"> | undefined {
  for (let i = timeline.length - 1; i >= 0; i--) {
    const e = timeline[i]
    if (e?.type === "core.budget_usage") return e as CoreEventOf<"core.budget_usage">
  }
  return undefined
}

/** `{ trust }` 或空对象：exactOptionalPropertyTypes 下不能写 `trust: undefined` */
function withTrust(trust: Trust | undefined): { trust?: Trust } {
  return trust === undefined ? {} : { trust }
}

/**
 * 宿主回填的客户端工具结果（`input` 是 tool_result 草稿）也按工具声明落 trust：草稿自己带了 trust 就尊重（宿主直连循环时的显式选择；
 * 经 server 进来的草稿壳字段已被服务端重建、不含 trust），否则查工具表——与 execute 路径同一个 `toolResultTrust`
 */
function withResultTrust(input: EventDraft, tools: readonly Tool[]): EventDraft {
  if (input.type !== "core.tool_result" || input.trust !== undefined) return input
  const payload = input.payload as { name?: unknown; isError?: unknown } | null
  const tool = tools.find((t) => t.name === payload?.name)
  return { ...input, ...withTrust(toolResultTrust(tool, payload?.isError === true)) }
}

/**
 * 续跑补齐 pending 时调用的工具已不在工具表（模型可见）。补丁工具只活在调过 beforeModel 的那一轮，
 * 需要审批 / 客户端执行的工具必须走 Socket 静态 `tools`（2026-11-25 定案，全景图核心设计决策）。
 */
const toolUnavailableOnResumeText = (name: string): string =>
  `Tool not available on resume: ${quoteToolName(name)} is not in the current tool list (it may have been offered only for the turn in which it was called, or removed since), so the call was not executed. Call a currently available tool instead.`

/**
 * 逐个处理工具调用：beforeTool → 审批判定 → 校验 → 执行 → afterTool → append tool_result。
 * 已有审批决定（timeline 里的 approval_decision）的调用按决定办；已有审批请求但没决定的不重复发请求。
 */
async function* executeToolCalls(
  ctx: TurnContext,
  calls: readonly ToolCallEvent[],
  timeline: readonly Event[],
  deps: ExecuteDeps,
): AsyncGenerator<Event, ExecuteSummary> {
  const { cfg, sockets, flush, batch, imageCache, startedNotRun, truncatedCallId } = deps
  /** 落日志后把 tool_result 登记进 ctx.batch.results（审批请求等其它事件不登记）；不改 flush 语义 */
  const append = async (drafts: readonly EventDraft[]): Promise<Event[]> => {
    const events = await deps.append(drafts)
    for (const e of events) if (e.type === "core.tool_result") batch.results.push(e as ToolResultEvent)
    return events
  }
  const decisions = new Map<string, ApprovalDecisionPayload>()
  const requested = new Set<string>()
  /** 已开始动手的调用 → 开始时间（D2）：续跑时据它判"结果未知"并给文案缀时间，本批写下 started 也登记进来，避免重复写 */
  const started = toolStartedAt(timeline)
  for (const raw of timeline) {
    const e = raw as CoreEvent
    if (e.type === "core.approval_decision") decisions.set(e.payload.toolCallId, e.payload)
    if (e.type === "core.approval_request") requested.add(e.payload.toolCallId)
  }

  const summary: ExecuteSummary = { executed: 0, interruptions: [] }
  /**
   * 先落工具与钩子留的痕（memory_op、approval_decision 等），再落这条结果 —— 每条结果路径都走这里，留痕永远排在结果前。
   * 多条草稿同一次 append（结果 + 批准说明，见 approval-note.ts）
   */
  const settle = async (...drafts: EventDraft[]): Promise<Event[]> => [
    ...(await flush()),
    ...(await append(drafts)),
  ]

  // 输出触顶时最后一个调用（OPT-261125-2）：问模型段已把它与 OUTPUT_LIMIT_NOT_EXECUTED_TEXT 回执同批落下（BUG-261212-3），
  // 结果也已在 batch.results 里；这里只跳过，不走 Socket / 审批 / 校验 / afterTool
  for (const logged of calls) {
    const { toolCallId, name } = logged.payload
    if (toolCallId === truncatedCallId) continue
    // 入参换成副本再交给钩子、validate 与工具：补跑的调用与整个 run 共用的时间线是同一批对象，validate 就地补默认值
    // （Ajv useDefaults 之类）会改到历史，pause() 据此签出的 pendingDigest 与日志对不上，之后批准必报 pending_mismatch
    const call: ToolCallEvent = {
      ...logged,
      payload: { ...logged.payload, args: structuredClone(logged.payload.args) },
    }
    const tool = ctx.tools.find((t) => t.name === name)
    /** 含外部原文的失败（入参校验、工具抛错）：缺省 untrusted，原文与框架的话同在一段、不拆（方案 §2） */
    const errorResult = (text: string): ToolResultDraft => ({
      type: "core.tool_result",
      actor: "tool",
      parentId: call.id,
      provenance: { source: name },
      payload: { toolCallId, name, content: [{ type: "text", text }], isError: true },
    })
    /** 循环自己的话（停止、拦截、拒绝等）：system */
    const framework = (text: string, trust?: Trust): ToolResultDraft =>
      frameworkResult(call.id, call.payload, text, trust)

    // 中断不重放（D2）：开始动手后中断、没留下结果的不可重放调用，不再执行，落"结果未知"让模型先查再定。
    // 工具不在表里时判不出能不能重放，按不可重放处理（fail-closed）
    if (started.has(toolCallId) && (tool === undefined || !isReplayable(tool))) {
      yield* await settle(framework(outcomeUnknownText(tool, started.get(toolCallId))))
      continue
    }

    const decided = decisions.get(toolCallId)
    if (decided && !decided.approved) {
      // 无理由是框架的话；带理由整条是审批人的话（principal，措辞不变）——审批人不一定是会话主人，宿主在 authorizeSession 里把关
      yield* await append([
        decided.reason
          ? framework(`Approval denied: ${decided.reason}`, "principal")
          : framework("Approval denied"),
      ])
      continue
    }

    // 补跑时工具已不在基础工具表：先于 beforeTool 直接收尾——没有任何 Socket 能让它执行，
    // 交给管线只会被 approval 之类判成"unknown tool"（还会在已批准的调用上再落一条拒绝结论），模型又以为自己调错了名字。
    // 多半是 beforeModel 补丁当轮临时加的（补跑先于任何模型轮、补丁没生效），也可能已被撤掉或名字本就是编的，文案按"现在不可用"说（全景图决策「补丁工具不跨暂停」）
    if (!tool && batch.resumed) {
      yield* await settle(framework(toolUnavailableOnResumeText(name)))
      continue
    }

    // 参数没解成 JSON 对象（字符串 ⟺ 线上原文，见 lowering/tool-arguments.ts）：多半是半截的，不执行、让模型重发。
    // 先于 Socket / 审批 / 校验，与输出触顶同一取向；看模型原话，不看 rewrite 之后的。只认字符串：null、数组是完整的 JSON，归 validate 管。
    // 工具不存在时不拦，下面那句 Unknown tool 更有用
    if (tool && typeof call.payload.args === "string") {
      yield* await settle(framework(MALFORMED_ARGUMENTS_NOT_EXECUTED_TEXT))
      continue
    }

    // beforeTool：任一 block / defer 即定；rewrite 替换入参后继续问下一个 ——
    // 后续钩子看到的 call 带改写后的入参（策略判定的必须是真正要执行的那份，B7）；
    // 宿主已批准的调用再遇到 defer 不短路：批准只是"不用再问"，排在后面的钩子（如审批策略）仍有权拦。
    let args: unknown = call.payload.args
    let seen: ToolCallEvent = call
    let verdict: BeforeToolDecision = "proceed"
    let thrown: SocketHookFailure | undefined
    for (const [index, s] of sockets.entries()) {
      let d: BeforeToolDecision | undefined
      try {
        d = await s.beforeTool?.(ctx, seen, tool)
      } catch (error) {
        thrown = { phase: "beforeTool", index, socket: s, error }
        break
      }
      if (d === undefined || d === "proceed") continue
      if ("rewrite" in d) {
        args = d.rewrite
        seen = { ...seen, payload: { ...seen.payload, args } }
        continue
      }
      if ("defer" in d && decided?.approved) continue
      verdict = d
      break
    }
    if (thrown !== undefined) {
      // 宿主已中止时多半是中止带出的异常：与紧贴副作用前的中止检查同口径，本调用留作 pending（用户停止由 pause() 收尾）
      if (cfg.signal?.aborted) break
      // 策略求值异常视为 deny（OPT-261125-1）：按 block 落 isError，已有的批准也盖不过（block 永远不能被批准略过）。
      // 冒泡的话 run 不写终结事件、调用留作 pending，之后每个 run 补跑都撞同一个错。原因只进模型不可见的 core.error
      ctx.emit({ type: "core.error", actor: "system", payload: socketHookError(thrown, { toolCallId }) })
      yield* await settle(framework(BEFORE_TOOL_FAILED_TEXT))
      continue
    }
    if (typeof verdict === "object" && "block" in verdict) {
      // block 文字来自 Socket（宿主或 brain 代码），算框架的话
      yield* await settle(framework(`Tool call blocked: ${verdict.block}`))
      continue
    }

    if (!tool) {
      yield* await settle(framework(`Unknown tool: ${quoteToolName(name)}`))
      continue
    }

    // 入参校验先于审批（R1）：needsApproval 与审批摘要看到的必须是将要执行的那份（校验 / 规范化之后），
    // 否则审批人批的与最终执行的不是同一份，needsApproval 的 TInput 类型也成了谎话。客户端工具同样先校验，入参不合法就不必等宿主
    try {
      if (tool.validate) args = tool.validate(args)
    } catch (err) {
      yield* await settle(errorResult(`Invalid arguments: ${errorMessageOf(err)}`))
      continue
    }

    const toolCtx: ToolContext = {
      sessionId: ctx.session.id,
      toolCallId,
      ...(ctx.principal ? { principal: ctx.principal } : {}),
      log: ctx.log,
      ...(ctx.blobs ? { blobs: ctx.blobs } : {}),
      ...(ctx.memory ? { memory: ctx.memory } : {}),
      ...(ctx.signal ? { signal: ctx.signal } : {}),
      emit: ctx.emit,
    }

    // 审批：Socket 说 defer，或工具自己声明 needsApproval 且尚无批准 —— 都转审批暂停
    let approval = typeof verdict === "object" && "defer" in verdict ? verdict.defer : undefined
    if (!approval && !decided?.approved && tool.needsApproval !== undefined) {
      // 谓词求值抛错按拒绝处理（全局范式：规则求值异常视为 deny）：落 isError、不执行，与 validate 抛错同一种收法。
      // 冒泡的话 run 不写终结事件，调用留作 pending，之后每个 run 补跑都撞同一个错
      let need: boolean
      try {
        need =
          typeof tool.needsApproval === "function"
            ? await tool.needsApproval(args, toolCtx)
            : tool.needsApproval
      } catch (err) {
        // 宿主那份记录：模型不可见的 core.error（与工具结果图片引用读库失败同一做法，经 emit 排在结果之前落下）
        ctx.emit({
          type: "core.error",
          actor: "system",
          payload: {
            category: "host",
            message: `needsApproval of ${name} threw: ${describeThrown(err)}`,
            retryable: false,
            detail: { phase: "needsApproval", toolCallId },
          },
        })
        yield* await settle(framework(APPROVAL_CHECK_FAILED_TEXT))
        continue
      }
      if (need) {
        approval = { policyId: BUILTIN_APPROVAL_POLICY, summary: `${name}(${JSON.stringify(args) ?? ""})` }
      }
    }
    if (approval && !decided?.approved) {
      const request = { toolCallId, policyId: approval.policyId, summary: approval.summary }
      if (!requested.has(toolCallId)) {
        yield* await settle({
          type: "core.approval_request",
          actor: "system",
          parentId: call.id,
          payload: request,
        })
      }
      summary.interruptions.push({ kind: "approval", toolCallId, request, call: call.payload })
      batch.held.push(toolCallId)
      continue
    }

    // 客户端工具：本循环不执行，等宿主回填 tool_result 后续跑
    // `!tool.execute` 与 isClientTool 重复，只为让后面的 tool.execute 收窄
    if (isClientTool(tool) || !tool.execute) {
      summary.interruptions.push({ kind: "client_tool", toolCallId, call: call.payload })
      batch.held.push(toolCallId)
      continue
    }

    // 中止检查紧贴副作用之前：批尾那道检查拦不住"前一个调用转审批 / 被拦后 continue"与"模型回复收完、首个工具开跑前"两个空档。
    // 本调用留作 pending——用户停止由 pause() 收尾成"没执行"，其它中止恢复时补跑
    if (cfg.signal?.aborted) break

    // 不可重放的工具先记"开始动手"：execute 途中进程死亡，续跑见到它就不再执行（D2）
    const replayable = isReplayable(tool)
    const markStarted = async function* (): AsyncGenerator<Event, void> {
      if (started.has(toolCallId)) return
      yield* await flush()
      const [ev] = await append([
        { type: "core.tool_started", actor: "system", parentId: call.id, payload: { toolCallId } },
      ])
      if (ev) {
        started.set(toolCallId, ev.at)
        yield ev
      }
    }
    if (!replayable) {
      yield* markStarted()
      // 写 started 要 flush + append + yield 给消费方，这段 await 期间到达的中止上面那道拦不住（BUG-261212-1）：写完再查一次，
      // 中止就不执行。日志里已有 started 却确知没进 execute——登记进 startedNotRun，用户停止的收尾据此落"没执行"；
      // 非停止中止照旧留 pending，下一个 run 见"有 started 无结果"落"结果未知"（保守：不为这个窄窗口新增一种收尾形状）
      if (cfg.signal?.aborted) {
        startedNotRun.add(toolCallId)
        break
      }
    }

    let result: ToolResultDraft
    try {
      summary.executed++
      const out = await tool.execute(args, toolCtx)
      // toModelOutput 的产出与 execute 返回值过同一道形状校验（不合规整体转 JSON 文本）
      const normalized = normalizeToolOutput(tool.toModelOutput ? tool.toModelOutput(out) : out)
      // 信任边界：按工具资格截断片段信任、整理成落盘形状（工具声明的 resultTrust 只用于成功结果）
      const settled = settleToolOutput(tool, normalized)
      result = {
        type: "core.tool_result",
        actor: "tool",
        parentId: call.id,
        provenance: { source: name },
        trust: settled.trust,
        payload: { toolCallId, name, content: settled.content, isError: settled.isError },
      }
    } catch (err) {
      if (!replayable && cfg.signal?.aborted) {
        // 感知 signal 的不可重放工具被中止掐断（如 MCP 把 ctx.signal 传给 callTool）：写请求可能已经到了上游，落"结果未知"而不是"失败"
        result = framework(outcomeUnknownText(tool, started.get(toolCallId)))
      } else if (replayable && isStopped(cfg.signal)) {
        // 可重放工具被停止掐断（fork / branch_* 经 throwIfAborted 抛 signal.reason、把 signal 传给 fetch 的只读工具）：
        // 落停止口径的"做了一半"，不落"执行失败"——故障字样会盖过停止者的决定（12-14 实验）。
        // 就地落：可重放工具没有 tool_started，交给 settleStopped 会被收成"没执行"
        result = framework(stopTextsOf(cfg.signal?.reason).inProgress)
      } else if (replayable && cfg.signal?.aborted) {
        // 可重放工具被非停止中止掐断（丢租约、断线）：不落结果，调用留作 pending，下个 run 按既有口径补跑。
        // 先落工具抛错前经 ctx.emit 发出的留痕（只有 settle 会 flush，直接 break 会静默丢掉）；补跑时可能再留一份，接受
        yield* await flush()
        break
      } else {
        result = errorResult(`Tool execution failed: ${errorMessageOf(err)}`)
      }
    }

    // afterTool：脑子可替换结果（外溢、截断、脱敏），此时尚未 append
    for (const [index, s] of sockets.entries()) {
      try {
        const replaced = await s.afterTool?.(ctx, call, result)
        if (replaced) result = replaced
      } catch (error) {
        // 工具已经执行过（OPT-261125-1）：冒泡的话结果不落、调用留作 pending，可重放的工具下一个 run 再执行一遍、再撞同一个错。
        // fail-closed：不落未经处理的原结果（afterTool 可能是脱敏），换成"动过手、结果拿不到"，后面的 Socket 不再问
        ctx.emit({
          type: "core.error",
          actor: "system",
          payload: socketHookError({ phase: "afterTool", index, socket: s, error }, { toolCallId }),
        })
        result = framework(AFTER_TOOL_FAILED_TEXT)
        break
      }
    }
    // 图片引用校验放在最后一个能改结果的地方之后（媒体引用方案）：toModelOutput 输出、afterTool 换掉的结果、isError 结果都覆盖到。
    // 只换掉不合规的那几段、其余照留：写工具已经动过手，整条换成"not found"会让模型以为没做成再做一遍；
    // recall 取回的旧消息里图已被清理时，文字也不该跟着丢（2026-11-24 独立审查）
    const refs = await checkToolResultRefs(result.payload.content, {
      sessionId: ctx.session.id,
      blobs: ctx.blobs,
      timeline,
      cache: imageCache,
    })
    if (refs.content !== result.payload.content)
      result = { ...result, payload: { ...result.payload, content: refs.content } }
    // 存储故障的原因记一条模型不可见的 core.error（经 settle 的 flush 排在结果之前），模型只看到"读不出来"
    for (const failure of refs.storageFailures) ctx.emit(failure)
    // 宿主批准过的调用执行了：结果与批准说明同批落盘（OPT-261216-2）。只有这一处——其余收尾路径都没进 execute，各自已有结论
    const note =
      decided?.approved === true && cfg.announceApprovals !== false
        ? [approvedCallNoteDraft(call, decided.by)]
        : []
    yield* await settle(result, ...note)
    // 宿主中止：本条结果已落，余下的调用不再执行、留作 pending；循环下一轮开头据 signal 直接 paused(host)
    if (cfg.signal?.aborted) break
  }
  return summary
}

/**
 * 工具结果里的图片引用逐段校验：合规的原样留；不合规的那段换成统一的 "not found" 那句文本；校验时存储自己抛错的换成
 * "Could not read blob <id>: storage error"（不说 not found，免得模型以为图没了），原因另给一条模型不可见的 core.error 草稿。
 * 没有要换的段时返回同一个 content 数组。
 * 整条结果的引用先一次并发预读，再逐段只用落定表判——同一张图出现两次且读取瞬断时只读一次、两段都回 storage error
 */
async function checkToolResultRefs(
  parts: ContentPart[],
  ctx: CheckImageRefsContext,
): Promise<{ content: ContentPart[]; storageFailures: EventDraft[] }> {
  if (!parts.some(isImageRef)) return { content: parts, storageFailures: [] }
  const reads = await prefetchImageRefs(parts, ctx)
  const storageFailures: EventDraft[] = []
  let changed = false
  const content: ContentPart[] = []
  for (const p of parts) {
    if (!isImageRef(p)) {
      content.push(p)
      continue
    }
    let text: string | undefined
    try {
      text = judgeImageRef(p, ctx, reads)
    } catch (err) {
      text = `Could not read blob ${p.blobId}: storage error`
      storageFailures.push({
        type: "core.error",
        actor: "system",
        payload: {
          category: "host",
          message: `reading blob ${p.blobId} referenced by a tool result failed: ${describeThrown(err)}`,
          retryable: true,
          detail: { phase: "toolResult" },
        },
      })
    }
    if (text === undefined) content.push(p)
    else {
      changed = true
      content.push({ type: "text", text })
    }
  }
  return { content: changed ? content : parts, storageFailures }
}
