/**
 * probe.mjs 第 4～7 步的候选文案（2026-12-26 与 Boss 一起定的方向，写死、别跟着库改；E 已进库）：介绍处境，不下指令——
 * 说清它有什么、Harness 怎么配合、对它有什么好处，做法由模型自己推出来。中文稿是讨论时的原文，送给模型的是逐句译的英文。
 */

/** 首行的一对例子。刻意不用场景里的内容，改例子时别与场景重合，否则测到的是照抄 */
const EXAMPLE =
  " `Quotes go out without tax; finance adds it at the end` is useful unopened; `Lessons from quoting` has to be opened to find out."

const mechanism = (list, example = "") => `## Memory
You have a memory directory, \`/memories\`, that is kept across sessions. By adding, revising and deleting files in it with the \`memory\` tool, together with the overview the harness gives you, you can draw on what past sessions learned and carry your work on from one session to the next.

When a session starts and after each summary, the harness lists ${list}. From that list you can quickly tell whether there is past experience with the task at hand, and open the files that bear on it for the details, to do the task better. If the harness did not give you the list, you can look in \`/memories\` yourself.

The first line is how a later you first meets a memory, and what it goes by when deciding whether to open it. The best first lines are useful before the file is even opened: they say the thing itself, not that something is recorded here.${example} When it does not fit in one sentence, name what specifically is inside. A memory that covers one thing is easier to sum up precisely, and easier to find again.`

/** 目录：短的给全文、长的给首行（v0.35.0 及以前的库） */
export const MECHANISM_MIXED = mechanism(
  "your memory files, short ones in full and longer ones by their first line",
)
/** 目录：统一只给首行 */
export const MECHANISM_FIRST_LINE = mechanism("every memory file by its first line")
export const MECHANISM_FIRST_LINE_EXAMPLE = mechanism("every memory file by its first line", EXAMPLE)

const SECRETS =
  "Memory is read back into session after session, which makes it a poor place for secrets and credentials."

export const PRACTICE = `What is most worth keeping is what a later you would want to know and could not find anywhere else: the reason behind a choice, a mistake that cost time, how the user likes to work with you.

Code, documents, and the places the user and the project have agreed on are there for a later you as well, and other people read and change them too. With another copy in memory, the two soon stop matching.

Something the user asks for once may show how they like to work with you, or may only be what the moment needs; being there, you are the one who can tell. When you think it will hold and write it down, let them know, so they have a chance to correct it. Keep their words and the situation they came from: that is how a later you knows where it applies.

A session sometimes ends before you are ready. What is worth keeping is safer written down once it is clear to you than left for the end.

${SECRETS}`

export const PRACTICE_OFF = SECRETS
