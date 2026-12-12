---
"@reinsjs/brain": minor
---

`branchReplyOf` now carries `subagents` on a paused reply when the branch's `run_paused` lists them (see `@reinsjs/core`): a sub-agent of the branch that paused without waiting for an answer from outside — aborted, out of budget, stalled on compaction — with the child session and its own pause code, so you can tell it apart from the branch's own budget pause. Such a pause no longer puts the sub-agent into `awaiting`, so a branch in that state is delivered right away like any other budget / host pause.
