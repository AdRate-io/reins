/**
 * 摘要去重的模拟，**没过线、没进库**，留着给以后的模型复跑（方案 `docs/implementation-plans/2026-12-29-自己写的话只出现一次.md` §3.3）：只给探针的 once、after 臂用，库里没有。
 *
 * 模型写的摘要原本出现两遍：`compact` 的调用参数里一遍，开头 `[Summary of earlier conversation]` 又一遍。这里只留调用里那份：
 * 开头换成一行说明，摘要下面的目录挪到那次调用的结果末尾。调用或结果不在视图里、文字对不上的，照旧。
 */
export const POINTER_WITH_LIST =
  "It is in your `compact` call below; what was folded is listed in that call's result."
export const POINTER = "It is in your `compact` call below."
/**
 * after 臂：模型留了最近几轮时接在说明后面。那几轮原文排在摘要前面、说的却是更晚的事；once 臂没写这句，
 * K1 上 10 次里 6 次开口就把摘要里的旧进度当成最新的（2026-12-29）
 */
export const KEPT_TURNS_ARE_NEWER =
  "The turns you left unfolded come before that call, but they are newer than the summary: it only covers what happened before them."

const ASSISTANT = new Set(["core.model_thinking", "core.model_text", "core.tool_call"])

/** 摘要的位置与那次调用所在的一轮之间，还有没有别的模型轮 */
function keptTurnsBetween(events, compaction, call) {
  let start = events.indexOf(call)
  while (start > 0 && ASSISTANT.has(events[start - 1].type)) start--
  return events.slice(events.indexOf(compaction) + 1, start).some((e) => ASSISTANT.has(e.type))
}

/** 摘要以入参里哪个字符串开头，取最长的 */
function writtenPart(summary, args) {
  if (typeof args !== "object" || args === null) return undefined
  return Object.values(args)
    .flatMap((v) => (typeof v === "string" && v.trim() !== "" ? [v.trim()] : []))
    .filter((v) => summary.startsWith(v))
    .sort((a, b) => b.length - a.length)[0]
}

/** `sayOrder`：留了最近几轮时写明它们比摘要新 */
export function summariesOnce(events, { sayOrder = false } = {}) {
  const calls = new Map(events.filter((e) => e.type === "core.tool_call").map((e) => [e.id, e]))
  const results = new Set(
    events.filter((e) => e.type === "core.tool_result").map((e) => e.payload.toolCallId),
  )
  /** 调用 id → 要接到结果末尾的目录 */
  const lists = new Map()
  const pointers = new Map()
  for (const e of events) {
    if (e.type !== "core.compaction" || e.parentId === undefined) continue
    const call = calls.get(e.parentId)
    if (!call || !results.has(call.payload.toolCallId)) continue
    const written = writtenPart(e.payload.summary, call.payload.args)
    if (written === undefined) continue
    const rest = e.payload.summary.slice(written.length).trim()
    if (rest) lists.set(call.payload.toolCallId, rest)
    const where = (rest ? POINTER_WITH_LIST : POINTER).replace("`compact`", () => `\`${call.payload.name}\``)
    pointers.set(
      e.id,
      sayOrder && keptTurnsBetween(events, e, call) ? `${where} ${KEPT_TURNS_ARE_NEWER}` : where,
    )
  }
  if (pointers.size === 0) return events
  return events.map((e) => {
    if (pointers.has(e.id)) return { ...e, payload: { ...e.payload, summary: pointers.get(e.id) } }
    const list = e.type === "core.tool_result" ? lists.get(e.payload.toolCallId) : undefined
    if (list === undefined) return e
    // 不写 trust：随整条结果进不可信框
    return { ...e, payload: { ...e.payload, content: [...e.payload.content, { type: "text", text: list }] } }
  })
}
