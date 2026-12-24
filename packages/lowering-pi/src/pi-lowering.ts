/**
 * PiAiLowering：@reinsjs/core 的 Lowering 接口在 pi-ai 上的实现。
 *
 * 只导入 api/<api>（流函数）与 providers/<name>.models（静态模型表）子路径（S4）。
 * pi-ai 的类型不出本包：对外暴露的 payload 用我们自己的结构描述。
 */
import type { Api, Context, Model, StreamFunction, StreamOptions } from "@earendil-works/pi-ai"
import { stream as anthropicStream } from "@earendil-works/pi-ai/api/anthropic-messages"
import { stream as openaiResponsesStream } from "@earendil-works/pi-ai/api/openai-responses"
import {
  type CoreEventDraft,
  type LoweredRequest,
  type Lowering,
  type LoweringCapabilities,
  LoweringError,
  type LoweringOutcome,
  type LoweringStreamContext,
  type ModelRef,
  requiresThinkingInHistory,
  type ToRequestInput,
} from "@reinsjs/core"
import { type CapabilityOverrides, capabilitiesOf } from "./capabilities.js"
import { consumeStream } from "./from-stream.js"
import { fillMissingThinking } from "./missing-thinking.js"
import { definitionToModel, type ModelDefinition, type PiModel, resolveModel } from "./models.js"
import {
  type MidSystemCacheBreakpoint,
  newSystemNoteMark,
  type RewriteAnthropicOptions,
  rewriteAnthropicPayload,
  rewriteOpenAIResponsesPayload,
} from "./system-note.js"
import { eventsToContext } from "./to-request.js"

export interface PiAiLoweringOptions {
  /** 按 provider 取 key；返回 undefined 视为未配置。本包不读环境变量，由宿主决定来源 */
  apiKey: (provider: string) => string | undefined
  /** 自定义 fetch（测试注入、代理、Workers 绑定）；缺省 globalThis.fetch */
  fetch?: typeof globalThis.fetch
  /** 附加请求头；值为 null 表示删掉 pi-ai 的默认头 */
  headers?: Record<string, string | null>
  /** 内置表之外的模型 */
  models?: readonly ModelDefinition[]
  /**
   * 透传给 pi-ai 流函数的额外选项（maxTokens、temperature、Anthropic 的 effort / thinkingEnabled、
   * OpenAI 的 reasoningEffort / reasoningSummary 等），键名以 pi-ai 0.85.1 文档为准。按模型返回，便于分族配置。
   * 注意：OpenAI Responses 不给 reasoningEffort 就不开 reasoning，也就没有 thinking 可回放，capabilities 会如实报 false。
   */
  requestOptions?: (model: ModelRef) => Record<string, unknown>
  /**
   * Anthropic：system_note 殿后时 pi-ai 打在它上面的缓存断点怎么处置（见 system-note.ts）。
   * 缺省 "automatic"（去掉块级断点、请求顶层补自动缓存）；"previous-user" / "drop" 供对照或特殊上游。
   */
  midSystemCacheBreakpoint?: MidSystemCacheBreakpoint
  /**
   * 信任框：按片段信任经 core 呈现函数加框（untrusted / relayed 带事件后缀的框、用户位置 system 片段的 `<system_note>`），
   * 事件本身不动。缺省 true；传 false 不加任何信任框，是宿主自担提示注入风险（说明外层的 `<system_note kind>`
   * 类别标签照加，system 角色与 user 位置都套）
   */
  trustMarkers?: boolean
  /** 用户消息最前面加送达时刻 `[YYYY-MM-DD HH:MM UTC] `（取事件 `at`，不进信任框，与 `trustMarkers` 无关）。缺省 true；关掉后模型分不出隔了 5 分钟还是 3 天 */
  messageTimes?: boolean
  /**
   * 覆盖 reins 认的上下文窗口（按模型返回；undefined = 用内置表 / ModelDefinition 的值）。
   * 只改 capabilities().contextWindow——整理请求、阈值兜底、感知都按它算；不改发给 pi-ai 的请求。
   * 想把单次请求的上下文压在某个大小，就在这里设小
   */
  contextWindow?: (model: ModelRef) => number | undefined
}

/** 对外暴露的请求体：pi-ai Context 的结构描述，不引用 pi-ai 类型 */
export interface PiLoweredPayload {
  api: string
  /**
   * 本请求的中途 system 标记（`newSystemNoteMark()`，每个请求一枚随机值）：context 里带它开头的 user 消息
   * 在发出前改写成 system / developer。缺省视为静态 `SYSTEM_NOTE_MARK`（手拼的 payload）
   */
  systemNoteMark?: string
  /** 前文指纹（只有会核对前文的 Claude 有）：不发给厂商，stream 时记进这轮思考，供以后判断还能不能回放 */
  historyDigest?: string
  context: {
    systemPrompt?: string
    messages: readonly unknown[]
    tools?: readonly unknown[]
  }
}

export class PiAiLowering implements Lowering<PiLoweredPayload> {
  private readonly extraModels: PiModel[]
  /** 宿主自定义模型声明的能力覆盖，键 provider/id；pi-ai 的 Model 上放不下这些字段 */
  private readonly overrides = new Map<string, CapabilityOverrides>()
  /** 宿主声明的"会不会核对前文"，键同上；没声明的按型号 id 判 */
  private readonly bindsThinking = new Map<string, boolean>()

