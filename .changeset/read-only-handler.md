---
"@reinsjs/server": minor
"@reinsjs/agent": minor
---

server: `createReadHandler({ log, registry?, runs?, encode?, heartbeatMs?, principal?, authorizeSession? })` — a handler for hosts that only replay sessions and stream runs started elsewhere, without a model or a lowering. `GET` behaves exactly as on `createAgentHandler` (same replay, same `end` frame with the resume state, same live tail when it shares `runs` with the handler that starts runs); every other method answers `405` with `allow: GET`. `authorizeSession` is called with `method: "GET"` and empty `decisions`. New export type `ReadHandlerOptions`. The encoding defaults to raw events — pass `aguiEncoding()` when your clients expect what `createAgent` serves.

agent: re-exports `createReadHandler` and `ReadHandlerOptions` from `@reinsjs/server`.
