/**
 * 一行拿到"模型 + 降级层"：`deepseek("deepseek-flash", { apiKey })`、`deepseekAnthropic("deepseek-flash", { apiKey })`
 * （DeepSeek 官方 Anthropic 端口）、`openaiChat("gpt-4o-mini", { apiKey })`、`openai("gpt-5-mini", { apiKey })`（Responses）、
 * `anthropic("claude-opus-5", { apiKey })`；任何 OpenAI 兼容端点用
 * `chatCompletions("qwen-max", { provider: "qwen", baseUrl, apiKey })`，任何 Anthropic 协议端点（中转站、CF 网关）用
 * `anthropicMessages(id, { provider, baseUrl, apiKey })`，任何 Responses 协议端点用 `openaiResponses(id, { provider, baseUrl, apiKey })`。
 * 返回 BoundModel，直接给 `createAgent({ model })`；要多模型共享一个降级层就自己 new FetchLowering。
 *
 * 表内模型取内置定义再按选项覆盖；表外模型用保守缺省（128k 窗口、16k 输出、无推理、不收图），宿主按需覆盖。
 * 本包不读环境变量，apiKey 必填、由宿主决定来源（auth:"none" 时可给空串占位）。
 */
import { type BoundModel, isDeepSeekOfficialBase } from "@reinsjs/core"
import { FetchLowering, type FetchLoweringOptions } from "./lowering.js"
import {
  type AnthropicDialect,
  type ChatDialect,
  DEEPSEEK_ANTHROPIC_BASE,
  type FetchApi,
  type FetchModel,
  findBuiltin,
  type ResponsesDialect,
} from "./models.js"
import type { ModelCost } from "./usage.js"

export interface ModelOptions {
  apiKey: string
  /** 协议根地址（Chat 在其后接 /chat/completions，Anthropic 接 /messages）；表内模型缺省用厂商官方地址 */
  baseUrl?: string
  contextWindow?: number
  maxOutputTokens?: number
  reasoning?: boolean
  images?: boolean
  /** 收不收视频 / 音频；缺省 false。⚠️ 走图片槽是中转站方言，只对确认收的中转站模型声明，见 models.ts FetchModel.video */
  video?: boolean
  audio?: boolean
  cost?: ModelCost
  /** 上游是否接受中途 role:"system"；Chat 缺省 true，Anthropic 按模型族推断 */
  midConversationSystem?: boolean
  /** Chat 方言开关，见 models.ts ChatDialect */
  chat?: ChatDialect
  /** Anthropic 线的 beta 头与缓存断点处置，见 models.ts AnthropicDialect */
  anthropic?: AnthropicDialect
  /** Responses 线的说明角色与加密推理项开关，见 models.ts ResponsesDialect */
  responses?: ResponsesDialect
  /** 凭证怎么带；网关自带凭证头时用 "none" 并把头放 headers */
  auth?: FetchModel["auth"]
  headers?: Record<string, string>
  /**
   * 用哪个请求头带会话标识。有的厂商靠它把同一会话的请求送到存着缓存的地方，不带就时中时不中。
   * 缺省：智谱国内官方地址用 "X-Session-Id"（2026-12-25 三条线实测），其余不带。false 关掉
   */
  sessionAffinityHeader?: string | false
  /** 铺进请求体的额外字段（max_tokens、temperature、thinking …） */
  requestOptions?: Record<string, unknown>
  fetch?: typeof globalThis.fetch
  timeoutMs?: number
  trustMarkers?: boolean
  /** 用户消息最前面加送达时刻 `[YYYY-MM-DD HH:MM UTC] `（取事件 `at`，不进信任框，与 `trustMarkers` 无关）。缺省 true；关掉后模型分不出隔了 5 分钟还是 3 天 */
  messageTimes?: boolean
}

/** @deprecated 改名为 ModelOptions（三条线共用同一组选项），保留别名 */
export type ChatModelOptions = ModelOptions

export interface ProviderModelOptions extends ModelOptions {
  /** 用作 ModelRef.provider 与 apiKey 回调的键；表外厂商必填 */
  provider: string
}
/** @deprecated 改名为 ProviderModelOptions */
export type ChatCompletionsOptions = ProviderModelOptions

const DEFAULTS = { contextWindow: 128_000, maxOutputTokens: 16_384, reasoning: false, images: false }

