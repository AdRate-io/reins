/**
 * forks —— 异步分支（2026-12-07 异步分支 fork 方案，OPT-261203-1 / Staffcraft PRD 三-P1-4）。opt-in，不在推荐默认里。
 *
 * 主会话把一件事交给"带着自己上下文的分身"并行做：`fork({ task })` 把本会话复制到本轮模型输出之前（core `forkPointOf`），
 * 把任务直接写进分支（actor model、来源 `fork.task`），再经宿主的 `dispatch` 在分支上起 run；`fork_send` 把追加消息交宿主投递。
 * 分支跑完后，宿主用 `branchReplyOf` + `branchReplyDraft` 把它最后的回复作为一条投递送回主会话（宪法一：怎么收尾归模型，不设 fork_done）。
 *
 * 分工：分支在哪跑、何时跑、与其它投递怎么排队、预算算谁的、停止是否连带，是宿主的调度；
 * 库只负责从哪里切、分支看到什么、任务与回复以什么身份进时间线、主会话能给哪些分支发消息、回复的取法与文案。
 *
 * 约束（宿主必读）：
 * - 分支用与主会话相同的 agent 定义，共用同一个 EventLog、BlobStore 与注册表（外溢与图片按"本会话引用过"授权，ext.* 要认得）；
 * - 只支持 runLoop 路径（分叉点依赖一轮输出连续）：最后一条 tools_bound 不带 marksEnd（TanStack 适配器）时运行期拒绝；
 * - 分支不嵌套：分支里的 fork / fork_send 运行期拒绝；
 * - 两件工具都可重放：重放时以同一个 deliveryId 再调一次 dispatch，宿主必须按它幂等。
 */
import {
  type ContentPart,
  createCoreRegistry,
  createEvent,
  type Event,
  forkPointOf,
  forkSession,
  isEventShell,
  type Principal,
  type Socket,
  StoreError,
  type Tool,
  type ToolContext,
} from "@reinsjs/core"
import { ownToolsGuard } from "../shared/own-tools.js"
import { type BranchMessageDraft, forkArgsOf, forkMessageDraft, forkSendArgsOf } from "./reply.js"
import {
  FORK_BAD_ID_TEXT,
  FORK_COLLISION_TEXT,
  FORK_INPUT_SCHEMA,
  FORK_NESTED_TEXT,
  FORK_NO_POINT_TEXT,
  FORK_SEND_FROM_BRANCH_TEXT,
  FORK_SEND_INPUT_SCHEMA,
  FORK_SEND_TOOL_DESCRIPTION,
  FORK_SEND_TOOL_NAME,
  FORK_STORAGE_TEXT,
  FORK_TASK_OPENING,
  FORK_TASK_SOURCE,
  FORK_TOOL_DESCRIPTION,
  FORK_TOOL_NAME,
  FORK_UNSUPPORTED_TEXT,
  FORKS_RULES,
  FORKS_SOCKET_NAME,
  forkDispatchFailedText,
  forkNoSuchBranchText,
  forkSentText,
  forkStartedText,
} from "./rules.js"
import { deliveryIdOf, deriveBranchId, forkTaskOf, succeededCallIds } from "./task.js"

export type ForkDispatch =
  | {
      kind: "start"
      parentSessionId: string
      branchSessionId: string
      /** 开分支的这次 fork 调用 */
      toolCallId: string
      /** 分叉点：分支 seq ≤ atSeq 的事件是从主会话复制来的（宿主按会话汇总用量时，分支自身的 budget_usage 是 seq > atSeq 的） */
      atSeq: number
      deliveryId: string
      principal?: Principal
      signal?: AbortSignal
    }
  | {
      kind: "message"
      parentSessionId: string
      branchSessionId: string
      /** 这次 fork_send 调用（deliveryId 同源） */
      toolCallId: string
      /** 当初开这个分支的 fork 调用 */
      forkToolCallId: string
      deliveryId: string
      /** 进程内输入草稿（provenance 必在，与 forkMessagesOf 重建的同形）：只能经 runLoop / agent.run 的 input、宿主自己的 pullInput 或 handler.submit / agent.submit 写入，禁止经 HTTP 请求转交 */
      draft: BranchMessageDraft
      principal?: Principal
      signal?: AbortSignal
    }

