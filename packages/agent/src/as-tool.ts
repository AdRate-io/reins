/**
 * asTool：把一个 Agent 包成另一个 Agent 工具表上的 Tool —— 子代理即工具（技术方案 §10.1）。
 *
 * 要不要叫这个专家、叫它做什么、结果信不信，都是父模型在判断（宪法一）；库不做编排器，只把"手写容易做错的两件事"做对：
 * - **审批冒泡**：子 run 暂停（审批 / 预算 / 中止）时不把状态当 isError 交给父模型，而是返回 `subagentPause`——父 run 不落这条
 *   tool_result、整体 paused，宿主拿到 `Interruption(kind=subagent)`，处理子的审批后续跑父 run；父续跑补齐这条 pending 调用时，
 *   本工具凭 childSessionId 续跑子 run。状态全部可序列化，换进程成立。审批 / 预算 / 中止都冒泡，但只有等外部答复的（子或更深一层在等
 *   审批 / 客户端工具）才进父的 `run_paused.awaiting`；其余与父同因暂停一样，submit 叫醒即补跑这次调用、续跑子 run（子拿一份新的 run 预算），
 *   子会话与子的原因在父 `run_paused.subagents`（2026-12-12，Staffcraft 建议 2）。
 * - **预算合算**：子 run 的每条 budget_usage 经 `ctx.spend` 计入父 run 的 tokensSpent，父的 budget 模块按总账拦。
 * 其余三件与手写范式（examples/team/subagent-tool.handwritten.ts）一致：中止传递由使用者自决（abort）、principal 原样下传、
 * childSessionId 写进结果 JSON（模型可见，回放顺着它找子会话）。
 *
 * 子会话 id 缺省 `${父 sessionId}:${toolCallId}`：确定性派生，续跑时不靠内存、不靠宿主传回就能找回子会话。
 *
 * **委派身份**（2026-12-12，BUG-261212-2）：新一轮写进子会话的任务带 `meta.parentToolCallId`。execute 一开头读子时间线，
 * 找本次调用派的单（`delegationOf`），按它的段终点分四支：
 * - 段以 `run_ended` 收尾 → 子早已做完（父的结果没落盘、或父进程在落盘前死了）：不跑子 run，从日志算结局直接返回；
 * - 段被后来的一条用户消息截断（同一专家后来接了别的单、或宿主直接在子会话里跑过）→ 回 isError"被取代、结局未知"，不续跑；
 * - 段还没终点（子在等审批，或父进程在子干活时死了）→ 续跑子 run（不带 input，宿主给子会话的结论从 `ctx.decisions` 原样下传，
 *   多层嵌套逐层传）；
 * - 找不到（这次调用没派过单、调用 id 为空、同 id 但任务不同，或 2026-12-12 之前写下、任务不带 meta 的旧子会话）→ 退回旧判据：父日志里本调用已有
 *   `core.tool_started`（循环在本工具返回 `subagentPause` 后必补写）即续跑，否则当这个专家的新一轮（带 input）——传自己的
 *   `childSessionId` 就能跟同一个专家多轮对话。新一轮遇到子会话还有遗留 pending（子在等审批时父被停止，子收不到 signal），
 *   先用预中止的 `RunStop("host")` 跑一次子会话收尾（只收尾、不问模型，遗留调用落"之前的 run 中断了"），再带新任务开跑。
 * 结局（`SubagentOutcome`）一律由 `subagentOutcomeOf` 从子时间线的委派段算：首次执行与恢复调同一个函数，逐字相同由构造保证。
 * 边界：子 run 不占租约——父丢租约被别的实例接手、子 run 还在原进程里跑时，"段没终点 → 续跑"会让两个子 run 并发、撞 seq_conflict。
 * 深度守卫仍靠工具表：专家 agent 的工具表里不放 asTool 类工具。
 */
import {
  type BudgetUsagePayload,
  type ContentPart,
  createCoreRegistry,
  defineTool,
  type Event,
  type EventDraft,
  type EventLog,
  pendingToolCalls,
  type RunResult,
  RunStop,
  readTimeline,
  subagentPause,
  type Tool,
  type ToolContext,
  type ToolResult,
} from "@reinsjs/core"
import type { Agent } from "./create-agent.js"

export interface SubagentTask {
  task: string
}

