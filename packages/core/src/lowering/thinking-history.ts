/**
 * 思考块与前文的绑定（BUG-261223-1）。
 *
 * Claude 5.5 起思考块的签名记着产出它时的前文：系统提示、工具表、它之前的全部消息。回放时前文变过，5.6 对所有账号回 400，
 * 而日志只追加、每轮整段回放，会话从此续不下去。reins 与宿主都会正当地改前文：折叠、阈值兜底、媒体移出、换系统提示、增删工具
 * （spikes/history-binding 六种实测全部 400）。
 *
 * 做法不是按事件种类猜"哪些动作算改动"，而是记前文指纹：请求发出时算一次，存进这轮思考的 `replay.historyDigest`；
 * 回放时重算，对不上的不送。三个出口（lowering-fetch / lowering-pi / TanStack 适配器）都只经这里判。
 *
 * 厂商只许从最前面连续去掉思考块，不许从中间挖，所以丢到"最后一个对不上的"为止，连同它前面对得上的。
 * 指纹只会比厂商的口径更严（如空白、键序）：多丢只损失一段旧推理，漏丢是 400。
 */

/** 指纹在事件 `replay` 里的字段名 */
export const HISTORY_DIGEST_KEY = "historyDigest"

/** 落点备注：三个出口同一句 */
export const STALE_THINKING_NOTE =
  "the provider accepts a thinking block only behind the exact system prompt, tools and messages it was produced from; that history has changed since (or was never recorded), so the block is not replayed"

/**
 * 不做这项检查的旧 Claude：4.x 及更早、不带小版本号的 5（Opus 5 / Sonnet 5 / Fable 5 / Mythos 5）。其余 claude 型号一律当作会查，
 * 将来的新型号不用改这里。5.5 系与 Fable 5.1 官方说"可能回 400、可能不回"，按会查处理：丢一段旧推理好过会话续不下去。
 */
const UNCHECKED_CLAUDE =
  /claude-(?:\d|instant|(?:haiku|sonnet|opus)-4(?!\d)|(?:sonnet|opus|fable|mythos)-5(?![-.]\d(?!\d)))/

/** 这个型号会不会拿前文核对思考块。只看 id，不看 provider：中转站与别名同样转到厂商，认不出的别名由宿主声明 */
export function bindsThinkingToHistory(modelId: string): boolean {
  const id = modelId.toLowerCase()
  return id.includes("claude-") && !UNCHECKED_CLAUDE.test(id)
}

/** 一次请求按发送顺序拆成的片段。content 收系统提示、工具表、消息内容（须带上角色），不收思考块与缓存断点 */
export type HistoryItem<K> =
  | { kind: "content"; value: unknown }
  /** 一段模型回答开始（连续的 assistant 消息算同一段） */
  | { kind: "reply" }
  | { kind: "thinking"; key: K; boundTo: string | undefined }

/**
 * 走一遍请求：回整段前文的指纹（记给接下来这轮的思考），以及不能再送的思考块。
 * 同一段回答里的几个思考块记的都是那次请求的指纹，所以与"这段回答开始以来的任一位置"对得上即可。
 */
export function checkThinkingHistory<K>(items: Iterable<HistoryItem<K>>): { digest: string; stale: K[] } {
  let digest = "0"
  let since = new Set([digest])
  const seen: K[] = []
  let staleCount = 0
  for (const item of items) {
    switch (item.kind) {
      case "content":
        digest = digestText(`${digest}:${stableJson(item.value)}`)
        since.add(digest)
        break
      case "reply":
        since = new Set([digest])
        break
      case "thinking":
        seen.push(item.key)
        if (item.boundTo === undefined || !since.has(item.boundTo)) staleCount = seen.length
        break
    }
  }
  return { digest, stale: seen.slice(0, staleCount) }
}

/** 键排序的 JSON：MCP 服务器两次给的 schema 键序可能不同，厂商也不看键序 */
function stableJson(value: unknown): string {
  return (
    JSON.stringify(value, (_k, v: unknown) =>
      typeof v === "object" && v !== null && !Array.isArray(v)
        ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
        : v,
    ) ?? "undefined"
  )
}

/**
 * 53 位同步散列（cyrb53），输出 base36。只用来认"变没变"，不防伪造：Web Crypto 的 digest 是异步的，而 toRequest 是同步的。
 * 也用于会话标识（lowering-fetch 的 `sessionKey`）
 */
export function digestText(text: string): string {
  let a = 0xdeadbeef
  let b = 0x41c6ce57
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i)
    a = Math.imul(a ^ c, 2654435761)
    b = Math.imul(b ^ c, 1597334677)
  }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909)
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909)
  return (4294967296 * (2097151 & b) + (a >>> 0)).toString(36)
}
