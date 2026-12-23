/**
 * ModelRef → pi-ai Model。
 *
 * 只从 providers/<name>.models 取静态模型表（S4：不用 providers/all，它会拉进 Bedrock 与 AWS SDK）。
 * 宿主要用表里没有的模型（代理、私有部署、新发布）时，用 ModelDefinition 以我们自己的词汇描述，
 * 这里补齐 pi-ai 需要的其余字段 —— pi-ai 的 Model 类型不出本包。
 */
import type { Api, Model } from "@earendil-works/pi-ai"
import { ANTHROPIC_MODELS } from "@earendil-works/pi-ai/providers/anthropic.models"
import { OPENAI_MODELS } from "@earendil-works/pi-ai/providers/openai.models"
import { LoweringError, type ModelRef } from "@reinsjs/core"

/** 本包内部使用的 pi-ai 模型类型 */
export type PiModel = Model<Api>

/**
 * 第一版支持的线协议。
 *
 * 加 openai-completions 之前先补"只有思考的一轮"的落点：pi-ai 0.85.1 在 `api/openai-completions.js`
 * 的 convertMessages 里整条跳过既无内容又无工具调用的 assistant（踩坑 51 的同类约束），
 * 此时思考要记 dropped，不能沿用 exact。本表外的协议在 resolveModel 处即拒，用例锁住。
 */
export const SUPPORTED_APIS: ReadonlySet<string> = new Set(["anthropic-messages", "openai-responses"])

/** 宿主自定义模型：用我们的词汇描述，字段与 LoweringCapabilities 对齐 */
export interface ModelDefinition {
  provider: string
  id: string
  /** "anthropic-messages" | "openai-responses" */
  api: string
  baseUrl: string
  /** 支持 thinking / reasoning */
  reasoning: boolean
  contextWindow: number
  maxOutputTokens: number
  /** 收不收图片；缺省 false（fail-closed）：图片落 `[image omitted: …]` 占位、落点记 lossy */
  images?: boolean
  name?: string
  /** 每百万 token 美元价；缺省全 0（成本算不出但能跑） */
  cost?: { input: number; output: number; cacheRead: number; cacheWrite: number }
  /** 额外请求头，如私有网关的鉴权 */
  headers?: Record<string, string>
  /**
   * 是否接受 messages 里的中途 `role:"system"` 消息（system_note 的 exact 落点）。内置 Anthropic 模型按 id 判定；
   * 第三方 Anthropic 协议上游（如 DeepSeek 的兼容端口，2026-09-08 实测接受）由宿主在此声明，缺省按不支持处理。
   */
  midConversationSystem?: boolean
  /**
   * 这个模型会不会拿前文核对思考块（对不上回 400）。缺省按型号 id 判（core `bindsThinkingToHistory`：Claude 5.5 起会查）；
   * 中转站把型号改了名、id 里认不出 Claude 版本时由宿主声明
   */
  bindsThinkingToHistory?: boolean
  /**
   * 思考用不用 adaptive 写法（`thinking.type: "adaptive"`），只对 anthropic-messages 有意义。新 Claude 对旧的 budget 写法回 400。
   * 缺省按型号 id 判（`requiresAdaptiveThinking`）；中转站把型号改了名、id 里认不出 Claude 版本时由宿主声明
   */
  adaptiveThinking?: boolean
}

/**
 * 仍收 budget 写法的旧 Claude：3.x 及更早、4.x（Opus 只到 4.6）。其余 claude 型号一律当作只收 adaptive，将来的新型号不用改这里。
 * Opus 4.6 / Sonnet 4.6 两种都收，留在 budget：改成 adaptive 会让宿主设的 `thinkingBudgetTokens` 静默失效。
 *
 * 与 core `bindsThinkingToHistory` 的名单**不同、别合并**：Opus 5、Sonnet 5、Opus 4.7 不核对前文，却拒绝 budget 写法
 */
const TAKES_BUDGET_THINKING =
  /claude-(?:\d|instant|(?:haiku|sonnet)-4(?!\d)|opus-4(?!\d|[-.](?:[7-9]|[1-9]\d)(?!\d)))/

/** 这个型号是不是只收 adaptive 思考。只看 id；非 Claude（如 DeepSeek 的 Anthropic 端口）不是 */
export function requiresAdaptiveThinking(modelId: string): boolean {
  const id = modelId.toLowerCase()
  return id.includes("claude-") && !TAKES_BUDGET_THINKING.test(id)
}

const BUILTIN: Readonly<Record<string, Readonly<Record<string, PiModel>>>> = {
  anthropic: ANTHROPIC_MODELS as unknown as Record<string, PiModel>,
  openai: OPENAI_MODELS as unknown as Record<string, PiModel>,
}

export function definitionToModel(def: ModelDefinition): PiModel {
  const model: PiModel = {
    id: def.id,
    name: def.name ?? def.id,
    api: def.api,
    provider: def.provider,
    baseUrl: def.baseUrl,
    reasoning: def.reasoning,
    input: def.images ? ["text", "image"] : ["text"],
    cost: def.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: def.contextWindow,
    maxTokens: def.maxOutputTokens,
  }
  if (def.headers) model.headers = def.headers
  if (def.api === "anthropic-messages" && (def.adaptiveThinking ?? requiresAdaptiveThinking(def.id)))
    model.compat = { forceAdaptiveThinking: true }
  return model
}

export function resolveModel(ref: ModelRef, extra: readonly PiModel[] = []): PiModel {
  const model =
    extra.find((m) => m.provider === ref.provider && m.id === ref.id) ?? BUILTIN[ref.provider]?.[ref.id]
  if (!model) {
    throw new LoweringError(
      "unsupported_model",
      `unknown model ${ref.provider}/${ref.id}; the built-in table covers only anthropic and openai models it knows; declare the rest through the models option of PiAiLowering, or pass baseUrl to anthropic() / openai()`,
      {
        provider: ref.provider,
        id: ref.id,
      },
    )
  }
  if (!SUPPORTED_APIS.has(model.api)) {
    throw new LoweringError(
      "unsupported_api",
      `model ${ref.provider}/${ref.id} speaks ${model.api}, but this implementation supports only anthropic-messages and openai-responses`,
      {
        api: model.api,
      },
    )
  }
  return model
}
