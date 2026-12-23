---
"@reinsjs/brain": minor
---

After a compaction the model now sees every folded user message in the list under its summary, not only the ones that carried images, video or audio: `- seq 41 user message — "Column names in English from now on, amounts in cents"`. The start of what the user wrote (up to 80 characters) is shown, so a short request stays readable and a long one can be brought back with `recall({ seq })`. Messages written by the host or a branch are listed by author and size only. The latest 40 are listed this way, older ones by `seq`.

Why: a summary is the model's own selection, and a request it left out was gone without a trace. In our comparison (a request folded away and not in the summary) the model followed it 0 times out of 60 without the list and 60 out of 60 with it, on DeepSeek and Claude Sonnet 5.6; it did not repeat finished instructions.

The system prompt and the `compact` / `recall` descriptions change with it, so the prompt cache misses once after upgrading. `compact({ manifest: { userText: false } })` keeps the old list.
