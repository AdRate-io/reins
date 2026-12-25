/**
 * 降级层接口（技术方案 §11；宪法二：角色只是翻译）。
 *
 * 降级层把投影后的事件翻译成某家 API 的请求，再把流式响应翻译回事件草稿。
 * 它是唯一允许出现"角色"概念的地方。每种事件在每家 API 上落到哪里、有没有损失，
 * 必须在 LossMatrix 里声明，并在每次 toRequest 的 landings 里逐条记录 —— 禁止静默丢弃（P7）。
 *
 * 本文件只有类型；具体实现（如 @reinsjs/lowering-pi）在可选包里，厂商 SDK 类型不得出现在这里。
 */
import type { Event } from "../events/base.js"
import type { TokenUsage } from "../events/core.js"
import type { EventDraft } from "../events/create.js"

/** 模型引用：宿主用它指定"哪家的哪个模型"，具体解析交给降级层实现 */
export interface ModelRef {
  provider: string
  id: string
}

/** 工具声明的模型可见部分。执行、审批、结果处置等维度在工具模型（§10）里，不进降级层 */
export interface ToolSpec {
  name: string
  description: string
  /** JSON Schema 对象；不绑任何校验库 */
  inputSchema: Record<string, unknown>
  /**
   * 向厂商声明但不载入模型上下文（L1）：Anthropic 的 `defer_loading: true`——工具留在 tools 块里（表整段不变、缓存前缀不动），
   * 模型只有在历史里出现指向它的 `tool_reference` 后才看得见。没有等价表达的线**不发**这件工具（模型看不见也调不了，
   * 与过滤掉同义）。只有 `LoweringCapabilities.deferredTools` 为真的降级层会收到带这个标记的规格（lazy-tools 据能力位决定）。
   */
  deferLoading?: boolean
}

/** 本模型在本 API 上支持什么。脑子模块据此选择等价表达 */
export interface LoweringCapabilities {
  /** 线协议标识，如 "anthropic-messages" / "openai-responses" */
  api: string
  /** 会话中途能否发带正文的 system 消息（S1 结论：按模型族） */
  midConversationSystem: boolean
  /** thinking / reasoning 能否带签名原样回放 */
  thinkingReplay: boolean
  parallelTools: boolean
  /** 服务端 task budget 倒计时（仅部分 Anthropic 模型） */
  taskBudget: boolean
  /**
   * 工具能否"声明但不载入"（L1）：真则 `ToolSpec.deferLoading` 与结果里的 `tool_reference` 段有原生落点
   * （Anthropic `defer_loading` + `tool_reference` 块，官方模型 Haiku 4.5 起）；假则引用段展开成文本、deferLoading 的工具不发
   */
  deferredTools: boolean
  images: boolean
  /**
   * 模型收不收视频 / 音频片段（2026-11-05）。没写 = 不收（fail-closed），降级层落文字占位并记 lossy。
   * 可选是为了宿主自写的 Lowering 不改也能编译；视频里的音轨不要求 `audio`
   */
  video?: boolean
  audio?: boolean
  contextWindow: number
  maxOutputTokens: number
}

/**
 * 一条事件在某家 API 上的落点。
 * - exact：语义完整落地
 * - lossy：落地了但有损（角色降级、签名缺失等），note 说明损失了什么
 * - dropped：没有下发，note 说明为什么以及信息由谁承载
 */
export type LossKind = "exact" | "lossy" | "dropped"

/** 矩阵中的一种可能落点；when 描述触发条件（如"模型族支持中途 system"） */
export interface LandingSpec {
  kind: LossKind
  /** 落点标识，如 "user" / "system" / "thinking-block" / "reasoning-item" */
  landing: string
  when?: string
  note?: string
}

/** 有损矩阵：api → 事件 type → 可能的落点列表。每个降级层实现导出自己的矩阵，测试据此逐项断言 */
export type LossMatrix = Readonly<Record<string, Readonly<Record<string, readonly LandingSpec[]>>>>

/** 一次 toRequest 中，某条具体事件实际落到了哪里 */
export interface LandingRecord {
  eventId: string
  type: string
  kind: LossKind
  landing: string
  note?: string
}

