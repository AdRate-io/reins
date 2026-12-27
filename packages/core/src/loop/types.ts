/**
 * 循环与插座的类型（技术方案 §6、§7、§10）。
 *
 * 三组契约：
 * - Tool：宿主给模型的能力（§10 四个正交维度）；循环只用 name / inputSchema / execute / needsApproval 等少数字段，
 *   其余维度（lazy、resultPolicy、ui…）留给脑子模块与后续期次消费，先把形状定下来。
 * - Socket：脑子与底盘之间唯一的契约，五个钩子。脑子只依赖它，不依赖 runLoop 的实现（P3、P4）。
 * - RunResult / SerializedRunState：暂停是显式返回值，状态小到能放 URL 参数（P6）。
 */
import type { ContentPart, Event, Trust } from "../events/base.js"
import type {
  ApprovalRequestPayload,
  CoreEventOf,
  ErrorPayload,
  TokenUsage,
  ToolCallPayload,
  ToolResultPayload,
} from "../events/core.js"
import type { EventDraft } from "../events/create.js"
import type { EventSchemaRegistry } from "../events/registry.js"
import type {
  LandingRecord,
  LoweredRequest,
  Lowering,
  LoweringCapabilities,
  LoweringDelta,
  ModelRef,
} from "../lowering/types.js"
import type { ProjectionStrategy, TokenEstimator } from "../projection/types.js"
import type { BlobStore, EventLog, MemoryStore } from "../store/types.js"
import type { RetryOptions } from "./retry.js"

// ---- 参与者 ----

/** 主事人：本次 run 代表谁。库只透传给钩子与工具，不解释其字段 */
export interface Principal {
  id: string
  [key: string]: unknown
}

export interface SessionInfo {
  id: string
  /** 本次 run 内的第几轮（从 1 起） */
  turn: number
}

// ---- 工具（§10）----

export type ToolSide = "server" | "client" | "sandbox" | "provider"

/** 工具执行结果的规范形态；execute 可以返回任何值，循环用 normalizeToolOutput 归一 */
export interface ToolResult {
  content: ContentPart[]
  isError?: boolean
}

export interface ToolContext {
  sessionId: string
  toolCallId: string
  principal?: Principal
  log: EventLog
  blobs?: BlobStore
  memory?: MemoryStore
  signal?: AbortSignal
  /** 工具想留痕（如 memory_op）：草稿由循环补齐后、在 tool_result 之前 append */
  emit(draft: EventDraft): void
}

/**
 * 工具。execute / validate 用"方法签名"而非属性函数：TS 对方法参数做双变检查，
 * 这样 Tool<{ path: string }> 才能放进 Tool[]（即 Tool<unknown>[]）里。
 * needsApproval 是 boolean | 函数 的联合，无法写成方法，带类型入参的工具请用 defineTool() 定义。
 */
