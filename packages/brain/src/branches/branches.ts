/**
 * branches —— 异步分支（2026-12-07 异步分支 fork 方案，OPT-261203-1 / Staffcraft PRD 三-P1-4；2026-12-15 由 forks 改名，
 * 加 delegate 与 branch_stop，见「子代理按类委派与分支停止」方案）。opt-in，不在推荐默认里。
 *
 * 主人格交出去的活分两种分支：
 * - `fork({ task })` 派"带着此刻认知的自己"：把本会话复制到本轮模型输出之前（core `forkPointOf`），把任务直接写进分支；
 * - `delegate({ task, to })`（给了 `kinds` 才有）派"不带此刻认知的人"：分支会话只有一条任务消息，由宿主按类（`to`）选 agent 跑；
 *   给了 `models` 另有可选的 `model`，单次指定由哪个模型来想。fork 不能换模型：它的含义是"带着此刻对话的你自己"，
 *   换了模型思考内容与提示缓存也都接不上。
 * 两种分支的任务都以 actor model、来源 `fork.task` 写进分支，再经宿主的 `dispatch` 在分支上起 run；
 * `branch_send` 把追加消息交宿主投递，`branch_stop`（给了 `stop` 才有）请宿主硬停分支、等它停稳后把结局回在调用结果里。
 * 分支跑完后，宿主用 `branchReplyOf` + `branchReplyDraft` 把它最后的回复作为一条投递送回主会话（宪法一：怎么收尾归模型，不设 fork_done）。
 *
 * 分工：分支在哪跑、何时跑、与其它投递怎么排队、预算算谁的、停止是否连带，是宿主的调度；
 * 库只负责从哪里切、分支看到什么、任务与回复以什么身份进时间线、主会话能给哪些分支发消息、回复的取法与文案、是否停稳的判定。
 *
 * 约束（宿主必读）：
 * - fork 分支用与主会话相同的 agent 定义；各类子代理由宿主定义。所有分支与主会话共用同一个 EventLog、BlobStore 与注册表
 *   （任务由主会话的工具写进分支会话；外溢与图片按"本会话引用过"授权，ext.* 要认得）；
 * - 只支持 runLoop 路径（分叉点依赖一轮输出连续）：最后一条 tools_bound 不带 marksEnd（TanStack 适配器）时 fork / delegate 运行期拒绝；
 * - 分支不嵌套：分支里的 fork / delegate / branch_send / branch_stop 运行期拒绝；
 * - 全部工具都可重放：重放时以同一个 deliveryId 再调一次 dispatch / stop，宿主必须按它幂等。
 */
import {
  type ContentPart,
  createCoreRegistry,
  createEvent,
  type Event,
  forkPointOf,
  forkSession,
  isEventShell,
  normalizeTrust,
  type Principal,
  type Socket,
  StoreError,
  type Tool,
  type ToolContext,
} from "@reinsjs/core"
import { ownToolsGuard } from "../shared/own-tools.js"
import {
  type BranchMessageDraft,
  branchMessageDraft,
  branchReplyOf,
  branchSendArgsOf,
  clip,
  forkArgsOf,
  objectArgs,
  stoppedNoticeBodyOf,
  textArg,
} from "./reply.js"
import {
  BRANCH_BAD_ID_TEXT,
  BRANCH_COLLISION_TEXT,
  BRANCH_ID_MAX,
  BRANCH_SEND_FROM_BRANCH_TEXT,
  BRANCH_SEND_INPUT_SCHEMA,
  BRANCH_SEND_TOOL_DESCRIPTION,
  BRANCH_SEND_TOOL_NAME,
  BRANCH_STOP_FROM_BRANCH_TEXT,
  BRANCH_STOP_INPUT_SCHEMA,
  BRANCH_STOP_NOTE_MAX,
  BRANCH_STOP_RULE,
  BRANCH_STOP_TOOL_DESCRIPTION,
  BRANCH_STOP_TOOL_NAME,
  BRANCH_STORAGE_TEXT,
  BRANCH_TASK_SOURCE,
  BRANCH_TEXT_MAX,
  BRANCHES_RULES,
  BRANCHES_SOCKET_NAME,
  branchAlreadyFinishedText,
  branchDispatchFailedText,
  branchNoSuchText,
  branchPausedNotRunningText,
  branchSentText,
  branchStopAskedText,
  branchStopBusyText,
  branchStopFailedText,
  branchStoppedText,
  DEFAULT_BRANCH_REPLY_MAX_CHARS,
  DEFAULT_BRANCH_STOP_WAIT_MS,
  DELEGATE_NESTED_TEXT,
  DELEGATE_TASK_OPENING,
  DELEGATE_TOOL_DESCRIPTION,
  DELEGATE_TOOL_NAME,
  DELEGATE_UNSUPPORTED_TEXT,
  delegatedText,
  delegateInputSchema,
  delegateRule,
  FORK_INPUT_SCHEMA,
  FORK_NESTED_TEXT,
  FORK_NO_POINT_TEXT,
  FORK_TASK_OPENING,
  FORK_TOOL_DESCRIPTION,
  FORK_TOOL_NAME,
  FORK_UNSUPPORTED_TEXT,
  forkStartedText,
  KIND_DESCRIPTION_MAX,
  KIND_NAME_RE,
  LAST_WORDS_LEAD,
  MAX_BRANCH_STOP_WAIT_MS,
  MAX_KINDS,
  MAX_MODELS,
  MODEL_ALIAS_RE,
  NOTHING_MORE_TO_STOP,
} from "./rules.js"
import {
  bodyAfterOpening,
  branchTaskOf,
  delegateModelOf,
  deliveryIdOf,
  deriveBranchId,
  type OpenedBranch,
  openedBranchOf,
  openingParts,
} from "./task.js"

