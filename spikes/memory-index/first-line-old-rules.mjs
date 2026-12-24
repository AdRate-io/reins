/** first-line.mjs 现状臂用的规则：2026-12-24 实施前（brain 0.18.1）的原文，写死，别跟着库改 */

const RULES_INTRO = `## Memory
You have a \`memory\` tool: a directory \`/memories\` that persists across sessions, while everything else in this conversation is forgotten when it ends.`
const RULE_WHAT_TO_RECORD =
  "- Record what a future session would need and could not re-derive: the goal in the user's words, decisions and the reasons behind them, open questions, lessons from mistakes, where things are. Do not store what can be read from the code or documents, transient state, or secrets and credentials."
const RULE_ASSUME_INTERRUPTION =
  "- Assume interruption: this session may end at any moment, and whatever is not yet in memory ends with it. Update memory as you make progress, not only at the end."

export const OLD_RULES = [
  RULES_INTRO,
  "- Before starting a task, `view` `/memories` and read the files that look relevant. Earlier sessions may have left progress, decisions, or lessons there.",
  RULE_WHAT_TO_RECORD,
  RULE_ASSUME_INTERRUPTION,
  "- Keep it organized: small files with clear names, rewrite a fact when it changes instead of appending a second version, delete what is no longer true.",
].join("\n")

export const OLD_INDEX_RULES = [
  RULES_INTRO,
  "- An index of your memory files is shown at the start of the conversation and again after each summary: short files in full, longer ones by their first line. Before starting a task, open the longer files that look relevant. Earlier sessions may have left progress, decisions, or lessons there. If the index says it could not be loaded, `view` `/memories` yourself.",
  RULE_WHAT_TO_RECORD,
  RULE_ASSUME_INTERRUPTION,
  "- Keep it organized: small files named after what they hold (`how-to-address-the-user.md`, not `notes.md`), each starting with one line that says what the file is about, since future sessions see only that line of a longer file in the index. Rewrite a fact when it changes instead of appending a second version, delete what is no longer true.",
].join("\n")
