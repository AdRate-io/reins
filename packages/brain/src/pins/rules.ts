/**
 * pins 模块给模型看的文字：工具说明与规则提示（中文稿 Boss 2026-12-27 定，见方案 `2026-12-26-交接钉住整理改成讲处境.md` §0）。
 *
 * 写的是处境不是指令：笔记是什么、怎么配合整理、不及时撤会怎样；什么值得钉由模型自己推。
 * ⚠️ 逐字经过真模型对照（DeepSeek 260 次、Sonnet 5.6 60 次），改一个字都要重跑，记录在 `spikes/pins-guidance/`。
 * 作为 Socket 的静态 systemPrompt 片段追加在宿主提示之后，整个 run 逐字不变（prompt cache 约束 3）。
 * 用英文写：进的是模型上下文。宿主要换措辞，传 pins({ rules }) 或 rules: false 自己放。
 */

export const PIN_TOOL_NAME = "pin"

/** 单条上限不写在这里，写在 `text` 参数的说明与 maxLength 上（`pinInputSchema`） */
export const PIN_TOOL_DESCRIPTION = [
  "Pin a note that stays in front of you word for word after the context is compacted.",
  "It suits information from this conversation that you need to keep in mind throughout or use again and again, such as a limit the user set, an approach you agreed on, or a particular identifier.",
  "Also use it to replace or remove a note you pinned.",
].join(" ")

export const PIN_RULES = `## Pinned notes
The notes you pin with the \`pin\` tool are this conversation's small blackboard: however many times the context is compacted, what is on it stays in front of you word for word, marked kind="pin".

Each note should make sense on its own. Say the user answered "Friday then": pinning only those words would just puzzle the you that comes after a compaction, while "The quote goes to the client by Friday, set by the user" is clear whenever you see it.

Every note you pin carries an id, and you can update or remove the note by that id. A note that no longer holds, if it is not removed in time, will mislead a later you just the same. Notes without an id were pinned by the host; they cannot be replaced or removed.

Lists and progress do not suit a pin, unless you are willing to keep updating them.`
