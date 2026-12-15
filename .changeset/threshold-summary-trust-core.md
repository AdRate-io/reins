---
"@reinsjs/core": patch
---

The fallback summary that `budgetTruncate` writes when it cuts the oldest turns no longer quotes the removed user messages. It used to copy the first 120 characters of each one into a system-trust summary, so a branch reply (untrusted) or a message written for the user by the model or host reached the model as the harness's own words, outside the `<untrusted>` wrapper. It now lists their seqs instead (`User messages that were removed (still in the session log, by seq): …`); the messages stay in the log and `recall` brings them back. Earlier summaries are still carried over verbatim, and the new summary's `trust` is now the weakest among `system` and the summaries it carries — after folding a summary written by the model through `compact`, the new one is recorded with `actor: "system"`, `trust: "model"`. This applies with a custom `summarize` too.
