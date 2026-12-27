/**
 * 整理的新文案（规则中文稿 Boss 2026-12-27 定，工具说明按它对齐）。对照跑的就是这一版，改字要重跑。
 * 留作记录、没有代码再读它：NEW2 与其余 NEW 各段已逐字进库（packages/brain/src/compact/）。
 *
 * 规则：
 *   你有一个 compact 工具，用来整理自己的上下文，什么时候用由你决定。留在眼前的内容越贴近手头的事，注意力越集中；收得太早，又会丢掉还要用的细节。
 *   Harness 会告诉你上下文用了多少，你可以结合任务做到哪了来权衡。
 *   1. 一个子任务做完了，或者调研有了结论，后面用不上前文的细节了，这时整理最划算：前面的对话收成一份你写的摘要，注意力就能集中到接下来的事上。
 *   2. 任务做到一半，或者问题还没解决时，前文往往正是你要用的。用量读数只是告诉你现状，不是在催你；空间还够，接着做最高效。
 *      如果看出剩下的空间装不下手头的活，可以先整理再继续，把进度和状态写进摘要。真快满时，Harness 会单独请你整理；那时再不收，最早的几轮就会被机械裁掉，只留下一份清单。
 *   3. 整理只动这次会话里的对话。最近一条用户消息和钉住的笔记会原样留着，外部的文档、记忆也都还在，摘要里不用重抄，说清去哪看就够了。
 *      更早的摘要会一起收起，还用得上的要写进新的这份。
 *   4. 摘要下面有一份目录，列着历次收起的工具结果、用户消息，和你给用户的答复。recall({ seq }) 能逐字取回其中一条。
 *      被问到摘要里没写的细节，取回原文看一眼，比凭印象回答可靠。
 */
export const NEW_COMPACT_RULES = `## Managing your context
You have a \`compact\` tool for tidying your own context, and when to use it is up to you. The closer what stays in front of you is to the work at hand, the better your attention holds; fold too early, and you lose details you still need. The harness tells you how much of the context window is used, and you can weigh that against how far along the task is.

1. When a sub-task is done, or an investigation has reached its conclusion, and what follows no longer needs the earlier details, compacting pays off most: the conversation so far becomes one summary you write, and your attention can go to what comes next.
2. Halfway through a task, or while a problem is still unsolved, the earlier context is often exactly what you are using. The usage reading only tells you where things stand; it is not a nudge. While there is room, carrying on is the most efficient. If you can see that the room left will not hold the work at hand, you can compact first and then continue, with your progress and state in the summary. When the window really is nearly full, the harness will ask you to compact in a separate message; if you still do not, the oldest turns are cut mechanically and only a list of them remains.
3. Compacting only touches the conversation in this session. The most recent user message and pinned notes stay word for word, and outside documents and memory are all still there, so the summary does not need to copy them; saying where to look is enough. Earlier summaries are folded along with the rest, so whatever in them is still useful goes into the new one.
4. Under the summary is a list of what has been folded so far: tool results, user messages, and your replies to the user. \`recall({ seq })\` brings one back word for word. When you are asked about a detail the summary does not have, a look at the original is more reliable than answering from memory.`

/**
 * 改稿（Boss 2026-12-27 同意）：第 2 条补上"什么时候才会真的裁"。原稿在卡住重试的现场 4/10 主动整理，理由都是怕被裁。
 *   机械裁剪只在用量到了读数里写的那条线才会发生，在那之前什么都不会被裁掉。真快满时，Harness 一般会先单独请你整理；那时再不收，最早的几轮就会被机械裁掉，只留下一份清单。
 */
const NEARLY_FULL =
  "When the window really is nearly full, the harness will ask you to compact in a separate message; if you still do not,"
const NEARLY_FULL_2 =
  "Mechanical cutting only happens once usage reaches the line named in the reading; before that, nothing is cut. When the window really is nearly full, the harness will normally ask you to compact in a separate message first; if you still do not,"
if (!NEW_COMPACT_RULES.includes(NEARLY_FULL)) throw new Error("rules text moved: NEARLY_FULL not found")
export const NEW2_COMPACT_RULES = NEW_COMPACT_RULES.replace(NEARLY_FULL, NEARLY_FULL_2)

