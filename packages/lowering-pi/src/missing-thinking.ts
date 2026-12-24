/**
 * Anthropic 请求体改写：端口要求历史里的 assistant 都带思考块时（core `requiresThinkingInHistory`，目前只有 DeepSeek 官方端口），
 * 给没有的在最前补一个空块。pi-ai 把别家的签名思考降成正文、还可能单独成一条 assistant，换模型接着跑做到一半的工具往返就缺它
 * （BUG-261224-1）。每条都补、不看位置，前缀才稳定。没有要补的返回原对象；不改动入参
 */
export function fillMissingThinking<T>(payload: T): T {
  const messages = (payload as { messages?: unknown }).messages
  if (!Array.isArray(messages)) return payload
  let changed = false
  const filled = messages.map((m: { role?: string; content?: unknown }) => {
    if (m.role !== "assistant" || !Array.isArray(m.content)) return m
    if ((m.content as { type?: string }[]).some((b) => b.type === "thinking")) return m
    changed = true
    return { ...m, content: [{ type: "thinking", thinking: "", signature: "" }, ...m.content] }
  })
  return changed ? { ...payload, messages: filled } : payload
}
