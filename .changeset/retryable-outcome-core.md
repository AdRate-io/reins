---
"@reinsjs/core": minor
---

Whether a failed model call is worth retrying is now said by the lowering, not guessed from its error text. `LoweringOutcome` gains an optional `retryable` (meaningful only with `stopReason: "error"`): `true` for a transient failure, `false` for a permanent one, left out when the lowering can't tell. `isTransientFailure` decides by it alone when it is present (the outcome form of `ModelCallFailure` carries it); without it the status-code and wording fallback works as before, for third-party lowerings and upstream errors passed through. The rule that a retry never happens once the attempt has written model output still comes first. The fallback no longer recognises reins' own "stream ended before …" wordings — the bundled lowerings report those structurally now; a custom lowering that relied on that exact wording should set `retryable: true`.

A replayable tool cut off by an abort no longer records `Tool execution failed`. Cut off by a stop (`RunStop`), it records the stop's "interrupted while this call was in progress" text for that stop source, in place; cut off by any other abort (lost lease, disconnect), it records nothing — the call stays pending, the run pauses, and the next run replays it, as for every other call the batch didn't finish. What the tool emitted before throwing is still written.

`TranscriptRunEnd` for a stopped run carries `stoppedBy` (who stopped it), read the same way as `runStatusOf`.

The `@reinsjs/core/testing` session-search suite's titles and failure messages are now in English.
