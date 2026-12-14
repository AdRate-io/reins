---
"@reinsjs/brain": minor
---

`branchReplyDraft`: the reply of a branch the user stopped now says the user stopped it, that it did not fail, and that the user's intent may have changed — so the main session's model confirms what the user wants before redoing or continuing the work, by itself or in another branch (live tests: 20/20 and 10/10 across two model families; without the last sentence one family redid the work itself about a third of the time once more tools were bound). It deliberately says nothing about resuming. `branchReplyOf` adds `stoppedBy` to stopped replies (read from core `run_paused.stoppedBy`); a branch closed by the host (`RunStop("host")`) keeps the old wording. A `BranchReply` you build by hand with `stopped: true` and no `stoppedBy` is treated as a user stop and gets the new wording; pass `stoppedBy: "host"` for the old one.
