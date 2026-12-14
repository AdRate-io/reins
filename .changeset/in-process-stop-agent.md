---
"@reinsjs/agent": minor
---

`agent.stop({ sessionId, by })` forwards to `handler.stop`: stop a session from your own code and say who stopped it. The `Agent` type gains this method, so hand-written implementations or mocks of `Agent` need it too.
