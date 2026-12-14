---
"@reinsjs/brain": minor
---

`branchReplyDraft`: the reply of a branch the user stopped now says the user stopped it and that it did not fail, so the main session's model can check with the user before redoing or continuing the work. `branchReplyOf` adds `stoppedBy: "user" | "host"` to stopped replies; a branch closed by the host (`RunStop("host")`) keeps the old wording.
