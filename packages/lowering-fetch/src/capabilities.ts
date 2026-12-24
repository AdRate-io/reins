/**
 * 按模型声明能力（技术方案 §11）。脑子模块只看这些布尔值，不看模型名。
 */
import type { LoweringCapabilities } from "@reinsjs/core"
import type { FetchModel } from "./models.js"

/**
 * Anthropic 带正文的中途 system 消息（S1 / F0 实测 + 官方支持清单 2026-11-03）：Fable 5.x / Mythos 5.x / Opus 5 / Opus 5.5 / Opus 5.6 /
 * Opus 4.8 / Sonnet 5.5 / Sonnet 5.6 / Haiku 5.5 支持；Sonnet 5、Opus 4.7、Haiku 4.5 及更早回厂商原文 400。按 id 前缀匹配，带日期后缀的
 * id 也能命中（`opus-5` 同时覆盖 `opus-5-5` / `opus-5-6`）；第三方 Anthropic 协议上游由内置条目（DeepSeek 官方端口，models.ts
 * `deepseekAnthropicOf`）或宿主经 `midConversationSystem` 声明。与 lowering-pi 同名正则逐字一致，由
 * `scripts/structure/anthropic-capability-regex.test.ts` 锁住（OPT-261125-3）。
 */
const ANTHROPIC_MID_SYSTEM = /^claude-(fable-5|mythos-5|opus-5|opus-4-8|sonnet-5-[56]|haiku-5-5)(-|$)/

/**
 * 服务端 task budget（beta，官方支持清单 2026-11-03）：上面那一组再加 Opus 4.7；不含 Sonnet 5。
 * 只是能力位，漏判只少用一项功能、不报错。
 */
// biome-ignore format: 须单行，结构守门按行抽正则
const ANTHROPIC_TASK_BUDGET = /^claude-(fable-5|mythos-5|opus-5|opus-4-8|opus-4-7|sonnet-5-[56]|haiku-5-5)(-|$)/

/**
 * 原生延迟加载（defer_loading + tool_reference，L1）缺省开的上游：只认实测过的。
 * - Anthropic 官方：Haiku 4.5 起都支持（L1 spike 实测 Haiku 4.5 / Opus 5）；
 * - DeepSeek 官方 Anthropic 兼容端口：2026-09-15 实测忽略 defer_loading，2026-11-30 复测已支持
 *   （被延迟的工具不可见、引用就地展开、取回后缓存命中，见 spikes/l1-deferred-tools 与 d1-lazy-tools-cache 补测二）。
 *   按地址认官方端口，不按 provider 名——同名 provider 指向中转站时没测过，转不转这两个字段不知道。
 * 其余第三方 Anthropic 协议上游缺省关，由宿主实测后经 `anthropic.deferredTools` 声明。
 */
const DEEPSEEK_OFFICIAL_BASE = /^https:\/\/api\.deepseek\.com(\/|$)/

/**
 * 地址是不是 DeepSeek 官方端口。两处共用（唯一真源）：原生延迟加载的缺省、内置表里 DeepSeek 的 Anthropic 条目套不套用
 * （`definitionOf`）——两者都是"只对实测过的官方端口成立"
 */
export function isDeepSeekOfficialBase(baseUrl: string): boolean {
  return DEEPSEEK_OFFICIAL_BASE.test(baseUrl)
}

function isDeepSeekOfficial(model: FetchModel): boolean {
  return model.provider === "deepseek" && isDeepSeekOfficialBase(model.baseUrl)
}

function nativeDeferredByDefault(model: FetchModel): boolean {
  return model.provider === "anthropic" || isDeepSeekOfficial(model)
}

/**
 * DeepSeek 官方 Anthropic 端口：当前工具往返里，带 tool_use 的 assistant 没有思考块就 400，除非那个 id 是端口自己发的
 * （BUG-261224-1，spikes/deepseek-anthropic-port/missing-thinking.mjs）。空思考块可过，encoder 据此补一个
 */
export function requiresThinkingWithToolUse(model: FetchModel): boolean {
  return isDeepSeekOfficial(model)
}

export function capabilitiesOf(model: FetchModel): LoweringCapabilities {
  const base = {
    api: model.api,
    parallelTools: true,
    images: model.images ?? false,
    // 视频 / 音频只由宿主对中转站模型声明（方言，见 media.ts），缺省不收
    video: model.video ?? false,
    audio: model.audio ?? false,
    contextWindow: model.contextWindow,
    maxOutputTokens: model.maxOutputTokens,
    taskBudget: false,
    // 只有 Anthropic 线有 defer_loading / tool_reference 的原生落点（L1）；其余线引用段展开成文本、deferLoading 的工具不发
    deferredTools: false,
  }
  switch (model.api) {
    case "openai-chat":
      return {
        ...base,
        // Chat 的 system 消息可出现在任意位置（OpenAI 官方与 DeepSeek 实测到达），宿主可对特殊上游关掉
        midConversationSystem: model.midConversationSystem ?? true,
        // 官方 Chat 没有 thinking 回放位；只有 DeepSeek 方言的 reasoning_content 能把思考原样回填
        thinkingReplay: model.reasoning && model.chat?.reasoningContent === true,
      }
    case "anthropic-messages":
      return {
        ...base,
        midConversationSystem: model.midConversationSystem ?? ANTHROPIC_MID_SYSTEM.test(model.id),
        // 带 signature 的 thinking 块可原样回放（F0 A7b 实测接受、伪造签名 400）
        thinkingReplay: model.reasoning,
        taskBudget: ANTHROPIC_TASK_BUDGET.test(model.id),
        // 缺省只对实测过的上游开（见 nativeDeferredByDefault），宿主声明优先
        deferredTools: model.anthropic?.deferredTools ?? nativeDeferredByDefault(model),
      }
    case "openai-responses":
      return {
        ...base,
        // input 项里 developer / system 消息可出现在任意位置（F0 R3 实测中途 developer 到达），无归位需求
        midConversationSystem: model.midConversationSystem ?? true,
        // reasoning 项以 encrypted_content 原样回放（F0 R3 接受、伪造 400）；关掉 encryptedReasoning 就没有可回放的东西
        thinkingReplay: model.reasoning && model.responses?.encryptedReasoning !== false,
      }
    default:
      return { ...base, midConversationSystem: model.midConversationSystem ?? false, thinkingReplay: false }
  }
}