export interface AsToolOptions {
  /** 模型看到的工具名，如 ask_analyst */
  name: string
  description: string
  /** 角色名，写进结果 JSON 方便模型与回放辨认 */
  role?: string
  /**
   * 中止传递：linked（缺省）把父的 signal 传给子 run，父停子停；detached 不传，父中止时子做完为止（接力语义）。
   * 循环层保证正在执行的工具跑完、结果落进父日志，父才 paused(host)
   */
  abort?: "linked" | "detached"
  /** 缺省 low（专家只有只读工具）。专家能改东西就提高，让父侧 approval 模块问人 */
  risk?: "low" | "medium" | "high"
  /** 子会话 id；缺省 `${父 sessionId}:${toolCallId}`。返回已有会话即跟同一个专家继续多轮 */
  childSessionId?: (ctx: ToolContext, input: SubagentTask) => string
}

/** 子 run 的用量汇总（从子会话时间线算到本次委派的段尾：含续跑之前的部分与同一子会话更早的委派，不含段尾之后的） */
export interface SubagentUsage {
  requests: number
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  toolCalls: number
}

/** 写进父 tool_result 的 JSON（模型可见） */
export interface SubagentOutcome {
  role?: string
  childSessionId: string
  /** 只会是 done / handoff / error：paused 不落结果而是冒泡 */
  status: RunResult["status"]
  /**
   * 本次委派最后的文本：委派段内最后一次工具调用之后的 model_text 拼接（2026-12-12 起按段算，子暂停后续跑完成的含暂停前那段尾部文本）
   */
  answer?: string
  /** handoff 时的目标会话，error 时的错误 */
  detail?: string
  usage: SubagentUsage
}

export const SUBAGENT_TASK_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    task: {
      type: "string",
      description:
        "What you want this expert to do, self-contained: the expert sees none of your conversation.",
    },
  },
  required: ["task"],
  additionalProperties: false,
}

/**
 * 子代理任务消息的来源（真源索引；与 brain branches 的 `BRANCH_TASK_SOURCE` 同一用法）。2026-12-07 起 asTool 新一轮写进子会话的任务
 * 记 `actor: "model"`、`provenance: { source: SUBAGENT_TASK_SOURCE, ref: 父会话 id }`；之前写下的旧子会话仍是 actor user，不迁移
 */
export const SUBAGENT_TASK_SOURCE = "subagent.task"

/**
 * 委派身份：父会话 + 父调用 id + 任务。任务也算进来：TanStack 路径不改写撞号的 toolCallId，同一父会话两次调用可能同 id，
 * 只认 id 的话第二单会拿到第一单的旧结局、任务根本没派出去；真正的补跑沿用日志里同一 tool_call 的入参，任务必然一致。
 * 残余：id 与任务都相同的两次调用仍认作同一单（README 写明）。拿不到 id（`""`）时没有委派身份，走旧判据
 */
interface DelegationKey {
  parentSessionId: string
  parentToolCallId: string
  task: string
}

/** 任务消息的内容：写草稿与认委派都调它，比对口径只有一份 */
function subagentTaskContent(task: string): ContentPart[] {
  return [{ type: "text", text: task }]
}

/** 新一轮子 run 的任务草稿：父模型写的话记在模型名下；有委派身份时带 `meta.parentToolCallId`（模型不可见） */
function subagentTaskDraft(
  task: string,
  parentSessionId: string,
  key: DelegationKey | undefined,
): EventDraft[] {
  return [
    {
      type: "core.user_message",
      actor: "model",
      provenance: { source: SUBAGENT_TASK_SOURCE, ref: parentSessionId },
      payload: {
        content: subagentTaskContent(task),
        ...(key !== undefined ? { meta: { parentToolCallId: key.parentToolCallId } } : {}),
      },
    },
  ]
}

/**
 * 委派被取代时回给父模型的话：段被后来的用户消息截断，子会话里这单的结局已无从判定。
 * 不续跑——续跑会让子模型接着后来那段对话往下说，拿到的结局是别人的
 */
export const SUBAGENT_SUPERSEDED_TEXT =
  "This delegation was interrupted and superseded by later input to the same expert session; its outcome is unknown."

/**
 * 子时间线里的一次委派（下标都指向子时间线数组）：`start` 是任务消息；`stop` 是段终点——
 * 第一条 `run_ended`（含在段内）、下一条 `core.user_message`（不含，属于别人）、或还没有
 */