export interface Tool<TInput = unknown> {
  name: string
  description: string
  /** JSON Schema 对象，原样交给模型；不绑任何校验库 */
  inputSchema: Record<string, unknown>
  /** 可选的入参校验/转换：返回规范化入参，抛错即视为入参不合法（结果以 isError 告知模型） */
  validate?(input: unknown): TInput
  /** 执行位置；缺省 server。client 表示由宿主前端执行，循环遇到即暂停等结果 */
  side?: ToolSide
  /** 缺省表示本循环不执行（转客户端） */
  execute?(input: TInput, ctx: ToolContext): Promise<unknown> | unknown
  /** 把 execute 的返回值翻译成模型看到的内容片段；缺省规则见 normalizeToolOutput */
  toModelOutput?(output: unknown): ContentPart[]
  /** 结果处置：超限截断或外溢（B4 消费） */
  resultPolicy?: { maxTokens?: number; overflow: "truncate" | "spill" }
  /**
   * 执行前是否要人审批。循环内置兜底：为真且没有任何 Socket 做主时，直接转审批暂停（安全默认值）。
   * 函数形态抛错按拒绝处理：不执行，落 isError 结果 `APPROVAL_CHECK_FAILED_TEXT`（不含异常原文），原因另记一条模型不可见的 core.error（category "host"、detail.phase "needsApproval"）
   */
  needsApproval?: boolean | ((input: TInput, ctx: ToolContext) => Promise<boolean> | boolean)
  risk?: "low" | "medium" | "high"
  /**
   * 开始动手后中断（进程死亡、执行中被掐断）、没留下结果时，续跑能不能再执行一遍。缺省按 risk：只有 `"low"` 可重放（`isReplayable`）。
   * 不可重放的调用在 execute 之前落一条 `core.tool_started`，续跑时见到它就落"结果未知"让模型先查再定，不再执行——写工具重复执行
   * 就是重复改用户的东西。幂等的写工具可以显式 `true`
   */
  replayable?: boolean
  /**
   * 这个工具**成功**结果的信任资格；缺省 `DEFAULT_TRUST.tool`（untrusted：翻译给模型时进带后缀的 untrusted 框）。**只对成功结果生效**。
   * 只有输出等同宿主配置或框架事实的工具才声明 `"system"`——如 brain 的 `skill_read`（技能是宿主写的说明书）、分支四件工具。
   * 刻意只开 system / untrusted 两档：principal 是用户本人的权威、model 是模型自己的话，工具输出冒充哪一个都不对。
   * 它是**上限**不是标签（可信通道）：输出片段在边界按它截断（`settleToolOutput`），不写 `trust` 的段继承上限——
   * 声明 system 的工具凡含外部原文的段必须显式标 `trust: "untrusted"`，事件 trust 自动落到最低一档。
   * 落法只有一份纯函数 `toolResultTrust(tool, isError)`：循环（执行结果、宿主回填的客户端工具结果）与 TanStack 适配器
   * （afterToolCall、toolPhaseComplete）都调它；isError 结果、未知工具、入参不合法、执行抛错一律缺省。
   */
  resultTrust?: Extract<Trust, "system" | "untrusted">
  /** 暴露策略：延迟加载/发现（后续期次） */
  lazy?: boolean
  allowedCallers?: ("direct" | "code")[]
  /** MCP Apps 形态（第三期） */
  ui?: { resourceUri: string }
}

export type ToolCallEvent = CoreEventOf<"core.tool_call">
export type ToolResultEvent = CoreEventOf<"core.tool_result">
export type ToolResultDraft = EventDraft<"core.tool_result", ToolResultPayload>

// ---- 插座（§7）----

/** beforeModel 的返回：改投影、增删工具、换系统提示；缺省字段表示不改 */
export interface BeforeModelPatch {
  events?: Event[]
  /**
   * 本轮工具表（整体替换）。⚠️ 补丁加进来的工具只活在调过 beforeModel 的模型轮里：续跑补齐 pending 调用发生在任何
   * 模型轮之前，用的是基础工具表（宿主工具 + Socket 静态 `tools`），补丁工具不在场——被审批暂停的补丁工具批准后不执行，落
   * "Tool not available on resume: …"，补丁加的客户端工具也不进 `run_paused.awaiting`。需要审批或由客户端执行的工具必须走
   * Socket 的静态 `tools` 贡献（可以是按运行环境算一次的函数），不要靠这里加（全景图决策「补丁工具不跨暂停」）。
   */
  tools?: Tool[]
  systemPrompt?: string
  /**
   * 本轮工具表里哪些只"向厂商声明、不载入上下文"（按名字；L1）。循环把它翻成 `ToolSpec.deferLoading`，
   * 名字不在最终工具表里的忽略。只在 `ctx.capabilities.deferredTools` 为真时有意义——没有原生落点的降级层会直接不发这些工具。
   * 后一个 Socket 给了就整体替换前一个的；没给就沿用
   */
  deferredTools?: readonly string[]
}

/** 审批请求的规格；toolCallId 由循环填 */
export interface ApprovalRequestSpec {
  policyId: string
  summary: string
}

export type BeforeToolDecision =
  | "proceed"
  | { block: string }
  | { defer: ApprovalRequestSpec }
  | { rewrite: unknown }

