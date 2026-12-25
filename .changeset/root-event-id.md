---
"@reinsjs/core": minor
---

`ToRequestInput` gains optional `rootEventId`: the id of the first event in the session log. `runLoop` passes it on every request. It stays the same across runs and after compaction, a forked session shares it with its parent, and a new session has its own — so a lowering layer can use it to tell which requests share a prefix. The model does not see it. `digestText`, the synchronous hash core already used for thinking history, is now exported.
