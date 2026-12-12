---
"@reinsjs/brain": patch
---

`budget()` now also checks at the end of a batch finished on resume (`ctx.batch.resumed`: calls run after an approval, or the last client result filled in by `input`), so a resumed run can no longer execute a whole extra batch past `toolCalls` (or `totalTokens` / `turns` / `wallMs`). This applies to the default loop only: the TanStack AI adapter does not call `onTurnEnd` for a batch finished on resume. Only those four per-run limits are checked there: `contextTokens` is still checked only after a model request, since the reading it would see is inherited from the previous run.