export interface LoweredRequest<TPayload = unknown> {
  model: ModelRef
  capabilities: LoweringCapabilities
  /** 每条输入事件一条记录，顺序与输入一致 */
  landings: LandingRecord[]
  /** 降级层专有的请求体，对核心不透明 */
  payload: TPayload
}

/** 只取有损与丢弃的记录，供循环写日志或告警 */
export function lossesOf(req: LoweredRequest): LandingRecord[] {
  return req.landings.filter((l) => l.kind !== "exact")
}

export interface ToRequestInput {
  /** 投影后的事件，顺序即模型看到的顺序 */
  events: readonly Event[]
  tools?: readonly ToolSpec[]
  model: ModelRef
  systemPrompt?: string
  /**
   * 会话日志第一条事件的 id。fork 复制事件时保留 id，所以主会话与它的 fork 分支相同，新会话不同——
   * 正好等于"谁和谁共用前缀"。需要会话标识才稳定命中缓存的上游用它；模型看不到。可选：独立调用 toRequest 时可以不给
   */
  rootEventId?: string
}

/** 流式增量，只给 UI 实时显示用；日志里只存 *_end 后的完整事件 */
export interface LoweringDelta {
  kind: "text" | "thinking" | "tool_args"
  /** 本次响应内的内容块序号 */
  index: number
  delta: string
}

export interface LoweringStreamContext {
  signal?: AbortSignal
  onDelta?: (delta: LoweringDelta) => void
}

/**
 * 厂商因请求里的媒体或体积拒收（认得出才给）：
 * - media_limit：图片的张数、尺寸或大小超限
 * - request_too_large：请求体字节数超限
 * - media_invalid：某张图本身读不了（截断、其实是网页、空的、不是 base64、类型标错）
 */
export type MediaRejection = "media_limit" | "request_too_large" | "media_invalid"

export interface LoweringOutcome {
  stopReason: "stop" | "length" | "toolUse" | "error" | "aborted"
  usage: TokenUsage
  /** 降级层按模型价目算出的美元成本；算不出则缺省 */
  costUsd?: number
  errorMessage?: string
  /**
   * 这次失败值不值得重试，只在 `stopReason === "error"` 时有意义。降级层**判定得出**才给：`true` = 瞬断（流提前结束、空闲超时、
   * 厂商回了过载 / 限流），`false` = 明确永久（请求不合法、鉴权失败）；判不出就不给，交 core 按状态码与文案兜底。
   * 给了就只按它定（core `isTransientFailure`），`errorMessage` 只给人看——core 不再从自家降级层的文案里猜意思
   */
  retryable?: boolean
  /**
   * 厂商因媒体或体积拒收了这次请求，只在 `stopReason === "error"` 时有意义，**认得出才给**。给了循环就移出一部分媒体再试一次
   * （core `mediaRejectionOf`）；抛错的降级层把同名字段放在错误对象上即可，效果相同
   */
  rejected?: MediaRejection
  /**
   * 被厂商点名的那几张在请求体里的 base64 原文，只在 `rejected === "media_invalid"` 且定位得到时给。循环拿它与视图里的媒体
   * 逐字比对，只移出那几张；不给就按"新来的 → 较旧的 → 全部"移。空图的原文是 `""`，别按真假判。抛错的降级层同样把它放在错误对象上
   */
  rejectedMedia?: string[]
  /** 厂商实际用的模型（可能因回退与请求的不同） */
  responseModel?: string
}

/**
 * 绑定了降级层的模型：`anthropic("claude-opus-5", { apiKey })` 这类工厂的返回值，
 * 给 `createAgent({ model })` 一个参数就够。循环本身仍分开接收 model 与 lowering。
 */
export interface BoundModel {
  model: ModelRef
  lowering: Lowering
}

export interface Lowering<TPayload = unknown> {
  capabilities(model: ModelRef): LoweringCapabilities
  toRequest(input: ToRequestInput): LoweredRequest<TPayload>
  /**
   * 发请求并把流式响应翻译成事件草稿；草稿只在内容块完整后产出。
   * 返回值是这次响应的收尾信息（停止原因、用量），由循环记成 budget_usage / error 事件。
   */
  stream(
    req: LoweredRequest<TPayload>,
    ctx?: LoweringStreamContext,
  ): AsyncGenerator<EventDraft, LoweringOutcome>
}