export type BranchDispatch =
  | {
      kind: "start"
      parentSessionId: string
      branchSessionId: string
      /** 开分支的这次 fork / delegate 调用 */
      toolCallId: string
      /**
       * 分叉点：分支 seq ≤ atSeq 的事件是从主会话复制来的（宿主按会话汇总用量时，分支自身的 budget_usage 是 seq > atSeq 的）。
       * delegate 没复制任何东西，为 0
       */
      atSeq: number
      /** delegate 的 `to`（宿主据此选哪一类 agent 跑这个分支）；fork 不带，用主会话的 agent */
      agentKind?: string
      /** delegate 单次指定的模型别名（`models` 里的一个）；没指定不带，用那一类自己的模型 */
      model?: string
      deliveryId: string
      principal?: Principal
      signal?: AbortSignal
    }
  | {
      kind: "message"
      parentSessionId: string
      branchSessionId: string
      /** 这次 branch_send 调用（deliveryId 同源） */
      toolCallId: string
      /** 当初开这个分支的 fork / delegate 调用 */
      startToolCallId: string
      /** 子代理分支的类名（同 start 的 `agentKind`，从开它的 delegate 调用取） */
      agentKind?: string
      /** 开这个分支时指定的模型别名（从分支的任务事件取，不看是否还在当前 `models` 里） */
      model?: string
      deliveryId: string
      /** 进程内输入草稿（provenance 必在，与 branchMessagesOf 重建的同形）：只能经 runLoop / agent.run 的 input、宿主自己的 pullInput 或 handler.submit / agent.submit 写入，禁止经 HTTP 请求转交 */
      draft: BranchMessageDraft
      principal?: Principal
      signal?: AbortSignal
    }

/** 主人格经 branch_stop 请宿主停一个分支 */
export interface BranchStop {
  parentSessionId: string
  branchSessionId: string
  /** 这次 branch_stop 调用 */
  toolCallId: string
  /** 幂等键（同 dispatch）：branch_stop 可重放 */
  deliveryId: string
  /** 模型给的停止理由（给用户看），trim 后非空才有 */
  note?: string
  /** 子代理分支的类名（从开它的 delegate 调用取；fork 分支没有），宿主据此路由到那一类 agent */
  agentKind?: string
  /** 开这个分支时指定的模型别名（同 message 的 `model`） */
  model?: string
  principal?: Principal
  signal?: AbortSignal
}

/**
 * 宿主发出停止后立即返回的句柄（handler 宿主：`agentFor(kind, model).stop({ sessionId, by: "parent" })` 的结果）。
 * stopping / idle：`settled` 在分支停稳后 resolve；本模块等不到它（超过 `stopWaitMs` 或本次调用被中止）时，
 * 在它 resolve 之后调一次 `afterLate`——宿主在那里把分支的回复以 `wake: "never"` 补投回主会话。
 * busy：没停成（别的实例 / 不可用），`reason` 只给宿主自己排查
 */
export type BranchStopHandle =
  | {
      status: "stopping" | "idle"
      /** 分支停稳后 resolve；不得 reject（server 的 `StopOutcome.settled` 如此）。reject 了按"没停稳"处理 */
      settled: Promise<void>
      afterLate?: () => void | Promise<void>
    }
  | { status: "busy"; reason: string }