export interface HandoffIntent {
  /** 缺省由循环生成 */
  toSessionId?: string
  summary: string
  /** 新会话据此续做的那句话（触发消息的文字）。只给它不给 `triggerEventId` 时，它是交接决定者 `by` 自己的话 */
  triggerMessage?: string
  /**
   * 触发消息复用旧会话哪条 user_message（事件 id；可信通道 §3.3）。给了就按 id 在旧会话完整历史里找它，新会话的触发消息
   * 只复制它的文本片段（各段 trust 原样）与事件 actor / trust；不给时触发消息记在 `by` 名下——`by: "host"` 即 system 信任，
   * 模型看到的是框架口吻（用户位置的 `<system_note>`）。**宿主要复用用户或外部来的消息必须传它的 id**
   * （brain `lastVisibleUserMessage` 返回 `{ eventId, text }`），把原文当 `triggerMessage` 直接传会把别人的话抬成宿主的话。
   * 不再按文字反查——同文不同来源会认错作者
   */
  triggerEventId?: string
  reason: string
  /** 谁决定交接：模型（默认，经 handoff 工具）或宿主 */
  by?: "model" | "host"
  /**
   * 新会话开头额外追加的事件草稿（B5）：排在摘要说明（seq 1）之后、触发消息之前，如带过去的 pin。
   * 循环只补齐 id / seq / at / sessionId，不解释内容。
   */
  opening?: EventDraft[]
}

export type TurnDecision =
  | "continue"
  | "stop"
  | { handoff: HandoffIntent }
  /**
   * 暂停。`code` 是可选的原因码（2026-11-23，AdRate 建议 16）：随 `note` 写进 `core.run_paused`，`runStatusOf` 带出，
   * 事后分得清是谁、为什么停的。只是标注，库不按它做分支；格式见 `PAUSE_CODE_RE`，不合规的码被丢掉并记一条非终结 `core.error`，照常暂停。
   * `reins.` 前缀留给内置来源，宿主用自己的前缀
   */
  | { pause: { reason: "budget" | "host"; code?: string; note?: string } }

export type MaybePromise<T> = T | Promise<T>

export interface TurnContext {
  session: SessionInfo
  principal?: Principal
  /** 当前投影结果，即模型本轮将看到的事件。数组可换（见 BeforeModelPatch），事件对象只读：整个 run 共用，就地改会带到后面各轮 */
  events: Event[]
  /** 完整时间线的轮初快照（脑子模块回看被折叠的事件时用）。事件对象整个 run 共用，不要就地改 */
  timeline: readonly Event[]
  log: EventLog
  blobs?: BlobStore
  memory?: MemoryStore
  /** 本轮可用工具 */
  tools: readonly Tool[]
  model: ModelRef
  /** 本模型支持什么（中途 system、thinking 回放、并行工具…） */
  capabilities: LoweringCapabilities
  budget: {
    contextLimit: number
    /**
     * 投影的裁剪目标 = contextLimit - reserveTokens，与 `contextTokens` 同一口径。
     * `autoTruncates` 时，`contextTokens` 超过它库就按阈值自动折叠最旧的轮次
     */
    targetTokens: number
    /**
     * 本轮投影链兑现裁剪线（`ProjectionStrategy.enforcesTarget`，经 `chainEnforcesTarget` 算）。
     * false 时 targetTokens 照给，但框架不会在那里裁，别对模型承诺
     */
    autoTruncates: boolean
    /** 本轮投影的估算 token（beforeModel 补丁之前），未按真实用量校准。判断"上下文有多满"用 `contextTokens` */
    used: number
    /**
     * 本轮投影后的真实上下文：`used` 按上一次请求的真实用量校准（`ProjectionStats.contextTokens`），与 `used` 同一时刻。
     * 感知读数、到线整理请求、阈值兜底共用这一个数；自己的 Socket 也读它，别从 `timeline` 重算——
     * 阈值兜底刚折完那一轮，`timeline` 里还没有那条折叠。
     * 修正量按补丁与注入**之后**送出视图的估算算（`budget_usage.contextEstimate`）：宿主 Socket 若每轮用 `patch.events`
     * 剔掉同样的内容，这个数会稳定高估被剔掉的那一部分
     */
    contextTokens: number
    /** 本次 run 累计消耗（输入 + 输出） */
    tokensSpent: number
    turns: number
    toolCalls: number
    /** 距 run 开始的毫秒数；beforeModel 时是本轮开始的读数，模型调用后更新，onTurnEnd 前再刷新一次（含本轮工具耗时） */
    wallMs: number
    /**
     * 最近一次模型请求的真实用量（B8）：beforeModel 时是上一次请求的（含上次 run，从日志最后一条 budget_usage 读），
     * 模型调用后即本轮的。上下文大小用 contextTokensOf(lastUsage) 算，不是 input
     */
    lastUsage?: TokenUsage
  }
  signal?: AbortSignal
  /**
   * 本批工具调用的活动（2026-11-02，OnSet 建议 9 / 10）：模型这次发了哪些调用、已落了哪些结果、哪些被挂起、是不是补跑。
   * 同一个对象在本轮内由循环随落随更——beforeTool 处理第 k 个调用时只看得见它之前落下的结果；不要拿快照比较
   */
  batch: ToolBatch
  /** 草稿：无 id / seq / at / sessionId，循环补齐后 append。beforeModel 期间 emit 的本轮即可见 */
  emit(draft: EventDraft): void
}

