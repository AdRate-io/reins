/**
 * memory 模块给模型看的文字（技术方案 §9.6）：工具说明与规则提示。
 *
 * 工具名与六个 command 与 Anthropic 的 `memory_20250818` 同名同义，模型对这个形状已有训练：
 * 先看 /memories、把进展写进去、假定随时会被打断。规则提示按 §9.6 的三句经验写：任务开始先查记忆；
 * 只记未来有用的；不记能从代码或文档推出的。这是"经验"不是"指令"：记什么、什么时候记，判断在模型。
 * 作为 Socket 的静态 systemPrompt 片段追加在宿主提示之后，整个 run 逐字不变（§9.1 约束 3）。英文：进的是模型上下文。
 */

export const MEMORY_TOOL_NAME = "memory"

export const MEMORY_TOOL_DESCRIPTION = [
  "Read and write files in your memory directory `/memories`, which persists across sessions.",
  "Commands: `view` shows a directory listing or a file with line numbers (optional `view_range: [start, end]`, `end` -1 means to the end);",
  "`create` creates or overwrites a file with `file_text`;",
  "`str_replace` replaces exactly one occurrence of `old_str` with `new_str` (omit `new_str` to delete it);",
  "`insert` inserts `insert_text` after line `insert_line` (0 inserts at the top);",
  "`delete` removes a file or a whole directory; `rename` moves `old_path` to `new_path` (the destination must not exist).",
  "Every path must start with `/memories`; the root itself cannot be deleted or renamed.",
].join(" ")

/** 两份规则共用的开头与中间三条（逐字相同；改这里两份一起变） */
const RULES_INTRO = `## Memory
You have a \`${MEMORY_TOOL_NAME}\` tool: a directory \`/memories\` that persists across sessions, while everything else in this conversation is forgotten when it ends.`
const RULE_WHAT_TO_RECORD =
  "- Record what a future session would need and could not re-derive: the goal in the user's words, decisions and the reasons behind them, open questions, lessons from mistakes, where things are. Do not store what can be read from the code or documents, transient state, or secrets and credentials."
/**
 * 合作习惯（2026-12-24）：一次要求是临时的还是长期偏好，当下多半分不出来，所以不逼模型二选一——觉得成立就记，
 * 留下原话与情形，并告诉用户、给他一次更正的机会。没有这条时模型常把"这次只要三行"悄悄记成默认
 */
const RULE_WORKING_HABITS =
  "- What the user asks for or does once may show how they like to work with you. Judge from the situation whether it likely holds beyond this task. If you record it, quote their words and the situation it came from instead of rewriting it as a general rule, and tell them in your reply what you noted, giving them a chance to correct it."
const RULE_ASSUME_INTERRUPTION =
  "- Assume interruption: this session may end at any moment, and whatever is not yet in memory ends with it. Update memory as you make progress, not only at the end."

/** 缺省规则（没开索引）：开工前自己 view */
export const MEMORY_RULES = [
  RULES_INTRO,
  "- Before starting a task, `view` `/memories` and read the files that look relevant. Earlier sessions may have left progress, decisions, or lessons there.",
  RULE_WHAT_TO_RECORD,
  RULE_WORKING_HABITS,
  RULE_ASSUME_INTERRUPTION,
  "- Keep it organized: small files with clear names, rewrite a fact when it changes instead of appending a second version, delete what is no longer true.",
].join("\n")

/**
 * 开了索引（`memory({ index })`）时的规则：不再要求开工前 view——索引已在上下文里；
 * 整理一条要求首行单独看就有用（写结论，或写具体有什么、何时打开）：以后的会话在索引里只看得到长文件的首行。
 * 例子刻意不用 `spikes/memory-index/first-line` 场景里的内容，改例子时别与场景重合，否则测到的是照抄
 */
export const MEMORY_INDEX_RULES = [
  RULES_INTRO,
  "- An index of your memory files is shown at the start of the conversation and again after each summary: short files in full, longer ones by their first line. Before starting a task, open the longer files that look relevant. Earlier sessions may have left progress, decisions, or lessons there. If the index says it could not be loaded, `view` `/memories` yourself.",
  RULE_WHAT_TO_RECORD,
  RULE_WORKING_HABITS,
  RULE_ASSUME_INTERRUPTION,
  "- Keep it organized. Future sessions see only the first line of a longer file until they open it, so make that line one short sentence that is useful on its own: the conclusion itself and when it applies, if it fits (`Quote prices without tax; the finance team adds it later`), otherwise what specifically is inside and when to open it (`How to cut a release: the order of steps, who signs off, how to roll back`). A bare topic such as `Lessons learned` tells them nothing. Put unrelated things in separate files named after what they hold (`how-to-address-the-user.md`, not `notes.md`), and keep what belongs together in one file: the index has room for dozens of files, not hundreds. Rewrite a fact when it changes instead of appending a second version, delete what is no longer true.",
].join("\n")

/** 索引开头一句：这是什么、截至何时（段内不刷新，模型自己写的改动不会出现在这里） */
export const MEMORY_INDEX_HEADER =
  'Your memory files, as of the start of this conversation or the last summary; changes made since then are not reflected here. Files marked "full" are shown in full; for the others only the first line is shown. Open them with the `memory` tool when relevant.'

export const MEMORY_INDEX_EMPTY_TEXT =
  "Your memory directory `/memories` was empty as of the start of this conversation or the last summary."

export const MEMORY_INDEX_UNAVAILABLE_TEXT =
  "Your memory files could not be loaded this time. If the task may depend on them, `view` `/memories` yourself."

// ---- 只读（`memory({ readOnly: true })`，2026-12-15） ----
// 给"项目内的旁观者"类子代理：读得到项目记录的记忆、不能改。只讲 view，不列写命令。未经真模型验（只读路径就是 view，风险低）

export const MEMORY_READONLY_TOOL_DESCRIPTION = [
  "Read files in the memory directory `/memories`, which holds what has been recorded across sessions. It is read-only in this session.",
  "Command: `view` shows a directory listing or a file with line numbers (optional `view_range: [start, end]`, `end` -1 means to the end).",
  "Every path must start with `/memories`.",
].join(" ")

const READONLY_RULES_INTRO = `## Memory
You have a \`${MEMORY_TOOL_NAME}\` tool: a directory \`/memories\` that holds what has been recorded across sessions, such as decisions and the reasons behind them, rules and lessons. In this session it is read-only: you can \`view\` it but not change it.`

/** 只读、没开索引：开工前自己 view */
export const MEMORY_READONLY_RULES = [
  READONLY_RULES_INTRO,
  "- Before starting a task, `view` `/memories` and read the files that look relevant.",
].join("\n")

/** 只读、开了索引：看索引、按需打开 */
export const MEMORY_INDEX_READONLY_RULES = [
  READONLY_RULES_INTRO,
  "- An index of the memory files is shown at the start of the conversation and again after each summary: short files in full, longer ones by their first line. Before starting a task, open the longer files that look relevant. If the index says it could not be loaded, `view` `/memories` yourself.",
].join("\n")
