/**
 * 被折叠对话的目录：用户消息，加它前面那条模型给用户的答复，按先后排成一份。
 *
 * 摘要是模型的取舍，会漏；漏掉的原话仍在日志里、`recall` 也取得回，但模型不知道有哪条、seq 是多少。
 * 这里把它们列出来，附在工具结果清单之后。
 *
 * 为什么要列答复：用户只回一句"就第二种"时，方案的内容全在模型自己的答复里，只列用户消息等于只列了一半
 * （真模型对照：只列用户消息 0/15 照方案做，连答复一起列 15/15）。
 *
 * 放 brain 不放 core：阈值兜底摘要刻意不用它。那条摘要是 actor system 的 compaction，降级时不加信任框，
 * 把用户原话摘进去等于提权（core `defaultThresholdSummary` 的说明）；模型写的摘要 trust 是 model，低于 principal，摘进来是降档，
 * 模型自己的答复则是同级。
 *
 * - **用户消息每条都列，不分作者**：分支里的任务与追加消息是 actor model，只列用户本人的话，分支整理后就找不到原始任务；
 * - **用户消息里只有用户本人的话带摘录**：分支回复、宿主投递、模型写的任务可能是不可信内容，摘进摘要就脱离了原来的信任框，只写作者与字数；
 * - **答复只列用户消息前面那条**：一轮中间的旁白、最后一条用户消息之后的正文都不列，`recall` 照样收它们的 seq；
 * - **摘录用 JSON 字符串写出**：引号与换行都被转义，内容伪造不出新的清单行。
 */
import {
  type CoreEventOf,
  describeMedia,
  type Event,
  type FoldedMediaItem,
  fmtChars,
  mediaOf,
  partTrustOf,
  TRUST_RANK,
} from "@reinsjs/core"
import { authorOf } from "../sessions/text.js"

/** 摘录最多多少个码点 */
export const USER_EXCERPT_MAX = 80
/** 最近多少条用户消息按"摘录 + 大小"整行列出（连同它们之间与之后的答复）；更早的只列 seq */
export const USER_MANIFEST_MAX_ITEMS = 40
/** 只列 seq 的最多多少条，用户消息与答复各算各的；再早的才写成区间 */
export const USER_MANIFEST_MAX_SEQS = 200

export interface FoldedMessage {
  /** user：一条 user_message（不分作者）；reply：模型给用户的答复 */
  kind: "user" | "reply"
  /** 事件的 seq —— 模型取回时报这个号 */
  seq: number
  /** 作者的显示写法（`user`、`host("fork.reply")`、`model(…)`），口径见 sessions `authorOf`。只有 kind 为 user 时有 */
  author?: string
  /** 开头若干字，空白折成一个空格，截断时以 "…" 结尾。用户消息里只有用户本人的话才有；没有可摘的字时不带该字段 */
  excerpt?: string
  /** 摘录就是全部文字：没截断，也没有被略去的片段 */
  complete: boolean
  /** 全部文本片段的字符数 */
  chars: number
  media: FoldedMediaItem[]
}

/** 摘录：空白折成一个空格，按码点截，不切断代理对 */
function excerptOf(texts: readonly string[]): { excerpt?: string; truncated: boolean } {
  const words = texts.join(" ").replace(/\s+/g, " ").trim()
  if (!words) return { truncated: false }
  // 先按码元粗切一刀，长消息不必整条展开成数组
  const points = Array.from(words.slice(0, (USER_EXCERPT_MAX + 1) * 2))
  const truncated = points.length > USER_EXCERPT_MAX
  return { excerpt: truncated ? `${points.slice(0, USER_EXCERPT_MAX).join("")}…` : words, truncated }
}

/** 每条用户消息与它前一条之间，最后一段非空的模型正文 = 给用户的答复。返回它们的 seq */
function replySeqsOf(timeline: readonly Event[]): Set<number> {
  const seqs = new Set<number>()
  let last: number | undefined
  for (const e of timeline) {
    if (e.type === "core.model_text") {
      if ((e as CoreEventOf<"core.model_text">).payload.text.trim()) last = e.seq
    } else if (e.type === "core.user_message") {
      if (last !== undefined) seqs.add(last)
      last = undefined
    }
  }
  return seqs
}

