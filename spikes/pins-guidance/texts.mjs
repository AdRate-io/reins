/**
 * 钉住文案的定稿存档（中文稿见方案 `2026-12-26-交接钉住整理改成讲处境.md` §0，Boss 2026-12-27 定），对照跑的就是这一版。
 * 库里的在 `packages/brain/src/pins/`，逐字相同；探针拿这份核对库。改字要重跑对照
 */
export const NEW_PIN_RULES = `## Pinned notes
The notes you pin with the \`pin\` tool are this conversation's small blackboard: however many times the context is compacted, what is on it stays in front of you word for word, marked kind="pin".

Each note should make sense on its own. Say the user answered "Friday then": pinning only those words would just puzzle the you that comes after a compaction, while "The quote goes to the client by Friday, set by the user" is clear whenever you see it.

Every note you pin carries an id, and you can update or remove the note by that id. A note that no longer holds, if it is not removed in time, will mislead a later you just the same. Notes without an id were pinned by the host; they cannot be replaced or removed.

Lists and progress do not suit a pin, unless you are willing to keep updating them.`

export const NEW_PIN_DESCRIPTION = [
  "Pin a note that stays in front of you word for word after the context is compacted.",
  "It suits information from this conversation that you need to keep in mind throughout or use again and again, such as a limit the user set, an approach you agreed on, or a particular identifier.",
  "Also use it to replace or remove a note you pinned.",
].join(" ")

export const NEW_PIN_SCHEMA = {
  type: "object",
  properties: {
    text: {
      type: "string",
      maxLength: 500,
      description: "The note: one or two sentences that make sense on their own, at most 500 characters.",
    },
    replaces: { type: "integer", description: "Id of the note to replace. Give it together with `text`." },
    remove: { type: "integer", description: "Id of the note to remove. Give it alone." },
  },
  additionalProperties: false,
}

export const RECEIPT = {
  pinned: (id) => `Pinned, id ${id}.`,
  replaced: (id, old) => `Replaced. The new note has id ${id}; id ${old} is no longer valid.`,
  removed: (id) => `Removed. Id ${id} is no longer valid.`,
  tooLong: (n) =>
    `Not pinned: the text is ${n} characters and the limit is 500. An agreement usually fits in a sentence or two; long content does not suit a pin.`,
  unknown: (id) => `Nothing changed: none of the notes you pinned has id ${id}.`,
}
