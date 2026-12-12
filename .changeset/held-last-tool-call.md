---
"@reinsjs/core": patch
---

The last tool call of a model response is now written together with its "not executed" result when the response did not finish normally, so a failed write or a crashed process can no longer leave a possibly cut-off call pending for the next run to execute.

- `runLoop` holds back the most recent `core.tool_call` while the response streams and writes it once more output follows (it is complete) or the stream ends. On a normal end it is written alone, before `afterModel`. When the response ends with `length`, `aborted`, `error`, or the stream throws, the call and its error result go into one append: `OUTPUT_LIMIT_NOT_EXECUTED_TEXT` for `length`, `MODEL_INTERRUPTED_NOT_EXECUTED_TEXT` for an abort (the "not executed" stop text when the user stopped the run, written in that same append rather than by the stop clean-up), `MODEL_FAILED_NOT_EXECUTED_TEXT` for a failure (in the same append as `core.error` and `run_ended`). Either both are in the log or neither is.
- The output-limit result now sits right after its call, before anything `afterModel` leaves, instead of at the start of the tool batch. It is also in `ctx.batch.results` by the time `afterModel` runs.
- A response shaped `[tool call A, text]` that ends with `length` now runs A as usual: output after a call means the call is complete. Only a call that is the very last block of the response is dropped.
- Calls that already got their result this way are skipped when an `afterModel` failure or an abort settles the rest of the response, so no call gets two results.
- Retry rule, one case more conservative: if writing the first tool call of an attempt fails (a log write error is treated like a stream error), that attempt now counts as having produced output and is not retried; the run ends with an error and the call is written with `MODEL_FAILED_NOT_EXECUTED_TEXT`. Previously that attempt counted as empty and could be retried.