interface Delegation {
  start: number
  stop: { kind: "ended"; index: number } | { kind: "superseded"; index: number } | { kind: "open" }
}

/**
 * 找本次调用派的单：最后一条 `provenance = { source: SUBAGENT_TASK_SOURCE, ref: 父会话 }`、`meta.parentToolCallId` 是本调用、
 * 内容与本次任务（`subagentTaskContent`）逐字相同的 user_message，段从它开始，到其后**先出现的** run_ended 或下一条
 * user_message（任何来源）为止。下一条用户消息也算终点：同一专家的后一单会先用 RunStop("host") 收尾前一单的遗留
 * （落的是 run_paused 不是 run_ended）再追加任务，只截到 run_ended 的话前一单会拿到后一单的结局
 */
function delegationOf(timeline: readonly Event[], key: DelegationKey): Delegation | undefined {
  const content = JSON.stringify(subagentTaskContent(key.task))
  let start = -1
  for (let i = timeline.length - 1; i >= 0; i--) {
    const e = timeline[i] as Event
    if (e.type !== "core.user_message") continue
    if (e.provenance?.source !== SUBAGENT_TASK_SOURCE || e.provenance.ref !== key.parentSessionId) continue
    const payload = e.payload as { content?: unknown; meta?: unknown } | null
    const meta = payload?.meta
    if (
      typeof meta === "object" &&
      meta !== null &&
      (meta as { parentToolCallId?: unknown }).parentToolCallId === key.parentToolCallId &&
      JSON.stringify(payload?.content) === content
    ) {
      start = i
      break
    }
  }
  if (start < 0) return undefined
  for (let i = start + 1; i < timeline.length; i++) {
    const type = (timeline[i] as Event).type
    if (type === "core.run_ended") return { start, stop: { kind: "ended", index: i } }
    if (type === "core.user_message") return { start, stop: { kind: "superseded", index: i } }
  }
  return { start, stop: { kind: "open" } }
}

/**
 * 委派段 → 写进父 tool_result 的结局（纯函数，首次执行与恢复共用，逐字相同由此保证）。
 * `segment.start` 是任务消息下标，`segment.end` 是收尾那条 `run_ended` 的下标（含）：
 * - status 取段尾 run_ended；载荷不合规（绕过循环写进来的）按 error 报，不猜；
 * - answer（done / handoff）= 段内最后一个 tool_call 之后的 model_text，换行拼接——子暂停后续跑完成的，含暂停前那段尾部文本；
 * - detail：handoff 取 toSessionId，error 取段内 run_ended 之前最近一条 core.error 的 message（`fail()` 同批写，就是终结那条）；
 * - usage 算到段尾为止（子时间线 [0, end]）：委派结束后宿主又在子会话里跑的段不算进来
 */
function subagentOutcomeOf(
  timeline: readonly Event[],
  segment: { start: number; end: number },
  opts: { childSessionId: string; role?: string | undefined },
): { outcome: SubagentOutcome; isError: boolean } {
  const ended = (timeline[segment.end] as Event).payload as { status?: unknown; toSessionId?: unknown } | null
  const toSessionId = typeof ended?.toSessionId === "string" ? ended.toSessionId : undefined
  const status: SubagentOutcome["status"] =
    ended?.status === "done" ? "done" : ended?.status === "handoff" && toSessionId ? "handoff" : "error"
  // 键序与 2026-12-12 之前的实现一致（role, childSessionId, status, usage, answer, detail）：模型看到的 JSON 形状不变
  const outcome: SubagentOutcome = {
    ...(opts.role !== undefined ? { role: opts.role } : {}),
    childSessionId: opts.childSessionId,
    status,
    usage: usageOf(timeline.slice(0, segment.end + 1)),
  }
  const inSegment = timeline.slice(segment.start, segment.end)
  if (status === "error") {
    let message: unknown
    for (const e of inSegment)
      if (e.type === "core.error") message = (e.payload as { message?: unknown }).message
    outcome.detail = `expert failed: ${typeof message === "string" ? message : "unknown error"}`
    return { outcome, isError: true }
  }
  let answer: string[] = []
  for (const e of inSegment) {
    if (e.type === "core.tool_call")
      answer = [] // 答案 = 最后一次工具调用之后的文本
    else if (e.type === "core.model_text") answer.push((e.payload as { text: string }).text)
  }
  outcome.answer = answer.join("\n")
  if (status === "handoff")
    outcome.detail = `expert handed off to session ${toSessionId}; its work continues there`
  return { outcome, isError: false }
}

