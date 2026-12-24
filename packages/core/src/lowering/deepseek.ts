/**
 * DeepSeek 官方端口的判据（真源索引），lowering-fetch 与 lowering-pi 共用。按地址认，不按 provider 名：
 * pi 版的 `anthropic(id, { baseUrl })` provider 就叫 anthropic；同名 provider 指向中转站时行为没测过，不套用。
 */
const OFFICIAL_BASE = /^https:\/\/api\.deepseek\.com(\/|$)/

export function isDeepSeekOfficialBase(baseUrl: string): boolean {
  return OFFICIAL_BASE.test(baseUrl)
}

/**
 * Anthropic 协议的端口要不要求历史里的 assistant 都有思考块。DeepSeek 官方端口要求：当前工具往返里任一条缺了就 400
 * （包括调用前单独一条正文），除非调用的 id 是端口自己发的（BUG-261224-1，spikes/deepseek-anthropic-port/missing-thinking.mjs）。
 * 空思考块可过，关思考、更早的往返、纯聊天补了也不出错，所以两条降级线给每条没有思考块的 assistant 都补一个
 */
export function requiresThinkingInHistory(baseUrl: string): boolean {
  return isDeepSeekOfficialBase(baseUrl)
}
