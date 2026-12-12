---
"@reinsjs/ui-agui": minor
---

A `subagent` interrupt now carries `metadata.awaitsAnswer`: `true` when the nested agent (at any depth) is waiting for an approval or a client tool and needs a decision sent back with `sessionId: childSessionId`; `false` when it was aborted, ran out of budget or was paused by a socket, so there is nothing to answer — a new message resumes it (an HTTP POST, or `submit` with `wake: "always"`; the default `"auto"` only records). It uses the same rule as `run_paused.awaiting` (`awaitsExternalAnswer` from `@reinsjs/core`).
