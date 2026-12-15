/**
 * 内置事件类型 core.*（技术方案 §4 表）。
 *
 * 每种事件的载荷单独成 interface，命名 `<Type>Payload`，便于 schema 升级时按 type 逐个演进。
 * 版本约定（旧稿 §8，第一版即执行）：
 * - 只追加可选字段 → 不升版本
 * - 改字段语义、删字段、改必填 → 升版本，并在注册表登记 upcast 函数
 * 当前 core.user_message / core.tool_result 是 v2（图片引用形态，恒等升级），其余 v1，见 ./registry.ts 的 CORE_SCHEMAS。
 */
import type { StopBy } from "../loop/stop.js"
import type { PauseReason, SerializedRunState } from "../loop/types.js"
import type { ContentPart, Event } from "./base.js"

// ---- 对话内容 ----

/** 用户说话。中途插话不需要特殊机制，再 append 一条即可。 */
export interface UserMessagePayload {
  content: ContentPart[]
  /**
   * 写入方附带的读侧记录，**不进模型上下文**（降级层、transcriptOf、handoff 只取 content）。目前只有 asTool 子代理任务的
   * `parentToolCallId`：子会话据此认出"这是父会话哪一次调用派的单"，父续跑时按它恢复结局或续跑。可选字段，不升版本。
   * 经 HTTP 进来的用户消息由 server 重建、带不进来
   */
  meta?: Record<string, unknown>
}

/** 模型正文。流式增量在降级层聚合，日志里只存完整的一段。 */
export interface ModelTextPayload {
  text: string
}

/** 模型思考。文本可空（加密 reasoning 只有 replay）；签名等回放数据放 EventBase.replay。 */
export interface ModelThinkingPayload {
  text: string
}

// ---- 工具 ----

export interface ToolCallPayload {
  toolCallId: string
  name: string
  /** 模型给的原始入参（已解析为 JSON 值）；校验在工具执行前做，事件里存原样 */
  args: unknown
  /**
   * 降级层附带的读侧记录，**不进模型上下文**。目前只有 `argumentsUnwrapped: true`：模型把整个入参二次编码成了
   * JSON 文本，降级层多解了一层（core/lowering/tool-arguments.ts）。可选字段，不升版本。
   */
  meta?: Record<string, unknown>
}

export interface ToolResultPayload {
  toolCallId: string
  /** 冗余存一份工具名，回放时不必反查 tool_call */
  name: string
  content: ContentPart[]
  isError: boolean
  /** 结果外溢到 BlobStore 时填写；此时 content 只留给模型的取回指引 */
  spilled?: { blobId: string; summary: string }
}

/**
 * 这次工具调用**已经开始动手**（2026-11-05，停止语义与中断不重放），模型不可见。循环在两种时候写：
 * - 不可重放的工具（`isReplayable(tool)` 为假，缺省即没声明 `risk: "low"` 的写工具）在 `execute` 之前写；
 * - 任何工具返回 `subagentPause` 之后补写（子代理已经动过手了）。
 * 有它、没有 tool_result 的调用，续跑时不可重放的落"结果未知"、不再执行；停止时按它分辨"没执行"与"做了一半"。
 */
export interface ToolStartedPayload {
  toolCallId: string
}

// ---- 脑子注入 ----

/**
 * 脑子/宿主注入给模型看的说明。"模型可见 ⟺ 已记录"，所以感知、钉住提示、预算提醒都是事件。
 * 降级时按模型族落到中途 system 或 user 角色（S1 结论），两种落点都在有损矩阵声明。
 */
export interface SystemNotePayload {
  kind: "perception" | "pin" | "budget" | "host"
  text: string
  /**
   * 注入者附带的结构化数据（如感知的各档位读数），**不进模型上下文**：降级层只翻译 text。
   * 给回放界面与 eval 用，免得从文本里反解。可选字段，不升版本。
   */
  meta?: Record<string, unknown>
  /**
   * 本条说明**取代**的旧说明 id（B3）。被取代的 pin 在折叠 / 裁剪时不再自动幸存，也不再因出现在
   * 旧 compaction 的 pinsKept 里而幸存 —— 这是 append-only 日志里"撤销一条钉住"的唯一表达。
   * 折叠之前它照常可见（未折叠的历史原样展示）。可选字段，不升版本。
   */
  supersedes?: string[]
  /**
   * 注入者声明这是要模型**去做**的指令（如 compact 的整理请求，OPT-261031-1），不是陈述。降级层据此选送达方式：
   * 有的上游收下中途 system 却不执行其中的指令（踩坑 42），指令类说明一律以带标签的 user 文本送达，陈述类（感知、钉住）不受影响。
   * 角色仍只由降级层决定（宪法二），这里只写语义。写进日志即定格：历史说明的送达方式不随升级变化，缓存前缀稳定。可选字段，不升版本。
   */
  directive?: true
}

