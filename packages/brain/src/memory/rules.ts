/**
 * memory 模块给模型看的文字（技术方案 §9.6）：工具说明与规则提示。规则由 `memoryRules()` 拼，分两半：
 * - **机制**：记忆目录怎么运作、以后的会话凭什么找到一份记忆。只有本包知道，跟着本包更新
 * - **做法**：记什么、什么时候记（`MEMORY_GUIDANCE`）。宿主可能另有安排（只许记偏好），
 *   用 `memory({ guidance })` 换掉或关掉。只为改做法而用 `rules` 整段替换，会把当时的机制文字一起抄走、以后过时
 *
 * 写法是**介绍处境，不下指令**（2026-12-26 Boss 定）：说清它有什么、Harness 怎么配合、对它有什么好处，记什么由模型自己推出来。
 * 措辞是真模型对照出来的（数字见 brain 盘点「维护警示」），改字要重跑 `spikes/memory-guidance`。
 * 工具名与六个 command 与 Anthropic 的 `memory_20250818` 同名同义，模型对这个形状已有训练。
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

const introOf = (together: string) => `## Memory
You have a memory directory, \`/memories\`, that is kept across sessions. By adding, revising and deleting files in it with the \`${MEMORY_TOOL_NAME}\` tool${together}, you can draw on what past sessions learned and carry your work on from one session to the next.`

/** 开了目录：可写与只读两版共用 */
const LISTED =
  "When a session starts and after each summary, the harness lists every memory file by its first line. From that list you can quickly tell whether there is past experience with the task at hand, and open the files that bear on it for the details, to do the task better. If the harness did not give you the list, you can look in `/memories` yourself."
/** 没开目录：可写与只读两版共用 */
const NOT_LISTED =
  "The harness does not show you what is in there. A look at `/memories` as you start on a task tells you whether there is past experience with it, and opening the files that bear on it gives you the details, to do the task better."

/**
 * 以后的会话凭首行决定打不打开。那对例子不能删：没有它时首行常写成空标题（"团队约定（踩过坑的，照做）"）。
 * 例子刻意不用探针场景里的内容，改例子时别与场景重合，否则测到的是照抄
 */
const FOUND_BY_FIRST_LINE =
  "The first line is how a later you first meets a memory, and what it goes by when deciding whether to open it. The best first lines are useful before the file is even opened: they say the thing itself, not that something is recorded here. `Quotes go out without tax; finance adds it at the end` is useful unopened; `Lessons from quoting` has to be opened to find out. When it does not fit in one sentence, name what specifically is inside. A memory that covers one thing is easier to sum up precisely, and easier to find again."
/** 没开目录时 `view /memories` 只列路径与大小，先看到的是文件名 */
const FOUND_BY_NAME =
  "What a look at the directory shows is file names, so the name is how a later you first meets a memory, and what it goes by when deciding whether to open it. The best names say what specifically is inside: `quotes-exclude-tax.md` is useful unopened; `notes.md` has to be opened to find out. A memory that covers one thing is easier to name precisely, and easier to find again."

/**
 * 缺省的做法四段：什么值得留、项目里已有去处的不必再抄、合作习惯记了就告诉用户、趁早写。
 * 宿主想在它的基础上增减，可以取来拼进 `memory({ guidance })`
 */
export const MEMORY_GUIDANCE = [
  "What is most worth keeping is what a later you would want to know and could not find anywhere else: the reason behind a choice, a mistake that cost time, how the user likes to work with you.",
  "Code, documents, and the places the user and the project have agreed on are there for a later you as well, and other people read and change them too. With another copy in memory, the two soon stop matching.",
  "Something the user asks for once may show how they like to work with you, or may only be what the moment needs; being there, you are the one who can tell. When you think it will hold and write it down, let them know, so they have a chance to correct it. Keep their words and the situation they came from: that is how a later you knows where it applies.",
  "A session sometimes ends before you are ready. What is worth keeping is safer written down once it is clear to you than left for the end.",
].join("\n\n")

/** 不存密钥是安全边界不是做法：做法被换掉或关掉时也留着 */
const NO_SECRETS =
  "Memory is read back into session after session, which makes it a poor place for secrets and credentials."

/**
 * 可写时的规则。`index` 与 `guidance` 和 `memory()` 的同名选项同义；只读版没有做法一段，是下面两个常量。
 * `guidance`：缺省 `MEMORY_GUIDANCE`；字符串只换做法那一段（自成一段，原样插入）；false 不放
 */
export function memoryRules(opts: { index?: boolean; guidance?: string | false } = {}): string {
  const { index = false, guidance = MEMORY_GUIDANCE } = opts
  return [
    introOf(index ? ", together with the overview the harness gives you" : ""),
    index ? LISTED : NOT_LISTED,
    index ? FOUND_BY_FIRST_LINE : FOUND_BY_NAME,
    ...(guidance === false ? [] : [guidance]),
    NO_SECRETS,
  ].join("\n\n")
}

/** 缺省规则（没开索引） */
export const MEMORY_RULES = memoryRules()

/** 开了索引（`memory({ index })`）时的缺省规则 */
export const MEMORY_INDEX_RULES = memoryRules({ index: true })

/** 索引开头一句：这是什么、截至何时（段内不刷新，模型自己写的改动不会出现在这里） */
export const MEMORY_INDEX_HEADER =
  "Your memory files by first line, as of the start of this conversation or the last summary; changes made since then are not reflected here. Open them with the `memory` tool when relevant."

export const MEMORY_INDEX_EMPTY_TEXT =
  "Your memory directory `/memories` was empty as of the start of this conversation or the last summary."

export const MEMORY_INDEX_UNAVAILABLE_TEXT =
  "Your memory files could not be loaded this time. If the task may depend on them, `view` `/memories` yourself."

// ---- 只读（`memory({ readOnly: true })`，2026-12-15） ----
// 给"项目内的旁观者"类子代理：读得到项目记录的记忆、不能改。只讲 view，不列写命令

export const MEMORY_READONLY_TOOL_DESCRIPTION = [
  "Read files in the memory directory `/memories`, which holds what has been recorded across sessions. It is read-only in this session.",
  "Command: `view` shows a directory listing or a file with line numbers (optional `view_range: [start, end]`, `end` -1 means to the end).",
  "Every path must start with `/memories`.",
].join(" ")

const READONLY_INTRO = `## Memory
The memory directory \`/memories\` holds what past sessions recorded, such as decisions and the reasons behind them, rules and lessons. In this session it is read-only: you can open its files with the \`${MEMORY_TOOL_NAME}\` tool but not change them.`

/** 只读、没开索引 */
export const MEMORY_READONLY_RULES = [READONLY_INTRO, NOT_LISTED].join("\n\n")

/** 只读、开了索引 */
export const MEMORY_INDEX_READONLY_RULES = [READONLY_INTRO, LISTED].join("\n\n")