/** 去掉值为 undefined 的键：exactOptionalPropertyTypes 下"没给"与"给了 undefined"要分开 */
function defined<T extends object>(o: T): { [K in keyof T]?: Exclude<T[K], undefined> } {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as never
}

/** 内置定义打底，选项里给了的字段覆盖；表外模型从保守缺省起 */
export function definitionOf(
  provider: string,
  id: string,
  api: FetchApi,
  opts: Omit<
    ModelOptions,
    "apiKey" | "requestOptions" | "fetch" | "timeoutMs" | "trustMarkers" | "messageTimes"
  >,
): FetchModel {
  // 同 id 可能两条协议各有一份内置定义（OpenAI），按工厂指定的协议精确取
  const found = findBuiltin(provider, id, api)
  // DeepSeek 的 Anthropic 条目是对官方端口实测的（中途 system、收图、思考回放、384k 输出）：宿主指向别的地址（中转站）时
  // 不套用，从保守缺省起、由宿主声明。中转站可能改写中途 system（aireiter 换成 "Continue"）或拒大 max_tokens，
  // 套用实测值就成了静默降级；与原生延迟加载"只对实测过的官方端口缺省开"同一判据（独立审查 2026-11-30）
  const builtin =
    found !== undefined &&
    found.provider === "deepseek" &&
    found.api === "anthropic-messages" &&
    opts.baseUrl !== undefined &&
    !isDeepSeekOfficialBase(opts.baseUrl)
      ? undefined
      : found
  const base: FetchModel = builtin ?? { provider, id, api, baseUrl: opts.baseUrl ?? "", ...DEFAULTS }
  if (!builtin && !opts.baseUrl) {
    throw new RangeError(`model ${provider}/${id} is not in the built-in table, so baseUrl is required`)
  }
  const chat = base.chat || opts.chat ? { ...base.chat, ...defined(opts.chat ?? {}) } : undefined
  const anthropic =
    base.anthropic || opts.anthropic ? { ...base.anthropic, ...defined(opts.anthropic ?? {}) } : undefined
  const responses =
    base.responses || opts.responses ? { ...base.responses, ...defined(opts.responses ?? {}) } : undefined
  return {
    ...base,
    ...defined({
      baseUrl: opts.baseUrl,
      contextWindow: opts.contextWindow,
      maxOutputTokens: opts.maxOutputTokens,
      reasoning: opts.reasoning,
      images: opts.images,
      video: opts.video,
      audio: opts.audio,
      cost: opts.cost,
      midConversationSystem: opts.midConversationSystem,
      auth: opts.auth,
      headers: opts.headers,
      sessionAffinityHeader: opts.sessionAffinityHeader,
    }),
    ...(chat ? { chat } : {}),
    ...(anthropic ? { anthropic } : {}),
    ...(responses ? { responses } : {}),
  }
}

function bound(provider: string, id: string, model: FetchModel, opts: ModelOptions): BoundModel {
  const loweringOpts: FetchLoweringOptions = {
    apiKey: (p) => (p === provider ? opts.apiKey : undefined),
    models: [model],
    ...(opts.requestOptions ? { requestOptions: () => opts.requestOptions ?? {} } : {}),
    ...(opts.fetch ? { fetch: opts.fetch } : {}),
    ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
    ...(opts.trustMarkers !== undefined ? { trustMarkers: opts.trustMarkers } : {}),
    ...(opts.messageTimes !== undefined ? { messageTimes: opts.messageTimes } : {}),
  }
  return { model: { provider, id }, lowering: new FetchLowering(loweringOpts) }
}

/** 任何 OpenAI Chat Completions 兼容端点 */
export function chatCompletions(id: string, opts: ProviderModelOptions): BoundModel {
  return bound(opts.provider, id, definitionOf(opts.provider, id, "openai-chat", opts), opts)
}

/** DeepSeek 直连：缺省官方地址、开 reasoning_content 方言（带 tools 时缺它 400） */
export function deepseek(id: string, opts: ModelOptions): BoundModel {
  // 表外的新型号按"收图"起；表内型号以内置定义为准（deepseek-v4-pro 只收文字，不能被这个缺省盖掉，BUG-261105-1）
  const unknown = findBuiltin("deepseek", id, "openai-chat") === undefined
  return chatCompletions(id, {
    provider: "deepseek",
    baseUrl: "https://api.deepseek.com",
    reasoning: true,
    ...(unknown ? { images: true } : {}),
    ...opts,
    chat: { reasoningContent: true, ...opts.chat },
  })
}

