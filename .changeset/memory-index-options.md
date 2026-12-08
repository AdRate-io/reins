---
"@reinsjs/brain": minor
---

`memory({ index })` gains two options. `firstLineMaxChars` sets how much of a longer file's first line the index keeps (default 300; `Infinity` keeps it whole). `onError(error, scope)` receives every failure to build the index — the store can't be listed or read, some files can't be read, or `namespace` throws or returns an invalid value — with the `{ sessionId, principal }` it happened for, at most once per attempt to build the index; when it is set, those failures are no longer warned. A callback that throws or rejects is warned once and never affects the run. Defaults are unchanged.