/**
 * "一批" = 一段连续模型输出里的 tool_call（与 replay 切轮 `isModelOutput` 同口径，模型不可见的运维事件不切段），
 * 定位规则只有一份：`toolBatchOf`。Socket 只读；循环（runLoop、TanStack 适配器）负责填。
 */
export interface ToolBatch {
  /** 本批调用，按执行顺序。模型输出前（beforeModel）为空；补跑时是遗留调用所在那批的全部 tool_call */
  readonly calls: readonly ToolCallEvent[]
  /**
   * 本批已落日志的 tool_result（afterTool 替换之后、真正落日志的那条），按落下顺序。
   * 补跑时预置上次已落的（含宿主经 input 回填的客户端工具结果）
   */
  readonly results: readonly ToolResultEvent[]
  /** 本批已处理但被挂起、没落结果的 toolCallId（等审批 / 等客户端回填）。TanStack 路径恒为空（defer 让整批暂停） */
  readonly held: readonly string[]
  /**
   * 本批没有新的模型输出、是上次那批的收尾：续跑补齐上次遗留的调用（补跑批），或宿主经 input 回填补齐了最后几个结果、
   * 本 run 直接收尾那批（回填收尾批，runLoop 起步那一轮）。两种都为 true
   */
  readonly resumed: boolean
  /**
   * 本批开始之后落日志的全部事件，**不含模型输出本身**（BUG-261212-6），按 seq、随落随更：tool_result、approval_request、
   * tool_started、"没执行"收尾回执，以及 Socket 经 `emit` 留下、随后落盘的痕（pin、memory_op、core.error）。
   * `TurnContext.events` / `timeline` 是轮初快照，看不到同批前面刚写的东西；要"截至此刻"就拼上它（pins 判取代、handoff 轮末定稿）。
   * "本批开始"：模型轮是模型输出收完时（之前 beforeModel 注入的说明已在 `events` 里，不重复）；补跑批、回填收尾批是执行 / 收尾之前。
   * beforeModel 时恒为空。
   * 只对工具活动（结果、审批请求、started、收尾回执）与 Socket 留痕作保证；运维类事件（budget_usage、run_resumed、
   * approval_decision）在两条路径上在不在内不作保证——runLoop 的批含执行后落的 budget_usage，TanStack 适配器经
   * UIMessage approval-responded 通道补记批准时含 run_resumed / approval_decision。别按它们判断
   */
  readonly events: readonly Event[]
}

/**
 * 静态贡献的运行环境（B6）：run 起步时给每个 Socket 看一次，让它按"有哪些存储、给谁跑"决定带不带工具与规则。
 * 只暴露跨请求不变或整个 run 不变的东西；每轮变化的信息（视图、预算）走 TurnContext。
 */
