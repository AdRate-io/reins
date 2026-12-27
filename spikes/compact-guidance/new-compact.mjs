/**
 * 新整理的模拟：在库的 `compact()` 外面包一层，库代码一个字不动。
 * 改四处：规则与工具说明换新文案；去掉 `keep`；用户消息清单换成一问一答的对话清单（用户消息 + 它前面那条模型答复）；`recall` 能取模型的答复。
 * 折哪一段、谁幸存、到线请求都走库的原路径。工具对象就地改，库靠对象身份认自家工具。
 * 与库的一处出入：afterTool 拿到的是包过的 ctx，"连续整理 3 次就暂停"的计数不生效；场景里没有连着整理的，碰不到。
 */
import { compact, renderFoldedUserMessages, USER_MANIFEST_HEADING } from "../../packages/brain/dist/index.js"
import { fmtChars, isCompaction, utcMinuteOf } from "../../packages/core/dist/index.js"
import {
  DIALOGUE_HEADING,
  NEW_COMPACT_DESCRIPTION,
  NEW_COMPACT_RULES,
  NEW_COMPACT_SCHEMA,
  NEW_RECALL_DESCRIPTION,
  NEW_RECALL_SCHEMA,
  receipt,
} from "./texts.mjs"

if (typeof renderFoldedUserMessages !== "function") throw new Error("brain dist is stale: run pnpm build")

const EXCERPT = 80
function excerptOf(text) {
  const words = text.replace(/\s+/g, " ").trim()
  const points = Array.from(words)
  const cut = points.length > EXCERPT
  return `${JSON.stringify(cut ? `${points.slice(0, EXCERPT).join("")}…` : words)}${cut ? ` (${fmtChars(text.length)})` : ""}`
}

/** 每条用户消息之前、上一条用户消息之后的最后一段模型正文 = 给用户的答复 */
export function repliesBeforeUsers(timeline) {
  const out = new Map()
  let last
  for (const e of timeline) {
    if (e.type === "core.model_text" && e.payload.text.trim()) last = e
    else if (e.type === "core.user_message") {
      if (last) out.set(last.seq, last)
      last = undefined
    }
  }
  return out
}

/** 库摘要最后一节是用户消息清单：拆出来逐行插进答复，其余原样 */
function withDialogue(summary, replies) {
  const at = summary.lastIndexOf(USER_MANIFEST_HEADING)
  const head = at >= 0 ? summary.slice(0, at).trimEnd() : summary
  const users = at >= 0 ? summary.slice(at + USER_MANIFEST_HEADING.length + 1).split("\n") : []
  const lines = [
    ...users.map((text) => ({ seq: Number(/^- seq (\d+) /.exec(text)?.[1] ?? 0), text })),
    ...replies.map((e) => ({ seq: e.seq, text: `- seq ${e.seq} your reply — ${excerptOf(e.payload.text)}` })),
  ].sort((a, b) => a.seq - b.seq)
  return lines.length ? `${head}\n\n${DIALOGUE_HEADING}\n${lines.map((l) => l.text).join("\n")}` : head
}

export function newCompact({ schema = NEW_COMPACT_SCHEMA, rules = NEW_COMPACT_RULES, ...opts } = {}) {
  const base = compact({ ...opts, rules })
  let patched = false
  return {
    ...base,
    tools(setup) {
      const own = base.tools(setup)
      if (!own || patched) return own
      patched = true
      const [fold, recall] = own
      Object.assign(fold, { description: NEW_COMPACT_DESCRIPTION, inputSchema: schema })
      const original = recall.execute
      Object.assign(recall, {
        description: NEW_RECALL_DESCRIPTION,
        inputSchema: NEW_RECALL_SCHEMA,
        async execute(args, ctx) {
          for await (const e of ctx.log.read(ctx.sessionId)) {
            if (e.seq !== args.seq || e.type !== "core.model_text") continue
            const header = `[Recalled your reply seq ${e.seq}, sent at ${utcMinuteOf(e.at)}. Original content follows verbatim.]`
            return {
              content: [
                { type: "text", text: header },
                { type: "text", text: e.payload.text },
              ],
              isError: false,
            }
          }
          return original(args, ctx)
        },
      })
      return own
    },
    afterTool(ctx, call, result) {
      if (call.payload.name !== "compact") return base.afterTool(ctx, call, result)
      let payload
      let replies = []
      const spy = new Proxy(ctx, {
        get(target, key) {
          if (key !== "emit") return Reflect.get(target, key)
          return (draft) => {
            if (draft.type !== "core.compaction") return target.emit(draft)
            const [from, to] = draft.payload.coversSeq
            // 紧跟在幸存的最近一条用户消息前面的答复也在收起范围里，照样列
            replies = [...repliesBeforeUsers(target.timeline).values()].filter(
              (e) => e.seq >= from && e.seq <= to && !isCompaction(e),
            )
            payload = { ...draft.payload, summary: withDialogue(draft.payload.summary, replies) }
            return target.emit({ ...draft, payload })
          }
        },
      })
      const out = base.afterTool(spy, call, result)
      if (!payload || !out || out.payload.isError) return out
      // 条数直接取库回执里报的，不重数
      const lib = out.payload.content[0].text
      const n = (re) => Number(re.exec(lib)?.[1] ?? 0)
      const text = receipt({
        tools: n(/(\d+) folded tool result/),
        users: n(/(\d+) folded user message/),
        replies: replies.length,
        survivors: payload.pinsKept.length,
        keptTurns: n(/The last (\d+) model turn/),
      })
      return { ...out, payload: { ...out.payload, content: [{ type: "text", text }] } }
    },
  }
}