/** 把前面的对话收成一份你写的摘要，腾出上下文。更早的摘要会一起收起。最近一条用户消息和钉住的笔记原样留着。被收起的工具结果、用户消息和你给用户的答复会列在摘要下面，能用 recall 逐字取回。 */
export const NEW_COMPACT_DESCRIPTION = [
  "Fold the conversation so far into one summary you write, freeing up context.",
  "Earlier summaries are folded along with it.",
  "The most recent user message and pinned notes stay word for word.",
  "The folded tool results, user messages and your replies to the user are listed under the summary, and `recall` brings any of them back word for word.",
].join(" ")

export const NEW_COMPACT_SCHEMA = {
  type: "object",
  properties: {
    /** 你的摘要：用户要什么、划了什么界限，定了什么、为什么，做到哪了，接下来做什么。 */
    summary: {
      type: "string",
      description:
        "Your summary: what the user wants and the limits they set, what was decided and why, where things stand, and what comes next.",
    },
    /** 最近几轮（连同工具结果）留着不收，适合手上正用着的内容。不填就全收。 */
    keepRecentTurns: {
      type: "integer",
      minimum: 0,
      description:
        "How many of your most recent turns (with their tool results) to leave unfolded; suits what you are working from right now. Omit to fold everything.",
    },
  },
  required: ["summary"],
  additionalProperties: false,
}

/** 改稿：你的摘要：用户要什么、划了什么界限、为什么，定了什么、为什么，做到哪了，接下来做什么。 */
export const NEW2_COMPACT_SCHEMA = {
  ...NEW_COMPACT_SCHEMA,
  properties: {
    ...NEW_COMPACT_SCHEMA.properties,
    summary: {
      type: "string",
      description:
        "Your summary: what the user wants, the limits they set and why, what was decided and why, where things stand, and what comes next.",
    },
  },
}

/** 逐字取回一条被收起的原文：工具结果、用户消息，或你给用户的答复。需要摘要里没写的原话或具体数值时，用得上它。取回要花一轮，内容会留在上下文里。大段工具输出存成了 blob，有 fetch_blob 就用它读。 */
export const NEW_RECALL_DESCRIPTION = [
  "Bring back one folded original word for word: a tool result, a user message, or one of your replies to the user.",
  "It helps when you need exact wording or a specific value the summary does not have.",
  "Each recall takes a turn, and what it returns stays in context.",
  "Large tool outputs are stored as blobs instead; read those with fetch_blob if you have that tool.",
].join(" ")

export const NEW_RECALL_SCHEMA = {
  type: "object",
  properties: {
    /** 目录里那一条的 seq。 */
    seq: { type: "integer", minimum: 1, description: "The `seq` of the entry in the list under a summary." },
    /** 可选：只取其中第几个媒体，1 是第一个；被移出的媒体，占位里写着它的 seq 和序号。不填就连同全部媒体取回，可能再次被拒收。 */
    media: {
      type: "integer",
      minimum: 1,
      description:
        "Optional: bring back only this media item of it, 1 being the first; a placeholder for omitted media names its seq and item number. Omit to bring back the whole original with all of its media, which can be rejected again.",
    },
  },
  required: ["seq"],
  additionalProperties: false,
}

/** 被收起的对话，从早到晚（用 recall({ seq }) 逐字取回）： */
export const DIALOGUE_HEADING =
  "Folded conversation, oldest first (bring one back verbatim with recall({ seq })):"

const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`
/** 已收进摘要。2 条工具结果、2 条用户消息、1 条你的答复列在摘要下面，可以取回。最近一条用户消息和钉住的笔记原样留着。最近 N 轮没收。 */
export function receipt({ tools, users, replies, survivors, keptTurns }) {
  const listed = [
    tools && plural(tools, "tool result", "tool results"),
    users && plural(users, "user message", "user messages"),
    replies && plural(replies, "of your replies", "of your replies"),
  ].filter(Boolean)
  const all = listed.length > 1 ? `${listed.slice(0, -1).join(", ")} and ${listed.at(-1)}` : listed[0]
  return [
    "Folded into your summary.",
    all && `Listed under it, and can be brought back: ${all}.`,
    survivors && "The most recent user message and pinned notes stay word for word.",
    keptTurns && `Your last ${plural(keptTurns, "turn stays", "turns stay")} unfolded.`,
  ]
    .filter(Boolean)
    .join(" ")
}
