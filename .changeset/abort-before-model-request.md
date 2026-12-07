---
"@reinsjs/core": patch
---

core: `runLoop` checks the abort signal once more after the `beforeModel` hooks and before asking the model. A run aborted (or stopped) while a hook was working now pauses with `host aborted before the model request` (or `stopped by the user`) without calling the lowering; the notes the hooks emitted that turn are still written. With the bundled lowerings no request was sent in this case either (they hand the signal to `fetch`); what changes is that `toRequest` and `onLandings` are no longer called for that turn, and an abort that is not a user stop now pauses with `host aborted before the model request` instead of `host aborted the model request`. A custom lowering that ignores the signal no longer answers one extra turn after a stop.