export interface ForksOptions {
  /**
   * start：任务已写进分支，宿主在分支会话上起一个**不带 input** 的 run。
   * message：把 draft 投进分支——分支不在跑就起 run（input: [draft]），在跑就经宿主自己的 pullInput 递进去（handler 宿主两种情况都用 `agent.submit`）。
   * 必须按 deliveryId 幂等：两件工具都可重放，进程死在 dispatch 之后、结果落日志之前，续跑会以同一个 deliveryId 再调一次。
   * 返回即表示宿主已收下（排队即可）；抛错视为没收下。同步特例：宿主可以 await 分支跑完再返回，此时要响应 signal。
   */
  dispatch(d: ForkDispatch): Promise<void> | void
  /**
   * 分支会话 id。必须是 (parentSessionId, toolCallId) 的**纯函数**，跨进程、跨版本稳定（fork_send 靠重新推导认出已开的分支）。
   * 不同 toolCallId 必须得出不同 id：两次调用推出同一个 id 时，后一次判撞车（不开分支）。
   * 缺省 `${parentSessionId}/fork/${toolCallId}`。结果须过 core `isAddressableSessionId` 且不等于 parentSessionId，否则该次 fork 失败
   */
  branchSessionId?: (parentSessionId: string, toolCallId: string) => string
  /** 告警出口，缺省 console.warn；每个实例每种原因只告警一次 */
  warn?: (message: string) => void
}

type ToolOutput = { content: ContentPart[]; isError: boolean }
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

/** 读本会话原始事件：不过注册表，只留壳（与 recall 同一口径） */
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

/** 任务消息的正文（单个文本片段）；形状不对为 undefined */
function taskTextOf(e: Event): string | undefined {
  const content = (e.payload as { content?: unknown } | null)?.content
  if (!Array.isArray(content) || content.length !== 1) return undefined
  const part = content[0] as { type?: unknown; text?: unknown } | null
  return part?.type === "text" && typeof part.text === "string" ? part.text : undefined
}

const optional = (ctx: ToolContext) => ({
  ...(ctx.principal !== undefined ? { principal: ctx.principal } : {}),
  ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
})

