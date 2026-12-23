/**
 * 一行拿到"模型 + 降级层"：`anthropic("claude-opus-5", { apiKey })`、`openai("gpt-5.5", { apiKey })`。
 * 返回 BoundModel，直接给 `createAgent({ model })`；要更多控制（多模型共享一个降级层、自定义 fetch）就自己 new PiAiLowering。
 *
 * 本包不读环境变量（T7 决策），apiKey 必填、由宿主决定来源。
 * 带 baseUrl 即走代理 / 网关：此时按 ModelDefinition 登记，能力字段给了缺省值，可用 maxOutputTokens 等覆盖。
 * contextWindow 带不带 baseUrl 都能设：它是 reins 控制上下文大小的唯一旋钮（整理请求、阈值兜底、感知都按它算）。
 */
import type { BoundModel } from "@reinsjs/core"
import type { ModelDefinition } from "./models.js"
import { PiAiLowering, type PiAiLoweringOptions } from "./pi-lowering.js"

export interface BoundModelOptions {
  apiKey: string
  /** 代理或网关地址。Anthropic 在其后接 /v1/messages，OpenAI 接 /responses（网关请给到 …/v1） */
  baseUrl?: string
  /** 透传给 pi-ai 的请求选项（thinkingEnabled、reasoningEffort、maxTokens…） */
  requestOptions?: Record<string, unknown>
  /**
   * reins 认的上下文窗口，任何模式都可用：整理请求、阈值兜底、感知都按它算，想压低单次请求的上下文就设小。
   * 带 baseUrl 时缺省 200k；不带时缺省取 pi-ai 内置表（只覆盖 reins 的口径，不改发给 pi-ai 的请求）。须是正的有限数，否则构造期抛 RangeError
   */
  contextWindow?: number
  /** 仅 baseUrl 模式：模型能力。缺省 16k 输出、支持推理与图片；没给 baseUrl 却传了这几项（含 midConversationSystem）构造期抛 RangeError */
  maxOutputTokens?: number
  reasoning?: boolean
  images?: boolean
  /** 仅 baseUrl 模式：上游是否接受中途 `role:"system"`（system_note 的 exact 落点）。第三方 Anthropic 兼容端口（如 DeepSeek）实测接受时置 true；缺省按不支持、以标签走 user */
  midConversationSystem?: boolean
  /** 仅 baseUrl 模式：这个模型会不会拿前文核对思考块。缺省按型号 id 判，见 `ModelDefinition.bindsThinkingToHistory` */
  bindsThinkingToHistory?: boolean
  /** 仅 baseUrl 模式：思考用不用 adaptive 写法。缺省按型号 id 判，见 `ModelDefinition.adaptiveThinking` */
  adaptiveThinking?: boolean
  fetch?: typeof globalThis.fetch
  headers?: Record<string, string | null>
  /** 信任框（untrusted / relayed / 用户位置的 system_note），见 `PiAiLoweringOptions.trustMarkers`。缺省开；关掉是宿主自担风险 */
  trustMarkers?: boolean
  /** 用户消息最前面加送达时刻 `[YYYY-MM-DD HH:MM UTC] `（取事件 `at`，不进信任框，与 `trustMarkers` 无关）。缺省 true；关掉后模型分不出隔了 5 分钟还是 3 天 */
  messageTimes?: boolean
}

/** 只在 baseUrl 模式下登记进 ModelDefinition 的能力字段（contextWindow 两种模式都可用，不在此列） */
const BASE_URL_ONLY = [
  "maxOutputTokens",
  "reasoning",
  "images",
  "midConversationSystem",
  "bindsThinkingToHistory",
  "adaptiveThinking",
] as const

function bound(
  provider: "anthropic" | "openai",
  api: string,
  id: string,
  opts: BoundModelOptions,
): BoundModel {
  // 没给 baseUrl 时这些字段无处登记、能力全按 pi-ai 内置表算：静默忽略会让宿主以为能力已改（全库审查 2026-11-25 #96），
  // 所以构造期就拒绝（fail-closed）
  if (!opts.baseUrl) {
    const ignored = BASE_URL_ONLY.filter((k) => opts[k] !== undefined)
    if (ignored.length > 0) {
      throw new RangeError(
        `${ignored.join(", ")} must be used with baseUrl, got no baseUrl (without baseUrl the capabilities come from pi-ai's built-in model table)`,
      )
    }
  }
  // 一行配置、早报错：带不带 baseUrl 都在构造期校验（PiAiLowering 的低层函数仍交给 core 起步校验）
  const contextWindow = opts.contextWindow
  if (contextWindow !== undefined && !(Number.isFinite(contextWindow) && contextWindow > 0)) {
    throw new RangeError(`contextWindow must be a positive finite number, got ${String(contextWindow)}`)
  }
  const models: ModelDefinition[] = opts.baseUrl
    ? [
        {
          provider,
          id,
          api,
          baseUrl: opts.baseUrl,
          reasoning: opts.reasoning ?? true,
          contextWindow: opts.contextWindow ?? 200_000,
          maxOutputTokens: opts.maxOutputTokens ?? 16_000,
          images: opts.images ?? true,
          ...(opts.midConversationSystem !== undefined
            ? { midConversationSystem: opts.midConversationSystem }
            : {}),
          ...(opts.bindsThinkingToHistory !== undefined
            ? { bindsThinkingToHistory: opts.bindsThinkingToHistory }
            : {}),
          ...(opts.adaptiveThinking !== undefined ? { adaptiveThinking: opts.adaptiveThinking } : {}),
        },
      ]
    : []
  const loweringOpts: PiAiLoweringOptions = {
    apiKey: (p) => (p === provider ? opts.apiKey : undefined),
    models,
    ...(opts.requestOptions ? { requestOptions: () => opts.requestOptions ?? {} } : {}),
    ...(opts.fetch ? { fetch: opts.fetch } : {}),
    ...(opts.headers ? { headers: opts.headers } : {}),
    ...(opts.trustMarkers !== undefined ? { trustMarkers: opts.trustMarkers } : {}),
    ...(opts.messageTimes !== undefined ? { messageTimes: opts.messageTimes } : {}),
    // 不带 baseUrl：窗口无处登记进 ModelDefinition，经低层覆盖函数只改本模型的口径
    ...(!opts.baseUrl && contextWindow !== undefined
      ? {
          contextWindow: (ref: { provider: string; id: string }) =>
            ref.provider === provider && ref.id === id ? contextWindow : undefined,
        }
      : {}),
  }
  return { model: { provider, id }, lowering: new PiAiLowering(loweringOpts) }
}

/** Anthropic Messages。缺省开 thinking（模型不支持时 pi-ai 会忽略） */
export function anthropic(id: string, opts: BoundModelOptions): BoundModel {
  return bound("anthropic", "anthropic-messages", id, {
    requestOptions: { thinkingEnabled: true },
    ...opts,
  })
}

/** OpenAI Responses。缺省 reasoningEffort=medium，这样才有可回放的 reasoning（见 T7 决策） */
export function openai(id: string, opts: BoundModelOptions): BoundModel {
  return bound("openai", "openai-responses", id, {
    requestOptions: { reasoningEffort: "medium" },
    ...opts,
  })
}