export interface BranchesOptions {
  /**
   * start：任务已写进分支，宿主在分支会话上起一个**不带 input** 的 run（`agentKind` 在时用那一类 agent）。
   * message：把 draft 投进分支——分支不在跑就起 run（input: [draft]），在跑就经宿主自己的 pullInput 递进去（handler 宿主两种情况都用 `agent.submit`）。
   * 必须按 deliveryId 幂等：工具都可重放，进程死在 dispatch 之后、结果落日志之前，续跑会以同一个 deliveryId 再调一次。
   * 返回即表示宿主已收下（排队即可）；抛错视为没收下。同步特例：宿主可以 await 分支跑完再返回，此时要响应 signal。
   */
  dispatch(d: BranchDispatch): Promise<void> | void
  /**
   * 分支会话 id。必须是 (parentSessionId, toolCallId) 的**纯函数**，跨进程、跨版本稳定（branch_send / branch_stop 靠重新推导认出已开的分支）。
   * 不同 toolCallId 必须得出不同 id：两次调用推出同一个 id 时，后一次判撞车（不开分支）。fork 与 delegate 共用。
   * 缺省 `${parentSessionId}/fork/${toolCallId}`。结果须过 core `isAddressableSessionId` 且不等于 parentSessionId，否则该次调用失败
   */
  branchSessionId?: (parentSessionId: string, toolCallId: string) => string
  /**
   * 子代理的类：类名 → 给模型看的说明（只写这类人身上带了什么、看不到什么，不写规则）。给了才注册 `delegate`。
   * 1～8 项；类名 `^[a-z][a-z0-9_-]{0,31}$`；说明 trim 后 1～500 字符、不含换行。
   * 各类的 agent 由宿主定义，必须与主会话共用同一个 EventLog、BlobStore 与事件注册表，并共用名额登记表（见 README）
   */
  kinds?: Record<string, string>
  /**
   * 可供 delegate 单次指定的模型：别名 → 给模型看的说明（擅长什么、贵不贵、快不快）。给了 delegate 才多一个可选的 `model` 参数。
   * 须与 kinds 一起给。1～16 项；别名 `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`；说明 trim 后 1～500 字符、不含换行。
   * 别名对应哪个模型由宿主定；同一别名须一直指同一个模型——分支续跑时按它找回当初的定义。
   * 从这里拿掉一个别名只表示不再提供，宿主仍要认得它开过的分支
   */
  models?: Record<string, string>
  /**
   * 给了才注册 branch_stop：停止与 dispatch 性质不同（要等、要回报是否停稳），宿主做不到停止（如分支在远程队列）就不给，模型也就看不到这个工具。
   * 宿主以 by "parent" 发出停止后立即返回句柄（handler 宿主：`agentFor(kind, model).stop`），等不等、等多久由本模块统一判。
   * busy 表示没停成（别的实例 / 不可用）。必须按 deliveryId 幂等（可重放）
   */
  stop?: (s: BranchStop) => Promise<BranchStopHandle> | BranchStopHandle
  /** branch_stop 等分支停稳的时长，毫秒，0～60000 的整数，缺省 10000 */
  stopWaitMs?: number
  /** 告警出口，缺省 console.warn；每个实例每种原因只告警一次 */
  warn?: (message: string) => void
}

type ToolOutput = { content: ContentPart[]; isError: boolean }
/**
 * 四件工具都声明 `resultTrust: "system"`：成功结果是框架的话（不加框）。工具资格是上限、不写 trust 的段继承它，
 * 所以成功结果里凡是分支原话（branch_stop 的遗言）必须显式写 `trust: "untrusted"`。失败结果不享受资格（照旧 untrusted）
 */
const ok = (text: string): ToolOutput => ({ content: [{ type: "text", text }], isError: false })
const fail = (text: string): ToolOutput => ({ content: [{ type: "text", text }], isError: true })

function describe(x: unknown): string {
  if (typeof x === "string") return JSON.stringify(x.length > 80 ? `${x.slice(0, 80)}…` : x)
  if (typeof x === "number" || typeof x === "boolean") return String(x)
  return x === null ? "null" : typeof x
}

const errText = (err: unknown) => (err instanceof Error ? err.message : String(err))

/** 中止检查：已中止就抛 signal.reason，由循环按既有口径收尾 */
function throwIfAborted(ctx: ToolContext): void {
  if (ctx.signal?.aborted) throw ctx.signal.reason
}

/** 读一个会话的原始事件：不过注册表，只留壳（与 recall 同一口径） */
async function readShells(ctx: ToolContext, sessionId: string, range?: { seq: number }): Promise<Event[]> {
  const out: Event[] = []
  const opts = range ? { fromSeq: range.seq, toSeq: range.seq } : undefined
  for await (const e of ctx.log.read(sessionId, opts)) if (isEventShell(e)) out.push(e)
  return out
}

/** 读一个会话第 seq 条（原始行）；没有为 undefined */
async function eventAt(ctx: ToolContext, sessionId: string, seq: number): Promise<Event | undefined> {
  return (await readShells(ctx, sessionId, { seq })).find((e) => e.seq === seq)
}

/** 本轮的路径检查：最后一条 tools_bound 带 marksEnd（只有 runLoop 写这个标记） */
function onRunLoopPath(timeline: readonly Event[]): boolean {
  for (let i = timeline.length - 1; i >= 0; i--) {
    const e = timeline[i] as Event
    if (e.type === "core.tools_bound")
      return (e.payload as { marksEnd?: unknown } | null | undefined)?.marksEnd === true
  }
  return false
}

const optional = (ctx: ToolContext) => ({
  ...(ctx.principal !== undefined ? { principal: ctx.principal } : {}),
  ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
})

