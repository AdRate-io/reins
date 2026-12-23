/**
 * 被折叠用户消息的清单（2026-12-23，Onkeep 建议 2）。
 *
 * 摘要是模型的取舍，会漏；漏掉的那条用户原话仍在日志里、`recall` 也取得回，但模型不知道有哪条、seq 是多少。
 * 这里把被折叠范围内的每条 user_message 列出来，附在工具结果清单之后。
 *
 * 放 brain 不放 core：阈值兜底摘要刻意不用它。那条摘要是 actor system 的 compaction，降级时不加信任框，
 * 把用户原话摘进去等于提权（core `defaultThresholdSummary` 的说明）；模型写的摘要 trust 是 model，低于 principal，摘进来是降档。
 *
 * - **每条都列，不分作者**：分支里的任务与追加消息是 actor model，只列用户本人的话，分支整理后就找不到原始任务；
 * - **只有用户本人的话带摘录**：分支回复、宿主投递、模型写的任务可能是不可信内容，摘进摘要就脱离了原来的信任框，只写作者与字数；
 * - **摘录用 JSON 字符串写出**：引号与换行都被转义，消息内容伪造不出新的清单行。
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
/** 最近多少条按"摘录 + 大小"整行列出；更早的只列 seq */
export const USER_MANIFEST_MAX_ITEMS = 40
/** 只列 seq 的最多多少条；再早的才写成区间 */
export const USER_MANIFEST_MAX_SEQS = 200

export interface FoldedUserMessage {
  /** user_message 事件的 seq —— 模型取回时报这个号 */
  seq: number
  /** 作者的显示写法（`user`、`host("fork.reply")`、`model(…)`），口径见 sessions `authorOf` */
  author: string
  /** 开头若干字，空白折成一个空格，截断时以 "…" 结尾。只有用户本人的话才有；没有可摘的字时不带该字段 */
  excerpt?: string
  /** 摘录就是全部文字：没截断，也没有被略去的片段 */
  complete: boolean
  /** 全部文本片段的字符数 */
  chars: number
  media: FoldedMediaItem[]
}

/** 从一段被折叠的事件里挑出全部用户消息，按 seq 升序 */
export function foldedUserMessages(removed: readonly Event[]): FoldedUserMessage[] {
  const out: FoldedUserMessage[] = []
  for (const e of removed) {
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
    const words = quotable.join(" ").replace(/\s+/g, " ").trim()
    // 按码点截，不切断代理对；先按码元粗切一刀，长消息不必整条展开成数组
    const points = Array.from(words.slice(0, (USER_EXCERPT_MAX + 1) * 2))
    const truncated = points.length > USER_EXCERPT_MAX
    const item: FoldedUserMessage = {
      seq: e.seq,
      author: authorOf(e.actor, source),
      complete: !truncated && !omitted,
      chars,
      media: mediaOf(content),
    }
    if (words) item.excerpt = truncated ? `${points.slice(0, USER_EXCERPT_MAX).join("")}…` : words
    out.push(item)
  }
  return out.sort((a, b) => a.seq - b.seq)
}

function lineOf(it: FoldedUserMessage): string {
  const parts: string[] = []
  if (it.excerpt !== undefined)
    parts.push(`${JSON.stringify(it.excerpt)}${it.complete ? "" : ` (${fmtChars(it.chars)})`}`)
  // 没有摘录时写字数；只有媒体的不写 "0 chars"
  else if (it.chars > 0 || it.media.length === 0) parts.push(fmtChars(it.chars))
  if (it.media.length > 0) parts.push(describeMedia(it.media))
  return `- seq ${it.seq} ${it.author} message — ${parts.join(", ")}`
}

/**
 * 较早那些的一行：逐个给出 seq，不写"seq a–b"区间——很早说过的要求正是这份清单要救的，区间里混着别的事件，模型没法取。
 * 超过 USER_MANIFEST_MAX_SEQS 时最早的一截才并成区间
 */
function earlierLine(earlier: readonly FoldedUserMessage[]): string {
  const cut = Math.max(0, earlier.length - USER_MANIFEST_MAX_SEQS)
  const seqs = earlier.slice(cut).map((it) => String(it.seq))
  if (cut > 0) seqs.unshift(`${cut} within ${earlier[0]?.seq}–${earlier[cut - 1]?.seq}`)
  return `- …${earlier.length} earlier, listed by seq only: ${seqs.join(", ")}`
}

/** 渲染成给模型看的清单；没有条目返回空字符串 */
export function renderFoldedUserMessages(items: readonly FoldedUserMessage[], heading: string): string {
  if (items.length === 0) return ""
  const cut = Math.max(0, items.length - USER_MANIFEST_MAX_ITEMS)
  const lines = [heading]
  if (cut > 0) lines.push(earlierLine(items.slice(0, cut)))
  for (const it of items.slice(cut)) lines.push(lineOf(it))
  return lines.join("\n")
}
