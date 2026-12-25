---
"@reinsjs/core": minor
"@reinsjs/brain": minor
---

`memory()` no longer lets the model overwrite changes it has not seen.

If the user (or another session) edited a memory file after the model last saw it, `create` over that file, `insert` by line number and `delete` used to work from the outdated copy and silently lose the edit. The tool now checks which version the model last saw — viewed, shown in full in the memory index, or written by itself — and when it is not the current one, changes nothing and returns the current content with the error, so the model can redo the change in its next step. Deleting a directory names the files that changed or were never seen and lists what is in it, changed files in full; deleting it again goes through. The check is derived from the session log, so it holds across restarts, and it has no switch. System prompt and tool description are unchanged.

`create` and `delete` also go through `MemoryStore.writeIf` now, and `core.memory_op` gains optional `digest` and `baseDigest`. A refused command logs a `memory_op` with `op: "view"`, because its content was shown to the model.

A `pins()` snapshot may return `{ text, meta }` to record extra data on the note.

**Breaking**

- `MemoryOutcome.op` (returned by `executeMemoryCommand`) is now `ops`, an array that can also be present on errors.
- With `haltOnFailure()`, a refused memory write counts as a failure, like a conflict already did.
