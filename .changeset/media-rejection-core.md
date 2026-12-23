---
"@reinsjs/core": minor
---

A request rejected because of its images (too many, too large, the body too big, or one of them damaged) no longer leaves the session stuck. The log only grows, so every later run used to send the same images and be rejected again. The loop now takes media out of the model's view and asks again: a damaged image alone when the provider says which one it is, otherwise the media that arrived since the last model output; for a limit, the older ones first, keeping the latest 10, then all of them. These extra requests are outside `retry.maxAttempts` and happen only when no output has landed. There is no switch: it acts only where the run was about to end with `error`.

Each step is logged as a new model-invisible event, `core.media_omitted`, so later turns, runs and forks start from the reduced view. The model sees a placeholder naming the `seq` and, when the message had several, which media item it was, and whether it is damaged; `recall({ seq, media })` brings one back. New `mediaPartsOf(content)` is the shared numbering.

**Rollback:** a session that contains `core.media_omitted` cannot be read by earlier versions. Upgrade every instance together and do not roll back.

New: `LoweringOutcome.rejected`, `rejectedMedia` and `MediaRejection` (a custom lowering can set it, or put `rejected` on the error it throws; a plain 413 is recognized without it), `omittedMediaOf`, `omitMedia`, `omissionAwareEstimate`, `MEDIA_KEEP_ON_REJECTION`, `MediaOmittedPayload`. Code that rebuilds a past request from the log should apply `omitMedia` before `hydrateImageRefs`. An exhaustive `switch` over `CoreEvent` needs a case for the new type.