/**
 * 从被折叠的事件（`scope`）里挑出要列的对话，按 seq 升序。
 * `timeline` 是完整时间线，"哪条答复在用户消息前面"只能在它上面认：紧跟着的那条用户消息往往正是幸存者或留在眼前的，
 * 不在 `scope` 里，而它前面的答复恰恰最要紧
 */
export function foldedConversation(scope: readonly Event[], timeline: readonly Event[]): FoldedMessage[] {
  const replies = replySeqsOf(timeline)
  const out: FoldedMessage[] = []
  for (const e of scope) {
    if (e.type === "core.model_text") {
      if (!replies.has(e.seq)) continue
      const { text } = (e as CoreEventOf<"core.model_text">).payload
      const { excerpt, truncated } = excerptOf([text])
      const item: FoldedMessage = {
        kind: "reply",
        seq: e.seq,
        complete: !truncated,
        chars: text.length,
        media: [],
      }
      if (excerpt !== undefined) item.excerpt = excerpt
      out.push(item)
      continue
    }
    if (e.type !== "core.user_message") continue
    const { content } = (e as CoreEventOf<"core.user_message">).payload
    const source = typeof e.provenance?.source === "string" ? e.provenance.source : undefined
    const quotable: string[] = []
    let chars = 0
    let omitted = false
    for (const p of content) {
      if (p.type !== "text") continue
      chars += p.text.length
      if (e.actor === "user" && TRUST_RANK[partTrustOf(e, p)] >= TRUST_RANK.principal) quotable.push(p.text)
      else omitted = true
    }
    const { excerpt, truncated } = excerptOf(quotable)
    const item: FoldedMessage = {
      kind: "user",
      seq: e.seq,
      author: authorOf(e.actor, source),
      complete: !truncated && !omitted,
      chars,
      media: mediaOf(content),
    }
    if (excerpt !== undefined) item.excerpt = excerpt
    out.push(item)
  }
  return out.sort((a, b) => a.seq - b.seq)
}

function lineOf(it: FoldedMessage): string {
  const parts: string[] = []
  if (it.excerpt !== undefined)
    parts.push(`${JSON.stringify(it.excerpt)}${it.complete ? "" : ` (${fmtChars(it.chars)})`}`)
  // 没有摘录时写字数；只有媒体的不写 "0 chars"
  else if (it.chars > 0 || it.media.length === 0) parts.push(fmtChars(it.chars))
  if (it.media.length > 0) parts.push(describeMedia(it.media))
  const who = it.kind === "reply" ? "your reply" : `${it.author} message`
  return `- seq ${it.seq} ${who} — ${parts.join(", ")}`
}

/**
 * 较早那些的一行：逐个给出 seq，不写"seq a–b"区间——很早说过的要求正是这份目录要救的，区间里混着别的事件，模型没法取。
 * 超过 USER_MANIFEST_MAX_SEQS 时最早的一截才并成区间
 */
function earlierLine(earlier: readonly FoldedMessage[], what: string): string {
  const cut = Math.max(0, earlier.length - USER_MANIFEST_MAX_SEQS)
  const seqs = earlier.slice(cut).map((it) => String(it.seq))
  if (cut > 0) seqs.unshift(`${cut} within ${earlier[0]?.seq}–${earlier[cut - 1]?.seq}`)
  return `- …${earlier.length} ${what}, listed by seq only: ${seqs.join(", ")}`
}

/** 渲染成给模型看的目录（`items` 按 seq 升序）；没有条目返回空字符串 */
export function renderFoldedConversation(items: readonly FoldedMessage[], heading: string): string {
  if (items.length === 0) return ""
  const users = items.filter((it) => it.kind === "user")
  // 上限按用户消息数；最后一条只列 seq 的用户消息之前的答复一并算更早的
  const lastEarlier = users[users.length - USER_MANIFEST_MAX_ITEMS - 1]?.seq ?? 0
  const earlier = items.filter((it) => it.seq <= lastEarlier)
  const earlierUsers = earlier.filter((it) => it.kind === "user")
  const earlierReplies = earlier.filter((it) => it.kind === "reply")
  const lines = [heading]
  if (earlierUsers.length > 0) lines.push(earlierLine(earlierUsers, "earlier"))
  if (earlierReplies.length > 0) lines.push(earlierLine(earlierReplies, "earlier replies of yours"))
  for (const it of items) if (it.seq > lastEarlier) lines.push(lineOf(it))
  return lines.join("\n")
}