  constructor(private readonly opts: PiAiLoweringOptions) {
    this.extraModels = (opts.models ?? []).map(definitionToModel)
    for (const def of opts.models ?? []) {
      if (def.bindsThinkingToHistory !== undefined)
        this.bindsThinking.set(`${def.provider}/${def.id}`, def.bindsThinkingToHistory)
      if (def.midConversationSystem !== undefined) {
        this.overrides.set(`${def.provider}/${def.id}`, { midConversationSystem: def.midConversationSystem })
      }
    }
  }

  capabilities(ref: ModelRef): LoweringCapabilities {
    return this.capabilitiesFor(ref, resolveModel(ref, this.extraModels))
  }

  private capabilitiesFor(ref: ModelRef, model: PiModel): LoweringCapabilities {
    const capabilities = capabilitiesOf(
      model,
      this.requestOptionsFor(ref),
      this.overrides.get(`${ref.provider}/${ref.id}`),
    )
    // 宿主覆盖的窗口优先于内置表 / ModelDefinition。这里不校验：非法值在 run 起步由 core 拒绝（写日志之前）
    const contextWindow = this.opts.contextWindow?.(ref)
    return contextWindow === undefined ? capabilities : { ...capabilities, contextWindow }
  }

  private requestOptionsFor(ref: ModelRef): Record<string, unknown> {
    return this.opts.requestOptions?.(ref) ?? {}
  }

  toRequest(input: ToRequestInput): LoweredRequest<PiLoweredPayload> {
    const model = resolveModel(input.model, this.extraModels)
    const capabilities = this.capabilitiesFor(input.model, model)
    // 每个请求一枚用户无从预知的标记：用户原话以静态前缀开头也不会被当成说明抬成 system（#3）
    const systemNoteMark = newSystemNoteMark()
    const binds = this.bindsThinking.get(`${input.model.provider}/${input.model.id}`)
    const { context, landings, historyDigest } = eventsToContext({
      events: input.events,
      model,
      capabilities,
      systemNoteMark,
      ...(binds !== undefined ? { bindsThinkingToHistory: binds } : {}),
      ...(input.tools ? { tools: input.tools } : {}),
      ...(input.systemPrompt !== undefined ? { systemPrompt: input.systemPrompt } : {}),
      ...(this.opts.trustMarkers !== undefined ? { trustMarkers: this.opts.trustMarkers } : {}),
      ...(this.opts.messageTimes !== undefined ? { messageTimes: this.opts.messageTimes } : {}),
    })
    return {
      model: input.model,
      capabilities,
      landings,
      payload: {
        api: model.api,
        systemNoteMark,
        ...(historyDigest !== undefined ? { historyDigest } : {}),
        context,
      },
    }
  }

  async *stream(
    req: LoweredRequest<PiLoweredPayload>,
    ctx: LoweringStreamContext = {},
  ): AsyncGenerator<CoreEventDraft, LoweringOutcome> {
    const model = resolveModel(req.model, this.extraModels)
    const apiKey = this.opts.apiKey(model.provider)
    if (!apiKey) {
      throw new LoweringError("missing_api_key", `no API key configured for ${model.provider}`, {
        provider: model.provider,
      })
    }
    // toRequest 里放进 payload 的就是 pi-ai Context 本体，这里取回
    const context = req.payload.context as Context
    const options: StreamOptions & Record<string, unknown> = {
      ...this.requestOptionsFor(req.model),
      apiKey,
      ...(this.opts.fetch ? { fetch: this.opts.fetch } : {}),
      ...(this.opts.headers ? { headers: this.opts.headers } : {}),
      ...(ctx.signal ? { signal: ctx.signal } : {}),
      onPayload: (payload: unknown, m: Model<Api>) =>
        rewritePayload(model.api, payload, m, {
          ...(req.payload.systemNoteMark !== undefined ? { mark: req.payload.systemNoteMark } : {}),
          ...(this.opts.midSystemCacheBreakpoint
            ? { cacheBreakpoint: this.opts.midSystemCacheBreakpoint }
            : {}),
        }),
    }
    const fn = streamFunctionFor(model.api)
    return yield* consumeStream(fn(model, context, options), ctx, req.payload.historyDigest)
  }
}

function streamFunctionFor(api: string): StreamFunction<Api, StreamOptions> {
  switch (api) {
    case "anthropic-messages":
      return anthropicStream as unknown as StreamFunction<Api, StreamOptions>
    case "openai-responses":
      return openaiResponsesStream as unknown as StreamFunction<Api, StreamOptions>
    default:
      throw new LoweringError("unsupported_api", `unsupported wire protocol ${api}`, { api })
  }
}

/**
 * 发出前的改写：带标记的 system_note 换成各 API 的 system 消息；Anthropic 线另按端口补空思考块（只在给了 `baseUrl` 时判）。
 * 返回 undefined 表示请求体不变
 */
export function rewritePayload(
  api: string,
  payload: unknown,
  model: { reasoning: boolean; baseUrl?: string },
  opts: RewriteAnthropicOptions = {},
): unknown {
  if (api === "anthropic-messages") {
    const rewritten = rewriteAnthropicPayload(payload, opts)
    if (model.baseUrl === undefined || !requiresThinkingInHistory(model.baseUrl)) return rewritten
    return fillMissingThinking(rewritten ?? payload)
  }
  if (api === "openai-responses") return rewriteOpenAIResponsesPayload(payload, model, opts)
  return undefined
}