// ---- 审批 ----

export interface ApprovalRequestPayload {
  toolCallId: string
  policyId: string
  /** 给审批人看的一句话摘要 */
  summary: string
}

export interface ApprovalDecisionPayload {
  toolCallId: string
  approved: boolean
  /** 谁批的：用户标识、策略 ID 或 "auto" */
  by: string
  reason?: string
}

// ---- 上下文管理 ----

/**
 * 压缩不删原事件，只追加这一条：投影层看到它就用 summary 替代 coversSeq 范围内的事件。
 * decidedBy 记"谁定的时机"：
 * - `model`：模型自己挑的时机（默认路径，P1）；
 * - `forced`：用量过了软线、框架请它整理后模型照做的——时机是框架定的，摘要仍是模型写的（OPT-261030-3）；
 * - `threshold`：模型没整理、过了触发线，投影链机械裁剪。
 * 新增取值不升 schemaVersion：注册表不校验载荷，旧日志照读。
 */
export interface CompactionPayload {
  /** 闭区间 [from, to]，按 seq */
  coversSeq: [number, number]
  summary: string
  decidedBy: "model" | "forced" | "threshold"
  /** 折叠后仍需重注入的钉住事件 id */
  pinsKept: string[]
}

export interface HandoffPayload {
  toSessionId: string
  summary: string
  /** 触发交接的那条用户消息文本，新会话据此续做 */
  triggerMessage?: string
  reason: string
}

/**
 * 模型读写记忆留痕。op 与 Anthropic memory_20250818 工具的 command 同名。
 * 只在操作成功时记录（失败的尝试已由 tool_call 入参 + tool_result(isError) 留痕）。
 */
export interface MemoryOpPayload {
  op: "view" | "create" | "str_replace" | "insert" | "delete" | "rename"
  /** 模型可见形态的路径（/memories/...），rename 时是源路径 */
  path: string
  /** rename 的目标路径（B6 新增可选字段，不升版本） */
  toPath?: string
  /** 涉及的 UTF-8 字节数：view 是读到的、写类是写后的大小、delete / rename 是涉及的文件总量；目录列表不记 */
  bytes?: number
}

// ---- 预算与运行控制 ----

/**
 * 一次模型请求的用量。字段语义跟随 Anthropic：`input` 是未命中缓存的输入 token，缓存读 / 写另计，
 * 所以"这次请求的上下文有多大"= input + cacheRead + cacheWrite（见 contextTokensOf），不是 input 本身。
 */
export interface TokenUsage {
  input: number
  output: number
  cacheRead?: number
  cacheWrite?: number
}

/** 该请求实际送进模型的上下文大小：未命中 + 缓存读 + 缓存写 */
export function contextTokensOf(usage: TokenUsage): number {
  return usage.input + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0)
}

/**
 * 估算与真实之间的固定开销（B8）：上一次请求的真实上下文 − 当时的投影估算。
 *
 * 投影只数模型可见事件的正文，系统提示、工具表、thinking 签名块等都不在内，真实 input 可高出一倍。
 * 这些多出来的部分在一个 run 里基本是常量（系统提示与工具表整轮不变），所以用**加法**校准而不是比例：
 * 比例会随历史变长把误差放大，加法只补那块固定的开销。
 * 数据来自日志最后一条同时带 tokens 与 contextEstimate 的 budget_usage；没有可对照的请求时为 0，不为负。
 * 那条记录算出非有限值（宿主 / 适配器写进 NaN、Infinity）也回 0：日志里一条坏用量不该让 project() 的开销校验
 * 在 run 起步就抛错，退化成"不校准"即可。
 *
 * 阈值兜底（投影）与感知读数**必须**都调这一个函数：两处口径一分叉，模型被告知"到 85% 自动折叠"就不成立。
 */
export function contextOverheadOf(timeline: readonly Event[]): number {
  for (let i = timeline.length - 1; i >= 0; i--) {
    const e = timeline[i] as CoreEvent | undefined
    if (e?.type !== "core.budget_usage" || e.payload.contextEstimate === undefined) continue
    const overhead = contextTokensOf(e.payload.tokens) - e.payload.contextEstimate
    return Number.isFinite(overhead) && overhead > 0 ? overhead : 0
  }
  return 0
}

