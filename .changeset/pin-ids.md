---
"@reinsjs/core": minor
"@reinsjs/brain": minor
"@reinsjs/lowering-fetch": minor
"@reinsjs/lowering-pi": minor
"@reinsjs/adapter-tanstack-ai": minor
---

Notes the model pins carry an id, and the model can remove them. **Upgrade these five packages together**: with only `@reinsjs/brain` upgraded, the model is told its notes have ids it cannot see.

- The model sees its own pinned notes as `<system_note kind="pin" id="1">`. `pin({ text, replaces: 1 })` replaces a note by id instead of by its exact old text, and `pin({ remove: 1 })` removes one, which was not possible before. Notes pinned by the host have no id and can be neither replaced nor removed. Ids count up within a session, are never reused, and travel through `handoff`.
- The `pin` rules, tool description, parameters and results are rewritten: they describe what a pinned note is and what happens around it rather than give orders. The system prompt and tool table therefore change: a live session misses its prompt cache once, and a session paused for approval follows the usual configuration-drift rules when it resumes.
- Notes pinned before the upgrade can still be replaced and removed; they show the `seq` of their event as their id.
- `@reinsjs/core`: new optional fields `SystemNotePayload.pinId` and `ToolResultPayload.supersedes` (a removal is recorded on the result of the call that made it), and `pinIdOf(event)` to read an id. `supersededIds` now covers removals too: use it to tell which notes are no longer in effect. No schema version changes.
- **Breaking** for hosts that write their own lowering: `systemNoteFrame` (re-exported as `framedSystemNote` by `@reinsjs/lowering-pi` and `@reinsjs/adapter-tanstack-ai`) takes the `core.system_note` event as its first argument instead of the kind.
- **Breaking** in `@reinsjs/brain`: `pinToolDescription(max)`, `PIN_INPUT_SCHEMA` and `findModelPin` are removed (use `PIN_TOOL_DESCRIPTION`, `pinInputSchema(500)` and `pinIdOf`). `parsePinArgs(raw)` checks only the shape and returns `{ text, replaces? }` or `{ remove }`; the length limit is checked when the note is pinned.