/** 结局 → 父 tool_result（JSON，模型可见） */
function outcomeResult({ outcome, isError }: { outcome: SubagentOutcome; isError: boolean }): ToolResult {
  return { content: [{ type: "text", text: JSON.stringify(outcome, null, 2) }], isError }
}

/** 缺省子会话 id：父会话 + 这次调用，确定性派生 */
export function defaultChildSessionId(ctx: ToolContext): string {
  return `${ctx.sessionId}:${ctx.toolCallId}`
}

export function asTool(agent: Agent, opts: AsToolOptions): Tool {
  const abort = opts.abort ?? "linked"
  const registry = agent.definition.registry ?? createCoreRegistry()
  const log = agent.definition.log

  return defineTool<SubagentTask>({
    name: opts.name,
    description: opts.description,
    inputSchema: SUBAGENT_TASK_SCHEMA,
    risk: opts.risk ?? "low",
    // 子会话自己能续跑：父中断后补跑同一个调用就是续跑子 run，不能因宿主把 risk 提到 medium / high 就被判成"结果未知"
    replayable: true,
    validate(input) {
      const task = (input as { task?: unknown } | null)?.task
      if (typeof task !== "string" || task.trim() === "") throw new Error("task must be a non-empty string")
      return { task }
    },
    async execute(input, ctx) {
      const childSessionId = (opts.childSessionId ?? defaultChildSessionId)(ctx, input)
      const outcomeOpts = { childSessionId, role: opts.role }
      const before = await readTimeline(log, childSessionId, { registry })
      // 委派身份：本调用派过的单在子会话里走到哪了（四支见文件头）。拿不到调用 id（TanStack 路径可能退成 ""）就没有身份，
      // 既不写 meta 也不查，整个走旧判据——空 id 认委派会让同一父会话每一单都撞到第一单
      const key: DelegationKey | undefined =
        ctx.toolCallId !== ""
          ? { parentSessionId: ctx.sessionId, parentToolCallId: ctx.toolCallId, task: input.task }
          : undefined
      const delegation = key !== undefined ? delegationOf(before, key) : undefined
      if (delegation?.stop.kind === "ended") {
        // 子早已做完：结局从日志算，不跑子 run、不再 ctx.spend（这次没有新花费）
        return outcomeResult(
          subagentOutcomeOf(before, { start: delegation.start, end: delegation.stop.index }, outcomeOpts),
        )
      }
      if (delegation?.stop.kind === "superseded") {
        return { content: [{ type: "text", text: SUBAGENT_SUPERSEDED_TEXT }], isError: true }
      }
      // 段没终点 → 续跑；找不到 → 旧子会话（任务无 meta）退回"父日志里本调用已开始动手"判续跑
      const resuming = delegation !== undefined || (await hasStarted(ctx.log, ctx.sessionId, ctx.toolCallId))
      if (!resuming && pendingToolCalls(before).length > 0) {
        // 新一轮，但子会话还有遗留 pending：先按停止收尾，否则带新任务开跑时会先补跑 / 再挂起那些旧调用。
        // 用 RunStop("host")：遗留可能是父进程中途死亡留下的，也可能是用户停止时子在等审批——这里分不清，
        // 子模型读到的是"之前的 run 中断了"，不说"用户停止"
        const stop = new AbortController()
        stop.abort(new RunStop("host"))
        const settle = agent.run({
          sessionId: childSessionId,
          signal: stop.signal,
          ...(ctx.principal ? { principal: ctx.principal } : {}),
        })
        while (!(await settle.next()).done) {}
      }

      const run = agent.run({
        sessionId: childSessionId,
        // 任务是父模型写的：如实记 actor model（宪法二），provenance 指回父会话。trust 不写，按 actor 缺省为 model；
        // 降级层只看 untrusted 决定包不包标记，所以模型看到的字节与此前（actor user、trust principal）逐字相同
        ...(resuming ? {} : { input: subagentTaskDraft(input.task, ctx.sessionId, key) }),
        // 宿主给别的会话的结论原样下传：子循环把 sessionId 等于自己的拿去校验并记事件，其余再转发给它的工具（多层嵌套）
        ...(ctx.decisions && ctx.decisions.length > 0 ? { decisions: ctx.decisions } : {}),
        ...(ctx.principal ? { principal: ctx.principal } : {}),
        ...(abort === "linked" && ctx.signal ? { signal: ctx.signal } : {}),
      })

      let result: RunResult
      while (true) {
        const step = await run.next()
        if (step.done) {
          result = step.value
          break
        }
        // 预算合算：子的每次模型请求都记到父 run 的账上。答案不在这里攒：结局一律从日志算（subagentOutcomeOf）
        if (step.value.type === "core.budget_usage")
          ctx.spend?.((step.value.payload as BudgetUsagePayload).tokens)
      }

      if (result.status === "paused") {
        // 审批冒泡：不落结果，父 run 整体暂停；宿主处理子的中断后续跑父，父补齐这条 pending 时本工具再进来续跑子
        return subagentPause({
          childSessionId,
          reason: result.reason,
          interruptions: result.interruptions,
          state: result.state,
        })
      }

      // done / handoff / error：与恢复路径同一个函数、同一种段，从子时间线算结局
      const after = await readTimeline(log, childSessionId, { registry })
      const end = after.findIndex((e) => e.seq === result.lastSeq)
      if (end < 0 || (after[end] as Event).type !== "core.run_ended")
        throw new Error(`Expert session ${childSessionId} has no run_ended at seq ${result.lastSeq}`)
      const upToEnd = after.slice(0, end + 1)
      const own = key !== undefined ? delegationOf(upToEnd, key) : undefined
      // 段起点：本次委派的任务消息；没有委派身份（旧子会话续跑、空调用 id）退回段尾之前最后一条用户消息，即那单的任务
      const start =
        own?.stop.kind === "ended" && own.stop.index === end ? own.start : lastUserMessageBefore(upToEnd, end)
      return outcomeResult(subagentOutcomeOf(after, { start, end }, outcomeOpts))
    },
  })
}

