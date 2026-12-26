/**
 * 内置事件类型 core.*（技术方案 §4 表）。
 *
 * 每种事件的载荷单独成 interface，命名 `<Type>Payload`，便于 schema 升级时按 type 逐个演进。
 * 版本约定（旧稿 §8，第一版即执行）：
 * - 只追加可选字段 → 不升版本
 * - 改字段语义、删字段、改必填 → 升版本，并在注册表登记 upcast 函数
 * 当前 core.user_message / core.tool_result 是 v3（v2 图片引用形态，v3 片段信任），其余 v1，见 ./registry.ts 的 CORE_SCHEMAS。
 */
import type { StopBy } from "../loop/stop.js"
import type { PauseReason, SerializedRunState } from "../loop/types.js"
import type { MediaRejection } from "../lowering/types.js"
import type { ContentPart, Event } from "./base.js"

// ---- 对话内容 ----

/** 用户说话。中途插话不需要特殊机制，再 append 一条即可。 */
export interface UserMessagePayload {
  content: ContentPart[]
  /**
   * 写入方附带的读侧记录，**不进模型上下文**（降级层、transcriptOf、handoff 只取 content）。目前只有 brain 委派分支的
   * `delegateKind`（按类委派时派的是哪一类）与 `delegateModel`（委派时单次指定的模型别名，没指定不写）；升级前的老日志里还可能见到已移除的 asTool 写的 `parentToolCallId`。可选字段，不升版本。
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
  /**
   * 这次调用**撤掉**的说明 id，含义与 `SystemNotePayload.supersedes` 相同：撤掉一条笔记没有新笔记可写，记录就放在回执上，
   * 与回执是同一条事件，不会只落一半。只有 Socket 的 `afterTool` 与宿主进程内写得了：工具返回值只剩内容，HTTP 回填由 server 重建。
   * 读侧只经 `supersededIds`。可选字段，不升版本。
   */
  supersedes?: string[]
}

/**
 * 这次工具调用**已经开始动手**（2026-11-05，停止语义与中断不重放），模型不可见。循环只在不可重放的工具
 * （`isReplayable(tool)` 为假，缺省即没声明 `risk: "low"` 的写工具）`execute` 之前写；升级前的老日志里还有已移除的
 * asTool 子代理暂停后补写的（那时 `at` 是暂停时刻，不是开始时间）。
 * 有它、没有 tool_result 的调用，续跑时不可重放的落"结果未知"、不再执行；停止时按它分辨"没执行"与"做了一半"。
 */
export interface ToolStartedPayload {
  toolCallId: string
}

// ---- 脑子注入 ----

/**
 * 脑子/宿主注入给模型看的说明。"模型可见 ⟺ 已记录"，所以感知、钉住提示、整理请求都是事件。
 * 降级时按模型族落到中途 system 或 user 角色（S1 结论），两种落点都在有损矩阵声明。
 */
