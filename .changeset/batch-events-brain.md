---
"@reinsjs/brain": minor
---

`pins()` and `handoff()` now see pins written earlier in the same batch (`ctx.batch.events`).

- `pin`: replacing the same old note twice in one reply no longer leaves both new notes alive — the second call is refused as "already replaced"; pinning the same text twice in one reply is a no-op; replacing a note pinned earlier in the same reply supersedes it.
- `handoff`: the pins carried to the new session are settled at the end of the turn, so a pin written or replaced in the same reply — before or after the `handoff` call — travels with its current text, not the old one. The tool result no longer counts the pins (the count is only known at the end of the turn); it now promises "any pinned notes still in effect at the end of this turn". With `carryPins: false` it does not mention pins at all, and neither do the `handoff` tool description and the rules prompt (new `handoffToolDescription(carryPins)` / `handoffRules(carryPins)`; the default text is unchanged, so the config hash changes only for `carryPins: false`). The next-steps and trigger-message parts are unchanged.
- `compact`: a pin that replaces an older one earlier in the same reply is now taken into account when the `compact` call in that reply decides which notes survive, so the replaced note is no longer listed in `pinsKept` and the receipt's "N item(s) carried over verbatim" count is right. What the model sees on the next turn was already correct; `decidedBy` is unaffected.
- `carriedPins(ctx, extra?)` takes an optional list of extra events (the handoff module passes `ctx.batch.events`): their pins follow the visible ones, deduplicated by `seq` (unique within a session, unlike ids your `newId` produces). Its superseded set now also covers the current turn's projection and `beforeModel` notes, so a host pin that changed in the same turn as a handoff no longer carries both the old and the new text.