/** 父会话里这次调用是否已有 `core.tool_started`（只看 type 与 toolCallId，不经注册表：父可能有子不认识的 ext.* 事件） */
async function hasStarted(parentLog: EventLog, sessionId: string, toolCallId: string): Promise<boolean> {
  for await (const e of parentLog.read(sessionId)) {
    if (e.type === "core.tool_started" && (e.payload as { toolCallId?: unknown }).toolCallId === toolCallId)
      return true
  }
  return false
}

/** 下标 end 之前最后一条 user_message 的下标；没有就是 0（整段从头算） */
function lastUserMessageBefore(timeline: readonly Event[], end: number): number {
  for (let i = end - 1; i >= 0; i--) if ((timeline[i] as Event).type === "core.user_message") return i
  return 0
}

/** 子会话时间线里的用量合计：每条 budget_usage 一次请求，tool_call 计工具次数 */
export function usageOf(timeline: readonly Event[]): SubagentUsage {
  const usage: SubagentUsage = { requests: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, toolCalls: 0 }
  for (const e of timeline) {
    if (e.type === "core.budget_usage") {
      const t = (e.payload as BudgetUsagePayload).tokens
      usage.requests += 1
      usage.input += t.input
      usage.output += t.output
      usage.cacheRead += t.cacheRead ?? 0
      usage.cacheWrite += t.cacheWrite ?? 0
    } else if (e.type === "core.tool_call") usage.toolCalls += 1
  }
  return usage
}

/** 父时间线里，凡 name 在 toolNames 里的 tool_result，其 JSON 里的 childSessionId —— 回放 / 导出用 */
export function subagentOutcomesOf(
  events: Iterable<{ type: string; payload: unknown }>,
  toolNames: ReadonlySet<string>,
): SubagentOutcome[] {
  const found: SubagentOutcome[] = []
  for (const e of events) {
    if (e.type !== "core.tool_result") continue
    const p = e.payload as { name: string; content: { type: string; text?: string }[] }
    if (!toolNames.has(p.name)) continue
    const text = p.content.find((c) => c.type === "text")?.text
    if (!text) continue
    try {
      const parsed = JSON.parse(text) as Partial<SubagentOutcome>
      if (typeof parsed.childSessionId === "string") found.push(parsed as SubagentOutcome)
    } catch {
      // 不是 asTool 写的结果（如入参校验失败的 isError 文本），跳过
    }
  }
  return found
}