export interface SocketSetup {
  log: EventLog
  blobs?: BlobStore
  memory?: MemoryStore
  model: ModelRef
  principal?: Principal
  /** 宿主自己的工具（尚未并入任何 Socket 的贡献） */
  hostTools: readonly Tool[]
  /**
   * 到本 Socket 为止已并入的工具表（2026-09-22）：宿主工具 + 注册在本 Socket **之前**的各 Socket 贡献，按同名先到者为准去重后。
   * 各 Socket 按注册顺序依次解析，所以排在后面的能看见前面的，反过来不行——lazy-tools 靠它把 MCP 等 Socket 贡献的
   * `lazy: true` 工具也收进菜单，前提是 `lazyTools()` 注册在 `mcpTools()` 之后。本 Socket 自己的贡献不在其中
   */
  tools: readonly Tool[]
  /**
   * 本 run 的中止信号（BUG-261125-2）：贡献函数里有网络往返的（MCP 握手与 `tools/list`）把它传下去，run 被停止时及时放手。
   * 只有 runLoop 起步解析会给；server 的续跑预校验与 TanStack 适配器不给（它们不属于某个可中止的 run）。
   * 不看它的 Socket 也不会拖住 run：runLoop 让解析与 signal 赛跑，中止即暂停、不等解析返回——但输掉的贡献函数仍在后台跑完，
   * 有副作用的要自己看 signal
   */
  signal?: AbortSignal
  /**
   * 本 run 的投影链兑现裁剪线（`chainEnforcesTarget(projection.strategies)`），整个 run 不变；
   * 规则文案据此决定说不说"框架会机械裁剪"（与每轮的 `TurnContext.budget.autoTruncates` 同一真源）
   */
  autoTruncates: boolean
  /**
   * 本 run 注册的全部 Socket 的名字，按注册顺序，**含排在后面的**（没起名的不在其中）。
   * 规则文案要提到别的模块做的事时先看它在不在（compact 只在装了 perception 时才说"harness 会告诉你用了多少"）。
   * 与 `tools` 不同，它不受注册顺序影响；只说明装了，不说明那个模块这次有没有停摆
   */
  socketNames: readonly string[]
}

/**
 * 静态贡献：常量，或按运行环境算一次的函数（返回 undefined 表示这次不贡献）。
 * 函数可以是异步的（P1）：MCP 模块的工具表要在 run 起步时向服务器 `tools/list` 一次，同步解析不可能成立；
 * 代价只是 `resolveSocketContributions` 变成 async，调用它的三处（循环起步、server 预校验、TanStack 适配器）本就在异步上下文里。
 */
export type StaticContribution<T> = T | ((setup: SocketSetup) => T | undefined | Promise<T | undefined>)

/**
 * 脑子与底盘之间唯一的契约。多个 Socket 按注册顺序执行。
 * 钩子可以不返回（无意见），返回值的合并规则见 runLoop 各处注释。
 *
 * 静态贡献与动态补丁分两条路：
 * - `tools` / `systemPrompt` 是模块给整个 run 的**静态**贡献（如 compact 工具与它的规则提示）。循环起步时并进
 *   工具表与系统提示，整个 run 不变 —— 满足 prompt cache 约束（系统提示与工具表每轮稳定，§9.1），
 *   续跑补齐 pending 调用时也在场，并计入 configHash（恢复时能察觉模块被拆装）。
 * - `beforeModel` 的补丁是**动态**改动（宿主换场景、按 principal 增删工具），每改一次缓存前缀重算，别拿它做每轮的事。
 */