/**
 * 用量是事件，宿主可按会话或用户聚合出配额（库不做配额）。
 * `contextEstimate`（B8）：这次请求**真正送出视图**的估算 token（beforeModel 补丁与注入之后；全库审查 2026-11-25 #20 起，
 * 此前取投影那一刻的 TurnContext.budget.used，注入的大快照会被算成开销、下一轮再估一遍），与真实用量放在同一条事件里，
 * 感知模块用"真实上下文 − 估算"得到系统提示、工具表、thinking 等估算不含的固定开销，校准下一轮的使用率读数。
 * `remaining` 预留给宿主 / 适配器自己追加的聚合用量；循环不填（上限属于 brain budget 模块，循环不知道）。
 */
export interface BudgetUsagePayload {
  tokens: TokenUsage
  toolCalls: number
  wallMs: number
  contextEstimate?: number
  remaining?: { tokens?: number; toolCalls?: number; wallMs?: number }
}

export interface RunPausedPayload {
  reason: "approval" | "budget" | "host"
  /**
   * 这次暂停的原因码（2026-11-23，AdRate 建议 16）：Socket 暂停时给的，或内置来源的 `reins.*`（轮数兜底、budget、compact）。
   * 只是标注，库不按它做任何分支；格式见 `PAUSE_CODE_RE`。宿主中止、用户停止、审批 / 客户端工具 / 子代理的暂停不带。
   * 可选字段，不升版本
   */
  code?: string
  /**
   * 给人看的说明，与本次 `Interruption.note` 是同一句（budget / host 那条）。排查用，不进 `RunStatus`。可选字段，不升版本
   */
  note?: string
  /** 序列化 run 状态的外部引用（宿主 KV 键、URL 参数等），可选 */
  stateRef?: string
  /**
   * 暂停那一刻签好的可续跑状态，与 `RunResult.state` 是同一份（AdRate 建议 8）。模型不可见（投影过滤 run_paused）。
   * 补发结束时若这条是最后一条 run 标记（其后只有 run 之外的消息也算），server 在 end 帧带出它，关页 / 换设备回来也能续跑；判据只走 `pausedStateOf`。
   * 配置摘要反映暂停那一刻，绝不在读取时重算（否则暂停后改过的工具也会被签成一致）。TanStack 适配器写的 run_paused 不带
   */
  state?: SerializedRunState
  /**
   * pending 调用中等外部答复的那些（会话运行状态，AdRate 建议 12），按时间线算（`awaitingOf`），不从本次中断列表推。
   * 用户停止收尾后为 []。可选字段，不升版本；老事件与 TanStack 适配器写的 run_paused 不带
   */
  awaiting?: AwaitingCall[]
  /** 这次暂停是停止（RunStop，来源 user / host / parent / cascade，见 `stoppedBy`）造成的，与断线中止、丢租约中止（同为 reason host）区分。可选字段，不升版本 */
  stopped?: true
  /**
   * 停止来源（2026-12-15）：user / host / parent / cascade，见 `StopBy`。只在 `stopped` 时写；可选字段，不升版本。
   * 读侧只经 `checkRunPaused`（老事件没有这个字段时按 note 推 host / user）
   */
  stoppedBy?: StopBy
  /**
   * 冒泡上来、却**不在**等外部答复的子代理暂停（2026-12-12，Staffcraft 建议 2）：父中止连带、子的预算 / 轮数 / Socket 暂停。
   * 它们不进 `awaiting`（叫醒即续跑子 run），宿主靠这里找到子会话、看清子自己为什么停（如 `reins.compact_stalled`）。
   * 只在非空时写；可选字段，不升版本
   */
  subagents?: PausedSubagent[]
}

/**
 * 一次暂停里冒泡上来、没在等外部答复的子代理暂停（`run_paused.subagents` 的一项）。
 * `reason` 是子 run 的暂停原因；`code` / `note` 取子 run 自己那条 budget / host 中断（嵌套时逐层往里找第一条，`subagentPauseDetailOf`）
 */
export interface PausedSubagent {
  toolCallId: string
  childSessionId: string
  reason: PauseReason
  code?: string
  note?: string
}

