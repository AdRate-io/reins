---
"@reinsjs/core": minor
---

**Breaking:** the `system_note` kind for something the harness asks the model to do is now `request` (it was `budget`).

- `SystemNotePayload.kind` is `"perception" | "pin" | "request" | "host"` for new notes. `"budget"` stays in the type only for logs written before this release: those notes are read and sent exactly as logged (`<system_note kind="budget">`), with no migration and no schema version bump.
- Host input (`input`, `pullInput`, `handler.submit`) no longer accepts `kind: "budget"`: at the start of a run and in `submit` it throws `RangeError` (`payload.kind must be perception, pin, request or host, got budget`), mid-run it ends the run with `core.error(input)`, as for any other malformed draft. Notes a Socket emits through `ctx.emit` are not checked, as before.
- `systemNoteFrame` is now the one way a note's text is tagged in either role — see the `@reinsjs/lowering-fetch` / `@reinsjs/lowering-pi` entries.

If you wrote `kind: "budget"` notes, write `request` (or `host`). If you recognised compaction requests by `payload.kind === "budget"`, look at `payload.meta.compactRequest` instead. Pause reasons named `budget` (`PauseReason`, `run_paused.reason`, `reins.budget`) are run budgets and do not change.
