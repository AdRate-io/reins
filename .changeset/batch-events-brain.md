---
"@reinsjs/brain": minor
---

`pins()` and `handoff()` now see pins written earlier in the same batch (`ctx.batch.events`).

- `pin`: replacing the same old note twice in one reply no longer leaves both new notes alive — the second call is refused as "already replaced"; pinning the same text twice in one reply is a no-op; replacing a note pinned earlier in the same reply supersedes it.
- `handoff`: the pins carried to the new session are settled at the end of the turn, so a pin written or replaced in the same reply — before or after the `handoff` call — travels with its current text, not the old one. The tool result no longer counts the pins (the count is only known at the end of the turn); it now promises "any pinned notes still in effect at the end of this turn". With `carryPins: false` it does not mention pins at all. The next-steps and trigger-message parts are unchanged.
- `carriedPins(ctx, extra?)` takes an optional list of extra events (the handoff module passes `ctx.batch.events`): their pins follow the visible ones, deduplicated by `seq` (unique within a session, unlike ids your `newId` produces). Its superseded set now also covers the current turn's projection and `beforeModel` notes, so a host pin that changed in the same turn as a handoff no longer carries both the old and the new text.
