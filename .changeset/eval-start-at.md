---
"@reinsjs/eval": minor
---

New `EvalTask.startAt`: each cell's clock is shifted to start there (default: the last seed event's `at`; no seed, no shift). Recorded tasks carry their recording date in prompts, tool results and seeds, and user messages now show the time they were sent, so stamping new events with today's date showed the model dates that didn't match. Only the origin moves — intervals between events are unchanged, seeds are written as recorded, and the report's `startedAt` / `finishedAt` still use the real clock.