/** OpenAI 官方 Chat Completions（推理系列请用 Responses 线的 openai()） */
export function openaiChat(id: string, opts: ModelOptions): BoundModel {
  return chatCompletions(id, { provider: "openai", baseUrl: "https://api.openai.com/v1", ...opts })
}

/**
 * 任何 OpenAI Responses 协议端点：Cloudflare AI Gateway 透传路径（`auth: "none"` + `cf-aig-authorization` 头）、
 * 兼容网关。表外模型从保守缺省起（reasoning 假、不收图），宿主按需声明；不认 developer 角色或 include 参数的上游用 `responses` 方言关掉。
 */
export function openaiResponses(id: string, opts: ProviderModelOptions): BoundModel {
  return bound(opts.provider, id, definitionOf(opts.provider, id, "openai-responses", opts), opts)
}

/**
 * OpenAI 官方 Responses：缺省官方地址、Bearer 鉴权；表内模型带价目与能力位。`reasoning` 参数不缺省设置——
 * gpt-5 缺省 medium、gpt-5.1 起缺省 none，开不开、开多深由宿主按型号在 requestOptions 里定（与 Anthropic 线的 thinking 同一原则）。
 */
export function openai(id: string, opts: ModelOptions): BoundModel {
  // 表外的新型号按"推理、收图"起（OpenAI 当前一代皆如此）；表内的 gpt-4.1 等非推理型号以内置定义为准，不被这两个缺省盖掉
  const unknown = findBuiltin("openai", id, "openai-responses") === undefined
  return openaiResponses(id, {
    provider: "openai",
    baseUrl: "https://api.openai.com/v1",
    ...(unknown ? { reasoning: true, images: true } : {}),
    ...opts,
  })
}

/**
 * DeepSeek 官方 Anthropic 兼容端口（H1，2026-11-30）：provider 固定 "deepseek"、地址固定官方端口——原生延迟加载的缺省判据
 * （capabilities.ts `nativeDeferredByDefault`）同时看这两样，手拼 `anthropicMessages` 容易漏一样。表内型号取内置的
 * `anthropic-messages` 条目（窗口、输出上限、价目同 Chat 那份；中途 system 与收图按探针实测，deepseek-v4-pro 不收图）；
 * 表外新型号与 `deepseek()` 同一取向，按"推理、收图"起，另加中途 system（这条端口上实测过的型号全都接受）。
 * 中转站等其它地址用 `anthropicMessages(id, { provider, baseUrl })`，传 `baseUrl` 给本工厂直接抛错。
 */
export function deepseekAnthropic(id: string, opts: Omit<ModelOptions, "baseUrl">): BoundModel {
  if ((opts as ModelOptions).baseUrl !== undefined) {
    throw new RangeError(
      "deepseekAnthropic() always targets the official DeepSeek endpoint; for any other baseUrl use anthropicMessages(id, { provider, baseUrl })",
    )
  }
  const unknown = findBuiltin("deepseek", id, "anthropic-messages") === undefined
  return anthropicMessages(id, {
    ...(unknown ? { reasoning: true, images: true, midConversationSystem: true } : {}),
    ...opts,
    provider: "deepseek",
    baseUrl: DEEPSEEK_ANTHROPIC_BASE,
  })
}

/**
 * 任何 Anthropic Messages 协议端点：DeepSeek 官方兼容端口请用 `deepseekAnthropic()`；中转站、
 * Cloudflare AI Gateway 透传路径（`auth: "none"` + `cf-aig-authorization` 头）。表外模型从保守缺省起（reasoning 假、不收图），宿主按需声明。
 */
export function anthropicMessages(id: string, opts: ProviderModelOptions): BoundModel {
  return bound(opts.provider, id, definitionOf(opts.provider, id, "anthropic-messages", opts), opts)
}

/** Anthropic 官方直连：缺省官方地址、x-api-key 鉴权；表内模型带价目与能力位 */
export function anthropic(id: string, opts: ModelOptions): BoundModel {
  return anthropicMessages(id, {
    provider: "anthropic",
    baseUrl: "https://api.anthropic.com/v1",
    reasoning: true,
    images: true,
    ...opts,
  })
}