/**
 * 暂停那一刻在等外部答复的一个调用：
 * - approval：有 approval_request、还没有 approval_decision；`requestedAt` 是那条请求的 `at`（每个调用只写一次，跨 run 不变）；
 * - client_tool：pending 且是客户端工具（`isClientTool`），等宿主回填 tool_result。只说"在等"，不保证已下发：
 *   工具批中途被非停止原因中止时，排在后面的客户端调用宿主还没收到，续跑时循环才会再发出；
 * - subagent：本次 run 里子代理暂停冒泡、且子代理（或更深一层）自己在等审批 / 客户端工具（`awaitsExternalAnswer`），
 *   按 `childSessionId` 再查子会话的状态。子代理因中止 / 预算 / Socket 暂停冒泡的不在这里，在 `run_paused.subagents`。
 */
export type AwaitingCall =
  | { kind: "approval"; toolCallId: string; name: string; requestedAt: number }
  | { kind: "client_tool"; toolCallId: string; name: string }
  | { kind: "subagent"; toolCallId: string; name: string; childSessionId: string; reason: PauseReason }

/**
 * run 的终结记号（暂停之外，会话运行状态）。写入方承诺收尾（tools_bound 带 `marksEnd`）的 run 恰好以一条终结事件收尾：
 * 暂停是 core.run_paused，其余三种结局是这条。模型不可见。
 * 暂停不写这条：server 补发判"最后一条 run 标记是带状态的 run_paused"才交出续跑凭据，暂停后再落一条标记会让关页回来的客户端拿不到 state。
 */
export type RunEndedPayload =
  | { status: "done" }
  | { status: "handoff"; toSessionId: string }
  | { status: "error"; category: string }

export interface RunResumedPayload {
  stateRef?: string
  by?: string
}

/**
 * 每次 run 起步时的工具表快照（P1，模型不可见）。宪法二：日志里要能看出"那次 run 模型手里有哪些工具"，
 * 而不是从 tool_call 反推；也是"工具表变化告知模型"的比对依据 —— 与上一条 tools_bound 比对有增删，
 * 循环就再追加一条模型可见的 system_note(kind=host)。MCP 服务器加减工具、宿主按请求换配置，都从这里被看见。
 */
export interface ToolsBoundPayload {
  /** 本次 run 模型可用的全部工具名（宿主工具 + 各 Socket 的静态贡献），已排序 */
  toolNames: string[]
  /** 与 SerializedRunState.configHash 同一算法（模型、工具名集合、系统提示） */
  configHash: string
  /**
   * 写入方承诺本 run 以终结事件（run_paused / run_ended）收尾（会话运行状态）。只有 runLoop 写 true；
   * TanStack 适配器有不经终结钩子的出口，不写。没有这个字段 = 判不出是否中断。可选字段，不升版本
   */
  marksEnd?: true
}

export interface ErrorPayload {
  /** 粗分类：provider / tool / budget / internal 等，字符串开放给宿主扩展 */
  category: string
  message: string
  retryable: boolean
  detail?: Record<string, unknown>
}

// ---- type 字面量与联合 ----

/** type 字面量 → 载荷。新增内置事件只需在此加一行并在注册表登记。 */
export interface CoreEventPayloads {
  "core.user_message": UserMessagePayload
  "core.model_text": ModelTextPayload
  "core.model_thinking": ModelThinkingPayload
  "core.tool_call": ToolCallPayload
  "core.tool_result": ToolResultPayload
  "core.tool_started": ToolStartedPayload
  "core.system_note": SystemNotePayload
  "core.approval_request": ApprovalRequestPayload
  "core.approval_decision": ApprovalDecisionPayload
  "core.compaction": CompactionPayload
  "core.handoff": HandoffPayload
  "core.memory_op": MemoryOpPayload
  "core.budget_usage": BudgetUsagePayload
  "core.run_paused": RunPausedPayload
  "core.run_resumed": RunResumedPayload
  "core.tools_bound": ToolsBoundPayload
  "core.run_ended": RunEndedPayload
  "core.error": ErrorPayload
}

export type CoreEventType = keyof CoreEventPayloads

/** 按 type 取出对应事件类型，如 CoreEventOf<"core.tool_call"> */
export type CoreEventOf<T extends CoreEventType> = Event<T, CoreEventPayloads[T]>

/** 全部内置事件的可判别联合，switch (e.type) 即可收窄 payload */
export type CoreEvent = { [T in CoreEventType]: CoreEventOf<T> }[CoreEventType]

/** 宿主扩展事件：type 必须以 "ext." 开头，载荷由宿主在注册表登记 */
export type ExtEvent = Event<`ext.${string}`, unknown>

/** 日志里可能出现的任何事件 */
export type AnyEvent = CoreEvent | ExtEvent
