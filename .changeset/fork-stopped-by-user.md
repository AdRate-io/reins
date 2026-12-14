---
"@reinsjs/brain": minor
---

`branchReplyDraft`: the reply of a branch the user stopped now says the user stopped it and that it did not fail, so the main session's model can check with the user before redoing or continuing the work. `branchReplyOf` adds `stoppedBy` to stopped replies (read from core `run_paused.stoppedBy`); a branch closed by the host (`RunStop("host")`) keeps the old wording. A `BranchReply` you build by hand with `stopped: true` and no `stoppedBy` is treated as a user stop and gets the new wording; pass `stoppedBy: "host"` for the old one.