/** 名册（kinds / models）的构造期校验，返回一份冻结的副本；不给或空对象为 undefined */
function checkRoster(
  field: "kinds" | "models",
  value: unknown,
  { re, max, key }: { re: RegExp; max: number; key: string },
): Readonly<Record<string, string>> | undefined {
  if (value === undefined) return undefined
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new RangeError(
      `branches.${field} must be an object of ${key} to description, got ${describe(value)}`,
    )
  const entries = Object.entries(value as Record<string, unknown>)
  if (entries.length === 0) return undefined
  if (entries.length > max)
    throw new RangeError(`branches.${field} must have at most ${max} ${field}, got ${entries.length}`)
  const out: Record<string, string> = {}
  for (const [name, description] of entries) {
    if (!re.test(name))
      throw new RangeError(`branches.${field} names must match ${re}, got ${describe(name)}`)
    if (typeof description !== "string")
      throw new RangeError(`branches.${field}.${name} must be a string, got ${describe(description)}`)
    const d = description.trim()
    if (d.length < 1 || d.length > KIND_DESCRIPTION_MAX || /[\r\n]/.test(d))
      throw new RangeError(
        `branches.${field}.${name} must be 1 to ${KIND_DESCRIPTION_MAX} characters after trimming, with no line breaks, got ${describe(description)}`,
      )
    out[name] = d
  }
  return Object.freeze(out)
}

/** 一个计时器：到点 resolve "timeout"；`clear` 收掉（避免挂住进程） */
function timer(ms: number): { done: Promise<"timeout">; clear: () => void } {
  let id: ReturnType<typeof setTimeout> | undefined
  const done = new Promise<"timeout">((resolve) => {
    id = setTimeout(() => resolve("timeout"), ms)
  })
  return { done, clear: () => clearTimeout(id) }
}

/** signal 中止时 resolve "aborted"；没有 signal 永不 resolve。`dispose` 摘掉监听 */
function aborted(signal: AbortSignal | undefined): { done: Promise<"aborted">; dispose: () => void } {
  if (signal === undefined) return { done: new Promise(() => {}), dispose: () => {} }
  if (signal.aborted) return { done: Promise.resolve("aborted"), dispose: () => {} }
  let onAbort: (() => void) | undefined
  const done = new Promise<"aborted">((resolve) => {
    onAbort = () => resolve("aborted")
    signal.addEventListener("abort", onAbort, { once: true })
  })
  return { done, dispose: () => onAbort && signal.removeEventListener("abort", onAbort) }
}

