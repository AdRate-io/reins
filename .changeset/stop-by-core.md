---
"@reinsjs/core": minor
---

Stops now record who stopped the run. `RunStop` takes `"user"` (default), `"host"` (closing calls left by an interrupted run), `"parent"` (the session that started this one stopped it) or `"cascade"` (stopped together with the session that started it); any other value throws a `RangeError`. A stop writes `stoppedBy` on `core.run_paused`, and `runStatusOf` returns it on stopped pauses — older events without the field read as `"host"` when their note is the host's closing note and `"user"` otherwise. `stopTextsOf` gives the `"parent"` stop its own wording ("the session that started this task stopped it …"); `"cascade"` uses the user-stop wording. New exports: `StopBy`, `STOP_BY`, `stopByOf`, `PARENT_STOPPED_NOT_EXECUTED_TEXT`, `PARENT_STOPPED_IN_PROGRESS_TEXT`.

A sub-agent run with `abort: "linked"` receives the parent's stop reason unchanged, so its session now records the parent's `stoppedBy` (for example `"parent"` or `"cascade"`) instead of always the user.