export interface SystemNotePayload {
  /**
   * 说明的类别，按用途分、不按话题分：
   * - `perception`：感知读数；
   * - `pin`：钉住的笔记；
   * - `request`：框架请模型做一件具体的事（如 compact 到线的整理请求）；
   * - `host`：宿主的话（及其余通用说明，如工具表变化、交接摘要）；
   * - `budget`：只出现在旧日志——整理请求 2026-12 前的类别名，读侧照收、照原样呈现，宿主输入入口拒收。
   * 降级层把它写进 `<system_note kind="…">` 标签，两种角色都对模型可见
   */
  kind: "perception" | "pin" | "request" | "host" | "budget"
  text: string
  /**
   * 注入者附带的结构化数据（如感知的各档位读数），**不进模型上下文**：降级层只翻译 text。
   * 给回放界面与 eval 用，免得从文本里反解。可选字段，不升版本。
   */
  meta?: Record<string, unknown>
  /**
   * 本条说明**取代**的旧说明 id（B3）。被取代的 pin 在折叠 / 裁剪时不再自动幸存，也不再因出现在
   * 旧 compaction 的 pinsKept 里而幸存。只撤不换时没有新说明可写，记在回执的 `ToolResultPayload.supersedes`。
   * 折叠之前它照常可见（未折叠的历史原样展示）。可选字段，不升版本。
   */
  supersedes?: string[]
  /**
   * 模型自己钉的笔记（`kind: "pin"`、actor 为 model）的编号，会话内从 1 往上数、不复用。**模型看得到**（写在
   * `<system_note kind="pin" id="1">` 上），换与撤都报它。宿主钉的不写。读侧只经 `pinIdOf`（老事件没有这个字段）。
   * 可选字段，不升版本。
   */
  pinId?: number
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
 * 记的是"模型读到了什么、改成了什么"：操作成功时记；改动因内容已过期被拒绝时，拒绝里附给模型看的内容也记成 `view`。
 * 其余失败不记（已由 tool_call 入参 + tool_result(isError) 留痕）。
 */
export interface MemoryOpPayload {
  op: "view" | "create" | "str_replace" | "insert" | "delete" | "rename"
  /** 模型可见形态的路径（/memories/...），rename 时是源路径 */
  path: string
  /** rename 的目标路径（B6 新增可选字段，不升版本） */
  toPath?: string
  /** 涉及的 UTF-8 字节数：view 是读到的、写类是写后的大小、delete / rename 是涉及的文件总量；目录列表不记 */
  bytes?: number
  /**
   * 这次操作后（view 是读到的）文件内容的摘要，据此判断模型看到的是不是现在这一版（2026-12-25）。
   * 目录 `view` 不带；删除文件夹被拒时是"列给模型看的那批文件"的摘要。可选字段，不升版本
   */
  digest?: string
  /** 编辑类：改之前那一版的摘要。模型看过那一版，改完的才算看过。可选字段，不升版本 */
  baseDigest?: string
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
 * 用量是事件，宿主可按会话或用户聚合出配额（库不做配额）。
 * `contextEstimate`（B8）：这次请求**真正送出视图**的估算 token（beforeModel 补丁与注入之后；全库审查 2026-11-25 #20 起，
 * 此前取投影那一刻的 TurnContext.budget.used，注入的大快照会被算成开销、下一轮再估一遍），与真实用量放在同一条事件里，
 * 下一轮拿"真实上下文 − 估算"校准（`contextOverheadOf`）。
 * `thinkingEstimate` 与 `model`（2026-12-25）：同一份视图里思考的估算、这次请求用的模型。实际比估算少时据此判断能不能往下修正；
 * 老事件没有它们，只往上修正。
 * `remaining` 预留给宿主 / 适配器自己追加的聚合用量；循环不填（上限属于 brain budget 模块，循环不知道）。
 */
export interface BudgetUsagePayload {
  tokens: TokenUsage
  toolCalls: number
  wallMs: number
  contextEstimate?: number
  /** 送出视图里 core.model_thinking 的估算合计，与 contextEstimate 同一时刻、同一估算函数算。可选字段，不升版本 */
  thinkingEstimate?: number
  /** 这次请求用的模型。可选字段，不升版本 */
  model?: { provider: string; id: string }
  remaining?: { tokens?: number; toolCalls?: number; wallMs?: number }
}

export interface RunPausedPayload {
  reason: "approval" | "budget" | "host"
  /**
   * 这次暂停的原因码（2026-11-23，AdRate 建议 16）：Socket 暂停时给的，或内置来源的 `reins.*`（轮数兜底、budget、compact）。
   * 只是标注，库不按它做任何分支；格式见 `PAUSE_CODE_RE`。宿主中止、用户停止、审批 / 客户端工具的暂停不带。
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
}

/**
 * 暂停那一刻在等外部答复的一个调用：
 * - approval：有 approval_request、还没有 approval_decision；`requestedAt` 是那条请求的 `at`（每个调用只写一次，跨 run 不变）；
 * - client_tool：pending 且是客户端工具（`isClientTool`），等宿主回填 tool_result。只说"在等"，不保证已下发：
 *   工具批中途被非停止原因中止时，排在后面的客户端调用宿主还没收到，续跑时循环才会再发出；
 * - subagent：**只出现在升级前写下的事件里**（2026-12-15 移除同步子代理 asTool 之前：子代理在等审批 / 客户端工具时写）。
 *   读侧照实接受、照实带出（按 `childSessionId` 可查老子会话）；循环不再写，起步沿用上一份暂停时也滤掉它。
 *   老事件里还可能有 `run_paused.subagents` 字段，读侧忽略。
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

/**
 * 厂商拒收后，框架把这些媒体移出模型视图（2026-12-23）。模型不可见；效果由 `omitMedia` 体现：交给降级层前原位换成占位，
 * 原件仍在日志里。累积生效：按时间线里全部 media_omitted 的并集算。
 * 按片段记、不按"某 seq 之前全部"记：一条消息可能带很多张图，后来 recall 取回的图也不该受旧记录影响
 */
export interface MediaOmittedPayload {
  reason: MediaRejection
  /**
   * named：厂商点名的那几个；recent：最后一条模型输出之后新来的（都只用于 media_invalid）；
   * oldest：较旧的、留最近几个；all：全部移出
   */
  stage: "named" | "recent" | "oldest" | "all"
  /** 本次新移出的片段：事件 seq + 它在 payload.content 里的下标 */
  parts: { seq: number; indexes: number[] }[]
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
  "core.media_omitted": MediaOmittedPayload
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