export function branches(options: BranchesOptions): Socket {
  const dispatch = (options as Partial<BranchesOptions> | undefined)?.dispatch as unknown
  if (typeof dispatch !== "function")
    throw new RangeError(`branches.dispatch must be a function, got ${describe(dispatch)}`)
  if (options.branchSessionId !== undefined && typeof options.branchSessionId !== "function")
    throw new RangeError(
      `branches.branchSessionId must be a function, got ${describe(options.branchSessionId)}`,
    )
  if (options.warn !== undefined && typeof options.warn !== "function")
    throw new RangeError(`branches.warn must be a function, got ${describe(options.warn)}`)
  if (options.stop !== undefined && typeof options.stop !== "function")
    throw new RangeError(`branches.stop must be a function, got ${describe(options.stop)}`)
  const stopWaitMs = options.stopWaitMs ?? DEFAULT_BRANCH_STOP_WAIT_MS
  if (!Number.isInteger(stopWaitMs) || stopWaitMs < 0 || stopWaitMs > MAX_BRANCH_STOP_WAIT_MS)
    throw new RangeError(
      `branches.stopWaitMs must be an integer between 0 and ${MAX_BRANCH_STOP_WAIT_MS}, got ${describe(options.stopWaitMs)}`,
    )
  const kinds = checkRoster("kinds", options.kinds, { re: KIND_NAME_RE, max: MAX_KINDS, key: "kind name" })
  const kindNames = kinds === undefined ? [] : Object.keys(kinds)
  const models = checkRoster("models", options.models, {
    re: MODEL_ALIAS_RE,
    max: MAX_MODELS,
    key: "model alias",
  })
  if (models !== undefined && kinds === undefined)
    throw new RangeError(
      "branches.models needs branches.kinds: delegate is registered only when kinds are given",
    )
  const modelNames = models === undefined ? undefined : Object.keys(models)
  const stopBranch = options.stop
  const warn = options.warn ?? ((message: string) => console.warn(message))
  const warned = new Set<string>()
  const warnOnce = (key: string, message: string) => {
    if (warned.has(key)) return
    warned.add(key)
    warn(`[reins/${BRANCHES_SOCKET_NAME}] ${message}`)
  }
  const registry = createCoreRegistry()
  const derive = (parent: string, toolCallId: string) => {
    const d = deriveBranchId(options.branchSessionId, parent, toolCallId)
    if (!d.ok)
      warnOnce(
        `branchSessionId-${d.why}`,
        d.why === "threw"
          ? `branchSessionId threw: ${d.detail}`
          : `branchSessionId returned an invalid id: ${d.detail}`,
      )
    return d
  }
  /** 本会话的推导：toolCallId → 分支 id，推不出为 undefined（openedBranchOf 用） */
  const deriveIn = (parent: string) => (toolCallId: string) => {
    const d = derive(parent, toolCallId)
    return d.ok ? d.id : undefined
  }
  /**
   * 本会话里排在 toolCallId 那次调用之前、toolCallId 不同的 fork / delegate 调用是否推出了同一个分支 id（不看有没有结果）。
   * 宿主的 branchSessionId 若让不同调用得出同一个 id（如忽略 toolCallId），同一轮第二个调用会被误认成"重放"而把任务丢掉、
   * 却告诉模型开成功了。按日志顺序先到者赢
   */
  const earlierClaims = (
    timeline: readonly Event[],
    parent: string,
    toolCallId: string,
    branchId: string,
  ): boolean => {
    for (const e of timeline) {
      if (e.type !== "core.tool_call") continue
      const p = e.payload as { toolCallId?: unknown; name?: unknown } | null
      if ((p?.name !== FORK_TOOL_NAME && p?.name !== DELEGATE_TOOL_NAME) || typeof p.toolCallId !== "string")
        continue
      if (p.toolCallId === toolCallId) return false
      const d = derive(parent, p.toolCallId)
      if (d.ok && d.id === branchId) return true
    }
    return false
  }
  /** 交给宿主；抛错（且不是因为中止）回 isError、告警一次 */
  const handOver = async (d: BranchDispatch, ctx: ToolContext) => {
    try {
      await options.dispatch(d)
      return undefined
    } catch (err) {
      throwIfAborted(ctx)
      warnOnce("dispatch", `dispatch threw: ${errText(err)}`)
      return fail(branchDispatchFailedText(errText(err)))
    }
  }
  const storageError = (err: unknown) => {
    warnOnce("storage", `storage error: ${errText(err)}`)
    return fail(BRANCH_STORAGE_TEXT)
  }

  /**
   * 把任务写到分支的 seq 位置（fork 是 atSeq + 1，delegate 是 1）。内容是"开场白（system）+ 任务（model）"两段（`openingParts`）。
   * `isOurTask` 认出本次的任务：重放时已在就当写过；
   * 位置上是别的东西判撞车。`append` 撞 `seq_conflict` 只重读一次（并发的另一次重放已写入本次的任务就当重放）。
   * 返回 undefined 表示任务已在，否则是该回给模型的失败
   */
  const writeTask = async (
    ctx: ToolContext,
    branchId: string,
    seq: number,
    opening: string,
    task: string,
    meta: Record<string, unknown> | undefined,
    isOurTask: (e: Event | undefined) => boolean,
  ): Promise<ToolOutput | undefined> => {
    let existing: Event | undefined
    try {
      existing = await eventAt(ctx, branchId, seq)
    } catch (err) {
      return storageError(err)
    }
    if (existing !== undefined) return isOurTask(existing) ? undefined : fail(BRANCH_COLLISION_TEXT)
    const at = Date.now()
    // id 由 createEvent 缺省 uuidv7(at)；任务是主会话的模型写的（宪法二如实记 actor / trust model），开场白那段是框架的话（system）。
    // 库自己写的混合内容直接产出落盘形状（不依赖 createEvent 再整理一遍）
    const settled = normalizeTrust("model", openingParts(opening, task))
    const taskEvent = createEvent(registry, {
      type: "core.user_message",
      sessionId: branchId,
      seq,
      at,
      actor: "model",
      trust: settled.trust,
      provenance: { source: BRANCH_TASK_SOURCE, ref: ctx.sessionId },
      payload: { content: settled.parts, ...(meta !== undefined ? { meta } : {}) },
    })
    try {
      await ctx.log.append([taskEvent])
    } catch (err) {
      if (!(err instanceof StoreError && err.code === "seq_conflict")) return storageError(err)
      let again: Event | undefined
      try {
        again = await eventAt(ctx, branchId, seq)
      } catch (readErr) {
        return storageError(readErr)
      }
      if (again === undefined) return storageError(err)
      if (!isOurTask(again)) return fail(BRANCH_COLLISION_TEXT)
    }
    return undefined
  }

  /**
   * 本次的任务：来源、主会话、类与模型、正文都对得上（正文一并比，挡住同一主会话里别的调用写下的任务）。
   * 先按来源判，正文经 `bodyAfterOpening` 读（升级前写下的单段老任务也认得，重放不会误判撞车）
   */
  const isTaskOf =
    (ctx: ToolContext, opening: string, task: string, picked: { kind?: string; model?: string } = {}) =>
    (e: Event | undefined) => {
      if (e === undefined) return false
      const p = e.payload as {
        content?: unknown
        meta?: { delegateKind?: unknown; delegateModel?: unknown }
      } | null
      return (
        e.type === "core.user_message" &&
        e.provenance?.source === BRANCH_TASK_SOURCE &&
        e.provenance.ref === ctx.sessionId &&
        bodyAfterOpening(p?.content, opening) === task &&
        (p?.meta?.delegateKind ?? undefined) === picked.kind &&
        (p?.meta?.delegateModel ?? undefined) === picked.model
      )
    }

  /**
   * 开这个分支时指定的模型别名。唯一来源是分支任务事件的 meta，不从 delegate 调用的入参取（与 agentKind 不同）：
   * 没给 models 时 validate 忽略模型多传的 `model`，但日志里的入参原样保存，从那里取会带上一个从未生效的模型
   */
  const modelOf = async (
    ctx: ToolContext,
    opened: OpenedBranch,
    branch: string,
  ): Promise<{ model?: string }> => {
    if (opened.name !== "delegate") return {}
    const task = await eventAt(ctx, branch, 1)
    const model = task === undefined ? undefined : delegateModelOf(task)
    return model !== undefined ? { model } : {}
  }

  const forkTool: Tool<{ task: string }> = {
    name: FORK_TOOL_NAME,
    description: FORK_TOOL_DESCRIPTION,
    inputSchema: FORK_INPUT_SCHEMA as unknown as Record<string, unknown>,
    validate: forkArgsOf,
    // 开分支本身不改外部世界，分支里每个动作照常过审批；幂等（按 deliveryId）所以可重放
    risk: "low",
    replayable: true,
    resultTrust: "system",
    async execute({ task }, ctx) {
      const timeline = await readShells(ctx, ctx.sessionId)
      if (!onRunLoopPath(timeline)) return fail(FORK_UNSUPPORTED_TEXT)
      if (branchTaskOf(timeline) !== undefined) return fail(FORK_NESTED_TEXT)
      const atSeq = forkPointOf(timeline, ctx.toolCallId)
      if (atSeq === undefined) return fail(FORK_NO_POINT_TEXT)
      const derived = derive(ctx.sessionId, ctx.toolCallId)
      if (!derived.ok) return fail(BRANCH_BAD_ID_TEXT)
      const branchId = derived.id
      if (earlierClaims(timeline, ctx.sessionId, ctx.toolCallId, branchId)) return fail(BRANCH_COLLISION_TEXT)

      // 复制前最后一次中止检查：一旦开始复制就一口气做完（工具抛错会收成 isError、不再重放，中途停下会留下没有任务的分支）
      throwIfAborted(ctx)
      try {
        await forkSession(ctx.log, { fromSessionId: ctx.sessionId, atSeq, toSessionId: branchId })
      } catch (err) {
        if (!(err instanceof StoreError && err.code === "target_not_empty")) return storageError(err)
        // 重放：分支 seq = atSeq 的事件与主会话同 seq 的是同一条（id 保留），就是之前已分叉过
        let theirs: Event | undefined
        try {
          theirs = await eventAt(ctx, branchId, atSeq)
        } catch (readErr) {
          return storageError(readErr)
        }
        const ours = timeline.find((e) => e.seq === atSeq)
        if (theirs === undefined || ours === undefined || theirs.id !== ours.id)
          return fail(BRANCH_COLLISION_TEXT)
      }

      const notWritten = await writeTask(
        ctx,
        branchId,
        atSeq + 1,
        FORK_TASK_OPENING,
        task,
        undefined,
        isTaskOf(ctx, FORK_TASK_OPENING, task),
      )
      if (notWritten !== undefined) return notWritten

      throwIfAborted(ctx)
      const failed = await handOver(
        {
          kind: "start",
          parentSessionId: ctx.sessionId,
          branchSessionId: branchId,
          toolCallId: ctx.toolCallId,
          atSeq,
          deliveryId: deliveryIdOf(ctx.sessionId, ctx.toolCallId),
          ...optional(ctx),
        },
        ctx,
      )
      return failed ?? ok(forkStartedText(branchId, atSeq))
    },
  }

  const delegateTool: Tool<{ task: string; to: string; model?: string }> | undefined =
    kinds === undefined
      ? undefined
      : {
          name: DELEGATE_TOOL_NAME,
          description: DELEGATE_TOOL_DESCRIPTION,
          inputSchema: delegateInputSchema(kindNames, modelNames) as unknown as Record<string, unknown>,
          validate: (args) => {
            const o = objectArgs(args, DELEGATE_TOOL_NAME)
            const task = textArg(o, "task", BRANCH_TEXT_MAX)
            if (typeof o.to !== "string" || !kindNames.includes(o.to))
              throw new RangeError(`\`to\` must be one of ${kindNames.join(", ")}`)
            // 没给 models 时不看 `model`（多传的照旧忽略）
            if (modelNames === undefined || o.model === undefined) return { task, to: o.to }
            if (typeof o.model !== "string" || !modelNames.includes(o.model))
              throw new RangeError(`\`model\` must be one of ${modelNames.join(", ")}, or omitted`)
            return { task, to: o.to, model: o.model }
          },
          // 与 fork 同：开分支本身不改外部世界，幂等所以可重放
          risk: "low",
          replayable: true,
          resultTrust: "system",
          async execute({ task, to, model }, ctx) {
            const picked = model !== undefined ? { model } : {}
            const timeline = await readShells(ctx, ctx.sessionId)
            if (!onRunLoopPath(timeline)) return fail(DELEGATE_UNSUPPORTED_TEXT)
            if (branchTaskOf(timeline) !== undefined) return fail(DELEGATE_NESTED_TEXT)
            const derived = derive(ctx.sessionId, ctx.toolCallId)
            if (!derived.ok) return fail(BRANCH_BAD_ID_TEXT)
            const branchId = derived.id
            if (earlierClaims(timeline, ctx.sessionId, ctx.toolCallId, branchId))
              return fail(BRANCH_COLLISION_TEXT)

            // 不复制任何历史：任务就是分支会话的第一条（seq 1）；seq 1 已有别的东西即撞车
            throwIfAborted(ctx)
            const notWritten = await writeTask(
              ctx,
              branchId,
              1,
              DELEGATE_TASK_OPENING,
              task,
              { delegateKind: to, ...(model !== undefined ? { delegateModel: model } : {}) },
              isTaskOf(ctx, DELEGATE_TASK_OPENING, task, { kind: to, ...picked }),
            )
            if (notWritten !== undefined) return notWritten

            throwIfAborted(ctx)
            const failed = await handOver(
              {
                kind: "start",
                parentSessionId: ctx.sessionId,
                branchSessionId: branchId,
                toolCallId: ctx.toolCallId,
                atSeq: 0,
                agentKind: to,
                ...picked,
                deliveryId: deliveryIdOf(ctx.sessionId, ctx.toolCallId),
                ...optional(ctx),
              },
              ctx,
            )
            return failed ?? ok(delegatedText(to, branchId, model))
          },
        }

  const sendTool: Tool<{ branch: string; message: string }> = {
    name: BRANCH_SEND_TOOL_NAME,
    description: BRANCH_SEND_TOOL_DESCRIPTION,
    inputSchema: BRANCH_SEND_INPUT_SCHEMA as unknown as Record<string, unknown>,
    validate: branchSendArgsOf,
    risk: "low",
    replayable: true,
    resultTrust: "system",
    async execute({ branch, message }, ctx) {
      const timeline = await readShells(ctx, ctx.sessionId)
      if (branchTaskOf(timeline) !== undefined) return fail(BRANCH_SEND_FROM_BRANCH_TEXT)
      const opened = openedBranchOf(timeline, branch, deriveIn(ctx.sessionId))
      if (opened === undefined) return fail(branchNoSuchText(branch))
      const picked = await modelOf(ctx, opened, branch)

      throwIfAborted(ctx)
      const failed = await handOver(
        {
          kind: "message",
          parentSessionId: ctx.sessionId,
          branchSessionId: branch,
          toolCallId: ctx.toolCallId,
          startToolCallId: opened.toolCallId,
          ...(opened.agentKind !== undefined ? { agentKind: opened.agentKind } : {}),
          ...picked,
          deliveryId: deliveryIdOf(ctx.sessionId, ctx.toolCallId),
          draft: branchMessageDraft(ctx.sessionId, ctx.toolCallId, message),
          ...optional(ctx),
        },
        ctx,
      )
      return failed ?? ok(branchSentText(branch))
    },
  }

  /** 停稳后读分支的结局，按状态与停止来源出结果（见方案 §3.4 的表）；读不出按"已要求停止" */
  const stoppedResult = async (ctx: ToolContext, branch: string): Promise<ToolOutput> => {
    let raw: Event[]
    try {
      raw = await readShells(ctx, branch)
    } catch (err) {
      warnOnce("storage", `storage error: ${errText(err)}`)
      return ok(branchStopAskedText(branch))
    }
    const reply = branchReplyOf(raw)
    switch (reply.status) {
      case "unknown":
        return ok(branchStopAskedText(branch))
      case "done":
      case "error":
      case "handoff":
        return ok(branchAlreadyFinishedText(branch))
      default: {
        if (!reply.stopped) return ok(branchPausedNotRunningText(branch, reply.reason))
        if (reply.stoppedBy === "parent") {
          const text = clip(reply.text, DEFAULT_BRANCH_REPLY_MAX_CHARS)
          if (text === "") return ok(branchStoppedText(branch))
          // 遗言是分支的原话：显式 untrusted（本工具资格是 system，不写 trust 的段会继承 system）
          return {
            content: [
              { type: "text", text: `${branchStoppedText(branch)}${LAST_WORDS_LEAD}` },
              { type: "text", text, trust: "untrusted" },
            ],
            isError: false,
          }
        }
        // 之前就被别人停了：同款停止通知的无框正文，再说一句没什么可停的（用户停的那句不提可唤醒）
        return ok(`${stoppedNoticeBodyOf(branch, reply.stoppedBy)} ${NOTHING_MORE_TO_STOP}`)
      }
    }
  }

  /** settled 之后调 afterLate（等不到停稳时宿主在那里补投）；出错只告警 */
  const lateFollowUp = (handle: Promise<BranchStopHandle> | BranchStopHandle) => {
    void Promise.resolve(handle)
      .then(async (h) => {
        // 模型已被告知"已要求停止"，宿主随后才回 busy：分支没停、会照常跑完。只能告警，让宿主排查
        if (h.status === "busy") {
          warnOnce(
            "late-busy",
            `the host answered busy after branch_stop gave up waiting (${h.reason}); the branch was not stopped`,
          )
          return
        }
        await h.settled
        await h.afterLate?.()
      })
      .catch((err: unknown) =>
        warnOnce("afterLate", `the late follow-up of a branch stop failed: ${errText(err)}`),
      )
  }

  const stopTool: Tool<{ branch: string; note?: string }> | undefined =
    stopBranch === undefined
      ? undefined
      : {
          name: BRANCH_STOP_TOOL_NAME,
          description: BRANCH_STOP_TOOL_DESCRIPTION,
          inputSchema: BRANCH_STOP_INPUT_SCHEMA as unknown as Record<string, unknown>,
          validate: (args) => {
            const o = objectArgs(args, BRANCH_STOP_TOOL_NAME)
            const branch = textArg(o, "branch", BRANCH_ID_MAX)
            if (o.note === undefined) return { branch }
            if (typeof o.note !== "string") throw new RangeError("`note` must be a string")
            if (o.note.length > BRANCH_STOP_NOTE_MAX)
              throw new RangeError(`\`note\` must be at most ${BRANCH_STOP_NOTE_MAX} characters`)
            const note = o.note.trim()
            return note === "" ? { branch } : { branch, note }
          },
          // 停止本身不改外部世界（分支做过的事不撤销）；宿主按 deliveryId 幂等，所以可重放
          risk: "low",
          replayable: true,
          resultTrust: "system",
          async execute({ branch, note }, ctx) {
            const timeline = await readShells(ctx, ctx.sessionId)
            if (branchTaskOf(timeline) !== undefined) return fail(BRANCH_STOP_FROM_BRANCH_TEXT)
            const opened = openedBranchOf(timeline, branch, deriveIn(ctx.sessionId))
            if (opened === undefined) return fail(branchNoSuchText(branch))
            const picked = await modelOf(ctx, opened, branch)
            throwIfAborted(ctx)

            // 是否停稳只由这里判：计时器从调宿主之前开始，宿主的 stop 本身与 settled 都和同一个计时器、signal 赛跑
            const clock = timer(stopWaitMs)
            const abort = aborted(ctx.signal)
            try {
              let call: Promise<BranchStopHandle>
              try {
                call = Promise.resolve(
                  stopBranch({
                    parentSessionId: ctx.sessionId,
                    branchSessionId: branch,
                    toolCallId: ctx.toolCallId,
                    deliveryId: deliveryIdOf(ctx.sessionId, ctx.toolCallId),
                    ...(note !== undefined ? { note } : {}),
                    ...(opened.agentKind !== undefined ? { agentKind: opened.agentKind } : {}),
                    ...picked,
                    ...optional(ctx),
                  }),
                )
              } catch (err) {
                call = Promise.reject(err)
              }
              const failedCall = (err: unknown) => {
                throwIfAborted(ctx)
                warnOnce("stop", `stop threw: ${errText(err)}`)
                return fail(branchStopFailedText(errText(err)))
              }
              const first = await Promise.race([
                call.then(
                  (h) => ({ kind: "handle" as const, h }),
                  (err: unknown) => ({ kind: "error" as const, err }),
                ),
                clock.done,
                abort.done,
              ])
              if (first === "timeout" || first === "aborted") {
                // 宿主的 stop 还没返回：之后返回的句柄若是 stopping / idle，照样在 settled 后补投
                lateFollowUp(call)
                throwIfAborted(ctx)
                return ok(branchStopAskedText(branch))
              }
              if (first.kind === "error") return failedCall(first.err)
              const handle = first.h
              if (handle.status === "busy") return fail(branchStopBusyText(branch))
              // settled 不该 reject（server 的保证）；别的宿主 reject 了按"没停稳"处理，afterLate 那条路里会告警
              const second = await Promise.race([
                handle.settled.then(
                  () => "settled" as const,
                  () => "failed" as const,
                ),
                clock.done,
                abort.done,
              ])
              if (second !== "settled") {
                lateFollowUp(handle)
                throwIfAborted(ctx)
                return ok(branchStopAskedText(branch))
              }
              return await stoppedResult(ctx, branch)
            } finally {
              clock.clear()
              abort.dispose()
            }
          },
        }

  const tools = [
    forkTool,
    ...(delegateTool ? [delegateTool] : []),
    sendTool,
    ...(stopTool ? [stopTool] : []),
  ] as Tool[]
  const rules = [
    BRANCHES_RULES,
    ...(stopTool ? [BRANCH_STOP_RULE] : []),
    ...(kinds !== undefined ? [delegateRule(kinds, models)] : []),
  ].join("\n")
  // 任一名字被宿主或排在前面的 Socket 占用：整个模块不注册（工具与规则都不出），告警一次
  const registers = ownToolsGuard({ module: BRANCHES_SOCKET_NAME, factory: "branches", tools, warn })
  return {
    name: BRANCHES_SOCKET_NAME,
    tools: (setup) => (registers(setup) ? tools : undefined),
    systemPrompt: (setup) => (registers(setup) ? rules : undefined),
  }
}