export function forks(options: ForksOptions): Socket {
  const dispatch = (options as Partial<ForksOptions> | undefined)?.dispatch as unknown
  if (typeof dispatch !== "function")
    throw new RangeError(`forks.dispatch must be a function, got ${describe(dispatch)}`)
  if (options.branchSessionId !== undefined && typeof options.branchSessionId !== "function")
    throw new RangeError(`forks.branchSessionId must be a function, got ${describe(options.branchSessionId)}`)
  if (options.warn !== undefined && typeof options.warn !== "function")
    throw new RangeError(`forks.warn must be a function, got ${describe(options.warn)}`)
  const warn = options.warn ?? ((message: string) => console.warn(message))
  const warned = new Set<string>()
  const warnOnce = (key: string, message: string) => {
    if (warned.has(key)) return
    warned.add(key)
    warn(`[reins/${FORKS_SOCKET_NAME}] ${message}`)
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
  /** 本会话里排在 toolCallId 那次调用之前、toolCallId 不同的 fork 调用是否推出了同一个分支 id（不看有没有结果） */
  const earlierForkClaims = (
    timeline: readonly Event[],
    parent: string,
    toolCallId: string,
    branchId: string,
  ): boolean => {
    for (const e of timeline) {
      if (e.type !== "core.tool_call") continue
      const p = e.payload as { toolCallId?: unknown; name?: unknown } | null
      if (p?.name !== FORK_TOOL_NAME || typeof p.toolCallId !== "string") continue
      if (p.toolCallId === toolCallId) return false
      const d = derive(parent, p.toolCallId)
      if (d.ok && d.id === branchId) return true
    }
    return false
  }
  /** 交给宿主；抛错（且不是因为中止）回 isError、告警一次 */
  const handOver = async (d: Parameters<ForksOptions["dispatch"]>[0], ctx: ToolContext) => {
    try {
      await options.dispatch(d)
      return undefined
    } catch (err) {
      throwIfAborted(ctx)
      warnOnce("dispatch", `dispatch threw: ${errText(err)}`)
      return fail(forkDispatchFailedText(errText(err)))
    }
  }
  const storageError = (err: unknown) => {
    warnOnce("storage", `storage error: ${errText(err)}`)
    return fail(FORK_STORAGE_TEXT)
  }

  const forkTool: Tool<{ task: string }> = {
    name: FORK_TOOL_NAME,
    description: FORK_TOOL_DESCRIPTION,
    inputSchema: FORK_INPUT_SCHEMA as unknown as Record<string, unknown>,
    validate: forkArgsOf,
    // 开分支本身不改外部世界，分支里每个动作照常过审批；幂等（按 deliveryId）所以可重放
    risk: "low",
    replayable: true,
    async execute({ task }, ctx) {
      const timeline = await readShells(ctx, ctx.sessionId)
      if (!onRunLoopPath(timeline)) return fail(FORK_UNSUPPORTED_TEXT)
      if (forkTaskOf(timeline) !== undefined) return fail(FORK_NESTED_TEXT)
      const atSeq = forkPointOf(timeline, ctx.toolCallId)
      if (atSeq === undefined) return fail(FORK_NO_POINT_TEXT)
      const derived = derive(ctx.sessionId, ctx.toolCallId)
      if (!derived.ok) return fail(FORK_BAD_ID_TEXT)
      const branchId = derived.id
      // 宿主的 branchSessionId 若让不同调用得出同一个 id（如忽略 toolCallId），同一轮第二个 fork 的复制前缀与任务位置都和第一个相同，
      // 会被误认成"重放"而把任务丢掉、却告诉模型开成功了。按日志顺序先到者赢：本会话里排在本次之前、toolCallId 不同的 fork 调用推出同一个 id 即判撞车
      if (earlierForkClaims(timeline, ctx.sessionId, ctx.toolCallId, branchId))
        return fail(FORK_COLLISION_TEXT)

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
          return fail(FORK_COLLISION_TEXT)
      }

      // 本次的任务：来源、主会话与正文都对得上（正文一并比，挡住同一主会话里别的调用写下的任务）
      const taskText = `${FORK_TASK_OPENING}\n\n${task}`
      const isOurTask = (e: Event | undefined) =>
        e !== undefined &&
        e.type === "core.user_message" &&
        e.provenance?.source === FORK_TASK_SOURCE &&
        e.provenance.ref === ctx.sessionId &&
        taskTextOf(e) === taskText
      let next: Event | undefined
      try {
        next = await eventAt(ctx, branchId, atSeq + 1)
      } catch (err) {
        return storageError(err)
      }
      if (next !== undefined && !isOurTask(next)) return fail(FORK_COLLISION_TEXT)
      if (next === undefined) {
        const at = Date.now()
        // id 由 createEvent 缺省 uuidv7(at)；trust 按 actor 缺省为 model（任务是主会话的模型写的，宪法二如实记）
        const taskEvent = createEvent(registry, {
          type: "core.user_message",
          sessionId: branchId,
          seq: atSeq + 1,
          at,
          actor: "model",
          provenance: { source: FORK_TASK_SOURCE, ref: ctx.sessionId },
          payload: { content: [{ type: "text", text: taskText }] },
        })
        try {
          await ctx.log.append([taskEvent])
        } catch (err) {
          if (!(err instanceof StoreError && err.code === "seq_conflict")) return storageError(err)
          // 只重读一次：并发的另一次重放已写入本次的任务就当重放
          let again: Event | undefined
          try {
            again = await eventAt(ctx, branchId, atSeq + 1)
          } catch (readErr) {
            return storageError(readErr)
          }
          if (again === undefined) return storageError(err)
          if (!isOurTask(again)) return fail(FORK_COLLISION_TEXT)
        }
      }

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

  const sendTool: Tool<{ branch: string; message: string }> = {
    name: FORK_SEND_TOOL_NAME,
    description: FORK_SEND_TOOL_DESCRIPTION,
    inputSchema: FORK_SEND_INPUT_SCHEMA as unknown as Record<string, unknown>,
    validate: forkSendArgsOf,
    risk: "low",
    replayable: true,
    async execute({ branch, message }, ctx) {
      const timeline = await readShells(ctx, ctx.sessionId)
      if (forkTaskOf(timeline) !== undefined) return fail(FORK_SEND_FROM_BRANCH_TEXT)
      // 只能发给本会话开过的分支：成功的 fork 调用里重新推导出的 id 等于 branch（与 fetch_blob 按"本会话引用过"授权同一思路）
      const succeeded = succeededCallIds(timeline)
      let forkToolCallId: string | undefined
      for (const e of timeline) {
        if (e.type !== "core.tool_call") continue
        const p = e.payload as { toolCallId?: unknown; name?: unknown } | null
        if (p?.name !== FORK_TOOL_NAME || typeof p.toolCallId !== "string" || !succeeded.has(p.toolCallId))
          continue
        const d = derive(ctx.sessionId, p.toolCallId)
        if (d.ok && d.id === branch) {
          forkToolCallId = p.toolCallId
          break
        }
      }
      if (forkToolCallId === undefined) return fail(forkNoSuchBranchText(branch))

      throwIfAborted(ctx)
      const failed = await handOver(
        {
          kind: "message",
          parentSessionId: ctx.sessionId,
          branchSessionId: branch,
          toolCallId: ctx.toolCallId,
          forkToolCallId,
          deliveryId: deliveryIdOf(ctx.sessionId, ctx.toolCallId),
          draft: forkMessageDraft(ctx.sessionId, ctx.toolCallId, message),
          ...optional(ctx),
        },
        ctx,
      )
      return failed ?? ok(forkSentText(branch))
    },
  }

  const tools = [forkTool, sendTool] as Tool[]
  // 任一名字被宿主或排在前面的 Socket 占用：整个模块不注册（工具与规则都不出），告警一次
  const registers = ownToolsGuard({ module: FORKS_SOCKET_NAME, factory: "forks", tools, warn })
  return {
    name: FORKS_SOCKET_NAME,
    tools: (setup) => (registers(setup) ? tools : undefined),
    systemPrompt: (setup) => (registers(setup) ? FORKS_RULES : undefined),
  }
}
