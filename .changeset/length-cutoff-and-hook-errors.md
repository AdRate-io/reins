---
"@reinsjs/core": minor
---

`runLoop` no longer executes a tool call that may have been cut off, and a throwing socket hook no longer leaves the session stuck.

- **Output cut off at the length limit.** When a model response ends with `stopReason: "length"`, the last tool call in it is not executed. Every lowering emits that call with whatever arguments arrived — the fetch lowerings as an unparsed string, `@reinsjs/lowering-pi` as a well-formed but incomplete object that can pass validation — so before any socket, approval or validation sees it, it gets an error result starting with `OUTPUT_LIMIT_NOT_EXECUTED_TEXT`, and the model gets a turn to send it again (shorter). Earlier calls in the same response run as before; the cut-off call’s result is written first, before any of them runs, so a crash mid-batch cannot leave it pending for the next run to execute (its result therefore comes first among the batch’s results). A last call that happened to be complete when the output was cut is dropped too; raise `max_tokens` if this shows up often.
- **Throwing socket hooks.** Previously an exception from any hook escaped the generator: no end marker was written and, for `beforeTool`, `afterTool` and `afterModel`, the calls stayed pending, so every later run replayed them into the same error. Now:
  - `beforeTool` throws → the call is blocked (`BEFORE_TOOL_FAILED_TEXT`; an approval does not override it) and the run goes on.
  - `afterTool` throws → the tool has already run; its result is replaced with `AFTER_TOOL_FAILED_TEXT` and the unprocessed result is not logged (the hook may be your redaction step). Later sockets' `afterTool` is skipped.
  - `beforeModel`, `afterModel` or `onTurnEnd` throws → the run ends with `status: "error"` (`core.run_ended`); after `afterModel`, the response's calls are first closed as not executed (`HOOK_FAILED_NOT_EXECUTED_TEXT`).

  The cause is logged as a model-invisible `core.error` with category `host` and `detail: { phase, socket, socketName?, toolCallId? }`; the exception text is never shown to the model. A hook that throws after the run's `signal` was aborted is handled as the abort (the run pauses, no `core.error`).

If you assert on log length or on what a hook throwing does, expect the extra `core.tool_result` / `core.error` / `core.run_ended` events.
