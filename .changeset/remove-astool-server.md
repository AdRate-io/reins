---
"@reinsjs/server": minor
---

**Breaking:** `decisions[].sessionId` is no longer supported — a request carrying it answers `400` before `authorizeSession` runs, and nothing is written. Decisions are now rebuilt from the request like `input`: only `toolCallId`, `approved`, `by` and `reason` are kept (other keys are dropped), and a non-string `reason` answers `400`. `authorizeSession` receives the rebuilt decisions.