export interface Socket {
  /** 便于日志与排错 */
  name?: string
  /**
   * 模块带给模型的工具，整个 run 不变；与 LoopConfig.tools 同名时以后者为准。
   * 可以是函数：run 起步时按运行环境算一次（如 memory 模块在没有 MemoryStore 时不注册工具，§5"缺则不注册"）。
   */
  tools?: StaticContribution<readonly Tool[]>
  /** 模块的规则提示片段，追加在宿主系统提示之后（空行分隔），整个 run 不变；同样可以是按环境算一次的函数 */
  systemPrompt?: StaticContribution<string>
  beforeModel?(ctx: TurnContext): MaybePromise<BeforeModelPatch | undefined>
  afterModel?(ctx: TurnContext, events: Event[]): MaybePromise<void>
  /**
   * 任一 block / defer 即中止该调用；rewrite 替换入参后继续问下一个 Socket（后面的在 call.payload.args 里看到改写后的入参）。
   * 宿主已批准（approval_decision.approved）的调用再遇到 defer 只是略过、继续问后面的 Socket：批准解决的是"要不要问人"，
   * 排在后面的审批策略仍可 block —— deny 不可被覆盖（§9.7）。
   */
  beforeTool?(
    ctx: TurnContext,
    call: ToolCallEvent,
    tool: Tool | undefined,
  ): MaybePromise<BeforeToolDecision | undefined>
  /**
   * 返回新草稿即替换（如外溢后的指引），结果此时尚未 append。拿到的已是片段信任的落盘形状（事件 trust 是最低一档、
   * 标高的段显式带 `trust`）。**改写契约**：拼接或改写文字时新建 `{ type: "text", text }`，不要展开某个标高片段来装拼出的文字
   * （否则低信任文字会继承它的 `trust`）；落盘前 `createEvent` 会按最终内容重算事件 trust，追加低信任段自动生效。
   * payload 要展开（`{ ...result.payload, content }`）、别从头拼：`supersedes` / `spilled` 都记在上面，丢了 `supersedes`，
   * 模型看到"已撤掉"、那条笔记却照样幸存
   */
  afterTool?(
    ctx: TurnContext,
    call: ToolCallEvent,
    result: ToolResultDraft,
  ): MaybePromise<ToolResultDraft | undefined>
  /** 第一个给出意见的 Socket 决定；都无意见时：本轮有工具调用则继续，否则结束 */
  onTurnEnd?(ctx: TurnContext): MaybePromise<TurnDecision | undefined>
}

// ---- 运行状态（§6）----

export type PauseReason = "approval" | "budget" | "host"

export type Interruption =
  | { kind: "approval"; toolCallId: string; request: ApprovalRequestPayload; call: ToolCallPayload }
  | { kind: "client_tool"; toolCallId: string; call: ToolCallPayload }
  /** `code`：Socket 给的原因码，或内置来源的 `reins.*`（见 pause-code.ts）；宿主中止、用户停止不带 */
  | { kind: "budget"; note: string; code?: string }
  | { kind: "host"; note: string; code?: string }

/**
 * 可序列化的 run 状态。只含引用，内容全部从 EventLog 重读，小到能放 URL 参数或 KV。
 * 配置了密钥时 sig 为 HMAC-SHA256；恢复时先验签，再与日志对账（pending 调用的 ID 与入参摘要）。
 */
export interface SerializedRunState {
  v: 1
  sessionId: string
  lastSeq: number
  pendingToolCallIds: string[]
  /** 模型、工具集、系统提示的摘要；恢复时配置变了要能察觉 */
  configHash: string
  /** pending 调用（id、名、入参）的 SHA-256；批下去的必须是当时看到的那次调用 */
  pendingDigest: string
  /**
   * 模型引用的摘要（D4，可选、不升 v）。与 `pendingToolsDigest` 同时在场时，续跑只比对模型与 pending 工具定义，
   * 不再整体比 configHash（加减别的工具不再拒续跑）；在场即进签名材料
   */
  modelDigest?: string
  /** pending 调用涉及的工具定义（名、描述、入参 schema）摘要，取基础工具表（D4） */
  pendingToolsDigest?: string
  sig?: string
}

/**
 * 宿主对某次 pending 调用的审批结论；循环记成 approval_decision 事件后按它办。
 * 结论只针对本会话：带 `sessionId` 键的条目（2026-12-15 移除 asTool 前用来给子会话转发结论）一律拒绝，
 * 否则它会被当成本会话的结论、toolCallId 撞上时批错调用（`assertDecisionsAwaitApproval`）
 */
export interface ApprovalDecisionInput {
  toolCallId: string
  approved: boolean
  /** 谁批的：用户标识或策略 ID。批准时会写进模型可见的说明（形如标识符时，见 `LoopConfig.announceApprovals`） */
  by: string
  reason?: string
}

export type RunResult =
  | { status: "done"; sessionId: string; lastSeq: number }
  | {
      status: "paused"
      sessionId: string
      lastSeq: number
      reason: PauseReason
      interruptions: Interruption[]
      state: SerializedRunState
    }
  | { status: "handoff"; sessionId: string; lastSeq: number; toSessionId: string }
  | { status: "error"; sessionId: string; lastSeq: number; error: CoreEventOf<"core.error"> }

export type ErrorEventPayload = ErrorPayload

// ---- 循环配置 ----

/** `LoopConfig.pullInput` 的参数 */
export interface PullInputContext {
  sessionId: string
  /** 将要进行的轮次（本 run 内从 1 起）：拉到的输入就给这一轮的模型看 */
  turn: number
  /**
   * 本轮拉取之前的时间线（与本轮投影同一次读取，已过注册表）。只读：数组就地改了影响本轮投影，事件对象整个 run 共用、改了会带到后面各轮。
   * 宿主可据此按 provenance 查重
   */
  timeline: readonly Event[]
}

export interface LoopConfig {
  sessionId: string
  log: EventLog
  /**
   * 大对象存储：外溢（spill）的工具结果，以及图片引用形态 `{ type: "image", mime, blobId }` 的字节。
   * 图片引用写入前按它校验归属（起步 input、pullInput、工具结果三入口），调降级层前按它把视野内的引用换回内联；
   * 没配时任何图片引用都写不进来（"not found"），日志里已有的引用落 `[image unavailable]` 占位
   */
  blobs?: BlobStore
  memory?: MemoryStore
  lowering: Lowering
  model: ModelRef
  tools?: readonly Tool[]
  sockets?: readonly Socket[]
  systemPrompt?: string
  /**
   * 本次 run 要追加的新输入：字符串 / 内容片段 → user_message；也可直接给草稿（如宿主注入 system_note），
   * 或草稿数组——一次 append、按给定顺序写入，适合"背景 + 任务"：`[system_note(kind: "host"), user_message]`，
   * 每批只放一条 user_message（compact 只保最后一条）。片段与草稿不能混排；任一草稿不合规整批拒绝、日志不写。
   * 草稿数组只给进程内宿主，HTTP 入口只收文本 / 内容片段与两种重建过的草稿（刻意不对称）。
   * 缺省不追加（续跑：日志里有未完成的工具调用就先补齐，再问模型）。
   */
  input?: string | ContentPart[] | EventDraft | readonly EventDraft[]
  /**
   * run 进行中的新输入（拉，OnSet 建议 13）。循环在每次调模型前调一次——补跑 pending 的那轮与已触顶 `maxTurns` 时不调；
   * 返回非空即一次 append 写入时间线，排在本轮 beforeModel 说明之前，空数组表示没有。
   * 只收 `core.user_message` / `core.system_note` / `ext.*`（比 `input` 窄：拉取点上没有可回答的 pending 调用，不收 tool_result）。
   * - 返回值不合规（非数组、白名单外类型、未登记的 ext.*）：run 以 error 结束（`core.error` category "input"），这一批一条不写。
   * - 回调抛错：记一条模型不可见的 `core.error`（category "host"），当这次没有、run 照跑（fail-open：消息还在宿主队列里）。
   * - 拉完发现已中止：拉到的不写，按"本轮开始前中止"暂停。
   * 宿主须在处理到写入事件时（await 完）完成认领再继续迭代，否则下一次会再拉到同一批；推荐草稿带 `provenance.ref` 记投递 id。
   * 最后一次拉取到 run 结束之间来的消息不会进本 run：run 结束后宿主仍须查一次队列。回调挂住不返回 run 就挂住，超时由宿主自带。
   * 每次 run 的字段：不进 `AgentDefinition`（handler 名额里的 run 拉信箱）。
   */
  pullInput?: (ctx: PullInputContext) => MaybePromise<readonly EventDraft[]>
  principal?: Principal
  projection?: {
    strategies?: readonly ProjectionStrategy[]
    estimate?: TokenEstimator
    reserveTokens?: number
  }
  /** 缺省内置 core 注册表；有 ext.* 事件时传自己的 */
  registry?: EventSchemaRegistry
  /**
   * 单次 run 的轮数上限，触顶以 paused(budget) 返回。这是循环层的兜底，不是预算模块（B8 才做细粒度预算）。
   * 缺省 100。
   */
  maxTurns?: number
  /**
   * 宿主中止：当前请求停止后暂停（工具批里还有没轮到的调用时不进 onTurnEnd；批里另有审批 / 客户端工具中断时 reason 随它，否则 paused(host)），已产出的内容仍入日志。
   * 原因是 `RunStop` 时 pending 全部收尾成"没执行"；其它原因下工具批里没轮到的调用留 pending 补跑，被掐断的模型响应里的调用收尾成"响应被中断"。
   * 起步解析 Socket 静态贡献时也看它（经 `SocketSetup.signal` 传下去并与之赛跑）：中止即暂停，不等挂住的贡献函数；起步前已中止的 run 不解析
   */
  signal?: AbortSignal
  /**
   * 模型调用遇到瞬断（连接被掐、超时、过载 / 限流 / 5xx）时的有限重试，缺省最多 3 次尝试、1s 起翻倍退避。
   * 只在本次尝试尚未写进任何模型输出时重试；宿主中止与配置错不重试。每次将要重试的失败记一条 core.error（模型不可见）。
   * 传 { maxAttempts: 1 } 关闭。见 retry.ts。
   */
  retry?: RetryOptions
  /** 流式增量，只给 UI 用；日志里只有完整内容块 */
  onDelta?: (delta: LoweringDelta) => void
  /** 每次请求的落点记录（有损与丢弃在此可见），供宿主告警或统计 */
  onLandings?: (records: LandingRecord[], request: LoweredRequest) => void
  /** 交接后宿主重绑对话锚点（聊天窗口、频道等） */
  onHandoff?: (fromSessionId: string, toSessionId: string) => MaybePromise<void>
  /**
   * 恢复：上一次 paused 返回的状态（可来自 URL 参数 / KV）。循环先校验（形状、会话、签名、配置、与日志对账），
   * 不通过抛 RunStateError 且不写日志；通过则 append run_resumed，再从"补齐 pending 调用"接上。
   * 不传也能续跑（同一 sessionId 再跑一次），只是少了这层校验。
   */
  resume?: SerializedRunState
  /**
   * 宿主给**正在等审批**的调用（有 approval_request、还没有结论）的审批结论，先记成 approval_decision 再执行。
   * 指向不在等审批的调用（不 pending、或从没发出审批请求）、或同一调用给了两条，即抛 RunStateError("unknown_tool_call")、不写日志
   * （`assertDecisionsAwaitApproval`）。要取消一个没在等审批的 pending 调用，用停止（`RunStop`）
   */
  decisions?: readonly ApprovalDecisionInput[]
  /** 状态签名密钥。给了就签发与校验；没给则状态不签名、恢复不验签（只适合可信环境） */
  secret?: string
  /** 允许在模型 / 工具集 / 系统提示变了之后恢复；缺省拒绝 */
  allowConfigDrift?: boolean
  /**
   * 工具表与上一次 run 相比有增删时，是否追加一条模型可见的 `system_note(kind=host)` 列出增删的工具名（P1，缺省开）。
   * 关掉只是不出说明；每次 run 起步那条模型不可见的 `core.tools_bound` 快照照样记，回放与 eval 靠它知道当时有哪些工具。
   */
  announceToolChanges?: boolean
  /**
   * 宿主经 `decisions` 批准的调用执行后，是否紧随结果追加一条模型可见的 `system_note(kind=host)`
   * （`This "<name>" call ran after it was approved by <by>.`，缺省开）。关掉后模型看到的只是"调用 → 结果"，
   * 与没走审批直接执行的分不出来——被问到时会说成"没人审批"；`approval_decision` 照样记。
   * `by` 只在形如标识符（字母数字开头，字母数字与 `._@:+-`，最长 32 字符）时写进说明，否则只说已获批准；宿主别把要对模型保密的值放进 `by`。
   * 只影响之后执行的调用：已落盘的说明照旧可见
   */
  announceApprovals?: boolean
  /** 测试注入：时间工厂 */
  now?: () => number
  /**
   * 事件 id 工厂（缺省 uuidv7，74 位随机）。**安全契约**：生产环境的 id 必须带不可预测的随机熵——信任框的后缀由事件 id 算出
   * （core `frameSuffixOf`），外部内容猜得到 id 就能写出本框的闭合标签逃出框外。确定性 id 只用于测试
   */
  newId?: (at: number) => string
}
